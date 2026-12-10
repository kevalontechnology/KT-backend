const Employee = require("../models/Employee");

const getEmployeeIdentityIds = async (user) => {
  const ids = new Set();
  const userId = user?._id || user?.id || user?.userId;
  if (userId) ids.add(String(userId));

  const conditions = [];
  if (userId) {
    conditions.push({ userID: userId }, { userId });
  }
  if (user?.email) {
    conditions.push({ email: String(user.email).trim().toLowerCase() });
  }

  if (conditions.length) {
    const employee = await Employee.findOne({ $or: conditions })
      .select("_id userID userId")
      .lean();
    if (employee) {
      ids.add(String(employee._id));
      if (employee.userID) ids.add(String(employee.userID));
      if (employee.userId) ids.add(String(employee.userId));
    }
  }

  return [...ids];
};

const normalizeRole = (role) => String(role || "").trim().toLowerCase().replace(/[\s_-]+/g, "");

const hasAnyRole = (user, roles) => {
  const role = normalizeRole(user?.role);
  return roles.some((allowedRole) => normalizeRole(allowedRole) === role);
};

module.exports = { getEmployeeIdentityIds, hasAnyRole, normalizeRole };
