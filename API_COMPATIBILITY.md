# API COMPATIBILITY REPORT

## Summary of API Compatibility
The merged backend maintains **100% backward compatibility** for all existing KT and Finance frontend applications. No frontend endpoint modifications are required.

---

### Configurable Attendance Timing
- `GET /api/attendance/settings` returns active timing rules to authenticated clients.
- `PUT /api/attendance/settings` updates MongoDB-backed rules; Admin and HR roles are required.
- `GET /api/office/settings` reads the authenticated user's company-scoped attendance settings.
- `POST /api/office/settings` saves those settings for Admin/HR; Saturday holiday weeks must be unique integers from 1 to 5.
- Check-in and approval responses continue to include the backend-calculated status in the existing attendance `data` object. Attendance records retain the rules saved when check-in was recorded.
- The automatic no-check-in finalizer uses the configured absent time and company Saturday holiday weeks, while retaining its leave, holiday, weekly-off, active-employee, and duplicate-prevention checks.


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

## 4. Employee Soft-Deactivation & Data Retention Compatibility
- **Legacy Delete Endpoints**: Calls to `DELETE /api/employee/delete/:id`, `DELETE /api/employee/remove/:id`, or `DELETE /api/employee/:id` no longer purge records from the database. Instead, they safely execute soft-deactivation.
- **Payload Compatibility**: The deletion response continues to return `{ success: true, message: "...", deletedEmployeeId: "<id>" }` alongside `{ isDeactivated: true }`, ensuring legacy client handlers operate seamlessly without breaking.
- **Historical Data Preservation**: Attendance, payroll, deductions, leaves, documents, and audit logs retain their original `employeeId` / `userId` references.
- **Reactivation**: Employees can be reactivated in place (`POST/PUT/PATCH /api/employee/:id/reactivate`) without creating duplicate records or altering existing history.
- **Hard Delete Isolation**: Permanent erasure is isolated to `DELETE /api/employee/hard-delete/:id`, strictly requiring `Super Admin` authorization and `{ "confirmHardDelete": true }`.
