# ISP workspace: simpler everyday operation

14 December 2026 · release 0.43.0

The workspace keeps one Kingslink company, shared customer/service records, branch scope and accounting books. This refinement applies the information hierarchy, task flows, reusable interaction patterns and iterative verification in [The Skins Factory UX process guide](https://www.theskinsfactory.com/definitive-ui-ux-design-guide#ux-design-process). It used existing requirements, rendered screens and engineering checks; no interviews or human usability study were conducted.

## Daily flow

**Add client → choose plan and prepaid/postpaid policy → complete installation → collect confirmed payments and check service status.** Billing continues from the saved agreement. A recorded payment, central eligibility, queued gateway command and observed applied access remain separate facts.

The eight main destinations stay stable. On phones, **Menu** opens them without consuming a permanent strip of screen space; selecting a destination closes it. Keyboard users can enter every destination, close Menu with Escape and skip to the current task without changing routes.

| Destination | What appears first | Secondary tools |
| --- | --- | --- |
| Overview | Next actions and branch summary | Search filters next actions only; totals keep their branch scope. |
| Customers | Searchable directory; Pay, Reconnect, SOA and Open | Edit/remove/restore are under each row's More. Customer details place Services & activation before connection diagnostics. |
| Billing | Invoice queue, scoped search and payment review | Policy and imported tools retain their named tabs. Search now fetches matching invoices and rejects older responses. |
| Network | Serving gateways and evidence timestamps | Monitoring, OLT, TR-069, Fiber and Outages use one tab owner. Subscriber settings follow gateway status. |
| Operations | Work orders, Inventory and Support | Technical help expands when needed. Unknown equipment and incomplete work remain explicit. |
| Business | Purchasing, Expenses, Accounting, Staff & payroll | State-dependent next actions stay direct. Accounting tools, More actions and optional form details expand by name. |
| Reports | Current summary and Print report | Other reports and exports are grouped in one disclosure. |
| Settings | Company setup checklist and plans/monthly billing | Branches & staff, Gateways and RADIUS stay in tabs; RouterOS is under Advanced gateway tools. |

## Shared interface rules

- Contextual titles, labels and search hints explain the current scope. Add client appears where onboarding belongs; redundant search/print controls disappear from screens that do not use them.
- Shared system fonts, readable contrast and restrained spacing apply to the shell, nested tools and dialogs. No font download is required.
- Mobile controls retain 44px targets. Business records become paired field cards; wide technical tables keep internal scroll regions. Content remains available rather than clipped.
- Optional form disclosures open around invalid fields. Reviews retain amounts, references, staff identity, effect explanations and required confirmations.
- TR-069 Network details collapse addressing and leases, while enabled/disabled, observed DHCP/isolation, timestamps, failed/pending changes, worker warnings and Keep/Rollback stay visible. Missing trunk setup stays exposed.
- Branch/auth fencing, financial request identity, role restrictions, uncertainty handling, print documents and backend calculations keep their existing contracts. Navigation, search and disclosures do not create financial or network writes.

## Local acceptance

All integration writes used marked fictional identities and a disposable schema on native PostgreSQL 18 at PC loopback. Ubuntu stayed off and was not contacted.

| Gate | Result |
| --- | --- |
| Native PostgreSQL full sequential suite | 107 executions; 718 tests: 707 passed, 0 failed, 11 explicit Windows/platform skips. Real dump/restore and TLS ingress passed. Linux CI separately verifies applicable contracts on the pushed source. |
| Independent actual application inspection | 32 explicit routes and 11 Business subtasks at both 390px and 1600px; real search, empty-branch handling, late-response fencing, keyboard navigation, private-view teardown and owner/admin isolation passed with zero navigation mutations, external calls or script errors. |
| Automated accessibility | 24 scoped axe WCAG A/AA scans; zero serious/critical findings. This is not complete accessibility certification. |
| Customer and billing GUI | Prepaid/postpaid at 390/1600px: create plan/client/PPPoE credentials, complete fictional installation, start saved billing. Prepaid PHP500 invoice accepts PHP100 partial then PHP400 full payment; only full payment enables the central term. Postpaid starts without an upfront invoice and records its future cycle. SOA and receipt-report printing passed. |
| Native financial GUI | Core purchasing/cable stock, Business financial journeys and twice-monthly payroll/deductions/payment/accounting/payslip journeys passed at 390/1600px. Nested operations/settings GET-only inspection passed. |
| Browser regressions | Eleven root billing/directory/printing/subscriber/dashboard suites passed. Existing Business/technical suites and new task/disclosure/card checks passed across phone/tablet/desktop layouts, failure/retry/permission cases. Business also covered 2560px and 390×720. |

Details: [independent acceptance](ISP-WORKSPACE-REFINEMENT-ACCEPTANCE.md), [customer billing GUI](ISP-CUSTOMER-BILLING-GUI-QA.md), [Business refinement](ISP-BUSINESS-UX-REFINEMENT.md) and [technical refinement](ISP-TECHNICAL-UX-REFINEMENT.md). Runtime logs and fake fixtures stay outside Git at `D:/CodexQA/isp-ux-refinement/`. Portable browser runners accept explicit output/browser paths and default output to the host temporary directory.

The GUI verified **central queued activation**, not applied Internet access. No actual OLT/ONU, provider settlement or notification delivery was exercised. The postpaid GUI did not advance its future date; due/overdue/reconnection rules remain covered by native backend tests. Native tests emitted five existing PostgreSQL concurrent-query deprecation warnings without failures; these remain a future pg-major-upgrade concern. No deployment was attempted.

See [release screenshots](releases/v0.43.0.md) and the [ERP workflow and system design](ISP-ERP-UX-AND-SYSTEM-DESIGN.md).
