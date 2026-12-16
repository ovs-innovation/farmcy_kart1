const router = require("express").Router();
const {
  addRefundReason,
  getRefundData,
  updateRefundReason,
  updateReasonStatus,
  updateRefundMode,
  deleteRefundReason,
} = require("../controller/refundController");
const { isAuth, isAdmin } = require("../config/auth");

router.use(isAuth, isAdmin);

router.post("/add", addRefundReason);
router.get("/all", getRefundData);
router.put("/:id", updateRefundReason);
router.put("/status/:id", updateReasonStatus);
router.put("/mode/update", updateRefundMode);
router.delete("/:id", deleteRefundReason);

module.exports = router;
