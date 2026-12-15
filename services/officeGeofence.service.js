const User = require("../models/User");
const Company = require("../models/Company");
const Branch = require("../models/Branch");
const { CHECK_IN_RADIUS_METERS } = require("../utils/geofence");

const getOfficeRadiusForUser = async (userOrId) => {
  const user = userOrId && typeof userOrId === "object" &&
    (userOrId.branchId !== undefined || userOrId.companyId !== undefined)
    ? userOrId
    : await User.findById(userOrId).select("branchId companyId");

  if (user?.branchId) {
    const branchId = user.branchId._id || user.branchId;
    const branch = await Branch.findById(branchId).select("officeRadiusMeters");
    if (Number.isFinite(branch?.officeRadiusMeters)) {
      return branch.officeRadiusMeters;
    }
  }

  if (user?.companyId) {
    const company = await Company.findById(user.companyId)
      .select("attendanceSettings.officeRadiusMeters")
      .lean();
    const companyRadius = company?.attendanceSettings?.officeRadiusMeters;
    if (Number.isFinite(companyRadius)) {
      return companyRadius;
    }
  }

  return CHECK_IN_RADIUS_METERS;
};

module.exports = { getOfficeRadiusForUser };
