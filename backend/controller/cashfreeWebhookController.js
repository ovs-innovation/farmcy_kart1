const Order = require("../models/Order");
const PendingCheckout = require("../models/PendingCheckout");
const Setting = require("../models/Setting");
const {
  resolveCashfreeConfig,
  verifyCashfreeWebhookSignature,
  fetchCashfreeOrder,
  fetchCashfreeOrderPayments,
} = require("../lib/cashfree");
const { persistVerifiedOrderWithStock } = require("./customerOrderController");

/**
 * Handle verified Cashfree Payment Gateway webhooks (HMAC-SHA256).
 * Updates matching orders idempotently or recovers paid PendingCheckout orders if browser dropped.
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
      return res.status(200).json({ received: true });
    }

    if (eventType === "PAYMENT_FAILED_WEBHOOK" || eventType === "PAYMENT_USER_DROPPED_WEBHOOK") {
      await PendingCheckout.updateOne(
        { cfOrderId, status: "ACTIVE" },
        { $set: { status: "FAILED" } }
      );
      return res.status(200).json({ received: true });
    }

    if (eventType === "PAYMENT_SUCCESS_WEBHOOK") {
      const pending = await PendingCheckout.findOne({ cfOrderId });
      if (!pending || pending.status === "COMPLETED") {
        return res.status(200).json({ received: true });
      }

      const cfOrder = await fetchCashfreeOrder(cfOrderId, cashfreeConfig);
      if (!cfOrder || cfOrder.order_status !== "PAID") {
        return res.status(200).json({ received: true });
      }

      const paymentsRes = await fetchCashfreeOrderPayments(cfOrderId, cashfreeConfig).catch(() => []);
      const cfPayments = Array.isArray(paymentsRes) ? paymentsRes : [];
      const successPayment = cfPayments.find((p) => p.payment_status === "SUCCESS") || paymentData;

      const paidAmount = Number(cfOrder.order_amount);
      const expectedTotal = Number(pending.orderPayload?.total);
      if (!Number.isFinite(paidAmount) || !Number.isFinite(expectedTotal) || Math.abs(paidAmount - expectedTotal) > 0.05) {
        console.error(`[Cashfree Webhook] Amount mismatch for ${cfOrderId}: paid=${paidAmount}, expected=${expectedTotal}`);
        return res.status(200).json({ received: true });
      }

      const newOrderData = {
        ...pending.orderPayload,
        user: pending.user,
        paymentMethod: "Cashfree",
        paymentStatus: "Paid",
        paidAt: successPayment?.payment_completion_time
          ? new Date(successPayment.payment_completion_time)
          : new Date(),
        shiprocketSyncStatus: "Pending",
        cardInfo: {
          gateway: "Cashfree",
          environment: cashfreeConfig.env,
          cashfree_order_id: cfOrderId,
          cf_order_id: cfOrder.cf_order_id,
          cf_payment_id: successPayment?.cf_payment_id || paymentData.cf_payment_id,
          bank_reference: successPayment?.bank_reference || paymentData.bank_reference,
          payment_group: successPayment?.payment_group || paymentData.payment_group,
          payment_method: successPayment?.payment_method || paymentData.payment_method,
          payment_status: cfOrder.order_status,
          order_amount: paidAmount,
        },
      };

      const { order } = await persistVerifiedOrderWithStock({
        orderData: newOrderData,
        checkoutRequestId: pending.checkoutRequestId,
        cfOrderId,
      });

      await PendingCheckout.updateOne(
        { cfOrderId },
        { $set: { status: "COMPLETED", orderId: order._id } }
      );
      console.log(`[Cashfree Webhook] Recovered and finalized paid order ${order.invoice || order._id} for ${cfOrderId}`);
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
