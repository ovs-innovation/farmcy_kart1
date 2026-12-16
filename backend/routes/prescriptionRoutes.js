const express = require("express");
const router = express.Router();
const { isAuth, isAdmin } = require("../config/auth");
const {
  uploadPrescription,
  getAllPrescriptions,
  getUserPrescriptions,
  getPrescriptionById,
  updatePrescriptionStatus,
  deletePrescription,
  markAsAddedToCart,
} = require("../controller/prescriptionController");

// Upload prescription (authenticated user)
router.post("/upload", isAuth, uploadPrescription);

// Get all prescriptions (admin only)
router.get("/", isAuth, isAdmin, getAllPrescriptions);

// Get prescriptions by user (owner or admin enforced in controller)
router.get("/user/:userId", isAuth, getUserPrescriptions);

// Get prescription by ID (owner or admin enforced in controller)
router.get("/:id", isAuth, getPrescriptionById);

// Update prescription status (admin only)
router.put("/:id/status", isAuth, isAdmin, updatePrescriptionStatus);

// Mark as added to cart (owner or admin enforced in controller)
router.put("/:id/added-to-cart", isAuth, markAsAddedToCart);

// Delete prescription (admin only)
router.delete("/:id", isAuth, isAdmin, deletePrescription);

module.exports = router;

