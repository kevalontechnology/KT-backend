const User = require('../models/User');
const Employee = require('../models/Employee');

const inactiveStatusPattern = /^(inactive|disabled|terminated|deactivated|blocked|archived|resigned)$/i;
const employeeRolePattern = /^(employee|intern|team[\s_-]*lead)$/i;
const employeeUserReferenceFields = ['userID', 'userId', 'user'];

const getInactiveEmployeeFilter = () => ({
  $or: [
    { isActive: false },
    { isDeactivated: true },
    { isArchived: true },
    { isDeleted: true },
    { isHiddenFromOperations: true },
    { employeeStatus: inactiveStatusPattern },
    { employmentStatus: inactiveStatusPattern },
    { status: inactiveStatusPattern },
  ],
});

const getActiveEmployeeFilter = () => ({
  $and: [
    { isActive: { $ne: false } },
    { isDeactivated: { $ne: true } },
    { isArchived: { $ne: true } },
    { isDeleted: { $ne: true } },
    { isHiddenFromOperations: { $ne: true } },
    { employeeStatus: { $not: inactiveStatusPattern } },
    { employmentStatus: { $not: inactiveStatusPattern } },
    { status: { $not: inactiveStatusPattern } },
  ],
});

const getInactiveUserFilter = () => ({
  $or: [
    { isActive: false },
    { isDeactivated: true },
    { isArchived: true },
    { isDeleted: true },
    { isHiddenFromOperations: true },
    { employeeStatus: inactiveStatusPattern },
    { employmentStatus: inactiveStatusPattern },
    { status: inactiveStatusPattern },
  ],
});

const getInactiveUserIds = async () => User.find(getInactiveUserFilter())
  .setOptions({ includeDeleted: true, includeHidden: true })
  .distinct('_id');

const excludeInactiveLinkedUsers = async (filter) => {
  const inactiveUserIds = await getInactiveUserIds();
  if (!inactiveUserIds.length) return filter;

  return {
    $and: [
      filter,
      ...employeeUserReferenceFields.map((field) => ({
        [field]: { $nin: inactiveUserIds },
      })),
    ],
  };
};

const getInactiveEmployeeUserIds = async () => {
  const employees = await Employee.find(getInactiveEmployeeFilter())
    .setOptions({ includeArchived: true, includeDeleted: true, includeHidden: true })
    .select(employeeUserReferenceFields.join(' '))
    .lean();

  return [...new Set(employees.flatMap((employee) => employeeUserReferenceFields
    .map((field) => employee[field]?._id || employee[field])
    .filter(Boolean)
    .map(String)))];
};

const getInactiveEmployeeDirectoryUserIds = async () => {
  const [inactiveUserIds, inactiveEmployeeUserIds] = await Promise.all([
    getInactiveUserIds(),
    getInactiveEmployeeUserIds(),
  ]);
  const inactiveEmployeeRoleUserIds = inactiveUserIds.length
    ? await User.find({
      _id: { $in: inactiveUserIds },
      role: employeeRolePattern,
    })
      .setOptions({ includeDeleted: true, includeHidden: true })
      .distinct('_id')
    : [];
  const activeEmployeesWithInactiveUsers = inactiveUserIds.length
    ? await Employee.find({
      $and: [
        getActiveEmployeeFilter(),
        {
          $or: employeeUserReferenceFields.map((field) => ({
            [field]: { $in: inactiveUserIds },
          })),
        },
      ],
    })
      .select(employeeUserReferenceFields.join(' '))
      .lean()
    : [];
  const linkedInactiveUserIds = activeEmployeesWithInactiveUsers.flatMap((employee) =>
    employeeUserReferenceFields
      .map((field) => employee[field]?._id || employee[field])
      .filter(Boolean)
      .map(String));

  return [...new Set([
    ...inactiveEmployeeUserIds,
    ...inactiveEmployeeRoleUserIds.map(String),
    ...linkedInactiveUserIds,
  ])];
};

module.exports = {
  excludeInactiveLinkedUsers,
  getActiveEmployeeFilter,
  getInactiveEmployeeDirectoryUserIds,
};
