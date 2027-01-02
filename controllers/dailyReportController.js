const mongoose = require("mongoose");
const DailyReport = require("../models/DailyReport");
const DailyReportComment = require("../models/DailyReportComment");
const Employee = require("../models/Employee");
const User = require("../models/User");
const { resolveDailyReportCompanyId } = require("../services/dailyReportScope.service");
const { getEmployeeIdentityIds, normalizeRole } = require("../utils/employeeScope");
const { parsePagination, paginationMetadata } = require("../utils/pagination");
try { require("../models/projectModel"); } catch (e) {} 
try { require("../models/taskModel"); } catch (e) {}

const parseHoursWorked = (val) => {
  if (val === undefined || val === null || val === "") return null;
  if (typeof val === "number") {
    return isNaN(val) ? null : Math.round(val * 100) / 100;
  } 
  if (typeof val === "string") {
    const trimmed = val.trim().replace(",", ".");
    if (trimmed.includes(":")) {
      const parts = trimmed.split(":");
      const h = parseFloat(parts[0]) || 0;
      const m = parseFloat(parts[1]) || 0;
      return parseFloat(h + "." + (m < 10 ? "0" + m : m));
    }
    const num = parseFloat(trimmed);
    return isNaN(num) ? null : Math.round(num * 100) / 100;
  }
  return null;
};

exports.parseHoursWorked = parseHoursWorked;

const isSelfScopedRole = (user) =>
  ["employee", "intern"].includes(normalizeRole(user?.role));

// ==========================
// CREATE DAILY REPORT / COMMENT
// ========================== 
exports.createDailyReport =
  async (req, res) => {
    try { 
      console.log(
        "BODY ===>",
        req.body
      ); 
 
      const {
        employeeId,
        projectId,
        otherProjectName,
        todaysWork,
        pendingWork,
        tomorrowPlan,
        issuesFaced,
        hoursWorked,
        taskReferences,
        remarks,

        // comment fields
        dailyReportId,
        commentBy,
        comment,
      } = req.body;

      const selfScoped = isSelfScopedRole(req.user);
      const employeeIdentityIds = selfScoped
        ? await getEmployeeIdentityIds(req.user)
        : [];
      if (selfScoped && employeeId && !employeeIdentityIds.includes(String(employeeId))) {
        return res.status(403).json({
          success: false,
          message: "You can only access your own daily reports",
        });
      }

      // ==================================
      // COMMENT SAVE FLOW
      // ==================================
      if (dailyReportId) {
        const report =
          await DailyReport.findById(
            dailyReportId
          );

        if (!report) {
          return res.status(404).json({
            success: false,
            message:
              "Daily report not found",
          });
        }

        if (selfScoped && !employeeIdentityIds.includes(String(report.employeeId))) {
          return res.status(404).json({
            success: false,
            message: "Daily report not found",
          });
        }

        const savedComment =
          await DailyReportComment.create(
            {
              dailyReportId,
              commentBy: selfScoped ? req.user._id : commentBy,
              comment,
            }
          );

        const reportData =
          await DailyReport.findById(
            dailyReportId
          )
            .populate(
              "employeeId"
            )
            .populate(
              "projectId"
            )
            .populate(
              "taskReferences"
            );

        return res.status(201).json({
          success: true,
          message:
            "Comment added successfully",
          dailyReport:
            reportData,
          comment:
            savedComment,
        });
      }

      // ==================================
      // DAILY REPORT CREATE FLOW
      // ==================================
      const shouldCreateReport = req.body.submit === true || req.body.submit === "true";

      if (!shouldCreateReport) {
        return res.status(400).json({
          success: false,
          message:
            "Daily report creation is disabled by default. Please send submit: true to save the report.",
        });
      }

      const parsedHours = parseHoursWorked(hoursWorked);
      const isOtherProject =
        String(projectId || "").trim().toLowerCase() === "other" ||
        (!projectId && Boolean(String(otherProjectName || "").trim()));
      const normalizedOtherProjectName = String(otherProjectName || "").trim();
      const hasProjectId = Boolean(projectId) && !isOtherProject;

      if (
        !employeeId ||
        !todaysWork ||
        parsedHours === null ||
        isNaN(parsedHours) ||
        (!hasProjectId && (!isOtherProject || !normalizedOtherProjectName))
      ) {
        return res.status(400).json({
          success: false,
          message:
            "employeeId, project (or otherProjectName), todaysWork and hoursWorked are required",
        });
      }

      if (hasProjectId && !mongoose.Types.ObjectId.isValid(projectId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid projectId",
        });
      }

      const report =
        await DailyReport.create({
          employeeId: selfScoped ? req.user._id : employeeId,
          companyId: await resolveDailyReportCompanyId(
            selfScoped ? req.user._id : employeeId,
            req.user
          ),
          projectId: hasProjectId ? projectId : null,
          otherProjectName: isOtherProject ? normalizedOtherProjectName : undefined,
          todaysWork,
          pendingWork,
          tomorrowPlan,
          issuesFaced,
          hoursWorked: parsedHours,
          taskReferences:
            taskReferences || [],
          remarks,
          status: req.body.status || "Pending",
          reportDate: req.body.reportDate || new Date(),
        });

      const { notify } = require('../utils/sendNotification');
      notify({
        userId: req.user?._id,
        companyId: req.user?.companyId,
        type: 'DAILY_REPORT_CREATED',
        title: 'Daily Report Submitted',
        message: `Daily report for ${new Date(report.reportDate).toLocaleDateString()} submitted successfully.`,
        meta: { reportId: report._id.toString() }
      });

      return res.status(201).json({
        success: true,
        message:
          "Daily report created successfully",
        data: report,
        report,
      });
    } catch (error) {
      console.log(
        "ERROR ===>",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          error.message,
      });
    }
  };

const getTeamMemberIdsForLead = async (leadId) => {
  if (!leadId || !mongoose.Types.ObjectId.isValid(leadId)) {
    return { userIds: [], employeeIds: [], allIds: [] };
  }

  const Team = require("../models/Team");
  const User = require("../models/User");
  const Employee = require("../models/Employee");

  const userIds = new Set();
  const employeeIds = new Set();

  const user = await User.findById(leadId).select("_id").lean();
  const employee = await Employee.findById(leadId).select("_id userID userId").lean();

  if (user) userIds.add(user._id.toString());
  if (employee) {
    employeeIds.add(employee._id.toString());
    if (employee.userID) userIds.add(employee.userID.toString());
    if (employee.userId) userIds.add(employee.userId.toString());
  }

  if (!employee && user) {
    const linkedEmp = await Employee.findOne({
      $or: [{ userID: user._id }, { userId: user._id }]
    }).select("_id").lean();
    if (linkedEmp) employeeIds.add(linkedEmp._id.toString());
  }

  const leadUserObjectIds = Array.from(userIds).map(id => new mongoose.Types.ObjectId(id));
  const leadEmpObjectIds = Array.from(employeeIds).map(id => new mongoose.Types.ObjectId(id));

  const teams = await Team.find({
    $or: [
      { teamLeadUser: { $in: leadUserObjectIds } },
      { teamLeadEmployee: { $in: leadEmpObjectIds } },
      { teamLeadUser: leadId },
      { teamLeadEmployee: leadId }
    ]
  }).lean();

  const memberUserIds = new Set(userIds);
  const memberEmployeeIds = new Set(employeeIds);

  for (const team of teams) {
    const rawMembers = [
      ...(team.employees || []),
      ...(team.interns || []),
      ...(team.developers || []),
      ...(team.designers || []),
      ...(team.testers || [])
    ];

    for (const memberId of rawMembers) {
      if (!memberId) continue;
      const strId = memberId.toString();

      const empDoc = await Employee.findById(memberId).select("_id userID userId").lean();
      if (empDoc) {
        memberEmployeeIds.add(empDoc._id.toString());
        if (empDoc.userID) memberUserIds.add(empDoc.userID.toString());
        if (empDoc.userId) memberUserIds.add(empDoc.userId.toString());
      } else {
        memberUserIds.add(strId);
      }
    }
  }

  const directSubordinates = await Employee.find({
    $or: [
      { teamLeadUser: { $in: leadUserObjectIds } },
      { teamLeadEmployee: { $in: leadEmpObjectIds } }
    ]
  }).select("_id userID userId").lean();

  for (const sub of directSubordinates) {
    memberEmployeeIds.add(sub._id.toString());
    if (sub.userID) memberUserIds.add(sub.userID.toString());
    if (sub.userId) memberUserIds.add(sub.userId.toString());
  }

  const combined = Array.from(new Set([...memberUserIds, ...memberEmployeeIds]));

  return {
    userIds: Array.from(memberUserIds),
    employeeIds: Array.from(memberEmployeeIds),
    allIds: combined
  };
};

// ==========================
// GET ALL DAILY REPORTS
// ==========================
exports.getAllDailyReports = async (req, res) => {
  try {
    const { teamLeadId, employeeId, projectId, status } = req.query;
    const pagination = parsePagination(req.query);
    if (pagination.error) {
      return res.status(400).json({ success: false, message: pagination.error });
    }

    let filter = {};

    const currentUser = req.user || null;
    const currentUserId = currentUser ? currentUser._id.toString() : null;
    const userRole = normalizeRole(currentUser?.role);
    const selfScoped = isSelfScopedRole(currentUser);

    const isTLRole = ['teamlead', 'teamleader', 'tl'].includes(userRole);
    const isCompanyManager = ['admin', 'administrator', 'superadmin', 'superadministrator', 'hr', 'hradmin', 'hrmanager', 'humanresources'].includes(userRole);
    const targetLeadId = isTLRole ? currentUserId : teamLeadId;

    let isTeamLeadFilterApplied = false;

    if (employeeId && !mongoose.Types.ObjectId.isValid(employeeId)) {
      return res.status(400).json({ success: false, message: "Invalid employeeId" });
    }
    if (projectId && !mongoose.Types.ObjectId.isValid(projectId)) {
      return res.status(400).json({ success: false, message: "Invalid projectId" });
    }
    if (teamLeadId && !mongoose.Types.ObjectId.isValid(teamLeadId)) {
      return res.status(400).json({ success: false, message: "Invalid teamLeadId" });
    }

    if (selfScoped) {
      const employeeIdentityIds = await getEmployeeIdentityIds(currentUser);
      if (employeeId && !employeeIdentityIds.includes(String(employeeId))) {
        return res.status(403).json({
          success: false,
          message: "You can only access your own daily reports",
        });
      }
      filter.employeeId = {
        $in: employeeIdentityIds
          .filter((id) => mongoose.Types.ObjectId.isValid(id))
          .map((id) => new mongoose.Types.ObjectId(id)),
      };
    } else if (isTLRole || targetLeadId) {
      const leadMembers = await getTeamMemberIdsForLead(targetLeadId);
      isTeamLeadFilterApplied = true;
      const objectIdList = leadMembers.allIds
        .filter(id => mongoose.Types.ObjectId.isValid(id))
        .map(id => new mongoose.Types.ObjectId(id));
      filter.employeeId = { $in: objectIdList };
    }

    if (!isTeamLeadFilterApplied && employeeId) {
      filter.employeeId = new mongoose.Types.ObjectId(employeeId);
    }

    if (projectId) {
      filter.projectId = new mongoose.Types.ObjectId(projectId);
    }

    if (status) {
      filter.status = status;
    }

    if (isCompanyManager) {
      const companyId = currentUser.companyId || req.company?._id;
      if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
        return res.status(403).json({
          success: false,
          message: "A valid company scope is required to view daily reports",
        });
      }
      const companyObjectId = new mongoose.Types.ObjectId(String(companyId));
      const [companyUsers, companyEmployees] = await Promise.all([
        User.find({ companyId: companyObjectId }).select("_id").lean(),
        Employee.find({ companyId: companyObjectId }).select("_id userID userId user").lean(),
      ]);
      const companyEmployeeIds = [...new Set([
        ...companyUsers.map((user) => String(user._id)),
        ...companyEmployees.flatMap((employee) => [
          employee._id,
          employee.userID,
          employee.userId,
          employee.user,
        ].filter(Boolean).map(String)),
      ])]
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .map((id) => new mongoose.Types.ObjectId(id));
      filter = {
        $and: [
          filter,
          {
            $or: [
              { companyId: companyObjectId },
              {
                $and: [
                  { $or: [{ companyId: null }, { companyId: { $exists: false } }] },
                  { employeeId: { $in: companyEmployeeIds } },
                ],
              },
            ],
          },
        ],
      };
    } else if (!selfScoped && !isTLRole) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to view daily reports",
      });
    }

    const [reports, total] = await Promise.all([
      DailyReport.find(filter)
      .populate({
        path: "employeeId",
        select: "name role email firstName lastName customerName profileImage profileImg",
      })
      .populate({
        path: "projectId",
        select: "projectName",
      })
      .populate({
        path: "taskReferences",
        model: "Task",
        select: "taskTitle status progress projectId",
      })
      .sort({
        createdAt: -1,
      })
      .skip(pagination.skip)
      .limit(pagination.limit),
      DailyReport.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      count: total,
      isFilteredByTeamLead: isTeamLeadFilterApplied,
      data: reports,
      pagination: paginationMetadata(pagination, total),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getAdminDailyReports = async (req, res) => {
  try {
    const pagination = parsePagination(req.query);
    if (pagination.error) {
      return res.status(400).json({ success: false, message: pagination.error });
    }

    const companyId = req.user?.companyId;
    if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
      return res.status(403).json({
        success: false,
        message: "A valid company scope is required to view daily reports",
      });
    }

    const [companyUsers, companyEmployees] = await Promise.all([
      User.find({ companyId }).select("_id").lean(),
      Employee.find({ companyId }).select("_id userID userId").lean(),
    ]);
    const employeeIds = new Set(companyUsers.map((user) => String(user._id)));
    companyEmployees.forEach((employee) => {
      employeeIds.add(String(employee._id));
      if (employee.userID) employeeIds.add(String(employee.userID));
      if (employee.userId) employeeIds.add(String(employee.userId));
    });

    const reportScope = [{ companyId }];
    if (employeeIds.size) {
      reportScope.push({
        employeeId: {
          $in: [...employeeIds].map((id) => new mongoose.Types.ObjectId(id)),
        },
      });
    }

    const reportFilter = { $or: reportScope };
    const [reports, total] = await Promise.all([
      DailyReport.find(reportFilter)
      .populate({
        path: "employeeId",
        select: "name role email firstName lastName customerName profileImage profileImg",
      })
      .populate({ path: "projectId", select: "projectName" })
      .populate({
        path: "taskReferences",
        model: "Task",
        select: "taskTitle status progress projectId",
      })
      .sort({ reportDate: -1, createdAt: -1 })
      .skip(pagination.skip)
      .limit(pagination.limit)
      .lean(),
      DailyReport.countDocuments(reportFilter),
    ]);

    return res.status(200).json({
      success: true,
      count: total,
      data: reports,
      pagination: paginationMetadata(pagination, total),
    });
  } catch (error) {
    console.error("Admin daily reports:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch daily reports",
    });
  }
};


exports.getTeamLeadDailyReports = async (req, res) => {
  try {
    const pagination = parsePagination(req.query);
    if (pagination.error) {
      return res.status(400).json({ success: false, message: pagination.error });
    }

    // 1. Get logged-in Team Lead from token
    const loggedInUserId = String(
      req.user?._id || req.user?.id || req.user?.userId || ""
    );

    if (!loggedInUserId) {
      return res.status(401).json({
        success: false,
        message: "Team Lead token is missing or invalid",
      });
    }

    // 2. Find Team Lead's Employee record
    const leadConditions = [
      { userID: loggedInUserId },
      { userId: loggedInUserId },
    ];

    if (mongoose.Types.ObjectId.isValid(loggedInUserId)) {
      leadConditions.push({ _id: loggedInUserId });
    }

    const leadEmployee = await Employee.findOne({
      $or: leadConditions,
    })
      .select("_id userID userId")
      .lean();

    // 3. Get employees assigned to this Team Lead
    const teamMembers = await getTeamMemberIdsForLead(
      loggedInUserId
    );

    const rawMemberIds = [
      ...new Set(
        (teamMembers?.allIds || []).map(String)
      ),
    ];

    // Exclude Team Lead itself
    const excludedIds = new Set([loggedInUserId]);

    if (leadEmployee) {
      excludedIds.add(String(leadEmployee._id));

      if (leadEmployee.userID) {
        excludedIds.add(String(leadEmployee.userID));
      }

      if (leadEmployee.userId) {
        excludedIds.add(String(leadEmployee.userId));
      }
    }

    const memberIds = rawMemberIds.filter(
      (id) => id && !excludedIds.has(id)
    );

    // 4. Resolve both Employee._id and user IDs
    const validObjectIds = memberIds
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    const employeeConditions = [];

    if (validObjectIds.length) {
      employeeConditions.push({
        _id: { $in: validObjectIds },
      });
    }

    if (memberIds.length) {
      employeeConditions.push(
        { userID: { $in: memberIds } },
        { userId: { $in: memberIds } }
      );
    }

    const employees = employeeConditions.length
      ? await Employee.find({
          $or: employeeConditions,
        })
          .select("_id userID userId")
          .lean()
      : [];

    // Combine IDs from the assignment helper and resolved records
    const reportEmployeeIds = new Set();

    for (const employee of employees) {
      const id = String(employee._id);

      if (!excludedIds.has(id)) {
        reportEmployeeIds.add(id);
      }
    }

    // If assigned IDs are actual Employee ObjectIds, retain them too.
    for (const id of memberIds) {
      if (
        mongoose.Types.ObjectId.isValid(id) &&
        !excludedIds.has(id)
      ) {
        reportEmployeeIds.add(id);
      }
    }

    const reportIds = [...reportEmployeeIds].map(
      (id) => new mongoose.Types.ObjectId(id)
    );

    console.log("Logged-in TL:", loggedInUserId);
    console.log("TL Employee:", leadEmployee?._id);
    console.log("Assigned IDs:", rawMemberIds);
    console.log("Resolved Employees:", employees.length);
    console.log("Report Employee IDs:", reportIds.map(String));

    if (!reportIds.length) {
      return res.status(200).json({
        success: true,
        count: 0,
        message:
          "No assigned employee IDs resolved. Check the Team Lead assignment mapping.",
        data: [],
      });
    }

    // 5. Fetch daily reports for assigned employees
    const reportFilter = {
      employeeId: { $in: reportIds },
    };
    const [reports, total] = await Promise.all([
      DailyReport.find(reportFilter)
      .populate({
        path: "employeeId",
        select: "name role email firstName lastName profileImage profileImg",
      })
      .populate({
        path: "projectId",
        select: "projectName",
      })
      .populate({
        path: "taskReferences",
        model: "Task",
        select: "taskTitle status progress projectId",
      })
      .sort({ createdAt: -1 })
      .skip(pagination.skip)
      .limit(pagination.limit)
      .lean(),
      DailyReport.countDocuments(reportFilter),
    ]);

    return res.status(200).json({
      success: true,
      count: total,
      data: reports,
      pagination: paginationMetadata(pagination, total),
    });
  } catch (error) {
    console.error("Team Lead Daily Reports:", error);

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ==========================
// GET SINGLE DAILY REPORT
// ==========================
exports.getSingleDailyReport =
  async (req, res) => {
    try {
      const { id } = req.params;

      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid daily report id",
        });
      }

      const selfScoped = isSelfScopedRole(req.user);
      const employeeIdentityIds = selfScoped
        ? await getEmployeeIdentityIds(req.user)
        : [];
      const reportFilter = selfScoped
        ? {
            _id: id,
            employeeId: {
              $in: employeeIdentityIds
                .filter((identityId) => mongoose.Types.ObjectId.isValid(identityId))
                .map((identityId) => new mongoose.Types.ObjectId(identityId)),
            },
          }
        : { _id: id };
      const report = await DailyReport.findOne(reportFilter)
        .populate("employeeId")
        .populate("projectId")
        .populate({
          path: "taskReferences",
          model: "Task",
          select: "taskTitle status progress projectId",
        })
        .populate("reviewedBy");

      if (!report) {
        return res.status(404).json({
          success: false,
          message: "Daily report not found",
        });
      }

      const comments = await DailyReportComment.find({
        dailyReportId: id,
      })
        .populate("commentBy")
        .sort({ createdAt: -1 });

      return res.status(200).json({
        success: true,
        data: report,
        report,
        dailyReport: report,
        comments,
        totalComments: comments.length,
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  };

// ==========================
// UPDATE REPORT STATUS
// ==========================
exports.updateReportStatus =
  async (req, res) => {
    try {
      const {
        status,
        reviewedBy,
        comment,
      } = req.body;

      const report =
        await DailyReport.findById(
          req.params.id
        );

      if (!report) {
        return res.status(404).json({
          success: false,
          message:
            "Report not found",
        });
      }

      report.status =
        status;
      report.reviewedBy =
        reviewedBy;
      report.reviewedAt =
        new Date();

      await report.save();

      if (
        comment &&
        reviewedBy
      ) {
        await DailyReportComment.create(
          {
            dailyReportId:
              report._id,
            commentBy:
              reviewedBy,
            comment,
          }
        );
      }

      return res.status(200).json({
        success: true,
        message:
          "Status updated successfully",
        data: report,
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message:
          error.message,
      });
    }
  };

// ==========================
// ADD COMMENT
// ==========================
exports.addComment =
  async (req, res) => {
    try {
      const {
        commentBy,
        comment,
      } = req.body;

      if (isSelfScopedRole(req.user)) {
        const employeeIdentityIds = await getEmployeeIdentityIds(req.user);
        const report = await DailyReport.findOne({
          _id: req.params.id,
          employeeId: {
            $in: employeeIdentityIds
              .filter((identityId) => mongoose.Types.ObjectId.isValid(identityId))
              .map((identityId) => new mongoose.Types.ObjectId(identityId)),
          },
        }).select("_id");
        if (!report) {
          return res.status(404).json({
            success: false,
            message: "Daily report not found",
          });
        }
      }

      const savedComment =
        await DailyReportComment.create(
          {
            dailyReportId:
              req.params.id,
            commentBy: isSelfScopedRole(req.user) ? req.user._id : commentBy,
            comment,
          }
        );

      return res.status(201).json({
        success: true,
        data:
          savedComment,
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message:
          error.message,
      });
    }
  };

// ==========================
// DELETE DAILY REPORT
// ==========================
exports.deleteDailyReport =
  async (req, res) => {
    try {
      await DailyReport.findByIdAndDelete(
        req.params.id
      );

      await DailyReportComment.deleteMany(
        {
          dailyReportId:
            req.params.id,
        }
      );

      return res.status(200).json({
        success: true,
        message:
          "Deleted successfully",
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message:
          error.message,
      });
    }
  };

// ==========================
// UPDATE DAILY REPORT
// ==========================
exports.updateDailyReport = async (req, res) => {
  try {
    const { id } = req.params;

    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid daily report id",
      });
    }

    const report = await DailyReport.findById(id);

    if (!report) {
      return res.status(404).json({
        success: false,
        message: "Daily report not found",
      });
    }

    const {
      todaysWork,
      pendingWork,
      tomorrowPlan,
      issuesFaced,
      hoursWorked,
      taskReferences,
      remarks,
      status,
      projectId,
      otherProjectName,
      reportDate,
    } = req.body;

    if (todaysWork !== undefined) report.todaysWork = todaysWork;
    if (pendingWork !== undefined) report.pendingWork = pendingWork;
    if (tomorrowPlan !== undefined) report.tomorrowPlan = tomorrowPlan;
    if (issuesFaced !== undefined) report.issuesFaced = issuesFaced;
    if (remarks !== undefined) report.remarks = remarks;
    if (status !== undefined) report.status = status;
    if (projectId !== undefined || otherProjectName !== undefined) {
      const isOtherProject =
        String(projectId || "").trim().toLowerCase() === "other" ||
        (!projectId && otherProjectName !== undefined);
      const normalizedOtherProjectName = String(otherProjectName || "").trim();

      if (isOtherProject) {
        if (!normalizedOtherProjectName) {
          return res.status(400).json({
            success: false,
            message: "otherProjectName is required when project is Other",
          });
        }
        report.projectId = null;
        report.otherProjectName = normalizedOtherProjectName;
      } else {
        if (!projectId || !mongoose.Types.ObjectId.isValid(projectId)) {
          return res.status(400).json({
            success: false,
            message: "A valid projectId is required",
          });
        }
        report.projectId = projectId;
        report.otherProjectName = undefined;
      }
    }
    if (taskReferences !== undefined) report.taskReferences = taskReferences;
    if (reportDate !== undefined) report.reportDate = reportDate;

    if (hoursWorked !== undefined && hoursWorked !== null && hoursWorked !== "") {
      const parsed = parseHoursWorked(hoursWorked);
      if (parsed === null || isNaN(parsed)) {
        return res.status(400).json({
          success: false,
          message: "Invalid hoursWorked value",
        });
      }
      report.hoursWorked = parsed;
    }

    await report.save();

    const populated = await DailyReport.findById(id)
      .populate("employeeId")
      .populate("projectId")
      .populate({
        path: "taskReferences",
        model: "Task",
        select: "taskTitle status progress projectId",
      });

    return res.status(200).json({
      success: true,
      message: "Daily report updated successfully",
      data: populated || report,
      report: populated || report,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
