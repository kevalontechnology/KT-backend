const Holiday =
  require("../models/Holiday");
const Company = require("../models/Company");
const { recordAuditEvent } = require("../services/auditLog.service");
const DEFAULT_SATURDAY_HOLIDAY_WEEKS = require("../utils/defaultSaturdayHolidayWeeks");

  // ================= ADD HOLIDAY =================
exports.addHoliday =
  async (req, res) => {
    try {
      const {
        holidayName,
        holidayDate, 
      } = req.body;

      if ( 
        !holidayName ||
        !holidayDate
      ) { 
        return res
          .status(400)
          .json({
            success: false,
            message:
              "Holiday name and date are required",
          });
      } 

      const holiday =
        await Holiday.create({
          holidayName,
          holidayDate,
        });

      await recordAuditEvent({
        req,
        module: "HOLIDAY",
        action: "CREATE",
        actionType: "HOLIDAY_CREATED",
        entityType: "Holiday",
        entityId: holiday._id,
        description: `Holiday ${holiday.holidayName || holiday.name} added`,
        newValues: holiday,
        companyId: req.user?.companyId,
      });

      res.status(201).json({
        success: true,
        message:
          "Holiday added successfully",
        holiday,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message:
          error.message,
      });
    }
  };

// ================= GET ALL HOLIDAYS =================
// ================= GET ALL HOLIDAYS =================
exports.getAllHolidays = async (req, res) => { 
  try {
    const year = Number(req.query.year) || new Date().getFullYear();
    let saturdayHolidayWeeks = [...DEFAULT_SATURDAY_HOLIDAY_WEEKS];
    if (req.user?.companyId) {
      const company = await Company.findById(req.user.companyId)
        .select("attendanceSettings.saturdayHolidayWeeks")
        .lean();
      if (Array.isArray(company?.attendanceSettings?.saturdayHolidayWeeks)) {
        saturdayHolidayWeeks = company.attendanceSettings.saturdayHolidayWeeks;
      }
    }

    // Custom Holidays from DB
    const customHolidays = await Holiday.find({
      holidayDate: {
        $gte: new Date(`${year}-01-01`),
        $lte: new Date(`${year}-12-31`),
      },
    });

    const holidays = [];

    // Generate default weekly holidays (Sundays and configured Saturday weeks)
    for (let month = 0; month < 12; month++) {
      const lastDay = new Date(year, month + 1, 0).getDate();

      for (let day = 1; day <= lastDay; day++) {
        const date = new Date(year, month, day);
        const weekDay = date.getDay();

        // Sunday
        if (weekDay === 0) {
          holidays.push({
            holidayName: "Sunday",
            holidayDate: date,
            isPublicHoliday: true,
            isDefault: true,
          });
        } else if (weekDay === 6) {
          const ordinal = Math.ceil(day / 7);
          if (saturdayHolidayWeeks.includes(ordinal)) {
            holidays.push({
              holidayName: `${ordinal}${ordinal === 1 ? "st" : ordinal === 2 ? "nd" : ordinal === 3 ? "rd" : "th"} Saturday`,
              holidayDate: date,
              isPublicHoliday: true,
              isDefault: true,
            });
          }
        }
      }
    }

    // Add DB Holidays (avoid duplicate dates)
    customHolidays.forEach((holiday) => {
      const holidayDate = new Date(holiday.holidayDate);
      if (holidayDate.getDay() === 6) {
        const ordinal = Math.ceil(holidayDate.getDate() / 7);
        if (!saturdayHolidayWeeks.includes(ordinal)) {
          return;
        }
      }
      const exists = holidays.some(
        (h) =>
          new Date(h.holidayDate).toDateString() ===
          new Date(holiday.holidayDate).toDateString()
      );

      if (!exists) {
        holidays.push({
          ...holiday.toObject(),
          isDefault: false,
        });
      }
    });

    // Sort by Date
    holidays.sort(
      (a, b) =>
        new Date(a.holidayDate) - new Date(b.holidayDate)
    );

    res.status(200).json({
      success: true,
      total: holidays.length,
      holidays,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ================= GET CURRENT MONTH FESTIVAL HOLIDAYS =================
exports.getCurrentMonthFestivalHolidays = async (req, res) => {
  try {
    const today = new Date();

    const year = today.getFullYear();
    const month = today.getMonth();
    let saturdayHolidayWeeks = [...DEFAULT_SATURDAY_HOLIDAY_WEEKS];
    if (req.user?.companyId) {
      const company = await Company.findById(req.user.companyId)
        .select("attendanceSettings.saturdayHolidayWeeks")
        .lean();
      if (Array.isArray(company?.attendanceSettings?.saturdayHolidayWeeks)) {
        saturdayHolidayWeeks = company.attendanceSettings.saturdayHolidayWeeks;
      }
    }

    const startDate = new Date(year, month, 1);
    const endDate = new Date(year, month + 1, 0, 23, 59, 59, 999);

    const holidayRecords = await Holiday.find({
      holidayDate: {
        $gte: startDate,
        $lte: endDate,
      },
    }).sort({ holidayDate: 1 });
    const holidays = holidayRecords.filter((holiday) => {
      const holidayDate = new Date(holiday.holidayDate);
      if (holidayDate.getDay() !== 6) return true;
      const ordinal = Math.ceil(holidayDate.getDate() / 7);
      return saturdayHolidayWeeks.includes(ordinal);
    });

    const holidaysWithWeeklyOffs = [...holidays];
    for (let day = 1; day <= endDate.getDate(); day++) {
      const date = new Date(year, month, day);
      if (date.getDay() === 6) {
        const ordinal = Math.ceil(day / 7);
        if (saturdayHolidayWeeks.includes(ordinal)) {
          const exists = holidaysWithWeeklyOffs.some(
            (holiday) => new Date(holiday.holidayDate).toDateString() === date.toDateString()
          );
          if (!exists) {
            holidaysWithWeeklyOffs.push({
              holidayName: `${ordinal}${ordinal === 1 ? "st" : ordinal === 2 ? "nd" : ordinal === 3 ? "rd" : "th"} Saturday`,
              holidayDate: date,
              isPublicHoliday: true,
              isDefault: true,
            });
          }
        }
      }
    }
    holidaysWithWeeklyOffs.sort((a, b) => new Date(a.holidayDate) - new Date(b.holidayDate));

    res.status(200).json({
      success: true,
      month: month + 1,
      year,
      total: holidaysWithWeeklyOffs.length,
      holidays: holidaysWithWeeklyOffs,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ================= UPDATE HOLIDAY =================
exports.updateHoliday =
  async (req, res) => {
    try {
      const { id } =
        req.params;

      const oldHoliday = await Holiday.findById(id);
      const oldHolidayData = oldHoliday && (oldHoliday.toObject ? oldHoliday.toObject() : { ...oldHoliday });

      const holiday =
        await Holiday.findByIdAndUpdate(
          id,
          req.body,
          { new: true }
        );

      if (!holiday) {
        return res
          .status(404)
          .json({
            success: false,
            message:
              "Holiday not found",
          });
      }

      await recordAuditEvent({
        req,
        module: "HOLIDAY",
        action: "UPDATE",
        actionType: "HOLIDAY_UPDATED",
        entityType: "Holiday",
        entityId: holiday._id,
        description: `Holiday ${holiday.holidayName || holiday.name} updated`,
        oldValues: oldHolidayData,
        newValues: holiday,
        companyId: req.user?.companyId,
      });

      res.status(200).json({
        success: true,
        message:
          "Holiday updated successfully",
        holiday,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message:
          error.message,
      });
    }
  };

// ================= DELETE HOLIDAY =================
exports.deleteHoliday =
  async (req, res) => {
    try {
      const { id } =
        req.params;

      const oldHoliday = await Holiday.findById(id);
      const oldHolidayData = oldHoliday && (oldHoliday.toObject ? oldHoliday.toObject() : { ...oldHoliday });

      const holiday =
        await Holiday.findByIdAndDelete(
          id
        );

      if (!holiday) {
        return res
          .status(404)
          .json({
            success: false,
            message:
              "Holiday not found",
          });
      }

      await recordAuditEvent({
        req,
        module: "HOLIDAY",
        action: "DELETE",
        actionType: "HOLIDAY_DELETED",
        entityType: "Holiday",
        entityId: id,
        description: `Holiday ${oldHolidayData?.holidayName || oldHolidayData?.name || id} deleted`,
        oldValues: oldHolidayData,
        companyId: req.user?.companyId,
      });

      res.status(200).json({
        success: true,
        message:
          "Holiday deleted successfully",
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message:
          error.message,
      });
    }
  };