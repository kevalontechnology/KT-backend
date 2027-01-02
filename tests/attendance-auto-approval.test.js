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
const attendanceRoutes = require("../routes/attendanceRoutes");
const employeePanelController = require("../controllers/employeePanelController");
const env = require("../config/env");
const { verifyAppCheckToken } = require("../services/appCheck.service");
const { generateAccessToken } = require("../utils/jwt");
const { OFFICE_LOCATION } = require("../utils/geofence");
const { employeeRoom, setSocketServer } = require("../utils/notificationSocket");

jest.setTimeout(120000);

let mongoServer;
let originalAndroidAppIds;
let originalIOSAppIds;
let emittedEvents;

const setServerTime = (isoTime) => {
  const RealDate = global.Date;
  const fixedTime = new RealDate(isoTime);

  class MockDate extends RealDate {
    constructor(...args) {
      return args.length > 0 ? new RealDate(...args) : new RealDate(fixedTime);
    }

    static now() {
      return fixedTime.getTime();
    }
  }

  global.Date = MockDate;
  return () => {
    global.Date = RealDate;
  };
};

const checkInAt = async ({
  time,
  role = "employee",
  appId = "android-app-id",
  sendToken = true,
  clientPlatform = "android_app",
  autoApproveMobileCheckIns = true,
  autoApproveWebCheckIns = false,
  presentUntilTime = "10:10",
  lateFromTime = "10:11",
  legacyDefaultCheckIn = false,
}) => {
  const restoreDate = setServerTime(time);

  try {
    verifyAppCheckToken.mockResolvedValue({ appId });
    const user = await User.create({
      name: "Auto Approval Test",
      email: `auto-approval-${Date.now()}@example.com`,
      password: "Password123",
      role,
      isApproved: true,
    });

    await AttendanceSettings.create({
      key: "global",
      isActive: true,
      officeStartTime: "09:00",
      presentUntilTime,
      lateFromTime,
      halfDayFromTime: "11:00",
      absentFromTime: "12:00",
      officeEndTime: "19:00",
      presentHours: 8,
      halfDayHours: 4,
      breakLimit: 60,
      autoApproveMobileCheckIns,
      autoApproveWebCheckIns,
    });
    if (legacyDefaultCheckIn) {
      await Attendance.create({
        userId: user._id,
        userType: "employee",
        date: "2026-10-14",
        checkInTime: new Date("2026-10-14T04:30:00.000Z"),
        approvalStatus: "approved",
        isApproved: true,
        officeStartTime: "10:00",
      });
    }

    const testApp = express();
    testApp.use(express.json());
    testApp.use("/api/attendance", attendanceRoutes);
    const token = generateAccessToken({ userId: user._id.toString() });

    let checkInRequest = request(testApp)
      .post("/api/attendance/check-in")
      .set("Authorization", `Bearer ${token}`)
      .set("x-client-platform", clientPlatform)
      .send({
        latitude: OFFICE_LOCATION.latitude,
        longitude: OFFICE_LOCATION.longitude,
        clientPlatform: "android_app",
        isMobile: true,
        checkInAt: "2000-01-01T00:00:00.000Z",
        checkInTime: "2000-01-01T00:00:00.000Z",
      });

    if (sendToken) {
      checkInRequest = checkInRequest.set(
        "X-Firebase-AppCheck",
        "mock-app-check-token"
      );
    }

    const response = await checkInRequest;
    const retryResponse = await request(testApp)
      .post("/api/attendance/check-in")
      .set("Authorization", `Bearer ${token}`)
      .set("x-client-platform", clientPlatform)
      .send({
        latitude: OFFICE_LOCATION.latitude,
        longitude: OFFICE_LOCATION.longitude,
        clientPlatform: "android_app",
        isMobile: true,
        checkInAt: "2000-01-01T00:00:00.000Z",
        checkInTime: "2000-01-01T00:00:00.000Z",
      });
    const persisted = await Attendance.findOne({ userId: user._id });
    const historyResponse = await request(testApp)
      .get(`/api/attendance/history/${user._id}`)
      .set(
        "Authorization",
        `Bearer ${generateAccessToken({ userId: user._id.toString() })}`
      );
    const pendingResponse = await request(testApp)
      .get("/api/attendance/pending")
      .set(
        "Authorization",
        `Bearer ${generateAccessToken({ userId: user._id.toString() })}`
      );

    return {
      response,
      retryResponse,
      persisted,
      historyResponse,
      pendingResponse,
      user,
      testApp,
      token,
    };
  } finally {
    restoreDate();
  }
};

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({
    instance: { ip: "127.0.0.1" },
  });
  await mongoose.connect(mongoServer.getUri());
  originalAndroidAppIds = env.FIREBASE_ANDROID_APP_IDS;
  originalIOSAppIds = env.FIREBASE_IOS_APP_IDS;
  env.FIREBASE_ANDROID_APP_IDS = "android-app-id";
  env.FIREBASE_IOS_APP_IDS = "ios-app-id";

});

afterAll(async () => {
  setSocketServer(null);
  env.FIREBASE_ANDROID_APP_IDS = originalAndroidAppIds;
  env.FIREBASE_IOS_APP_IDS = originalIOSAppIds;
  await mongoose.disconnect();
  if (mongoServer) {
    await mongoServer.stop();
  }
});

beforeEach(async () => {
  verifyAppCheckToken.mockReset();
  emittedEvents = [];
  setSocketServer({
    to: (room) => ({
      emit: (eventName, payload) => emittedEvents.push({ room, eventName, payload }),
    }),
  });
  await Promise.all([
    Attendance.deleteMany({}),
    AttendanceSettings.deleteMany({}),
    User.deleteMany({}),
  ]);
});

describe("Mobile check-in auto-approval", () => {
  test("returns null punch times and zero work when no check-in exists", async () => {
    const restoreDate = setServerTime("2026-10-14T12:00:00+05:30");
    try {
      const user = await User.create({
        name: "No Check-in Test",
        email: "no-check-in@example.com",
        password: "Password123",
        role: "employee",
        isApproved: true,
      });
      await Attendance.create({
        userId: user._id,
        userType: "employee",
        date: "2026-10-14",
        officeStartTime: "10:00",
        approvalStatus: "approved",
        isApproved: true,
      });
      const testApp = express();
      testApp.use(express.json());
      testApp.use("/api/attendance", attendanceRoutes);

      const response = await request(testApp)
        .get("/api/attendance/today")
        .set(
          "Authorization",
          `Bearer ${generateAccessToken({ userId: user._id.toString() })}`
        );

      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject({
        checkInAt: null,
        approvedCheckInTime: null,
        totalWorkTime: 0,
      });
    } finally {
      restoreDate();
    }
  });

  test.each([
    ["verified Android at 9:30 AM", {
      time: "2026-10-14T09:30:00+05:30",
      appId: "android-app-id",
    }, "approved"],
    ["verified iOS at 10:09 AM", {
      time: "2026-10-14T10:09:00+05:30",
      role: "intern",
      appId: "ios-app-id",
      clientPlatform: "ios_app",
    }, "approved"],
    ["verified app at 10:09:59.999 AM", {
      time: "2026-10-14T10:09:59.999+05:30",
    }, "approved"],
    ["verified app at 10:10 AM", {
      time: "2026-10-14T10:10:00+05:30",
    }, "approved"],
    ["verified app throughout 10:10 minute", {
      time: "2026-10-14T10:10:59.999+05:30",
    }, "approved"],
    ["verified app at 10:11 AM", {
      time: "2026-10-14T10:11:00+05:30",
    }, "pending"],
    ["verified app at 11:00 AM", {
      time: "2026-10-14T11:00:00+05:30",
    }, "pending"],
    ["desktop web at 9:30 AM", {
      time: "2026-10-14T09:30:00+05:30",
      clientPlatform: "web",
      sendToken: false,
      autoApproveWebCheckIns: true,
    }, "pending"],
    ["mobile browser at 9:30 AM with a native token", {
      time: "2026-10-14T09:30:00+05:30",
      clientPlatform: "web",
      autoApproveWebCheckIns: true,
    }, "pending"],
    ["spoofed mobile header without App Check", {
      time: "2026-10-14T09:30:00+05:30",
      sendToken: false,
    }, "pending"],
    ["verified token from a non-allowlisted app", {
      time: "2026-10-14T09:30:00+05:30",
      appId: "non-allowlisted-app-id",
    }, "pending"],
    ["mobile auto-approval disabled", {
      time: "2026-10-14T09:30:00+05:30",
      autoApproveMobileCheckIns: false,
    }, "pending"],
    ["active lateness cutoff differs from mobile approval cutoff", {
      time: "2026-10-14T10:05:00+05:30",
      presentUntilTime: "10:00",
      lateFromTime: "10:01",
    }, "pending"],
  ])("%s", async (_name, options, expectedStatus) => {
    const {
      response,
      retryResponse,
      persisted,
      historyResponse,
      pendingResponse,
    } = await checkInAt(options);

    expect(response.status).toBe(201);
    expect(response.body.data.approvalStatus).toBe(expectedStatus);
    expect(persisted.approvalStatus).toBe(expectedStatus);
    expect(persisted.autoApprovalDiagnostics).toMatchObject({
      punchTimeUtc: persisted.checkInAt,
      effectiveCutoff: persisted.presentUntilTime,
      effectiveTimezone: "Asia/Kolkata",
      approvalStatus: expectedStatus,
      reasonCode: expectedStatus === "approved" ? "AUTO_APPROVED" : expect.any(String),
    });
    const expectedCheckInAt = new Date(options.time).toISOString();
    expect(persisted.checkInAt.toISOString()).toBe(expectedCheckInAt);
    expect(persisted.checkInTime.toISOString()).toBe(expectedCheckInAt);
    expect(response.body.data.checkInAt).toBe(expectedCheckInAt);
    expect(response.body.data.checkInAt).not.toBe("2000-01-01T00:00:00.000Z");
    expect(retryResponse.status).toBe(200);
    expect(retryResponse.body.idempotent).toBe(true);
    expect(await Attendance.countDocuments({})).toBe(1);
    if (expectedStatus === "pending") {
      expect(persisted.approvedCheckInTime).toBeNull();
      expect(response.body.timerStartTime).toBeNull();
      expect(response.body.data.totalWorkTime).toBe(0);
    } else {
      expect(persisted.approvedCheckInTime.toISOString()).toBe(expectedCheckInAt);
      expect(response.body.timerStartTime).toBe(expectedCheckInAt);
    }
    expect(historyResponse.status).toBe(200);
    expect(historyResponse.body.data[0].approvalStatus).toBe(expectedStatus);
    expect(historyResponse.body.data[0].checkInAt).toBe(expectedCheckInAt);
    expect(pendingResponse.status).toBe(200);
    expect(pendingResponse.body.data).toHaveLength(
      expectedStatus === "pending" ? 1 : 0
    );
    expect(await Attendance.countDocuments({})).toBe(1);
    expect(emittedEvents).toContainEqual(expect.objectContaining({
      room: employeeRoom(persisted.userId),
      eventName: "attendance.updated",
      payload: expect.objectContaining({
        attendanceId: persisted._id.toString(),
        data: expect.objectContaining({ checkInAt: new Date(expectedCheckInAt) }),
      }),
    }));
  });

  test("keeps approval and punctuality independent", async () => {
    const disabled = await checkInAt({
      time: "2026-10-14T10:05:00+05:30",
      autoApproveMobileCheckIns: false,
    });
    expect(disabled.persisted.approvalStatus).toBe("pending");
    expect(disabled.persisted.isLate).toBe(false);

    await Attendance.deleteMany({});
    await AttendanceSettings.deleteMany({});
    await User.deleteMany({});

    const late = await checkInAt({
      time: "2026-10-14T10:15:00+05:30",
    });
    expect(late.persisted.approvalStatus).toBe("pending");
    expect(late.persisted.isLate).toBe(true);
    expect(late.persisted.status).toBe("late");
  });

  test("starts the timer from the original server punch only after approval", async () => {
    const pending = await checkInAt({
      time: "2026-10-14T10:11:00+05:30",
    });
    const punchTime = pending.persisted.checkInAt.toISOString();
    const approver = await User.create({
      name: "Attendance Approver",
      email: "attendance-approver@example.com",
      password: "Password123",
      phoneNumber: "5550100999",
      role: "admin",
      isApproved: true,
    });
    const approvalResponse = await request(pending.testApp)
      .post("/api/attendance/approve")
      .set(
        "Authorization",
        `Bearer ${generateAccessToken({ userId: approver._id.toString() })}`
      )
      .send({ attendanceId: pending.persisted._id.toString() });

    expect(approvalResponse.status).toBe(200);
    expect(approvalResponse.body.data.checkInAt).toBe(punchTime);
    expect(approvalResponse.body.data.approvedCheckInTime).toBe(punchTime);
    expect(approvalResponse.body.timerStartTime).toBe(punchTime);
    const approvedHistory = await request(pending.testApp)
      .get(`/api/attendance/history/${pending.user._id}`)
      .set(
        "Authorization",
        `Bearer ${generateAccessToken({ userId: pending.user._id.toString() })}`
      );
    expect(approvedHistory.status).toBe(200);
    expect(approvedHistory.body.data[0].checkInAt).toBe(punchTime);
    expect(approvedHistory.body.data[0].approvalStatus).toBe("approved");

    const timelineResponse = {
      statusCode: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    await employeePanelController.getEmployeeAttendanceTimeline({
      user: { _id: pending.user._id },
      query: {
        filter: "custom",
        startDate: pending.persisted.date,
        endDate: pending.persisted.date,
      },
    }, timelineResponse);
    expect(timelineResponse.statusCode).toBe(200);
    expect(timelineResponse.body.data[0]).toMatchObject({
      checkInAt: pending.persisted.checkInAt,
      status: approvalResponse.body.data.status,
      approvalStatus: "approved",
      checkOutTime: null,
      breaks: [],
    });
  });

  test("replaces a legacy default office-start value when no punch was recorded", async () => {
    const result = await checkInAt({
      time: "2026-10-14T10:11:00+05:30",
      legacyDefaultCheckIn: true,
    });

    expect(result.response.status).toBe(201);
    expect(result.persisted.checkInAt.toISOString()).toBe(
      "2026-10-14T04:41:00.000Z"
    );
    expect(result.persisted.approvalStatus).toBe("pending");
    expect(result.response.body.timerStartTime).toBeNull();
    expect(await Attendance.countDocuments({})).toBe(1);
  });

  test("rejects an invalid or expired App Check token without creating attendance", async () => {
    const restoreDate = setServerTime("2026-10-14T09:30:00+05:30");

    try {
      verifyAppCheckToken.mockRejectedValue(
        Object.assign(new Error("Expired token"), {
          code: "app-check/token-expired",
        })
      );
      const user = await User.create({
        name: "Invalid App Check Test",
        email: "invalid-app-check@example.com",
        password: "Password123",
        role: "employee",
        isApproved: true,
      });
      const testApp = express();
      testApp.use(express.json());
      testApp.use("/api/attendance", attendanceRoutes);

      const response = await request(testApp)
        .post("/api/attendance/check-in")
        .set(
          "Authorization",
          `Bearer ${generateAccessToken({ userId: user._id.toString() })}`
        )
        .set("x-client-platform", "android_app")
        .set("X-Firebase-AppCheck", "expired-token")
        .send({
          latitude: OFFICE_LOCATION.latitude,
          longitude: OFFICE_LOCATION.longitude,
        });

      expect(response.status).toBe(401);
      expect(await Attendance.countDocuments({})).toBe(0);
    } finally {
      restoreDate();
    }
  });

  test("reports the enforced mobile approval cutoff and timezone in settings", async () => {
    await AttendanceSettings.create({
      key: "global",
      isActive: true,
      officeStartTime: "09:00",
      presentUntilTime: "10:00",
      lateFromTime: "10:01",
      halfDayFromTime: "11:00",
      absentFromTime: "12:00",
      officeEndTime: "19:00",
      presentHours: 8,
      halfDayHours: 4,
      breakLimit: 60,
      autoApproveMobileCheckIns: true,
      autoApproveWebCheckIns: true,
    });

    const user = await User.create({
      name: "Attendance Settings Test",
      email: "attendance-settings@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const testApp = express();
    testApp.use(express.json());
    testApp.use("/api/attendance", attendanceRoutes);

    const response = await request(testApp)
      .get("/api/attendance/settings")
      .set(
        "Authorization",
        `Bearer ${generateAccessToken({ userId: user._id.toString() })}`
      );

    expect(response.status).toBe(200);
    expect(response.body.data.autoApproveMobileCheckIns).toBe(true);
    expect(response.body.data.presentUntilTime).toBe("10:00");
    expect(response.body.data.timeZone).toBe("Asia/Kolkata");
  });
});
