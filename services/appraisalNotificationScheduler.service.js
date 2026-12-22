const AppraisalRecord = require('../models/AppraisalRecord');
const Employee = require('../models/Employee');
const Notification = require('../models/notification');
const User = require('../models/User');
const { emitNotificationOnce } = require('../utils/notificationSocket');

const REMINDER_WINDOW_MS = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;

let schedulerTimer = null;
let schedulerStarted = false;
let schedulerRunInProgress = false;

const getRoleRecipients = async (role, companyId) => {
  const rolePattern = new RegExp(`^${role}`, 'i');
  const query = {
    isActive: { $ne: false },
    isDeactivated: { $ne: true },
    status: { $nin: ['Inactive', 'inactive', 'Deactivated', 'deactivated'] },
  };
  if (companyId) {
    query.$or = [
      { role: rolePattern, companyId },
      { roles: rolePattern, companyId },
      {
        companyAccess: {
          $elemMatch: { companyId, role: rolePattern, isActive: { $ne: false } },
        },
      },
    ];
  } else {
    query.$or = [
      { role: rolePattern, companyId: null },
      { roles: rolePattern, companyId: null },
    ];
  }
  return User.find(query).select('_id').lean();
};

const runAppraisalDeadlineJobs = async ({ now = new Date() } = {}) => {
  const until = new Date(now.getTime() + REMINDER_WINDOW_MS);
  const records = await AppraisalRecord.find({
    dueDate: { $gt: now, $lte: until },
    currentStage: { $in: ['Self Assessment', 'Team Lead Review', 'HR Review', 'Admin Decision', 'Publication'] },
    status: { $nin: ['Published', 'Acknowledged', 'Rejected'] },
  }).select('_id cycleId employeeId assignedTeamLeadId companyId currentStage dueDate').lean();
  if (!records.length) return { recordsChecked: 0, notificationsCreated: 0 };

  const employees = await Employee.find({
    _id: { $in: records.map((record) => record.employeeId) },
  }).select('_id userID userId user email').lean();
  const employeeById = new Map(employees.map((employee) => [String(employee._id), employee]));
  const emails = employees.map((employee) => employee.email).filter(Boolean);
  const linkedUsers = await User.find({ email: { $in: emails } }).select('_id email').lean();
  const usersByEmail = new Map(linkedUsers.map((user) => [String(user.email || '').toLowerCase(), user]));
  const recipientsByCompanyAndRole = new Map();
  let notificationsCreated = 0;

  for (const record of records) {
    let recipients = [];
    if (record.currentStage === 'Self Assessment') {
      const employee = employeeById.get(String(record.employeeId));
      const user = employee && (employee.userID || employee.userId || employee.user)
        ? null
        : usersByEmail.get(String(employee?.email || '').toLowerCase());
      const employeeUserId = employee?.userID || employee?.userId || employee?.user || user?._id;
      if (employeeUserId) recipients = [employeeUserId];
    } else if (record.currentStage === 'Team Lead Review') {
      if (record.assignedTeamLeadId) recipients = [record.assignedTeamLeadId];
    } else {
      const roles = record.currentStage === 'HR Review'
        ? ['hr']
        : record.currentStage === 'Admin Decision' ? ['admin'] : ['hr', 'admin'];
      for (const role of roles) {
        const key = `${String(record.companyId || '')}:${role}`;
        if (!recipientsByCompanyAndRole.has(key)) {
          recipientsByCompanyAndRole.set(
            key,
            await getRoleRecipients(role, record.companyId),
          );
        }
        recipients.push(...recipientsByCompanyAndRole.get(key).map((user) => user._id));
      }
    }

    const dueDate = new Date(record.dueDate);
    for (const userId of new Set(recipients.filter(Boolean).map(String))) {
      const dedupeKey = [
        'appraisal',
        String(record._id),
        userId,
        'deadline',
        record.currentStage.replace(/\s+/g, '-').toLowerCase(),
        dueDate.toISOString(),
      ].join(':');
      let result;
      try {
        result = await Notification.updateOne(
          { dedupeKey },
          {
            $setOnInsert: {
              userId,
              companyId: record.companyId || null,
              type: 'APPRAISAL_DEADLINE_UPCOMING',
              title: 'Appraisal deadline approaching',
              message: `An appraisal action is due by ${dueDate.toISOString()}.`,
              channel: 'IN_APP',
              meta: {
                appraisalRecordId: String(record._id),
                cycleId: String(record.cycleId),
                currentStage: record.currentStage,
                deadline: dueDate.toISOString(),
              },
              read: false,
              dedupeKey,
            },
          },
          { upsert: true },
        );
      } catch (err) {
        if (err.code === 11000) continue;
        throw err;
      }
      if (result.upsertedCount) {
        notificationsCreated += 1;
        const notification = await Notification.findOne({ dedupeKey });
        emitNotificationOnce(notification);
      }
    }
  }

  return { recordsChecked: records.length, notificationsCreated };
};

const runScheduledJobs = async () => {
  if (schedulerRunInProgress) return;
  schedulerRunInProgress = true;
  try {
    await runAppraisalDeadlineJobs();
  } finally {
    schedulerRunInProgress = false;
  }
};

const startAppraisalNotificationScheduler = () => {
  if (schedulerStarted) return;
  schedulerStarted = true;
  runScheduledJobs().catch((err) => {
    console.error('Appraisal deadline scheduler startup error:', err.message);
  });
  schedulerTimer = setInterval(() => {
    runScheduledJobs().catch((err) => {
      console.error('Appraisal deadline scheduler error:', err.message);
    });
  }, CHECK_INTERVAL_MS);
};

const stopAppraisalNotificationScheduler = () => {
  schedulerStarted = false;
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = null;
};

module.exports = {
  runAppraisalDeadlineJobs,
  startAppraisalNotificationScheduler,
  stopAppraisalNotificationScheduler,
};
