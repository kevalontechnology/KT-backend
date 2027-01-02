const mongoose = require("mongoose");
const Branch = require("../models/Branch");
const Employee = require("../models/Employee");
const Team = require("../models/Team");

const getId = (value) => {
  if (!value) return null;
  const id = typeof value === "object" ? value._id || value.id : value;
  return id ? String(id) : null;
};

const normalizeRole = (role) => {
  const compact = String(role || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (["teamlead", "teamleader", "tl"].includes(compact)) return "teamlead";
  if (["superadmin", "superadministrator"].includes(compact)) return "superadmin";
  if (["admin", "administrator"].includes(compact)) return "admin";
  if (["hr", "hradmin", "hrmanager", "humanresources"].includes(compact)) return "hr";
  if (compact === "intern") return "intern";
  return compact;
};

const isRoleAllowed = (role, allowedRoles) => {
  const normalized = normalizeRole(role);
  return allowedRoles.some((allowedRole) => {
    const allowed = normalizeRole(allowedRole);
    if (allowed === "admin") {
      return ["admin", "superadmin", "administrator"].includes(normalized);
    }
    if (allowed === "hr") {
      return normalized === "hr";
    }
    if (allowed === "teamlead") {
      return ["teamlead", "teamleader", "tl"].includes(normalized);
    }
    return normalized === allowed;
  });
};

const isAdminRole = (role) => {
  const normalized = normalizeRole(role);
  return ["admin", "superadmin", "administrator"].includes(normalized);
};

const resolveEmployeeDirectoryScope = async (
  user,
  {
    companyId,
    branchId,
    allowedRoles = ["admin", "hr", "team lead"],
  } = {},
) => {
  const globalRoles = [
    user?.role,
    ...(Array.isArray(user?.roles) ? user.roles : []),
    ...(user?.isTeamLead ? ["team lead"] : []),
  ];
  const hasGlobalDirectoryRole = globalRoles.some((role) => isRoleAllowed(role, allowedRoles));
  const hasGlobalAdminOrHr = globalRoles.some((role) =>
    isRoleAllowed(role, ["admin", "hr"])
  );
  const hasGlobalTeamLead = !hasGlobalAdminOrHr && globalRoles.some((role) =>
    isRoleAllowed(role, ["team lead"])
  );
  const activeCompanyAccess = Array.isArray(user?.companyAccess)
    ? user.companyAccess.filter((access) =>
      access &&
      access.isActive !== false &&
      isRoleAllowed(access.role, allowedRoles)
    )
    : [];
  const unrestrictedCompanyIds = [
    ...(hasGlobalAdminOrHr ? [getId(user?.companyId)] : []),
    ...activeCompanyAccess
      .filter((access) => isRoleAllowed(access.role, ["admin", "hr"]))
      .map((access) => getId(access.companyId)),
  ].filter(Boolean);
  const teamScopedCompanyIds = [
    ...(hasGlobalTeamLead ? [getId(user?.companyId)] : []),
    ...activeCompanyAccess
      .filter((access) => isRoleAllowed(access.role, ["team lead"]))
      .map((access) => getId(access.companyId)),
  ].filter(Boolean);
  const unrestrictedCompanySet = new Set(unrestrictedCompanyIds);
  const allowedCompanyIds = [...new Set([
    ...(hasGlobalDirectoryRole ? [getId(user?.companyId)] : []),
    ...activeCompanyAccess.map((access) => getId(access.companyId)),
  ].filter((id) => id && mongoose.Types.ObjectId.isValid(id)))];

  if (!allowedCompanyIds.length) {
    return {
      error: {
        status: 403,
        message: "No authorized company scope for employee directory access",
      },
    };
  }

  if (companyId && !mongoose.Types.ObjectId.isValid(companyId)) {
    return { error: { status: 400, message: "Invalid companyId" } };
  }
  if (companyId && !allowedCompanyIds.includes(String(companyId))) {
    return {
      error: {
        status: 403,
        message: "You do not have access to this company's employee directory",
      },
    };
  }

  const scopedCompanyIds = companyId ? [String(companyId)] : allowedCompanyIds;
  const scopedUnrestrictedCompanyIds = [...new Set(unrestrictedCompanyIds)]
    .filter((id) => scopedCompanyIds.includes(id));
  const scopedTeamCompanyIds = [...new Set(teamScopedCompanyIds)]
    .filter((id) => scopedCompanyIds.includes(id) && !unrestrictedCompanySet.has(id));
  const filter = {
    companyId: scopedCompanyIds.length === 1
      ? scopedCompanyIds[0]
      : { $in: scopedCompanyIds },
  };
  const isGlobalAdmin = globalRoles.some(isAdminRole);
  const rawBranchScopeIds = [...new Set([
    ...(scopedCompanyIds.includes(getId(user?.companyId)) ? [getId(user?.branchId)] : []),
    ...(Array.isArray(user?.companyAccess)
      ? user.companyAccess
        .filter((access) =>
          access &&
          access.isActive !== false &&
          isRoleAllowed(access.role, allowedRoles) &&
          scopedCompanyIds.includes(getId(access.companyId))
        )
        .map((access) => getId(access.branchId))
      : []),
  ].filter(Boolean))];
  if (rawBranchScopeIds.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
    return {
      error: {
        status: 403,
        message: "Invalid assigned branch scope",
      },
    };
  }
  const branchScopeIds = rawBranchScopeIds;

  if (branchId && branchId !== "all" && !mongoose.Types.ObjectId.isValid(branchId)) {
    return { error: { status: 400, message: "Invalid branchId" } };
  }
  if (branchId === "all" && !isGlobalAdmin && branchScopeIds.length) {
    return {
      error: {
        status: 403,
        message: "You do not have access to all branches",
      },
    };
  }
  if (branchId && branchId !== "all") {
    if (!isGlobalAdmin && branchScopeIds.length && !branchScopeIds.includes(String(branchId))) {
      return {
        error: {
          status: 403,
          message: "You do not have access to this branch",
        },
      };
    }
    const branchExists = await Branch.exists({
      _id: branchId,
      companyId: { $in: scopedCompanyIds },
    });
    if (!branchExists) {
      return {
        error: {
          status: 403,
          message: "You do not have access to this branch",
        },
      };
    }
    filter.branchId = branchId;
  } else if (!isGlobalAdmin && branchScopeIds.length) {
    filter.branchId = { $in: branchScopeIds };
  }

  return {
    filter,
    unrestrictedCompanyIds: scopedUnrestrictedCompanyIds,
    teamScopedCompanyIds: scopedTeamCompanyIds,
  };
};

const getTeamLeadEmployeeIds = async (user) => {
  const userId = getId(user?._id || user?.id || user?.userId);
  if (!userId) return [];

  const leadEmployee = await Employee.findOne({
    $or: [
      { userID: userId },
      { userId },
      { user: userId },
      ...(user?.email ? [{ email: String(user.email).trim().toLowerCase() }] : []),
    ],
  })
    .setOptions({ includeArchived: true, includeDeleted: true, includeHidden: true })
    .select("_id employeeID employeeCode")
    .lean();

  const leadIds = [...new Set([
    userId,
    getId(leadEmployee?._id),
    user?.uniqueID,
    leadEmployee?.employeeID,
    leadEmployee?.employeeCode,
  ].filter(Boolean).map(String))];
  const leadObjectIds = leadIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
  const leadEmployeeId = getId(leadEmployee?._id);
  const teamLeadConditions = [
    { teamLeadUser: { $in: leadObjectIds } },
    { teamLead: { $in: leadObjectIds } },
    { teamLeadEmployee: { $in: leadObjectIds } },
    { teamLeadId: { $in: leadIds } },
  ];

  const [teams, directlyAssigned] = await Promise.all([
    Team.find({ $or: teamLeadConditions })
      .select("employees interns developers designers testers teamMembers")
      .lean(),
    Employee.find({ $or: teamLeadConditions })
      .setOptions({ includeArchived: true, includeDeleted: true, includeHidden: true })
      .select("_id userID userId user")
      .lean(),
  ]);

  const memberReferences = [
    ...teams.flatMap((team) =>
      ["employees", "interns", "developers", "designers", "testers", "teamMembers"]
        .flatMap((field) => Array.isArray(team[field]) ? team[field] : [])
    ),
    ...directlyAssigned.flatMap((employee) => [
      employee._id,
      employee.userID,
      employee.userId,
      employee.user,
    ]),
  ].map(getId).filter(Boolean);
  const memberIds = [...new Set(memberReferences)]
    .filter((id) => mongoose.Types.ObjectId.isValid(id));
  if (!memberIds.length) return [];

  const members = await Employee.find({
    $or: [
      { _id: { $in: memberIds } },
      { userID: { $in: memberIds } },
      { userId: { $in: memberIds } },
      { user: { $in: memberIds } },
    ],
  })
    .setOptions({ includeArchived: true, includeDeleted: true, includeHidden: true })
    .select("_id")
    .lean();

  return members
    .map((employee) => getId(employee._id))
    .filter((employeeId) => employeeId && employeeId !== leadEmployeeId);
};

module.exports = {
  getTeamLeadEmployeeIds,
  resolveEmployeeDirectoryScope,
};
