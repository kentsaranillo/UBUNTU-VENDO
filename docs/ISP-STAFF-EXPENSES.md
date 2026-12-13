# Staff operations and expenses

Staff, attendance, leave, work assignments and expense claims use the existing ISP dashboard, selected branch, PostgreSQL database and login. A staff member may link one existing eligible owner, administrator or technician login per branch. The same login can represent staff in multiple assigned branches. Creating staff never creates another authentication account.

Owners and administrators manage branch staff. Technicians read their own linked staff record, shifts, leave and claims; they cannot enumerate colleagues or their amounts. [Payroll](ISP-PAYROLL.md) provides salary per pay period, reviewed deductions, accounting accruals, payments and printable payslips under Staff. Statutory contribution schedules and tax computation are not inferred. Payment recording does not transfer funds or send messages.

All writes require a request UUID and the central server role. Retries with the same actor, action and exact payload return the recorded result. Reusing that UUID with changed details conflicts. Existing rows require their optimistic revision. A managed edge retains scoped reads and refuses writes. Existing CSRF checks apply to these admin ISP routes.

## Staff and assignments

`GET /api/admin/isp/erp-staff?branch=<UUID>` returns bounded `staff`, eligible existing `users`/`logins` for administrator dropdowns, `permissions.manage`, and `payroll.state`. Staff fields include `id`, `user_id`, `username`, `staff_code`, `full_name`, `department`, `position`, `active`, `archived_at`, and `revision`.

`POST erp-staff-save` accepts `{request_id,id?,expected_revision?,staff_code,full_name,user_id:null|integer,department,position,active,archive?:boolean}`. Codes and linked logins are unique within a branch. A login must already be active and eligible for that branch. Close an open shift before deactivation, archival or changing its linked login.

## Clock and corrected timesheets

`GET erp-attendance?staff=<UUID>&from=YYYY-MM-DD&to=YYYY-MM-DD` returns `attendance`, `assignments`, the date `range`, and `permissions:{clock,correct,review}`. The default is the last 31 days; the maximum is 93 days, 200 shifts and 100 open/in-progress assignments. Date filtering uses Asia/Manila. Assignments are a read-only view of existing work orders matched to the staff login; this module does not create a second dispatch system.

`POST erp-attendance-action` accepts:

| Action | Additional fields | Result |
|---|---|---|
| `clock_in` | `staff_id` | Server timestamps one open shift. |
| `clock_out` | `id,expected_revision` | Server closes the existing open shift. |
| `correct` | `id,expected_revision,started_at,ended_at,reason` | Proposes timezone-qualified bounds on an unapproved closed shift. |
| `approve` / `reject` | `id,expected_revision,reason?` | Administrator reviews the proposed correction; rejection needs a reason. |

Every action also needs `request_id`. Corrections must be within 90 days, last no more than 24 hours, and avoid every other recorded, corrected or open shift. Review repeats the overlap check under the staff lock. Original clock timestamps are retained. Approved corrections and raw clock evidence cannot be edited or deleted; immutable events retain proposals and review decisions. This is attendance evidence, not a claim that work or a customer installation was physically verified.

## Leave allowances and requests

`GET erp-leave?staff=<UUID>&year=YYYY` returns `allocations`, `requests`, `kinds:['annual','sick','other']`, and `permissions:{manage,request}`. Allowances and usage are in explicit integer minutes; the company defines its own leave policy. There is no implied statutory entitlement or work-day conversion.

`POST erp-leave-action` uses these bodies, all with `request_id`:

- `allocate`: `{staff_id,year,kind,minutes,expected_revision,reason?}`. New allocations use revision zero. Only administrators allocate; an allowance cannot fall below pending plus approved usage.
- `request`: `{staff_id,kind,start_date,end_date,minutes,reason}`. Requests stay within one calendar year and 31 days. Any overlapping pending/approved date range conflicts, across leave kinds.
- `approve`, `reject`, `cancel`: `{id,expected_revision,reason?}`. Administrators review. Rejection and cancellation need reasons. A technician can cancel only their own pending request; approved leave cancellation requires an administrator.

Pending and approved requests reserve allowance. Rejection/cancellation releases it. Staff-level locking serializes concurrent requests, edits and reviews so two requests cannot both consume the final allowance.

## Expenses and reimbursements

`GET erp-expenses?branch=<UUID>&id=<optional expense UUID>` returns scoped `expenses`, active eligible `staff`, `payments`, and `permissions:{manage,approve,pay,create}`. Lists contain at most 200 expenses and 500 reimbursement records. An expense includes `reimbursed_centavos` and `remaining_centavos`. Amounts are integer centavos.

`POST erp-expense-save` accepts `{request_id,id?,expected_revision?,staff_id,kind,category,description,amount_centavos,expense_date,payment_account,reference}`. `kind` is `reimbursable` or `company_paid`; `payment_account` is an enabled asset account marked as cash/bank in the shared company chart; `cash_clearing` and `bank` remain defaults. Owners/admins receive `payment_accounts:[{code,name}]` for dropdowns, with no balances in this DTO. Custom company bank accounts work for both company-paid costs and employee reimbursements; unconfigured, disabled and noncash accounts are refused. Technicians receive no company account directory and may use the default account for their own claim. Technicians can draft their own reimbursable claims. Company-paid records require an administrator. Drafts and rejected claims can be edited; an edit returns the claim to draft. Receipt references are unique within the branch, ignoring case.

`POST erp-expense-action` accepts `{request_id,id,expected_revision,action:'submit'|'approve'|'reject',reason?,owner_override?}`. The flow is **draft → submitted → approved/rejected**. Submitted evidence must be rejected before editing. A reviewer cannot approve a claim they submitted or one belonging to their linked staff record. A sole owner can explicitly set `owner_override:true` with a nonblank reason; that exception is included in posted evidence and audit events. Administrators cannot override this rule.

Approval creates one immutable balanced journal dated today, retaining the original incurred `expense_date` separately:

| Kind | Debit | Credit |
|---|---|---|
| Employee reimbursement | `operating_expense` | `employee_payable` |
| Company paid | `operating_expense` | selected `cash_clearing` / `bank` |

`POST erp-expense-payment` accepts `{request_id,id,expected_revision,amount_centavos,date,account,reference}`. This records an actual reimbursement already made outside the platform. It does not send money. Only approved reimbursable claims qualify. Each record debits `employee_payable` and credits the selected enabled company clearing/bank account. Payments are partial or final, cumulative amounts cannot exceed the approved claim, references are unique per branch ignoring case, and retries cannot post twice.

Approval and reimbursement posting use the shared accounting-period lock. Closed/future posting dates fail atomically. Approved claim fields, posting evidence, reimbursement records and financial journals are immutable. A correction to a posted operational expense needs a separately designed correction workflow; generic ledger changes must not silently rewrite its claim or reimbursement balance.

## Verification

Run `node --test test/isp-erp-staff.test.js test/isp-erp-expenses.test.js`. Pure cases cover dates, bounds and centavo math. With `TEST_DATABASE_URL`, random PostgreSQL schemas verify branch/self scopes, existing-login reuse, concurrency, attendance evidence, overlapping/overdrawn leave, explicit owner approval exceptions, balanced expense/reimbursement journals, duplicate references, custom/disabled/noncash company account checks, immutable posting evidence, accounting-period rollback and managed-edge refusals. These tests use database fixtures and do not make payments or contact equipment.
