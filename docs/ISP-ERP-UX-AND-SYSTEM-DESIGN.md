> Legacy Vendo workspace reference. The active ISP ERP is now a separate ERPNext application. See [current ISP modules](../integrations/erpnext/MODULES.md) and [development hosting](../deploy/erpnext/README.md). Existing Vendo behavior remains independent.

# Kingslink ISP ERP: operator experience and system design

Current interface detail and local acceptance: [0.43.0 workspace refinement](ISP-UX-REFINEMENT.md). Company reports now sit under **Business → Accounting → Accounting tools**; the core service flow and backend boundaries below remain authoritative.

## Purpose and evidence boundary

Kingslink operates one company with multiple branches, shared books and one ISP workspace at `/isp`. Branch is an operational and reporting dimension, not a separate tenant, database or login. The existing VendoOS staff session and PostgreSQL APIs remain authoritative. `/erp` is a compatibility address for the same application.

This document describes the current implementation and the acceptance rules for further changes. Production remains powered off during development. Recorded operator requests, source review, isolated PostgreSQL tests and automated browser exercises are available. Representative staff interviews, moderated usability sessions, physical ONU testing and a new production qualification have **not** been completed by this work.

## Design process applied

The Skins Factory guide puts discovery, user research, task flows and information architecture before detailed interaction, wireframes, prototypes and visual design. It also includes usability iteration, reusable design rules, engineering handoff and design QA. For Kingslink, the immediate application is to map a real task, define its decisions and failure states, build the smallest complete workflow, and test that workflow before adding more screens. Automated checks validate implementation behavior; observation of representative operators is still required to validate ease of use. [The Skins Factory UX process](https://www.theskinsfactory.com/definitive-ui-ux-design-guide#ux-design-process).

The remaining sections are Kingslink's design decisions and implementation contract, rather than a reproduction of that guide.

## What established ISP and ERP products contribute

| Primary reference | Documented practice | Kingslink decision |
| --- | --- | --- |
| [Splynx recurring billing](https://wiki.splynx.com/5.2/finance/billing_engine/recurring_billing) | Recurring agreements distinguish prepaid/postpaid periods, invoice generation, payment due and blocking. | Show the sold terms, invoice balance and access eligibility separately. A payment deadline has an explicit Manila date and finite grace. |
| [Splynx tasks](https://wiki.splynx.com/scheduling/tasks) | Tasks connect customer/service, checklist, worklog, inventory and activity. | Keep the existing work order as the installation/repair handoff, linked to customer, service, technician and material custody. |
| [Sonar job booking](https://docs.sonar.expert/jobs/scheduling-how-to-creating-and-booking-a-job) | Technician schedules, job requirements and inventory assignments support dispatch. | Book an existing job with a real staff identity, explicit duration and availability; prevent overlapping assignments across branches. |
| [Sonar segmentable inventory](https://docs.sonar.expert/inventory/segmentable-inventory-how-to-usage-guide) | Cable spools split into lengths with deployment/damage tracking and purchase provenance. | Track identified drums, continuous pieces, custody, returns, installed length and waste in exact base units. |
| [UISP suspension/shaping](https://help.uisp.com/hc/en-us/articles/22590998317719-UISP-Suspension-Traffic-Shaping-and-Aggregation) | A CRM service maps to a client site and enforcement gateway; management addresses are excluded and changes propagate asynchronously. | Preserve service-to-gateway identity, management isolation and desired/applied distinctions. A saved setting is not a live traffic test. |
| [ERPNext accounting dimensions](https://docs.frappe.io/erpnext/accounting-dimensions), [stock entry](https://docs.frappe.io/erpnext/stock-entry) | One chart can be analysed by branch; stock documents expose stock/accounting effects. | Use one combined ledger and branch dimensions. Consolidated reports read existing postings, while custody and consumption remain distinct events. |
| [Frappe payroll entry](https://docs.frappe.io/hr/payroll-entry.html), [payroll bank entry](https://docs.frappe.io/hr/payroll-articles/make-bank-entry-from-payroll-entry) | Payroll calculation/accrual and actual payout are separate. | Preparing or approving payroll does not mean employees were paid. Track employee payable, payout and statutory remittance independently. |
| [GenieACS NBI API](https://docs.genieacs.com/en/stable/api-reference.html) | A task may return 202 and wait for the next Inform. | Expose queued/pending/uncertain/observed states. Operator review acknowledges uncertainty without resending the command or proving application. |
| [FreeRADIUS robust accounting configuration](https://github.com/FreeRADIUS/freeradius-server/blob/master/raddb/sites-available/robust-proxy-accounting) | Durable accounting records support delivery/replay to the accounting destination. | Preserve bound NAS identity, durable acknowledgements and duplicate/out-of-order handling. Documentation for another server version is not installed as an unreviewed configuration. |

These are workflow comparisons, not claims that Kingslink implements every feature of the referenced products.

## Navigation follows the day's work

The canonical shell is `erp/index.html` and `erp/app.js`. Native modules use the existing handlers through the same API, login, selected branch and visual workspace. Technical setup is separated from frequent operational actions.

| Destination | Operator question | Main actions |
| --- | --- | --- |
| Overview | What needs attention now? | Review next connection tasks, overdue work and cached failures; start New connection. Empty-service guidance establishes plan and gateway prerequisites. |
| Customers | What is happening with this connection? | Find the customer, inspect the service agreement, installation, bills, payments, access results and history; open a contextual next action. |
| Billing | What is owed, what was received, and what needs review? | Review subscription invoices, record a confirmed payment, inspect financial review and service eligibility. Advanced policy controls stay contextual. |
| Network | Where is the recorded network problem? | Review cached gateway health; inspect OLT/TR-069, fiber and outages with sample timestamps and capability limits. |
| Operations | What must staff do on site? | Start/complete existing work, dispatch a technician, manage support and issue/return materials. |
| Business | What did the company buy, consume, owe or pay? | Purchasing, supplier bills, cable drums, expenses, accounting, staff and payroll. Owner-only All branch reports consolidate the same ledger. |
| Reports | Do records and collection agree? | Review branch performance and reconciliation, with explicit date/scope. |
| Settings | What must be configured or reviewed first? | Company setup checklist, sold plans, branches/staff, gateway enrollment, payment settings and RADIUS. |

Primary controls use action names such as New connection, Record payment, Start, Complete, Book and Return. An icon supplements its visible label or accessible name. Dense tables may scroll inside their own region; the page itself must fit the viewport. Status uses text as well as color. Small targets, hidden final actions and duplicate module navigation are regression failures.

Company setup shows five core cards first: plans, customers/installation, gateway, monthly billing and accounting. Online payments, device integrations, materials, staff/payroll and reminders remain in an expandable Additional tools and integrations group. Expanding that group performs no API mutation; the printable checklist retains every step. A failed refresh clears the previous snapshot, and a response from another branch is rejected.

## Shared customer and service context

An operator selects a customer once, then acts on an exact service, work order, invoice or gateway. Handoffs carry immutable IDs, not text searches or the first visible row. Contextual invoice/work/support drafts prefill and pin the matching customer/service. An existing installation opens its existing job instead of creating a duplicate.

The context bar says which connection is being shown and provides a return to its customer record. Infrastructure and organization-wide records are labelled separately; branch-wide inventory/Devices navigation clears a connection filter where appropriate. A manual navigation decision supersedes an earlier asynchronous handoff.

Branch change, logout, access revocation and cross-tab session changes clear private records and close dialogs. Token, branch and navigation generations fence late responses before they can render a former customer's records or open a stale form. Losing access does not silently select another branch. The mounted module's `valid`/destroy lifecycle is part of the integration contract, not just a visual convenience.

## Complete task flows

### New connection and installation

1. Review the plan, monthly fee, protocol and speeds. Preserve the quoted revision in the sold service snapshot.
2. New connection collects contact details, plan/gateway and installation notes. Its atomic request creates a customer, planned service and installation work order once.
3. Leave the job unscheduled until dispatch is ready, or provide explicit booking evidence. Dispatcher chooses a real branch-eligible technician, a start and a visible duration.
4. An available shift is required by default. Only owner/admin can explicitly review a missing/outside-shift exception. No role overrides a blocked absence or another active job. Unknown legacy durations require review rather than an invented end time.
5. Issue equipment/cable against the job. Record actual installation checks and customer acceptance. Start precedes Complete; completing a checklist records staff evidence.
6. Review billing and network access as separate remaining tasks. A completed job alone does not prove payment, ONU authorization or working internet.

```mermaid
stateDiagram-v2
    [*] --> PlannedService: Atomic onboarding
    PlannedService --> OpenJob
    OpenJob --> InProgress: Start
    InProgress --> Completed: Required evidence and resolution
    OpenJob --> Cancelled: Reason
    InProgress --> Cancelled: Reason
    InProgress --> OpenJob: Requeue with reason
    Completed --> OpenJob: Reopen with reason
    Cancelled --> OpenJob: Reopen with reason
```

### Invoice, payment and access

Configure the saved service's billing agreement explicitly. Prepaid service needs an eligible paid term; postpaid service may be eligible within its agreed due/grace boundary. The oldest unsettled subscription debt caps postpaid access. A partial or uncertain payment does not become a full settlement. Equipment debt must not be silently substituted for subscription non-payment.

Record a payment against the exact invoice and reference, or wait for a verified provider outcome. Duplicate delivery/retry produces one financial source. Mismatched balances and unattributed funds remain in review. Manual holds, closure and customer archival take precedence over a receipt.

```mermaid
flowchart LR
    A[Sold service terms] --> B[Invoice and due date]
    B --> C{Confirmed payment or eligible postpaid term?}
    C -->|No| D[Unpaid / review / finite grace]
    C -->|Yes, no hold| E[Commercial entitlement]
    E --> F[Current desired access revision]
    F --> G{Matching gateway acknowledgment?}
    G -->|Pending or failed| H[Show pending / failed]
    G -->|Yes, fresh report| I[Configuration applied]
    I --> J[Independent session and packet-path qualification]
```

Keep five evidence layers distinct: commercial entitlement; desired configuration; exact applied configuration; observed subscriber session; independently verified packet path. A gateway ACK, DHCP lease, RADIUS accept or reachable ONU is insufficient to certify the last layer. See [payment and access qualification](ISP-PAYMENT-ACCESS-QUALIFICATION.md).

### Purchase, drum custody and installed cable

Create/approve a purchase, receive identified drums and preserve the purchase unit separately from stock length. A cable SKU uses integer millimetres internally and metres for display. Never reinterpret existing bulk inventory as a drum automatically.

```mermaid
flowchart LR
    A[Purchase / reviewed opening] --> B[Identified drum and warehouse piece]
    B --> C[Issue continuous length to job custody]
    C --> D[Installed consumption]
    C --> E[Return exact remnant]
    E --> B
    C --> F[Explicit waste]
    B --> F
    D --> G[Inventory credit / materials expense]
    F --> G
```

Issue and return change custody, not expense. Consumption/waste reduce physical stock and value once. The received length equals warehouse plus custody plus installed plus waste. Remaining pieces cannot be combined into an imaginary continuous length. Source drum, piece, job and original custodian remain traceable even after reassignment. Final consumption retains the last rounding cent. See [fiber drums](ISP-FIBER-DRUMS.md).

### Staff and payroll

Review employee identity, salary basis, eligible calendar and dated company rules. Prepare a draft, review its lines, submit and approve accrual; then separately record payout and applicable remittances. A calculation or accrual is not a bank transfer. Avoid duplicated pay periods or incentives for one person working across branches. Unsupported classifications require an explicit alternative rather than guessed statutory formulas.

## System invariants behind the interface

| Area | Required invariant |
| --- | --- |
| Identity and authority | One existing session; module/role/branch/object checks on the server. Hidden buttons grant no authority. Owner-only company reports do not expand admin access. Technicians see only permitted branch records and their allowed custody/expense/payslip data. |
| Reliable writes | Stable request ID and exact payload for replayable creates/financial events; optimistic revisions for edits. A stale conflict requires reload, never silent overwrite. Unknown outcomes freeze the request for deliberate retry/review. |
| Accounting | Integer centavos; balanced immutable source postings; one combined `isp_erp_ledger`; no second ERP ledger or duplicated legacy/tax sale. Closed-period fences apply to original postings and open-date reversals. |
| Company reporting | Shared chart with explicit included branches; account balances net correctly across branches. Consolidation is read-only and does not close periods or manufacture inter-company eliminations. |
| Stock | Immutable movement evidence and deferred quantity/value reconciliation. Job custody and cost recognition remain distinct. Generic inventory paths cannot bypass drum tracking. |
| Dispatch | Database guards and ordered global staff locks cover every writer, including legacy/onboarding routes. Booking overlap and blocked absence cannot be bypassed by an exception. History and job identity survive rescheduling. |
| Network | Changes are serialized by the existing coordinator. Telemetry is cached independently of GET navigation. Stale/unknown samples do not become healthy. Customer authorization and management isolation remain separate policies. |
| Branch independence | Local gateway service uses bounded previously authorized state during central loss. Outboxes replay accounting/receipts safely; stale commands cannot replace a newer entitlement. No unlimited credit is invented offline. |
| Device operations | Exact identity/firmware, units, invalid values and observation freshness gate readings. Catalogue registration is not a driver. Writes require a separately qualified adapter; provider uncertainty is visible. |
| Secrets and recovery | Credentials are write-only/encrypted where required and absent from public DTOs. PostgreSQL business recovery and separate ACS Mongo/config/key recovery both need isolated rehearsal with dispatch suppressed. |

## Implementation and evidence map

All route names below are under `/api/admin/isp/`, with the existing branch/auth checks. These are implementation entry points, not permission bypasses.

| Workflow | Current implementation / routes | Checked-in acceptance evidence |
| --- | --- | --- |
| Shell, session, customer handoffs | `erp/app.js`; reusable `public/isp-platform.js`; existing `/api/admin/me`; `customer-detail`, `operations`, `onboard`, `service-from-plan` | `test/erp-auth.test.js`, `erp-flow.test.js`, `isp-operations.test.js`, `isp-guided-http.test.js` |
| Installation and dispatch | `tools/isp-work-orders.js`, `isp-work-schedule.js`; `work-order-save`, `work-schedule`, `work-availability-save` | `isp-work-orders.test.js`, `isp-work-schedule.test.js`, `isp-work-schedule.browser.cjs` |
| Billing, receipt and entitlement | `tools/isp-billing*.js`, `isp-platform.js`, `isp-checkout.js`, `isp-activation.js`; billing enrollment/policy and existing invoice/payment paths | `isp-billing-terms.test.js`, `isp-billing-modes.test.js`, `isp-checkout.test.js`, `isp-activation.test.js`, `isp-operating-flow.test.js` |
| Purchasing and exact cable | `tools/isp-erp-purchasing.js`, `isp-fiber-drums.js`; `erp-purchase-save`, `erp-purchase-action`, `erp-purchase-receive`, `erp-vendor-bill`, `fiber-drum-move` | `isp-erp-purchasing.test.js`, `isp-fiber-drums.test.js`, `isp-fiber-drums.browser.cjs` |
| Company books | `tools/isp-erp-core.js`, `isp-erp-finance.js`, `isp-company-finance.js`; `erp-finance`, `company-finance` | `isp-erp-finance.test.js`, `isp-company-finance.test.js`, `isp-company-finance.browser.cjs` |
| Staff, payroll and contributions | `tools/isp-erp-staff.js`, `isp-erp-payroll.js`, `isp-workforce.js`; `erp-payroll-*`, `workforce-*` | `isp-erp-staff.test.js`, `isp-erp-payroll.test.js`, `isp-workforce.test.js`, `isp-payroll-flow.test.js` |
| Managed reminders | `tools/isp-billing-reminders.js`, `isp-notification-delivery.js`; existing outbox/consent, owner Delivery tab and immutable company/branch routes | `isp-notification-delivery.test.js`, `isp-notification-delivery.browser.cjs`, `isp-notification-delivery-live.browser.cjs`; [paused setup and outcome semantics](ISP-MANAGED-NOTIFICATIONS.md) |
| OLT and ACS | `tools/isp-olt.js`, `isp-olt-capabilities.js`, `isp-olt-telemetry.js`, `isp-tr069.js`; `olt-detail`, explicit `olt-poll`, `tr069-task`, `tr069-review` | `isp-olt-telemetry.test.js`, `isp-tr069.test.js`, `isp-devices-http.test.js`; [capability limits](ISP-OLT-CAPABILITIES.md) |
| First-use readiness and composed GUI | `tools/isp-setup-status.js`, `public/isp-setup-status.js`; read-only `setup-status`; Business/Operations launchers | `isp-setup-status.test.js`, `isp-core-workflows-live.browser.cjs` |
| Linux behavior | `.github/workflows/isp-erp.yml`, `tools/ci-isp-postgres.sh`, sequential `tools/run-postgres-tests.js` | Isolated PostgreSQL 18, POSIX firmware checks, loopback RADIUS and mocked root installer; [CI scope](ISP-LINUX-CI.md) |

The local composed GUI summary at `D:/CodexQA/isp-erp-research/core-workflows-live/summary.json` explicitly records `production:false` and `realPostgres:true`. It records the setup checklist, company reports, dispatcher, cable SKU/purchase/drum receipt, partial vendor bill, valuation print, navigation cleanup and cross-tab cleanup at 390 and 1600 pixels. Alternate-branch and held-response race checks are reported true in the 1600-pixel run; the summary does not establish those two checks at 390 pixels. Component suites separately exercise 320/390/768/1440 widths. These run-specific artifacts supplement the reproducible checked-in tests; they are not a production release certificate.

## Qualification and release gates

Software fixtures may prove arithmetic, authorization, state transitions, replay and rendering. Mock SNMP/CWMP/HTTP adapters do not prove manufacturer compatibility, optics calibration, firmware safety, provider settlement or Linux packet enforcement on the actual gateway. The model catalogue must continue to show unqualified/limited-read evidence honestly. Physical ONU testing is deferred by the user.

Before an operational release, record the exact source revision, locked dependencies, complete native/GUI results and outstanding gates. A newly authored CI workflow is pending until its actual run passes. Do not turn a skipped POSIX case on Windows into a claim of Linux permission verification. Do not power on production, send a charge, publish a command or alter hardware solely to complete a software checklist.

## Next human usability validation

Recruit representative Kingslink staff by role: front-desk/customer service, cashier/bookkeeper, dispatcher/technician and owner. This is proposed research; no interviews or results are implied.

Use fictional records in an isolated copy. Ask each participant to think aloud while completing a new connection, finding a failed activation after payment, rescheduling a conflicting job, returning cable and explaining an outstanding invoice. Ask finance staff to trace one purchase/drum consumption and one payroll payout through the ledger. Include an accidental wrong-branch attempt and an interrupted write whose outcome is uncertain.

Record unassisted completion, time to first correct action, wrong-record selection, backtracking, recovery from an error and interpretation of status. Establish the current baseline before choosing improvement thresholds. Treat any wrong customer/payment, leaked branch data or misunderstood irreversible action as a blocking finding, even if the task was eventually completed.

At mobile widths, observe actual touch use and keyboard/date-entry behavior; at desktop widths, observe scanning and keyboard navigation. Review terminology with staff rather than assuming technical labels are familiar. Revise one bottleneck, rerun its automated regressions, then repeat the same task with users. Keep the findings, decision and evidence linked to the affected workflow so future feature additions preserve what operators learned.
