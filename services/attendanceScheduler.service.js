const mongoose = require("mongoose");
const User = require("../models/User");
const { excludeArchivedEmployeeUsers } = require("./employeeArchive.service");
const Employee = require("../models/Employee");
const Attendance = require("../models/Attendance");
const Leave = require("../models/Leave");
const Holiday = require("../models/Holiday");
const Company = require("../models/Company");
const AttendanceJobLog = require("../models/AttendanceJobLog");
const {
  getActualCheckInTime,
  isApprovedAdministrativeAdjustment,
} = require("../utils/attendanceTimeline");
const DEFAULT_SATURDAY_HOLIDAY_WEEKS = require("../utils/defaultSaturdayHolidayWeeks");
const {
  AUTO_CHECKOUT_RADIUS_METERS,
  GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
  GEOFENCE_MAX_GPS_ACCURACY_METERS,
  MAX_LOCATION_AGE_SECONDS,
  MAX_OUTSIDE_UPDATE_GAP_SECONDS,
  FINAL_LOCATION_VERIFICATION,
} = require("../utils/geofence");
const { normalizeLeaveDuration, toDateString } = require("../utils/leaveUtils");
const {
  toISTDate,
  getISTDateString,
  timeStringToMinutes,
  getWorkingHours,
  determineAttendanceStatus,
  normalizeAttendanceSettings,
} = require("./attendanceCalculationService");
const { getActiveAttendanceRules } = require("./attendanceRulesService");
const { resolveAttendanceContext, createExceptionOnce } = require("./shiftWfhIntegrationService");
const { createAlert } = require("./notification.service");
const { notify } = require("../utils/sendNotification");

/**
 * Helper to normalize role for Attendance schema
 */
const normalizeUserType = (role) => {
  const r = (role || "").toLowerCase().trim();
  if (r.includes("intern")) return "intern";
  if (r.includes("lead")) return "team lead";
  if (r.includes("hr")) return "hr";
  if (r.includes("admin")) return "admin";
  if (r.includes("accountant")) return "accountant";
  if (r.includes("ca")) return "ca";
  return "employee";
};

/**
 * Run Daily Attendance Finalization for a given date in IST
 *
 * @param {Object} options
 * @param {string|Date} [options.targetDate] - Target date string "YYYY-MM-DD" or Date object (default today in IST)
 * @param {string} [options.executionType="SCHEDULED"] - SCHEDULED, CATCH_UP, MANUAL, PREVIEW
 * @param {boolean} [options.dryRun=false] - If true, only previews actions without database modifications
 */
const runDailyAttendanceFinalization = async ({
  targetDate,
  executionType = "SCHEDULED",
  dryRun = false,
} = {}) => {
  const targetDateStr = targetDate ? toDateString(targetDate) : getISTDateString();
  const [year, month, day] = targetDateStr.split("-").map(Number);
  const targetDateObj = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));

  const summary = {
    date: targetDateStr,
    executionType,
    dryRun,
    isSunday: false,
    isHoliday: false,
    reason: "",
    totalEligibleEmployees: 0,
    checkedIn: 0,
    markedAbsent: 0,
    preservedLeaves: 0,
    preservedHalfDayLeaves: 0,
    pendingLeaves: 0,
    approvedAdjustments: 0,
    skippedFutureJoiners: 0,
    skippedInactive: 0,
    skippedWeeklyOff: 0,
    details: [],
    errors: [],
  };

  try {
    // 1. Check if Sunday (Weekly Holiday)
    const dayOfWeek = targetDateObj.getUTCDay(); // 0 = Sunday
    if (dayOfWeek === 0) {
      summary.isSunday = true;
      summary.reason = "Sunday is a weekly holiday. Absent marking is skipped.";

      if (!dryRun) {
        await AttendanceJobLog.findOneAndUpdate(
          { jobName: "DAILY_ATTENDANCE_FINALIZATION", date: targetDateStr },
          {
            $set: {
              targetDate: targetDateObj,
              executedAt: new Date(),
              executionType,
              status: "SKIPPED",
              isSunday: true,
              isHoliday: false,
              reason: summary.reason,
              summary,
            },
          },
          { upsert: true, new: true }
        );
      }

      return { success: true, skipped: true, summary };
    }

    // 2. Check Holiday Master
    const holidayRecords = await Holiday.find({
      holidayDate: {
        $gte: new Date(Date.UTC(year, month - 1, day - 1, 0, 0, 0)),
        $lte: new Date(Date.UTC(year, month - 1, day + 1, 23, 59, 59)),
      },
    });

    const holidayMatch = holidayRecords.find((h) => toDateString(h.holidayDate) === targetDateStr);
    if (holidayMatch) {
      summary.isHoliday = true;
      summary.reason = `Configured holiday in Holiday Master: ${holidayMatch.holidayName || "Company Holiday"}. Absent marking is skipped.`;

      if (!dryRun) {
        await AttendanceJobLog.findOneAndUpdate(
          { jobName: "DAILY_ATTENDANCE_FINALIZATION", date: targetDateStr },
          {
            $set: {
              targetDate: targetDateObj,
              executedAt: new Date(),
              executionType,
              status: "SKIPPED",
              isSunday: false,
              isHoliday: true,
              reason: summary.reason,
              summary,
            },
          },
          { upsert: true, new: true }
        );
      }

      return { success: true, skipped: true, summary };
    }

    // 3. Fetch Active Users expected to work
    const eligibleUsers = await User.find(await excludeArchivedEmployeeUsers({
      isApproved: { $ne: false },
      isActive: { $ne: false },
      isDeactivated: { $ne: true },
      isDeleted: { $ne: true },
      role: {
        $in: [
          "employee",
          "intern",
          "team lead",
          "Employee",
          "Intern",
          "Team Lead",
          "teamlead",
        ],
      },
    })).select("_id name email role joiningDate dateOfJoining uniqueID status isDeactivated companyId");

    const userIds = eligibleUsers.map((u) => u._id);
    const companyIds = [...new Set(
      eligibleUsers
        .map((user) => user.companyId)
        .filter(Boolean)
        .map((id) => id.toString())
    )];
    const companies = companyIds.length
      ? await Company.find({ _id: { $in: companyIds } })
          .select("_id weeklyOff attendanceSettings")
          .lean()
      : [];
    const companyById = new Map(companies.map((company) => [company._id.toString(), company]));

    // 4. Fetch Linked Employee Profiles for joiningDate / status checks
    const employeeDocs = await Employee.find({
      $or: [
        { userID: { $in: userIds } },
        { userId: { $in: userIds } },
        { _id: { $in: userIds } },
      ],
    }).select("_id userID userId joiningDate dateOfJoining employeeStatus status isDeactivated");

    const empByUserMap = new Map();
    employeeDocs.forEach((emp) => {
      const uId = emp.userID || emp.userId;
      if (uId) {
        empByUserMap.set(uId.toString(), emp);
      }
      empByUserMap.set(emp._id.toString(), emp);
    });

    // 5. Fetch Existing Attendance Records for this date
    const existingAttendances = await Attendance.find({
      date: targetDateStr,
      userId: { $in: userIds },
    });

    const attendanceByUserMap = new Map();
    existingAttendances.forEach((att) => {
      attendanceByUserMap.set(att.userId.toString(), att);
    });

    // 6. Fetch Leaves Covering Target Date
    const targetDayStart = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
    const targetDayEnd = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));

    const leaveRecords = await Leave.find({
      employeeId: { $in: userIds },
      startDate: { $lte: targetDayEnd },
      endDate: { $gte: targetDayStart },
      status: { $in: ["approved", "pending", "pending_hr", "pending_admin"] },
    });

    const approvedLeaveMap = new Map();
    const pendingLeaveMap = new Map();

    leaveRecords.forEach((l) => {
      const uId = l.employeeId.toString();
      if (l.status === "approved") {
        approvedLeaveMap.set(uId, l);
      } else {
        pendingLeaveMap.set(uId, l);
      }
    });

    // 7. Process Each Eligible Employee
    for (const user of eligibleUsers) {
      const uIdStr = user._id.toString();
      const empDoc = empByUserMap.get(uIdStr);
      const company = user.companyId
        ? companyById.get(user.companyId.toString())
        : null;

      // Verify Employment Status
      const empStatus = (empDoc?.employeeStatus || empDoc?.status || user.status || "Active").toLowerCase();
      if (
        empDoc?.isDeactivated === true ||
        user.isDeactivated === true ||
        empStatus === "inactive" ||
        empStatus === "resigned" ||
        empStatus === "terminated"
      ) {
        summary.skippedInactive++;
        continue;
      }

      // Check Joining Date
      const rawJoinDate =
        empDoc?.joiningDate ||
        empDoc?.dateOfJoining ||
        user.joiningDate ||
        user.dateOfJoining;

      if (rawJoinDate) {
        const joinDateStr = toDateString(rawJoinDate);
        if (joinDateStr && joinDateStr > targetDateStr) {
          // Employee has not joined yet as of this date!
          summary.skippedFutureJoiners++;
          summary.details.push({
            userId: user._id,
            userName: user.name,
            action: "SKIPPED_FUTURE_JOINER",
            reason: `Joining date (${joinDateStr}) is after target date (${targetDateStr})`,
          });
          continue;
        }
      }

      if (
        isConfiguredWeeklyOff(
          company?.weeklyOff,
          targetDateObj,
          company?.attendanceSettings
        )
      ) {
        summary.skippedWeeklyOff++;
        summary.details.push({
          userId: user._id,
          userName: user.name,
          action: "SKIPPED_WEEKLY_OFF",
        });
        continue;
      }

      summary.totalEligibleEmployees++;

      const existingAtt = attendanceByUserMap.get(uIdStr);
      const approvedLeave = approvedLeaveMap.get(uIdStr);
      const pendingLeave = pendingLeaveMap.get(uIdStr);

      // A. Existing Check-In Punch: NEVER overwrite
      if (existingAtt && existingAtt.checkInTime) {
        if (!dryRun) {
          const context = await resolveAttendanceContext(user._id, targetDateStr);
          existingAtt.workDate = context.workDate;
          existingAtt.shiftId = context.shiftId || existingAtt.shiftId || null;
          existingAtt.wfhRequestId = context.wfhRequest?._id || existingAtt.wfhRequestId || null;
          existingAtt.workLocation = context.wfhRequest?.workLocation || existingAtt.workLocation || null;
          await existingAtt.save();
        }
        summary.checkedIn++;
        summary.details.push({
          userId: user._id,
          userName: user.name,
          action: "PRESERVE_EXISTING_PUNCH",
          checkInTime: existingAtt.checkInTime,
          status: existingAtt.status,
        });
        continue;
      }

      // B. Authorized Attendance Adjustment: NEVER overwrite
      if (
        existingAtt &&
        existingAtt.approvalStatus === "approved" &&
        existingAtt.status !== "absent" &&
        existingAtt.status !== "leave"
      ) {
        summary.approvedAdjustments++;
        summary.details.push({
          userId: user._id,
          userName: user.name,
          action: "PRESERVE_AUTHORIZED_ADJUSTMENT",
          status: existingAtt.status,
          adjustmentReason: existingAtt.adjustmentReason,
        });
        continue;
      }

      const approvedLeaveDuration = approvedLeave
        ? normalizeLeaveDuration(approvedLeave)
        : null;

      // C. Approved Full-Day Leave: Preserve leave, do not mark absent
      const isApprovedFullDay = approvedLeave && !approvedLeaveDuration.isHalfDay;
      if (isApprovedFullDay) {
        summary.preservedLeaves++;
        summary.details.push({
          userId: user._id,
          userName: user.name,
          action: "PRESERVE_APPROVED_FULL_DAY_LEAVE",
          leaveId: approvedLeave._id,
        });

        if (!dryRun) {
          await Attendance.findOneAndUpdate(
            { userId: user._id, date: targetDateStr },
            {
              $setOnInsert: {
                userId: user._id,
                userType: normalizeUserType(user.role),
                date: targetDateStr,
                totalWorkTime: 0,
                totalBreakTime: 0,
                isLate: false,
              },
              $set: {
                status: "leave",
                approvalStatus: "approved",
                adjustmentReason: `Approved Full-Day Leave (${approvedLeave.leaveType})`,
              },
            },
            { upsert: true, new: true }
          );
        }
        continue;
      }

      // D. Approved Half-Day Leave: Only remaining half is unworked
      const isApprovedHalfDay = approvedLeave && approvedLeaveDuration.isHalfDay;
      const approvedHalfDayType = approvedLeaveDuration?.halfDayType || "first-half";

      if (isApprovedHalfDay) {
        summary.preservedHalfDayLeaves++;
        summary.markedAbsent++;
        summary.details.push({
          userId: user._id,
          userName: user.name,
          action: "APPROVED_HALF_DAY_LEAVE_REMAINING_ABSENT",
          leaveId: approvedLeave._id,
          halfDayType: approvedHalfDayType,
        });

        if (!dryRun) {
          await Attendance.findOneAndUpdate(
            { userId: user._id, date: targetDateStr },
            {
              $setOnInsert: {
                userId: user._id,
                userType: normalizeUserType(user.role),
                date: targetDateStr,
                totalWorkTime: 0,
                totalBreakTime: 0,
                isLate: false,
              },
              $set: {
                status: "absent",
                approvalStatus: "approved",
                halfDayType: approvedHalfDayType,
                adjustmentReason: "Approved half-day leave; unworked half marked absent by attendance finalization",
              },
            },
            { upsert: true, new: true }
          );
        }
        continue;
      }

      // E. Pending Leave Request: Mark provisional absent without extra penalty
      if (pendingLeave) {
        summary.pendingLeaves++;
        summary.markedAbsent++;
        summary.details.push({
          userId: user._id,
          userName: user.name,
          action: "PROVISIONAL_ABSENT_PENDING_LEAVE",
          leaveId: pendingLeave._id,
        });

        if (!dryRun) {
          await Attendance.findOneAndUpdate(
            { userId: user._id, date: targetDateStr },
            {
              $setOnInsert: {
                userId: user._id,
                userType: normalizeUserType(user.role),
                date: targetDateStr,
                totalWorkTime: 0,
                totalBreakTime: 0,
                isLate: false,
              },
              $set: {
                status: "absent",
                approvalStatus: "approved",
                adjustmentReason: "Provisional absent (pending leave approval; extra penalties protected)",
              },
            },
            { upsert: true, new: true }
          );
        }
        continue;
      }

      // F. No Check-In on Working Day: Mark Absent
      const wfhContext = !dryRun
        ? await resolveAttendanceContext(user._id, targetDateStr)
        : null;
      if (wfhContext?.wfhRequest) {
        summary.details.push({
          userId: user._id,
          userName: user.name,
          action: "APPROVED_WFH_NO_CHECKIN",
          wfhRequestId: wfhContext.wfhRequest._id,
        });
        await createExceptionOnce({
          employeeId: user._id,
          exceptionType: "WFH_NO_CHECKIN",
          affectedDate: new Date(`${targetDateStr}T00:00:00.000Z`),
          description: "Approved WFH request exists but no check-in attendance punch was recorded.",
          severity: "medium",
        });
      }
      summary.markedAbsent++;
      summary.details.push({
        userId: user._id,
        userName: user.name,
        action: "MARK_ABSENT_NO_PUNCH",
      });

      if (!dryRun) {
        const attendanceUpdate = {
          status: "absent",
          approvalStatus: "approved",
          adjustmentReason: wfhContext?.wfhRequest
            ? "Approved WFH exists but no check-in punch was recorded"
            : "Auto marked absent by attendance finalization scheduler",
          workDate: targetDateStr,
          shiftId: wfhContext?.shiftId || null,
          wfhRequestId: wfhContext?.wfhRequest?._id || null,
          workLocation: wfhContext?.wfhRequest?.workLocation || null,
        };
        await Attendance.findOneAndUpdate(
          { userId: user._id, date: targetDateStr },
          {
            $setOnInsert: {
              userId: user._id,
              userType: normalizeUserType(user.role),
              date: targetDateStr,
              totalWorkTime: 0,
              totalBreakTime: 0,
              isLate: false,
            },
            $set: attendanceUpdate,
          },
          { upsert: true, new: true }
        );
      }
    }

    // 8. Record Execution Log
    if (!dryRun) {
      await AttendanceJobLog.findOneAndUpdate(
        { jobName: "DAILY_ATTENDANCE_FINALIZATION", date: targetDateStr },
        {
          $set: {
            targetDate: targetDateObj,
            executedAt: new Date(),
            executionType,
            status: "SUCCESS",
            isSunday: false,
            isHoliday: false,
            reason: `Finalized attendance for ${targetDateStr}. Marked absent: ${summary.markedAbsent}, Preserved leaves: ${summary.preservedLeaves}, Checked in: ${summary.checkedIn}`,
            summary,
          },
        },
        { upsert: true, new: true }
      );
    }

    return { success: true, summary };
  } catch (error) {
    summary.errors.push(error.message);

    if (!dryRun) {
      await AttendanceJobLog.findOneAndUpdate(
        { jobName: "DAILY_ATTENDANCE_FINALIZATION", date: targetDateStr },
        {
          $set: {
            targetDate: targetDateObj,
            executedAt: new Date(),
            executionType,
            status: "FAILED",
            reason: error.message,
            summary,
          },
        },
        { upsert: true, new: true }
      ).catch(() => {});
    }

    throw error;
  }
};

const runEndOfDayAutoCheckout = async ({
  targetDate,
  executionType = "SCHEDULED",
} = {}) => {
  const date = targetDate || getISTDateString(new Date(Date.now() - 24 * 60 * 60 * 1000));
  const existingLog = await AttendanceJobLog.findOne({
    jobName: "ATTENDANCE_AUTO_EOD",
    date,
    status: "SUCCESS",
  });
  if (existingLog) {
    return { date, executionType, closed: 0, alreadyCompleted: true };
  }

  const rules = await getActiveAttendanceRules();
  const records = await Attendance.find({
    date,
    checkInTime: { $ne: null },
    approvalStatus: { $in: ["approved", null] },
    checkOutTime: null,
    isAdjusted: { $ne: true },
  });
  let closed = 0;

  for (const attendance of records) {
    if (isApprovedAdministrativeAdjustment(attendance)) continue;
    const [year, month, day] = date.split("-").map(Number);
    const [hour, minute] = (attendance.officeEndTime || rules.officeEndTime)
      .split(":")
      .map(Number);
    const shiftEndTime = new Date(
      Date.UTC(year, month - 1, day, hour, minute) - 330 * 60 * 1000
    );
    const checkInTime = getActualCheckInTime(attendance);
    if (!checkInTime) continue;
    attendance.checkInAt = attendance.checkInAt || checkInTime;
    const openBreaks = (attendance.breaks || []).filter((item) => !item.endTime);
    const latestOpenBreakStart = openBreaks.reduce(
      (latest, item) => Math.max(latest, new Date(item.startTime).getTime()),
      0
    );
    const checkoutTime = new Date(
      Math.max(shiftEndTime.getTime(), new Date(checkInTime).getTime(), latestOpenBreakStart)
    );

    for (const breakItem of openBreaks) {
      breakItem.endTime = checkoutTime;
      const durationMinutes = Math.max(
        0,
        (checkoutTime.getTime() - new Date(breakItem.startTime).getTime()) / 60000
      );
      breakItem.duration = Number(durationMinutes.toFixed(2));
    }

    attendance.totalBreakTime = Number(
      (attendance.breaks || [])
        .filter((item) => item.endTime)
        .reduce((sum, item) => sum + (Number(item.duration) || 0), 0)
        .toFixed(2)
    );
    attendance.checkOutTime = checkoutTime;
    attendance.checkoutType = "AUTO_EOD";
    attendance.isAutoCheckout = true;
    attendance.checkoutRemarks = "Server-side end-of-day auto checkout";
    attendance.autoCheckedOut = true;
    attendance.autoCheckedOutBy = "AUTO_EOD";
    attendance.isActiveSession = false;

    const settings = normalizeAttendanceSettings({
      ...rules,
      ...attendance.toObject(),
    });
    const calculated = determineAttendanceStatus(
      {
        checkInTime,
        checkOutTime: checkoutTime,
        totalBreakTime: attendance.totalBreakTime,
      },
      settings,
      { isEvaluationFinal: true }
    );
    attendance.totalWorkTime = calculated.totalWorkTime;
    attendance.status = calculated.status;
    attendance.isLate = calculated.isLate;
    if (calculated.halfDayType) {
      attendance.halfDayType = calculated.halfDayType;
    }
    await attendance.save();
    closed++;
  }

  await AttendanceJobLog.findOneAndUpdate(
    { jobName: "ATTENDANCE_AUTO_EOD", date },
    {
      $set: {
        targetDate: new Date(`${date}T00:00:00.000Z`),
        executedAt: new Date(),
        executionType,
        status: "SUCCESS",
        reason: `End-of-day auto checkout completed for ${date}. Closed ${closed} open attendance record(s).`,
      },
    },
    { upsert: true, new: true }
  );
  return { date, executionType, closed };
};

/**
 * Global timer and watchdog references
 */
let schedulerTimer = null;
let eodSchedulerTimer = null;
let watchdogInterval = null;
let geofenceCheckoutInterval = null;
let schedulerStarted = false;
let geofenceCheckoutWorkerRunning = false;

const alertAdminsOfPendingGeofence = async (attendance, reason) => {
  const employee = await User.findById(attendance.userId)
    .select("name companyId")
    .lean();
  if (!employee?.companyId) {
    console.warn(
      `[AUTO_CHECKOUT] Admin alert not sent: employee company missing attendance=${attendance._id}`
    );
    return;
  }

  const message = `No fresh GPS update is available for ${employee.name || "an employee"}. The cause may be GPS, connectivity, or background-service restrictions; auto-checkout remains pending verification.`;
  const meta = {
    attendanceId: String(attendance._id),
    employeeId: String(attendance.userId),
    reason,
  };
  await createAlert({
    companyId: employee.companyId,
    type: "ATTENDANCE_GEOFENCE_VERIFICATION_PENDING",
    title: "Geofence checkout verification pending",
    message,
    severity: "WARNING",
    meta,
  });

  const admins = await User.find({
    companyId: employee.companyId,
    role: { $in: ["admin", "super admin", "superadmin", "hr"] },
    isDeactivated: { $ne: true },
  })
    .select("_id")
    .lean();
  await Promise.all(
    admins.map((admin) =>
      notify({
        userId: admin._id,
        companyId: employee.companyId,
        type: "ATTENDANCE_GEOFENCE_VERIFICATION_PENDING",
        title: "Geofence checkout verification pending",
        message,
        meta,
      })
    )
  );
  console.warn(
    `[AUTO_CHECKOUT] Admin alert created: ${reason} attendance=${attendance._id} recipients=${admins.length}`
  );
};

const processPendingGeofenceCheckouts = async ({ now = new Date() } = {}) => {
  if (geofenceCheckoutWorkerRunning) {
    return { processed: 0, skipped: true };
  }

  geofenceCheckoutWorkerRunning = true;
  let processed = 0;
  try {
    const pending = await Attendance.find({
      checkInTime: { $ne: null },
      checkOutTime: null,
      approvalStatus: "approved",
      isAdjusted: { $ne: true },
      $or: [
        { adjustmentReason: null },
        { adjustmentReason: { $exists: false } },
        { adjustmentReason: "" },
      ],
      "geofence.status": {
        $in: ["OUTSIDE_PENDING", "VERIFYING", "LOCATION_UNAVAILABLE"],
      },
    })
      .select("_id userId geofence breaks")
      .sort({ "geofence.checkoutDeadline": 1 })
      .limit(500)
      .lean();

    for (const attendance of pending) {
      const geofence = attendance.geofence || {};
      const capturedAt = geofence.lastLocationAt
        ? new Date(geofence.lastLocationAt)
        : null;
      const deadline = geofence.checkoutDeadline
        ? new Date(geofence.checkoutDeadline)
        : null;
      const accuracy = Number(geofence.lastAccuracy);
      const distance = Number(geofence.lastDistance);
      let pendingReason = null;

      if (attendance.breaks?.some((item) => !item.endTime)) {
        pendingReason = "ACTIVE_BREAK";
      } else if (!capturedAt || Number.isNaN(capturedAt.getTime())) {
        pendingReason = "LOCATION_UPDATE_MISSING";
      } else if (
        now.getTime() - capturedAt.getTime() < 0 ||
        now.getTime() - capturedAt.getTime() >
          MAX_LOCATION_AGE_SECONDS * 1000
      ) {
        pendingReason = "LOCATION_STALE";
      } else if (
        Number(geofence.consecutiveOutsideCount || 0) <
        GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD
      ) {
        pendingReason = "FINAL_VERIFICATION_PENDING";
      } else if (
        !Number.isFinite(accuracy) ||
        accuracy <= 0 ||
        accuracy > GEOFENCE_MAX_GPS_ACCURACY_METERS
      ) {
        pendingReason = "GPS_ACCURACY_LOW";
      } else if (
        !Number.isFinite(distance) ||
        distance - accuracy <= AUTO_CHECKOUT_RADIUS_METERS
      ) {
        pendingReason = "FINAL_VERIFICATION_PENDING";
      } else if (!FINAL_LOCATION_VERIFICATION) {
        pendingReason = "FINAL_VERIFICATION_PENDING";
      }

      if (pendingReason) {
        const update = await Attendance.updateOne(
          {
            _id: attendance._id,
            checkOutTime: null,
            "geofence.autoCheckoutReason": { $ne: pendingReason },
          },
          {
            $set: {
              "geofence.autoCheckoutStatus": "PENDING",
              "geofence.autoCheckoutReason": pendingReason,
            },
          }
        );
        if (update.modifiedCount) {
          console.warn(
            `[AUTO_CHECKOUT] Verification pending: ${pendingReason} attendance=${attendance._id}`
          );
          if (
            pendingReason === "LOCATION_STALE" ||
            pendingReason === "LOCATION_UPDATE_MISSING"
          ) {
            try {
              await alertAdminsOfPendingGeofence(attendance, pendingReason);
            } catch (error) {
              console.error(
                `[AUTO_CHECKOUT] ADMIN_ALERT_FAILED attendance=${attendance._id}: ${error.message}`
              );
            }
          }
        }
        continue;
      }

      console.log(`[AUTO_CHECKOUT] Deadline Reached: attendance=${attendance._id}`);
      console.log(`[AUTO_CHECKOUT] Final GPS Verified: attendance=${attendance._id}`);
      try {
        const updated = await require("../controllers/attendanceController")
          .executeAutoCheckout({
            attendanceId: attendance._id,
            userId: attendance.userId,
            location: {
              latitude: geofence.lastLatitude,
              longitude: geofence.lastLongitude,
              accuracy,
              distance,
            },
            deviceType: "background-scheduler",
            breachTime: geofence.outsideSince,
            reason: "verified_continuous_outside",
            verificationId: geofence.verificationId,
            checkoutTimeOverride: capturedAt,
          });
        if (updated?.checkOutTime) processed += 1;
      } catch (error) {
        const latestAttendance = await Attendance.findById(attendance._id)
          .select("checkOutTime")
          .lean();
        if (latestAttendance?.checkOutTime) {
          processed += 1;
          console.error(
            `[AUTO_CHECKOUT] Post-checkout action failed attendance=${attendance._id}: ${error.message}`
          );
          continue;
        }
        await Attendance.updateOne(
          { _id: attendance._id, checkOutTime: null },
          {
            $set: {
              "geofence.autoCheckoutStatus": "PENDING",
              "geofence.autoCheckoutReason": "DATABASE_UPDATE_FAILED",
            },
          }
        );
        console.error(
          `[AUTO_CHECKOUT] DATABASE_UPDATE_FAILED attendance=${attendance._id}: ${error.message}`
        );
      }
    }

    return { processed, skipped: false };
  } catch (error) {
    console.error(
      `[AUTO_CHECKOUT] Scheduler processing failed: DATABASE_UPDATE_FAILED: ${error.message}`
    );
    throw error;
  } finally {
    geofenceCheckoutWorkerRunning = false;
  }
};

/**
 * Compute milliseconds until a configured local time in IST.
 */
const getMsUntilNextIST4PM = (now = new Date()) => {
  return getMsUntilNextISTTime("16:00", now);
};

const isConfiguredWeeklyOff = (weeklyOff, date, attendanceSettings) => {
  const entries = Array.isArray(weeklyOff) ? weeklyOff : [];
  const weekday = date.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }).toLowerCase();
  const dayOfMonth = date.getUTCDate();
  const ordinal = Math.ceil(dayOfMonth / 7);

  if (weekday === "sunday") {
    return true;
  }

  if (weekday === "saturday") {
    const saturdayHolidayWeeks = Array.isArray(attendanceSettings?.saturdayHolidayWeeks)
      ? attendanceSettings.saturdayHolidayWeeks
      : DEFAULT_SATURDAY_HOLIDAY_WEEKS;
    return saturdayHolidayWeeks.includes(ordinal);
  }

  return entries.some((entry) => {
    const normalized = String(entry || "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
    return normalized === weekday;
  });
};

const getMsUntilNextISTTime = (time, now = new Date()) => {
  const istNow = toISTDate(now);
  const targetIST = new Date(istNow);

  const cutoffMinutes = timeStringToMinutes(time);
  targetIST.setUTCHours(
    Math.floor(cutoffMinutes / 60),
    cutoffMinutes % 60,
    0,
    0
  );

  // If the configured time has already passed today, target tomorrow.
  if (targetIST.getTime() <= istNow.getTime()) {
    targetIST.setUTCDate(targetIST.getUTCDate() + 1);
  }

  return targetIST.getTime() - istNow.getTime();
};

/**
 * Start the configured Asia/Kolkata attendance finalization scheduler
 * Includes automatic catch-up on server restarts and missed runs.
 *
 * @param {Object} [options]
 * @param {boolean} [options.forceCatchUp=false] - If true, forces catch-up evaluation regardless of current time
 */
const startAttendanceScheduler = async (options = {}) => {
  // Clear any existing timers
  if (schedulerTimer) clearTimeout(schedulerTimer);
  if (eodSchedulerTimer) clearTimeout(eodSchedulerTimer);
  if (watchdogInterval) clearInterval(watchdogInterval);
  if (geofenceCheckoutInterval) clearInterval(geofenceCheckoutInterval);
  schedulerStarted = true;

  console.log("⏰ [Attendance Scheduler] Initializing configured Asia/Kolkata attendance scheduler...");
  console.log("[AUTO_CHECKOUT] Scheduler running; polling persistent verification every 10 seconds.");
  processPendingGeofenceCheckouts().catch((error) => {
    console.error(`[AUTO_CHECKOUT] Scheduler startup check failed: ${error.message}`);
  });
  geofenceCheckoutInterval = setInterval(() => {
    if (!schedulerStarted) return;
    processPendingGeofenceCheckouts().catch((error) => {
      console.error(`[AUTO_CHECKOUT] Scheduler tick failed: ${error.message}`);
    });
  }, 10 * 1000);

  // 1. Immediate Catch-Up Check on Startup
  try {
    const istNow = toISTDate();
    const currentISTMinutes = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
    const activeRules = await getActiveAttendanceRules();
    const cutoffMinutes = timeStringToMinutes(activeRules.absentFromTime);

    if (options.forceCatchUp || currentISTMinutes >= cutoffMinutes) {
      const todayISTStr = getISTDateString();
      const existingSuccessLog = await AttendanceJobLog.findOne({
        jobName: "DAILY_ATTENDANCE_FINALIZATION",
        date: todayISTStr,
        status: { $in: ["SUCCESS", "SKIPPED"] },
      });

      if (!existingSuccessLog) {
        console.log(`⚡ [Attendance Scheduler] Catch-up triggered for ${todayISTStr} (configured absent time has passed)...`);
        await runDailyAttendanceFinalization({
          targetDate: todayISTStr,
          executionType: "CATCH_UP",
        });
        console.log(`✅ [Attendance Scheduler] Catch-up completed successfully for ${todayISTStr}.`);
      }
    }
  } catch (catchUpErr) {
    console.error(`⚠️ [Attendance Scheduler] Catch-up check error:`, catchUpErr.message);
  }

  try {
    const istNow = toISTDate();
    const currentISTMinutes = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
    if (options.forceCatchUp || currentISTMinutes >= 120) {
      const previousDate = getISTDateString(new Date(Date.now() - 24 * 60 * 60 * 1000));
      await runEndOfDayAutoCheckout({
        targetDate: previousDate,
        executionType: "CATCH_UP",
      });
    }
  } catch (eodCatchUpError) {
    console.error("⚠️ [Attendance Scheduler] EOD catch-up error:", eodCatchUpError.message);
  }

  // 2. Schedule the next configured absent-time execution
  const scheduleNextRun = () => {
    if (!schedulerStarted) return;
    getActiveAttendanceRules()
      .then((activeRules) => {
        if (!schedulerStarted) return;
        const msUntilRun = getMsUntilNextISTTime(activeRules.absentFromTime);
        const hours = (msUntilRun / (1000 * 60 * 60)).toFixed(2);
        console.log(`⏳ [Attendance Scheduler] Next finalization at ${activeRules.absentFromTime} IST (in ${hours} hours).`);

        schedulerTimer = setTimeout(async () => {
          try {
            if (!schedulerStarted) return;
            const latestRules = await getActiveAttendanceRules();
            const istNow = toISTDate();
            const currentISTMinutes = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
            if (currentISTMinutes >= timeStringToMinutes(latestRules.absentFromTime)) {
              const todayISTStr = getISTDateString();
              const existingLog = await AttendanceJobLog.findOne({
                jobName: "DAILY_ATTENDANCE_FINALIZATION",
                date: todayISTStr,
                status: { $in: ["SUCCESS", "SKIPPED"] },
              });
              if (!existingLog) {
                console.log(`🚀 [Attendance Scheduler] Running attendance finalization for ${todayISTStr}...`);
                await runDailyAttendanceFinalization({
                  targetDate: todayISTStr,
                  executionType: "SCHEDULED",
                });
                console.log(`✅ [Attendance Scheduler] Completed attendance finalization for ${todayISTStr}.`);
              }
            }
          } catch (err) {
            console.error(`❌ [Attendance Scheduler] Execution error:`, err.message);
          } finally {
            if (schedulerStarted) scheduleNextRun();
          }
        }, msUntilRun);
      })
      .catch((err) => {
        if (!schedulerStarted) return;
        console.error("❌ [Attendance Scheduler] Could not load active attendance rules:", err.message);
        schedulerTimer = setTimeout(scheduleNextRun, 60 * 1000);
      });
  };

  scheduleNextRun();

  const scheduleNextEodRun = () => {
    if (!schedulerStarted) return;
    const msUntilRun = getMsUntilNextISTTime("02:00");
    eodSchedulerTimer = setTimeout(async () => {
      try {
        if (!schedulerStarted) return;
        const previousDate = getISTDateString(new Date(Date.now() - 24 * 60 * 60 * 1000));
        await runEndOfDayAutoCheckout({
          targetDate: previousDate,
          executionType: "SCHEDULED",
        });
      } catch (error) {
        console.error("❌ [Attendance Scheduler] EOD auto-checkout error:", error.message);
      } finally {
        if (schedulerStarted) scheduleNextEodRun();
      }
    }, msUntilRun);
  };
  scheduleNextEodRun();

  // 3. Periodic Watchdog (Every minute)
  // Ensures any missed schedule due to clock jumps, sleep, or restarts is caught up
  watchdogInterval = setInterval(async () => {
    try {
      if (!schedulerStarted) return;
      const istNow = toISTDate();
      const currentISTMinutes = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
      const activeRules = await getActiveAttendanceRules();
      if (currentISTMinutes >= 120) {
        const previousDate = getISTDateString(new Date(Date.now() - 24 * 60 * 60 * 1000));
        await runEndOfDayAutoCheckout({
          targetDate: previousDate,
          executionType: "CATCH_UP",
        });
      }
      if (currentISTMinutes >= timeStringToMinutes(activeRules.absentFromTime)) {
        const todayISTStr = getISTDateString();
        const existingLog = await AttendanceJobLog.findOne({
          jobName: "DAILY_ATTENDANCE_FINALIZATION",
          date: todayISTStr,
          status: { $in: ["SUCCESS", "SKIPPED"] },
        });

        if (!existingLog) {
          console.log(`⚡ [Attendance Scheduler Watchdog] Running missed finalization for ${todayISTStr}...`);
          await runDailyAttendanceFinalization({
            targetDate: todayISTStr,
            executionType: "CATCH_UP",
          });
        }
      }
    } catch (error) {
      console.error("❌ [Attendance Scheduler Watchdog] Execution error:", error.message);
    }
  }, 60 * 1000);
};

const stopAttendanceScheduler = () => {
  schedulerStarted = false;
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
  if (eodSchedulerTimer) {
    clearTimeout(eodSchedulerTimer);
    eodSchedulerTimer = null;
  }
  if (watchdogInterval) {
    clearInterval(watchdogInterval);
    watchdogInterval = null;
  }
  if (geofenceCheckoutInterval) {
    clearInterval(geofenceCheckoutInterval);
    geofenceCheckoutInterval = null;
  }
};

module.exports = {
  runDailyAttendanceFinalization,
  runEndOfDayAutoCheckout,
  startAttendanceScheduler,
  stopAttendanceScheduler,
  processPendingGeofenceCheckouts,
  getMsUntilNextIST4PM,
  getMsUntilNextISTTime,
  isConfiguredWeeklyOff,
  normalizeUserType,
};
