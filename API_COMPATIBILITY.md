# API COMPATIBILITY REPORT

## Summary of API Compatibility
Existing KT and Finance endpoint paths remain available. Paginated list endpoints now default to the first 20 records; clients can fetch additional records by passing `page` and `limit`.

### Authentication, employee privacy, and pagination
- Geofence configuration, holidays, task lists, daily reports, payroll, documents, employee lists, and project-management routes require a valid access token. Daily-report authentication runs before request validation.
- `GET /api/auth/effective-permissions[?companyId=<id>]` returns the authenticated user's existing company-role permission entries from the database, after verifying the company against the caller's primary company, active company access, or ownership. Response `data` contains `{ companyId, role, roleConfigured, legacyOwnerBypass, permissions: [{ module, level }], sensitiveGrants: { enabled: false, mappingStatus: "UNCONFIRMED" } }`. It does not activate or infer new permissions from frontend role values, Admin, or company ownership; unknown/unconfigured roles return an empty permission list with `roleConfigured: false`.
- Employee reads of salary structures, payroll/payslips, documents, and daily reports are restricted to the authenticated employee. The employee directory is limited to Admin, HR, and Team Lead roles and omits salary data and sensitive personal/contact fields.
- Supported list endpoints accept `page` (default `1`) and `limit` (default `20`, maximum `100`) and include `pagination: { page, limit, total, pages }` in their response. Invalid non-positive or non-integer values return `400`.
- Holiday reads require authentication; creating, updating, or deleting a holiday requires Admin or HR access.
- Project analytics reads require authentication and Admin, HR, or Team Lead access. Creating analytics requires Admin or HR access.
- Project management results exclude only records explicitly soft-deleted, retaining legacy records without an `isDeleted` field. Active dashboard statistics include current in-progress, testing, and review statuses as well as legacy Active statuses.
- `GET /api/teamLead/team` returns all teams to Admin, the assigned team(s) to a Team Lead, and only the employee's own team membership to an Employee.
- `/api/team/*` team-management endpoints require Admin or HR access; Team Leads use their scoped `/api/teamLead/team` endpoint.

### Hide an employee request (KT Employee frontend)
- `DELETE /api/users/:userId/hide` hides the selected request from operational User and Employee reads. `:userId` is the stable MongoDB `_id` returned by `GET /api/users/all` (or `/api/users/pending`); no employee ObjectId, employee code, name, email, or request body is accepted or needed.
- The endpoint requires authentication and Admin, HR, or Super Admin authorization. Admin/HR access is constrained to the target User/linked Employee company; conflicting company links are rejected. Super Admin retains its existing global scope.
- Success returns HTTP `200` and `{ "success": true, "message": "...", "data": { "userId": "<user id>", "employeeIds": ["<linked employee id>"], "isHiddenFromOperations": true, "alreadyHidden": false } }`. `alreadyHidden` is `true` on an idempotent retry. A request with no linked Employee succeeds with an empty `employeeIds` array.
- Failure returns `{ "success": false, "errorCode": "<code>", "message": "<reason>" }` with HTTP `400` for an invalid User ID, `401` for unauthenticated access, `403` for unauthorized/out-of-company access, `404` when the User does not exist, and `409` for conflicting linked-Employee organizations.
- The independent marker fields are `isHiddenFromOperations`, `hiddenFromOperationsAt`, and `hiddenFromOperationsBy` on both User and Employee. Linked Employees are resolved only by `userID`, `userId`, or `user`. No User/Employee record or related history is deleted. Employment status, `isActive`, `isDeactivated`, login credentials/permissions, refresh tokens, and approval decisions are not changed. The server records `EMPLOYEE_REQUEST_HIDDEN` with the actor and timestamp; the confirmation flow does not require a reason.
- Normal User/Employee reads and counts omit marked records by default. This affects Employee Requests (`GET /api/users/all`, `/api/users/pending`), the directory (`GET /api/employee/list`, `GET /api/employees/list`), team and team-lead views (`GET /api/team/*`, `GET /api/teamLead/*`), task/project assignment and employee selectors (`GET /api/task/*`, `GET /api/project/*`, `GET /api/projectManage/*`), shift assignment views (`GET /api/shifts`, `GET /api/shift-assignments`, `GET /api/shift-assignments/history`, `GET /api/shift-assignments/employee/:employeeId`), appraisal eligibility/reviewer selectors (`GET /api/appraisals/cycles/:id/eligible-employees`, `GET /api/appraisals/cycles/:id/reviewers`), performance selectors (`GET /api/performance/dropdown`), attendance (`GET /api/attendance/*`), leave (`GET /api/leave/*`), payroll/salary (`GET /api/payroll/*`, `GET /api/salaries/*`, `GET /api/salary-slips/*`), and active dashboard counts (`GET /api/employee-panel/dashboard`, `GET /api/admin/dashboard/*`). Operational records in these domains remain stored and their historical list/audit endpoints are not filtered as deleted; hidden employee data can be explicitly included for restricted history/audit reads.

### Reversible Employee archive
- Admin-only `PATCH /api/employee/archive/:userId` archives the linked Employee; `PATCH /api/employee/restore/:userId` restores it. Both routes are also mounted under `/api/employees`. `:userId` is the stable User MongoDB `_id` from the selected frontend row. The backend resolves the Employee using only `userID`, `userId`, or `user`; the client does not need to fetch or send an Employee ObjectId, employee code, name, or email. The routes accept no request body or deletion reason.
- Both routes require authentication and Admin authorization. Existing company scope is enforced: a company-scoped Admin may only change Employees in an authorized company; Super Admin retains its existing global scope. HR is not authorized to archive or restore.
- Success is HTTP `200` with `{ "success": true, "message": "...", "data": { "employeeId": "<resolved employee ObjectId>", "userId": "<selected User ObjectId>", "isArchived": true, "alreadyInRequestedState": false, "archivedAt": "<ISO timestamp>", "archivedBy": "<actor User ObjectId>" } }`. On restore, `isArchived` is `false` and `archivedAt`/`archivedBy` are `null`. Repeated requests succeed with `alreadyInRequestedState: true` and do not create duplicate audit entries.
- Archive-operation failures return `{ "success": false, "errorCode": "<code>", "message": "<reason>" }`; invalid User IDs return `400`, cross-company requests `403`, a User with no linked Employee `404`, and multiple linked Employees or concurrent state conflicts `409`. Authentication and role denials retain the existing middleware response (`401`/`403` with `success: false`).
- Employee documents use the independent fields `isArchived` (default `false`), `archivedAt` (default `null`), and `archivedBy` (default `null`). Archive/restore does not delete a document or alter employment status, `isActive`, `isDeactivated`, User login permissions, passwords, refresh tokens, or employment decisions. Each state change records `EMPLOYEE_ARCHIVED` or `EMPLOYEE_RESTORED` with the authenticated actor and server timestamp.
- Default Employee queries, counts, and aggregations exclude archived Employees. The affected operational lists/selectors are Employee Requests (`GET /api/users`, `/api/users/all`, `/api/users/pending`), Employee Directory (`GET /api/employee/list`, `GET /api/employees/list`), teams/team leads (`GET /api/team/*`, `GET /api/teamLead/*`), task/project assignments (`GET /api/task/*`, `GET /api/project/*`, `GET /api/projectManage/*`), shift assignment views (`GET /api/shifts`, `GET /api/shift-assignments`, `GET /api/shift-assignments/history`, `GET /api/shift-assignments/employee/:employeeId`), appraisal eligibility/reviewers (`GET /api/appraisals/cycles/:id/eligible-employees`, `GET /api/appraisals/cycles/:id/reviewers`), performance selectors (`GET /api/performance/dropdown`), attendance rosters (`GET /api/attendance/*`), leave creation and request counts (`POST /api/leave/*`, `GET /api/leave/sidebar-counts`), payroll generation (`POST /api/salaries/generate`, `POST /api/salaries/process`), salary structure and deduction employee selectors (`/api/salary-structures/*`, `/api/employee-deductions/*`), and active dashboard counts (`GET /api/employee-panel/dashboard`, `GET /api/admin/dashboard/*`). User-based selectors omit Users linked through Employee `userID`, `userId`, or `user`. Historical Employee History and existing attendance, leave, payroll, appraisal, and audit records remain stored and available; history reads explicitly resolve archived Employee details.

---

### Configurable Attendance Timing
- `GET /api/attendance/settings` returns active timing rules to authenticated clients.
- `PUT /api/attendance/settings` updates MongoDB-backed rules; Admin and HR roles are required.
- `GET /api/office/settings` reads the authenticated user's company-scoped attendance settings.
- `POST /api/office/settings` saves those settings for Admin/HR; Saturday holiday weeks must be unique integers from 1 to 5.
- Check-in and approval responses continue to include the backend-calculated status in the existing attendance `data` object. Attendance records retain the rules saved when check-in was recorded.
- The automatic no-check-in finalizer uses the configured absent time and company Saturday holiday weeks, while retaining its leave, holiday, weekly-off, active-employee, and duplicate-prevention checks.

### Attendance Amendments
- `POST /api/attendance/amendments` creates a pending amendment for an attendance record owned by the authenticated user. Request body: `{ "attendanceId": "<attendance id>", "reason": "Correction details", "proposedValues": { "checkInTime": "2026-10-12T03:45:00.000Z", "checkOutTime": "2026-10-12T12:30:00.000Z", "totalBreakTime": 60 } }`. Only provided fields are proposed; `checkInTime` and `checkOutTime` must be timezone-qualified ISO-8601 timestamps or `null`; `totalBreakTime` must be `0..1440` minutes.
- `GET /api/attendance/amendments/mine?page=1&limit=20[&status=PENDING]` lists the authenticated user's requests. `GET /api/attendance/amendments/pending?page=1&limit=20` lists requests visible to same-company Admin/HR users or the employee's directly assigned Team Lead.
- `POST /api/attendance/amendments/:amendmentId/approve` accepts optional `{ "remarks": "..." }`; approval applies the proposed time fields only if the attendance record is unchanged since submission. Concurrent decisions are serialized, stale records become `CONFLICT`, and self-approval is denied. `POST .../:amendmentId/reject` requires `{ "remarks": "..." }`; `POST .../:amendmentId/cancel` allows the requester to cancel a pending request.
- Amendment statuses are `PENDING`, `APPROVING`, `APPROVED`, `REJECTED`, `CANCELLED`, and `CONFLICT`. Responses return `{ success: true, data: <amendment> }`; successful approval also returns the updated `attendance`. Status filtering supports these values and rejects unknown values with `400 INVALID_STATUS`.
- The `AttendanceAmendment` collection is created on first write. Its unique partial index permits only one `PENDING` request per attendance record; startup maintenance creates the indexes. If `RUN_STARTUP_MAINTENANCE=false`, deploy them before enabling amendment requests with `npm run migrate:attendance-amendment-indexes` (the migration checks for duplicates and does not delete records).
- Active attendance cannot be amended. Automatic geofence checkouts cannot have their checkout time amended. The amendment workflow does not modify geofence state or grant outside-geofence exemptions. Evidence attachment references and broader role-matrix configuration are not part of this tranche.
- Existing immediate `/api/adjustment` write aliases now require authentication plus Admin/HR authorization and are company-scoped; the history endpoint is authenticated and self-scoped except for company-scoped Admin/HR queries.
- Amendment errors use `{ success: false, errorCode, message }`; notable codes: `COMPANY_REQUIRED`, `INVALID_ATTENDANCE_ID`, `INVALID_REASON`, `INVALID_PROPOSED_VALUES`, `ACTIVE_ATTENDANCE`, `GEOFENCE_CHECKOUT_PROTECTED`, `PENDING_AMENDMENT_EXISTS`, `NO_REVIEWER_AVAILABLE`, `AMENDMENT_FORBIDDEN`, `INVALID_STATUS_TRANSITION`, and `STALE_ATTENDANCE`.

### Reliable Attendance Checkout and Geofencing
- `POST /api/attendance/check-out` accepts an optional `date` (`YYYY-MM-DD`) to close that day's attendance record and an optional ISO-8601 `checkoutTime`/`checkOutTime`; checkout timestamps must be at or after check-in and no more than five minutes ahead of server time.
- Direct `OUTSIDE_GEOFENCE` checkout requests return `409 GEOFENCE_VERIFICATION_REQUIRED`; auto-checkout is only completed by fresh, continuous readings through `POST /api/attendance/check-location`.
- Auto-checkout requires three server-counted, chronologically ordered outside readings, accuracy of 20m or better, a live location captured within the last 10 seconds, and valid sampling gaps. The third reading is the final location verification; no additional countdown is applied. Inside, uncertain, stale, low-accuracy, missing, duplicate, out-of-order, or gapped readings cannot complete checkout. Client-provided counts, timers, and immediate flags are ignored.
- The pending verification state is stored on the Attendance document and survives server restarts; recovery never invents GPS readings. Active breaks suppress checkout, and ending a break outside requires a new verification sequence.
- `POST /api/attendance/sync-geofence-checkout` requires an exact attendance ID (or an unambiguous stored attendance session ID) and exactly three original readings. Offline readings are checked in their submitted order, against check-in time, sampling gaps, GPS accuracy, actual office distance, and historical break/outside-permission intervals, then retained on the Attendance geofence record. The effective checkout timestamp must equal the third capture timestamp. Optional `eventId` values are saved with an evidence hash on the attendance record; conflicting evidence for an existing event ID is rejected.
- Offline synchronization is successful only after the backend reads back the matching persisted `OUTSIDE_GEOFENCE` checkout and timestamp. Pending verification, an attendance conflict, a historical exemption, or a failed database write returns `success: false`/a non-success HTTP status and never returns `synced: true`. Repeated requests for the exact persisted checkout return its stored timestamp; conflicting checkout state is reported as a conflict.
- Attendance geofence defaults to 70 meters. Company settings accept `officeRadiusMeters` from 70 to 100, with an optional branch-level override. Auto-checkout uses the configured `OFFICE_RADIUS_METERS` (default 70) and `GEOFENCE_AUTO_CHECKOUT_DELAY_SECONDS=0`; `/api/attendance/office-location` returns it as `autoCheckoutRadiusMeters`.
- Default client polling settings are 20 seconds normally and 5 seconds while outside. Location pings must include latitude, longitude, accuracy, and the capture timestamp as `locationAt`; see the geofence settings returned by `/api/attendance/office-location`.
- Geofencing is enforced only for app clients. Requests marked with `x-client-platform: web` bypass location checks and receive `geofenceEnabled: false` from geofence configuration/status endpoints.
- The attendance scheduler closes any prior-day open attendance at the saved office/shift end time during its 02:00 IST EOD run, including closing any active break.

### Outside-Geofence Permission
- Requests use the shared attendance database and are tied to the authenticated user's company and currently approved, open attendance record. The API ignores frontend employee/company identity fields. `source` is derived from `x-client-platform`/user-agent (`WEB` or `MOBILE`).
- ISO-8601 timestamps with an explicit timezone are required for `startAt` and `endAt`; instants are stored as MongoDB dates (UTC). `permissionDate` is derived from the start time in the existing `Asia/Kolkata` attendance timezone. Server time is authoritative.
- Only same-company Admin/HR accounts and the employee's directly assigned Team Lead can approve, reject, or revoke; employees cannot approve their own request. Requests are serialized against auto-checkout and overlapping `PENDING`/`APPROVED` windows for the same attendance session are rejected.
- Status transitions are `PENDING` → `APPROVED`, `REJECTED`, `CANCELLED`, or `EXPIRED`; `APPROVED` → `REVOKED` or `EXPIRED`. `isActive` is computed from `APPROVED` plus server time in `[startAt, endAt)`. No expiry job is required for the exemption decision.
- `POST /api/attendance/outside-permissions` — create with `{ "startAt": "2026-12-19T10:00:00+05:30", "endAt": "2026-12-19T11:00:00+05:30", "reason": "Client visit", "sessionId": "<optional active attendance session ID>" }`. Returns `201` and the created request.
- `GET /api/attendance/outside-permissions?page=1&limit=20&status=PENDING` — employees see only their own requests; same-company Admin/HR accounts see requests across their company. Supports `PENDING`, `APPROVED`, `REJECTED`, `CANCELLED`, `REVOKED`, and `EXPIRED`; omitting `status` includes all statuses. Returns `data: { items, total, page, limit }`, with requester details in each item's `userId`.
- `GET /api/attendance/outside-permissions/active` — active permission for the current attendance session (or `data: null`), current attendance-session state, `autoCheckoutEligible`, and `serverTime`.
- `GET /api/attendance/outside-permissions/pending?page=1&limit=20` — only pending requests visible to the authenticated authorized approver.
- `GET /api/attendance/outside-permissions/:permissionId` — request details for its employee or an authorized approver.
- `POST /api/attendance/outside-permissions/:permissionId/approve` and `/reject` — transition a pending request; optional `{ "remarks": "..." }` or `{ "approverRemarks": "..." }`. A permission cannot be approved after its attendance record is closed or its requested end time has passed.
- `POST /api/attendance/outside-permissions/:permissionId/cancel` — employee may cancel a pending request with optional `{ "reason": "..." }`.
- `POST /api/attendance/outside-permissions/:permissionId/revoke` — authorized approver may revoke an approved request with required `{ "reason": "..." }`.
- Create returns `201`; other successful operations return `200`. Permission `data` includes `_id`, `employeeId`, `companyId`, `attendanceId`, `attendanceSessionId`, `permissionDate`, `startAt`, `endAt`, `reason`, `status`, `source`, `requestedAt`, approval/rejection/cancellation/revocation actors and timestamps, remarks/reasons, and computed `isActive`. History items retain `employeeId` and also expose populated requester details as `userId` (`_id`, `name`, `firstName`, `lastName`, `uniqueID`, `email`, and department name). List metadata remains available as `{ pagination: { page, limit, total, pages } }`; all successful responses include `serverTime`. The active endpoint also returns `attendanceSession` and `autoCheckoutEligible`.
- Errors use `{ success: false, errorCode, message }`. Common codes include `COMPANY_REQUIRED`, `INVALID_TIME`, `INVALID_TIME_RANGE`, `PERMISSION_EXPIRED`, `INVALID_REASON`, `ACTIVE_ATTENDANCE_REQUIRED`, `ATTENDANCE_SESSION_MISMATCH`, `ATTENDANCE_BUSY`, `OVERLAPPING_PERMISSION`, `INVALID_PERMISSION_ID`, `PERMISSION_NOT_FOUND`, `PERMISSION_FORBIDDEN`, `INVALID_STATUS_TRANSITION`, `ATTENDANCE_CLOSED`, `ATTENDANCE_CLOSED_OR_BUSY`, `ACTIVE_OUTSIDE_GEOFENCE_PERMISSION`, and `INVALID_REMARKS`. Validation errors use `400`; unauthorized/missing resources use `403`/`404`; overlaps, expiry, invalid transitions, and attendance races use `409`.
- During an approved start/end window, outside-geofence pings and direct `OUTSIDE_GEOFENCE` checkout requests are suppressed server-side. The existing geofence monitor remains enabled; pending/rejected/future/expired/cancelled/revoked permissions do not exempt checkout. Permission expiry alone never closes attendance; an outside location must be reported through the existing geofence mechanism. Manual checkout and scheduled EOD checkout retain their existing behavior.
- Permission lifecycle notifications are user-targeted and carry `type`, `referenceType: "OUTSIDE_GEOFENCE_PERMISSION"`, and `referenceId`/`permissionId` metadata. Create/approve/reject/cancel/revoke and lazily observed expiry transitions are audited.


## 1. Existing KT API Verification
| Area | Original Route | Merged Route | Status | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **Auth & Users** | `/api/users/*` | `/api/users/*` | **100% Preserved** | Profile, login, registration, OTP reset |
| **Attendance** | `/api/attendance/*` | `/api/attendance/*` | **100% Preserved** | Geofenced punch-in, punch-out |
| **Leaves** | `/api/leave/*` | `/api/leave/*` | **100% Preserved** | Applications, status checks, approvals |
| **Company** | `/api/company/details` | `/api/company/details` | **100% Preserved** | Static company metadata |
| **Departments**| `/api/department/*` | `/api/department/*` | **100% Preserved** | Action routes (`/addDepartment`, etc.) |
| **Employees** | `/api/employee/*` | `/api/employee/*` | **100% Preserved** | Action routes (`/create`, `/all`, `/list`), soft-deactivation (`/:id/deactivate`), reactivation (`/:id/reactivate`), legacy delete routing to soft-deactivate |
| **Expenses** | `/api/expense/*` | `/api/expense/*` | **100% Preserved** | HR expense claims (`/add`, `/my`, etc.) |
| **Roles** | `/api/role/*` | `/api/role/*` | **100% Preserved** | Role permissions (`/addRole`, etc.) |
| **CRM** | `/api/crm/*` | `/api/crm/*` | **100% Preserved** | Leads and pipelines |
| **Projects** | `/api/project/*` | `/api/project/*` | **100% Preserved** | Management and deliverables |
| **Tasks** | `/api/task/*` | `/api/task/*` | **100% Preserved** | Task boards and management |
| **Payroll** | `/api/payroll/*` | `/api/payroll/*` | **100% Preserved** | Payslips and structures |
| **Uploads** | `/uploads/*` | `/uploads/*` | **100% Preserved** | Static disk storage directories |

---

## 2. Existing Finance API Verification
| Area | Original Route | Merged Route | Status | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **Auth** | `/api/auth/*` | `/api/auth/*` | **100% Preserved** | Register, login, refresh tokens, me |
| **User Mgmt** | `/api/user/*` | `/api/user/*` | **100% Preserved** | User list, invites, company access |
| **Company** | `/api/company` | `/api/company` | **100% Preserved** | Multi-company REST endpoints (`/`, `/:id`) |
| **Branch** | `/api/branch/*` | `/api/branch/*` | **100% Preserved** | Branch management |
| **Financial Yr**| `/api/financial-year/*` | `/api/financial-year/*` | **100% Preserved** | Financial periods |
| **COA** | `/api/coa/*` | `/api/coa/*` | **100% Preserved** | Chart of accounts |
| **Banking** | `/api/bank-account/*` | `/api/bank-account/*` | **100% Preserved** | Bank accounts & transfers |
| **Customers** | `/api/customer/*` | `/api/customer/*` | **100% Preserved** | Accounting customer ledgers |
| **Suppliers** | `/api/supplier/*` | `/api/supplier/*` | **100% Preserved** | Suppliers & vendors |
| **Products** | `/api/product/*` | `/api/product/*` | **100% Preserved** | Goods & services inventory |
| **Invoices** | `/api/invoice/*` | `/api/invoice/*` | **100% Preserved** | Invoices & PDF generation |
| **Payments** | `/api/payment/*` | `/api/payment/*` | **100% Preserved** | Receipts and payouts |
| **Ledger** | `/api/ledger/*` | `/api/ledger/*` | **100% Preserved** | Ledger statements |
| **Journals** | `/api/journal-entry/*`| `/api/journal-entry/*`| **100% Preserved** | Manual double-entry journals |
| **Credit/Debit**| `/api/credit-note/*` | `/api/credit-note/*` | **100% Preserved** | Notes with branch-level access |
| **Approvals** | `/api/approval/*` | `/api/approval/*` | **100% Preserved** | Multi-step approval workflows |
| **Reports** | `/api/reports/*` | `/api/reports/*` | **100% Preserved** | P&L, Balance Sheet, Trial Balance |
| **Dashboard** | `/api/admin/dashboard` | `/api/admin/dashboard` | **100% Preserved** | Admin KPIs & charts |
| **CA Panel** | `/api/ca-panel/*` | `/api/ca-panel/*` | **100% Preserved** | External auditor access |
| **Audit Logs** | `/api/audit-log/*` | `/api/audit-log/*` | **100% Preserved** | Immutable audit trail |

---

## 3. Backward-Compatibility Strategy for Overlapping Paths
For routes sharing a common base URL (`/api/company`, `/api/department`, `/api/employee`, `/api/expense`, `/api/role`), Express resolves routes in registration order.
- Specific named routes from KT (`/create`, `/details`, `/addDepartment`, `/all`, etc.) match immediately without collision.
- RESTful root/parameter routes from FIN (`/`, `/:id`, `/:id/status`) match corresponding Finance requests.
- Both frontends interact with their respective endpoints transparently.

---

## 4. Employee Deactivation, Reactivation & Permanent Deletion
- **Soft-delete compatibility**: `DELETE /api/employee/:id` and `/api/employees/:id` accept the selected request's stable MongoDB `_id` (User request `_id`) or an existing Employee `_id`. `/delete/:id` and `/remove/:id` remain aliases. Admin, HR, and Super Admin are authorized; HR and company-scoped Admin access is restricted to the target company. No confirmation lookup, reason, or manual ID confirmation is required. The server resolves only explicit `userID`/`userId`/`user` references, soft-deletes the request and one unambiguous linked Employee, and returns `{ success, deleted, data: { requestId, employeeId, isDeleted, alreadyDeleted } }`. A request without an Employee document is still hidden. Repeated calls return success without duplicating audit events.
- **Visibility and retention**: Hidden Employee records remain in MongoDB with `isDeleted`, `deletedAt`, and `deletedBy`; linked User requests receive the same fields. Operational Employee queries, counts, aggregates, selectors, and populate operations exclude `isDeleted: true` while preserving legacy records where the field is absent. This does not alter `employeeStatus`, `status`, `isActive`, deactivation fields, refresh tokens, attendance, leave, payroll, appraisal, documents, or history. The employee panel's cached birthday data is invalidated.
- **Explicit permanent deletion**: The separately named `DELETE /api/employee/hard-delete/:id` endpoint retains the existing strict, permission-gated deletion workflow for callers that explicitly invoke it. It is not used by the Employee Requests or regular delete routes. The request requires `confirmationPhrase: "DELETE PERMANENTLY"`, a matching `confirmedEmployeeId`, a non-empty `reason`, and a unique `operationId`; the server rechecks blockers before deleting.
- **Impact preview**: `GET /api/employee/:employeeId/deletion-impact` and its `/api/employees/:employeeId/deletion-impact` alias require the canonical Employee MongoDB `_id` and return `{ success: true, data: { employeeId, canDelete, blockingReasons, cleanupActions? } }`. This preview applies only to the explicit permanent-deletion workflow.
- **Legacy employee lookup**: `GET /api/employees/resolve-for-deletion?name=<exact employee name>` resolves an exact, unique employee name to its canonical MongoDB `_id` for the explicit permanent-deletion workflow. It returns `409` for duplicate names. Normal soft deletion does not use this endpoint or match employees by name or employee code.
- **Employee list identity**: `GET /api/employee/list?includeInactive=true` returns canonical Employee `_id`, `name`, `employeeCode`, and linked `userId`/`userID` for non-hidden records. The endpoint remains paginated (default `page=1`, `limit=20`); clients must follow `pagination.pages` to search records outside the current page. Employee codes are display-only and never used as the soft-delete identity.
- **Reactivation**: Employees can be reactivated in place (`POST/PUT/PATCH /api/employee/:id/reactivate`) without creating duplicate records or altering existing lifecycle behavior.

## Employee task, document, and attendance integration
- `GET /api/task/employee/:employeeId` accepts a canonical Employee `_id`, linked User ID, or unique `employeeID`/`employeeCode`. Employees can request only their own task list; Admin/HR access is same-company scoped and Super Admin access is global. The response remains `{ success: true, count, data }`; no assignments return `200` with `count: 0` and `data: []`.
- `GET /api/employee-panel/tasks` uses the same assignment identity fields as Dashboard task counts (`assignedEmployee`, `assignedIntern`, `assignedTeamLeadUser`, and `assignedTeamLeadEmployee`). Its existing `{ success, summary, kanban, data }` shape and filters are retained.
- `GET /api/employee/documents/:employeeId` accepts a canonical Employee `_id`, linked User ID, or unique employee code. The caller must be the employee or a same-company Admin/HR; Super Admin can access any company. Response is `{ success: true, documents: <EmployeeDocument|null> }`, including `null` when the employee has no EmployeeDocument record. `GET /api/employee/documents` requires Admin/HR and is company-scoped; Super Admin can list across companies.
- `GET /api/attendance/today` remains authenticated and self-scoped and returns `{ success: true, data: null }` when there is no attendance for the current `Asia/Kolkata` date. Existing attendance records retain the same formatted `data` shape.
- `GET /api/leave/sidebar-counts` retains the numeric `data.employee` pending count. Rejected, inactive, disabled, or deactivated employee-request records are excluded; the existing endpoint does not expose a separate approved/inactive/rejected/total breakdown.
