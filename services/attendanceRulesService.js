const AttendanceSettings = require("../models/AttendanceSettings");
const Company = require("../models/Company");
const {
  normalizeAttendanceSettings,
  timeStringToMinutes,
  isValidAttendanceTime,
} = require("./attendanceCalculationService");
const {
  ATTENDANCE_TIME_ZONE,
} = require("./attendanceAutoApproval.service");

const formatRules = (source, ruleSource = "global") => {
  const settings = normalizeAttendanceSettings(source);
  return {
    ...settings,
    noCheckInAbsentTime: isValidAttendanceTime(source.noCheckInAbsentTime)
      ? source.noCheckInAbsentTime.trim()
      : settings.noCheckInAbsentTime,
    autoApproveMobileCheckIns: source.autoApproveMobileCheckIns !== false,
    autoApproveWebCheckIns: source.autoApproveWebCheckIns === true,
    mobileAutoApproveCutoffTime: settings.presentUntilTime,
    timeZone: ATTENDANCE_TIME_ZONE,
    isActive: source.isActive !== false,
    ruleSource,
    updatedAt: source.updatedAt || null,
  };
};

const getActiveAttendanceRules = async (context) => {
  const companyId =
    context?.companyId ||
    context?.company?._id ||
    (typeof context === "string" ? context : null);

  if (companyId) {
    const company = await Company.findById(companyId)
      .select("attendanceSettings.attendanceRules attendanceSettings.defaultAttendanceRules")
      .lean();
    const global = await AttendanceSettings.findOne({
      key: "global",
      isActive: true,
    }).lean();
    const attendanceRules =
      company?.attendanceSettings?.attendanceRules || null;
    const defaultRules =
      company?.attendanceSettings?.defaultAttendanceRules || null;

    const pickCompanyTime = (field, companyField) => {
      if (isValidAttendanceTime(attendanceRules?.[companyField])) {
        return attendanceRules[companyField].trim();
      }
      if (isValidAttendanceTime(defaultRules?.[companyField])) {
        return defaultRules[companyField].trim();
      }
      return undefined;
    };

    const companyTimeValues = {
      officeStartTime: pickCompanyTime("officeStartTime", "officeStartTime"),
      presentUntilTime: pickCompanyTime("presentUntilTime", "presentUntil"),
      lateFromTime: pickCompanyTime("lateFromTime", "lateFrom"),
      halfDayFromTime: pickCompanyTime("halfDayFromTime", "halfDayFrom"),
      absentFromTime: pickCompanyTime("absentFromTime", "absentFrom"),
      noCheckInAbsentTime: pickCompanyTime("noCheckInAbsentTime", "noCheckInAbsentTime"),
    };

    const merged = {
      ...global,
      ...Object.fromEntries(
        Object.entries(companyTimeValues).filter(([, value]) => value !== undefined)
      ),
    };

    let ruleSource = "global";
    if (isValidAttendanceTime(attendanceRules?.presentUntil)) {
      ruleSource = "company.attendanceSettings.attendanceRules";
    } else if (isValidAttendanceTime(defaultRules?.presentUntil)) {
      ruleSource = "company.attendanceSettings.defaultAttendanceRules";
    } else if (!global) {
      ruleSource = "application_defaults";
    }

    return formatRules(merged, ruleSource);
  }

  const rules = await AttendanceSettings.findOne({
    key: "global",
    isActive: true,
  }).lean();
  return formatRules(rules || {}, rules ? "global" : "application_defaults");
};

const validationError = (message) => {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
};

const validateTime = (value, field) => {
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw validationError(`${field} must be a valid 24-hour time in HH:mm format.`);
  }
};

const saveAttendanceRules = async (input, updatedBy) => {
  const requestSettings = input && input.settings && typeof input.settings === "object"
    ? input.settings
    : input;
  const existing = await getActiveAttendanceRules();
  const submitted = { ...requestSettings };
  if (submitted.presentUntilTime === undefined && submitted.lateCutoffTime !== undefined) {
    submitted.presentUntilTime = submitted.lateCutoffTime;
  }
  if (submitted.halfDayFromTime === undefined && submitted.halfDayCutoffTime !== undefined) {
    const minutes = timeStringToMinutes(submitted.halfDayCutoffTime) + 1;
    submitted.halfDayFromTime =
      `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  }
  if (submitted.absentFromTime === undefined && submitted.absentCutoffTime !== undefined) {
    const minutes = timeStringToMinutes(submitted.absentCutoffTime) + 1;
    submitted.absentFromTime =
      `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  }
  const merged = {
    ...existing,
    ...submitted,
  };

  if (submitted.presentUntilTime && !submitted.lateFromTime) {
    const presentUntilMinutes = timeStringToMinutes(submitted.presentUntilTime);
    if (presentUntilMinutes >= 1439) {
      throw validationError("presentUntilTime must leave room for a later lateFromTime.");
    }
    const lateFromMinutes = presentUntilMinutes + 1;
    merged.lateFromTime =
      `${String(Math.floor(lateFromMinutes / 60)).padStart(2, "0")}:${String(lateFromMinutes % 60).padStart(2, "0")}`;
  }

  const normalized = normalizeAttendanceSettings(merged);
  const validatedTimes = {
    officeStartTime: normalized.officeStartTime,
    presentUntilTime: normalized.presentUntilTime,
    lateFromTime: normalized.lateFromTime,
    halfDayFromTime: normalized.halfDayFromTime,
    absentFromTime: normalized.absentFromTime,
    officeEndTime: normalized.officeEndTime,
  };
  Object.entries(validatedTimes).forEach(([field, value]) => validateTime(value, field));

  const minutes = Object.fromEntries(
    Object.entries(validatedTimes).map(([field, value]) => [field, timeStringToMinutes(value)])
  );
  if (
    minutes.officeStartTime > minutes.presentUntilTime ||
    minutes.presentUntilTime >= minutes.lateFromTime ||
    minutes.lateFromTime > minutes.halfDayFromTime ||
    minutes.halfDayFromTime >= minutes.absentFromTime ||
    minutes.absentFromTime > minutes.officeEndTime
  ) {
    throw validationError(
      "Attendance times must be ordered: office start, present until, late from, half day from, absent from, office end."
    );
  }

  const numericValues = {
    presentHours: Number(merged.presentHours),
    halfDayHours: Number(merged.halfDayHours),
    breakLimit: Number(merged.breakLimit),
  };
  if (
    !Number.isFinite(numericValues.presentHours) ||
    !Number.isFinite(numericValues.halfDayHours) ||
    !Number.isFinite(numericValues.breakLimit) ||
    numericValues.presentHours <= numericValues.halfDayHours ||
    numericValues.halfDayHours <= 0 ||
    numericValues.breakLimit <= 0
  ) {
    throw validationError("Attendance hour and break thresholds must be positive, and presentHours must exceed halfDayHours.");
  }

  const normalizePolicyBoolean = (value, field, fallback) => {
    if (value === undefined) return fallback;
    if (typeof value !== "boolean") {
      throw validationError(`${field} must be true or false.`);
    }
    return value;
  };

  const autoApproveMobileCheckIns = normalizePolicyBoolean(
    submitted.autoApproveMobileCheckIns,
    "autoApproveMobileCheckIns",
    existing.autoApproveMobileCheckIns !== false
  );
  const autoApproveWebCheckIns = normalizePolicyBoolean(
    submitted.autoApproveWebCheckIns,
    "autoApproveWebCheckIns",
    existing.autoApproveWebCheckIns === true
  );

  const values = {
    ...validatedTimes,
    ...numericValues,
    autoApproveMobileCheckIns,
    autoApproveWebCheckIns,
    updatedBy: updatedBy || null,
    isActive: true,
  };
  const saved = await AttendanceSettings.findOneAndUpdate(
    { key: "global" },
    { $set: values, $setOnInsert: { key: "global" } },
    { new: true, upsert: true, runValidators: true }
  ).lean();

  return formatRules(saved);
};

module.exports = {
  getActiveAttendanceRules,
  saveAttendanceRules,
  formatRules,
};
