const { connectDB, disconnectDB } = require('../config/db');
const AppraisalRecord = require('../models/AppraisalRecord');
const AppraisalSalaryRevision = require('../models/AppraisalSalaryRevision');
const Notification = require('../models/notification');

const run = async () => {
  await connectDB();
  try {
    const duplicates = await AppraisalRecord.aggregate([
      {
        $group: {
          _id: { cycleId: '$cycleId', employeeId: '$employeeId' },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $limit: 10 },
    ]);

    if (duplicates.length) {
      const duplicateKeys = duplicates.map(({ _id }) => (
        `${_id.cycleId}/${_id.employeeId}`
      ));
      throw new Error(
        `Duplicate appraisal cycle/employee records prevent index creation: ${duplicateKeys.join(', ')}`,
      );
    }

    await AppraisalRecord.createIndexes();
    await AppraisalSalaryRevision.createIndexes();
    await Notification.createIndexes();
    console.log('Appraisal and notification indexes created or already present.');
  } finally {
    await disconnectDB();
  }
};

run().catch((err) => {
  console.error(`Appraisal index migration failed: ${err.message}`);
  process.exitCode = 1;
});
