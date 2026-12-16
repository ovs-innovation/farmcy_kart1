const mongoose = require("mongoose");

/**
 * Stores server-validated pending online payment checkout snapshots prior to payment confirmation.
 * Keeps unpaid/abandoned attempts out of the Orders collection while allowing webhook recovery.
 */
const pendingCheckoutSchema = new mongoose.Schema(
  {
    cfOrderId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    checkoutRequestId: {
      type: String,
      sparse: true,
      index: true,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },
    orderPayload: {
      type: Object,
      required: true,
    },
    status: {
      type: String,
      enum: ["ACTIVE", "COMPLETED", "FAILED"],
      default: "ACTIVE",
    },
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      default: null,
    },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      index: { expires: 0 },
    },
  },
  {
    timestamps: true,
  }
);

module.exports =
  mongoose.models.PendingCheckout ||
  mongoose.model("PendingCheckout", pendingCheckoutSchema);
