const dns = require("node:dns/promises");
dns.setServers(["8.8.8.8", "1.1.1.1"]);

require("../config/env");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const path = require("path");
// const http = require("http");
// const { Server } = require("socket.io");

const { connectDB } = require("../config/db");
const searchService = require("../services/searchService");
const productRoutes = require("../routes/productRoutes");
const customerRoutes = require("../routes/customerRoutes");
const adminRoutes = require("../routes/adminRoutes");
const orderRoutes = require("../routes/orderRoutes");
const customerOrderRoutes = require("../routes/customerOrderRoutes");
const categoryRoutes = require("../routes/categoryRoutes");
const brandRoutes = require("../routes/brandRoutes");
const couponRoutes = require("../routes/couponRoutes");
const returnRequestRoutes = require("../routes/returnRequestRoutes");
const referralRoutes = require("../routes/referralRoutes");
const attributeRoutes = require("../routes/attributeRoutes");
const settingRoutes = require("../routes/settingRoutes");
const currencyRoutes = require("../routes/currencyRoutes");
const languageRoutes = require("../routes/languageRoutes");
const notificationRoutes = require("../routes/notificationRoutes");
const shiprocketRoutes = require("../routes/shiprocketRoutes");
const taxRoutes = require("../routes/taxRoutes");
const reviewRoutes = require("../routes/reviewRoutes");
const faqRoutes = require("../routes/faqRoutes");
const prescriptionRoutes = require("../routes/prescriptionRoutes");
const testimonialRoutes = require("../routes/testimonialRoutes");
const locationRoutes = require("../routes/locationRoutes");
const refundRoutes = require("../routes/refundRoutes");
const pushNotificationRoutes = require("../routes/pushNotificationRoutes");
const customerNotificationRoutes = require("../routes/customerNotificationRoutes");
const webhookRoutes = require("../routes/webhookRoutes");

const { isAuth, isAdmin } = require("../config/auth");

const isMongoNetworkError = (reason) => {
  const msg = reason?.message || String(reason || "");
  return (
    reason?.name === "MongoNetworkError" ||
    reason?.name === "AggregateError" ||
    msg.includes("MongoNetworkError") ||
    msg.includes("ETIMEDOUT") ||
    msg.includes("ECONNREFUSED") ||
    msg.includes("connection timed out")
  );
};

process.on("unhandledRejection", (reason) => {
  if (isMongoNetworkError(reason)) {
    console.error(
      "⚠️ MongoDB network error (non-fatal):",
      reason?.message || reason,
    );
    return;
  }

  console.error("Unhandled promise rejection:", reason);
});
// const {
//   getGlobalSetting,
//   getStoreCustomizationSetting,
// } = require("../lib/notification/setting");

connectDB().catch((err) => {
  console.error(
    "⚠️  MongoDB connection failed — server will still start but DB operations will fail.",
    err.message,
  );
});

searchService.ensureIndexExists().catch((err) => {
  console.warn("⚠️  Elasticsearch index check deferred:", err.message);
});

const app = express();

// We are using this for the express-rate-limit middleware
// See: https://github.com/nfriedly/express-rate-limit
// app.enable('trust proxy');
app.set("trust proxy", 1);

// CORS configuration - allow frontend domain + localhost for dev
const allowedOrigins = process.env.FRONTEND_URL
  ? [
    process.env.FRONTEND_URL,
    process.env.ADMIN_URL,
    process.env.STORE_URL,
    "https://farmacykart.com",
    "https://www.farmacykart.com",
    "https://admin.farmacykart.com",
    "https://api.farmacykart.com",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:3001",
    "http://127.0.0.1:3001",
    "http://localhost:4100",
    "http://127.0.0.1:4100",
    "http://localhost:5055",
    "http://127.0.0.1:5055",
    "exp://192.168.1.6:8081",
    "exp://192.168.1.6:8082",
    "http://localhost:5000",
    "http://localhost:8092"

  ].filter(Boolean)
  : [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:4100",
    "http://127.0.0.1:4100",
    "http://localhost:5055",
    "*",
  ];

const normalizedAllowedOrigins = new Set(
  allowedOrigins.map((o) => String(o).trim().replace(/\/+$/, ""))
);

const corsOptions = {
  origin: function (origin, callback) {
    if (!origin || normalizedAllowedOrigins.has("*")) {
      return callback(null, true);
    }
    const normalizedOrigin = String(origin).trim().replace(/\/+$/, "");
    if (normalizedAllowedOrigins.has(normalizedOrigin)) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
  credentials: true,
};

app.options("*", cors(corsOptions)); // include before other routes
app.use(cors(corsOptions));

app.use(
  express.json({
    limit: "10mb",
    verify: (req, res, buf) => {
      if (buf && buf.length) {
        req.rawBody = buf.toString("utf8");
      }
    },
  })
); // Increased for review images; preserves rawBody for webhook HMAC verification
app.use(express.urlencoded({ limit: "10mb", extended: true }));
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    crossOriginEmbedderPolicy: false,
  }),
);

//root route
app.get("/", (req, res) => {
  res.send("App works properly!");
});

// Short redirect for QR codes (keeps QR content small)
// Example: http://localhost:8090/o/69819e2bff190a2118afe968  ->  http://localhost:3000/order/69819e2bff190a2118afe968

app.get("/o/:id", (req, res) => {
  const defaultStoreUrl =
    process.env.NODE_ENV === "production"
      ? "https://farmacykart.com"
      : "http://localhost:3000";
  const frontendBaseUrl = (
    process.env.FRONTEND_URL ||
    process.env.STORE_URL ||
    defaultStoreUrl
  )
    .split(",")[0]
    .trim()
    .replace(/\/+$/, "");
  return res.redirect(302, `${frontendBaseUrl}/order/${req.params.id}`);
});

//this for route will need for store front, also for admin dashboard
app.use("/api/products", productRoutes);
app.use("/api/category", categoryRoutes);
app.use("/api/coupon", couponRoutes);
app.use("/api/tax", taxRoutes);
app.use("/api/customer", customerRoutes);
app.use("/api/order", customerOrderRoutes);
app.use("/api/order", orderRoutes);
app.use("/api/attributes", attributeRoutes);
app.use("/api/setting", settingRoutes);
app.use("/api/currency", currencyRoutes);
app.use("/api/language", languageRoutes);
app.use("/api/notification", notificationRoutes);
app.use("/api/shiprocket", shiprocketRoutes);
app.use("/api/brand", brandRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/faqs", faqRoutes);
app.use("/api/prescriptions", prescriptionRoutes);
app.use("/api/testimonials", testimonialRoutes);
app.use("/api/location", locationRoutes);
app.use("/api/refund", refundRoutes);
app.use("/api/push-notification", pushNotificationRoutes);
app.use("/api/customer-notifications", customerNotificationRoutes);
app.use("/api/webhooks", webhookRoutes);
app.use("/api/webhook", webhookRoutes);
app.use("/api/return-request", returnRequestRoutes);
app.use("/api/referral", referralRoutes);
//if you not use admin dashboard then these two route will not needed.
app.use("/api/admin", adminRoutes);
app.use("/api/orders", orderRoutes);

// Use express's default error handling middleware
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  res.status(400).json({ message: err.message });
});

// Serve static files from the "public" directory
app.use("/static", express.static(path.join(__dirname, "../public")));

// Serve logo and other brand assets from the public directory
app.use("/logo", express.static(path.join(__dirname, "../public/logo")));

// Serve uploaded files (e.g., wholesaler documents)
app.use("/uploads", express.static(path.join(__dirname, "../uploads")));

// 404 Handler for undefined routes
app.use((req, res) => {
  console.log(`404 - Route Not Found: ${req.method} ${req.originalUrl}`);
  res.status(404).json({
    message: `Route ${req.originalUrl} not found`,
  });
});

const PORT = process.env.PORT || 5000;

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`server running on port ${PORT}`);
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `\nPort ${PORT} is already in use. Stop the other backend process first:\n` +
      `  netstat -ano | findstr :${PORT}\n` +
      `  taskkill /PID <pid> /F\n` +
      `Then run: npm run dev\n`,
    );
    process.exit(1);
  }
  console.error("Server error:", err);
  process.exit(1);
});
