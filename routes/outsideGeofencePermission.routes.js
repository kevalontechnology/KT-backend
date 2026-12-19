const express = require("express");
const protect = require("../middleware/authenticate");
const controller = require("../controllers/outsideGeofencePermission.controller");

const router = express.Router();

router.use(protect);
router.post("/", controller.createPermission);
router.get("/", controller.getMyPermissions);
router.get("/active", controller.getActivePermission);
router.get("/pending", controller.getPendingApprovals);
router.get("/:permissionId", controller.getPermission);
router.post("/:permissionId/approve", controller.approvePermission);
router.post("/:permissionId/reject", controller.rejectPermission);
router.post("/:permissionId/cancel", controller.cancelPermission);
router.post("/:permissionId/revoke", controller.revokePermission);

module.exports = router;
