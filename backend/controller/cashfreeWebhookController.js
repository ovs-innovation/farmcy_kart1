const Order = require("../models/Order");
const Setting = require("../models/Setting");
const {
  resolveCashfreeConfig,
  verifyCashfreeWebhookSignature,
} = require("../lib/cashfree");

/**
 * Handle verified Cashfree Payment Gateway webhooks (HMAC-SHA256).
 * Updates existing matching orders idempotently when payment events arrive.
 */
const handleCashfreeWebhook = async (req, res) => {
  try {
    const signature = req.headers["x-webhook-signature"];
    const timestamp = req.headers["x-webhook-timestamp"];
    const rawBody = req.rawBody;

    const storeSetting = await Setting.findOne({ name: "storeSetting" });
    const cashfreeConfig = resolveCashfreeConfig(storeSetting);

    const verification = verifyCashfreeWebhookSignature(
      { rawBody, timestamp, signature },
      cashfreeConfig.secretKey
    );

    if (!verification.valid) {
      console.warn("[Cashfree Webhook] Rejected:", verification.message);
      return res.status(401).json({ message: verification.message });
    }

    const payload = req.body || {};
    const eventType = payload.type || "";
    const orderData = payload.data?.order || {};
    const paymentData = payload.data?.payment || {};
    const cfOrderId = orderData.order_id;

    if (!cfOrderId) {
      return res.status(200).json({ received: true });
    }

    const existingOrder = await Order.findOne({
      "cardInfo.cashfree_order_id": cfOrderId,
    });

    if (existingOrder) {
      if (eventType === "PAYMENT_SUCCESS_WEBHOOK" && existingOrder.paymentStatus !== "Paid") {
        await Order.updateOne(
          { _id: existingOrder._id },
          {
            $set: {
              paymentStatus: "Paid",
              paidAt: paymentData.payment_time
                ? new Date(paymentData.payment_time)
                : new Date(),
              "cardInfo.cf_payment_id": paymentData.cf_payment_id || existingOrder.cardInfo?.cf_payment_id,
              "cardInfo.bank_reference": paymentData.bank_reference || existingOrder.cardInfo?.bank_reference,
              "cardInfo.payment_group": paymentData.payment_group || existingOrder.cardInfo?.payment_group,
              "cardInfo.payment_status": paymentData.payment_status || "SUCCESS",
            },
          }
        );
      } else if (
        (eventType === "PAYMENT_FAILED_WEBHOOK" || eventType === "PAYMENT_USER_DROPPED_WEBHOOK") &&
        existingOrder.paymentStatus === "Pending"
      ) {
        await Order.updateOne(
          { _id: existingOrder._id },
          {
            $set: {
              paymentStatus: "Failed",
              "cardInfo.payment_status": paymentData.payment_status || "FAILED",
              "cardInfo.payment_message": paymentData.payment_message || "",
            },
          }
        );
      }
    } else if (eventType === "PAYMENT_SUCCESS_WEBHOOK") {
      console.log(
        `[Cashfree Webhook] Verified PAYMENT_SUCCESS_WEBHOOK for ${cfOrderId} (awaiting client verification or already handled).`
      );
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error("[Cashfree Webhook] Processing error:", err.message);
    return res.status(500).json({ message: "Cashfree webhook handler error." });
  }
};

module.exports = {
  handleCashfreeWebhook,
};
