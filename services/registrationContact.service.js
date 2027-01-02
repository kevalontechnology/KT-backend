const User = require('../models/User');
const Employee = require('../models/Employee');

const DUPLICATE_CONTACT_MESSAGE =
  'Email address or mobile number is already registered';
const DUPLICATE_EMAIL_MESSAGE = 'Email address is already registered';
const DUPLICATE_PHONE_MESSAGE = 'Mobile number is already registered';

const normalizeEmail = (value) => String(value || '').trim().toLowerCase();
const normalizePhone = (value) => String(value || '').replace(/\D/g, '');
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const makePhonePattern = (phone) => {
  const digits = normalizePhone(phone);
  return digits
    ? new RegExp(`^\\D*${digits.split('').join('\\D*')}\\D*$`)
    : null;
};

const getEmailQuery = (email) => {
  const normalizedEmail = normalizeEmail(email);
  return normalizedEmail
    ? { email: new RegExp(`^\\s*${escapeRegex(normalizedEmail)}\\s*$`, 'i') }
    : null;
};

const getPhoneQuery = (phone) => {
  const phonePattern = makePhonePattern(phone);
  return phonePattern
    ? {
        $or: [
          { phoneNumber: phonePattern },
          { phone: phonePattern },
          { mobile: phonePattern },
        ],
      }
    : null;
};

const findOne = (model, query, options = {}) => {
  if (!query) return null;
  let result = model.findOne(query);
  if (typeof result.setOptions === 'function') {
    result = result.setOptions({ strictQuery: false, ...options });
  }
  if (typeof result.lean === 'function') {
    result = result.lean();
  }
  return result;
};

const getDocumentPhones = (document) =>
  ['phoneNumber', 'phone', 'mobile']
    .map((field) => document[field])
    .filter((value) => value !== undefined && value !== null && value !== '');

const emailMatches = (document, email) =>
  Boolean(normalizeEmail(email)) &&
  normalizeEmail(document.email) === normalizeEmail(email);

const phoneMatches = (document, phone) => {
  const normalizedPhone = normalizePhone(phone);
  return Boolean(normalizedPhone) &&
    getDocumentPhones(document).some(
      (value) => normalizePhone(value) === normalizedPhone,
    );
};

const contactsMatch = (document, { email, phone }) =>
  (!normalizeEmail(email) || emailMatches(document, email)) &&
  (!normalizePhone(phone) || phoneMatches(document, phone));

const getDuplicateFieldsFromError = (error) => {
  const indexedFields = new Set([
    ...Object.keys(error?.keyPattern || {}),
    ...Object.keys(error?.keyValue || {}),
  ]);
  const indexName = String(error?.message || '');
  const fields = [];

  if (
    indexedFields.has('email') ||
    /index:\s*email_1\b/i.test(indexName)
  ) {
    fields.push('email');
  }
  if (
    [...indexedFields].some((field) =>
      ['phoneNumber', 'phoneNumberNormalized', 'phone', 'mobile'].includes(field),
    ) ||
    /index:\s*(phoneNumber|phoneNumberNormalized|phone|mobile)_1\b/i.test(indexName)
  ) {
    fields.push('phoneNumber');
  }

  return fields;
};

const getDuplicateContactFields = (error) => {
  if (Array.isArray(error?.duplicateFields) && error.duplicateFields.length) {
    return [...new Set(error.duplicateFields)];
  }
  return getDuplicateFieldsFromError(error);
};

const getDuplicateContactMessage = (fields) => {
  if (fields.length === 1 && fields[0] === 'email') {
    return DUPLICATE_EMAIL_MESSAGE;
  }
  if (fields.length === 1 && fields[0] === 'phoneNumber') {
    return DUPLICATE_PHONE_MESSAGE;
  }
  return DUPLICATE_CONTACT_MESSAGE;
};

const assertRegistrationContactUnique = async ({
  email,
  phone,
  allowLinkedUserId,
  allowMatchingUser = false,
}) => {
  const emailQuery = getEmailQuery(email);
  const phoneQuery = getPhoneQuery(phone);
  if (!emailQuery && !phoneQuery) return;

  const [emailUser, phoneUser, emailEmployee, phoneEmployee] = await Promise.all([
    findOne(User, emailQuery, { includeHidden: true }),
    findOne(User, phoneQuery, { includeHidden: true }),
    findOne(Employee, emailQuery),
    findOne(Employee, phoneQuery),
  ]);

  const userCanBeLinked = (user) =>
    Boolean(
      user &&
        contactsMatch(user, { email, phone }) &&
        ((allowLinkedUserId &&
          String(user._id) === String(allowLinkedUserId)) ||
          allowMatchingUser),
    );

  const duplicateFields = [];
  if (
    (emailUser && !userCanBeLinked(emailUser)) ||
    emailEmployee
  ) {
    duplicateFields.push('email');
  }
  if (
    (phoneUser && !userCanBeLinked(phoneUser)) ||
    phoneEmployee
  ) {
    duplicateFields.push('phoneNumber');
  }

  if (duplicateFields.length) {
    const error = new Error(getDuplicateContactMessage(duplicateFields));
    error.statusCode = 409;
    error.errorCode = 'DUPLICATE_CONTACT';
    error.duplicateFields = duplicateFields;
    throw error;
  }
};

module.exports = {
  assertRegistrationContactUnique,
  DUPLICATE_CONTACT_MESSAGE,
  DUPLICATE_EMAIL_MESSAGE,
  DUPLICATE_PHONE_MESSAGE,
  getDuplicateContactFields,
  getDuplicateContactMessage,
  normalizeEmail,
  normalizePhone,
};
