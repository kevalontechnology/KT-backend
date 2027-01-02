jest.mock('../models/User', () => ({
  findOne: jest.fn(),
}));

jest.mock('../models/Employee', () => ({
  findOne: jest.fn(),
}));

const User = require('../models/User');
const Employee = require('../models/Employee');
const {
  assertRegistrationContactUnique,
  DUPLICATE_CONTACT_MESSAGE,
} = require('../services/registrationContact.service');

const isEmailQuery = (query) => Boolean(query.email);
const isPhoneQuery = (query) => Boolean(query.$or);

describe('registration contact uniqueness', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    User.findOne.mockResolvedValue(null);
    Employee.findOne.mockResolvedValue(null);
  });

  test('allows a new email and phone number', async () => {
    await expect(
      assertRegistrationContactUnique({
        email: 'new@example.com',
        phone: '+15551234567',
      }),
    ).resolves.toBeUndefined();
  });

  test('rejects an existing normalized email even when the submitted phone is new', async () => {
    User.findOne.mockImplementation((query) =>
      Promise.resolve(
        isEmailQuery(query)
          ? {
              _id: 'existing-user',
              email: 'person@example.com',
              phoneNumber: '+15550000000',
            }
          : null,
      ),
    );

    await expect(
      assertRegistrationContactUnique({
        email: ' PERSON@EXAMPLE.COM ',
        phone: '+15551234567',
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      errorCode: 'DUPLICATE_CONTACT',
      duplicateFields: ['email'],
      message: 'Email address is already registered',
    });
  });

  test('rejects an existing normalized phone number stored under a phone alias', async () => {
    Employee.findOne.mockImplementation((query) =>
      Promise.resolve(
        isPhoneQuery(query)
          ? {
              _id: 'existing-employee',
              email: 'other@example.com',
              phone: '+1 (555) 123-4567',
            }
          : null,
      ),
    );

    await expect(
      assertRegistrationContactUnique({
        email: 'new@example.com',
        phone: '+15551234567',
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      errorCode: 'DUPLICATE_CONTACT',
      duplicateFields: ['phoneNumber'],
      message: 'Mobile number is already registered',
    });
  });

  test('treats differently formatted versions of the same E.164 number as duplicates', async () => {
    User.findOne.mockImplementation((query) =>
      Promise.resolve(
        isPhoneQuery(query)
          ? {
              _id: 'existing-user',
              email: 'other@example.com',
              phoneNumber: '+1 (555) 123-4567',
            }
          : null,
      ),
    );

    await expect(
      assertRegistrationContactUnique({
        email: 'new@example.com',
        phone: '+15551234567',
      }),
    ).rejects.toMatchObject({ duplicateFields: ['phoneNumber'] });
  });

  test('allows a blank optional phone number and does not query phone aliases', async () => {
    await expect(
      assertRegistrationContactUnique({
        email: 'new@example.com',
        phone: '   ',
      }),
    ).resolves.toBeUndefined();

    expect(User.findOne).toHaveBeenCalledTimes(1);
    expect(Employee.findOne).toHaveBeenCalledTimes(1);
    expect(User.findOne.mock.calls[0][0].email).toBeInstanceOf(RegExp);
  });

  test('reports email and phone conflicts independently', async () => {
    User.findOne.mockImplementation((query) =>
      Promise.resolve(
        isEmailQuery(query)
          ? {
              _id: 'existing-user',
              email: 'person@example.com',
              phoneNumber: '+15551234567',
            }
          : isPhoneQuery(query)
            ? {
                _id: 'another-user',
                email: 'other@example.com',
                phoneNumber: '+15551234567',
              }
            : null,
      ),
    );

    await expect(
      assertRegistrationContactUnique({
        email: 'person@example.com',
        phone: '+15551234567',
      }),
    ).rejects.toMatchObject({
      errorCode: 'DUPLICATE_CONTACT',
      duplicateFields: ['email', 'phoneNumber'],
      message: DUPLICATE_CONTACT_MESSAGE,
    });
  });

  test('allows the existing user only when an employee is explicitly linked to that user', async () => {
    User.findOne.mockResolvedValue({
      _id: 'linked-user',
      email: 'person@example.com',
      phoneNumber: '+15551234567',
    });

    await expect(
      assertRegistrationContactUnique({
        email: 'person@example.com',
        phone: '+1 555 123 4567',
        allowLinkedUserId: 'linked-user',
      }),
    ).resolves.toBeUndefined();
  });

  test('rejects the same contact when it belongs to a different user', async () => {
    User.findOne.mockResolvedValue({
      _id: 'existing-user',
      email: 'person@example.com',
      phoneNumber: '+15551234567',
    });

    await expect(
      assertRegistrationContactUnique({
        email: 'person@example.com',
        phone: '+15551234567',
        allowLinkedUserId: 'another-user',
      }),
    ).rejects.toMatchObject({ errorCode: 'DUPLICATE_CONTACT' });
  });
});
