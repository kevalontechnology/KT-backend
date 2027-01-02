const mongoose = require("mongoose");
const express = require("express");
const request = require("supertest");
const { MongoMemoryServer } = require("mongodb-memory-server");
jest.mock("../services/appCheck.service", () => ({
  verifyAppCheckToken: jest.fn(),
}));
const Attendance = require("../models/Attendance");
const AttendanceSettings = require("../models/AttendanceSettings");
const User = require("../models/User");
const Company = require("../models/Company");
const Department = require("../models/Department");
const Session = require("../models/Session");
const Notification = require("../models/notification");
const AdjustmentRequest = require("../models/AdjustmentRequest");
const AttendanceAmendment = require("../models/AttendanceAmendment");
const OutsideGeofencePermission = require("../models/OutsideGeofencePermission");
const attendanceController = require("../controllers/attendanceController");
const sessionController = require("../controllers/sessionController");
const attendanceRoutes = require("../routes/attendanceRoutes");
const adjustmentRequestController = require("../controllers/adjustmentRequestController");
const attendanceAmendmentController = require("../controllers/attendanceAmendment.controller");
const outsidePermissionController = require("../controllers/outsideGeofencePermission.controller");
const adjustmentRequestRoutes = require("../routes/adjustmentRequestRoutes");
const { authorizeRoles } = require("../middleware/roleMiddleware");
const { OFFICE_LOCATION } = require("../utils/geofence");
const { generateAccessToken } = require("../utils/jwt");
const env = require("../config/env");
const { verifyAppCheckToken } = require("../services/appCheck.service");
const { saveAttendanceRules } = require("../services/attendanceRulesService");
const { runEndOfDayAutoCheckout } = require("../services/attendanceScheduler.service");

let mongoServer;

const createMockRes = () => {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
};

const getToday = (date = new Date()) => {
  const now = date;
  const utc = now.getTime() + now.getTimezoneOffset() * 60000;
  const ist = new Date(utc + 5.5 * 60 * 60000);
  const year = ist.getFullYear();
  const month = String(ist.getMonth() + 1).padStart(2, "0");
  const day = String(ist.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) {
    await mongoServer.stop();
  }
});

beforeEach(async () => {
  verifyAppCheckToken.mockReset();
  await Attendance.deleteMany({});
  await User.deleteMany({});
  await Session.deleteMany({});
  await AdjustmentRequest.deleteMany({});
  await AttendanceAmendment.deleteMany({});
  await OutsideGeofencePermission.deleteMany({});
  await Notification.deleteMany({});
  await AttendanceSettings.deleteMany({});
});

describe("Attendance session start", () => {
  test("does not start a timer while approval is pending and uses the approved server punch", async () => {
    const user = await User.create({
      name: "Session Approval Test",
      email: "session-approval-test@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const checkInAt = new Date(Date.now() - 5 * 60 * 1000);
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInAt,
      checkInTime: checkInAt,
      approvalStatus: "pending",
      isApproved: false,
    });
    const req = {
      user: { _id: user._id },
      body: { userId: user._id.toString(), attendanceId: attendance._id.toString() },
      headers: {},
    };

    const pendingResponse = createMockRes();
    await sessionController.startSession(req, pendingResponse);
    expect(pendingResponse).toMatchObject({
      statusCode: 409,
      body: { errorCode: "ATTENDANCE_APPROVAL_PENDING" },
    });
    expect(await Session.countDocuments({ userId: user._id })).toBe(0);

    await Attendance.updateOne(
      { _id: attendance._id },
      {
        $set: {
          approvalStatus: "approved",
          isApproved: true,
          approvedCheckInTime: checkInAt,
        },
      }
    );
    const approvedResponse = createMockRes();
    await sessionController.startSession(req, approvedResponse);

    expect(approvedResponse.statusCode).toBe(201);
    expect(approvedResponse.body.session.startTime).toEqual(checkInAt);
    expect(approvedResponse.body.session.attendanceId.toString()).toBe(attendance._id.toString());
  });
});

describe("Attendance approval counts", () => {
  test("returns pending, approved, and rejected attendance request counts", async () => {
    const user = await User.create({
      name: "Attendance Count Test",
      email: "attendance-count-test@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    await Attendance.create([
      {
        userId: user._id,
        userType: "employee",
        date: "2026-10-17",
        checkInTime: new Date("2026-10-17T04:30:00.000Z"),
        approvalStatus: "pending",
      },
      {
        userId: user._id,
        userType: "employee",
        date: "2026-10-16",
        checkInTime: new Date("2026-10-16T04:30:00.000Z"),
        approvalStatus: "approved",
      },
      {
        userId: user._id,
        userType: "employee",
        date: "2026-10-15",
        checkInTime: new Date("2026-10-15T04:30:00.000Z"),
        approvalStatus: "rejected",
      },
      {
        userId: user._id,
        userType: "employee",
        date: "2026-10-14",
        status: "absent",
        approvalStatus: "approved",
      },
      {
        userId: user._id,
        userType: "employee",
        date: "2026-10-13",
        status: "absent",
        approvalStatus: "pending",
      },
    ]);

    const res = createMockRes();
    await attendanceController.getPendingAttendance({}, res);

    expect(res.body).toMatchObject({
      success: true,
      count: 1,
      pendingCount: 1,
      approvedCount: 1,
      rejectedCount: 1,
    });
    expect(res.body.data).toHaveLength(1);
  });
});

describe("Attendance break-time adjustments", () => {
  test("stores ISO adjustment times on the target date and synchronizes displays", async () => {
    const user = await User.create({
      name: "ISO Adjustment Test",
      email: "iso-adjustment-test@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const res = createMockRes();

    await adjustmentRequestController.putAttendanceAdjustment(
      {
        body: {
          employeeId: user._id.toString(),
          date: "2026-09-30",
          reason: "Corrected attendance date",
          checkInTime: "2026-12-16T03:30:00.000Z",
          checkOutTime: "2026-12-16T12:30:00.000Z",
        },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    const attendance = await Attendance.findOne({ userId: user._id, date: "2026-09-30" });
    expect(attendance.checkInTime.toISOString()).toBe("2026-09-30T03:30:00.000Z");
    expect(attendance.checkOutTime.toISOString()).toBe("2026-09-30T12:30:00.000Z");
    expect(attendance.approvedCheckInTime.toISOString()).toBe("2026-09-30T03:30:00.000Z");
    expect(attendance.checkInTimeFullDisplay).toBe("2026-09-30 09:00:00");
    expect(attendance.checkOutTimeFullDisplay).toBe("2026-09-30 18:00:00");
    expect(attendance.totalWorkTime).toBe(9);
    expect(attendance.totalWorkTimeDisplay).toBe("9h 0m");
  });

  test("rebases unchanged patch times to the attendance date", async () => {
    const user = await User.create({
      name: "Patch ISO Adjustment Test",
      email: "patch-iso-adjustment-test@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: "2026-09-30",
      checkInTime: new Date("2026-12-16T03:30:00.000Z"),
      approvedCheckInTime: new Date("2026-12-16T03:30:00.000Z"),
      checkOutTime: new Date("2026-12-16T12:30:00.000Z"),
      approvalStatus: "approved",
    });
    const res = createMockRes();

    await adjustmentRequestController.patchAttendanceAdjustment(
      {
        body: {
          employeeId: user._id.toString(),
          date: "2026-09-30",
          checkInTime: "2026-12-16T03:30:00.000Z",
          reason: "Corrected check-in",
        },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    const attendance = await Attendance.findOne({ userId: user._id, date: "2026-09-30" });
    expect(attendance.checkInTime.toISOString()).toBe("2026-09-30T03:30:00.000Z");
    expect(attendance.checkOutTime.toISOString()).toBe("2026-09-30T12:30:00.000Z");
    expect(attendance.checkOutTimeFullDisplay).toBe("2026-09-30 18:00:00");
    expect(attendance.totalWorkTimeDisplay).toBe("9h 0m");
  });

  test("stores the full adjusted break duration and subtracts it from work time", async () => {
    const user = await User.create({
      name: "Adjustment Test",
      email: "adjustment-test@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const res = createMockRes();

    await adjustmentRequestController.putAttendanceAdjustment(
      {
        body: {
          employeeId: user._id.toString(),
          date: "2026-09-30",
          reason: "Corrected break duration",
          sessions: [
            {
              checkin: "09:00",
              breakStart: "12:00",
              breakEnd: "14:30",
              checkout: "19:00",
            },
          ],
        },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    const attendance = await Attendance.findOne({ userId: user._id, date: "2026-09-30" });
    expect(attendance.totalBreakTime).toBe(150);
    expect(attendance.breaks[0].duration).toBe(150);
    expect(attendance.totalWorkTime).toBe(7.5);
    expect(res.body.data.attendance).toMatchObject({
      isAdjusted: true,
      adjustmentRevision: 1,
      effectiveWorkMinutes: 450,
      effectiveBreakMinutes: 150,
    });

    const history = await AdjustmentRequest.findOne({ userId: user._id });
    expect(history.totalBreakTime).toBe(150);
    expect(history.totalWorkTime).toBe(7.5);
    expect(history.revision).toBe(1);
    const notice = await Notification.findOne({ userId: user._id, type: "ATTENDANCE_ADJUSTED" });
    expect(notice).toBeTruthy();
    expect(notice.channel).toBe("IN_APP");
    expect(notice.meta.status).toBe("approved");
    expect(notice.meta.adjustmentId).toBe(history._id.toString());

    const repeatedResponse = createMockRes();
    await adjustmentRequestController.putAttendanceAdjustment(
      {
        body: {
          employeeId: user._id.toString(),
          date: "2026-09-30",
          reason: "Second approved correction",
          sessions: [
            {
              checkin: "09:00",
              breakStart: "12:00",
              breakEnd: "14:30",
              checkout: "19:00",
            },
          ],
        },
      },
      repeatedResponse
    );
    expect(repeatedResponse.statusCode).toBe(200);
    expect((await Attendance.findOne({ userId: user._id })).adjustmentRevision).toBe(2);
    expect((await AdjustmentRequest.findOne({ userId: user._id })).revision).toBe(2);
  });

  test("accepts a direct total break duration override without break endpoints", async () => {
    const user = await User.create({
      name: "Manual Break Adjustment Test",
      email: "manual-break-adjustment-test@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const res = createMockRes();

    await adjustmentRequestController.putAttendanceAdjustment(
      {
        body: {
          employeeId: user._id.toString(),
          date: "2026-09-30",
          reason: "Manual break correction",
          checkInTime: "09:00",
          checkOutTime: "18:00",
          totalBreakTime: 90,
        },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    const attendance = await Attendance.findOne({ userId: user._id, date: "2026-09-30" });
    expect(attendance.totalBreakTime).toBe(90);
    expect(attendance.totalWorkTime).toBe(7.5);

    const history = await AdjustmentRequest.findOne({ userId: user._id });
    expect(history.totalBreakTime).toBe(90);
    expect(history.totalWorkTime).toBe(7.5);
  });

  test("rejects a break adjustment with only one endpoint", async () => {
    const user = await User.create({
      name: "Invalid Adjustment Test",
      email: "invalid-adjustment-test@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const res = createMockRes();

    await adjustmentRequestController.putAttendanceAdjustment(
      {
        body: {
          employeeId: user._id.toString(),
          date: "2026-09-30",
          reason: "Invalid break",
          sessions: [
            {
              checkin: "09:00",
              breakStart: "12:00",
              breakEnd: "",
              checkout: "18:00",
            },
          ],
        },
      },
      res
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe("Both break start and break end are required.");
  });

  test("adjusts break-start and break-end using patchAttendanceAdjustment with flat fields", async () => {
    const user = await User.create({
      name: "Patch Adjustment Test",
      email: "patch-adjustment-test@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const res = createMockRes();

    await adjustmentRequestController.patchAttendanceAdjustment(
      {
        body: {
          employeeId: user._id.toString(),
          date: "2026-09-30",
          checkInTime: "09:00",
          checkOutTime: "18:00",
          breakStart: "13:00",
          breakEnd: "14:00",
          reason: "Patch adjustment for break",
        },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    const attendance = await Attendance.findOne({ userId: user._id, date: "2026-09-30" });
    expect(attendance.totalBreakTime).toBe(60);
    expect(attendance.breaks.length).toBe(1);
    expect(attendance.breaks[0].duration).toBe(60);
    expect(attendance.totalWorkTime).toBe(8);

    const history = await AdjustmentRequest.findOne({ userId: user._id });
    expect(history.breakStart).toBe("13:00");
    expect(history.breakEnd).toBe("14:00");
    expect(history.totalBreakTime).toBe(60);
    expect(history.totalWorkTime).toBe(8);
    const notice = await Notification.findOne({ userId: user._id, type: "ATTENDANCE_ADJUSTED" });
    expect(notice).toBeTruthy();
    expect(notice.meta.attendanceId).toBe(attendance._id.toString());

    // Verify getAdjustmentHistory returns breakStart and breakEnd
    const histRes = createMockRes();
    await adjustmentRequestController.getAdjustmentHistory(
      { query: { employeeId: user._id.toString() } },
      histRes
    );
    expect(histRes.statusCode).toBe(200);
    expect(histRes.body.data[0].breakStart).toBe("13:00");
    expect(histRes.body.data[0].breakEnd).toBe("14:00");
  });

  test("adjusts break timing with seconds format in time strings", async () => {
    const user = await User.create({
      name: "Seconds Format Test",
      email: "seconds-adjustment-test@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const res = createMockRes();

    await adjustmentRequestController.putAttendanceAdjustment(
      {
        params: { employeeId: user._id.toString(), date: "2026-09-30" },
        body: {
          checkInTime: "09:00:00",
          checkOutTime: "18:00:00",
          breakStart: "13:00:00",
          breakEnd: "14:15:00",
          reason: "Seconds format test",
        },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    const attendance = await Attendance.findOne({ userId: user._id, date: "2026-09-30" });
    expect(attendance.totalBreakTime).toBe(75);
    expect(attendance.breaks[0].duration).toBe(75);
    expect(attendance.totalWorkTime).toBe(7.75);
  });
});

describe("Attendance detail timeline", () => {
  test("returns adjustment events and a timeline when check-in is missing", async () => {
    const user = await User.create({
      name: "Timeline Test",
      email: "timeline-test@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: "2026-10-16",
      status: "present",
      approvalStatus: "approved",
      checkOutTime: new Date("2026-10-16T12:30:00.000Z"),
      adjustmentReason: "Check-in was not recorded",
    });
    const res = createMockRes();

    await attendanceController.getAttendanceById(
      { params: { id: attendance._id.toString() } },
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.data.timelineSegments).toEqual([
      {
        type: "grey",
        label: "No check-in recorded",
        fromMinutes: 600,
        toMinutes: 1140,
      },
    ]);
    expect(res.body.data.timelineEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "check-out" }),
        expect.objectContaining({
          type: "adjustment",
          description: "Check-in was not recorded",
        }),
      ]),
    );
  });

  test("monthly and historical reads expose the approved adjusted attendance values", async () => {
    const user = await User.create({
      name: "Adjusted History Test",
      email: "adjusted-history-test@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const originalCheckInAt = new Date("2027-01-01T04:05:57.000Z");
    const approvedCheckInTime = new Date("2027-01-01T12:05:57.000Z");
    const checkOutTime = new Date("2027-01-01T13:35:00.000Z");
    await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: "2027-01-01",
      checkInAt: originalCheckInAt,
      checkInTime: originalCheckInAt,
      approvedCheckInTime,
      checkOutTime,
      totalBreakTime: 50,
      totalWorkTime: 1.48,
      status: "half-day",
      approvalStatus: "approved",
      isApproved: true,
      isAdjusted: true,
      adjustmentRevision: 1,
      adjustedAt: new Date("2027-01-02T00:00:00.000Z"),
      adjustmentReason: "Approved correction",
      breaks: [
        {
          startTime: new Date("2027-01-01T08:40:00.000Z"),
          endTime: new Date("2027-01-01T09:02:00.000Z"),
          duration: 22,
        },
        {
          startTime: new Date("2027-01-01T11:00:00.000Z"),
          endTime: new Date("2027-01-01T11:28:00.000Z"),
          duration: 28,
        },
      ],
    });

    const monthlyResponse = createMockRes();
    await attendanceController.getMonthlyAttendance(
      { params: { userId: user._id.toString(), month: "2027-01" } },
      monthlyResponse,
    );
    const monthlyRecord = monthlyResponse.body.data[0];
    expect(monthlyResponse.statusCode).toBe(200);
    expect(monthlyRecord.checkInAt).toEqual(approvedCheckInTime);
    expect(monthlyRecord.checkInTime).toEqual(approvedCheckInTime);
    expect(monthlyRecord.originalCheckInAt).toEqual(originalCheckInAt);
    expect(monthlyRecord.effectiveCheckOutAt).toEqual(checkOutTime);
    expect(monthlyRecord).toMatchObject({
      isAdjusted: true,
      effectiveStatus: "half-day",
      effectiveWorkMinutes: 89,
      effectiveBreakMinutes: 0,
      adjustmentRevision: 1,
    });
    expect(monthlyRecord.totalWorkTime).toBe(1.48);

    const historyResponse = createMockRes();
    await attendanceController.getMyAttendanceHistory(
      { params: { userId: user._id.toString() } },
      historyResponse,
    );
    expect(historyResponse.statusCode).toBe(200);
    expect(historyResponse.body.data[0].effectiveCheckInAt).toEqual(approvedCheckInTime);
    expect(historyResponse.body.data[0].effectiveWorkMinutes).toBe(89);
  });

  test("attendance recalculation and end-of-day checkout preserve approved corrections", async () => {
    const user = await User.create({
      name: "Adjusted Job Protection Test",
      email: "adjusted-job-protection@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const correctedCheckIn = new Date("2027-01-01T12:05:57.000Z");
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: "2027-01-01",
      checkInAt: new Date("2027-01-01T04:05:57.000Z"),
      checkInTime: correctedCheckIn,
      approvedCheckInTime: correctedCheckIn,
      status: "half-day",
      approvalStatus: "approved",
      isApproved: true,
      isAdjusted: true,
      adjustmentRevision: 1,
      adjustmentReason: "Approved correction",
      checkOutTime: null,
    });
    const recalculateResponse = createMockRes();

    await attendanceController.recalculateAllAttendance({}, recalculateResponse);
    await runEndOfDayAutoCheckout({ targetDate: "2027-01-01" });
    await attendanceController.executeAutoCheckout({
      attendanceId: attendance._id,
      userId: user._id,
    });

    const persisted = await Attendance.findById(attendance._id);
    expect(recalculateResponse.statusCode).toBe(200);
    expect(recalculateResponse.body.preservedAdjustmentCount).toBe(1);
    expect(persisted.status).toBe("half-day");
    expect(persisted.checkInTime).toEqual(correctedCheckIn);
    expect(persisted.checkOutTime).toBeNull();
  });
});

describe("Attendance amendments", () => {
  test("requires an authorized reviewer and applies an amendment only after approval", async () => {
    const company = await Company.create({ name: "Attendance Amendment Test" });
    const employee = await User.create({
      name: "Amendment Employee",
      email: "attendance-amendment-employee@example.com",
      phoneNumber: "9000000211",
      password: "Password123",
      role: "employee",
      companyId: company._id,
      isApproved: true,
    });
    const admin = await User.create({
      name: "Amendment Admin",
      email: "attendance-amendment-admin@example.com",
      phoneNumber: "9000000212",
      password: "Password123",
      role: "admin",
      companyId: company._id,
      isApproved: true,
    });
    const attendance = await Attendance.create({
      userId: employee._id,
      userType: "employee",
      date: "2026-10-12",
      checkInTime: new Date("2026-10-12T03:30:00.000Z"),
      checkOutTime: new Date("2026-10-12T12:30:00.000Z"),
      totalBreakTime: 60,
      totalWorkTime: 8,
      status: "present",
      approvalStatus: "approved",
    });

    const createRes = createMockRes();
    await attendanceAmendmentController.createAmendment(
      {
        user: { _id: employee._id },
        body: {
          attendanceId: attendance._id.toString(),
          reason: "Correcting a missed check-in entry",
          proposedValues: { checkInTime: "2026-10-12T03:45:00.000Z" },
        },
      },
      createRes,
    );
    expect(createRes.statusCode).toBe(201);
    expect((await Attendance.findById(attendance._id)).checkInTime.toISOString()).toBe("2026-10-12T03:30:00.000Z");

    const employeeApproveRes = createMockRes();
    await attendanceAmendmentController.approveAmendment(
      {
        user: { _id: employee._id },
        params: { amendmentId: createRes.body.data._id.toString() },
        body: {},
      },
      employeeApproveRes,
    );
    expect(employeeApproveRes.statusCode).toBe(403);

    const approveRes = createMockRes();
    await attendanceAmendmentController.approveAmendment(
      {
        user: { _id: admin._id },
        params: { amendmentId: createRes.body.data._id.toString() },
        body: { remarks: "Verified against source records" },
      },
      approveRes,
    );
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.body.data.status).toBe("APPROVED");
    const amendedAttendance = await Attendance.findById(attendance._id);
    expect(amendedAttendance.checkInTime.toISOString()).toBe("2026-10-12T03:45:00.000Z");
  });

  test("prevents amendments from changing an automatic geofence checkout", async () => {
    const company = await Company.create({ name: "Protected Geofence Amendment Test" });
    const employee = await User.create({
      name: "Geofence Amendment Employee",
      email: "geofence-amendment-employee@example.com",
      phoneNumber: "9000000213",
      password: "Password123",
      role: "employee",
      companyId: company._id,
      isApproved: true,
    });
    const attendance = await Attendance.create({
      userId: employee._id,
      userType: "employee",
      date: "2026-10-12",
      checkInTime: new Date("2026-10-12T03:30:00.000Z"),
      checkOutTime: new Date("2026-10-12T12:30:00.000Z"),
      checkoutType: "OUTSIDE_GEOFENCE",
      isAutoCheckout: true,
      approvalStatus: "approved",
    });
    const res = createMockRes();
    await attendanceAmendmentController.createAmendment(
      {
        user: { _id: employee._id },
        body: {
          attendanceId: attendance._id.toString(),
          reason: "Correction request",
          proposedValues: { checkOutTime: "2026-10-12T12:45:00.000Z" },
        },
      },
      res,
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.errorCode).toBe("GEOFENCE_CHECKOUT_PROTECTED");
    expect(await AttendanceAmendment.countDocuments()).toBe(0);
  });

  test("rejects amendments when the attendance record changed after submission", async () => {
    const company = await Company.create({ name: "Attendance Amendment Concurrency Test" });
    const employee = await User.create({
      name: "Concurrency Employee",
      email: "attendance-amendment-concurrency-employee@example.com",
      phoneNumber: "9000000215",
      password: "Password123",
      role: "employee",
      companyId: company._id,
      isApproved: true,
    });
    const admin = await User.create({
      name: "Concurrency Admin",
      email: "attendance-amendment-concurrency-admin@example.com",
      phoneNumber: "9000000216",
      password: "Password123",
      role: "admin",
      companyId: company._id,
      isApproved: true,
    });
    const attendance = await Attendance.create({
      userId: employee._id,
      userType: "employee",
      date: "2026-10-12",
      checkInTime: new Date("2026-10-12T03:30:00.000Z"),
      checkOutTime: new Date("2026-10-12T12:30:00.000Z"),
      totalBreakTime: 60,
      approvalStatus: "approved",
    });
    const createRes = createMockRes();
    await attendanceAmendmentController.createAmendment(
      {
        user: { _id: employee._id },
        body: {
          attendanceId: attendance._id.toString(),
          reason: "Correcting a missed check-in entry",
          proposedValues: { checkInTime: "2026-10-12T03:45:00.000Z" },
        },
      },
      createRes,
    );
    expect(createRes.statusCode).toBe(201);

    await Attendance.updateOne(
      { _id: attendance._id },
      { $set: { adjustmentReason: "Updated by another approved workflow" } },
    );
    const staleRes = createMockRes();
    await attendanceAmendmentController.approveAmendment(
      {
        user: { _id: admin._id },
        params: { amendmentId: createRes.body.data._id.toString() },
        body: {},
      },
      staleRes,
    );
    expect(staleRes.statusCode).toBe(409);
    expect(staleRes.body.errorCode).toBe("STALE_ATTENDANCE");
    expect((await AttendanceAmendment.findById(createRes.body.data._id)).status).toBe("CONFLICT");
  });

  test("allows only one concurrent approval to claim a pending amendment", async () => {
    const company = await Company.create({ name: "Attendance Amendment Decision Race Test" });
    const employee = await User.create({
      name: "Decision Race Employee",
      email: "attendance-amendment-race-employee@example.com",
      phoneNumber: "9000000217",
      password: "Password123",
      role: "employee",
      companyId: company._id,
      isApproved: true,
    });
    const admin = await User.create({
      name: "Decision Race Admin",
      email: "attendance-amendment-race-admin@example.com",
      phoneNumber: "9000000218",
      password: "Password123",
      role: "admin",
      companyId: company._id,
      isApproved: true,
    });
    const attendance = await Attendance.create({
      userId: employee._id,
      userType: "employee",
      date: "2026-10-11",
      checkInTime: new Date("2026-10-11T03:30:00.000Z"),
      checkOutTime: new Date("2026-10-11T12:30:00.000Z"),
      totalBreakTime: 60,
      approvalStatus: "approved",
    });
    const createRes = createMockRes();
    await attendanceAmendmentController.createAmendment(
      {
        user: { _id: employee._id },
        body: {
          attendanceId: attendance._id.toString(),
          reason: "Correcting a missed check-in entry",
          proposedValues: { checkInTime: "2026-10-11T03:45:00.000Z" },
        },
      },
      createRes,
    );
    expect(createRes.statusCode).toBe(201);

    const makeRequest = () => ({
      user: { _id: admin._id },
      params: { amendmentId: createRes.body.data._id.toString() },
      body: {},
    });
    const firstRes = createMockRes();
    const secondRes = createMockRes();
    await Promise.all([
      attendanceAmendmentController.approveAmendment(makeRequest(), firstRes),
      attendanceAmendmentController.approveAmendment(makeRequest(), secondRes),
    ]);
    expect([firstRes.statusCode, secondRes.statusCode].sort()).toEqual([200, 409]);
    expect((await AttendanceAmendment.findById(createRes.body.data._id)).status).toBe("APPROVED");
  });

  test("protects legacy immediate adjustment endpoints", async () => {
    const employee = await User.create({
      name: "Legacy Adjustment Employee",
      email: "legacy-adjustment-employee@example.com",
      phoneNumber: "9000000214",
      password: "Password123",
      role: "employee",
      isApproved: true,
      isActive: true,
    });
    const app = express();
    app.use(express.json());
    app.use("/api/adjustment", adjustmentRequestRoutes);
    const token = generateAccessToken({ userId: employee._id.toString(), role: "employee" });

    const unauthenticated = await request(app).post("/api/adjustment/update").send({});
    expect(unauthenticated.status).toBe(401);
    const employeeResponse = await request(app)
      .post("/api/adjustment/update")
      .set("Authorization", `Bearer ${token}`)
      .send({});
    expect(employeeResponse.status).toBe(403);
  });
});

describe("Attendance approval authorization", () => {
  test("accepts login access tokens for admins and rejects body-supplied approver identities", async () => {
    const admin = await User.create({
      name: "Attendance Admin",
      email: "attendance-admin@example.com",
      phoneNumber: "9000000101",
      password: "Password123",
      role: "admin",
      isApproved: true,
      isActive: true,
    });
    const employee = await User.create({
      name: "Attendance Employee",
      email: "attendance-employee@example.com",
      phoneNumber: "9000000102",
      password: "Password123",
      role: "employee",
      isApproved: true,
      isActive: true,
    });
    const priya = await User.create({
      name: "Priya",
      email: "priya-attendance@example.com",
      phoneNumber: "9000000103",
      password: "Password123",
      role: "employee",
      isApproved: true,
      isActive: true,
    });
    const approvalRecord = await Attendance.create({
      userId: employee._id,
      userType: "employee",
      date: "2026-10-14",
      checkInTime: new Date("2026-10-14T04:30:00.000Z"),
    });
    const priyaAttendance = await Attendance.create({
      userId: priya._id,
      userType: "employee",
      date: "2026-10-14",
      checkInTime: new Date("2026-10-14T04:30:00.000Z"),
    });
    const rejectionRecord = await Attendance.create({
      userId: employee._id,
      userType: "employee",
      date: "2026-10-13",
      checkInTime: new Date("2026-10-13T04:30:00.000Z"),
    });
    const app = express();
    app.use(express.json());
    app.use("/api/attendance", attendanceRoutes);

    const employeeToken = generateAccessToken({
      userId: employee._id.toString(),
      role: employee.role,
    });
    const adminToken = generateAccessToken({
      userId: admin._id.toString(),
      role: admin.role,
    });

    const unauthorizedApproval = await request(app)
      .post("/api/attendance/approve")
      .set("Authorization", `Bearer ${employeeToken}`)
      .send({ attendanceId: approvalRecord._id, approvedBy: admin._id });
    expect(unauthorizedApproval.status).toBe(403);

    const hrRoleRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const hrRoleNext = jest.fn();
    await authorizeRoles("admin", "hr", "team lead")(
      { user: { role: "HR Manager" } },
      hrRoleRes,
      hrRoleNext,
    );
    expect(hrRoleNext).toHaveBeenCalledTimes(1);

    const approval = await request(app)
      .post("/api/attendance/approve")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ attendanceId: approvalRecord._id });
    expect(approval.status).toBe(200);
    expect(approval.body.success).toBe(true);
    const approvedAttendance = await Attendance.findById(approvalRecord._id);
    expect(approvedAttendance.approvedBy.toString()).toBe(admin._id.toString());
    const approvedNotice = await Notification.findOne({ userId: employee._id, type: "ATTENDANCE_APPROVED" });
    expect(approvedNotice.meta).toMatchObject({ attendanceId: approvalRecord._id.toString(), status: "approved" });
    expect(await Notification.countDocuments({ userId: admin._id, type: "ATTENDANCE_APPROVED" })).toBe(0);
    const unchangedPriyaAttendance = await Attendance.findById(priyaAttendance._id);
    expect(unchangedPriyaAttendance.approvalStatus).toBe("pending");
    expect(unchangedPriyaAttendance.approvedBy).toBeUndefined();

    const rejection = await request(app)
      .post("/api/attendance/reject")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        attendanceId: rejectionRecord._id,
        reason: "Incorrect check-in details",
      });
    expect(rejection.status).toBe(200);
    expect(rejection.body.data.approvalStatus).toBe("rejected");
    const rejectedNotice = await Notification.findOne({ userId: employee._id, type: "ATTENDANCE_REJECTED" });
    expect(rejectedNotice.meta).toMatchObject({ attendanceId: rejectionRecord._id.toString(), status: "rejected", reason: "Incorrect check-in details" });
  });
});

describe("Attendance request ownership", () => {
  test("does not auto-approve an on-time check-in without verified app attestation", async () => {
    const RealDate = global.Date;
    class MockDate extends RealDate {
      constructor(...args) {
        if (args.length > 0) {
          return new RealDate(...args);
        }
        return new RealDate("2026-10-14T10:05:00+05:30");
      }
      static now() {
        return new RealDate("2026-10-14T10:05:00+05:30").getTime();
      }
    }
    global.Date = MockDate;

    try {
      const user = await User.create({
        name: "Auto Approved User",
        email: "auto-approved-owner@example.com",
        phoneNumber: "9000000106",
        password: "Password123",
        role: "employee",
        isApproved: true,
      });
      const officeCoords = {
        latitude: OFFICE_LOCATION.latitude,
        longitude: OFFICE_LOCATION.longitude,
      };
      const checkInRes = createMockRes();
      await attendanceController.checkIn(
        {
          user: { _id: user._id },
          body: {
            userId: user._id.toString(),
            ...officeCoords,
          },
        },
        checkInRes
      );

      expect(checkInRes.statusCode).toBe(201);
      expect(checkInRes.body.data.approvalStatus).toBe("pending");
      expect(checkInRes.body.data.autoApproved).toBe(false);

      const attendance = await Attendance.findOne({ userId: user._id, date: getToday() });
      expect(attendance.approvalStatus).toBe("pending");
      expect(attendance.autoApproved).toBe(false);
    } finally {
      global.Date = RealDate;
    }
  });

  test("keeps a web check-in pending even when request fields claim it is mobile", async () => {
    const user = await User.create({
      name: "Unverified Mobile Claim",
      email: "unverified-mobile-claim@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const app = express();
    app.use(express.json());
    app.use("/api/attendance", attendanceRoutes);

    const response = await request(app)
      .post("/api/attendance/check-in")
      .set("Authorization", `Bearer ${generateAccessToken({ userId: user._id.toString() })}`)
      .set("x-client-platform", "android_app")
      .send({
        clientPlatform: "ios_app",
        latitude: OFFICE_LOCATION.latitude,
        longitude: OFFICE_LOCATION.longitude,
      });

    expect(response.status).toBe(201);
    expect(response.body.data.approvalStatus).toBe("pending");
    expect(response.body.data.autoApproved).toBe(false);
    expect(verifyAppCheckToken).not.toHaveBeenCalled();
  });

  test("requires approval for a web check-in even if the request has an App Check token", async () => {
    const RealDate = global.Date;
    const originalAndroidAppIds = env.FIREBASE_ANDROID_APP_IDS;
    const originalIOSAppIds = env.FIREBASE_IOS_APP_IDS;
    class MockDate extends RealDate {
      constructor(...args) {
        if (args.length > 0) {
          return new RealDate(...args);
        }
        return new RealDate("2026-10-14T10:05:00+05:30");
      }
      static now() {
        return new RealDate("2026-10-14T10:05:00+05:30").getTime();
      }
    }

    global.Date = MockDate;
    env.FIREBASE_ANDROID_APP_IDS = "1:123456:android:approved-app";
    env.FIREBASE_IOS_APP_IDS = "";
    verifyAppCheckToken.mockResolvedValue({
      app_id: "1:123456:android:approved-app",
    });

    try {
      const user = await User.create({
        name: "Verified Mobile App User",
        email: "verified-mobile-app@example.com",
        password: "Password123",
        role: "employee",
        isApproved: true,
      });
      const app = express();
      app.use(express.json());
      app.use("/api/attendance", attendanceRoutes);

      const response = await request(app)
        .post("/api/attendance/check-in")
        .set("Authorization", `Bearer ${generateAccessToken({ userId: user._id.toString() })}`)
        .set("X-Firebase-AppCheck", "verified-app-check-token")
        .set("x-client-platform", "web")
        .send({
          latitude: OFFICE_LOCATION.latitude,
          longitude: OFFICE_LOCATION.longitude,
        });

      expect(response.status).toBe(201);
      expect(response.body.data.approvalStatus).toBe("pending");
      expect(response.body.data.autoApproved).toBe(false);
      expect(verifyAppCheckToken).toHaveBeenCalledWith("verified-app-check-token");

      const attendance = await Attendance.findOne({ userId: user._id, date: getToday() });
      expect(attendance.approvalStatus).toBe("pending");
      expect(attendance.autoApproved).toBe(false);
    } finally {
      global.Date = RealDate;
      env.FIREBASE_ANDROID_APP_IDS = originalAndroidAppIds;
      env.FIREBASE_IOS_APP_IDS = originalIOSAppIds;
      verifyAppCheckToken.mockReset();
    }
  });

  test("auto-approves an on-time App Check-verified mobile check-in", async () => {
    const RealDate = global.Date;
    const originalAndroidAppIds = env.FIREBASE_ANDROID_APP_IDS;
    const originalIOSAppIds = env.FIREBASE_IOS_APP_IDS;
    class MockDate extends RealDate {
      constructor(...args) {
        if (args.length > 0) {
          return new RealDate(...args);
        }
        return new RealDate("2026-10-14T10:05:00+05:30");
      }
      static now() {
        return new RealDate("2026-10-14T10:05:00+05:30").getTime();
      }
    }

    global.Date = MockDate;
    env.FIREBASE_ANDROID_APP_IDS = "1:123456:android:approved-app";
    env.FIREBASE_IOS_APP_IDS = "";
    verifyAppCheckToken.mockResolvedValue({
      app_id: "1:123456:android:approved-app",
    });

    try {
      const user = await User.create({
        name: "Mobile Auto Approval User",
        email: "mobile-auto-approval@example.com",
        password: "Password123",
        role: "employee",
        isApproved: true,
      });
      await AttendanceSettings.deleteMany({});
      await saveAttendanceRules(
        {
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
        },
        user._id
      );

      const app = express();
      app.use(express.json());
      app.use("/api/attendance", attendanceRoutes);

      const response = await request(app)
        .post("/api/attendance/check-in")
        .set("Authorization", `Bearer ${generateAccessToken({ userId: user._id.toString() })}`)
        .set("X-Firebase-AppCheck", "verified-app-check-token")
        .set("x-client-platform", "android_app")
        .send({
          latitude: OFFICE_LOCATION.latitude,
          longitude: OFFICE_LOCATION.longitude,
        });

      expect(response.status).toBe(201);
      expect(response.body.data.approvalStatus).toBe("approved");
      expect(response.body.data.autoApproved).toBe(true);

      const attendance = await Attendance.findOne({ userId: user._id, date: getToday() });
      expect(attendance.approvalStatus).toBe("approved");
      expect(attendance.autoApproved).toBe(true);
    } finally {
      global.Date = RealDate;
      env.FIREBASE_ANDROID_APP_IDS = originalAndroidAppIds;
      env.FIREBASE_IOS_APP_IDS = originalIOSAppIds;
      verifyAppCheckToken.mockReset();
    }
  });

  test("creates a pending check-in only for the authenticated user", async () => {
    const kuresh = await User.create({
      name: "Kuresh",
      email: "kuresh-owner@example.com",
      phoneNumber: "9000000104",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const priya = await User.create({
      name: "Priya",
      email: "priya-owner@example.com",
      phoneNumber: "9000000105",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const officeCoords = {
      latitude: OFFICE_LOCATION.latitude,
      longitude: OFFICE_LOCATION.longitude,
    };
    const mismatchRes = createMockRes();

    await attendanceController.checkIn(
      {
        user: { _id: kuresh._id },
        body: {
          userId: priya._id.toString(),
          ...officeCoords,
        },
      },
      mismatchRes
    );

    expect(mismatchRes.statusCode).toBe(403);
    expect(await Attendance.countDocuments({ date: getToday() })).toBe(0);

    const checkInRes = createMockRes();
    await attendanceController.checkIn(
      {
        user: { _id: kuresh._id },
        body: {
          userId: kuresh._id.toString(),
          ...officeCoords,
        },
      },
      checkInRes
    );

    expect(checkInRes.statusCode).toBe(201);
    expect(checkInRes.body.data.approvalStatus).toBe("pending");
    expect(await Attendance.countDocuments({ date: getToday() })).toBe(1);
    expect(await Attendance.findOne({ userId: priya._id, date: getToday() })).toBeNull();
    const checkInNotice = await Notification.findOne({ userId: kuresh._id, type: "ATTENDANCE_CHECK_IN" });
    expect(checkInNotice.meta.status).toBe("pending");
    expect(await Notification.countDocuments({ userId: priya._id })).toBe(0);
  });
});

describe("Complete Attendance Flow (Check-In, Break-In, Break-Out, Check-Out, 1h Overdue)", () => {
  test("1. Complete attendance flow: Check-in -> Break-in -> Break-out (>1 hour overdue) -> Check-out", async () => {
    // 1. Create employee
    const user = await User.create({
      name: "Kuresh",
      email: "kuresh@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    const officeCoords = {
      latitude: OFFICE_LOCATION.latitude,
      longitude: OFFICE_LOCATION.longitude,
    };

    // 2. Check-In
    const checkInReq = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...officeCoords,
      },
    };
    const checkInRes = createMockRes();
    await attendanceController.checkIn(checkInReq, checkInRes);

    expect(checkInRes.statusCode).toBe(201);
    expect(checkInRes.body.success).toBe(true);

    // Approve check-in so break can proceed
    const att = await Attendance.findOne({ userId: user._id, date: getToday() });
    expect(checkInRes.body.data.checkInAt).toEqual(att.checkInAt);
    expect(checkInRes.body.data.approvedCheckInTime).toBeNull();
    expect(checkInRes.body.timerStartTime).toBeNull();
    att.approvalStatus = "approved";
    await att.save();

    // 3. Break-In (Start Break)
    const breakInReq = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...officeCoords,
      },
    };
    const breakInRes = createMockRes();
    await attendanceController.startBreak(breakInReq, breakInRes);

    expect(breakInRes.statusCode).toBe(200);
    expect(breakInRes.body.success).toBe(true);
    expect(breakInRes.body.isOnBreak).toBe(true);
    expect(breakInRes.body.data.checkInAt).toEqual(att.checkInAt);
    expect(breakInRes.body.data.breaks).toHaveLength(1);

    // 4. Simulate break lasting 75 minutes (> 1 hour / 60 minutes)
    const attOnBreak = await Attendance.findOne({ userId: user._id, date: getToday() });
    const seventyFiveMinAgo = new Date(Date.now() - 75 * 60 * 1000);
    attOnBreak.breaks[0].startTime = seventyFiveMinAgo;
    await attOnBreak.save();

    // 5. Break Status check while break is 75 mins
    const statusReq = {
      user: { _id: user._id },
      query: { userId: user._id.toString() },
    };
    const statusRes = createMockRes();
    await attendanceController.getBreakStatus(statusReq, statusRes);

    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.body.breakTimer.isOverdue).toBe(true);
    expect(statusRes.body.breakTimer.status).toBe("break_time_exceeded");
    expect(statusRes.body.breakTimer.overdueMinutes).toBeGreaterThanOrEqual(14);
    expect(statusRes.body.breakTimer.showPopup).toBe(true);
    expect(statusRes.body.breakTimer.popupType).toBe("overdue");

    // 6. Break-Out (End Break) after 1 hour+
    const breakOutReq = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...officeCoords,
      },
    };
    const breakOutRes = createMockRes();
    await attendanceController.endBreak(breakOutReq, breakOutRes);

    expect(breakOutRes.statusCode).toBe(200);
    expect(breakOutRes.body.success).toBe(true);
    expect(breakOutRes.body.isOverdue).toBe(true);
    expect(breakOutRes.body.overdueMinutes).toBeGreaterThanOrEqual(14);
    expect(breakOutRes.body.warning).toContain("1 hour");
    expect(breakOutRes.body.data.checkInAt).toEqual(att.checkInAt);
    expect(breakOutRes.body.data.breaks[0].endTime).toBeTruthy();

    // 7. Check-Out
    const checkOutReq = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...officeCoords,
      },
    };
    const checkOutRes = createMockRes();
    await attendanceController.checkOut(checkOutReq, checkOutRes);

    expect(checkOutRes.statusCode).toBe(200);
    expect(checkOutRes.body.success).toBe(true);
    expect(checkOutRes.body.isBreakOverdue).toBe(true);
    expect(checkOutRes.body.overdueBreakMinutes).toBeGreaterThanOrEqual(14);
    expect(checkOutRes.body.data.checkInAt).toEqual(att.checkInAt);
    expect(checkOutRes.body.data.checkOutTime).toBeTruthy();
    expect(checkOutRes.body.data.breaks[0].endTime).toBeTruthy();

    const finalAtt = await Attendance.findOne({ userId: user._id, date: getToday() });
    expect(finalAtt.checkOutTime).not.toBeNull();
    expect(finalAtt.isBreakOverdue).toBe(true);
    const checkOutNotice = await Notification.findOne({ userId: user._id, type: "ATTENDANCE_CHECK_OUT" });
    expect(checkOutNotice.meta).toMatchObject({ attendanceId: finalAtt._id.toString(), status: finalAtt.status });
  });

  test("2. Flow validations: prevents double check-in, duplicate break-in, and break-out without break", async () => {
    const user = await User.create({
      name: "Hetvi",
      email: "hetvi@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    const officeCoords = {
      latitude: OFFICE_LOCATION.latitude,
      longitude: OFFICE_LOCATION.longitude,
    };

    // Attempt break without check-in
    const breakWithoutCheckinRes = createMockRes();
    await attendanceController.startBreak(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...officeCoords } },
      breakWithoutCheckinRes
    );
    expect(breakWithoutCheckinRes.statusCode).toBe(404);

    // Initial check-in
    const checkInRes = createMockRes();
    await attendanceController.checkIn(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...officeCoords } },
      checkInRes
    );
    expect(checkInRes.statusCode).toBe(201);

    // Attempt duplicate check-in
    const dupCheckInRes = createMockRes();
    await attendanceController.checkIn(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...officeCoords } },
      dupCheckInRes
    );
    expect(dupCheckInRes.statusCode).toBe(200);
    expect(dupCheckInRes.body.idempotent).toBe(true);

    // Approve attendance
    await Attendance.updateOne({ userId: user._id, date: getToday() }, { approvalStatus: "approved" });

    // Start break
    const break1Res = createMockRes();
    await attendanceController.startBreak(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...officeCoords } },
      break1Res
    );
    expect(break1Res.statusCode).toBe(200);

    // Attempt second break without ending first
    const break2Res = createMockRes();
    await attendanceController.startBreak(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...officeCoords } },
      break2Res
    );
    expect(break2Res.statusCode).toBe(400);
    expect(break2Res.body.message).toContain("Break already started");

    // End break
    const endBreakRes = createMockRes();
    await attendanceController.endBreak(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...officeCoords } },
      endBreakRes
    );
    expect(endBreakRes.statusCode).toBe(200);

    // Attempt second break-out without active break
    const endBreak2Res = createMockRes();
    await attendanceController.endBreak(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...officeCoords } },
      endBreak2Res
    );
    expect(endBreak2Res.statusCode).toBe(400);
    expect(endBreak2Res.body.message).toContain("No active break found");

    // Check-out
    const checkOutRes = createMockRes();
    await attendanceController.checkOut(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...officeCoords } },
      checkOutRes
    );
    expect(checkOutRes.statusCode).toBe(200);

    // Attempt check-in after check-out
    const postCheckoutCheckinRes = createMockRes();
    await attendanceController.checkIn(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...officeCoords } },
      postCheckoutCheckinRes
    );
    expect(postCheckoutCheckinRes.statusCode).toBe(400);
    expect(postCheckoutCheckinRes.body.message.toLowerCase()).toContain("already checked out");
  });
});

describe("Web and mobile attendance GPS behavior", () => {
  test("outside-geofence checkout cannot bypass location verification via checkout API", async () => {
    const user = await User.create({
      name: "Offline Checkout Test",
      email: "offline-checkout@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const priorDate = getToday(new Date(Date.now() - 24 * 60 * 60 * 1000));
    const currentDate = getToday();
    const priorCheckIn = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const actualExit = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: priorDate,
      checkInTime: priorCheckIn,
      approvalStatus: "approved",
      breaks: [{
        startTime: new Date(actualExit.getTime() - 10 * 60 * 1000),
      }],
    });
    const currentAttendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: currentDate,
      checkInTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
      approvalStatus: "approved",
    });
    const request = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        date: priorDate,
        checkoutType: "OUTSIDE_GEOFENCE",
        checkoutTime: actualExit.toISOString(),
        latitude: OFFICE_LOCATION.latitude + 0.003,
        longitude: OFFICE_LOCATION.longitude,
        accuracy: 18.5,
        remarks: "Background geofence exit",
      },
    };

    const firstResponse = createMockRes();
    await attendanceController.checkOut(request, firstResponse);
    expect(firstResponse.statusCode).toBe(409);
    expect(firstResponse.body.errorCode).toBe("GEOFENCE_VERIFICATION_REQUIRED");
    const savedAttendance = await Attendance.findById(attendance._id);
    expect(savedAttendance.checkOutTime).toBeFalsy();
    expect(savedAttendance.checkoutType).toBeFalsy();
    expect(savedAttendance.breaks[0].endTime).toBeFalsy();
    expect((await Attendance.findById(currentAttendance._id)).checkOutTime).toBeFalsy();

    const retryResponse = createMockRes();
    await attendanceController.checkOut(request, retryResponse);
    expect(retryResponse.statusCode).toBe(409);
    expect(retryResponse.body.errorCode).toBe("GEOFENCE_VERIFICATION_REQUIRED");
  });

  test("checkout rejects invalid or excessively future client timestamps", async () => {
    const user = await User.create({
      name: "Invalid Checkout Time Test",
      email: "invalid-checkout-time@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const date = getToday();
    await Attendance.create({
      userId: user._id,
      userType: "employee",
      date,
      checkInTime: new Date(Date.now() - 60 * 60 * 1000),
      approvalStatus: "approved",
    });
    const res = createMockRes();
    await attendanceController.checkOut(
      {
        user: { _id: user._id },
        body: {
          userId: user._id.toString(),
          date,
          checkoutType: "MANUAL",
          checkoutTime: new Date(Date.now() + 6 * 60 * 1000).toISOString(),
          latitude: OFFICE_LOCATION.latitude + 0.003,
          longitude: OFFICE_LOCATION.longitude,
        },
      },
      res
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toContain("5 minutes");
  });

  test("web manual attendance flow succeeds without coordinates", async () => {
    const user = await User.create({
      name: "Web GPS Exemption Test",
      email: "web-gps-exemption@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const makeRequest = (body = {}) => ({
      user: { _id: user._id },
      headers: { "x-client-platform": "web" },
      body: {
        userId: user._id.toString(),
        latitude: OFFICE_LOCATION.latitude + 0.01,
        longitude: OFFICE_LOCATION.longitude,
        ...body,
      },
    });

    const checkInRes = createMockRes();
    await attendanceController.checkIn(makeRequest(), checkInRes);
    expect(checkInRes.statusCode).toBe(201);
    expect(checkInRes.body.data.approvalStatus).toBe("pending");
    const geofenceStatusRes = createMockRes();
    await attendanceController.checkLocationGeofence(
      makeRequest({ isOutside: true, immediate: true }),
      geofenceStatusRes
    );
    expect(geofenceStatusRes.statusCode).toBe(200);
    expect(geofenceStatusRes.body.geofenceEnabled).toBe(false);
    await Attendance.updateOne(
      { userId: user._id, date: getToday() },
      { approvalStatus: "approved" }
    );

    const breakStartRes = createMockRes();
    await attendanceController.startBreak(makeRequest(), breakStartRes);
    expect(breakStartRes.statusCode).toBe(200);

    const breakEndRes = createMockRes();
    await attendanceController.endBreak(makeRequest(), breakEndRes);
    expect(breakEndRes.statusCode).toBe(200);
    expect(breakEndRes.body.autoCheckedOut).not.toBe(true);

    const checkOutRes = createMockRes();
    await attendanceController.checkOut(
      makeRequest({ checkoutType: "MANUAL" }),
      checkOutRes
    );
    expect(checkOutRes.statusCode).toBe(200);

    const attendance = await Attendance.findOne({ userId: user._id, date: getToday() });
    expect(attendance.checkInLocation.latitude).toBeNull();
    expect(attendance.checkInLocation.longitude).toBeNull();
    expect(attendance.breaks[0].startLocation.latitude).toBeNull();
    expect(attendance.breaks[0].endLocation.longitude).toBeNull();
    expect(attendance.checkOutLocation.latitude).toBeNull();
    expect(attendance.checkOutLocation.longitude).toBeNull();
  });

  test("mobile manual attendance still requires and validates GPS for check-in, break start, and checkout", async () => {
    const user = await User.create({
      name: "Mobile GPS Preservation Test",
      email: "mobile-gps-preservation@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const officeCoords = {
      latitude: OFFICE_LOCATION.latitude,
      longitude: OFFICE_LOCATION.longitude,
    };
    const outsideCoords = {
      latitude: OFFICE_LOCATION.latitude + 0.01,
      longitude: OFFICE_LOCATION.longitude,
    };
    const makeRequest = (body = {}) => ({
      user: { _id: user._id },
      headers: { "x-client-platform": "android_app" },
      body: { userId: user._id.toString(), ...body },
    });

    const missingCheckInCoords = createMockRes();
    await attendanceController.checkIn(makeRequest(), missingCheckInCoords);
    expect(missingCheckInCoords.statusCode).toBe(400);

    const outsideCheckInCoords = createMockRes();
    await attendanceController.checkIn(makeRequest(outsideCoords), outsideCheckInCoords);
    expect(outsideCheckInCoords.statusCode).toBe(400);

    const checkInRes = createMockRes();
    await attendanceController.checkIn(makeRequest(officeCoords), checkInRes);
    expect(checkInRes.statusCode).toBe(201);
    await Attendance.updateOne(
      { userId: user._id, date: getToday() },
      { approvalStatus: "approved" }
    );

    const missingBreakCoords = createMockRes();
    await attendanceController.startBreak(makeRequest(), missingBreakCoords);
    expect(missingBreakCoords.statusCode).toBe(400);

    const outsideBreakCoords = createMockRes();
    await attendanceController.startBreak(makeRequest(outsideCoords), outsideBreakCoords);
    expect(outsideBreakCoords.statusCode).toBe(400);

    const breakStartRes = createMockRes();
    await attendanceController.startBreak(makeRequest(officeCoords), breakStartRes);
    expect(breakStartRes.statusCode).toBe(200);

    const missingCheckoutCoords = createMockRes();
    await attendanceController.checkOut(
      makeRequest({ checkoutType: "MANUAL" }),
      missingCheckoutCoords
    );
    expect(missingCheckoutCoords.statusCode).toBe(400);
    expect(missingCheckoutCoords.body.message).toMatch(/coordinates|location/i);

    const outsideCheckoutCoords = createMockRes();
    await attendanceController.checkOut(
      makeRequest({ ...outsideCoords, checkoutType: "MANUAL" }),
      outsideCheckoutCoords
    );
    expect(outsideCheckoutCoords.statusCode).toBe(400);

    const breakEndRes = createMockRes();
    await attendanceController.endBreak(makeRequest(officeCoords), breakEndRes);
    expect(breakEndRes.statusCode).toBe(200);

    const checkOutRes = createMockRes();
    await attendanceController.checkOut(makeRequest(officeCoords), checkOutRes);
    expect(checkOutRes.statusCode).toBe(200);
  });

  test("active approved permission suppresses geofence checkout even when the device requests immediate checkout", async () => {
    const company = await Company.create({ name: "Geofence Permission Test" });
    const employee = await User.create({
      name: "Permission Employee",
      email: "permission-employee@example.com",
      phoneNumber: "5550100101",
      password: "Password123",
      role: "employee",
      companyId: company._id,
      isApproved: true,
    });
    const approver = await User.create({
      name: "Permission Admin",
      email: "permission-admin@example.com",
      phoneNumber: "5550100102",
      password: "Password123",
      role: "admin",
      companyId: company._id,
      isApproved: true,
    });
    const attendance = await Attendance.create({
      userId: employee._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(Date.now() - 60 * 60 * 1000),
      approvalStatus: "approved",
      sessionId: "permission-attendance-session",
      isActiveSession: true,
    });

    const createRes = createMockRes();
    await outsidePermissionController.createPermission(
      {
        user: { _id: employee._id },
        headers: { "x-client-platform": "android_app" },
        body: {
          startAt: new Date(Date.now() - 60 * 1000).toISOString(),
          endAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          reason: "Client visit",
          sessionId: attendance.sessionId,
        },
      },
      createRes
    );
    expect(createRes.statusCode).toBe(201);
    expect(createRes.body.data.source).toBe("MOBILE");

    const duplicateRes = createMockRes();
    await outsidePermissionController.createPermission(
      {
        user: { _id: employee._id },
        headers: { "x-client-platform": "web" },
        body: {
          startAt: new Date(Date.now() - 60 * 1000).toISOString(),
          endAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          reason: "Duplicate cross-platform request",
        },
      },
      duplicateRes
    );
    expect(duplicateRes.statusCode).toBe(409);
    expect(duplicateRes.body.errorCode).toBe("OVERLAPPING_PERMISSION");

    const selfApproveRes = createMockRes();
    await outsidePermissionController.approvePermission(
      {
        user: { _id: employee._id },
        params: { permissionId: createRes.body.data._id.toString() },
        body: {},
      },
      selfApproveRes
    );
    expect(selfApproveRes.statusCode).toBe(403);

    const approveRes = createMockRes();
    await outsidePermissionController.approvePermission(
      {
        user: { _id: approver._id },
        params: { permissionId: createRes.body.data._id.toString() },
        body: { remarks: "Approved" },
      },
      approveRes
    );
    expect(approveRes.statusCode).toBe(200);

    const geofenceRes = createMockRes();
    await attendanceController.checkLocationGeofence(
      {
        user: { _id: employee._id },
        headers: { "x-client-platform": "android_app" },
        query: {},
        body: {
          latitude: OFFICE_LOCATION.latitude + 0.01,
          longitude: OFFICE_LOCATION.longitude,
          immediate: true,
          consecutiveOutsideReadings: 100,
        },
      },
      geofenceRes
    );

    expect(geofenceRes.statusCode).toBe(200);
    expect(geofenceRes.body.autoCheckoutSuppressed).toBe(true);
    expect(geofenceRes.body.autoCheckedOut).toBe(false);
    expect((await Attendance.findById(attendance._id)).checkOutTime).toBeFalsy();

    const directCheckoutRes = createMockRes();
    await attendanceController.checkOut(
      {
        user: { _id: employee._id },
        headers: { "x-client-platform": "android_app" },
        body: {
          checkoutType: "OUTSIDE_GEOFENCE",
          latitude: OFFICE_LOCATION.latitude + 0.01,
          longitude: OFFICE_LOCATION.longitude,
        },
      },
      directCheckoutRes
    );
    expect(directCheckoutRes.statusCode).toBe(409);
    expect(directCheckoutRes.body.errorCode).toBe("GEOFENCE_VERIFICATION_REQUIRED");
    expect((await Attendance.findById(attendance._id)).checkOutTime).toBeFalsy();
  });

  test("pending permission does not suppress verification, but no fresh location means no checkout", async () => {
    const company = await Company.create({ name: "Pending Permission Test" });
    const employee = await User.create({
      name: "Pending Permission Employee",
      email: "pending-permission-employee@example.com",
      phoneNumber: "5550100103",
      password: "Password123",
      role: "employee",
      companyId: company._id,
      isApproved: true,
    });
    const attendance = await Attendance.create({
      userId: employee._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(Date.now() - 60 * 60 * 1000),
      approvalStatus: "approved",
      isActiveSession: true,
    });

    const createRes = createMockRes();
    await outsidePermissionController.createPermission(
      {
        user: { _id: employee._id },
        headers: { "x-client-platform": "web" },
        body: {
          startAt: new Date(Date.now() - 60 * 1000).toISOString(),
          endAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          reason: "Pending review",
        },
      },
      createRes
    );
    expect(createRes.statusCode).toBe(201);
    expect(createRes.body.data.status).toBe("PENDING");

    const geofenceRes = createMockRes();
    await attendanceController.checkLocationGeofence(
      {
        user: { _id: employee._id },
        headers: { "x-client-platform": "android_app" },
        query: {},
        body: {
          latitude: OFFICE_LOCATION.latitude + 0.01,
          longitude: OFFICE_LOCATION.longitude,
          immediate: true,
          delaySeconds: 0,
          consecutiveOutsideReadings: 100,
        },
      },
      geofenceRes
    );

    expect(geofenceRes.statusCode).toBe(200);
    expect(geofenceRes.body.autoCheckedOut).toBe(false);
    expect(geofenceRes.body.locationStatus).toBe("LOCATION_UNAVAILABLE");
    expect((await Attendance.findById(attendance._id)).checkOutTime).toBeFalsy();
  });

  test("history scopes employee and Admin/HR requests, filters statuses, paginates, and includes requester details", async () => {
    const company = await Company.create({ name: "Permission History Scope Test" });
    const otherCompany = await Company.create({ name: "Permission History Other Company" });
    const department = await Department.create({
      companyId: company._id,
      departmentName: "Operations",
    });
    const admin = await User.create({
      name: "History Admin",
      email: "permission-history-admin@example.com",
      phoneNumber: "5550100201",
      password: "Password123",
      role: "admin",
      companyId: company._id,
      isApproved: true,
    });
    const hr = await User.create({
      name: "History HR",
      email: "permission-history-hr@example.com",
      phoneNumber: "5550100202",
      password: "Password123",
      role: "hr",
      companyId: company._id,
      isApproved: true,
    });
    const employee = await User.create({
      name: "History Employee",
      email: "permission-history-employee@example.com",
      phoneNumber: "5550100203",
      password: "Password123",
      role: "employee",
      companyId: company._id,
      department: department._id.toString(),
      uniqueID: "EMP-HISTORY-1",
      isApproved: true,
    });
    const coworker = await User.create({
      name: "History Coworker",
      email: "permission-history-coworker@example.com",
      phoneNumber: "5550100204",
      password: "Password123",
      role: "employee",
      companyId: company._id,
      isApproved: true,
    });
    const otherEmployee = await User.create({
      name: "Other Company Employee",
      email: "other-permission-history-employee@example.com",
      phoneNumber: "5550100205",
      password: "Password123",
      role: "employee",
      companyId: otherCompany._id,
      isApproved: true,
    });
    const statuses = ["PENDING", "APPROVED", "REJECTED", "REVOKED", "EXPIRED", "CANCELLED"];
    const now = Date.now();
    await OutsideGeofencePermission.create([
      ...statuses.map((status, index) => ({
        employeeId: index < 4 ? employee._id : coworker._id,
        companyId: company._id,
        attendanceId: new mongoose.Types.ObjectId(),
        permissionDate: getToday(),
        startAt: new Date(now + 60 * 1000),
        endAt: new Date(now + 60 * 60 * 1000),
        requestedAt: new Date(now + index * 1000),
        reason: `${status} history test`,
        source: "MOBILE",
        status,
      })),
      {
        employeeId: otherEmployee._id,
        companyId: otherCompany._id,
        attendanceId: new mongoose.Types.ObjectId(),
        permissionDate: getToday(),
        startAt: new Date(now + 60 * 1000),
        endAt: new Date(now + 60 * 60 * 1000),
        reason: "Other company request",
        source: "MOBILE",
        status: "APPROVED",
      },
    ]);

    const adminRes = createMockRes();
    await outsidePermissionController.getMyPermissions(
      { user: { _id: admin._id }, query: { page: "2", limit: "2" } },
      adminRes
    );
    expect(adminRes.body.data).toMatchObject({ total: 6, page: 2, limit: 2 });
    expect(adminRes.body.data.items).toHaveLength(2);

    const hrRes = createMockRes();
    await outsidePermissionController.getMyPermissions(
      { user: { _id: hr._id }, query: { limit: "20" } },
      hrRes
    );
    expect(hrRes.body.data.total).toBe(6);
    const requester = hrRes.body.data.items.find(
      (item) => String(item.userId._id) === String(employee._id)
    ).userId;
    expect(requester).toMatchObject({
      name: "History Employee",
      firstName: "History",
      lastName: "Employee",
      uniqueID: "EMP-HISTORY-1",
      email: "permission-history-employee@example.com",
      department: "Operations",
    });

    const employeeRes = createMockRes();
    await outsidePermissionController.getMyPermissions(
      { user: { _id: employee._id }, query: {} },
      employeeRes
    );
    expect(employeeRes.body.data.total).toBe(4);
    expect(employeeRes.body.data.items.every(
      (item) => String(item.employeeId._id) === String(employee._id)
    )).toBe(true);

    for (const status of statuses) {
      const filterRes = createMockRes();
      await outsidePermissionController.getMyPermissions(
        { user: { _id: admin._id }, query: { status } },
        filterRes
      );
      expect(filterRes.body.data.total).toBe(1);
      expect(filterRes.body.data.items[0].status).toBe(status);
    }
  });

  test("approval, rejection, and revocation persist audit fields", async () => {
    const company = await Company.create({ name: "Permission Action Persistence Test" });
    const employee = await User.create({
      name: "Action Employee",
      email: "permission-action-employee@example.com",
      phoneNumber: "5550100206",
      password: "Password123",
      role: "employee",
      companyId: company._id,
      isApproved: true,
    });
    const approver = await User.create({
      name: "Action HR",
      email: "permission-action-hr@example.com",
      phoneNumber: "5550100207",
      password: "Password123",
      role: "hr",
      companyId: company._id,
      isApproved: true,
    });
    const attendance = await Attendance.create({
      userId: employee._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(),
      approvalStatus: "approved",
      isActiveSession: true,
    });
    const permissionData = {
      employeeId: employee._id,
      companyId: company._id,
      attendanceId: attendance._id,
      permissionDate: getToday(),
      startAt: new Date(Date.now() - 60 * 1000),
      endAt: new Date(Date.now() + 60 * 60 * 1000),
      reason: "Action persistence test",
      source: "MOBILE",
    };
    const [pendingApproval, pendingRejection, approvedRevocation] =
      await OutsideGeofencePermission.create([
        { ...permissionData, status: "PENDING" },
        { ...permissionData, status: "PENDING" },
        { ...permissionData, status: "APPROVED" },
      ]);

    const approveRes = createMockRes();
    await outsidePermissionController.approvePermission(
      {
        user: { _id: approver._id },
        params: { permissionId: pendingApproval._id.toString() },
        body: { remarks: "Approval audit note" },
      },
      approveRes
    );
    const approvedSaved = await OutsideGeofencePermission.findById(pendingApproval._id);
    expect(approvedSaved).toMatchObject({
      status: "APPROVED",
      approverRemarks: "Approval audit note",
      remarks: "Approval audit note",
    });
    expect(approvedSaved.approvedBy.toString()).toBe(approver._id.toString());
    expect(approvedSaved.approvedAt).toBeInstanceOf(Date);

    const rejectRes = createMockRes();
    await outsidePermissionController.rejectPermission(
      {
        user: { _id: approver._id },
        params: { permissionId: pendingRejection._id.toString() },
        body: { remarks: "Rejection audit note" },
      },
      rejectRes
    );
    const rejectedSaved = await OutsideGeofencePermission.findById(pendingRejection._id);
    expect(rejectedSaved).toMatchObject({
      status: "REJECTED",
      approverRemarks: "Rejection audit note",
      remarks: "Rejection audit note",
    });
    expect(rejectedSaved.rejectedBy.toString()).toBe(approver._id.toString());
    expect(rejectedSaved.rejectedAt).toBeInstanceOf(Date);

    const revokeRes = createMockRes();
    await outsidePermissionController.revokePermission(
      {
        user: { _id: approver._id },
        params: { permissionId: approvedRevocation._id.toString() },
        body: { reason: "Revocation audit reason" },
      },
      revokeRes
    );
    const revokedSaved = await OutsideGeofencePermission.findById(approvedRevocation._id);
    expect(revokedSaved).toMatchObject({
      status: "REVOKED",
      revocationReason: "Revocation audit reason",
    });
    expect(revokedSaved.revokedBy.toString()).toBe(approver._id.toString());
    expect(revokedSaved.revokedAt).toBeInstanceOf(Date);
  });

  test("expired permission history transitions without checking out the employee", async () => {
    const company = await Company.create({ name: "Expired Permission Test" });
    const employee = await User.create({
      name: "Expired Permission Employee",
      email: "expired-permission-employee@example.com",
      phoneNumber: "5550100104",
      password: "Password123",
      role: "employee",
      companyId: company._id,
      isApproved: true,
    });
    const attendance = await Attendance.create({
      userId: employee._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(Date.now() - 60 * 60 * 1000),
      approvalStatus: "approved",
      isActiveSession: true,
    });
    const expiredPermission = await OutsideGeofencePermission.create({
      employeeId: employee._id,
      companyId: company._id,
      attendanceId: attendance._id,
      permissionDate: getToday(),
      startAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      endAt: new Date(Date.now() - 60 * 60 * 1000),
      reason: "Expired permission",
      source: "WEB",
      status: "APPROVED",
    });

    const listRes = createMockRes();
    await outsidePermissionController.getMyPermissions(
      { user: { _id: employee._id }, query: {} },
      listRes
    );

    expect(listRes.statusCode).toBe(200);
    expect(listRes.body.data.items[0].status).toBe("EXPIRED");
    expect((await OutsideGeofencePermission.findById(expiredPermission._id)).status).toBe("EXPIRED");
    expect((await Attendance.findById(attendance._id)).checkOutTime).toBeFalsy();
  });

  test("permission approval and geofence auto checkout cannot both win the attendance race", async () => {
    const company = await Company.create({ name: "Permission Race Test" });
    const employee = await User.create({
      name: "Race Employee",
      email: "permission-race-employee@example.com",
      phoneNumber: "5550100105",
      password: "Password123",
      role: "employee",
      companyId: company._id,
      isApproved: true,
    });
    const approver = await User.create({
      name: "Race Admin",
      email: "permission-race-admin@example.com",
      phoneNumber: "5550100106",
      password: "Password123",
      role: "admin",
      companyId: company._id,
      isApproved: true,
    });
    const attendance = await Attendance.create({
      userId: employee._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(Date.now() - 60 * 60 * 1000),
      approvalStatus: "approved",
      isActiveSession: true,
    });
    const permission = await OutsideGeofencePermission.create({
      employeeId: employee._id,
      companyId: company._id,
      attendanceId: attendance._id,
      permissionDate: getToday(),
      startAt: new Date(Date.now() - 60 * 1000),
      endAt: new Date(Date.now() + 30 * 60 * 1000),
      reason: "Concurrent approval test",
      source: "MOBILE",
      status: "PENDING",
    });
    const approvalRes = createMockRes();

    await Promise.all([
      outsidePermissionController.approvePermission(
        {
          user: { _id: approver._id },
          params: { permissionId: permission._id.toString() },
          body: {},
        },
        approvalRes
      ),
      attendanceController.executeAutoCheckout({
        attendanceId: attendance._id,
        userId: employee._id,
        location: {
          latitude: OFFICE_LOCATION.latitude + 0.01,
          longitude: OFFICE_LOCATION.longitude,
          distance: 1112,
        },
        reason: "permission approval race",
      }),
    ]);

    const [savedPermission, savedAttendance] = await Promise.all([
      OutsideGeofencePermission.findById(permission._id),
      Attendance.findById(attendance._id),
    ]);
    expect(
      savedPermission.status === "APPROVED" && Boolean(savedAttendance.checkOutTime)
    ).toBe(false);
    expect(
      savedPermission.status === "APPROVED" || Boolean(savedAttendance.checkOutTime)
    ).toBe(true);
  });
});
