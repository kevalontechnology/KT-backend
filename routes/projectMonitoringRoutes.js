const express =
  require("express");

const router =
  express.Router();

const { protect } = require("../middleware/authMiddleware");
const { authorizeRoles } = require("../middleware/roleMiddleware");

const {
  getDashboard,
  getAnalytics,
  createAnalytics,
} = require(
  "../controllers/projectMonitoringController"
);

// =====================
// DASHBOARD
// =====================
router.get(
  "/dashboard",
  protect,
  authorizeRoles("admin", "hr", "team lead"),
  getDashboard
);

// =====================
// ANALYTICS
// =====================
router.get(
  "/analytics",
  protect,
  authorizeRoles("admin", "hr", "team lead"),
  getAnalytics
);

router.post(
  "/analytics",
  protect,
  authorizeRoles("admin", "hr"),
  createAnalytics
);

module.exports = router;