const axios = require("axios");
require("dotenv").config();

/**
 * Utility to send SMS/WhatsApp notifications via MSG91 Flow API.
 */
const sendSMS = async (to, message, variables = {}) => {
  try {
    const authKey = process.env.MSG91_AUTH_KEY;
    const templateId = process.env.MSG91_TEMPLATE_ID;
    const senderId = process.env.MSG91_SENDER_ID || "AQUFRM";

    if (!authKey || !templateId) {
      if (process.env.NODE_ENV === "production") {
        console.error("[SMS] MSG91 credentials missing in production.");
        return false;
      }
      console.warn("\n==================================================");
      console.warn("📱 [SMS SANDBOX MODE] MSG91 credentials missing in .env.");
      console.warn(`👉 To: ${to}`);
      console.warn(`👉 Message: ${message || JSON.stringify(variables)}`);
      console.warn("==================================================\n");
      return true;
    }

    let mobile = String(to || "").replace(/\D/g, "");
    if (mobile.length === 10) {
      mobile = "91" + mobile;
    }

    const payload = {
      template_id: templateId,
      sender: senderId,
      short_url: "1",
      recipients: [
        {
          mobiles: mobile,
          ...variables,
          ...(Object.keys(variables).length === 0 ? { message: message } : {}),
        },
      ],
    };

    console.log(`[MSG91] Flow SMS to ${mobile}...`);

    const response = await axios.post("https://api.msg91.com/api/v5/flow/", payload, {
      headers: {
        authkey: authKey,
        "content-type": "application/json",
      },
      timeout: 10000,
    });

    if (response.data && response.data.type === "success") {
      console.log(`[MSG91] Flow SMS sent to ${mobile}`);
      return true;
    }

    console.error("[MSG91] Flow API error:", JSON.stringify(response.data, null, 2));
    return false;
  } catch (error) {
    if (error.response) {
      console.error(
        "[MSG91] Flow SMS failed:",
        error.response.status,
        JSON.stringify(error.response.data, null, 2)
      );
    } else {
      console.error("[MSG91] Flow SMS failed:", error.message);
    }
    return false;
  }
};

/** Send 4-digit login OTP via MSG91 Flow API (matching SMS > Templates ##OTP##) */
const sendLoginOtpSms = async (to, otp) => {
  const authKey = process.env.MSG91_AUTH_KEY;
  const templateId = process.env.MSG91_OTP_TEMPLATE_ID || process.env.MSG91_TEMPLATE_ID;
  const senderId = process.env.MSG91_SENDER_ID || "AQUFRM";

  if (!authKey || !templateId) {
    if (process.env.NODE_ENV === "production") {
      console.error("[MSG91] Credentials missing in production.");
      return { ok: false, error: "MSG91 credentials missing in production." };
    }
    console.warn("\n==================================================");
    console.warn("📱 [SMS SANDBOX MODE] MSG91 credentials missing in .env.");
    console.warn(`👉 To: ${to}`);
    console.warn(`👉 Login OTP: ${otp}`);
    console.warn(`👉 Valid for: 10 minutes`);
    console.warn("==================================================\n");
    return { ok: true, channel: "sandbox", simulated: true };
  }

  try {
    let mobile = String(to || "").replace(/\D/g, "");
    if (mobile.length === 10) mobile = "91" + mobile;
    if (!mobile.startsWith("91") && mobile.length > 10) {
      mobile = mobile.replace(/^0+/, "");
    }

    console.log(`[MSG91] Sending login OTP to ${mobile}...`);

    // Use Flow API directly - matches template created under MSG91 SMS > Templates
    const flowPayload = {
      template_id: templateId,
      sender: senderId,
      short_url: "0",
      recipients: [
        {
          mobiles: mobile,
          OTP: String(otp),
          otp: String(otp),
          VAR1: String(otp),
        },
      ],
    };

    const flowResponse = await axios.post("https://api.msg91.com/api/v5/flow/", flowPayload, {
      headers: {
        authkey: authKey,
        "content-type": "application/json",
      },
      timeout: 10000,
    });

    const flowData = flowResponse.data || {};
    if (flowData.type === "success") {
      console.log(`[MSG91] Login OTP Flow SMS sent to ${mobile} | OTP Code: ${otp}`, flowData.request_id || flowData.message || "");
      return { ok: true, requestId: flowData.request_id || flowData.message };
    }

    console.warn("[MSG91] Flow API returned non-success, attempting OTP API fallback:", flowData);

    // Fallback to OTP API if Flow returns non-success
    const otpPayload = {
      template_id: templateId,
      mobile,
      otp: String(otp),
      otp_length: 4,
      otp_expiry: 10,
    };

    const otpResponse = await axios.post("https://control.msg91.com/api/v5/otp", otpPayload, {
      headers: {
        authkey: authKey,
        "content-type": "application/json",
      },
      timeout: 10000,
    });

    const otpData = otpResponse.data || {};
    if (otpData.type === "success") {
      console.log(`[MSG91] Login OTP sent via OTP API to ${mobile} | OTP Code: ${otp}`, otpData.request_id || "");
      return { ok: true, requestId: otpData.request_id };
    }

    console.error("[MSG91] Login OTP API rejected:", JSON.stringify(otpData, null, 2));
    return { ok: false, error: otpData.message || flowData.message || "MSG91 rejected OTP request" };
  } catch (error) {
    const detail = error.response?.data || error.message;
    console.error("[MSG91] Login OTP SMS failed:", JSON.stringify(detail, null, 2));
    return { ok: false, error: typeof detail === "string" ? detail : detail?.message || "SMS send failed" };
  }
};

module.exports = { sendSMS, sendLoginOtpSms };
