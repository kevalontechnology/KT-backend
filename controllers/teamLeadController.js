const mongoose =
  require("mongoose");

const Attendance =  
  require("../models/Attendance");

const DailyReport = 
  require("../models/DailyReport");
   
const Task = 
  require("../models/taskModel");

const User =
  require("../models/User");

const Employee = require("../models/Employee");
const {
  getActiveEmployeeFilter,
  excludeInactiveLinkedUsers,
} = require("../services/employeeDirectory.service");
const {
  getTeamLeadEmployeeIds,
  resolveEmployeeDirectoryScope,
} = require("../utils/employeeDirectoryScope");
const {
  parsePagination,
  paginationMetadata,
} = require("../utils/pagination");

const Team =
  require("../models/Team");
const Leave =
  require("../models/Leave");

const findActiveUserById = async (userId) => User.findOne(await excludeArchivedEmployeeUsers({
  _id: userId,
  isDeleted: { $ne: true },
}));

const { ensureTeamLeadUniqueID } = require("../utils/teamLeadId");
const { notifyNewAssignments } = require("../utils/assignmentNotifications");
const { getTeamMemberDeductionQuery } = require("../utils/teamLeadDeductionScope");
const { excludeArchivedEmployeeUsers } = require("../services/employeeArchive.service");

/*
=========================
COMMON TEAM IDS
=========================
*/

const normalizeRole = (role) => {
  if (!role) return "";
  return String(role).trim().toLowerCase().replace(/[_\s]+/g, "");
};

const isTeamLeadRole = (role) => {
  const normalized = normalizeRole(role);
  return normalized === "teamlead" || normalized === "teamleader";
};

const resolveTeamLeadReference = async (teamLeadId) => {
  if (!teamLeadId) {
    return {
      teamLeadUser: null,
      teamLeadEmployee: null,
    };
  }

  const result = {
    teamLeadUser: null,
    teamLeadEmployee: null,
  };

  const user = await findActiveUserById(teamLeadId);

  if (user) {
    result.teamLeadUser = user._id;
  }

  const employee = await Employee.findById(teamLeadId);

  if (employee) {
    result.teamLeadEmployee = employee._id;
  }

  if (!employee && user) {
    const linkedEmployee = await Employee.findOne({ userID: user._id });

    if (linkedEmployee) {
      result.teamLeadEmployee = linkedEmployee._id;
    }
  }

  if (!user && employee?.userID) {
    const linkedUser = await findActiveUserById(employee.userID);

    if (linkedUser) {
      result.teamLeadUser = linkedUser._id;
    }
  }

  return result;
};

const findTeamByLead = async (teamLeadId) => {
  const leadReference = await resolveTeamLeadReference(teamLeadId);

  return await Team.findOne({
    $or: [
      { teamLeadUser: leadReference.teamLeadUser },
      { teamLeadEmployee: leadReference.teamLeadEmployee },
      { teamLeadUser: teamLeadId },
      { teamLeadEmployee: teamLeadId },
    ],
  });
};

const getTeamIds = async (teamLeadId) => {
  console.log("Logged In Team Lead ID:", teamLeadId);

  const leadReference = await resolveTeamLeadReference(teamLeadId);

  const team =
    (await Team.findOne({
      $or: [
        { teamLeadUser: leadReference.teamLeadUser },
        { teamLeadEmployee: leadReference.teamLeadEmployee },
      ],
    })) ||
    (await Team.findOne({
      $or: [
        { teamLeadUser: teamLeadId },
        { teamLeadEmployee: teamLeadId },
      ],
    }));

  console.log("Team Found:", team);

  if (!team) return null;

  // Collect member ids from known arrays. Support both legacy fields
  // (developers/designers/testers) and current fields (employees/interns).
  const members = [];

  if (team.employees && team.employees.length) {
    members.push(...team.employees);
  }

  if (team.interns && team.interns.length) {
    members.push(...team.interns);
  }

  if (team.developers && team.developers.length) {
    members.push(...team.developers);
  }

  if (team.designers && team.designers.length) {
    members.push(...team.designers);
  }

  if (team.testers && team.testers.length) {
    members.push(...team.testers);
  }

  const memberIds = [...new Set(members.map((member) => String(member?._id || member)))];
  if (!memberIds.length) return [];

  const memberEmployees = await Employee.find({
    $or: [
      { _id: { $in: memberIds } },
      { userID: { $in: memberIds } },
      { userId: { $in: memberIds } },
    ],
  })
    .select("_id userID userId")
    .lean();
  const employeesByReference = new Map();
  memberEmployees.forEach((memberEmployee) => {
    [
      memberEmployee._id,
      memberEmployee.userID,
      memberEmployee.userId,
    ].filter(Boolean).forEach((id) => {
      employeesByReference.set(String(id), memberEmployee);
    });
  });

  const normalizedMemberIds = memberIds.map((id) => {
    const memberEmployee = employeesByReference.get(id);
    return String(
      memberEmployee?.userID ||
        memberEmployee?.userId ||
        memberEmployee?._id ||
        id
    );
  });

  return [...new Set(normalizedMemberIds)].map((id) =>
    mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id
  );
};

/*
=========================
DASHBOARD
=========================
*/

exports.getDashboard =
  async (req, res) => {
    try {
      const tlId =
        req.user._id;

      const teamIds =
        await getTeamIds(
          tlId
        );

      if (
        !teamIds
      ) {
        return res
          .status(404)
          .json({
            success:
              false,
            message:
              "No team found for this TL",
          });
      }

      const totalTeam =
        teamIds.length;

      const today =
        new Date();
      today.setHours(
        0,
        0,
        0,
        0
      );

      const todayAttendance =
        await Attendance.countDocuments(
          {
            userId: {
              $in:
                teamIds,
            },
            createdAt: {
              $gte:
                today,
            },
          }
        );

      const absentEmployees =
        totalTeam -
        todayAttendance;

      const pendingReports =
        await DailyReport.countDocuments(
          {
            userId: {
              $in:
                teamIds,
            },
            status:
              "pending",
          }
        );

      const pendingTasks =
        await Task.countDocuments(
          {
            assignedBy:
              tlId,
            status:
              "pending",
          }
        );

      const delayedTasks =
        await Task.countDocuments(
          {
            assignedBy:
              tlId,
            dueDate: {
              $lt:
                new Date(),
            },
            status: {
              $ne:
                "completed",
            },
          }
        );

      return res
        .status(200)
        .json({
          success:
            true,
          data: {
            totalTeam,
            todayAttendance,
            absentEmployees,
            pendingReports,
            pendingTasks,
            projectProgress:
              "In Progress",
            riskAlerts:
              delayedTasks,
            delayedTasks,
          },
        });
    } catch (
      error
    ) {
      console.log(
        error
      );

      return res
        .status(500)
        .json({
          success:
            false,
          message:
            error.message,
        });
    }
  };

const getBirthdayParts = (value) => {
  if (!value) return null;

  let year;
  let month;
  let day;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    year = value.getUTCFullYear();
    month = value.getUTCMonth() + 1;
    day = value.getUTCDate();
  } else {
    const birthday = String(value).trim();
    const dateOnly = birthday.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (dateOnly) {
      year = Number(dateOnly[1]);
      month = Number(dateOnly[2]);
      day = Number(dateOnly[3]);
    } else {
      const parsed = new Date(birthday);
      if (Number.isNaN(parsed.getTime())) return null;
      year = parsed.getUTCFullYear();
      month = parsed.getUTCMonth() + 1;
      day = parsed.getUTCDate();
    }
  }

  const normalized = new Date(Date.UTC(year, month - 1, day));
  if (
    normalized.getUTCFullYear() !== year ||
    normalized.getUTCMonth() + 1 !== month ||
    normalized.getUTCDate() !== day ||
    normalized > new Date()
  ) {
    return null;
  }
  return { day, month };
};

exports.getTeamBirthdays = async (req, res) => {
  try {
    const pagination = parsePagination(req.query);
    if (pagination.error) {
      return res.status(400).json({ success: false, message: pagination.error });
    }

    const requestedMonth = req.query.month === undefined
      ? null
      : Number(req.query.month);
    if (
      requestedMonth !== null &&
      (!Number.isInteger(requestedMonth) || requestedMonth < 1 || requestedMonth > 12)
    ) {
      return res.status(400).json({
        success: false,
        message: "month must be an integer from 1 to 12",
      });
    }

    const directoryScope = await resolveEmployeeDirectoryScope(req.user, {
      companyId: req.query.companyId,
      branchId: req.query.branchId,
      allowedRoles: ["team lead", "admin"],
    });
    if (directoryScope.error) {
      return res.status(directoryScope.error.status).json({
        success: false,
        message: directoryScope.error.message,
      });
    }

    const visibilityFilters = [];
    if (directoryScope.unrestrictedCompanyIds.length) {
      visibilityFilters.push({
        companyId: { $in: directoryScope.unrestrictedCompanyIds },
      });
    }
    if (directoryScope.teamScopedCompanyIds.length) {
      const teamEmployeeIds = await getTeamLeadEmployeeIds(req.user);
      visibilityFilters.push({
        companyId: { $in: directoryScope.teamScopedCompanyIds },
        _id: { $in: teamEmployeeIds },
      });
    }
    const employeeVisibilityFilter = visibilityFilters.length === 1
      ? visibilityFilters[0]
      : { $or: visibilityFilters };
    const employeeFilter = await excludeInactiveLinkedUsers({
      $and: [
        getActiveEmployeeFilter(),
        directoryScope.filter,
        employeeVisibilityFilter,
      ],
    });
    const employees = await Employee.find(employeeFilter)
      .select("_id user userID userId name firstName middleName lastName dob profileImage profileImg")
      .lean();

    const userIds = [...new Set(employees.flatMap((employee) =>
      [employee.userID, employee.userId, employee.user]
        .map((reference) => String(reference?._id || reference || ""))
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
    ))];
    const users = userIds.length
      ? await User.find({ _id: { $in: userIds } })
        .select("_id name dob profileImage profileImg")
        .lean()
      : [];
    const userById = new Map(users.map((user) => [String(user._id), user]));

    const birthdays = employees.flatMap((employee) => {
      const linkedUser = [employee.userID, employee.userId, employee.user]
        .map((reference) => String(reference?._id || reference || ""))
        .map((id) => userById.get(id))
        .find(Boolean);
      const birthday = [linkedUser?.dob, employee.dob]
        .map(getBirthdayParts)
        .find(Boolean);
      if (!birthday || (requestedMonth && birthday.month !== requestedMonth)) {
        return [];
      }
      const displayName =
        employee.name ||
        [employee.firstName, employee.middleName, employee.lastName]
          .filter(Boolean)
          .join(" ")
          .trim() ||
        linkedUser?.name ||
        "Employee";

      return [{
        employeeId: String(employee._id),
        userId: linkedUser ? String(linkedUser._id) : null,
        displayName,
        profileImage:
          employee.profileImage ||
          employee.profileImg ||
          linkedUser?.profileImage ||
          linkedUser?.profileImg ||
          "",
        birthdayDay: birthday.day,
        birthdayMonth: birthday.month,
      }];
    });

    birthdays.sort((left, right) =>
      left.birthdayMonth - right.birthdayMonth ||
      left.birthdayDay - right.birthdayDay ||
      left.displayName.localeCompare(right.displayName)
    );
    const total = birthdays.length;
    return res.status(200).json({
      success: true,
      birthdays: birthdays.slice(pagination.skip, pagination.skip + pagination.limit),
      pagination: paginationMetadata(pagination, total),
    });
  } catch (error) {
    console.error("Get Team Birthdays Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch team birthdays",
    });
  }
};

exports.createOrUpdateTeam = async (req, res) => {
  try {
    const {
      teamLead,
      name,
      employees = [],
      interns = [],
      developers = [], 
      designers = [],
      testers = [],
    } = req.body;

    console.log("📝 Creating/Updating Team:", { teamLead, employeesCount: employees.length, internsCount: interns.length });

    if (!teamLead) {
      return res.status(400).json({
        success: false,
        message: "Team Lead is required",
      });
    }

    // ===========================
    // STEP 1: Find the team lead (User or Employee)
    // ===========================
    
    const user = await findActiveUserById(teamLead);
    const employee = await Employee.findById(teamLead);
    
    let teamLeadUser = null;
    let teamLeadEmployee = null;

    if (user) {
      if (user.role === "admin") {
        return res.status(400).json({
          success: false,
          message: "Admin user cannot be assigned as Team Lead",
        });
      }

      teamLeadUser = user._id;

      // Make this user a team lead if they are being used as one
      if (!isTeamLeadRole(user.role)) {
        user.role = "team lead";
        await user.save();
        console.log("✅ Updated user role to team lead");
      }

      // Link or create an employee record for this user
      let emp = await Employee.findOne({ userID: user._id });
      if (!emp) {
        emp = await Employee.create({
          userID: user._id,
          firstName: user.name?.split(' ')[0] || 'Team',
          lastName: user.name?.split(' ').slice(1).join(' ') || 'Lead',
          email: user.email,
          isTeamLead: true,
          department: user.department || null,
          mobile: user.phone || "",
          address: user.address || "",
          currentAddress: user.address || "",
          permanentAddress: user.address || "",
          designation: "Team Lead",
        });
        console.log("✅ Created new employee record for team lead user");
      } else if (!emp.isTeamLead) {
        emp.isTeamLead = true;
        await emp.save();
        console.log("✅ Updated employee to be team lead");
      }
      teamLeadEmployee = emp._id;
    }

    if (employee) {
      teamLeadEmployee = employee._id;

      if (!employee.isTeamLead) {
        employee.isTeamLead = true;
        await employee.save();
        console.log("✅ Marked employee as team lead");
      }

      if (employee.userID) {
        const usr = await findActiveUserById(employee.userID);
        if (usr) {
          if (usr.role === "admin") {
            return res.status(400).json({
              success: false,
              message: "Admin user cannot be assigned as Team Lead",
            });
          }
          teamLeadUser = usr._id;
          if (!isTeamLeadRole(usr.role)) {
            usr.role = "team lead";
            await usr.save();
            console.log("✅ Updated linked user role to team lead");
          }
        }
      }
    }

    // If teamLead is a User ID but user wasn't found in User model,
    // lookup by employee record using that ID.
    if (!teamLeadUser && !teamLeadEmployee) {
      const empByUserID = await Employee.findOne({ userID: teamLead });
      if (empByUserID) {
        teamLeadEmployee = empByUserID._id;
        if (!empByUserID.isTeamLead) {
          empByUserID.isTeamLead = true;
          await empByUserID.save();
          console.log("✅ Marked employee as team lead by userID lookup");
        }
        if (empByUserID.userID) {
          const usr = await findActiveUserById(empByUserID.userID);
          if (usr) {
            teamLeadUser = usr._id;
            if (!isTeamLeadRole(usr.role)) {
              usr.role = "team lead";
              await usr.save();
              console.log("✅ Updated linked user role to team lead by userID lookup");
            }
          }
        }
      }
    }

    if (!teamLeadUser && !teamLeadEmployee) {
      console.log("❌ No team lead found");
      return res.status(404).json({
        success: false,
        message: "Team Lead not found. Please provide a valid User or Employee ID",
      });
    }

    console.log(`👤 Team Lead: User=${teamLeadUser}, Employee=${teamLeadEmployee}`);

    // ===========================
    // STEP 2: Find existing team
    // ===========================
    
    let team = await Team.findOne({
      $or: [
        { teamLeadUser: teamLeadUser },
        { teamLeadEmployee: teamLeadEmployee },
      ],
    });
    const previouslyAssignedLead = team ? [
      ...(team.teamLeadUser ? [{ id: team.teamLeadUser, kind: "user" }] : []),
      ...(team.teamLeadEmployee ? [{ id: team.teamLeadEmployee, kind: "employee" }] : []),
    ] : [];
    const previouslyAssignedEmployees = (team?.employees || []).map((id) => ({ id, kind: "employee" }));
    const previouslyAssignedInterns = (team?.interns || []).map((id) => ({ id, kind: "user" }));

    // ===========================
    // STEP 3: Prepare team members
    // ===========================
    
    // IMPORTANT: 
    // - employees: array of Employee IDs (from Employee model)
    // - interns: array of User IDs (from User model)
    // - developers/designers/testers: legacy fields (User IDs)
    
    let employeeIds = [];
    let internIds = [];

    const normalizeEmployeeIds = async (ids = []) => {
      const uniqueIds = new Set();

      for (const item of ids) {
        const rawId = String(item || "").trim();
        if (!rawId) continue;

        const employee = await Employee.findById(rawId);
        if (employee) {
          uniqueIds.add(String(employee._id));
          continue;
        }

        const user = await findActiveUserById(rawId);
        if (user) {
          const linkedEmployee = await Employee.findOne({
            $or: [{ userID: user._id }, { userId: user._id }],
          });
          if (linkedEmployee) {
            if (!linkedEmployee.userID) linkedEmployee.userID = user._id;
            if (!linkedEmployee.userId) linkedEmployee.userId = user._id;
            await linkedEmployee.save();
            uniqueIds.add(String(linkedEmployee._id));
            continue;
          }

          const newEmployee = await Employee.create({
            userID: user._id,
            firstName: user.name?.split(" ")[0] || "User",
            lastName: user.name?.split(" ").slice(1).join(" ") || "",
            email: user.email,
            mobile: user.phone || "",
            department: user.department || null,
            designation: user.designation || (user.role === "team lead" ? "Team Lead" : "Employee"),
            isTeamLead: false,
          });

          uniqueIds.add(String(newEmployee._id));
          console.log(`✅ Created employee record for user ${user.name}`);
        }
      }

      return [...uniqueIds];
    };

    const normalizeInternIds = async (ids = []) => {
      const uniqueIds = new Set();

      for (const item of ids) {
        const rawId = String(item || "").trim();
        if (!rawId) continue;

        const user = await findActiveUserById(rawId);
        if (user) {
          uniqueIds.add(String(user._id));
          user.role = user.role === "team lead" ? "team lead" : "intern";
          await user.save();
        }
      }

      return [...uniqueIds];
    };

    // Process employees (Employee model IDs)
    if (employees && employees.length > 0) {
      employeeIds = await normalizeEmployeeIds(employees);
    } else if (developers && developers.length > 0) {
      employeeIds = await normalizeEmployeeIds(developers);
    }

    // Process interns (User model IDs)
    if (interns && interns.length > 0) {
      internIds = await normalizeInternIds(interns);
    }

    for (const employeeId of employeeIds) {
      const employeeDoc = await Employee.findById(employeeId);
      if (employeeDoc) {
        employeeDoc.isTeamLead = false;
        await employeeDoc.save();

        const employeeUserId = employeeDoc.userID || employeeDoc.userId;
        if (employeeUserId) {
          const employeeUser = await findActiveUserById(employeeUserId);
          if (employeeUser && employeeUser.role !== "team lead") {
            employeeUser.role = "employee";
            await employeeUser.save();
          }

          await Leave.updateMany(
            {
              employeeId: employeeUserId,
              status: "pending_hr",
              teamLeadStatus: "skipped",
            },
            {
              $set: {
                status: "pending",
                teamLeadStatus: "pending",
              },
            }
          );
        }
      }
    }

    if (teamLeadUser) {
      const leadUser = await findActiveUserById(teamLeadUser);
      if (leadUser) {
        leadUser.role = "team lead";
        await leadUser.save();
      }
    }

    if (teamLeadEmployee) {
      const leadEmployee = await Employee.findById(teamLeadEmployee);
      if (leadEmployee) {
        leadEmployee.isTeamLead = true;
        await leadEmployee.save();
      }
    }

    // Ensure Team Lead unique ID is generated and stored
    const leadUserObj = teamLeadUser ? await findActiveUserById(teamLeadUser) : null;
    const leadEmpObj = teamLeadEmployee ? await Employee.findById(teamLeadEmployee) : null;
    const teamLeadUniqueId = await ensureTeamLeadUniqueID({
      user: leadUserObj,
      employee: leadEmpObj,
      team,
    });

    console.log(`📊 Team Members: ${employeeIds.length} employees, ${internIds.length} interns, TL ID=${teamLeadUniqueId}`);

    // Keep Team membership and the employee's reporting references atomic.
    const session = await mongoose.startSession();
    let savedTeam;
    try {
      await session.withTransaction(async () => {
        const oldMemberIds = (team?.employees || []).map((id) => String(id));
        const removedEmployeeIds = oldMemberIds.filter(
          (id) => !employeeIds.includes(id)
        );
        const currentLeadConditions = [
          ...(teamLeadUser ? [{ teamLeadUser }] : []),
          ...(teamLeadEmployee ? [{ teamLeadEmployee }] : []),
        ];

        if (removedEmployeeIds.length && currentLeadConditions.length) {
          await Employee.updateMany(
            {
              _id: { $in: removedEmployeeIds },
              $or: currentLeadConditions,
            },
            {
              $set: {
                teamLeadUser: null,
                teamLeadEmployee: null,
                teamLeadId: "",
              },
            },
            { session }
          );
        }

        if (employeeIds.length) {
          await Employee.updateMany(
            { _id: { $in: employeeIds } },
            {
              $set: {
                teamLeadUser: teamLeadUser || null,
                teamLeadEmployee: teamLeadEmployee || null,
                teamLeadId: teamLeadUniqueId || "",
              },
            },
            { session }
          );
          await Team.updateMany(
            {
              _id: { $ne: team?._id || null },
              employees: { $in: employeeIds },
            },
            { $pull: { employees: { $in: employeeIds } } },
            { session }
          );
        }

        if (team) {
          team.name = name || team.name || "";
          team.teamLeadId = teamLeadUniqueId || team.teamLeadId || "";
          team.teamLeadUser = teamLeadUser || team.teamLeadUser;
          team.teamLeadEmployee = teamLeadEmployee || team.teamLeadEmployee;
          team.employees = employeeIds;
          team.interns = internIds;
          if (designers !== undefined) team.designers = designers;
          if (testers !== undefined) team.testers = testers;
          savedTeam = await team.save({ session });
        } else {
          savedTeam = new Team({
            name: name || "",
            teamLeadId: teamLeadUniqueId || "",
            teamLeadUser,
            teamLeadEmployee,
            employees: employeeIds,
            interns: internIds,
            designers: designers || [],
            testers: testers || [],
          });
          await savedTeam.save({ session });
        }
      });
    } finally {
      await session.endSession();
    }

    const affectedEmployees = await Employee.find({
      _id: {
        $in: [
          ...new Set([
            ...employeeIds,
            ...previouslyAssignedEmployees.map(({ id }) => String(id)),
          ]),
        ],
      },
    })
      .select("_id userID userId")
      .lean();
    const { invalidateUserCache } = require("../middleware/authenticate");
    invalidateUserCache(teamLeadUser);
    invalidateUserCache(teamLeadEmployee);
    affectedEmployees.forEach((affectedEmployee) => {
      invalidateUserCache(affectedEmployee._id);
      invalidateUserCache(affectedEmployee.userID || affectedEmployee.userId);
    });

    const assignedLead = [
      ...(savedTeam.teamLeadUser
        ? [{ id: savedTeam.teamLeadUser, kind: "user" }]
        : []),
      ...(savedTeam.teamLeadEmployee
        ? [{ id: savedTeam.teamLeadEmployee, kind: "employee" }]
        : []),
    ];
    await notifyNewAssignments({
      before: previouslyAssignedLead,
      after: assignedLead,
      action: "TEAM_LEAD_ASSIGNED",
      entityType: "Team",
      recordId: savedTeam._id,
      recordName: savedTeam.name,
    });
    await notifyNewAssignments({
      before: previouslyAssignedEmployees,
      after: employeeIds.map((id) => ({ id, kind: "employee" })),
      action: "TEAM_EMPLOYEE_ASSIGNED",
      entityType: "Team",
      recordId: savedTeam._id,
      recordName: savedTeam.name,
    });
    await notifyNewAssignments({
      before: previouslyAssignedInterns,
      after: internIds.map((id) => ({ id, kind: "user" })),
      action: "TEAM_INTERN_ASSIGNED",
      entityType: "Team",
      recordId: savedTeam._id,
      recordName: savedTeam.name,
    });

    const populatedTeam = await Team.findById(savedTeam._id)
      .populate('teamLeadUser', 'name email role uniqueID')
      .populate('teamLeadEmployee', 'firstName lastName email employeeID employeeCode profileImage profileImg')
      .populate('employees', 'firstName lastName email employeeID designation profileImage profileImg')
      .populate('interns', 'name email role uniqueID');

    return res.status(team ? 200 : 201).json({
      success: true,
      message: team ? "Team Updated Successfully" : "Team Created Successfully",
      data: populatedTeam,
    });

  } catch (error) {
    console.error("❌ Error in createOrUpdateTeam:", error);
    
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/*
=========================
REMOVE / UNASSIGN TEAM LEAD
=========================
*/

/**
 * PUT /api/team-lead/remove-team-lead
 * Body: { teamLeadId } — User _id or Employee _id of the team lead to remove.
 *
 * 1. Reverts User.role → "employee"
 * 2. Reverts Employee.isTeamLead → false
 * 3. Clears teamLeadUser / teamLeadEmployee from the Team document they lead.
 *    (Team document is NOT deleted — the team remains but is now lead-less.)
 */
exports.removeTeamLead = async (req, res) => {
  try {
    const { teamLeadId } = req.body;

    if (!teamLeadId) {
      return res.status(400).json({
        success: false,
        message: "teamLeadId is required",
      });
    }
 
    // ─── Resolve the User and Employee records ────────────────────────
    let leadUser = await findActiveUserById(teamLeadId);
    let leadEmployee = await Employee.findById(teamLeadId);

    // If the ID belongs to a User but no matching Employee was found by that ID,
    // look up the linked Employee record via userID.
    if (leadUser && !leadEmployee) {
      leadEmployee = await Employee.findOne({ userID: leadUser._id });
    }

    // If the ID belongs to an Employee but no matching User was found by that ID,
    // look up the linked User record via the Employee's userID field.
    if (!leadUser && leadEmployee && leadEmployee.userID) {
      leadUser = await findActiveUserById(leadEmployee.userID);
    }

    // Also try resolving by Employee.userID if still unresolved.
    if (!leadUser && !leadEmployee) {
      const empByUserId = await Employee.findOne({ userID: teamLeadId });
      if (empByUserId) {
        leadEmployee = empByUserId;
        if (empByUserId.userID) {
          leadUser = await findActiveUserById(empByUserId.userID);
        }
      }
    }

    if (!leadUser && !leadEmployee) {
      return res.status(404).json({
        success: false,
        message: "Team Lead not found. Please provide a valid User or Employee ID.",
      });
    }

    // Guard: only allow removing someone who is actually a team lead.
    const userIsTeamLead = leadUser && isTeamLeadRole(leadUser.role);
    const empIsTeamLead = leadEmployee && leadEmployee.isTeamLead;

    if (!userIsTeamLead && !empIsTeamLead) {
      return res.status(400).json({
        success: false,
        message: "The specified user is not currently assigned as a Team Lead.",
      });
    }

    // ─── 1. Revert User.role → "employee" ────────────────────────────
    if (leadUser && isTeamLeadRole(leadUser.role)) {
      leadUser.role = "employee";
      await leadUser.save();
      console.log(`✅ Reverted User ${leadUser._id} role to 'employee'`);
    }

    // ─── 2. Revert Employee.isTeamLead → false ───────────────────────
    if (leadEmployee && leadEmployee.isTeamLead) {
      leadEmployee.isTeamLead = false;
      // Clear Team Lead designation; fall back to generic 'Employee'
      if (
        leadEmployee.designation &&
        leadEmployee.designation.toLowerCase() === "team lead"
      ) {
        leadEmployee.designation = "Employee";
      }
      await leadEmployee.save();
      console.log(`✅ Reverted Employee ${leadEmployee._id} isTeamLead to false`);
    }

    // ─── 3. Delete the Team document(s) led by this team lead ────────
    // We delete the entire Team record rather than leaving it with null
    // teamLeadUser / teamLeadEmployee, which would create orphan documents.
    const teamQuery = [];
    if (leadUser) teamQuery.push({ teamLeadUser: leadUser._id });
    if (leadEmployee) teamQuery.push({ teamLeadEmployee: leadEmployee._id });

    const teamDeleteResult = await Team.deleteMany({ $or: teamQuery });
    console.log(
      `✅ Deleted ${teamDeleteResult.deletedCount} Team document(s) for removed team lead`
    );

    return res.status(200).json({
      success: true,
      message: "Team Lead removed successfully. Role reverted to employee.",
      data: {
        userId: leadUser?._id || null,
        employeeId: leadEmployee?._id || null,
        newRole: leadUser?.role || "employee",
        isTeamLead: leadEmployee?.isTeamLead || false,
        teamsDeleted: teamDeleteResult.deletedCount,
      },
    });
  } catch (error) {
    console.error("❌ Error in removeTeamLead:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/*
=========================
GET MY TEAM
=========================
*/

exports.getMyTeam = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.userId || req.user?.id;
    const userRole = normalizeRole(req.user?.role);
    const isAdmin = ["admin", "superadmin", "administrator"].includes(userRole);
    const isHr = ["hr", "hradmin", "hrmanager", "humanresources"].includes(userRole);
    const isCompanyManager = isAdmin || isHr;
    const isExplicitTeamLead =
      isTeamLeadRole(req.user?.role) || req.user?.isTeamLead === true;

    let employee = null;
    let hrCompanyIds = [];
    let hrEmployeeIds = [];
    let hrUserIds = [];
    let hrMemberIds = [];
    let hrTeamFilter = { _id: { $in: [] } };
    let hrUserCompanyFilter = { companyId: { $in: [] } };
    if (isHr) {
      const directoryScope = await resolveEmployeeDirectoryScope(req.user, {
        allowedRoles: ["hr"],
      });
      if (directoryScope.error) {
        return res.status(directoryScope.error.status).json({
          success: false,
          message: directoryScope.error.message,
        });
      }

      hrCompanyIds = directoryScope.unrestrictedCompanyIds
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .map((id) => new mongoose.Types.ObjectId(id));
      hrUserCompanyFilter = {
        $or: [
          { companyId: { $in: hrCompanyIds } },
          {
            companyAccess: {
              $elemMatch: {
                companyId: { $in: hrCompanyIds },
                isActive: { $ne: false },
              },
            },
          },
        ],
      };
      const employeeFilter = await excludeInactiveLinkedUsers({
        $and: [directoryScope.filter, getActiveEmployeeFilter()],
      });
      const [companyEmployees, companyUsers] = await Promise.all([
        Employee.find(employeeFilter)
          .select("_id userID userId user employeeID employeeCode")
          .lean(),
        User.find({
          $and: [
            hrUserCompanyFilter,
            {
              role: /^(employee|intern|team[\s_-]*lead|team[\s_-]*leader)$/i,
              isDeleted: { $ne: true },
              isArchived: { $ne: true },
              isHiddenFromOperations: { $ne: true },
              isDeactivated: { $ne: true },
              isActive: { $ne: false },
            },
          ],
        })
          .select("_id uniqueID")
          .lean(),
      ]);

      hrEmployeeIds = [...new Set(companyEmployees.map((item) => String(item._id)))];
      hrUserIds = [...new Set([
        ...companyUsers.map((item) => String(item._id)),
        ...companyEmployees.flatMap((item) =>
          [item.userID, item.userId, item.user].filter(Boolean).map(String)
        ),
      ])];
      hrMemberIds = [...new Set([
        ...hrEmployeeIds,
        ...hrUserIds,
      ])];

      const employeeObjectIds = hrEmployeeIds.map((id) => new mongoose.Types.ObjectId(id));
      const userObjectIds = hrUserIds
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .map((id) => new mongoose.Types.ObjectId(id));
      const allMemberObjectIds = hrMemberIds
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .map((id) => new mongoose.Types.ObjectId(id));
      const hrUniqueIds = [
        ...companyUsers.map((item) => item.uniqueID),
        ...companyEmployees.flatMap((item) => [item.employeeID, item.employeeCode]),
      ].filter(Boolean);
      const membershipConditions = [
        { teamLeadUser: { $in: userObjectIds } },
        { teamLead: { $in: userObjectIds } },
        { teamLeadEmployee: { $in: employeeObjectIds } },
        { employees: { $in: allMemberObjectIds } },
        { interns: { $in: userObjectIds } },
        { developers: { $in: userObjectIds } },
        { designers: { $in: userObjectIds } },
        { testers: { $in: userObjectIds } },
        { teamMembers: { $in: userObjectIds } },
      ];
      if (hrUniqueIds.length) {
        membershipConditions.push({ teamLeadId: { $in: hrUniqueIds } });
      }
      if (hrMemberIds.length) {
        hrTeamFilter = { $or: membershipConditions };
      }
    }

    if (!isCompanyManager && userId) {
      const identityConditions = [
        { userID: userId },
        { userId },
        ...(req.user?.email
          ? [{ email: String(req.user.email).trim().toLowerCase() }]
          : []),
      ];
      employee = await Employee.findOne({ $or: identityConditions });
    }

    const leadConditions = [
      ...(userId ? [{ teamLeadUser: userId }] : []),
      ...(employee?._id ? [{ teamLeadEmployee: employee._id }] : []),
    ];
    const assignedLeadTeam =
      !isCompanyManager && leadConditions.length
        ? await Team.findOne({ $or: leadConditions })
        : null;
    const isAssignedTeamLead =
      !isCompanyManager && (isExplicitTeamLead || Boolean(assignedLeadTeam));

    let teamFilter = {};
    if (isHr) {
      teamFilter = hrTeamFilter;
    } else if (!isCompanyManager && isAssignedTeamLead) {
      teamFilter = { $or: leadConditions };
    } else if (!isCompanyManager) {
      const memberConditions = [
        ...(employee?._id ? [{ employees: employee._id }] : []),
        ...(userId
          ? [
              { employees: userId },
              { interns: userId },
              { developers: userId },
              { designers: userId },
              { testers: userId },
              { teamMembers: userId },
            ]
          : []),
      ];
      teamFilter = memberConditions.length
        ? { $or: memberConditions }
        : { _id: { $in: [] } };
    }

    // Fetch all teams with populated data
    const teams = await Team.find(teamFilter)
      .populate({
        path: "teamLeadUser",
        select: "name email role uniqueID",
        match: isHr
          ? {
              _id: { $in: hrUserIds },
              ...hrUserCompanyFilter,
              isDeleted: { $ne: true },
            }
          : { isDeleted: { $ne: true } },
      })
      .populate({
        path: "teamLeadEmployee",
        select: "firstName lastName email mobile employeeID employeeCode designation department isTeamLead",
        match: isHr
          ? { _id: { $in: hrEmployeeIds }, companyId: { $in: hrCompanyIds } }
          : undefined,
        populate: {
          path: "department",
          select: "name departmentName",
        },
      })
      .populate({
        path: "interns",
        select: "name email role uniqueID employeeID",
        match: isHr
          ? {
              _id: { $in: hrUserIds },
              ...hrUserCompanyFilter,
              isDeleted: { $ne: true },
            }
          : { isDeleted: { $ne: true } },
      })
      .populate({
        path: "developers designers testers teamMembers",
        select: "name email role uniqueID employeeID",
        match: isHr
          ? {
              _id: { $in: hrUserIds },
              ...hrUserCompanyFilter,
              isDeleted: { $ne: true },
            }
          : { isDeleted: { $ne: true } },
      })
      .populate({
        path: "employees",
        select: "firstName lastName email employeeID employeeCode userID userId user designation department",
        match: isHr
          ? { _id: { $in: hrEmployeeIds }, companyId: { $in: hrCompanyIds } }
          : undefined,
        populate: {
          path: "department",
          select: "name departmentName",
        },
      });

    if (!teams.length) {
      return res.status(200).json({
        success: true,
        total: 0,
        data: [],
      });
    }

    // Process and format the data
    const data = await Promise.all(
      teams.map(async (team) => {
        const leadUser = team.teamLeadUser;
        const leadEmployee = team.teamLeadEmployee;
        const tlUniqueId =
          leadUser?.uniqueID ||
          leadEmployee?.employeeID ||
          leadEmployee?.employeeCode ||
          team.teamLeadId ||
          "";

        // Determine the correct role
        let role = "team lead";
        if (leadUser) {
          role = leadUser.role || "team lead";
        } else if (leadEmployee?.isTeamLead) {
          role = "team lead";
        }

        const employeeMembers = new Map();
        [
          ...(team.developers || []),
          ...(team.designers || []),
          ...(team.testers || []),
          ...(team.teamMembers || []),
          ...(team.employees || []),
        ].forEach((member) => {
          if (!member?._id) return;
          const linkedUserId = member.userID || member.userId || member.user;
          const canonicalId = String(linkedUserId?._id || linkedUserId || member._id);
          employeeMembers.set(canonicalId, member);
        });
        const formattedEmployees = [...employeeMembers.values()].map((emp) => ({
          _id: emp._id,
          name:
            `${emp.firstName || ""} ${emp.lastName || ""}`.trim() ||
            emp.name ||
            "Unnamed",
          email: emp.email || "",
          designation: emp.designation || "",
          employeeID: emp.employeeID || emp.uniqueID || "",
        }));

        return {
          _id: team._id,
          name: team.name || "",
          teamLeadId: tlUniqueId || team.teamLeadId || "",
          teamLead: {
            userId: leadUser?._id || null,
            employeeId: leadEmployee?._id || null,
            name: leadUser?.name || 
                  `${leadEmployee?.firstName || ""} ${leadEmployee?.lastName || ""}`.trim() ||
                  "Unnamed",
            email: leadUser?.email || leadEmployee?.email || "",
            role: role,
            uniqueID: leadUser?.uniqueID || tlUniqueId || "",
            teamLeadId: tlUniqueId || team.teamLeadId || "",
            employeeID: leadEmployee?.employeeID || leadEmployee?.employeeCode || tlUniqueId || "",
            designation: leadEmployee?.designation || "",
            department: leadEmployee?.department || null,
          },
          interns: [...new Map((team.interns || [])
            .filter((intern) => intern?._id)
            .map((intern) => [String(intern._id), intern])).values()].map((intern) => ({
            _id: intern._id,
            name: intern.name || "",
            email: intern.email || "",
            role: intern.role,
            uniqueID: intern.uniqueID,
            employeeID: intern.employeeID || "",
          })) || [],
          employees: formattedEmployees,
          totalInterns: new Set((team.interns || [])
            .filter((intern) => intern?._id)
            .map((intern) => String(intern._id))).size,
          totalEmployees: formattedEmployees.length,
          createdAt: team.createdAt,
        };
      })
    );

    // Filter out admin users
    const filteredData = data.filter((item) => {
      const role = item.teamLead?.role?.toLowerCase().trim() || "";
      return role !== "admin";
    });

    return res.status(200).json({
      success: true,
      total: filteredData.length,
      data: filteredData
    });

  } catch (error) {
    console.error("Error in getMyTeam:", error);
    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

/*
=========================
GET REPORTS
=========================
*/

exports.getReports =
  async (req, res) => {
    try {
      const teamIds =
        await getTeamIds(
          req.user._id
        );

      if (
        !teamIds
      ) {
        return res
          .status(404)
          .json({
            success:
              false,
            message:
              "No team found",
          });
      }

      const reports =
        await DailyReport.find(
          {
            userId: {
              $in:
                teamIds,
            },
          }
        )
          .populate(
            "userId",
            "name email"
          )
          .sort({
            createdAt:
              -1,
          });

      return res
        .status(200)
        .json({
          success:
            true,
          data:
            reports,
        });
    } catch (
      error
    ) {
      return res
        .status(500)
        .json({
          success:
            false,
          message:
            error.message,
        });
    }
  };


/*
=========================
TEAM LEAD DEDUCTIONS MANAGEMENT
=========================
*/
exports.getTeamDeductions = async (req, res) => {
  try {
    const { month, year, status } = req.query;
    const EmployeeDeduction = require("../models/EmployeeDeduction");
    const query = await getTeamMemberDeductionQuery(req.user);

    if (month) query.month = Number(month);
    if (year) query.year = Number(year);
    if (status) query.status = status;

    const deductions = await EmployeeDeduction.find(query)
      .populate("employeeId userId", "name email uniqueID department profileImage profileImg")
      .populate("deductionMasterId", "name code category isLegallyPermissible")
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      count: deductions.length,
      data: deductions,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.approveTeamDeduction = async (req, res) => {
  try {
    const { id } = req.params;
    const { comments = "Approved by Team Lead" } = req.body;
    const EmployeeDeduction = require("../models/EmployeeDeduction");
    const { logDeductionAudit } = require("../services/deduction.service");

    const deduction = await EmployeeDeduction.findById(id);
    if (!deduction) {
      return res.status(404).json({ success: false, message: "Deduction not found" });
    }

    if (deduction.isLocked) {
      return res.status(409).json({ success: false, message: "Cannot modify locked deduction record" });
    }

    const prev = deduction.status;
    deduction.status = "Approved";
    deduction.approvedAt = new Date();
    deduction.approvedBy = req.user._id;
    deduction.rejectionReason = "";

    deduction.approvalHistory.push({
      status: "Approved",
      actionBy: req.user._id,
      actionByName: req.user.name,
      actionRole: "Team Lead",
      actionDate: new Date(),
      comments,
      previousStatus: prev,
    });

    await deduction.save();

    await logDeductionAudit(
      req,
      "TEAM_LEAD_APPROVE_DEDUCTION",
      deduction,
      `Team Lead ${req.user.name} approved deduction ${deduction.deductionRecordId}`
    );

    return res.status(200).json({
      success: true,
      message: "Deduction approved successfully",
      data: deduction,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.rejectTeamDeduction = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason = "Rejected by Team Lead" } = req.body;
    const EmployeeDeduction = require("../models/EmployeeDeduction");
    const { logDeductionAudit } = require("../services/deduction.service");

    const deduction = await EmployeeDeduction.findById(id);
    if (!deduction) {
      return res.status(404).json({ success: false, message: "Deduction not found" });
    }

    if (deduction.isLocked) {
      return res.status(409).json({ success: false, message: "Cannot reject locked deduction record" });
    }

    const prev = deduction.status;
    deduction.status = "Rejected";
    deduction.rejectionReason = reason;

    deduction.approvalHistory.push({
      status: "Rejected",
      actionBy: req.user._id,
      actionByName: req.user.name,
      actionRole: "Team Lead",
      actionDate: new Date(),
      comments: reason,
      previousStatus: prev,
    });

    await deduction.save();

    await logDeductionAudit(
      req,
      "TEAM_LEAD_REJECT_DEDUCTION",
      deduction,
      `Team Lead ${req.user.name} rejected deduction ${deduction.deductionRecordId}. Reason: ${reason}`
    );

    return res.status(200).json({
      success: true,
      message: "Deduction rejected successfully",
      data: deduction,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
