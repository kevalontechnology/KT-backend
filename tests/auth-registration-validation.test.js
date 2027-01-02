const { registerSchema } = require('../validators/auth.validators');

describe('registration request validation', () => {
  test('accepts employee profile fields submitted by the registration form', () => {
    const result = registerSchema.safeParse({
      name: 'Test Employee',
      email: 'employee@example.com',
      password: 'Kevalon@2026',
      role: 'Employee',
      phone: '+919876543210',
      phoneNumber: '+919876543210',
      dob: '1995-06-15',
      bloodGroup: 'O+',
      gender: 'Female',
      address: 'Ahmedabad',
      department: 'Engineering',
      designation: 'Developer',
      isApproved: true,
      approved: true,
      isActive: true,
      status: 'Active',
    });

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      role: 'employee',
      dob: '1995-06-15',
      bloodGroup: 'O+',
      gender: 'Female',
      address: 'Ahmedabad',
      department: 'Engineering',
      designation: 'Developer',
    });
    expect(result.data).not.toHaveProperty('isApproved');
    expect(result.data).not.toHaveProperty('approved');
    expect(result.data).not.toHaveProperty('isActive');
    expect(result.data).not.toHaveProperty('status');
  });

  test('rejects phone numbers that omit the international country prefix', () => {
    const result = registerSchema.safeParse({
      name: 'Test Employee',
      email: 'employee@example.com',
      password: 'Kevalon@2026',
      phoneNumber: '9876543210',
    });

    expect(result.success).toBe(false);
    expect(result.error.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: ['phoneNumber'],
          message: 'phoneNumber must be in E.164 format (e.g., +1234567890)',
        }),
      ]),
    );
  });

  test('normalizes email whitespace and case before registration', () => {
    const result = registerSchema.safeParse({
      name: 'Test Employee',
      email: ' Employee@Example.COM ',
      password: 'Kevalon@2026',
    });

    expect(result.success).toBe(true);
    expect(result.data.email).toBe('employee@example.com');
  });

  test('continues rejecting fields outside the registration contract', () => {
    const result = registerSchema.safeParse({
      name: 'Test Employee',
      email: 'employee@example.com',
      password: 'Kevalon@2026',
      unexpectedField: true,
    });

    expect(result.success).toBe(false);
  });
});