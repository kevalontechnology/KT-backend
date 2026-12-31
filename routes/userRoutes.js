const express =
  require("express");

const router =
  express.Router();

const { authLimiter } = require("../middleware/rateLimiter");
 
const { 
  updateProfile,
  getMyProfile,
  uploadProfileImage, 
  registerUser,
  approveEmployee,
  rejectEmployee,
  loginUser, 
  changePassword,
  getAllUsers,
  getLoginActivity,
  adminResetUserPassword,
  sendOTP,
  verifyOTP,
  forgotPassword,
  resetPassword,
  renderResetPasswordPage, 
  refreshUserToken,
  logoutUser,
  deleteUser,
} = require(
  "../controllers/userControllers"
);
const { hideEmployeeRequestByUserId } = require("../controllers/employeeController");

const { protect } = require("../middleware/authMiddleware");
const { authorizeRoles } = require("../middleware/roleMiddleware");
const authenticate = require("../middleware/authenticate");
const upload = require("../middleware/uploadMiddleware");
const profileImageUpload = upload.profileImageUpload || upload.single("profileImage");

const authorizeInactiveEmployeeRequests = (req, res, next) => {
  if (req.query.includeInactive !== "true") return next();
  return protect(req, res, () => authorizeRoles("admin", "hr")(req, res, next));
};

// ================= PROFILE & CLOUDINARY IMAGE =================
router.put(
  "/profile/update",
  protect,
  profileImageUpload,
  updateProfile 
);

router.post(
  "/profile/update",
  protect,
  profileImageUpload,
  updateProfile 
);

router.put(
  "/profile", 
  protect,
  profileImageUpload,
  updateProfile
);

router.post(
  "/profile", 
  protect,
  profileImageUpload,
  updateProfile
);

router.put(
  "/bank-details", 
  protect,
  profileImageUpload,
  updateProfile
);

router.post(
  "/bank-details", 
  protect,
  profileImageUpload,
  updateProfile
);

router.put(
  "/profile/bank-details", 
  protect,
  profileImageUpload,
  updateProfile
);

router.post(
  "/profile/bank-details", 
  protect,
  profileImageUpload,
  updateProfile
);

router.get(
  "/profile", 
  authenticate,
  getMyProfile
);

router.post(
  "/profile/upload",
  protect,
  profileImageUpload,
  uploadProfileImage
);

router.post(
  "/upload-profile-image",
  protect,
  profileImageUpload,
  uploadProfileImage
);

// ================= REGISTER =================
router.post(
  "/register",
  profileImageUpload,
  registerUser
);  //done 

// ================= APPROVE EMPLOYEE =================
router.put( 
  "/approve",
  protect,
  authorizeRoles("admin"),
  approveEmployee
);  //done

router.post(
  "/approve",
  protect,
  authorizeRoles("admin"),
  approveEmployee
);

router.put(
  "/approve/:id",
  protect,
  authorizeRoles("admin"),
  approveEmployee
);

router.post(
  "/approve/:id",
  protect,
  authorizeRoles("admin"),
  approveEmployee
);

router.put(
  "/approve-employee",
  protect,
  authorizeRoles("admin"),
  approveEmployee
);

router.post(
  "/approve-employee",
  protect,
  authorizeRoles("admin"),
  approveEmployee
);

router.put( 
  "/reject", 
  protect,
  authorizeRoles("admin"),
  rejectEmployee
);

router.post(
  "/reject",
  protect,
  authorizeRoles("admin"),
  rejectEmployee
);

// ================= LOGIN =================
router.post(
  "/login",
  authLimiter,
  loginUser
);  //done

// ================= LOGOUT =================
router.post(
  "/logout",
  logoutUser
); //done

// ================= FORGOT PASSWORD =================
router.post(
  "/forgot-password",
  authLimiter,
  forgotPassword
); //done

// ================= RESET PASSWORD =================
router.get(
  "/reset-password",
  renderResetPasswordPage
);

router.put(
  "/reset-password",
  resetPassword
); //done 

router.post("/reset-password", (req, res, next) => {
  const hasLoginToken = (req.headers.authorization || "").startsWith("Bearer ");
  const isAuthenticatedPasswordChange =
    hasLoginToken && !req.body.email && !req.body.token;

  if (isAuthenticatedPasswordChange) {
    return protect(req, res, () => changePassword(req, res, next));
  }

  return resetPassword(req, res, next);
});

// ================= CHANGE PASSWORD =================

router.put(
  "/change-password",
  protect,
  changePassword
); //done

router.post(
  "/change-password",
  protect,
  changePassword
); // compatibility for all panels

// ================= SEND OTP =================
router.post(
  "/send-otp",
  sendOTP
); //done

// ================= VERIFY OTP =================
router.post(
  "/verify-otp",
  verifyOTP
); //done

// ================= REFRESH TOKEN =================
router.post(
  "/refresh-token",
  refreshUserToken
); //done

// ================= GET USERS =================
router.get(
  "/login-activity",
  protect,
  authorizeRoles("admin", "hr"),
  getLoginActivity
);

router.put(
  "/admin/:id/reset-password",
  protect,
  authorizeRoles("admin"),
  adminResetUserPassword
);

router.get(
  "/",
  authorizeInactiveEmployeeRequests,
  getAllUsers
);

router.get(
  "/all",
  authorizeInactiveEmployeeRequests,
  getAllUsers
); //done

router.delete(
  "/:userId/hide",
  protect,
  authorizeRoles("admin", "hr", "super admin"),
  hideEmployeeRequestByUserId
);

router.get(
  "/pending",
  authorizeInactiveEmployeeRequests,
  (req, res, next) => {
    req.query.isApproved = "false";
    return getAllUsers(req, res, next);
  }
);

// ================= DELETE USER =================
router.delete(
  "/delete/:id",
  deleteUser
);

router.delete(
  "/:id",
  deleteUser
);

router.delete(
  "/",
  deleteUser
);

module.exports =
  router;
