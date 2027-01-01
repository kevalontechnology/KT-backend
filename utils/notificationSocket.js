const ROOM_PREFIX = 'employee:';
const emittedNotificationIds = new Set();
const emittedNotificationOrder = [];
const emittedScopedEventIds = new Set();
const emittedScopedEventOrder = [];
const MAX_REMEMBERED_NOTIFICATIONS = 10000;

let io;

const employeeRoom = (userId) => `${ROOM_PREFIX}${userId}`;

const setSocketServer = (socketServer) => {
  io = socketServer;
};

const emitNotificationOnce = (notification) => {
  const notificationId = notification?._id?.toString();
  const userId = notification?.userId?.toString();

  if (!notificationId || !userId || emittedNotificationIds.has(notificationId)) return false;
  emittedNotificationIds.add(notificationId);
  emittedNotificationOrder.push(notificationId);

  if (emittedNotificationOrder.length > MAX_REMEMBERED_NOTIFICATIONS) {
    emittedNotificationIds.delete(emittedNotificationOrder.shift());
  }

  try {
    io?.to(employeeRoom(userId)).emit('notification:new', { notificationId });
  } catch (error) {
    console.error('[Socket.IO] Notification emit failed:', error.message);
  }
  return true;
};

const emitScopedEventOnce = (userId, eventName, eventId, payload) => {
  if (!userId || !eventName || !eventId) return false;
  const key = `${String(userId)}:${eventName}:${eventId}`;
  if (emittedScopedEventIds.has(key)) return false;
  emittedScopedEventIds.add(key);
  emittedScopedEventOrder.push(key);
  if (emittedScopedEventOrder.length > MAX_REMEMBERED_NOTIFICATIONS) {
    emittedScopedEventIds.delete(emittedScopedEventOrder.shift());
  }

  try {
    io?.to(employeeRoom(String(userId))).emit(eventName, payload);
  } catch (error) {
    console.error('[Socket.IO] Scoped event emit failed:', error.message);
  }
  return true;
};

const emitScopedEvent = (userId, eventName, payload) => {
  if (!userId || !eventName) return false;

  try {
    io?.to(employeeRoom(String(userId))).emit(eventName, payload);
  } catch (error) {
    console.error(`[Socket.IO] ${eventName} emit failed:`, error.message);
  }
  return true;
};

module.exports = {
  employeeRoom,
  setSocketServer,
  emitNotificationOnce,
  emitScopedEventOnce,
  emitScopedEvent,
};
