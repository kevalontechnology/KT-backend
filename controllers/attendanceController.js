const mongoose = require("mongoose");
const crypto = require("crypto");
const Attendance = require("../models/Attendance");
const {
  buildAttendanceTimeline,
  getRecordedCheckInTime,
  getActualCheckInTime,
  resolveEffectiveAttendance,
  isApprovedAdministrativeAdjustment,
  getLiveWorkMinutes,
} = require("../utils/attendanceTimeline");
const { emitScopedEvent } = require("../utils/notificationSocket");
const { notifyAutoCheckoutSuccess } = require("../utils/attendanceNotifications");
const { notify } = require("../utils/sendNotification");
const { recordAuditEvent } = require("../services/auditLog.service");
const { excludeArchivedEmployeeUsers } = require("../services/employeeArchive.service");
const {
  determineAttendanceStatus,
  calculateCheckInStatus: calcCheckInStatus,
  normalizeAttendanceSettings,
  timeStringToMinutes,
} = require("../services/attendanceCalculationService");
const {
  getISTClock,
  evaluateMobileAutoApproval,
} = require("../services/attendanceAutoApproval.service");
const { getActiveAttendanceRules, saveAttendanceRules } = require("../services/attendanceRulesService");
const { getOfficeRadiusForUser } = require("../services/officeGeofence.service");
const { runDailyAttendanceFinalization } = require("../services/attendanceScheduler.service");
const { resolveAttendanceContext } = require("../services/shiftWfhIntegrationService");
const {
  acquireAttendancePermissionLock,
  getActiveOutsidePermission,
  getOutsidePermissionAtTime,
  getOutsidePermissionDuringInterval,
  releaseAttendancePermissionLock,
} = require("../services/outsideGeofencePermission.service");
const User = require("../models/User");
const {
  OFFICE_LOCATION,
  CHECK_IN_RADIUS_METERS,
  AUTO_CHECKOUT_RADIUS_METERS,
  calculateDistanceMeters,
  GEOFENCE_AUTO_CHECKOUT_DELAY_SECONDS,
  LOCATION_FETCH_INTERVAL_SECONDS,
  GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
  GEOFENCE_MAX_GPS_ACCURACY_METERS,
  MAX_LOCATION_AGE_SECONDS,
  MAX_OUTSIDE_UPDATE_GAP_SECONDS,
  OUTSIDE_LOCATION_INTERVAL_SECONDS,
  FINAL_LOCATION_VERIFICATION,
  validateAttendanceGeofence,
  isBreakStartActive,
  isWebAttendanceRequest,
} = require("../utils/geofence");

// ============================================================
// BASIC HELPERS
// ============================================================

const pad = (value) => String(value).padStart(2, "0");

const resolveAttendanceUserId = (req) => {
  const authenticatedUserId =
    req.user?._id ||
    req.user?.id;
  const requestedUserId =
    req.body?.userId ||
    req.body?.user_id ||
    req.body?.employeeId ||
    req.body?.id ||
    req.query?.userId ||
    req.query?.user_id ||
    req.query?.id;

  return {
    userId: authenticatedUserId || requestedUserId,
    hasMismatch: Boolean(
      authenticatedUserId &&
      requestedUserId &&
      String(authenticatedUserId) !== String(requestedUserId)
    ),
  };
};

const getAttendanceGeofenceResult = (req, radius) => {
  if (isWebAttendanceRequest(req)) {
    return {
      isInside: true,
      distance: null,
      latitude: null,
      longitude: null,
      error: null,
    };
  }

  return validateAttendanceGeofence(req.body, radius);
};

const isValidAttendanceDate = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

const getLocationCapturedAt = (payload) => {
  const rawTime =
    payload.locationAt ??
    payload.locationTimestamp ??
    payload.gpsTimestamp ??
    payload.recordedAt ??
    payload.capturedAt ??
    payload.timestamp ??
    payload.location?.timestamp ??
    payload.location?.locationTimestamp ??
    payload.location?.gpsTimestamp ??
    payload.location?.capturedAt ??
    payload.location?.recordedAt ??
    payload.coords?.timestamp ??
    payload.coords?.capturedAt ??
    payload.position?.timestamp ??
    payload.position?.capturedAt ??
    payload.position?.coords?.timestamp ??
    payload.position?.coords?.capturedAt;
  if (rawTime === undefined || rawTime === null || rawTime === "") {
    return null;
  }
  if (typeof rawTime === "number" || /^\d+$/.test(String(rawTime))) {
    const numeric = Number(rawTime);
    if (!Number.isFinite(numeric)) return null;
    const millis = String(Math.trunc(numeric)).length === 10 ? numeric * 1000 : numeric;
    const timestamp = new Date(millis);
    return Number.isNaN(timestamp.getTime()) ? null : timestamp;
  }
  const timestamp = new Date(rawTime);
  return Number.isNaN(timestamp.getTime()) ? null : timestamp;
};

const getHistoricalBreakConflict = (
  attendance,
  startAt,
  endAt,
  { includeEnd = false } = {}
) => {
  for (const breakItem of attendance.breaks || []) {
    const breakStart = new Date(breakItem.startTime);
    if (Number.isNaN(breakStart.getTime())) {
      return { reviewRequired: true };
    }

    const breakEnd = breakItem.endTime
      ? new Date(breakItem.endTime)
      : null;
    if (breakEnd && (Number.isNaN(breakEnd.getTime()) || breakEnd < breakStart)) {
      return { reviewRequired: true };
    }

    const overlaps =
      includeEnd
        ? breakStart <= endAt && (!breakEnd || breakEnd > startAt)
        : breakStart < endAt && (!breakEnd || breakEnd > startAt);
    if (overlaps) {
      return { reviewRequired: false };
    }
  }
  return null;
};

const getBreakMinutesAtCheckout = (attendance, checkoutTime) => {
  let postCheckoutBreakMinutes = 0;
  for (const breakItem of attendance.breaks || []) {
    const breakStart = new Date(breakItem.startTime);
    if (Number.isNaN(breakStart.getTime()) || breakStart <= checkoutTime) {
      continue;
    }

    const breakEnd = breakItem.endTime
      ? new Date(breakItem.endTime)
      : null;
    const duration = Number(breakItem.duration);
    postCheckoutBreakMinutes +=
      Number.isFinite(duration) && duration > 0
        ? duration
        : breakEnd && !Number.isNaN(breakEnd.getTime())
        ? Math.max(0, (breakEnd.getTime() - breakStart.getTime()) / 60000)
        : 0;
  }
  return Math.max(
    0,
    Number(attendance.totalBreakTime || 0) - postCheckoutBreakMinutes
  );
};

const clearGeofenceVerification = (attendance, status = "INSIDE") => {
  attendance.geofence = attendance.geofence || {};
  attendance.geofence.status = status;
  attendance.geofence.autoCheckoutStatus =
    status === "INSIDE" ? "CANCELLED" : "PENDING";
  attendance.geofence.autoCheckoutReason =
    status === "LOCATION_UNAVAILABLE" ? "FINAL_VERIFICATION_PENDING" : null;
  attendance.geofence.outsideSince = null;
  attendance.geofence.checkoutDeadline = null;
  attendance.geofence.consecutiveOutsideCount = 0;
  attendance.geofence.verificationId = null;
  attendance.outsideGeofenceAt = null;
  attendance.outsideGeofenceCountdown = 0;
  attendance.outsideGeofenceReadingCount = 0;
};

const pauseGeofenceVerification = (attendance, reason) => {
  attendance.geofence = attendance.geofence || {};
  attendance.geofence.status = "LOCATION_UNAVAILABLE";
  attendance.geofence.autoCheckoutStatus =
    attendance.geofence.outsideSince ? "PENDING" : "PENDING";
  attendance.geofence.autoCheckoutReason = reason;
};

const parseIsoCheckoutTime = (value) => {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:0\d|1\d|2[0-3]):[0-5]\d)$/i.test(value) ||
    !isValidAttendanceDate(value.slice(0, 10))
  ) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const normalizeRoleValue = (value) => {
  if (value === null || value === undefined) {
    return "";
  }

  const normalized = String(value).trim().toLowerCase();
  const compact = normalized.replace(/[\s_-]+/g, "");

  if (
    compact === "teamlead" ||
    compact === "teamleader"
  ) {
    return "team lead";
  }

  if (compact === "employee" || compact === "staff") {
    return "employee";
  }

  if (compact === "intern") {
    return "intern";
  }

  if (
    compact === "hr" ||
    compact === "hrmanager" ||
    compact === "hradmin" ||
    compact.startsWith("hr") ||
    compact.includes("humanresource")
  ) {
    return "hr";
  }

  if (
    compact === "admin" ||
    compact === "superadmin" ||
    compact === "administrator" ||
    compact.includes("admin")
  ) {
    return "admin";
  }

  if (compact === "accountant") {
    return "accountant";
  }

  if (compact === "ca") {
    return "ca";
  }

  return normalized;
};

exports.__test__normalizeRoleValue = normalizeRoleValue;


// ============================================================
// DEFAULT SETTINGS
// ============================================================

const DEFAULT_OFFICE_START_TIME = "09:00";
const DEFAULT_LATE_CUTOFF = "10:10";
const DEFAULT_HALF_DAY_CUTOFF = "10:30";
const DEFAULT_ABSENT_CUTOFF = "15:00";
const DEFAULT_OFFICE_END_TIME = "19:00";

const DEFAULT_PRESENT_HOURS = 8;
const DEFAULT_HALF_DAY_HOURS = 4;
const DEFAULT_BREAK_LIMIT = 60;

// ============================================================
// NORMALIZE TIME
// ============================================================

const normalizeTime = (value, fallback) => {
  if (
    value === undefined ||
    value === null ||
    value === ""
  ) {
    return fallback;
  }

  if (typeof value !== "string") {
    return fallback;
  }

  const parts = value.trim().split(":");

  if (parts.length < 2) {
    return fallback;
  }

  const hour = Number(parts[0]);
  const minute = Number(parts[1]);

  if (isNaN(hour) || isNaN(minute)) {
    return fallback;
  }

  return `${pad(hour)}:${pad(minute)}`;
};

// ============================================================
// RESOLVE TEAM MEMBER USER IDS (FOR TEAM LEAD ATTENDANCE SCOPE)
// ============================================================
const resolveTeamMemberUserIds = async (teamLeadUserId) => {
  if (!teamLeadUserId) return null;
  try {
    const Team = require("../models/Team");
    const Employee = require("../models/Employee");
    const User = require("../models/User");
    const rawId = String(teamLeadUserId).trim();
    const objectId = mongoose.Types.ObjectId.isValid(rawId)
      ? new mongoose.Types.ObjectId(rawId)
      : null;
    const leadMatch = objectId ? [rawId, objectId] : [rawId];

    const leadEmployee = await Employee.findOne({
      $or: [
        { userID: { $in: leadMatch } },
        { userId: { $in: leadMatch } },
        { _id: { $in: leadMatch } },
      ],
    })
      .select("_id userID userId")
      .lean();

    const employeeLeadMatch = leadEmployee
      ? [...leadMatch, leadEmployee._id, String(leadEmployee._id)]
      : leadMatch;

    const [teams, directEmployees] = await Promise.all([
      Team.find({
        $or: [
          { teamLeadUser: { $in: employeeLeadMatch } },
          { teamLeadEmployee: { $in: employeeLeadMatch } },
          { teamLead: { $in: employeeLeadMatch } },
          { teamLeadId: { $in: employeeLeadMatch.map(String) } },
        ],
      })
        .select("employees members teamLeadUser teamLeadEmployee")
        .lean(),
      Employee.find({
        $or: [
          { teamLeadUser: { $in: employeeLeadMatch } },
          { teamLeadEmployee: { $in: employeeLeadMatch } },
          { teamLead: { $in: employeeLeadMatch } },
          { teamLeadId: { $in: employeeLeadMatch.map(String) } },
        ],
      })
        .select("_id userID userId")
        .lean(),
    ]);

    const memberUserIds = new Set();

    directEmployees.forEach((emp) => {
      if (emp._id) memberUserIds.add(String(emp._id));
      if (emp.userID) memberUserIds.add(String(emp.userID));
      if (emp.userId) memberUserIds.add(String(emp.userId));
    });

    const empIdsToFetch = [];
    teams.forEach((t) => {
      (t.employees || []).forEach((e) => {
        const idStr = String(e._id || e);
        memberUserIds.add(idStr);
        if (mongoose.isValidObjectId(idStr)) {
          empIdsToFetch.push(new mongoose.Types.ObjectId(idStr));
        }
      });
      (t.members || []).forEach((m) => {
        const uId = m.user || m.userId || m.employee || m.employeeId || m;
        if (uId) memberUserIds.add(String(uId));
      });
    });

    if (empIdsToFetch.length > 0) {
      const linkedEmps = await Employee.find({ _id: { $in: empIdsToFetch } })
        .select("_id userID userId")
        .lean();
      linkedEmps.forEach((emp) => {
        if (emp.userID) memberUserIds.add(String(emp.userID));
        if (emp.userId) memberUserIds.add(String(emp.userId));
        if (emp._id) memberUserIds.add(String(emp._id));
      });
    }

    const excludedLeadIds = new Set([
      String(teamLeadUserId),
      ...(leadEmployee
        ? [String(leadEmployee._id), String(leadEmployee.userID || ""), String(leadEmployee.userId || "")]
        : []),
    ]);

    return Array.from(memberUserIds)
      .filter((id) => !excludedLeadIds.has(String(id)))
      .map((id) =>
        mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id
      );
  } catch (err) {
    console.error("resolveTeamMemberUserIds error:", err);
    return null;
  }
};

// ============================================================
// GET ATTENDANCE SETTINGS
// ============================================================

const getAttendanceSettings = (source = {}) => {
  return normalizeAttendanceSettings(source);
};

// ============================================================
// IST DATE PARTS
// ============================================================

const getISTDateParts = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(date));

  const get = (type) =>
    parts.find(
      (part) => part.type === type
    )?.value;

  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
};

// ============================================================
// GET TODAY IST
// ============================================================

const getToday = (date = new Date()) => {
  const parts = getISTDateParts(date);

  return `${parts.year}-${parts.month}-${parts.day}`;
};

// ============================================================
// FORMAT IST TIME
// ============================================================

const formatISTTime = (value) => {
  if (!value) return null;

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return null;
  }

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const hour = parts.find(
    (part) => part.type === "hour"
  )?.value;

  const minute = parts.find(
    (part) => part.type === "minute"
  )?.value;

  return `${hour}:${minute}`;
};

// ============================================================
// FORMAT IST DATE TIME
// ============================================================

const formatISTDateTime = (value) => {
  if (!value) return null;

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return null;
  }

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const get = (type) =>
    parts.find(
      (part) => part.type === type
    )?.value;

  return `${get("year")}-${get("month")}-${get(
    "day"
  )} ${get("hour")}:${get("minute")}:${get(
    "second"
  )}`;
};

// ============================================================
// IST PARTS -> UTC DATE
// ============================================================

const getISTDateFromParts = ({
  year,
  month,
  day,
  hour,
  minute,
  second,
}) => {
  const utcHour = Number(hour) - 5;
  const utcMinute = Number(minute) - 30;

  return new Date(
    Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      utcHour,
      utcMinute,
      Number(second || 0)
    )
  );
};

// ============================================================
// CURRENT IST TIME
// ============================================================

const getISTNow = () => {
  const now = new Date();
  const parts = getISTDateParts(now);

  return getISTDateFromParts(parts);
};

// ============================================================
// CREATE IST TIME FOR A DATE
// ============================================================

const getTimeForDate = (
  date,
  timeString
) => {
  const parts = getISTDateParts(
    new Date(date)
  );

  const normalized = normalizeTime(
    timeString,
    DEFAULT_LATE_CUTOFF
  );

  const [hour, minute] =
    normalized.split(":");

  return getISTDateFromParts({
    ...parts,
    hour,
    minute,
    second: "00",
  });
};

// ============================================================
// CALCULATE ATTENDANCE STATUS USING THE SHARED SERVICE
// ============================================================

const calculateAttendanceStatus = (
  checkInTime,
  settings
) => {
  const normalized = normalizeAttendanceSettings(settings);
  const result = calcCheckInStatus(checkInTime, normalized);
  if (!checkInTime || Number.isNaN(new Date(checkInTime).getTime())) return result;

  return {
    ...result,
    lateCutoff: getTimeForDate(checkInTime, normalized.presentUntilTime),
    halfDayCutoff: getTimeForDate(checkInTime, normalized.halfDayCutoffTime),
    absentCutoff: getTimeForDate(checkInTime, normalized.absentCutoffTime),
  };
};

// ============================================================
// BACKWARD COMPATIBILITY
// ============================================================

const calculateLateStatus = (
  checkInTime,
  lateCutoffTime,
  absentCutoffTime
) => {
  const settings = {
    lateCutoffTime:
      normalizeTime(
        lateCutoffTime,
        DEFAULT_LATE_CUTOFF
      ),

    absentCutoffTime:
      normalizeTime(
        absentCutoffTime,
        DEFAULT_ABSENT_CUTOFF
      ),
  };

  const result =
    calculateAttendanceStatus(
      checkInTime,
      settings
    );

  return result;
};

// ============================================================
// GET WORKING HOURS
// ============================================================

const getWorkingHours = (
  checkIn,
  checkOut,
  breakTime = 0
) => {
  if (!checkIn || !checkOut) {
    return 0;
  }

  const checkInDate =
    new Date(checkIn);

  const checkOutDate =
    new Date(checkOut);

  let totalMinutes =
    (
      checkOutDate.getTime() -
      checkInDate.getTime()
    ) /
    (1000 * 60);

  const breakMinutes = Number(breakTime) || 0;

  totalMinutes -= breakMinutes;

  return Math.max(
    0,
    totalMinutes / 60
  );
};

// ============================================================
// CALCULATE BREAK TIMER STATE & REMINDER NOTIFICATIONS
// ============================================================

const calculateBreakTimerState = (attendance) => {
  const maxSeconds = 3600; // 60 minutes max limit

  if (!attendance || !Array.isArray(attendance.breaks)) {
    return {
      isOnBreak: false,
      status: "no_active_break",
      statusDisplay: "No Active Break",
      maxDurationMinutes: 60,
      maxDurationSeconds: maxSeconds,
      startTime: null,
      startTimeDisplay: null,
      startTimeFullDisplay: null,
      elapsedSeconds: 0,
      elapsedMinutes: 0,
      elapsedTimeDisplay: "0h 0m",
      remainingSeconds: maxSeconds,
      remainingMinutes: 60,
      remainingTimeDisplay: "1h 0m",
      isOverdue: false,
      overdueMinutes: 0,
      reminder: null,
      reminderTitle: null,
      reminderMessage: null,
      showPopup: false,
      popupType: null,
      serverTime: new Date().toISOString(),
      serverTimestamp: Date.now(),
    };
  }

  const activeBreak = attendance.breaks.find((b) => !b.endTime);

  if (!activeBreak || !activeBreak.startTime) {
    return {
      isOnBreak: false,
      status: "no_active_break",
      statusDisplay: "No Active Break",
      maxDurationMinutes: 60,
      maxDurationSeconds: maxSeconds,
      startTime: null,
      startTimeDisplay: null,
      startTimeFullDisplay: null,
      elapsedSeconds: 0,
      elapsedMinutes: 0,
      elapsedTimeDisplay: "0h 0m",
      remainingSeconds: maxSeconds,
      remainingMinutes: 60,
      remainingTimeDisplay: "1h 0m",
      isOverdue: false,
      overdueMinutes: 0,
      reminder: null,
      reminderTitle: null,
      reminderMessage: null,
      showPopup: false,
      popupType: null,
      serverTime: new Date().toISOString(),
      serverTimestamp: Date.now(),
    };
  }

  const now = new Date();
  const startTime = new Date(activeBreak.startTime);
  const elapsedSeconds = Math.max(0, Math.floor((now.getTime() - startTime.getTime()) / 1000));
  const elapsedMinutes = Math.floor(elapsedSeconds / 60);

  const remainingSeconds = Math.max(0, maxSeconds - elapsedSeconds);
  const remainingMinutes = Math.ceil(remainingSeconds / 60);

  const isOverdue = elapsedSeconds >= maxSeconds;
  const overdueMinutes = isOverdue ? Math.floor((elapsedSeconds - maxSeconds) / 60) : 0;

  let status = "on_break";
  let statusDisplay = "On Break";
  let reminder = null;
  let reminderTitle = null;
  let reminderMessage = null;
  let showPopup = false;
  let popupType = null;

  if (isOverdue) {
    status = "break_time_exceeded";
    statusDisplay = "Break Time Exceeded";
    reminder = "break_over";
    reminderTitle = "Break Time Over";
    reminderMessage = "Your break time is over. Please return to work.";
    showPopup = true;
    popupType = "overdue";
  } else if (remainingSeconds <= 300) { // 5 minutes or less
    status = "on_break";
    statusDisplay = "On Break (5m Left)";
    reminder = "5_min_left";
    reminderTitle = "5 Minutes Remaining";
    reminderMessage = "5 minutes remaining. Please return to work.";
    showPopup = true;
    popupType = "urgent";
  } else if (remainingSeconds <= 600) { // 10 minutes or less
    status = "on_break";
    statusDisplay = "On Break (10m Left)";
    reminder = "10_min_left";
    reminderTitle = "10 Minutes Remaining";
    reminderMessage = "10 minutes remaining. Please return to work soon.";
    showPopup = true;
    popupType = "warning";
  }

  const elapsedHours = Math.floor(elapsedMinutes / 60);
  const elapsedMinsRem = elapsedMinutes % 60;
  const elapsedTimeDisplay = `${elapsedHours}h ${elapsedMinsRem}m`;

  const remainingHours = Math.floor(remainingMinutes / 60);
  const remainingMinsRem = remainingMinutes % 60;
  const remainingTimeDisplay = `${remainingHours}h ${remainingMinsRem}m`;

  return {
    isOnBreak: true,
    status,
    statusDisplay,
    maxDurationMinutes: 60,
    maxDurationSeconds: maxSeconds,
    startTime: activeBreak.startTime,
    startTimeDisplay: formatISTTime(activeBreak.startTime),
    startTimeFullDisplay: formatISTDateTime(activeBreak.startTime),
    elapsedSeconds,
    elapsedMinutes,
    elapsedTimeDisplay,
    remainingSeconds,
    remainingMinutes,
    remainingTimeDisplay,
    isOverdue,
    overdueMinutes,
    reminder,
    reminderTitle,
    reminderMessage,
    showPopup,
    popupType,
    serverTime: now.toISOString(),
    serverTimestamp: now.getTime(),
  };
};

exports.calculateBreakTimerState = calculateBreakTimerState;

// ============================================================
// FORMAT ATTENDANCE
// ============================================================

const formatAttendanceDocument = (
  attendance
) => {
  if (!attendance) {
    return attendance;
  }

  const plainAttendance =
    attendance.toObject?.() ??
    JSON.parse(
      JSON.stringify(attendance)
    );
  const originalCheckInAt = plainAttendance.checkInAt || null;
  const originalCheckInTime = plainAttendance.checkInTime || null;
  const effectiveAttendance = resolveEffectiveAttendance(plainAttendance);
  const actualCheckInTime = getActualCheckInTime(plainAttendance);
  const recordedCheckInTime = getRecordedCheckInTime(plainAttendance);
  plainAttendance.originalCheckInAt = originalCheckInAt;
  plainAttendance.originalCheckInTime = originalCheckInTime;
  plainAttendance.checkInAt = recordedCheckInTime || null;
  if (effectiveAttendance.isAdjusted && actualCheckInTime) {
    plainAttendance.checkInTime = actualCheckInTime;
  }
  Object.assign(plainAttendance, effectiveAttendance);
  plainAttendance.approvedCheckInTime =
    plainAttendance.approvedCheckInTime || null;
  if (plainAttendance.checkInTime && !recordedCheckInTime) {
    plainAttendance.checkInTime = null;
  }
  plainAttendance.checkInAtDisplay = recordedCheckInTime
    ? formatISTTime(recordedCheckInTime)
    : null;
  plainAttendance.checkInAtFullDisplay = recordedCheckInTime
    ? formatISTDateTime(recordedCheckInTime)
    : null;

  const formatDateField = (
    fieldName
  ) => {
    if (
      plainAttendance[fieldName]
    ) {
      plainAttendance[
        `${fieldName}Display`
      ] = formatISTTime(
        plainAttendance[fieldName]
      );

      plainAttendance[
        `${fieldName}FullDisplay`
      ] = formatISTDateTime(
        plainAttendance[fieldName]
      );
    }
  };

  formatDateField("checkInTime");
  formatDateField("checkOutTime");
  formatDateField("approvedAt");
  formatDateField(
    "approvedCheckInTime"
  );
  formatDateField("createdAt");
  formatDateField("updatedAt");

  if (plainAttendance.date) {
    plainAttendance.dateDisplay =
      plainAttendance.date;
  }

  // ==========================================================
  // BREAKS
  // ==========================================================

  if (
    plainAttendance.breaks?.length
  ) {
    plainAttendance.breaks =
      plainAttendance.breaks.map(
        (breakItem) => ({
          ...breakItem,

          startTimeDisplay:
            formatISTTime(
              breakItem.startTime
            ),

          endTimeDisplay:
            formatISTTime(
              breakItem.endTime
            ),

          startTimeFullDisplay:
            formatISTDateTime(
              breakItem.startTime
            ),

          endTimeFullDisplay:
            formatISTDateTime(
              breakItem.endTime
            ),
        })
      );
  }

  // ==========================================================
  // TOTAL WORK TIME
  // ==========================================================

  if (
    plainAttendance.totalWorkTime !=
    null
  ) {
    let computedWorkHours = Number(plainAttendance.totalWorkTime) || 0;
    if (effectiveAttendance.isAdjusted && plainAttendance.checkOutTime) {
      computedWorkHours = effectiveAttendance.effectiveWorkMinutes / 60;
    }
    const isOpenApprovedSession =
      (plainAttendance.approvalStatus === "approved" ||
        plainAttendance.isApproved === true) &&
      !plainAttendance.checkOutTime &&
      actualCheckInTime;

    if (isOpenApprovedSession) {
      const nowMs = Date.now();
      const effectiveMinutes = getLiveWorkMinutes(plainAttendance, new Date(nowMs));
      const breakMinutes = Math.max(
        0,
        (nowMs - actualCheckInTime.getTime()) / 60000 - effectiveMinutes,
      );
      computedWorkHours = effectiveMinutes / 60;
      plainAttendance.liveWorkTimeMinutes = Math.round(effectiveMinutes);
      plainAttendance.liveWorkTimeHours = Number(computedWorkHours.toFixed(2));
      plainAttendance.liveBreakTimeMinutes = Math.round(breakMinutes);
      plainAttendance.liveEffectiveElapsedMinutes = Math.max(
        0,
        Math.round((nowMs - actualCheckInTime.getTime()) / 60000),
      );
      plainAttendance.effectiveWorkTimeMinutes = Math.round(effectiveMinutes);
    } else if (!actualCheckInTime) {
      computedWorkHours = 0;
    }

    const hours = Math.floor(computedWorkHours);
    const minutes = Math.round((computedWorkHours - hours) * 60);
    plainAttendance.totalWorkTime = Number(computedWorkHours.toFixed(2));
    if (effectiveAttendance.isAdjusted && plainAttendance.checkOutTime) {
      plainAttendance.effectiveWorkMinutes = Math.round(computedWorkHours * 60);
    }
    plainAttendance.totalWorkTimeDisplay = `${hours}h ${minutes}m`;
    plainAttendance.totalWorkTimeHours =
      `${computedWorkHours.toFixed(2)} hours`;
  }

  // ==========================================================
  // TOTAL BREAK TIME
  // ==========================================================

  if (
    plainAttendance.totalBreakTime !=
    null
  ) {
    const hours = Math.floor(
      Number(
        plainAttendance.totalBreakTime
      ) / 60
    );

    const minutes = Math.round(
      Number(
        plainAttendance.totalBreakTime
      ) % 60
    );

    plainAttendance.totalBreakTimeDisplay =
      `${hours}h ${minutes}m`;
  }

  plainAttendance.breakTimer = calculateBreakTimerState(plainAttendance);
  Object.assign(
    plainAttendance,
    buildAttendanceTimeline(plainAttendance),
  );

    if (plainAttendance.userId && typeof plainAttendance.userId === "object") {
    plainAttendance.employee = plainAttendance.employee || plainAttendance.userId;
    plainAttendance.user = plainAttendance.user || plainAttendance.userId;
    plainAttendance.employeeName =
      plainAttendance.employeeName ||
      plainAttendance.userId.name ||
      "";
    plainAttendance.employeeId =
      plainAttendance.employeeId ||
      plainAttendance.userId.uniqueID ||
      plainAttendance.userId.employeeID ||
      plainAttendance.userId._id;
  }

  return plainAttendance;
};

const publishAttendanceUpdate = (attendance) => {
  if (!attendance?._id || !attendance?.userId) return;
  emitScopedEvent(attendance.userId, "attendance.updated", {
    attendanceId: String(attendance._id),
    userId: String(attendance.userId?._id || attendance.userId),
    data: formatAttendanceDocument(attendance),
  });
};

// ============================================================
// GET DATE-WISE ATTENDANCE
// ============================================================

const getDateWiseAttendance =
  async (date) => {
    const Employee =
      require("../models/Employee");

    const users =
      await User.find(await excludeArchivedEmployeeUsers({
        isDeleted: { $ne: true },
        isApproved: { $ne: false },
        role: { $nin: ["admin", "admin"] },
      })).select(
        "_id name uniqueID role email department phone"
      );

    const teamLeadEmployees =
      await Employee.find({
        isTeamLead: true,
      }).select("userID userId");

    const teamLeadIds = new Set();
    teamLeadEmployees.forEach((item) => {
      const id = item.userID || item.userId;
      if (id) teamLeadIds.add(id.toString());
    });

    const allEmployees = await Employee.find({}).select("_id userID userId");
    const empToUserMap = new Map();
    allEmployees.forEach((emp) => {
      const uId = emp.userID || emp.userId;
      if (uId) {
        empToUserMap.set(emp._id.toString(), uId.toString());
      }
    });

    const membersMap =
      new Map();

    users.forEach((user) => {
      let role =
        user.role?.toLowerCase();

      if (role === "admin") return;

      if (
        teamLeadIds.has(
          user._id.toString()
        )
      ) {
        role = "team lead";
      }

      membersMap.set(
        user._id.toString(),
        {
          user,
          role: normalizeRoleValue(role),
        }
      );
    });

    const attendanceRecords =
      await Attendance.find({
        date,
      })
        .populate({
          path: "userId",
          select:
            "name uniqueID role email department phone",
        })
        .populate({
          path: "approvedBy",
          select:
            "name uniqueID role",
        })
        .sort({
          updatedAt: -1,
          createdAt: -1,
        });

    const attendanceMap =
      new Map();

    attendanceRecords.forEach(
      (attendance) => {
        let matchedUserId = attendance.userId?._id
          ? attendance.userId._id.toString()
          : attendance.userId
          ? attendance.userId.toString()
          : null;

        if (matchedUserId && empToUserMap.has(matchedUserId)) {
          matchedUserId = empToUserMap.get(matchedUserId);
        }

        if (
          matchedUserId &&
          !attendanceMap.has(
            matchedUserId
          )
        ) {
          attendanceMap.set(
            matchedUserId,
            attendance
          );
        }
      }
    );

    const result = [];

    for (
      const member of membersMap.values()
    ) {
      const user =
        member.user;

      const userId =
        user._id.toString();

      const attendance =
        attendanceMap.get(userId);

      if (!attendance) {
        result.push({
          _id: null,

          employee: {
            _id: user._id,
            name: user.name || "",
            uniqueID:
              user.uniqueID || "",
            email:
              user.email || "",
            department:
              user.department || "",
            phone:
              user.phone || "",
            role:
              member.role ||
              user.role ||
              "",
          },

          date,
          dateDisplay: date,

          checkInAt: null,
          checkInAtDisplay: null,
          checkInAtFullDisplay: null,
          checkInTime: null,
          checkInTimeDisplay: null,
          checkInTimeFullDisplay: null,

          approvedCheckInTime: null,
          approvedCheckInTimeDisplay:
            null,
          approvedCheckInTimeFullDisplay:
            null,

          checkOutTime: null,
          checkOutTimeDisplay: null,
          checkOutTimeFullDisplay: null,

          breaks: [],

          totalBreakTime: 0,
          totalBreakTimeDisplay:
            "0h 0m",

          totalWorkTime: 0,
          totalWorkTimeDisplay:
            "0h 0m",

          totalWorkTimeHours:
            "0.00 hours",

          isLate: false,

          status: "absent",

          approvalStatus:
            "not_checked_in",

          approvedAt: null,
          approvedAtDisplay: null,
          approvedAtFullDisplay: null,

          approvedBy: null,

          createdAt: null,
          createdAtDisplay: null,

          updatedAt: null,
          updatedAtDisplay: null,

          lateCutoffTime:
            DEFAULT_LATE_CUTOFF,

          absentCutoffTime:
            DEFAULT_ABSENT_CUTOFF,
        });

        continue;
      }

      const data =
        formatAttendanceDocument(
          attendance
        );

      result.push({
        _id: data._id,

        employee: {
          _id:
            data.userId?._id ||
            user._id,

          name:
            data.userId?.name ||
            user.name ||
            "",

          uniqueID:
            data.userId?.uniqueID ||
            user.uniqueID ||
            "",

          email:
            data.userId?.email ||
            user.email ||
            "",

          department:
            data.userId?.department ||
            user.department ||
            "",

          phone:
            data.userId?.phone ||
            user.phone ||
            "",

          role:
            member.role ||
            data.userId?.role ||
            user.role ||
            "",
        },

        date:
          data.date || date,

        dateDisplay:
          data.dateDisplay || date,

        checkInAt:
          data.checkInAt || null,

        checkInAtDisplay:
          data.checkInAtDisplay || null,

        checkInAtFullDisplay:
          data.checkInAtFullDisplay || null,

        checkInTime:
          data.checkInTime || null,

        checkInTimeDisplay:
          data.checkInTimeDisplay ||
          null,

        checkInTimeFullDisplay:
          data.checkInTimeFullDisplay ||
          null,

        approvedCheckInTime:
          data.approvedCheckInTime ||
          null,

        approvedCheckInTimeDisplay:
          data.approvedCheckInTimeDisplay ||
          null,

        approvedCheckInTimeFullDisplay:
          data.approvedCheckInTimeFullDisplay ||
          null,

        checkOutTime:
          data.checkOutTime || null,

        checkOutTimeDisplay:
          data.checkOutTimeDisplay ||
          null,

        checkOutTimeFullDisplay:
          data.checkOutTimeFullDisplay ||
          null,

        breaks:
          data.breaks || [],

        totalBreakTime:
          data.totalBreakTime || 0,

        totalBreakTimeDisplay:
          data.totalBreakTimeDisplay ||
          "0h 0m",

        totalWorkTime:
          data.totalWorkTime || 0,

        totalWorkTimeDisplay:
          data.totalWorkTimeDisplay ||
          "0h 0m",

        totalWorkTimeHours:
          data.totalWorkTimeHours ||
          "0.00 hours",

        isLate:
          data.isLate || false,

        status:
          data.status || "absent",

        approvalStatus:
          data.checkInTime
            ? data.approvalStatus || "pending"
            : "not_checked_in",

        approvedAt:
          data.approvedAt || null,

        approvedAtDisplay:
          data.approvedAtDisplay ||
          null,

        approvedAtFullDisplay:
          data.approvedAtFullDisplay ||
          null,

        approvedBy:
          data.approvedBy
            ? {
                _id:
                  data.approvedBy._id,
                name:
                  data.approvedBy.name,
                uniqueID:
                  data.approvedBy.uniqueID,
                role:
                  data.approvedBy.role,
              }
            : null,

        createdAt:
          data.createdAt || null,

        createdAtDisplay:
          data.createdAtDisplay ||
          null,

        updatedAt:
          data.updatedAt || null,

        updatedAtDisplay:
          data.updatedAtDisplay ||
          null,
 
        lateCutoffTime:
          data.lateCutoffTime ||
          DEFAULT_LATE_CUTOFF,

        absentCutoffTime:
          data.absentCutoffTime ||
          DEFAULT_ABSENT_CUTOFF,
      });
    }

    return result;
  };

// ============================================================
// CHECK IN
// ============================================================

exports.checkIn = async (
  req,
  res
) => {
  try {
    const { userId, hasMismatch } =
      resolveAttendanceUserId(req);

    if (hasMismatch) {
      return res.status(403).json({
        success: false,
        message: "You can only check in for your authenticated account.",
      });
    }

    if (!userId) {
      return res.status(400).json({
        success: false,
        message:
          "userId is required",
      });
    }

    const user =
      await User.findById(userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message:
          "User not found",
      });
    }

    const actualCheckInTime = new Date();

    // ========================================================
    // GPS GEOFENCING VALIDATION
    // ========================================================
    const checkInRadiusMeters = await getOfficeRadiusForUser(user);
    const geofenceResult = getAttendanceGeofenceResult(
      req,
      checkInRadiusMeters
    );
    if (!geofenceResult.isInside) {
      return res.status(400).json({
        success: false,
        message:
          geofenceResult.error ||
          "You are outside the office location. Please reach the office to continue.",
        distance: geofenceResult.distance,
        allowedRadius: checkInRadiusMeters,
      });
    }

    const userType = normalizeRoleValue(user.role);

    if (!userType) {
      return res.status(400).json({
        success: false,
        message: "User role is missing. Please contact admin.",
      });
    }

    const date = getToday();

    // ========================================================
    // READ CURRENT SERVER RULES
    // ========================================================

    const settings = await getActiveAttendanceRules(user);

    // ========================================================
    // ENSURE ATTENDANCE
    // ========================================================

    let attendance =
      await Attendance.findOne({
        userId,
        date,
      });

    if (!attendance) {
      attendance =
        await Attendance.create({
          userId,
          userType,
          date,

          checkInAt: null,
          checkInTime: null,
          approvedCheckInTime: null,
          checkOutTime: null,

          breaks: [],

          totalBreakTime: 0,
          totalWorkTime: 0,

          isLate: false,

          status: "absent",

          approvalStatus:
            "pending",
        });
    }

    if (attendance.checkOutTime) {
      return res.status(400).json({
        success: false,
        message: "You have already checked out for today.",
        data: formatAttendanceDocument(attendance),
      });
    }

    const existingRecordedCheckInTime = getRecordedCheckInTime(attendance);
    const priorAttendanceState = {
      checkInAt: attendance.checkInAt || null,
      checkInTime: attendance.checkInTime || null,
      approvalStatus: attendance.approvalStatus || null,
    };
    if (existingRecordedCheckInTime) {
      if (attendance.approvalStatus === "rejected") {
        return res.status(400).json({
          success: false,
          message: "Your check-in request was rejected. Contact an administrator before retrying.",
          data: formatAttendanceDocument(attendance),
        });
      }

      return res.status(200).json({
        success: true,
        idempotent: true,
        message: attendance.approvalStatus === "pending"
          ? "Your check-in request is already pending admin approval."
          : "You have already checked in today.",
        approvalStatus: attendance.approvalStatus,
        autoApproved: attendance.autoApproved === true,
        isApproved: attendance.isApproved === true,
        status: attendance.status,
        timerStartTime: getActualCheckInTime(attendance),
        data: formatAttendanceDocument(attendance),
      });
    }

    // ========================================================
    // ACTUAL CHECK-IN
    // ========================================================

    const workContext =
      await resolveAttendanceContext(userId, actualCheckInTime);

    attendance.workDate =
      workContext.workDate;
    attendance.shiftId =
      workContext.shiftId || null;
    attendance.wfhRequestId =
      workContext.wfhRequest?._id || null;
    attendance.workLocation =
      workContext.wfhRequest?.workLocation || null;

    // ========================================================
    // CALCULATE STATUS USING THE ACTIVE SERVER RULES
    // ========================================================

    const attendanceStatus =
      calculateAttendanceStatus(
        actualCheckInTime,
        settings
      );

    // ========================================================
    // SAVE
    // ========================================================

    attendance.userType =
      userType;

    attendance.checkInLocation = {
      latitude: geofenceResult.latitude,
      longitude: geofenceResult.longitude,
      distanceFromOffice: geofenceResult.distance,
    };

    attendance.checkOutTime =
      null;

    attendance.breaks = [];

    attendance.totalBreakTime = 0;

    attendance.totalWorkTime = 0;

    attendance.isLate =
      attendanceStatus.isLate;

    // ========================================================
    // SAVE SETTINGS WITH THIS ATTENDANCE
    //
    // IMPORTANT:
    // These settings belong to this attendance record.
    // ========================================================

    attendance.officeStartTime =
      settings.officeStartTime;

    attendance.presentUntilTime =
      settings.presentUntilTime;

    attendance.lateFromTime =
      settings.lateFromTime;

    attendance.halfDayFromTime =
      settings.halfDayFromTime;

    attendance.halfDayCutoffTime =
      settings.halfDayCutoffTime;

    attendance.absentFromTime =
      settings.absentFromTime;

    attendance.lateCutoffTime =
      settings.lateCutoffTime;

    attendance.absentCutoffTime =
      settings.absentCutoffTime;

    attendance.officeEndTime =
      settings.officeEndTime;

    attendance.presentHours =
      settings.presentHours;

    attendance.halfDayHours =
      settings.halfDayHours;

    attendance.breakLimit =
      settings.breakLimit;

    attendance.autoApproveMobileCheckIns =
      settings.autoApproveMobileCheckIns;

    attendance.autoApproveWebCheckIns =
      settings.autoApproveWebCheckIns;

    // ========================================================
    // STATUS
    // ========================================================

    const istClock = getISTClock(actualCheckInTime);
    const checkInMinutes = Math.floor(istClock.minutesSinceMidnight);
    const presentUntilMinutes = timeStringToMinutes(settings.presentUntilTime);
    const lateFromMinutes = timeStringToMinutes(settings.lateFromTime);
    const halfDayFromMinutes = timeStringToMinutes(settings.halfDayFromTime);
    const absentFromMinutes = timeStringToMinutes(settings.absentFromTime);

    const isWebCheckIn = isWebAttendanceRequest(req);
    const isVerifiedMobileCheckIn =
      !isWebCheckIn &&
      ["android_app", "ios_app"].includes(req.verifiedMobilePlatform);
    const mobileAutoApprovalEnabled =
      settings.autoApproveMobileCheckIns === true;
    const autoApprovalDecision = evaluateMobileAutoApproval({
      req,
      settings,
      punchDate: actualCheckInTime,
    });
    const shouldAutoApprove = autoApprovalDecision.shouldAutoApprove;
    attendance.checkInAt = actualCheckInTime;
    attendance.checkInTime = actualCheckInTime;
    let checkInStatus;
    if (checkInMinutes <= presentUntilMinutes) {
      checkInStatus = "present";
    } else if (
      checkInMinutes >= lateFromMinutes &&
      checkInMinutes < halfDayFromMinutes
    ) {
      checkInStatus = "late";
    } else if (checkInMinutes < absentFromMinutes) {
      checkInStatus = "half_day";
    } else {
      checkInStatus = "absent";
    }

    attendance.status = checkInStatus;
    attendance.isLate = attendanceStatus.isLate;

    const requestSource = isWebCheckIn
      ? "web"
      : isVerifiedMobileCheckIn
        ? req.verifiedMobilePlatform
        : "unverified_client";
    const decisionReason = autoApprovalDecision.reasonCode;

    console.info(
      JSON.stringify({
        event: "attendance.auto_approval_decision",
        requestId: req.requestId || null,
        requestSource,
        appCheckTokenPresent: req.attendanceAppCheck?.tokenPresent === true,
        appCheckVerificationResult:
          req.attendanceAppCheck?.verificationResult || "not_checked",
        firebaseAppIdAllowlisted:
          req.attendanceAppCheck?.appIdAllowlisted === true,
        effectiveAttendanceSettings: {
          timeZone: "Asia/Kolkata",
          autoApproveMobileCheckIns: settings.autoApproveMobileCheckIns,
          autoApproveWebCheckIns: settings.autoApproveWebCheckIns,
          ruleSource: settings.ruleSource,
          presentUntilTime: settings.presentUntilTime,
          lateFromTime: settings.lateFromTime,
          halfDayFromTime: settings.halfDayFromTime,
          absentFromTime: settings.absentFromTime,
          noCheckInAbsentTime: settings.noCheckInAbsentTime,
        },
        serverTimeIST: getISTClock(actualCheckInTime).time,
        cutoffEligible: shouldAutoApprove,
        attendanceClassification: checkInStatus,
        finalApprovalStatus: shouldAutoApprove ? "approved" : "pending",
        decisionReason,
      })
    );

    attendance.autoApproved = shouldAutoApprove;
    attendance.isApproved = shouldAutoApprove;

    if (shouldAutoApprove) {
      attendance.approvalStatus = "approved";
      attendance.approvedBy = null;
      attendance.approvedAt = actualCheckInTime;
      attendance.approvedCheckInTime = actualCheckInTime;
    } else {
      attendance.approvalStatus = "pending";
      attendance.isApproved = false;
      attendance.approvedBy = undefined;
      attendance.approvedAt = null;
      attendance.approvedCheckInTime = null;
    }
    attendance.autoApprovalDiagnostics = {
      requestId: req.requestId || null,
      punchTimeUtc: actualCheckInTime,
      evaluatedIstTime: istClock.time,
      effectiveCutoff: settings.presentUntilTime,
      effectiveTimezone: "Asia/Kolkata",
      mobileVerified: autoApprovalDecision.mobileVerified,
      effectiveSetting: mobileAutoApprovalEnabled,
      approvalStatus: attendance.approvalStatus,
      reasonCode: decisionReason,
    };

    const attendanceUpdate = attendance.toObject();
    delete attendanceUpdate._id;
    delete attendanceUpdate.createdAt;
    delete attendanceUpdate.updatedAt;
    delete attendanceUpdate.__v;
    const savedAttendance = await Attendance.findOneAndUpdate(
      {
        _id: attendance._id,
        ...priorAttendanceState,
        checkOutTime: null,
      },
      { $set: attendanceUpdate },
      { new: true, runValidators: true },
    );
    if (!savedAttendance) {
      const latestAttendance = await Attendance.findById(attendance._id);
      if (getRecordedCheckInTime(latestAttendance)) {
        return res.status(200).json({
          success: true,
          idempotent: true,
          message: latestAttendance.approvalStatus === "pending"
            ? "Your check-in request is already pending admin approval."
            : "You have already checked in today.",
          approvalStatus: latestAttendance.approvalStatus,
          autoApproved: latestAttendance.autoApproved === true,
          isApproved: latestAttendance.isApproved === true,
          status: latestAttendance.status,
          timerStartTime: getActualCheckInTime(latestAttendance),
          data: formatAttendanceDocument(latestAttendance),
        });
      }
      return res.status(409).json({
        success: false,
        errorCode: "ATTENDANCE_CHECK_IN_CONFLICT",
        message: "Attendance changed concurrently; refresh and retry.",
        retryable: true,
      });
    }
    attendance = savedAttendance;
    publishAttendanceUpdate(attendance);
    await notify({
      userId: attendance.userId,
      type: "ATTENDANCE_CHECK_IN",
      title: shouldAutoApprove ? "Check-in auto-approved" : "Check-in recorded",
      message: shouldAutoApprove
        ? `Your check-in at ${formatISTTime(actualCheckInTime)} was auto-approved.`
        : "Your check-in request is awaiting approval.",
      meta: { attendanceId: attendance._id.toString(), status: attendance.approvalStatus },
    });

    // ========================================================
    // MESSAGE
    // ========================================================

    let message;

    if (checkInStatus === "absent") {
      message =
        `Check-in request sent successfully. ` +
        `You checked in at ${formatISTTime(
          actualCheckInTime
        )}, which is at or after ${settings.absentFromTime}. ` +
        `You will be marked absent after approval.`;
    } else if (checkInStatus === "half_day") {
      message =
        `Check-in request sent successfully. ` +
        `You checked in at ${formatISTTime(
          actualCheckInTime
        )}. Your check-in is pending approval and will be marked half-day.`;
    } else if (checkInStatus === "late") {
      message =
        `Check-in request sent successfully. ` +
        `You checked in at ${formatISTTime(
          actualCheckInTime
        )}. Your check-in is pending approval and will be marked late.`;
    } else if (shouldAutoApprove) {
      message =
        `Check-in recorded successfully at ${formatISTTime(
          actualCheckInTime
        )}. This request was auto-approved.`;
    } else {
      message =
        `Check-in request sent successfully at ${formatISTTime(
          actualCheckInTime
        )}. Waiting for admin approval.`;
    }

    return res.status(201).json({
      success: true,

      message,
      approvalStatus: attendance.approvalStatus,
      autoApproved: shouldAutoApprove,
      isApproved: shouldAutoApprove,
      status: attendance.status,

      settings: {
        presentUntilTime: settings.presentUntilTime,
        lateFromTime: settings.lateFromTime,
        halfDayFromTime: settings.halfDayFromTime,
        absentFromTime: settings.absentFromTime,
        officeStartTime:
          settings.officeStartTime,

        lateCutoffTime:
          settings.lateCutoffTime,

        absentCutoffTime:
          settings.absentCutoffTime,

        officeEndTime:
          settings.officeEndTime,

        presentHours:
          settings.presentHours,

        halfDayHours:
          settings.halfDayHours,

        breakLimit:
          settings.breakLimit,
      },

      timerStartTime: getActualCheckInTime(attendance),

      data:
        formatAttendanceDocument(
          attendance
        ),
    });
  } catch (err) {
    console.error(
      "CheckIn Error:",
      err
    );

    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

// ============================================================
// APPROVE ATTENDANCE
//
// CRITICAL FIX:
//
// NEVER let stale frontend settings overwrite the settings
// saved during check-in.
//
// Existing requests retain the rules saved with their attendance record.
// ============================================================

exports.approveAttendance =
  async (req, res) => {
    try {
      const attendanceIdFromRequest =
        req.body?.attendanceId ||
        req.body?.id ||
        req.params?.attendanceId ||
        req.params?.id;

      const approverIdFromRequest =
        req.user?._id ||
        req.user?.id;

      const attendanceId = attendanceIdFromRequest;
      const approverId = approverIdFromRequest;

      if (!attendanceId) {
        return res.status(400).json({ 
          success: false,
          message: "attendanceId is required",
        });
      }

      if (!approverId) {
        return res.status(400).json({
          success: false,
          message: "approverId is required",
        });
      }

      const approver =
        await User.findById(
          approverId
        );

      if (!approver) {
        return res.status(404).json({
          success: false,
          message:
            "Approver not found",
        });
      }

      const approverRole = normalizeRoleValue(approver.role);

      if (
        !["admin", "hr", "team lead"].includes(
          approverRole
        )
      ) {
        return res.status(403).json({
          success: false,
          message:
            "Only Admin, HR, or Team Lead can approve attendance",
        });
      }

      let attendance =
        await Attendance.findById(
          attendanceId
        );

      if (!attendance) {
        return res.status(404).json({
          success: false,
          message:
            "Attendance request not found",
        });
      }

      if (
        attendance.approvalStatus ===
        "approved"
      ) {
        const actualCheckInTime = getActualCheckInTime(attendance);
        const needsRecovery =
          attendance.isApproved !== true ||
          (actualCheckInTime && !attendance.approvedCheckInTime) ||
          (actualCheckInTime && !attendance.checkInAt);

        if (needsRecovery) {
          attendance.isApproved = true;
          attendance.approvedCheckInTime = actualCheckInTime;
          attendance.checkInAt = actualCheckInTime;
          await attendance.save();
          publishAttendanceUpdate(attendance);
        }

        return res.status(200).json({
          success: true,
          idempotent: true,
          message: "Attendance is already approved.",
          timerStartTime: getActualCheckInTime(attendance),
          data: formatAttendanceDocument(attendance),
        });
      }

      if (
        attendance.approvalStatus ===
        "rejected"
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Attendance request has already been rejected",
        });
      }

      const checkInTime =
        attendance.checkInAt || attendance.checkInTime;

      if (!checkInTime) {
        return res.status(400).json({
          success: false,
          message:
            "Actual check-in time not found. Employee must check in again.",
        });
      }

      // ======================================================
      // CRITICAL FIX
      //
      // DO NOT blindly use frontend approval values.
      //
      // Attendance already contains the settings that were
      // active when employee checked in.
      // ======================================================

      const activeSettings = await getActiveAttendanceRules();
      const settings = getAttendanceSettings({
        ...activeSettings,
        officeStartTime: attendance.officeStartTime || activeSettings.officeStartTime,
        presentUntilTime: attendance.presentUntilTime,
        lateFromTime: attendance.lateFromTime,
        halfDayFromTime: attendance.halfDayFromTime,
        halfDayCutoffTime: attendance.halfDayCutoffTime,
        lateCutoffTime: attendance.lateCutoffTime,
        absentFromTime: attendance.absentFromTime,
        absentCutoffTime: attendance.absentCutoffTime,
        officeEndTime: attendance.officeEndTime || activeSettings.officeEndTime,
        presentHours: attendance.presentHours || activeSettings.presentHours,
        halfDayHours: attendance.halfDayHours || activeSettings.halfDayHours,
        breakLimit: attendance.breakLimit || activeSettings.breakLimit,
      });

      // ======================================================
      // APPROVAL TIME
      //
      // This is ONLY approval time.
      // It is NEVER check-in time.
      // ======================================================

      const approvalTime =
        getISTNow();

      // ======================================================
      // CALCULATE USING ACTUAL CHECK-IN
      // ======================================================

      const attendanceStatus =
        calculateAttendanceStatus(
          checkInTime,
          settings
        );

      // ======================================================
      // APPROVE
      // ======================================================

      attendance.approvalStatus =
        "approved";
      attendance.isApproved = true;
      attendance.autoApproved = false;

      attendance.approvedBy =
        approver._id;

      attendance.approvedAt =
        approvalTime;

      // ======================================================
      // ACTUAL CHECK-IN REMAINS UNCHANGED
      // ======================================================

      attendance.checkInTime =
        checkInTime;

      attendance.checkInAt = checkInTime;
      attendance.approvedCheckInTime =
        checkInTime;

      attendance.isLate =
        attendanceStatus.isLate;

      // ======================================================
      // SAVE THE SAME SETTINGS
      // ======================================================

      attendance.officeStartTime =
        settings.officeStartTime;

      attendance.presentUntilTime =
        settings.presentUntilTime;

      attendance.lateFromTime =
        settings.lateFromTime;

      attendance.halfDayFromTime =
        settings.halfDayFromTime;

      attendance.halfDayCutoffTime =
        settings.halfDayCutoffTime;

      attendance.absentFromTime =
        settings.absentFromTime;

      attendance.lateCutoffTime =
        settings.lateCutoffTime;

      attendance.absentCutoffTime =
        settings.absentCutoffTime;

      attendance.officeEndTime =
        settings.officeEndTime;

      attendance.presentHours =
        settings.presentHours;

      attendance.halfDayHours =
        settings.halfDayHours;

      attendance.breakLimit =
        settings.breakLimit;

      // ======================================================
      // STATUS
      // ======================================================

      attendance.status =
        attendanceStatus.status;

      const approvedAttendance = await Attendance.findOneAndUpdate(
        {
          _id: attendance._id,
          approvalStatus: "pending",
        },
        {
          $set: {
            approvalStatus: "approved",
            isApproved: true,
            autoApproved: false,
            approvedBy: approver._id,
            approvedAt: approvalTime,
            checkInAt: checkInTime,
            approvedCheckInTime: checkInTime,
            checkInTime,
            status: attendanceStatus.status,
            isLate: attendanceStatus.isLate,
            officeStartTime: settings.officeStartTime,
            presentUntilTime: settings.presentUntilTime,
            lateFromTime: settings.lateFromTime,
            halfDayFromTime: settings.halfDayFromTime,
            halfDayCutoffTime: settings.halfDayCutoffTime,
            absentFromTime: settings.absentFromTime,
            absentCutoffTime: settings.absentCutoffTime,
            officeEndTime: settings.officeEndTime,
            presentHours: settings.presentHours,
            halfDayHours: settings.halfDayHours,
            breakLimit: settings.breakLimit,
          },
        },
        { new: true, runValidators: true }
      );

      if (!approvedAttendance) {
        const latestAttendance = await Attendance.findById(attendance._id);
        if (!latestAttendance || latestAttendance.approvalStatus !== "approved") {
          return res.status(409).json({
            success: false,
            errorCode: "ATTENDANCE_APPROVAL_CONFLICT",
            message: "Attendance approval changed concurrently; refresh and retry.",
            retryable: true,
          });
        }
        attendance = latestAttendance;
      } else {
        attendance = approvedAttendance;
      }
      publishAttendanceUpdate(attendance);
      await recordAuditEvent({
        req,
        module: "ATTENDANCE",
        action: "APPROVE",
        actionType: "ATTENDANCE_APPROVED",
        entityType: "Attendance",
        entityId: attendance._id,
        description: `Attendance check-in approved for date ${attendance.date}`,
        newValues: attendance,
        companyId: approver?.companyId || req.user?.companyId,
      });
      await notify({
        userId: attendance.userId,
        type: "ATTENDANCE_APPROVED",
        title: "Attendance approved",
        message: "Your attendance check-in has been approved.",
        meta: { attendanceId: attendance._id.toString(), status: attendance.approvalStatus },
      });

      // ======================================================
      // MESSAGE
      // ======================================================

      let message;

      if (
        attendanceStatus.isAbsentDueToLate
      ) {
        message =
          `Attendance approved, but employee is marked ABSENT ` +
          `because check-in was after ${settings.absentCutoffTime}. ` +
          `(Checked in at ${formatISTTime(
            checkInTime
          )})`;
      } else if (
        attendanceStatus.isLate
      ) {
        message =
          `Attendance approved by ${approver.role}. ` +
          `Employee checked in as LATE. ` +
          `(Checked in at ${formatISTTime(
            checkInTime
          )})`;
      } else {
        message =
          `Attendance approved by ${approver.role}. ` +
          `Employee checked in successfully. ` +
          `(Checked in at ${formatISTTime(
            checkInTime
          )})`;
      }

      return res.status(200).json({
        success: true,

        message,

        settings: {
          officeStartTime:
            settings.officeStartTime,

          lateCutoffTime:
            settings.lateCutoffTime,

          absentCutoffTime:
            settings.absentCutoffTime,

          officeEndTime:
            settings.officeEndTime,

          presentHours:
            settings.presentHours,

          halfDayHours:
            settings.halfDayHours,

          breakLimit:
            settings.breakLimit,
        },

        // TIMER STARTS FROM ACTUAL CHECK-IN
        timerStartTime:
          attendance.approvedCheckInTime,

        data:
          formatAttendanceDocument(
            attendance
          ),
      });
    } catch (err) {
      console.error(
        "ApproveAttendance Error:",
        err
      );

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

// ============================================================
// CHECK OUT
// ============================================================

exports.checkOut = async (req, res) => {
  try {
    const { userId, hasMismatch } =
      resolveAttendanceUserId(req);

    if (hasMismatch) {
      return res.status(403).json({
        success: false,
        message: "You can only check out for your authenticated account.",
      });
    }

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: "userId is required",
      });
    }

    clearPendingGeofenceTimer(userId);

    const requestedDate = req.body?.date;
    if (requestedDate !== undefined && !isValidAttendanceDate(requestedDate)) {
      return res.status(400).json({
        success: false,
        message: "date must be a valid YYYY-MM-DD date.",
      });
    }

    const today = getToday();
    let attendance;
    if (requestedDate) {
      attendance = await Attendance.findOne({ userId, date: requestedDate });
    } else {
      attendance = await Attendance.findOne({
        userId,
        checkInTime: { $ne: null },
        checkOutTime: null,
      }).sort({ date: -1, createdAt: -1 });

      if (!attendance) {
        attendance = await Attendance.findOne({ userId, date: today });
      }
    }

    if (!attendance) {
      return res.status(404).json({
        success: false,
        message: requestedDate
          ? "Attendance record not found for the requested date."
          : "Active check-in record not found.",
      });
    }

    if (attendance.checkOutTime) {
      return res.status(200).json({
        success: true,
        message: "Already checked out",
        data: formatAttendanceDocument(attendance),
      });
    }

    const checkInTime = getActualCheckInTime(attendance);

    if (!checkInTime) {
      return res.status(400).json({
        success: false,
        message: attendance.approvalStatus === "pending"
          ? "Your check-in request is not approved yet. Please wait for admin approval."
          : "Check-in time not found.",
      });
    }

    const checkoutReason = req.body.reason ?? req.body.checkoutReason;
    const checkoutType = req.body.checkoutType ?? req.body.type;
    const isOutsideGeofenceCheckout =
      String(checkoutReason || "").trim().toUpperCase() === "OUTSIDE_GEOFENCE" ||
      String(checkoutType || "").trim().toUpperCase() === "OUTSIDE_GEOFENCE";

    const normalizedCheckoutType = isOutsideGeofenceCheckout
      ? "OUTSIDE_GEOFENCE"
      : String(checkoutType || "").trim().toUpperCase() === "AUTO_EOD"
      ? "AUTO_EOD"
      : "MANUAL";
    if (
      isApprovedAdministrativeAdjustment(attendance) &&
      normalizedCheckoutType !== "MANUAL"
    ) {
      return res.status(409).json({
        success: false,
        errorCode: "APPROVED_ADJUSTMENT_PROTECTED",
        message: "Automatic checkout cannot overwrite an approved attendance adjustment.",
      });
    }
    if (
      checkoutType &&
      !["MANUAL", "OUTSIDE_GEOFENCE", "AUTO_EOD"].includes(
        String(checkoutType).trim().toUpperCase()
      )
    ) {
      return res.status(400).json({
        success: false,
        message: "checkoutType must be MANUAL, OUTSIDE_GEOFENCE, or AUTO_EOD.",
      });
    }
    if (isOutsideGeofenceCheckout) {
      return res.status(409).json({
        success: false,
        errorCode: "GEOFENCE_VERIFICATION_REQUIRED",
        message:
          "Geofence checkout requires continuous fresh location verification. Send location updates to the check-location endpoint.",
      });
    }

    const providedCheckoutTime = req.body.checkoutTime ?? req.body.checkOutTime;
    const checkoutTime = providedCheckoutTime === undefined
      ? new Date()
      : parseIsoCheckoutTime(providedCheckoutTime);
    if (!checkoutTime) {
      return res.status(400).json({
        success: false,
        message: "checkoutTime must be a valid ISO-8601 timestamp.",
      });
    }
    const now = new Date();
    if (checkoutTime < new Date(checkInTime)) {
      return res.status(400).json({
        success: false,
        message: "checkoutTime cannot be earlier than check-in time.",
      });
    }
    if (checkoutTime.getTime() > now.getTime() + 5 * 60 * 1000) {
      return res.status(400).json({
        success: false,
        message: "checkoutTime cannot be more than 5 minutes in the future.",
      });
    }

    // Web manual checkout does not require GPS. Outside-geofence checkout must
    // provide a valid location that is actually outside the configured radius.
    const checkoutRadiusMeters = await getOfficeRadiusForUser(userId);
    const geofenceResult = getAttendanceGeofenceResult(req, checkoutRadiusMeters);
    if (!isOutsideGeofenceCheckout && !geofenceResult.isInside) {
      return res.status(400).json({
        success: false,
        message:
          geofenceResult.error ||
          `You are outside the office location (${geofenceResult.distance}m away). Manual check-out is only allowed within ${checkoutRadiusMeters} meters of the office.`,
        distance: geofenceResult.distance,
        allowedRadius: checkoutRadiusMeters,
      });
    }

    // Auto-close any active break if user checks out while on break
    const activeBreak = attendance.breaks?.find((item) => !item.endTime);
    if (activeBreak) {
      if (checkoutTime < new Date(activeBreak.startTime)) {
        return res.status(400).json({
          success: false,
          message: "checkoutTime cannot be earlier than the active break start time.",
        });
      }
      activeBreak.endTime = checkoutTime;
      const breakDurationMs = checkoutTime.getTime() - new Date(activeBreak.startTime).getTime();
      const safeDuration = Math.max(0, breakDurationMs / (1000 * 60));
      activeBreak.duration = Number(safeDuration.toFixed(2));
      activeBreak.endLocation = {
        latitude: geofenceResult.latitude,
        longitude: geofenceResult.longitude,
        distanceFromOffice: geofenceResult.distance,
      };

      const breakLimit = attendance.breakLimit || DEFAULT_BREAK_LIMIT;
      activeBreak.isOverdue = safeDuration > breakLimit;
      activeBreak.overdueMinutes = safeDuration > breakLimit ? Number((safeDuration - breakLimit).toFixed(2)) : 0;

      // Recalculate totalBreakTime
      const completedBreaks = attendance.breaks.filter((b) => b.endTime);
      attendance.totalBreakTime = Number(
        completedBreaks.reduce(
          (sum, b) => sum + (Number(b.duration) || 0),
          0
        ).toFixed(2)
      );
    }

    const breakLimit = attendance.breakLimit || DEFAULT_BREAK_LIMIT;
    const isBreakOverdue = attendance.totalBreakTime > breakLimit;
    const overdueBreakMinutes = isBreakOverdue
      ? Math.max(0, Number((attendance.totalBreakTime - breakLimit).toFixed(2)))
      : 0;

    attendance.isBreakOverdue = isBreakOverdue;
    attendance.overdueBreakMinutes = overdueBreakMinutes;

    attendance.checkOutTime = checkoutTime;
    const checkoutLocation = {
      latitude: geofenceResult.latitude,
      longitude: geofenceResult.longitude,
      accuracy: req.body.accuracy ?? req.body.location?.accuracy ?? req.body.coords?.accuracy ?? req.body.position?.coords?.accuracy ?? null,
      distanceFromOffice: geofenceResult.distance,
    };
    attendance.checkOutLocation = checkoutLocation;
    attendance.checkoutLocation = checkoutLocation;
    attendance.checkoutType = normalizedCheckoutType;
    attendance.isAutoCheckout = normalizedCheckoutType !== "MANUAL";
    attendance.geofence = attendance.geofence || {};
    attendance.geofence.autoCheckoutStatus =
      normalizedCheckoutType === "OUTSIDE_GEOFENCE" ? "COMPLETED" : "CANCELLED";
    attendance.geofence.autoCheckoutReason = null;
    attendance.geofence.status = "CHECKED_OUT";
    attendance.geofence.outsideSince = null;
    attendance.geofence.checkoutDeadline = null;
    attendance.geofence.consecutiveOutsideCount = 0;
    attendance.geofence.verificationId = null;
    attendance.outsideGeofenceAt = null;
    attendance.outsideGeofenceCountdown = 0;
    attendance.outsideGeofenceReadingCount = 0;
    attendance.checkoutRemarks = String(
      req.body.checkoutRemarks ??
      req.body.remarks ??
      req.body.action ??
      checkoutReason ??
      ""
    );
    attendance.isActiveSession = false;
    if (attendance.isAutoCheckout) {
      attendance.autoCheckedOut = true;
      attendance.autoCheckedOutBy =
        normalizedCheckoutType === "AUTO_EOD" ? "AUTO_EOD" : "AUTO_GEOFENCE_CHECKOUT";
      attendance.outsideGeofenceCountdown = 0;
    }

    const settings = getAttendanceSettings({
      officeStartTime: attendance.officeStartTime,
      presentUntilTime: attendance.presentUntilTime,
      lateFromTime: attendance.lateFromTime,
      halfDayFromTime: attendance.halfDayFromTime,
      halfDayCutoffTime: attendance.halfDayCutoffTime,
      absentFromTime: attendance.absentFromTime,
      lateCutoffTime: attendance.lateCutoffTime,
      absentCutoffTime: attendance.absentCutoffTime,
      officeEndTime: attendance.officeEndTime,
      presentHours: attendance.presentHours,
      halfDayHours: attendance.halfDayHours,
      breakLimit: attendance.breakLimit,
    });

    const totalHours = isApprovedAdministrativeAdjustment(attendance)
      ? resolveEffectiveAttendance({
          ...attendance.toObject(),
          checkOutTime: checkoutTime,
        }).effectiveWorkMinutes / 60
      : getWorkingHours(
          checkInTime,
          checkoutTime,
          attendance.totalBreakTime
        );

    attendance.totalWorkTime = Number(totalHours.toFixed(2));

    const calculatedStatus = determineAttendanceStatus(
      {
        checkInTime,
        checkOutTime: checkoutTime,
        totalBreakTime: attendance.totalBreakTime,
        totalWorkTime: attendance.totalWorkTime,
      },
      settings,
      { isEvaluationFinal: true }
    );

    attendance.totalWorkTime = calculatedStatus.totalWorkTime;
    attendance.isLate = calculatedStatus.isLate;
    attendance.status = calculatedStatus.status;
    if (calculatedStatus.halfDayType) {
      attendance.halfDayType = calculatedStatus.halfDayType;
    }

    const checkoutPermissionLock = await acquireAttendancePermissionLock(attendance._id);
    if (!checkoutPermissionLock) {
      return res.status(409).json({
        success: false,
        errorCode: "ATTENDANCE_CLOSED_OR_BUSY",
        message: "The attendance session is closed or being updated.",
      });
    }
    if (isOutsideGeofenceCheckout) {
      let activePermission;
      try {
        const permissionOwner = await User.findById(userId).select("companyId").lean();
        activePermission = await getActiveOutsidePermission({
          userId,
          companyId: permissionOwner?.companyId,
          attendanceId: attendance._id,
        });
      } catch (error) {
        await releaseAttendancePermissionLock(attendance._id, checkoutPermissionLock.token);
        throw error;
      }
      if (activePermission) {
        await releaseAttendancePermissionLock(attendance._id, checkoutPermissionLock.token);
        return res.status(409).json({
          success: false,
          errorCode: "ACTIVE_OUTSIDE_GEOFENCE_PERMISSION",
          message: "An active approved permission prevents geofence-triggered checkout.",
          activePermission: {
            permissionId: String(activePermission._id),
            startAt: activePermission.startAt,
            endAt: activePermission.endAt,
          },
          serverTime: new Date(),
        });
      }
      attendance.geofencePermissionLockToken = checkoutPermissionLock.token;
      attendance.geofencePermissionLockUntil =
        checkoutPermissionLock.attendance.geofencePermissionLockUntil;
    }

    try {
      await attendance.save();
    } finally {
      if (checkoutPermissionLock) {
        await releaseAttendancePermissionLock(attendance._id, checkoutPermissionLock.token);
      }
    }
    publishAttendanceUpdate(attendance);
    await notify({
      userId: attendance.userId,
      type: "ATTENDANCE_CHECK_OUT",
      title: "Check-out recorded",
      message: "Your check-out has been recorded successfully.",
      meta: { attendanceId: attendance._id.toString(), status: attendance.status },
    });

    // Terminate active sessions for user
    try {
      const Session = require("../models/Session");
      await Session.updateMany(
        { userId, status: { $in: ["active", "break"] } },
        { $set: { status: "terminated", endTime: new Date() } }
      );
    } catch (_) {}

    let message = "Check-Out Successful";
    if (isBreakOverdue) {
      message = `Check-Out Successful. Note: Break time exceeded 1 hour limit by ${Math.round(overdueBreakMinutes)} minutes.`;
    }

    return res.status(200).json({
      success: true,
      message,
      totalWorkTime: attendance.totalWorkTime,
      totalBreakTime: attendance.totalBreakTime,
      isBreakOverdue,
      overdueBreakMinutes,
      warning: isBreakOverdue
        ? `Break time exceeded 1 hour limit by ${Math.round(overdueBreakMinutes)} minutes.`
        : null,
      status: attendance.status,
      timerStartTime: checkInTime,
      data: formatAttendanceDocument(attendance),
    });
  } catch (err) {
    console.error("CheckOut Error:", err);
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

// ============================================================
// BREAK START
// ============================================================

exports.startBreak =
  async (req, res) => {
    try {
      const { userId, hasMismatch } =
        resolveAttendanceUserId(req);

      if (hasMismatch) {
        return res.status(403).json({
          success: false,
          message: "You can only start a break for your authenticated account.",
        });
      }

      if (!userId) {
        return res.status(400).json({
          success: false,
          message:
            "userId is required",
        });
      }

      clearPendingGeofenceTimer(userId);

      // ======================================================
      // GPS GEOFENCING VALIDATION
      // ======================================================
      const geofenceRadiusMeters = await getOfficeRadiusForUser(userId);
      const geofenceResult = getAttendanceGeofenceResult(req, geofenceRadiusMeters);
      if (!geofenceResult.isInside) {
        return res.status(400).json({
          success: false,
          message:
            geofenceResult.error ||
            `You are outside the office location (${geofenceResult.distance}m away). Break-in is only allowed within ${geofenceRadiusMeters} meters of the office.`,
          distance: geofenceResult.distance,
          allowedRadius: geofenceRadiusMeters,
        });
      }

      const today = getToday();
      let attendance =
        await Attendance.findOne({
          userId,
          date: today,
        });

      if (!attendance) {
        attendance = await Attendance.findOne({
          userId,
          checkInTime: { $ne: null },
          checkOutTime: null,
        }).sort({ createdAt: -1 });
      }

      if (!attendance) {
        return res.status(404).json({
          success: false,
          message:
            "Please check in first before taking a break.",
        });
      }

      if (
        attendance.approvalStatus !==
        "approved"
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Your check-in request is not approved yet. Please wait for admin approval.",
        });
      }

      if (attendance.checkOutTime) {
        return res.status(400).json({
          success: false,
          message:
            "Already checked out for today. Cannot start break.",
        });
      }

      if (!getActualCheckInTime(attendance)) {
        return res.status(400).json({
          success: false,
          message:
            "Please check in first before taking a break.",
        });
      }

      const activeBreak =
        attendance.breaks.find(
          (item) => !item.endTime
        );

      if (activeBreak) {
        return res.status(400).json({
          success: false,
          message:
            "Break already started. Please break out before starting a new break.",
          breakTimer: calculateBreakTimerState(attendance),
          data: formatAttendanceDocument(attendance),
        });
      }

      const breakStartTime = new Date();
      const atomicBreakAttendance = await Attendance.findOneAndUpdate(
        {
          _id: attendance._id,
          checkOutTime: null,
          approvalStatus: "approved",
          breaks: { $not: { $elemMatch: { endTime: null } } },
        },
        {
          $push: {
            breaks: {
              startTime: breakStartTime,
              endTime: null,
              duration: 0,
              startLocation: {
                latitude: geofenceResult.latitude,
                longitude: geofenceResult.longitude,
                distanceFromOffice: geofenceResult.distance,
              },
            },
          },
        },
        { new: true, runValidators: true }
      );

      if (!atomicBreakAttendance) {
        const latest = await Attendance.findById(attendance._id);
        if (latest?.breaks?.find((item) => !item.endTime)) {
          return res.status(400).json({
            success: false,
            message: "Break already started. Please break out before starting a new break.",
            breakTimer: calculateBreakTimerState(latest),
            data: formatAttendanceDocument(latest),
          });
        }
        return res.status(409).json({
          success: false,
          errorCode: "ATTENDANCE_BREAK_CONFLICT",
          message: "Attendance changed concurrently; refresh and retry.",
        });
      }
      attendance = atomicBreakAttendance;
      publishAttendanceUpdate(attendance);

      try {
        const Session = require("../models/Session");
        await Session.updateMany(
          { userId, status: "active" },
          { $set: { status: "break", lastActiveTime: new Date() } }
        );
      } catch (_) {}

      const timerState = calculateBreakTimerState(attendance);
      const breakLimit = attendance.breakLimit || DEFAULT_BREAK_LIMIT;
      const isExceeded = (Number(attendance.totalBreakTime) || 0) >= breakLimit;

      let message = "Break started successfully";
      if (isExceeded) {
        message = `Break started. Warning: You have already used ${attendance.totalBreakTime} mins of break today (1 hour limit).`;
      }

      return res.status(200).json({
        success: true,
        message,
        isOnBreak: true,
        status: timerState.status,
        timerState,
        breakTimer: timerState,
        data:
          formatAttendanceDocument(
            attendance
          ),
      });
    } catch (err) {
      console.error(
        "StartBreak Error:",
        err
      );

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

// ============================================================
// BREAK END
// ============================================================

exports.endBreak =
  async (req, res) => {
    try {
      const { userId, hasMismatch } =
        resolveAttendanceUserId(req);

      if (hasMismatch) {
        return res.status(403).json({
          success: false,
          message: "You can only end a break for your authenticated account.",
        });
      }

      if (!userId) {
        return res.status(400).json({
          success: false,
          message:
            "userId is required",
        });
      }

      // Web break-end requests intentionally have no GPS location.
      const geofenceRadiusMeters = AUTO_CHECKOUT_RADIUS_METERS;
      const geofenceResult = getAttendanceGeofenceResult(req, geofenceRadiusMeters);

      const today = getToday();
      let attendance =
        await Attendance.findOne({
          userId,
          date: today,
        });

      if (!attendance) {
        attendance = await Attendance.findOne({
          userId,
          checkInTime: { $ne: null },
          checkOutTime: null,
        }).sort({ createdAt: -1 });
      }

      if (!attendance) {
        return res.status(404).json({
          success: false,
          message:
            "Attendance not found. Please check in first.",
        });
      }

      if (
        attendance.approvalStatus !==
        "approved"
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Your check-in request is not approved yet. Please wait for admin approval.",
        });
      }

      if (!getActualCheckInTime(attendance)) {
        return res.status(400).json({
          success: false,
          message:
            "Please check in first.",
        });
      }

      if (attendance.checkOutTime) {
        return res.status(400).json({
          success: false,
          message:
            "Already checked out today.",
        });
      }

      const activeBreak =
        attendance.breaks.find(
          (item) => !item.endTime
        );

      if (!activeBreak) {
        return res.status(400).json({
          success: false,
          message:
            "No active break found. You are not currently on break.",
        });
      }

      const endTime = new Date();

      activeBreak.endTime =
        endTime;

      activeBreak.endLocation = {
        latitude: geofenceResult.latitude,
        longitude: geofenceResult.longitude,
        distanceFromOffice: geofenceResult.distance,
      };

      const duration =
        (
          endTime.getTime() -
          new Date(
            activeBreak.startTime
          ).getTime()
        ) /
        (1000 * 60);

      const safeDuration =
        Math.max(
          0,
          duration
        );

      activeBreak.duration =
        Number(
          safeDuration.toFixed(2)
        );

      const breakLimit = attendance.breakLimit || DEFAULT_BREAK_LIMIT;
      activeBreak.isOverdue = safeDuration > breakLimit;
      activeBreak.overdueMinutes =
        safeDuration > breakLimit
          ? Number((safeDuration - breakLimit).toFixed(2))
          : 0;

      // Recalculate totalBreakTime across completed breaks
      const completedBreaks = attendance.breaks
        .filter((b) => b.endTime)
        .map((b) => b === activeBreak
          ? { ...b.toObject?.(), duration: activeBreak.duration, endTime: activeBreak.endTime }
          : b);
      attendance.totalBreakTime = Number(
        completedBreaks
          .reduce((sum, b) => sum + (Number(b.duration) || 0), 0)
          .toFixed(2)
      );

      const isOverallOverdue =
        attendance.totalBreakTime > breakLimit || activeBreak.isOverdue;
      const totalOverdueMinutes = Math.max(
        0,
        Number((attendance.totalBreakTime - breakLimit).toFixed(2))
      );

      attendance.isBreakOverdue = isOverallOverdue;
      attendance.overdueBreakMinutes = totalOverdueMinutes;

      const endedBreakAttendance = await Attendance.findOneAndUpdate(
        {
          _id: attendance._id,
          checkOutTime: null,
          approvalStatus: "approved",
          breaks: { $elemMatch: { endTime: null } },
        },
        {
          $set: {
            "breaks.$.endTime": endTime,
            "breaks.$.duration": activeBreak.duration,
            "breaks.$.isOverdue": activeBreak.isOverdue,
            "breaks.$.overdueMinutes": activeBreak.overdueMinutes,
            "breaks.$.endLocation": activeBreak.endLocation,
            totalBreakTime: attendance.totalBreakTime,
            isBreakOverdue: isOverallOverdue,
            overdueBreakMinutes: totalOverdueMinutes,
          },
        },
        { new: true, runValidators: true }
      );

      if (!endedBreakAttendance) {
        return res.status(409).json({
          success: false,
          errorCode: "ATTENDANCE_BREAK_CONFLICT",
          message: "Break changed concurrently; refresh and retry.",
        });
      }
      attendance = endedBreakAttendance;
      publishAttendanceUpdate(attendance);

      try {
        const Session = require("../models/Session");
        await Session.updateMany(
          { userId, status: { $in: ["break", "break-start", "break_start", "on_break"] } },
          { $set: { status: "active", lastActiveTime: new Date() } }
        );
      } catch (_) {}
      const timerState = calculateBreakTimerState(attendance);
      let message = "Break ended successfully";
      if (isOverallOverdue || activeBreak.isOverdue) {
        const overMins = Math.round(totalOverdueMinutes || activeBreak.overdueMinutes);
        message = `Break ended. Warning: Break exceeded 1 hour (${breakLimit} mins) limit by ${overMins} minutes.`;
      }

      return res.status(200).json({
        success: true,
        message,
        breakDuration: activeBreak.duration,
        totalBreakTime: attendance.totalBreakTime,
        isOverdue: isOverallOverdue,
        overdueMinutes: totalOverdueMinutes || activeBreak.overdueMinutes,
        warning: isOverallOverdue
          ? `Break time exceeded 1 hour limit by ${Math.round(totalOverdueMinutes || activeBreak.overdueMinutes)} minutes.`
          : null,
        timerState,
        breakTimer: timerState,
        data:
          formatAttendanceDocument(
            attendance
          ),
      });
    } catch (err) {
      console.error(
        "EndBreak Error:",
        err
      );

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

// ============================================================
// GET BREAK STATUS & TIMER
// ============================================================

exports.getBreakStatus = async (req, res) => {
  try {
    const { userId, hasMismatch } =
      resolveAttendanceUserId(req);

    if (hasMismatch) {
      return res.status(403).json({
        success: false,
        message: "You can only view the break status for your authenticated account.",
      });
    }

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: "userId is required",
      });
    }

    const today = getToday();
    let attendance = await Attendance.findOne({ userId, date: today });
    if (!attendance) {
      attendance = await Attendance.findOne({
        userId,
        checkInTime: { $ne: null },
        checkOutTime: null,
      }).sort({ createdAt: -1 });
    }

    const breakTimer = calculateBreakTimerState(attendance);

    return res.status(200).json({
      success: true,
      data: breakTimer,
      breakTimer,
      attendance: attendance ? formatAttendanceDocument(attendance) : null,
    });
  } catch (err) {
    console.error("GetBreakStatus Error:", err);
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

// ============================================================
// REJECT ATTENDANCE
// ============================================================

exports.rejectAttendance =
  async (req, res) => {
    try {
      const attendanceIdFromRequest =
        req.body?.attendanceId ||
        req.body?.id ||
        req.params?.attendanceId ||
        req.params?.id;

      const rejectedByFromRequest =
        req.user?._id ||
        req.user?.id;

      const {
        reason,
      } = req.body;

      const attendanceId = attendanceIdFromRequest;
      const approverId = rejectedByFromRequest;

      if (!attendanceId) {
        return res.status(400).json({
          success: false,
          message: "attendanceId is required",
        });
      }

      if (!approverId) {
        return res.status(400).json({
          success: false,
          message: "approverId is required",
        });
      }

      const approver = await User.findById(approverId);
      if (!approver) {
        return res.status(404).json({
          success: false,
          message: "Approver not found",
        });
      }

      const approverRole = normalizeRoleValue(approver.role);
      if (!["admin", "hr", "team lead"].includes(approverRole)) {
        return res.status(403).json({
          success: false,
          message: "Only Admin, HR, or Team Lead can reject attendance",
        });
      }

      const rejectionText =
        typeof reason === "string"
          ? reason.trim()
          : "";

      if (!rejectionText) {
        return res.status(400).json({
          success: false,
          message: "Rejection reason is required",
        });
      }

      const attendance = await Attendance.findById(attendanceId);

      if (!attendance) {
        return res.status(404).json({
          success: false,
          message: "Attendance not found",
        });
      }

      if (attendance.approvalStatus === "approved") {
        return res.status(400).json({
          success: false,
          message: "Attendance already approved, cannot reject",
        });
      }

      if (attendance.approvalStatus === "rejected") {
        return res.status(400).json({
          success: false,
          message: "Attendance already rejected",
        });
      }

      attendance.approvalStatus = "rejected";
      attendance.isApproved = false;
      attendance.autoApproved = false;
      attendance.rejectionReason = rejectionText;
      attendance.approvedBy = null;
      attendance.approvedAt = null;
      attendance.approvedCheckInTime = null;

      await attendance.save();
      publishAttendanceUpdate(attendance);
      await recordAuditEvent({
        req,
        module: "ATTENDANCE",
        action: "REJECT",
        actionType: "ATTENDANCE_REJECTED",
        entityType: "Attendance",
        entityId: attendance._id,
        description: `Attendance check-in rejected for date ${attendance.date}: ${rejectionText}`,
        newValues: attendance,
        companyId: approver?.companyId || req.user?.companyId,
      });
      await notify({
        userId: attendance.userId,
        type: "ATTENDANCE_REJECTED",
        title: "Attendance rejected",
        message: "Your attendance check-in was rejected.",
        meta: { attendanceId: attendance._id.toString(), status: attendance.approvalStatus, reason: rejectionText },
      });

      return res.status(200).json({
        success: true,
        message: "Attendance Rejected",
        data: formatAttendanceDocument(attendance),
      });
    } catch (err) {
      console.error("RejectAttendance Error:", err);

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

// ============================================================
// GET ALL ATTENDANCE FOR ADMIN
// ============================================================

exports.getAllAttendanceForAdmin =
  async (req, res) => {
    try {
      const requestedDate =
        req.query.date;

      const date =
        requestedDate ||
        getToday();

      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(
          date
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "date must be in YYYY-MM-DD format",
        });
      }

      const attendanceRecords =
        await getDateWiseAttendance(
          date
        );

      const attendance =
        attendanceRecords.map(
          (record) => {
            const user =
              record.employee;

            return {
              ...record,

              user: user
                ? {
                    _id: user._id,
                    name: user.name,
                    uniqueID:
                      user.uniqueID,
                    role: user.role,
                    department:
                      user.department,
                    email: user.email,
                  }
                : null,

              employee: user
                ? {
                    _id: user._id,
                    name: user.name,
                    uniqueID:
                      user.uniqueID,
                    role: user.role,
                    department:
                      user.department,
                    email: user.email,
                  }
                : null,

              employeeName:
                user?.name ||
                "Unknown Employee",

              email:
                user?.email || "",
            };
          }
        );

      const present =
        attendance.filter(
          (item) =>
            String(
              item.status || ""
            ).toLowerCase() ===
            "present"
        ).length;

      const late =
        attendance.filter(
          (item) =>
            item.isLate === true &&
            String(
              item.status || ""
            ).toLowerCase() !==
              "absent"
        ).length;

      const halfDay =
        attendance.filter(
          (item) => {
            const status =
              String(
                item.status || ""
              )
                .toLowerCase()
                .trim();

            return (
              status ===
                "half-day" ||
              status ===
                "halfday" ||
              status ===
                "half day"
            );
          }
        ).length;

      const absent =
        attendance.filter(
          (item) =>
            String(
              item.status || ""
            ).toLowerCase() ===
            "absent"
        ).length;

      const notCheckedIn =
        attendance.filter(
          (item) =>
            String(
              item.approvalStatus ||
                ""
            )
              .toLowerCase()
              .trim() ===
            "not_checked_in"
        ).length;

      const pending =
        attendance.filter(
          (item) =>
            String(
              item.approvalStatus ||
                ""
            )
              .toLowerCase()
              .trim() ===
            "pending"
        ).length;

      const approved =
        attendance.filter(
          (item) =>
            String(
              item.approvalStatus ||
                ""
            )
              .toLowerCase()
              .trim() ===
            "approved"
        ).length;

      const roleWise = {
        employee: 0,
        intern: 0,
        "team lead": 0,
        other: 0,
      };

      attendance.forEach(
        (item) => {
          const role =
            String(
              item?.user?.role ||
                item?.employee?.role ||
                item?.userType ||
                ""
            )
              .toLowerCase()
              .trim();

          if (
            role === "employee"
          ) {
            roleWise.employee++;
          } else if (
            role === "intern"
          ) {
            roleWise.intern++;
          } else if (
            role === "team lead"
          ) {
            roleWise["team lead"]++;
          } else {
            roleWise.other++;
          }
        }
      );

      return res.status(200).json({
        success: true,

        date,

        count:
          attendance.length,

        summary: {
          total:
            attendance.length,

          present,
          late,
          halfDay,
          absent,

          pending,
          approved,
          notCheckedIn,

          roleWise,
        },

        attendance,
      });
    } catch (err) {
      console.error(
        "GetAllAttendanceForAdmin Error:",
        err
      );

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

// ============================================================
// GET TODAY ATTENDANCE
// ============================================================

exports.getTodayAttendance = async (req, res) => {
  try {
    const { userId, hasMismatch } =
      resolveAttendanceUserId(req);

    if (hasMismatch) {
      return res.status(403).json({
        success: false,
        message: "You can only view attendance for your authenticated account.",
      });
    }

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: "userId is required",
      });
    }

    const today = getToday();

    let attendance = await Attendance.findOne({
      userId,
      date: today,
    })
      .populate(
        "userId",
        "name email phone uniqueID department role"
      )
      .populate(
        "approvedBy",
        "name email role uniqueID"
      );

    if (!attendance) {
      attendance = await Attendance.findOne({
        userId,
        checkInTime: { $ne: null },
        checkOutTime: null,
      })
        .sort({ createdAt: -1 })
        .populate(
          "userId",
          "name email phone uniqueID department role"
        )
        .populate(
          "approvedBy",
          "name email role uniqueID"
        );
    }

    if (!attendance) {
      return res.status(200).json({
        success: true,
        data: null,
      });
    }

    return res.status(200).json({
      success: true,
      data: formatAttendanceDocument(attendance),
    });
  } catch (err) {
    console.error("GetTodayAttendance Error:", err);

    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

// ============================================================
// GET ATTENDANCE BY ID
// ============================================================

exports.getAttendanceById =
  async (req, res) => {
    try { 
      const { id } =
        req.params;

      if (id === "today") {
        return exports.getTodayAttendance(req, res);
      }

      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid attendance ID format",
        });
      }

      const attendance =
        await Attendance.findById(
          id
        )
          .populate(
            "userId",
            "name email phone uniqueID department role"
          )
          .populate(
            "approvedBy",
            "name email role uniqueID"
          );

      if (!attendance) {
        return res.status(404).json({
          success: false,
          message:
            "Attendance not found",
        });
      }

      return res.status(200).json({
        success: true,

        data:
          formatAttendanceDocument(
            attendance
          ),
      });
    } catch (err) {
      console.error(
        "GetAttendanceById Error:",
        err
      );

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

// ============================================================
// GET PENDING ATTENDANCE
// ============================================================

const buildAttendanceRequestQueries = async (user, query = {}) => {
  const callerRole = normalizeRoleValue(user?.role);
  const baseFilter = {};
  const companyId = user?.companyId?._id || user?.companyId;
  const tenantUserIds = companyId
    ? await User.find(await excludeArchivedEmployeeUsers({ companyId })).distinct("_id")
    : null;
  let allowedUserIds = tenantUserIds;

  if (callerRole === "team lead" && user?._id) {
    const teamMemberIds = await resolveTeamMemberUserIds(user._id) || [];
    allowedUserIds = teamMemberIds.filter(
      (id) =>
        String(id) !== String(user._id) &&
        (!tenantUserIds || tenantUserIds.some((tenantId) => String(tenantId) === String(id)))
    );
    baseFilter.userId = { $in: allowedUserIds, $ne: user._id };
  } else if ((callerRole === "employee" || callerRole === "intern") && user?._id) {
    baseFilter.userId = user._id;
    allowedUserIds = [user._id].filter(
      (id) =>
        !tenantUserIds ||
        tenantUserIds.some((tenantId) => String(tenantId) === String(id))
    );
    if (tenantUserIds) {
      baseFilter.userId = { $in: allowedUserIds };
    }
  } else if (tenantUserIds) {
    baseFilter.userId = { $in: tenantUserIds };
  }

  const targetUserId = query.userId || query.employeeId;
  if (targetUserId) {
    if (callerRole === "team lead" && user?._id) {
      const allowedIds = baseFilter.userId.$in;
      baseFilter.userId = {
        $in: allowedIds.filter((id) => String(id) === String(targetUserId)),
        $ne: user._id,
      };
    } else if (allowedUserIds) {
      baseFilter.userId = {
        $in: allowedUserIds.filter((id) => String(id) === String(targetUserId)),
      };
    } else {
      baseFilter.userId = targetUserId;
    }
  }

  const PENDING_STATUSES = ["pending", "Pending", "PENDING"];
  const APPROVED_STATUSES = ["approved", "Approved", "APPROVED"];
  const REJECTED_STATUSES = ["rejected", "Rejected", "REJECTED"];
  const approvalStatusMatches = (statuses) =>
    statuses.map((status) => new RegExp(`^${status}$`, "i"));
  const checkInCondition = { checkInTime: { $ne: null } };

  const pendingQuery = {
    ...baseFilter,
    ...checkInCondition,
    $and: [
      { approvalStatus: { $in: approvalStatusMatches(PENDING_STATUSES) } },
      { isApproved: { $ne: true } },
      { autoApproved: { $ne: true } },
      { approvedAt: null },
      { approvedBy: null },
    ],
  };

  const approvedQuery = {
    ...baseFilter,
    ...checkInCondition,
    $and: [
      {
        $or: [
          { approvalStatus: { $in: approvalStatusMatches(APPROVED_STATUSES) } },
          { isApproved: true },
        ],
      },
      { approvalStatus: { $nin: approvalStatusMatches(REJECTED_STATUSES) } },
    ],
  };

  const rejectedQuery = {
    ...baseFilter,
    ...checkInCondition,
    approvalStatus: { $in: approvalStatusMatches(REJECTED_STATUSES) },
  };

  return {
    baseFilter,
    checkInCondition,
    pendingQuery,
    approvedQuery,
    rejectedQuery,
    PENDING_STATUSES,
    APPROVED_STATUSES,
    REJECTED_STATUSES,
    approvalStatusMatches,
  };
};

exports.getPendingAttendanceCount = async (user) => {
  const { pendingQuery } = await buildAttendanceRequestQueries(user);
  return Attendance.countDocuments(pendingQuery);
};

exports.getPendingAttendance = async (req, res) => {
  try {
    const {
      baseFilter,
      checkInCondition,
      pendingQuery,
      approvedQuery,
      rejectedQuery,
      PENDING_STATUSES,
      APPROVED_STATUSES,
      REJECTED_STATUSES,
      approvalStatusMatches,
    } = await buildAttendanceRequestQueries(req.user, req.query);

    const dateFilter = {};
    if (req.query?.date) {
      dateFilter.date = req.query.date;
    } else if (req.query?.startDate && req.query?.endDate) {
      dateFilter.date = { $gte: req.query.startDate, $lte: req.query.endDate };
    }

    const withDateFilter = (query) => ({ ...query, ...dateFilter });

    const [pendingCount, approvedCount, rejectedCount] = await Promise.all([
      Attendance.countDocuments(withDateFilter(pendingQuery)),
      Attendance.countDocuments(withDateFilter(approvedQuery)),
      Attendance.countDocuments(withDateFilter(rejectedQuery)),
    ]);

    const requestedStatus = (
      req.query?.status ||
      req.query?.approvalStatus ||
      req.query?.tab ||
      req.query?.filter ||
      "pending"
    )
      .toString()
      .trim()
      .toLowerCase();

    let queryForData;
    if (requestedStatus === "approved") {
      queryForData = withDateFilter(approvedQuery);
    } else if (requestedStatus === "rejected") {
      queryForData = withDateFilter(rejectedQuery);
    } else if (requestedStatus === "all") {
      queryForData = withDateFilter({
        ...baseFilter,
        ...checkInCondition,
        $or: [
          {
            approvalStatus: {
              $in: approvalStatusMatches([
                ...PENDING_STATUSES,
                ...APPROVED_STATUSES,
                ...REJECTED_STATUSES,
              ]),
            },
          },
          { isApproved: { $in: [true, false] } },
        ],
      });
    } else {
      queryForData = withDateFilter(pendingQuery);
    }

    const foundRecords = await Attendance.find(queryForData)
      .populate("userId", "name uniqueID role email department phone profileImage avatar employeeID")
      .populate("approvedBy", "name uniqueID role")
      .sort({ date: -1, checkInTime: -1, createdAt: -1 });
    const seenAttendanceIds = new Set();
    const rawRecords = foundRecords.filter((doc) => {
      if (!doc?._id) return true;
      const attendanceId = String(doc._id);
      if (seenAttendanceIds.has(attendanceId)) return false;
      seenAttendanceIds.add(attendanceId);
      return true;
    });

    const User = require("../models/User");
    const Employee = require("../models/Employee");

    const data = await Promise.all(
      rawRecords.map(async (doc) => {
        const formatted = formatAttendanceDocument(doc);
        let userObj = doc.userId;

        if (!userObj || !userObj.name) {
          const rawId = doc.userId?._id || doc.userId;
          if (rawId && mongoose.isValidObjectId(rawId)) {
            try {
              userObj = await User.findById(rawId)
                .select("name uniqueID role email department phone profileImage avatar")
                .lean();
              if (!userObj) {
                const emp = await Employee.findById(rawId)
                  .select("name uniqueID role email department phone userID")
                  .lean();
                if (emp) {
                  userObj = {
                    _id: emp._id,
                    name: emp.name,
                    uniqueID: emp.uniqueID,
                    role: emp.role,
                    department: emp.department,
                    email: emp.email,
                    phone: emp.phone,
                  };
                }
              }
            } catch (_) {}
          }
        }

        const u = userObj || {};
        const employeeDetails = {
          _id: u._id || doc.userId,
          name: u.name || "Unknown Employee",
          uniqueID: u.uniqueID || u.employeeID || "",
          role: u.role || doc.userType || "",
          department: u.department || "",
          email: u.email || "",
          phone: u.phone || "",
        };

        return {
          ...formatted,
          userId: userObj || formatted.userId,
          user: employeeDetails,
          employee: employeeDetails,
          employeeName: employeeDetails.name,
          employeeId: employeeDetails.uniqueID || employeeDetails._id,
          department: employeeDetails.department,
          email: employeeDetails.email,
        };
      })
    );

    return res.status(200).json({
      success: true,
      count: data.length,
      pendingCount,
      approvedCount,
      rejectedCount,
      data,
    });
  } catch (err) {
    console.error("GetPendingAttendance Error:", err);
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

exports.getMyAttendanceHistory =
  async (req, res) => {
    try {
      const { userId } =
        req.params;
      const authenticatedUserId = req.user?._id?.toString();
      const canViewOthers = ["admin", "hr", "team lead"].includes(
        String(req.user?.role || "").toLowerCase()
      );
      if (authenticatedUserId && String(userId) !== authenticatedUserId && !canViewOthers) {
        return res.status(403).json({
          success: false,
          message: "You can only view your own attendance history.",
        });
      }

      if (!userId) {
        return res.status(400).json({
          success: false,
          message:
            "userId is required",
        });
      }

      const attendance =
        await Attendance.find({
          userId,
        })
          .populate(
            "userId",
            "name email uniqueID role department"
          )
          .sort({
            date: -1,
          });

      return res.status(200).json({
        success: true,
        count: (() => {
          const uniqueDates = new Set(attendance.map((item) => String(item.date || "")));
          uniqueDates.delete("");
          return uniqueDates.size;
        })(),

        data: (() => {
          const uniqueByDate = new Map();
          for (const item of attendance) {
            const key = String(item.date || "");
            if (!uniqueByDate.has(key)) uniqueByDate.set(key, item);
          }
          return [...uniqueByDate.values()].map(formatAttendanceDocument);
        })(),
      });
    } catch (err) {
      console.error(
        "GetMyAttendanceHistory Error:",
        err
      );

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

// ============================================================
// GET ATTENDANCE BY DATE
// ============================================================

exports.getAttendanceByDate =
  async (req, res) => {
    try {
      const { date } =
        req.params;

      if (!date) {
        return res.status(400).json({
          success: false,
          message:
            "date is required (YYYY-MM-DD)",
        });
      }

      const attendance =
        await Attendance.find({
          date,
        }).populate(
          "userId",
          "name uniqueID role department"
        );

      return res.status(200).json({
        success: true,

        count:
          attendance.length,

        data: (() => {
          const uniqueByDate = new Map();
          for (const item of attendance) {
            const key = String(item.date || "");
            if (!uniqueByDate.has(key)) uniqueByDate.set(key, item);
          }
          return [...uniqueByDate.values()].map(formatAttendanceDocument);
        })(),
      });
    } catch (err) {
      console.error(
        "GetAttendanceByDate Error:",
        err
      );

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

// ============================================================
// GET SINGLE ATTENDANCE
// ============================================================

exports.getSingleAttendance =
  async (req, res) => {
    try {
      const { id } =
        req.params;

      const attendance =
        await Attendance.findById(
          id
        ).populate(
          "userId",
          "name email uniqueID role department"
        );

      if (!attendance) {
        return res.status(404).json({
          success: false,
          message:
            "Attendance not found",
        });
      }

      return res.status(200).json({
        success: true,

        data:
          formatAttendanceDocument(
            attendance
          ),
      });
    } catch (err) {
      console.error(
        "GetSingleAttendance Error:",
        err
      );

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

// ============================================================
// GET MONTHLY ATTENDANCE
// ============================================================

exports.getMonthlyAttendance =
  async (req, res) => {
    try {
      const {
        userId,
        month,
      } = req.params;
      const authenticatedUserId = req.user?._id?.toString();
      const canViewOthers = ["admin", "hr", "team lead"].includes(
        String(req.user?.role || "").toLowerCase()
      );
      if (authenticatedUserId && String(userId) !== authenticatedUserId && !canViewOthers) {
        return res.status(403).json({
          success: false,
          message: "You can only view your own monthly attendance.",
        });
      }

      if (
        !userId ||
        !month
      ) {
        return res.status(400).json({
          success: false,
          message:
            "userId and month are required (YYYY-MM)",
        });
      }
      if (!/^\d{4}-\d{2}$/.test(month)) {
        return res.status(400).json({
          success: false,
          message: "month must use YYYY-MM format",
        });
      }
      const [year, monthNumber] = month.split("-").map(Number);
      if (monthNumber < 1 || monthNumber > 12) {
        return res.status(400).json({
          success: false,
          message: "Invalid month",
        });
      }
      const startMonth = `${year}-${String(monthNumber).padStart(2, "0")}-01`;
      const nextMonthNumber = monthNumber === 12 ? 1 : monthNumber + 1;
      const nextYear = monthNumber === 12 ? year + 1 : year;
      const endMonth = `${nextYear}-${String(nextMonthNumber).padStart(2, "0")}-01`;

      const attendance =
        await Attendance.find({
          userId,
          date: {
            $gte: startMonth,
            $lt: endMonth,
          },
        }).sort({
          date: -1,
        });

      return res.status(200).json({
        success: true,
        count: (() => {
          const uniqueDates = new Set(attendance.map((item) => String(item.date || "")));
          uniqueDates.delete("");
          return uniqueDates.size;
        })(),

        data: attendance.map(
          formatAttendanceDocument
        ),
      });
    } catch (err) {
      console.error(
        "GetMonthlyAttendance Error:",
        err
      );

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

// ============================================================
// ATTENDANCE STATS
// ============================================================

exports.getAttendanceStats =
  async (req, res) => {
    try {
      const today =
        getToday();

      const stats =
        await Attendance.aggregate([
          {
            $match: {
              date: today,
              checkInTime: { $ne: null },
            },
          },

          {
            $group: {
              _id:
                "$approvalStatus",

              count: {
                $sum: 1,
              },
            },
          },
        ]);

      const result = {
        pending: 0,
        approved: 0,
        rejected: 0,
        total: 0,
      };

      stats.forEach(
        (item) => {
          if (
            result[
              item._id
            ] !== undefined
          ) {
            result[item._id] =
              item.count;
          }

          result.total +=
            item.count;
        }
      );

      const presentCount =
        await Attendance.countDocuments(
          {
            date: today,
            approvalStatus:
              "approved",
            status:
              "present",
          }
        );

      const absentCount =
        await Attendance.countDocuments(
          {
            date: today,
            approvalStatus:
              "approved",
            status:
              "absent",
          }
        );

      const halfDayCount =
        await Attendance.countDocuments(
          {
            date: today,
            approvalStatus:
              "approved",
            status:
              "half-day",
          }
        );

      return res.status(200).json({
        success: true,

        data: {
          ...result,

          present:
            presentCount,

          absent:
            absentCount,

          halfDay:
            halfDayCount,
        },
      });
    } catch (err) {
      console.error(
        "GetAttendanceStats Error:",
        err
      );

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

// ============================================================
// GET ABSENT ATTENDANCE
// ============================================================

exports.getAbsentAttendance =
  async (req, res) => {
    try {
      const {
        date,
      } = req.params;

      const query = {
        date:
          date || getToday(),

        $or: [
          {
            approvalStatus:
              "approved",
            status:
              "absent",
          },

          {
            approvalStatus:
              "pending",
            status:
              "absent",
          },
        ],
      };

      const absentRecords =
        await Attendance.find(
          query
        )
          .populate({
            path: "userId",
            select:
              "name uniqueID role email department phone",
          })
          .populate({
            path: "approvedBy",
            select:
              "name uniqueID role",
          })
          .sort({
            createdAt: -1,
          });

      const formatted =
        absentRecords.map(
          (item) => {
            const data =
              formatAttendanceDocument(
                item
              );

            return {
              _id: data._id,

              employee: {
                _id:
                  data.userId?._id,

                name:
                  data.userId?.name ||
                  "",

                uniqueID:
                  data.userId
                    ?.uniqueID ||
                  "",

                email:
                  data.userId?.email ||
                  "",

                department:
                  data.userId
                    ?.department ||
                  "",

                phoneNumber:
                  data.userId
                    ?.phone ||
                  "",

                role:
                  data.userId?.role ||
                  data.userType,
              },

              date:
                data.date,

              dateDisplay:
                data.dateDisplay,

              checkInTime:
                data.checkInTime,

              checkInTimeDisplay:
                data.checkInTimeDisplay,

              checkInTimeFullDisplay:
                data.checkInTimeFullDisplay,

              approvedCheckInTime:
                data.approvedCheckInTime,

              approvedCheckInTimeDisplay:
                data.approvedCheckInTimeDisplay,

              approvedCheckInTimeFullDisplay:
                data.approvedCheckInTimeFullDisplay,

              checkOutTime:
                data.checkOutTime,

              checkOutTimeDisplay:
                data.checkOutTimeDisplay,

              checkOutTimeFullDisplay:
                data.checkOutTimeFullDisplay,

              breaks:
                data.breaks,

              totalBreakTime:
                data.totalBreakTime,

              totalBreakTimeDisplay:
                data.totalBreakTimeDisplay,

              totalWorkTime:
                data.totalWorkTime,

              totalWorkTimeDisplay:
                data.totalWorkTimeDisplay,

              isLate:
                data.isLate,

              status:
                data.status,

              approvalStatus:
                data.approvalStatus,

              approvedAt:
                data.approvedAt,

              approvedAtDisplay:
                data.approvedAtDisplay,

              approvedAtFullDisplay:
                data.approvedAtFullDisplay,

              approvedBy:
                data.approvedBy
                  ? {
                      _id:
                        data.approvedBy
                          ._id,

                      name:
                        data.approvedBy
                          .name,

                      uniqueID:
                        data.approvedBy
                          .uniqueID,

                      role:
                        data.approvedBy
                          .role,
                    }
                  : null,

              createdAt:
                data.createdAt,

              createdAtDisplay:
                data.createdAtDisplay,

              updatedAt:
                data.updatedAt,

              updatedAtDisplay:
                data.updatedAtDisplay,

              lateCutoffTime:
                data.lateCutoffTime,

              absentCutoffTime:
                data.absentCutoffTime,
            };
          }
        );

      const roleWise = {
        employee: 0,
        intern: 0,
        "team lead": 0,
        other: 0,
      };

      formatted.forEach(
        (record) => {
          const role =
            record.employee?.role
              ?.toLowerCase()
              .trim() ||
            "other";

          if (
            role === "employee"
          ) {
            roleWise.employee++;
          } else if (
            role === "intern"
          ) {
            roleWise.intern++;
          } else if (
            role === "team lead" ||
            role ===
              "team lead" ||
            role ===
              "team_lead"
          ) {
            roleWise["team lead"]++;
          } else {
            roleWise.other++;
          }
        }
      );

      return res.status(200).json({
        success: true,

        message:
          `Absent attendance records for ${query.date}`,

        summary: {
          total:
            formatted.length,

          pending:
            absentRecords.filter(
              (record) =>
                record.approvalStatus ===
                "pending"
            ).length,

          approved:
            absentRecords.filter(
              (record) =>
                record.approvalStatus ===
                "approved"
            ).length,

          date:
            query.date,

          roleWise,
        },

        data: formatted,
      });
    } catch (err) {
      console.error(
        "GetAbsentAttendance Error:",
        err
      );

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

// ============================================================
// GET ABSENT ATTENDANCE BY DATE RANGE
// ============================================================

exports.getAbsentAttendanceByDateRange =
  async (req, res) => {
    try {
      const {
        startDate,
        endDate,
      } = req.query;

      if (
        !startDate ||
        !endDate
      ) {
        return res.status(400).json({
          success: false,
          message:
            "startDate and endDate are required (YYYY-MM-DD)",
        });
      }

      const query = {
        date: {
          $gte: startDate,
          $lte: endDate,
        },

        $or: [
          {
            approvalStatus:
              "approved",
            status:
              "absent",
          },

          {
            approvalStatus:
              "pending",
            status:
              "absent",
          },
        ],
      };

      const absentRecords =
        await Attendance.find(
          query
        )
          .populate({
            path: "userId",
            select:
              "name uniqueID role email department phone",
          })
          .populate({
            path: "approvedBy",
            select:
              "name uniqueID role",
          })
          .sort({
            date: -1,
            createdAt: -1,
          });

      const formatted =
        absentRecords.map(
          (item) => {
            const data =
              formatAttendanceDocument(
                item
              );

            return {
              _id: data._id,

              employee: {
                _id:
                  data.userId?._id,

                name:
                  data.userId?.name ||
                  "",

                uniqueID:
                  data.userId
                    ?.uniqueID ||
                  "",

                email:
                  data.userId?.email ||
                  "",

                department:
                  data.userId
                    ?.department ||
                  "",

                phoneNumber:
                  data.userId
                    ?.phone ||
                  "",

                role:
                  data.userId?.role ||
                  data.userType,
              },

              date:
                data.date,

              dateDisplay:
                data.dateDisplay,

              checkInTime:
                data.checkInTime,

              checkInTimeDisplay:
                data.checkInTimeDisplay,

              checkInTimeFullDisplay:
                data.checkInTimeFullDisplay,

              approvedCheckInTime:
                data.approvedCheckInTime,

              approvedCheckInTimeDisplay:
                data.approvedCheckInTimeDisplay,

              approvedCheckInTimeFullDisplay:
                data.approvedCheckInTimeFullDisplay,

              checkOutTime:
                data.checkOutTime,

              checkOutTimeDisplay:
                data.checkOutTimeDisplay,

              checkOutTimeFullDisplay:
                data.checkOutTimeFullDisplay,

              breaks:
                data.breaks,

              totalBreakTime:
                data.totalBreakTime,

              totalBreakTimeDisplay:
                data.totalBreakTimeDisplay,

              totalWorkTime:
                data.totalWorkTime,

              totalWorkTimeDisplay:
                data.totalWorkTimeDisplay,

              isLate:
                data.isLate,

              status:
                data.status,

              approvalStatus:
                data.approvalStatus,

              approvedAt:
                data.approvedAt,

              approvedAtDisplay:
                data.approvedAtDisplay,

              approvedAtFullDisplay:
                data.approvedAtFullDisplay,

              approvedBy:
                data.approvedBy
                  ? {
                      _id:
                        data.approvedBy
                          ._id,

                      name:
                        data.approvedBy
                          .name,

                      uniqueID:
                        data.approvedBy
                          .uniqueID,

                      role:
                        data.approvedBy
                          .role,
                    }
                  : null,

              createdAt:
                data.createdAt,

              createdAtDisplay:
                data.createdAtDisplay,

              updatedAt:
                data.updatedAt,

              updatedAtDisplay:
                data.updatedAtDisplay,
            };
          }
        );

      const dailyBreakdown =
        {};

      formatted.forEach(
        (record) => {
          const recordDate =
            record.date;

          if (
            !dailyBreakdown[
              recordDate
            ]
          ) {
            dailyBreakdown[
              recordDate
            ] = {
              date:
                recordDate,

              count: 0,

              pending: 0,

              approved: 0,

              employees: [],
            };
          }

          dailyBreakdown[
            recordDate
          ].count++;

          if (
            record.approvalStatus ===
            "pending"
          ) {
            dailyBreakdown[
              recordDate
            ].pending++;
          } else if (
            record.approvalStatus ===
            "approved"
          ) {
            dailyBreakdown[
              recordDate
            ].approved++;
          }

          dailyBreakdown[
            recordDate
          ].employees.push({
            _id:
              record.employee._id,

            name:
              record.employee.name,

            uniqueID:
              record.employee.uniqueID,

            role:
              record.employee.role,
          });
        }
      );

      return res.status(200).json({
        success: true,

        message:
          `Absent attendance records from ${startDate} to ${endDate}`,

        summary: {
          total:
            formatted.length,

          startDate,
          endDate,

          dateRange:
            `${startDate} to ${endDate}`,
        },

        dailyBreakdown:
          Object.values(
            dailyBreakdown
          ),

        data: formatted,
      });
    } catch (err) {
      console.error(
        "GetAbsentAttendanceByDateRange Error:",
        err
      );

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

// ============================================================
// GET ALL ABSENT ATTENDANCE
// ============================================================

exports.getAllAbsentAttendance =
  async (req, res) => {
    try {
      const date =
        req.query.date ||
        getToday();

      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(
          date
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "date must be in YYYY-MM-DD format",
        });
      }

      const attendance =
        await getDateWiseAttendance(
          date
        );

      const absentRecords =
        attendance.filter(
          (item) =>
            item.status ===
            "absent"
        );

      const roleWise = {
        employee: 0,
        intern: 0,
        teamlead: 0,
        other: 0,
      };

      absentRecords.forEach(
        (record) => {
          const role =
            record.employee?.role
              ?.toLowerCase()
              ?.trim() ||
            "other";

          if (
            role === "employee"
          ) {
            roleWise.employee++;
          } else if (
            role === "intern"
          ) {
            roleWise.intern++;
          } else if (
            role === "teamlead" ||
            role ===
              "team lead" ||
            role ===
              "team_lead"
          ) {
            roleWise.teamlead++;
          } else {
            roleWise.other++;
          }
        }
      );

      const notCheckedIn =
        absentRecords.filter(
          (item) => !item.checkInTime
        ).length;

      const checkedInAbsent =
        absentRecords.filter(
          (item) => Boolean(item.checkInTime)
        ).length;

      return res.status(200).json({
        success: true,

        message:
          `Absent attendance records for ${date}`,

        summary: {
          date,

          total:
            absentRecords.length,

          notCheckedIn,

          checkedInAbsent,

          roleWise,
        },

        data: absentRecords,
      });
    } catch (err) {
      console.error(
        "GetAllAbsentAttendance Error:",
        err
      );

      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  };

exports.recalculateAllAttendance = async (req, res) => {
  try {
    const records = await Attendance.find({});
    let updatedCount = 0;
    let preservedAdjustmentCount = 0;

    for (const record of records) {
      if (isApprovedAdministrativeAdjustment(record)) {
        preservedAdjustmentCount++;
        continue;
      }
      const calculated = determineAttendanceStatus(
        record,
        getAttendanceSettings(record),
        { isEvaluationFinal: Boolean(record.checkOutTime) }
      );
      const newStatus = calculated.status;
      const newIsLate = calculated.isLate;

      if (record.status !== newStatus || record.isLate !== newIsLate) {
        record.status = newStatus;
        record.isLate = newIsLate;
        if (calculated.halfDayType) record.halfDayType = calculated.halfDayType;
        await record.save();
        updatedCount++;
      }
    }

    return res.status(200).json({
      success: true,
      message: `Successfully recalculated attendance. Updated ${updatedCount} records and preserved ${preservedAdjustmentCount} approved adjustments.`,
      updatedCount,
      preservedAdjustmentCount,
      totalRecords: records.length,
    });
  } catch (error) {
    console.error("RecalculateAllAttendance Error:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ============================================================
// PENDING GEOFENCE TIMERS & AUTO CHECKOUT HELPERS
// ============================================================

const pendingGeofenceCheckouts = new Map();

const clearPendingGeofenceTimer = (userId) => {
  if (!userId) return;
  const key = userId.toString();
  const existing = pendingGeofenceCheckouts.get(key);
  if (existing?.timer) {
    clearTimeout(existing.timer);
  }
  pendingGeofenceCheckouts.delete(key);
};

const clearAllGeofenceTimers = () => {
  for (const [key, value] of pendingGeofenceCheckouts.entries()) {
    if (value?.timer) {
      clearTimeout(value.timer);
    }
  }
  pendingGeofenceCheckouts.clear();
};

const isGeofenceCheckoutEligible = (
  attendance,
  now = new Date(),
  verificationId = null
) => {
  const geofence = attendance?.geofence;
  const locationAgeMs = geofence?.lastLocationAt
    ? now.getTime() - new Date(geofence.lastLocationAt).getTime()
    : Infinity;
  const accuracy = Number(geofence?.lastAccuracy);
  const distance = Number(geofence?.lastDistance);
  return Boolean(
    getActualCheckInTime(attendance) &&
      attendance.approvalStatus === "approved" &&
      !isApprovedAdministrativeAdjustment(attendance) &&
      !attendance.checkOutTime &&
      FINAL_LOCATION_VERIFICATION &&
      geofence?.status === "VERIFYING" &&
      (!verificationId ||
        geofence.verificationId === String(verificationId)) &&
      Number(geofence.consecutiveOutsideCount) >=
        GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD &&
      geofence.lastLocationAt &&
      Number.isFinite(accuracy) &&
      accuracy > 0 &&
      accuracy <= GEOFENCE_MAX_GPS_ACCURACY_METERS &&
      Number.isFinite(distance) &&
      distance - accuracy > AUTO_CHECKOUT_RADIUS_METERS
  );
};

const executeAutoCheckout = async ({
  attendanceId,
  userId,
  location,
  deviceType = "device",
  breachTime = new Date(),
  reason = "geofence_exit",
  verificationId = null,
  checkoutTimeOverride = null,
}) => {
  try {
    let attendance = null;
    if (attendanceId) {
      attendance = await Attendance.findById(attendanceId);
    }
    if (!attendance && userId) {
      const today = getToday();
      attendance = await Attendance.findOne({ userId, date: today });
      if (!attendance) {
        attendance = await Attendance.findOne({
          userId,
          checkInTime: { $ne: null },
          checkOutTime: null,
        }).sort({ createdAt: -1 });
      }
    }

    const actualCheckInTime = getActualCheckInTime(attendance);
    if (
      !attendance ||
      !actualCheckInTime ||
      attendance.approvalStatus !== "approved" ||
      attendance.checkOutTime ||
      isApprovedAdministrativeAdjustment(attendance)
    ) {
      clearPendingGeofenceTimer(userId || attendance?.userId);
      return attendance;
    }
    const checkoutTime =
      checkoutTimeOverride instanceof Date
        ? checkoutTimeOverride
        : getISTNow();
    if (
      Number.isNaN(checkoutTime.getTime()) ||
      checkoutTime < actualCheckInTime ||
      !isGeofenceCheckoutEligible(attendance, new Date(), verificationId)
    ) {
      return attendance;
    }

    const lock = await acquireAttendancePermissionLock(attendance._id);
    if (!lock) {
      clearPendingGeofenceTimer(userId || attendance.userId);
      return Attendance.findById(attendance._id);
    }
    attendance = lock.attendance;

    try {
      attendance.geofence = attendance.geofence || {};
      if (!isGeofenceCheckoutEligible(attendance, new Date(), verificationId)) {
        return attendance;
      }

      const permissionOwner = await User.findById(attendance.userId)
        .select("companyId")
        .lean();
      if (checkoutTimeOverride instanceof Date) {
        const historicalPermission = await getOutsidePermissionAtTime({
          userId: attendance.userId,
          companyId: permissionOwner?.companyId,
          attendanceId: attendance._id,
          attendanceSessionId: attendance.sessionId,
          eventTime: checkoutTime,
        });
        const historicalBreak = getHistoricalBreakConflict(
          attendance,
          checkoutTime,
          checkoutTime
        );
        if (historicalPermission || historicalBreak) {
          clearGeofenceVerification(attendance);
          attendance.geofence.autoCheckoutStatus = "SUPPRESSED";
          attendance.geofence.autoCheckoutReason = historicalBreak
            ? "ACTIVE_BREAK_AT_EVENT_TIME"
            : "ACTIVE_PERMISSION_AT_EVENT_TIME";
          await attendance.save();
          clearPendingGeofenceTimer(userId || attendance.userId);
          return attendance;
        }
      } else {
        const activePermission = await getActiveOutsidePermission({
          userId: attendance.userId,
          companyId: permissionOwner?.companyId,
          attendanceId: attendance._id,
        });
        if (activePermission) {
          clearGeofenceVerification(attendance);
          await attendance.save();
          clearPendingGeofenceTimer(userId || attendance.userId);
          return attendance;
        }
      }

      const Session = require("../models/Session");
      const currentSession =
        checkoutTimeOverride instanceof Date
          ? null
          : await Session.findOne({
              userId: attendance.userId,
              status: {
                $in: ["active", "break", "break-start", "break_start", "on_break"],
              },
              $or: [
                { attendanceId: attendance._id },
                { attendanceId: null },
              ],
            }).sort({ createdAt: -1 });
      const activeBreak =
        !(checkoutTimeOverride instanceof Date) &&
        Array.isArray(attendance.breaks)
          ? attendance.breaks.find((item) => !item.endTime)
          : null;
      if (
        activeBreak ||
        (currentSession && isBreakStartActive(attendance, currentSession))
      ) {
        clearGeofenceVerification(attendance);
        await attendance.save();
        clearPendingGeofenceTimer(userId || attendance.userId);
        return attendance;
      }

      const verificationIdToCommit =
        verificationId || attendance.geofence?.verificationId;
      if (!verificationIdToCommit) {
        return attendance;
      }

      const breakTime = getBreakMinutesAtCheckout(attendance, checkoutTime);
      const checkInTime = actualCheckInTime;
      const totalHours = getWorkingHours(checkInTime, checkoutTime, breakTime);
      const settings = getAttendanceSettings({
        officeStartTime: attendance.officeStartTime,
        presentUntilTime: attendance.presentUntilTime,
        lateFromTime: attendance.lateFromTime,
        halfDayFromTime: attendance.halfDayFromTime,
        halfDayCutoffTime: attendance.halfDayCutoffTime,
        absentFromTime: attendance.absentFromTime,
        lateCutoffTime: attendance.lateCutoffTime,
        absentCutoffTime: attendance.absentCutoffTime,
        officeEndTime: attendance.officeEndTime,
        presentHours: attendance.presentHours,
        halfDayHours: attendance.halfDayHours,
        breakLimit: attendance.breakLimit,
      });
      const calculatedStatus = determineAttendanceStatus(
        {
          checkInTime,
          checkOutTime: checkoutTime,
          totalBreakTime: breakTime,
          totalWorkTime: Number(totalHours.toFixed(2)),
        },
        settings,
        { isEvaluationFinal: true }
      );
      const locationFields = {
        latitude: location?.latitude ?? null,
        longitude: location?.longitude ?? null,
        accuracy: location?.accuracy ?? null,
        distanceFromOffice:
          location?.distance !== undefined
            ? location.distance
            : (location?.distanceFromOffice ?? null),
      };
      const setFields = {
        checkOutTime: checkoutTime,
        checkOutLocation: { ...locationFields, device: deviceType },
        checkoutLocation: locationFields,
        checkoutType: "OUTSIDE_GEOFENCE",
        isAutoCheckout: true,
        checkoutRemarks: `Geofence auto checkout: ${reason}; source: ${deviceType}`,
        isActiveSession: false,
        autoCheckedOut: true,
        autoCheckedOutBy: "AUTO_GEOFENCE_CHECKOUT",
        outsideGeofenceAt:
          breachTime || attendance.outsideGeofenceAt || checkoutTime,
        outsideGeofenceCountdown: 0,
        totalBreakTime: breakTime,
        totalWorkTime: calculatedStatus.totalWorkTime,
        isLate: calculatedStatus.isLate,
        status: calculatedStatus.status,
        "geofence.status": "CHECKED_OUT",
        "geofence.autoCheckoutStatus": "COMPLETED",
        "geofence.autoCheckoutReason": null,
      };
      if (calculatedStatus.halfDayType) {
        setFields.halfDayType = calculatedStatus.halfDayType;
      }

      const claimFilter = {
        _id: attendance._id,
        userId: attendance.userId,
        checkInTime: { $ne: null },
        checkOutTime: null,
        approvalStatus: "approved",
        "geofence.status": "VERIFYING",
        "geofence.verificationId": String(verificationIdToCommit),
        geofencePermissionLockToken: lock.token,
      };
      const committedAttendance = await Attendance.findOneAndUpdate(
        claimFilter,
        { $set: setFields },
        { new: true, runValidators: true }
      );
      if (!committedAttendance) {
        clearPendingGeofenceTimer(userId || attendance.userId);
        return Attendance.findById(attendance._id);
      }
      publishAttendanceUpdate(committedAttendance);

      await releaseAttendancePermissionLock(attendance._id, lock.token);

      try {
        await Session.updateMany(
          {
            userId: committedAttendance.userId,
            status: {
              $in: ["active", "break", "break-start", "break_start", "on_break"],
            },
            startTime: { $lte: checkoutTime },
            $or: [
              { attendanceId: committedAttendance._id },
              {
                attendanceId: null,
                startTime: {
                  $gte: new Date(committedAttendance.checkInTime),
                  $lte: checkoutTime,
                },
              },
            ],
          },
          { $set: { status: "auto_checkout", endTime: checkoutTime } }
        );
      } catch (sessionError) {
        console.error(
          `[AUTO_CHECKOUT] Session closure failed after attendance commit ${committedAttendance._id}:`,
          sessionError
        );
      }

      try {
        await notifyAutoCheckoutSuccess(committedAttendance);
      } catch (notificationError) {
        console.error(
          `[AUTO_CHECKOUT] Notification failed after attendance commit ${committedAttendance._id}:`,
          notificationError
        );
      }

      console.log(`[AUTO_CHECKOUT] Success: attendance=${committedAttendance._id}`);
      clearPendingGeofenceTimer(userId || committedAttendance.userId);
      return committedAttendance;
    } finally {
      await releaseAttendancePermissionLock(attendance._id, lock.token);
    }
  } catch (error) {
    console.error("Execute Auto-Checkout Error:", error);
    throw error;
  }
};

const schedulePendingGeofenceCheckout = () => {};

exports.restorePendingGeofenceCheckouts = async () => {
  const pendingAttendances = await Attendance.find({
    checkInTime: { $ne: null },
    checkOutTime: null,
    "geofence.status": { $in: ["OUTSIDE_PENDING", "VERIFYING"] },
  })
    .select("_id userId geofence.status")
    .lean();
  return pendingAttendances.length;
};

// ============================================================
// CHECK LOCATION GEOFENCE & 10-SECOND AUTO CHECKOUT
//
// Rules:
// 1. Device within the auto-checkout radius -> checked-in safe, cancels any pending timer.
// 2. Active break (break-start / BREAK_IN) -> skip auto-checkout while outside.
// 3. Status is checked-in & device goes outside the auto-checkout radius:
//    - Initiates a 10-second timer countdown.
//    - If device returns inside the radius within the delay -> auto-checkout cancelled.
//    - If device remains outside for the delay -> automatic check-out executes!
// ============================================================

const legacyCheckLocationGeofence = async (req, res) => {
  try {
    const payload = { ...req.query, ...req.body };
    const { userId, hasMismatch } =
      resolveAttendanceUserId(req);

    if (hasMismatch) {
      return res.status(403).json({
        success: false,
        message: "You can only update your own attendance location.",
      });
    }

    const deviceType =
      payload.deviceType ||
      payload.device ||
      payload.platform ||
      payload.source ||
      (req.headers?.["user-agent"]?.toLowerCase().includes("mobile") ? "phone" : "laptop");

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: "userId is required",
      });
    }

    if (isWebAttendanceRequest(req)) {
      return res.status(200).json({
        success: true,
        geofenceEnabled: false,
        message: "Geofencing is not enabled for web attendance.",
      });
    }

    const geofenceRadiusMeters = AUTO_CHECKOUT_RADIUS_METERS;
    const geofenceResult = {
      ...validateAttendanceGeofence(payload, geofenceRadiusMeters),
      accuracy: payload.accuracy ?? payload.location?.accuracy ?? payload.coords?.accuracy ?? payload.position?.coords?.accuracy ?? null,
    };

    console.log(
      `[Geofence Debug] User: ${userId} | Distance: ${geofenceResult.distance}m | Allowed Radius: ${geofenceRadiusMeters}m | IsInside: ${geofenceResult.isInside}`
    );

    // If coordinates/distance are missing or invalid, do not perform auto checkout
    if (geofenceResult.distance === null) {
      return res.status(400).json({
        success: false,
        message: geofenceResult.error || "Valid GPS coordinates or distance are required.",
      });
    }

    const today = getToday();
    let attendance = await Attendance.findOne({
      userId,
      date: today,
    });

    if (!attendance) {
      attendance = await Attendance.findOne({
        userId,
        checkInTime: { $ne: null },
        checkOutTime: null,
      }).sort({ createdAt: -1 });
    }

    // Check if not checked in or already checked out
    if (!attendance || !attendance.checkInTime) {
      clearPendingGeofenceTimer(userId);
      return res.status(200).json({
        success: true,
        isInside: geofenceResult.isInside,
        distance: geofenceResult.distance,
        allowedRadius: geofenceRadiusMeters,
        isCheckedIn: false,
        isCheckedOut: false,
        isOnBreak: false,
        autoCheckedOut: false,
        autoLogout: false,
        shouldLogout: false,
        message: geofenceResult.isInside
          ? `Device is inside office radius (<= ${geofenceRadiusMeters}m). User is not checked in.`
          : `Device is outside office radius (${geofenceResult.distance}m > ${geofenceRadiusMeters}m). User is not checked in.`,
      });
    }

    if (attendance.checkOutTime) {
      clearPendingGeofenceTimer(userId);
      return res.status(200).json({
        success: true,
        isInside: geofenceResult.isInside,
        distance: geofenceResult.distance,
        allowedRadius: geofenceRadiusMeters,
        isCheckedIn: true,
        isCheckedOut: true,
        isOnBreak: false,
        autoCheckedOut: !!attendance.autoCheckedOut,
        autoLogout: false,
        shouldLogout: false,
        message: "User is already checked out today.",
        data: formatAttendanceDocument(attendance),
      });
    }

    // Fetch active session if any
    let currentSession = null;
    try {
      const Session = require("../models/Session");
      currentSession = await Session.findOne({
        userId,
        status: { $in: ["active", "break", "break-start", "break_start", "on_break"] },
      }).sort({ createdAt: -1 });
    } catch (_) {}

    // Check for active break or break-start status
    const activeBreak = Array.isArray(attendance.breaks)
      ? attendance.breaks.find((b) => !b.endTime)
      : null;
    const isOnBreak = !!activeBreak || isBreakStartActive(attendance, currentSession, payload);

    console.log(
      `[Geofence Debug] User: ${userId} | Status: ${attendance.status} | IsOnBreak: ${isOnBreak}`
    );
 
    // ========================================================
    // IF INSIDE THE CONFIGURED OFFICE GEOFENCE:
    // ========================================================
    if (geofenceResult.isInside) {
      let wasPendingCancelled = false;
      const existing = pendingGeofenceCheckouts.get(userId.toString());
      if (existing?.timer) {
        clearTimeout(existing.timer);
        pendingGeofenceCheckouts.delete(userId.toString());
        wasPendingCancelled = true;
      }
      if (attendance.outsideGeofenceAt) {
        attendance.outsideGeofenceAt = null;
        attendance.outsideGeofenceCountdown = 0;
        attendance.outsideGeofenceReadingCount = 0;
        await attendance.save();
        wasPendingCancelled = true;
      }
      if (attendance.outsideGeofenceReadingCount !== 0) {
        attendance.outsideGeofenceReadingCount = 0;
        await attendance.save();
      }

      return res.status(200).json({
        success: true,
        isInside: true,
        distance: geofenceResult.distance,
        allowedRadius: geofenceRadiusMeters,
        isCheckedIn: true,
        isCheckedOut: false,
        isOnBreak,
        status: isOnBreak ? "break-start" : "checked-in",
        autoCheckedOut: false,
        autoCheckoutPending: false,
        timerCancelled: wasPendingCancelled,
        autoLogout: false,
        shouldLogout: false,
        deviceType,
        message: wasPendingCancelled
          ? `Device returned inside office radius (within ${geofenceRadiusMeters}m). Pending auto-checkout cancelled.`
          : `Device is inside office radius (within ${geofenceRadiusMeters}m).`,
        data: formatAttendanceDocument(attendance),
      });
    }

    // ========================================================
    // IF OUTSIDE GEOFENCE & ON BREAK (BREAK_IN):
    // ========================================================
    if (isOnBreak) {
      clearPendingGeofenceTimer(userId);
      if (attendance.outsideGeofenceAt) {
        attendance.outsideGeofenceAt = null;
        attendance.outsideGeofenceCountdown = 0;
        attendance.outsideGeofenceReadingCount = 0;
        await attendance.save();
      }

      console.log(
        `[Geofence Debug] User ${userId} is outside ${geofenceRadiusMeters}m (${geofenceResult.distance}m) but status is BREAK_IN. Auto-checkout SKIPPED.`
      );

      return res.status(200).json({
        success: true,
        isInside: false,
        distance: geofenceResult.distance,
        allowedRadius: geofenceRadiusMeters,
        isCheckedIn: true,
        isCheckedOut: false,
        isOnBreak: true,
        status: "break-start",
        autoCheckedOut: false,
        autoLogout: false,
        shouldLogout: false,
        deviceType,
        message: `Device is outside the ${geofenceRadiusMeters}m office radius (${geofenceResult.distance}m away), but status is break-start (BREAK_IN). Auto-checkout skipped.`,
        data: formatAttendanceDocument(attendance),
      });
    }

    const permissionOwner = await User.findById(userId).select("companyId").lean();
    const activePermission = await getActiveOutsidePermission({
      userId,
      companyId: permissionOwner?.companyId,
      attendanceId: attendance._id,
    });
    if (activePermission) {
      clearPendingGeofenceTimer(userId);
      if (
        attendance.outsideGeofenceAt ||
        attendance.outsideGeofenceCountdown ||
        attendance.outsideGeofenceReadingCount
      ) {
        attendance.outsideGeofenceAt = null;
        attendance.outsideGeofenceCountdown = 0;
        attendance.outsideGeofenceReadingCount = 0;
        await attendance.save();
      }
      return res.status(200).json({
        success: true,
        isInside: false,
        distance: geofenceResult.distance,
        allowedRadius: geofenceRadiusMeters,
        isCheckedIn: true,
        isCheckedOut: false,
        isOnBreak: false,
        status: "checked-in",
        autoCheckedOut: false,
        autoCheckoutPending: false,
        autoCheckoutSuppressed: true,
        autoCheckoutEligible: false,
        activePermission: {
          permissionId: String(activePermission._id),
          status: activePermission.status,
          startAt: activePermission.startAt,
          endAt: activePermission.endAt,
        },
        serverTime: new Date(),
        deviceType,
        message: "Device is outside the office geofence; auto-checkout is suppressed by an active approved permission.",
        data: formatAttendanceDocument(attendance),
      });
    }

    // ========================================================
    // IF OUTSIDE GEOFENCE & NOT ON BREAK & CHECKED IN:
    // Apply 10-Second Auto-Checkout Timer Rule
    // ========================================================
    const delaySeconds =
      payload.delaySeconds !== undefined
        ? Math.max(0, Number(payload.delaySeconds))
        : 0;

    const reportedReadingCount = Number(
      payload.consecutiveOutsideReadings ??
      payload.consecutiveExitCount ??
      payload.outsideReadingCount ??
      NaN
    );
    const currentReadingCount = Number(attendance.outsideGeofenceReadingCount || 0);
    const consecutiveOutsideReadings = Number.isFinite(reportedReadingCount)
      ? Math.max(0, Math.floor(reportedReadingCount))
      : currentReadingCount + 1;
    attendance.outsideGeofenceReadingCount = consecutiveOutsideReadings;

    if (
      consecutiveOutsideReadings < GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD
    ) {
      attendance.outsideGeofenceAt = null;
      attendance.outsideGeofenceCountdown = 0;
      await attendance.save();
      return res.status(200).json({
        success: true,
        isInside: false,
        distance: geofenceResult.distance,
        allowedRadius: geofenceRadiusMeters,
        isCheckedIn: true,
        isCheckedOut: false,
        isOnBreak,
        status: "checked-in",
        autoCheckedOut: false,
        autoCheckoutPending: false,
        confirmationPending: true,
        consecutiveOutsideReadings,
        requiredConsecutiveOutsideReadings: GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
        autoLogout: false,
        shouldLogout: false,
        deviceType,
        message: `Outside reading ${consecutiveOutsideReadings}/${GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD} confirmed.`,
        data: formatAttendanceDocument(attendance),
      });
    }

    const isImmediate =
      payload.immediate === true ||
      payload.force === true ||
      payload.immediateCheckout === true ||
      delaySeconds === 0;

    const existingPending = pendingGeofenceCheckouts.get(userId.toString());
    const now = Date.now();

    let breachTime = existingPending?.breachTime || attendance.outsideGeofenceAt;
    if (!breachTime) {
      breachTime = new Date();
      attendance.outsideGeofenceAt = breachTime;
      attendance.outsideGeofenceCountdown = delaySeconds;
      await attendance.save();
    }

    const elapsedSeconds =
      payload.outsideSeconds !== undefined
        ? Number(payload.outsideSeconds)
        : Math.floor((now - new Date(breachTime).getTime()) / 1000);

    // If 10 seconds have elapsed OR immediate checkout requested:
    if (isImmediate || elapsedSeconds >= delaySeconds) {
      clearPendingGeofenceTimer(userId);

      console.log(
        `[Geofence Debug] Triggering AUTO CHECKOUT for User ${userId} | Distance: ${geofenceResult.distance}m > ${geofenceRadiusMeters}m | Reason: OUTSIDE_GEOFENCE`
      );

      const updatedAtt = await executeAutoCheckout({
        attendanceId: attendance._id,
        userId,
        location: geofenceResult,
        deviceType,
        breachTime,
        reason: isImmediate ? "immediate_outside_geofence" : "10_second_geofence_breach",
      });

      const autoCheckedOut = Boolean(
        updatedAtt?.checkOutTime &&
        updatedAtt.isAutoCheckout &&
        updatedAtt.checkoutType === "OUTSIDE_GEOFENCE"
      );

      return res.status(200).json({
        success: true,
        isInside: false,
        distance: geofenceResult.distance,
        allowedRadius: geofenceRadiusMeters,
        isCheckedIn: true,
        isCheckedOut: autoCheckedOut,
        isOnBreak: false,
        autoCheckedOut,
        autoCheckoutSuppressed: !autoCheckedOut,
        autoCheckoutEligible: !autoCheckedOut,
        autoLogout: false,
        shouldLogout: false,
        elapsedSeconds: Math.max(elapsedSeconds, delaySeconds),
        triggeredByDevice: deviceType,
        message: autoCheckedOut
          ? `Auto-checkout triggered: Device is outside the ${geofenceRadiusMeters}m office radius (${geofenceResult.distance}m away) for ${delaySeconds} seconds while checked-in and not on break.`
          : "Automatic checkout was not completed; send another location update for a server-side eligibility check.",
        data: formatAttendanceDocument(updatedAtt || attendance),
      });
    }

    // Otherwise, 10 seconds haven't elapsed yet (< 10 seconds)
    const remainingMs = Math.max(10, Math.round((delaySeconds - elapsedSeconds) * 1000));
    const remainingSeconds = Math.max(1, Math.ceil(remainingMs / 1000));

    // Start background timer if not already running
    if (!existingPending) {
      schedulePendingGeofenceCheckout({
        attendanceId: attendance._id,
        userId,
        location: {
          latitude: geofenceResult.latitude,
          longitude: geofenceResult.longitude,
          accuracy: geofenceResult.accuracy,
          distanceFromOffice: geofenceResult.distance,
        },
        deviceType,
        breachTime,
        delaySeconds,
      });
    }

    return res.status(200).json({
      success: true,
      isInside: false,
      distance: geofenceResult.distance,
      allowedRadius: geofenceRadiusMeters,
      isCheckedIn: true,
      isCheckedOut: false,
      isOnBreak: false,
      autoCheckedOut: false,
      autoCheckoutPending: true,
      autoCheckoutDelaySeconds: delaySeconds,
      elapsedSeconds,
      remainingSeconds,
      outsideGeofenceAt: breachTime,
      triggeredByDevice: deviceType,
      message: `Device is outside the ${geofenceRadiusMeters}m office radius (${geofenceResult.distance}m away). Automatic check-out will occur in ${remainingSeconds} second(s) if device does not return inside the radius.`,
      data: formatAttendanceDocument(attendance),
    });
  } catch (err) {
    console.error("Check Location Geofence Error:", err);
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

exports.syncGeofenceCheckout = async (req, res) => {
  try {
    const payload = { ...req.query, ...req.body };
    const { userId, hasMismatch } = resolveAttendanceUserId(req);
    if (hasMismatch) {
      return res.status(403).json({
        success: false,
        message: "You can only sync your own attendance checkout.",
      });
    }

    if (isWebAttendanceRequest(req)) {
      return res.status(200).json({
        success: false,
        code: "GEOFENCE_MOBILE_ONLY",
        message: "Geofence auto-checkout sync is only available for mobile attendance.",
      });
    }

    const attendanceId = payload.attendanceId;
    const attendanceSessionId = payload.attendanceSessionId;
    if (!attendanceId && !attendanceSessionId) {
      return res.status(400).json({
        success: false,
        synced: false,
        code: "ATTENDANCE_ID_REQUIRED",
        reasonCode: "REVIEW_REQUIRED",
        message: "The original attendance session identifier is required.",
      });
    }

    let attendance = null;
    if (attendanceId) {
      if (!mongoose.Types.ObjectId.isValid(attendanceId)) {
        return res.status(400).json({
          success: false,
          synced: false,
          code: "INVALID_ATTENDANCE_ID",
          message: "A valid attendance identifier is required.",
        });
      }
      attendance = await Attendance.findById(attendanceId);
    } else if (mongoose.Types.ObjectId.isValid(attendanceSessionId)) {
      attendance = await Attendance.findById(attendanceSessionId);
    } else {
      attendance = await Attendance.findOne({
        userId,
        sessionId: String(attendanceSessionId),
      });
    }

    if (!attendance) {
      return res.status(404).json({
        success: false,
        synced: false,
        code: "ATTENDANCE_NOT_FOUND",
        reasonCode: "REVIEW_REQUIRED",
        message: "The original attendance session was not found.",
      });
    }
    if (String(attendance.userId) !== String(userId)) {
      return res.status(403).json({
        success: false,
        synced: false,
        code: "ATTENDANCE_OWNER_MISMATCH",
        reasonCode: "SESSION_MISMATCH",
        message: "You can only sync your own attendance.",
      });
    }
    if (isApprovedAdministrativeAdjustment(attendance)) {
      return res.status(409).json({
        success: false,
        synced: false,
        autoCheckedOut: false,
        code: "APPROVED_ADJUSTMENT_PROTECTED",
        reasonCode: "ADMINISTRATIVE_ADJUSTMENT",
        retryable: false,
        data: formatAttendanceDocument(attendance),
      });
    }
    if (
      attendanceSessionId &&
      String(attendanceSessionId) !== String(attendance.sessionId) &&
      String(attendanceSessionId) !== String(attendance._id)
    ) {
      return res.status(409).json({
        success: false,
        synced: false,
        autoCheckedOut: false,
        isCheckedOut: Boolean(attendance.checkOutTime),
        reasonCode: "SESSION_MISMATCH",
        retryable: false,
        checkOutTime: attendance.checkOutTime || null,
        data: formatAttendanceDocument(attendance),
      });
    }

    const readings = Array.isArray(payload.readings) ? payload.readings : null;
    const proposedCheckoutAt = getLocationCapturedAt({
      capturedAt:
        payload.proposedCheckoutAt ||
        payload.checkoutTime ||
        payload.thirdReading?.capturedAt,
    });
    if (
      !readings ||
      readings.length !== GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD ||
      !proposedCheckoutAt ||
      ![0, 1, 2].every(
        (index) =>
          readings[index] &&
          typeof readings[index] === "object" &&
          !Array.isArray(readings[index])
      )
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_OFFLINE_GEOFENCE_EVIDENCE",
        message: "Exactly three original GPS readings and the third reading timestamp are required.",
      });
    }

    const validReadings = readings
      .map((reading) => {
        const rawLatitude =
          reading.latitude ?? reading.lat ?? reading.location?.latitude;
        const rawLongitude =
          reading.longitude ?? reading.lng ?? reading.location?.longitude;
        const rawAccuracy = reading.accuracy ?? reading.location?.accuracy;
        const isNumericValue = (value) =>
          (typeof value === "number" || typeof value === "string") &&
          String(value).trim() !== "";
        const latitude = isNumericValue(rawLatitude)
          ? Number(rawLatitude)
          : NaN;
        const longitude = isNumericValue(rawLongitude)
          ? Number(rawLongitude)
          : NaN;
        const accuracy = isNumericValue(rawAccuracy)
          ? Number(rawAccuracy)
          : NaN;
        const capturedAt = getLocationCapturedAt(reading);
        if (
          !Number.isFinite(latitude) ||
          !Number.isFinite(longitude) ||
          latitude < -90 ||
          latitude > 90 ||
          longitude < -180 ||
          longitude > 180 ||
          !Number.isFinite(accuracy) ||
          accuracy <= 0 ||
          accuracy > GEOFENCE_MAX_GPS_ACCURACY_METERS ||
          !capturedAt ||
          capturedAt.getTime() > Date.now() ||
          (reading.attendanceId &&
            String(reading.attendanceId) !== String(attendance._id)) ||
          (reading.attendanceSessionId &&
            String(reading.attendanceSessionId) !== String(attendance.sessionId) &&
            String(reading.attendanceSessionId) !== String(attendance._id))
        ) {
          return null;
        }
        const distance = calculateDistanceMeters(
          latitude,
          longitude,
          OFFICE_LOCATION.latitude,
          OFFICE_LOCATION.longitude
        );
        return distance - accuracy > AUTO_CHECKOUT_RADIUS_METERS
          ? { capturedAt, latitude, longitude, accuracy, distance }
          : null;
      });

    if (validReadings.some((reading) => !reading)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_OFFLINE_GEOFENCE_EVIDENCE",
        message: "All three offline readings must be accurate, distinct, valid outside GPS readings.",
      });
    }

    const timestamps = validReadings.map((reading) => reading.capturedAt.getTime());
    const minimumGapMs = OUTSIDE_LOCATION_INTERVAL_SECONDS * 800;
    const maximumGapMs = MAX_OUTSIDE_UPDATE_GAP_SECONDS * 1000;
    const readingGaps = [
      timestamps[1] - timestamps[0],
      timestamps[2] - timestamps[1],
    ];
    const correctlyOrdered = readingGaps.every(
      (gap) => gap >= minimumGapMs && gap <= maximumGapMs
    );
    const third = validReadings[2];
    const now = new Date();
    const checkInTime = attendance.approvedCheckInTime || attendance.checkInTime;
    if (
      !correctlyOrdered ||
      proposedCheckoutAt.getTime() !== third.capturedAt.getTime() ||
      proposedCheckoutAt.getTime() > now.getTime() ||
      timestamps.some((timestamp) => timestamp < new Date(checkInTime).getTime())
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_OFFLINE_GEOFENCE_ORDER",
        message: "Readings must be ordered, occur after check-in, and use valid sampling intervals.",
      });
    }

    const rawEventId = payload.eventId ?? payload.offlineEventId;
    if (
      rawEventId !== undefined &&
      (typeof rawEventId !== "string" ||
        !rawEventId.trim() ||
        rawEventId.trim().length > 128)
    ) {
      return res.status(400).json({
        success: false,
        synced: false,
        code: "INVALID_EVENT_ID",
        message: "The offline event ID must be a non-empty string of at most 128 characters.",
      });
    }
    const eventId = rawEventId ? rawEventId.trim() : null;
    const evidenceHash = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          attendanceId: String(attendance._id),
          userId: String(userId),
          proposedCheckoutAt: proposedCheckoutAt.getTime(),
          readings: validReadings.map((reading) => [
            reading.latitude,
            reading.longitude,
            reading.accuracy,
            reading.capturedAt.getTime(),
          ]),
        })
      )
      .digest("hex");
    const storedEventId = attendance.geofence?.offlineEventId || null;
    const storedEvidenceHash = attendance.geofence?.offlineEvidenceHash || null;
    if (
      (storedEventId && eventId && storedEventId !== eventId) ||
      (storedEvidenceHash && storedEvidenceHash !== evidenceHash)
    ) {
      return res.status(409).json({
        success: false,
        synced: false,
        autoCheckedOut: false,
        isCheckedOut: Boolean(attendance.checkOutTime),
        reasonCode: "DUPLICATE_EVENT",
        retryable: false,
        checkOutTime: attendance.checkOutTime || null,
      });
    }

    if (attendance.checkOutTime) {
      const isMatchingCompletedCheckout =
        attendance.checkoutType === "OUTSIDE_GEOFENCE" &&
        new Date(attendance.checkOutTime).getTime() === proposedCheckoutAt.getTime();
      if (!isMatchingCompletedCheckout) {
        return res.status(409).json({
          success: false,
          synced: false,
          autoCheckedOut: false,
          isCheckedOut: true,
          reasonCode: "ATTENDANCE_STATE_CONFLICT",
          retryable: false,
          checkOutTime: attendance.checkOutTime,
          data: formatAttendanceDocument(attendance),
        });
      }
      return res.status(200).json({
        success: true,
        synced: true,
        duplicate: true,
        isCheckedIn: false,
        isCheckedOut: true,
        autoCheckedOut: true,
        autoCheckoutPending: false,
        verificationStatus: "VERIFIED",
        locationStatus: "CHECKED_OUT",
        checkoutType: attendance.checkoutType,
        checkOutTime: attendance.checkOutTime,
        serverVerified: true,
        retryable: false,
        data: formatAttendanceDocument(attendance),
      });
    }

    const companyOwner = await User.findById(userId).select("companyId").lean();
    if (!companyOwner || !companyOwner.companyId) {
      return res.status(409).json({
        success: false,
        synced: false,
        reasonCode: "SESSION_MISMATCH",
        retryable: false,
      });
    }

    const firstCapture = validReadings[0].capturedAt;
    const lastCapture = third.capturedAt;
    const breakConflict = getHistoricalBreakConflict(
      attendance,
      firstCapture,
      lastCapture,
      { includeEnd: true }
    );
    if (breakConflict) {
      return res.status(200).json({
        success: false,
        synced: false,
        autoCheckedOut: false,
        isCheckedOut: false,
        autoCheckoutSuppressed: !breakConflict.reviewRequired,
        verificationStatus: breakConflict.reviewRequired ? "REVIEW_REQUIRED" : "SUPPRESSED",
        reasonCode: breakConflict.reviewRequired
          ? "HISTORICAL_BREAK_DATA_AMBIGUOUS"
          : "ACTIVE_BREAK_AT_EVENT_TIME",
        retryable: false,
        checkOutTime: null,
      });
    }

    const [historicalPermission, intervalPermission] = await Promise.all([
      Promise.all(
        validReadings.map((reading) =>
          getOutsidePermissionAtTime({
            userId,
            companyId: companyOwner.companyId,
            attendanceId: attendance._id,
            attendanceSessionId: attendance.sessionId,
            eventTime: reading.capturedAt,
          })
        )
      ),
      getOutsidePermissionDuringInterval({
        userId,
        companyId: companyOwner.companyId,
        attendanceId: attendance._id,
        attendanceSessionId: attendance.sessionId,
        startAt: firstCapture,
        endAt: lastCapture,
      }),
    ]);
    if (historicalPermission.some(Boolean) || intervalPermission) {
      return res.status(200).json({
        success: false,
        synced: false,
        autoCheckedOut: false,
        isCheckedOut: false,
        autoCheckoutSuppressed: true,
        verificationStatus: "SUPPRESSED",
        reasonCode: "ACTIVE_PERMISSION_AT_EVENT_TIME",
        retryable: false,
        checkOutTime: null,
      });
    }

    const lastKnownLocationAt = attendance.geofence?.lastLocationAt
      ? new Date(attendance.geofence.lastLocationAt)
      : null;
    if (
      lastKnownLocationAt &&
      lastKnownLocationAt > lastCapture &&
      attendance.geofence?.status !== "VERIFYING"
    ) {
      return res.status(409).json({
        success: false,
        synced: false,
        autoCheckoutPending: true,
        reasonCode: "NEWER_LOCATION_EVIDENCE",
        retryable: false,
        checkOutTime: null,
      });
    }

    const verificationId =
      payload.verificationId || new mongoose.Types.ObjectId().toString();
    const verificationFilter = {
      _id: attendance._id,
      userId,
      checkOutTime: null,
      approvalStatus: "approved",
      $or: [
        { "geofence.lastLocationAt": { $lte: lastCapture } },
        { "geofence.lastLocationAt": null },
        { "geofence.lastLocationAt": { $exists: false } },
        { "geofence.status": "VERIFYING" },
      ],
      $and: [],
    };
    const eventConditions = [
      {
        $or: [
          { "geofence.offlineEvidenceHash": { $exists: false } },
          { "geofence.offlineEvidenceHash": null },
          { "geofence.offlineEvidenceHash": evidenceHash },
        ],
      },
    ];
    if (attendance.geofence?.status === "VERIFYING") {
      eventConditions.push({
        "geofence.status": "VERIFYING",
        "geofence.verificationId": attendance.geofence.verificationId,
        "geofence.consecutiveOutsideCount": {
          $gte: GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
        },
        "geofence.lastLocationAt": lastCapture,
      });
    } else {
      eventConditions.push({
        "geofence.status": { $ne: "VERIFYING" },
      });
    }
    if (eventId) {
      eventConditions.push({
        $or: [
          { "geofence.offlineEventId": { $exists: false } },
          { "geofence.offlineEventId": null },
          { "geofence.offlineEventId": eventId },
        ],
      });
    } else if (storedEventId) {
      eventConditions.push({
        "geofence.offlineEventId": storedEventId,
      });
    }
    verificationFilter.$and.push(...eventConditions);
    const verificationUpdate = {
      "geofence.status": "VERIFYING",
      "geofence.consecutiveOutsideCount": GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
      "geofence.verificationId": verificationId,
      "geofence.outsideSince": firstCapture,
      "geofence.checkoutDeadline": null,
      "geofence.lastLatitude": third.latitude,
      "geofence.lastLongitude": third.longitude,
      "geofence.lastAccuracy": third.accuracy,
      "geofence.lastDistance": third.distance,
      "geofence.lastLocationAt": lastCapture,
      "geofence.lastLocationReceivedAt": now,
      "geofence.lastOutsideAt": lastCapture,
      "geofence.autoCheckoutStatus": "VERIFYING",
      "geofence.autoCheckoutReason": null,
      "geofence.offlineEvidenceHash": evidenceHash,
      "geofence.offlineReadings": validReadings.map((reading) => ({
        capturedAt: reading.capturedAt,
        latitude: reading.latitude,
        longitude: reading.longitude,
        accuracy: reading.accuracy,
        distance: reading.distance,
      })),
      outsideGeofenceAt: firstCapture,
      outsideGeofenceCountdown: 0,
      outsideGeofenceReadingCount: GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
    };
    if (eventId) {
      verificationUpdate["geofence.offlineEventId"] = eventId;
    }
    const verifiedAttendance = await Attendance.findOneAndUpdate(
      verificationFilter,
      { $set: verificationUpdate },
      { new: true, runValidators: true }
    );
    if (!verifiedAttendance) {
      return res.status(409).json({
        success: false,
        synced: false,
        autoCheckoutPending: true,
        reasonCode: "ATTENDANCE_BUSY",
        retryable: true,
        retryAfterSeconds: 5,
        checkOutTime: null,
      });
    }

    const updated = await executeAutoCheckout({
      attendanceId: verifiedAttendance._id,
      userId,
      location: {
        latitude: third.latitude,
        longitude: third.longitude,
        accuracy: third.accuracy,
        distance: third.distance,
      },
      deviceType: payload.deviceType || payload.device || "mobile",
      breachTime: firstCapture,
      reason: "offline_verified_continuous_outside",
      verificationId,
      checkoutTimeOverride: proposedCheckoutAt,
    });

    const persistedAttendance = await Attendance.findById(verifiedAttendance._id);
    const checkoutCompleted = Boolean(
      persistedAttendance &&
      String(persistedAttendance._id) === String(verifiedAttendance._id) &&
      String(persistedAttendance.userId) === String(userId) &&
      persistedAttendance.checkOutTime &&
      new Date(persistedAttendance.checkOutTime).getTime() === proposedCheckoutAt.getTime() &&
      persistedAttendance.checkoutType === "OUTSIDE_GEOFENCE" &&
      persistedAttendance.isAutoCheckout === true
    );
    if (!checkoutCompleted) {
      return res.status(200).json({
        success: false,
        synced: false,
        isCheckedIn: Boolean(persistedAttendance && !persistedAttendance.checkOutTime),
        isCheckedOut: Boolean(persistedAttendance?.checkOutTime),
        autoCheckedOut: false,
        autoCheckoutPending: Boolean(persistedAttendance && !persistedAttendance.checkOutTime),
        verificationStatus: persistedAttendance?.geofence?.autoCheckoutStatus || "PENDING",
        reasonCode: persistedAttendance?.checkOutTime
          ? "ATTENDANCE_STATE_CONFLICT"
          : "CHECKOUT_NOT_CONFIRMED",
        retryable: Boolean(persistedAttendance && !persistedAttendance.checkOutTime),
        checkOutTime: persistedAttendance?.checkOutTime || null,
        data: formatAttendanceDocument(persistedAttendance || updated),
      });
    }

    return res.status(200).json({
      success: true,
      synced: true,
      isCheckedIn: false,
      isCheckedOut: true,
      autoCheckedOut: true,
      autoCheckoutPending: false,
      verificationStatus: "VERIFIED",
      locationStatus: "CHECKED_OUT",
      checkoutType: persistedAttendance.checkoutType,
      checkOutTime: persistedAttendance.checkOutTime,
      serverVerified: true,
      retryable: false,
      data: formatAttendanceDocument(persistedAttendance),
    });
  } catch (error) {
    console.error("Sync Geofence Checkout Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.checkLocationGeofence = async (req, res) => {
  let verificationLock = null;
  try {
    const payload = { ...req.query, ...req.body };
    const { userId, hasMismatch } = resolveAttendanceUserId(req);
    if (hasMismatch) {
      return res.status(403).json({
        success: false,
        message: "You can only update your own attendance location.",
      });
    }
    if (!userId) {
      return res.status(400).json({ success: false, message: "userId is required" });
    }
    if (isWebAttendanceRequest(req)) {
      return res.status(200).json({
        success: true,
        geofenceEnabled: false,
        message: "Geofencing is not enabled for web attendance.",
      });
    }

    const latitude =
      payload.latitude ??
      payload.lat ??
      payload.location?.latitude ??
      payload.location?.lat ??
      payload.coords?.latitude ??
      payload.position?.coords?.latitude ??
      payload.currentLocation?.latitude ??
      payload.gps?.latitude;
    const longitude =
      payload.longitude ??
      payload.lng ??
      payload.long ??
      payload.location?.longitude ??
      payload.location?.lng ??
      payload.coords?.longitude ??
      payload.position?.coords?.longitude ??
      payload.currentLocation?.longitude ??
      payload.gps?.longitude;
    const accuracy = Number(
      payload.accuracy ??
        payload.location?.accuracy ??
        payload.coords?.accuracy ??
        payload.position?.coords?.accuracy
    );
    const capturedAt = getLocationCapturedAt(payload);
    const now = new Date();
    const hasCoordinates =
      latitude !== undefined &&
      longitude !== undefined &&
      String(latitude).trim() !== "" &&
      String(longitude).trim() !== "" &&
      Number.isFinite(Number(latitude)) &&
      Number.isFinite(Number(longitude)) &&
      Number(latitude) >= -90 &&
      Number(latitude) <= 90 &&
      Number(longitude) >= -180 &&
      Number(longitude) <= 180;
    const isFresh =
      capturedAt &&
      now.getTime() - capturedAt.getTime() >= 0 &&
      now.getTime() - capturedAt.getTime() <= MAX_LOCATION_AGE_SECONDS * 1000;
    const hasValidAccuracy =
      Number.isFinite(accuracy) &&
      accuracy > 0 &&
      accuracy <= GEOFENCE_MAX_GPS_ACCURACY_METERS;
    const locationResult =
      hasCoordinates && hasValidAccuracy
        ? validateAttendanceGeofence(
            { latitude, longitude, accuracy },
            AUTO_CHECKOUT_RADIUS_METERS
          )
        : null;

    let attendance = await Attendance.findOne({
      userId,
      date: getToday(),
      checkInTime: { $ne: null },
      checkOutTime: null,
    });
    if (!attendance) {
      attendance = await Attendance.findOne({
        userId,
        checkInTime: { $ne: null },
        checkOutTime: null,
      }).sort({ date: -1, createdAt: -1 });
    }
    if (!attendance) {
      const alreadyCheckedOut = await Attendance.findOne({
        userId,
        checkOutTime: { $ne: null },
      }).sort({ date: -1, createdAt: -1 });
      return res.status(200).json({
        success: true,
        isCheckedIn: false,
        isCheckedOut: Boolean(alreadyCheckedOut),
        autoCheckedOut: Boolean(alreadyCheckedOut?.isAutoCheckout),
        message: alreadyCheckedOut
          ? "User is already checked out."
          : "No active check-in record found.",
      });
    }

    verificationLock = await acquireAttendancePermissionLock(attendance._id);
    if (!verificationLock) {
      return res.status(409).json({
        success: false,
        errorCode: "ATTENDANCE_CLOSED_OR_BUSY",
        message: "The attendance session is closed or being updated.",
        retryable: true,
        retryAfterMs: 5000,
      });
    }
    attendance = verificationLock.attendance;
    const geofenceRadius = await getOfficeRadiusForUser(userId);

    try {
    if (attendance.checkOutTime) {
      return res.status(200).json({
        success: true,
        isCheckedIn: true,
        isCheckedOut: true,
        autoCheckedOut: Boolean(attendance.isAutoCheckout),
        data: formatAttendanceDocument(attendance),
      });
    }

    attendance.geofence = attendance.geofence || {};
    const previousGeofenceState = {
      status: attendance.geofence.status,
      lastLocationAt: attendance.geofence.lastLocationAt
        ? new Date(attendance.geofence.lastLocationAt)
        : null,
      consecutiveOutsideCount: Number(
        attendance.geofence.consecutiveOutsideCount || 0
      ),
    };
    const readingId =
      payload.readingId ||
      payload.locationReadingId ||
      payload.location?.readingId ||
      payload.coords?.readingId ||
      payload.position?.coords?.readingId;
    if (readingId && attendance.geofence.offlineEventId === String(readingId)) {
      return res.status(200).json({
        success: true,
        isCheckedIn: true,
        isCheckedOut: Boolean(attendance.checkOutTime),
        autoCheckoutPending: !attendance.checkOutTime,
        consecutiveOutsideReadings:
          previousGeofenceState.consecutiveOutsideCount,
        locationStatus: previousGeofenceState.status,
        retryable: false,
        message: "Duplicate location reading ignored.",
      });
    }
    attendance.geofence.lastLocationReceivedAt = now;
    if (
      capturedAt &&
      previousGeofenceState.lastLocationAt &&
      capturedAt.getTime() <= previousGeofenceState.lastLocationAt.getTime()
    ) {
      return res.status(200).json({
        success: true,
        isInside: false,
        isCheckedIn: true,
        isCheckedOut: false,
        autoCheckedOut: false,
        autoCheckoutPending: true,
        consecutiveOutsideReadings:
          previousGeofenceState.consecutiveOutsideCount,
        requiredConsecutiveOutsideReadings:
          GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
        locationStatus: previousGeofenceState.status,
        message: "Duplicate or out-of-order location reading ignored.",
      });
    }

    let currentSession = null;
    const Session = require("../models/Session");
    currentSession = await Session.findOne({
      userId,
      status: { $in: ["active", "break", "break-start", "break_start", "on_break"] },
    }).sort({ createdAt: -1 });
    const isOnBreak =
      Boolean(attendance.breaks?.some((item) => !item.endTime)) ||
      isBreakStartActive(attendance, currentSession);

    const unavailableReason = !hasCoordinates
      ? "Valid GPS coordinates are required."
      : !hasValidAccuracy
      ? "GPS accuracy is missing or exceeds the allowed limit."
      : !capturedAt
      ? "A location capture timestamp is required."
      : !isFresh
      ? "Location is stale; a fresh reading is required."
      : locationResult?.distance === null
      ? locationResult.error || "Location could not be verified."
      : null;

    if (isOnBreak) {
      clearGeofenceVerification(attendance, "LOCATION_UNAVAILABLE");
      attendance.geofence.autoCheckoutReason = "ACTIVE_BREAK";
      await attendance.save();
      console.log(`[AUTO_CHECKOUT] Verification held: ACTIVE_BREAK attendance=${attendance._id}`);
      return res.status(200).json({
        success: true,
        isInside: false,
        isCheckedIn: true,
        isCheckedOut: false,
        isOnBreak: true,
        autoCheckedOut: false,
        autoLogout: false,
        shouldLogout: false,
        locationStatus: "LOCATION_UNAVAILABLE",
        message: "Auto-checkout is held while an active break is in progress.",
        data: formatAttendanceDocument(attendance),
      });
    }

    const permissionOwner = await User.findById(userId).select("companyId").lean();
    const activePermission = await getActiveOutsidePermission({
      userId,
      companyId: permissionOwner?.companyId,
      attendanceId: attendance._id,
    });
    if (activePermission) {
      clearGeofenceVerification(attendance);
      attendance.geofence.autoCheckoutStatus = "SUPPRESSED";
      attendance.geofence.autoCheckoutReason = "ACTIVE_PERMISSION";
      await attendance.save();
      return res.status(200).json({
        success: true,
        isInside: false,
        isCheckedIn: true,
        isCheckedOut: false,
        autoCheckedOut: false,
        autoCheckoutPending: false,
        autoCheckoutSuppressed: true,
        locationStatus: "INSIDE",
        message:
          "Geofence auto-checkout is suppressed by an active approved permission.",
        data: formatAttendanceDocument(attendance),
      });
    }

    if (unavailableReason) {
      const unavailableCode = !hasCoordinates
        ? "LOCATION_UPDATE_MISSING"
        : !hasValidAccuracy
        ? "GPS_ACCURACY_LOW"
        : capturedAt && now.getTime() < capturedAt.getTime()
        ? "LOCATION_TIMESTAMP_FUTURE"
        : "LOCATION_STALE";
      pauseGeofenceVerification(attendance, unavailableCode);
      await attendance.save();
      console.warn(
        `[AUTO_CHECKOUT] Verification pending: ${unavailableCode} attendance=${attendance._id}`
      );
      return res.status(200).json({
        success: true,
        isCheckedIn: true,
        isCheckedOut: false,
        autoCheckedOut: false,
        autoLogout: false,
        shouldLogout: false,
        autoCheckoutPending: true,
        verificationRequired: true,
        locationStatus: "LOCATION_UNAVAILABLE",
        reasonCode: unavailableCode,
        message: unavailableReason,
        data: formatAttendanceDocument(attendance),
      });
    }

    const measuredDistance = calculateDistanceMeters(
      Number(latitude),
      Number(longitude),
      OFFICE_LOCATION.latitude,
      OFFICE_LOCATION.longitude
    );
    const confirmedInside =
      measuredDistance + accuracy <= geofenceRadius;
    const confirmedOutside =
      measuredDistance - accuracy > geofenceRadius;
    if (confirmedInside) {
      clearGeofenceVerification(attendance, "INSIDE");
      if (readingId) attendance.geofence.offlineEventId = String(readingId);
      attendance.geofence.lastLatitude = Number(latitude);
      attendance.geofence.lastLongitude = Number(longitude);
      attendance.geofence.lastAccuracy = accuracy;
      attendance.geofence.lastDistance = measuredDistance;
      attendance.geofence.lastLocationAt = capturedAt;
      attendance.geofence.lastInsideAt = capturedAt;
      attendance.geofence.lastLocationReceivedAt = now;
      await attendance.save();
      console.log(`[GEOFENCE] Inside Detected: attendance=${attendance._id}`);
      return res.status(200).json({
        success: true,
        isInside: true,
        isCheckedIn: true,
        isCheckedOut: false,
        isOnBreak: false,
        autoCheckedOut: false,
        autoLogout: false,
        shouldLogout: false,
        autoCheckoutPending: false,
        timerCancelled: true,
        locationStatus: "INSIDE",
        distance: measuredDistance,
        accuracy,
        allowedRadius: geofenceRadius,
        data: formatAttendanceDocument(attendance),
      });
    }

    if (!confirmedOutside) {
      pauseGeofenceVerification(attendance, "FINAL_VERIFICATION_PENDING");
      await attendance.save();
      console.warn(
        `[AUTO_CHECKOUT] Verification pending: FINAL_VERIFICATION_PENDING attendance=${attendance._id}`
      );
      return res.status(200).json({
        success: true,
        isInside: false,
        isCheckedIn: true,
        isCheckedOut: false,
        autoCheckedOut: false,
        autoLogout: false,
        shouldLogout: false,
        autoCheckoutPending: true,
        verificationRequired: true,
        locationStatus: "LOCATION_UNAVAILABLE",
        reasonCode: "FINAL_VERIFICATION_PENDING",
        distance: measuredDistance,
        accuracy,
        allowedRadius: geofenceRadius,
        message: "Location is uncertain near the office boundary. Recheck GPS location.",
        data: formatAttendanceDocument(attendance),
      });
    }

    const geofence = attendance.geofence;
    const previousOutsideCount =
      previousGeofenceState.consecutiveOutsideCount;
    const wasVerifying =
      ["OUTSIDE_PENDING", "VERIFYING", "LOCATION_UNAVAILABLE"].includes(
        previousGeofenceState.status
      ) &&
      (
        previousGeofenceState.consecutiveOutsideCount > 0 ||
        attendance.geofence.outsideSince ||
        attendance.geofence.checkoutDeadline
      );
    const gapMs = previousGeofenceState.lastLocationAt
      ? capturedAt.getTime() - previousGeofenceState.lastLocationAt.getTime()
      : Infinity;
    if (
      wasVerifying &&
      gapMs < OUTSIDE_LOCATION_INTERVAL_SECONDS * 800
    ) {
      return res.status(200).json({
        success: true,
        isInside: false,
        isCheckedIn: true,
        isCheckedOut: false,
        autoCheckedOut: false,
        autoCheckoutPending: true,
        consecutiveOutsideReadings: previousOutsideCount,
        requiredConsecutiveOutsideReadings: GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
        locationStatus: previousGeofenceState.status,
        message: "Location update arrived too soon and was not counted.",
      });
    }

    if (
      wasVerifying &&
      previousOutsideCount >= GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD &&
      previousGeofenceState.lastLocationAt &&
      gapMs <= MAX_OUTSIDE_UPDATE_GAP_SECONDS * 1000
    ) {
      await releaseAttendancePermissionLock(
        attendance._id,
        verificationLock.token
      );
      verificationLock = null;
      const verifiedCheckoutTime = previousGeofenceState.lastLocationAt;
      const updatedAttendance = await executeAutoCheckout({
        attendanceId: attendance._id,
        userId,
        location: {
          latitude: geofence.lastLatitude,
          longitude: geofence.lastLongitude,
          accuracy: geofence.lastAccuracy,
          distance: geofence.lastDistance,
        },
        deviceType: payload.deviceType || payload.device || "mobile",
        breachTime: geofence.outsideSince,
        reason: "recovered_verified_outside",
        verificationId: geofence.verificationId,
        checkoutTimeOverride: verifiedCheckoutTime,
      });
      const autoCheckedOut = Boolean(
        updatedAttendance?.checkOutTime &&
          updatedAttendance.checkoutType === "OUTSIDE_GEOFENCE" &&
          new Date(updatedAttendance.checkOutTime).getTime() ===
            verifiedCheckoutTime.getTime()
      );
      return res.status(200).json({
        success: true,
        isInside: false,
        isCheckedIn: !autoCheckedOut,
        isCheckedOut: autoCheckedOut,
        autoCheckedOut,
        reasonCode: autoCheckedOut
          ? "OUTSIDE_GEOFENCE"
          : "FINAL_VERIFICATION_PENDING",
        autoLogout: false,
        shouldLogout: false,
        autoCheckoutPending: !autoCheckedOut,
        locationStatus: autoCheckedOut ? "CHECKED_OUT" : geofence.status,
        distance: measuredDistance,
        accuracy,
        allowedRadius: AUTO_CHECKOUT_RADIUS_METERS,
        checkOutTime: autoCheckedOut
          ? updatedAttendance.checkOutTime
          : null,
        data: formatAttendanceDocument(updatedAttendance || attendance),
      });
    }

    const continueVerification =
      wasVerifying && gapMs <= MAX_OUTSIDE_UPDATE_GAP_SECONDS * 1000;
    if (!continueVerification) {
      geofence.outsideSince = now;
      geofence.checkoutDeadline = null;
      geofence.consecutiveOutsideCount = 1;
      geofence.verificationId = new mongoose.Types.ObjectId().toString();
    } else {
      geofence.consecutiveOutsideCount = previousOutsideCount + 1;
    }
    geofence.lastLatitude = Number(latitude);
    geofence.lastLongitude = Number(longitude);
    geofence.lastAccuracy = accuracy;
    geofence.lastDistance = measuredDistance;
    geofence.lastLocationAt = capturedAt;
    geofence.lastLocationReceivedAt = now;
    geofence.lastOutsideAt = capturedAt;
    if (readingId) geofence.offlineEventId = String(readingId);
    geofence.lastDistance = measuredDistance;
    geofence.lastAccuracy = accuracy;
    geofence.status =
      geofence.consecutiveOutsideCount >= GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD
        ? "VERIFYING"
        : "OUTSIDE_PENDING";
    geofence.autoCheckoutStatus =
      geofence.status === "VERIFYING" ? "VERIFYING" : "PENDING";
    geofence.autoCheckoutReason = null;
    attendance.outsideGeofenceAt = geofence.outsideSince;
    attendance.outsideGeofenceCountdown = 0;
    attendance.outsideGeofenceReadingCount = geofence.consecutiveOutsideCount;
    await attendance.save();
    console.log(`[LOCATION] Distance: ${Math.round(measuredDistance)}m`);
    console.log(`[LOCATION] Accuracy: ${Math.round(accuracy)}m`);
    console.log(`[GEOFENCE] Outside Detected: attendance=${attendance._id}`);
    console.log(
      `[GEOFENCE] Confirmation: ${geofence.consecutiveOutsideCount}/${GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD}`
    );
    if (geofence.consecutiveOutsideCount === 1) {
      console.log(
        `[GEOFENCE] Verification Started: attendance=${attendance._id}`
      );
    }

    if (
      geofence.consecutiveOutsideCount >= GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD &&
      FINAL_LOCATION_VERIFICATION
    ) {
      console.log(`[AUTO_CHECKOUT] Third Reading Verified: attendance=${attendance._id}`);
      await releaseAttendancePermissionLock(
        attendance._id,
        verificationLock.token
      );
      verificationLock = null;
      const updatedAttendance = await executeAutoCheckout({
        attendanceId: attendance._id,
        userId,
        location: {
          latitude: geofence.lastLatitude,
          longitude: geofence.lastLongitude,
          accuracy: geofence.lastAccuracy,
          distance: geofence.lastDistance,
        },
        deviceType: payload.deviceType || payload.device || "mobile",
        breachTime: geofence.outsideSince,
        reason: "verified_continuous_outside",
        verificationId: geofence.verificationId,
        checkoutTimeOverride: capturedAt,
      });
      const autoCheckedOut = Boolean(
        updatedAttendance?.checkOutTime &&
          updatedAttendance.checkoutType === "OUTSIDE_GEOFENCE"
      );
      return res.status(200).json({
        success: true,
        isInside: false,
        isCheckedIn: !autoCheckedOut,
        isCheckedOut: autoCheckedOut,
        autoCheckedOut,
        reasonCode: autoCheckedOut ? "OUTSIDE_GEOFENCE" : "FINAL_VERIFICATION_PENDING",
        autoLogout: false,
        shouldLogout: false,
        autoCheckoutPending: !autoCheckedOut,
        locationStatus: autoCheckedOut ? "CHECKED_OUT" : geofence.status,
        distance: measuredDistance,
        accuracy,
        allowedRadius: AUTO_CHECKOUT_RADIUS_METERS,
        message: autoCheckedOut
          ? "Continuous outside location verified; automatic checkout completed."
          : "Location is outside, but checkout verification could not be completed. Send another fresh location.",
        data: formatAttendanceDocument(updatedAttendance || attendance),
      });
    }

    return res.status(200).json({
      success: true,
      isInside: false,
      isCheckedIn: true,
      isCheckedOut: false,
      isOnBreak: false,
      autoCheckedOut: false,
      autoLogout: false,
      shouldLogout: false,
      autoCheckoutPending: true,
      confirmationPending:
        geofence.consecutiveOutsideCount < GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
      consecutiveOutsideReadings: geofence.consecutiveOutsideCount,
      requiredConsecutiveOutsideReadings: GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
      autoCheckoutDelaySeconds: 0,
      remainingSeconds: 0,
      secondsRemaining: 0,
      reasonCode: geofence.status === "VERIFYING"
        ? "FINAL_VERIFICATION_PENDING"
        : "OUTSIDE_PENDING",
      locationStatus: geofence.status,
      verificationId: geofence.verificationId,
      distance: measuredDistance,
      accuracy,
      allowedRadius: AUTO_CHECKOUT_RADIUS_METERS,
      nextLocationUpdateSeconds: OUTSIDE_LOCATION_INTERVAL_SECONDS,
      message: `Outside location ${geofence.consecutiveOutsideCount}/${GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD} confirmed.`,
      data: formatAttendanceDocument(attendance),
    });
    } finally {
      if (verificationLock) {
        await releaseAttendancePermissionLock(
          attendance._id,
          verificationLock.token
        );
      }
    }
  } catch (error) {
    console.error("Check Location Geofence Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.executeAutoCheckout = executeAutoCheckout;
exports.clearPendingGeofenceTimer = clearPendingGeofenceTimer;
exports.clearAllGeofenceTimers = clearAllGeofenceTimers;
exports.pendingGeofenceCheckouts = pendingGeofenceCheckouts;
exports.isBreakStartActive = isBreakStartActive;

/**
 * Returns current office geofence configuration (coordinates, radius, timings)
 */
exports.getGeofenceConfig = async (req, res) => {
  try {
    if (isWebAttendanceRequest(req)) {
      return res.status(200).json({
        success: true,
        data: { geofenceEnabled: false },
        message: "Geofencing is not enabled for web attendance.",
      });
    }
    const userId = req.user?._id || req.user?.id;
    const radiusMeters = userId
      ? await getOfficeRadiusForUser(userId)
      : CHECK_IN_RADIUS_METERS;
    return res.status(200).json({
      success: true,
      data: {
        geofenceEnabled: true,
        name: OFFICE_LOCATION.name,
        latitude: OFFICE_LOCATION.latitude,
        longitude: OFFICE_LOCATION.longitude,
        radiusMeters,
        checkInRadiusMeters: radiusMeters,
        autoCheckoutRadiusMeters: AUTO_CHECKOUT_RADIUS_METERS,
        autoCheckoutDelaySeconds: GEOFENCE_AUTO_CHECKOUT_DELAY_SECONDS,
        fetchIntervalSeconds: LOCATION_FETCH_INTERVAL_SECONDS,
        outsideLocationIntervalSeconds: OUTSIDE_LOCATION_INTERVAL_SECONDS,
        minimumOutsideConfirmations: GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
        maxGpsAccuracyMeters: GEOFENCE_MAX_GPS_ACCURACY_METERS,
        maxLocationAgeSeconds: MAX_LOCATION_AGE_SECONDS,
        maxOutsideUpdateGapSeconds: MAX_OUTSIDE_UPDATE_GAP_SECONDS,
        finalLocationVerification: FINAL_LOCATION_VERIFICATION,
      },
      message: "Office geofence configuration fetched successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/**
 * Manually trigger daily attendance finalization (Admin / HR)
 */
exports.finalizeDailyAttendance = async (req, res) => {
  try {
    const { targetDate } = req.body || {};
    const result = await runDailyAttendanceFinalization({
      targetDate,
      executionType: "MANUAL",
      dryRun: false,
    });

    return res.status(200).json({
      success: true,
      message: result.skipped ? result.summary.reason : `Daily attendance finalization executed successfully for ${result.summary.date}`,
      data: result.summary,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/**
 * Preview daily attendance finalization without mutating database (Admin / HR)
 */
exports.previewDailyAttendanceFinalization = async (req, res) => {
  try {
    const targetDate = req.query?.date || req.body?.targetDate;
    const result = await runDailyAttendanceFinalization({
      targetDate,
      executionType: "PREVIEW",
      dryRun: true,
    });

    return res.status(200).json({
      success: true,
      message: `Preview generated successfully for ${result.summary.date}`,
      data: result.summary,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/**
 * Get Attendance Scheduler Execution Logs (Admin / HR)
 */
exports.getAttendanceSchedulerLogs = async (req, res) => {
  try {
    const { limit = 30, page = 1 } = req.query;
    const skip = (Number(page) - 1) * Number(limit);
    const AttendanceJobLog = require("../models/AttendanceJobLog");

    const [logs, total] = await Promise.all([
      AttendanceJobLog.find({})
        .sort({ date: -1, executedAt: -1 })
        .skip(skip)
        .limit(Number(limit)),
      AttendanceJobLog.countDocuments({}),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        logs,
        pagination: {
          total,
          page: Number(page),
          limit: Number(limit),
          totalPages: Math.ceil(total / Number(limit)),
        },
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getAttendanceSettings = async (req, res) => {
  try {
    const settings = await getActiveAttendanceRules(req.user);
    return res.status(200).json({
      success: true,
      data: settings,
      settings,
    });
  } catch (error) {
    console.error("GetAttendanceSettings Error:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.updateAttendanceSettings = async (req, res) => {
  try {
    const updatedBy = req.user?._id || req.user?.id || null;
    const settings = await saveAttendanceRules(req.body, updatedBy);
    return res.status(200).json({
      success: true,
      message: "Attendance timing rules updated successfully.",
      data: settings,
      settings,
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    if (statusCode === 500) {
      console.error("UpdateAttendanceSettings Error:", error);
    }
    return res.status(statusCode).json({
      success: false,
      message: error.message,
    });
  }
};
