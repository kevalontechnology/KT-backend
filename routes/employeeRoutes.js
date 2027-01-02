const express = require("express");

const router = express.Router();
const finEmployeeController = require("../controllers/employee.controller");

// ================= CLOUDINARY UPLOAD MIDDLEWARE =================
const upload = require("../middleware/uploadMiddleware");

// ================= CONTROLLER =================
const {
  assignTeamLead,
  removeTeamLead,

  addEmployee,
  editEmployee, 
  updateEmployee,
  updateEmployeeLifecycle,
  deactivateEmployee,
  reactivateEmployee,
  hardDeleteEmployee,
  getDeletionImpact,

  getEmployeeList,
  getEmployeeProfile,

  getAllEmployeeHistory,
  getAllEmployeeDocuments,
  getEmployeeDocuments,
  softDeleteEmployeeRequest,
  archiveEmployee,
  restoreArchivedEmployee,
} = require("../controllers/employeeController");
const { protect } = require("../middleware/authMiddleware");
const { authorizeRoles } = require("../middleware/roleMiddleware");

// ============================================================
// FILE FIELDS
// ============================================================
const employeeDocuments = upload.fields([
  {
    name: "aadharCard",
    maxCount: 1,
  },
  {
    name: "panCard",
    maxCount: 1,
  },
  {
    name: "resume",
    maxCount: 1,
  },
  {
    name: "offerLetter",
    maxCount: 1,
  },
  {
    name: "joiningLetter",
    maxCount: 1,
  },
  {
    name: "certificates",
    maxCount: 10,
  },
  {
    name: "profileImage",
    maxCount: 1,
  },
  {
    name: "profileImg",
    maxCount: 1,
  },
  {
    name: "profilePhoto",
    maxCount: 1,
  },
  {
    name: "photo",
    maxCount: 1,
  },
  {
    name: "avatar",
    maxCount: 1,
  },
]);

// ============================================================
// TEAM LEAD
// ============================================================

// Assign Employee as Team Lead
router.put(
  "/assign-tl/:id",
  protect,
  authorizeRoles("admin", "hr", "super admin"),
  assignTeamLead
);

// Remove Team Lead
router.put(
  "/remove-tl/:id",
  protect,
  authorizeRoles("admin", "hr", "super admin"),
  removeTeamLead
);

// ============================================================
// ADD EMPLOYEE
// ============================================================

router.post(
  "/add",
  protect,
  authorizeRoles("admin", "hr", "super admin"),
  employeeDocuments,
  addEmployee
);

// ============================================================
// EMPLOYEE LIST
// ============================================================

router.get(
  "/list",
  protect,
  authorizeRoles("admin", "hr", "team lead"),
  getEmployeeList
);

// ============================================================
// EMPLOYEE HISTORY
// ============================================================

// Get all employee history
router.get(
  "/history",
  protect,
  authorizeRoles("admin", "hr"),
  getAllEmployeeHistory
);

// ============================================================
// EMPLOYEE DOCUMENTS
// ============================================================

// Get all employee documents
router.get(
  "/documents",
  protect,
  authorizeRoles("admin", "hr", "super admin"),
  getAllEmployeeDocuments
);

// Get single employee documents
router.get(
  "/documents/:employeeId",
  protect,
  getEmployeeDocuments
);

// ============================================================
// EMPLOYEE PROFILE
// ============================================================

// Get single employee profile
router.get(
  "/profile/:id",
  protect,
  authorizeRoles("admin", "hr"),
  getEmployeeProfile
);

// ============================================================
// EDIT / UPDATE / LIFECYCLE EMPLOYEE
// ============================================================

// Employee lifecycle transition (Joining -> Probation -> Confirmation -> Resignation -> Exit)
router.put(
  "/lifecycle/:id",
  protect,
  authorizeRoles("admin", "hr", "super admin"),
  updateEmployeeLifecycle
);

// Update employee with action / fields
router.put(
  "/update/:id",
  protect,
  authorizeRoles("admin", "hr", "super admin"),
  employeeDocuments,
  updateEmployee
);

// Edit employee details + documents
router.put(
  "/edit/:id",
  protect,
  authorizeRoles("admin", "hr", "super admin"),
  employeeDocuments,
  editEmployee
);

// General PUT by ID fallback
router.put(
  "/:id",
  protect,
  authorizeRoles("admin", "hr", "super admin"),
  employeeDocuments,
  updateEmployee
);

// ============================================================
// DELETE / REMOVE EMPLOYEE
// ============================================================

const requireAdminOrHr = [
  protect,
  authorizeRoles("admin", "hr", "super admin")
];
const requireAdmin = [
  protect,
  authorizeRoles("admin")
];

router.patch("/archive/:userId", requireAdmin, archiveEmployee);
router.patch("/restore/:userId", requireAdmin, restoreArchivedEmployee);
router.get("/resolve-for-deletion", protect, finEmployeeController.resolveForDeletion);
router.get("/:employeeId/deletion-impact", protect, getDeletionImpact);
router.delete("/:employeeId", requireAdminOrHr, softDeleteEmployeeRequest);

// Deactivation routes
router.post("/:id/deactivate", requireAdminOrHr, deactivateEmployee);
router.put("/:id/deactivate", requireAdminOrHr, deactivateEmployee);
router.patch("/:id/deactivate", requireAdminOrHr, deactivateEmployee);
router.put("/deactivate/:id", requireAdminOrHr, deactivateEmployee);

// Reactivation routes
router.post("/:id/reactivate", requireAdminOrHr, reactivateEmployee);
router.put("/:id/reactivate", requireAdminOrHr, reactivateEmployee);
router.patch("/:id/reactivate", requireAdminOrHr, reactivateEmployee);
router.put("/reactivate/:id", requireAdminOrHr, reactivateEmployee);

// Soft-delete routes (backward compatible with legacy delete calls)
router.delete("/delete/:id", requireAdminOrHr, softDeleteEmployeeRequest);
router.delete("/remove/:id", requireAdminOrHr, softDeleteEmployeeRequest);
router.delete("/hard-delete/:id", protect, hardDeleteEmployee);

// Delete employee + documents + related user/team (legacy compatibility)
router.delete(
  "/delete/:id",
  softDeleteEmployeeRequest
);

// Remove employee
router.delete(
  "/remove/:id",
  softDeleteEmployeeRequest
);

module.exports = router;