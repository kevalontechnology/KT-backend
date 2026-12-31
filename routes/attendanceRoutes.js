const express = require("express");

const router = express.Router();

const {
  checkIn,
  checkOut, 
  startBreak,  
  endBreak, 
  getBreakStatus, 
  getTodayAttendance,
  getAttendanceById,
  getPendingAttendance, 
  getAllAttendanceForAdmin, 
  approveAttendance, 
  rejectAttendance,
  getMyAttendanceHistory,
  getAttendanceByDate, 
  getSingleAttendance, 
  getMonthlyAttendance,
  getAllAbsentAttendance,
  recalculateAllAttendance,
  finalizeDailyAttendance,
  previewDailyAttendanceFinalization,
  getAttendanceSchedulerLogs,
  checkLocationGeofence,
  getGeofenceConfig,
  syncGeofenceCheckout,
  getAttendanceSettings,
  updateAttendanceSettings,
} = require("../controllers/attendanceController");

const protect = require("../middleware/authenticate");
const verifyMobileAppCheck = require("../middleware/verifyMobileAppCheck");
const { authorizeRoles } = require("../middleware/roleMiddleware");
const attendanceAmendmentController = require("../controllers/attendanceAmendment.controller");

router.use(
  "/outside-permissions",
  require("./outsideGeofencePermission.routes")
);

// ================= ATTENDANCE AMENDMENTS =================
router.post(
  "/amendments",
  protect,
  attendanceAmendmentController.createAmendment
);
router.get(
  "/amendments/mine",
  protect,
  attendanceAmendmentController.getMyAmendments
);
router.get(
  "/amendments/pending",
  protect,
  attendanceAmendmentController.getPendingAmendments
);
router.post(
  "/amendments/:amendmentId/approve",
  protect,
  attendanceAmendmentController.approveAmendment
);
router.post(
  "/amendments/:amendmentId/reject",
  protect,
  attendanceAmendmentController.rejectAmendment
);
router.post(
  "/amendments/:amendmentId/cancel",
  protect,
  attendanceAmendmentController.cancelAmendment
);

// ================= ATTENDANCE TIMING RULES =================
router.get("/settings", protect, getAttendanceSettings);
router.put(
  "/settings",
  protect,
  authorizeRoles("admin", "hr"),
  updateAttendanceSettings
);

// ================= GEOFENCE CONFIGURATION =================
router.get("/geofence-config", protect, getGeofenceConfig);
router.get("/office-location", protect, getGeofenceConfig);

// ================= LOCATION GEOFENCE CHECK & AUTO CHECKOUT =================
router.post(
  "/check-location",
  protect,
  checkLocationGeofence
);

router.post(
  "/sync-geofence-checkout",
  protect,
  syncGeofenceCheckout
);

router.post(
  "/location-ping",
  protect,
  checkLocationGeofence
);

router.post(
  "/ping-location",
  protect,
  checkLocationGeofence
);

router.post(
  "/geofence-check",
  protect,
  checkLocationGeofence 
);

router.get(
  "/check-location",
  protect,
  checkLocationGeofence
);

router.get(
  "/geofence-check",
  protect,
  checkLocationGeofence
);

// ================= RECALCULATE ALL ATTENDANCE =================
router.post(
  "/recalculate-all",
  protect,
  recalculateAllAttendance
);

// ================= CHECK IN =================
router.post(
  "/check-in",
  protect,
  verifyMobileAppCheck,
  checkIn 
);
router.post(
  "/checkin",
  protect,
  verifyMobileAppCheck,
  checkIn 
);

// ================= CHECK OUT =================
router.post(
  "/check-out",
  protect,
  checkOut
);
router.post(
  "/checkout",
  protect,
  checkOut
);

// ================= BREAK START / BREAK IN =================
router.post(
  "/break/start",
  protect,
  startBreak
);
router.post(
  "/break-in",
  protect,
  startBreak
);
router.post(
  "/break/in",
  protect,
  startBreak
);
router.post(
  "/breakin",
  protect,
  startBreak
);
router.post(
  "/start-break",
  protect,
  startBreak
);

// ================= BREAK END / BREAK OUT =================
router.post(
  "/break/end",
  protect,
  endBreak
);
router.post(
  "/break-out",
  protect,
  endBreak
);
router.post(
  "/break/out",
  protect,
  endBreak
);
router.post(
  "/breakout",
  protect,
  endBreak
);
router.post(
  "/end-break",
  protect,
  endBreak
);

// ================= BREAK STATUS & TIMER =================
router.get(
  "/break/status",
  protect,
  getBreakStatus
);

router.get(
  "/break/timer",
  protect,
  getBreakStatus
);

router.get(
  "/break-status",
  protect,
  getBreakStatus
);

router.get(
  "/break-timer",
  protect,
  getBreakStatus
);

// ================= PENDING ATTENDANCE =================
router.get(
  "/pending",
  protect,
  getPendingAttendance
);

router.get(
  "/admin/all",
  protect,
  getAllAttendanceForAdmin
);
 
// ================= TODAY ATTENDANCE =================
router.get(
  "/today",
  protect,
  getTodayAttendance
);

// ================= ATTENDANCE REPORT =================
router.get(
  "/:id",
  protect,
  getAttendanceById
);



// ================= APPROVE ATTENDANCE =================
router.put(
  "/approve",
  protect,
  authorizeRoles("admin", "hr", "team lead"),
  approveAttendance
);
router.post(
  "/approve",
  protect,
  authorizeRoles("admin", "hr", "team lead"),
  approveAttendance
);

// ================= REJECT ATTENDANCE =================
router.put(
  "/reject",
  protect,
  authorizeRoles("admin", "hr", "team lead"),
  rejectAttendance
);
router.post(
  "/reject",
  protect,
  authorizeRoles("admin", "hr", "team lead"),
  rejectAttendance
);

router.get(
  "/history/:userId",
  protect,
  getMyAttendanceHistory
);

router.get(
  "/history/date/:date",
  getAttendanceByDate
);

router.get(
  "/history/details/:id",
  getSingleAttendance
);

router.get(
  "/history/month/:userId/:month",
  protect,
  getMonthlyAttendance
);

router.get(
  "/absent/all",
  getAllAbsentAttendance
)


// ================= DAILY ATTENDANCE FINALIZATION SCHEDULER =================
router.post(
  "/finalize-daily",
  protect,
  authorizeRoles("admin", "hr"),
  finalizeDailyAttendance
);

router.get(
  "/finalize-daily/preview",
  protect,
  authorizeRoles("admin", "hr"),
  previewDailyAttendanceFinalization
);

router.get(
  "/scheduler/logs",
  protect,
  authorizeRoles("admin", "hr"),
  getAttendanceSchedulerLogs
);

module.exports = router;