const mongoose = require("mongoose");
const express = require("express");
const request = require("supertest");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Attendance = require("../models/Attendance");
const AttendanceSettings = require("../models/AttendanceSettings");
const AttendanceJobLog = require("../models/AttendanceJobLog");
const User = require("../models/User");
const Company = require("../models/Company");
const Branch = require("../models/Branch");
const Notification = require("../models/notification");
const attendanceRoutes = require("../routes/attendanceRoutes");
const officeRoutes = require("../routes/officeRoutes");
const { generateAccessToken } = require("../utils/jwt");
const { OFFICE_LOCATION } = require("../utils/geofence");
const {
  calculateCheckInStatus,
  normalizeAttendanceSettings,
} = require("../services/attendanceCalculationService");
const { getActiveAttendanceRules, saveAttendanceRules } = require("../services/attendanceRulesService");
const {
  getMsUntilNextISTTime,
  isConfiguredWeeklyOff,
  runDailyAttendanceFinalization,
  runEndOfDayAutoCheckout,
  startAttendanceScheduler,
  stopAttendanceScheduler,
} = require("../services/attendanceScheduler.service");

let mongoServer;
let app;
let admin;
let employee;
let adminToken;
let employeeToken;

const rules = {
  officeStartTime: "10:00",
  presentUntilTime: "10:10",
  lateFromTime: "10:11",
  halfDayFromTime: "11:00",
  absentFromTime: "12:00",
  officeEndTime: "19:00",
  presentHours: 8,
  halfDayHours: 4,
  breakLimit: 60,
  autoApproveMobileCheckIns: true,
  autoApproveWebCheckIns: false,
};

const makeISTTime = (hour, minute) =>
  new Date(Date.UTC(2026, 10, 9, hour - 5, minute - 30));

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({ instance: { ip: "127.0.0.1" } });
  await mongoose.connect(mongoServer.getUri());
  app = express();
  app.use(express.json());
  app.use("/api/attendance", attendanceRoutes);
  app.use("/api/office", officeRoutes);
});

afterAll(async () => {
  stopAttendanceScheduler();
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([
    Attendance.deleteMany({}),
    AttendanceSettings.deleteMany({}),
    AttendanceJobLog.deleteMany({}),
    Company.deleteMany({}),
    User.deleteMany({}),
    Notification.deleteMany({}),
  ]);
  admin = await User.create({
    name: "Attendance Admin",
    email: "attendance-admin@example.com",
    phoneNumber: "9000001001",
    password: "Password123",
    role: "admin",
    isApproved: true,
    isActive: true,
  });
  employee = await User.create({
    name: "Attendance Employee",
    email: "attendance-employee@example.com",
    phoneNumber: "9000001002",
    password: "Password123",
    role: "employee",
    isApproved: true,
    isActive: true,
  });
  adminToken = generateAccessToken({ userId: admin._id.toString(), role: admin.role });
  employeeToken = generateAccessToken({ userId: employee._id.toString(), role: employee.role });
});

describe("MongoDB-backed attendance timing rules", () => {
  test("Admin/HR can update the rules and authenticated clients read the saved configuration", async () => {
    const forbidden = await request(app)
      .put("/api/attendance/settings")
      .set("Authorization", `Bearer ${employeeToken}`)
      .send(rules);
    expect(forbidden.status).toBe(403);

    const updated = await request(app)
      .put("/api/attendance/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send(rules);
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject(rules);

    const loaded = await request(app)
      .get("/api/attendance/settings")
      .set("Authorization", `Bearer ${employeeToken}`);
    expect(loaded.status).toBe(200);
    expect(loaded.body.data.halfDayFromTime).toBe("11:00");
    expect(await AttendanceSettings.countDocuments({ key: "global", isActive: true })).toBe(1);
  });

  test("invalid time ordering is rejected without replacing the active rules", async () => {
    await saveAttendanceRules(rules, admin._id);
    const invalid = await request(app)
      .put("/api/attendance/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ ...rules, lateFromTime: "10:05" });

    expect(invalid.status).toBe(400);
    expect((await getActiveAttendanceRules()).lateFromTime).toBe("10:11");
  });

  test("the persisted thresholds calculate Present, Late, Half Day and Absent", async () => {
    await saveAttendanceRules(rules, admin._id);
    const activeRules = await getActiveAttendanceRules();
    const expectations = [
      [makeISTTime(10, 10), "present"],
      [makeISTTime(10, 35), "present"],
      [makeISTTime(11, 15), "half-day"],
      [makeISTTime(12, 15), "absent"],
    ];

    expectations.forEach(([checkInTime, status], index) => {
      const result = calculateCheckInStatus(checkInTime, activeRules);
      expect(result.status).toBe(status);
      expect(result.isLate).toBe(index > 0);
    });
  });

  test("legacy cutoff fields retain the previous automatic classification boundaries", () => {
    const legacyRules = normalizeAttendanceSettings({
      lateCutoffTime: "10:10",
      halfDayCutoffTime: "10:30",
      absentCutoffTime: "15:00",
    });
    const cases = [
      [makeISTTime(10, 10), "present"],
      [makeISTTime(10, 11), "present"],
      [makeISTTime(10, 30), "present"],
      [makeISTTime(10, 31), "half-day"],
      [makeISTTime(15, 0), "half-day"],
      [makeISTTime(15, 1), "absent"],
    ];

    cases.forEach(([checkInTime, status]) => {
      expect(calculateCheckInStatus(checkInTime, legacyRules).status).toBe(status);
    });
  });

  test("check-in returns backend-calculated status, ignores client thresholds, and preserves the saved rule snapshot", async () => {
    await saveAttendanceRules(rules, admin._id);
    const RealDate = global.Date;
    const fakeNow = makeISTTime(11, 15);
    class MockDate extends RealDate {
      constructor(...args) {
        return args.length ? new RealDate(...args) : new RealDate(fakeNow);
      }
      static now() {
        return fakeNow.getTime();
      }
    }

    try {
      global.Date = MockDate;
      const checkedIn = await request(app)
        .post("/api/attendance/check-in")
        .set("Authorization", `Bearer ${employeeToken}`)
        .send({
          latitude: OFFICE_LOCATION.latitude,
          longitude: OFFICE_LOCATION.longitude,
          presentUntilTime: "23:00",
          halfDayFromTime: "23:30",
          absentFromTime: "23:45",
        });

      expect(checkedIn.status).toBe(201);
      expect(checkedIn.body.data.status).toBe("half_day");
      expect(checkedIn.body.data.isLate).toBe(true);

      await saveAttendanceRules({ ...rules, halfDayFromTime: "11:30" }, admin._id);
      const savedAttendance = await Attendance.findById(checkedIn.body.data._id);
      expect(savedAttendance.status).toBe("half_day");
      expect(savedAttendance.halfDayFromTime).toBe("11:00");

      const secondEmployee = await User.create({
        name: "Future Attendance Employee",
        email: "future-attendance-employee@example.com",
        phoneNumber: "9000001003",
        password: "Password123",
        role: "employee",
        isApproved: true,
        isActive: true,
      });
      const secondToken = generateAccessToken({
        userId: secondEmployee._id.toString(),
        role: secondEmployee.role,
      });
      const futureCheckIn = await request(app)
        .post("/api/attendance/check-in")
        .set("Authorization", `Bearer ${secondToken}`)
        .send({
          latitude: OFFICE_LOCATION.latitude,
          longitude: OFFICE_LOCATION.longitude,
        });
      expect(futureCheckIn.status).toBe(201);
      expect(futureCheckIn.body.data.status).toBe("late");
      expect(futureCheckIn.body.approvalStatus).toBe("pending");
      expect(futureCheckIn.body.autoApproved).toBe(false);
      expect(futureCheckIn.body.data.isLate).toBe(true);
    } finally {
      global.Date = RealDate;
    }
  });

  test("scheduler catch-up uses configured absent time and marks no-check-in employees absent", async () => {
    await saveAttendanceRules(rules, admin._id);
    const RealDate = global.Date;
    const fakeNow = makeISTTime(12, 1);
    class MockDate extends RealDate {
      constructor(...args) {
        return args.length ? new RealDate(...args) : new RealDate(fakeNow);
      }
      static now() {
        return fakeNow.getTime();
      }
    }

    try {
      global.Date = MockDate;
      await startAttendanceScheduler();
      const attendance = await Attendance.findOne({ userId: employee._id, date: "2026-11-09" });
      expect(attendance.status).toBe("absent");
      expect(attendance.checkInTime || null).toBeNull();
    } finally {
      global.Date = RealDate;
      stopAttendanceScheduler();
    }
  });

  test("scheduler delay is based on the configured absent time", () => {
    const now = new Date("2026-11-09T04:30:00.000Z");
    expect(getMsUntilNextISTTime("12:00", now)).toBe(2 * 60 * 60 * 1000);
  });

  test("weekly-off rules exclude employees from automatic absent marking", async () => {
    const company = await Company.create({ name: "Weekly Off Company", weeklyOff: ["Monday"] });
    await User.updateOne({ _id: employee._id }, { $set: { companyId: company._id } });

    const result = await runDailyAttendanceFinalization({
      targetDate: "2026-11-09",
      executionType: "SCHEDULED",
    });

    expect(result.summary.skippedWeeklyOff).toBe(1);
    expect(await Attendance.countDocuments({ userId: employee._id, date: "2026-11-09" })).toBe(0);
    expect(
      isConfiguredWeeklyOff(["2nd Saturday"], new Date("2026-11-14T00:00:00.000Z"))
    ).toBe(true);
  });

  test("company office settings can be read and saved with validated Saturday weeks", async () => {
    const company = await Company.create({ name: "Attendance Settings Company" });
    await User.updateOne({ _id: admin._id }, { $set: { companyId: company._id } });

    const defaults = await request(app)
      .get("/api/office/settings")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(defaults.status).toBe(200);
    expect(defaults.body.data.settings.saturdayHolidayWeeks).toEqual([2, 4]);

    const saved = await request(app)
      .post("/api/office/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        settings: {
          saturdayHolidayWeeks: [2, 4],
          weekendDays: ["Sunday"],
        },
      });

    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({
      success: true,
      message: "Office settings saved successfully.",
      settings: {
        saturdayHolidayWeeks: [2, 4],
        weekendDays: ["Sunday"],
        officeRadiusMeters: 70,
      },
      data: {
        settings: {
          saturdayHolidayWeeks: [2, 4],
          weekendDays: ["Sunday"],
          officeRadiusMeters: 70,
        },
      },
    });

    const loaded = await request(app)
      .get("/api/office/settings")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(loaded.status).toBe(200);
    expect(loaded.body.data.settings).toEqual(saved.body.data.settings);

    const disabledSaturdays = await request(app)
      .post("/api/office/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ saturdayHolidayWeeks: [] });
    expect(disabledSaturdays.status).toBe(200);
    expect(disabledSaturdays.body.settings.saturdayHolidayWeeks).toEqual([]);

    const radius70 = await request(app)
      .post("/api/office/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ officeRadiusMeters: 70 });
    expect(radius70.status).toBe(200);
    expect(radius70.body.settings.officeRadiusMeters).toBe(70);

    const invalidRadius = await request(app)
      .post("/api/office/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ officeRadiusMeters: 69 });
    expect(invalidRadius.status).toBe(400);

    const invalid = await request(app)
      .post("/api/office/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ saturdayHolidayWeeks: [2, 2] });
    expect(invalid.status).toBe(400);

    const forbidden = await request(app)
      .post("/api/office/settings")
      .set("Authorization", `Bearer ${employeeToken}`)
      .send({ saturdayHolidayWeeks: [3] });
    expect(forbidden.status).toBe(403);
  });

  test("office settings save and read nested attendance rules for the authenticated company", async () => {
    const defaultRules = {
      officeStartTime: "09:00",
      presentUntil: "09:30",
      lateFrom: "09:31",
      halfDayFrom: "12:00",
      absentFrom: "14:00",
      noCheckInAbsentTime: "17:00",
    };
    const customRules = {
      officeStartTime: "08:30",
      presentUntil: "09:15",
      lateFrom: "09:16",
      halfDayFrom: "11:00",
      absentFrom: "13:00",
      noCheckInAbsentTime: "16:00",
    };
    const company = await Company.create({
      name: "Custom Attendance Rules Company",
      attendanceSettings: {
        saturdayHolidayWeeks: [1, 3],
        weekendDays: ["Sunday"],
        attendanceRules: defaultRules,
        defaultAttendanceRules: defaultRules,
      },
    });
    await User.updateOne({ _id: admin._id }, { $set: { companyId: company._id } });

    const saved = await request(app)
      .post("/api/office/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        attendanceRules: customRules,
        officeStartTime: "07:00",
        workStartTime: "07:00",
        lateAfter: "07:01",
      });

    expect(saved.status).toBe(200);
    expect(saved.body.settings.attendanceRules).toEqual(customRules);

    const loaded = await request(app)
      .get("/api/office/settings")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(loaded.status).toBe(200);
    expect(loaded.body.settings.attendanceRules).toEqual(customRules);
    expect(loaded.body.data.settings.attendanceRules).toEqual(customRules);
    expect(loaded.body.settings.defaultAttendanceRules).toEqual(defaultRules);
    expect(loaded.body.settings.saturdayHolidayWeeks).toEqual([1, 3]);
  });

  test("resetting attendance rules leaves stored defaultAttendanceRules unchanged", async () => {
    const defaultRules = {
      officeStartTime: "09:00",
      presentUntil: "09:30",
      lateFrom: "09:31",
      halfDayFrom: "12:00",
      absentFrom: "14:00",
      noCheckInAbsentTime: "17:00",
    };
    const company = await Company.create({
      name: "Default Attendance Rules Company",
      attendanceSettings: {
        attendanceRules: {
          ...defaultRules,
          officeStartTime: "08:00",
        },
        defaultAttendanceRules: defaultRules,
      },
    });
    await User.updateOne({ _id: admin._id }, { $set: { companyId: company._id } });

    const reset = await request(app)
      .post("/api/office/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ attendanceRules: defaultRules });

    expect(reset.status).toBe(200);
    expect(reset.body.settings.attendanceRules).toEqual(defaultRules);
    expect(reset.body.settings.defaultAttendanceRules).toEqual(defaultRules);
  });

  test("office settings accept legacy root-level attendance rule names", async () => {
    const company = await Company.create({ name: "Legacy Attendance Rules Company" });
    await User.updateOne({ _id: admin._id }, { $set: { companyId: company._id } });

    const legacy = await request(app)
      .post("/api/office/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        workStartTime: "08:30",
        presentUntil: "09:15",
        lateAfter: "09:16",
        halfDayAfter: "11:00",
        absentAfter: "13:00",
        noCheckInAbsentTime: "16:00",
      });

    expect(legacy.status).toBe(200);
    expect(legacy.body.settings.attendanceRules).toEqual({
      officeStartTime: "08:30",
      presentUntil: "09:15",
      lateFrom: "09:16",
      halfDayFrom: "11:00",
      absentFrom: "13:00",
      noCheckInAbsentTime: "16:00",
    });
  });

  test("office settings reject invalid attendance time ordering with a clear 400", async () => {
    const company = await Company.create({ name: "Invalid Attendance Rules Company" });
    await User.updateOne({ _id: admin._id }, { $set: { companyId: company._id } });

    const invalid = await request(app)
      .post("/api/office/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        attendanceRules: {
          officeStartTime: "08:30",
          presentUntil: "09:15",
          lateFrom: "09:16",
          halfDayFrom: "11:00",
          absentFrom: "10:30",
          noCheckInAbsentTime: "16:00",
        },
      });

    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual({
      success: false,
      message: expect.stringContaining("Attendance times must be ordered"),
    });
  });

  test("configured company Saturday holidays are skipped during absent marking", async () => {
    const company = await Company.create({
      name: "Saturday Holiday Company",
      attendanceSettings: {
        saturdayHolidayWeeks: [2, 4],
        weekendDays: ["Sunday"],
      },
    });
    await User.updateOne({ _id: employee._id }, { $set: { companyId: company._id } });

    const result = await runDailyAttendanceFinalization({
      targetDate: "2026-11-14",
      executionType: "SCHEDULED",
    });

    expect(result.summary.skippedWeeklyOff).toBe(1);
    expect(await Attendance.countDocuments({ userId: employee._id, date: "2026-11-14" })).toBe(0);
  });

  test("company office radius is saved and returned to attendance clients", async () => {
    const company = await Company.create({ name: "Geofence Radius Company" });
    await User.updateOne({ _id: employee._id }, { $set: { companyId: company._id } });
    await User.updateOne({ _id: admin._id }, { $set: { companyId: company._id } });

    const saved = await request(app)
      .post("/api/office/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ officeRadiusMeters: 90 });
    expect(saved.status).toBe(200);
    expect(saved.body.settings.officeRadiusMeters).toBe(90);

    const config = await request(app)
      .get("/api/attendance/office-location")
      .set("Authorization", `Bearer ${employeeToken}`);
    expect(config.status).toBe(200);
    expect(config.body.data.radiusMeters).toBe(90);
    expect(config.body.data.checkInRadiusMeters).toBe(90);

    const checkIn = await request(app)
      .post("/api/attendance/check-in")
      .set("Authorization", `Bearer ${employeeToken}`)
      .send({
        latitude: OFFICE_LOCATION.latitude + 0.00076,
        longitude: OFFICE_LOCATION.longitude,
      });
    expect(checkIn.status).toBe(201);

    const branch = await Branch.create({
      companyId: company._id,
      branchName: "Ninety Meter Override",
      officeRadiusMeters: 75,
    });
    await User.updateOne({ _id: employee._id }, { $set: { branchId: branch._id } });
    const branchConfig = await request(app)
      .get("/api/attendance/office-location")
      .set("Authorization", `Bearer ${employeeToken}`);
    expect(branchConfig.body.data.radiusMeters).toBe(75);

    const webConfig = await request(app)
      .get("/api/attendance/office-location")
      .set("Authorization", `Bearer ${employeeToken}`)
      .set("x-client-platform", "web");
    expect(webConfig.body.data).toEqual({ geofenceEnabled: false });
  });

  test("EOD auto-checkout closes yesterday's open shift and active break", async () => {
    const date = "2026-10-15";
    const attendance = await Attendance.create({
      userId: employee._id,
      userType: "employee",
      date,
      checkInTime: new Date("2026-10-15T04:30:00.000Z"),
      approvalStatus: "approved",
      officeEndTime: "19:00",
      totalBreakTime: 0,
      breaks: [{
        startTime: new Date("2026-10-15T12:30:00.000Z"),
      }],
    });

    const result = await runEndOfDayAutoCheckout({
      targetDate: date,
      executionType: "SCHEDULED",
    });
    expect(result.closed).toBe(1);

    const saved = await Attendance.findById(attendance._id);
    expect(saved.checkOutTime.toISOString()).toBe("2026-10-15T13:30:00.000Z");
    expect(saved.checkoutType).toBe("AUTO_EOD");
    expect(saved.isAutoCheckout).toBe(true);
    expect(saved.breaks[0].endTime.toISOString()).toBe(saved.checkOutTime.toISOString());
    expect(saved.totalWorkTime).toBe(8);

    const retry = await runEndOfDayAutoCheckout({ targetDate: date });
    expect(retry.alreadyCompleted).toBe(true);
  });
});
