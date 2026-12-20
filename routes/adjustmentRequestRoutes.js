const express = require("express");
const router = express.Router();
const authenticate = require("../middleware/authenticate");
const { authorizeRoles } = require("../middleware/roleMiddleware");

const { 
  patchAttendanceAdjustment,
  putAttendanceAdjustment,
  getAdjustmentHistory,
  testGetEmployeeName, 
} = require("../controllers/adjustmentRequestController");

router.use(authenticate);

// Legacy immediate adjustments remain available only to authenticated HR/Admin.
router.patch("/update/:employeeId/:date", authorizeRoles("admin", "hr"), patchAttendanceAdjustment);
router.patch("/update", authorizeRoles("admin", "hr"), patchAttendanceAdjustment);

// Full update
router.put("/update/:employeeId/:date", authorizeRoles("admin", "hr"), putAttendanceAdjustment);
router.put("/update", authorizeRoles("admin", "hr"), putAttendanceAdjustment);
router.post("/update/:employeeId/:date", authorizeRoles("admin", "hr"), putAttendanceAdjustment);
router.post("/update", authorizeRoles("admin", "hr"), putAttendanceAdjustment);
router.post("/create", authorizeRoles("admin", "hr"), putAttendanceAdjustment);
router.post("/request", authorizeRoles("admin", "hr"), putAttendanceAdjustment);
router.post("/", authorizeRoles("admin", "hr"), putAttendanceAdjustment);

// History
router.get("/history", getAdjustmentHistory);

// Test employee name
router.get("/test/:id", authorizeRoles("admin", "hr"), testGetEmployeeName);

module.exports = router;