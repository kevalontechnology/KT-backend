const mongoose = require("mongoose");
const User = require("../models/User");
const Employee = require("../models/Employee");
const Team = require("../models/Team");

const findOne = (model, filter, fields, session) => {
  if (model === User) filter = { ...filter, isDeleted: { $ne: true } };
  let query = model.findOne(filter);
  if (fields) query = query.select(fields);
  if (session) query = query.session(session);
  return query.lean();
};

const findById = (model, id, fields, session) => {
  let query = model === User
    ? model.findOne({ _id: id, isDeleted: { $ne: true } })
    : model.findById(id);
  if (fields) query = query.select(fields);
  if (session) query = query.session(session);
  return query.lean();
};

const resolveTeamLead = async (userId, {
  session,
  employee: employeeReference,
  assignedTeam: assignedTeamReference,
} = {}) => {
  const employee = employeeReference || await findOne(Employee, {
    $or: [{ userID: userId }, { userId }, { user: userId }],
  }, "_id userID userId user teamLeadUser teamLeadEmployee teamLeadId", session);

  const memberReferences = [userId, employee?._id, employee?.userID, employee?.userId, employee?.user]
    .filter(Boolean);
  const memberIds = [...new Set([
    ...memberReferences,
    ...memberReferences.map(String),
  ])];
  const hasDirectAssignment = !assignedTeamReference && Boolean(
    employee?.teamLeadUser ||
      employee?.teamLeadEmployee ||
      employee?.teamLeadId
  );
  const team = assignedTeamReference || (hasDirectAssignment
    ? null
    : await findOne(Team, {
        $or: [
          { employees: { $in: memberIds } },
          { interns: { $in: memberIds } },
          { developers: { $in: memberIds } },
          { designers: { $in: memberIds } },
          { testers: { $in: memberIds } },
          { teamMembers: { $in: memberIds } },
        ],
      }, "teamLead teamLeadUser teamLeadEmployee teamLeadId", session));

  if (!team && !hasDirectAssignment) {
    return null;
  }

  const teamLeadUserId = assignedTeamReference
    ? team?.teamLeadUser || team?.teamLead
    : employee?.teamLeadUser || team?.teamLeadUser || team?.teamLead;
  const teamLeadEmployeeId = assignedTeamReference
    ? team?.teamLeadEmployee
    : employee?.teamLeadEmployee || team?.teamLeadEmployee;
  let [leadUser, leadEmployee] = await Promise.all([
    teamLeadUserId
      ? findById(User, teamLeadUserId, "_id name email role uniqueID", session)
      : null,
    teamLeadEmployeeId
      ? findById(
          Employee,
          teamLeadEmployeeId,
          "_id userID userId user firstName lastName name email role employeeID employeeCode designation department",
          session,
        )
      : null,
  ]);

  if (!leadUser && leadEmployee?.userID) {
    leadUser = await findById(User, leadEmployee.userID, "_id name email role uniqueID", session);
  }
  if (!leadUser && leadEmployee?.userId) {
    leadUser = await findById(User, leadEmployee.userId, "_id name email role uniqueID", session);
  }
  if (!leadUser && leadEmployee?.user) {
    leadUser = await findById(User, leadEmployee.user, "_id name email role uniqueID", session);
  }
  if (!leadEmployee && leadUser) {
    leadEmployee = await findOne(Employee, {
      $or: [{ userID: leadUser._id }, { userId: leadUser._id }, { user: leadUser._id }],
    }, "_id userID userId user firstName lastName name email role employeeID employeeCode designation department", session);
  }

  const teamLeadId = assignedTeamReference
    ? team?.teamLeadId || ""
    : employee?.teamLeadId || team?.teamLeadId || "";
  if (teamLeadId && (!leadUser || !leadEmployee)) {
    const [legacyUser, legacyEmployee] = await Promise.all([
      leadUser
        ? null
        : findOne(User, {
            $or: [
              { uniqueID: teamLeadId },
              { email: teamLeadId.toLowerCase() },
              ...(mongoose.isValidObjectId(teamLeadId) ? [{ _id: teamLeadId }] : []),
            ],
          }, "_id name email role uniqueID", session),
      leadEmployee
        ? null
        : findOne(Employee, {
            $or: [
              ...(mongoose.isValidObjectId(teamLeadId) ? [{ _id: teamLeadId }] : []),
              { employeeID: teamLeadId },
              { employeeCode: teamLeadId },
            ],
          }, "_id userID userId firstName lastName name email role employeeID employeeCode designation department", session),
    ]);

    leadUser = leadUser || legacyUser;
    leadEmployee = leadEmployee || legacyEmployee;
  }

  if (!leadUser && !leadEmployee) {
    return null;
  }

  if (!leadUser && leadEmployee?.email) {
    leadUser = await findOne(User, { email: leadEmployee.email.toLowerCase() }, "_id name email role uniqueID", session);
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

const getTeamLeadForUser = (userId, options) => resolveTeamLead(userId, options);

const getTeamLeadForEmployee = async (employeeId, { session } = {}) => {
  const employee = await findById(
    Employee,
    employeeId,
    "_id userID userId user email teamLeadUser teamLeadEmployee teamLeadId",
    session,
  );
  if (!employee) return null;

  const emailUser = employee.email
    ? await findOne(User, { email: employee.email.toLowerCase() }, "_id", session)
    : null;
  const userId = emailUser?._id
    || employee.userID
    || employee.userId
    || employee.user
    || employee._id;
  const directReviewer = await resolveTeamLead(userId, { session, employee });
  return directReviewer || getTeamLeadFromTeamForEmployee(employeeId, { session });
};

const getTeamLeadFromTeamForEmployee = async (employeeId, { session } = {}) => {
  const employee = await findById(
    Employee,
    employeeId,
    "_id userID userId user email teamLeadUser teamLeadEmployee teamLeadId",
    session,
  );
  if (!employee) return null;

  const emailUser = employee.email
    ? await findOne(User, { email: employee.email.toLowerCase() }, "_id", session)
    : null;
  const userId = emailUser?._id
    || employee.userID
    || employee.userId
    || employee.user
    || employee._id;
  const memberReferences = [userId, employee._id, employee.userID, employee.userId, employee.user]
    .filter(Boolean);
  const memberIds = [...new Set([
    ...memberReferences,
    ...memberReferences.map(String),
  ])];
  let teamsQuery = Team.find({
    $or: [
      { employees: { $in: memberIds } },
      { interns: { $in: memberIds } },
      { developers: { $in: memberIds } },
      { designers: { $in: memberIds } },
      { testers: { $in: memberIds } },
      { teamMembers: { $in: memberIds } },
    ],
  }).select('_id teamLead teamLeadUser teamLeadEmployee teamLeadId').limit(2);
  if (session) teamsQuery = teamsQuery.session(session);
  const teams = await teamsQuery.lean();
  if (teams.length !== 1) return null;
  return resolveTeamLead(userId, { session, employee, assignedTeam: teams[0] });
};

module.exports = {
  getTeamLeadForUser,
  getTeamLeadForEmployee,
  getTeamLeadFromTeamForEmployee,
};
