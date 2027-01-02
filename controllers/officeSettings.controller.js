const Company = require("../models/Company");
const DEFAULT_SATURDAY_HOLIDAY_WEEKS = require("../utils/defaultSaturdayHolidayWeeks");

const DEFAULT_OFFICE_RADIUS_METERS = 70;
const DEFAULT_SETTINGS = {
  saturdayHolidayWeeks: DEFAULT_SATURDAY_HOLIDAY_WEEKS,
  weekendDays: ["Sunday"],
};

const WEEKDAYS = new Set([
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
]);

const getCompanyId = (req) => req.user?.companyId;

const formatSettings = (settings) => ({
  saturdayHolidayWeeks: Array.isArray(settings?.saturdayHolidayWeeks)
    ? settings.saturdayHolidayWeeks
    : [...DEFAULT_SETTINGS.saturdayHolidayWeeks],
  weekendDays: settings?.weekendDays ?? DEFAULT_SETTINGS.weekendDays,
  officeRadiusMeters: settings?.officeRadiusMeters ?? DEFAULT_OFFICE_RADIUS_METERS,
  ...(settings?.attendanceRules
    ? { attendanceRules: settings.attendanceRules.toObject?.() ?? settings.attendanceRules }
    : {}),
  ...(settings?.defaultAttendanceRules
    ? {
        defaultAttendanceRules:
          settings.defaultAttendanceRules.toObject?.() ?? settings.defaultAttendanceRules,
      }
    : {}),
});

const RULE_FIELDS = [
  "officeStartTime",
  "presentUntil",
  "lateFrom",
  "halfDayFrom",
  "absentFrom",
  "noCheckInAbsentTime",
];
const LEGACY_RULE_ALIASES = {
  workStartTime: "officeStartTime",
  lateAfter: "lateFrom",
  halfDayAfter: "halfDayFrom",
  absentAfter: "absentFrom",
};

const validationError = (message) => {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
};

const normalizeSubmittedRules = (submitted, existingRules) => {
  if (submitted.attendanceRules !== undefined) {
    if (
      !submitted.attendanceRules ||
      typeof submitted.attendanceRules !== "object" ||
      Array.isArray(submitted.attendanceRules)
    ) {
      throw validationError("attendanceRules must be an object.");
    }
    return Object.fromEntries(
      RULE_FIELDS.map((field) => [field, submitted.attendanceRules[field]])
    );
  }

  const hasLegacyRules = [
    ...RULE_FIELDS,
    ...Object.keys(LEGACY_RULE_ALIASES),
  ].some((field) => submitted[field] !== undefined);
  if (!hasLegacyRules) return null;

  return Object.fromEntries(
    RULE_FIELDS.map((field) => {
      const alias = Object.keys(LEGACY_RULE_ALIASES).find(
        (legacyField) => LEGACY_RULE_ALIASES[legacyField] === field
      );
      return [
        field,
        submitted[field] ?? (alias ? submitted[alias] : undefined) ?? existingRules?.[field],
      ];
    })
  );
};

const validateAttendanceRules = (rules) => {
  for (const field of RULE_FIELDS) {
    if (typeof rules[field] !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(rules[field])) {
      throw validationError(`${field} must be a valid 24-hour time in HH:mm format.`);
    }
  }

  const minutes = RULE_FIELDS.map((field) => {
    const [hour, minute] = rules[field].split(":").map(Number);
    return hour * 60 + minute;
  });
  if (minutes[2] !== minutes[1] + 1) {
    throw validationError("lateFrom must be exactly one minute after presentUntil.");
  }
  if (minutes.some((value, index) => index > 0 && value <= minutes[index - 1])) {
    throw validationError(
      "Attendance times must be ordered: officeStartTime, presentUntil, lateFrom, halfDayFrom, absentFrom, noCheckInAbsentTime."
    );
  }
};

exports.getOfficeSettings = async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    if (!companyId) {
      return res.status(400).json({
        success: false,
        message: "Authenticated user is not associated with a company.",
      });
    }

    const company = await Company.findById(companyId).select("attendanceSettings").lean();
    if (!company) {
      return res.status(404).json({ success: false, message: "Company not found." });
    }

    const settings = formatSettings(company.attendanceSettings);
    return res.status(200).json({ success: true, settings, data: { settings } });
  } catch (error) {
    console.error("GetOfficeSettings Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.saveOfficeSettings = async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    if (!companyId) {
      return res.status(400).json({
        success: false,
        message: "Authenticated user is not associated with a company.",
      });
    }

    const submitted = req.body?.settings ?? req.body;
    if (!submitted || typeof submitted !== "object" || Array.isArray(submitted)) {
      return res.status(400).json({ success: false, message: "Settings must be an object." });
    }

    const company = await Company.findById(companyId).select("attendanceSettings");
    if (!company) {
      return res.status(404).json({ success: false, message: "Company not found." });
    }

    const existing = formatSettings(company.attendanceSettings);
    const saturdayHolidayWeeks =
      submitted.saturdayHolidayWeeks === undefined
        ? existing.saturdayHolidayWeeks
        : submitted.saturdayHolidayWeeks;
    const weekendDays =
      submitted.weekendDays === undefined ? existing.weekendDays : submitted.weekendDays;

    if (
      !Array.isArray(saturdayHolidayWeeks) ||
      saturdayHolidayWeeks.some(
        (week) => !Number.isInteger(week) || week < 1 || week > 5
      ) ||
      new Set(saturdayHolidayWeeks).size !== saturdayHolidayWeeks.length
    ) {
      return res.status(400).json({
        success: false,
        message: "saturdayHolidayWeeks must contain unique integers from 1 to 5.",
      });
    }

    if (
      !Array.isArray(weekendDays) ||
      weekendDays.some((day) => typeof day !== "string" || !WEEKDAYS.has(day)) ||
      new Set(weekendDays).size !== weekendDays.length
    ) {
      return res.status(400).json({
        success: false,
        message: "weekendDays must contain unique weekday names.",
      });
    }

    const attendanceRules = normalizeSubmittedRules(
      submitted,
      company.attendanceSettings?.attendanceRules
    );
    if (attendanceRules) validateAttendanceRules(attendanceRules);

    const officeRadiusMeters = submitted.officeRadiusMeters === undefined
      ? existing.officeRadiusMeters
      : submitted.officeRadiusMeters;
    if (
      !Number.isInteger(officeRadiusMeters) ||
      officeRadiusMeters < 70 ||
      officeRadiusMeters > 100
    ) {
      return res.status(400).json({
        success: false,
        message: "officeRadiusMeters must be an integer between 70 and 100.",
      });
    }

    company.set("attendanceSettings.saturdayHolidayWeeks", saturdayHolidayWeeks);
    company.set("attendanceSettings.weekendDays", weekendDays);
    company.set("attendanceSettings.officeRadiusMeters", officeRadiusMeters);
    if (attendanceRules) {
      company.set("attendanceSettings.attendanceRules", attendanceRules);
    }
    await company.save();

    const settings = formatSettings(company.attendanceSettings);
    return res.status(200).json({
      success: true,
      message: "Office settings saved successfully.",
      settings,
      data: { settings },
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    if (statusCode === 500) {
      console.error("SaveOfficeSettings Error:", error);
    }
    return res.status(statusCode).json({ success: false, message: error.message });
  }
};
