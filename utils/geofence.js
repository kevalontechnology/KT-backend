/**
 * GPS Geofencing Utility for Employee Attendance
 * Office: Solaris Business Hub, 913, 9th Floor
 * Coordinates: 23.058290, 72.539190
 * Default radius: 70 meters
 */

const parsePositiveNumber = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const parsePositiveInteger = (value, fallback) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const normalizeRadiusMeters = (value) => {
  const radius = Number(value);
  return Number.isFinite(radius) && radius >= 70 && radius <= 100 ? radius : 70;
};

const OFFICE_LOCATION = {
  name: "Solaris Business Hub, 913, 9th Floor",
  latitude: parseFloat(process.env.OFFICE_LATITUDE) || 23.058290,
  longitude: parseFloat(process.env.OFFICE_LONGITUDE) || 72.539190,
  radiusMeters: normalizeRadiusMeters(process.env.OFFICE_RADIUS_METERS),
};

const CHECK_IN_RADIUS_METERS =
  normalizeRadiusMeters(process.env.CHECK_IN_RADIUS_METERS);

const AUTO_CHECKOUT_RADIUS_METERS = normalizeRadiusMeters(
  process.env.OFFICE_RADIUS_METERS
);

const GEOFENCE_AUTO_CHECKOUT_DELAY_SECONDS =
  parsePositiveInteger(process.env.GEOFENCE_AUTO_CHECKOUT_DELAY_SECONDS, 30);

const GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD =
  parsePositiveInteger(
    process.env.MIN_OUTSIDE_CONFIRMATIONS ??
      process.env.GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
    3
  );

const GEOFENCE_LOCATION_DISTANCE_FILTER_METERS =
  parsePositiveNumber(process.env.GEOFENCE_LOCATION_DISTANCE_FILTER_METERS, 10);

const GEOFENCE_MAX_GPS_ACCURACY_METERS =
  parsePositiveNumber(
    process.env.MAX_GPS_ACCURACY_METERS ??
      process.env.GEOFENCE_MAX_GPS_ACCURACY_METERS,
    20
  );

const LOCATION_FETCH_INTERVAL_SECONDS = parsePositiveInteger(
  process.env.LOCATION_FETCH_INTERVAL_SECONDS,
  20
);
const OUTSIDE_LOCATION_INTERVAL_SECONDS = parsePositiveInteger(
  process.env.OUTSIDE_LOCATION_INTERVAL_SECONDS,
  5
);
const MAX_LOCATION_AGE_SECONDS = parsePositiveInteger(
  process.env.MAX_LOCATION_AGE_SECONDS,
  10
);
const MAX_OUTSIDE_UPDATE_GAP_SECONDS = parsePositiveInteger(
  process.env.MAX_OUTSIDE_UPDATE_GAP_SECONDS,
  MAX_LOCATION_AGE_SECONDS
);
const FINAL_LOCATION_VERIFICATION =
  String(process.env.FINAL_LOCATION_VERIFICATION ?? "true").toLowerCase() !==
  "false";

const isWebAttendanceRequest = (req) =>
  String(req.headers?.["x-client-platform"] || "")
    .trim()
    .toLowerCase() === "web";

/**
 * Calculates real-world distance in meters between two points using the Haversine formula.
 * @param {number} lat1 
 * @param {number} lon1 
 * @param {number} lat2 
 * @param {number} lon2 
 * @returns {number} Distance in meters
 */
function calculateDistanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371e3; // Earth's mean radius in meters
  const toRad = (deg) => (deg * Math.PI) / 180;

  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const deltaPhi = toRad(lat2 - lat1);
  const deltaLambda = toRad(lon2 - lon1);

  const a =
    Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c;
}

/**
 * Validates whether the given request body contains valid GPS coordinates within the geofence.
 * @param {object} body - Request payload containing latitude/longitude
 * @returns {{ isInside: boolean, distance: number|null, latitude: number|null, longitude: number|null, error: string|null }}
 */
function validateAttendanceGeofence(body, allowedRadius = OFFICE_LOCATION.radiusMeters) {
  if (!body) {
    return {
      isInside: false,
      distance: null,
      latitude: null,
      longitude: null,
      error: "Location coordinates are required. Please ensure location permission and GPS are enabled.",
    };
  }

  // Support explicit exit / out-of-radius flags sent directly by background listeners
  if (body.isOutside === true || body.geofenceExit === true || body.event === "exit" || body.outOfRadius === true) {
    return {
      isInside: false,
      distance: body.distance ? Math.round(Number(body.distance)) : 100,
      latitude: body.latitude || body.lat || null,
      longitude: body.longitude || body.lng || null,
      error: "Device reported out-of-radius geofence exit.",
    };
  }

  const rawLat =
    body.latitude !== undefined
      ? body.latitude
      : body.lat !== undefined
      ? body.lat
      : body.location?.latitude !== undefined
      ? body.location.latitude
      : body.location?.lat !== undefined
      ? body.location.lat
      : body.coords?.latitude !== undefined
      ? body.coords.latitude
      : body.position?.coords?.latitude !== undefined
      ? body.position.coords.latitude
      : body.currentLocation?.latitude !== undefined
      ? body.currentLocation.latitude
      : null;

  const rawLon =
    body.longitude !== undefined
      ? body.longitude
      : body.lng !== undefined
      ? body.lng
      : body.long !== undefined
      ? body.long
      : body.location?.longitude !== undefined
      ? body.location.longitude
      : body.location?.lng !== undefined
      ? body.location.lng
      : body.coords?.longitude !== undefined
      ? body.coords.longitude
      : body.position?.coords?.longitude !== undefined
      ? body.position.coords.longitude
      : body.currentLocation?.longitude !== undefined
      ? body.currentLocation.longitude
      : null;

  const directDistance =
    body.distance !== undefined
      ? parseFloat(body.distance)
      : body.distanceFromOffice !== undefined
      ? parseFloat(body.distanceFromOffice)
      : null;

  if (
    (rawLat === null || rawLat === undefined || rawLon === null || rawLon === undefined) &&
    directDistance !== null &&
    !Number.isNaN(directDistance)
  ) {
    const roundedDist = Math.round(directDistance);
    const isInside = roundedDist <= allowedRadius;
    return {
      isInside,
      distance: roundedDist,
      latitude: null,
      longitude: null,
      error: isInside
        ? null
        : `You are outside the office location (${roundedDist}m away). Attendance can only be marked within ${allowedRadius} meters of the office.`,
    };
  }

  if (rawLat === null || rawLat === undefined || rawLon === null || rawLon === undefined) {
    return {
      isInside: false,
      distance: null,
      latitude: null,
      longitude: null,
      error: "Location permission and GPS coordinates are required to mark attendance.",
    };
  }

  const lat = parseFloat(rawLat);
  const lon = parseFloat(rawLon);

  if (Number.isNaN(lat) || Number.isNaN(lon)) {
    return {
      isInside: false,
      distance: null,
      latitude: null,
      longitude: null,
      error: "Invalid GPS coordinates provided.",
    };
  }

  // Check GPS accuracy if provided
  const rawAccuracy =
    body.accuracy ??
    body.location?.accuracy ??
    body.coords?.accuracy ??
    body.position?.coords?.accuracy;
  if (rawAccuracy !== undefined && rawAccuracy !== null) {
    const accuracy = parseFloat(rawAccuracy);
    if (!Number.isNaN(accuracy) && accuracy > GEOFENCE_MAX_GPS_ACCURACY_METERS) {
      return {
        isInside: false,
        distance: null,
        latitude: lat,
        longitude: lon,
        error: "GPS accuracy is too low to verify your location reliably. Please wait for better signal.",
      };
    }
  }

  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return {
      isInside: false,
      distance: null,
      latitude: null,
      longitude: null,
      error: "Invalid GPS coordinates provided.",
    };
  }

  const distance = calculateDistanceMeters(
    lat,
    lon,
    OFFICE_LOCATION.latitude,
    OFFICE_LOCATION.longitude
  );

  const roundedDistance = Math.round(distance);

  // Exactly the configured radius is inside.
  if (roundedDistance > allowedRadius) {
    return {
      isInside: false,
      distance: roundedDistance,
      latitude: lat,
      longitude: lon,
      error: `You are outside the office location (${roundedDistance}m away). Attendance can only be marked within ${allowedRadius} meters of the office.`,
    };
  }

  return {
    isInside: true,
    distance: roundedDistance,
    latitude: lat,
    longitude: lon,
    error: null,
  };
}

/**
 * Determines whether the user/attendance is currently on break ("break-start").
 * Rules:
 * - If Attendance document has an active break (breaks array item without endTime)
 * - If Attendance status is break or break-start
 * - If Session has status 'break' or 'break-start'
 * - Request body payload status fallback for frontend listeners and test suites
 * 
 * @param {object} attendance 
 * @param {object} session 
 * @param {object} body 
 * @returns {boolean}
 */
function isBreakStartActive(attendance, session = null, body = {}) {
  // 1. Check if attendance document has an active running break (break started, no end time)
  if (attendance && Array.isArray(attendance.breaks)) {
    const hasActiveBreak = attendance.breaks.some((b) => !b.endTime);
    if (hasActiveBreak) {
      return true;
    }
  }

  if (attendance?.isOnBreak === true) {
    return true;
  }

  // 2. Check attendance status field if present
  if (attendance && typeof attendance.status === "string") {
    const attStatus = attendance.status.trim().toLowerCase().replace(/[\s_-]+/g, "");
    if (attStatus === "breakstart" || attStatus === "break" || attStatus === "onbreak") {
      return true;
    }
  }

  // 3. Check active session status
  if (session && typeof session.status === "string") {
    const sessStatus = session.status.trim().toLowerCase().replace(/[\s_-]+/g, "");
    if (sessStatus === "break" || sessStatus === "breakstart" || sessStatus === "onbreak") {
      return true;
    }
  }

  // 4. Check body payload flags or statuses (for compatibility with existing tests and heartbeats)
  const rawStatus = (
    body?.status ||
    body?.attendanceStatus ||
    body?.currentStatus ||
    body?.breakStatus ||
    body?.action ||
    ""
  )
    .toString()
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");

  if (
    rawStatus === "breakstart" ||
    rawStatus === "break" ||
    rawStatus === "onbreak" ||
    rawStatus === "breakstarted" ||
    body?.isBreak === true ||
    body?.onBreak === true ||
    body?.isOnBreak === true
  ) {
    return true;
  }

  return false;
}

module.exports = {
  OFFICE_LOCATION,
  CHECK_IN_RADIUS_METERS,
  AUTO_CHECKOUT_RADIUS_METERS,
  GEOFENCE_AUTO_CHECKOUT_DELAY_SECONDS,
  LOCATION_FETCH_INTERVAL_SECONDS,
  GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
  GEOFENCE_LOCATION_DISTANCE_FILTER_METERS,
  GEOFENCE_MAX_GPS_ACCURACY_METERS,
  OUTSIDE_LOCATION_INTERVAL_SECONDS,
  MAX_LOCATION_AGE_SECONDS,
  MAX_OUTSIDE_UPDATE_GAP_SECONDS,
  FINAL_LOCATION_VERIFICATION,
  isWebAttendanceRequest,
  calculateDistanceMeters,
  validateAttendanceGeofence,
  isBreakStartActive,
  autoCheckoutRadiusMeters: AUTO_CHECKOUT_RADIUS_METERS,
  consecutiveExitThreshold: GEOFENCE_CONSECUTIVE_EXIT_THRESHOLD,
  timeOutsideThresholdSeconds: GEOFENCE_AUTO_CHECKOUT_DELAY_SECONDS,
  maxGpsAccuracyMeters: GEOFENCE_MAX_GPS_ACCURACY_METERS,
  distanceFilterMeters: GEOFENCE_LOCATION_DISTANCE_FILTER_METERS,
};
