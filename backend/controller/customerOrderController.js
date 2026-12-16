require("dotenv").config();
const stripe = require("stripe");
const Razorpay = require("razorpay");
const MailChecker = require("mailchecker");
// const stripe = require("stripe")(`${process.env.STRIPE_KEY}` || null); /// use hardcoded key if env not work

const mongoose = require("mongoose");

const Order = require("../models/Order");
const Customer = require("../models/Customer");
const Product = require("../models/Product");
const Setting = require("../models/Setting");
const Brand = require("../models/Brand");
const Coupon = require("../models/Coupon");
const dayjs = require("dayjs");
const { sendEmail } = require("../lib/email-sender/sender");
const { formatAmountForStripe } = require("../lib/stripe/stripe");
const { handleCreateInvoice } = require("../lib/email-sender/create");
const {
  handleProductQuantity,
  checkStock,
  reserveStockAtomically,
  rollbackReservedStock,
} = require("../lib/stock-controller/others");
const { shiprocketRequest } = require("../services/shiprocketService");
const {
  customerInvoiceEmailBody,
  orderConfirmationBody
} = require("../lib/email-sender/templates/order-to-customer");
const { newOrderAdminEmailBody } = require("../lib/email-sender/templates/order-to-admin/new-order");
const { sendSMS } = require("../lib/sms-sender/sender");
const { populateCartTaxFields, enrichOrderItemsForShiprocket } = require("../utils/cartTaxUtils");
const { mapShiprocketAddressFields } = require("../utils/shiprocketAddressMapper");
const OrderEmailService = require("../services/OrderEmailService");
const {
  assertCustomerProfileForOrder,
  assertCustomerReadyForOrder,
  applyCustomerProfileToUserInfo,
  isFakeName,
} = require("../lib/customer-profile-validation");
const { verifyRazorpayPaymentSignature } = require("../lib/razorpay-verification");
const {
  resolveCashfreeConfig,
  sanitizeCashfreeCustomerPhone,
  sanitizeCashfreeCustomerEmail,
  createCashfreeOrder,
  fetchCashfreeOrder,
  fetchCashfreeOrderPayments,
} = require("../lib/cashfree");
const crypto = require("crypto");
const { createAdminOrderNotification } = require("../lib/admin-order-notifications");

const { notifyCustomerInbox } = require("../lib/customer-inbox-notifications");
const { resolveCustomerContact } = require("../lib/customer-contact");
const {
  buildCompanyInfo,
  enrichOrderForInvoice,
  buildInvoiceEmailOption,
} = require("../lib/order-invoice-utils");

const getEmailLogoUrl = async () => {
  try {
    const storeCustomizationSetting = await Setting.findOne(
      { name: "storeCustomizationSetting" },
      { "setting.navbar.logo": 1, "setting.seo.favicon": 1, _id: 0 }
    );
    const adminLogo =
      storeCustomizationSetting?.setting?.navbar?.logo ||
      storeCustomizationSetting?.setting?.seo?.favicon ||
      "";
    if (adminLogo && String(adminLogo).trim()) return String(adminLogo).trim();
  } catch (_) { }

  if (process.env.STORE_LOGO_URL) return process.env.STORE_LOGO_URL;
  const base = (process.env.STORE_URL || "https://farmacykart.com").replace(/\/$/, "");
  return `${base}/favicon.png`;
};

const sendOrderNotifications = async (order) => {
  try {
    const globalSetting = await Setting.findOne({ name: "globalSetting" });
    const shopName = globalSetting?.setting?.shop_name || "Farmacykart";
    const contactEmail = globalSetting?.setting?.email || "support@farmacykart.com";
    const currency = order.company_info?.currency || "₹";
    const logo = await getEmailLogoUrl();

    // Always use customer profile email from DB — never checkout payload or placeholders
    const contact = await resolveCustomerContact(order, order.user_info || {});
    const customerEmail = contact.email;
    order.user_info = order.user_info || {};
    if (customerEmail) {
      order.user_info.email = customerEmail;
    }
    if (contact.name && !isFakeName(contact.name)) {
      order.user_info.name = contact.name;
    }
    if (contact.phone && !order.user_info.contact) {
      order.user_info.contact = contact.phone;
    }

    // 1) Customer confirmation: Email if real email else SMS
    if (customerEmail && !order.confirmationEmailSent) {
      const emailSent = await OrderEmailService.sendOrderConfirmation(order);
      if (emailSent) {
        order.confirmationEmailSent = true;
      }
    }

    if (!customerEmail && !order.confirmationSmsSent && order.user_info.contact) {
      const smsMessage = `Hi ${order.user_info.name}, your order #${order.invoice} of ${currency}${order.total} has been placed successfully at ${shopName}. Track here: ${process.env.STORE_URL}/user/dashboard`;

      const variables = {
        name: order.user_info.name,
        orderid: order.invoice,
        amount: order.total,
      };

      const smsSent = await sendSMS(order.user_info.contact, smsMessage, variables);
      if (smsSent) {
        order.confirmationSmsSent = true;
      }
    }

    // 2) Customer invoice: Email PDF if real email (failure must not block order)
    if (customerEmail && !order.invoiceEmailSent) {
      try {
        const companyInfo = await buildCompanyInfo(logo);
        const invoiceOrder = enrichOrderForInvoice(order, companyInfo);
        const pdf = await handleCreateInvoice(invoiceOrder, `${order.invoice}.pdf`);
        const option = buildInvoiceEmailOption(
          invoiceOrder,
          companyInfo,
          shopName,
          contactEmail,
          logo
        );

        await sendEmail({
          to: customerEmail,
          replyTo: contactEmail,
          subject: `Farmacykart – Invoice #${order.invoice}`,
          html: customerInvoiceEmailBody(option),
          attachments: [
            {
              filename: `${order.invoice}.pdf`,
              content: pdf,
              contentType: "application/pdf",
            },
          ],
          emailType: "invoice",
        });
        order.invoiceEmailSent = true;
      } catch (err) {
        console.error("Invoice email failed:", err.message);
      }
    }

    // 4) In-app notification: order placed
    if (order.user) {
      await createAdminOrderNotification(order);
      notifyCustomerInbox(order.user, {
        title: "Order Placed",
        description: `Your order #${order.invoice} has been placed successfully.`,
        notificationType: "order_placed",
        clickAction: `/order/${order._id}`,
        campaignId: order._id,
      }).catch((err) => {
        console.error("[inbox] order placed notification failed:", err.message);
      });
    }

    // 3) Company/admin notification email for every order
    if (contactEmail && !order.adminNewOrderEmailSent) {
      try {
        const adminBody = {
          to: contactEmail,
          subject: `New Order #${order.invoice} – ${shopName}`,
          html: newOrderAdminEmailBody({
            shop_name: shopName,
            logo,
            invoice: order.invoice,
            currency,
            total: order.total,
            paymentMethod: order.paymentMethod,
            createdAt: new Date(order.createdAt).toLocaleString(),
            customerName: order.user_info?.name,
            customerPhone: order.user_info?.contact,
            customerEmail,
            address: order.user_info?.address,
            trackingUrl: `${process.env.STORE_URL}/admin/orders`,
            cart: order.cart || [],
          }),
          emailType: "admin-new-order",
        };
        await sendEmail(adminBody);
        order.adminNewOrderEmailSent = true;
      } catch (err) {
        console.error("Admin order email failed:", err.message);
      }
    }

    // 3. Initialize Tracking History if empty
    if (!order.trackingHistory || order.trackingHistory.length === 0) {
      order.trackingHistory = [{
        status: "Order Placed",
        message: "Your order has been successfully placed.",
        timestamp: new Date()
      }];
    }

    await Order.updateOne({ _id: order._id }, {
      $set: {
        confirmationEmailSent: order.confirmationEmailSent,
        confirmationSmsSent: order.confirmationSmsSent,
        invoiceEmailSent: order.invoiceEmailSent,
        adminNewOrderEmailSent: order.adminNewOrderEmailSent,
        trackingHistory: order.trackingHistory
      }
    });

  } catch (error) {
    console.error("sendOrderNotifications error:", error.message);
  }
};

// Helper function to populate brand names in order cart items
const populateBrandNames = async (order) => {
  if (order && order.cart && order.cart.length > 0) {
    // Get all unique brand IDs from cart items
    const brandIds = [...new Set(
      order.cart
        .filter(item => item.brand && mongoose.Types.ObjectId.isValid(item.brand))
        .map(item => item.brand)
    )];

    // Fetch brand names if there are brand IDs
    if (brandIds.length > 0) {
      const brands = await Brand.find({ _id: { $in: brandIds } }).select('_id name');
      const brandMap = {};
      brands.forEach(brand => {
        // Handle multilingual name object - get English name or first available
        const nameObj = brand.name || {};
        brandMap[brand._id.toString()] = nameObj.en || nameObj[Object.keys(nameObj)[0]] || '-';
      });

      // Replace brand IDs with brand names in cart items
      order.cart = order.cart.map(item => {
        if (item.brand && brandMap[item.brand]) {
          return { ...item, brand: brandMap[item.brand] };
        }
        return item;
      });
    }
  }
  return order;
};

const checkStockHandler = async (req, res) => {
  try {
    const cart = req.body.cart || [];
    if (!cart || !Array.isArray(cart) || cart.length === 0) {
      return res.status(400).send({ message: "Cart items are required for stock check." });
    }

    const outOfStockItems = await checkStock(cart);
    if (outOfStockItems.length > 0) {
      return res.status(400).send({
        message: "Some items in your cart are out of stock.",
        outOfStockItems,
      });
    }

    return res.status(200).send({ ok: true, message: "All items in your cart are in stock." });
  } catch (err) {
    return res.status(500).send({ message: err.message });
  }
};

const resolveProductsForCart = async (cart = []) => {
  if (!cart || !Array.isArray(cart) || cart.length === 0) return new Map();

  const objectIds = [];
  const stringIdentifiers = [];
  const titles = [];

  cart.forEach((item) => {
    const candidates = [item._id, item.id, item.productId].filter(Boolean);
    candidates.forEach((cand) => {
      const candStr = String(cand).trim();
      if (mongoose.Types.ObjectId.isValid(candStr)) {
        objectIds.push(candStr);
      } else if (candStr) {
        stringIdentifiers.push(candStr);
      }
    });

    const titleStr = typeof item.title === "string" ? item.title : item.title?.en || "";
    if (titleStr && String(titleStr).trim()) {
      titles.push(String(titleStr).trim());
    }
  });

  const uniqueObjectIds = [...new Set(objectIds)];
  const uniqueStrings = [...new Set(stringIdentifiers)];
  const uniqueTitles = [...new Set(titles)];

  const orConditions = [];
  if (uniqueObjectIds.length > 0) {
    orConditions.push({ _id: { $in: uniqueObjectIds } });
  }
  if (uniqueStrings.length > 0) {
    orConditions.push({ productId: { $in: uniqueStrings } });
    orConditions.push({ sku: { $in: uniqueStrings } });
    orConditions.push({ slug: { $in: uniqueStrings } });
  }
  if (uniqueTitles.length > 0) {
    orConditions.push({ title: { $in: uniqueTitles } });
    orConditions.push({ "title.en": { $in: uniqueTitles } });
  }

  if (orConditions.length === 0) return new Map();

  const dbProducts = await Product.find({ $or: orConditions });

  const productMap = new Map();
  dbProducts.forEach((prod) => {
    if (prod._id) productMap.set(prod._id.toString(), prod);
    if (prod.productId) productMap.set(String(prod.productId).trim(), prod);
    if (prod.sku) productMap.set(String(prod.sku).trim(), prod);
    if (prod.slug) productMap.set(String(prod.slug).trim(), prod);
    if (typeof prod.title === "string") productMap.set(prod.title.trim(), prod);
    if (prod.title?.en) productMap.set(String(prod.title.en).trim(), prod);
  });

  return productMap;
};

const recalculateOrderFinancials = async ({ cart, couponCode, userShippingCost = 0 }) => {
  if (!cart || !Array.isArray(cart) || cart.length === 0) {
    throw new Error("Cart is empty or invalid.");
  }

  const productMap = await resolveProductsForCart(cart);

  let trustedSubTotal = 0;
  const verifiedCart = [];

  for (const item of cart) {
    const keysToTry = [
      item._id?.toString(),
      item.id?.toString(),
      item.productId?.toString(),
      item.slug,
      typeof item.title === "string" ? item.title.trim() : item.title?.en?.trim(),
    ].filter(Boolean);

    let dbProduct = null;
    for (const key of keysToTry) {
      if (productMap.has(key)) {
        dbProduct = productMap.get(key);
        break;
      }
    }

    if (!dbProduct) {
      const itemTitle = typeof item.title === "string" ? item.title : item.title?.en || item.id || item._id;
      throw new Error(`Product not found: ${itemTitle}`);
    }

    let unitPrice = dbProduct.prices?.price ?? 0;
    if (item.isCombination) {
      const variantId = (item.variant?.productId || item.variant?._id || item.variant?.id)?.toString();
      const variant = dbProduct.variants?.find(
        (v) => (v.productId || v._id || v.id)?.toString() === variantId
      );
      if (variant && variant.price !== undefined && variant.price !== null) {
        unitPrice = Number(variant.price);
      }
    }

    const quantity = Number(item.quantity) || 1;
    const itemTotal = unitPrice * quantity;
    trustedSubTotal += itemTotal;

    const mrp = Number(dbProduct.prices?.originalPrice ?? dbProduct.originalPrice ?? dbProduct.mrp ?? unitPrice);
    verifiedCart.push({
      ...item,
      _id: dbProduct._id,
      id: item.id || dbProduct._id.toString(),
      price: unitPrice,
      sellingPrice: unitPrice,
      mrp: item.mrp || mrp,
      originalPrice: item.originalPrice || mrp,
      itemTotal: itemTotal,
      title: item.title || dbProduct.title?.en || dbProduct.title || "Product",
      taxRate: dbProduct.taxRate || 0,
      isPriceInclusive: dbProduct.isPriceInclusive !== undefined ? dbProduct.isPriceInclusive : true,
      hsn: item.hsn || dbProduct.hsnCode || "",
    });
  }

  const cartWithTax = await populateCartTaxFields(verifiedCart);

  const nextTaxSummary = cartWithTax.reduce(
    (acc, item) => {
      const rate = Number(item?.taxRate ?? 0);
      const price = Number(item?.price ?? 0);
      if (!Number.isFinite(rate) || rate <= 0 || !Number.isFinite(price)) {
        return acc;
      }
      const quantity = Number(item?.quantity ?? 1);
      if (item?.isPriceInclusive) {
        const basePrice = price / (1 + rate / 100);
        const taxAmount = (price - basePrice) * quantity;
        acc.inclusiveTax += taxAmount;
      } else {
        const taxAmount = price * (rate / 100) * quantity;
        acc.exclusiveTax += taxAmount;
      }
      return acc;
    },
    { inclusiveTax: 0, exclusiveTax: 0 }
  );
  nextTaxSummary.totalTax = nextTaxSummary.inclusiveTax + nextTaxSummary.exclusiveTax;

  let calculatedDiscountAmount = 0;
  let verifiedCoupon = null;

  if (couponCode && String(couponCode).trim()) {
    const code = String(couponCode).trim();
    const coupon = await Coupon.findOne({ couponCode: code, status: "show" });
    if (coupon) {
      const notExpired = coupon.endTime ? new Date(coupon.endTime) > new Date() : true;
      if (notExpired && trustedSubTotal >= coupon.minimumAmount) {
        verifiedCoupon = {
          couponCode: coupon.couponCode,
          discountAmount: 0,
        };
        const dt = coupon.discountType;
        if (dt && typeof dt === "object" && dt.type) {
          calculatedDiscountAmount =
            dt.type === "fixed"
              ? Number(dt.value) || 0
              : trustedSubTotal * ((Number(dt.value) || 0) / 100);
        }
        verifiedCoupon.discountAmount = Math.max(0, calculatedDiscountAmount);
      }
    }
  }

  const finalDiscount = Math.max(0, calculatedDiscountAmount);
  const finalShippingCost = Math.max(0, Number(userShippingCost) || 0);

  const computedTotal = Math.max(
    0,
    trustedSubTotal + nextTaxSummary.exclusiveTax + finalShippingCost - finalDiscount
  );

  return {
    cartWithTax,
    subTotal: Number(trustedSubTotal.toFixed(2)),
    taxSummary: {
      inclusiveTax: Number(nextTaxSummary.inclusiveTax.toFixed(2)),
      exclusiveTax: Number(nextTaxSummary.exclusiveTax.toFixed(2)),
      totalTax: Number(nextTaxSummary.totalTax.toFixed(2)),
    },
    discount: Number(finalDiscount.toFixed(2)),
    coupon: verifiedCoupon,
    shippingCost: Number(finalShippingCost.toFixed(2)),
    total: Number(computedTotal.toFixed(2)),
  };
};

const createShiprocketOrderForOrder = async (order) => {
  if (!order || !order.user_info || !order.cart || order.cart.length === 0) {
    throw new Error("Order details are incomplete for Shiprocket synchronization.");
  }

  const {
    name = "",
    email = "",
    contact = "",
    address = "",
    city = "",
    state = "",
    country = "India",
    zipCode = "",
    pincode = "",
  } = order.user_info || {};

  const cleanPincode = String(zipCode || pincode || "").replace(/\D/g, "");
  const deliveryPincode = cleanPincode.length === 6 ? cleanPincode : (process.env.SHIPROCKET_PICKUP_PINCODE || "110094");

  const [firstName = "", ...restName] = name.trim().split(" ");
  const lastName = restName.join(" ") || "";

  const orderItems = order.cart.map((item, index) => ({
    name: item.title || item.name || `Item-${index + 1}`,
    sku: item.sku || item.id || item._id || `SKU-${index + 1}`,
    units: item.quantity || 1,
    selling_price: (item.price || item.unit_price || 0).toString(),
    discount: item.discount || "",
    tax: item.tax || "",
    hsn: item.hsn || process.env.SHIPROCKET_DEFAULT_HSN || "3004",
  }));

  const normalizedOrderItems = await enrichOrderItemsForShiprocket(orderItems, order.cart);

  const rawPayload = {
    order_id: String(order.invoice || order._id),
    order_date: dayjs(order.createdAt || new Date()).format("YYYY-MM-DD"),
    pickup_location: process.env.SHIPROCKET_PICKUP_LOCATION || "work",
    billing_customer_name: firstName || name || "Customer",
    billing_last_name: lastName,
    billing_address: address || "Default Address",
    billing_city: city || "City",
    billing_pincode: deliveryPincode,
    billing_state: state || city || "State",
    billing_country: country || "India",
    billing_email: email || "customer@farmacykart.com",
    billing_phone: contact || "0000000000",
    shipping_is_billing: true,
    shipping_customer_name: firstName || name || "Customer",
    shipping_last_name: lastName,
    shipping_address: address || "Default Address",
    shipping_city: city || "City",
    shipping_pincode: deliveryPincode,
    shipping_country: country || "India",
    shipping_state: state || city || "State",
    shipping_email: email || "customer@farmacykart.com",
    shipping_phone: contact || "0000000000",
    order_items: normalizedOrderItems,
    payment_method: order.paymentMethod === "COD" || order.paymentMethod === "Cash" ? "COD" : "Prepaid",
    shipping_charges: Number(order.shippingCost || 0),
    total_discount: Number(order.discount || 0),
    sub_total: Number(order.subTotal || order.total || 0),
    length: 10,
    breadth: 10,
    height: 2,
    weight: 0.5,
  };

  const payload = mapShiprocketAddressFields(rawPayload);

  const response = await shiprocketRequest("post", "v1/external/orders/create/adhoc", payload);

  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        shiprocketSyncStatus: "Created",
        "shiprocket.order_id": response?.order_id || payload.order_id,
        "shiprocket.shipment_id": response?.shipment_id,
        "shiprocket.status": response?.status || response?.status_code,
        "shiprocket.last_synced": new Date(),
        shiprocketLastError: "",
      },
    }
  );

  return response;
};

const retryShiprocketSync = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).send({ message: "Order not found" });
    }

    const adminRoles = ["Admin", "Super Admin", "Manager", "CEO"];
    const isAdminUser = req.user?.role && adminRoles.includes(req.user.role);
    if (!isAdminUser && order.user?.toString() !== req.user?._id?.toString()) {
      return res.status(403).send({ message: "Unauthorized access to order." });
    }

    await Order.updateOne(
      { _id: order._id },
      { $set: { shiprocketSyncStatus: "Retrying" }, $inc: { shiprocketRetryCount: 1 } }
    );

    try {
      const shiprocketRes = await createShiprocketOrderForOrder(order);
      return res.status(200).send({ message: "Shiprocket sync successful", data: shiprocketRes });
    } catch (err) {
      await Order.updateOne(
        { _id: order._id },
        { $set: { shiprocketSyncStatus: "Failed", shiprocketLastError: err.message } }
      );
      return res.status(500).send({ message: `Shiprocket sync failed: ${err.message}` });
    }
  } catch (err) {
    return res.status(500).send({ message: err.message });
  }
};

const extractAndValidateCheckoutRequestId = (req) => {
  const headerKey =
    req.headers["idempotency-key"] ||
    (typeof req.get === "function" ? req.get("idempotency-key") : undefined);
  const bodyKey = req.body?.checkoutRequestId;

  const cleanHeader =
    typeof headerKey === "string" ? headerKey.trim() : undefined;
  const cleanBody =
    typeof bodyKey === "string" ? bodyKey.trim() : undefined;

  if (cleanHeader && cleanBody && cleanHeader !== cleanBody) {
    return {
      error: "Idempotency key does not match checkout request ID.",
      status: 400,
    };
  }

  const rawKey = cleanHeader || cleanBody;
  if (!rawKey) {
    return { key: undefined };
  }

  if (rawKey.length > 255) {
    return {
      error: "Invalid checkout request ID or idempotency key length.",
      status: 400,
    };
  }

  return { key: rawKey };
};

const addOrder = async (req, res) => {
  try {
    if (!req.user?._id) {
      return res.status(401).send({ message: "Authentication required to place an order." });
    }

    const profileCheck = await assertCustomerReadyForOrder(req.user._id, req.body.user_info || {});
    if (!profileCheck.ok) {
      return res.status(400).send({ message: profileCheck.message });
    }

    const {
      key: checkoutRequestId,
      error: keyError,
      status: keyStatus,
    } = extractAndValidateCheckoutRequestId(req);

    if (keyError) {
      return res.status(keyStatus || 400).send({ message: keyError });
    }

    if (checkoutRequestId) {
      const existingOrder = await Order.findOne({ checkoutRequestId });
      if (existingOrder) {
        if (existingOrder.user?.toString() !== req.user._id.toString()) {
          return res.status(400).send({ message: "Idempotency key payload mismatch." });
        }
        return res.status(200).send(existingOrder);
      }
    }

    const couponCode = req.body.coupon?.couponCode || req.body.couponCode || null;
    const userShippingCost = req.body.shippingCost || 0;

    let financials;
    try {
      financials = await recalculateOrderFinancials({
        cart: req.body.cart || [],
        couponCode,
        userShippingCost,
      });
    } catch (finErr) {
      return res.status(400).send({ message: finErr.message });
    }

    // Pre-check stock
    const outOfStockItems = await checkStock(financials.cartWithTax);
    if (outOfStockItems.length > 0) {
      return res.status(400).send({
        message: "Some items in your cart are out of stock.",
        outOfStockItems,
      });
    }

    // Atomic Stock Reservation
    let stockReservation;
    let session = null;
    try {
      if (mongoose.connection.readyState === 1 && typeof mongoose.startSession === "function") {
        try {
          session = await mongoose.startSession();
        } catch (_) {
          session = null;
        }
      }

      if (session) {
        await session.withTransaction(async () => {
          stockReservation = await reserveStockAtomically(financials.cartWithTax, session);
          if (!stockReservation.ok) {
            throw new Error(stockReservation.error);
          }
        });
        session.endSession();
      } else {
        stockReservation = await reserveStockAtomically(financials.cartWithTax);
        if (!stockReservation.ok) {
          return res.status(400).send({ message: stockReservation.error });
        }
      }
    } catch (stockErr) {
      if (session) session.endSession();
      return res.status(400).send({ message: stockErr.message || "Failed to reserve stock." });
    }

    const userInfo = applyCustomerProfileToUserInfo(
      req.body.user_info || {},
      profileCheck.customer
    );

    const paymentMethod = req.body.paymentMethod === "Cash" ? "COD" : (req.body.paymentMethod || "COD");

    const newOrderData = {
      ...req.body,
      user_info: userInfo,
      cart: financials.cartWithTax,
      subTotal: financials.subTotal,
      taxSummary: financials.taxSummary,
      discount: financials.discount,
      coupon: financials.coupon,
      shippingCost: financials.shippingCost,
      total: financials.total,
      user: req.user._id,
      paymentMethod,
      paymentStatus: "Pending",
      shiprocketSyncStatus: "Pending",
    };

    if (checkoutRequestId) {
      newOrderData.checkoutRequestId = checkoutRequestId;
    } else {
      delete newOrderData.checkoutRequestId;
    }

    const newOrder = new Order(newOrderData);

    let order;
    try {
      order = await newOrder.save();
    } catch (saveErr) {
      // Handle E11000 duplicate key error for concurrent requests
      if (saveErr.code === 11000) {
        if (stockReservation?.reservedItems) {
          await rollbackReservedStock(stockReservation.reservedItems);
        }
        if (checkoutRequestId) {
          const existingDoc = await Order.findOne({ checkoutRequestId });
          if (existingDoc) {
            return res.status(200).send(existingDoc);
          }
        }
        console.error("Duplicate key error during order save:", saveErr.message);
        return res.status(409).send({
          message: "An order with these details is already being processed. Please check your orders.",
        });
      }
      if (stockReservation?.reservedItems) {
        await rollbackReservedStock(stockReservation.reservedItems);
      }
      throw saveErr;
    }

    res.status(201).send(order);

    // Non-blocking notifications
    sendOrderNotifications(order);

    // Backend Shiprocket synchronization
    createShiprocketOrderForOrder(order).catch(async (srErr) => {
      console.error("Backend Shiprocket order sync failed:", srErr.message);
      await Order.updateOne(
        { _id: order._id },
        {
          $set: {
            shiprocketSyncStatus: "Failed",
            shiprocketLastError: srErr.message,
          },
        }
      );
    });

  } catch (err) {
    console.error("addOrder error:", err);
    res.status(500).send({
      message: err.message || "Internal server error during order creation.",
    });
  }
};

//create payment intent for stripe
const createPaymentIntent = async (req, res) => {
  const { total: amount, cardInfo: payment_intent, email } = req.body;
  // console.log("req.body", req.body);
  // Validate the amount that was passed from the client.
  if (!(amount >= process.env.MIN_AMOUNT && amount <= process.env.MAX_AMOUNT)) {
    return res.status(500).json({ message: "Invalid amount." });
  }
  const storeSetting = await Setting.findOne({ name: "storeSetting" });
  const stripeSecret = storeSetting?.setting?.stripe_secret;
  const stripeInstance = stripe(stripeSecret);
  if (payment_intent.id) {
    try {
      const current_intent = await stripeInstance.paymentIntents.retrieve(
        payment_intent.id
      );
      // If PaymentIntent has been created, just update the amount.
      if (current_intent) {
        const updated_intent = await stripeInstance.paymentIntents.update(
          payment_intent.id,
          {
            amount: formatAmountForStripe(amount, "usd"),
          }
        );
        // console.log("updated_intent", updated_intent);
        return res.send(updated_intent);
      }
    } catch (err) {
      // console.log("error", err);

      if (err.code !== "resource_missing") {
        const errorMessage =
          err instanceof Error ? err.message : "Internal server error";
        return res.status(500).send({ message: errorMessage });
      }
    }
  }
  try {
    // Create PaymentIntent from body params.
    const params = {
      amount: formatAmountForStripe(amount, "usd"),
      currency: "usd",
      description: process.env.STRIPE_PAYMENT_DESCRIPTION || "",
      automatic_payment_methods: {
        enabled: true,
      },
    };
    const payment_intent = await stripeInstance.paymentIntents.create(params);
    // console.log("payment_intent", payment_intent);

    res.send(payment_intent);
  } catch (err) {
    const errorMessage =
      err instanceof Error ? err.message : "Internal server error";
    res.status(500).send({ message: errorMessage });
  }
};

const createOrderByRazorPay = async (req, res) => {
  console.log("--- createOrderByRazorPay Start ---");
  console.log("Request Body:", JSON.stringify(req.body, null, 2));
  try {
    if (req.body.cart) {
      console.log("Checking stock for cart items...");
      const outOfStockItems = await checkStock(req.body.cart);
      if (outOfStockItems.length > 0) {
        console.log("Stock check failed:", JSON.stringify(outOfStockItems));
        return res.status(400).send({
          message: "Some items in your cart are out of stock.",
          outOfStockItems,
        });
      }
      console.log("Stock check passed.");
    }

    // If this is just a stock check request, return success early
    if (req.body.checkOnly) {
      return res.send({ message: "Stock check passed" });
    }

    console.log("Fetching store settings...");
    const storeSetting = await Setting.findOne({ name: "storeSetting" });

    if (!storeSetting || !storeSetting.setting) {
      console.log("Store settings not found in database.");
      return res.status(400).send({
        message: "Store settings (storeSetting) not found in database. Please configure them in the admin panel.",
      });
    }

    const razorpayId = storeSetting?.setting?.razorpay_id;
    const razorpaySecret = storeSetting?.setting?.razorpay_secret;
    const razorpayStatus = storeSetting?.setting?.razorpay_status;

    console.log("Razorpay Status:", razorpayStatus);
    console.log("Razorpay ID:", razorpayId ? "Present" : "Missing");
    console.log("Razorpay Secret:", razorpaySecret ? "Present" : "Missing");

    if (!razorpayStatus) {
      console.log("Razorpay is disabled in settings.");
      return res.status(400).send({
        message: "Razorpay payment gateway is not enabled in store settings.",
      });
    }

    if (!razorpayId || !razorpaySecret) {
      console.log("Razorpay credentials missing.");
      return res.status(400).send({
        message: "Razorpay Key ID or Secret Key is missing in store settings.",
      });
    }

    const amount = parseFloat(req.body.amount);
    console.log("Parsed Amount:", amount);

    if (isNaN(amount) || amount <= 0) {
      console.log("Invalid amount detected.");
      return res.status(400).send({
        message: `Invalid amount: ${req.body.amount}. Amount must be a number greater than 0.`,
      });
    }

    console.log("Initializing Razorpay instance...");
    const instance = new Razorpay({
      key_id: razorpayId,
      key_secret: razorpaySecret,
    });

    const options = {
      amount: Math.round(amount * 100), // Convert to paise
      currency: "INR",
      receipt: `receipt_${Date.now()}`,
    };

    console.log("Creating Razorpay order with options:", JSON.stringify(options));
    const order = await instance.orders.create(options);

    if (!order || !order.id) {
      console.log("Razorpay order creation returned no ID.");
      return res.status(500).send({
        message: "Error occurred when creating Razorpay order!",
      });
    }

    console.log("Razorpay order created successfully:", order.id);
    res.send(order);
  } catch (err) {
    console.error("Razorpay order creation error:", err);
    res.status(500).send({
      message: err.message || "Failed to create Razorpay order. Please check your credentials.",
    });
  } finally {
    console.log("--- createOrderByRazorPay End ---");
  }
};

const addRazorpayOrder = async (req, res) => {
  try {
    if (!req.user?._id) {
      return res.status(401).send({ message: "Authentication required for online payment orders." });
    }

    const profileCheck = await assertCustomerReadyForOrder(req.user._id, req.body.user_info || {});
    if (!profileCheck.ok) {
      return res.status(400).send({ message: profileCheck.message });
    }

    const {
      key: checkoutRequestId,
      error: keyError,
      status: keyStatus,
    } = extractAndValidateCheckoutRequestId(req);

    if (keyError) {
      return res.status(keyStatus || 400).send({ message: keyError });
    }

    if (checkoutRequestId) {
      const existingOrder = await Order.findOne({ checkoutRequestId });
      if (existingOrder) {
        if (existingOrder.user?.toString() !== req.user._id.toString()) {
          return res.status(400).send({ message: "Idempotency key payload mismatch." });
        }
        return res.status(200).send(existingOrder);
      }
    }

    const paymentInfo = req.body.cardInfo || req.body.paymentData || {};
    const razorpay_order_id =
      paymentInfo.razorpay_order_id || paymentInfo.order_id;
    const razorpay_payment_id =
      paymentInfo.razorpay_payment_id || paymentInfo.payment_id;
    const razorpay_signature = paymentInfo.razorpay_signature;

    const storeSetting = await Setting.findOne({ name: "storeSetting" });
    const razorpaySecret = storeSetting?.setting?.razorpay_secret;

    const verification = verifyRazorpayPaymentSignature(
      { razorpay_order_id, razorpay_payment_id, razorpay_signature },
      razorpaySecret
    );

    if (!verification.valid) {
      return res.status(400).send({
        message: verification.message || "Payment verification failed.",
      });
    }

    const outOfStockItems = await checkStock(req.body.cart);
    if (outOfStockItems.length > 0) {
      return res.status(400).send({
        message: "Some items in your cart are out of stock.",
        outOfStockItems,
      });
    }

    const cartWithTax = await populateCartTaxFields(req.body.cart || []);
    const userInfo = applyCustomerProfileToUserInfo(
      req.body.user_info || {},
      profileCheck.customer
    );

    const newOrderData = {
      ...req.body,
      user_info: userInfo,
      cart: cartWithTax,
      user: req.user._id,
      cardInfo: {
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
      },
      paymentMethod: req.body.paymentMethod || "Online",
    };

    if (checkoutRequestId) {
      newOrderData.checkoutRequestId = checkoutRequestId;
    } else {
      delete newOrderData.checkoutRequestId;
    }

    const newOrder = new Order(newOrderData);

    let order;
    try {
      order = await newOrder.save();
    } catch (saveErr) {
      if (saveErr.code === 11000) {
        if (checkoutRequestId) {
          const existingDoc = await Order.findOne({ checkoutRequestId });
          if (existingDoc) {
            return res.status(200).send(existingDoc);
          }
        }
        console.error("Duplicate key error during Razorpay order save:", saveErr.message);
        return res.status(409).send({
          message: "An order with these details is already being processed. Please check your orders.",
        });
      }
      throw saveErr;
    }

    res.status(201).send(order);
    handleProductQuantity(order.cart);

    // Send notifications after order is created (non-blocking)
    sendOrderNotifications(order);
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const ALLOWED_RETURN_HOSTS = new Set([
  "farmacykart.com",
  "www.farmacykart.com",
  "localhost",
  "127.0.0.1",
]);

const resolveSafeCashfreeReturnUrl = (rawReturnUrl) => {
  const fallbackBase = (process.env.STORE_URL || "https://farmacykart.com").replace(/\/+$/, "");
  const fallbackUrl = `${fallbackBase}/checkout?cf_order_id={order_id}`;
  if (!rawReturnUrl || typeof rawReturnUrl !== "string") return fallbackUrl;

  try {
    const parsed = new URL(rawReturnUrl);
    if (!["http:", "https:"].includes(parsed.protocol)) return fallbackUrl;
    if (!ALLOWED_RETURN_HOSTS.has(parsed.hostname.toLowerCase())) return fallbackUrl;
    const cleanPath = parsed.pathname.replace(/\/+$/, "") || "/checkout";
    return `${parsed.origin}${cleanPath}?cf_order_id={order_id}`;
  } catch (_) {
    return fallbackUrl;
  }
};

const resolveSafeCashfreeNotifyUrl = (req) => {
  const configuredApiUrl = (process.env.API_URL || "").trim().replace(/\/+$/, "");
  if (configuredApiUrl && configuredApiUrl.startsWith("https://")) {
    return `${configuredApiUrl}/api/webhook/cashfree`;
  }
  const host = req?.get?.("host") || "";
  if (host && !host.includes("localhost") && !host.includes("127.0.0.1")) {
    const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
    return `${proto}://${host}/api/webhook/cashfree`;
  }
  return null;
};

const createOrderByCashfree = async (req, res) => {
  try {
    if (!req.user?._id) {
      return res.status(401).send({ message: "Authentication required to initiate payment." });
    }

    const profileCheck = await assertCustomerReadyForOrder(req.user._id, req.body.user_info || {});
    if (!profileCheck.ok) {
      return res.status(400).send({ message: profileCheck.message });
    }

    const {
      key: checkoutRequestId,
      error: keyError,
      status: keyStatus,
    } = extractAndValidateCheckoutRequestId(req);

    if (keyError) {
      return res.status(keyStatus || 400).send({ message: keyError });
    }

    if (checkoutRequestId) {
      const existingOrder = await Order.findOne({ checkoutRequestId });
      if (existingOrder) {
        if (existingOrder.user?.toString() !== req.user._id.toString()) {
          return res.status(400).send({ message: "Idempotency key payload mismatch." });
        }
        return res.status(200).send({ alreadyPaid: true, order: existingOrder });
      }
    }

    const storeSetting = await Setting.findOne({ name: "storeSetting" });
    const cashfreeConfig = resolveCashfreeConfig(storeSetting);

    if (!cashfreeConfig.enabled) {
      return res.status(400).send({
        message: cashfreeConfig.hasCredentials
          ? "Cashfree payment gateway is disabled in store settings."
          : "Cashfree API credentials are not configured.",
      });
    }

    const couponCode = req.body.coupon?.couponCode || req.body.couponCode || null;
    const userShippingCost = req.body.shippingCost || 0;

    let financials;
    try {
      financials = await recalculateOrderFinancials({
        cart: req.body.cart || [],
        couponCode,
        userShippingCost,
      });
    } catch (finErr) {
      return res.status(400).send({ message: finErr.message });
    }

    const outOfStockItems = await checkStock(financials.cartWithTax);
    if (outOfStockItems.length > 0) {
      return res.status(400).send({
        message: "Some items in your cart are out of stock.",
        outOfStockItems,
      });
    }

    if (!Number.isFinite(financials.total) || financials.total <= 0) {
      return res.status(400).send({
        message: "Order total must be greater than 0 for online payment.",
      });
    }

    const customer = profileCheck.customer;
    const userInfo = req.body.user_info || {};
    const cfOrderId = `FK_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const customerName =
      String(userInfo.name || customer.name || "Farmacykart Customer").trim().slice(0, 100);
    const customerEmail = sanitizeCashfreeCustomerEmail(
      userInfo.email || customer.email,
      req.user._id
    );
    const customerPhone = sanitizeCashfreeCustomerPhone(
      userInfo.contact || customer.phone
    );

    const returnUrl = resolveSafeCashfreeReturnUrl(req.body.returnUrl);
    const notifyUrl = resolveSafeCashfreeNotifyUrl(req);

    const payload = {
      order_id: cfOrderId,
      order_amount: Number(financials.total.toFixed(2)),
      order_currency: "INR",
      customer_details: {
        customer_id: String(req.user._id),
        customer_name: customerName,
        customer_email: customerEmail,
        customer_phone: customerPhone,
      },
      order_meta: {
        return_url: returnUrl,
        ...(notifyUrl ? { notify_url: notifyUrl } : {}),
      },
      order_note: `Farmacykart checkout (${financials.cartWithTax.length} items)`,
    };

    const cfOrder = await createCashfreeOrder(payload, cashfreeConfig);
    if (!cfOrder || !cfOrder.payment_session_id) {
      return res.status(502).send({
        message: "Cashfree did not return a payment session. Please try again.",
      });
    }

    return res.status(200).send({
      cfOrderId: cfOrder.order_id,
      cfInternalOrderId: cfOrder.cf_order_id,
      paymentSessionId: cfOrder.payment_session_id,
      orderAmount: cfOrder.order_amount,
      orderCurrency: cfOrder.order_currency || "INR",
      environment: cashfreeConfig.env,
      financials: {
        subTotal: financials.subTotal,
        shippingCost: financials.shippingCost,
        discount: financials.discount,
        total: financials.total,
      },
    });
  } catch (err) {
    const cfError = err?.response?.data;
    console.error("Cashfree order creation error:", cfError || err.message);
    return res.status(500).send({
      message:
        cfError?.message ||
        err.message ||
        "Failed to initialize Cashfree payment order.",
    });
  }
};

const verifyCashfreePaymentAndCreateOrder = async (req, res) => {
  try {
    if (!req.user?._id) {
      return res.status(401).send({ message: "Authentication required for online payment orders." });
    }

    const cfOrderId = String(req.body.cfOrderId || req.body.order_id || "").trim();
    if (!cfOrderId) {
      return res.status(400).send({ message: "Cashfree order ID is required for verification." });
    }

    const profileCheck = await assertCustomerReadyForOrder(req.user._id, req.body.user_info || {});
    if (!profileCheck.ok) {
      return res.status(400).send({ message: profileCheck.message });
    }

    const {
      key: checkoutRequestId,
      error: keyError,
      status: keyStatus,
    } = extractAndValidateCheckoutRequestId(req);

    if (keyError) {
      return res.status(keyStatus || 400).send({ message: keyError });
    }

    if (checkoutRequestId) {
      const existingByReq = await Order.findOne({ checkoutRequestId });
      if (existingByReq) {
        if (existingByReq.user?.toString() !== req.user._id.toString()) {
          return res.status(400).send({ message: "Idempotency key payload mismatch." });
        }
        return res.status(200).send(existingByReq);
      }
    }

    const existingByCfOrder = await Order.findOne({ "cardInfo.cashfree_order_id": cfOrderId });
    if (existingByCfOrder) {
      if (existingByCfOrder.user?.toString() !== req.user._id.toString()) {
        return res.status(403).send({ message: "Unauthorized access to Cashfree order." });
      }
      return res.status(200).send(existingByCfOrder);
    }

    const storeSetting = await Setting.findOne({ name: "storeSetting" });
    const cashfreeConfig = resolveCashfreeConfig(storeSetting);
    if (!cashfreeConfig.hasCredentials) {
      return res.status(400).send({ message: "Cashfree API credentials are not configured." });
    }

    const cfOrder = await fetchCashfreeOrder(cfOrderId, cashfreeConfig);
    if (!cfOrder || cfOrder.order_id !== cfOrderId) {
      return res.status(404).send({ message: "Cashfree order record not found." });
    }

    const cfCustomerId = cfOrder.customer_details?.customer_id;
    if (cfCustomerId && String(cfCustomerId) !== String(req.user._id)) {
      return res.status(403).send({ message: "Cashfree order does not belong to current customer." });
    }

    let cfPayments = [];
    try {
      const paymentsRes = await fetchCashfreeOrderPayments(cfOrderId, cashfreeConfig);
      cfPayments = Array.isArray(paymentsRes) ? paymentsRes : [];
    } catch (payErr) {
      console.warn("Could not fetch Cashfree payment attempts:", payErr?.message);
    }

    if (cfOrder.order_status !== "PAID") {
      const latestAttempt = cfPayments[0];
      return res.status(400).send({
        message:
          latestAttempt?.payment_message ||
          `Payment is not completed (status: ${cfOrder.order_status}).`,
        paymentStatus: cfOrder.order_status,
      });
    }

    const couponCode = req.body.coupon?.couponCode || req.body.couponCode || null;
    const userShippingCost = req.body.shippingCost || 0;

    let financials;
    try {
      financials = await recalculateOrderFinancials({
        cart: req.body.cart || [],
        couponCode,
        userShippingCost,
      });
    } catch (finErr) {
      return res.status(400).send({ message: finErr.message });
    }

    const paidAmount = Number(cfOrder.order_amount);
    if (!Number.isFinite(paidAmount) || Math.abs(paidAmount - financials.total) > 1) {
      return res.status(400).send({
        message: "Paid amount does not match calculated order total.",
      });
    }

    const outOfStockItems = await checkStock(financials.cartWithTax);
    if (outOfStockItems.length > 0) {
      return res.status(400).send({
        message: "Some items in your cart are out of stock.",
        outOfStockItems,
      });
    }

    let stockReservation;
    let session = null;
    try {
      if (mongoose.connection.readyState === 1 && typeof mongoose.startSession === "function") {
        try {
          session = await mongoose.startSession();
        } catch (_) {
          session = null;
        }
      }

      if (session) {
        await session.withTransaction(async () => {
          stockReservation = await reserveStockAtomically(financials.cartWithTax, session);
          if (!stockReservation.ok) {
            throw new Error(stockReservation.error);
          }
        });
        session.endSession();
      } else {
        stockReservation = await reserveStockAtomically(financials.cartWithTax);
        if (!stockReservation.ok) {
          return res.status(400).send({ message: stockReservation.error });
        }
      }
    } catch (stockErr) {
      if (session) session.endSession();
      return res.status(400).send({ message: stockErr.message || "Failed to reserve stock." });
    }

    const successPayment =
      cfPayments.find((p) => p.payment_status === "SUCCESS") || cfPayments[0] || {};
    const userInfo = applyCustomerProfileToUserInfo(
      req.body.user_info || {},
      profileCheck.customer
    );

    const newOrderData = {
      ...req.body,
      user_info: userInfo,
      cart: financials.cartWithTax,
      subTotal: financials.subTotal,
      taxSummary: financials.taxSummary,
      discount: financials.discount,
      coupon: financials.coupon,
      shippingCost: financials.shippingCost,
      total: financials.total,
      user: req.user._id,
      paymentMethod: "Cashfree",
      paymentStatus: "Paid",
      paidAt: successPayment.payment_completion_time
        ? new Date(successPayment.payment_completion_time)
        : new Date(),
      shiprocketSyncStatus: "Pending",
      cardInfo: {
        gateway: "Cashfree",
        environment: cashfreeConfig.env,
        cashfree_order_id: cfOrderId,
        cf_order_id: cfOrder.cf_order_id,
        cf_payment_id: successPayment.cf_payment_id,
        bank_reference: successPayment.bank_reference,
        payment_group: successPayment.payment_group,
        payment_method: successPayment.payment_method,
        payment_status: cfOrder.order_status,
        order_amount: paidAmount,
      },
    };

    if (checkoutRequestId) {
      newOrderData.checkoutRequestId = checkoutRequestId;
    } else {
      delete newOrderData.checkoutRequestId;
    }

    const newOrder = new Order(newOrderData);
    let order;
    try {
      order = await newOrder.save();
    } catch (saveErr) {
      if (stockReservation?.reservedItems) {
        await rollbackReservedStock(stockReservation.reservedItems);
      }
      if (saveErr.code === 11000 && checkoutRequestId) {
        const existingDoc = await Order.findOne({ checkoutRequestId });
        if (existingDoc) {
          return res.status(200).send(existingDoc);
        }
      }
      throw saveErr;
    }

    res.status(201).send(order);

    sendOrderNotifications(order);

    createShiprocketOrderForOrder(order).catch(async (srErr) => {
      console.error("Backend Shiprocket order sync failed (Cashfree):", srErr.message);
      await Order.updateOne(
        { _id: order._id },
        {
          $set: {
            shiprocketSyncStatus: "Failed",
            shiprocketLastError: srErr.message,
          },
        }
      );
    });
  } catch (err) {
    const cfError = err?.response?.data;
    console.error("Cashfree verify order error:", cfError || err.message);
    return res.status(500).send({
      message: cfError?.message || err.message || "Failed to verify Cashfree payment.",
    });
  }
};

// get all orders user
const getOrderCustomer = async (req, res) => {
  try {
    if (!req.user || !req.user._id) {
      console.log("getOrderCustomer: No req.user or req.user._id", req.user);
      return res.status(401).send({
        message: "User not authenticated",
      });
    }
    console.log("getOrderCustomer for user:", req.user._id);
    const { page, limit } = req.query;

    const pages = Number(page) || 1;
    const limits = Number(limit) || 8;
    const skip = (pages - 1) * limits;

    const totalDoc = await Order.countDocuments({ user: req.user._id });

    // total padding order count
    const totalPendingOrder = await Order.aggregate([
      {
        $match: {
          status: "Pending",
          user: mongoose.Types.ObjectId(req.user._id),
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: "$total" },
          count: {
            $sum: 1,
          },
        },
      },
    ]);

    // total padding order count
    const totalProcessingOrder = await Order.aggregate([
      {
        $match: {
          status: "Processing",
          user: mongoose.Types.ObjectId(req.user._id),
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: "$total" },
          count: {
            $sum: 1,
          },
        },
      },
    ]);

    const totalDeliveredOrder = await Order.aggregate([
      {
        $match: {
          status: "Delivered",
          user: mongoose.Types.ObjectId(req.user._id),
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: "$total" },
          count: {
            $sum: 1,
          },
        },
      },
    ]);

    // today order amount

    // query for orders
    const orders = await Order.find({ user: req.user._id })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limits);

    // Populate brand names in all orders
    const ordersWithBrandNames = await Promise.all(
      orders.map(order => populateBrandNames(order.toObject()))
    );

    res.send({
      orders: ordersWithBrandNames,
      limits,
      pages,
      pending: totalPendingOrder.length === 0 ? 0 : totalPendingOrder[0].count,
      processing:
        totalProcessingOrder.length === 0 ? 0 : totalProcessingOrder[0].count,
      delivered:
        totalDeliveredOrder.length === 0 ? 0 : totalDeliveredOrder[0].count,

      totalDoc,
    });
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};
const getOrderById = async (req, res) => {
  try {
    // console.log("getOrderById");
    const order = await Order.findById(req.params.id);

    // Populate brand names in cart items
    let orderWithBrandNames = await populateBrandNames(order.toObject());

    // Populate taxRate and HSN from Product collection
    orderWithBrandNames.cart = await populateCartTaxFields(orderWithBrandNames.cart);

    res.send(orderWithBrandNames);
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const sendEmailInvoiceToCustomer = async (req, res) => {
  try {
    const user = req.body.user_info;
    // Validate email using MailChecker
    // Validate email using MailChecker
    if (!MailChecker.isValid(user?.email)) {
      // Return a response indicating invalid email instead of using process.exit
      return res.status(400).send({
        message:
          "Invalid or disposable email address. Please provide a valid email.",
      });
    }
    // console.log("sendEmailInvoiceToCustomer");
    const pdf = await handleCreateInvoice(req.body, `${req.body.invoice}.pdf`);
    const globalSetting = await Setting.findOne({ name: "globalSetting" });

    const option = {
      date: req.body.date,
      invoice: req.body.invoice,
      status: req.body.status,
      method: req.body.paymentMethod,
      subTotal: req.body.subTotal,
      total: req.body.total,
      discount: req.body.discount,
      shipping: req.body.shippingCost,
      currency: req.body.company_info.currency,
      company_name: req.body.company_info.company,
      company_address: req.body.company_info.address,
      company_phone: req.body.company_info.phone,
      company_email: req.body.company_info.email,
      company_website: req.body.company_info.website,
      vat_number: req.body?.company_info?.vat_number,
      name: user?.name,
      email: user?.email,
      contact_email: globalSetting?.setting?.email || "support@Farmacykart.com",
      shop_name: globalSetting?.setting?.shop_name || "Farmacykart",
      phone: user?.phone,
      address: user?.address,
      cart: req.body.cart,
    };

    const body = {
      to: user.email,
      replyTo: globalSetting?.setting?.email || req.body.company_info?.email,
      subject: `Farmacykart – Invoice #${req.body.invoice}`,
      html: customerInvoiceEmailBody(option),
      attachments: [
        {
          filename: `${req.body.invoice}.pdf`,
          content: pdf,
        },
      ],
    };
    const message = `Invoice successfully sent to the customer ${user.name}`;
    try {
      await sendEmail(body);
      res.send({ message });
    } catch (emailErr) {
      console.error("Email send failed (non-blocking):", emailErr.message || emailErr);
      res.status(200).send({ message, emailError: emailErr.message || String(emailErr) });
    }
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const requestRefund = async (req, res) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, user: req.user._id });
    if (!order) {
      return res.status(404).send({ message: "Order not found" });
    }

    if (order.status !== "Delivered") {
      return res.status(400).send({ message: "Refund can only be requested for Delivered orders." });
    }

    const {
      buildEligibilityResult,
    } = require("../lib/return-request-utils");

    const eligibility = await buildEligibilityResult(order, req.user._id);
    if (!eligibility.eligible) {
      return res.status(400).send({ message: eligibility.reason });
    }

    return res.status(400).send({
      message:
        "Please submit a return request from the Returns section in the app. Legacy refund endpoint is disabled.",
      code: "USE_RETURN_REQUEST_API",
    });
  } catch (err) {
    res.status(500).send({ message: err.message });
  }
};

module.exports = {
  addOrder,
  checkStockHandler,
  retryShiprocketSync,
  getOrderById,
  getOrderCustomer,
  createPaymentIntent,
  createOrderByRazorPay,
  addRazorpayOrder,
  createOrderByCashfree,
  verifyCashfreePaymentAndCreateOrder,
  sendEmailInvoiceToCustomer,
  requestRefund,
};
