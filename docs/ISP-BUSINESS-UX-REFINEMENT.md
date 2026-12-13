# Business workspace UX refinement

This change refines the existing Purchasing, Expenses, Accounting, Staff and Payroll screens. It keeps one Kingslink dashboard, the shared login/branch context, current APIs, permissions, request UUIDs and printable financial records.

## Design basis

The user's [UX process guide](https://www.theskinsfactory.com/definitive-ui-ux-design-guide#ux-design-process) informed the sequence: inspect the current task and its failure states, make the flow and information hierarchy clear, reveal detail where needed, then verify the working interface. This is a refinement of the existing light teal interface, not a new visual theme or a claim that user interviews were conducted.

The observed problems were specific:

1. Routine next-step actions competed with cancellation, rejection and archiving at the same visual weight.
2. Report screens emphasized manual posting/period closing, and common review screens exposed internal field names.
3. Optional form fields and empty payroll rule sections took the same space as required details; blank/error states offered little direction.

Baseline native-app screenshots are retained under `D:/CodexQA/isp-ux-refinement/before/`. The root agent owns the shared shell/navigation/font changes; this slice only changes the Business renderer and CSS.

## What operators see

| Area | Default task | Less frequent detail |
| --- | --- | --- |
| Purchasing | Create order; each row emphasizes Submit, Approve, Receive or Create bill according to its current state. | Cancellation is in **More actions**. Optional order notes and supplier contact details are disclosed in the form. Fully billed received stock no longer advertises another bill as its next step. |
| Expenses | Add an expense, submit it, approve it, then record reimbursement. | Rejection is in **More actions**. The company payment account is disclosed for employee claims and opens when Company is selected. |
| Accounting | Select the report/account/dates and **Print report**. | Manual journal, period close and consolidated reports are in **Accounting tools**. Journal history remains separate. |
| Cash & bank | Import a statement, choose its lines, then match existing money entries. | Unmatching and the explanation of matching are disclosed. Import/match still create no journal. |
| Staff | Add/link staff, clock shifts and review leave requests. | Archiving and rejection use **More actions**. Business leave allowances have their own named disclosure below requests. |
| Payroll | Set pay terms first, then prepare/review/approve a run and record payments. | Empty allowance/deduction groups start closed; existing nonempty rules remain open. Workforce automation and run cancellation/void controls are disclosed. Outstanding approved deduction remittances remain open and visible. |

Status captions use operator language such as **Partially received**, **Partially paid**, **Awaiting approval** and **Correction awaiting review**. Raw state values sent to the server do not change.

Review screens retain dates, references, amounts, reasons, staff identity, pay frequency and critical effect explanations. Technical request IDs/revision fields remain internal. Payroll reviews now identify the selected staff member and pay frequency alongside gross/net calculations. The two form steps are **Enter details** and **Review and confirm**; the generic final button says **Confirm**, including for actions that do not post a journal.

## Responsive and recovery behavior

- The existing full-width desktop work area and internal table scrolling are retained. Empty tables do not reserve a tall scrolling record region.
- On phones, tables with three or more columns use compact two-column cards: record identity and actions span the full width, while amounts/status fields are paired. All data remains present.
- Text inherits the shared font. Labels remain at least 14px, fields 16px and mobile controls 44px. Table-header text was darkened after an independent contrast check found the prior header/background combination just below 4.5:1.
- Named disclosures use native keyboard-accessible `details/summary` elements. Opening one does not navigate or submit anything.
- Form validation opens every enclosing disclosure containing the invalid control, focuses it and then uses native validation. Required confirmation checkboxes remain visible.
- Loading states identify the current task. Initial read failures offer an in-workspace **Try again** action; empty lists explain how to begin or adjust filters.
- No new posting action is triggered by a read, navigation, disclosure, search or print preview.

## Preserved behavior

No backend, financial calculations, request builders, record revisions or route IDs were changed. Existing `data-biz` action identifiers remain intact. The branch/auth/navigation guard, role-specific payroll privacy, exact serialized request retry, immutable approved payroll and print documents retain their existing behavior.

The Business `onNavigate` callback remains unchanged so the shell can show the current task title. Body-attached dialogs inherit the shared body font; the root agent owns that global font stack.

## Verification

All records and identities used in tests are fictional. The Ubuntu production server remained off and was not contacted.

| Gate | Evidence |
| --- | --- |
| Focused responsive task/disclosure checks | `test/isp-business-ux.browser.cjs` passed at 320, 390, 768 and 1600px. Checks one primary header task, row next steps, named advanced tools, human review, hidden invalid-field focus, visible existing payroll rules, empty/error recovery, 44px phone targets and no horizontal overflow. |
| Full existing Business financial GUI flow | `test/isp-business.browser.cjs` passed at 320, 390, 768, 1366, 1600 and 2560px, plus 390×720. Purchasing, supplier bills/payment, expenses, staff/leave, payroll approval/partial payment/remittance/void, exact UUID retry, print output and privacy guards remain covered. Final mobile 320/390 runs also passed after card pairing. |
| Actual private app HTTP rendering | `test/isp-business-ux-live.browser.cjs` passed at 390 and 1600px against the marked disposable loopback app/PostgreSQL fixture. It rendered all four main Business tasks and a payroll review, allowed only GET/HEAD requests and performed zero mutations. |
| Native financial end-to-end integration | The root agent owns the actual HTTP/PostgreSQL Business/payroll/core journey scripts and their final release run. Their action/input helpers open named ancestor disclosures before interaction. |
| Independent inspection | A separate reviewer inspected actual Purchasing at 390px and reported the table-header contrast issue; the owned CSS correction is included. The root agent coordinates final accessibility/release verification. |

The existing mock test now exports its fixture for the dedicated UX checks. Its action/fill helpers open ancestor disclosures and the new mobile shell menu when needed; assertions still use unchanged action IDs and exact request payloads.

Screenshots are retained on D: under `business-focused`, `business-full`, `business-full-mobile-final`, `business-full-720` and `business-native` within `D:/CodexQA/isp-ux-refinement/`. Native Purchasing 390, Accounting 1600 and Payroll review 390 were visually inspected after the final source changes.

Run the GET-only native rehearsal with marked fixture metadata on stdin:

```powershell
Get-Content -Raw <private-fixture-connection.json> |
  node test/isp-business-ux-live.browser.cjs
```

It refuses production origins and unmarked identities, accepts only loopback ports 13089/3089, and aborts every non-GET/HEAD browser request. It never prints the fixture token.
