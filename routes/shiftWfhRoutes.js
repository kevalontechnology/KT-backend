const express = require("express");
const router = express.Router();
const protect = require("../middleware/authenticate");
const { authorizeRoles } = require("../middleware/roleMiddleware");
const c = require("../controllers/shiftWfhController");

const adminHr = authorizeRoles("admin", "hr");
const adminHrTeam = authorizeRoles("admin", "hr", "team lead");
const allPanels = authorizeRoles("admin", "hr", "team lead", "employee");

router.get("/shifts", protect, allPanels, c.listShifts);
router.post("/shifts", protect, adminHr, c.createShift);
router.get("/shifts/:id/history", protect, allPanels, c.getShiftHistory);
router.get("/shifts/:id", protect, allPanels, c.getShift);
router.put("/shifts/:id", protect, adminHr, c.updateShift);
router.patch("/shifts/:id/status", protect, adminHr, c.setShiftStatus);

router.get("/shift-assignments", protect, allPanels, c.listShiftAssignments);
router.post("/shift-assignments", protect, adminHr, c.createShiftAssignment);
router.post("/shift-assignments/bulk", protect, adminHr, c.bulkAssignShifts);
router.get("/shift-assignments/history", protect, allPanels, c.listShiftAssignments);
router.get("/shift-assignments/employee/:employeeId", protect, allPanels, c.getEmployeeAssignments);
router.get("/shift-assignments/:id", protect, allPanels, c.getShiftAssignment);
router.put("/shift-assignments/:id", protect, adminHr, c.updateShiftAssignment);

router.get("/shift-rotations", protect, allPanels, c.listRotations);
router.post("/shift-rotations", protect, adminHr, c.createRotation);
router.put("/shift-rotations/:id", protect, adminHr, c.updateRotation);
router.post("/shift-rotations/:id/preview", protect, allPanels, c.previewRotation);
router.post("/shift-rotations/:id/assign", protect, adminHr, c.assignRotation);

router.get("/shift-change-requests", protect, allPanels, c.listShiftChangeRequests);
router.post("/shift-change-requests", protect, allPanels, c.createShiftChangeRequest);
router.get("/shift-change-requests/:id", protect, allPanels, c.getShiftChangeRequest);
router.patch("/shift-change-requests/:id/approve", protect, adminHrTeam, c.approveShiftChangeRequest);
router.patch("/shift-change-requests/:id/reject", protect, adminHrTeam, c.rejectShiftChangeRequest);
router.patch("/shift-change-requests/:id/cancel", protect, allPanels, c.cancelShiftChangeRequest);

router.get("/wfh/requests", protect, allPanels, c.listWFHRequests);
router.post("/wfh/requests", protect, allPanels, c.createWFHRequest);
router.get("/wfh/requests/:id", protect, allPanels, c.getWFHRequest);
router.patch("/wfh/requests/:id/approve", protect, adminHrTeam, c.approveWFHRequest);
router.patch("/wfh/requests/:id/reject", protect, adminHrTeam, c.rejectWFHRequest);
router.patch("/wfh/requests/:id/clarification", protect, adminHrTeam, c.requestWFHClarification);
router.patch("/wfh/requests/:id/withdraw", protect, allPanels, c.withdrawWFHRequest);
router.patch("/wfh/requests/:id/cancel", protect, allPanels, c.cancelWFHRequest);

router.get("/wfh/policies", protect, allPanels, c.listWFHPolicies);
router.post("/wfh/policies", protect, adminHr, c.createWFHPolicy);
router.get("/wfh/policies/:id", protect, allPanels, c.getWFHPolicy);
router.put("/wfh/policies/:id", protect, adminHr, c.updateWFHPolicy);
router.patch("/wfh/policies/:id/status", protect, adminHr, c.setWFHPolicyStatus);

router.get("/shift-wfh/dashboard", protect, allPanels, c.getDashboard);
router.get("/shift-wfh/exceptions", protect, allPanels, c.listExceptions);
router.patch("/shift-wfh/exceptions/:id/resolve", protect, adminHrTeam, c.resolveException);
router.get("/shift-wfh/reports", protect, allPanels, c.getReports);
router.get("/shift-wfh/audit-logs", protect, authorizeRoles("admin", "hr", "team lead"), c.getAuditLogs);

module.exports = router;
