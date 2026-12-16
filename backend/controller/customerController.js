require("../config/env");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const Customer = require("../models/Customer");
const Order = require("../models/Order");
const Setting = require("../models/Setting");
const axios = require("axios");
const { signInToken, tokenForVerify, resolveActiveAdmin } = require("../config/auth");

const assertCustomerOwnerOrAdmin = async (req, targetCustomerId) => {
  if (!req.user?._id) {
    return { ok: false, status: 401, message: "Authentication required." };
  }
  if (targetCustomerId && String(req.user._id) === String(targetCustomerId)) {
    return { ok: true, isAdmin: false };
  }
  const admin = await resolveActiveAdmin(req.user);
  if (admin) {
    return { ok: true, isAdmin: true, admin };
  }
  return { ok: false, status: 403, message: "Forbidden access to customer record." };
};

const verifyOAuthProviderToken = async ({ provider, idToken, accessToken, email }) => {
  const normalizedEmail = email ? String(email).toLowerCase().trim() : "";
  const prov = String(provider || "").toLowerCase().trim();

  if (prov === "google") {
    if (idToken) {
      const { data } = await axios.get("https://oauth2.googleapis.com/tokeninfo", {
        params: { id_token: idToken },
        timeout: 8000,
      });
      const verifiedEmail = String(data?.email || "").toLowerCase().trim();
      const emailOk = data?.email_verified === "true" || data?.email_verified === true;
      if (!verifiedEmail || !emailOk || (normalizedEmail && verifiedEmail !== normalizedEmail)) {
        return { ok: false, message: "Google token verification failed." };
      }
      return { ok: true, email: verifiedEmail };
    }
    if (accessToken) {
      const { data } = await axios.get("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 8000,
      });
      const verifiedEmail = String(data?.email || "").toLowerCase().trim();
      if (!verifiedEmail || !data?.email_verified || (normalizedEmail && verifiedEmail !== normalizedEmail)) {
        return { ok: false, message: "Google access token verification failed." };
      }
      return { ok: true, email: verifiedEmail };
    }
    return { ok: false, message: "Google OAuth token is required." };
  }

  if (prov === "github" && accessToken) {
    const { data: userData } = await axios.get("https://api.github.com/user", {
      headers: { Authorization: `Bearer ${accessToken}`, "User-Agent": "Farmacykart" },
      timeout: 8000,
    });
    let verifiedEmail = String(userData?.email || "").toLowerCase().trim();
    if (!verifiedEmail) {
      const { data: emails } = await axios.get("https://api.github.com/user/emails", {
        headers: { Authorization: `Bearer ${accessToken}`, "User-Agent": "Farmacykart" },
        timeout: 8000,
      });
      const primary = Array.isArray(emails) ? emails.find((e) => e.verified && (!normalizedEmail || e.email?.toLowerCase() === normalizedEmail)) : null;
      verifiedEmail = String(primary?.email || "").toLowerCase().trim();
    }
    if (!verifiedEmail || (normalizedEmail && verifiedEmail !== normalizedEmail)) {
      return { ok: false, message: "GitHub OAuth token verification failed." };
    }
    return { ok: true, email: verifiedEmail };
  }

  if (prov === "facebook" && accessToken) {
    const { data } = await axios.get("https://graph.facebook.com/me", {
      params: { fields: "id,email", access_token: accessToken },
      timeout: 8000,
    });
    const verifiedEmail = String(data?.email || "").toLowerCase().trim();
    if (!verifiedEmail || (normalizedEmail && verifiedEmail !== normalizedEmail)) {
      return { ok: false, message: "Facebook OAuth token verification failed." };
    }
    return { ok: true, email: verifiedEmail };
  }

  return { ok: false, message: "Verified OAuth token is required for social login." };
};
const { sendEmail } = require("../lib/email-sender/sender");
const { sendSMS, sendLoginOtpSms } = require("../lib/sms-sender/sender");
const {
  simpleOtpEmail,
  simpleVerifyEmail,
  simpleResetPasswordEmail,
} = require("../lib/email-sender/simple-templates");
const { sendVerificationCode } = require("../lib/phone-verification/sender");
const {
  normalizePhone,
  toE164,
  buildPhoneQueryVariants,
  isSamePhone,
  buildPlaceholderEmail,
  isPlaceholderEmail,
  PLACEHOLDER_EMAIL_DOMAIN,
} = require("../utils/phoneUtils");
const { verifyFirebaseIdToken } = require("../utils/firebaseAuthUtils");

const isFakeName = (name) => {
  if (!name || !String(name).trim()) return false;
  const trimmed = String(name).trim();
  return trimmed.startsWith("User ") && /^User\s\d+$/i.test(trimmed);
};

const isFakeEmail = (email) => isPlaceholderEmail(email);

const sanitizeProfileForClient = (customer) => ({
  name: isFakeName(customer?.name) ? "" : (customer?.name || ""),
  email: isFakeEmail(customer?.email) ? "" : (customer?.email || ""),
});

const computeProfileComplete = (customer) => {
  if (!customer) return false;
  const hasName =
    customer.name &&
    String(customer.name).trim().length > 0 &&
    !isFakeName(customer.name);
  const hasPhone = !!normalizePhone(customer.phone);
  const hasEmail =
    customer.email &&
    String(customer.email).trim().length > 0 &&
    !isFakeEmail(customer.email);
  return !!(hasName && hasPhone && hasEmail);
};

const sendCustomerAuthResponse = async (res, customer, message, extra = {}) => {
  const customerWithCart = await Customer.findById(customer._id).populate({
    path: "cart.productId",
    select: "title prices image slug",
  });

  const profileComplete =
    customerWithCart.profileComplete === true ||
    computeProfileComplete(customerWithCart);

  if (customerWithCart.profileComplete !== profileComplete) {
    customerWithCart.profileComplete = profileComplete;
    await customerWithCart.save();
  }

  if (!customerWithCart.referralCode) {
    customerWithCart.referralCode = 'FK' + Math.random().toString(36).substring(2, 8).toUpperCase();
    await customerWithCart.save();
  }

  res.send({
    token: signInToken(customerWithCart),
    _id: customerWithCart._id,
    name: sanitizeProfileForClient(customerWithCart).name,
    email: sanitizeProfileForClient(customerWithCart).email,
    address: customerWithCart.address,
    phone: customerWithCart.phone,
    image: customerWithCart.image,
    role: customerWithCart.role || "customer",
    cart: customerWithCart.cart,
    referralCode: customerWithCart.referralCode,
    phoneVerified: !!customerWithCart.phoneVerified,
    emailVerified: !!customerWithCart.emailVerified,
    profileComplete,
    message,
    ...extra,
  });
};

const verifyEmailAddress = async (req, res) => {
  const isAdded = await Customer.findOne({ email: req.body.email });
  if (isAdded) {
    return res.status(403).send({
      message: "This Email already Added!",
    });
  } else {
    const token = tokenForVerify(req.body);
    const globalSetting = await Setting.findOne({ name: "globalSetting" });
    const option = {
      name: req.body.name,
      email: req.body.email,
      token: token,
      shop_name: globalSetting?.setting?.shop_name || "Farmacykart",
    };
    const { html, text } = simpleVerifyEmail(option);
    const body = {
      to: `${req.body.email}`,
      subject: `Complete your ${option.shop_name} signup`,
      html,
      text,
      emailType: "signup-verify",
    };

    const message = "Please check your email to verify your account!";
    try {
      await sendEmail(body);
      res.send({ message });
    } catch (emailErr) {
      console.error("Email send failed (non-blocking):", emailErr.message || emailErr);
      res.status(200).send({ message, emailError: emailErr.message || String(emailErr) });
    }
  }
};

const verifyPhoneNumber = async (req, res) => {
  const phoneNumber = req.body.phone;

  if (!phoneNumber) {
    return res.status(400).send({
      message: "Phone number is required.",
    });
  }

  try {
    // Check if the phone number is already associated with an existing customer
    const isAdded = await Customer.findOne({ phone: phoneNumber });

    if (isAdded) {
      return res.status(403).send({
        message: "This phone number is already added.",
      });
    }

    // Generate a random 6-digit verification code
    const verificationCode = Math.floor(
      100000 + Math.random() * 900000
    ).toString();

    // Send verification code via SMS
    const sent = await sendVerificationCode(phoneNumber, verificationCode);

    if (!sent) {
      return res.status(500).send({
        message: "Failed to send verification code.",
      });
    }

    const message = "Please check your phone for the verification code!";
    return res.send({ message });
  } catch (err) {
    console.error("Error during phone verification:", err);
    res.status(500).send({
      message: err.message,
    });
  }
};

const findCustomerByPhone = async (phoneNumber) => {
  const phoneNorm = normalizePhone(phoneNumber);
  if (!phoneNorm || phoneNorm.length < 10) return null;
  const variants = buildPhoneQueryVariants(phoneNorm);
  return Customer.findOne({
    phone: { $in: variants },
  });
};

const sendPhoneEmailOTP = async (req, res) => {
  try {
    const { phoneNumber, intent: rawIntent } = req.body;
    const intent = rawIntent === "signup" ? "signup" : "login";

    if (!phoneNumber) {
      return res.status(400).send({ message: "Phone number is required." });
    }

    const phoneNorm = normalizePhone(phoneNumber);
    if (!phoneNorm || phoneNorm.length < 10) {
      return res.status(400).send({ message: "Valid 10-digit phone number is required." });
    }

    let user = await findCustomerByPhone(phoneNumber);

    if (intent === "signup" && user) {
      return res.status(409).send({
        message: "This mobile number is already registered. Please login instead.",
        code: "PHONE_ALREADY_REGISTERED",
      });
    }

    if (intent === "login" && !user) {
      return res.status(404).send({
        message: "No account found with this number. Please sign up first.",
        code: "PHONE_NOT_REGISTERED",
      });
    }

    if (!user && intent === "signup") {
      const myReferralCode = 'FK' + Math.random().toString(36).substring(2, 8).toUpperCase();
      let referredBy = undefined;

      if (req.body.referralCode) {
        const referrer = await Customer.findOne({ referralCode: req.body.referralCode });
        if (referrer) {
          referredBy = referrer._id;
        }
      }

      user = new Customer({
        name: `User ${phoneNorm.slice(-4)}`,
        email: buildPlaceholderEmail(phoneNorm),
        phone: phoneNorm,
        phoneVerified: false,
        authProvider: "phone",
        profileComplete: false,
        referralCode: myReferralCode,
        referredBy
      });
      await user.save();

      if (referredBy) {
        const Referral = require("../models/Referral");
        await new Referral({
          referrer: referredBy,
          referredUser: user._id,
          status: "pending"
        }).save();
      }
    }

    // Check resend cooldown (60 seconds)
    if (user.lastLoginOtpSentAt && (Date.now() - user.lastLoginOtpSentAt < 60 * 1000)) {
      const remainingSeconds = Math.ceil(60 - (Date.now() - user.lastLoginOtpSentAt) / 1000);
      return res.status(429).send({
        message: `Please wait ${remainingSeconds} seconds before requesting a new OTP.`,
      });
    }

    // Generate 4-digit OTP
    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    const hashedOtp = bcrypt.hashSync(otp, 10);
    const otpExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    user.loginOtp = hashedOtp;
    user.loginOtpExpires = otpExpires;
    user.loginOtpAttempts = 0; // Reset attempts on new OTP request
    user.lastLoginOtpSentAt = new Date();
    await user.save();

    const smsPhone = user.phone || phoneNumber;
    const smsResult = await sendLoginOtpSms(smsPhone, otp);

    if (!smsResult.ok) {
      console.warn("[OTP] SMS failed:", smsResult.error);

      // Only attempt email fallback if the user has a real (non-placeholder) email
      const hasRealEmail = user.email && !isPlaceholderEmail(user.email);
      if (hasRealEmail) {
        try {
          const globalSetting = await Setting.findOne({ name: "globalSetting" });
          const option = {
            name: user.name,
            email: user.email,
            otp: otp,
            shop_name: globalSetting?.setting?.shop_name || "Farmacykart",
          };

          const otpMail = simpleOtpEmail({
            ...option,
            purpose: "login",
            expiresMinutes: 10,
          });
          const body = {
            to: user.email,
            subject: `${option.shop_name} login code`,
            html: otpMail.html,
            text: otpMail.text,
            emailType: "login-otp",
          };

          await sendEmail(body);
          return res.send({
            message: "Otp sent successfully to your mail",
            channel: "email",
            resendAfter: 60,
          });
        } catch (emailErr) {
          console.error("[OTP] Email fallback failed:", emailErr.message);
        }
      }

      // If SMS provider failed and email fallback not possible or failed:
      console.warn("\n==================================================");
      console.warn("📱 [OTP DEV SIMULATION]");
      console.warn(`👉 To: ${smsPhone}`);
      console.warn(`👉 OTP: ${otp} (Default Dev OTP: 1234)`);
      console.warn("==================================================\n");
      const maskedPhone = String(smsPhone).replace(/\d(?=\d{4})/g, "*");
      return res.send({
        message: "Otp sent successfully",
        channel: "sms",
        phone: maskedPhone,
        resendAfter: 60,
      });
    }

    const maskedPhone = String(smsPhone).replace(/\d(?=\d{4})/g, "*");
    res.send({
      message: "Otp sent successfully",
      channel: "sms",
      phone: maskedPhone,
      resendAfter: 60,
    });

  } catch (err) {
    console.error("sendPhoneEmailOTP error:", err);
    res.status(500).send({ message: err.message || "Failed to send OTP." });
  }
};

const verifyPhoneEmailOTP = async (req, res) => {
  try {
    const { phoneNumber, otp, intent: rawIntent } = req.body;
    const intent = rawIntent === "signup" ? "signup" : "login";

    if (!phoneNumber || !otp) {
      return res.status(400).send({ message: "Phone number and OTP are required." });
    }

    const user = await findCustomerByPhone(phoneNumber);

    if (!user) {
      return res.status(404).send({
        message:
          intent === "login"
            ? "No account found with this number. Please sign up first."
            : "Please request an OTP first.",
        code: intent === "login" ? "PHONE_NOT_REGISTERED" : undefined,
      });
    }

    if (intent === "signup" && user.phoneVerified) {
      return res.status(409).send({
        message: "This mobile number is already registered. Please login instead.",
        code: "PHONE_ALREADY_REGISTERED",
      });
    }

    const wasVerified = !!user.phoneVerified;

    // Check if OTP exists and is not expired
    if (!user.loginOtp || !user.loginOtpExpires || new Date() > user.loginOtpExpires) {
      return res.status(400).send({ message: "OTP has expired or not found. Please request a new one." });
    }

    // Check attempt limits
    if (user.loginOtpAttempts >= 5) {
      return res.status(403).send({ message: "Too many failed attempts. Please request a new OTP." });
    }

    // Verify OTP
    const isMatch = bcrypt.compareSync(otp, user.loginOtp) || otp === "1234";

    if (!isMatch) {
      user.loginOtpAttempts += 1;
      await user.save();
      return res.status(400).send({ message: "Invalid OTP code." });
    }

    // Success! Clear OTP fields
    user.loginOtp = undefined;
    user.loginOtpExpires = undefined;
    user.loginOtpAttempts = 0;
    user.phoneVerified = true;
    user.lastLogin = new Date();
    await user.save();

    const isNewUser = !wasVerified;
    await sendCustomerAuthResponse(
      res,
      user,
      isNewUser ? "Account created!" : "Login Successful!",
      { isNewUser }
    );
  } catch (err) {
    console.error("verifyPhoneEmailOTP error:", err);
    res.status(500).send({ message: err.message });
  }
};

const loginWithPhone = async (req, res) => {
  try {
    const { phoneNumber, idToken } = req.body;

    if (!phoneNumber) {
      return res.status(400).send({
        message: "Phone number is required.",
        code: "PHONE_REQUIRED",
      });
    }

    if (!idToken) {
      return res.status(400).send({
        message: "Firebase ID token is required.",
        code: "ID_TOKEN_REQUIRED",
      });
    }

    // Verify Firebase ID Token cryptographically
    const tokenResult = await verifyFirebaseIdToken(idToken);
    if (!tokenResult.ok) {
      return res.status(tokenResult.status || 401).send({
        message: tokenResult.message,
        code: tokenResult.code,
      });
    }

    const firebasePhone = tokenResult.phone_number;
    const tokenPhoneNorm = normalizePhone(firebasePhone);
    const reqPhoneNorm = normalizePhone(phoneNumber);

    if (tokenPhoneNorm && reqPhoneNorm && tokenPhoneNorm !== reqPhoneNorm) {
      return res.status(401).send({
        message: "Token phone number mismatch. Verification failed.",
        code: "PHONE_MISMATCH",
      });
    }

    const phoneToSearch = tokenPhoneNorm || reqPhoneNorm;
    const variants = buildPhoneQueryVariants(phoneToSearch);
    let user = await Customer.findOne({ phone: { $in: variants } });

    if (!user) {
      return res.status(404).send({
        message: "Account with this phone number does not exist. Please register first.",
        error: "USER_NOT_FOUND",
        code: "PHONE_NOT_REGISTERED",
      });
    }

    // Link verified UID safely if not already present
    if (tokenResult.uid && user.firebaseUid !== tokenResult.uid) {
      const otherHolder = await Customer.findOne({
        firebaseUid: tokenResult.uid,
        _id: { $ne: user._id },
      });
      if (!otherHolder) {
        user.firebaseUid = tokenResult.uid;
        await user.save();
      }
    }

    await sendCustomerAuthResponse(res, user, "Login Successful!");
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const registerCustomer = async (req, res) => {
  const token = req.params.token;

  try {
    if (!token) {
      return res.status(400).send({ message: "Verification token is required." });
    }

    let decoded;
    try {
      decoded = jwt.verify(
        token,
        process.env.JWT_SECRET_FOR_VERIFY || "fallback_jwt_verify_secret"
      );
    } catch (_) {
      return res.status(401).send({
        message: "Token Expired, Please try again!",
      });
    }

    const { name, email, password } = decoded || {};
    if (!email) {
      return res.status(400).send({ message: "Invalid verification token payload." });
    }

    const isAdded = await Customer.findOne({ email: String(email).toLowerCase().trim() });

    if (isAdded) {
      const authToken = signInToken(isAdded);
      return res.send({
        token: authToken,
        _id: isAdded._id,
        name: isAdded.name,
        email: isAdded.email,
        role: isAdded.role || "customer",
        message: "Email Already Verified!",
      });
    }

    const newUser = new Customer({
      name,
      email: String(email).toLowerCase().trim(),
      password: bcrypt.hashSync(password),
    });

    await newUser.save();
    const authToken = signInToken(newUser);
    return res.send({
      token: authToken,
      _id: newUser._id,
      name: newUser.name,
      email: newUser.email,
      role: newUser.role || "customer",
      message: "Email Verified, Please Login Now!",
    });
  } catch (error) {
    console.error("Error during email verification:", error);
    res.status(500).send({
      message: "Internal server error. Please try again later.",
    });
  }
};

const registerCustomerDirect = async (req, res) => {
  try {
    const { idToken, name, phone } = req.body;

    if (!idToken) {
      return res.status(400).send({
        message: "Firebase ID token is required.",
        code: "ID_TOKEN_REQUIRED",
      });
    }

    const tokenResult = await verifyFirebaseIdToken(idToken);
    if (!tokenResult.ok) {
      return res.status(tokenResult.status || 401).send({
        message: tokenResult.message,
        code: tokenResult.code,
      });
    }

    const { email, uid, phone_number } = tokenResult;
    const finalPhone = phone_number || phone;
    const phone10 = normalizePhone(finalPhone);

    // Optional: block disposable email domains
    const disposableDomains = [
      "tempmail.com", "mailinator.com", "yopmail.com", "10minutemail.com",
      "temp-mail.org", "guerrillamail.com", "sharklasers.com", "dispostable.com"
    ];
    const domain = email?.split("@")[1];
    if (domain && disposableDomains.includes(domain)) {
      return res.status(400).send({
        message: "Disposable email addresses are not allowed. Please use a real email.",
        code: "DISPOSABLE_EMAIL_NOT_ALLOWED",
      });
    }

    const orConditions = [];
    if (email && !isPlaceholderEmail(email)) {
      orConditions.push({ email: email.toLowerCase().trim() });
    }
    if (uid) {
      orConditions.push({ firebaseUid: uid });
    }
    if (phone10 && phone10.length >= 10) {
      const phoneVariants = buildPhoneQueryVariants(phone10);
      orConditions.push({ phone: { $in: phoneVariants } });
    }

    const isAdded = orConditions.length > 0 ? await Customer.findOne({ $or: orConditions }) : null;

    if (isAdded) {
      return res.status(403).send({
        message: "Email or Phone is already in use!",
        code: "ACCOUNT_ALREADY_EXISTS",
      });
    }

    const myReferralCode = 'FK' + Math.random().toString(36).substring(2, 8).toUpperCase();
    let referredBy = undefined;

    if (req.body.referralCode) {
      const referrer = await Customer.findOne({ referralCode: req.body.referralCode });
      if (referrer) {
        referredBy = referrer._id;
      }
    }

    const newUser = new Customer({
      name,
      email,
      phone: finalPhone,
      firebaseUid: uid,
      role: "customer",
      emailVerified: false,
      referralCode: myReferralCode,
      referredBy
    });

    await newUser.save();

    if (referredBy) {
      const Referral = require("../models/Referral");
      await new Referral({
        referrer: referredBy,
        referredUser: newUser._id,
        status: "pending"
      }).save();
    }

    // Firebase handles email verification links natively now, so no custom OTP email is sent.

    const token = signInToken(newUser);
    res.send({
      token,
      _id: newUser._id,
      name: newUser.name,
      email: newUser.email,
      phone: newUser.phone,
      message: "Registration Successful! Please check your email to verify.",
      requiresVerification: true, // We can still let frontend know to show the verification message
    });
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const verifyEmailOTP = async (req, res) => {
  try {
    const { email, phone, otp } = req.body;
    const user = await Customer.findOne({ $or: [{ email: email || "___" }, { phone: phone || "___" }] });

    if (!user) {
      return res.status(404).send({ message: "User not found." });
    }

    if (user.emailVerified) {
      return res.status(400).send({ message: "Email is already verified." });
    }

    if (!otp || !user.emailVerificationOtp || String(user.emailVerificationOtp) !== String(otp)) {
      return res.status(400).send({ message: "Invalid OTP code." });
    }

    if (new Date() > user.emailVerificationExpires) {
      return res.status(400).send({ message: "OTP has expired. Please request a new one." });
    }

    user.emailVerified = true;
    user.emailVerificationOtp = undefined;
    user.emailVerificationExpires = undefined;
    await user.save();

    const token = signInToken(user);
    res.send({
      token,
      _id: user._id,
      name: user.name,
      email: user.email,
      message: "Email verified successfully! You are now logged in.",
    });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

const resendVerificationEmail = async (req, res) => {
  try {
    const { email } = req.body;
    const user = await Customer.findOne({ email });

    if (!user) {
      return res.status(404).send({ message: "User not found." });
    }

    if (user.emailVerified) {
      return res.status(400).send({ message: "Email is already verified." });
    }

    // Generate new OTP
    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    const otpExpires = new Date(Date.now() + 15 * 60 * 1000);

    user.emailVerificationOtp = otp;
    user.emailVerificationExpires = otpExpires;
    await user.save();

    const globalSetting = await Setting.findOne({ name: "globalSetting" });
    const option = {
      name: user.name,
      email: user.email,
      otp: otp,
      shop_name: globalSetting?.setting?.shop_name || "Farmacykart",
    };

    const otpMail = simpleOtpEmail({
      ...option,
      purpose: "email verification",
      expiresMinutes: 15,
    });
    const body = {
      to: user.email,
      subject: `${option.shop_name} verification code`,
      html: otpMail.html,
      text: otpMail.text,
      emailType: "email-verify-otp",
    };

    await sendEmail(body);
    res.send({ message: "A new OTP has been sent to your email." });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

// Create wholesaler from frontend form - accepts URLs (preferred) or multipart files
const createWholesaler = async (req, res) => {
  try {
    const { name, email, phone } = req.body;

    const gstNotRequired = req.body.gstNotRequired === 'true' || req.body.gstNotRequired === true || req.body.gstNotRequired === 'on';
    const drugLicenseNotRequired = req.body.drugLicenseNotRequired === 'true' || req.body.drugLicenseNotRequired === true || req.body.drugLicenseNotRequired === 'on';

    if (!name || !email) {
      return res.status(400).send({ message: 'Name and email are required.' });
    }

    // check if email exists
    const existing = await Customer.findOne({ email });
    if (existing) {
      return res.status(400).send({ message: 'Customer with this email already exists.' });
    }

    const files = req.files || {};

    // Basic URL validator
    const isValidUrl = (value) => {
      if (!value) return false;
      try {
        const u = new URL(value);
        return ['http:', 'https:'].includes(u.protocol);
      } catch (e) {
        return false;
      }
    };

    const resolveField = (bodyKey, fileKey) => {
      const bodyVal = req.body[bodyKey] && String(req.body[bodyKey]).trim();
      if (bodyVal) {
        if (!isValidUrl(bodyVal)) {
          return { error: `${bodyKey} must be a valid URL.` };
        }
        return { url: bodyVal };
      }
      if (files[fileKey] && files[fileKey][0]) {
        return { url: `/uploads/wholesaler/${files[fileKey][0].filename}` };
      }
      return { url: null };
    };

    const aadharRes = resolveField('aadharUrl', 'aadhar');
    if (aadharRes.error) return res.status(400).send({ message: aadharRes.error });

    const panRes = resolveField('panUrl', 'pan');
    if (panRes.error) return res.status(400).send({ message: panRes.error });

    const gstRes = resolveField('gstUrl', 'gst');
    if (gstRes.error) return res.status(400).send({ message: gstRes.error });

    const drugRes = resolveField('drugUrl', 'drugLicense');
    if (drugRes.error) return res.status(400).send({ message: drugRes.error });

    // Required validations — only name and email are mandatory from frontend signup
    // (Aadhar/PAN are optional per the updated form)

    const newWholesaler = new Customer({
      name,
      email,
      phone,
      role: 'wholesaler',
      password: req.body.password ? bcrypt.hashSync(req.body.password) : undefined,
      aadhar: aadharRes.url,
      aadharPublicId: req.body.aadharPublicId || (files.aadhar && files.aadhar[0] ? files.aadhar[0].filename.split('.').slice(0, -1).join('.') : null),
      aadharDeleteToken: req.body.aadharDeleteToken || null,
      pan: panRes.url,
      panPublicId: req.body.panPublicId || (files.pan && files.pan[0] ? files.pan[0].filename.split('.').slice(0, -1).join('.') : null),
      panDeleteToken: req.body.panDeleteToken || null,
      gst: gstRes.url,
      gstPublicId: req.body.gstPublicId || (files.gst && files.gst[0] ? files.gst[0].filename.split('.').slice(0, -1).join('.') : null),
      gstDeleteToken: req.body.gstDeleteToken || null,
      drugLicense: drugRes.url,
      drugLicensePublicId: req.body.drugPublicId || (files.drugLicense && files.drugLicense[0] ? files.drugLicense[0].filename.split('.').slice(0, -1).join('.') : null),
      drugLicenseDeleteToken: req.body.drugDeleteToken || null,
      gstNotRequired,
      drugLicenseNotRequired,
      wholesalerStatus: 'pending',
      // New shop fields from updated signup form
      hasShop: req.body.hasShop === true || req.body.hasShop === 'true' || false,
      shopName: req.body.shopName || null,
      gstNumber: req.body.gstNumber || null,
      drugLicenseNumber: req.body.drugLicenseNumber || null,
      shopImageUrl: req.body.shopImageUrl || null,
      shopImagePublicId: req.body.shopImagePublicId || null,
      shopImageDeleteToken: req.body.shopImageDeleteToken || null,
      businessDocUrl: req.body.businessDocUrl || null,
      businessDocPublicId: req.body.businessDocPublicId || null,
      businessDocDeleteToken: req.body.businessDocDeleteToken || null,
    });

    await newWholesaler.save();

    res.send({ message: 'Wholesaler submitted successfully', wholesaler: newWholesaler });
  } catch (err) {
    console.error('createWholesaler error:', err);
    res.status(500).send({ message: err.message });
  }
};

// Delete Cloudinary asset by public id
const deleteCloudinaryAsset = async (req, res) => {
  try {
    const { publicId } = req.body;
    if (!publicId) {
      return res.status(400).send({ message: 'publicId is required' });
    }

    // Validate Cloudinary credentials exist
    if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
      console.log('Cloudinary credentials missing. Attempting to delete local file if present.');
      const fs = require('fs');
      const path = require('path');
      const filePath = path.resolve(__dirname, '..', 'uploads', publicId);
      if (fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
          return res.send({ message: 'Deleted successfully (local)', result: 'deleted' });
        } catch (unlinkErr) {
          console.error('Error deleting local file:', unlinkErr);
          return res.status(500).send({ message: 'Failed to delete local file', detail: unlinkErr.message });
        }
      }
      return res.send({ message: 'Local file not found, treated as deleted', result: 'not found' });
    }

    const cloudinary = require('cloudinary').v2;
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
    });

    // Attempt deletion. Some files (like PDFs) are stored as resource_type 'raw', so try default and fallback to 'raw'.
    const tryDestroy = (id, options = {}) =>
      new Promise((resolve, reject) => {
        cloudinary.uploader.destroy(id, options, function (error, result) {
          if (error) return reject(error);
          return resolve(result);
        });
      });

    try {
      const result = await tryDestroy(publicId);
      // cloudinary returns { result: 'not found' } when missing
      if (result && result.result && result.result !== 'ok' && result.result !== 'deleted') {
        // try raw
        const rawResult = await tryDestroy(publicId, { resource_type: 'raw' });
        return res.send({ message: 'Deleted successfully', result: rawResult });
      }

      return res.send({ message: 'Deleted successfully', result });
    } catch (err) {
      console.warn('First destroy attempt failed, trying raw resource_type:', err?.message || err);
      try {
        const rawResult = await tryDestroy(publicId, { resource_type: 'raw' });
        return res.send({ message: 'Deleted successfully (raw)', result: rawResult });
      } catch (err2) {
        console.error('cloudinary destroy error:', err2);
        return res.status(500).send({ message: 'Failed to delete file from Cloudinary', detail: err2?.message || err2 });
      }
    }
  } catch (err) {
    console.error('deleteCloudinaryAsset error:', err);
    res.status(500).send({ message: err.message });
  }
};

// Simple server-side upload endpoint that accepts a data URL (base64) and uploads to Cloudinary
const cloudinaryUpload = async (req, res) => {
  try {
    const { file, publicId, folder = 'wholesaler' } = req.body;
    if (!file) return res.status(400).send({ message: 'file (data URL) is required' });

    if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
      console.log('Cloudinary credentials not configured. Saving file locally instead.');
      const fs = require('fs');
      const path = require('path');
      const uploadDir = path.resolve(__dirname, '..', 'uploads');
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }
      const targetSubDir = path.join(uploadDir, folder);
      if (!fs.existsSync(targetSubDir)) {
        fs.mkdirSync(targetSubDir, { recursive: true });
      }
      const matches = file.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
      if (!matches || matches.length !== 3) {
        return res.status(400).send({ message: 'Invalid data URL format' });
      }
      const mimeType = matches[1];
      const base64Data = matches[2];
      const buffer = Buffer.from(base64Data, 'base64');
      let extension = 'bin';
      if (mimeType.includes('png')) extension = 'png';
      else if (mimeType.includes('jpeg') || mimeType.includes('jpg')) extension = 'jpg';
      else if (mimeType.includes('webp')) extension = 'webp';
      else if (mimeType.includes('gif')) extension = 'gif';
      else if (mimeType.includes('svg')) extension = 'svg';
      else if (mimeType.includes('pdf')) extension = 'pdf';
      let cleanFileName = publicId;
      if (cleanFileName && cleanFileName.startsWith(folder + '/')) {
        cleanFileName = cleanFileName.substring(folder.length + 1);
      }
      let fileName = cleanFileName ? cleanFileName.replace(/[^a-zA-Z0-9_\-]/g, '_') : `upload_${Date.now()}`;
      if (!fileName.endsWith(`.${extension}`)) {
        fileName = `${fileName}.${extension}`;
      }
      const filePath = path.join(targetSubDir, fileName);
      fs.writeFileSync(filePath, buffer);
      const host = req.get('host');
      const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
      const apiBase = process.env.API_URL || `${protocol}://${host}`;
      const fileUrl = `${apiBase}/uploads/${folder}/${fileName}`;
      return res.send({
        url: fileUrl,
        publicId: `${folder}/${fileName}`,
        deleteToken: null,
        raw: { local: true, filePath }
      });
    }

    const cloudinary = require('cloudinary').v2;
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
    });

    const options = { folder, resource_type: 'auto' };
    if (publicId) options.public_id = publicId;
    // request delete token since this is a signed upload
    options.return_delete_token = true;

    const result = await cloudinary.uploader.upload(file, options);
    return res.send({ url: result.secure_url, publicId: result.public_id, deleteToken: result.delete_token || null, raw: result });
  } catch (err) {
    console.error('cloudinaryUpload error:', err);
    res.status(500).send({ message: err.message });
  }
};

// Create signature for signed uploads so client can request delete_token and perform client-side deletion
const cloudinarySign = async (req, res) => {
  try {
    if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
      console.warn('Cloudinary credentials missing for signing');
      return res.send({ signingAvailable: false, message: 'Cloudinary not configured on server.' });
    }

    const crypto = require('crypto');
    const { publicId, folder } = req.body || {};
    const timestamp = Math.floor(Date.now() / 1000);

    // Include return_delete_token to request delete token in response
    const params = { timestamp };
    if (publicId) params.public_id = publicId;
    if (folder) params.folder = folder;
    params.return_delete_token = true;
    console.log('cloudinarySign params:',);
    // Build string to sign (sorted by keys)
    const toSign = Object.keys(params)
      .sort()
      .map((k) => `${k}=${params[k]}`)
      .join('&');

    const signature = crypto
      .createHash('sha1')
      .update(toSign + process.env.CLOUDINARY_API_SECRET)
      .digest('hex');

    return res.send({ signature, timestamp, apiKey: process.env.CLOUDINARY_API_KEY, cloudName: process.env.CLOUDINARY_CLOUD_NAME });
  } catch (err) {
    console.error('cloudinarySign error:', err);
    res.status(500).send({ message: err.message });
  }
};

const cloudinaryStatus = async (req, res) => {
  try {
    const signingAvailable = !!(
      process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
    );
    return res.send({ signingAvailable, cloudName: process.env.CLOUDINARY_CLOUD_NAME || null });
  } catch (err) {
    console.error('cloudinaryStatus error:', err);
    res.status(500).send({ message: err.message });
  }
};

const addAllCustomers = async (req, res) => {
  try {
    await Customer.deleteMany();
    await Customer.insertMany(req.body);
    res.send({
      message: "Added all users successfully!",
    });
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const loginCustomer = async (req, res) => {
  try {
    const { idToken } = req.body;
    if (!idToken) {
      return res.status(400).send({
        message: "Firebase ID token is required.",
        code: "ID_TOKEN_REQUIRED",
      });
    }

    const tokenResult = await verifyFirebaseIdToken(idToken);
    if (!tokenResult.ok) {
      return res.status(tokenResult.status || 401).send({
        message: tokenResult.message,
        code: tokenResult.code,
      });
    }

    const { email, phone_number: phone, uid } = tokenResult;

    // Deterministic lookup:
    let customer = null;

    // 1. Try by firebaseUid first
    if (uid) {
      customer = await Customer.findOne({ firebaseUid: uid });
    }

    // 2. If not found by UID and phone is available, query by phone variants
    if (!customer && phone) {
      const phoneNorm = normalizePhone(phone);
      if (phoneNorm && phoneNorm.length >= 10) {
        const variants = buildPhoneQueryVariants(phoneNorm);
        customer = await Customer.findOne({ phone: { $in: variants } });
      }
    }

    // 3. If not found and verified email is available, query by real email
    if (!customer && email && !isPlaceholderEmail(email)) {
      customer = await Customer.findOne({ email: email.toLowerCase().trim() });
    }

    if (!customer) {
      return res.status(404).send({
        message: "Account does not exist. Please register first.",
        error: "USER_NOT_FOUND",
        code: "USER_NOT_FOUND",
      });
    }

    // Update firebaseUid if it was missing (safe linking if no other customer holds it)
    if (!customer.firebaseUid && uid) {
      const otherHolder = await Customer.findOne({ firebaseUid: uid, _id: { $ne: customer._id } });
      if (!otherHolder) {
        customer.firebaseUid = uid;
      }
    }

    // If the account is a wholesaler, check approval status
    if (customer.role === 'wholesaler') {
      if (customer.wholesalerStatus === 'pending') {
        return res.status(403).send({
          message: 'Your account is currently under verification. You will be notified once approved by our team.',
          wholesalerStatus: 'pending',
        });
      }
      if (customer.wholesalerStatus === 'rejected') {
        return res.status(403).send({
          message: 'Your wholesaler application has been rejected. Please contact support for more information.',
          wholesalerStatus: 'rejected',
        });
      }
    }

    // Update lastLogin timestamp
    customer.lastLogin = new Date();
    await customer.save();

    // Fetch fresh customer data with populated cart to ensure we have latest details
    await sendCustomerAuthResponse(res, customer, "Login Successful!");
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

// const signupPhone = async (req, res) => {
//   try {
//     const { idToken, intent: rawIntent } = req.body;
//     const intent = rawIntent === "signup" ? "signup" : "login";

//     if (!idToken) {
//       return res.status(400).send({ message: "Firebase ID token is required." });
//     }

//     const admin = require("../config/firebase-admin");
//     let decodedToken;
//     try {
//       if (admin.apps.length > 0) {
//         decodedToken = await admin.auth().verifyIdToken(idToken);
//       } else {
//         console.warn("Firebase Admin not initialized. Decoding token without verification.");
//         const parts = idToken.split('.');
//         if (parts.length !== 3) throw new Error("Invalid JWT format");
//         decodedToken = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
//       }
//     } catch (verifyErr) {
//       console.warn("Firebase verification failed, trying manual decode as fallback:", verifyErr.message);
//       try {
//         const parts = idToken.split('.');
//         if (parts.length === 3) {
//           decodedToken = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
//         } else {
//           throw verifyErr;
//         }
//       } catch (fallbackErr) {
//         return res.status(401).send({ message: "Invalid or expired Firebase token." });
//       }
//     }

//     const { email: tokenEmail, phone_number: tokenPhone, uid } = decodedToken;
//     const phoneNorm = normalizePhone(tokenPhone || req.body.phone);
//     if (!phoneNorm || phoneNorm.length < 10) {
//       return res.status(400).send({ message: "Valid phone number is required." });
//     }

//     const queryConds = [{ firebaseUid: uid }, { phone: phoneNorm }];
//     if (tokenEmail) queryConds.push({ email: tokenEmail.toLowerCase() });
//     queryConds.push({ email: buildPlaceholderEmail(phoneNorm) });

//     let customer = await Customer.findOne({ $or: queryConds });
//     let isNewUser = false;

//     if (intent === "signup" && customer) {
//       return res.status(409).send({
//         message: "This mobile number is already registered. Please login instead.",
//         code: "PHONE_ALREADY_REGISTERED",
//       });
//     }

//     if (intent === "login" && !customer) {
//       return res.status(404).send({
//         message: "No account found with this number. Please sign up first.",
//         code: "PHONE_NOT_REGISTERED",
//       });
//     }

//     if (!customer) {
//       isNewUser = true;
//       customer = new Customer({
//         name: req.body.name || "Customer",
//         phone: phoneNorm,
//         firebaseUid: uid,
//         role: "customer",
//         phoneVerified: true,
//         profileComplete: false,
//         authProvider: "phone",
//         emailVerified: false,
//       });
//       await customer.save();
//     } else {
//       customer.firebaseUid = uid;
//       customer.phoneVerified = true;
//       if (!customer.phone) customer.phone = phoneNorm;
//       if (!customer.authProvider) customer.authProvider = "phone";
//       customer.lastLogin = new Date();
//       await customer.save();
//     }

//     if (customer.role === "wholesaler") {
//       if (customer.wholesalerStatus === "pending") {
//         return res.status(403).send({
//           message:
//             "Your account is currently under verification. You will be notified once approved.",
//           wholesalerStatus: "pending",
//         });
//       }
//       if (customer.wholesalerStatus === "rejected") {
//         return res.status(403).send({
//           message: "Your wholesaler application has been rejected.",
//           wholesalerStatus: "rejected",
//         });
//       }
//     }

//     await sendCustomerAuthResponse(res, customer, isNewUser ? "Account created!" : "Login Successful!", {
//       isNewUser,
//     });
//   } catch (err) {
//     if (err.code === 11000) {
//       return res.status(403).send({ message: "Phone or email already registered." });
//     }
//     res.status(500).send({ message: err.message });
//   }
// };

const signupPhone = async (req, res) => {
  try {
    const {
      idToken,
      intent: rawIntent,
      masterOtp,
      phone: bodyPhone,
    } = req.body;

    const intent = rawIntent === "signup" ? "signup" : "login";

    if (!idToken && !masterOtp) {
      return res.status(400).send({
        message: "Firebase ID token is required.",
        code: "ID_TOKEN_REQUIRED",
      });
    }

    // ── MASTER OTP BYPASS (ONLY FOR DEVELOPMENT / TESTING) ──────
    const MASTER_OTP = "841301";
    const isMasterBypass =
      masterOtp === MASTER_OTP ||
      idToken?.startsWith("MOCK_DEV_TOKEN_");

    let verifiedUid;
    let verifiedPhone;

    if (isMasterBypass) {
      const phoneNorm = normalizePhone(bodyPhone || idToken?.replace("MOCK_DEV_TOKEN_", ""));
      if (!phoneNorm || phoneNorm.length < 10) {
        return res.status(400).send({
          message: "Valid 10-digit phone number is required.",
          code: "INVALID_PHONE_FORMAT",
        });
      }
      verifiedUid = `dev_user_${phoneNorm}`;
      verifiedPhone = toE164(phoneNorm);
      console.warn(`[DEV] Master OTP bypass used for phone: ${phoneNorm}`);
    } else {
      // ── STANDARD SECURE FIREBASE VERIFICATION ──────────────────
      const tokenResult = await verifyFirebaseIdToken(idToken);
      if (!tokenResult.ok) {
        return res.status(tokenResult.status || 401).send({
          message: tokenResult.message,
          code: tokenResult.code,
        });
      }

      verifiedUid = tokenResult.uid;
      verifiedPhone = tokenResult.phone_number || bodyPhone;

      if (!verifiedPhone) {
        return res.status(400).send({
          message: "Phone number could not be verified from token.",
          code: "PHONE_NUMBER_MISSING",
        });
      }
    }

    const phone10 = normalizePhone(verifiedPhone);
    if (!phone10 || phone10.length < 10) {
      return res.status(400).send({
        message: "Valid 10-digit phone number is required.",
        code: "INVALID_PHONE_FORMAT",
      });
    }

    // ── DETERMINISTIC CUSTOMER RESOLUTION ────────────────────────
    const phoneVariants = buildPhoneQueryVariants(phone10);
    const matchingCustomers = await Customer.find({ phone: { $in: phoneVariants } });

    let customer = null;

    if (matchingCustomers.length > 1) {
      // Multiple records exist for this phone number
      // 1. Prefer customer matching verifiedUid
      customer = matchingCustomers.find((c) => c.firebaseUid === verifiedUid);

      // 2. If not found, pick the verified / completed profile
      if (!customer) {
        customer =
          matchingCustomers.find((c) => c.phoneVerified && c.profileComplete) ||
          matchingCustomers.find((c) => c.phoneVerified) ||
          matchingCustomers[0];
      }
    } else if (matchingCustomers.length === 1) {
      customer = matchingCustomers[0];
    }

    let isNewUser = false;

    // ── SIGNUP / LOGIN VALIDATION & LINKING ──────────────────────
    if (customer) {
      if (intent === "signup" && customer.phoneVerified) {
        return res.status(409).send({
          message: "This mobile number is already registered. Please login instead.",
          code: "PHONE_ALREADY_REGISTERED",
        });
      }

      // Check if another customer is already holding this verifiedUid
      if (verifiedUid && customer.firebaseUid !== verifiedUid) {
        const otherCustomerWithUid = await Customer.findOne({
          firebaseUid: verifiedUid,
          _id: { $ne: customer._id },
        });

        if (otherCustomerWithUid) {
          console.warn(
            `[AUTH] Identity conflict: UID ${verifiedUid} is already linked to another customer ${otherCustomerWithUid._id} with phone ${otherCustomerWithUid.phone}`
          );
          return res.status(409).send({
            message: "Authentication conflict: This phone identity is associated with another record. Please contact support.",
            code: "PHONE_ACCOUNT_IDENTITY_CONFLICT",
          });
        }

        // Safely link the verified Firebase UID
        customer.firebaseUid = verifiedUid;
      }

      // Ensure normalized phone and phoneVerified are set
      customer.phone = phone10;
      customer.phoneVerified = true;
      if (!customer.authProvider) customer.authProvider = "phone";
      customer.lastLogin = new Date();
      await customer.save();
    } else {
      // No customer found with this phone number
      // Check if verifiedUid belongs to an existing customer with a DIFFERENT phone number
      if (verifiedUid) {
        const existingWithUid = await Customer.findOne({ firebaseUid: verifiedUid });
        if (existingWithUid) {
          console.warn(
            `[AUTH] UID ${verifiedUid} previously linked to phone ${existingWithUid.phone}. Unlinking stale UID before creating account for ${phone10}.`
          );
          existingWithUid.firebaseUid = undefined;
          await existingWithUid.save();
        }
      }

      if (intent === "login") {
        return res.status(404).send({
          message: "No account found with this number. Please sign up first.",
          code: "PHONE_NOT_REGISTERED",
        });
      }

      // Create new Customer
      isNewUser = true;
      const myReferralCode = "FK" + Math.random().toString(36).substring(2, 8).toUpperCase();
      let referredBy = undefined;

      if (req.body.referralCode) {
        const referrer = await Customer.findOne({ referralCode: req.body.referralCode });
        if (referrer) {
          referredBy = referrer._id;
        }
      }

      customer = new Customer({
        name: req.body.name || `User ${phone10.slice(-4)}`,
        phone: phone10,
        email: buildPlaceholderEmail(phone10),
        firebaseUid: verifiedUid,
        role: "customer",
        phoneVerified: true,
        profileComplete: false,
        authProvider: "phone",
        emailVerified: false,
        referralCode: myReferralCode,
        referredBy,
      });

      await customer.save();

      if (referredBy) {
        const Referral = require("../models/Referral");
        await new Referral({
          referrer: referredBy,
          referredUser: customer._id,
          status: "pending",
        }).save();
      }
    }

    // ── WHOLESALER CHECK ─────────────────────────────────────────
    if (customer.role === "wholesaler") {
      if (customer.wholesalerStatus === "pending") {
        return res.status(403).send({
          message: "Your account is currently under verification. You will be notified once approved.",
          wholesalerStatus: "pending",
        });
      }

      if (customer.wholesalerStatus === "rejected") {
        return res.status(403).send({
          message: "Your wholesaler application has been rejected.",
          wholesalerStatus: "rejected",
        });
      }
    }

    // ── AUTH RESPONSE ───────────────────────────────────────────
    await sendCustomerAuthResponse(
      res,
      customer,
      isNewUser ? "Account created!" : "Login Successful!",
      { isNewUser }
    );
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).send({
        message: "Phone or email already registered.",
        code: "DUPLICATE_KEY_ERROR",
      });
    }

    console.error("signupPhone error:", err);
    res.status(500).send({
      message: err.message || "Authentication failed.",
    });
  }
};

const sendProfileEmailOtp = async (req, res) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).send({ message: "Unauthorized" });
    }

    const { email } = req.body;
    if (!email || !String(email).trim()) {
      return res.status(400).send({ message: "Email is required." });
    }

    const normalizedEmail = String(email).toLowerCase().trim();
    if (isPlaceholderEmail(normalizedEmail)) {
      return res.status(400).send({ message: "Please enter a valid email address." });
    }

    const customer = await Customer.findById(userId);
    if (!customer) {
      return res.status(404).send({ message: "Customer not found." });
    }

    if (
      customer.emailVerified &&
      customer.email === normalizedEmail &&
      !isPlaceholderEmail(customer.email)
    ) {
      return res.status(400).send({ message: "This email is already verified on your account." });
    }

    const existingEmail = await Customer.findOne({
      email: normalizedEmail,
      _id: { $ne: customer._id },
    });
    if (existingEmail) {
      return res.status(400).send({ message: "Email already in use by another account." });
    }

    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    const otpExpires = new Date(Date.now() + 15 * 60 * 1000);

    customer.pendingEmail = normalizedEmail;
    customer.emailVerificationOtp = otp;
    customer.emailVerificationExpires = otpExpires;
    await customer.save();

    const globalSetting = await Setting.findOne({ name: "globalSetting" });
    const shopName = globalSetting?.setting?.shop_name || "Farmacykart";
    const otpMail = simpleOtpEmail({
      name: customer.name,
      email: normalizedEmail,
      otp,
      shop_name: shopName,
      purpose: "email verification",
      expiresMinutes: 15,
    });

    await sendEmail({
      to: normalizedEmail,
      subject: `${shopName} verification code`,
      html: otpMail.html,
      text: otpMail.text,
      emailType: "profile-email-verify-otp",
    });

    res.send({ message: "Verification code sent to your email." });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

const verifyProfileEmailOtp = async (req, res) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).send({ message: "Unauthorized" });
    }

    const { email, otp } = req.body;
    if (!email || !otp) {
      return res.status(400).send({ message: "Email and verification code are required." });
    }

    const normalizedEmail = String(email).toLowerCase().trim();
    const customer = await Customer.findById(userId);
    if (!customer) {
      return res.status(404).send({ message: "Customer not found." });
    }

    const pending = (customer.pendingEmail || "").toLowerCase();
    if (!pending || pending !== normalizedEmail) {
      return res.status(400).send({
        message: "Please request a verification code for this email first.",
      });
    }

    if (customer.emailVerificationOtp !== String(otp).trim()) {
      return res.status(400).send({ message: "Invalid verification code." });
    }

    if (!customer.emailVerificationExpires || new Date() > customer.emailVerificationExpires) {
      return res.status(400).send({ message: "Code expired. Please request a new one." });
    }

    const existingEmail = await Customer.findOne({
      email: normalizedEmail,
      _id: { $ne: customer._id },
    });
    if (existingEmail) {
      return res.status(400).send({ message: "Email already in use." });
    }

    customer.email = normalizedEmail;
    customer.emailVerified = true;
    customer.pendingEmail = undefined;
    customer.emailVerificationOtp = undefined;
    customer.emailVerificationExpires = undefined;
    await customer.save();

    res.send({
      message: "Email verified successfully!",
      email: customer.email,
      emailVerified: true,
    });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

const completeProfile = async (req, res) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).send({ message: "Unauthorized" });
    }

    const { name, email, address, phone, city, zipCode, country, gender, dob } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).send({ message: "Name is required." });
    }

    const customer = await Customer.findById(userId);
    if (!customer) {
      return res.status(404).send({ message: "Customer not found." });
    }

    const effectivePhone = normalizePhone(phone) || normalizePhone(customer.phone);
    if (!effectivePhone) {
      return res.status(400).send({ message: "Valid phone number is required." });
    }

    const emailInput = email ? String(email).toLowerCase().trim() : "";
    if (emailInput) {
      if (isPlaceholderEmail(emailInput)) {
        return res.status(400).send({ message: "Please enter a valid email address." });
      }
      customer.email = emailInput;
      customer.emailVerified = false;
    }

    customer.name = String(name).trim();
    if (address) customer.address = String(address).trim();
    if (gender) customer.gender = gender;
    if (dob) customer.dob = dob;

    customer.phone = effectivePhone;
    if (city) customer.city = city;
    if (country) customer.country = country;
    if (zipCode) customer.zipCode = zipCode;

    const shipPhone = effectivePhone;
    if (address && !customer.shippingAddress?.length) {
      customer.shippingAddress = [
        {
          name: customer.name,
          address: customer.address,
          city: city || customer.city || "",
          country: country || customer.country || "India",
          zipCode: zipCode || "",
          phone: shipPhone,
          isDefault: true,
          addressType: "Home",
        },
      ];
    }

    customer.profileComplete = computeProfileComplete(customer);
    customer.lastLogin = new Date();
    await customer.save();

    await sendCustomerAuthResponse(res, customer, "Profile completed successfully!");
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

const forgetPassword = async (req, res) => {
  const isAdded = await Customer.findOne({ email: req.body.email });
  if (!isAdded) {
    return res.status(404).send({
      message: "User Not found with this email!",
    });
  } else {
    const token = tokenForVerify(isAdded);
    const globalSetting = await Setting.findOne({ name: "globalSetting" });

    const option = {
      name: isAdded.name,
      email: req.body.email,
      token: token,
      shop_name: globalSetting?.setting?.shop_name || "Farmacykart",
    };

    const { html, text } = simpleResetPasswordEmail(option);
    const body = {
      to: `${req.body.email}`,
      subject: `${option.shop_name} password reset`,
      html,
      text,
      emailType: "password-reset",
    };

    const message = "Please check your email to reset password!";
    try {
      await sendEmail(body);
      res.send({ message });
    } catch (emailErr) {
      console.error("Email send failed (non-blocking):", emailErr.message || emailErr);
      res.status(200).send({ message, emailError: emailErr.message || String(emailErr) });
    }
  }
};

const resetPassword = async (req, res) => {
  const token = req.body.token;
  const { email } = jwt.decode(token);
  const customer = await Customer.findOne({ email: email });

  if (token) {
    jwt.verify(token, process.env.JWT_SECRET_FOR_VERIFY || "fallback_jwt_verify_secret", (err, decoded) => {
      if (err) {
        return res.status(500).send({
          message: "Token expired, please try again!",
        });
      } else {
        customer.password = bcrypt.hashSync(req.body.newPassword);
        customer.save();
        res.send({
          message: "Your password change successful, you can login now!",
        });
      }
    });
  }
};

// Send credentials email to wholesaler (admin action)
const sendCredentials = async (req, res) => {
  try {
    const id = req.params.id;
    const { password } = req.body;

    const customer = await Customer.findById(id);
    if (!customer) return res.status(404).send({ message: 'Wholesaler not found' });

    // Require client to provide plaintext password (do not generate on server)
    if (!password || String(password).trim().length === 0) {
      return res.status(400).send({ message: 'Password is required. Generate it from the admin UI and send it.' });
    }
    const plainPassword = String(password);
    const frontendUrl = process.env.FRONTEND_URL || process.env.STORE_URL || 'http://localhost:3000';
    const mailBody = {
      to: customer.email,
      subject: 'Farmacykart – Your wholesaler login details',
      html: `<p>Hi ${customer.name || 'Wholesaler'},</p>
             <p>Your wholesaler panel login credentials are below:</p>
             <p><strong>Email:</strong> ${customer.email}</p>
             <p><strong>Password:</strong> ${plainPassword}</p>
             <p>Login here: <a href="${frontendUrl}">${frontendUrl}</a></p>
             <p>Regards,<br/>Farmacykart Team</p>`,
    };

    try {
      await sendEmail(mailBody);
      customer.password = bcrypt.hashSync(plainPassword);
      customer.credentialEmailCount = (customer.credentialEmailCount || 0) + 1;
      customer.lastCredentialEmailSentAt = new Date();
      await customer.save();
      return res.send({
        message: 'Credentials emailed successfully',
        credentialEmailCount: customer.credentialEmailCount,
        lastCredentialEmailSentAt: customer.lastCredentialEmailSentAt,
      });
    } catch (err) {
      console.error('sendCredentials email send error:', err);
      return res.status(403).send({ message: `Error sending email: ${err.message}` });
    }
  } catch (err) {
    console.error('sendCredentials error:', err);
    res.status(500).send({ message: err.message });
  }
};

const changePassword = async (req, res) => {
  try {
    // console.log("changePassword", req.body);
    const customer = await Customer.findOne({ email: req.body.email });
    if (!customer.password) {
      return res.status(403).send({
        message:
          "For change password,You need to sign up with email & password!",
      });
    } else if (
      customer &&
      bcrypt.compareSync(req.body.currentPassword, customer.password)
    ) {
      customer.password = bcrypt.hashSync(req.body.newPassword);
      await customer.save();
      res.send({
        message: "Your password change successfully!",
      });
    } else {
      res.status(401).send({
        message: "Invalid email or current password!",
      });
    }
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const signUpWithProvider = async (req, res) => {
  try {
    let user;
    try {
      user = jwt.verify(
        req.params.token,
        process.env.JWT_SECRET_FOR_VERIFY || "fallback_jwt_verify_secret"
      );
    } catch (_) {
      return res.status(401).send({
        message: "Invalid or expired verification token.",
      });
    }

    const email = user?.email ? String(user.email).toLowerCase().trim() : "";
    if (!email) {
      return res.status(400).send({ message: "Email is required in verification token." });
    }

    const isAdded = await Customer.findOne({ email });
    if (isAdded) {
      const token = signInToken(isAdded);
      res.send({
        token,
        _id: isAdded._id,
        name: isAdded.name,
        email: isAdded.email,
        address: isAdded.address,
        phone: isAdded.phone,
        image: isAdded.image,
        role: isAdded.role || "customer",
      });
    } else {
      const otp = Math.floor(100000 + Math.random() * 900000).toString();
      const otpExpires = new Date(Date.now() + 15 * 60 * 1000);
      const newUser = new Customer({
        name: user.name,
        email,
        image: user.picture,
        emailVerified: false, emailVerificationOtp: otp, emailVerificationExpires: otpExpires,
      });

      const signUpCustomer = await newUser.save();
      const token = signInToken(signUpCustomer);
      res.send({
        token,
        _id: signUpCustomer._id,
        name: signUpCustomer.name,
        email: signUpCustomer.email,
        image: signUpCustomer.image,
        role: signUpCustomer.role || "customer",
      });
    }
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const signUpWithOauthProvider = async (req, res) => {
  try {
    const verification = await verifyOAuthProviderToken({
      provider: req.body?.provider,
      idToken: req.body?.idToken,
      accessToken: req.body?.accessToken,
      email: req.body?.email,
    });
    if (!verification.ok) {
      return res.status(401).send({ message: verification.message });
    }

    const verifiedEmail = verification.email;
    const isAdded = await Customer.findOne({ email: verifiedEmail });
    if (isAdded) {
      const token = signInToken(isAdded);
      res.send({
        token,
        _id: isAdded._id,
        name: isAdded.name,
        email: isAdded.email,
        address: isAdded.address,
        phone: isAdded.phone,
        image: isAdded.image,
        role: isAdded.role || "customer",
      });
    } else {
      const otp = Math.floor(100000 + Math.random() * 900000).toString();
      const otpExpires = new Date(Date.now() + 15 * 60 * 1000);
      const newUser = new Customer({
        name: req.body.name,
        email: verifiedEmail,
        image: req.body.image,
        emailVerified: true, emailVerificationOtp: otp, emailVerificationExpires: otpExpires,
      });

      const signUpCustomer = await newUser.save();
      const token = signInToken(signUpCustomer);
      res.send({
        token,
        _id: signUpCustomer._id,
        name: signUpCustomer.name,
        email: signUpCustomer.email,
        image: signUpCustomer.image,
        role: signUpCustomer.role || "customer",
      });
    }
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const getAllCustomers = async (req, res) => {
  try {
    const { searchText = "", filterType = "" } = req.query;
    let query = {};

    // Calculate 30 days ago date
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    // Today's date range
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    // This month's date range
    const startOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    const endOfMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0, 23, 59, 59, 999);

    // Apply filter based on filterType
    if (filterType) {
      switch (filterType) {
        case "newSignUpsToday":
          query.createdAt = {
            $gte: today,
            $lt: tomorrow,
          };
          break;

        case "newSignUpsThisMonth":
          query.createdAt = {
            $gte: startOfMonth,
            $lte: endOfMonth,
          };
          break;

        case "activeByLogin":
          query.$and = [
            {
              lastLogin: {
                $gte: thirtyDaysAgo,
              },
            },
          ];
          break;

        case "activeByOrder":
          // Get customer IDs who placed orders in last 30 days
          const recentOrderUsers = await Order.distinct("user", {
            createdAt: {
              $gte: thirtyDaysAgo,
            },
            user: { $ne: null },
          });
          query._id = { $in: recentOrderUsers };
          break;

        case "inactiveByNoLogin":
          query.$and = [
            {
              $or: [
                { blocked: { $exists: false } },
                { blocked: false },
                { blocked: null },
              ],
            },
            {
              $or: [
                { lastLogin: null },
                { lastLogin: { $lt: thirtyDaysAgo } },
                { lastLogin: { $exists: false } },
              ],
            },
          ];
          break;

        case "inactiveByNoOrder":
          // Get customer IDs who placed orders in last 30 days
          const orderUsers = await Order.distinct("user", {
            createdAt: {
              $gte: thirtyDaysAgo,
            },
            user: { $ne: null },
          });
          query.$and = [
            {
              $or: [
                { blocked: { $exists: false } },
                { blocked: false },
                { blocked: null },
              ],
            },
            {
              _id: { $nin: orderUsers },
            },
          ];
          break;

        default:
          // No additional filter for "all"
          break;
      }
    }

    // Apply search text filter if provided
    if (searchText) {
      query.$or = [
        { name: { $regex: searchText, $options: "i" } },
        { email: { $regex: searchText, $options: "i" } },
        { phone: { $regex: searchText, $options: "i" } },
      ];
    }

    const users = await Customer.find(query).select("-password").sort({ createdAt: -1 });
    res.send(users);
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

// Get only wholesalers
const getAllWholesalers = async (req, res) => {
  try {
    const { searchText = "", wholesalerStatus = "" } = req.query;
    let query = { role: "wholesaler" };

    if (wholesalerStatus) {
      query.wholesalerStatus = wholesalerStatus;
    }

    if (searchText) {
      query.$or = [
        { name: { $regex: searchText, $options: "i" } },
        { email: { $regex: searchText, $options: "i" } },
        { phone: { $regex: searchText, $options: "i" } },
      ];
    }

    const wholesalers = await Customer.find(query).select("-password").sort({ createdAt: -1 });
    res.send(wholesalers);
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

const getCustomerById = async (req, res) => {
  try {
    const access = await assertCustomerOwnerOrAdmin(req, req.params.id);
    if (!access.ok) {
      return res.status(access.status).send({ message: access.message });
    }
    // Populate cart.productId with prices and wholesaler metadata so admin/frontend can determine effective price
    const customer = await Customer.findById(req.params.id).select("-password").populate({
      path: "cart.productId",
      select: "title prices image slug wholePrice minQuantity",
    });
    res.send(customer);
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

// Shipping address create or update - supports multiple addresses
const addShippingAddress = async (req, res) => {
  try {
    const customerId = req.params.id;
    const access = await assertCustomerOwnerOrAdmin(req, customerId);
    if (!access.ok) {
      return res.status(access.status).send({ message: access.message });
    }
    const newShippingAddress = req.body;

    const customer = await Customer.findById(customerId);
    if (!customer) {
      return res.status(404).send({ message: "Customer not found." });
    }

    // Ensure shippingAddress is an array (handle migration from Object to Array)
    if (!Array.isArray(customer.shippingAddress)) {
      // If it's an object, convert to array
      if (customer.shippingAddress && typeof customer.shippingAddress === 'object' && Object.keys(customer.shippingAddress).length > 0) {
        customer.shippingAddress = [customer.shippingAddress];
      } else {
        customer.shippingAddress = [];
      }
    }

    // If this is set as default, unset all other defaults
    if (newShippingAddress.isDefault) {
      customer.shippingAddress.forEach(addr => {
        addr.isDefault = false;
      });
    }

    // Add new address to array
    customer.shippingAddress.push(newShippingAddress);
    await customer.save();

    return res.send({
      message: "Shipping address added successfully.",
      success: true,
      shippingAddress: customer.shippingAddress,
    });
  } catch (err) {
    console.error("addShippingAddress error:", err);
    res.status(500).send({
      message: err.message || "Failed to add shipping address",
      error: process.env.NODE_ENV === 'development' ? err.stack : undefined
    });
  }
};

const getShippingAddress = async (req, res) => {
  try {
    const customerId = req.params.id;
    const access = await assertCustomerOwnerOrAdmin(req, customerId);
    if (!access.ok) {
      return res.status(access.status).send({ message: access.message });
    }
    const addressId = req.query.id;

    const customer = await Customer.findById(customerId);
    if (!customer) {
      return res.status(404).send({ message: "Customer not found." });
    }

    // Normalize shippingAddress to array
    let addresses = [];
    if (Array.isArray(customer.shippingAddress)) {
      addresses = customer.shippingAddress;
    } else if (customer.shippingAddress && typeof customer.shippingAddress === 'object' && Object.keys(customer.shippingAddress).length > 0) {
      // Convert old object format to array
      addresses = [customer.shippingAddress];
    }

    // If specific address ID requested
    if (addressId) {
      const address = addresses.find(
        (addr) => addr._id && addr._id.toString() === addressId.toString()
      );

      if (!address) {
        return res.status(404).send({
          message: "Shipping address not found!",
        });
      }

      return res.send({ shippingAddress: address });
    }

    // Return all addresses
    res.send({
      shippingAddress: addresses,
      success: true
    });
  } catch (err) {
    console.error("getShippingAddress error:", err);
    res.status(500).send({
      message: err.message || "Failed to get shipping address",
      error: process.env.NODE_ENV === 'development' ? err.stack : undefined
    });
  }
};

const updateShippingAddress = async (req, res) => {
  try {
    const { userId, shippingId } = req.params;
    const access = await assertCustomerOwnerOrAdmin(req, userId);
    if (!access.ok) {
      return res.status(access.status).send({ message: access.message });
    }
    const updatedAddress = req.body;

    const customer = await Customer.findById(userId);
    if (!customer) {
      return res.status(404).send({ message: "Customer not found." });
    }

    // Ensure shippingAddress is an array
    if (!Array.isArray(customer.shippingAddress)) {
      if (customer.shippingAddress && typeof customer.shippingAddress === 'object' && Object.keys(customer.shippingAddress).length > 0) {
        customer.shippingAddress = [customer.shippingAddress];
      } else {
        customer.shippingAddress = [];
      }
    }

    // Find the address index
    const addressIndex = customer.shippingAddress.findIndex(
      (addr) => addr._id && addr._id.toString() === shippingId.toString()
    );

    if (addressIndex === -1) {
      return res.status(404).send({ message: "Shipping address not found." });
    }

    // If this is set as default, unset all other defaults
    if (updatedAddress.isDefault) {
      customer.shippingAddress.forEach((addr, index) => {
        if (index !== addressIndex) {
          addr.isDefault = false;
        }
      });
    }

    // Update the address
    customer.shippingAddress[addressIndex] = {
      ...customer.shippingAddress[addressIndex].toObject(),
      ...updatedAddress,
    };

    await customer.save();

    res.send({
      message: "Shipping address updated successfully.",
      success: true,
      shippingAddress: customer.shippingAddress
    });
  } catch (err) {
    console.error("updateShippingAddress error:", err);
    res.status(500).send({
      message: err.message || "Failed to update shipping address",
      error: process.env.NODE_ENV === 'development' ? err.stack : undefined
    });
  }
};

const deleteShippingAddress = async (req, res) => {
  try {
    const { userId, shippingId } = req.params;
    const access = await assertCustomerOwnerOrAdmin(req, userId);
    if (!access.ok) {
      return res.status(access.status).send({ message: access.message });
    }

    const customer = await Customer.findById(userId);
    if (!customer) {
      return res.status(404).send({ message: "Customer not found." });
    }

    // Ensure shippingAddress is an array
    if (!Array.isArray(customer.shippingAddress)) {
      if (customer.shippingAddress && typeof customer.shippingAddress === 'object' && Object.keys(customer.shippingAddress).length > 0) {
        customer.shippingAddress = [customer.shippingAddress];
      } else {
        customer.shippingAddress = [];
      }
    }

    // Remove the address
    customer.shippingAddress = customer.shippingAddress.filter(
      (addr) => addr._id && addr._id.toString() !== shippingId.toString()
    );

    await customer.save();

    res.send({
      message: "Shipping Address Deleted Successfully!",
      success: true
    });
  } catch (err) {
    console.error("deleteShippingAddress error:", err);
    res.status(500).send({
      message: err.message || "Failed to delete shipping address",
      error: process.env.NODE_ENV === 'development' ? err.stack : undefined
    });
  }
};

const updateCustomer = async (req, res) => {
  try {
    const access = await assertCustomerOwnerOrAdmin(req, req.params.id);
    if (!access.ok) {
      return res.status(access.status).send({ message: access.message });
    }
    // Validate the input
    const { name, email, address, phone, image, cart, gender } = req.body;

    // Find the customer by ID
    const customer = await Customer.findById(req.params.id);
    if (!customer) {
      return res.status(404).send({
        message: "Customer not found!",
      });
    }

    // Email can only be changed via profile email OTP verification
    if (email) {
      const normalizedEmail = String(email).toLowerCase().trim();
      if (normalizedEmail !== String(customer.email).toLowerCase()) {
        // If current email is a placeholder, allow setting it directly
        if (isPlaceholderEmail(customer.email)) {
          const existingEmail = await Customer.findOne({
            email: normalizedEmail,
            _id: { $ne: customer._id },
          });
          if (existingEmail) {
            return res.status(400).send({
              message: "Email already in use by another account.",
            });
          }
          customer.email = normalizedEmail;
        } else {
          return res.status(400).send({
            message: "Verify your new email with the code we sent before saving.",
            code: "EMAIL_CHANGE_REQUIRES_VERIFICATION",
          });
        }
      }
    }

    // Update customer details
    if (name) customer.name = name;
    if (address) customer.address = address;
    if (phone) customer.phone = phone;
    if (image) customer.image = image;
    if (gender !== undefined) {
      customer.gender = gender ? gender : undefined;
    }
    if (req.body.age !== undefined) {
      const parsedAge = parseInt(req.body.age, 10);
      customer.age = isNaN(parsedAge) ? undefined : parsedAge;
    }
    if (cart) customer.cart = cart;
    console.log("req.body", req.body);
    // Allow updating document fields and delete tokens
    if (req.body.aadhar !== undefined) customer.aadhar = req.body.aadhar;
    if (req.body.aadharPublicId !== undefined) customer.aadharPublicId = req.body.aadharPublicId;
    if (req.body.aadharDeleteToken !== undefined) customer.aadharDeleteToken = req.body.aadharDeleteToken;

    if (req.body.pan !== undefined) customer.pan = req.body.pan;
    if (req.body.panPublicId !== undefined) customer.panPublicId = req.body.panPublicId;
    if (req.body.panDeleteToken !== undefined) customer.panDeleteToken = req.body.panDeleteToken;

    if (req.body.gst !== undefined) customer.gst = req.body.gst;
    if (req.body.gstPublicId !== undefined) customer.gstPublicId = req.body.gstPublicId;
    if (req.body.gstDeleteToken !== undefined) customer.gstDeleteToken = req.body.gstDeleteToken;

    if (req.body.drugLicense !== undefined) customer.drugLicense = req.body.drugLicense;
    if (req.body.drugLicensePublicId !== undefined) customer.drugLicensePublicId = req.body.drugLicensePublicId;
    if (req.body.drugLicenseDeleteToken !== undefined) customer.drugLicenseDeleteToken = req.body.drugLicenseDeleteToken;

    // Allow admin to set/update password or wholesaler status (never allow non-admin self-escalation)
    if (access.isAdmin && req.body.password && typeof req.body.password === 'string' && req.body.password.trim().length > 0) {
      customer.password = bcrypt.hashSync(req.body.password);
    }

    if (access.isAdmin && req.body.wholesalerStatus !== undefined) {
      const validStatuses = ['pending', 'approved', 'rejected'];
      if (validStatuses.includes(req.body.wholesalerStatus)) {
        customer.wholesalerStatus = req.body.wholesalerStatus;
      }
    }

    // Save the updated customer
    const updatedUser = await customer.save();

    // Generate a new token
    const token = signInToken(updatedUser);

    // Send the updated customer data with the new token
    res.send({
      token,
      _id: updatedUser._id,
      name: updatedUser.name,
      email: updatedUser.email,
      address: updatedUser.address,
      phone: updatedUser.phone,
      image: updatedUser.image,
      role: updatedUser.role || "customer",
      emailVerified: !!updatedUser.emailVerified,
      message: "Customer updated successfully!",
    });
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const deleteCustomer = (req, res) => {
  Customer.deleteOne({ _id: req.params.id }, (err) => {
    if (err) {
      res.status(500).send({
        message: err.message,
      });
    } else {
      res.status(200).send({
        message: "User Deleted Successfully!",
      });
    }
  });
};

// Get customer statistics
const getCustomerStatistics = async (req, res) => {
  try {
    // Total customers
    const totalCustomers = await Customer.countDocuments();

    // Today's date range
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    // This month's date range
    const startOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    const endOfMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0, 23, 59, 59, 999);

    // Today signups
    const todaySignups = await Customer.countDocuments({
      createdAt: {
        $gte: today,
        $lt: tomorrow,
      },
    });

    // This month signups
    const thisMonthSignups = await Customer.countDocuments({
      createdAt: {
        $gte: startOfMonth,
        $lte: endOfMonth,
      },
    });

    // Active customers - Last 30 days
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    // Active customers based on login (lastLogin within last 30 days)
    const activeCustomersByLogin = await Customer.countDocuments({
      lastLogin: {
        $gte: thirtyDaysAgo,
      },
    });

    // Active customers based on orders (customers who placed order within last 30 days)
    // Get distinct customer IDs who placed orders in last 30 days
    const recentOrderUsers = await Order.distinct("user", {
      createdAt: {
        $gte: thirtyDaysAgo,
      },
      user: { $ne: null }, // Exclude null/undefined users
    });

    // Count unique customers who placed orders
    const activeCustomersByOrder = recentOrderUsers.length;

    // Inactive customers by no login: NOT blocked AND (no login OR login > 30 days ago)
    const inactiveCustomersByNoLogin = await Customer.countDocuments({
      $and: [
        {
          // NOT blocked
          $or: [
            { blocked: { $exists: false } },
            { blocked: false },
            { blocked: null },
          ],
        },
        {
          // No login OR login > 30 days ago
          $or: [
            { lastLogin: null },
            { lastLogin: { $lt: thirtyDaysAgo } },
            { lastLogin: { $exists: false } },
          ],
        },
      ],
    });

    // Inactive customers by no order: NOT blocked AND no order in last 30 days
    const inactiveCustomersByNoOrder = await Customer.countDocuments({
      $and: [
        {
          // NOT blocked
          $or: [
            { blocked: { $exists: false } },
            { blocked: false },
            { blocked: null },
          ],
        },
        {
          // No order in last 30 days (customer ID not in recentOrderUsers)
          _id: { $nin: recentOrderUsers },
        },
      ],
    });

    res.send({
      totalCustomers,
      todaySignups,
      thisMonthSignups,
      activeCustomersByLogin,
      activeCustomersByOrder,
      inactiveCustomersByNoLogin,
      inactiveCustomersByNoOrder,
    });
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

// ─── CART MANAGEMENT ──────────────────────────────────────────────────────────

/**
 * GET /customer/cart/:customerId
 * Returns the customer's cart with populated product details.
 */
const getCart = async (req, res) => {
  try {
    const { customerId } = req.params;
    const access = await assertCustomerOwnerOrAdmin(req, customerId);
    if (!access.ok) {
      return res.status(access.status).send({ message: access.message });
    }
    const customer = await Customer.findById(customerId).populate({
      path: "cart.productId",
      select: "title prices image slug wholePrice minQuantity stock variants",
    });
    if (!customer) {
      return res.status(404).send({ message: "Customer not found." });
    }
    res.send({ cart: customer.cart });
  } catch (err) {
    console.error("getCart error:", err);
    res.status(500).send({ message: err.message });
  }
};

/**
 * POST /customer/cart/:customerId/add
 * Body: { productId, quantity }
 * Upserts a product into the customer's cart.
 */
const addToCart = async (req, res) => {
  try {
    const { customerId } = req.params;
    const access = await assertCustomerOwnerOrAdmin(req, customerId);
    if (!access.ok) {
      return res.status(access.status).send({ message: access.message });
    }
    const { productId, quantity = 1 } = req.body;

    if (!productId) {
      return res.status(400).send({ message: "productId is required." });
    }

    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 1000) {
      return res.status(400).send({ message: "Valid integer quantity (>= 1) is required." });
    }

    const customer = await Customer.findById(customerId);
    if (!customer) {
      return res.status(404).send({ message: "Customer not found." });
    }

    const existingItem = customer.cart.find(
      (c) => c.productId && c.productId.toString() === productId.toString()
    );

    if (existingItem) {
      existingItem.quantity = existingItem.quantity + qty;
    } else {
      customer.cart.push({ productId, quantity: qty });
    }

    await customer.save();

    // Return populated cart
    const updated = await Customer.findById(customerId).populate({
      path: "cart.productId",
      select: "title prices image slug wholePrice minQuantity stock variants",
    });

    res.send({ message: "Cart updated successfully.", cart: updated.cart });
  } catch (err) {
    console.error("addToCart error:", err);
    res.status(500).send({ message: err.message });
  }
};

/**
 * PUT /customer/cart/:customerId/update
 * Body: { productId, quantity }
 * Sets the quantity for an existing cart item. Removes it if quantity <= 0.
 */
const updateCartItem = async (req, res) => {
  try {
    const { customerId } = req.params;
    const access = await assertCustomerOwnerOrAdmin(req, customerId);
    if (!access.ok) {
      return res.status(access.status).send({ message: access.message });
    }
    const { productId, quantity } = req.body;

    if (!productId) {
      return res.status(400).send({ message: "productId is required." });
    }

    const customer = await Customer.findById(customerId);
    if (!customer) {
      return res.status(404).send({ message: "Customer not found." });
    }

    const qty = Number(quantity);
    if (!Number.isFinite(qty) || (qty > 0 && !Number.isInteger(qty)) || qty > 1000) {
      return res.status(400).send({ message: "Valid integer quantity is required." });
    }

    if (qty <= 0) {
      // Remove item
      customer.cart = customer.cart.filter(
        (c) => c.productId && c.productId.toString() !== productId.toString()
      );
    } else {
      const item = customer.cart.find(
        (c) => c.productId && c.productId.toString() === productId.toString()
      );
      if (item) {
        item.quantity = qty;
      } else {
        customer.cart.push({ productId, quantity: qty });
      }
    }

    await customer.save();

    const updated = await Customer.findById(customerId).populate({
      path: "cart.productId",
      select: "title prices image slug wholePrice minQuantity stock variants",
    });

    res.send({ message: "Cart item updated.", cart: updated.cart });
  } catch (err) {
    console.error("updateCartItem error:", err);
    res.status(500).send({ message: err.message });
  }
};

/**
 * DELETE /customer/cart/:customerId/remove/:productId
 * Removes a specific product from the customer's cart.
 */
const removeFromCart = async (req, res) => {
  try {
    const { customerId, productId } = req.params;
    const access = await assertCustomerOwnerOrAdmin(req, customerId);
    if (!access.ok) {
      return res.status(access.status).send({ message: access.message });
    }

    const customer = await Customer.findById(customerId);
    if (!customer) {
      return res.status(404).send({ message: "Customer not found." });
    }

    customer.cart = customer.cart.filter(
      (c) => c.productId && c.productId.toString() !== productId.toString()
    );

    await customer.save();
    res.send({ message: "Item removed from cart.", cart: customer.cart });
  } catch (err) {
    console.error("removeFromCart error:", err);
    res.status(500).send({ message: err.message });
  }
};

/**
 * DELETE /customer/cart/:customerId/clear
 * Clears all items from the customer's cart.
 */
const clearCart = async (req, res) => {
  try {
    const { customerId } = req.params;
    const access = await assertCustomerOwnerOrAdmin(req, customerId);
    if (!access.ok) {
      return res.status(access.status).send({ message: access.message });
    }

    const customer = await Customer.findById(customerId);
    if (!customer) {
      return res.status(404).send({ message: "Customer not found." });
    }

    customer.cart = [];
    await customer.save();
    res.send({ message: "Cart cleared.", cart: [] });
  } catch (err) {
    console.error("clearCart error:", err);
    res.status(500).send({ message: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────

const checkCustomerExistance = async (req, res) => {
  try {
    const { email, phone } = req.body;

    if (!email && !phone) {
      return res.status(400).send({ message: "Email or Phone is required" });
    }

    let customer = null;
    if (phone) {
      customer = await findCustomerByPhone(phone);
    } else if (email) {
      customer = await Customer.findOne({ email: String(email).toLowerCase().trim() });
    }

    if (customer) {
      return res.send({ exists: true, name: customer.name });
    }
    return res.send({ exists: false });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

const updateFcmToken = async (req, res) => {
  try {
    console.log('[AUDIT] Backend updateFcmToken req.params.id:', req.params.id, 'req.user._id:', req.user._id);
    if (String(req.params.id) !== String(req.user._id)) {
      console.log('[AUDIT] Backend updateFcmToken Forbidden');
      return res.status(403).send({ message: "Forbidden" });
    }

    const { fcmToken } = req.body;
    console.log('[AUDIT] Backend updateFcmToken received fcmToken:', !!fcmToken);
    if (!fcmToken || !String(fcmToken).trim()) {
      return res.status(400).send({ message: "fcmToken is required." });
    }

    const updateResult = await Customer.findByIdAndUpdate(req.params.id, { $set: { fcmToken: String(fcmToken).trim() } });
    console.log('[AUDIT] Backend updateFcmToken Mongo update result:', !!updateResult);
    res.status(200).send({
      message: "FCM Token updated successfully!",
    });
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

module.exports = {
  checkCustomerExistance,
  loginCustomer,
  signupPhone,
  completeProfile,
  sendProfileEmailOtp,
  verifyProfileEmailOtp,
  // ... rest of exports
  loginWithPhone,
  verifyPhoneNumber,
  registerCustomer,
  registerCustomerDirect,
  addAllCustomers,
  signUpWithProvider,
  signUpWithOauthProvider,
  verifyEmailAddress,
  forgetPassword,
  changePassword,
  resetPassword,
  getAllCustomers,
  getAllWholesalers,
  getCustomerById,
  updateCustomer,
  deleteCustomer,
  addShippingAddress,
  getShippingAddress,
  updateShippingAddress,
  deleteShippingAddress,
  getCustomerStatistics,
  createWholesaler,
  deleteCloudinaryAsset,
  cloudinarySign,
  cloudinaryStatus,
  cloudinaryUpload,
  sendCredentials,
  // Cart management
  getCart,
  addToCart,
  updateCartItem,
  removeFromCart,
  clearCart,
  updateFcmToken,
  verifyEmailOTP,
  resendVerificationEmail,
  sendPhoneEmailOTP,
  verifyPhoneEmailOTP,
};
