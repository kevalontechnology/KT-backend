# Appraisal API Contract

Base URL: `/api/appraisals`

All protected endpoints require:

```text
Authorization: Bearer <access-token>
Content-Type: application/json
```

All success responses use:

```json
{ "success": true, "data": {} }
```

Validation and service errors use:

```json
{
  "success": false,
  "message": "Human-readable error",
  "errorCode": "OPTIONAL_ERROR_CODE"
}
```

## Roles

- `Admin`: full appraisal access, final decisions, publication, cycles, reports and audit access.
- `HR`: cycle management, HR review, publication, reassignment and reports.
- `Team Lead`: only appraisals assigned to the authenticated reviewer.
- `Employee` / existing `Intern` representation: only own appraisal and own published/acknowledged result.

The API never accepts `employeeId`, `reviewerId`, `approverId`, `role`, `finalScore`, or live salary changes as authoritative client values.

## Endpoints

| Method | Route | Roles | Purpose |
|---|---|---|---|
| GET | `/dashboard` | All four roles | Current-role appraisal counts |
| GET | `/cycles` | Admin, HR | Paginated cycle list |
| POST | `/cycles` | Admin, HR | Create Draft cycle |
| GET | `/cycles/:id` | Admin, HR | Get cycle |
| PATCH | `/cycles/:id` | Admin, HR | Edit Draft/Scheduled cycle |
| POST | `/cycles/:id/activate` | Admin, HR | Activate cycle and create records |
| POST | `/cycles/:id/deadline-extension` | Admin, HR | Authorized deadline extension |
| GET | `/records` | All roles | Paginated, record-filtered list |
| GET | `/records/:id` | Owner/assigned reviewer/Admin/HR | Record detail |
| POST | `/records/:id/self-assessment` | Employee | Save draft or submit |
| POST | `/records/:id/team-lead-review` | Team Lead | Submit assigned review |
| POST | `/records/:id/hr-review` | HR/Admin | Submit HR review |
| POST | `/records/:id/admin-decision` | Admin | Approve, return or reject |
| POST | `/records/:id/publish` | Admin/HR | Publish approved result |
| POST | `/records/:id/acknowledge` | Employee | Acknowledge published result |
| POST | `/records/:id/reassign-reviewer` | Admin/HR | Reassign Team Lead reviewer |
| GET | `/records/:id/goals` | Record-authorized user | List appraisal goals |
| POST | `/records/:id/goals` | Record-authorized role | Create appraisal goal |
| GET | `/history/:employeeId` | Admin/HR; own Employee; assigned Team Lead | Employee history |
| GET | `/reports` | Admin/HR | Aggregated, paginated reports |

`page` defaults to `1`; `limit` defaults to `20` and is capped at `100`.

## Create cycle

```http
POST /api/appraisals/cycles
Authorization: Bearer <token>
```

```json
{
  "name": "H2 2026 Appraisal",
  "description": "Half-yearly performance review",
  "frequency": "Half-Yearly",
  "startDate": "2026-07-01T00:00:00.000Z",
  "endDate": "2026-12-31T23:59:59.000Z",
  "selfAssessmentDeadline": "2027-01-07T23:59:59.000Z",
  "teamLeadReviewDeadline": "2027-01-14T23:59:59.000Z",
  "hrReviewDeadline": "2027-01-21T23:59:59.000Z",
  "adminApprovalDeadline": "2027-01-28T23:59:59.000Z",
  "publicationDeadline": "2027-02-04T23:59:59.000Z",
  "eligibleEmployees": ["507f1f77bcf86cd799439011"],
  "eligibleDepartments": [],
  "eligibleTeams": [],
  "eligibleEmploymentTypes": [],
  "excludedEmployees": [],
  "reviewerAssignments": [
    {
      "employeeId": "507f1f77bcf86cd799439011",
      "teamLeadId": "507f1f77bcf86cd799439012",
      "supportingReviewerIds": []
    }
  ],
  "evaluationTemplate": {
    "name": "Standard 100% template",
    "ratingScale": 5,
    "criteria": [
      { "key": "workQuality", "name": "Work Quality", "weight": 20 },
      { "key": "productivity", "name": "Productivity", "weight": 20 },
      { "key": "technicalRoleSkills", "name": "Technical / Role Skills", "weight": 15 },
      { "key": "communication", "name": "Communication", "weight": 10 },
      { "key": "teamwork", "name": "Teamwork", "weight": 10 },
      { "key": "problemSolving", "name": "Problem Solving", "weight": 10 },
      { "key": "punctualityDiscipline", "name": "Punctuality & Discipline", "weight": 10 },
      { "key": "learningGrowth", "name": "Learning & Growth", "weight": 5 }
    ]
  }
}
```

## Cycle activation and reviewer assignment

Activation uses an employee-specific `reviewerAssignments[].teamLeadId` User ID when supplied. Otherwise it resolves the employee's existing direct Team Lead references, including when the Employee record has no linked User ID. When direct references are absent, it uses the employee's sole Team membership, matching Employee or linked User IDs, and that Team's configured lead. The resolved reviewer must be an active, non-deactivated User. Ambiguous or missing Team membership is not guessed.

The API validates every eligible employee before writing. If any reviewer is missing, unresolved, or inactive, activation returns `422` with `APPRAISAL_REVIEWER_ASSIGNMENT_REQUIRED` and identifies the affected employees; the cycle remains unchanged and no appraisal records are created. On success, record creation and cycle activation are transactional, and repeating activation does not create duplicate cycle/employee records. Employees can read their generated record through `GET /records`.

## Save or submit self-assessment

Set `draft` to `true` to save without advancing the workflow. Set it to `false` or omit it for submission.

```json
{
  "draft": false,
  "achievements": "Delivered the HRMS release",
  "strengths": "Ownership and delivery",
  "criteriaRatings": [
    { "key": "workQuality", "rating": 4 },
    { "key": "productivity", "rating": 4 },
    { "key": "technicalRoleSkills", "rating": 4 },
    { "key": "communication", "rating": 3 },
    { "key": "teamwork", "rating": 4 },
    { "key": "problemSolving", "rating": 4 },
    { "key": "punctualityDiscipline", "rating": 5 },
    { "key": "learningGrowth", "rating": 4 }
  ],
  "version": 3
}
```

Send the current appraisal record `version` with every save. The API accepts both the web/app field names (`completedTasks`, `contributions`, `improvements`, `comments`) and the existing model field names (`completedProjects`, `majorContributions`, `improvementAreas`, `employeeComments`). Draft saves preserve the current stage and return the updated record with its saved `selfAssessment` and `criteriaRatings`.

Submitting advances `Draft -> Submitted -> Team Lead Review`. A submitted assessment creates a versioned record; it is not silently overwritten. A stale version returns `409` with `APPRAISAL_VERSION_CONFLICT`.

## Team Lead and HR reviews

Both review endpoints use the same payload shape:

```json
{
  "criteriaRatings": [
    { "key": "workQuality", "rating": 4 }
  ],
  "strengths": "Reliable delivery",
  "improvementAreas": "Cross-team communication",
  "comments": "Approved for the next stage",
  "recommendations": "Continue leadership development",
  "version": 4
}
```

All required template criteria must be present. Ratings must be integers from `1` to `5`. Criterion weights must total exactly `100`.

Weighted score formula:

```text
SUM((criterion rating / 5) * criterion weight)
```

The score is calculated on the backend and rounded to two decimal places.

## Admin decision

```json
{
  "decision": "Approved",
  "reason": "Verified by HR and final approver",
  "effectiveDate": "2027-04-01T00:00:00.000Z",
  "proposedIncrement": {
    "incrementPercentage": 8,
    "incrementAmount": 12000,
    "proposedSalary": 162000
  },
  "promotion": {
    "title": "Senior Developer"
  },
  "version": 6
}
```

Allowed decisions are `Approved`, `Returned`, and `Rejected`.

Salary/promotion fields create separate recommendation records. They never modify Employee or Payroll records.

## Publish and acknowledge

```json
{ "version": 7 }
```

Publish requires no JSON fields. Its route accepts an empty JSON object.

```json
{
  "acknowledged": true,
  "response": "I acknowledge this result.",
  "version": 8
}
```

## Reassignment

```json
{
  "replacementTeamLeadId": "507f1f77bcf86cd799439013",
  "reason": "Original reviewer is unavailable"
}
```

## Deadline extension

```json
{
  "deadlineField": "selfAssessmentDeadline",
  "newDeadline": "2027-01-10T23:59:59.000Z",
  "reason": "Approved exceptional extension"
}
```

## Status transitions

```text
Cycle:
Draft -> Scheduled -> Active -> Under Review -> Completed -> Archived

Record:
Draft -> Submitted -> Pending review -> Review completed -> Approved -> Published -> Acknowledged

Returned -> Self Assessment
Rejected is terminal
Cancelled/Archived cycles are terminal for cycle operations
```

Invalid transitions return `409` with `APPRAISAL_INVALID_TRANSITION`. Concurrent stale updates return `409` with `APPRAISAL_VERSION_CONFLICT`.

## Confidential fields

- Employees receive only their own records and cannot see manager/HR confidential comments or salary recommendations.
- Employees see final score only after publication or acknowledgement.
- Team Leads cannot see final approval/salary fields.
- HR cannot receive protected salary fields unless the existing permission model explicitly grants it.
- Normal users cannot update or delete appraisal audit records.

## CORS and network

Set explicitly approved origins in `.env`:

```text
ALLOWED_ORIGINS=http://localhost:5173,http://192.168.1.25:5173
PORT=5000
```

Do not use wildcard origins with credentialed requests. The backend listens on the network interface configured by the hosting environment. From the separate frontend laptop, use the backend laptop LAN IP:

```text
http://<BACKEND_LAPTOP_LAN_IP>:5000
```

Never use `localhost` on the frontend laptop to refer to the backend laptop.
