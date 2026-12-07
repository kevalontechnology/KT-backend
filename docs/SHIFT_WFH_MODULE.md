# Shift Management and WFH Module

## Environment

No new required environment variable is added.

Existing configuration remains in `.env`:

```env
MONGODB_URI=mongodb://...
JWT_SECRET=...
ALLOWED_ORIGINS=http://localhost:3000,http://localhost:5173
RUN_STARTUP_MAINTENANCE=true
```

`RUN_STARTUP_MAINTENANCE=true` enables the attendance and Shift/WFH schedulers on the maintenance instance.

## Migration

1. Deploy the updated backend.
2. Mongoose creates the new collections and indexes on first use.
3. No existing Employee, Attendance, Leave, Payroll, Comp-Off, or holiday records are modified.
4. Existing Attendance records receive Shift/WFH fields only when check-in or scheduled attendance finalization processes them.
5. Create at least one active WFH policy before employees submit WFH requests.
6. Create and assign shifts before Shift/WFH effective attendance integration is expected.

## Authentication

All routes require `Authorization: Bearer <access-token>`.

Response format:

```json
{
  "success": true,
  "message": "Operation completed successfully",
  "data": {},
  "pagination": null
}
```

Errors:

```json
{
  "success": false,
  "message": "Validation failed",
  "errors": []
}
```

## Endpoint List

| Method | URL | Roles |
|---|---|---|
| GET | `/api/shifts` | Admin, HR, TL, Employee |
| POST | `/api/shifts` | Admin, HR |
| GET | `/api/shifts/:id` | Admin, HR, TL, Employee |
| PUT | `/api/shifts/:id` | Admin, HR |
| PATCH | `/api/shifts/:id/status` | Admin, HR |
| GET | `/api/shifts/:id/history` | Admin, HR, TL, Employee |
| GET | `/api/shift-assignments` | Scope-aware |
| POST | `/api/shift-assignments` | Admin, HR |
| POST | `/api/shift-assignments/bulk` | Admin, HR |
| GET | `/api/shift-assignments/:id` | Record-access aware |
| PUT | `/api/shift-assignments/:id` | Admin, HR |
| GET | `/api/shift-assignments/employee/:employeeId` | Record-access aware |
| GET | `/api/shift-assignments/history` | Scope-aware |
| GET | `/api/shift-rotations` | Admin, HR, TL, Employee |
| POST | `/api/shift-rotations` | Admin, HR |
| PUT | `/api/shift-rotations/:id` | Admin, HR |
| POST | `/api/shift-rotations/:id/preview` | Scope-aware |
| POST | `/api/shift-rotations/:id/assign` | Admin, HR |
| GET | `/api/shift-change-requests` | Scope-aware |
| POST | `/api/shift-change-requests` | Admin, HR, TL, Employee |
| GET | `/api/shift-change-requests/:id` | Record-access aware |
| PATCH | `/api/shift-change-requests/:id/approve` | Authorized approver |
| PATCH | `/api/shift-change-requests/:id/reject` | Authorized approver |
| PATCH | `/api/shift-change-requests/:id/cancel` | Owner/Admin/HR |
| GET | `/api/wfh/requests` | Scope-aware |
| POST | `/api/wfh/requests` | Scope-aware |
| GET | `/api/wfh/requests/:id` | Record-access aware |
| PATCH | `/api/wfh/requests/:id/approve` | Authorized approver |
| PATCH | `/api/wfh/requests/:id/reject` | Authorized approver |
| PATCH | `/api/wfh/requests/:id/clarification` | Authorized approver |
| PATCH | `/api/wfh/requests/:id/withdraw` | Employee owner |
| PATCH | `/api/wfh/requests/:id/cancel` | Authorized owner/Admin/HR/TL scope |
| GET | `/api/wfh/policies` | All panels |
| POST | `/api/wfh/policies` | Admin, HR |
| GET | `/api/wfh/policies/:id` | All panels |
| PUT | `/api/wfh/policies/:id` | Admin, HR |
| PATCH | `/api/wfh/policies/:id/status` | Admin, HR |
| GET | `/api/shift-wfh/dashboard` | Scope-aware |
| GET | `/api/shift-wfh/exceptions` | Scope-aware |
| PATCH | `/api/shift-wfh/exceptions/:id/resolve` | Authorized resolver |
| GET | `/api/shift-wfh/reports` | Scope-aware |
| GET | `/api/shift-wfh/audit-logs` | Admin, HR, TL team scope |

## Request Examples

Create shift:

```json
{
  "name": "Night Shift",
  "code": "NIGHT-1",
  "shiftType": "night",
  "startTime": "22:00",
  "endTime": "06:00",
  "crossesMidnight": true,
  "breakDuration": 60,
  "workingHours": 8,
  "minimumWorkingHours": 4,
  "gracePeriod": 15,
  "weeklyOffs": ["Sunday"],
  "timezone": "Asia/Kolkata",
  "effectiveFrom": "2026-12-10T00:00:00.000Z"
}
```

Bulk shift assignment:

```json
{
  "employeeIds": ["64f000000000000000000001"],
  "shiftId": "64f000000000000000000002",
  "assignmentType": "bulk",
  "effectiveFrom": "2026-12-10T00:00:00.000Z",
  "effectiveTo": null,
  "assignmentReason": "Department shift allocation",
  "confirmed": true
}
```

WFH policy:

```json
{
  "policyName": "Standard WFH",
  "eligibleEmployees": [],
  "eligibleDepartments": [],
  "eligibleDesignations": [],
  "maximumWFHDays": 10,
  "allowedDurations": ["full-day", "first-half", "second-half"],
  "attachmentRequired": false,
  "approvalHierarchy": [
    { "stage": 1, "role": "team_lead" },
    { "stage": 2, "role": "hr" }
  ],
  "weeklyOffRules": {},
  "holidayRules": { "preventOnHoliday": true },
  "leaveConflictPolicy": "prevent",
  "effectiveFrom": "2026-12-10T00:00:00.000Z"
}
```

Submit WFH:

```json
{
  "startDate": "2026-12-10",
  "endDate": "2026-12-10",
  "duration": "full-day",
  "reason": "Dependency setup and project work",
  "attachments": [],
  "workLocation": "Home"
}
```

Approve WFH:

```json
{
  "reason": "Approved for project coverage"
}
```

Reject or cancel:

```json
{
  "rejectionReason": "Coverage requirement is not met"
}
```

```json
{
  "reason": "Work location is no longer required"
}
```

## Four-Panel Permission Matrix

| Capability | Admin | HR | TL | Employee |
|---|---|---|---|---|
| Create/edit shifts | Yes | Allowed | No | No |
| Assign shifts | Yes | Allowed | No | No |
| View all schedules | Yes | Authorized scope | Own team only | Own only |
| Approve shift change | Yes | Allowed | Assigned team stage | No |
| Create WFH policy | Yes | Allowed | No | No |
| Approve WFH | Final/configured stage | Configured stage | Assigned team stage | No |
| Cancel approved WFH | Yes, reason required | If permitted | Team scope | Own request only if policy permits |
| View audit | Yes | Authorized | Team scope | Own request only |
| Resolve exceptions | Authorized | Authorized | Team scope | No |

## Database Models and Indexes

- `Shift`: code/status/effectiveFrom indexes
- `ShiftAssignment`: employee/effective date/status and shift/status indexes
- `ShiftRotation`: status/effective date indexes
- `ShiftChangeRequest`: employee/status/effective date indexes
- `WFHPolicy`: status/effective date indexes
- `WFHRequest`: employee/date/status and status/date indexes
- `ShiftWfhException`: employee/type/date/status indexes
- `ShiftWfhAuditLog`: entity ID/time and entity type/time indexes

Attendance fields remain backward-compatible:

- `workDate`
- `shiftId`
- `wfhRequestId`
- `workLocation`

## Attendance Integration

- Check-in resolves the effective shift and approved WFH for the work date.
- Existing check-in/check-out and status calculation APIs remain unchanged.
- Overnight check-out continues to locate the active punch record.
- Approved WFH never automatically changes attendance to Present.
- Scheduled finalization links approved WFH, creates a WFH-no-check-in exception, and leaves the attendance status absent.
- WFH cancellation does not delete historical attendance; existing attendance remains preserved and audited.
- Shift updates preserve historical assignments and shift records through versioning/effective dates.

## Scheduler Behavior

- Shift/WFH scheduler runs once on startup and every minute.
- Temporary assignments are changed to `expired` only after `effectiveTo`.
- Expiry notifications and `EXPIRED_ASSIGNMENT` exceptions are deduplicated.
- Pending WFH requests receive deduplicated approval reminders after 24 hours.
- Scheduler and approval operations use existing Notification model and audit logs.

## Frontend Integration

Use an API base URL from frontend environment configuration, for example:

```env
VITE_API_BASE_URL=http://localhost:5000/api
# or
NEXT_PUBLIC_API_BASE_URL=http://localhost:5000/api
```

Send the access token on every protected request:

```javascript
fetch(`${API_BASE_URL}/wfh/requests`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: `Bearer ${accessToken}`,
  },
  body: JSON.stringify({
    startDate: "2026-12-10",
    endDate: "2026-12-10",
    duration: "full-day",
    reason: "Project work",
  }),
});
```

Treat `success`, `message`, `data`, `pagination`, and `errors` as standard response fields. Do not send `employeeId` for employee self-service requests; the backend derives ownership from the JWT.
