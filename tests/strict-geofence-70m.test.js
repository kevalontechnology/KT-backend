const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Attendance = require("../models/Attendance");
const User = require("../models/User");
const Session = require("../models/Session");
const attendanceController = require("../controllers/attendanceController");
const employeePanelController = require("../controllers/employeePanelController");
const {
  OFFICE_LOCATION,
  CHECK_IN_RADIUS_METERS,
  calculateDistanceMeters,
  validateAttendanceGeofence,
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

// Generates GPS coordinates at an exact distance north of the office location
const getCoordsAtDistanceNorth = (meters) => {
  const metersPerDegreeLat = 111195;
  const latDelta = meters / metersPerDegreeLat;
  return {
    latitude: parseFloat((OFFICE_LOCATION.latitude + latDelta).toFixed(6)),
    longitude: OFFICE_LOCATION.longitude,
  };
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
  await User.deleteMany({});
  await Session.deleteMany({});
});

afterEach(async () => {
  attendanceController.clearAllGeofenceTimers?.();
});

describe("70m check-in and verified auto-checkout geofencing", () => {
  /**
   * Scenario 1: Check-in inside the 70m check-in radius
   * Distance = 15m -> Check-in ALLOWED
   */
  test("Test 1 — Check-in inside 70m: Distance = 15m -> Check-in ALLOWED", async () => {
    const user = await User.create({
      name: "Test User 1",
      email: "user1@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    const coords15m = getCoordsAtDistanceNorth(15);
    const measuredDist = Math.round(
      calculateDistanceMeters(
        coords15m.latitude,
        coords15m.longitude,
        OFFICE_LOCATION.latitude,
        OFFICE_LOCATION.longitude
      )
    );
    expect(measuredDist).toBeLessThanOrEqual(70);

    const req = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...coords15m,
      },
    };
    const res = createMockRes();

    await attendanceController.checkIn(req, res);

    expect(res.statusCode).toBe(201);
    expect(res.body.success).toBe(true);

    const att = await Attendance.findOne({ userId: user._id, date: getToday() });
    expect(att).not.toBeNull();
    expect(att.checkInTime).not.toBeNull();
    expect(att.checkOutTime).toBeFalsy();
    expect(att.checkInLocation.distanceFromOffice).toBeLessThanOrEqual(70);
  });

  test("Check-in at 60m is allowed within the 70m geofence", async () => {
    const user = await User.create({
      name: "Test User 60m",
      email: "user60m@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    const coords60m = getCoordsAtDistanceNorth(60);
    const checkInRes = createMockRes();
    await attendanceController.checkIn(
      {
        user: { _id: user._id },
        body: { userId: user._id.toString(), ...coords60m },
      },
      checkInRes
    );

    expect(CHECK_IN_RADIUS_METERS).toBe(70);
    expect(checkInRes.statusCode).toBe(201);
    expect(checkInRes.body.success).toBe(true);
    expect(
      validateAttendanceGeofence(coords60m).isInside
    ).toBe(true);
  });

  test("Employee attendance session can start at 60m from the office", async () => {
    const user = await User.create({
      name: "Test Session User 60m",
      email: "session60m@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });
    const checkInAt = new Date();
    await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInAt,
      checkInTime: checkInAt,
      approvedCheckInTime: checkInAt,
      approvalStatus: "approved",
      isApproved: true,
    });
    const res = createMockRes();

    await employeePanelController.startAttendanceSession(
      {
        user: { _id: user._id },
        body: getCoordsAtDistanceNorth(60),
      },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("Attendance session started");
  });

  /**
   * Scenario 2: Check-in outside the 70m check-in radius
   * Distance = 100m -> Check-in REJECTED
   */
  test("Test 2 — Check-in outside 70m: Distance = 100m -> Check-in REJECTED", async () => {
    const user = await User.create({
      name: "Test User 2",
      email: "user2@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    const coords100m = getCoordsAtDistanceNorth(100);
    const measuredDist = Math.round(
      calculateDistanceMeters(
        coords100m.latitude,
        coords100m.longitude,
        OFFICE_LOCATION.latitude,
        OFFICE_LOCATION.longitude
      )
    );
    expect(measuredDist).toBeGreaterThan(20);

    const req = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...coords100m,
      },
    };
    const res = createMockRes();

    await attendanceController.checkIn(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toContain("outside the office location");
    expect(res.body.distance).toBeGreaterThan(20);

    // Verify no check-in record was created in database
    const att = await Attendance.findOne({ userId: user._id, date: getToday() });
    expect(att?.checkInTime).toBeFalsy();
  });

  /**
   * Scenario 3: Working user leaves radius
   * Check-in -> Working -> Distance becomes 100m -> AUTOMATIC CHECKOUT -> User remains logged in
   */
  test("Test 3 — Single outside reading starts verification but cannot check out", async () => {
    const user = await User.create({
      name: "Test User 3",
      email: "user3@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    // 1. Check in inside office
    const insideCoords = {
      latitude: OFFICE_LOCATION.latitude,
      longitude: OFFICE_LOCATION.longitude,
    };
    const checkInRes = createMockRes();
    await attendanceController.checkIn(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      checkInRes
    );
    expect(checkInRes.statusCode).toBe(201);

    // Ensure approved for working
    await Attendance.updateOne({ userId: user._id, date: getToday() }, { approvalStatus: "approved" });

    // 2. User is working, then distance becomes 100m (outside the default 80m radius)
    const coords80m = getCoordsAtDistanceNorth(100);
    const pingReq = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...coords80m,
        accuracy: 10,
        locationAt: new Date().toISOString(),
        immediate: true,
        consecutiveOutsideReadings: 5,
      },
    };
    const pingRes = createMockRes();

    await attendanceController.checkLocationGeofence(pingReq, pingRes);

    expect(pingRes.statusCode).toBe(200);
    expect(pingRes.body.success).toBe(true);
    expect(pingRes.body.isInside).toBe(false);
    expect(pingRes.body.autoCheckedOut).toBe(false);
    expect(pingRes.body.isCheckedOut).toBe(false);

    // CRITICAL: DO NOT LOG OUT USER
    expect(pingRes.body.autoLogout).toBe(false);
    expect(pingRes.body.shouldLogout).toBe(false);

    // Verify DB
    const att = await Attendance.findOne({ userId: user._id, date: getToday() });
    expect(att.checkOutTime).toBeFalsy();
    expect(att.autoCheckedOut).toBe(false);
    expect(att.geofence.consecutiveOutsideCount).toBe(1);
  });

  /**
   * Scenario 4: Working user stays inside
   * Check-in -> Distance remains <= 70m -> Continue working
   */
  test("Test 4 — Working user stays inside: Check-in -> Distance <= 70m -> Continue working", async () => {
    const user = await User.create({
      name: "Test User 4",
      email: "user4@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    // Check-in inside office
    const insideCoords = {
      latitude: OFFICE_LOCATION.latitude,
      longitude: OFFICE_LOCATION.longitude,
    };
    const checkInRes = createMockRes();
    await attendanceController.checkIn(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      checkInRes
    );
    expect(checkInRes.statusCode).toBe(201);

    await Attendance.updateOne({ userId: user._id, date: getToday() }, { approvalStatus: "approved" });

    // Location update at 15m (<= 80m)
    const coords15m = getCoordsAtDistanceNorth(15);
    const pingReq = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...coords15m,
        accuracy: 10,
        locationAt: new Date().toISOString(),
      },
    };
    const pingRes = createMockRes();

    await attendanceController.checkLocationGeofence(pingReq, pingRes);

    expect(pingRes.statusCode).toBe(200);
    expect(pingRes.body.isInside).toBe(true);
    expect(pingRes.body.autoCheckedOut).toBe(false);
    expect(pingRes.body.isCheckedIn).toBe(true);
    expect(pingRes.body.isCheckedOut).toBe(false);
    expect(pingRes.body.isOnBreak).toBe(false);

    // Verify DB: Still working, NOT checked out
    const att = await Attendance.findOne({ userId: user._id, date: getToday() });
    expect(att.checkOutTime).toBeFalsy();
    expect(att.autoCheckedOut).toBe(false);
  });

  /**
   * Scenario 5: Break inside office
   * Check-in -> Break-in inside 80m -> Break ACTIVE
   */
  test("Test 5 — Break inside office: Check-in -> Break-in inside 80m -> Break ACTIVE", async () => {
    const user = await User.create({
      name: "Test User 5",
      email: "user5@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    const insideCoords = {
      latitude: OFFICE_LOCATION.latitude,
      longitude: OFFICE_LOCATION.longitude,
    };

    // Check-in
    await attendanceController.checkIn(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      createMockRes()
    );
    await Attendance.updateOne({ userId: user._id, date: getToday() }, { approvalStatus: "approved" });

    // Break-in inside 80m (15m from office)
    const coords15m = getCoordsAtDistanceNorth(15);
    const breakInReq = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...coords15m,
      },
    };
    const breakInRes = createMockRes();

    await attendanceController.startBreak(breakInReq, breakInRes);

    expect(breakInRes.statusCode).toBe(200);
    expect(breakInRes.body.success).toBe(true);
    expect(breakInRes.body.isOnBreak).toBe(true);

    const att = await Attendance.findOne({ userId: user._id, date: getToday() });
    expect(att.breaks.length).toBe(1);
    expect(att.breaks[0].startTime).not.toBeNull();
    expect(att.breaks[0].endTime).toBeNull(); // Break ACTIVE
    expect(att.checkOutTime).toBeFalsy();
  });

  /**
   * Scenario 6: User leaves during break
   * Break ACTIVE -> Distance becomes 100m -> NO CHECKOUT -> NO LOGOUT -> Break remains ACTIVE
   */
  test("Test 6 — User leaves during break: Break remains active without checkout", async () => {
    const user = await User.create({
      name: "Test User 6",
      email: "user6@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    const insideCoords = {
      latitude: OFFICE_LOCATION.latitude,
      longitude: OFFICE_LOCATION.longitude,
    };

    // Check-in & Break-in
    await attendanceController.checkIn(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      createMockRes()
    );
    await Attendance.updateOne({ userId: user._id, date: getToday() }, { approvalStatus: "approved" });
    await attendanceController.startBreak(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      createMockRes()
    );

    // User leaves office: distance = 100m (> 80m) while ON BREAK
    const coords100m = getCoordsAtDistanceNorth(100);
    const pingReq = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...coords100m,
        immediate: true,
      },
    };
    const pingRes = createMockRes();

    await attendanceController.checkLocationGeofence(pingReq, pingRes);

    expect(pingRes.statusCode).toBe(200);
    expect(pingRes.body.isOnBreak).toBe(true);
    expect(pingRes.body.autoCheckedOut).toBe(false);

    // Verify DB: Still NOT checked out, break still active
    const att = await Attendance.findOne({ userId: user._id, date: getToday() });
    expect(att.checkOutTime).toBeFalsy();
    expect(att.autoCheckedOut).toBe(false);
    expect(att.breaks[0].endTime).toBeNull();
  });

  /**
   * Scenario 7: Break-out outside office
   * Break ACTIVE -> Distance = 100m -> Break-out REJECTED -> Break remains ACTIVE
   */
  test("Test 7 — Break-out outside office ends break but waits for fresh verification", async () => {
    const user = await User.create({
      name: "Test User 7",
      email: "user7@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    const insideCoords = {
      latitude: OFFICE_LOCATION.latitude,
      longitude: OFFICE_LOCATION.longitude,
    };

    // Check-in & Break-in
    await attendanceController.checkIn(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      createMockRes()
    );
    await Attendance.updateOne({ userId: user._id, date: getToday() }, { approvalStatus: "approved" });
    await attendanceController.startBreak(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      createMockRes()
    );

    // User attempts Break-out while outside 80m (distance = 100m)
    const coords100m = getCoordsAtDistanceNorth(100);
    const breakOutReq = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...coords100m,
      },
    };
    const breakOutRes = createMockRes();

    await attendanceController.endBreak(breakOutReq, breakOutRes);

    expect(breakOutRes.statusCode).toBe(200);
    expect(breakOutRes.body.success).toBe(true);
    expect(breakOutRes.body.autoCheckedOut).not.toBe(true);

    // Break ending outside never directly checks the employee out.
    const att = await Attendance.findOne({ userId: user._id, date: getToday() });
    expect(att.breaks[0].endTime).toBeTruthy();
    expect(att.checkOutTime).toBeFalsy();
  });

  /**
   * Scenario 8: Return to office
   * Break ACTIVE -> Distance becomes 15m -> Break-out ALLOWED -> Working
   */
  test("Test 8 — Return to office: Break ACTIVE -> Distance = 15m -> Break-out ALLOWED -> Working", async () => {
    const user = await User.create({
      name: "Test User 8",
      email: "user8@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    const insideCoords = {
      latitude: OFFICE_LOCATION.latitude,
      longitude: OFFICE_LOCATION.longitude,
    };

    // Check-in & Break-in
    await attendanceController.checkIn(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      createMockRes()
    );
    await Attendance.updateOne({ userId: user._id, date: getToday() }, { approvalStatus: "approved" });
    await attendanceController.startBreak(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      createMockRes()
    );

    // User returns inside 80m (distance = 15m) and calls Break-out
    const coords15m = getCoordsAtDistanceNorth(15);
    const breakOutReq = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...coords15m,
      },
    };
    const breakOutRes = createMockRes();

    await attendanceController.endBreak(breakOutReq, breakOutRes);

    expect(breakOutRes.statusCode).toBe(200);
    expect(breakOutRes.body.success).toBe(true);

    // Verify DB: Break has ended, user is now working (checkOutTime is null)
    const att = await Attendance.findOne({ userId: user._id, date: getToday() });
    expect(att.breaks[0].endTime).not.toBeNull();
    expect(att.checkOutTime).toBeFalsy();
  });

  /**
   * Scenario 9: Leave after break
   * Break-out -> Working -> Distance becomes 100m -> AUTOMATIC CHECKOUT -> User remains logged in
   */
  test("Test 9 — Leave after break: a single fresh outside reading only starts verification", async () => {
    const user = await User.create({
      name: "Test User 9",
      email: "user9@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    const insideCoords = {
      latitude: OFFICE_LOCATION.latitude,
      longitude: OFFICE_LOCATION.longitude,
    };

    // Check-in -> Break-in -> Break-out (inside)
    await attendanceController.checkIn(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      createMockRes()
    );
    await Attendance.updateOne({ userId: user._id, date: getToday() }, { approvalStatus: "approved" });
    await attendanceController.startBreak(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      createMockRes()
    );
    await attendanceController.endBreak(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      createMockRes()
    );

    // User is now working. Moves outside to 100m.
    const coords80m = getCoordsAtDistanceNorth(100);
    const pingReq = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...coords80m,
        accuracy: 10,
        locationAt: new Date().toISOString(),
        immediate: true,
        consecutiveOutsideReadings: 5,
      },
    };
    const pingRes = createMockRes();

    await attendanceController.checkLocationGeofence(pingReq, pingRes);

    expect(pingRes.statusCode).toBe(200);
    expect(pingRes.body.isInside).toBe(false);
    expect(pingRes.body.autoCheckedOut).toBe(false);
    expect(pingRes.body.isCheckedOut).toBe(false);
    expect(pingRes.body.autoLogout).toBe(false);
    expect(pingRes.body.shouldLogout).toBe(false);

    // Verify DB: only the first outside reading has been persisted.
    const att = await Attendance.findOne({ userId: user._id, date: getToday() });
    expect(att.checkOutTime).toBeFalsy();
    expect(att.geofence.consecutiveOutsideCount).toBe(1);
  });

  /**
   * Scenario 10: Direct API manipulation from outside 80m
   * Single readings outside the office cannot trigger an automatic checkout.
   */
  test("Test 10 — Direct break-out outside does not bypass checkout verification", async () => {
    const user = await User.create({
      name: "Test User 10",
      email: "user10@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    const outsideCoords = getCoordsAtDistanceNorth(120); // 120m away

    // 1. Direct Check-in outside 80m -> REJECTED
    const checkInRes = createMockRes();
    await attendanceController.checkIn(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...outsideCoords } },
      checkInRes
    );
    expect(checkInRes.statusCode).toBe(400);
    expect(checkInRes.body.success).toBe(false);

    // Now legitimately check in inside 80m to test subsequent actions
    const insideCoords = {
      latitude: OFFICE_LOCATION.latitude,
      longitude: OFFICE_LOCATION.longitude,
    };
    await attendanceController.checkIn(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      createMockRes()
    );
    await Attendance.updateOne({ userId: user._id, date: getToday() }, { approvalStatus: "approved" });

    // 2. Direct Break-in outside 80m -> REJECTED
    const breakInRes = createMockRes();
    await attendanceController.startBreak(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...outsideCoords } },
      breakInRes
    );
    expect(breakInRes.statusCode).toBe(400);
    expect(breakInRes.body.success).toBe(false);

    // Legitimately break in inside 80m
    await attendanceController.startBreak(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      createMockRes()
    );

    // 3. Direct Break-out outside ends the break without checking out.
    const breakOutRes = createMockRes();
    await attendanceController.endBreak(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...outsideCoords } },
      breakOutRes
    );
    expect(breakOutRes.statusCode).toBe(200);
    expect(breakOutRes.body.success).toBe(true);
    expect(breakOutRes.body.autoCheckedOut).not.toBe(true);

    // 4. A separate manual checkout within the geofence remains available.
    const checkOutRes = createMockRes();
    await attendanceController.checkOut(
      { user: { _id: user._id }, body: { userId: user._id.toString(), ...insideCoords } },
      checkOutRes
    );
    expect(checkOutRes.statusCode).toBe(200);
    expect(checkOutRes.body.success).toBe(true);
  });

  /**
   * Additional check: Frontend spoofing attempts (e.g. passing isInsideOffice: true)
   */
  test("Frontend spoofing attempt (isInsideOffice: true with coordinates outside 80m) is rejected", async () => {
    const user = await User.create({
      name: "Spoofer",
      email: "spoofer@example.com",
      password: "Password123",
      role: "employee",
      isApproved: true,
    });

    const outsideCoords = getCoordsAtDistanceNorth(150);
    const req = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...outsideCoords,
        isInsideOffice: true,
        isInsideRadius: true,
        isInside: true,
      },
    };
    const res = createMockRes();

    await attendanceController.checkIn(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.success).toBe(false);
  });

  /**
   * Additional check: Exactly 80 meters is considered inside
   */
  test("Exactly 70 meters is considered inside", () => {
    const exact70 = validateAttendanceGeofence({ distance: 70 });
    expect(exact70.isInside).toBe(true);
    expect(exact70.distance).toBe(70);

    const outside71 = validateAttendanceGeofence({ distance: 71 });
    expect(outside71.isInside).toBe(false);
    expect(outside71.distance).toBe(71);
  });

  /**
   * Test getGeofenceConfig returns office coordinates and the 80m auto-checkout radius
   */
  test("getGeofenceConfig returns exact coordinates and 70-meter verification settings", async () => {
    const req = {};
    const res = createMockRes();
    await attendanceController.getGeofenceConfig(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.latitude).toBe(23.058290);
    expect(res.body.data.longitude).toBe(72.539190);
    expect(res.body.data.radiusMeters).toBe(70);
    expect(res.body.data.checkInRadiusMeters).toBe(70);
    expect(res.body.data.autoCheckoutRadiusMeters).toBe(70);
    expect(res.body.data.autoCheckoutDelaySeconds).toBe(0);
    expect(res.body.data.minimumOutsideConfirmations).toBe(3);
    expect(res.body.data.maxGpsAccuracyMeters).toBe(20);
    expect(res.body.data.maxLocationAgeSeconds).toBe(10);
  });
});
