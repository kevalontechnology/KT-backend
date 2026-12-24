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
      selfAssessmentDeadline: '2026-03-31T23:59:59Z',
      teamLeadReviewDeadline: '2026-04-07T23:59:59Z',
      hrReviewDeadline: '2026-04-14T23:59:59Z',
      adminApprovalDeadline: '2026-04-21T23:59:59Z',
      publicationDeadline: '2026-04-28T23:59:59Z',
    };
    expect(validateCycle(body)).toEqual(DEFAULT_CRITERIA);
  });

  test('rejects self-assessment deadlines before cycle end with a field-level error', () => {
    const body = {
      startDate: '2026-01-01T00:00:00Z',
      endDate: '2026-03-31T23:59:59Z',
      selfAssessmentDeadline: '2026-03-31T23:59:58Z',
      teamLeadReviewDeadline: '2026-04-07T23:59:59Z',
      hrReviewDeadline: '2026-04-14T23:59:59Z',
      adminApprovalDeadline: '2026-04-21T23:59:59Z',
      publicationDeadline: '2026-04-28T23:59:59Z',
    };

    expect(() => validateCycle(body)).toThrow(expect.objectContaining({
      errorCode: 'APPRAISAL_CYCLE_DATE_INVALID',
      details: {
        fieldErrors: [{
          field: 'selfAssessmentDeadline',
          message: 'Self-assessment deadline must be on or after the cycle end date.',
        }],
      },
    }));
  });
});
