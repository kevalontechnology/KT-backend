const env = require("../config/env");
const { verifyAppCheckToken } = require("../services/appCheck.service");

const parseAppIds = (value) =>
  String(value || "")
    .split(",")
    .map((appId) => appId.trim())
    .filter(Boolean);

const getRequestSource = (req) => {
  if (
    String(req.headers?.["x-client-platform"] || "")
      .trim()
      .toLowerCase() === "web"
  ) {
    return "web";
  }
  return req.verifiedMobilePlatform || "unverified_client";
};

const logAppCheckResult = (req) => {
  console.info(
    JSON.stringify({
      event: "attendance.app_check",
      requestId: req.requestId || null,
      requestSource: getRequestSource(req),
      appCheckTokenPresent: req.attendanceAppCheck?.tokenPresent === true,
      appCheckVerificationResult:
        req.attendanceAppCheck?.verificationResult || "not_checked",
      firebaseAppIdAllowlisted:
        req.attendanceAppCheck?.appIdAllowlisted === true,
      appCheckVerificationErrorCode:
        req.attendanceAppCheck?.verificationErrorCode || null,
      verifiedMobilePlatform: req.verifiedMobilePlatform || null,
    })
  );
};

const verifyMobileAppCheck = async (req, res, next) => {
  req.verifiedMobilePlatform = null;
  const token = req.get("X-Firebase-AppCheck");
  req.attendanceAppCheck = {
    tokenPresent: Boolean(token),
    verificationResult: token ? "verification_pending" : "missing_token",
    appIdAllowlisted: false,
  };

  if (!token) {
    logAppCheckResult(req);
    return next();
  }

  try {
    const decodedToken = await verifyAppCheckToken(token);
    const appId = decodedToken.app_id || decodedToken.appId || decodedToken.sub;
    const androidAppIds = parseAppIds(env.FIREBASE_ANDROID_APP_IDS);
    const iosAppIds = parseAppIds(env.FIREBASE_IOS_APP_IDS);
    const isAndroidApp = androidAppIds.includes(appId);
    const isIOSApp = iosAppIds.includes(appId);

    if (isAndroidApp || isIOSApp) {
      req.attendanceAppCheck = {
        tokenPresent: true,
        verificationResult: "verified_allowlisted",
        appIdAllowlisted: true,
      };
    } else {
      req.attendanceAppCheck = {
        tokenPresent: true,
        verificationResult: "verified_not_allowlisted",
        appIdAllowlisted: false,
      };
    }

    if (isAndroidApp) {
      req.verifiedMobilePlatform = "android_app";
      logAppCheckResult(req);
      return next();
    }

    if (isIOSApp) {
      req.verifiedMobilePlatform = "ios_app";
      logAppCheckResult(req);
      return next();
    }

    logAppCheckResult(req);
    return next();
  } catch (error) {
    req.attendanceAppCheck = {
      tokenPresent: true,
      verificationResult: "verification_failed",
      appIdAllowlisted: false,
      verificationErrorCode: error.code || "unknown",
    };
    logAppCheckResult(req);
    return res.status(401).json({
      success: false,
      message: "Firebase App Check token verification failed.",
    });
  }
};

module.exports = verifyMobileAppCheck;
