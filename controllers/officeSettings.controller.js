const Company = require("../models/Company");

const DEFAULT_SETTINGS = {
  saturdayHolidayWeeks: [2, 4],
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
  saturdayHolidayWeeks: settings?.saturdayHolidayWeeks ?? DEFAULT_SETTINGS.saturdayHolidayWeeks,
  weekendDays: settings?.weekendDays ?? DEFAULT_SETTINGS.weekendDays,
});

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

    return res.status(200).json({
      success: true,
      data: { settings: formatSettings(company.attendanceSettings) },
    });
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

    company.attendanceSettings = { saturdayHolidayWeeks, weekendDays };
    await company.save();

    return res.status(200).json({
      success: true,
      data: { settings: formatSettings(company.attendanceSettings) },
    });
  } catch (error) {
    console.error("SaveOfficeSettings Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};
