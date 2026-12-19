const env = require("../config/env");
const { verifyAppCheckToken } = require("../services/appCheck.service");

const parseAppIds = (value) =>
  String(value || "")
    .split(",")
    .map((appId) => appId.trim())
    .filter(Boolean);

const verifyMobileAppCheck = async (req, res, next) => {
  req.verifiedMobilePlatform = null;
  const token = req.get("X-Firebase-AppCheck");

  if (!token) {
    return next();
  }

  try {
    const decodedToken = await verifyAppCheckToken(token);
    const appId = decodedToken.app_id || decodedToken.appId || decodedToken.sub;
    const androidAppIds = parseAppIds(env.FIREBASE_ANDROID_APP_IDS);
    const iosAppIds = parseAppIds(env.FIREBASE_IOS_APP_IDS);

    if (androidAppIds.includes(appId)) {
      req.verifiedMobilePlatform = "android_app";
      return next();
    }

    if (iosAppIds.includes(appId)) {
      req.verifiedMobilePlatform = "ios_app";
      return next();
    }

    return next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: "Firebase App Check token verification failed.",
    });
  }
};

module.exports = verifyMobileAppCheck;
