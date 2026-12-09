# Research-led ISP operations development

Research date: 2026-12-09, Asia/Manila. Baseline: VendoOS v0.13.1.

This is a documentation study of established products and a source review of
our application. We did not run private vendor installations or benchmark
their performance. Their documented workflows inform our own implementation;
their interfaces, source code and device commands are not copied.

## Findings that change our workflow

| Product and official evidence | Observed pattern | Our implementation decision |
| --- | --- | --- |
| [UISP entity model](https://help.uisp.com/hc/en-us/articles/22590965763991-UISP-Site-Device-Management) | Customer identity, individual service and network site/device are separate entities. | Retain customer → service → assigned gateway. Show those relationships in one customer workspace. |
| [Splynx recurring plans](https://wiki.splynx.com/configuring_tariff_plans/recurring_plans) | Plans supply reusable commercial defaults; changing existing subscriptions is a distinct decision. | Add a branch-scoped catalog. Save a frozen plan version on each new planned service; catalog edits and archiving affect future selections. |
| [Sonar account view](https://docs.sonar.expert/accounts/account-view-overview) | Support works from account context with billing, services, technical records and jobs together. | Load customer-specific balances and related records from scoped database queries, rather than filtering a truncated fleet snapshot in the browser. |
| [Sonar job types](https://docs.sonar.expert/jobs/job-types-best-practices), [Splynx field tasks](https://wiki.splynx.com/scheduling/tasks) | Job types, technician scheduling and required tasks make installation completion explicit. | Add service-linked field jobs, priorities, schedules, checklist evidence, revision checks, completion notes and history. |
| [SmartOLT later authorization](https://howto.smartolt.com/add-onu-later.html) | Recording intended ONU configuration can precede actual hardware authorization. | Keep planned service and installation evidence separate from verified ONU/gateway state. Hardware authorization remains adapter-specific. |

The detailed research notes separate vendor documentation, repository findings
and our own design choices:

- [Billing and customer workflows](research/ISP-BILLING-RESEARCH.md)
- [Network, FTTH and field workflows](research/ISP-NMS-FTTH-RESEARCH.md)
- [Independent architecture review and acceptance gates](research/ISP-ARCHITECTURE-REVIEW.md)

## End-to-end operating flow

```mermaid
flowchart LR
    A[Create customer or lead] --> B[Select plan and serving gateway]
    B --> C[Planned service and frozen commercial terms]
    C --> D[Schedule installation]
    D --> E[Technician checklist and customer acceptance]
    E --> F[Explicitly enroll billing policy]
    F --> G[Recurring invoice]
    G --> H[Verified full payment]
    H --> I[Versioned access command]
    I --> J[Gateway validates and applies]
    J --> K[Applied result visible to support]
    K --> L[Ongoing monitoring and repair jobs]
```

This is the operator's intended sequence, not a new automatic dependency chain.
Creating a customer, choosing a plan, changing a CRM stage, or completing a job
does not itself charge money, issue an invoice, enable access or authorize an
ONU. The existing explicit billing-policy and gateway-acknowledgment mechanisms
remain responsible for those actions.

| Record | Meaning | What it does not establish |
| --- | --- | --- |
| Lead / pending installation / ready | Operator's commercial workflow label | A paid term or live network session |
| Plan snapshot | Terms selected when creating the planned service | Permission to rewrite historical invoices or silently reprice existing services |
| Completed installation | Technician's recorded checklist and completion evidence | Automatic OLT authorization or gateway apply success |
| Payment posted | Confirmed funds recorded in the immutable ledger | Delivery to a disconnected gateway |
| Activation pending / failed | Desired change is queued or requires attention | Current network enforcement |
| Applied | Serving gateway acknowledged the current policy revision | A permanent entitlement beyond its paid expiry |

## Build and safety boundaries

The v0.14 workstream implements the catalog, customer workspace and field-job
foundation. Its database changes are additive. Legacy customers and services
remain usable as existing/custom records; no sample financial records are added
to production and no existing subscriptions are converted automatically.

New commercial and authoritative field-work writes run on the central controller
with branch scope and role checks. Independent branches continue their local
coin acceptance, paid access, PostgreSQL queues and bounded offline RADIUS
behavior. Offline field editing and shared prepaid wallets require their own
synchronization/ownership design; they are not implied by offline coin sales.

Save operations carry an expected revision to reject overwritten edits. New
planned-service and work-order requests carry stable request IDs so retries do
not create duplicates. Legacy mutation routes use the same checks rather than
providing a bypass. Checklist timestamps and actors come from the server.

## Development sequence after this foundation

| Priority | Coherent next deliverable | Acceptance before enabling it |
| --- | --- | --- |
| 1 | Full support tickets linked to customer, service and field job; owner/priority/SLA queue | Scoped access, complete history, escalation deduplication and visible responsibility |
| 2 | Correlated NMS incidents with affected customer/service lists | Separate stale data from failure; suppress child alarm storms while preserving observations |
| 3 | FTTH service attachment, ONU serial/PON identity and circuit trace | Unique resource ownership, branch consistency and explicit reservation/release history |
| 4 | Customer invoice/payment/support portal | Separate customer authentication, object-level authorization and verified provider-event reconciliation |
| 5 | ISP invoice PayMongo checkout and reminders | Idempotent verified webhooks, allocation limits, failed-payment visibility and no browser-return activation |
| 6 | Model-specific HSGQ/VSOL provisioning adapters | Exact model/firmware and credentials, capability discovery, staged validation, apply verification and rollback |
| 7 | Organization-wide billing accounts and controlled transfers | Explicit cross-branch ownership, currency/ledger consistency and no offline double spending |

The sequence follows the present implementation's dependencies. It does not
claim that the remaining deliverables already exist. Device integration needs
real management addresses, model/firmware evidence and read-only credentials
before a hardware adapter can be qualified.

## Verification contract

Release gates cover immutable commercial snapshots, concurrent/retried creates,
branch and role isolation, edge-role write denial, secret-free customer views,
complete aggregate balances, stale edit rejection, gated installation completion,
and zero billing/access side effects from CRM/job actions. Browser checks cover
the plan/customer/work flows at 320, 390, 768 and 1440 pixels. Native PostgreSQL
tests use isolated schemas; production checks use read-only operations.

The research review's acceptance matrix is the independent review contract.
Release notes and the operations guide record which gates actually passed.

## v0.14 verification evidence

The integrated native PostgreSQL suite completed on the Ubuntu test database:
243 tests, 241 passed, zero failed, two root-only installer rehearsals skipped.
It covers the new CRM/job tests and existing coin, subscriber, RADIUS, network,
finance, recovery and updater regressions. Test data lives in isolated schemas.

Browser interaction checks passed at 320, 390, 768 and 1440 pixels, including
plan quote revisions, saved-term policy defaults with billing disabled,
customer/branch isolation, desired versus failed activation, manual job evidence,
revisioned saves, read-only roles and enrollment regression flows. Mobile
customer names open the workspace directly, and critical activation/gateway
status is visible without scrolling to a distant table column.

Real HSGQ/VSOL write provisioning was not tested or enabled. No external
customer messages, payment charges or production example accounts were created.


## v0.15 operating workflow extension

Support threads, elapsed-time SLA queues, deduplicated in-app escalations,
background correlated incidents, exclusive ONU/NAP reservations and physical
traces are implemented. A separate customer account portal provides own-account
services, invoices, payment history, public support and password/session controls.
Hosted invoice checkout uses the configured PayMongo gateway and verified funds
allocation, with an operator review queue for ambiguous/conflicting outcomes.

The independent gateway/ledger rules remain in force. New CRM/support/portal
writes are central-owned; no central outage enters the local coin-credit path.
Provisioning plans and the adapter test contract are implemented, while real
HSGQ/VSOL writes remain blocked until exact device/firmware access is qualified.
External email/SMS reminder delivery and unrestricted shared-credit transfer are
not enabled by these workflows.

The v0.15 native suite completed 283 tests: 281 passed, zero failed, two root-only
installer rehearsals skipped. Browser checks cover staff and customer flows at
320/390/768/1440 pixels. All payment-provider calls in tests were mocked; the
real HTTP integration test used signed fixture callbacks and no real charges.
