const mongoose = require("mongoose");
const Project = require("../models/projectModel");
const Task = require("../models/taskModel");
const Milestone = require("../models/milestoneModel");
const DailyUpdate = require("../models/dailyUpdateModel");
const User = require("../models/User");  
const Employee = require("../models/Employee");
const Team = require("../models/Team");  
const { sanitizeTaskWithAttachments } = require("./taskManagementController");  
const cloudinary = require("../config/cloudinary");
const fs = require("fs");
 
const recalculateMilestoneAndProjectProgress = require("../utils/recalculateMilestoneAndProjectProgress");
const { notifyNewAssignments } = require("../utils/assignmentNotifications");
const { parsePagination, paginationMetadata } = require("../utils/pagination");
const { excludeArchivedEmployeeUsers } = require("../services/employeeArchive.service");
const { getActiveEmployeeFilter } = require("../services/employeeDirectory.service");

const findActiveUserById = async (userId) => User.findOne(await excludeArchivedEmployeeUsers({
  _id: userId,
  isDeleted: { $ne: true },
}));

const normalizeProjectRole = (role) => String(role || "")
  .trim()
  .toLowerCase()
  .replace(/[\s_-]+/g, "");

const isTeamLeadRole = (role) =>
  ["teamlead", "teamleader", "tl"].includes(normalizeProjectRole(role));

const isActiveProjectUser = (user) => Boolean(user
  && !user.isArchived
  && !user.isDeleted
  && !user.isHiddenFromOperations
  && !user.isDeactivated
  && user.isActive !== false
  && !/^(inactive|disabled|terminated|deactivated|blocked|archived|resigned|rejected|pending)$/i
    .test(String(user.status || "")));

const resolveEligibleProjectTeamLead = async (teamLeadId, actor) => {
  const id = teamLeadId?._id || teamLeadId?.id || teamLeadId;
  if (!id || !mongoose.Types.ObjectId.isValid(String(id))) {
    throw Object.assign(new Error("A valid team leader ID is required"), {
      statusCode: 400,
    });
  }

  let employee = await Employee.findOne({
    $and: [{ _id: id }, getActiveEmployeeFilter()],
  });

  let user = await findActiveUserById(id);
  if (!isActiveProjectUser(user)) user = null;
  if (!user && employee) {
    const linkedUserId = employee.userID || employee.userId || employee.user;
    if (linkedUserId) user = await findActiveUserById(linkedUserId);
  }
  if (!isActiveProjectUser(user)) user = null;
  if (!employee && user) {
    employee = await Employee.findOne({
      $or: [
        { userID: user._id },
        { userId: user._id },
        { user: user._id },
      ],
      $and: [getActiveEmployeeFilter()],
    });
  }
  if (!user && !employee) {
    throw Object.assign(new Error("Team leader was not found or is inactive"), {
      statusCode: 404,
    });
  }

  const userRole = user?.role;
  if (["admin", "administrator", "superadmin", "super administrator"]
    .includes(normalizeProjectRole(userRole))) {
    throw Object.assign(new Error("Admin users cannot be assigned as Team Lead"), {
      statusCode: 400,
    });
  }
  const employeeRole = employee?.role || employee?.designation;
  const targetCompanyId = employee?.companyId || user?.companyId;
  const companyAccessRole = user?.companyAccess?.find((access) =>
    access?.isActive !== false
    && targetCompanyId
    && String(access.companyId) === String(targetCompanyId)
  )?.role;
  const isEligible = isTeamLeadRole(userRole)
    || isTeamLeadRole(companyAccessRole)
    || isTeamLeadRole(employeeRole)
    || employee?.isTeamLead === true;
  if (!isEligible) {
    throw Object.assign(new Error("Selected employee is not an eligible team leader"), {
      statusCode: 400,
    });
  }

  const actorCompanyIds = [
    actor?.companyId,
    ...(Array.isArray(actor?.companyAccess)
      ? actor.companyAccess
        .filter((access) => access?.isActive !== false)
        .map((access) => access.companyId)
      : []),
  ].filter(Boolean).map(String);
  if (actorCompanyIds.length && targetCompanyId
      && !actorCompanyIds.includes(String(targetCompanyId))) {
    throw Object.assign(new Error("Team leader is outside your company"), {
      statusCode: 403,
    });
  }

  return {
    teamLeadUser: user?._id || null,
    teamLeadEmployee: employee?._id || null,
  };
};

// ======================================================
// HELPER FUNCTIONS FOR TEAM & PROGRESS MANAGEMENT
// ======================================================

/** 
 * Get team lead from project with clear priority order & full resolution
 */
const getProjectTeamLead = async (projectId) => {
  const project = await Project.findById(projectId);
  if (!project) return { teamLeadUser: null, teamLeadEmployee: null };

  const teamLeadUser = await resolveProjectTeamLeadUser(project);
  const teamLeadEmployee = await resolveProjectTeamLeadEmployee(project);

  return { teamLeadUser, teamLeadEmployee };
};

/**
 * Check if a user is a team lead for a specific project
 */
const isUserTeamLeadForProject = async (userId, projectId) => {
  const project = await Project.findById(projectId);
  if (!project) return false;
  
  const teamLeadUser = await resolveProjectTeamLeadUser(project);
  return teamLeadUser && teamLeadUser.toString() === userId.toString();
};

/**
 * Get all team members (including team lead) for a project
 */
const getAllProjectTeamMembers = async (projectId) => { 
  const project = await Project.findById(projectId)
    .populate({ path: 'teamLeadUser', select: 'name email profileImage profileImg', match: { isDeleted: { $ne: true } } })
    .populate('teamLeadEmployee', 'firstName lastName email profileImage profileImg')
    .populate('employees', 'name firstName middleName lastName email employeeID userID profileImage profileImg')
    .populate({ path: 'interns', select: 'name email profileImage profileImg', match: { isDeleted: { $ne: true } } });
  
  if (!project) return { teamLead: null, employees: [], interns: [] };
  
  return {
    teamLead: {
      user: project.teamLeadUser,
      employee: project.teamLeadEmployee
    },
    employees: project.employees || [],
    interns: project.interns || []
  };
};

// Helper: Automatically Fetch Team Members from Team Collection based on Team Lead
const fetchTeamMembersByTeamLead = async ({ teamLead, teamLeadUser, teamLeadEmployee }) => {
  const query = [];
  if (teamLead) query.push({ _id: teamLead });
  if (teamLeadUser) query.push({ teamLeadUser });
  if (teamLeadEmployee) query.push({ teamLeadEmployee });

  if (query.length === 0) {
    return { employees: [], interns: [], teamLeadUser: null, teamLeadEmployee: null };
  }

  const team = await Team.findOne({ $or: query });
  if (team) {
    return {
      employees: team.employees || [],
      interns: team.interns || [],
      teamLeadUser: team.teamLeadUser || null,
      teamLeadEmployee: team.teamLeadEmployee || null,
    };
  }

  return { employees: [], interns: [], teamLeadUser: null, teamLeadEmployee: null };
};

// Helper: Resolve Team Lead User ID with multi-level lookup & fallback
const resolveProjectTeamLeadUser = async (project = null, assignedEmployee = null, assignedIntern = null) => {
  // 1. Direct project check
  if (project?.teamLeadUser) {
    return project.teamLeadUser._id || project.teamLeadUser;
  }

  if (project?.teamLeadEmployee) {
    const empId = project.teamLeadEmployee._id || project.teamLeadEmployee;
    const employee = await Employee.findById(empId).select("userID");
    if (employee?.userID) {
      return employee.userID;
    }
  }

  if (project?.teamLead) {
    const teamId = project.teamLead._id || project.teamLead;
    const team = await Team.findById(teamId).select("teamLeadUser teamLeadEmployee");
    if (team?.teamLeadUser) {
      return team.teamLeadUser._id || team.teamLeadUser;
    }
    if (team?.teamLeadEmployee) {
      const employee = await Employee.findById(team.teamLeadEmployee).select("userID");
      if (employee?.userID) {
        return employee.userID;
      }
    }
  }

  // 2. Check Team collection matching assigned employee / intern / project employees / project interns
  const empIds = [];
  if (assignedEmployee) empIds.push(assignedEmployee._id || assignedEmployee);
  if (project?.employees?.length) {
    project.employees.forEach((e) => empIds.push(e._id || e));
  }

  const intIds = [];
  if (assignedIntern) intIds.push(assignedIntern._id || assignedIntern);
  if (project?.interns?.length) {
    project.interns.forEach((i) => intIds.push(i._id || i));
  }

  if (empIds.length > 0 || intIds.length > 0) {
    const teamQuery = [];
    if (empIds.length > 0) teamQuery.push({ employees: { $in: empIds } });
    if (intIds.length > 0) teamQuery.push({ interns: { $in: intIds } });

    const team = await Team.findOne({ $or: teamQuery });
    if (team) {
      if (team.teamLeadUser) return team.teamLeadUser._id || team.teamLeadUser;
      if (team.teamLeadEmployee) {
        const employee = await Employee.findById(team.teamLeadEmployee).select("userID");
        if (employee?.userID) return employee.userID;
      }
    }
  }

  // 3. Check if any employee in candidates is marked as isTeamLead
  if (empIds.length > 0) {
    const leadEmp = await Employee.findOne({ _id: { $in: empIds }, isTeamLead: true }).select("userID");
    if (leadEmp?.userID) return leadEmp.userID;
  }

  // 4. Check if any user in candidates has team lead role
  if (intIds.length > 0) {
    const leadUser = await User.findOne(await excludeArchivedEmployeeUsers({ _id: { $in: intIds }, role: { $regex: /team\s*lead/i }, isDeleted: { $ne: true } })).select("_id");
    if (leadUser?._id) return leadUser._id;
  }

  // 5. Fallback: Any Team in DB with a team lead
  const globalTeam = await Team.findOne({
    $or: [
      { teamLeadUser: { $ne: null } },
      { teamLeadEmployee: { $ne: null } }
    ]
  });

  if (globalTeam) {
    if (globalTeam.teamLeadUser) return globalTeam.teamLeadUser._id || globalTeam.teamLeadUser;
    if (globalTeam.teamLeadEmployee) {
      const employee = await Employee.findById(globalTeam.teamLeadEmployee).select("userID");
      if (employee?.userID) return employee.userID;
    }
  }

  // 6. Fallback: Any Employee marked as isTeamLead
  const anyLeadEmp = await Employee.findOne({ isTeamLead: true }).select("userID");
  if (anyLeadEmp?.userID) return anyLeadEmp.userID;

  // 7. Fallback: Any User with role team lead
  const anyLeadUser = await User.findOne(await excludeArchivedEmployeeUsers({ role: { $regex: /team\s*lead/i }, isDeleted: { $ne: true } })).select("_id");
  if (anyLeadUser?._id) return anyLeadUser._id;

  return null;
};

// Helper: Resolve Team Lead Employee ID with multi-level lookup & fallback
const resolveProjectTeamLeadEmployee = async (project = null, assignedEmployee = null, assignedIntern = null) => {
  // 1. Direct project check
  if (project?.teamLeadEmployee) {
    return project.teamLeadEmployee._id || project.teamLeadEmployee;
  }

  if (project?.teamLeadUser) {
    const userId = project.teamLeadUser._id || project.teamLeadUser;
    const employee = await Employee.findOne({ userID: userId }).select("_id");
    if (employee?._id) {
      return employee._id;
    }
  }

  if (project?.teamLead) {
    const teamId = project.teamLead._id || project.teamLead;
    const team = await Team.findById(teamId).select("teamLeadEmployee teamLeadUser");
    if (team?.teamLeadEmployee) {
      return team.teamLeadEmployee._id || team.teamLeadEmployee;
    }
    if (team?.teamLeadUser) {
      const employee = await Employee.findOne({ userID: team.teamLeadUser }).select("_id");
      if (employee?._id) {
        return employee._id;
      }
    }
  }

  // 2. Check Team collection matching assigned employee / intern / project employees / project interns
  const empIds = [];
  if (assignedEmployee) empIds.push(assignedEmployee._id || assignedEmployee);
  if (project?.employees?.length) {
    project.employees.forEach((e) => empIds.push(e._id || e));
  }

  const intIds = [];
  if (assignedIntern) intIds.push(assignedIntern._id || assignedIntern);
  if (project?.interns?.length) {
    project.interns.forEach((i) => intIds.push(i._id || i));
  }

  if (empIds.length > 0 || intIds.length > 0) {
    const teamQuery = [];
    if (empIds.length > 0) teamQuery.push({ employees: { $in: empIds } });
    if (intIds.length > 0) teamQuery.push({ interns: { $in: intIds } });

    const team = await Team.findOne({ $or: teamQuery });
    if (team) {
      if (team.teamLeadEmployee) return team.teamLeadEmployee._id || team.teamLeadEmployee;
      if (team.teamLeadUser) {
        const employee = await Employee.findOne({ userID: team.teamLeadUser }).select("_id");
        if (employee?._id) return employee._id;
      }
    }
  }

  // 3. Check if any employee in candidates is marked as isTeamLead
  if (empIds.length > 0) {
    const leadEmp = await Employee.findOne({ _id: { $in: empIds }, isTeamLead: true }).select("_id");
    if (leadEmp?._id) return leadEmp._id;
  }

  // 4. Check if any user in candidates has team lead role
  if (intIds.length > 0) {
    const leadUser = await User.findOne(await excludeArchivedEmployeeUsers({ _id: { $in: intIds }, role: { $regex: /team\s*lead/i }, isDeleted: { $ne: true } })).select("_id");
    if (leadUser?._id) {
      const linkedEmp = await Employee.findOne({ userID: leadUser._id }).select("_id");
      if (linkedEmp?._id) return linkedEmp._id;
    }
  }

  // 5. Fallback: Any Team in DB with a team lead
  const globalTeam = await Team.findOne({
    $or: [
      { teamLeadEmployee: { $ne: null } },
      { teamLeadUser: { $ne: null } }
    ]
  });

  if (globalTeam) {
    if (globalTeam.teamLeadEmployee) return globalTeam.teamLeadEmployee._id || globalTeam.teamLeadEmployee;
    if (globalTeam.teamLeadUser) {
      const employee = await Employee.findOne({ userID: globalTeam.teamLeadUser }).select("_id");
      if (employee?._id) return employee._id;
    }
  }

  // 6. Fallback: Any Employee marked as isTeamLead
  const anyLeadEmp = await Employee.findOne({ isTeamLead: true }).select("_id");
  if (anyLeadEmp?._id) return anyLeadEmp._id;

  // 7. Fallback: Any User with role team lead
  const anyLeadUser = await User.findOne(await excludeArchivedEmployeeUsers({ role: { $regex: /team\s*lead/i }, isDeleted: { $ne: true } })).select("_id");
  if (anyLeadUser?._id) {
    const linkedEmp = await Employee.findOne({ userID: anyLeadUser._id }).select("_id");
    if (linkedEmp?._id) return linkedEmp._id;
  }

  return null;
};

const resolveAssignedUserId = async ({ assignedEmployee, assignedIntern }) => {
  if (assignedEmployee) {
    const empId = assignedEmployee._id || assignedEmployee;
    const employee = await Employee.findById(empId).select("userID");
    if (employee?.userID) {
      return employee.userID;
    }
  }

  if (assignedIntern) {
    return assignedIntern._id || assignedIntern;
  }
 
  return null;
};

// Helper: Build Task Assignment Objects
const buildProjectAssignmentTasks = ({
  projectId,
  projectName,
  employees = [],
  interns = [],
  assignedBy = null,
  assignedTeamLead = null,
  assignedTeamLeadEmployee = null,
  employeeUserMap = {},
  internUserMap = {},
}) => {
  if (!projectId) {
    return [];
  }

  const tasks = [];
  const seen = new Set();

  const addTask = ({ employeeId, internId, assignedUserId, role, label }) => {
    const validUserId = assignedUserId || assignedTeamLead || assignedBy || null;
    if (!validUserId && !employeeId && !internId) {
      return;
    }

    const uniqueKey = `${String(projectId)}:${String(employeeId || internId || assignedUserId || "unknown")}:${role}:${label}`;
    if (seen.has(uniqueKey)) {
      return;
    }

    seen.add(uniqueKey);

    const taskData = {
      projectId,
      milestoneId: null,
      taskTitle: `${projectName || "Project"} - ${label}`,
      taskDescription: `Project assignment for ${projectName || "Project"}.`,
      assignedBy: assignedBy || assignedTeamLead || assignedUserId || null,
      assignedTeamLeadUser: assignedTeamLead || null,
      assignedTeamLeadEmployee: assignedTeamLeadEmployee || null,
      dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      estimatedHours: 0,
      priority: "medium",
      status: "pending",
      progress: 0,
      taskDependencies: [],
      subTasks: [],
      checklist: [],
      comments: [],
      attachments: [],
    };

    if (role === "employee") {
      taskData.assignedEmployee = employeeId || null;
      taskData.assignedIntern = null;
    } else if (role === "intern") {
      taskData.assignedIntern = internId || null;
      taskData.assignedEmployee = null;
    }

    tasks.push(taskData);
  };

  employees.forEach((employeeId, index) => {
    const userId = employeeUserMap[String(employeeId)] || employeeUserMap[employeeId];
    if (!employeeId) {
      return;
    }
    const employeeLabel = `Employee ${index + 1}`;
    addTask({ employeeId, assignedUserId: userId, role: "employee", label: employeeLabel });
  });

  interns.forEach((internId, index) => {
    const userId = internUserMap[String(internId)] || internUserMap[internId] || internId;
    const internLabel = `Intern ${index + 1}`;
    addTask({ internId, assignedUserId: userId, role: "intern", label: internLabel });
  });

  return tasks;
};

// Explicit task creation only: project/member assignment should never create tasks automatically.
const autoCreateProjectTasks = async () => {
  return [];
};

module.exports.buildProjectAssignmentTasks = buildProjectAssignmentTasks;
module.exports.autoCreateProjectTasks = autoCreateProjectTasks;
module.exports.recalculateMilestoneAndProjectProgress = recalculateMilestoneAndProjectProgress;

// ======================================================
// PROJECT CONTROLLER
// ======================================================

// Create Project: Auto Fetches Team Members (Employee + Intern) from Team Collection if Team Lead is selected
exports.createProject = async (req, res) => {
  try {
    let rawFiles = [];
    if (req.files) {
      if (Array.isArray(req.files)) {
        rawFiles = req.files;
      } else if (typeof req.files === "object") {
        rawFiles = Object.values(req.files).flat();
      }
    } else if (req.file) {
      rawFiles = [req.file];
    }

    const uploadedFiles = rawFiles.map((file) => ({
      fileName: file.originalname || "attachment",
      fileUrl: file.path || file.secure_url || file.url || "",
    }));

    const parseArrayField = (field) => {
      if (!field) return [];
      if (Array.isArray(field)) return field;
      if (typeof field === "string") {
        try {
          const parsed = JSON.parse(field);
          if (Array.isArray(parsed)) return parsed;
          return [parsed];
        } catch (e) {
          if (field.includes(",")) {
            return field.split(",").map((s) => s.trim()).filter(Boolean);
          }
          return [field.trim()];
        }
      }
      return [field];
    };

    let { teamLead, teamLeadUser, teamLeadEmployee } = req.body;
    let employees = req.body.employees !== undefined ? parseArrayField(req.body.employees) : undefined;
    let interns = req.body.interns !== undefined ? parseArrayField(req.body.interns) : undefined;

    // Resolve teamLeadUser / teamLeadEmployee if teamLead provided
    if (teamLead || teamLeadUser || teamLeadEmployee) {
      const teamData = await fetchTeamMembersByTeamLead({ teamLead, teamLeadUser, teamLeadEmployee });
      if (!teamLeadUser && teamData.teamLeadUser) teamLeadUser = teamData.teamLeadUser;
      if (!teamLeadEmployee && teamData.teamLeadEmployee) teamLeadEmployee = teamData.teamLeadEmployee;

      if (employees === undefined) {
        employees = teamData.employees || [];
      }
      if (interns === undefined) {
        interns = teamData.interns || [];
      }
    }

    const leadReferences = [teamLeadUser, teamLeadEmployee, teamLead]
      .filter(Boolean);
    if (leadReferences.length) {
      let resolvedLead = null;
      for (const leadReference of leadReferences) {
        const nextLead = await resolveEligibleProjectTeamLead(leadReference, req.user);
        if (
          resolvedLead &&
          ((resolvedLead.teamLeadUser && nextLead.teamLeadUser
              && String(resolvedLead.teamLeadUser) !== String(nextLead.teamLeadUser))
            || (resolvedLead.teamLeadEmployee && nextLead.teamLeadEmployee
              && String(resolvedLead.teamLeadEmployee) !== String(nextLead.teamLeadEmployee)))
        ) {
          throw Object.assign(new Error("Conflicting team leader references"), {
            statusCode: 400,
          });
        }
        resolvedLead = {
          teamLeadUser: nextLead.teamLeadUser || resolvedLead?.teamLeadUser || null,
          teamLeadEmployee: nextLead.teamLeadEmployee || resolvedLead?.teamLeadEmployee || null,
        };
      }
      teamLeadUser = resolvedLead.teamLeadUser;
      teamLeadEmployee = resolvedLead.teamLeadEmployee;
      teamLead = resolvedLead.teamLeadUser;
    }

    if (employees === undefined) employees = [];
    if (interns === undefined) interns = [];

    const priority = req.body.priority ? String(req.body.priority).toLowerCase() : "medium";
    const status = req.body.status ? String(req.body.status).toLowerCase().replace(/\s+/g, "_") : "pending";

    const project = await Project.create({
      ...req.body,
      priority,
      status,
      teamLeadUser: teamLeadUser || null,
      teamLeadEmployee: teamLeadEmployee || null,
      employees,
      interns,
      files: uploadedFiles,
    });

    const projectName = project.projectName || "";
    await notifyNewAssignments({ after: employees.map((id) => ({ id, kind: "employee" })), action: "PROJECT_EMPLOYEE_ASSIGNED", entityType: "Project", recordId: project._id, recordName: projectName });
    await notifyNewAssignments({ after: interns.map((id) => ({ id, kind: "user" })), action: "PROJECT_INTERN_ASSIGNED", entityType: "Project", recordId: project._id, recordName: projectName });
    await notifyNewAssignments({
      after: [
        ...(teamLeadUser ? [{ id: teamLeadUser, kind: "user" }] : []),
        ...(teamLeadEmployee ? [{ id: teamLeadEmployee, kind: "employee" }] : []),
      ],
      action: "PROJECT_TEAM_LEAD_ASSIGNED", entityType: "Project", recordId: project._id, recordName: projectName,
    });

    const populatedProject = await Project.findById(project._id)
      .populate({ path: "teamLeadUser", select: "name email profileImage profileImg", match: { isDeleted: { $ne: true } } })
      .populate("teamLeadEmployee", "firstName lastName email profileImage profileImg")
      .populate("employees", "name firstName middleName lastName email employeeID userID profileImage profileImg")
      .populate({ path: "interns", select: "name email profileImage profileImg", match: { isDeleted: { $ne: true } } });

    res.status(201).json({
      success: true,
      data: populatedProject || project,
    });
  } catch (error) {
    console.log(error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message,
    });
  }
};

// Get All Projects
// Get All Projects - Updated to properly fetch team lead names
exports.getAllProjects = async (req, res) => {
  try {
    const projects = await Project.find()
      .populate({ path: "teamLeadUser", select: "name email employeeID profileImage profileImg", match: { isDeleted: { $ne: true } } })
      .populate("teamLeadEmployee", "name email employeeID profileImage profileImg")
      .populate("employees", "name firstName middleName lastName email employeeID userID profileImage profileImg")
      .populate({ path: "interns", select: "name email profileImage profileImg", match: { isDeleted: { $ne: true } } });

    // Process each project to resolve team lead name if not directly populated
    const processedProjects = await Promise.all(projects.map(async (project) => {
      const employeeIds = project.populated("employees") || [];
      const employeeRecords = project.employees || [];
      const legacyEmployeeIds = employeeIds.filter((id, index) => !employeeRecords[index]);
      const legacyUsers = legacyEmployeeIds.length > 0
        ? await User.find(await excludeArchivedEmployeeUsers({ _id: { $in: legacyEmployeeIds }, isDeleted: { $ne: true } })).select("name email")
        : [];
      const legacyUsersById = new Map(legacyUsers.map((user) => [String(user._id), user]));
      const projectObj = project.toObject();
      projectObj.employees = employeeIds.map((id, index) =>
        employeeRecords[index] || legacyUsersById.get(String(id)) || null
      );
      
      // If teamLeadUser is null but teamLeadEmployee is set, resolve user from employee
      if (!projectObj.teamLeadUser && projectObj.teamLeadEmployee) {
        const empId = projectObj.teamLeadEmployee._id || projectObj.teamLeadEmployee;
        const employee = await Employee.findById(empId).select("userID firstName lastName");
        if (employee && employee.userID) {
          const user = await findActiveUserById(employee.userID);
          if (user) {
            projectObj.teamLeadUser = user;
          }
        }
      }

      // If no TL stored in DB, try to resolve from employees with isTeamLead flag (legacy fallback only)
      if (!projectObj.teamLeadUser && !projectObj.teamLeadEmployee) {
        if (projectObj.employees && projectObj.employees.length > 0) {
          for (const emp of projectObj.employees) {
            if (!emp) continue;
            const employee = await Employee.findById(emp._id || emp).select("userID isTeamLead firstName lastName email");
            if (employee && employee.isTeamLead) {
              projectObj.teamLeadEmployee = employee;
              if (employee.userID) {
                const user = await findActiveUserById(employee.userID);
                if (user) projectObj.teamLeadUser = user;
              }
              break;
            }
          }
        }
      }

      // If teamLeadUser is populated but we want to ensure the name is there
      if (projectObj.teamLeadUser && typeof projectObj.teamLeadUser === 'object') {
        // Already populated
      }

      return projectObj;
    }));

    res.status(200).json({
      success: true,
      data: processedProjects,
    });
  } catch (error) {
    console.error("Get All Projects Error:", error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getEmployeeProjects = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Not authenticated",
      });
    }

    const pagination = parsePagination(req.query);
    if (pagination.error) {
      return res.status(400).json({ success: false, message: pagination.error });
    }

    const identityIds = [String(userId)];
    const linkedEmployee = await Employee.findOne({
      $or: [{ userID: userId }, { userId }],
    }).select("_id");
    if (linkedEmployee?._id) identityIds.push(String(linkedEmployee._id));

    const identityObjectIds = identityIds
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    const filter = {
      $or: [
        { employees: { $in: identityObjectIds } },
        { teamLeadUser: userId },
        { teamLeadEmployee: { $in: identityObjectIds } },
        { interns: userId },
      ],
    };

    const [projects, total] = await Promise.all([
      Project.find(filter)
        .populate({ path: "teamLeadUser", select: "name email employeeID profileImage profileImg", match: { isDeleted: { $ne: true } } })
        .populate("teamLeadEmployee", "name firstName lastName email employeeID profileImage profileImg")
        .populate("employees", "name firstName middleName lastName employeeID userID profileImage profileImg")
        .populate({ path: "interns", select: "name email profileImage profileImg", match: { isDeleted: { $ne: true } } })
        .sort({ createdAt: -1 })
        .skip(pagination.skip)
        .limit(pagination.limit),
      Project.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      count: total,
      data: projects,
      pagination: paginationMetadata(pagination, total),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Get Single Project
exports.getSingleProject = async (req, res) => {
  try {
    const project = await Project.findById(req.params.id)
      .populate({ path: "teamLeadUser", select: "name email profileImage profileImg", match: { isDeleted: { $ne: true } } })
      .populate("teamLeadEmployee", "firstName lastName email profileImage profileImg")
      .populate("employees", "name firstName middleName lastName email employeeID userID profileImage profileImg")
      .populate({ path: "interns", select: "name email profileImage profileImg", match: { isDeleted: { $ne: true } } });

    if (!project) {
      return res.status(404).json({
        success: false,
        message: "Project not found",
      });
    }

    res.status(200).json({
      success: true,
      data: project,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Automatically Fetch Project Members (Team Lead + Employees + Interns) for Task Assignment
exports.getProjectMembers = async (req, res) => {
  try {
    const { projectId } = req.params;
    const project = await Project.findById(projectId)
      .populate({ path: "teamLeadUser", select: "name email role profileImage profileImg", match: { isDeleted: { $ne: true } } })
      .populate("teamLeadEmployee", "firstName lastName email employeeID profileImage profileImg")
      .populate("employees", "name firstName middleName lastName email employeeID userID profileImage profileImg")
      .populate({ path: "interns", select: "name email role profileImage profileImg", match: { isDeleted: { $ne: true } } });

    if (!project) {
      return res.status(404).json({
        success: false,
        message: "Project not found",
      });
    }

    res.status(200).json({
      success: true,
      data: {
        teamLeadUser: project.teamLeadUser,
        teamLeadEmployee: project.teamLeadEmployee,
        employees: project.employees,
        interns: project.interns,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Assign Team Lead & Auto Fetch Team Members
exports.assignTeamLead = async (req, res) => {
  try {
    const { teamLeadId } = req.body;
    const previousProject = await Project.findById(req.params.id);
    if (!previousProject) {
      return res.status(404).json({
        success: false,
        message: "Project not found",
      });
    }

    let resolvedTeamLeadUser = null;
    let resolvedTeamLeadEmployee = null;
    if (teamLeadId) {
      const resolvedLead = await resolveEligibleProjectTeamLead(teamLeadId, req.user);
      resolvedTeamLeadUser = resolvedLead.teamLeadUser;
      resolvedTeamLeadEmployee = resolvedLead.teamLeadEmployee;
    }

    // Also check if Team collection has members for this Team Lead
    const teamData = await fetchTeamMembersByTeamLead({
      teamLead: teamLeadId,
      teamLeadUser: resolvedTeamLeadUser,
      teamLeadEmployee: resolvedTeamLeadEmployee,
    });

    const updateFields = {
      teamLeadUser: resolvedTeamLeadUser || null,
      teamLeadEmployee: resolvedTeamLeadEmployee || null,
    };

    if (teamData.employees.length > 0 || teamData.interns.length > 0) {
      const currentProject = await Project.findById(req.params.id);
      if (currentProject) {
        if (!currentProject.employees || currentProject.employees.length === 0) {
          updateFields.employees = teamData.employees;
        }
        if (!currentProject.interns || currentProject.interns.length === 0) {
          updateFields.interns = teamData.interns;
        }
      }
    }

    const project = await Project.findByIdAndUpdate(
      req.params.id,
      updateFields,
      { new: true }
    )
      .populate({ path: "teamLeadUser", select: "name email role profileImage profileImg", match: { isDeleted: { $ne: true } } })
      .populate("teamLeadEmployee", "firstName lastName email employeeID profileImage profileImg")
      .populate("employees", "name firstName middleName lastName email employeeID userID profileImage profileImg")
      .populate({ path: "interns", select: "name email role profileImage profileImg", match: { isDeleted: { $ne: true } } });

    if (project) {
      await notifyNewAssignments({
        before: (previousProject?.employees || []).map((id) => ({ id, kind: "employee" })),
        after: (project.employees || []).map((id) => ({ id, kind: "employee" })),
        action: "PROJECT_EMPLOYEE_ASSIGNED", entityType: "Project", recordId: project._id, recordName: project.projectName,
      });
      await notifyNewAssignments({
        before: (previousProject?.interns || []).map((id) => ({ id, kind: "user" })),
        after: (project.interns || []).map((id) => ({ id, kind: "user" })),
        action: "PROJECT_INTERN_ASSIGNED", entityType: "Project", recordId: project._id, recordName: project.projectName,
      });
      await notifyNewAssignments({
        before: [
          ...(previousProject?.teamLeadUser ? [{ id: previousProject.teamLeadUser, kind: "user" }] : []),
          ...(previousProject?.teamLeadEmployee ? [{ id: previousProject.teamLeadEmployee, kind: "employee" }] : []),
        ],
        after: [
          ...(project.teamLeadUser ? [{ id: project.teamLeadUser, kind: "user" }] : []),
          ...(project.teamLeadEmployee ? [{ id: project.teamLeadEmployee, kind: "employee" }] : []),
        ],
        action: "PROJECT_TEAM_LEAD_ASSIGNED", entityType: "Project", recordId: project._id, recordName: project.projectName,
      });
    }
    res.status(200).json({ success: true, data: project });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

// Assign Employees
exports.assignEmployees = async (req, res) => {
  try {
    const { employeeIds } = req.body;
    const previousProject = await Project.findById(req.params.id);

    if (!Array.isArray(employeeIds)) {
      return res.status(400).json({
        success: false,
        message: "employeeIds must be an array",
      });
    }

    const project = await Project.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          employees: employeeIds,
        },
      },
      {
        new: true,
        runValidators: true,
      }
    )
      .populate("employees", "name firstName middleName lastName email employeeID userID profileImage profileImg")
      .populate({ path: "interns", select: "name email profileImage profileImg", match: { isDeleted: { $ne: true } } })
      .populate({ path: "teamLeadUser", select: "name email profileImage profileImg", match: { isDeleted: { $ne: true } } })
      .populate("teamLeadEmployee", "firstName lastName name email profileImage profileImg");

    if (!project) {
      return res.status(404).json({
        success: false,
        message: "Project not found",
      });
    }

    await notifyNewAssignments({
      before: (previousProject?.employees || []).map((id) => ({ id, kind: "employee" })),
      after: project.employees.map((id) => ({ id, kind: "employee" })),
      action: "PROJECT_EMPLOYEE_ASSIGNED", entityType: "Project", recordId: project._id, recordName: project.projectName,
    });
    return res.status(200).json({ success: true, data: project });
  } catch (error) {
    console.error("assignEmployees error:", error);

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Assign Interns
exports.assignInterns = async (req, res) => {
  try {
    const { internIds } = req.body;
    const previousProject = await Project.findById(req.params.id);

    // Empty array is allowed because user may remove all interns
    if (!Array.isArray(internIds)) {
      return res.status(400).json({
        success: false,
        message: "internIds must be an array",
      });
    }

    const project = await Project.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          interns: internIds,
        },
      },
      {
        new: true,
        runValidators: true,
      }
    )
      .populate("employees", "name firstName middleName lastName email employeeID userID profileImage profileImg")
      .populate({ path: "interns", select: "name email profileImage profileImg", match: { isDeleted: { $ne: true } } })
      .populate({ path: "teamLeadUser", select: "name email profileImage profileImg", match: { isDeleted: { $ne: true } } })
      .populate("teamLeadEmployee", "firstName lastName name email profileImage profileImg");

    if (!project) {
      return res.status(404).json({
        success: false,
        message: "Project not found",
      });
    }

    await notifyNewAssignments({
      before: (previousProject?.interns || []).map((id) => ({ id, kind: "user" })),
      after: project.interns.map((id) => ({ id, kind: "user" })),
      action: "PROJECT_INTERN_ASSIGNED", entityType: "Project", recordId: project._id, recordName: project.projectName,
    });
    return res.status(200).json({ success: true, data: project });
  } catch (error) {
    console.error("assignInterns error:", error);

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Update Project Status
exports.updateProject = async (req, res) => {
  try {
    const { id } = req.params;

    const {
      projectName,
      projectDescription,
      clientName,
      clientEmail,
      projectBudget,
      startDate,
      endDate,
      priority,
      progress,
      status,
      teamLeadUser,
      teamLeadEmployee,
      employees,
      interns,
      files,
    } = req.body;

    const updateData = {
      projectName,
      projectDescription,
      clientName,
      clientEmail,
      projectBudget,
      startDate: startDate || null,
      endDate: endDate || null,
      priority,
      progress,
      status,
    };

    // Only update teamLeadUser if explicitly sent in request body
    if ("teamLeadUser" in req.body) {
      updateData.teamLeadUser = teamLeadUser || null;
    }

    // Only update teamLeadEmployee if explicitly sent in request body
    if ("teamLeadEmployee" in req.body) {
      updateData.teamLeadEmployee = teamLeadEmployee || null;
    }

    // Only update employees if explicitly sent in request body
    if ("employees" in req.body) {
      updateData.employees = Array.isArray(employees) ? employees : [];
    }

    // Only update interns if explicitly sent in request body
    if ("interns" in req.body) {
      updateData.interns = Array.isArray(interns) ? interns : [];
    }

    // Files only update if frontend sends them
    if (Array.isArray(files)) {
      updateData.files = files;
    }

    // Remove undefined values (for basic fields like projectName, priority etc.)
    Object.keys(updateData).forEach((key) => {
      if (updateData[key] === undefined) {
        delete updateData[key];
      }
    });

    const project = await Project.findByIdAndUpdate(
      id,
      { $set: updateData },
      {
        new: true,
        runValidators: true,
      }
    )
      .populate({ path: "teamLeadUser", select: "name email profileImage profileImg", match: { isDeleted: { $ne: true } } })
      .populate("teamLeadEmployee", "firstName lastName email employeeID profileImage profileImg")
      .populate("employees", "name firstName middleName lastName email employeeID userID profileImage profileImg")
      .populate({ path: "interns", select: "name email profileImage profileImg", match: { isDeleted: { $ne: true } } });

    if (!project) {
      return res.status(404).json({
        success: false,
        message: "Project not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Project updated successfully",
      data: project,
    });
  } catch (error) {
    console.error("Update Project Error:", error);

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Delete Project
exports.deleteProject = async (req, res) => {
  try {
    const { id } = req.params;

    const project = await Project.findById(id);

    if (!project) {
      return res.status(404).json({
        success: false,
        message: "Project not found",
      });
    }

    const milestones = await Milestone.find({ projectId: id }).select("_id");
    const milestoneIds = milestones.map((milestone) => milestone._id);

    const tasks = await Task.find({
      $or: [{ projectId: id }, { milestoneId: { $in: milestoneIds } }],
    }).select("_id");

    const taskIds = tasks.map((task) => task._id);

    if (taskIds.length > 0) {
      await DailyUpdate.deleteMany({
        taskId: { $in: taskIds },
      });
    }

    await Task.deleteMany({
      $or: [{ projectId: id }, { milestoneId: { $in: milestoneIds } }],
    });

    await Milestone.deleteMany({
      projectId: id,
    });

    await Project.findByIdAndDelete(id);

    return res.status(200).json({
      success: true,
      message: "Project and all related data deleted successfully",
    });
  } catch (error) {
    console.log(error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ======================================================
// TASK CONTROLLER
// ======================================================

const normalizeTaskAttachmentUrl = (url) => {
  if (typeof url !== "string") return "";
  const normalized = url.trim().replace(/^http:\/\/res\.cloudinary\.com\//i, "https://res.cloudinary.com/");
  return /^https:\/\/res\.cloudinary\.com\//i.test(normalized) ? normalized : "";
};

const uploadTaskAttachmentPayload = async (att) => {
  if (typeof att === "string") {
    const cloudinaryUrl = normalizeTaskAttachmentUrl(att);
    if (cloudinaryUrl) return { fileName: cloudinaryUrl.split("/").pop() || "attachment", fileUrl: cloudinaryUrl };
    att = { fileName: "task-attachment", uri: att };
  }

  if (!att || typeof att !== "object") return null;
  const fileName = att.fileName || att.name || att.originalname || "task-attachment";
  const rawUrl = att.fileUrl || att.url || att.path || att.uri || "";
  const cloudinaryUrl = normalizeTaskAttachmentUrl(rawUrl);
  if (cloudinaryUrl) return { fileName, fileUrl: cloudinaryUrl };

  const source =
    att.dataUrl || att.dataURI || att.base64 || att.base64String ||
    att.data || att.content || att.uri || att.path || att.source ||
    att.fileData || att.imageData ||
    (typeof att.file === "object"
      ? att.file.dataUrl || att.file.base64 || att.file.data || att.file.uri || att.file.path || att.file.fileUrl
      : att.file) ||
    rawUrl;

  if (!source || typeof source !== "string") return null;
  if (/^file:\/\//i.test(source) || /^blob:/i.test(source)) {
    let localPath = "";
    try {
      if (/^file:\/\//i.test(source)) {
        localPath = decodeURIComponent(source.replace(/^file:\/\/\/?/i, ""));
        localPath = localPath.replace(/^\/([A-Za-z]:\/)/, "$1");
      }
    } catch (e) {}

    if (!localPath || !fs.existsSync(localPath)) {
      return null;
    }
    const result = await cloudinary.uploader.upload(localPath, {
      folder: "file-management",
      resource_type: "auto",
      use_filename: true,
      unique_filename: true,
    });
    return {
      fileName,
      fileUrl: normalizeTaskAttachmentUrl(result.secure_url) || result.secure_url,
    };
  }

  const uploadSource =
    /^data:/i.test(source) || /^https?:\/\//i.test(source)
      ? source
      : `data:application/octet-stream;base64,${source}`;
  const result = await cloudinary.uploader.upload(uploadSource, {
    folder: "file-management",
    resource_type: "auto",
    use_filename: true,
    unique_filename: true,
  });
  if (!normalizeTaskAttachmentUrl(result.secure_url)) {
    throw new Error("Cloudinary upload did not return a secure URL");
  }
  return { fileName, fileUrl: result.secure_url };
};

// Create Task
exports.createTask = async (req, res) => {
  try {
    const taskData = { ...req.body };

    // STEP A: Support alias keys in request body
    if (!taskData.taskTitle && taskData.title) {
      taskData.taskTitle = taskData.title;
    }
    if (!taskData.taskDescription && taskData.description) {
      taskData.taskDescription = taskData.description;
    }
    if (taskData.assignedTo && !taskData.assignedEmployee && !taskData.assignedIntern) {
      const targetId = taskData.assignedTo;
      const emp = await Employee.findById(targetId);
      if (emp) {
        taskData.assignedEmployee = emp.userID || emp.userId || emp._id;
      } else {
        const usr = await findActiveUserById(targetId);
        if (usr) {
          if (String(usr.role || "").toLowerCase().includes("intern")) {
            taskData.assignedIntern = usr._id;
          } else {
            taskData.assignedEmployee = usr._id;
          }
        }
      }
    }
    if (taskData.assignedEmployee) {
      const employee = await Employee.findById(taskData.assignedEmployee).select("userID userId");
      if (employee?.userID || employee?.userId) {
        taskData.assignedEmployee = employee.userID || employee.userId;
      }
    }
    if (!taskData.assignedTeamLeadUser && (taskData.teamLeadUser || taskData.teamLeadUserId)) {
      taskData.assignedTeamLeadUser = taskData.teamLeadUser || taskData.teamLeadUserId;
    }
    if (!taskData.assignedTeamLeadEmployee && (taskData.teamLeadEmployee || taskData.teamLeadEmployeeId)) {
      taskData.assignedTeamLeadEmployee = taskData.teamLeadEmployee || taskData.teamLeadEmployeeId;
    }
    if (!taskData.assignedBy && (taskData.assignedByUser || taskData.userId)) {
      taskData.assignedBy = taskData.assignedByUser || taskData.userId;
    }

    // STEP B: Resolve projectId from milestoneId if projectId is not provided directly
    if (!taskData.projectId && taskData.milestoneId) {
      const milestone = await Milestone.findById(taskData.milestoneId);
      if (milestone?.projectId) {
        taskData.projectId = milestone.projectId;
      }
    }

    let project = null;
    if (taskData.projectId) {
      project = await Project.findById(taskData.projectId);
      
      if (!project) {
        return res.status(404).json({
          success: false,
          message: "Project not found"
        });
      }

      // Auto-assign employee/intern from project if neither assignedEmployee nor assignedIntern is provided
      if (!taskData.assignedEmployee && !taskData.assignedIntern) {
        if (project.employees && project.employees.length > 0) {
          taskData.assignedEmployee = project.employees[0];
        }
        if (project.interns && project.interns.length > 0) {
          taskData.assignedIntern = project.interns[0];
        }
      }
    }

    // STEP C: Resolve Team Lead User and Team Lead Employee (multi-level check: Project -> Team -> Employee isTeamLead -> User Role -> Fallbacks)
    const teamLeadUser = await resolveProjectTeamLeadUser(project, taskData.assignedEmployee, taskData.assignedIntern);
    const teamLeadEmployee = await resolveProjectTeamLeadEmployee(project, taskData.assignedEmployee, taskData.assignedIntern);

    // If project exists, auto-save resolved Team Lead back onto the project if missing
    if (project) {
      let projectNeedsSave = false;
      if (!project.teamLeadUser && teamLeadUser) {
        project.teamLeadUser = teamLeadUser;
        projectNeedsSave = true;
      }
      if (!project.teamLeadEmployee && teamLeadEmployee) {
        project.teamLeadEmployee = teamLeadEmployee;
        projectNeedsSave = true;
      }
      if (projectNeedsSave) {
        await project.save();
      }
    }

    // Auto-assign Team Lead User & Employee if not explicitly passed in taskData
    if (!taskData.assignedTeamLeadUser && teamLeadUser) {
      taskData.assignedTeamLeadUser = teamLeadUser;
    }
    if (!taskData.assignedTeamLeadEmployee && teamLeadEmployee) {
      taskData.assignedTeamLeadEmployee = teamLeadEmployee;
    }

    // If teamLeadEmployee is set but teamLeadUser isn't, resolve User from Employee
    if (taskData.assignedTeamLeadEmployee && !taskData.assignedTeamLeadUser) {
      const emp = await Employee.findById(taskData.assignedTeamLeadEmployee).select("userID");
      if (emp?.userID) {
        taskData.assignedTeamLeadUser = emp.userID;
      }
    }
    // If teamLeadUser is set but teamLeadEmployee isn't, resolve Employee from User
    if (taskData.assignedTeamLeadUser && !taskData.assignedTeamLeadEmployee) {
      const emp = await Employee.findOne({ userID: taskData.assignedTeamLeadUser }).select("_id");
      if (emp?._id) {
        taskData.assignedTeamLeadEmployee = emp._id;
      }
    }

    // Set assignedBy to TL User or req.user or fallback
    if (!taskData.assignedBy) {
      const fallbackUser = await resolveAssignedUserId({
        assignedEmployee: taskData.assignedEmployee,
        assignedIntern: taskData.assignedIntern,
      });

      taskData.assignedBy =
        req.user?._id ||
        taskData.assignedTeamLeadUser ||
        teamLeadUser ||
        fallbackUser ||
        null;
    }

    // Handle uploaded files & attachments
    const uploadedAttachments = [];
    if (req.files) {
      const fileList = Array.isArray(req.files)
        ? req.files
        : Object.values(req.files).flat();
      fileList.forEach((file) => {
        const fileUrl = normalizeTaskAttachmentUrl(file.secure_url || file.path || file.url || "");
        if (!fileUrl) {
          throw Object.assign(new Error("Cloudinary upload did not return a secure URL"), { statusCode: 400 });
        }
        uploadedAttachments.push({
          fileName: file.originalname || file.filename,
          fileUrl,
        });
      });
    } else if (req.file) {
      const fileUrl = normalizeTaskAttachmentUrl(req.file.secure_url || req.file.path || req.file.url || "");
      if (!fileUrl) {
        throw Object.assign(new Error("Cloudinary upload did not return a secure URL"), { statusCode: 400 });
      }
      uploadedAttachments.push({
        fileName: req.file.originalname || req.file.filename,
        fileUrl,
      });
    }

    if (taskData.attachments) {
      const parsedAttachments =
        typeof taskData.attachments === "string"
          ? (() => {
              try {
                return JSON.parse(taskData.attachments);
              } catch (e) {
                return taskData.attachments;
              }
            })()
          : taskData.attachments;

      if (Array.isArray(parsedAttachments)) {
        for (const att of parsedAttachments) {
          const uploadedAttachment = await uploadTaskAttachmentPayload(att);
          if (uploadedAttachment) uploadedAttachments.push(uploadedAttachment);
        }
      } else {
        const uploadedAttachment = await uploadTaskAttachmentPayload(parsedAttachments);
        if (uploadedAttachment) uploadedAttachments.push(uploadedAttachment);
      }
    }

    if (uploadedAttachments.length > 0) {
      taskData.attachments = uploadedAttachments;
    }

    // Validate that at least one assignee exists
    if (!taskData.assignedEmployee && !taskData.assignedIntern && !taskData.assignedTeamLeadUser) {
      return res.status(400).json({
        success: false,
        message: "Task must be assigned to at least one person (employee, intern, or team lead)"
      });
    }
    
    // Create the task
    const task = await Task.create(taskData);
    
    // Populate task references and return
    const populatedTask = await Task.findById(task._id)
      .populate("assignedEmployee", "name firstName lastName email")
      .populate("assignedIntern", "name email")
      .populate("assignedTeamLeadUser", "name email")
      .populate("assignedTeamLeadEmployee", "firstName lastName email")
      .populate("assignedBy", "name email")
      .populate("projectId", "projectName clientName")
      .populate("milestoneId", "milestoneName title");
    
    // Recalculate milestone and project progress
    await recalculateMilestoneAndProjectProgress(task.milestoneId, task.projectId);
    await notifyNewAssignments({
      after: [
        ...(task.assignedEmployee ? [{ id: task.assignedEmployee, kind: "employee" }] : []),
        ...(task.assignedIntern ? [{ id: task.assignedIntern, kind: "user" }] : []),
        ...(task.assignedTeamLeadUser ? [{ id: task.assignedTeamLeadUser, kind: "user" }] : []),
        ...(task.assignedTeamLeadEmployee ? [{ id: task.assignedTeamLeadEmployee, kind: "employee" }] : []),
      ],
      action: "TASK_ASSIGNED", entityType: "Task", recordId: task._id, recordName: task.taskTitle,
    });
    
    return res.status(201).json({
      success: true,
      message: "Task created successfully",
      data: sanitizeTaskWithAttachments(populatedTask, req)
    });
    
  } catch (error) {
    console.error("Create Task Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message
    });
  }
};

// Get All Tasks
exports.getAllTasks = async (req, res) => {
  try {
    const pagination = parsePagination(req.query);
    if (pagination.error) {
      return res.status(400).json({ success: false, message: pagination.error });
    }

    const [tasks, total] = await Promise.all([
      Task.find()
        .sort({ createdAt: -1 })
        .skip(pagination.skip)
        .limit(pagination.limit),
      Task.countDocuments(),
    ]);
    const employeeIdsByTask = new Map(
      tasks.map((task) => [
        String(task._id),
        task.assignedEmployee ? String(task.assignedEmployee) : null,
      ])
    );

    await Task.populate(tasks, [
      { path: "projectId", select: "projectName clientName" },
      { path: "milestoneId", select: "milestoneName title" },
      { path: "assignedEmployee", select: "name firstName lastName email" },
      { path: "assignedIntern", select: "name email" },
      { path: "assignedTeamLeadUser", select: "name email" },
      { path: "assignedTeamLeadEmployee", select: "name firstName lastName email employeeID" },
      { path: "assignedBy", select: "name email" },
    ]);

    const unresolvedEmployeeIds = [...new Set(
      tasks
        .filter((task) => !task.assignedEmployee)
        .map((task) => employeeIdsByTask.get(String(task._id)))
        .filter(Boolean)
    )];
    const fallbackEmployees = unresolvedEmployeeIds.length
      ? await Employee.find({ _id: { $in: unresolvedEmployeeIds } })
          .select("name firstName middleName lastName email employeeID userID")
      : [];
    const employeesById = new Map(
      fallbackEmployees.map((employee) => [
        String(employee._id),
        {
          ...employee.toObject(),
          name: employee.name || employee.fullName,
        },
      ])
    );

    res.status(200).json({
      success: true,
      count: total,
      data: tasks.map((task) => {
        const taskData = task.toObject();
        const employeeId = employeeIdsByTask.get(String(task._id));
        if (!taskData.assignedEmployee && employeeId) {
          taskData.assignedEmployee = employeesById.get(employeeId) || null;
        }
        return sanitizeTaskWithAttachments(taskData, req);
      }),
      pagination: paginationMetadata(pagination, total),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Get Tasks By Project
exports.getProjectTasks = async (req, res) => {
  try {
    const tasks = await Task.find({
      projectId: req.params.projectId,
    })
      .populate("assignedEmployee", "name firstName lastName email")
      .populate("assignedIntern", "name email")
      .populate("assignedTeamLeadUser", "name email")
      .populate("assignedTeamLeadEmployee", "firstName lastName email")
      .populate("assignedBy", "name email")
      .populate("milestoneId", "milestoneName title");

    res.status(200).json({
      success: true,
      count: tasks.length,
      data: tasks.map((t) => sanitizeTaskWithAttachments(t, req)),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Get Tasks By Milestone
exports.getMilestoneTasks = async (req, res) => {
  try {
    const tasks = await Task.find({
      milestoneId: req.params.milestoneId,
    })
      .populate("assignedEmployee", "name firstName lastName email")
      .populate("assignedIntern", "name email")
      .populate("assignedTeamLeadUser", "name email")
      .populate("assignedTeamLeadEmployee", "firstName lastName email")
      .populate("assignedBy", "name email")
      .populate("projectId", "projectName clientName");

    res.status(200).json({
      success: true,
      count: tasks.length,
      data: tasks.map((t) => sanitizeTaskWithAttachments(t, req)),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Get Tasks By Assigned Employee or Team Lead
exports.getTasksByAssignedEmployee = async (req, res) => {
  try {
    const { userId } = req.params;

    const tasks = await Task.find({
      $or: [
        { assignedEmployee: userId },
        { assignedIntern: userId },
        { assignedTeamLeadUser: userId },
        { assignedTeamLeadEmployee: userId }
      ],
    })
      .populate("assignedEmployee", "name firstName lastName email")
      .populate("assignedIntern", "name email")
      .populate("assignedTeamLeadUser", "name email")
      .populate("assignedTeamLeadEmployee", "firstName lastName email")
      .populate("assignedBy", "name email")
      .populate("projectId", "projectName clientName")
      .populate("milestoneId", "milestoneName title");

    res.status(200).json({
      success: true,
      count: tasks.length,
      data: tasks.map((t) => sanitizeTaskWithAttachments(t, req)),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Get Single Task
exports.getSingleTask = async (req, res) => {
  try {
    const task = await Task.findById(req.params.id)
      .populate("projectId", "projectName clientName")
      .populate("milestoneId", "milestoneName title")
      .populate("assignedEmployee", "name firstName lastName email")
      .populate("assignedIntern", "name email")
      .populate("assignedTeamLeadUser", "name email")
      .populate("assignedTeamLeadEmployee", "firstName lastName email")
      .populate("assignedBy", "name email");

    if (!task) {
      return res.status(404).json({
        success: false,
        message: "Task not found",
      });
    }

    res.status(200).json({
      success: true,
      data: sanitizeTaskWithAttachments(task, req),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Update Task Progress (Cascades to Milestone Progress & Project Progress)
exports.updateTaskProgress = async (req, res) => {
  try {
    const progressVal = Number(req.body.progress);
    const task = await Task.findByIdAndUpdate(
      req.params.id,
      {
        progress: progressVal,
        status: progressVal === 100 ? "completed" : "in_progress",
        completedAt: progressVal === 100 ? new Date() : null,
      },
      { new: true }
    )
      .populate("assignedEmployee", "name firstName lastName email")
      .populate("assignedIntern", "name email")
      .populate("assignedTeamLeadUser", "name email")
      .populate("assignedTeamLeadEmployee", "firstName lastName email")
      .populate("assignedBy", "name email");

    if (!task) {
      return res.status(404).json({
        success: false,
        message: "Task not found",
      });
    }

    // Cascade update to Milestone & Project progress
    await recalculateMilestoneAndProjectProgress(task.milestoneId, task.projectId);

    res.status(200).json({
      success: true,
      data: sanitizeTaskWithAttachments(task, req),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Update Task Status (Cascades to Milestone Progress & Project Progress)
exports.updateTaskStatus = async (req, res) => {
  try {
    const { status } = req.body;

    const task = await Task.findById(req.params.id);

    if (!task) {
      return res.status(404).json({
        success: false,
        message: "Task not found",
      });
    }

    task.status = status;

    if (status === "completed") {
      task.progress = 100;
      task.completedAt = new Date();
    } else if (status === "in_progress") {
      if (task.progress === 0) {
        task.progress = 10;
      }
      task.completedAt = null;
    } else if (status === "pending") {
      task.progress = 0;
      task.completedAt = null;
    }

    await task.save();

    const updatedTask = await Task.findById(task._id)
      .populate("assignedEmployee", "name firstName lastName email")
      .populate("assignedIntern", "name email")
      .populate("assignedTeamLeadUser", "name email")
      .populate("assignedTeamLeadEmployee", "firstName lastName email")
      .populate("assignedBy", "name email");

    // Cascade update to Milestone & Project progress
    await recalculateMilestoneAndProjectProgress(task.milestoneId, task.projectId);

    res.status(200).json({
      success: true,
      message: "Task status updated successfully",
      data: sanitizeTaskWithAttachments(updatedTask, req),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Update Task (General updates)
exports.updateTask = async (req, res) => {
  try {
    const previousTask = await Task.findById(req.params.id);
    const updateData = { ...req.body };
    if (!updateData.taskTitle && updateData.title) {
      updateData.taskTitle = updateData.title;
    }
    if (!updateData.taskDescription && updateData.description) {
      updateData.taskDescription = updateData.description;
    }
    if (updateData.assignedTo && !updateData.assignedEmployee) {
      updateData.assignedEmployee = updateData.assignedTo;
    }
    if (updateData.assignedEmployee) {
      const employee = await Employee.findById(updateData.assignedEmployee).select("userID userId");
      if (employee?.userID || employee?.userId) {
        updateData.assignedEmployee = employee.userID || employee.userId;
      }
    }

    if (updateData.progress !== undefined) {
      const p = Number(updateData.progress);
      updateData.progress = p;
      if (p === 100) {
        updateData.status = "completed";
        updateData.completedAt = new Date();
      }
    }

    // Handle uploaded files & attachments
    const uploadedAttachments = [];
    if (req.files) {
      const fileList = Array.isArray(req.files)
        ? req.files
        : Object.values(req.files).flat();
      fileList.forEach((file) => {
        uploadedAttachments.push({
          fileName: file.originalname || file.filename,
          fileUrl: file.path || file.url || file.filename,
        });
      });
    } else if (req.file) {
      uploadedAttachments.push({
        fileName: req.file.originalname || req.file.filename,
        fileUrl: req.file.path || req.file.url || req.file.filename,
      });
    }

    if (updateData.attachments) {
      const parsedAttachments =
        typeof updateData.attachments === "string"
          ? (() => {
              try {
                return JSON.parse(updateData.attachments);
              } catch (e) {
                return updateData.attachments;
              }
            })()
          : updateData.attachments;

      if (Array.isArray(parsedAttachments)) {
        parsedAttachments.forEach((att) => {
          if (typeof att === "string") {
            uploadedAttachments.push({
              fileName: att.split("/").pop() || att,
              fileUrl: att,
            });
          } else if (att && typeof att === "object") {
            uploadedAttachments.push({
              fileName: att.fileName || (att.fileUrl ? att.fileUrl.split("/").pop() : "attachment"),
              fileUrl: att.fileUrl || att.url || att.path || "",
            });
          }
        });
      }
    }

    if (uploadedAttachments.length > 0) {
      updateData.attachments = uploadedAttachments;
    }

    const task = await Task.findByIdAndUpdate(req.params.id, updateData, { new: true })
      .populate("assignedEmployee", "name firstName lastName email")
      .populate("assignedIntern", "name email")
      .populate("assignedTeamLeadUser", "name email")
      .populate("assignedTeamLeadEmployee", "firstName lastName email")
      .populate("assignedBy", "name email")
      .populate("projectId", "projectName clientName")
      .populate("milestoneId", "milestoneName title");

    if (!task) {
      return res.status(404).json({
        success: false,
        message: "Task not found",
      });
    }

    await recalculateMilestoneAndProjectProgress(task.milestoneId, task.projectId);
    await notifyNewAssignments({
      before: [
        ...(previousTask?.assignedEmployee ? [{ id: previousTask.assignedEmployee, kind: "employee" }] : []),
        ...(previousTask?.assignedIntern ? [{ id: previousTask.assignedIntern, kind: "user" }] : []),
        ...(previousTask?.assignedTeamLeadUser ? [{ id: previousTask.assignedTeamLeadUser, kind: "user" }] : []),
        ...(previousTask?.assignedTeamLeadEmployee ? [{ id: previousTask.assignedTeamLeadEmployee, kind: "employee" }] : []),
      ],
      after: [
        ...(task.assignedEmployee ? [{ id: task.assignedEmployee, kind: "employee" }] : []),
        ...(task.assignedIntern ? [{ id: task.assignedIntern, kind: "user" }] : []),
        ...(task.assignedTeamLeadUser ? [{ id: task.assignedTeamLeadUser, kind: "user" }] : []),
        ...(task.assignedTeamLeadEmployee ? [{ id: task.assignedTeamLeadEmployee, kind: "employee" }] : []),
      ],
      action: "TASK_REASSIGNED", entityType: "Task", recordId: task._id, recordName: task.taskTitle,
    });

    res.status(200).json({
      success: true,
      message: "Task updated successfully",
      data: sanitizeTaskWithAttachments(task, req),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Delete Task (Cascades to recalculating Milestone & Project Progress)
exports.deleteTask = async (req, res) => {
  try {
    const task = await Task.findById(req.params.id);

    if (!task) {
      return res.status(404).json({
        success: false,
        message: "Task not found",
      });
    }

    const milestoneId = task.milestoneId;
    const projectId = task.projectId;

    await DailyUpdate.deleteMany({ taskId: task._id });
    await Task.findByIdAndDelete(req.params.id);

    // Recalculate progress after deletion
    await recalculateMilestoneAndProjectProgress(milestoneId, projectId);

    res.status(200).json({
      success: true,
      message: "Task deleted successfully",
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ======================================================
// MILESTONE CONTROLLER
// ======================================================

// Create Milestone
exports.createMilestone = async (req, res) => {
  try {
    // Validate required fields explicitly
    const { projectId, title, dueDate } = req.body;
    
    if (!projectId) {
      return res.status(400).json({
        success: false,
        message: 'Project ID is required'
      });
    }
    
    if (!title) {
      return res.status(400).json({
        success: false,
        message: 'Title is required'
      });
    }
    
    if (!dueDate) {
      return res.status(400).json({
        success: false,
        message: 'Due date is required'
      });
    }

    // Create milestone with all fields
    const milestone = await Milestone.create({
      projectId: req.body.projectId,
      title: req.body.title,
      description: req.body.description || '',
      dueDate: req.body.dueDate,
      progress: req.body.progress || 0,
      status: req.body.status || 'pending',
      reviewComment: req.body.reviewComment || '',
      completedAt: req.body.completedAt || null
    });

    // Recalculate Project Progress if necessary
    if (milestone.projectId) {
      await recalculateMilestoneAndProjectProgress(milestone._id, milestone.projectId);
    }

    res.status(201).json({
      success: true,
      data: milestone,
    });
  } catch (error) {
    // Better error handling
    console.error('Error creating milestone:', error);
    
    // Handle validation errors from Mongoose
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(err => err.message);
      return res.status(400).json({
        success: false,
        message: messages.join(', ')
      });
    }
    
    res.status(500).json({
      success: false, 
      message: error.message,
    });
  }
};

// ============================================
// UPDATE MILESTONE
// ============================================
exports.updateMilestone = async (req, res) => {
  try {
    const { id } = req.params;

    const {
      title,
      description,
      dueDate,
      status,
      progress,
      reviewComment,
      completedAt,
    } = req.body;

    // Find milestone
    const milestone = await Milestone.findById(id);

    if (!milestone) {
      return res.status(404).json({
        success: false,
        message: "Milestone not found",
      });
    }

    // ============================================
    // Update only fields which are provided
    // ============================================

    if (title !== undefined) {
      milestone.title = title.trim();
    }

    if (description !== undefined) {
      milestone.description = description;
    }

    if (dueDate !== undefined) {
      milestone.dueDate = dueDate;
    }

    if (status !== undefined) {
      milestone.status = status;
    }

    if (reviewComment !== undefined) {
      milestone.reviewComment = reviewComment;
    }

    if (completedAt !== undefined) {
      milestone.completedAt = completedAt;
    }

    // ============================================
    // Validate Progress
    // ============================================

    if (progress !== undefined) {
      let updatedProgress = Number(progress);

      if (isNaN(updatedProgress)) {
        return res.status(400).json({
          success: false,
          message: "Progress must be a valid number",
        });
      }

      // Keep progress between 0 and 100
      updatedProgress = Math.max(0, Math.min(100, updatedProgress));

      milestone.progress = updatedProgress;
    }

    // ============================================
    // Auto completedAt based on progress/status
    // ============================================

    if (
      milestone.progress === 100 ||
      milestone.status?.toLowerCase() === "completed"
    ) {
      if (!milestone.completedAt) {
        milestone.completedAt = new Date();
      }
    }

    // If milestone is moved back from completed
    if (
      milestone.progress < 100 &&
      milestone.status?.toLowerCase() !== "completed"
    ) {
      milestone.completedAt = null;
    }

    // Save changes
    await milestone.save();

    // Get updated milestone
    const updatedMilestone = await Milestone.findById(id).populate(
      "projectId"
    );

    return res.status(200).json({
      success: true,
      message: "Milestone updated successfully",
      data: updatedMilestone,
    });
  } catch (error) {
    console.error("Update milestone error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update milestone",
      error: error.message,
    });
  }
};


// ============================================
// DELETE MILESTONE
// ============================================
exports.deleteMilestone = async (req, res) => {
  try {
    const { id } = req.params;

    const milestone = await Milestone.findById(id);

    if (!milestone) {
      return res.status(404).json({
        success: false,
        message: "Milestone not found",
      });
    }

    // Delete milestone
    await Milestone.findByIdAndDelete(id);

    // Delete all tasks belonging to this milestone
    await Task.deleteMany({
      milestoneId: id,
    });

    return res.status(200).json({
      success: true,
      message: "Milestone and related tasks deleted successfully",
    });
  } catch (error) {
    console.error("Delete milestone error:", error);

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Get All Milestones
exports.getAllMilestones = async (req, res) => {
  try {
    const milestones = await Milestone.find().populate("projectId", "projectName clientName");

    res.status(200).json({
      success: true,
      count: milestones.length,
      data: milestones,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Get Project Milestones
exports.getProjectMilestones = async (req, res) => {
  try {
    const milestones = await Milestone.find({
      projectId: req.params.projectId,
    });

    res.status(200).json({
      success: true,
      data: milestones,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Complete Milestone
exports.completeMilestone = async (req, res) => {
  try {
    const milestone = await Milestone.findByIdAndUpdate(
      req.params.id,
      {
        status: "completed",
        progress: 100,
        completedAt: new Date(),
      },
      { new: true }
    );

    if (milestone) {
      await recalculateMilestoneAndProjectProgress(milestone._id, milestone.projectId);
    }

    res.status(200).json({
      success: true,
      data: milestone,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ======================================================
// DAILY UPDATE CONTROLLER
// ======================================================

// Add Daily Update (Updates Task Progress & Cascades to Milestone + Project)
exports.addDailyUpdate = async (req, res) => {
  try {
    const update = await DailyUpdate.create(req.body);

    const task = await Task.findByIdAndUpdate(
      req.body.taskId,
      {
        progress: req.body.progress,
        status: req.body.progress === 100 ? "completed" : "in_progress",
        completedAt: req.body.progress === 100 ? new Date() : null,
      },
      { new: true }
    );

    if (task) {
      await recalculateMilestoneAndProjectProgress(task.milestoneId, task.projectId);
    }

    res.status(201).json({
      success: true,
      data: update,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Get Task Updates
exports.getTaskUpdates = async (req, res) => {
  try {
    const updates = await DailyUpdate.find({
      taskId: req.params.taskId,
    }).populate("userId", "name email");

    res.status(200).json({
      success: true,
      data: updates,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};