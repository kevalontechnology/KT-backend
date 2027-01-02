const User = require("../models/User");
const Employee = require("../models/Employee");
const { excludeArchivedEmployeeUsers } = require("../services/employeeArchive.service");
const Attendance = require("../models/Attendance");
const Session = require("../models/Session");
const Screenshot = require("../models/Screenshot");
const MonitoringSettings = require("../models/MonitoringSettings");
const { recordAuditEvent } = require("../services/auditLog.service");
const InactivityEvent = require("../models/InactivityEvent");
const TaskManagement = require("../models/taskModel");
const DailyReport = require("../models/DailyReport");
const { resolveDailyReportCompanyId } = require("../services/dailyReportScope.service");
const Leave = require("../models/Leave");
const LeaveBalance = require("../models/LeaveBalance");
const Holiday = require("../models/Holiday");
const Notification = require("../models/notification");
const { notifyAutoCheckoutSuccess } = require("../utils/attendanceNotifications");
const Project = require("../models/Project");
const crypto = require("crypto");
const { sanitizeTaskWithAttachments } = require("./taskManagementController");
const {
  validateAttendanceGeofence,
  AUTO_CHECKOUT_RADIUS_METERS,
  GEOFENCE_AUTO_CHECKOUT_DELAY_SECONDS,
  GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
  LOCATION_FETCH_INTERVAL_SECONDS,
  isBreakStartActive,
  isWebAttendanceRequest,
} = require("../utils/geofence");
const { getOfficeRadiusForUser } = require("../services/officeGeofence.service");
const {
  calculateWorkingLeaveDays,
  normalizeLeaveDuration,
  toDateString,
  validateLeaveDateRange,
} = require("../utils/leaveUtils");
const { getTeamLeadForUser } = require("../utils/teamLeadLookup");
const { calculateBreakTimerState } = require("./attendanceController");
const {
  buildAttendanceTimeline,
  getRecordedCheckInTime,
  getActualCheckInTime,
  resolveEffectiveAttendance,
  getLiveWorkMinutes,
} = require("../utils/attendanceTimeline");
const { emitScopedEvent } = require("../utils/notificationSocket");
const mongoose = require("mongoose");

const BIRTHDAY_CACHE_TTL_MS = 5 * 60 * 1000;
let birthdayCache = null;
let birthdayCachePromise = null;
let birthdayCacheVersion = 0;

exports.invalidateEmployeeVisibilityCache = () => {
  birthdayCacheVersion += 1;
  birthdayCache = null;
  birthdayCachePromise = null;
};

const getEmployeeTaskFilter = (userId, employee) => {
  const ids = [...new Set([
    userId,
    employee?._id,
    employee?.user,
    employee?.userID,
    employee?.userId,
  ].filter(Boolean).map(String))];
  const objectIds = ids
    .filter((id) => /^[0-9a-fA-F]{24}$/.test(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  return {
    $or: [
      { assignedEmployee: { $in: objectIds } },
      { assignedIntern: { $in: objectIds } },
      { assignedTeamLeadUser: { $in: objectIds } },
      { assignedTeamLeadEmployee: { $in: objectIds } },
    ],
  };
};

// Helper for IST Today Date String (YYYY-MM-DD)
const getTodayIST = () => {
  const date = new Date();
  const utc = date.getTime() + date.getTimezoneOffset() * 60000;
  const istDate = new Date(utc + 5.5 * 60 * 60000);
  const year = istDate.getFullYear();
  const month = String(istDate.getMonth() + 1).padStart(2, "0");
  const day = String(istDate.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const getUpcomingBirthdayData = async (now) => {
  const today = getTodayIST();
  if (
    birthdayCache &&
    birthdayCache.today === today &&
    birthdayCache.expiresAt > Date.now()
  ) {
    return birthdayCache.data;
  }

  if (!birthdayCachePromise) {
    const cacheVersion = birthdayCacheVersion;
    birthdayCachePromise = (async () => {
      const users = await User.find(await excludeArchivedEmployeeUsers({
        isActive: true,
        isDeleted: { $ne: true },
      }))
        .select("_id name dob role")
        .lean();
      const userIds = users.map((user) => user._id);
      const employees = userIds.length
        ? await Employee.find({
            $or: [
              { userId: { $in: userIds } },
              { userID: { $in: userIds } },
            ],
          })
            .select("_id userId userID profileImage profileImg designation dob")
            .lean()
        : [];
      const employeeMap = new Map();
      employees.forEach((employee) => {
        [employee.userId, employee.userID].filter(Boolean).forEach((id) => {
          employeeMap.set(String(id), employee);
        });
      });

      const upcomingBirthdays = [];
      users.forEach((user) => {
        const employee = employeeMap.get(String(user._id));
        const dob = user.dob || employee?.dob;
        if (!dob) return;

        const dobDate = new Date(dob);
        if (Number.isNaN(dobDate.getTime())) return;

        const birthdayThisYear = new Date(
          now.getFullYear(),
          dobDate.getMonth(),
          dobDate.getDate(),
        );
        if (birthdayThisYear < now) {
          birthdayThisYear.setFullYear(now.getFullYear() + 1);
        }

        const daysRemaining = Math.ceil(
          (birthdayThisYear - now) / (1000 * 60 * 60 * 24),
        );
        if (daysRemaining > 60) return;

        const profileImage = employee?.profileImage || employee?.profileImg || "";
        upcomingBirthdays.push({
          name: user.name,
          designation: employee?.designation || user.role,
          profilePhoto: profileImage,
          profileImage,
          profileImg: profileImage,
          birthdayDate: birthdayThisYear,
          daysRemaining,
        });
      });

      upcomingBirthdays.sort((a, b) => a.daysRemaining - b.daysRemaining);
      const data = {
        upcomingBirthdays: upcomingBirthdays.slice(0, 5),
        employeeMap,
      };
      if (cacheVersion === birthdayCacheVersion) {
        birthdayCache = {
          today,
          expiresAt: Date.now() + BIRTHDAY_CACHE_TTL_MS,
          data,
        };
      }
      return data;
    })();
  }

  const pendingBirthdayCache = birthdayCachePromise;
  try {
    return await pendingBirthdayCache;
  } finally {
    if (birthdayCachePromise === pendingBirthdayCache) {
      birthdayCachePromise = null;
    }
  }
};

// ============================================================
// 1. DASHBOARD - EMPLOYEE OVERVIEW
// ============================================================
exports.getEmployeeDashboard = async (req, res) => {
  try {
    const userId = req.user._id;
    const today = getTodayIST();
    const now = new Date();
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);

    const [
      user,
      employee,
      todayAttendance,
      activeAttendance,
      currentSession,
      leaveBalanceDoc,
      birthdayData,
      holidays,
      todayLeaves,
      pendingRequests,
      upcomingApprovedLeave,
    ] = await Promise.all([
      User.findById(userId)
        .select("name email phone role gender department designation profileImage profileImg photo imageUrl avatar createdAt")
        .lean(),
      Employee.findOne({
        $or: [{ userID: userId }, { userId }, { user: userId }],
      })
        .select("_id user userID userId employeeID mobile designation gender department joiningDate profileImage profileImg")
        .lean(),
      Attendance.findOne({ userId, date: today }).lean(),
      Attendance.findOne({
        userId,
        checkInTime: { $ne: null },
        checkOutTime: null,
      })
        .sort({ createdAt: -1 })
        .lean(),
      Session.findOne({
        userId,
        status: { $in: ["active", "break"] },
      })
        .sort({ createdAt: -1 })
        .lean(),
      LeaveBalance.findOne({ employeeId: userId }).lean(),
      getUpcomingBirthdayData(now),
      Holiday.find({ holidayDate: { $gte: startOfToday } })
        .sort({ holidayDate: 1 })
        .limit(10)
        .select("holidayName holidayDate")
        .lean(),
      Leave.find({
        status: "approved",
        startDate: { $lte: now },
        endDate: { $gte: startOfToday },
      })
        .select("employeeId leaveType startDate endDate totalDays")
        .populate("employeeId", "name role department")
        .lean(),
      Leave.countDocuments({
        employeeId: userId,
        status: { $in: ["pending", "pending_hr", "pending_admin"] },
      }),
      Leave.countDocuments({
        employeeId: userId,
        status: "approved",
        startDate: { $gt: now },
      }),
    ]);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }
    const taskStatusCounts = await TaskManagement.aggregate([
      { $match: getEmployeeTaskFilter(userId, employee) },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]);
    const attendance = todayAttendance || activeAttendance;
    const employeeMap = birthdayData.employeeMap;

    const employeeInfo = {
      userId: user._id,
      employeeID: employee?.employeeID || "",
      name: user.name,
      email: user.email,
      mobile: user.phone || employee?.mobile || "",
      designation: user.designation || employee?.designation || user.role,
      gender: user.gender || employee?.gender || "",
      department: user.department || employee?.department || "",
      joiningDate: employee?.joiningDate || user.createdAt,
      profilePhoto:
        employee?.profileImage ||
        employee?.profileImg ||
        user?.profileImage ||
        user?.profileImg ||
        user?.photo ||
        user?.imageUrl ||
        user?.avatar ||
        "",
      profileImage:
        employee?.profileImage ||
        employee?.profileImg ||
        user?.profileImage ||
        user?.profileImg ||
        "",
      profileImg:
        employee?.profileImage ||
        employee?.profileImg ||
        user?.profileImage ||
        user?.profileImg ||
        "",
    };

    // 2. Today's Attendance State
    let attendanceStatus = "not_checked_in";
    let checkInTime = null;
    let currentWorkingHours = 0;
    let breakDuration = 0;
    let expectedCheckOutTime = null;
    let actionsAvailable = ["check_in"];
    const effectiveAttendance = resolveEffectiveAttendance(attendance, now);

    if (attendance) {
      checkInTime = getActualCheckInTime(attendance);
      breakDuration = attendance.totalBreakTime || 0;
      currentWorkingHours = checkInTime
        ? attendance.checkOutTime
          ? effectiveAttendance.isAdjusted
            ? Number((effectiveAttendance.effectiveWorkMinutes / 60).toFixed(2))
            : Number(attendance.totalWorkTime) || 0
          : Number((getLiveWorkMinutes(attendance, now) / 60).toFixed(2))
        : 0;

      const hasActiveBreak = attendance.breaks?.some((b) => !b.endTime);

      if (attendance.checkOutTime) {
        attendanceStatus = "checked_out";
        actionsAvailable = [];
      } else if (attendance.approvalStatus === "pending") {
        attendanceStatus = "pending_approval";
        actionsAvailable = [];
      } else if (checkInTime && (
        hasActiveBreak ||
        currentSession?.status === "break"
      )) {
        attendanceStatus = "on_break";
        actionsAvailable = ["end_break"];
      } else if (checkInTime) {
        attendanceStatus = "active";
        actionsAvailable = ["start_break", "check_out"];

        // Expected checkout time = checkInTime + 8 hours + breakDuration minutes
        const checkInDate = new Date(checkInTime);
        const expectedMs =
          checkInDate.getTime() +
          8 * 60 * 60 * 1000 +
          breakDuration * 60 * 1000;
        expectedCheckOutTime = new Date(expectedMs);
      }
    }

    // 3. Dashboard Statistics
    const taskCounts = new Map();
    taskStatusCounts.forEach(({ _id, count }) => {
      const status = String(_id || "").toLowerCase().replace(/[\s_-]/g, "");
      taskCounts.set(status, (taskCounts.get(status) || 0) + count);
    });
    const totalAssignedTasks = taskStatusCounts.reduce(
      (total, item) => total + item.count,
      0,
    );
    const tasksInProgress = taskCounts.get("inprogress") || 0;
    const completedTasks = taskCounts.get("completed") || 0;
    const pendingTasks =
      (taskCounts.get("pending") || 0) + (taskCounts.get("assigned") || 0);
    const remainingLeave = leaveBalanceDoc
      ? leaveBalanceDoc.remainingLeaves
      : 20;

    // 5. Upcoming Holidays
    const upcomingHolidays = holidays.map((h) => {
      const hDate = new Date(h.holidayDate);
      const daysRem = Math.ceil((hDate - now) / (1000 * 60 * 60 * 24));
      return {
        holidayName: h.holidayName,
        date: h.holidayDate,
        day: hDate.toLocaleDateString("en-US", { weekday: "long" }),
        daysRemaining: Math.max(0, daysRem),
      };
    });

    // 6. Team Members on Leave
    const teamOnLeave = todayLeaves.map((l) => {
      const empData = l.employeeId
        ? employeeMap.get(String(l.employeeId._id))
        : null;
      const empImg = empData?.profileImage || empData?.profileImg || "";
      return {
        name: l.employeeId?.name || "Employee",
        designation: empData?.designation || l.employeeId?.role || "",
        profilePhoto: empImg,
        profileImage: empImg,
        profileImg: empImg,
        leaveType: l.leaveType,
        startDate: l.startDate,
        endDate: l.endDate,
        numberOfDays: l.totalDays,
      };
    });

    // 7. My Leave Summary
    const totalLeave = leaveBalanceDoc ? leaveBalanceDoc.totalLeaves : 20;
    const usedLeave = leaveBalanceDoc ? leaveBalanceDoc.usedLeaves : 0;

    const breakTimer = calculateBreakTimerState(attendance);

    return res.status(200).json({
      success: true,
      data: {
        employeeInfo,
        breakTimer,
        todayAttendance: {
          status: attendanceStatus,
          checkInAt: getRecordedCheckInTime(attendance),
          checkInTime: getRecordedCheckInTime(attendance),
          originalCheckInAt: attendance?.checkInAt || null,
          originalCheckInTime: attendance?.checkInTime || null,
          approvalStatus: attendance?.approvalStatus || "not_checked_in",
          checkOutTime: attendance?.checkOutTime || null,
          isAdjusted: effectiveAttendance.isAdjusted,
          effectiveCheckInAt: effectiveAttendance.effectiveCheckInAt,
          effectiveCheckOutAt: effectiveAttendance.effectiveCheckOutAt,
          effectiveStatus: effectiveAttendance.effectiveStatus,
          effectiveWorkMinutes: effectiveAttendance.effectiveWorkMinutes,
          effectiveBreakMinutes: effectiveAttendance.effectiveBreakMinutes,
          updatedAt: effectiveAttendance.updatedAt,
          currentWorkingHours,
          breakDuration,
          expectedCheckOutTime,
          actionsAvailable,
          autoCheckedOut: !!attendance?.autoCheckedOut,
          autoLogout: false,
          shouldLogout: false,
          sessionId: currentSession?.sessionId || attendance?.sessionId || null,
          breakTimer,
        },
        statistics: {
          todayWorkingHours: currentWorkingHours,
          totalAssignedTasks,
          tasksInProgress,
          completedTasks,
          pendingTasks,
          remainingLeave,
        },
        upcomingBirthdays: birthdayData.upcomingBirthdays,
        upcomingHolidays,
        teamMembersOnLeave: teamOnLeave,
        leaveSummary: {
          totalLeave,
          usedLeave,
          remainingLeave,
          pendingRequests,
          upcomingApprovedLeave,
        },
      },
    });
  } catch (error) {
    console.error("Dashboard Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// 2. ATTENDANCE MANAGEMENT & TIMELINE (WITH COLOR RULES & HALF-DAY)
// ============================================================
exports.getEmployeeAttendanceTimeline = async (req, res) => {
  try {
    const userId = req.user._id;
    const { filter = "last10days", startDate, endDate, month } = req.query;

    let query = { userId };
    const now = new Date();

    if (filter === "today") {
      query.date = getTodayIST();
    } else if (filter === "last7days") {
      const d = new Date();
      d.setDate(d.getDate() - 7);
      query.date = { $gte: d.toISOString().split("T")[0] };
    } else if (filter === "thisMonth") {
      const monthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
      query.date = { $regex: `^${monthPrefix}` };
    } else if (filter === "monthWise" && month) {
      query.date = { $regex: `^${month}` };
    } else if (startDate && endDate) {
      query.date = { $gte: startDate, $lte: endDate };
    } else {
      // Default: Last 10 days
      const d = new Date();
      d.setDate(d.getDate() - 10);
      query.date = { $gte: d.toISOString().split("T")[0] };
    }

    const records = await Attendance.find(query).sort({ date: -1 });

    // Calculate Summary Stats
    const totalDays = records.length;
    const presentDays = records.filter((r) => r.status === "present").length;
    const absentDays = records.filter((r) => r.status === "absent").length;
    const halfDays = records.filter((r) => r.status === "half-day").length;
    const totalWorkingHours = records.reduce((acc, curr) => {
      if (!getActualCheckInTime(curr)) return acc;
      const effective = resolveEffectiveAttendance(curr, now);
      const workHours = effective.isAdjusted && effective.effectiveCheckOutAt
        ? effective.effectiveWorkMinutes / 60
        : curr.checkOutTime
        ? Number(curr.totalWorkTime) || 0
        : getLiveWorkMinutes(curr, now) / 60;
      return acc + workHours;
    }, 0);
    const averageWorkingHours =
      totalDays > 0 ? Number((totalWorkingHours / totalDays).toFixed(2)) : 0;

    const timelineData = records.map((r) => {
      const timeline = buildAttendanceTimeline(r, now);
      const effective = resolveEffectiveAttendance(r, now);
      return {
        _id: r._id,
        date: r.date,
        checkInAt: getRecordedCheckInTime(r),
        checkInTime: getRecordedCheckInTime(r),
        originalCheckInAt: r.checkInAt || null,
        originalCheckInTime: r.checkInTime || null,
        approvedCheckInTime: r.approvedCheckInTime,
        effectiveCheckInTime: timeline.effectiveCheckInTime,
        checkOutTime: effective.effectiveCheckOutAt,
        isAdjusted: effective.isAdjusted,
        effectiveCheckInAt: effective.effectiveCheckInAt,
        effectiveCheckOutAt: effective.effectiveCheckOutAt,
        effectiveStatus: effective.effectiveStatus,
        effectiveWorkMinutes: effective.effectiveWorkMinutes,
        effectiveBreakMinutes: effective.effectiveBreakMinutes,
        updatedAt: effective.updatedAt,
        breaks: r.breaks || [],
        totalBreakTime: r.totalBreakTime,
        totalWorkTime: effective.isAdjusted && effective.effectiveCheckOutAt
          ? Number((effective.effectiveWorkMinutes / 60).toFixed(2))
          : getActualCheckInTime(r)
          ? r.checkOutTime
            ? Number(r.totalWorkTime) || 0
            : Number((getLiveWorkMinutes(r, now) / 60).toFixed(2))
          : 0,
        status: r.status,
        approvalStatus: r.approvalStatus,
        halfDayType: r.halfDayType,
        adjustmentReason: r.adjustmentReason,
        timelineEvents: timeline.timelineEvents,
        timelineSegments: timeline.timelineSegments,
      };
    });

    return res.status(200).json({
      success: true,
      summary: {
        totalDays,
        presentDays,
        absentDays,
        halfDays,
        totalWorkingHours: Number(totalWorkingHours.toFixed(2)),
        averageWorkingHours,
      },
      data: timelineData,
    });
  } catch (error) {
    console.error("Attendance Timeline Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// 3. ATTENDANCE SESSION & HEARTBEAT LOGIC
// ============================================================
exports.startAttendanceSession = async (req, res) => {
  try {
    const today = getTodayIST();
    let targetUserId = req.user._id;
    let user = await User.findById(targetUserId);
    if (!user) {
      const emp = await Employee.findById(targetUserId);
      if (emp && (emp.userID || emp.userId)) {
        targetUserId = emp.userID || emp.userId;
        user = await User.findById(targetUserId);
      }
    }
    if (!user)
      return res
        .status(404)
        .json({ success: false, message: "User not found" });

    const userId = targetUserId;
    const attendance = await Attendance.findOne({ userId, date: today });
    const checkInAt = getActualCheckInTime(attendance);
    if (!attendance || !checkInAt || attendance.approvalStatus !== "approved") {
      return res.status(409).json({
        success: false,
        errorCode: attendance?.approvalStatus === "pending"
          ? "ATTENDANCE_APPROVAL_PENDING"
          : "ATTENDANCE_CHECK_IN_REQUIRED",
        message: attendance?.approvalStatus === "pending"
          ? "Attendance session starts only after check-in approval."
          : "Record check-in through the attendance API before starting a session.",
      });
    }

    if (attendance.checkOutTime) {
      return res.status(409).json({
        success: false,
        errorCode: "ATTENDANCE_ALREADY_CHECKED_OUT",
        message: "Cannot start a session after attendance checkout.",
      });
    }

    const existingSession = await Session.findOne({
      userId,
      attendanceId: attendance._id,
      status: { $in: ["active", "break", "break-start", "break_start", "on_break"] },
    }).sort({ createdAt: -1 });
    if (existingSession) {
      return res.status(200).json({
        success: true,
        idempotent: true,
        message: "Attendance session is already active",
        sessionId: existingSession.sessionId,
        checkInAt,
        session: existingSession,
      });
    }

    const sessionId = "SESS_" + crypto.randomBytes(8).toString("hex");
    const now = new Date();
    const session = await Session.create({
      sessionId,
      userId,
      attendanceId: attendance._id,
      startTime: checkInAt,
      lastActiveTime: now,
      status: "active",
    });

    attendance.sessionId = sessionId;
    attendance.isActiveSession = true;
    await attendance.save();
    emitScopedEvent(userId, "attendance.updated", {
      attendanceId: String(attendance._id),
      userId: String(userId),
      data: {
        _id: attendance._id,
        checkInAt,
        checkInTime: attendance.checkInTime,
        approvedCheckInTime: attendance.approvedCheckInTime,
        checkOutTime: attendance.checkOutTime,
        breaks: attendance.breaks,
        status: attendance.status,
        approvalStatus: attendance.approvalStatus,
      },
    });

    return res.status(200).json({
      success: true,
      message: "Attendance session started",
      sessionId,
      checkInAt,
      session,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.sessionHeartbeat = async (req, res) => {
  try {
    const userId = req.user._id;
    const { sessionId, deviceType } = req.body;

    let session = await Session.findOne({
      sessionId,
      userId,
      status: { $in: ["active", "break", "break-start", "break_start", "on_break"] },
    });
    if (!session) {
      session = await Session.findOne({
        userId,
        status: { $in: ["active", "break"] },
      }).sort({ createdAt: -1 });
    }
    if (!session) {
      return res.status(200).json({
        success: true,
        active: false,
        autoCheckedOut: false,
        autoLogout: false,
        shouldLogout: false,
        message: "No active attendance session.",
      });
    }

    if (
      !isWebAttendanceRequest(req) &&
      (
        req.body.latitude !== undefined ||
        req.body.lat !== undefined ||
        req.body.location ||
        req.body.distance !== undefined ||
        req.body.distanceFromOffice !== undefined
      )
    ) {
      session.lastActiveTime = new Date();
      await session.save();
      return res.status(200).json({
        success: true,
        message: "Location received for session heartbeat. Use attendance check-location for geofence verification.",
        locationVerificationEndpoint: "/api/attendance/check-location",
        autoCheckedOut: false,
        lastActiveTime: session.lastActiveTime,
      });
    }

    // Check geofence if location coordinates or distance are passed in heartbeat
    if (
      !isWebAttendanceRequest(req) &&
      (
        req.body.latitude !== undefined ||
        req.body.lat !== undefined ||
        req.body.location ||
        req.body.distance !== undefined ||
        req.body.distanceFromOffice !== undefined
      )
    ) {
      const geofenceRadiusMeters = AUTO_CHECKOUT_RADIUS_METERS;
      const geofenceResult = validateAttendanceGeofence(req.body, geofenceRadiusMeters);
      if (
        !geofenceResult.isInside &&
        geofenceResult.distance !== null &&
        geofenceResult.distance > geofenceRadiusMeters
      ) {
        const today = getTodayIST();
        const attendance = await Attendance.findOne({ userId, date: today });
        const activeBreak = attendance?.breaks?.find((b) => !b.endTime);
        const isOnBreak = !!activeBreak || isBreakStartActive(attendance, session, req.body);

        // Rule: If working time is active (checked in, not checked out, NOT on break), auto checkout after 10s!
        if (
          attendance &&
          getActualCheckInTime(attendance) &&
          attendance.approvalStatus === "approved" &&
          !attendance.checkOutTime &&
          !isOnBreak
        ) {
          const delaySeconds =
            req.body.delaySeconds !== undefined
              ? Math.max(0, Number(req.body.delaySeconds))
              : 0;

          const isImmediate =
            req.body.immediate === true ||
            req.body.force === true ||
            delaySeconds === 0;

          const reportedCount = Number(
            req.body.consecutiveOutsideReadings ??
            req.body.consecutiveExitCount ??
            req.body.outsideReadingCount ??
            NaN
          );
          attendance.outsideGeofenceReadingCount = Number.isFinite(reportedCount)
            ? Math.max(0, Math.floor(reportedCount))
            : Number(attendance.outsideGeofenceReadingCount || 0) + 1;
          if (
            attendance.outsideGeofenceReadingCount <
            GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD
          ) {
            attendance.outsideGeofenceAt = null;
            attendance.outsideGeofenceCountdown = 0;
            await attendance.save();
            return res.status(200).json({
              success: true,
              isInside: false,
              confirmationPending: true,
              consecutiveOutsideReadings: attendance.outsideGeofenceReadingCount,
              requiredConsecutiveOutsideReadings: GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
              autoCheckedOut: false,
            });
          }

          let breachTime = attendance.outsideGeofenceAt;
          if (!breachTime) {
            breachTime = new Date();
            attendance.outsideGeofenceAt = breachTime;
            attendance.outsideGeofenceCountdown = delaySeconds;
            await attendance.save();
          }

          const elapsedSeconds =
            req.body.outsideSeconds !== undefined
              ? Number(req.body.outsideSeconds)
              : Math.floor((Date.now() - new Date(breachTime).getTime()) / 1000);

          if (isImmediate || elapsedSeconds >= delaySeconds) {
            session.status = "auto_checkout";
            session.endTime = new Date();
            await session.save();

            const checkoutTime = new Date();
            attendance.isActiveSession = false;
            attendance.autoCheckedOut = true;
            attendance.autoCheckedOutBy = "AUTO_GEOFENCE_CHECKOUT";
            attendance.checkOutTime = checkoutTime;
            attendance.checkOutLocation = {
              latitude: geofenceResult.latitude,
              longitude: geofenceResult.longitude,
              accuracy: req.body.accuracy ?? req.body.location?.accuracy ?? req.body.coords?.accuracy ?? null,
              distanceFromOffice: geofenceResult.distance,
              device: deviceType || "laptop",
            };
            attendance.checkoutLocation = {
              latitude: geofenceResult.latitude,
              longitude: geofenceResult.longitude,
              accuracy: req.body.accuracy ?? req.body.location?.accuracy ?? req.body.coords?.accuracy ?? null,
              distanceFromOffice: geofenceResult.distance,
            };
            attendance.checkoutType = "OUTSIDE_GEOFENCE";
            attendance.isAutoCheckout = true;
            attendance.checkoutRemarks = `Geofence auto checkout: WORKMANAGER_HEARTBEAT (${deviceType || "device"})`;

            const totalMin = getLiveWorkMinutes(attendance, checkoutTime);
            attendance.totalWorkTime = Number((totalMin / 60).toFixed(2));

            if (attendance.totalWorkTime >= 8) attendance.status = "present";
            else if (attendance.totalWorkTime > 4) attendance.status = "half-day";
            else attendance.status = "absent";

            await attendance.save();
            emitScopedEvent(userId, "attendance.updated", {
              attendanceId: String(attendance._id),
              userId: String(userId),
              data: {
                _id: attendance._id,
                checkInAt: getActualCheckInTime(attendance),
                checkInTime: attendance.checkInTime,
                approvedCheckInTime: attendance.approvedCheckInTime,
                checkOutTime: attendance.checkOutTime,
                breaks: attendance.breaks,
                totalBreakTime: attendance.totalBreakTime,
                totalWorkTime: attendance.totalWorkTime,
                status: attendance.status,
                approvalStatus: attendance.approvalStatus,
              },
            });
            await notifyAutoCheckoutSuccess(attendance);

            return res.status(200).json({
              success: true,
              isInside: false,
              autoCheckedOut: true,
              autoLogout: false,
              shouldLogout: false,
              isOnBreak: false,
              elapsedSeconds: Math.max(elapsedSeconds, delaySeconds),
              distance: geofenceResult.distance,
              message: `Auto-checkout performed by ${deviceType || "device"} going outside office radius for ${delaySeconds} seconds.`,
            });
          } else {
            const remainingSeconds = Math.max(1, Math.ceil(delaySeconds - elapsedSeconds));
            return res.status(200).json({
              success: true,
              isInside: false,
              autoCheckedOut: false,
              autoCheckoutPending: true,
              autoCheckoutDelaySeconds: delaySeconds,
              remainingSeconds,
              isOnBreak: false,
              distance: geofenceResult.distance,
              message: `Device is outside the ${geofenceRadiusMeters}m office radius (${geofenceResult.distance}m away). Automatic check-out will occur in ${remainingSeconds} second(s).`,
            });
          }
        } else if (isOnBreak) {
          return res.status(200).json({
            success: true,
            isInside: false,
            autoCheckedOut: false,
            isOnBreak: true,
            distance: geofenceResult.distance,
            message: "Auto-checkout skipped: User is on break.",
          });
        }
      }
    }

    session.lastActiveTime = new Date();
    await session.save();

    const today = getTodayIST();
    const attendance = await Attendance.findOne({ userId, date: today });
    const breakTimer = calculateBreakTimerState(attendance);

    return res.status(200).json({
      success: true,
      message: "Heartbeat updated",
      lastActiveTime: session.lastActiveTime,
      locationFetchIntervalSeconds: LOCATION_FETCH_INTERVAL_SECONDS,
      locationFetchIntervalMs: LOCATION_FETCH_INTERVAL_SECONDS * 1000,
      breakTimer,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.endAttendanceSession = async (req, res) => {
  try {
    const userId = req.user._id;
    const { sessionId, reason = "user_checkout" } = req.body;
    const session = await Session.findOne({ sessionId, userId });
    if (session) {
      session.status =
        reason === "auto_checkout" ? "auto_checkout" : "terminated";
      session.endTime = new Date();
      await session.save();
      if (session.attendanceId) {
        const hasActiveAttendanceSession = await Session.exists({
          userId,
          attendanceId: session.attendanceId,
          status: { $in: ["active", "break", "break-start", "break_start", "on_break"] },
        });
        if (!hasActiveAttendanceSession) {
          const attendance = await Attendance.findById(session.attendanceId);
          if (attendance) {
            attendance.isActiveSession = false;
            await attendance.save();
            emitScopedEvent(userId, "attendance.updated", {
              attendanceId: String(attendance._id),
              userId: String(userId),
              data: {
                _id: attendance._id,
                checkInAt: getActualCheckInTime(attendance),
                checkInTime: attendance.checkInTime,
                approvedCheckInTime: attendance.approvedCheckInTime,
                checkOutTime: attendance.checkOutTime,
                breaks: attendance.breaks,
                status: attendance.status,
                approvalStatus: attendance.approvalStatus,
              },
            });
          }
        }
      }
    }

    return res.status(200).json({
      success: true,
      message: session ? "Session ended successfully" : "No active session found.",
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// 4. BACKGROUND SCREENSHOT MONITORING
// ============================================================
exports.uploadScreenshot = async (req, res) => {
  try {
    const userId = req.user._id;
    const { sessionId, imageUrl } = req.body;
    const today = getTodayIST();

    if (!imageUrl) {
      return res
        .status(400)
        .json({ success: false, message: "imageUrl is required" });
    }

    const user = await User.findById(userId).select("name role");
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const employee = await Employee.findOne({ userId });
    const attendance = await Attendance.findOne({ userId, date: today });

    // Save screenshot
    const screenshot = await Screenshot.create({
      sessionId: sessionId || attendance?.sessionId || "SESS_BG",
      userId: user._id,
      employeeName: user.name,
      role: user.role || "",
      employeeID: employee?.employeeID || "",
      date: today,
      captureTime: new Date(),
      checkInTime: attendance?.checkInTime || null,
      imageUrl,
    });

    // Return clean response without revealing screenshot rules/countdown to employee
    return res.status(201).json({
      success: true,
      message: "Sync complete",
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// Admin/HR Screenshot Settings
exports.getScreenshotSettings = async (req, res) => {
  try {
    let settings = await MonitoringSettings.findOne().sort({ createdAt: -1 });
    if (!settings) {
      settings = await MonitoringSettings.create({
        intervalSeconds: 60,
        isMonitoringEnabled: true,
      });
    }
    return res.status(200).json({ success: true, data: settings });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateScreenshotSettings = async (req, res) => {
  try {
    const { intervalSeconds, isMonitoringEnabled } = req.body;
    let settings = await MonitoringSettings.findOne().sort({ createdAt: -1 });
    if (!settings) {
      settings = new MonitoringSettings();
    }
    const oldSettingsData = settings.toObject ? settings.toObject() : { ...settings };
    if (intervalSeconds) settings.intervalSeconds = intervalSeconds;
    if (typeof isMonitoringEnabled === "boolean")
      settings.isMonitoringEnabled = isMonitoringEnabled;
    settings.updatedBy = req.user._id;

    await settings.save();
    await recordAuditEvent({
      req,
      module: "SETTINGS",
      action: "UPDATE",
      actionType: "MONITORING_SETTINGS_UPDATED",
      entityType: "MonitoringSettings",
      entityId: settings._id,
      description: "Monitoring system settings updated",
      oldValues: oldSettingsData,
      newValues: settings,
      companyId: req.user?.companyId,
    });

    return res.status(200).json({
      success: true,
      message: "Monitoring settings updated",
      data: settings,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.getScreenshotsForAdmin = async (req, res) => {
  try {
    const { employeeId, date, sessionId } = req.query;
    let filter = {};
    if (employeeId) filter.userId = employeeId;
    if (date) filter.date = date;
    if (sessionId) filter.sessionId = sessionId;

    const screenshots = await Screenshot.find(filter).sort({ captureTime: -1 });
    return res
      .status(200)
      .json({ success: true, count: screenshots.length, data: screenshots });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// 5. 5-MINUTE INACTIVITY DETECTION & HR NOTIFICATIONS
// ============================================================
exports.logInactivityAlert = async (req, res) => {
  try {
    const userId = req.user._id;
    const { sessionId, durationMinutes = 5 } = req.body;
    const today = getTodayIST();

    const user = await User.findById(userId);
    const employee = await Employee.findOne({ userId });

    const event = await InactivityEvent.create({
      userId,
      employeeName: user.name,
      employeeID: employee?.employeeID || "",
      sessionId,
      date: today,
      inactivityStartTime: new Date(Date.now() - durationMinutes * 60 * 1000),
      durationMinutes,
      sessionStatus: "active",
      employeeResponse: "pending",
    });

    // Send Notification to HR/Admin
    const hrAdminUsers = await User.find({
      role: { $in: ["hr", "admin"] },
    }).select("_id");
    for (const admin of hrAdminUsers) {
      await Notification.create({
        userId: admin._id,
        title: "⚠️ Work Activity Alert",
        message: `Employee ${user.name} (${employee?.employeeID || "N/A"}) has been inactive for ${durationMinutes} minutes.`,
        type: "SYSTEM",
        metaData: {
          eventId: event._id,
          employeeId: user._id,
          durationMinutes,
        },
      });
    }

    return res.status(201).json({
      success: true,
      message: "Inactivity event logged",
      eventId: event._id,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.respondInactivityAlert = async (req, res) => {
  try {
    const userId = req.user._id;
    const { eventId, response } = req.body; // response: "working" or "break"

    const event = await InactivityEvent.findById(eventId);
    if (event) {
      event.employeeResponse = response === "break" ? "break" : "working";
      event.respondedAt = new Date();
      await event.save();
    }

    if (response === "break") {
      const today = getTodayIST();
      const attendance = await Attendance.findOne({ userId, date: today });
      if (attendance) {
        const hasActiveBreak = attendance.breaks.some((b) => !b.endTime);
        if (!hasActiveBreak) {
          attendance.breaks.push({ startTime: new Date() });
          await attendance.save();
        }
      }
      await Session.updateOne(
        { userId, status: "active" },
        { status: "break" },
      );
    }

    return res.status(200).json({
      success: true,
      message: response === "break" ? "Break started" : "Activity confirmed",
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.getInactivityEventsForAdmin = async (req, res) => {
  try {
    const { date, employeeId } = req.query;
    let filter = {};
    if (date) filter.date = date;
    if (employeeId) filter.userId = employeeId;

    const events = await InactivityEvent.find(filter).sort({ createdAt: -1 });
    return res
      .status(200)
      .json({ success: true, count: events.length, data: events });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// 6. DAILY REPORT MODULE
// ============================================================
exports.getAssignedProjectsAndTasks = async (req, res) => {
  try {
    const userId = req.user._id;

    // Get assigned tasks for employee
    const assignedTasks = await TaskManagement.find({
      assignedEmployee: userId,
    })
      .populate("projectId", "projectName projectCode description")
      .sort({ createdAt: -1 });

    // Extract unique assigned projects
    const projectMap = new Map();
    assignedTasks.forEach((t) => {
      if (t.projectId && t.projectId._id) {
        projectMap.set(t.projectId._id.toString(), t.projectId);
      }
    });

    const assignedProjects = Array.from(projectMap.values());

    return res.status(200).json({
      success: true,
      projects: assignedProjects,
      tasks: assignedTasks,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.submitBatchDailyReport = async (req, res) => {
  try {
    const userId = req.user._id;
    const { reports } = req.body; // array of report objects or single report object

    const reportEntries = Array.isArray(reports) ? reports : [req.body];
    const createdReports = [];
    const companyId = await resolveDailyReportCompanyId(userId, req.user);

    for (const item of reportEntries) {
      const {
        projectId,
        todaysWork,
        pendingWork,
        tomorrowPlan,
        issuesFaced,
        hoursWorked,
        taskReferences,
        remarks,
      } = item;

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

      const parsedHours = parseHoursWorked(hoursWorked);
      if (!projectId || !todaysWork || parsedHours === null || isNaN(parsedHours)) {
        continue;
      }

      const report = await DailyReport.create({
        employeeId: userId,
        companyId,
        projectId,
        todaysWork,
        pendingWork: pendingWork || "",
        tomorrowPlan: tomorrowPlan || "",
        issuesFaced: issuesFaced || "",
        hoursWorked: parsedHours,
        taskReferences: taskReferences || [],
        remarks: remarks || "",
      });

      createdReports.push(report);
    }

    return res.status(201).json({
      success: true,
      message: "Daily report submitted successfully",
      count: createdReports.length,
      data: createdReports,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.getEmployeeDailyReportHistory = async (req, res) => {
  try {
    const userId = req.user._id;
    const { search, date, projectId, status, page = 1, limit = 10 } = req.query;

    let filter = { employeeId: userId };

    if (date)
      filter.reportDate = {
        $gte: new Date(date),
        $lte: new Date(date + "T23:59:59.999Z"),
      };
    if (projectId) filter.projectId = projectId;
    if (status) filter.status = status;

    if (search) {
      filter.$or = [
        { todaysWork: { $regex: search, $options: "i" } },
        { pendingWork: { $regex: search, $options: "i" } },
      ];
    }

    const skip = (Number(page) - 1) * Number(limit);

    const reports = await DailyReport.find(filter)
      .populate("projectId", "projectName")
      .populate("taskReferences", "taskTitle")
      .sort({ reportDate: -1 })
      .skip(skip)
      .limit(Number(limit));

    const total = await DailyReport.countDocuments(filter);

    return res.status(200).json({
      success: true,
      total,
      page: Number(page),
      totalPages: Math.ceil(total / Number(limit)),
      data: reports,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// 7. TASK MANAGEMENT
// ============================================================
exports.getEmployeeTaskManagement = async (req, res) => {
  try {
    const userId = req.user._id;
    const { status, priority, projectId, search } = req.query;
    const employee = await Employee.findOne({
      $or: [{ userID: userId }, { userId }, { user: userId }],
    })
      .select("_id user userID userId")
      .lean();
    const baseFilter = getEmployeeTaskFilter(userId, employee);

    const filter = { ...baseFilter };

    if (status) filter.status = status;
    if (priority) filter.priority = priority;
    if (projectId) filter.projectId = projectId;
    if (search) filter.taskTitle = { $regex: search, $options: "i" };

    const tasks = await TaskManagement.find(filter)
      .populate("projectId", "projectName")
      .populate("assignedBy", "name email")
      .populate("comments.commentedBy", "name profileImage")
      .sort({ dueDate: 1 });

    const allMyTasks = await TaskManagement.find(baseFilter);
    const now = new Date();

    const summary = {
      total: allMyTasks.length,
      pending: allMyTasks.filter(
        (t) => t.status === "Pending" || t.status === "Assigned",
      ).length,
      inProgress: allMyTasks.filter((t) => t.status === "In Progress").length,
      review: allMyTasks.filter(
        (t) => t.status === "Review" || t.status === "Testing",
      ).length,
      completed: allMyTasks.filter((t) => t.status === "Completed").length,
      overdue: allMyTasks.filter(
        (t) =>
          t.status !== "Completed" && t.dueDate && new Date(t.dueDate) < now,
      ).length,
    };

    const sanitizedTasks = tasks.map((t) =>
      sanitizeTaskWithAttachments(t, req),
    );

    const kanban = {
      toDo: sanitizedTasks.filter(
        (t) => t.status === "Pending" || t.status === "Assigned",
      ),
      inProgress: sanitizedTasks.filter((t) => t.status === "In Progress"),
      review: sanitizedTasks.filter(
        (t) => t.status === "Review" || t.status === "Testing",
      ),
      completed: sanitizedTasks.filter((t) => t.status === "Completed"),
    };

    return res.status(200).json({
      success: true,
      summary,
      kanban,
      data: sanitizedTasks,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateEmployeeTaskDetails = async (req, res) => {
  try {
    const userId = req.user._id;
    const { taskId } = req.params;
    const { status, progress, comment, workUpdate } = req.body;

    const task = await TaskManagement.findOne({
      _id: taskId,
      assignedEmployee: userId,
    });
    if (!task) {
      return res
        .status(404)
        .json({ success: false, message: "Task not found or unauthorized" });
    }

    if (status) {
      task.status = status;
      if (status === "Completed") task.completedAt = new Date();
      task.taskHistory.push({
        action: `Status updated to ${status}`,
        updatedBy: userId,
      });
    }

    if (typeof progress === "number") {
      task.progress = progress;
    }

    if (comment) {
      task.comments.push({ comment, commentedBy: userId });
    }

    if (workUpdate) {
      task.taskHistory.push({
        action: `Work Update: ${workUpdate}`,
        updatedBy: userId,
      });
    }

    await task.save();

    return res.status(200).json({
      success: true,
      message: "Task updated successfully",
      data: sanitizeTaskWithAttachments(task, req),
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// 8. LEAVE MANAGEMENT
// ============================================================
exports.getEmployeeLeaveOverview = async (req, res) => {
  try {
    const userId = req.user._id;

    let balance = await LeaveBalance.findOne({ employeeId: userId });
    if (!balance) {
      balance = await LeaveBalance.create({
        employeeId: userId,
        totalLeaves: 20,
        usedLeaves: 0,
        remainingLeaves: 20,
      });
    }

    const leaves = await Leave.find({ employeeId: userId }).sort({
      createdAt: -1,
    });

    const casualLeaves = leaves
      .filter((l) => l.leaveType === "casual" && l.status === "approved")
      .reduce((a, b) => a + b.totalDays, 0);
    const sickLeaves = leaves
      .filter((l) => l.leaveType === "sick" && l.status === "approved")
      .reduce((a, b) => a + b.totalDays, 0);
    const pendingRequests = leaves.filter((l) =>
      l.status.includes("pending"),
    ).length;

    return res.status(200).json({
      success: true,
      summary: {
        totalLeaves: balance.totalLeaves,
        usedLeaves: balance.usedLeaves,
        remainingLeaves: balance.remainingLeaves,
        casualLeaves,
        sickLeaves,
        pendingRequests,
      },
      history: leaves,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.applyEmployeeLeaveRequest = async (req, res) => {
  try {
    const userId = req.user._id;
    const {
      startDate,
      endDate,
      reason,
      attachment,
    } = req.body;

    const user = await User.findById(userId);

    const actualStartDate =
      startDate || req.body.leaveDate || req.body.date || req.body.fromDate;
    const actualEndDate = endDate || req.body.toDate || actualStartDate;
    const leaveDuration = normalizeLeaveDuration(req.body);
    const dateValidation = validateLeaveDateRange(
      actualStartDate,
      actualEndDate,
      leaveDuration.isHalfDay,
    );
    if (dateValidation.error) {
      return res.status(400).json({ success: false, message: dateValidation.error });
    }

    const todayStr = toDateString(new Date());
    const startStr = toDateString(actualStartDate);

    if (startStr && startStr < todayStr) {
      return res.status(400).json({
        success: false,
        message: "Cannot apply for leave on past dates. Leave start date must be today or a future date.",
      });
    }

    const isHalfDayBool = leaveDuration.isHalfDay;
    const normalizedHalfDayType = leaveDuration.halfDayType;
    let normalizedLeaveType = leaveDuration.leaveType;
    if (!isHalfDayBool) {
      const validTypes = ["full_day", "sick", "paid", "unpaid"];
      if (normalizedLeaveType === "casual" || !validTypes.includes(normalizedLeaveType)) {
        normalizedLeaveType = "full_day";
      }
    }

    // Calculate working days excluding Sundays and Company-declared Holidays
    const {
      workingDays,
      totalCalendarDays,
      excludedSundays,
      excludedHolidays,
    } = await calculateWorkingLeaveDays(
      actualStartDate,
      actualEndDate,
      isHalfDayBool,
      { companyId: req.user?.companyId },
    );
    if (isHalfDayBool && workingDays !== 0.5) {
      return res.status(400).json({
        success: false,
        message: "Half-Day Leave can only be requested on a working day.",
      });
    }

    const totalDays = workingDays;

    // Check if leave balance is sufficient (only when totalDays > 0)
    const balance = await LeaveBalance.findOne({ employeeId: userId });
    if (balance && totalDays > 0 && balance.remainingLeaves < totalDays) {
      return res.status(400).json({
        success: false,
        message: `Insufficient leave balance. Requested: ${totalDays} working days, Remaining: ${balance.remainingLeaves}`,
      });
    }

    const normalizedRole = String(user.role || "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");
    const isEmployeeOrIntern = ["employee", "intern"].includes(normalizedRole);
    const hasAssignedTeamLead =
      !isEmployeeOrIntern || Boolean(await getTeamLeadForUser(userId));

    const leave = await Leave.create({
      employeeId: userId,
      applicantRole: user.role,
      leaveType: normalizedLeaveType,
      startDate: actualStartDate,
      endDate: actualEndDate,
      totalDays,
      isHalfDay: isHalfDayBool,
      halfDayType: normalizedHalfDayType,
      reason: reason || req.body.remark || "",
      attachment: attachment || "",
      status:
        user.role === "team lead" ||
        (isEmployeeOrIntern && !hasAssignedTeamLead)
          ? "pending_hr"
          : "pending",
      teamLeadStatus:
        user.role === "team lead" ||
        (isEmployeeOrIntern && !hasAssignedTeamLead)
          ? "skipped"
          : "pending",
      hrStatus: "pending",
    });

    // Auto create leave balance if not exists
    if (!balance) {
      await LeaveBalance.create({
        employeeId: userId,
        totalLeaves: 20,
        usedLeaves: 0,
        remainingLeaves: 20,
      });
    }

    return res.status(201).json({
      success: true,
      message: "Leave request submitted successfully",
      data: leave,
      calculation: {
        workingDays,
        totalCalendarDays,
        excludedSundays,
        excludedHolidays,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// 9. NOTIFICATION CENTER
// ============================================================
exports.getEmployeeNotifications = async (req, res) => {
  try {
    const userId = req.user._id;

    const notifications = await Notification.find({ userId }).sort({ createdAt: -1 });
    const visibleNotifications = notifications.filter((notification) => {
      const notificationUserId = notification.userId?._id || notification.userId;
      return String(notificationUserId || "") === String(userId);
    });
    const unreadCount = visibleNotifications.filter((n) => !n.isRead).length;

    return res.status(200).json({
      success: true,
      unreadCount,
      data: visibleNotifications,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.markNotificationAsRead = async (req, res) => {
  try {
    const { id } = req.params;

    if (id === "read-all") {
      await Notification.updateMany(
        { userId: req.user._id },
        { $set: { read: true, isRead: true, readAt: new Date() } },
      );
    } else {
      await Notification.findOneAndUpdate(
        { _id: id, userId: req.user._id },
        { $set: { read: true, isRead: true, readAt: new Date() } },
      );
    }

    return res
      .status(200)
      .json({ success: true, message: "Notifications updated" });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};


exports.getEmployeeDeductions = async (req, res) => {
  try {
    const userId = req.user._id;
    const { month, year, status } = req.query;
    const EmployeeDeduction = require("../models/EmployeeDeduction");

    const query = {
      $or: [{ employeeId: userId }, { userId }],
    };

    if (month) query.month = Number(month);
    if (year) query.year = Number(year);
    if (status) query.status = status;

    const deductions = await EmployeeDeduction.find(query)
      .populate("deductionMasterId", "name code category isLegallyPermissible")
      .populate("approvedBy", "name email")
      .sort({ year: -1, month: -1, createdAt: -1 });

    return res.status(200).json({
      success: true,
      count: deductions.length,
      data: deductions,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
