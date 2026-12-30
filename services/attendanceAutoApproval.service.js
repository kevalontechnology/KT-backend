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

module.exports = {
  ATTENDANCE_TIME_ZONE,
  MOBILE_AUTO_APPROVAL_CUTOFF_TIME,
  getISTClock,
  isBeforeMobileAutoApprovalCutoff,
};
