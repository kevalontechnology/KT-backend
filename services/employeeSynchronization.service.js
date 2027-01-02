const mongoose = require("mongoose");
const User = require("../models/User");
const Employee = require("../models/Employee");
const generateEmployeeID = require("../utils/employeeId");

const normalizeRole = (role) => {
  const normalized = String(role || "").trim().toLowerCase().replace(/[_\s-]+/g, "");
  if (["teamlead", "teamleader", "tl"].includes(normalized)) return "team lead";
  if (["superadmin", "superadministrator"].includes(normalized)) return "super admin";
  if (normalized === "admin" || normalized === "administrator") return "admin";
  if (normalized === "hr" || normalized === "hrmanager" || normalized === "humanresources") return "hr";
  if (normalized === "intern") return "intern";
  if (normalized === "employee") return "employee";
  return normalized;
};

const isEligibleEmployeeUser = (user) =>
  ["employee", "intern", "team lead", "hr"].includes(normalizeRole(user?.role));

const employeeStatusFromUser = (user) => {
  if (String(user?.status || "").trim().toLowerCase() === "pending" &&
      user?.isApproved !== true && user?.isActive !== true) {
    return {
      employeeStatus: "Pending",
      status: "PENDING",
      isApproved: false,
      approved: false,
      isActive: false,
      isDeactivated: false,
    };
  }

  const active = user?.isActive !== false && user?.isDeactivated !== true &&
    String(user?.status || "").trim().toLowerCase() !== "inactive";
  return active
    ? {
        employeeStatus: "Active",
        status: "ACTIVE",
        isApproved: user?.isApproved === true,
        approved: user?.isApproved === true,
        isActive: true,
        isDeactivated: false,
      }
    : {
        employeeStatus: "Inactive",
        status: "INACTIVE",
        isApproved: user?.isApproved === true,
        approved: user?.isApproved === true,
        isActive: false,
        isDeactivated: true,
      };
};

const linkedReferences = (userId) => [
  { userID: userId },
  { userId },
  { user: userId },
];

const canonicalUserMapping = (employee, userId) => ({
  userID: userId,
  userId,
  user: userId,
});

const synchronizeEmployeeForUser = async (user, options = {}) => {
  if (!user || user.isHiddenFromOperations === true || !isEligibleEmployeeUser(user)) {
    return null;
  }

  const userId = user._id;
  if (!userId) return null;

  const query = {
    $or: [
      ...linkedReferences(userId),
      ...(user.email ? [{ email: String(user.email).trim().toLowerCase() }] : []),
    ],
  };

  const existingQuery = Employee.findOne(query);
  if (typeof existingQuery?.setOptions === "function") {
    existingQuery.setOptions({ includeArchived: true, includeDeleted: true, includeHidden: true });
  }
  const existing = typeof existingQuery?.sort === "function"
    ? await existingQuery.sort({ isArchived: 1, isDeleted: 1, createdAt: 1 })
    : await existingQuery;

  if (existing && (existing.isArchived === true || existing.isDeleted === true)) {
    return existing;
  }

  const role = normalizeRole(user.role);
  const status = employeeStatusFromUser(user);
  const empId = existing?.employeeID || existing?.employeeCode ||
    user.uniqueID || options.employeeID || null;
  const code = empId || await generateEmployeeID(Employee);

  const shared = {
    ...canonicalUserMapping(existing || { _id: userId }, userId),
    synchronizationKey: userId,
    companyId: options.companyId !== undefined ? options.companyId : (user.companyId || null),
    branchId: options.branchId !== undefined ? options.branchId : (user.branchId || null),
    firstName: user.name || existing?.firstName || existing?.name || "",
    name: user.name || existing?.name || "",
    email: String(user.email || existing?.email || "").trim().toLowerCase(),
    phoneNumber: user.phoneNumber || user.phone || existing?.phoneNumber || "",
    profileImage: user.profileImage || user.profileImg || existing?.profileImage || existing?.profileImg || "",
    profileImg: user.profileImage || user.profileImg || existing?.profileImg || existing?.profileImage || "",
    dob: user.dob || existing?.dob || null,
    bloodGroup: user.bloodGroup || existing?.bloodGroup || "",
    currentAddress: user.address || existing?.currentAddress || "",
    permanentAddress: user.address || existing?.permanentAddress || "",
    department: user.department || existing?.department || "",
    designation: role === "team lead"
      ? "Team Lead"
      : role === "hr"
        ? (user.designation || "HR")
        : (user.designation || existing?.designation || "Employee"),
    role,
    isTeamLead: role === "team lead",
    ...status,
  };

  if (existing) {
    return Employee.findByIdAndUpdate(
      existing._id,
      { $set: shared },
      { new: true, runValidators: true },
    );
  }

  const $setOnInsert = {
    employeeID: code,
    employeeCode: code,
    joiningDate: new Date(),
  };

  try {
    return await Employee.findOneAndUpdate(
      { synchronizationKey: userId },
      { $set: shared, $setOnInsert },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
    );
  } catch (error) {
    if (error?.code === 11000) {
      const concurrentQuery = Employee.findOne({
        $or: [{ synchronizationKey: userId }, ...linkedReferences(userId)],
      });
      const concurrent = typeof concurrentQuery?.setOptions === "function"
        ? await concurrentQuery.setOptions({ includeArchived: true, includeDeleted: true, includeHidden: true })
        : await concurrentQuery;
      if (concurrent && !concurrent.isArchived && !concurrent.isDeleted) {
        return Employee.findByIdAndUpdate(concurrent._id, { $set: shared }, { new: true, runValidators: true });
      }
    }
    throw error;
  }
};

module.exports = {
  normalizeRole,
  isEligibleEmployeeUser,
  synchronizeEmployeeForUser,
};
