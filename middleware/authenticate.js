const { verifyAccessToken } = require('../utils/jwt');
const User = require('../models/User');
const FinanceUser = require('../models/FinanceUser');

// Ultra-fast in-memory user cache (60s TTL) to bypass MongoDB lookup on repeated API calls
const userCache = new Map();
const CACHE_TTL_MS = 60 * 1000; // 60 seconds

const invalidateUserCache = (userId) => {
  if (userId) userCache.delete(userId.toString());
};

/**
 * Express middleware to authenticate requests with JWT access token
 * @param {import('express').Request} req 
 * @param {import('express').Response} res 
 * @param {import('express').NextFunction} next 
 */
const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        message: 'Access token is missing or invalid'
      });
    }

    const token = authHeader.split(' ')[1];
    let decoded;

    try {
      decoded = verifyAccessToken(token);
    } catch (err) {
      return res.status(401).json({
        success: false,
        message: 'Access token has expired or is invalid'
      });
    }

    const userIdStr = decoded.userId || decoded.id || decoded._id || decoded.sub;

    if (!userIdStr) {
      return res.status(401).json({
        success: false,
        message: 'Access token is invalid: missing user identifier'
      });
    }

    const now = Date.now();
    let user;

    // Check fast in-memory cache
    if (userCache.has(String(userIdStr))) {
      const cached = userCache.get(String(userIdStr));
      if (now - cached.timestamp < CACHE_TTL_MS) {
        user = cached.user;
      } else {
        userCache.delete(String(userIdStr));
      }
    }

    // Cache miss: fetch from MongoDB
    if (!user) {
      const mongoose = require('mongoose');
      if (mongoose.Types.ObjectId.isValid(userIdStr)) {
        if (typeof User.findOne === 'function') {
          user = await User.findOne({ _id: userIdStr }).setOptions({ includeHidden: true });
        }
        if (!user && typeof User.findById === 'function') {
          user = await User.findById(userIdStr).setOptions({ includeHidden: true });
        }
      }
      if (!user) {
        user = await User.findOne({
          $or: [
            { userId: userIdStr },
            { uniqueID: userIdStr },
            { email: typeof userIdStr === 'string' ? userIdStr.toLowerCase() : userIdStr }
          ]
        }).setOptions({ includeHidden: true });
      }
      if (!user) {
        try {
          const Employee = require('../models/Employee');
          const emp = await Employee.findOne({
            $or: [
              ...(mongoose.Types.ObjectId.isValid(userIdStr) ? [{ _id: userIdStr }] : []),
              { employeeID: userIdStr },
              { employeeCode: typeof userIdStr === 'string' ? userIdStr.toUpperCase() : userIdStr },
              ...(mongoose.Types.ObjectId.isValid(userIdStr) ? [
                { userID: userIdStr },
                { userId: userIdStr }
              ] : [])
            ]
          }).setOptions({ includeDeleted: true, includeArchived: true });
          if (emp) {
            if (emp.userID || emp.userId) {
              const linkedUserId = emp.userID || emp.userId;
              if (mongoose.Types.ObjectId.isValid(linkedUserId)) {
                user = await User.findOne({ _id: linkedUserId }).setOptions({ includeHidden: true });
              }
            }
            if (!user && emp.email) {
              user = await User.findOne({ email: emp.email.toLowerCase() }).setOptions({ includeHidden: true });
            }
          }
        } catch (_) {}
      }

      if (!user) {
        return res.status(401).json({
          success: false,
          message: 'Authentication failed: User no longer exists'
        });
      }
      userCache.set(String(userIdStr), { user, timestamp: now });
    }

    const financeUser = await FinanceUser.findOne({ userId: user._id }).lean();
    if (financeUser) {
      const originalUserId = user._id;
      const financeUserData = { ...financeUser };
      delete financeUserData._id;
      delete financeUserData.userId;

      const merged = {
        ...user,
        ...financeUserData,
        companyId: financeUserData.companyId ?? user.companyId ?? null,
        branchId: financeUserData.branchId ?? user.branchId ?? null,
        financialYearId: financeUserData.financialYearId ?? user.financialYearId ?? null,
        companyCreated: financeUserData.companyCreated ?? user.companyCreated ?? false,
        branchCreated: financeUserData.branchCreated ?? user.branchCreated ?? false,
        financialYearCreated: financeUserData.financialYearCreated ?? user.financialYearCreated ?? false,
      };

      Object.assign(user, merged);
      user._id = originalUserId;
      user.userId = originalUserId;
    }

    // Check if user account is disabled or deactivated
    if (
      user.isDeactivated === true ||
      user.isActive === false
    ) {
      userCache.delete(String(userIdStr));
      return res.status(403).json({
        success: false,
        message: 'Authentication failed: Account is disabled or deactivated'
      });
    }

    if (['employee', 'intern', 'team lead', 'hr'].includes(String(user.role || '').trim().toLowerCase().replace(/[_-]+/g, ' '))) {
      try {
        const Employee = require('../models/Employee');
        const emp = await Employee.findOne({
          $or: [
            { userID: user._id },
            { userId: user._id },
            { email: user.email ? String(user.email).trim().toLowerCase() : null }
          ].filter(Boolean)
        }).select('employeeStatus status isDeactivated');

        if (
          emp &&
          (emp.isDeactivated ||
            (String(emp.employeeStatus || '').toLowerCase() === 'inactive' &&
              String(emp.status || '').toLowerCase() === 'inactive'))
        ) {
          userCache.delete(String(userIdStr));
          return res.status(403).json({
            success: false,
            message: 'Authentication failed: Account is disabled or deactivated'
          });
        }
      } catch (_) {}
    }

    // Check if user account is locked
    if (user.isLocked) {
      userCache.delete(userIdStr);
      return res.status(403).json({
        success: false,
        message: 'Authentication failed: Account is locked'
      });
    }

    // Attach user document to request object
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
};

module.exports = authenticate;
module.exports.invalidateUserCache = invalidateUserCache;
