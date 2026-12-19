const verifyAppCheckToken = (token) => {
  const { getAppCheck } = require("firebase-admin/app-check");
  const { firebaseApp } = require("../config/firebase");

  if (!firebaseApp) {
    throw new Error("Firebase Admin is not initialized.");
  }

  return getAppCheck(firebaseApp).verifyToken(token);
};

module.exports = { verifyAppCheckToken };
