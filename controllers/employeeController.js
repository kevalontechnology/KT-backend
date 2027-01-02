const mongoose = require("mongoose");
const Employee = require("../models/Employee");
const Department = require("../models/Department");
const EmployeeDocument = require("../models/EmployeeDocument");
const EmployeeHistory = require("../models/EmployeeHistory");
const Attendance = require("../models/Attendance");
const AdjustmentRequest = require("../models/AdjustmentRequest");
const Leave = require("../models/Leave");
const LeaveBalance = require("../models/LeaveBalance");
const EmployeePerformance = require("../models/EmployeePerformance");
const User = require("../models/User");
const Team = require("../models/Team");
const TeamMember = require("../models/TeamMember");
const {
  syncEmployeeToUser,
  syncEmployeeActiveStatus,
} = require("../utils/userEmployeeSync");
const sanitizeUserUpdatePayload = require("../utils/userPayloadSanitizer");
const generateEmployeeID = require("../utils/employeeId");
const { cascadeDeleteUser } = require("../utils/userCascadeDelete");
const {
  assertRegistrationContactUnique,
  DUPLICATE_CONTACT_MESSAGE,
} = require("../services/registrationContact.service");
const { recordAuditEvent } = require("../services/auditLog.service");
const employeeDeletion = require("../services/employeeDeletion.service");
const employeeVisibility = require("../services/employeeVisibility.service");
const employeeArchive = require("../services/employeeArchive.service");
const {
  excludeInactiveLinkedUsers,
  getActiveEmployeeFilter,
} = require("../services/employeeDirectory.service");
const {
  getTeamLeadEmployeeIds,
  resolveEmployeeDirectoryScope,
} = require("../utils/employeeDirectoryScope");
const { parsePagination, paginationMetadata } = require("../utils/pagination");

const normalizeEmployeeAccessRole = (role) => {
  const normalized = String(role || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (normalized === "superadmin" || normalized === "superadministrator") return "superadmin";
  if (normalized === "admin" || normalized === "administrator") return "admin";
  if (normalized === "hr" || normalized === "hradmin" || normalized === "hrmanager" || normalized === "humanresources") return "hr";
  return normalized;
};

const checkAdminOrHrAuth = (req) => {
  if (!req.user) {
    return { authorized: false, status: 401, message: "Not authenticated." };
  }
  const role = normalizeEmployeeAccessRole(req.user.role);
  const allowed = ["admin", "hr", "superadmin", "super admin"];
  if (!allowed.includes(role)) {
    return {
      authorized: false,
      status: 403,
      message: `Role "${req.user.role}" is not authorized to access this resource.`,
    };
  }
  return { authorized: true };
};

const resolveDepartmentName = async (departmentValue) => {
  if (!departmentValue) return "";

  if (typeof departmentValue === "object") { 
    return departmentValue.departmentName || departmentValue.name || "";
  }

  const departmentString = String(departmentValue);

  if (/^[0-9a-fA-F]{24}$/.test(departmentString)) {
    const department = await Department.findById(departmentString).select("departmentName");
    return department?.departmentName || departmentString;
  }

  return departmentString;
};


// ================= GENERATE EMPLOYEE ID =================
// ================= GENERATE EMPLOYEE ID =================
exports.assignTeamLead = async (req, res) => {
  try {
    const { id } = req.params;

    let employee = await Employee.findById(id);
    let user = null;

    if (!employee) {
      employee = await Employee.findOne({ userID: id });
    }
 
    if (!employee) {
      user = await User.findById(id);
      if (user) {
        employee = await Employee.findOne({ email: user.email });
      }
    }

    if (!employee && !user) {
      return res.status(404).json({
        success: false,
        message: "Employee or User not found",
      });
    }

    if (!employee && user) {
      const employeeID = await generateEmployeeID(Employee);
      employee = await Employee.create({
        employeeID,
        userID: user._id,
        userId: user._id,
        firstName: user.name || "",
        lastName: "",
        email: user.email,
        phoneNumber: user.phoneNumber || user.phone || "",
        designation: "Team Lead",
        department: user.department || "",
        joiningDate: new Date(),
        isTeamLead: true,
        role: "team lead",
        employeeStatus: "Active",
        status: "ACTIVE",
      });

      if (!user.uniqueID) {
        user.uniqueID = employeeID;
      }
    }

    if (employee) {
      employee = await Employee.findByIdAndUpdate(
        employee._id,
        {
          isTeamLead: true,
          role: "team lead",
        },
        { new: true, runValidators: true },
      );
    }

    if (employee) {
      const employeeData = employee.toObject();
      user = await syncEmployeeToUser({
        employee: {
          ...employeeData,
          isTeamLead: true,
        },
        role: "team lead",
        userData: {
          role: "team lead",
        },
      });
    }

    if (user) {
      user.role = "team lead";
      await user.save();
      await User.findByIdAndUpdate(user._id, { role: "team lead" });
    }

    if (employee && user && !employee.userID) {
      employee.userID = user._id;
      if (typeof employee.save === "function") {
        await employee.save();
      } else {
        await Employee.findByIdAndUpdate(employee._id, {
          userID: user._id,
          isTeamLead: true, 
          role: "team lead",
        });
      }
    }

    // Ensure record exists/is inserted in Team collection
    const empId = employee?._id;
    const userId = user?._id;

    let team = await Team.findOne({
      $or: [
        ...(empId ? [{ teamLeadEmployee: empId }] : []),
        ...(userId ? [{ teamLeadUser: userId }] : [])
      ]
    });

    const leadName = employee
      ? `${employee.firstName || ""} ${employee.lastName || ""}`.trim()
      : user?.name || "Team Lead";

    if (!team) {
      team = await Team.create({
        name: leadName ? `${leadName} Team` : "New Team",
        teamLeadEmployee: empId || null,
        teamLeadUser: userId || null,
        employees: [],
        interns: [],
      });
    } else {
      if (empId) team.teamLeadEmployee = empId;
      if (userId) team.teamLeadUser = userId;
      await team.save();
    }

    res.status(200).json({
      success: true,
      message: "Assigned as Team Lead successfully",
      employee,
      user,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ================= EDIT EMPLOYEE =================
exports.editEmployee = async (req, res) => {
  try {
    const employeeId = req.params.id;

    // Find employee
    const employee = await Employee.findById(employeeId);
    const oldEmployeeData = employee && (employee.toObject ? employee.toObject() : { ...employee });

    if (!employee) {
      return res.status(404).json({
        success: false,
        message: "Employee not found",
      });
    }
    const previousAction = employee.currentAction;
    const previousEmployeeStatus = employee.employeeStatus;

    // ==========================================
    // UPDATE EMPLOYEE DATA
    // ==========================================
    const payload = req.body.user && typeof req.body.user === "object"
      ? { ...req.body.user, ...req.body }
      : req.body;
    const updateData = sanitizeUserUpdatePayload(payload);

    if (payload.fullName || payload.name) {
      const fullName = String(payload.fullName || payload.name || "").trim();
      updateData.name = fullName;
      if (payload.firstName === undefined && payload.lastName === undefined) {
        const nameParts = fullName.split(/\s+/).filter(Boolean);
        updateData.firstName = nameParts.shift() || "";
        updateData.lastName = nameParts.pop() || "";
        if (nameParts.length) updateData.middleName = nameParts.join(" ");
      }
    }

    if (payload.firstName !== undefined || payload.middleName !== undefined || payload.lastName !== undefined) {
      const firstName = payload.firstName ?? employee.firstName ?? "";
      const middleName = payload.middleName ?? employee.middleName ?? "";
      const lastName = payload.lastName ?? employee.lastName ?? "";
      updateData.name = [firstName, middleName, lastName].filter(Boolean).join(" ").trim();
    }

    if (payload.phone !== undefined && payload.phoneNumber === undefined) {
      updateData.phoneNumber = payload.phone;
    }
    if (payload.mobile !== undefined && payload.phoneNumber === undefined) {
      updateData.phoneNumber = payload.mobile;
    }
    if (payload.dateOfBirth !== undefined && payload.dob === undefined) {
      updateData.dob = payload.dateOfBirth;
    }
    if (payload.address !== undefined && payload.currentAddress === undefined) {
      updateData.currentAddress = payload.address;
      updateData.address = payload.address;
    }
    if (payload.dateOfJoining !== undefined && payload.joiningDate === undefined) {
      updateData.joiningDate = payload.dateOfJoining;
    }
    if (payload.employeeStatus !== undefined && payload.status === undefined) {
      updateData.status = String(payload.employeeStatus).toUpperCase();
    }

    // These fields should not be directly changed
    delete updateData.employeeID;
    delete updateData.userID;
    delete updateData.userId;
    delete updateData.user;

    // Remove fields that are not Employee model fields if needed
    delete updateData.action;

    const updatedEmployee = await Employee.findByIdAndUpdate(
      employeeId,
      updateData,
      {
        new: true,
        runValidators: true,
      }
    );

    // ==========================================
    // DETERMINE USER ROLE
    // ==========================================
    const rawRole = req.body.role
      ? String(req.body.role)
          .trim()
          .toLowerCase()
          .replace(/[_\s]+/g, "")
      : "";

    let roleValue = null;

    if (
      rawRole === "teamlead" ||
      rawRole === "teamleader" ||
      req.body.isTeamLead === true ||
      req.body.isTeamLead === "true"
    ) {
      roleValue = "team lead";
    } else if (rawRole === "intern") {
      roleValue = "intern";
    } else if (rawRole === "employee") {
      roleValue = "employee";
    } else if (
      req.body.isTeamLead === false ||
      req.body.isTeamLead === "false"
    ) {
      roleValue = updatedEmployee.role || "employee";
    }

    // ==========================================
    // SYNC EMPLOYEE -> USER
    // ==========================================
    if (roleValue) {
      await syncEmployeeToUser({
        employee: {
          ...updatedEmployee.toObject(),
          isTeamLead: roleValue === "team lead",
          role: roleValue,
        },
        role: roleValue,
        userData: {
          name: `${updatedEmployee.firstName || ""} ${
            updatedEmployee.lastName || ""
          }`.trim(),

          email: updatedEmployee.email,

          phoneNumber: updatedEmployee.phoneNumber ?? updatedEmployee.mobile ?? "",

          address:
            updatedEmployee.currentAddress ||
            updatedEmployee.permanentAddress ||
            updatedEmployee.address ||
            "",

          department: updatedEmployee.department,

          bloodGroup: updatedEmployee.bloodGroup,

          role: roleValue,
          designation: updatedEmployee.designation,
          gender: updatedEmployee.gender,
          dob: updatedEmployee.dob,
          profileImage: updatedEmployee.profileImage || updatedEmployee.profileImg,
          bankName: payload.bankName ?? payload.bankDetails?.bankName,
          bankBranch: payload.bankBranch ?? payload.bankDetails?.bankBranch,
          accountHolderName: payload.accountHolderName ?? payload.bankDetails?.accountHolderName,
          bankAccountNumber: payload.bankAccountNumber ?? payload.bankDetails?.bankAccountNumber ?? payload.accountNumber,
          ifscCode: payload.ifscCode ?? payload.bankDetails?.ifscCode,
          upiId: payload.upiId ?? payload.upiID ?? payload.upi ?? payload.bankDetails?.upiId,
        },
      });
    } else {
      // Even if role is not changed,
      // sync normal employee information
      await syncEmployeeToUser({
        employee: updatedEmployee,
        role: updatedEmployee.isTeamLead
          ? "team lead"
          : (updatedEmployee.role || "employee"),
        userData: {
          name: `${updatedEmployee.firstName || ""} ${
            updatedEmployee.lastName || ""
          }`.trim(),

          email: updatedEmployee.email,

          phoneNumber: updatedEmployee.phoneNumber ?? updatedEmployee.mobile ?? "",

          address:
            updatedEmployee.currentAddress ||
            updatedEmployee.permanentAddress ||
            updatedEmployee.address ||
            "",

          department: updatedEmployee.department,

          bloodGroup: updatedEmployee.bloodGroup,
          designation: updatedEmployee.designation,
          gender: updatedEmployee.gender,
          dob: updatedEmployee.dob,
          profileImage: updatedEmployee.profileImage || updatedEmployee.profileImg,
          bankName: payload.bankName ?? payload.bankDetails?.bankName,
          bankBranch: payload.bankBranch ?? payload.bankDetails?.bankBranch,
          accountHolderName: payload.accountHolderName ?? payload.bankDetails?.accountHolderName,
          bankAccountNumber: payload.bankAccountNumber ?? payload.bankDetails?.bankAccountNumber ?? payload.accountNumber,
          ifscCode: payload.ifscCode ?? payload.bankDetails?.ifscCode,
          upiId: payload.upiId ?? payload.upiID ?? payload.upi ?? payload.bankDetails?.upiId,
        },
      });
    }

    // ==========================================
    // FILE / DOCUMENT UPDATE
    // ==========================================
    const files = req.files || {};

    let employeeDocument = await EmployeeDocument.findOne({
      employeeID: employeeId,
    });

    if (!employeeDocument) {
      employeeDocument = new EmployeeDocument({
        employeeID: employeeId,
      });
    }

    if (files?.aadharCard?.[0]?.path) {
      employeeDocument.aadharCard =
        files.aadharCard[0].path;
    }

    if (files?.panCard?.[0]?.path) {
      employeeDocument.panCard =
        files.panCard[0].path;
    }

    if (files?.resume?.[0]?.path) {
      employeeDocument.resume =
        files.resume[0].path;
    }

    if (files?.offerLetter?.[0]?.path) {
      employeeDocument.offerLetter =
        files.offerLetter[0].path;
    }

    if (files?.joiningLetter?.[0]?.path) {
      employeeDocument.joiningLetter =
        files.joiningLetter[0].path;
    }

    if (files?.certificates?.length) {
      employeeDocument.certificates =
        files.certificates.map(
          (file) => file.path
        );
    }

    await employeeDocument.save();

    // ==========================================
    // PROFILE IMAGE (Cloudinary)
    // ==========================================
    const uploadedProfileImg =
      files?.profileImage?.[0]?.path ||
      files?.profileImg?.[0]?.path ||
      files?.profilePhoto?.[0]?.path ||
      files?.photo?.[0]?.path ||
      files?.avatar?.[0]?.path ||
      req.file?.path;

    const rawProfileImg =
      uploadedProfileImg ||
      req.body.profileImage ||
      req.body.profileImg ||
      req.body.profilePhoto ||
      req.body.photo ||
      req.body.avatar;

    if (rawProfileImg) {
      const { uploadProfileImage } = require("../services/cloudinary.service");
      const uploadRes = await uploadProfileImage(rawProfileImg, updatedEmployee.employeeID || employeeId);
      const finalImgUrl = uploadRes.secure_url || String(rawProfileImg).trim();
      updatedEmployee.profileImage = finalImgUrl;
      updatedEmployee.profileImg = finalImgUrl;
      await updatedEmployee.save();

      if (updatedEmployee.userID) {
        const User = require("../models/User");
        await User.findByIdAndUpdate(updatedEmployee.userID, {
          profileImage: finalImgUrl,
          profileImg: finalImgUrl,
        });
      }
    }

    // ==========================================
    // HISTORY
    // ==========================================
    await EmployeeHistory.create({
      employeeID: employeeId,
      action: "updated",
      message: `${updatedEmployee.firstName || ""} ${
        updatedEmployee.lastName || ""
      } employee details updated`,
    });

    await recordAuditEvent({
      req,
      module: "EMPLOYEE",
      action: "UPDATE",
      actionType: "EMPLOYEE_UPDATED",
      entityType: "Employee",
      entityId: employeeId,
      description: `Employee ${updatedEmployee?.employeeID || employeeId} updated`,
      oldValues: oldEmployeeData,
      newValues: updatedEmployee,
      companyId: updatedEmployee?.companyId || req.user?.companyId,
    });

    // ==========================================
    // RESPONSE
    // ==========================================
    res.status(200).json({
      success: true,
      message: "Employee updated successfully",
      employee: updatedEmployee,
      documents: employeeDocument,
    });
  } catch (error) {
    console.error("Edit Employee Error:", error);

    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ================= DEACTIVATE EMPLOYEE (SOFT-DEACTIVATION) =================
exports.deactivateEmployee = async (req, res) => {
  try {
    const authCheck = checkAdminOrHrAuth(req);
    if (!authCheck.authorized) {
      return res.status(authCheck.status).json({
        success: false,
        message: authCheck.message,
      });
    }

    const employeeId = req.params?.id || req.params?.employeeId || req.body?.employeeId;
    if (!employeeId) {
      return res.status(400).json({
        success: false,
        message: "Employee ID is required",
      });
    }

    let employee = null;
    if (mongoose.Types.ObjectId.isValid(employeeId)) {
      employee = await Employee.findById(employeeId);
    }
    if (!employee) {
      employee = await Employee.findOne({
        $or: [{ employeeID: employeeId }, { employeeCode: employeeId }],
      });
    }

    if (!employee) {
      return res.status(404).json({
        success: false,
        message: "Employee not found",
      });
    }

    // Prevent self-deactivation by administrative users
    if (req.user) {
      const reqUserIdStr = String(req.user._id || req.user.id || "");
      const empUserIdStr = String(employee.userID || employee.userId || "");
      const isSameUser =
        (reqUserIdStr && empUserIdStr && reqUserIdStr === empUserIdStr) ||
        (req.user.email &&
          employee.email &&
          String(req.user.email).trim().toLowerCase() === String(employee.email).trim().toLowerCase());

      if (isSameUser) {
        return res.status(400).json({
          success: false,
          message: "Administrators cannot deactivate their own account",
        });
      }
    }

    const isAlreadyInactive =
      Boolean(employee.isDeactivated) ||
      String(employee.employeeStatus || "").toLowerCase() === "inactive" ||
      String(employee.status || "").toLowerCase() === "inactive";

    if (isAlreadyInactive) {
      return res.status(400).json({
        success: false,
        message: "Employee is already inactive/deactivated",
        data: {
          employeeId: employee._id,
          employeeCode: employee.employeeCode || employee.employeeID,
          employeeStatus: employee.employeeStatus,
          status: employee.status,
          isDeactivated: true,
        },
      });
    }

    const oldValues = employee.toObject ? employee.toObject() : { ...employee };

    employee.employeeStatus = "Inactive";
    employee.status = "INACTIVE";
    employee.isDeactivated = true;
    employee.deactivatedAt = new Date();
    employee.deactivatedBy = req.user?._id || null;
    employee.deactivationReason =
      req.body?.reason || req.body?.deactivationReason || "Administrative deactivation";
    employee.currentAction = "deactivated";
    await employee.save();

    // Sync linked user
    let user = null;
    if (employee.userID || employee.userId) {
      user = await User.findById(employee.userID || employee.userId);
    }
    if (!user && employee.email) {
      user = await User.findOne({ email: String(employee.email).trim().toLowerCase() });
    }

    if (user) {
      user.isActive = false;
      user.status = "Inactive";
      user.isDeactivated = true;
      user.deactivatedAt = new Date();
      user.deactivatedBy = req.user?._id || null;
      user.refreshTokens = [];
      user.refreshToken = null;
      await user.save();

      try {
        const { invalidateUserCache } = require("../middleware/authenticate");
        if (typeof invalidateUserCache === "function") {
          invalidateUserCache(user._id);
        }
      } catch (_) {}
    }

    // Append to EmployeeHistory
    await EmployeeHistory.create({
      employeeID: employee._id,
      action: "deactivated",
      message: `Employee ${employee.firstName || ""} ${employee.lastName || ""} deactivated`,
      actionBy: req.user?._id || null,
    }).catch((err) => console.error("EmployeeHistory error on deactivation:", err));

    // Audit log
    await recordAuditEvent({
      req,
      module: "EMPLOYEE",
      action: "DEACTIVATE",
      actionType: "EMPLOYEE_DEACTIVATED",
      entityType: "Employee",
      entityId: employee._id,
      description: `Employee ${employee.employeeID || employee.employeeCode || employee._id} deactivated`,
      oldValues: {
        employeeStatus: oldValues.employeeStatus,
        status: oldValues.status,
        isDeactivated: oldValues.isDeactivated,
      },
      newValues: {
        employeeStatus: "Inactive",
        status: "INACTIVE",
        isDeactivated: true,
      },
      companyId: employee.companyId || req.user?.companyId,
    });

    return res.status(200).json({
      success: true,
      message: "Employee deactivated successfully",
      data: {
        employeeId: employee._id,
        employeeCode: employee.employeeCode || employee.employeeID,
        employeeStatus: employee.employeeStatus,
        status: employee.status,
        isDeactivated: true,
        deactivatedAt: employee.deactivatedAt,
        userId: user?._id || null,
      },
      // Backward compatibility fields for legacy callers:
      deletedEmployeeId: employee._id,
      deletedUserId: user?._id || null,
    });
  } catch (error) {
    console.error("Deactivate Employee Error:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ================= REACTIVATE EMPLOYEE =================
exports.reactivateEmployee = async (req, res) => {
  try {
    const authCheck = checkAdminOrHrAuth(req);
    if (!authCheck.authorized) {
      return res.status(authCheck.status).json({
        success: false,
        message: authCheck.message,
      });
    }

    const employeeId = req.params?.id || req.params?.employeeId || req.body?.employeeId;
    if (!employeeId) {
      return res.status(400).json({
        success: false,
        message: "Employee ID is required",
      });
    }

    let employee = null;
    if (mongoose.Types.ObjectId.isValid(employeeId)) {
      employee = await Employee.findById(employeeId);
    }
    if (!employee) {
      employee = await Employee.findOne({
        $or: [{ employeeID: employeeId }, { employeeCode: employeeId }],
      });
    }

    if (!employee) {
      return res.status(404).json({
        success: false,
        message: "Employee not found",
      });
    }

    const isAlreadyActive =
      !employee.isDeactivated &&
      String(employee.employeeStatus || "").toLowerCase() === "active" &&
      String(employee.status || "").toLowerCase() === "active";

    if (isAlreadyActive) {
      return res.status(400).json({
        success: false,
        message: "Employee is already active",
        data: {
          employeeId: employee._id,
          employeeCode: employee.employeeCode || employee.employeeID,
          employeeStatus: employee.employeeStatus,
          status: employee.status,
          isDeactivated: false,
        },
      });
    }

    const oldValues = employee.toObject ? employee.toObject() : { ...employee };

    employee.employeeStatus = "Active";
    employee.status = "ACTIVE";
    employee.isDeactivated = false;
    employee.reactivatedAt = new Date();
    employee.reactivatedBy = req.user?._id || null;
    employee.currentAction = "reactivated";
    await employee.save();

    // Sync linked user without recreating or duplicating any records
    let user = null;
    if (employee.userID || employee.userId) {
      user = await User.findById(employee.userID || employee.userId);
    }
    if (!user && employee.email) {
      user = await User.findOne({ email: String(employee.email).trim().toLowerCase() });
    }

    if (user) {
      user.isActive = true;
      user.status = "Active";
      user.isDeactivated = false;
      user.reactivatedAt = new Date();
      user.reactivatedBy = req.user?._id || null;
      await user.save();

      try {
        const { invalidateUserCache } = require("../middleware/authenticate");
        if (typeof invalidateUserCache === "function") {
          invalidateUserCache(user._id);
        }
      } catch (_) {}
    }

    // Append to EmployeeHistory
    await EmployeeHistory.create({
      employeeID: employee._id,
      action: "reactivated",
      message: `Employee ${employee.firstName || ""} ${employee.lastName || ""} reactivated`,
      actionBy: req.user?._id || null,
    }).catch((err) => console.error("EmployeeHistory error on reactivation:", err));

    // Audit log
    await recordAuditEvent({
      req,
      module: "EMPLOYEE",
      action: "REACTIVATE",
      actionType: "EMPLOYEE_REACTIVATED",
      entityType: "Employee",
      entityId: employee._id,
      description: `Employee ${employee.employeeID || employee.employeeCode || employee._id} reactivated`,
      oldValues: {
        employeeStatus: oldValues.employeeStatus,
        status: oldValues.status,
        isDeactivated: oldValues.isDeactivated,
      },
      newValues: {
        employeeStatus: "Active",
        status: "ACTIVE",
        isDeactivated: false,
      },
      companyId: employee.companyId || req.user?.companyId,
    });

    return res.status(200).json({
      success: true,
      message: "Employee reactivated successfully",
      data: {
        employeeId: employee._id,
        employeeCode: employee.employeeCode || employee.employeeID,
        employeeStatus: employee.employeeStatus,
        status: employee.status,
        isDeactivated: false,
        reactivatedAt: employee.reactivatedAt,
        userId: user?._id || null,
      },
    });
  } catch (error) {
    console.error("Reactivate Employee Error:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ================= PERMANENT EMPLOYEE DELETION =================
exports.getDeletionImpact = async (req, res) => {
  try {
    const data = await employeeDeletion.getDeletionImpact(req);
    return res.status(200).json(data);
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to calculate deletion impact",
      blockingReasons: error.blockingReasons || error.errors || []
    });
  }
};

exports.hardDeleteEmployee = async (req, res) => {
  try {
    const result = await employeeDeletion.deleteEmployeePermanently(req);
    return res.status(200).json({
      success: true,
      message: "Employee permanently deleted successfully",
      data: {
        employeeId: result.employeeId,
        deleted: true,
        operationId: result.operationId
      }
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Employee deletion failed",
      errorCode: error.errorCode,
      blockingReasons: error.blockingReasons || error.errors || []
    });
  }
};

// ================= DELETE EMPLOYEE (DELEGATES TO DEACTIVATE FOR SOFT-DELETION) =================
exports.deleteEmployee = async (req, res) => {
  return exports.deactivateEmployee(req, res);
};

exports.softDeleteEmployeeRequest = async (req, res) => {
  try {
    const result = await employeeVisibility.softDeleteEmployeeRequest(req);
    return res.status(200).json({
      success: true,
      message: result.alreadyDeleted
        ? "Employee request is already hidden"
        : "Employee request hidden successfully",
      deleted: true,
      data: result,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to hide employee request",
      errorCode: error.errorCode || "EMPLOYEE_DELETE_FAILED",
    });
  }
};

const handleEmployeeArchive = (shouldArchive) => async (req, res) => {
  try {
    const result = await employeeArchive.setEmployeeArchived(
      req,
      req.params?.userId,
      shouldArchive,
    );
    return res.status(200).json({
      success: true,
      message: shouldArchive
        ? (result.alreadyInRequestedState ? "Employee is already archived" : "Employee archived successfully")
        : (result.alreadyInRequestedState ? "Employee is already restored" : "Employee restored successfully"),
      data: result,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      errorCode: error.errorCode || "EMPLOYEE_ARCHIVE_FAILED",
      message: error.message || "Unable to update employee archive status",
    });
  }
};

exports.archiveEmployee = handleEmployeeArchive(true);
exports.restoreArchivedEmployee = handleEmployeeArchive(false);

exports.hideEmployeeRequestByUserId = async (req, res) => {
  try {
    const result = await employeeVisibility.hideEmployeeRequestByUserId(
      req,
      req.params?.userId,
    );
    return res.status(200).json({
      success: true,
      message: result.alreadyHidden
        ? "Employee request was already hidden"
        : "Employee request hidden successfully",
      data: result,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      errorCode: error.errorCode || "EMPLOYEE_REQUEST_HIDE_FAILED",
      message: error.message || "Unable to hide employee request",
    });
  }
};


exports.removeTeamLead = async (req, res) => {
  try {
    const { id } = req.params;

    let employee = await Employee.findById(id);
    let user = null;

    if (!employee) {
      employee = await Employee.findOne({ userID: id });
    }

    if (!employee) {
      user = await User.findById(id);
      if (user) {
        employee = await Employee.findOne({ email: user.email });
      }
    }

    if (!employee && !user) {
      return res.status(404).json({
        success: false,
        message: "Employee or User not found",
      });
    }

    if (employee) {
      employee.isTeamLead = false;
      await employee.save();
    }

    if (employee) {
      const employeeData = employee.toObject();
      user = await syncEmployeeToUser({
        employee: {
          ...employeeData,
          isTeamLead: false,
        },
        role: "employee",
        userData: {
          role: "employee",
        },
      });
    }

    if (user) {
      user.role = "employee";
      await user.save();
      await User.findByIdAndUpdate(user._id, { role: "employee" });
    }

    if (employee && user && !employee.userID) {
      employee.userID = user._id;
      await employee.save();
    }

    // Remove from Team collection when TL access is removed
    const empId = employee?._id;
    const userId = user?._id;

    await Team.deleteMany({
      $or: [
        ...(empId ? [{ teamLeadEmployee: empId }] : []),
        ...(userId ? [{ teamLeadUser: userId }] : [])
      ]
    });

    await TeamMember.deleteMany({
      userId: { $in: [empId, userId, employee?.userID, employee?.userId].filter(Boolean) },
      role: "Team Lead",
    });

    res.status(200).json({
      success: true,
      message: "Team Lead removed successfully",
      employee,
      user,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
// ================= GET ALL EMPLOYEE DOCUMENTS =================
exports.getAllEmployeeDocuments = async (req, res) => {
  try {
    const privilegedRoles = [
      req.user?.role,
      ...(Array.isArray(req.user?.roles) ? req.user.roles : []),
    ]
      .map(normalizeEmployeeAccessRole);
    const isSuperAdmin = privilegedRoles.includes("superadmin");
    const companyIds = [
      req.user?.companyId,
      ...(Array.isArray(req.user?.companyAccess)
        ? req.user.companyAccess
          .filter((access) => access?.isActive !== false && ["admin", "hr"].includes(normalizeEmployeeAccessRole(access.role)))
          .map((access) => access.companyId)
        : []),
    ].filter(Boolean);
    const employeeIds = isSuperAdmin
      ? null
      : await Employee.find({ companyId: { $in: companyIds } }).distinct("_id");
    const documentFilter = employeeIds === null
      ? {}
      : { employeeID: { $in: employeeIds } };
    const documents = await EmployeeDocument.find(documentFilter)
      .populate(
        "employeeID",
        "employeeID firstName lastName email mobile designation department"
      )
      .sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      total: documents.length,
      documents,
    });
  } catch (error) {
    console.log(error);

    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ================= GET SINGLE EMPLOYEE DOCUMENT =================
exports.getEmployeeDocuments = async (req, res) => {
  try {
    const { employeeId } = req.params;
    const identifier = String(employeeId || "").trim();
    const identityConditions = [];
    if (mongoose.Types.ObjectId.isValid(identifier) && /^[0-9a-fA-F]{24}$/.test(identifier)) {
      identityConditions.push(
        { _id: identifier },
        { user: identifier },
        { userID: identifier },
        { userId: identifier }
      );
    }
    if (identifier) {
      identityConditions.push(
        { employeeID: identifier },
        { employeeCode: identifier.toUpperCase() }
      );
    }
    const employees = identityConditions.length
      ? await Employee.find({ $or: identityConditions })
        .select("_id companyId user userID userId")
        .limit(2)
        .lean()
      : [];
    if (employees.length > 1) {
      return res.status(409).json({
        success: false,
        message: "Employee identity is ambiguous",
      });
    }

    const employee = employees[0];
    if (!employee) {
      return res.status(404).json({ success: false, message: "Employee not found" });
    }

    const actorId = String(req.user?._id || req.user?.id || req.user?.userId || "");
    const employeeIdentityIds = [
      employee._id,
      employee.user,
      employee.userID,
      employee.userId,
    ].filter(Boolean).map(String);
    const isSelf = Boolean(actorId && employeeIdentityIds.includes(actorId));
    const roles = [
      req.user?.role,
      ...(Array.isArray(req.user?.roles) ? req.user.roles : []),
      ...(Array.isArray(req.user?.companyAccess)
        ? req.user.companyAccess.filter((access) => access?.isActive !== false).map((access) => access.role)
        : []),
    ].map(normalizeEmployeeAccessRole);
    const isSuperAdmin = roles.includes("superadmin");
    const isPrivileged = roles.some((role) => ["admin", "hr"].includes(role));
    const actorCompanyIds = [
      req.user?.companyId,
      ...(Array.isArray(req.user?.companyAccess)
        ? req.user.companyAccess
          .filter((access) => access?.isActive !== false && ["admin", "hr"].includes(normalizeEmployeeAccessRole(access.role)))
          .map((access) => access.companyId)
        : []),
    ].filter(Boolean).map((id) => String(id?._id || id));
    const sameCompany = employee.companyId &&
      actorCompanyIds.includes(String(employee.companyId));
    if (!isSelf && !(isSuperAdmin || (isPrivileged && sameCompany))) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to access this employee's documents",
      });
    }

    const documents = await EmployeeDocument.findOne({
      employeeID: employee._id,
    }).populate(
      "employeeID",
      "employeeID firstName lastName email mobile designation department"
    );

    res.status(200).json({
      success: true,
      documents: documents || null,
    });
  } catch (error) {
    console.log(error);

    res.status(500).json({
      success: false,
      message: "Unable to retrieve employee documents",
    }); 
  }
};

// ================= ADD EMPLOYEE =================
exports.addEmployee = async (req, res) => {
  try {
    const fullName = (
      req.body.fullName ||
      req.body.name ||
      req.body.firstName ||
      ""
    ).trim();

    const firstName = fullName;
    const lastName = (req.body.lastName || "").trim();

    const {
      email,
      phoneNumber,
      mobile,
      department,
      designation,
      gender,
      teamLead,
      dob,
      bloodGroup,
    } = req.body;

    const resolvedPhoneNumber = phoneNumber ?? mobile ?? "";

    const address =
      req.body.currentAddress ||
      req.body.permanentAddress ||
      req.body.address;

    if (
      !firstName ||
      !email ||
      !resolvedPhoneNumber ||
      !designation ||
      !gender ||
      !dob ||
      !address ||
      !department ||
      !bloodGroup
    ) {
      return res.status(400).json({
        success: false,
        message:
          "First name, email, phoneNumber, gender, date of birth, address, department, blood group and designation are required",
      });
    }

    await assertRegistrationContactUnique({
      email,
      phone: resolvedPhoneNumber,
      allowMatchingUser: true,
    });

    // GENERATE EMPLOYEE ID
    const employeeID = await generateEmployeeID(Employee);

    // DETERMINE ROLE
    const rawRole = req.body.role ? String(req.body.role).trim().toLowerCase().replace(/[_\s]+/g, "") : "";
    let employeeRole = "employee";
    if (rawRole === "teamlead" || rawRole === "teamleader" || Boolean(req.body.isTeamLead)) {
      employeeRole = "team lead";
    } else if (rawRole === "intern") {
      employeeRole = "intern";
    } else if (rawRole === "hr") {
      employeeRole = "hr";
    }

    // ✅ PROFILE IMAGE (Cloudinary)
    const files = req.files || {};
    const uploadedProfileImg =
      files?.profileImage?.[0]?.path ||
      files?.profileImg?.[0]?.path ||
      files?.profilePhoto?.[0]?.path ||
      files?.photo?.[0]?.path ||
      files?.avatar?.[0]?.path ||
      req.file?.path;

    const rawProfileImg =
      uploadedProfileImg ||
      req.body.profileImage ||
      req.body.profileImg ||
      req.body.profilePhoto ||
      req.body.photo ||
      req.body.avatar;

    let finalProfileImgUrl = "";
    if (rawProfileImg) {
      const { uploadProfileImage } = require("../services/cloudinary.service");
      const uploadRes = await uploadProfileImage(rawProfileImg, employeeID || email);
      finalProfileImgUrl = uploadRes.secure_url || String(rawProfileImg).trim();
    }
 
    // ✅ CREATE EMPLOYEE
    const employee = await Employee.create({
      ...req.body,
      phoneNumber: resolvedPhoneNumber,
      mobile: undefined,
      employeeID,
      profileImage: finalProfileImgUrl || req.body.profileImage || "",
      profileImg: finalProfileImgUrl || req.body.profileImg || "",
      role: employeeRole,
      currentAction: "created",
      isTeamLead: employeeRole === "team lead",
    });

    // ✅ SYNC TO USER (Employee thi User create/update)
    let syncedUser = null;
    if (
      employeeRole === "employee" ||
      employeeRole === "team lead" ||
      employeeRole === "intern" ||
      employeeRole === "hr"
    ) {
      syncedUser = await syncEmployeeToUser({
        employee,
        role: employeeRole,
        userData: {
          name: `${firstName} ${lastName}`.trim(),
          email,
          phoneNumber: resolvedPhoneNumber,
          profileImage: finalProfileImgUrl || employee.profileImage || "",
          profileImg: finalProfileImgUrl || employee.profileImg || "",
          address:
            req.body.currentAddress ||
            req.body.permanentAddress ||
            req.body.address ||
            "",
          department: req.body.department,
          designation: req.body.designation || employee.designation,
          gender: req.body.gender || employee.gender,
          bloodGroup: req.body.bloodGroup,
          role: employeeRole,
          isApproved: true,
          isFirstLogin: false,
          uniqueID: employee.employeeID,
        },
      });
    }

    // ✅ Employee ma userID update karo (syncEmployeeToUser internally kare che, pan confirm mate)
    if (syncedUser && syncedUser._id) {
      // syncEmployeeToUser already employee.userID set kare che
      // but ensure kari lo
      if (!employee.userID) {
        employee.userID = syncedUser._id;
        await employee.save();
      }
    }

    // Add the newly registered employee to the selected Team Lead's team.
    const resolveTeamLeadValue = (value) => {
      if (!value) return "";
      if (typeof value !== "object") return String(value);
      return String( 
        value._id ||
        value.id ||
        value.userId ||
        value.userID ||
        value.employeeId ||
        value.employeeID ||
        value.uniqueID ||
        value.employeeCode ||
        value.email ||
        value.value ||
        "",
      );
    };

    const teamLeadValue =
      resolveTeamLeadValue(teamLead) ||
      resolveTeamLeadValue(req.body.teamLeadUser) ||
      resolveTeamLeadValue(req.body.teamLeadEmployee) ||
      resolveTeamLeadValue(req.body.teamLeadId) ||
      resolveTeamLeadValue(req.body.assignedTeamLead) ||
      resolveTeamLeadValue(req.body.reportingTo);

    if (teamLeadValue) {
      const teamLeadKey = String(teamLeadValue);
      let leadEmployee = mongoose.isValidObjectId(teamLeadKey)
        ? await Employee.findById(teamLeadKey)
        : null;
      let leadUser = mongoose.isValidObjectId(teamLeadKey)
        ? await User.findById(teamLeadKey)
        : null;

      if (!leadUser) {
        leadUser = await User.findOne({
          $or: [{ uniqueID: teamLeadKey }, { email: teamLeadKey }],
        });
      }

      if (!leadEmployee) {
        leadEmployee = await Employee.findOne({
          $or: [
            { employeeID: teamLeadKey },
            { employeeCode: teamLeadKey },
            { email: teamLeadKey },
            ...(leadUser?._id ? [{ userID: leadUser._id }, { userId: leadUser._id }] : []),
          ],
        });
      }

      if (!leadUser && leadEmployee) {
        leadUser = await User.findOne({
          $or: [
            ...(leadEmployee.userID ? [{ _id: leadEmployee.userID }] : []),
            ...(leadEmployee.userId ? [{ _id: leadEmployee.userId }] : []),
            { email: leadEmployee.email },
          ],
        });
      }

      if (leadUser || leadEmployee) {
        let team = await Team.findOne({
          $or: [
            ...(leadUser?._id ? [{ teamLeadUser: leadUser._id }] : []),
            ...(leadEmployee?._id ? [{ teamLeadEmployee: leadEmployee._id }] : []),
          ],
        });

        if (!team) {
          const leadName =
            leadUser?.name ||
            `${leadEmployee?.firstName || ""} ${leadEmployee?.lastName || ""}`.trim() ||
            "Team Lead";
          team = await Team.create({
            name: `${leadName} Team`,
            teamLeadUser: leadUser?._id || null,
            teamLeadEmployee: leadEmployee?._id || null,
            teamLeadId:
              leadUser?.uniqueID ||
              leadEmployee?.employeeID ||
              leadEmployee?.employeeCode ||
              "",
            employees: [],
          });
        }

        if (!team.employees.some((id) => String(id) === String(employee._id))) {
          team.employees.push(employee._id);
          await team.save();
        }
      }
    }

    // ✅ CREATE DOCUMENTS
    const employeeDocuments = await EmployeeDocument.create({
      employeeID: employee._id,
      aadharCard: files?.aadharCard?.[0]?.path || "",
      panCard: files?.panCard?.[0]?.path || "",
      resume: files?.resume?.[0]?.path || "",
      offerLetter: files?.offerLetter?.[0]?.path || "",
      joiningLetter: files?.joiningLetter?.[0]?.path || "",
      certificates: files?.certificates?.map((file) => file.path) || [],
    });

    // ✅ CREATE HISTORY
    await EmployeeHistory.create({
      employeeID: employee._id,
      action: "created",
      message: `${firstName} ${lastName} added`,
    });

    await recordAuditEvent({
      req,
      module: "EMPLOYEE",
      action: "CREATE",
      actionType: "EMPLOYEE_CREATED",
      entityType: "Employee",
      entityId: employee._id,
      description: `Employee ${employee.employeeID || firstName} added`,
      newValues: employee,
      companyId: employee.companyId || req.user?.companyId,
    });

    res.status(201).json({
      success: true,
      message: "Employee added successfully",
      employee,
      documents: employeeDocuments,
      user: syncedUser, // optional - user details pan response ma moklo
    });
  } catch (error) {
    console.error("Add Employee Error:", error);
    const statusCode = error.errorCode === "DUPLICATE_CONTACT" || error.code === 11000
      ? 409
      : 500;
    res.status(statusCode).json({
      success: false,
      message: statusCode === 409 ? DUPLICATE_CONTACT_MESSAGE : error.message,
    });
  }
};

exports.getAllEmployeeHistory = async (req, res) => {
  try {
    const directoryScope = await resolveEmployeeDirectoryScope(req.user, {
      allowedRoles: ["admin", "hr"],
    });
    if (directoryScope.error) {
      return res.status(directoryScope.error.status).json({
        success: false,
        message: directoryScope.error.message,
      });
    }

    const employeeIds = await Employee.find(directoryScope.filter)
      .setOptions({ includeDeleted: true, includeArchived: true, includeHidden: true })
      .distinct("_id");
    const history = await EmployeeHistory.find({ employeeID: { $in: employeeIds } })
      .populate({ path: "employeeID", options: { includeDeleted: true, includeArchived: true } })
      .populate("actionBy", "name email")
      .sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      count: history.length,
      data: history,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};



// ================= EMPLOYEE LIST =================
// ================= EMPLOYEE LIST =================
exports.getEmployeeList = async (req, res) => {
  try {
    const pagination = parsePagination(req.query);
    if (pagination.error) {
      return res.status(400).json({ success: false, message: pagination.error });
    }

    const directoryScope = await resolveEmployeeDirectoryScope(req.user, {
      companyId: req.query.companyId,
      branchId: req.query.branchId,
      allowedRoles: ["admin", "hr", "team lead"],
    });
    if (directoryScope.error) {
      return res.status(directoryScope.error.status).json({
        success: false,
        message: directoryScope.error.message,
      });
    }

    const teamLeadEmployeeIds = directoryScope.teamScopedCompanyIds.length
      ? await getTeamLeadEmployeeIds(req.user)
      : null;

    const filter = { isDeleted: { $ne: true } };
    if (req.query?.status) {
      const qStatus = String(req.query.status).trim().toLowerCase();
      if (qStatus === "active") {
        filter.$and = [
          { employeeStatus: { $in: ["Active", "ACTIVE"] } },
          { isDeactivated: { $ne: true } },
        ];
      } else if (qStatus === "inactive" || qStatus === "deactivated") {
        filter.$or = [
          { employeeStatus: { $in: ["Inactive", "INACTIVE"] } },
          { status: { $in: ["INACTIVE", "Inactive"] } },
          { isDeactivated: true },
        ];
      } else if (qStatus !== "all") {
        filter.employeeStatus = req.query.status;
      }
    }

    const visibilityFilters = [];
    if (directoryScope.unrestrictedCompanyIds.length) {
      visibilityFilters.push({
        companyId: { $in: directoryScope.unrestrictedCompanyIds },
      });
    }
    if (directoryScope.teamScopedCompanyIds.length) {
      visibilityFilters.push({
        companyId: { $in: directoryScope.teamScopedCompanyIds },
        _id: { $in: teamLeadEmployeeIds || [] },
      });
    }
    const employeeVisibilityFilter = visibilityFilters.length === 1
      ? visibilityFilters[0]
      : { $or: visibilityFilters };
    const employeeConditions = [
      filter,
      getActiveEmployeeFilter(),
      directoryScope.filter,
      employeeVisibilityFilter,
    ];
    const employeeFilter = await excludeInactiveLinkedUsers({
      $and: employeeConditions,
    });

    const [employees, total] = await Promise.all([
      Employee.find(employeeFilter)
        .select("_id name firstName middleName lastName email employeeID employeeCode user userID userId companyId branchId isTeamLead isDeactivated employeeStatus status profileImage profileImg role designation department departmentId createdAt updatedAt")
        .sort({ createdAt: -1, _id: 1 })
        .skip(pagination.skip)
        .limit(pagination.limit),
      Employee.countDocuments(employeeFilter),
    ]);

    const allLinkedIds = [...new Set(employees.flatMap((employee) => [
      employee.user,
      employee.userID,
      employee.userId,
    ]).map((reference) => String(reference?._id || reference || "")).filter((id) =>
      mongoose.Types.ObjectId.isValid(id)
    ))];
    const linkedUsers = allLinkedIds.length
      ? await User.find({ _id: { $in: allLinkedIds } })
        .select("_id name email role uniqueID designation profileImage profileImg")
        .lean()
      : [];
    const linkedUserById = new Map(linkedUsers.map((user) => [String(user._id), user]));
    const departmentIds = [...new Set(employees
      .map((employee) => employee.departmentId ||
        (mongoose.Types.ObjectId.isValid(employee.department) ? employee.department : null))
      .filter(Boolean).map(String))];
    const departments = departmentIds.length
      ? await Department.find({ _id: { $in: departmentIds } })
        .select("_id departmentName name").lean()
      : [];
    const departmentById = new Map(departments.map((department) =>
      [String(department._id), department.departmentName || department.name || ""]));

    const employeesWithDepartmentName = await Promise.all(
      employees.map(async (employee) => {
        const employeeData = employee.toObject();
        const departmentName = employeeData.departmentId
          ? departmentById.get(String(employeeData.departmentId)) || ""
          : typeof employeeData.department === "object"
            ? employeeData.department.departmentName || employeeData.department.name || ""
            : String(employeeData.department || "");

        const linkedUserIds = [...new Set(
          [employeeData.user, employeeData.userID, employeeData.userId]
            .map((reference) => String(reference?._id || reference || ""))
            .filter((id) => mongoose.Types.ObjectId.isValid(id))
        )];
        const linkedUserMatches = linkedUserIds.map((id) => linkedUserById.get(id)).filter(Boolean);
        const employeeEmail = String(employeeData.email || "").trim().toLowerCase();
        const linkedUser = linkedUserMatches.length === 1
          ? linkedUserMatches[0]
          : linkedUserMatches.find((user) =>
            String(user.email || "").trim().toLowerCase() === employeeEmail
          ) || null;

        const linkedRole = linkedUser?.role
          ? normalizeEmployeeAccessRole(linkedUser.role)
          : null;
        const employeeRole = normalizeEmployeeAccessRole(employeeData.role);
        const isPrivilegedRole = ["admin", "superadmin", "hr"].includes(linkedRole);
        const isTeamLead = !isPrivilegedRole && (
          employeeData.isTeamLead === true
          || linkedRole === "teamlead"
          || employeeRole === "teamlead"
        );
        const finalRole = isTeamLead
          ? "team lead"
          : linkedRole === "superadmin"
          ? "super admin"
          : linkedRole || employeeRole ||
            "employee";

        let finalDesignation = linkedUser?.designation || employeeData.designation || "Employee";
        if (linkedUser?.designation && employee.designation !== linkedUser.designation) {
          Employee.findByIdAndUpdate(employee._id, { designation: linkedUser.designation }).catch(() => {});
        }

        const isDeactivated = Boolean(
          employeeData.isDeactivated ||
          String(employeeData.employeeStatus || "").toLowerCase() === "inactive" ||
          String(employeeData.status || "").toLowerCase() === "inactive"
        );

        const empImg = employeeData.profileImage || employeeData.profileImg || linkedUser?.profileImage || linkedUser?.profileImg || "";
        const includeInactive = req.query?.includeInactive === "true";
        const employeeName =
          employeeData.name ||
          [employeeData.firstName, employeeData.middleName, employeeData.lastName]
            .filter(Boolean)
            .join(" ")
            .trim() ||
          linkedUser?.name ||
          "";

        return {
          _id: employee._id,
          name: employeeName,
          firstName: employeeData.firstName || "",
          middleName: employeeData.middleName || "",
          lastName: employeeData.lastName || "",
          employeeID: employeeData.employeeID || null,
          employeeCode: employeeData.employeeCode || employeeData.employeeID || null,
          userId: linkedUser?._id || null,
          userID: linkedUser?._id || null,
          ...(includeInactive ? { email: employeeData.email || linkedUser?.email || "" } : {}),
          companyId: employeeData.companyId || null,
          branchId: employeeData.branchId || null,
          isTeamLead: employeeData.isTeamLead === true,
          isDeactivated,
          isActive: !isDeactivated,
          employeeStatus: employeeData.employeeStatus || (isDeactivated ? "Inactive" : "Active"),
          status: employeeData.status || (isDeactivated ? "INACTIVE" : "ACTIVE"),
          profileImage: empImg,
          profileImg: empImg,
          profilePhoto: empImg,
          role: finalRole || (employeeData.isTeamLead ? "team lead" : "employee"),
          designation: finalDesignation,
          department: departmentName,
        };
      })
    );

    res.status(200).json({
      success: true,
      employees: employeesWithDepartmentName,
      pagination: paginationMetadata(pagination, total),
    });
  } catch (error) {
    console.error("Get Employee List Error:", error);

    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ================= EMPLOYEE PROFILE =================
exports.getEmployeeProfile =
  async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ success: false, message: "Invalid employee ID" });
      }

      const directoryScope = await resolveEmployeeDirectoryScope(req.user, {
        allowedRoles: ["admin", "hr"],
      });
      if (directoryScope.error) {
        return res.status(directoryScope.error.status).json({
          success: false,
          message: directoryScope.error.message,
        });
      }
      const employee = await Employee.findOne({
        _id: req.params.id,
        ...directoryScope.filter,
      });

      if (
        !employee
      ) {
        return res
          .status(404)
          .json({
            success: false,
            message:
              "Employee not found",
          });
      }

      const departmentName = await resolveDepartmentName(employee.department);

      const documents =
        await EmployeeDocument.findOne(
          {
            employeeID:
              req.params.id,
          }
        );

      const history =
        await EmployeeHistory.find(
          {
            employeeID:
              req.params.id,
          }
        ).sort({
          createdAt: -1,
        });

      const empImg = employee.profileImage || employee.profileImg || "";
      res.status(200).json({
        success: true,
        employee: {
          ...employee.toObject(),
          profileImage: empImg,
          profileImg: empImg,
          profilePhoto: empImg,
          department: departmentName,
        },
        documents,
        history,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message:
          error.message,
      });
    }
  };

// ================= UPDATE EMPLOYEE LIFECYCLE =================
exports.updateEmployeeLifecycle = async (req, res) => {
  try {
    const employeeId = req.params.id;
    let employee = null;

    if (mongoose.Types.ObjectId.isValid(employeeId)) {
      employee = await Employee.findById(employeeId);
    }
    if (!employee) {
      employee = await Employee.findOne({
          employeeID: employeeId,
      }); 
    }

    if (!employee) {
      return res.status(404).json({
        success: false,
        message: "Employee not found",
      });
    }

    let rawAction =
      req.body.action ||
      req.body.currentAction ||
      req.body.lifecycleStage ||
      req.body.stage ||
      req.body.status ||
      "";

    const normalizedAction = String(rawAction).trim().toLowerCase().replace(/[\s_-]+/g, "");

    let currentAction = employee.currentAction || "created";
    let historyAction = "updated";

    if (normalizedAction.includes("probation")) {
      currentAction = "probation";
      historyAction = "probation";
    } else if (normalizedAction.includes("confirm")) {
      currentAction = "confirmation";
      historyAction = "confirmation";
    } else if (normalizedAction.includes("resign")) {
      currentAction = "resignation";
      historyAction = "resignation";
      employee.employeeStatus = "Resigned";
    } else if (normalizedAction.includes("exit") || normalizedAction.includes("terminate")) {
      currentAction = "exit";
      historyAction = "exit";
      employee.employeeStatus = "Terminated";
    } else if (normalizedAction.includes("joining") || normalizedAction.includes("created")) {
      currentAction = "created";
      historyAction = "created";
    } else if (rawAction) {
      currentAction = String(rawAction).trim().toLowerCase();
      historyAction = "updated";
    }

    employee.currentAction = currentAction;

    if (req.body.employeeStatus) {
      employee.employeeStatus = req.body.employeeStatus;
    } else if (
      String(req.body.status || "").trim().toLowerCase() === "inactive"
    ) {
      employee.employeeStatus = "Inactive";
    }

    await employee.save();
    await syncEmployeeActiveStatus(employee);

    const historyMessage =
      req.body.message ||
      req.body.notes ||
      req.body.remark ||
      `Employee moved to ${currentAction}`;

    const history = await EmployeeHistory.create({
      employeeID: employee._id,
      action: historyAction,
      message: historyMessage,
      actionBy: req.user?._id || null,
    });

    await recordAuditEvent({
      req,
      module: "EMPLOYEE",
      action: "UPDATE",
      actionType: "EMPLOYEE_LIFECYCLE_UPDATED",
      entityType: "Employee",
      entityId: employee._id,
      description: `Employee ${employee.employeeID || employee._id} lifecycle updated to ${currentAction}`,
      oldValues: { currentAction: previousAction, employeeStatus: previousEmployeeStatus },
      newValues: { currentAction, employeeStatus: employee.employeeStatus },
      companyId: employee.companyId || req.user?.companyId,
    });

    res.status(200).json({
      success: true,
      message: `Employee lifecycle updated to ${currentAction} successfully`,
      employee,
      data: employee,
      history,
    });
  } catch (error) {
    console.error("Lifecycle Update Error:", error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ================= UPDATE EMPLOYEE =================
exports.updateEmployee = async (req, res) => {
  try {
    const employeeId = req.params.id;
    let employee = null;

    if (mongoose.Types.ObjectId.isValid(employeeId)) {
      employee = await Employee.findById(employeeId);
    }
    if (!employee) {
      employee = await Employee.findOne({
          employeeID: employeeId,
      });
    }

    if (!employee) {
      return res.status(404).json({
        success: false,
        message: "Employee not found",
      });
    }

    const actionType = req.body.action?.trim() || req.body.currentAction?.trim();

    const updateData = {
      ...req.body,
    };

    if (actionType) {
      const norm = actionType.toLowerCase().replace(/[\s_-]+/g, "");
      if (norm.includes("probation")) updateData.currentAction = "probation";
      else if (norm.includes("confirm")) updateData.currentAction = "confirmation";
      else if (norm.includes("resign")) {
        updateData.currentAction = "resignation";
        updateData.employeeStatus = "Resigned";
      } else if (norm.includes("exit") || norm.includes("terminate")) {
        updateData.currentAction = "exit";
        updateData.employeeStatus = "Terminated";
      } else if (norm.includes("joining") || norm.includes("created")) {
        updateData.currentAction = "created";
      } else {
        updateData.currentAction = actionType;
      }
    }

    delete updateData.action;

    // Handle profile image upload to Cloudinary
    const files = req.files || {};
    const uploadedProfileImg =
      files?.profileImage?.[0]?.path ||
      files?.profileImg?.[0]?.path ||
      files?.profilePhoto?.[0]?.path ||
      files?.photo?.[0]?.path ||
      files?.avatar?.[0]?.path ||
      req.file?.path;

    const rawProfileImg =
      uploadedProfileImg ||
      req.body.profileImage ||
      req.body.profileImg ||
      req.body.profilePhoto ||
      req.body.photo ||
      req.body.avatar;

    if (rawProfileImg) {
      const { uploadProfileImage } = require("../services/cloudinary.service");
      const uploadRes = await uploadProfileImage(rawProfileImg, employee.employeeID || employeeId);
      const finalImgUrl = uploadRes.secure_url || String(rawProfileImg).trim();
      updateData.profileImage = finalImgUrl;
      updateData.profileImg = finalImgUrl;
    }

    const updatedEmployee = await Employee.findByIdAndUpdate(
      employee._id,
      updateData,
      { new: true, runValidators: true }
    );
    await syncEmployeeActiveStatus(updatedEmployee);

    const rawUpdateRole = req.body.role ? String(req.body.role).trim().toLowerCase().replace(/[_\s]+/g, "") : "";
    let roleValue = null;

    if (rawUpdateRole === "teamlead" || rawUpdateRole === "teamleader" || req.body.isTeamLead === true) {
      roleValue = "team lead";
    } else if (rawUpdateRole === "intern") {
      roleValue = "intern";
    } else if (rawUpdateRole === "employee") {
      roleValue = "employee";
    } else if (req.body.isTeamLead === false) {
      roleValue = updatedEmployee.role || "employee";
    } else if (updatedEmployee.role) {
      roleValue = updatedEmployee.role;
    }

    if (roleValue || updatedEmployee.designation) {
      await syncEmployeeToUser({
        employee: {
          ...updatedEmployee.toObject(),
          isTeamLead: roleValue === "team lead",
        },
        role: roleValue || updatedEmployee.role || "employee",
        userData: {
          role: roleValue || updatedEmployee.role || "employee",
          name: `${updatedEmployee.firstName} ${updatedEmployee.lastName}`.trim(),
          email: updatedEmployee.email,
          phoneNumber: updatedEmployee.mobile,
          profileImage: updatedEmployee.profileImage || updatedEmployee.profileImg || "",
          profileImg: updatedEmployee.profileImage || updatedEmployee.profileImg || "",
          address: updatedEmployee.currentAddress || updatedEmployee.permanentAddress || "",
          department: updatedEmployee.department,
          designation: updatedEmployee.designation,
          bloodGroup: updatedEmployee.bloodGroup,
        },
      });
    }

    if (updatedEmployee.designation) {
      await User.findOneAndUpdate(
        { $or: [{ _id: updatedEmployee.userID }, { email: updatedEmployee.email }] },
        { designation: updatedEmployee.designation }
      ).catch(() => {});
    }

    let employeeDocument = await EmployeeDocument.findOne({
      employeeID: employee._id,
    });

    if (employeeDocument) {
      employeeDocument.aadharCard =
        files?.aadharCard?.[0]?.path || employeeDocument.aadharCard;
      employeeDocument.panCard =
        files?.panCard?.[0]?.path || employeeDocument.panCard;
      employeeDocument.resume =
        files?.resume?.[0]?.path || employeeDocument.resume;
      employeeDocument.offerLetter =
        files?.offerLetter?.[0]?.path || employeeDocument.offerLetter;
      employeeDocument.joiningLetter =
        files?.joiningLetter?.[0]?.path || employeeDocument.joiningLetter;

      if (files?.certificates?.length) {
        employeeDocument.certificates = files.certificates.map(
          (file) => file.path
        );
      }

      await employeeDocument.save();
    }

    let history = null;
    if (actionType) {
      const act = updatedEmployee.currentAction || "updated";
      history = await EmployeeHistory.create({
        employeeID: employee._id,
        action: ["created", "updated", "deleted", "exit", "probation", "confirmation", "resignation", "joining", "start_probation"].includes(act) ? act : "updated",
        message: req.body.message || req.body.notes || `Employee moved to ${act}`,
        actionBy: req.user?._id || null,
      });
    }

    res.status(200).json({
      success: true,
      message: "Employee updated successfully",
      employee: updatedEmployee,
      data: updatedEmployee,
      documents: employeeDocument,
      history,
    });
  } catch (error) {
    console.error("Update Employee Error:", error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ================= REMOVE EMPLOYEE (DELEGATES TO DEACTIVATE FOR SOFT-DELETION) =================
exports.removeEmployee = async (req, res) => {
  return exports.deactivateEmployee(req, res);
};