# Workforce: reviewed evidence and optional payroll automation

The existing staff directory, attendance, work orders, payroll, company accounts and login remain the source records. Workforce adds a compact workspace with **Clock & shifts**, **Employee terms**, **Preview**, **Employer costs**, and owner-only **Company policy**. It does not create another login or send payments, returns, contributions or messages to outside services.

## Operator flow

1. An owner reviews one dated company policy: explicit regular workdays, shift/break minutes, calendar coverage, monthly hourly divisor, extra-pay multipliers, completed-job incentives and optional statutory components. A disabled policy can be saved while it is being reviewed.
2. An administrator gives each employee a stable company employee reference and reviews effective employee terms. Reuse the same reference only when branch staff records represent the same physical person. No identity is inferred from a name, username or login. Salary is the amount for **one selected pay period**. Monthly contribution bases are separate explicit inputs.
3. Enable **Use reviewed Workforce policy and employee terms** in that employee's existing Payroll → Pay terms profile. Existing profiles remain manual. Fixed allowances and company deductions remain the existing explicit profile rules.
4. Staff may clock in/out with optional browser location. Administrators approve recorded shifts or proposed corrections. Only approved, dated shifts can generate automated extra pay.
5. Preview the proposed period. Resolve every blocked source; the preview neither creates payroll nor approves money.
6. Prepare the normal payroll, review each immutable source snapshot, submit and approve it through the existing workflow. Approval revalidates the sources, policy, identity, monthly charges and YTD evidence before one accounting journal is posted.
7. Record externally made employee payments, employee deduction remittances and employer contribution remittances separately. These records do not initiate a transfer.

The company is shared across branches. Employee directory, attendance, payroll and cash settlement remain scoped to the selected branch. Only an owner can change shared company policies. Administrators can review branch employee terms and payroll. Technicians receive their clock view, without company policies, pay profiles, salary registers or tax inputs.

## Salary and earning evidence

Effective employee versions store `frequency` and `period_salary_centavos`. A first-half run selects the version effective at its period start; a later second-half version does not rewrite the first snapshot. A policy or employee version changing *inside* a selected period blocks automation; choose a supported cutoff or use a reviewed manual calculation. There is no hidden monthly division or automatic attendance salary reduction.

Extra pay uses an explicitly reviewed monthly basic salary, hourly divisor, extra-pay percentage, approved shift duration and work/rest/holiday classification. Break minutes are deducted once. Ordinary workday extra minutes exceed the configured regular shift; rest-day/holiday minutes use the explicitly configured extra-pay rate. These are company-reviewed **additional earnings**, not a legal determination that a specific rate or classification applies to a worker. Cross-day shifts, unresolved recorded employee identity, missing calendar coverage and excessive source counts require manual review. The engine does not invent missing hours.

A job incentive requires a completed work order with an immutable `in_progress → completed` event, matching frozen completion assignee, kind and title, within the selected effective period. Older events without that evidence are blocked. A work-order UUID or attendance UUID can be reserved/approved only once across all branches and employees. Reopening/recompleting or reassigning a paid work order cannot earn another automatic incentive. Draft cancellation releases only its reservations. Approved sources are released only by a permitted unpaid payroll void.

## Philippine dated schedule

The shipped normalized schedule is `ph-private-2025-v1`, reviewed from the official material below on **13 December 2026**, with software-reviewed coverage **1 January 2025 through 31 December 2026**. The end date is the application's review boundary, not a statement that legislation expires. Dates outside that range block statutory automation until a current schedule is reviewed. Each policy/payroll snapshot stores source URLs, review dates, schedule parameters and the SHA-256 of the normalized schedule, including its withholding tables. The digest identifies the calculator data; it is not a hash or signature of an issuer's PDF.

This release supports an explicitly reviewed standard private employed resident citizen. Minimum wage earners, special exemptions, unsupported residency/employment classes, negative contribution corrections and employee tax refunds require a separately reviewed manual/correction workflow. It does not certify legal compliance. The employer must review worker classification, applicable compensation bases, tax exemptions, calendar/rates and current official guidance before enabling it.

- **SSS** — [Circular 2024-006, business employers and employees](https://www.sss.gov.ph/wp-content/uploads/2024/12/CI-2024-006-Publication.pdf), linked from the [official contribution table](https://www.sss.gov.ph/sss-contribution-table/). Effective January 2025, the calculator uses the published salary credit bands, employee/employer shares, Employees' Compensation amount and mandatory provident excess-credit breakdown. The monthly SSS compensation basis is an explicit employee input.
- **PhilHealth** — [Advisory 2025-0002](https://www.philhealth.gov.ph/advisories/2025/PA2025-0002.pdf). The calculator uses 5% with the published monthly basic-salary floor/ceiling. Fixed monthly basic salary must be reviewed separately from overtime, commissions and allowances. The employee and employer halves reconcile exactly to the rounded premium.
- **Pag-IBIG** — [HDMF Circular 460 publication index](https://www.pagibigfund.gov.ph/about_publication_circulars_memberservices.html). The original index was browser challenged during research; the [official DBM republication containing Circular 460's contribution table](https://www.dbm.gov.ph/wp-content/uploads/Bids/Supplement/Supplement2024/RO8/Supplemental_Bid-Bulletin_Addemdum-No-2024-01.pdf) and [DBM Circular Letter 2024-2](https://www.dbm.gov.ph/wp-content/uploads/Issuances/2024/Circular-Letter/CIRCULAR-LETTER-NO-2024-2-DATED-FEBRUARY-01-2024.pdf) provide the rate bands and increased maximum fund salary effective February 2024.
- **BIR** — [RR 11-2018 Annex E, tables effective 2023 onward](https://bir-cdn.bir.gov.ph/local/pdf/Annex%20E%20RR%2011-2018.pdf), and [RR 11-2018 section 2.79(B)(5)(b), annualization](https://bir-cdn.bir.gov.ph/local/pdf/RR%20No.%2011-2018.pdf). Ordinary supported periods use the published per-frequency table. The December 31 closing period uses actual reviewed current/prior-employer YTD taxable income and tax withheld for the annual true-up. It does not project a fictional annual salary.

### Allocation and tax completeness

Monthly SSS, PhilHealth and Pag-IBIG use the reviewed **month-end true-up** policy: the first half charges zero, and the closing calendar period charges the remaining monthly target. Prior approved amounts are counted by stable company employee reference across branches. Sorted global company-employee locks serialize prepare/approval/void across months and branches; employee/month locks and closing reservations also serialize conflicting drafts. A prior-period void cannot race a later approval into using stale YTD history. Changing a monthly target below already charged amounts blocks a negative correction rather than silently applying a refund. Weekly statutory allocation is not implemented; weekly profiles can remain manual or use reviewed earning automation with statutory components disabled.

BIR needs explicit taxable salary/allowance inputs, reviewed YTD opening taxable income and withholding, opening-through date, tax year and an evidence reference. The opening date plus subsequent approved periods must cover every day through the day before the next payroll. Gaps, duplicate/out-of-order approved history, missing evidence, unsupported classes or a negative annual refund block automatic tax calculation. Approved earning automation is included in taxable earnings for the supported class; the operator must confirm this classification. Do not use this engine for a different exemption treatment.

All money is integer PHP centavos. Rate calculations use integer arithmetic and round half up to the nearest centavo. Amounts are bounded by the existing payroll limits. Total deductions cannot exceed gross pay. Zero net pay remains supported by the existing payroll workflow; zero-valued journal lines are omitted.

## Accounting and reversals

Approval posts the existing employee salary journal once:

- Dr `payroll_expense`: gross employee earnings.
- Cr `payroll_payable`: net employee pay.
- Cr `payroll_deductions_payable`: employee deductions.

When employer statutory costs are present, the same approval journal also posts Dr `payrollemployer_expense` and Cr `payrollemployer_payable`. Employer contributions are **not** employee deductions. Recording an employer remittance posts Dr `payrollemployer_payable`, Cr the selected enabled company cash/bank asset. Partial remittances cannot exceed the remaining employer liability. References are checked against employee payroll payments and deduction remittances as well as employer remittances.

The existing confirmed/reasoned unpaid payroll void posts an exact counter-entry including employer cost lines. Any employee payment, employee deduction remittance, employer remittance, matched approval cash line or later approved dependent employee payroll blocks that void. Closed/future dates do not bypass ledger restrictions. Paid or remitted corrections require a separate reviewed accounting workflow; they are not performed by editing frozen payroll evidence.

## Location evidence and privacy

Browser location is optional and requested only after the employee checks the consent box and clicks a clock action. HTTP origins normally lack a secure context; the screen states that HTTPS is needed for browser GPS and records `insecure_context` without making a GPS request. Denial, timeout and missing geolocation are recorded with their actual status and no coordinates. Clock actions can still record server time without GPS.

Coordinates, accuracy, client timestamp, server receipt time and consent/context claims are stored as **browser-reported, not verified**. A client clock differing by more than five minutes is flagged. A submitted secure-context flag or accurate coordinate cannot prove physical attendance; location can be spoofed. The server rejects coordinates paired with unavailable/denied statuses, invalid bounds, missing consent or an insecure-context claim. It does not infer a location from the IP address.

Clock records freeze the employee login identity at capture. A newly linked login cannot inherit another person's captured GPS evidence. Existing attendance and approved payroll immutability remain enforced. Managers can view branch evidence; technicians receive only their permitted current staff records. Historical approved payslips continue to use their frozen recipient identity.

## API and integration

Initialize `isp-workforce.initialize(db)` **after** staff and payroll initialization. Repeated/concurrent initialization is serialized and does not require `admin_users` to exist. Route `isp-workforce.handle` through the existing authenticated ISP branch router before unknown-route handling. All routes use `Cache-Control: no-store`.

| Route | Method | Purpose |
| --- | --- | --- |
| `workforce?branch=UUID` | GET | Role-filtered location capabilities; managers also receive company policy versions, branch employee terms, source catalog, employer balances and enabled payment account metadata |
| `workforce-policy-save?branch=UUID` | POST | Owner review of a new immutable shared company policy; `request_id`, `expected_revision` and `reviewed:true` required |
| `workforce-enrollment-save?branch=UUID` | POST | Manager review of effective staff terms and explicit company employee identity; revision and reviewed classification required |
| `workforce-preview?branch=UUID` | POST | Read-only calculation for a frequency/period and 1–100 selected branch `staff_ids`; per-employee ready/blocked reasons |
| `workforce-employer-remittance?branch=UUID` | POST | Record an externally made employer contribution payment: `request_id,id` (run), `expected_revision,amount_centavos,date,account,reference,reason` |

Policy body contains `effective_from,enabled,reviewed,review_note,calendar,job_incentive_centavos,statutory`. Calendar fields: `workdays` (distinct ISO1–7), `regular_minutes,break_minutes,hourly_divisor_hours,overtime_basis_points,rest_day_basis_points,reviewed_through,holidays:[{date,name,basis_points}]`. Statutory selects `schedule_id`, optional `enabled` keys `sss/philhealth/pagibig/bir`, `allocation:'month_end_true_up'`, `tax_method:'period_table_year_end_true_up'`.

Enrollment body contains `staff_id,expected_revision,company_employee_ref,effective_from,frequency,period_salary_centavos,monthly_sss_compensation_centavos,monthly_basic_centavos,monthly_fund_salary_centavos,taxable_salary_centavos,taxable_allowances_centavos,tax_year,ytd_opening_as_of,ytd_opening_taxable_centavos,ytd_opening_withheld_centavos,ytd_reviewed,ytd_reference,automatic_overtime,automatic_incentives,employment_class:'private_employee',tax_residency:'resident_citizen',minimum_wage_earner:false,special_exemption:false,reviewed:true,review_note` and `request_id`.

Existing `erp-payroll-profile-save` accepts optional `automation_enabled` (omitted preserves the prior value; new profiles default false). Prepared payroll lines carry `workforce_snapshot`. Automated lines cannot be edited manually; review their source inputs and reprepare the draft, or explicitly change the profile back to manual. Detail adds `workforce` employer amounts/remittance history. Existing payroll DTO/payment state remains compatible.

Existing `erp-attendance-action` clock-in/out accepts `location:{status,consent,secure_context,latitude?,longitude?,accuracy_m?,client_at?}`. Manager approval now accepts both a raw `recorded` shift and a `correction_pending` shift. Reject remains limited to proposed corrections.

Load `public/isp-workforce.css` and `public/isp-workforce.js`, then launch `VendoWorkforce.open({api,branch,onUpdated})`. `api` accepts the existing full ISP URL and a Fetch `RequestInit`, returning parsed DTOs. The component is responsive and uses existing authenticated endpoints. It retains the same request UUID/body after an uncertain response.

## Validation

- `node --test test/isp-workforce.test.js`: contribution boundaries/caps, integer rounding, table/annual tax, refund blocks, GPS validation, configuration restrictions, and isolated native PostgreSQL lifecycle/concurrency tests when `TEST_DATABASE_URL` is set.
- `node test/isp-workforce.browser.cjs`: fictional API fixture rendering the product component in an isolated browser at 320/390/768/1366/1600 widths; tab navigation/overflow, policy review, HTTP GPS fallback, denied secure GPS, technician privacy and stable retry payloads. It requests no real location and records no real payment.
- Existing payroll/staff tests verify backward compatibility and immutable salary/attendance controls. Native fixtures use random PostgreSQL schemas and remove only those schemas in teardown.
