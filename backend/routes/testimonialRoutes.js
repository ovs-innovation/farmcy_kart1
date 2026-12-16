const express = require("express");
const router = express.Router();
const {
  createTestimonial,
  getPublicTestimonials,
  getAllTestimonials,
  getTestimonialById,
  updateTestimonial,
  deleteTestimonial,
} = require("../controller/testimonialController");
const { isAuth, isAdmin } = require("../config/auth");

// Public testimonials for storefront
router.get("/", getPublicTestimonials);

// Admin listing & management
router.get("/admin/all", isAuth, isAdmin, getAllTestimonials);

// Get single testimonial
router.get("/:id", isAuth, isAdmin, getTestimonialById);

// Create testimonial
router.post("/", isAuth, isAdmin, createTestimonial);

// Update testimonial
router.put("/:id", isAuth, isAdmin, updateTestimonial);

// Delete testimonial
router.delete("/:id", isAuth, isAdmin, deleteTestimonial);

module.exports = router;

