const express = require("express");
const router = express.Router();
const {
  addOrder,
  checkStockHandler,
  retryShiprocketSync,
  getOrderById,
  getOrderCustomer,
  createPaymentIntent,
  addRazorpayOrder,
  createOrderByRazorPay,
  createOrderByCashfree,
  verifyCashfreePaymentAndCreateOrder,
  sendEmailInvoiceToCustomer,
  requestRefund,
} = require("../controller/customerOrderController");

const { emailVerificationLimit } = require("../lib/email-sender/sender");
const { isAuth, resolveActiveAdmin } = require("../config/auth");

// Dedicated stock checking endpoint
router.post("/check-stock", isAuth, checkStockHandler);

// Add an order (Requires authentication)
router.post("/add", isAuth, addOrder);

// Retry Shiprocket synchronization for an order
router.post("/:id([0-9a-fA-F]{24})/retry-shiprocket", isAuth, retryShiprocketSync);

// create stripe payment intent
router.post("/create-payment-intent", isAuth, createPaymentIntent);

//add razorpay order
router.post("/add/razorpay", isAuth, addRazorpayOrder);

//create razorpay order (authenticated & server-calculated)
router.post("/create/razorpay", isAuth, createOrderByRazorPay);

//create cashfree payment gateway order
router.post("/create/cashfree", isAuth, createOrderByCashfree);

//verify cashfree payment and save order
router.post("/verify/cashfree", isAuth, verifyCashfreePaymentAndCreateOrder);

//get all order by a user (must be before /:id)
router.get("/list", isAuth, getOrderCustomer);
router.get("/my-orders", isAuth, getOrderCustomer);

//get all order by a user (handles both customer list and verified DB admin fallback)
router.get("/", isAuth, async (req, res, next) => {
  const admin = await resolveActiveAdmin(req.user);
  if (admin) {
    req.admin = admin;
    const { getAllOrders } = require("../controller/orderController");
    return getAllOrders(req, res, next);
  }
  return getOrderCustomer(req, res, next);
});

//get a order by id (constrained to 24-character hex MongoDB ObjectId to let admin routes fall through)
router.get("/:id([0-9a-fA-F]{24})", isAuth, async (req, res, next) => {
  const admin = await resolveActiveAdmin(req.user);
  if (admin) {
    req.admin = admin;
    const { getOrderById: getAdminOrderById } = require("../controller/orderController");
    return getAdminOrderById(req, res, next);
  }
  return getOrderById(req, res, next);
});

//request refund for an order
router.put("/refund/:id", isAuth, requestRefund);

//#send email invoice to customer
router.post(
  "/customer/invoice",
  isAuth,
  emailVerificationLimit,
  sendEmailInvoiceToCustomer
);

module.exports = router;
