const express = require("express");
const protect = require("../middleware/authenticate");
const { authorizeRoles } = require("../middleware/roleMiddleware");
const {
  getOfficeSettings,
  saveOfficeSettings,
} = require("../controllers/officeSettings.controller");

const router = express.Router();

router.get("/settings", protect, getOfficeSettings);
router.post(
  "/settings",
  protect,
  authorizeRoles("admin", "hr"),
  saveOfficeSettings
);

module.exports = router;
