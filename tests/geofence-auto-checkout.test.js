const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Attendance = require("../models/Attendance");
const Company = require("../models/Company");
const User = require("../models/User");
const Session = require("../models/Session");
const OutsideGeofencePermission = require("../models/OutsideGeofencePermission");
const Notification = require("../models/notification");
const Alert = require("../models/Alert");
const attendanceController = require("../controllers/attendanceController");
const employeePanelController = require("../controllers/employeePanelController");
const sessionController = require("../controllers/sessionController");
const {
  processPendingGeofenceCheckouts,
} = require("../services/attendanceScheduler.service");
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

const getCoordsAtDistanceNorth = (meters) => ({
  latitude: OFFICE_LOCATION.latitude + meters / 111195,
  longitude: OFFICE_LOCATION.longitude,
});

const getLocationPayload = (distance, accuracy = 10, capturedAt = Date.now()) => ({
  ...getCoordsAtDistanceNorth(distance),
  accuracy,
  locationAt: new Date(capturedAt).toISOString(),
});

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
  await OutsideGeofencePermission.deleteMany({});
  await Notification.deleteMany({});
  await Alert.deleteMany({});
});

afterEach(async () => {
  attendanceController.clearAllGeofenceTimers?.();
});

describe("Geofence Auto Check-Out & Break-Start Skip", () => {
  test("1. Office location radius defaults to 70 meters", () => {
    expect(OFFICE_LOCATION.radiusMeters).toBe(70);
  });

  test("web attendance sessions and heartbeats do not enforce geofencing", async () => {
    const user = await User.create({
      name: "Web Attendance Geofence Exemption",
      email: "web-attendance-geofence@example.com",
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

  test("auto-checkout uses 70m as its boundary and ignores client reading counts", async () => {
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
        body: {
          userId: user._id.toString(),
          ...getLocationPayload(60),
        },
      },
      insideResponse
    );
    expect(insideResponse.body.isInside).toBe(true);
    expect(insideResponse.body.allowedRadius).toBe(70);

    const outsideResponse = createMockRes();
    await attendanceController.checkLocationGeofence(
      {
        user: { _id: user._id },
        body: {
          userId: user._id.toString(),
          ...getLocationPayload(100),
          consecutiveOutsideReadings: 500,
          immediate: true,
        },
      },
      outsideResponse
    );
    expect(outsideResponse.body.isInside).toBe(false);
    expect(outsideResponse.body.allowedRadius).toBe(70);
    expect(outsideResponse.body.autoCheckoutPending).toBe(true);
    expect(outsideResponse.body.consecutiveOutsideReadings).toBe(1);
    expect(outsideResponse.body.autoCheckedOut).toBe(false);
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
    ).toBe(true);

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

  test("4. Confirmed inside: no auto check-out when device is inside office radius", async () => {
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
        ...getLocationPayload(50, 10),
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

  test("5. A single fresh outside reading starts persisted verification only", async () => {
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
        ...getLocationPayload(120),
        consecutiveOutsideReadings: 5,
      },
    };

    await attendanceController.checkLocationGeofence(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.isInside).toBe(false);
    expect(res.body.distance).toBeCloseTo(120, 0);
    expect(res.body.autoCheckoutPending).toBe(true);
    expect(res.body.autoCheckoutDelaySeconds).toBe(0);
    expect(res.body.consecutiveOutsideReadings).toBe(1);
    expect(res.body.autoCheckedOut).toBe(false);
    expect(res.body.isOnBreak).toBe(false);

    // Verify not checked out yet at 0 seconds
    const unchangedAtt = await Attendance.findById(attendance._id);
    expect(unchangedAtt.checkOutTime).toBeFalsy();
    expect(unchangedAtt.outsideGeofenceAt).not.toBeNull();
    expect(unchangedAtt.geofence.status).toBe("OUTSIDE_PENDING");
    expect(unchangedAtt.geofence.checkoutDeadline).toBeNull();
    expect(await Notification.countDocuments({ userId: user._id })).toBe(0);

    const duplicateResponse = createMockRes();
    await attendanceController.checkLocationGeofence(req, duplicateResponse);
    expect(duplicateResponse.body.autoCheckedOut).toBe(false);
    expect(duplicateResponse.body.consecutiveOutsideReadings).toBe(1);
    expect((await Attendance.findById(attendance._id)).geofence.consecutiveOutsideCount).toBe(1);
  });

  test("5b. Recovery completes the verified third reading without a fourth checkout timestamp", async () => {
    const user = await User.create({
      name: "Pooja Shah 2",
      email: "pooja2@example.com",
      password: "Password123",
      role: "employee",
    });

    const today = getToday();
    const verifiedThirdReadingAt = new Date(Date.now() - 5 * 1000);
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: today,
      checkInTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
      geofence: {
        status: "VERIFYING",
        outsideSince: new Date(Date.now() - 40 * 1000),
        checkoutDeadline: new Date(Date.now() - 10 * 1000),
        consecutiveOutsideCount: 3,
        lastLatitude: getCoordsAtDistanceNorth(120).latitude,
        lastLongitude: OFFICE_LOCATION.longitude,
        lastDistance: 120,
        lastAccuracy: 10,
        lastLocationAt: verifiedThirdReadingAt,
        verificationId: "restart-verification",
      },
      status: "present",
      approvalStatus: "approved",
    });

    const session = await Session.create({
      userId: user._id,
      status: "active",
      startTime: new Date(verifiedThirdReadingAt.getTime() - 30 * 1000),
    });

    const res = createMockRes();
    const req = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...getLocationPayload(120),
      },
    };

    await attendanceController.checkLocationGeofence(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.autoCheckedOut).toBe(true);
    const updatedAtt = await Attendance.findById(attendance._id);
    expect(updatedAtt.checkOutTime).not.toBeNull();
    expect(updatedAtt.checkOutTime.getTime()).toBe(verifiedThirdReadingAt.getTime());
    expect(updatedAtt.checkOutLocation.distanceFromOffice).toBeCloseTo(120, 0);
    expect(updatedAtt.autoCheckedOut).toBe(true);

    const updatedSession = await Session.findById(session._id);
    expect(updatedSession.status).toBe("auto_checkout");

    const notification = await Notification.findOne({ userId: user._id });
    expect(notification).toBeTruthy();
  });

  test("offline sync uses the third original GPS capture time", async () => {
    const company = await Company.create({ name: "Offline Sync Company" });
    const user = await User.create({
      name: "Offline Sync",
      email: "offline-sync@example.com",
      password: "Password123",
      role: "employee",
      companyId: company._id,
    });
    const now = Date.now();
    const checkIn = new Date(now - 2 * 60 * 60 * 1000);
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInTime: checkIn,
      status: "present",
      approvalStatus: "approved",
      isActiveSession: true,
    });
    const coords = getCoordsAtDistanceNorth(120);
    const thirdTime = new Date(now - 1 * 1000);
    const res = createMockRes();

    await attendanceController.syncGeofenceCheckout(
      {
        user: { _id: user._id },
        body: {
          attendanceId: attendance._id.toString(),
          eventId: "offline-event-1",
          proposedCheckoutAt: thirdTime.toISOString(),
          deviceType: "mobile",
          readings: [
            { ...coords, accuracy: 10, capturedAt: new Date(now - 11 * 1000).toISOString() },
            { ...coords, accuracy: 10, capturedAt: new Date(now - 6 * 1000).toISOString() },
            { ...coords, accuracy: 10, capturedAt: thirdTime.toISOString() },
          ],
        },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.autoCheckedOut).toBe(true);
    const updated = await Attendance.findById(attendance._id);
    expect(updated.checkOutTime.getTime()).toBe(thirdTime.getTime());
    expect(updated.checkoutType).toBe("OUTSIDE_GEOFENCE");
    expect(updated.geofence.offlineReadings).toHaveLength(3);
    expect(updated.geofence.offlineEventId).toBe("offline-event-1");

    const duplicateResponse = createMockRes();
    await attendanceController.syncGeofenceCheckout(
      {
        user: { _id: user._id },
        body: {
          attendanceId: attendance._id.toString(),
          eventId: "offline-event-1",
          proposedCheckoutAt: thirdTime.toISOString(),
          readings: [
            { ...coords, accuracy: 10, capturedAt: new Date(now - 11 * 1000).toISOString() },
            { ...coords, accuracy: 10, capturedAt: new Date(now - 6 * 1000).toISOString() },
            { ...coords, accuracy: 10, capturedAt: thirdTime.toISOString() },
          ],
        },
      },
      duplicateResponse
    );
    expect(duplicateResponse.body.success).toBe(true);
    expect(duplicateResponse.body.duplicate).toBe(true);
    expect(duplicateResponse.body.checkOutTime).toEqual(updated.checkOutTime);

    const conflictingResponse = createMockRes();
    await attendanceController.syncGeofenceCheckout(
      {
        user: { _id: user._id },
        body: {
          attendanceId: attendance._id.toString(),
          eventId: "offline-event-1",
          proposedCheckoutAt: thirdTime.toISOString(),
          readings: [
            { ...coords, latitude: coords.latitude + 0.00001, accuracy: 10, capturedAt: new Date(now - 11 * 1000).toISOString() },
            { ...coords, accuracy: 10, capturedAt: new Date(now - 6 * 1000).toISOString() },
            { ...coords, accuracy: 10, capturedAt: thirdTime.toISOString() },
          ],
        },
      },
      conflictingResponse
    );
    expect(conflictingResponse.statusCode).toBe(409);
    expect(conflictingResponse.body.success).toBe(false);
    expect(conflictingResponse.body.reasonCode).toBe("DUPLICATE_EVENT");
  });

  test("offline sync rejects missing session binding and out-of-order evidence", async () => {
    const company = await Company.create({ name: "Unbound Offline Company" });
    const user = await User.create({
      name: "Unbound Offline Sync",
      email: "unbound-offline-sync@example.com",
      password: "Password123",
      role: "employee",
      companyId: company._id,
    });
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(Date.now() - 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
    });
    const coords = getCoordsAtDistanceNorth(120);
    const times = [Date.now() - 11_000, Date.now() - 6_000, Date.now() - 1_000];
    const requestBody = {
      proposedCheckoutAt: new Date(times[2]).toISOString(),
      readings: times.map((capturedAt) => ({
        ...coords,
        accuracy: 10,
        capturedAt: new Date(capturedAt).toISOString(),
      })),
    };

    const missingIdResponse = createMockRes();
    await attendanceController.syncGeofenceCheckout(
      { user: { _id: user._id }, body: requestBody },
      missingIdResponse
    );
    expect(missingIdResponse.statusCode).toBe(400);
    expect(missingIdResponse.body.success).toBe(false);
    expect((await Attendance.findById(attendance._id)).checkOutTime).toBeFalsy();

    const outOfOrderResponse = createMockRes();
    await attendanceController.syncGeofenceCheckout(
      {
        user: { _id: user._id },
        body: {
          ...requestBody,
          attendanceId: attendance._id.toString(),
          readings: [requestBody.readings[1], requestBody.readings[0], requestBody.readings[2]],
        },
      },
      outOfOrderResponse
    );
    expect(outOfOrderResponse.statusCode).toBe(400);
    expect(outOfOrderResponse.body.success).toBe(false);
    expect((await Attendance.findById(attendance._id)).checkOutTime).toBeFalsy();
  });

  test("offline sync does not close attendance during a historical break", async () => {
    const company = await Company.create({ name: "Historical Break Company" });
    const user = await User.create({
      name: "Break During Offline Sync",
      email: "break-during-offline-sync@example.com",
      password: "Password123",
      role: "employee",
      companyId: company._id,
    });
    const now = Date.now();
    const captureTimes = [now - 11_000, now - 6_000, now - 1_000];
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(now - 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
      breaks: [{
        startTime: new Date(captureTimes[0] - 1_000),
        endTime: new Date(captureTimes[2] + 1_000),
        duration: 1,
      }],
    });
    const coords = getCoordsAtDistanceNorth(120);
    const res = createMockRes();

    await attendanceController.syncGeofenceCheckout(
      {
        user: { _id: user._id },
        body: {
          attendanceId: attendance._id.toString(),
          proposedCheckoutAt: new Date(captureTimes[2]).toISOString(),
          readings: captureTimes.map((capturedAt) => ({
            ...coords,
            accuracy: 10,
            capturedAt: new Date(capturedAt).toISOString(),
          })),
        },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.synced).toBe(false);
    expect(res.body.reasonCode).toBe("ACTIVE_BREAK_AT_EVENT_TIME");
    const saved = await Attendance.findById(attendance._id);
    expect(saved.checkOutTime).toBeFalsy();
    expect(saved.breaks[0].duration).toBe(1);
  });

  test("offline sync does not close attendance for a historical permission that has since expired", async () => {
    const company = await Company.create({ name: "Historical Permission Company" });
    const user = await User.create({
      name: "Permission During Offline Sync",
      email: "permission-during-offline-sync@example.com",
      password: "Password123",
      role: "employee",
      companyId: company._id,
    });
    const now = Date.now();
    const captureTimes = [now - 11_000, now - 6_000, now - 1_000];
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(now - 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
    });
    await OutsideGeofencePermission.create({
      employeeId: user._id,
      companyId: company._id,
      attendanceId: attendance._id,
      permissionDate: getToday(),
      startAt: new Date(captureTimes[0] - 1_000),
      endAt: new Date(captureTimes[2] + 1_000),
      reason: "Historical client visit",
      source: "MOBILE",
      status: "EXPIRED",
      approvedAt: new Date(captureTimes[0] - 2_000),
    });
    const coords = getCoordsAtDistanceNorth(120);
    const res = createMockRes();

    await attendanceController.syncGeofenceCheckout(
      {
        user: { _id: user._id },
        body: {
          attendanceId: attendance._id.toString(),
          proposedCheckoutAt: new Date(captureTimes[2]).toISOString(),
          readings: captureTimes.map((capturedAt) => ({
            ...coords,
            accuracy: 10,
            capturedAt: new Date(capturedAt).toISOString(),
          })),
        },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.synced).toBe(false);
    expect(res.body.reasonCode).toBe("ACTIVE_PERMISSION_AT_EVENT_TIME");
    expect((await Attendance.findById(attendance._id)).checkOutTime).toBeFalsy();
  });

  test("a permission beginning after the offline checkout time does not suppress it", async () => {
    const company = await Company.create({ name: "Future Permission Company" });
    const user = await User.create({
      name: "Future Permission Employee",
      email: "future-permission-employee@example.com",
      password: "Password123",
      role: "employee",
      companyId: company._id,
    });
    const now = Date.now();
    const captureTimes = [now - 11_000, now - 6_000, now - 1_000];
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(now - 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
    });
    await OutsideGeofencePermission.create({
      employeeId: user._id,
      companyId: company._id,
      attendanceId: attendance._id,
      permissionDate: getToday(),
      startAt: new Date(now),
      endAt: new Date(now + 60 * 60 * 1000),
      reason: "Permission after checkout",
      source: "MOBILE",
      status: "APPROVED",
      approvedAt: new Date(now),
    });
    const coords = getCoordsAtDistanceNorth(120);
    const res = createMockRes();

    await attendanceController.syncGeofenceCheckout(
      {
        user: { _id: user._id },
        body: {
          attendanceId: attendance._id.toString(),
          proposedCheckoutAt: new Date(captureTimes[2]).toISOString(),
          readings: captureTimes.map((capturedAt) => ({
            ...coords,
            accuracy: 10,
            capturedAt: new Date(capturedAt).toISOString(),
          })),
        },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(new Date(res.body.checkOutTime).getTime()).toBe(captureTimes[2]);
  });

  test("offline sync never returns checkout success when atomic finalization fails", async () => {
    const company = await Company.create({ name: "Finalization Failure Company" });
    const user = await User.create({
      name: "Failed Offline Finalization",
      email: "failed-offline-finalization@example.com",
      password: "Password123",
      role: "employee",
      companyId: company._id,
    });
    const now = Date.now();
    const captureTimes = [now - 11_000, now - 6_000, now - 1_000];
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(now - 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
    });
    const coords = getCoordsAtDistanceNorth(120);
    const findOneAndUpdate = Attendance.findOneAndUpdate.bind(Attendance);
    let updateCount = 0;
    const updateSpy = jest
      .spyOn(Attendance, "findOneAndUpdate")
      .mockImplementation((...args) => {
        updateCount += 1;
        if (updateCount === 3) {
          return Promise.reject(new Error("simulated attendance write failure"));
        }
        return findOneAndUpdate(...args);
      });
    const res = createMockRes();

    try {
      await attendanceController.syncGeofenceCheckout(
        {
          user: { _id: user._id },
          body: {
            attendanceId: attendance._id.toString(),
            proposedCheckoutAt: new Date(captureTimes[2]).toISOString(),
            readings: captureTimes.map((capturedAt) => ({
              ...coords,
              accuracy: 10,
              capturedAt: new Date(capturedAt).toISOString(),
            })),
          },
        },
        res
      );
    } finally {
      updateSpy.mockRestore();
    }

    expect(res.statusCode).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.body.synced).not.toBe(true);
    expect((await Attendance.findById(attendance._id)).checkOutTime).toBeFalsy();
  });

  test("5c. A confirmed inside reading immediately cancels pending verification", async () => {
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

    // 1. Goes outside -> starts persisted verification.
    const res1 = createMockRes();
    const req1 = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...getLocationPayload(120),
      },
    };
    await attendanceController.checkLocationGeofence(req1, res1);
    expect(res1.body.autoCheckoutPending).toBe(true);
    expect(res1.body.autoCheckedOut).toBe(false);

    // 2. Returns inside.
    const res2 = createMockRes();
    const req2 = {
      user: { _id: user._id },
      body: {
        userId: user._id.toString(),
        ...getLocationPayload(15, 5),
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

  test("5d. Missing accuracy and capture time hold verification without timer checkout", async () => {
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
        ...getCoordsAtDistanceNorth(120),
        consecutiveOutsideReadings: 5,
        immediate: true,
      },
    };

    await attendanceController.checkLocationGeofence(req, res);
    expect(res.body.autoCheckoutPending).toBe(true);
    expect(res.body.autoCheckedOut).toBe(false);

    const updatedAtt = await Attendance.findById(attendance._id);
    expect(updatedAtt.checkOutTime).toBeFalsy();
    expect(updatedAtt.geofence.status).toBe("LOCATION_UNAVAILABLE");
    expect(updatedAtt.geofence.consecutiveOutsideCount).toBe(0);
  });

  test("uncertain boundary and poor-accuracy readings never begin outside confirmation", async () => {
    const user = await User.create({
      name: "Uncertain GPS",
      email: "uncertain-gps@example.com",
      password: "Password123",
      role: "employee",
    });
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(Date.now() - 60 * 60 * 1000),
      approvalStatus: "approved",
    });

    for (const [distance, accuracy] of [[75, 15], [85, 20], [150, 80]]) {
      const response = createMockRes();
      await attendanceController.checkLocationGeofence(
        {
          user: { _id: user._id },
          body: {
            userId: user._id.toString(),
            ...getLocationPayload(distance, accuracy),
          },
        },
        response
      );
      expect(response.statusCode).toBe(200);
      expect(response.body.autoCheckedOut).toBe(false);
      expect(response.body.locationStatus).toBe("LOCATION_UNAVAILABLE");
    }

    const updated = await Attendance.findById(attendance._id);
    expect(updated.checkOutTime).toBeFalsy();
    expect(updated.geofence.consecutiveOutsideCount).toBe(0);
  });

  test("Manual checkout endpoint rejects single-reading OUTSIDE_GEOFENCE requests", async () => {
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

    expect(res.statusCode).toBe(409);
    expect(res.body.errorCode).toBe("GEOFENCE_VERIFICATION_REQUIRED");
    const updated = await Attendance.findById(attendance._id);
    expect(updated.checkOutTime).toBeFalsy();
  });

  test("5f. Server recovery keeps pending verification until fresh location arrives", async () => {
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
      geofence: {
        status: "VERIFYING",
        outsideSince: new Date(Date.now() - 40 * 1000),
        checkoutDeadline: new Date(Date.now() - 10 * 1000),
        consecutiveOutsideCount: 3,
        lastLocationAt: new Date(Date.now() - 20 * 1000),
        lastDistance: 120,
        lastAccuracy: 10,
        verificationId: "recovery-verification",
      },
      status: "present",
      approvalStatus: "approved",
    });

    const restoredCount =
      await attendanceController.restorePendingGeofenceCheckouts();
    expect(restoredCount).toBe(1);

    const updatedAttendance = await Attendance.findById(attendance._id);
    expect(updatedAttendance.checkOutTime).toBeFalsy();
    expect(updatedAttendance.geofence.status).toBe("VERIFYING");
  });

  test("5g. Persistent scheduler completes checkout from fresh post-deadline GPS", async () => {
    const user = await User.create({
      name: "Scheduler Checkout",
      email: "scheduler.checkout@example.com",
      password: "Password123",
      role: "employee",
    });
    const now = new Date();
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(now.getTime() - 2 * 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
      geofence: {
        status: "VERIFYING",
        autoCheckoutStatus: "VERIFYING",
        outsideSince: new Date(now.getTime() - 40 * 1000),
        checkoutDeadline: new Date(now.getTime() - 10 * 1000),
        consecutiveOutsideCount: 3,
        lastLatitude: getCoordsAtDistanceNorth(120).latitude,
        lastLongitude: OFFICE_LOCATION.longitude,
        lastDistance: 120,
        lastAccuracy: 10,
        lastLocationAt: new Date(now.getTime() - 5 * 1000),
        lastLocationReceivedAt: new Date(now.getTime() - 4 * 1000),
        verificationId: "scheduler-verification",
      },
    });

    const result = await processPendingGeofenceCheckouts({ now });

    expect(result.processed).toBe(1);
    const updated = await Attendance.findById(attendance._id);
    expect(updated.checkOutTime).toBeInstanceOf(Date);
    expect(updated.geofence.autoCheckoutStatus).toBe("COMPLETED");
  });

  test("5h. Persistent scheduler leaves stale GPS pending", async () => {
    const company = await Company.create({ name: "Scheduler Alerts" });
    const admin = await User.create({
      name: "Scheduler Admin",
      email: "scheduler.admin@example.com",
      password: "Password123",
      role: "admin",
      companyId: company._id,
      phoneNumber: "+15550000001",
    });
    const user = await User.create({
      name: "Scheduler Stale GPS",
      email: "scheduler.stale@example.com",
      password: "Password123",
      role: "employee",
      companyId: company._id,
      phoneNumber: "+15550000002",
    });
    const now = new Date();
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(now.getTime() - 2 * 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
      geofence: {
        status: "VERIFYING",
        autoCheckoutStatus: "VERIFYING",
        outsideSince: new Date(now.getTime() - 60 * 1000),
        checkoutDeadline: new Date(now.getTime() - 30 * 1000),
        consecutiveOutsideCount: 3,
        lastDistance: 120,
        lastAccuracy: 10,
        lastLocationAt: new Date(now.getTime() - 30 * 1000),
      },
    });

    await processPendingGeofenceCheckouts({ now });

    const updated = await Attendance.findById(attendance._id);
    expect(updated.checkOutTime).toBeFalsy();
    expect(updated.geofence.autoCheckoutStatus).toBe("PENDING");
    expect(updated.geofence.autoCheckoutReason).toBe("LOCATION_STALE");
    expect(await Alert.countDocuments({
      type: "ATTENDANCE_GEOFENCE_VERIFICATION_PENDING",
    })).toBe(1);
    expect(await Notification.countDocuments({
      userId: admin._id,
      type: "ATTENDANCE_GEOFENCE_VERIFICATION_PENDING",
    })).toBe(1);
  });

  test("5e. immediate flag cannot skip confirmations or countdown", async () => {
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
    expect(res.body.autoCheckedOut).toBe(false);
    expect(res.body.locationStatus).toBe("LOCATION_UNAVAILABLE");

    const updatedAtt = await Attendance.findById(attendance._id);
    expect(updatedAtt.checkOutTime).toBeFalsy();
  });

  test("6. Active break holds geofence verification", async () => {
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
    expect(res.body.isOnBreak).toBe(true);
    expect(res.body.autoCheckedOut).toBe(false);
    expect(res.body.locationStatus).toBe("LOCATION_UNAVAILABLE");
    expect(res.body.message).toContain("active break");

    // Verify database: NOT checked out
    const updatedAtt = await Attendance.findById(attendance._id);
    expect(updatedAtt.checkOutTime).toBeFalsy();

    const updatedSession = await Session.findById(session._id);
    expect(updatedSession.status).toBe("break");
  });

  test("7. Client-supplied break status and distance do not count as GPS verification", async () => {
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
    expect(res.body.autoCheckedOut).toBe(false);
    expect(res.body.locationStatus).toBe("LOCATION_UNAVAILABLE");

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

  test("9. Session heartbeat does not perform geofence checkout", async () => {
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
    expect(res.body.autoCheckedOut).toBe(false);
    expect(res.body.message).toContain("check-location");

    const unchangedSession = await Session.findById(session._id);
    expect(unchangedSession.status).toBe("break");
  });

  test("10. Break end outside does not check out without fresh post-break verification", async () => {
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

    // BREAK_OUT while outside ends the break but requires later location updates.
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
    expect(resOutside.body.autoCheckedOut).not.toBe(true);

    const attOutsideUpdated = await Attendance.findById(attOutside._id);
    expect(attOutsideUpdated.breaks[0].endTime).not.toBeNull();
    expect(attOutsideUpdated.checkOutTime).toBeFalsy();
    expect(attOutsideUpdated.autoCheckedOut).toBe(false);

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

  test("11. Invalid and future GPS readings preserve pending verification evidence", async () => {
    const user = await User.create({
      name: "Paused Verification",
      email: "paused-verification@example.com",
      password: "Password123",
      role: "employee",
    });
    const now = new Date();
    const attendance = await Attendance.create({
      userId: user._id,
      userType: "employee",
      date: getToday(),
      checkInTime: new Date(now.getTime() - 60 * 60 * 1000),
      status: "present",
      approvalStatus: "approved",
      geofence: {
        status: "VERIFYING",
        outsideSince: new Date(now.getTime() - 20 * 1000),
        checkoutDeadline: new Date(now.getTime() + 10 * 1000),
        consecutiveOutsideCount: 2,
        verificationId: "paused-verification-id",
        lastLocationAt: new Date(now.getTime() - 5 * 1000),
        lastDistance: 120,
        lastAccuracy: 10,
      },
      outsideGeofenceAt: new Date(now.getTime() - 20 * 1000),
      outsideGeofenceCountdown: 30,
      outsideGeofenceReadingCount: 2,
    });

    const lowAccuracyRes = createMockRes();
    await attendanceController.checkLocationGeofence(
      {
        user: { _id: user._id },
        body: {
          userId: user._id.toString(),
          ...getLocationPayload(120, 80, now.getTime()),
        },
      },
      lowAccuracyRes
    );

    let updated = await Attendance.findById(attendance._id);
    expect(lowAccuracyRes.body.reasonCode).toBe("GPS_ACCURACY_LOW");
    expect(updated.geofence.status).toBe("LOCATION_UNAVAILABLE");
    expect(updated.geofence.outsideSince).not.toBeNull();
    expect(updated.geofence.checkoutDeadline).not.toBeNull();
    expect(updated.geofence.consecutiveOutsideCount).toBe(2);
    expect(updated.geofence.verificationId).toBe("paused-verification-id");

    const futureRes = createMockRes();
    await attendanceController.checkLocationGeofence(
      {
        user: { _id: user._id },
        body: {
          userId: user._id.toString(),
          ...getLocationPayload(120, 10, now.getTime() + 60 * 1000),
        },
      },
      futureRes
    );

    updated = await Attendance.findById(attendance._id);
    expect(futureRes.body.reasonCode).toBe("LOCATION_TIMESTAMP_FUTURE");
    expect(updated.geofence.consecutiveOutsideCount).toBe(2);
    expect(updated.geofence.verificationId).toBe("paused-verification-id");
  });
});
