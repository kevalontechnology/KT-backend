const express =
  require("express");

const router =
  express.Router();

const {
  createDailyReport,
  getAllDailyReports,  
  getAdminDailyReports,
  getTeamLeadDailyReports,
  getSingleDailyReport, 
  updateReportStatus,  
  updateDailyReport,
  addComment,
  deleteDailyReport,
} = require(
  "../controllers/dailyReportController"
);

const { protect } = require("../middleware/authMiddleware");
const { authorizeRoles } = require("../middleware/roleMiddleware");

router.use(protect);

// Approve Report
router.put(
  "/approve/:id",
  protect,
  authorizeRoles("admin", "hr"),
  async (req, res) => {
    req.body.status =
      "Approved";

    return updateReportStatus(
      req,
      res
    );
  }
);

// Reject Report
router.put(
  "/reject/:id",
  protect,
  authorizeRoles("admin", "hr"),
  async (req, res) => {
    req.body.status =
      "Rejected";

    return updateReportStatus( 
      req,
      res
    );
  }
);

// Under Review
router.put(
  "/review/:id",
  protect,
  authorizeRoles("admin", "hr"),
  async (req, res) => {
    req.body.status =
      "Under Review";

    return updateReportStatus(
      req,
      res
    );
  }
);

// Create report
router.post(
  "/create",
  createDailyReport
);
router.post(
  "/",
  createDailyReport
);

// Get all reports
router.get(
  "/list",
  getAllDailyReports 
); 
router.get(
  "/",
  getAllDailyReports 
); 

router.get(
  "/team-lead/reports",
  protect,
  authorizeRoles("team lead"),
  getTeamLeadDailyReports
); 

router.get(
  "/admin/list",
  protect,
  authorizeRoles("admin", "hr"),
  getAdminDailyReports
);

// Update report status
router.put(
  "/status/:id",
  protect,
  authorizeRoles("admin", "hr"),
  updateReportStatus
);

// Update daily report details
router.put(
  "/update/:id",
  protect,
  authorizeRoles("admin", "hr"),
  updateDailyReport
);

router.put(
  "/:id",
  protect,
  authorizeRoles("admin", "hr"),
  updateDailyReport
);

// Get single report
router.get(
  "/:id",
  getSingleDailyReport
);

// Add comment
router.post(
  "/comment/:id",
  addComment
);

// Delete report
router.delete(
  "/delete/:id",
  protect,
  authorizeRoles("admin", "hr"),
  deleteDailyReport
);

router.delete(
  "/:id",
  protect,
  authorizeRoles("admin", "hr"),
  deleteDailyReport
);

module.exports = router;