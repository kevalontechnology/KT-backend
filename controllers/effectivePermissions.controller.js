const mongoose = require("mongoose");
const Company = require("../models/Company");
const Role = require("../models/Role");

const respondError = (res, status, errorCode, message) =>
  res.status(status).json({ success: false, errorCode, message });

const normalizePermissions = (permissions) => {
  if (!Array.isArray(permissions)) return [];
  return permissions
    .filter((permission) =>
      permission &&
      typeof permission.module === "string" &&
      typeof permission.level === "string"
    )
    .map(({ module, level }) => ({ module, level }));
};

const getEffectivePermissions = async (req, res) => {
  try {
    const user = req.user;
    const userId = user?._id || user?.id || user?.userId;
    if (!userId) return respondError(res, 401, "UNAUTHENTICATED", "Authentication is required.");

    const activeAccess = Array.isArray(user.companyAccess)
      ? user.companyAccess.filter((access) => access && access.isActive !== false && access.companyId)
      : [];
    const requestedCompanyId = req.query.companyId;
    const defaultCompanyId =
      user.companyId ||
      activeAccess[0]?.companyId?._id ||
      activeAccess[0]?.companyId;
    const companyId = requestedCompanyId || defaultCompanyId;
    if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
      return respondError(res, 400, "COMPANY_ID_REQUIRED", "A valid companyId is required.");
    }

    const companyAccess = activeAccess.find(
      (access) => String(access.companyId?._id || access.companyId) === String(companyId)
    );
    const isPrimaryCompany = String(user.companyId?._id || user.companyId || "") === String(companyId);
    const company = await Company.findById(companyId).select("createdBy").lean();
    const isOwner = String(company?.createdBy || "") === String(userId);
    if (!companyAccess && !isPrimaryCompany && !isOwner) {
      return respondError(res, 403, "FORBIDDEN", "You do not have access to this company's permissions.");
    }

    const roleName = companyAccess?.role || (isPrimaryCompany ? user.role : null);
    let role = null;
    if (roleName) {
      const escapedRole = String(roleName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      role = await Role.findOne({
        companyId,
        isDeleted: { $ne: true },
        $or: [
          { name: new RegExp(`^${escapedRole}$`, "i") },
          { roleName: new RegExp(`^${escapedRole}$`, "i") },
        ],
      }).select("name roleName permissions").lean();
    }

    return res.status(200).json({
      success: true,
      data: {
        companyId: String(companyId),
        role: roleName || null,
        roleConfigured: Boolean(role),
        legacyOwnerBypass: isOwner,
        permissions: normalizePermissions(role?.permissions),
        sensitiveGrants: {
          enabled: false,
          mappingStatus: "UNCONFIRMED",
        },
      },
    });
  } catch (error) {
    console.error("Get effective permissions error:", error);
    return respondError(res, 500, "EFFECTIVE_PERMISSIONS_FAILED", "Could not load effective permissions.");
  }
};

module.exports = { getEffectivePermissions };
