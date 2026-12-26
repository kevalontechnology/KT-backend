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
  "errorCode": "OPTIONAL_ERROR_CODE",
  "details": "OPTIONAL_VALIDATION_DETAILS"
}
```

Cycle date-order errors return `422 APPRAISAL_CYCLE_DATE_INVALID` with
`details.fieldErrors`, an array of `{ field, message }` entries. The cycle start
must precede its end; the self-assessment deadline may equal or follow the end
date; every later deadline must strictly follow the preceding deadline. Invalid
date formats rejected by request validation return `400` with the existing
top-level `errors` array.

## Roles

- `Admin`: full appraisal access, final decisions, publication, cycles, reports and audit access.
- `HR`: cycle management, HR review, publication, reassignment and reports.
- `Team Lead`: only appraisals assigned to the authenticated reviewer.
- `Employee` / existing `Intern` representation: only own appraisal and own published/acknowledged result.

Appraisal workflow mutations never trust client-supplied `employeeId`, `reviewerId`, `approverId`, `role`, or `finalScore`; the eligible-employee and reviewer-override cycle configuration APIs accept IDs only as references and validate them against database relationships and scope. No appraisal endpoint changes live salary or payroll data.

| Action | Admin | HR (authorized company scope) | Team Lead | Employee |
|---|---:|---:|---:|---:|
| Create, edit, activate, close, archive cycle | Yes | Yes | No | No |
| Recommend increment/promotion | No | Yes | No | No |
| Approve/reject increment/promotion recommendation | Yes | No | No | No |
| Read appraisal records | Company/global scope | Company scope | Assigned records and own record | Own records |
| Submit self-assessment | No | No | Own record | Own record |
| Team Lead review | No | No | Assigned records | No |
| HR review | No | Yes | No | No |
| Final decision | Yes | No | No | No |
| Publish | Yes | Yes | No | No |
| Acknowledge | No | No | Own published result | Own published result |
| Audit and reports | Yes | Company scope | No | No |
| View salary amounts | Yes | No | No | No |

## Endpoints

| Method | Route | Roles | Purpose |
|---|---|---|---|
| GET | `/dashboard` | All four roles | Current-role appraisal counts |
| GET | `/cycles` | Admin, HR | Paginated cycle list |
| POST | `/cycles` | Admin, HR | Create Draft cycle |
| GET | `/cycles/:id` | Admin, HR | Get cycle |
| PATCH | `/cycles/:id` | Admin, HR | Edit Draft/Scheduled cycle |
| DELETE | `/cycles/:id` | Admin, HR | Soft-cancel an unused Draft cycle; preserves its audit trail |
| POST | `/cycles/:id/close` | Admin, HR | Complete a cycle after every appraisal is acknowledged or rejected |
| POST | `/cycles/:id/archive` | Admin, HR | Archive a Completed cycle |
| GET | `/cycles/:id/eligible-employees` | Admin, HR | List eligible employee identifiers and display fields |
| GET | `/cycles/:id/reviewers` | Admin, HR | List active authorized primary/supporting reviewers |
| GET | `/cycles/:id/reviewer-assignments` | Admin, HR | List saved overrides, resolved assignments, and readiness |
| PUT | `/cycles/:id/reviewer-overrides` | Admin, HR | Replace and validate Draft/Scheduled cycle reviewer overrides |
| PUT | `/cycles/:id/reviewer-assignments` | Admin, HR | Replace and validate all Draft/Scheduled cycle overrides |
| PUT | `/cycles/:id/reviewer-assignments/:employeeId` | Admin, HR | Save or replace one Draft/Scheduled cycle override |
| GET | `/cycles/:cycleId/activation-readiness` | Admin, HR | Read-only eligibility and reviewer preflight |
| POST | `/cycles/:id/activate` | Admin, HR | Activate cycle and create records |
| POST | `/cycles/:id/deadline-extension` | Admin, HR | Authorized deadline extension |
| GET | `/records` | All roles | Paginated, record-filtered list |
| GET | `/records/:id` | Owner/assigned reviewer/Admin/HR | Record detail |
| POST | `/records/:id/self-assessment` | Employee; own Team Lead record | Save draft or submit |
| POST | `/records/:id/team-lead-review` | Team Lead | Submit assigned review |
| POST | `/records/:id/return-for-correction` | Assigned Team Lead; HR; Admin | Return an assessment with a mandatory reason |
| POST | `/records/:id/hr-review` | HR | Submit HR review |
| POST | `/records/:id/admin-decision` | Admin | Approve, return or reject |
| POST | `/records/:id/publish` | Admin/HR | Publish approved result |
| POST | `/records/:id/acknowledge` | Employee; own Team Lead record | Acknowledge published result |
| POST | `/records/:id/reassign-reviewer` | Admin/HR | Reassign Team Lead reviewer |
| GET | `/records/:id/goals` | Record-authorized user | List appraisal goals |
| POST | `/records/:id/goals` | Record-authorized role | Create appraisal goal |
| GET | `/history/:employeeId` | Admin/HR; own Employee; assigned Team Lead | Employee history |
| GET | `/reports` | Admin/HR | Aggregated, paginated reports |
| GET | `/reports/export` | Admin/HR | Company-scoped CSV report export |
| GET | `/audit` | Admin/HR | Paginated appraisal audit history |
| GET | `/increments` | Admin/HR | Paginated increment/promotion recommendations; salary amounts are Admin-only |
| POST | `/records/:id/increment-recommendation` | HR | Create a separate increment/promotion recommendation |
| POST | `/increments/:id/decision` | Admin | Approve or reject a pending recommendation with a mandatory reason |

`page` defaults to `1`; `limit` defaults to `20` and is capped at `100`.

HR and company-scoped Admin requests may select an authorized organization with
`?companyId=<id>` or `X-Company-Id: <id>`. The server validates the selected ID
against the authenticated user's primary company or active company access; it
does not widen HR access. Without an explicit selection, an account with one
authorized company uses it, and a multi-company account is scoped to its active
company memberships.

The dashboard returns numeric zero values for empty authorized scopes and includes per-stage counters. Record responses include `currentStage`, `status`, `nextResponsibleRole`, `assignedReviewer`, `deadline`, `allowedActions`, and `recordVersion`. Employee cycle views omit other employees' eligibility and reviewer assignment lists. Reports include paginated records and summary arrays for department breakdown, score distribution, cycle progress, and recommendation status.

Reviewer assignment rows use the Employee MongoDB `_id` as `employeeId` and
User MongoDB `_id` values as reviewer identifiers. Resolved rows include
`reviewerName`, `reviewerRole`, `supportingReviewers`, `status`, and `issue`;
available reviewer rows include `reviewerId`, `name`, `role`, and eligibility
flags. Duplicate employee codes are never used to identify or merge employees.
Hidden employees and hidden/inactive reviewers are excluded from eligibility,
reviewer selection, and activation readiness; existing appraisal records and
audit history are retained.

Audit history accepts optional `entityId`, `actorId`, `action`, `from`, and `to` query filters. It is read-only and excludes request IP addresses and user-agent values. HR may view recommendation status and reason but not salary amounts or salary snapshots; Admin can view the complete recommendation.

## Web and Flutter synchronization

Both clients use the same routes and `recordVersion`; after a successful mutation, re-fetch the affected record and relevant dashboard/queue/history data. Authenticated Socket.IO clients are notified in their user room with only appraisal IDs and workflow metadata using `appraisal.cycle.activated`, `appraisal.self.submitted`, `appraisal.tl.reviewed`, `appraisal.hr.reviewed`, `appraisal.returned`, `appraisal.approved`, `appraisal.published`, and `appraisal.acknowledged`. In-app notifications cover assignment, stage handoff, return, final approval, publication, acknowledgement, and upcoming deadlines. Events are revalidation hints, not authoritative record payloads.

## Findings and operational limits

Code-level reviewer root causes confirmed: reviewer resolution could stop at stale direct employee-manager ObjectIds instead of falling back to a valid unique Team relationship; it also chose raw employee-to-User references before verifying the corresponding User or checking the employee email link. Separately, reviewer validation accepted User roles and Employee designation flags but did not treat a User assigned as `Team.teamLeadUser`, legacy `Team.teamLead`, or via `Team.teamLeadEmployee`/`teamLeadId` as an authorized Team Lead. Appraisal role normalization also recognized fewer legacy labels than the route authorization middleware. Finally, an existing Draft appraisal record's reviewer took precedence over a valid cycle-specific override. Resolution and validation now recognize these established relationship sources, use a matching email-linked User when legacy references are stale, align the role labels, and honor a valid cycle override before existing Draft record state. These code defects explain missing/invalid reviewer results without proving which condition affects any particular production employee.

The cycle visibility difference is also explainable from code: HR list queries use `req.company`, `User.companyId`, or active `companyAccess` IDs, while an Admin without a company context can query globally. An HR account with no matching active company context sees only cycles with `companyId: null`. Do not widen HR visibility to fix this; confirm the HR company context and cycle ownership in staging. No live database was available to verify the current QA cycle or map individual employees to the reported reviewer issues. The eligible-employee and reviewer-override APIs expose the selection data and validated update shape. Unused Draft cycle deletion is a soft cancellation so audit history remains available. Reports provide both JSON and CSV export.

These are API-code findings, not a diagnosis of a specific production database state. No production credentials, Render logs, MongoDB query plans, or live response timings were available during this change, so live data integrity and performance causes remain unverified.

## Database indexes

The appraisal-record, salary-revision, and notification deduplication indexes are declared in their Mongoose schemas. Before deploying them against existing data, run `npm run migrate:appraisal-indexes`; it checks for duplicate cycle/employee records before creating indexes and does not modify appraisal documents or notifications. The activation transaction requires a MongoDB replica set or sharded deployment with transaction support; standalone MongoDB is not an atomic fallback and activation will fail without partial writes. If rollback is needed, drop only the newly added indexes `companyId_1_status_1_currentStage_1_dueDate_1`, `companyId_1_assignedTeamLeadId_1_status_1_updatedAt_-1`, `companyId_1_employeeId_1_updatedAt_-1`, `appraisalRecordId_1_approvalStatus_1_updatedAt_-1`, and `dedupeKey_1`. Keep the existing unique `{ cycleId: 1, employeeId: 1 }` index.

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

Web and Flutter use the same contract. An optional per-employee override is stored on the cycle:

```json
{
  "reviewerAssignments": [
    {
      "employeeId": "507f1f77bcf86cd799439011",
      "teamLeadId": "507f1f77bcf86cd799439012",
      "supportingReviewerIds": []
    }
  ]
}
```

`employeeId` is an Employee ObjectId. `teamLeadId` and every `supportingReviewerIds` entry are User ObjectIds, not employee codes, Employee ObjectIds, names, or email addresses. At most one override should be provided per employee. An override takes precedence over the stored employee-manager relationship; an invalid override is not silently replaced with a different manager.

Without an override, activation resolves a valid direct employee manager first: `Employee.teamLeadUser`, `Employee.teamLeadEmployee` (then its linked User), or the legacy `Employee.teamLeadId`. If the direct reference is missing or stale, it falls back to the employee's unique Team membership and that Team's lead (`teamLeadUser`, legacy `teamLead`, `teamLeadEmployee`, or `teamLeadId`). Memberships in `employees`, `interns`, `developers`, `designers`, `testers`, and `teamMembers` are recognized. Employee-to-User links (`userID`, `userId`, and `user`) are verified against database User records; a matching employee email repairs a stale link for appraisal resolution without changing organization-wide identity data. Missing or ambiguous relationships are reported rather than guessed. A primary reviewer must have the Team Lead User role, be explicitly designated by the linked Employee's existing `isTeamLead`, role, or designation fields, or be assigned as the lead in a Team relationship. Admin and HR Users can be supporting reviewers. `Team` does not itself store a company ID, so a Team lead is accepted only after the resulting User and any linked Employee have been checked against the employee's organization.

Before activation, use the authorized read-only preflight:

```http
GET /api/appraisals/cycles/65f000000000000000000001/activation-readiness
Authorization: Bearer <admin-or-authorized-hr-token>
```

All cycle details, eligibility, reviewer-configuration, and preflight responses expose the same `data.readiness` object. The preflight also keeps the readiness fields at `data` top-level for existing clients:

```json
{
  "success": true,
  "data": {
    "cycleId": "65f000000000000000000001",
    "status": "Draft",
    "eligibleEmployees": 12,
    "validReviewerAssignments": 10,
    "missingReviewerAssignments": 1,
    "invalidReviewerAssignments": 1,
    "ready": false,
    "readiness": {
      "eligibleEmployees": 12,
      "validReviewerAssignments": 10,
      "missingReviewerAssignments": 1,
      "invalidReviewerAssignments": 1,
      "ready": false,
      "issues": [
        {
          "employeeId": "507f1f77bcf86cd799439011",
          "employeeCode": "EMP-104",
          "employeeName": "Actual employee name",
          "reviewerId": null,
          "status": "missing",
          "code": "REVIEWER_ASSIGNMENT_MISSING",
          "message": "Assign an authorized reviewer."
        },
        {
          "employeeId": "507f1f77bcf86cd799439013",
          "employeeCode": null,
          "employeeName": "Another employee",
          "reviewerId": "507f1f77bcf86cd799439014",
          "status": "invalid",
          "code": "REVIEWER_INACTIVE",
          "message": "Select an active reviewer who belongs to the same organization."
        }
      ],
      "errors": []
    }
  }
}
```

The preflight is scoped to the cycle's authorized company and only available to Admin/HR. `issues` include employee identity, the resolved reviewer (or `null`), status, stable code, and corrective message. Issue codes distinguish missing relationships, stale manager references, ambiguous teams, duplicate/invalid overrides, deleted users, inactive/deactivated users, self-assignment, cross-organization users, and invalid supporting reviewers. `errors` reports cycle/eligibility problems such as no eligible employees, invalid team selections, invalid cycle dates/scoring, or an invalid activation status.

The primary reviewer must resolve to an active, non-deactivated User with an authorized Team Lead designation. Supporting reviewers must be active, non-deactivated Admin, HR, or Team Lead Users. All reviewers must belong to the employee's organization and cannot be the employee. A linked Employee company may establish the company for a legacy User with no `User.companyId`; a conflicting non-null User company is always rejected. Employee scope and reviewer role/activity/organization are checked when cycles and overrides are created or edited.

The eligibility endpoint returns `{ cycleId, status, eligibleEmployees, items, readiness }`, where each item contains `employeeId`, optional `employeeCode`, `name`, `department`, and `designation`. `GET /cycles/:id/reviewers` returns `items` containing `reviewerId`, `name`, `email`, `role`, `canBePrimaryReviewer`, and `canBeSupportingReviewer`; only active, same-company authorized users are listed. `GET /cycles/:id/reviewer-assignments` returns saved `reviewerAssignments`, resolved per-employee `assignments`, and `readiness`.

The bulk override endpoint accepts:

```json
{
  "reviewerAssignments": [
    {
      "employeeId": "507f1f77bcf86cd799439011",
      "teamLeadId": "507f1f77bcf86cd799439012",
      "supportingReviewerIds": []
    }
  ],
  "reason": "Verified reporting assignment"
}
```

It returns `{ cycleId, reviewerAssignments, readiness }`. Repeated `employeeId` entries and invalid, inactive, self, wrong-role, or cross-company reviewers are rejected with an actionable validation error.

The individual assignment route validates the replacement while preserving all
other saved overrides. This allows Admin/HR to correct one invalid reviewer at
a time; readiness continues to report any remaining invalid assignments.

To save one reviewer without replacing other employees' overrides:

```http
PUT /api/appraisals/cycles/65f000000000000000000001/reviewer-assignments/507f1f77bcf86cd799439011
Authorization: Bearer <admin-or-authorized-hr-token>
Content-Type: application/json
```

```json
{
  "teamLeadId": "507f1f77bcf86cd799439012",
  "supportingReviewerIds": [],
  "reason": "Verified cycle-specific alternate reviewer"
}
```

Activation validates all eligible employees and reviewers before any writes. A readiness failure returns HTTP 422 (or 409 for an invalid cycle transition) with `details.readiness` containing the same counts, readiness state, per-employee issues, and cycle/eligibility errors as the readiness endpoint. For example:

```json
{
  "success": false,
  "message": "Reviewer assignments are missing or invalid. Review activation readiness and correct the reported issues.",
  "errorCode": "APPRAISAL_REVIEWER_ASSIGNMENT_REQUIRED",
  "details": {
    "readiness": {
      "eligibleEmployees": 1,
      "validReviewerAssignments": 0,
      "missingReviewerAssignments": 1,
      "invalidReviewerAssignments": 0,
      "ready": false,
      "issues": [
        {
          "employeeId": "507f1f77bcf86cd799439011",
          "employeeCode": "EMP-104",
          "employeeName": "Actual employee name",
          "reviewerId": null,
          "status": "missing",
          "code": "REVIEWER_ASSIGNMENT_MISSING",
          "message": "Assign an authorized reviewer."
        }
      ],
      "errors": []
    }
  }
}
```

The cycle remains Draft/Scheduled and no appraisal records, assignment notifications, or activation audit event are committed on a readiness failure. On success, record upserts, assignment notifications, cycle status change, and activation audit event share one MongoDB transaction. Repeating activation creates zero additional records or duplicate notifications; the unique `{ cycleId, employeeId }` index remains the final duplicate guard. Successful responses include `eligibleEmployees`, `validReviewerAssignments`, `createdRecords`, `skippedRecords`, `failedRecords` (zero on commit), and `totalRecords`. Employees can read generated records through `GET /records`.

### Safe diagnosis and repair

No automatic assignment or data migration is performed. For each preflight issue, use the `employeeId` to inspect the employee's existing `teamLeadUser`, `teamLeadEmployee`, or legacy `teamLeadId` relationship and its unique Team membership. Repair a real manager relationship through the existing employee/team workflow, or add a verified per-employee `reviewerAssignments` override to a Draft/Scheduled cycle. Confirm the reviewer is an active same-company User and is not the employee, then rerun readiness before activation. Do not copy IDs across organizations or fill missing assignments with a default/arbitrary reviewer. Deleted/inactive accounts require an authorized replacement based on the organization's actual manager data.

No employee-data correction or destructive migration is required. Deploy the notification dedupe index using the migration above before enabling the new scheduler/notification path. No production database was available to determine which particular employee records are affected. If `eligibleEmploymentTypes` is used, note that the current Employee schema has no `employmentType` field; the existing eligibility filter consequently falls back to `Employee.role`. Do not assume it represents employment type until that data-model dependency is resolved.

The upcoming-deadline scheduler runs on the designated maintenance instance when `RUN_STARTUP_MAINTENANCE=true`; it checks hourly for due dates within 24 hours and deduplicates reminders by appraisal, stage, recipient, and deadline. Verify that only the designated job instance has this setting enabled in production.

## Save or submit self-assessment

Set `draft` to `true` to save without advancing the workflow. Set it to `false` or omit it for submission.
Every workflow transition (self-assessment, review, Admin decision, publish, acknowledgement) requires the current `version`; stale requests return `409 APPRAISAL_VERSION_CONFLICT`.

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
  "version": 6
}
```

Allowed decisions are `Approved`, `Returned`, and `Rejected`.

Increment or promotion fields are not accepted on this endpoint. HR recommendations and Admin decisions are separate:

```http
POST /api/appraisals/records/:id/increment-recommendation
```

```json
{
  "reason": "Performance supports an increment recommendation",
  "effectiveDate": "2027-04-01T00:00:00.000Z",
  "proposedIncrement": { "incrementPercentage": 8 },
  "promotion": { "title": "Senior Developer" }
}
```

HR receives a recommendation ID and pending status; protected salary amounts are not returned. Admin then sends:

```http
POST /api/appraisals/increments/:id/decision
```

```json
{ "decision": "Approved", "reason": "Recommendation approved" }
```

Approved or rejected recommendations are audit logged and never modify Employee, salary, payroll, promotion, or employment records.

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

Reviewer reassignment is allowed only before the Team Lead review starts and requires a valid, active, same-company Team Lead. Returns for correction require `{ "reason": "...", "version": 4 }`; the reviewer identity, original stage, reason, and timestamp are stored in the appraisal workflow record/audit history.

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
Draft -> Cancelled (soft-deleted unused cycle)

Record:
Draft -> Submitted -> Pending review -> Review completed -> Approved -> Published -> Acknowledged

Returned -> Self Assessment
Rejected is terminal
Cancelled, Completed, and Archived cycles are terminal for normal cycle edits and activation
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
