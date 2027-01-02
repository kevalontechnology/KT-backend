const ATTENDANCE_TIME_ZONE = "Asia/Kolkata";
const MOBILE_AUTO_APPROVAL_CUTOFF_TIME = "10:10";
const MOBILE_AUTO_APPROVAL_CUTOFF_MINUTES = 10 * 60 + 10;

const getISTClock = (date) => {
  const checkInDate = new Date(date);
  if (Number.isNaN(checkInDate.getTime())) {
    throw new TypeError("A valid server timestamp is required.");
  }

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: ATTENDANCE_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(checkInDate);
  const get = (type) => parts.find((part) => part.type === type)?.value;
  const hour = Number(get("hour"));
  const minute = Number(get("minute"));
  const second = Number(get("second"));

  return {
    time: `${get("hour")}:${get("minute")}:${get("second")}.${String(
      checkInDate.getUTCMilliseconds()
    ).padStart(3, "0")}`,
    minutesSinceMidnight: hour * 60 + minute + second / 60,
  };
};

const isBeforeMobileAutoApprovalCutoff = (date) =>
  Math.floor(getISTClock(date).minutesSinceMidnight) <= MOBILE_AUTO_APPROVAL_CUTOFF_MINUTES;

const evaluateMobileAutoApproval = ({
  req,
  settings,
  punchDate,
}) => {
  const xClientPlatform = String(req?.headers?.["x-client-platform"] || "")
    .trim()
    .toLowerCase();
  if (xClientPlatform === "web") {
    return {
      shouldAutoApprove: false,
      reasonCode: "WEB_CHECKIN",
      mobileVerified: false,
      requestSource: "web",
    };
  }

  const verifiedMobilePlatform = req?.verifiedMobilePlatform;
  const mobileVerified = ["android_app", "ios_app"].includes(verifiedMobilePlatform);
  if (!mobileVerified) {
    const verificationResult = req?.attendanceAppCheck?.verificationResult;
    return {
      shouldAutoApprove: false,
      reasonCode:
        verificationResult === "verified_not_allowlisted"
          ? "APP_ID_NOT_ALLOWED"
          : verificationResult === "verification_failed"
            ? "APP_CHECK_INVALID"
            : verificationResult === "missing_token" ||
                req?.attendanceAppCheck?.tokenPresent !== true
              ? "APP_CHECK_MISSING"
              : "MOBILE_SOURCE_UNVERIFIED",
      mobileVerified: false,
      requestSource: "unverified_client",
    };
  }

  if (settings?.autoApproveMobileCheckIns !== true) {
    return {
      shouldAutoApprove: false,
      reasonCode: "AUTO_APPROVAL_DISABLED",
      mobileVerified: true,
      requestSource: verifiedMobilePlatform,
    };
  }

  const punchClock = getISTClock(punchDate);
  const cutoffText =
    typeof settings?.presentUntilTime === "string" &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(settings.presentUntilTime.trim())
      ? settings.presentUntilTime.trim()
      : MOBILE_AUTO_APPROVAL_CUTOFF_TIME;
  const [cutoffHour, cutoffMinute] = cutoffText.split(":").map(Number);
  const cutoffMinutes = cutoffHour * 60 + cutoffMinute;
  const punchMinutes = Math.floor(punchClock.minutesSinceMidnight);
  if (punchMinutes > cutoffMinutes) {
    return {
      shouldAutoApprove: false,
      reasonCode: "AFTER_CUTOFF",
      mobileVerified: true,
      requestSource: verifiedMobilePlatform,
    };
  }

  return {
    shouldAutoApprove: true,
    reasonCode: "AUTO_APPROVED",
    mobileVerified: true,
    requestSource: verifiedMobilePlatform,
  };
};

module.exports = {
  ATTENDANCE_TIME_ZONE,
  MOBILE_AUTO_APPROVAL_CUTOFF_TIME,
  getISTClock,
  isBeforeMobileAutoApprovalCutoff,
  evaluateMobileAutoApproval,
};
