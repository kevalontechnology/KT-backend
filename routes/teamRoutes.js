const express =
  require("express");

const router =
  express.Router();

const { protect } = require("../middleware/authMiddleware");
const { authorizeRoles } = require("../middleware/roleMiddleware");

const requireTeamManagementRole = [protect, authorizeRoles("admin", "hr")];
const {
  createTeam,
  assignTeam, 
  getTeamList,
  updateTeam,
  removeTeam,
} = require(
  "../controllers/teamController"
);

// CREATE TEAM
router.post(
  "/create",
  ...requireTeamManagementRole,
  createTeam
);

// ASSIGN TEAM
router.post(
  "/assign",
  ...requireTeamManagementRole,
  assignTeam
);

// TEAM LIST
router.get(
  "/list",
  ...requireTeamManagementRole,
  getTeamList
);

// UPDATE TEAM
router.put(
  "/update/:id",
  ...requireTeamManagementRole,
  updateTeam
);

// REMOVE TEAM
router.delete(
  "/remove/:id",
  ...requireTeamManagementRole,
  removeTeam
);

module.exports =
  router;