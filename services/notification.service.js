const mongoose = require('mongoose');
const User = require('../models/User');
const Notification = require('../models/notification');
const ReminderConfig = require('../models/ReminderConfig');
const Alert = require('../models/Alert');
const fcmService = require('./fcm.service');

const serviceError = (message, statusCode, errorCode) => Object.assign(new Error(message), { statusCode, errorCode });
const id = (value) => value?.toString();
const getUserPushTokens = (user) => [...new Set([
  user?.deviceToken,
  ...(user?.notificationTokens || []).map((item) => (
    typeof item === 'string' ? item : item?.token
  ))
].filter((token) => typeof token === 'string' && token.trim()).map((token) => token.trim()))];

const getImageUrl = (meta = {}, imageUrl) => {
  const candidate = imageUrl || meta.imageUrl || meta.imageURL || meta.image_url || meta.image;
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
};

const listNotifications = async (userId, filters = {}) => {
  const query = { userId };
  if (filters.read !== undefined) query.read = filters.read;
  if (filters.type) query.type = filters.type;
  if (filters.category) query.type = new RegExp(filters.category, 'i');
  if (filters.excludeAlerts) {
    query.type = { $not: /ALERT/i };
  }
  if (filters.from || filters.to) {
    query.createdAt = {};
    if (filters.from) query.createdAt.$gte = new Date(filters.from);
    if (filters.to) query.createdAt.$lte = new Date(filters.to);
  }

  const [total, unreadCount, notifications] = await Promise.all([
    Notification.countDocuments({ userId }),
    Notification.countDocuments({ userId, read: false }),
    Notification.find(query).sort({ createdAt: -1 }).lean()
  ]);

  const items = notifications.map((notification) => ({
    id: id(notification._id),
    type: notification.type,
    title: notification.title,
    message: notification.message,
    imageUrl: notification.imageUrl || null,
    companyId: notification.companyId ? id(notification.companyId) : null,
    read: notification.read,
    channel: notification.channel,
    meta: notification.meta || {},
    createdAt: notification.createdAt,
    readAt: notification.readAt || null
  }));

  return {
    unreadCount,
    total,
    items
  };
};

const markNotificationRead = async (notificationId, userId) => {
  if (!mongoose.isValidObjectId(notificationId)) {
    throw serviceError('Notification not found', 404, 'NOTIFICATION_NOT_FOUND');
  }
  const notification = await Notification.findOne({ _id: notificationId, userId });
  if (!notification) throw serviceError('Notification not found', 404, 'NOTIFICATION_NOT_FOUND');

  if (!notification.read) {
    notification.read = true;
    notification.readAt = new Date();
    await notification.save();
  }
  return { id: id(notification._id), read: notification.read, readAt: notification.readAt };
};

const createReminderConfig = async (data, userId) => {
  const config = await ReminderConfig.create({ ...data, createdBy: userId, updatedBy: userId });
  return {
    id: id(config._id),
    companyId: id(config.companyId),
    type: config.type,
    daysBefore: config.daysBefore,
    enabled: config.enabled,
    channels: config.channels,
    config: config.config || {},
    createdAt: config.createdAt,
    updatedAt: config.updatedAt
  };
};

const listReminders = async (companyId, filters = {}) => {
  const query = { companyId };
  if (filters.type) query.type = filters.type;
  if (filters.enabled !== undefined) query.enabled = filters.enabled;
  if (filters.from || filters.to) {
    query.createdAt = {};
    if (filters.from) query.createdAt.$gte = new Date(filters.from);
    if (filters.to) query.createdAt.$lte = new Date(filters.to);
  }

  const configs = await ReminderConfig.find(query).sort({ createdAt: -1 }).lean();
  return configs.map((config) => ({
    id: id(config._id),
    type: config.type,
    daysBefore: config.daysBefore,
    enabled: config.enabled,
    channels: config.channels,
    nextRunAt: null,
    config: config.config || {}
  }));
};

const createAlert = async ({ companyId, type, title, message, severity = 'INFO', meta = {} }) => {
  const alert = await Alert.create({
    companyId,
    type,
    title,
    message,
    severity,
    meta,
    isActive: true,
    acknowledged: false
  });
  return {
    id: id(alert._id),
    companyId: id(alert.companyId),
    type: alert.type,
    severity: alert.severity,
    title: alert.title,
    message: alert.message,
    meta: alert.meta || {},
    acknowledged: alert.acknowledged,
    createdAt: alert.createdAt
  };
};

const listActiveAlerts = async (companyId, filters = {}) => {
  const query = { companyId, isActive: true, acknowledged: filters.acknowledged ?? false };
  if (filters.type) query.type = filters.type;
  if (filters.severity) query.severity = filters.severity;

  const alerts = await Alert.find(query).sort({ createdAt: -1 }).lean();
  const severityRank = { CRITICAL: 0, WARNING: 1, INFO: 2 };
  return alerts.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]).map((alert) => ({
    id: id(alert._id),
    type: alert.type,
    severity: alert.severity,
    title: alert.title,
    message: alert.message,
    meta: alert.meta || {},
    acknowledged: alert.acknowledged,
    acknowledgedBy: alert.acknowledgedBy ? id(alert.acknowledgedBy) : null,
    acknowledgedAt: alert.acknowledgedAt || null,
    createdAt: alert.createdAt,
    updatedAt: alert.updatedAt
  }));
};

const getAlert = async (alertId) => {
  if (!mongoose.isValidObjectId(alertId)) throw serviceError('Alert not found', 404, 'ALERT_NOT_FOUND');
  const alert = await Alert.findById(alertId).lean();
  if (!alert) throw serviceError('Alert not found', 404, 'ALERT_NOT_FOUND');
  return alert;
};

const acknowledgeAlert = async (alertId, userId) => {
  if (!mongoose.isValidObjectId(alertId)) throw serviceError('Alert not found', 404, 'ALERT_NOT_FOUND');
  const alert = await Alert.findById(alertId);
  if (!alert) throw serviceError('Alert not found', 404, 'ALERT_NOT_FOUND');
  if (!alert.acknowledged) {
    alert.acknowledged = true;
    alert.acknowledgedAt = new Date();
    alert.acknowledgedBy = userId;
    await alert.save();
  }
  return { id: id(alert._id), acknowledged: alert.acknowledged, acknowledgedBy: id(alert.acknowledgedBy), acknowledgedAt: alert.acknowledgedAt };
};

const getNotificationSummary = async (userId, companyId) => {
  const unreadFeed = await Notification.countDocuments({ userId, read: false });

  let activeAlerts = 0;
  let activeReminders = 0;

  if (companyId && mongoose.isValidObjectId(companyId)) {
    activeAlerts = await Alert.countDocuments({ companyId, isActive: true, acknowledged: false });
    activeReminders = await ReminderConfig.countDocuments({ companyId, enabled: true });
  }

  return {
    unreadFeed,
    activeAlerts,
    activeReminders
  };
};

const createNotification = async ({
  userId,
  type,
  title,
  message,
  channel = 'PUSH',
  companyId,
  meta = {},
  imageUrl
}) => {
  const normalizedImageUrl = getImageUrl(meta, imageUrl);
  const notification = await Notification.create({
    userId,
    type,
    title,
    message,
    channel,
    imageUrl: normalizedImageUrl,
    ...(companyId && { companyId }),
    meta: normalizedImageUrl ? { ...meta, imageUrl: normalizedImageUrl } : meta,
    read: false
  });

  try {
    const user = await User.findById(userId).select('deviceToken notificationTokens').lean();
    const tokens = getUserPushTokens(user);
    if (tokens.length) {
      await fcmService.sendPushNotification({
        deviceToken: tokens[0],
        title,
        body: message,
        imageUrl: normalizedImageUrl,
        data: { notificationId: id(notification._id), type, ...meta }
      });
      if (tokens.length > 1) {
        await fcmService.sendMulticastPushNotification(
          tokens.slice(1),
          title,
          message,
          { notificationId: id(notification._id), type, ...meta },
          normalizedImageUrl
        );
      }
    }
  } catch (pushErr) {
    console.error('[FCM] push failed for userId', id(userId), pushErr.message);
  }

  return {
    id: id(notification._id),
    type: notification.type,
    title: notification.title,
    message: notification.message,
    imageUrl: notification.imageUrl || normalizedImageUrl,
    companyId: notification.companyId ? id(notification.companyId) : null,
    read: notification.read,
    channel: notification.channel,
    meta: notification.meta || {},
    createdAt: notification.createdAt,
    readAt: null
  };
};

const createNotificationForRole = async ({
  companyId,
  role,
  type,
  title,
  message,
  channel = 'PUSH',
  meta = {},
  imageUrl
}) => {
  const normalizedImageUrl = getImageUrl(meta, imageUrl);
  if (!role) throw serviceError('Role is required', 400, 'ROLE_REQUIRED');
  if (companyId && !mongoose.isValidObjectId(companyId)) {
    throw serviceError('Company not found', 400, 'INVALID_COMPANY_ID');
  }

  const escapedRole = role.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const roleRegex = new RegExp(`^${escapedRole}$`, 'i');
  const companyObjectId = companyId ? new mongoose.Types.ObjectId(companyId) : null;
  const userQuery = companyObjectId
    ? {
      $or: [
        { companyId: companyObjectId, role: roleRegex },
        {
          companyAccess: {
            $elemMatch: {
              companyId: companyObjectId,
              role: roleRegex,
              isActive: true
            }
          }
        }
      ]
    }
    : { role: roleRegex };

  const users = await User.find(userQuery).select('_id name email deviceToken notificationTokens').lean();

  if (!users.length) {
    return { count: 0, notifications: [] };
  }

  const notifications = [];
  const deviceTokens = [];

  for (const user of users) {
    const notif = await Notification.create({
      userId: user._id,
      type,
      title,
      message,
      channel,
      imageUrl: normalizedImageUrl,
      ...(companyObjectId && { companyId: companyObjectId }),
      meta: normalizedImageUrl ? { ...meta, imageUrl: normalizedImageUrl } : meta,
      read: false
    });

    notifications.push({
      id: id(notif._id),
      userId: id(user._id),
      userName: user.name,
      userEmail: user.email,
      type: notif.type,
      title: notif.title,
      message: notif.message,
      imageUrl: notif.imageUrl || null,
      channel: notif.channel,
      meta: notif.meta || {},
      createdAt: notif.createdAt
    });

    deviceTokens.push(...getUserPushTokens(user));
  }

  const uniqueDeviceTokens = [...new Set(deviceTokens)];
  if (uniqueDeviceTokens.length > 0) {
    try {
      const { sendMulticastPushNotification } = require('./fcm.service');
      await sendMulticastPushNotification(
        uniqueDeviceTokens,
        title,
        message,
        { type, ...meta },
        normalizedImageUrl
      );
    } catch (pushErr) {
      console.error('[FCM] Role multicast push error:', pushErr.message);
    }
  }

  return { count: notifications.length, notifications };
};

const registerDeviceToken = async (userId, deviceToken) => {
  if (!mongoose.isValidObjectId(userId)) {
    throw serviceError('User not found', 404, 'USER_NOT_FOUND');
  }
  const user = await User.findById(userId);
  if (!user) throw serviceError('User not found', 404, 'USER_NOT_FOUND');

  user.deviceToken = deviceToken;
  await user.save();

  return { userId: id(user._id), deviceToken: user.deviceToken };
};

module.exports = {
  listNotifications,
  markNotificationRead,
  createReminderConfig,
  listReminders,
  createAlert,
  listActiveAlerts,
  getAlert,
  acknowledgeAlert,
  getNotificationSummary,
  createNotification,
  createNotificationForRole,
  registerDeviceToken
};
