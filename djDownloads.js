/*
|--------------------------------------------------------------------------
| Tunevora DJ downloads (v1)
|--------------------------------------------------------------------------
|
| DJs buy a song's DJ files on the website (Stripe Checkout), then download
| them through short signed links from the PRIVATE R2 bucket.
|
|   POST /dj/checkout   { song_id, bundle: "mp3" | "lossless" }  (login)
|   POST /dj/download   { purchase_id, format: "wav"|"aiff"|"mp3" } (login)
|
| Stripe webhook (payment_intent.succeeded, metadata.payment_type =
| "dj_download") calls finalizeStripeDjPurchase(): it checks the amount,
| writes a payments row (so royalties can use it) and marks the purchase
| paid. Refunds and disputes call markDjRefunded().
|
| Railway variables:
|   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY  (read access)
|   R2_DJ_BUCKET_NAME     the private DJ bucket
|   DJ_RETURN_URL         where buyers land after paying
|                         (default https://tunevora.com/dj-downloads)
|   DJ_STRIPE_TAX=on      turn on Stripe Tax for DJ sales (set up Stripe Tax first)
|
*/

const { S3Client, GetObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

const DJ_PAYMENT_TYPE = "dj_download";
const DJ_LICENCE_VERSION = "2026-12-dj-v1";
const LINK_SECONDS = 5 * 60;
const MAX_DOWNLOADS = 20;

// "lossless" gives WAV and AIFF (and the MP3 as a bonus); "mp3" gives MP3.
const BUNDLE_FORMATS = {
  mp3: ["mp3"],
  lossless: ["wav", "aiff", "mp3"],
};

function createDjDownloads({
  supabase,
  stripe,
  authenticate,
  smallestUnitToAmount,
  amountToSmallestUnit,
  paymentMoney,
  s3Client,
}) {
  let s3 = s3Client || null;

  function bucket() {
    const name = String(process.env.R2_DJ_BUCKET_NAME || "").trim();
    if (!name) throw httpError(503, "DJ downloads are not set up yet");
    return name;
  }

  function r2() {
    if (!s3) {
      s3 = new S3Client({
        region: "auto",
        endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        forcePathStyle: true,
        credentials: {
          accessKeyId: process.env.R2_ACCESS_KEY_ID,
          secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
        },
      });
    }
    return s3;
  }

  function httpError(status, message) {
    return Object.assign(new Error(message), { statusCode: status });
  }

  function returnUrl() {
    return String(process.env.DJ_RETURN_URL || "https://tunevora.com/dj-downloads").replace(/\/+$/, "");
  }

  /* The song must be live, allowed for DJs, with files ready and for sale. */
  async function loadProduct(songId) {
    const { data: product, error } = await supabase
      .from("dj_products")
      .select("song_id, is_for_sale, files_ready, mp3_price_usd, lossless_price_usd")
      .eq("song_id", songId)
      .maybeSingle();
    if (error) throw error;
    if (!product || !product.is_for_sale || !product.files_ready) {
      throw httpError(404, "This song is not available for DJs");
    }
    const { data: song, error: songError } = await supabase
      .from("songs")
      .select("id, title, artist, approval_status, withdrawn, dj_allowed")
      .eq("id", songId)
      .maybeSingle();
    if (songError) throw songError;
    if (!song || song.approval_status !== "approved" || song.withdrawn || song.dj_allowed !== true) {
      throw httpError(404, "This song is not available for DJs");
    }
    return { product, song };
  }

  function priceFor(product, bundle) {
    const price = Number(bundle === "lossless" ? product.lossless_price_usd : product.mp3_price_usd);
    if (!Number.isFinite(price) || price < 0.5) throw httpError(409, "This song has no valid DJ price");
    return Math.round(price * 100) / 100;
  }

  /* ---------------- Checkout ---------------- */

  async function checkout(req) {
    const user = await authenticate(req);
    const songId = String(req.body?.song_id || "").trim();
    const bundle = String(req.body?.bundle || "").trim().toLowerCase();

    if (!/^[0-9a-f-]{36}$/i.test(songId)) throw httpError(400, "Invalid song id");
    if (!BUNDLE_FORMATS[bundle]) throw httpError(400, "Choose mp3 or lossless");

    const { product, song } = await loadProduct(songId);
    const price = priceFor(product, bundle);

    const { data: owned, error: ownedError } = await supabase
      .from("dj_purchases")
      .select("id")
      .eq("user_id", user.id)
      .eq("song_id", songId)
      .eq("bundle", bundle)
      .eq("status", "paid")
      .maybeSingle();
    if (ownedError) throw ownedError;
    if (owned) throw httpError(409, "You already bought this. Open My DJ downloads.");

    const { data: purchase, error: insertError } = await supabase
      .from("dj_purchases")
      .insert({
        user_id: user.id,
        song_id: songId,
        bundle,
        price_usd: price,
        status: "pending",
        licence_version: DJ_LICENCE_VERSION,
      })
      .select("id")
      .single();
    if (insertError) throw insertError;

    const metadata = {
      payment_type: DJ_PAYMENT_TYPE,
      user_id: String(user.id),
      purchase_id: String(purchase.id),
      song_id: songId,
      bundle,
      licence_version: DJ_LICENCE_VERSION,
    };

    const label = bundle === "lossless" ? "WAV + AIFF" : "MP3 320";
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [{
        price_data: {
          currency: "usd",
          product_data: {
            name: `${song.artist || "Tunevora"} - ${song.title} (DJ ${label})`,
            description: "DJ download licence: personal DJ use, including live sets. No resale or sharing.",
            tax_code: "txcd_10401000", // digital audio works, downloaded
          },
          unit_amount: amountToSmallestUnit(price, "USD"),
        },
        quantity: 1,
      }],
      ...(String(process.env.DJ_STRIPE_TAX || "").toLowerCase() === "on"
        ? { automatic_tax: { enabled: true } }
        : {}),
      customer_email: user.email || undefined,
      client_reference_id: String(user.id),
      success_url: `${returnUrl()}?paid=1&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${returnUrl()}?cancelled=1`,
      metadata,
      payment_intent_data: { metadata },
    });

    await supabase
      .from("dj_purchases")
      .update({ stripe_checkout_session_id: session.id })
      .eq("id", purchase.id);

    return { success: true, checkoutUrl: session.url, sessionId: session.id, purchase_id: purchase.id, price_usd: price };
  }

  /* ---------------- Webhook: payment succeeded ---------------- */

  async function finalizeStripeDjPurchase(paymentIntent) {
    const meta = paymentIntent.metadata || {};
    const purchaseId = String(meta.purchase_id || "").trim();
    const userId = String(meta.user_id || "").trim();
    if (!purchaseId || !userId) throw new Error("Invalid Stripe DJ metadata");

    const { data: purchase, error } = await supabase
      .from("dj_purchases")
      .select("id, user_id, song_id, bundle, price_usd, status, payment_id")
      .eq("id", purchaseId)
      .maybeSingle();
    if (error) throw error;
    if (!purchase || String(purchase.user_id) !== userId) {
      throw new Error("Stripe DJ purchase verification failed");
    }
    if (purchase.status === "paid") return { duplicate: true, paymentType: DJ_PAYMENT_TYPE };

    const currency = String(paymentIntent.currency || "").toUpperCase();
    const paid = smallestUnitToAmount(paymentIntent.amount_received, currency);
    // With Stripe Tax the buyer may pay more than the price (tax on top), never less.
    if (currency !== "USD" || !(paid + 0.001 >= Number(purchase.price_usd))) {
      throw new Error("Stripe DJ amount or currency verification failed");
    }

    // Payment history row, used by royalties (payment_type = dj_download).
    const { data: payment, error: paymentError } = await supabase
      .from("payments")
      .insert({
        user_id: userId,
        plan: null,
        amount: paid,
        currency,
        status: "completed",
        stripe_payment_intent_id: paymentIntent.id,
        payment_method: "Stripe",
        transaction_reference: paymentIntent.id,
        payment_type: DJ_PAYMENT_TYPE,
      })
      .select("id")
      .single();
    if (paymentError && paymentError.code !== "23505") throw paymentError;

    let paymentId = payment?.id || null;
    if (!paymentId) {
      const { data: existing } = await supabase
        .from("payments")
        .select("id")
        .eq("transaction_reference", paymentIntent.id)
        .maybeSingle();
      paymentId = existing?.id || null;
    }

    if (paymentMoney) {
      await paymentMoney.recordStripeMoney(paymentIntent.id, paymentIntent, DJ_PAYMENT_TYPE);
    }

    const { error: updateError } = await supabase
      .from("dj_purchases")
      .update({
        status: "paid",
        paid_at: new Date().toISOString(),
        payment_id: paymentId,
        is_test: paymentIntent.livemode === false,
      })
      .eq("id", purchaseId)
      .neq("status", "paid");
    if (updateError) throw updateError;

    console.log(`✅ DJ PURCHASE PAID: ${purchaseId} (${purchase.bundle})`);
    return { duplicate: false, paymentType: DJ_PAYMENT_TYPE };
  }

  /* ---------------- Webhook: refund or dispute ---------------- */

  async function markDjRefunded(paymentIntentId) {
    if (!paymentIntentId) return { djRefunded: false };
    const { data: payments } = await supabase
      .from("payments")
      .select("id")
      .eq("stripe_payment_intent_id", paymentIntentId)
      .eq("payment_type", DJ_PAYMENT_TYPE);
    const ids = (payments || []).map((p) => p.id);
    if (!ids.length) return { djRefunded: false };
    const { error } = await supabase
      .from("dj_purchases")
      .update({ status: "refunded", refunded_at: new Date().toISOString() })
      .in("payment_id", ids)
      .eq("status", "paid");
    if (error) throw error;
    console.log("↩️ DJ PURCHASE REFUNDED:", paymentIntentId);
    return { djRefunded: true };
  }

  /* ---------------- Download link ---------------- */

  async function downloadLink(req) {
    const user = await authenticate(req);
    const purchaseId = String(req.body?.purchase_id || "").trim();
    const format = String(req.body?.format || "").trim().toLowerCase();

    if (!/^[0-9a-f-]{36}$/i.test(purchaseId)) throw httpError(400, "Invalid purchase id");

    const { data: purchase, error } = await supabase
      .from("dj_purchases")
      .select("id, user_id, song_id, bundle, status, download_count")
      .eq("id", purchaseId)
      .maybeSingle();
    if (error) throw error;
    if (!purchase || String(purchase.user_id) !== String(user.id)) throw httpError(404, "Purchase not found");
    if (purchase.status !== "paid") throw httpError(403, "This purchase is not paid");
    if (!BUNDLE_FORMATS[purchase.bundle].includes(format)) {
      throw httpError(403, "This format is not part of your purchase");
    }
    if (Number(purchase.download_count) >= MAX_DOWNLOADS) {
      throw httpError(429, "Download limit reached. Contact Tunevora support.");
    }

    const { data: key, error: keyError } = await supabase.rpc("dj_file_key", {
      p_song_id: purchase.song_id,
      p_format: format,
    });
    if (keyError) throw keyError;
    if (!key) throw httpError(404, "This file is not ready yet");

    const fileName = String(key).split("/").pop();
    const url = await getSignedUrl(
      r2(),
      new GetObjectCommand({
        Bucket: bucket(),
        Key: String(key),
        ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      }),
      { expiresIn: LINK_SECONDS }
    );

    await supabase
      .from("dj_purchases")
      .update({
        download_count: Number(purchase.download_count || 0) + 1,
        last_download_at: new Date().toISOString(),
      })
      .eq("id", purchase.id);

    return { success: true, url, file_name: fileName, expires_in: LINK_SECONDS };
  }

  /* ---------------- Routes ---------------- */

  function install(app) {
    const wrap = (fn) => async (req, res) => {
      try {
        res.json(await fn(req));
      } catch (error) {
        const status = error.statusCode || 500;
        if (status >= 500) console.log("❌ DJ DOWNLOADS ERROR:", error?.message || error);
        res.status(status).json({ error: status >= 500 ? "Something went wrong. Please try again." : error.message });
      }
    };
    app.post("/dj/checkout", wrap(checkout));
    app.post("/dj/download", wrap(downloadLink));
  }

  return {
    DJ_PAYMENT_TYPE,
    DJ_LICENCE_VERSION,
    install,
    checkout,
    downloadLink,
    finalizeStripeDjPurchase,
    markDjRefunded,
  };
}

module.exports = { createDjDownloads, DJ_PAYMENT_TYPE, DJ_LICENCE_VERSION };
