const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Attendance = require("../models/Attendance");
const Company = require("../models/Company");
const User = require("../models/User");
const Session = require("../models/Session");
const Notification = require("../models/notification");
const attendanceController = require("../controllers/attendanceController");
const employeePanelController = require("../controllers/employeePanelController");
const sessionController = require("../controllers/sessionController");
const {
  OFFICE_LOCATION,
  validateAttendanceGeofence,
  isBreakStartActive,
} = require("../utils/geofence");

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

const getToday = () => {
  const now = new Date();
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
}, 60000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) {
    await mongoServer.stop();
  }
});

beforeEach(async () => {
  attendanceController.clearAllGeofenceTimers?.();
  await Attendance.deleteMany({});
  await Company.deleteMany({});
  await User.deleteMany({});
  await Session.deleteMany({});
  await Notification.deleteMany({});
});

afterEach(async () => {
  attendanceController.clearAllGeofenceTimers?.();
});

describe("Geofence Auto Check-Out & Break-Start Skip", () => {
  test("1. Office location radius defaults to 80 meters", () => {
    expect(OFFICE_LOCATION.radiusMeters).toBe(80);
  });

  test("web attendance sessions and heartbeats do not enforce geofencing", async () => {
    const user = await User.create({
      name: "Web Attendance Geofence Exemption",
      email: "web-attendance-geofence@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const outsideLocation = {
      userId: user._id.toString(),
      latitude: OFFICE_LOCATION.latitude + 0.01,
      longitude: OFFICE_LOCATION.longitude,
      immediate: true,
    };
    const webRequest = {
      user: { _id: user._id },
      headers: { "x-client-platform": "web" },
      body: outsideLocation,
    };

    const startResponse = createMockRes();
    await employeePanelController.startAttendanceSession(webRequest, startResponse);
    expect(startResponse.statusCode).toBe(200);
    expect(startResponse.body.success).toBe(true);

    const heartbeatResponse = createMockRes();
    await employeePanelController.sessionHeartbeat(webRequest, heartbeatResponse);
    expect(heartbeatResponse.statusCode).toBe(200);
    expect(heartbeatResponse.body.autoCheckedOut).not.toBe(true);

    const sessionStatusResponse = createMockRes();
    await sessionController.updateSessionStatus(webRequest, sessionStatusResponse);
    expect(sessionStatusResponse.statusCode).toBe(200);
    expect(sessionStatusResponse.body.autoCheckedOut).not.toBe(true);

    const attendance = await Attendance.findOne({ userId: user._id, date: getToday() });
    expect(attendance.checkOutTime).toBeFalsy();
  });

  test("2. validateAttendanceGeofence accurately validates within and outside 80m", () => {
    // Exact office location: 0 meters away
    const insideOffice = validateAttendanceGeofence({
      latitude: OFFICE_LOCATION.latitude,
      longitude: OFFICE_LOCATION.longitude,
    });
    expect(insideOffice.isInside).toBe(true);
    expect(insideOffice.distance).toBeLessThanOrEqual(80);

    // Far away point (> 80 meters away)
    const outsideOffice = validateAttendanceGeofence({
      latitude: 23.060000,
      longitude: 72.540000,
    });
    expect(outsideOffice.isInside).toBe(false);
    expect(outsideOffice.distance).toBeGreaterThan(80);

    // Direct distance support
    const directInside = validateAttendanceGeofence({ distance: 15 });
    expect(directInside.isInside).toBe(true);
    expect(directInside.distance).toBe(15);

    const directOutside = validateAttendanceGeofence({ distance: 95 });
    expect(directOutside.isInside).toBe(false);
    expect(directOutside.distance).toBe(95);
  });

  test("auto-checkout uses 80m as its boundary", async () => {
    const company = await Company.create({
      name: "Auto-checkout radius override",
      attendanceSettings: { officeRadiusMeters: 100 },
    });
    const user = await User.create({
      name: "Auto-checkout radius",
      email: "auto-checkout-radius@example.com",
      password: "Password123",
      role: "employee",
      companyId: company._id,
    });
    await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(Date.now() - 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
    });

    const insideResponse = createMockRes();
    await attendanceController.checkLocationGeofence(
      {
        user: { _id: user._id },
        body: { userId: user._id.toString(), distance: 80 },
      },
      insideResponse
    );
    expect(insideResponse.body.isInside).toBe(true);
    expect(insideResponse.body.allowedRadius).toBe(80);

    const outsideResponse = createMockRes();
    await attendanceController.checkLocationGeofence(
      {
        user: { _id: user._id },
        body: {
          userId: user._id.toString(),
          distance: 81,
          consecutiveOutsideReadings: 5,
        },
      },
      outsideResponse
    );
    expect(outsideResponse.body.isInside).toBe(false);
    expect(outsideResponse.body.allowedRadius).toBe(80);
    expect(outsideResponse.body.autoCheckoutPending).toBe(true);
  });

  test("3. isBreakStartActive correctly identifies active breaks across formats", () => {
    // Not on break
    expect(isBreakStartActive({ breaks: [] }, null, {})).toBe(false);
    expect(
      isBreakStartActive(
        { breaks: [{ startTime: new Date(), endTime: new Date() }] },
        null,
        {}
      )
    ).toBe(false);
    expect(
      isBreakStartActive(
        {
          breaks: [{ startTime: new Date(), endTime: new Date() }],
          isOnBreak: true,
          status: "break",
        },
        { status: "break" },
        {}
      )
    ).toBe(false);

    // Active break in attendance (startTime set, endTime null)
    expect(
      isBreakStartActive(
        { breaks: [{ startTime: new Date(), endTime: null }] },
        null,
        {}
      )
    ).toBe(true);

    // Break indicated in payload status
    expect(isBreakStartActive(null, null, { status: "break-start" })).toBe(true);
    expect(isBreakStartActive(null, null, { status: "break_start" })).toBe(true);
    expect(isBreakStartActive(null, null, { status: "break" })).toBe(true);
    expect(isBreakStartActive(null, null, { status: "on_break" })).toBe(true);
    expect(isBreakStartActive(null, null, { onBreak: true })).toBe(true);

    // Break in session status
    expect(isBreakStartActive(null, { status: "break" }, {})).toBe(true);
    expect(isBreakStartActive(null, { status: "break-start" }, {})).toBe(true);
  });

  test("4. Inside 80m: no auto check-out when device is inside office radius", async () => {
    const user = await User.create({
      name: "Rohan Patel",
      email: "rohan@example.com",
      password: "Password123",
      role: "employee",
    });

    const today = getToday();
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: today,
      checkInTime: new Date(),
      status: "present",
      approvalStatus: "approved",
    });

    const res = createMockRes();
    const req = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        latitude: OFFICE_LOCATION.latitude,
        longitude: OFFICE_LOCATION.longitude,
      },
    };

    await attendanceController.checkLocationGeofence(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.isInside).toBe(true);
    expect(res.body.autoCheckedOut).toBe(false);

    const updatedAtt = await Attendance.findById(attendance._id);
    expect(updatedAtt.checkOutTime).toBeFalsy();
  });

  test("5. Outside 80m: initiates auto-checkout countdown when user is checked in and NOT on break", async () => {
    const user = await User.create({
      name: "Pooja Shah",
      email: "pooja@example.com",
      password: "Password123",
      role: "employee",
    });

    const today = getToday();
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: today,
      checkInTime: new Date(Date.now() - 2 * 60 * 60 * 1000), // 2 hours ago
      status: "present",
      approvalStatus: "approved",
    });

    const session = await Session.create({
      userId: user._id,
      status: "active",
      startTime: new Date(),
    });

    const res = createMockRes();
    const req = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        distance: 120,
        consecutiveOutsideReadings: 5,
      },
    };

    await attendanceController.checkLocationGeofence(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.isInside).toBe(false);
    expect(res.body.distance).toBe(120);
    expect(res.body.autoCheckoutPending).toBe(true);
    expect(res.body.autoCheckoutDelaySeconds).toBe(45);
    expect(res.body.remainingSeconds).toBe(45);
    expect(res.body.autoCheckedOut).toBe(false);
    expect(res.body.isOnBreak).toBe(false);

    // Verify not checked out yet at 0 seconds
    const unchangedAtt = await Attendance.findById(attendance._id);
    expect(unchangedAtt.checkOutTime).toBeFalsy();
    expect(unchangedAtt.outsideGeofenceAt).not.toBeNull();
    expect(await Notification.countDocuments({ userId: user._id })).toBe(0);
  });

  test("5b. Outside 80m: auto check-out triggers after the configured delay", async () => {
    const user = await User.create({
      name: "Pooja Shah 2",
      email: "pooja2@example.com",
      password: "Password123",
      role: "employee",
    });

    const today = getToday();
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: today,
      checkInTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
      outsideGeofenceAt: new Date(Date.now() - 46 * 1000),
      outsideGeofenceReadingCount: 5,
      status: "present",
      approvalStatus: "approved",
    });

    const session = await Session.create({
      userId: user._id,
      status: "active",
      startTime: new Date(),
    });

    const res = createMockRes();
    const req = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        distance: 120,
        consecutiveOutsideReadings: 5,
      },
    };

    await attendanceController.checkLocationGeofence(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.isInside).toBe(false);
    expect(res.body.distance).toBe(120);
    expect(res.body.autoCheckedOut).toBe(true);
    expect(res.body.isOnBreak).toBe(false);

    // Verify database record
    const updatedAtt = await Attendance.findById(attendance._id);
    expect(updatedAtt.checkOutTime).not.toBeNull();
    expect(updatedAtt.checkOutLocation.distanceFromOffice).toBe(120);
    expect(updatedAtt.autoCheckedOut).toBe(true);

    const updatedSession = await Session.findById(session._id);
    expect(updatedSession.status).toBe("auto_checkout");

    const notification = await Notification.findOne({ userId: user._id });
    expect(notification).toMatchObject({
      type: "ATTENDANCE_AUTO_CHECKOUT",
      title: "Automatic checkout complete",
      read: false,
    });
  });

  test("5c. Outside 80m: auto check-out cancels if user returns inside 80m before the delay", async () => {
    const user = await User.create({
      name: "Pooja Return",
      email: "pooja.return@example.com",
      password: "Password123",
      role: "employee",
    });

    const today = getToday();
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: today,
      checkInTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
    });

    // 1. Goes outside 80m -> starts the checkout timer
    const res1 = createMockRes();
    const req1 = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        distance: 120,
        consecutiveOutsideReadings: 5,
      },
    };
    await attendanceController.checkLocationGeofence(req1, res1);
    expect(res1.body.autoCheckoutPending).toBe(true);
    expect(res1.body.autoCheckedOut).toBe(false);

    // 2. Returns inside 80m before the delay
    const res2 = createMockRes();
    const req2 = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        distance: 15, // <= 80m (inside)
      },
    };
    await attendanceController.checkLocationGeofence(req2, res2);
    expect(res2.body.isInside).toBe(true);
    expect(res2.body.timerCancelled).toBe(true);
    expect(res2.body.autoCheckedOut).toBe(false);

    // 3. Verify user remains checked-in in DB
    const updatedAtt = await Attendance.findById(attendance._id);
    expect(updatedAtt.checkOutTime).toBeFalsy();
    expect(updatedAtt.autoCheckedOut).toBe(false);
  });

  test("5d. Outside 80m: background timer automatically checks out user after the configured delay", async () => {
    const user = await User.create({
      name: "Pooja Timer",
      email: "pooja.timer@example.com",
      password: "Password123",
      role: "employee",
    });

    const today = getToday();
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: today,
      checkInTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
    });

    const res = createMockRes();
    const req = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        distance: 120,
        consecutiveOutsideReadings: 5,
        delaySeconds: 0.15, // 150ms for test
      },
    };

    await attendanceController.checkLocationGeofence(req, res);
    expect(res.body.autoCheckoutPending).toBe(true);
    expect(res.body.autoCheckedOut).toBe(false);

    // Wait for the background timer (250ms)
    await new Promise((resolve) => setTimeout(resolve, 250));

    const updatedAtt = await Attendance.findById(attendance._id);
    expect(updatedAtt.checkOutTime).not.toBeNull();
    expect(updatedAtt.autoCheckedOut).toBe(true);
  });

  test("Manual check-out API allows OUTSIDE_GEOFENCE reason outside the office", async () => {
    const user = await User.create({
      name: "Outside Geofence Checkout",
      email: "outside.checkout@example.com",
      password: "Password123",
      role: "employee",
    });
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(Date.now() - 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
    });

    const res = createMockRes();
    await attendanceController.checkOut({
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        distance: 120,
        reason: "OUTSIDE_GEOFENCE",
      },
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    const updated = await Attendance.findById(attendance._id);
    expect(updated.checkOutTime).not.toBeNull();
    expect(updated.autoCheckedOut).toBe(true);
    expect(updated.autoCheckedOutBy).toBe("AUTO_GEOFENCE_CHECKOUT");
  });

  test("5f. Pending outside-geofence checkout resumes after a server restart", async () => {
    const user = await User.create({
      name: "Pooja Restart",
      email: "pooja.restart@example.com",
      password: "Password123",
      role: "employee",
    });

    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
      outsideGeofenceAt: new Date(Date.now() - 31 * 1000),
      outsideGeofenceCountdown: 30,
      outsideGeofenceReadingCount: 5,
      status: "present",
      approvalStatus: "approved",
    });

    const restoredCount =
      await attendanceController.restorePendingGeofenceCheckouts();
    expect(restoredCount).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 100));

    const updatedAttendance = await Attendance.findById(attendance._id);
    expect(updatedAttendance.checkOutTime).not.toBeNull();
    expect(updatedAttendance.autoCheckedOut).toBe(true);
  });

  test("5e. Outside 80m: auto check-out triggers immediately when immediate: true is provided", async () => {
    const user = await User.create({
      name: "Pooja Immediate",
      email: "pooja.imm@example.com",
      password: "Password123",
      role: "employee",
    });

    const today = getToday();
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: today,
      checkInTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
    });

    const res = createMockRes();
    const req = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        distance: 120,
        consecutiveOutsideReadings: 5,
        immediate: true,
      },
    };

    await attendanceController.checkLocationGeofence(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.autoCheckedOut).toBe(true);
    expect(res.body.isInside).toBe(false);

    const updatedAtt = await Attendance.findById(attendance._id);
    expect(updatedAtt.checkOutTime).not.toBeNull();
  });

  test("6. Outside 80m: auto check-out is skipped when user status is break-start", async () => {
    const user = await User.create({
      name: "Meet Joshi",
      email: "meet@example.com",
      password: "Password123",
      role: "employee",
    });

    const today = getToday();
    // User has an active break started (endTime is null)
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: today,
      checkInTime: new Date(Date.now() - 3 * 60 * 60 * 1000),
      breaks: [
        {
          startTime: new Date(Date.now() - 10 * 60 * 1000),
          endTime: null, // Active break currently running!
        },
      ],
      status: "present",
      approvalStatus: "approved",
    });

    const session = await Session.create({
      userId: user._id,
      status: "break",
      startTime: new Date(),
    });

    const res = createMockRes();
    const req = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        distance: 95, // 95 meters away (> 80m)
      },
    };

    await attendanceController.checkLocationGeofence(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.isInside).toBe(false);
    expect(res.body.distance).toBe(95);
    expect(res.body.isOnBreak).toBe(true);
    expect(res.body.status).toBe("break-start");
    expect(res.body.autoCheckedOut).toBe(false);
    expect(res.body.message).toContain("Auto-checkout skipped");

    // Verify database: NOT checked out
    const updatedAtt = await Attendance.findById(attendance._id);
    expect(updatedAtt.checkOutTime).toBeFalsy();

    const updatedSession = await Session.findById(session._id);
    expect(updatedSession.status).toBe("break");
  });

  test("7. Outside 80m: auto check-out is skipped when body explicitly passes status: 'break-start'", async () => {
    const user = await User.create({
      name: "Kavya Dave",
      email: "kavya@example.com",
      password: "Password123",
      role: "employee",
    });

    const today = getToday();
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: today,
      checkInTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
    });

    const res = createMockRes();
    const req = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        distance: 150, // > 80m
        status: "break-start", // Explicit break-start status
      },
    };

    await attendanceController.checkLocationGeofence(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.isInside).toBe(false);
    expect(res.body.isOnBreak).toBe(true);
    expect(res.body.autoCheckedOut).toBe(false);

    // Verify database: NOT checked out
    const updatedAtt = await Attendance.findById(attendance._id);
    expect(updatedAtt.checkOutTime).toBeFalsy();
  });

  test("8. Outside 80m: no auto check-out if user is NOT checked in", async () => {
    const user = await User.create({
      name: "Amit Desai",
      email: "amit@example.com",
      password: "Password123",
      role: "employee",
    });

    const res = createMockRes();
    const req = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        distance: 100, // > 80m
      },
    };

    await attendanceController.checkLocationGeofence(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.isCheckedIn).toBe(false);
    expect(res.body.autoCheckedOut).toBe(false);
  });

  test("9. employeePanel sessionHeartbeat respects break-start status outside 80m", async () => {
    const user = await User.create({
      name: "Bhavik Vyas",
      email: "bhavik@example.com",
      password: "Password123",
      role: "employee",
    });

    const today = getToday();
    await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: today,
      checkInTime: new Date(Date.now() - 1 * 60 * 60 * 1000),
      breaks: [{ startTime: new Date(), endTime: null }], // On break
      status: "present",
      approvalStatus: "approved",
    });

    const session = await Session.create({
      userId: user._id,
      sessionId: "sess_12345",
      status: "break",
      startTime: new Date(),
    });

    const res = createMockRes();
    const req = {
      user: { _id: user._id },
      body: {
        sessionId: "sess_12345",
        distance: 110, // > 80m
      },
    };

    await employeePanelController.sessionHeartbeat(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.isOnBreak).toBe(true);
    expect(res.body.autoCheckedOut).toBe(false);
    expect(res.body.message).toContain("Auto-checkout skipped");

    const unchangedSession = await Session.findById(session._id);
    expect(unchangedSession.status).toBe("break");
  });

  test("10. BREAK_IN -> BREAK_OUT: outside 80m triggers auto checkout; inside 80m remains checked in", async () => {
    const user1 = await User.create({
      name: "Trupti Outside",
      email: "trupti.outside@example.com",
      phoneNumber: "9876543210",
      password: "Password123",
      role: "employee",
    });

    const today = getToday();
    const attOutside = await Attendance.create({
      userId: user1._id,
      userType: "employee",
      date: today,
      checkInTime: new Date(Date.now() - 3 * 60 * 60 * 1000),
      breaks: [{ startTime: new Date(Date.now() - 30 * 60 * 1000), endTime: null }],
      status: "present",
      approvalStatus: "approved",
    });

    // BREAK_OUT while outside 80m ends the break and triggers auto-checkout.
    const resOutside = createMockRes();
    const reqOutside = {
      user: { _id: user1._id },
      body: {
        userId: user1._id.toString(),
        distance: 100, // Outside 80m
      },
    };
    await attendanceController.endBreak(reqOutside, resOutside);

    expect(resOutside.statusCode).toBe(200);
    expect(resOutside.body.success).toBe(true);
    expect(resOutside.body.autoCheckedOut).toBe(true);

    const attOutsideUpdated = await Attendance.findById(attOutside._id);
    expect(attOutsideUpdated.breaks[0].endTime).not.toBeNull();
    expect(attOutsideUpdated.checkOutTime).not.toBeNull();
    expect(attOutsideUpdated.autoCheckedOut).toBe(true);

    // BREAK_OUT while inside 80m ends the break and leaves the user checked in.
    const user2 = await User.create({
      name: "Trupti Inside",
      email: "trupti.inside@example.com",
      phoneNumber: "9876543211",
      password: "Password123",
      role: "employee",
    });

    const attInside = await Attendance.create({
      userId: user2._id,
      userType: "employee",
      date: today,
      checkInTime: new Date(Date.now() - 3 * 60 * 60 * 1000),
      breaks: [{ startTime: new Date(Date.now() - 30 * 60 * 1000), endTime: null }],
      status: "present",
      approvalStatus: "approved",
    });

    const resInside = createMockRes();
    const reqInside = {
      user: { _id: user2._id },
      body: {
        userId: user2._id.toString(),
        distance: 15, // Inside 80m
      },
    };
    await attendanceController.endBreak(reqInside, resInside);

    expect(resInside.statusCode).toBe(200);
    expect(resInside.body.success).toBe(true);

    const attInsideUpdated = await Attendance.findById(attInside._id);
    expect(attInsideUpdated.breaks[0].endTime).not.toBeNull();
    expect(attInsideUpdated.checkOutTime).toBeFalsy();
  });
});
