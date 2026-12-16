const express = require("express");
const router = express.Router();
const { isAuth, isAdmin } = require("../config/auth");

const {
  createShiprocketOrder,
  checkCourierServiceability,
  assignCourierAndGenerateAWB,
  generateShippingLabel,
  requestPickup,
  trackShipment,
  cancelShipment,
  linkShipmentToOrder,
  generateInvoice,
} = require("../controller/shiprocketController");

// STEP 3 — Create Shiprocket Order (Admin only)
router.post("/create-order", isAuth, isAdmin, createShiprocketOrder);

// STEP 4.1 — Check Courier Serviceability
router.post("/courier/serviceability", isAuth, isAdmin, checkCourierServiceability);

// STEP 4.2 — Assign Courier & Generate AWB
router.post("/courier/assign-awb", isAuth, isAdmin, assignCourierAndGenerateAWB);

// STEP 5 — Generate Shipping Label (PDF)
router.get("/courier/generate-label", isAuth, isAdmin, generateShippingLabel);

// STEP 6 — Request Pickup
router.post("/courier/request-pickup", isAuth, isAdmin, requestPickup);

// STEP 7 — Track Shipment (authenticated customer or admin)
router.get("/courier/track/:awb_code", isAuth, trackShipment);

// Cancel Shipment
router.post("/courier/cancel", isAuth, isAdmin, cancelShipment);

// Link Shipment ID to Order
router.post("/courier/link-shipment", isAuth, isAdmin, linkShipmentToOrder);

// Generate order invoice from Shiprocket
router.get("/order/invoice", isAuth, isAdmin, generateInvoice);

const { handleShiprocketWebhook } = require("../controller/shiprocketWebhookController");

// Webhook for Shiprocket updates
router.post("/webhook", handleShiprocketWebhook);

module.exports = router;


