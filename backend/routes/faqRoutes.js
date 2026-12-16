const express = require("express");
const router = express.Router();
const {
  createFaq,
  getPublicFaqs,
  getAllFaqs,
  getFaqById,
  updateFaq,
  deleteFaq,
} = require("../controller/faqController");
const { isAuth, isAdmin } = require("../config/auth");

// Public FAQs for storefront
router.get("/", getPublicFaqs);

// Admin listing & management
router.get("/admin/all", isAuth, isAdmin, getAllFaqs);
router.get("/:id", isAuth, isAdmin, getFaqById);
router.post("/", isAuth, isAdmin, createFaq);
router.put("/:id", isAuth, isAdmin, updateFaq);
router.delete("/:id", isAuth, isAdmin, deleteFaq);

module.exports = router;


