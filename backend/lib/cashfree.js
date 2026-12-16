const axios = require("axios");
const crypto = require("crypto");
const { getRealEmail, normalizePhone } = require("./customer-profile-validation");

const CASHFREE_API_VERSION = "2023-08-01";

/**
 * Resolve active Cashfree configuration from env vars with storeSetting fallback for status.
 * Secret key stays server-side (.env takes priority and is never returned by public settings).
 */
const resolveCashfreeConfig = (storeSettingObj = null) => {
  if (!process.env.CASHFREE_APP_ID || !process.env.CASHFREE_SECRET_KEY) {
    try {
      const path = require("path");
      require("dotenv").config({ path: path.resolve(__dirname, "..", ".env") });
    } catch (_) {}
  }

  const s = storeSettingObj?.setting || storeSettingObj || {};
  const appId = String(process.env.CASHFREE_APP_ID || s.cashfree_app_id || "").trim();
  const secretKey = String(process.env.CASHFREE_SECRET_KEY || s.cashfree_secret_key || "").trim();
  const rawEnv = String(process.env.CASHFREE_ENV || s.cashfree_env || "sandbox").trim().toLowerCase();
  const env = rawEnv === "production" || rawEnv === "prod" ? "production" : "sandbox";

  const hasCredentials = Boolean(appId && secretKey);
  const explicitStatus = s.cashfree_status;
  const enabled =
    explicitStatus === false
      ? false
      : explicitStatus === true
        ? hasCredentials
        : hasCredentials;

  return {
    appId,
    secretKey,
    env,
    hasCredentials,
    enabled,
  };
};

const getCashfreeBaseUrl = (env) =>
  env === "production"
    ? "https://api.cashfree.com/pg"
    : "https://sandbox.cashfree.com/pg";

const sanitizeCashfreeCustomerPhone = (phone) => {
  const normalized = normalizePhone(phone);
  return normalized && normalized.length === 10 ? normalized : "9999999999";
};

const sanitizeCashfreeCustomerEmail = (email, customerId) => {
  const valid = getRealEmail(email);
  return valid || `customer.${String(customerId || "guest").replace(/[^a-zA-Z0-9]/g, "")}@farmacykart.com`;
};

const cashfreeApiRequest = async ({ method, path, data, config }) => {
  if (!config?.appId || !config?.secretKey) {
    throw new Error("Cashfree API credentials are not configured on the server.");
  }

  const baseUrl = getCashfreeBaseUrl(config.env);
  const response = await axios({
    method,
    url: `${baseUrl}${path}`,
    data,
    headers: {
      "x-client-id": config.appId,
      "x-client-secret": config.secretKey,
      "x-api-version": CASHFREE_API_VERSION,
      "Content-Type": "application/json",
    },
    timeout: 15000,
  });

  return response.data;
};

/** Create a Cashfree PG order and return session details. */
const createCashfreeOrder = async (payload, config) =>
  cashfreeApiRequest({
    method: "post",
    path: "/orders",
    data: payload,
    config,
  });

/** Fetch authoritative order details from Cashfree servers. */
const fetchCashfreeOrder = async (cfOrderId, config) =>
  cashfreeApiRequest({
    method: "get",
    path: `/orders/${encodeURIComponent(cfOrderId)}`,
    config,
  });

/** Fetch payment transactions attempted for a Cashfree order. */
const fetchCashfreeOrderPayments = async (cfOrderId, config) =>
  cashfreeApiRequest({
    method: "get",
    path: `/orders/${encodeURIComponent(cfOrderId)}/payments`,
    config,
  });

/**
 * Verify Cashfree webhook HMAC-SHA256 signature using timestamp + raw request body.
 */
const verifyCashfreeWebhookSignature = ({ rawBody, timestamp, signature }, secretKey) => {
  if (!rawBody || !timestamp || !signature) {
    return { valid: false, message: "Missing Cashfree webhook signature headers or body." };
  }
  if (!secretKey) {
    return { valid: false, message: "Cashfree secret key is not configured." };
  }

  const expectedSignature = crypto
    .createHmac("sha256", secretKey)
    .update(`${timestamp}${rawBody}`)
    .digest("base64");

  const sigBuf = Buffer.from(String(signature), "utf8");
  const expectedBuf = Buffer.from(expectedSignature, "utf8");

  if (
    sigBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(sigBuf, expectedBuf)
  ) {
    return { valid: false, message: "Invalid Cashfree webhook signature." };
  }

  return { valid: true };
};

module.exports = {
  CASHFREE_API_VERSION,
  resolveCashfreeConfig,
  getCashfreeBaseUrl,
  sanitizeCashfreeCustomerPhone,
  sanitizeCashfreeCustomerEmail,
  createCashfreeOrder,
  fetchCashfreeOrder,
  fetchCashfreeOrderPayments,
  verifyCashfreeWebhookSignature,
};
