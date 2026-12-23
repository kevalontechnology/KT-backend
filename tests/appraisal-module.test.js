const {
  calculateWeightedScore,
  normalizeRole,
  validateCycle,
  DEFAULT_CRITERIA,
} = require('../services/appraisal.service');

describe('Appraisal module server-side rules', () => {
  test('calculates the authoritative weighted score', () => {
    const ratings = DEFAULT_CRITERIA.map((item) => ({ key: item.key, rating: 5 }));
    expect(calculateWeightedScore(DEFAULT_CRITERIA, ratings)).toBe(100);
  });

  test('rejects missing and invalid ratings', () => {
    expect(() => calculateWeightedScore(DEFAULT_CRITERIA, [{ key: 'workQuality', rating: 6 }]))
      .toThrow();
  });

  test('treats intern as Employee role', () => {
    expect(normalizeRole('intern')).toBe('employee');
  });

  test('normalizes legacy Team Lead, HR, and Administrator role labels', () => {
    expect(normalizeRole('Team Leader')).toBe('teamlead');
    expect(normalizeRole('TL')).toBe('teamlead');
    expect(normalizeRole('HR Manager')).toBe('hr');
    expect(normalizeRole('Administrator')).toBe('admin');
  });

  test('validates ordered dates and default criteria weights', () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const body = {
      startDate: start.toISOString(),
      endDate: '2026-03-31T23:59:59Z',
      selfAssessmentDeadline: '2026-02-10T23:59:59Z',
      teamLeadReviewDeadline: '2026-02-20T23:59:59Z',
      hrReviewDeadline: '2026-03-01T23:59:59Z',
      adminApprovalDeadline: '2026-03-15T23:59:59Z',
      publicationDeadline: '2026-03-31T23:59:59Z',
    };
    expect(validateCycle(body)).toEqual(DEFAULT_CRITERIA);
  });
});
