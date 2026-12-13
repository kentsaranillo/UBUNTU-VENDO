# Payroll in the ISP dashboard

Open **Business → Staff → Payroll**. Payroll uses the existing company login, branch, staff directory, company accounts and PostgreSQL database. Its workflow is **Pay terms → Prepare run → Review → Approve → Record payment → Print payslip**.

## Set salary once

Choose a staff member, payroll frequency and salary **per pay period**. For example, a twice-monthly salary of PHP 10,000 means PHP 10,000 for each prepared pay period. The system does not silently divide a monthly amount or infer attendance-based proration.

Add named fixed allowances and named deductions. Deductions can be fixed PHP amounts or a percentage of gross pay, with rounding to the nearest centavo, half up. Gross is salary plus allowances; net is gross less deductions. Deductions cannot exceed gross. Review the rules before enabling the pay terms.

The company must provide the correct salary, deductions and payroll policy. This release does not infer Philippine statutory contribution schedules or withholding tax tables. Attendance and leave remain supporting records; they do not automatically reduce salary. A pay-terms change applies to newly prepared draft runs, while existing runs retain their snapshots.

## Prepare and approve a run

1. Select frequency, start/end dates, planned payment date and eligible staff with enabled matching pay terms.
2. Prepare the draft and review each employee's salary, allowances, deductions and net amount. Adjust draft lines with a reason when necessary.
3. Submit for review. Reopen a submitted run to correct it before approval.
4. Approve the completed pay period. The approval posts on the current open accounting date; a planned future payment date does not create a future journal.

Active runs cannot pay the same staff member for overlapping periods, including concurrent requests. Salary values, employee identity and login ownership are frozen at approval. Changing a profile, staff name or linked login later does not rewrite approved payslips or give a new login access to another employee's history.

An administrator cannot approve a run containing their own linked payslip. An owner exception requires an explicit override and recorded reason. Draft or submitted runs can be cancelled. An approved run can only be voided while completely unpaid and without any deduction remittance, using a reason and an opposite accounting entry in an open period. Voiding preserves the original evidence and permits a replacement run for that period. Paid or remitted runs cannot be voided through this action.

## Record payments and deduction remittance

Record each employee's confirmed payment against an enabled company cash or bank account. Partial payments keep the remaining balance visible. Payment dates must be within an open period, on or after approval, and cannot be in the future. The same reference or request cannot pay twice, and an amount cannot exceed the remaining payable.

Record confirmed deduction remittances separately from employee net pay. Withheld deductions remain a liability until remitted; remitting them does not change an employee's net salary or mark their net pay as paid. Partial remittances retain a separate remaining balance.

These actions record bookkeeping confirmations. They do not transfer funds, send payroll email, file tax returns or submit contributions to an outside agency.

## Accounting

| Event | Debit | Credit |
|---|---|---|
| Approve payroll | Payroll expense, gross salary | Payroll payable, net pay; deductions payable, withheld amount |
| Record employee payment | Payroll payable | Selected company cash/bank account |
| Record deduction remittance | Payroll deductions payable | Selected company cash/bank account |
| Void unpaid payroll | Exact opposite of approval | Exact opposite of approval |

Only approval creates salary expense. Later payments settle liabilities, so partial payments never count salary expense twice. The entries use the existing immutable balanced journal and appear in the general ledger, trial balance, income statement, balance sheet and cash reconciliation. Payroll control accounts cannot be bypassed with ordinary manual journals. Closed accounting periods apply to approval, payments, remittances and voids.

## Payslips and access

Managers can print the payroll register and individual approved payslips. A technician sees only their own approved payslip snapshots, paid-to-date amount and remaining net balance. The API applies the same restrictions as the interface. Salary profiles, payroll registers, colleagues' payslips and bank account lists are not exposed to technician logins.

Payslips identify the branch, employee, pay period, salary, named allowances, itemized deductions, gross, net, payments and remaining balance. Printing uses the dashboard's existing print preview and browser print dialog.

All mutations use stable request UUIDs, optimistic revisions, branch permissions and the central-controller write guard. Approval, payment, remittance and void evidence is retained. There is no payroll worker on the coin-credit request path.

The accrual design follows the documented [Frappe HR payroll entry flow](https://docs.frappe.io/hr/payroll-entry.html): payroll expense and deduction liabilities are recognized on approval, with bank settlement recorded separately.
