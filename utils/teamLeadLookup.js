const User = require("../models/User");
const Employee = require("../models/Employee");
const Team = require("../models/Team");

const getTeamLeadForUser = async (userId) => {
  const employee = await Employee.findOne({
    $or: [{ userID: userId }, { userId }],
  })
    .select("_id userID userId teamLeadUser teamLeadEmployee teamLeadId")
    .lean();

  const memberIds = [userId, employee?._id].filter(Boolean);
  const hasDirectAssignment = Boolean(
    employee?.teamLeadUser ||
      employee?.teamLeadEmployee ||
      employee?.teamLeadId
  );
  const team = hasDirectAssignment
    ? null
    : await Team.findOne({
        $or: [
          { employees: { $in: memberIds } },
          { interns: { $in: memberIds } },
        ],
      })
        .select("teamLeadUser teamLeadEmployee teamLeadId")
        .lean();

  if (!team && !hasDirectAssignment) {
    return null;
  }

  const teamLeadUserId = employee?.teamLeadUser || team?.teamLeadUser;
  const teamLeadEmployeeId =
    employee?.teamLeadEmployee || team?.teamLeadEmployee;
  let [leadUser, leadEmployee] = await Promise.all([
    teamLeadUserId
      ? User.findById(teamLeadUserId)
          .select("_id name email role uniqueID")
          .lean()
      : null,
    teamLeadEmployeeId
      ? Employee.findById(teamLeadEmployeeId)
          .select("_id userID userId firstName lastName name email role employeeID employeeCode designation department")
          .lean()
      : null,
  ]);

  if (!leadUser && leadEmployee?.userID) {
    leadUser = await User.findById(leadEmployee.userID)
      .select("_id name email role uniqueID")
      .lean();
  }
  if (!leadUser && leadEmployee?.userId) {
    leadUser = await User.findById(leadEmployee.userId)
      .select("_id name email role uniqueID")
      .lean();
  }
  if (!leadEmployee && leadUser) {
    leadEmployee = await Employee.findOne({
      $or: [{ userID: leadUser._id }, { userId: leadUser._id }],
    })
      .select("_id userID userId firstName lastName name email role employeeID employeeCode designation department")
      .lean();
  }

  const teamLeadId = employee?.teamLeadId || team?.teamLeadId || "";
  if (teamLeadId && (!leadUser || !leadEmployee)) {
    const [legacyUser, legacyEmployee] = await Promise.all([
      leadUser
        ? null
        : User.findOne({ uniqueID: teamLeadId })
            .select("_id name email role uniqueID")
            .lean(),
      leadEmployee
        ? null
        : Employee.findOne({
            $or: [
              { employeeID: teamLeadId },
              { employeeCode: teamLeadId },
            ],
          })
              .select("_id userID userId firstName lastName name email role employeeID employeeCode designation department")
            .lean(),
    ]);

    leadUser = leadUser || legacyUser;
    leadEmployee = leadEmployee || legacyEmployee;
  }

  if (!leadUser && !leadEmployee) {
    return null;
  }

  return {
    userId: leadUser?._id || null,
    employeeId: leadEmployee?._id || null,
    name:
      leadUser?.name ||
      leadEmployee?.name ||
      `${leadEmployee?.firstName || ""} ${leadEmployee?.lastName || ""}`.trim() ||
      "Unnamed",
    email: leadUser?.email || leadEmployee?.email || "",
    role: leadUser?.role || leadEmployee?.role || "team lead",
    uniqueID: leadUser?.uniqueID || teamLeadId || "",
    employeeID:
      leadEmployee?.employeeID ||
      leadEmployee?.employeeCode ||
      teamLeadId ||
      "",
    designation: leadEmployee?.designation || "",
    department: leadEmployee?.department || null,
  };
};

module.exports = { getTeamLeadForUser };
