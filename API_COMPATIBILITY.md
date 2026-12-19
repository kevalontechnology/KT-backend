# API COMPATIBILITY REPORT

## Summary of API Compatibility
Existing KT and Finance endpoint paths remain available. Paginated list endpoints now default to the first 20 records; clients can fetch additional records by passing `page` and `limit`.

### Authentication, employee privacy, and pagination
- Geofence configuration, holidays, task lists, daily reports, payroll, documents, employee lists, and project-management routes require a valid access token. Daily-report authentication runs before request validation.
- Employee reads of salary structures, payroll/payslips, documents, and daily reports are restricted to the authenticated employee. The employee directory is limited to Admin, HR, and Team Lead roles and omits salary data and sensitive personal/contact fields.
- Supported list endpoints accept `page` (default `1`) and `limit` (default `20`, maximum `100`) and include `pagination: { page, limit, total, pages }` in their response. Invalid non-positive or non-integer values return `400`.
- Holiday reads require authentication; creating, updating, or deleting a holiday requires Admin or HR access.
- Project analytics reads require authentication and Admin, HR, or Team Lead access. Creating analytics requires Admin or HR access.
- Project management results exclude only records explicitly soft-deleted, retaining legacy records without an `isDeleted` field. Active dashboard statistics include current in-progress, testing, and review statuses as well as legacy Active statuses.
- `GET /api/teamLead/team` returns all teams to Admin, the assigned team(s) to a Team Lead, and only the employee's own team membership to an Employee.
- `/api/team/*` team-management endpoints require Admin or HR access; Team Leads use their scoped `/api/teamLead/team` endpoint.

---

### Configurable Attendance Timing
- `GET /api/attendance/settings` returns active timing rules to authenticated clients.
- `PUT /api/attendance/settings` updates MongoDB-backed rules; Admin and HR roles are required.
- `GET /api/office/settings` reads the authenticated user's company-scoped attendance settings.
- `POST /api/office/settings` saves those settings for Admin/HR; Saturday holiday weeks must be unique integers from 1 to 5.
- Check-in and approval responses continue to include the backend-calculated status in the existing attendance `data` object. Attendance records retain the rules saved when check-in was recorded.
- The automatic no-check-in finalizer uses the configured absent time and company Saturday holiday weeks, while retaining its leave, holiday, weekly-off, active-employee, and duplicate-prevention checks.

### Reliable Attendance Checkout and Geofencing
- `POST /api/attendance/check-out` accepts an optional `date` (`YYYY-MM-DD`) to close that day's attendance record and an optional ISO-8601 `checkoutTime`/`checkOutTime`; checkout timestamps must be at or after check-in and no more than five minutes ahead of server time.
- `OUTSIDE_GEOFENCE` checkout stores the supplied timestamp, real GPS location/accuracy, checkout type, and remarks without enforcing the office-radius check. Repeated checkout requests return the already-closed record.
- Attendance check-in geofence defaults to 80 meters. Company settings can configure `officeRadiusMeters` from 75 to 100, with an optional branch-level override. Auto-checkout always uses an 80-meter radius; `/api/attendance/office-location` returns it as `autoCheckoutRadiusMeters`.
- Geofencing is enforced only for app clients. Requests marked with `x-client-platform: web` bypass location checks and receive `geofenceEnabled: false` from geofence configuration/status endpoints.
- The attendance scheduler closes any prior-day open attendance at the saved office/shift end time during its 02:00 IST EOD run, including closing any active break.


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
- **Soft-deactivation compatibility**: `DELETE /api/employee/delete/:id` and `DELETE /api/employee/remove/:id` continue to deactivate the employee. The dedicated `/deactivate` and `/reactivate` routes retain their existing behavior.
- **Permanent deletion**: `DELETE /api/employee/:employeeId` and its `/api/employees/:employeeId` alias require an authenticated Admin or HR account with explicit permanent-delete permission. The request must include `confirmationPhrase: "DELETE PERMANENTLY"`, a matching `confirmedEmployeeId`, a non-empty `reason`, and a unique `operationId`. The server rechecks blockers before deleting.
- **Impact preview**: `GET /api/employee/:employeeId/deletion-impact` and its `/api/employees/:employeeId/deletion-impact` alias require the canonical Employee MongoDB `_id` and return `{ success: true, data: { employeeId, canDelete, blockingReasons, cleanupActions? } }`. Team membership cleanup is target-only; team-lead references block deletion until reassigned.
- **Retained records**: Attendance, leave, WFH, and shift records are not deleted when deletion is allowed; employee/user reference fields are removed so they cannot recreate a roster entry. Financial/statutory payroll, salary, deduction, and expense dependencies block deletion until resolved. A permanent-deletion audit record retains the operation ID, requester, timestamp, reason, and employee reference.
- **Roster behavior**: The employee and linked user identity are deleted in a MongoDB transaction. If transactions are unavailable or a write fails, all changes roll back. Team member cleanup removes only the target employee; team-lead references must be reassigned before deletion. Success returns the deleted Employee `_id`.
- **Employee list identity**: `GET /api/employee/list?includeInactive=true` includes inactive records and returns canonical Employee `_id`, `name`, `email`, `employeeCode`, and linked `userId`/`userID`. The employee ID is the Employee MongoDB `_id`; `userId`/`userID` identify the linked User, never the Employee or employee code. The endpoint remains paginated (default `page=1`, `limit=20`); clients must follow `pagination.pages` to search records outside the current page. Linked User IDs are resolved from `user`, `userId`, or `userID` references; email and employeeCode are not used as deletion IDs.
- **Reactivation**: Employees can be reactivated in place (`POST/PUT/PATCH /api/employee/:id/reactivate`) without creating duplicate records or altering existing lifecycle behavior.
