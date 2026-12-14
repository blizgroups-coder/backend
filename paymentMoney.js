/*
 * Tunevora royalty plan, step 1: record the real money of every payment.
 *
 * For each payment we try to save:
 *   gross_amount  what the buyer paid (payments.currency)
 *   tax_amount    tax/VAT inside gross, when the store tells us
 *   store_fee     Apple / Google / Stripe cut (net_currency)
 *   net_amount    what reaches Tunevora (net_currency)
 *   fee_source    exact | estimated | unknown
 *   is_test       sandbox / test purchases (never counted for royalties)
 *
 * Everything here is BEST-EFFORT: if the store call fails, or the new
 * database columns do not exist yet, we log a warning and the purchase
 * still completes exactly as before. Money recording must never block
 * a user from getting Premium.
 */

const APPLE_COMMISSION_RATE = readRate(
  process.env.APPLE_COMMISSION_RATE,
  0.15
);
const GOOGLE_COMMISSION_RATE = readRate(
  process.env.GOOGLE_COMMISSION_RATE,
  0.15
);

function readRate(value, fallback) {
  const rate = Number(value);
  return Number.isFinite(rate) && rate >= 0 && rate < 1
    ? rate
    : fallback;
}

function round(value, digits = 4) {
  if (value == null || !Number.isFinite(Number(value))) {
    return null;
  }
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

/* Google "Money" = { currencyCode, units: "12", nanos: 990000000 } */
function googleMoneyToNumber(money) {
  if (!money) return null;
  const units = Number(money.units || 0);
  const nanos = Number(money.nanos || 0) / 1e9;
  const value = units + nanos;
  return Number.isFinite(value) ? round(value) : null;
}

function cleanCurrency(value) {
  const currency = String(value || "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(currency) ? currency : null;
}

function createPaymentMoney({
  supabase,
  stripe,
  getGooglePublisher,
  googlePackageName,
  smallestUnitToAmount,
}) {
  let missingColumnsWarned = false;

  function isMissingColumnError(error) {
    return (
      error &&
      (error.code === "42703" ||
        error.code === "PGRST204" ||
        /column .* does not exist|Could not find the .* column/i.test(
          String(error.message || "")
        ))
    );
  }

  /* Update the payments row with this transaction_reference. */
  async function saveMoney(reference, fields) {
    if (!reference || !fields) return false;

    try {
      const { error } = await supabase
        .from("payments")
        .update(fields)
        .eq("transaction_reference", reference);

      if (error) {
        if (isMissingColumnError(error)) {
          if (!missingColumnsWarned) {
            missingColumnsWarned = true;
            console.log(
              "⚠️ PAYMENT MONEY: new payments columns missing. Run sql step1-payments-money.sql. Skipping money details."
            );
          }
          return false;
        }
        console.log("⚠️ PAYMENT MONEY SAVE WARNING:", error.message);
        return false;
      }

      return true;
    } catch (error) {
      console.log("⚠️ PAYMENT MONEY SAVE WARNING:", error?.message || error);
      return false;
    }
  }

  /* ---------------- Stripe: exact numbers ---------------- */

  async function stripeMoney(paymentIntent, paymentType) {
    const currency = cleanCurrency(paymentIntent.currency);
    const gross = currency
      ? smallestUnitToAmount(paymentIntent.amount_received, currency)
      : null;

    const fields = {
      provider: "stripe",
      payment_type: paymentType || null,
      gross_amount: round(gross),
      is_test: paymentIntent.livemode === false,
      environment: paymentIntent.livemode === false ? "test" : "live",
      fee_source: "unknown",
    };

    try {
      const chargeId =
        typeof paymentIntent.latest_charge === "string"
          ? paymentIntent.latest_charge
          : paymentIntent.latest_charge?.id;

      if (!chargeId) return fields;

      const charge = await stripe.charges.retrieve(chargeId, {
        expand: ["balance_transaction"],
      });

      fields.provider_order_id = charge.id;
      fields.country_code =
        charge.payment_method_details?.card?.country ||
        charge.billing_details?.address?.country ||
        null;

      const balance = charge.balance_transaction;

      if (balance && typeof balance === "object") {
        const netCurrency = cleanCurrency(balance.currency);
        fields.net_currency = netCurrency;
        fields.store_fee = round(
          smallestUnitToAmount(balance.fee, netCurrency)
        );
        fields.net_amount = round(
          smallestUnitToAmount(balance.net, netCurrency)
        );
        const taxFee = (balance.fee_details || [])
          .filter((item) => item.type === "tax")
          .reduce((sum, item) => sum + Number(item.amount || 0), 0);
        fields.fee_source = "exact";
        fields.money_details = {
          source: "stripe_balance_transaction",
          balance_transaction: balance.id,
          settled_amount: smallestUnitToAmount(balance.amount, netCurrency),
          exchange_rate: balance.exchange_rate || null,
          fee_details: balance.fee_details || [],
          tax_on_fee: taxFee
            ? smallestUnitToAmount(taxFee, netCurrency)
            : 0,
          available_on: balance.available_on || null,
        };
      }
    } catch (error) {
      console.log("⚠️ STRIPE MONEY LOOKUP WARNING:", error?.message || error);
    }

    return fields;
  }

  async function recordStripeMoney(reference, paymentIntent, paymentType) {
    const fields = await stripeMoney(paymentIntent, paymentType);
    return saveMoney(reference, fields);
  }

  /* ---------------- Google Play ---------------- */

  function googleOrderIdFor(purchase, productId) {
    const items = Array.isArray(purchase?.lineItems)
      ? purchase.lineItems
      : [];
    const item =
      items.find((entry) => String(entry?.productId || "") === productId) ||
      items[0];
    return String(item?.latestSuccessfulOrderId || "").trim() || null;
  }

  async function googleMoney(purchase, productId) {
    const items = Array.isArray(purchase?.lineItems)
      ? purchase.lineItems
      : [];
    const item =
      items.find((entry) => String(entry?.productId || "") === productId) ||
      items[0] ||
      {};

    const orderId = googleOrderIdFor(purchase, productId);
    const isTest = !!purchase?.testPurchase;

    const fields = {
      provider: "google_play",
      payment_type: "subscription",
      provider_order_id: orderId,
      is_test: isTest,
      environment: isTest ? "test" : "live",
      country_code: purchase?.regionCode || null,
      fee_source: "unknown",
    };

    // 1) Exact numbers from the order (needs "View financial data"
    //    permission for the service account in Play Console).
    if (orderId) {
      try {
        const publisher = getGooglePublisher();
        if (publisher?.orders?.get) {
          const response = await publisher.orders.get({
            packageName: googlePackageName,
            orderId,
          });
          const order = response?.data || {};
          const total = googleMoneyToNumber(order.total);
          const tax = googleMoneyToNumber(order.tax);
          const net = googleMoneyToNumber(
            order.developerRevenueInBuyerCurrency
          );
          const currency = cleanCurrency(order.total?.currencyCode);

          if (total != null && currency) {
            fields.amount = total;
            fields.currency = currency;
            fields.gross_amount = total;
            fields.tax_amount = tax;
            fields.net_currency =
              cleanCurrency(
                order.developerRevenueInBuyerCurrency?.currencyCode
              ) || currency;
            fields.net_amount = net;
            fields.store_fee =
              net != null ? round(total - (tax || 0) - net) : null;
            fields.fee_source = net != null ? "exact" : "unknown";
            fields.country_code =
              order.buyerAddress?.buyerCountry || fields.country_code;
            fields.money_details = {
              source: "google_orders_get",
              order_state: order.state || null,
              create_time: order.createTime || null,
              sales_channel: order.salesChannel || null,
            };
            return fields;
          }
        }
      } catch (error) {
        console.log(
          "⚠️ GOOGLE ORDER LOOKUP WARNING (using estimate):",
          error?.message || error
        );
      }
    }

    // 2) Estimate from the plan price (tax not included, fee = rate).
    const price = item?.autoRenewingPlan?.recurringPrice;
    const priceValue = googleMoneyToNumber(price);
    const currency = cleanCurrency(price?.currencyCode);

    if (priceValue != null && currency) {
      fields.amount = priceValue;
      fields.currency = currency;
      fields.gross_amount = priceValue;
      fields.tax_amount = null;
      fields.net_currency = currency;
      fields.store_fee = round(priceValue * GOOGLE_COMMISSION_RATE);
      fields.net_amount = round(priceValue - fields.store_fee);
      fields.fee_source = "estimated";
      fields.money_details = {
        source: "google_plan_price_estimate",
        commission_rate: GOOGLE_COMMISSION_RATE,
        note: "Plan price without tax; exact numbers come from orders.get or the monthly Play earnings report.",
      };
    }

    return fields;
  }

  async function recordGoogleMoney(reference, purchase, productId) {
    const fields = await googleMoney(purchase, productId);
    return saveMoney(reference, fields);
  }

  /*
   * A Google renewal creates a new order (GPA.xxxx..0, ..1, ...).
   * Save one payments row per order so each month's money is counted.
   */
  async function recordGoogleRenewal({
    userId,
    plan,
    purchase,
    productId,
  }) {
    const orderId = googleOrderIdFor(purchase, productId);
    if (!orderId || !userId) return false;

    try {
      const { data: existing, error: loadError } = await supabase
        .from("payments")
        .select("id")
        .eq("provider", "google_play")
        .eq("provider_order_id", orderId)
        .limit(1)
        .maybeSingle();

      if (loadError) {
        if (!isMissingColumnError(loadError)) {
          console.log("⚠️ GOOGLE RENEWAL CHECK WARNING:", loadError.message);
        }
        // Without the new columns we can't tell renewals apart: skip.
        return false;
      }

      if (existing) return false;

      const reference = `google_play_order:${orderId}`;

      const { error: insertError } = await supabase
        .from("payments")
        .insert({
          user_id: userId,
          plan,
          amount: 0,
          currency: "USD",
          status: "completed",
          payment_method: "Google Play",
          transaction_reference: reference,
          provider: "google_play",
          payment_type: "subscription",
          provider_order_id: orderId,
          fee_source: "unknown",
        });

      if (insertError) {
        if (insertError.code !== "23505") {
          console.log("⚠️ GOOGLE RENEWAL INSERT WARNING:", insertError.message);
        }
        return false;
      }

      await recordGoogleMoney(reference, purchase, productId);
      console.log("✅ GOOGLE PLAY RENEWAL RECORDED:", { user_id: userId, order_id: orderId });
      return true;
    } catch (error) {
      console.log("⚠️ GOOGLE RENEWAL WARNING:", error?.message || error);
      return false;
    }
  }

  /* ---------------- Apple ---------------- */

  function appleMoney(transaction) {
    const priceMilli = Number(transaction?.price);
    const currency = cleanCurrency(transaction?.currency);
    const environment = String(transaction?.environment || "").trim() || null;
    const isTest = environment != null && environment !== "Production";

    const fields = {
      provider: "apple",
      payment_type: "subscription",
      provider_order_id: String(transaction?.transactionId || "").trim() || null,
      is_test: isTest,
      environment,
      country_code: transaction?.storefront || null,
      fee_source: "unknown",
    };

    if (Number.isFinite(priceMilli) && currency) {
      const gross = round(priceMilli / 1000);
      fields.gross_amount = gross;
      fields.tax_amount = null;
      fields.net_currency = currency;
      fields.store_fee = round(gross * APPLE_COMMISSION_RATE);
      fields.net_amount = round(gross - fields.store_fee);
      fields.fee_source = "estimated";
      fields.money_details = {
        source: "apple_transaction_estimate",
        commission_rate: APPLE_COMMISSION_RATE,
        original_transaction_id: transaction?.originalTransactionId || null,
        offer_type: transaction?.offerType ?? null,
        note: "Apple does not send fee or tax per sale. Exact numbers come from the monthly App Store financial report.",
      };
    }

    return fields;
  }

  async function recordAppleMoney(reference, transaction) {
    return saveMoney(reference, appleMoney(transaction));
  }

  return {
    saveMoney,
    recordStripeMoney,
    recordGoogleMoney,
    recordGoogleRenewal,
    recordAppleMoney,
    // exported for tests
    _internal: { stripeMoney, googleMoney, appleMoney, googleMoneyToNumber },
  };
}

module.exports = { createPaymentMoney };
