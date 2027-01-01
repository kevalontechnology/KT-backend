# Employee Soft-Deactivation & Data Retention API Documentation

## 1. Overview
The Kevalon Technology HRMS employee management module implements **soft-deactivation with guaranteed related-data retention**.

Rather than permanently deleting employee records from the database, administrative deletions and deactivation requests mark the employee and their corresponding user account as inactive (`isDeactivated: true`, `employeeStatus: 'Inactive'`). All historical records—including attendance logs, payroll and salary histories, approved/pending deductions, leave applications, documents, project tasks, and audit logs—are strictly retained without alteration or cascading deletion.

---

## 2. Key Architecture & Business Rules

### 2.1 Complete Data Retention (Zero-Data-Loss Guarantee)
- **No Cascade Deletion**: Deactivating an employee leaves all linked models intact:
  - Attendance (`models/Attendance.js`)
  - Payroll & Monthly Salary (`models/MonthlySalary.js`, `models/Salary.js`)
  - Employee Deductions (`models/EmployeeDeduction.js`)
  - Leave Applications (`models/Leave.js`)
  - Employee Documents & KYC (`models/EmployeeDocument.js`)
  - Performance Reviews (`models/Performance.js`)
  - Audit Logs (`models/AuditLog.js`)
  - Employee History (`models/EmployeeHistory.js`)
- **Foreign Key Integrity**: The `employeeId` / `userId` references remain intact so authorized administrators and HR personnel can query historical records at any time.

### 2.2 Access Revocation
- **Login Blocking**: Deactivated employees are strictly rejected upon authentication:
  - `POST /api/auth/login` returns `403 Forbidden` (`{"message": "Your account is inactive. Please contact administrator."}`)
  - `POST /api/users/login` returns `403 Forbidden` (`{"message": "Your account is inactive. Please contact administrator."}`)
- **Active Session Invalidation**: The authentication middleware (`middleware/authMiddleware.js` and `middleware/authenticate.js`) verifies the user's and employee's active state on every request. Existing JWT Bearer tokens held by a deactivated user are immediately rejected with `403 Forbidden`. In addition, refresh tokens are revoked upon deactivation.

### 2.3 Safe In-Place Reactivation
- Inactive employees can be reactivated by Admin or HR (`POST /api/employee/:id/reactivate`).
- Reactivation updates the existing `Employee` and `User` records in place without recreating or duplicating any documents or relationships.
- Reactivated accounts immediately regain access with their existing credentials.

### 2.4 Legacy Delete Route Safety
- Existing frontends or scripts invoking legacy deletion endpoints (`DELETE /api/employee/delete/:id`, `DELETE /api/employee/remove/:id`, or `DELETE /api/employee/:id`) are transparently routed to soft deactivation.
- For backward compatibility, the response retains `{ success: true, message: "...", deletedEmployeeId: "<id>", isDeactivated: true }`.

### 2.5 Isolated Super-Admin Hard Deletion
- For exceptional legal or GDPR/compliance requirements where complete physical erasure is mandated, a dedicated endpoint is available: `DELETE /api/employee/hard-delete/:id`.
- Restricted strictly to `Super Admin`.
- Requires explicit confirmation body: `{ "confirmHardDelete": true }`.
- Audit log is immutably generated before hard deletion occurs.

---

## 3. Endpoints Specification

### 3.1 Soft Deactivate Employee
Marks the employee and linked user account inactive, revokes active sessions, and appends history/audit logs.

- **Routes**:
  - `POST /api/employee/:id/deactivate`
  - `PUT /api/employee/:id/deactivate`
  - `PATCH /api/employee/:id/deactivate`
  - `PUT /api/employee/deactivate/:id`
- **Authorization**: `Admin`, `HR`, `Super Admin`
- **URL Parameters**:
  - `id` (string, required): MongoDB `_id` of the `Employee` record.
- **Request Body** (optional):
  ```json
  {
    "reason": "Resigned on 2026-11-01"
  }
  ```
- **Success Response (200 OK)**:
  ```json
  {
    "success": true,
    "message": "Employee deactivated successfully. Historical records, attendance, and payroll data have been preserved.",
    "isDeactivated": true,
    "employeeStatus": "Inactive",
    "deactivatedAt": "2026-11-08T19:00:00.000Z",
    "deletedEmployeeId": "651fbc1234567890abcdef12",
    "data": {
      "_id": "651fbc1234567890abcdef12",
      "employeeId": "KT0042",
      "fullName": "Jane Doe",
      "isDeactivated": true,
      "employeeStatus": "Inactive",
      "status": "INACTIVE",
      "deactivatedAt": "2026-11-08T19:00:00.000Z",
      "deactivationReason": "Resigned on 2026-11-01"
    }
  }
  ```
- **Error Responses**:
  - `400 Bad Request`: Self-deactivation attempt or employee is already inactive.
  - `401 Unauthorized`: Missing or invalid Bearer token.
  - `403 Forbidden`: User does not have Admin/HR role.
  - `404 Not Found`: Employee not found.

---

### 3.2 Reactivate Employee
Restores an inactive employee and linked user account back to active status in place.

- **Routes**:
  - `POST /api/employee/:id/reactivate`
  - `PUT /api/employee/:id/reactivate`
  - `PATCH /api/employee/:id/reactivate`
  - `PUT /api/employee/reactivate/:id`
- **Authorization**: `Admin`, `HR`, `Super Admin`
- **URL Parameters**:
  - `id` (string, required): MongoDB `_id` of the `Employee` record.
- **Request Body**: None required.
- **Success Response (200 OK)**:
  ```json
  {
    "success": true,
    "message": "Employee reactivated successfully.",
    "isDeactivated": false,
    "employeeStatus": "Active",
    "reactivatedAt": "2026-11-08T19:05:00.000Z",
    "data": {
      "_id": "651fbc1234567890abcdef12",
      "employeeId": "KT0042",
      "fullName": "Jane Doe",
      "isDeactivated": false,
      "employeeStatus": "Active",
      "status": "ACTIVE",
      "reactivatedAt": "2026-11-08T19:05:00.000Z"
    }
  }
  ```
- **Error Responses**:
  - `400 Bad Request`: Target employee is already active.
  - `401 Unauthorized`: Missing or invalid Bearer token.
  - `403 Forbidden`: User does not have Admin/HR role.
  - `404 Not Found`: Employee not found.

---

### 3.3 List Active Employees
Retrieves active employees with filtering support and active status metadata. Inactive employees are excluded from directory lists, including records with inactive, disabled, terminated, deactivated, blocked, or archived status and employees linked to inactive Users.

- **Route**: `GET /api/employee/list` (also `GET /api/employees/list`)
- **Authorization**: Bearer token; `Admin`, `HR`, or `Team Lead`. Results are limited to the authenticated company; Team Leads see only their assigned team.
- **Query Parameters**:
  - `status=active`: returns active employees.
  - `status=inactive` and `status=all` do not bypass the active-only directory filter.
  - `includeInactive=true`: retains the existing optional email field in the directory response; it does not include inactive records.
  - `page`, `limit`: Pagination parameters.
  - `companyId`, `branchId`: Optional scope filters; the requested company/branch must be within the authenticated user's access.
- The Employee Requests screen uses `GET /api/users/all?includeInactive=true` to retrieve inactive employee request records. This option requires Admin or HR authorization; default employee directory results exclude inactive employees and their linked users.
- `GET /api/users`, `GET /api/users/all`, and `GET /api/users/pending` require authentication and Admin/HR authorization. User directory queries are restricted to the caller's company/active company access; client-supplied company and branch IDs can only narrow that scope.
- User-directory responses retain the `{ success, totalUsers, users }` envelope and allowlist only directory fields: `_id`, `name`, `email`, profile-image aliases, `department`, `designation`, `uniqueID`, `employeeID`, `role`, approval/active status, company/branch identifiers and names, timestamps, and team-lead name/identifier fields. Bank/UPI details, salary, address, DOB, tokens, device/login metadata, and document fields are not returned.
- Example user-directory response:
  ```json
  {
    "success": true,
    "totalUsers": 1,
    "users": [
      {
        "_id": "651fbc1234567890abcdef12",
        "name": "Jane Doe",
        "email": "jane.doe@kevalon.com",
        "profileImage": null,
        "profilePhoto": null,
        "avatar": null,
        "department": "Engineering",
        "designation": "Developer",
        "uniqueID": "KT0042",
        "employeeID": "KT0042",
        "role": "employee",
        "isApproved": true,
        "isActive": true,
        "status": "Active",
        "companyId": "651fbc1234567890abcdef56",
        "companyName": "Kevalon",
        "branchId": null,
        "branchName": null,
        "createdAt": "2025-01-01T00:00:00.000Z",
        "updatedAt": "2025-01-01T00:00:00.000Z",
        "teamLead": null,
        "teamLeadName": null
      }
    ]
  }
  ```
- Employee self-profile remains `GET /api/users/profile` and returns `{ success, profile, employee }` for the authenticated user; its own bank details remain available there and through the authenticated bank-update routes. Do not use the general user directory to retrieve a self-profile.
- Detailed `GET /api/employee/profile/:id` and `GET /api/employee/history` require Admin/HR authorization and are limited to the caller's company/branch. Employee self-access should use `GET /api/users/profile`.
- Flutter employee dashboard and birthday data remain available through authenticated `GET /api/employee-panel/dashboard`; the response is `{ success, data: { employeeInfo, todayAttendance, statistics, upcomingBirthdays, upcomingHolidays, teamMembersOnLeave, leaveSummary, ... } }`.
- Own salary remains available through authenticated `GET /api/payroll/salary/user/:userId`; the server validates that the requested user/employee ID maps to the authenticated user and preserves the existing no-structure fallback response.
- **Response Format**:
  ```json
  {
    "success": true,
    "employees": [
      {
        "_id": "651fbc1234567890abcdef12",
        "name": "Jane Doe",
        "employeeCode": "KT0042",
        "userId": "651fbc1234567890abcdef34",
        "firstName": "Jane",
        "lastName": "Doe",
        "companyId": "651fbc1234567890abcdef56",
        "branchId": "651fbc1234567890abcdef78",
        "isTeamLead": false,
        "isDeactivated": false,
        "isActive": true,
        "employeeStatus": "Active",
        "status": "ACTIVE"
      }
    ],
    "pagination": {
      "page": 1,
      "limit": 10,
      "total": 1,
      "pages": 1
    }
  }
  ```

---

### 3.4 Legacy Delete Routes (Soft-Delete Alias)
Safely delegates to soft deactivation to prevent accidental data loss.

- **Routes**:
  - `DELETE /api/employee/:id`
  - `DELETE /api/employee/delete/:id`
  - `DELETE /api/employee/remove/:id`
- **Authorization**: `Admin`, `HR`, `Super Admin`
- **Response**: Same as `3.1 Soft Deactivate Employee`, preserving backward-compatible fields `deletedEmployeeId` and `success: true`.

---

### 3.5 Exceptional Hard Delete (Super Admin Only)
Permanently removes the employee and user document for strict compliance use cases.

- **Route**: `DELETE /api/employee/hard-delete/:id`
- **Authorization**: `Super Admin` only.
- **Request Body** (mandatory):
  ```json
  {
    "confirmHardDelete": true
  }
  ```
- **Success Response (200 OK)**:
  ```json
  {
    "success": true,
    "message": "Employee and linked user account permanently hard-deleted by Super Admin.",
    "hardDeleted": true,
    "employeeId": "651fbc1234567890abcdef12"
  }
  ```
- **Error Responses**:
  - `400 Bad Request`: Missing or false `confirmHardDelete` confirmation in body.
  - `403 Forbidden`: Caller does not possess `super admin` role.
  - `404 Not Found`: Target employee not found.

---

## 4. Model Schema Additions

### Employee Schema (`models/Employee.js`)
```javascript
{
  isDeactivated: { type: Boolean, default: false, index: true },
  deactivatedAt: { type: Date, default: null },
  deactivatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  deactivationReason: { type: String, default: '' },
  reactivatedAt: { type: Date, default: null },
  reactivatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
}
```

### User Schema (`models/User.js`)
```javascript
{
  isDeactivated: { type: Boolean, default: false, index: true },
  deactivatedAt: { type: Date, default: null },
  deactivatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  reactivatedAt: { type: Date, default: null },
  reactivatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
}
```

### EmployeeHistory Schema (`models/EmployeeHistory.js`)
- Action enum updated to include: `"deactivated"` and `"reactivated"`.

### Audit Logging (`services/auditLog.service.js`)
- Operations recorded under `AuditLog` entity `Employee`:
  - `DEACTIVATE`
  - `REACTIVATE`
  - `HARD_DELETE`
- Allowlisted fields include `employeeStatus`, `currentAction`, `isDeactivated`, `deactivatedAt`, `deactivatedBy`, `deactivationReason`, `reactivatedAt`, and `reactivatedBy`.
