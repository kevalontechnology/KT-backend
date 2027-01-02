const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
require("dotenv").config();

const User = require("../models/User");
const Employee = require("../models/Employee");
const FinanceUser = require("../models/FinanceUser");
const { synchronizeEmployeeForUser } = require("../services/employeeSynchronization.service");

const applyMode = process.argv.includes("--apply");
const explicitApproval = process.argv.includes("--approve-production-repair");

const normalizeRole = (role) => {
  const compact = String(role || "").trim().toLowerCase().replace(/[_\s-]+/g, "");
  if (["teamlead", "teamleader", "tl"].includes(compact)) return "team lead";
  if (["superadmin", "superadministrator"].includes(compact)) return "super admin";
  if (["admin", "administrator"].includes(compact)) return "admin";
  if (["hr", "hrmanager", "humanresources"].includes(compact)) return "hr";
  if (compact === "intern") return "intern";
  if (compact === "employee") return "employee";
  return compact;
};

const getId = (value) => value?._id ? String(value._id) : value ? String(value) : null;

async function main() {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGO_URI or MONGODB_URI is required");

  if (applyMode && (!explicitApproval ||
    process.env.ALLOW_PRODUCTION_REPAIR !== "true" ||
    process.env.CONFIRM_PRODUCTION_REPAIR !== "YES")) {
    throw new Error(
      "Apply mode requires --approve-production-repair and ALLOW_PRODUCTION_REPAIR=true plus CONFIRM_PRODUCTION_REPAIR=YES",
    );
  }

  await mongoose.connect(uri);

  const report = {
    mode: applyMode ? "APPLY" : "DRY-RUN",
    startedAt: new Date().toISOString(),
    hrUsersWithoutEmployee: [],
    duplicateEmployeeMappings: [],
    missingCompanyOrBranch: [],
    conflictingCompanyOrBranchMappings: [],
    incorrectRoleMappings: [],
    inconsistentEmploymentStatus: [],
    orphanedEmployeeRecords: [],
    financeUserMappingInconsistencies: [],
  };

  const users = await User.find({})
    .setOptions({ includeHidden: true, includeDeleted: true })
    .select("_id name email role companyId branchId isActive status isDeactivated isDeleted isArchived")
    .lean();
  const employees = await Employee.find({})
    .setOptions({ includeArchived: true, includeDeleted: true, includeHidden: true })
    .select("_id employeeID employeeCode name email role isTeamLead userID userId user companyId branchId employeeStatus status isDeactivated isArchived isDeleted")
    .lean();
  const financeUsers = await FinanceUser.find({})
    .select("_id userId role companyId branchId financialYearId")
    .lean();

  const userById = new Map(users.map((user) => [String(user._id), user]));
  const employeesByUser = new Map();
  for (const employee of employees) {
    for (const reference of [employee.userID, employee.userId, employee.user]) {
      const id = getId(reference);
      if (!id) continue;
      if (!employeesByUser.has(id)) employeesByUser.set(id, []);
      employeesByUser.get(id).push(employee);
    }
  }

  for (const user of users) {
    const role = normalizeRole(user.role);
    if (role !== "hr") continue;
    const linked = employeesByUser.get(String(user._id)) || [];
    const applicable = linked.filter((employee) => !employee.isArchived && !employee.isDeleted);
    if (!applicable.length) {
      report.hrUsersWithoutEmployee.push({ userId: String(user._id), email: user.email, role: user.role });
    }
  }

  for (const [userId, linked] of employeesByUser) {
    const applicable = linked.filter((employee) => !employee.isArchived && !employee.isDeleted);
    if (applicable.length > 1) {
      report.duplicateEmployeeMappings.push({
        userId,
        employeeIds: [...new Set(applicable.map((employee) => String(employee._id)))],
      });
    }
  }

  for (const employee of employees) {
    const employeeId = String(employee._id);
    if (!employee.companyId || !employee.branchId) {
      report.missingCompanyOrBranch.push({
        employeeId,
        employeeCode: employee.employeeID || employee.employeeCode || null,
        missingCompanyId: !employee.companyId,
        missingBranchId: !employee.branchId,
      });
    }
    const references = [employee.userID, employee.userId, employee.user]
      .map(getId).filter(Boolean);
    const linkedUsers = references.map((id) => userById.get(id)).filter(Boolean);
    if (!linkedUsers.length) {
      report.orphanedEmployeeRecords.push({
        employeeId,
        email: employee.email || null,
        employeeCode: employee.employeeID || employee.employeeCode || null,
      });
      continue;
    }
    for (const user of linkedUsers) {
      if (employee.companyId && user.companyId && getId(employee.companyId) !== getId(user.companyId)) {
        report.conflictingCompanyOrBranchMappings.push({
          employeeId,
          userId: String(user._id),
          employeeCompanyId: getId(employee.companyId),
          userCompanyId: getId(user.companyId),
          field: "companyId",
        });
      }
      if (employee.branchId && user.branchId && getId(employee.branchId) !== getId(user.branchId)) {
        report.conflictingCompanyOrBranchMappings.push({
          employeeId,
          userId: String(user._id),
          employeeBranchId: getId(employee.branchId),
          userBranchId: getId(user.branchId),
          field: "branchId",
        });
      }
      const authoritativeRole = normalizeRole(user.role);
      const employeeRole = employee.isTeamLead ? "team lead" : normalizeRole(employee.role);
      if (["employee", "intern", "team lead", "hr"].includes(authoritativeRole) &&
        employeeRole !== authoritativeRole) {
        report.incorrectRoleMappings.push({
          employeeId,
          userId: String(user._id),
          userRole: user.role,
          employeeRole: employee.role,
        });
      }
      const userInactive = user.isActive === false || user.isDeactivated === true ||
        String(user.status || "").toLowerCase() === "inactive";
      const employeeInactive = employee.isDeactivated === true ||
        ["inactive", "resigned", "terminated"].includes(String(employee.employeeStatus || "").toLowerCase()) ||
        ["inactive", "resigned", "terminated"].includes(String(employee.status || "").toLowerCase());
      if (userInactive !== employeeInactive) {
        report.inconsistentEmploymentStatus.push({
          employeeId,
          userId: String(user._id),
          userActive: !userInactive,
          employeeActive: !employeeInactive,
        });
      }
    }
  }

  for (const financeUser of financeUsers) {
    const userId = getId(financeUser.userId);
    const user = userById.get(userId);
    if (!user) {
      report.financeUserMappingInconsistencies.push({
        financeUserId: String(financeUser._id),
        issue: "orphaned FinanceUser",
      });
      continue;
    }
    if (!["accountant", "ca"].includes(normalizeRole(financeUser.role)) ||
      !["accountant", "ca"].includes(normalizeRole(user.role))) {
      report.financeUserMappingInconsistencies.push({
        financeUserId: String(financeUser._id),
        userId,
        issue: "FinanceUser role does not match an independent finance role",
      });
    }
  }

  if (applyMode) {
    // Safe repairs only: fill missing links/scopes and authoritative HR role.
    // Do not merge duplicates, overwrite conflicting values, or reactivate archived/deleted records.
    for (const item of report.hrUsersWithoutEmployee) {
      const user = userById.get(item.userId);
      if (user) await synchronizeEmployeeForUser(user);
    }
    for (const employee of employees) {
      if (employee.isArchived || employee.isDeleted) continue;
      const referenceIds = [employee.userID, employee.userId, employee.user].map(getId).filter(Boolean);
      const linkedUser = referenceIds.map((id) => userById.get(id)).find(Boolean);
      if (!linkedUser) continue;
      const updates = {};
      if (!employee.companyId && linkedUser.companyId) updates.companyId = linkedUser.companyId;
      if (!employee.branchId && linkedUser.branchId) updates.branchId = linkedUser.branchId;
      if (normalizeRole(linkedUser.role) === "hr" && normalizeRole(employee.role) !== "hr") {
        updates.role = "hr";
        updates.isTeamLead = false;
      }
      if (Object.keys(updates).length) {
        await Employee.findByIdAndUpdate(employee._id, { $set: updates });
      }
    }
  }

  report.completedAt = new Date().toISOString();
  console.log(JSON.stringify(report, null, 2));

  if (applyMode) {
    const auditPath = path.join(process.cwd(), "logs", "employee-reconciliation-audit.json");
    fs.mkdirSync(path.dirname(auditPath), { recursive: true });
    fs.appendFileSync(auditPath, `${JSON.stringify(report)}\n`);
  }

  await mongoose.disconnect();
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
