# ISP architecture review and v0.14 acceptance gates

Reviewed 2026-12-09 against commit `30b25d8` / v0.13.1. This is an independent
architecture/security review and build contract, not a claim that the proposed
features have already shipped. Source files can change during the build; final
verification must inspect the integrated revision.

## Research findings and their application

1. **Separate customer identity, service location and enforcing gateway.**
   UISP distinguishes its CRM customer from device/client-site records and
   permits multiple services for a customer. Its suspension documentation also
   stresses that customer traffic must traverse the gateway performing the
   enforcement. Keep the existing customer → service → gateway relationship;
   customer-stage labels and field-job completion must not pretend to change
   actual access. Sources: [UISP entity model](https://help.uisp.com/hc/en-us/articles/22590965763991-UISP-Site-Device-Management),
   [UISP suspension and shaping](https://help.uisp.com/hc/en-us/articles/22590998317719-UISP-Suspension-Traffic-Shaping-and-Aggregation).

2. **Put support context around one customer record.** Sonar's account view
   groups services, billing, network/inventory, tickets and jobs, rather than
   requiring an operator to reconstruct these relationships from fleet-wide
   tables. A branch-scoped customer workspace is the highest-value addition to
   this codebase's current separate tables. Source:
   [Sonar account management view](https://docs.sonar.expert/accounts/account-view-overview).

3. **Distinguish a reusable offer from the customer's agreed service.** Sonar
   supports account-level price overrides that persist when the catalog price
   changes. For this build, use the stricter and simpler rule: creating a
   service copies an immutable plan snapshot. Catalog editing/archiving changes
   future selections only. This is our implementation choice, not a claim that
   every ISP platform uses immutable snapshots. Source:
   [Sonar service assignment and price overrides](https://docs.sonar.expert/billing/how-to-adding-a-service-to-an-account).

4. **Use job types and task evidence, with explicit automation boundaries.**
   Sonar offers job types, task templates and configurable completion/failure
   triggers. Our v0.14 scope should use structured service-linked jobs and
   checklists while deliberately retaining the existing explicit billing and
   gateway-acknowledgment pipeline. Completing an installation is operator
   evidence, not proof that an ONU was provisioned or an invoice paid. Source:
   [Sonar job types and task templates](https://docs.sonar.expert/jobs/job-types-best-practices).

5. **Guard concurrent edits and object relationships.** RFC 9110 describes
   conditional updates such as `If-Match` to prevent lost updates. A mandatory
   integer `expected_version` with a conditional SQL update provides a clear
   application contract here; it must also cover legacy mutation routes.
   OWASP requires record-level authorization for every user-supplied object ID;
   validating only the outer branch parameter is insufficient when a payload
   also references a customer, service, gateway or asset. Sources:
   [RFC 9110 §13.1.1](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.1),
   [OWASP API1:2023](https://api-security.owasp.org/editions/2023/en/0xa1-broken-object-level-authorization/).

6. **Preserve durable delivery and opaque session identity.** The transactional
   outbox pattern addresses database/event dual-write failures and still needs
   idempotent consumers. RADIUS Class is an opaque attribute echoed unchanged
   by the NAS, making it suitable for the existing issued-grant binding. New CRM
   work must not replace either mechanism with browser-triggered network writes
   or guessed session identity. Sources:
   [AWS transactional outbox guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html),
   [RFC 2865 §5.25](https://www.rfc-editor.org/rfc/rfc2865.html#section-5.25).

The sources inform workflows and invariants. They do not establish HSGQ/VSOL
proprietary MIB compatibility, promise vendor provisioning support, or authorize
sending customer messages. This build remains an administrator workspace;
customer self-service authentication and external notification delivery are
separate work.

## What the current architecture already gets right

- `tools/isp-connection.js` persists branch identity, stages candidate
  connections, verifies TLS/identity before activation and preserves an edge
  role during loss of environment configuration. Billing writes use a
  transaction-level role lock.
- `tools/isp-platform.js` records sale outbox events in the same PostgreSQL
  transaction as a sale; imported receipts are deduplicated by stable gateway
  identity and event/sequence. They stay separate from subscription payments.
- `tools/isp-billing.js:reconcileService` serializes service/policy updates,
  snapshots invoice amounts into posted periods, protects partial-payment
  semantics and creates versioned desired access commands.
- `tools/isp-activation.js:acceptAcks` fences late acknowledgments by command
  revision. A payment or saved policy is not alone enough to show access applied.
- `tools/isp-reporting.js` treats absent or old gateway queue data as unknown
  and labels imported totals as received centrally, preserving outage and
  historical uncertainty.
- `tools/isp-radius.js` binds grants/accounting to gateway and Class identity;
  the edge cache uses a monotonic deadline and process epoch rather than
  granting fresh offline time after every restart.

These are protected boundaries for v0.14. Existing coin, voucher, WAN, VLAN,
shaping, subscriber accounting and HTTP customer portal behavior should remain
unchanged unless a demonstrated regression requires a focused fix.

## Ranked next-build scope

| Rank | Deliverable | Operator benefit | Boundary |
| --- | --- | --- | --- |
| P0 | Branch-scoped reusable plan catalog and immutable service snapshot | Consistent offers and fewer price/speed entry errors | Selecting a plan creates a planned service only |
| P0 | Customer 360 workspace | One view of identity, services, invoices/payments, jobs and actual access status | Read-only aggregation; no secret material or device probes |
| P0 | Service-linked work orders with server-defined required checklist and resolution | Clear installation/repair handoff | Completion records operator evidence; no activation, invoice or ONU write |
| P0 | Version/conflict and retry safety for all new mutations | Prevents lost field work and duplicate jobs/services after a timeout | Include legacy routes that target the same records |
| P1 | Customer/service-centered pagination and indexes | Older customers remain accessible beyond the fleet snapshot cap | Bounded reads, branch filters, stable ordering |
| P1 | Explicit commercial close/replacement workflow | Stops future billing and queues verified access removal | Separate future change; do not implement as a free-form customer-stage edit |
| P1 | Managed-subscriber mutation policy | Keeps local Network edits from silently diverging from central ownership | Decide explicitly whether to reject, reconcile or audit emergency overrides |
| P2 | Credit-note/refund accounting and customer portal | Completes more of the commercial lifecycle | Requires separate ledger, permission and payment-provider design |

## Evidence-backed gaps in v0.13.1

These findings explain the selected scope. They are not a claim that untrusted
internet users can already exploit every path.

| Priority | Evidence in current source | Practical gap / required treatment |
| --- | --- | --- |
| P0 | `tools/isp-platform.js`, `customer-edit`: unconditional `UPDATE ... WHERE id AND branch_id` | Two valid operators can overwrite each other's customer edits; no expected-version predicate exists. New versioning must replace or wrap this legacy route. |
| P0 | Same module, `work-order-state`: unconditional state update with no checklist or prior-version requirement | Stale clients can overwrite newer job status, and any allowed state can be asserted without structured evidence. Route the legacy endpoint through the new validator. |
| P0 | Same module, `services` / `work-orders`: each POST generates a new UUID without a request identity | Repeating a timed-out create request can produce duplicate records. New create workflows need a stable client request UUID plus payload-consistency handling. |
| P1 | `snapshot` separately limits customers/services/invoices/payments to the latest 1,000 and audit history to 50 | Customer detail must query the identified customer directly; it cannot infer complete history from these fleet arrays. Expose truncation/cursors and compute balances over all matching invoices. |
| P1 | `isp_work_orders` currently has customer ID, free-text assignee, title/notes and a four-state enum | There is no service linkage, typed job, required-task evidence, completion resolution or optimistic version. An assignee string is a label, not proof of staff membership or availability. |
| P1 | `isp_services.state` mixes planned/applied active/suspended/closed; there is no commercial close endpoint | Informational customer stage must not set this field or bypass billing/activation. Keep lifecycle closure as an explicit future workflow. |
| P1 | `tools/subscriber-api.js` permits ordinary account PATCH on records also present in `isp_local_bindings`; technician Network write scope is broad | A local operator can make managed settings diverge from central desired state. Existing authority may permit this, so define the emergency-override policy before changing permissions. This is not an unauthenticated access finding. |
| P2 | `tools/isp-activation.js:receive` uses `ON CONFLICT DO NOTHING` for command IDs and service/revision | Identical retries are safe, but conflicting payload reuse is silently ignored. A future delivery-hardening pass should reject/quarantine inconsistent identities without blocking receipt acknowledgment. |

## Acceptance matrix for v0.14

| Gate | Test / inspection | Required result |
| --- | --- | --- |
| Plan scope and authority | Owner/admin, technician, viewer, unassigned branch and edge-role API tests | Only authorized central managers mutate catalog/service selections; all referenced records belong to the selected branch |
| Plan snapshot invariance | Create service from plan v1; change price/speeds/name and archive plan; reread service and posted invoices | Existing agreed snapshot, service fee, policy and posted invoice amounts remain unchanged; archived plans cannot be newly selected |
| Plan selection is financially inert | Count policy, invoice, journal, payment, activation and subscriber rows before/after selection | Only the planned service/snapshot and audit/idempotency records are created |
| Atomic plan selection | Race archive/edit with service creation and retry the same create request | One coherent catalog revision is selected, or a conflict is returned; no mixed revision, duplicate service or partial snapshot |
| Customer workspace object scope | Request customer A with branch B; swap each nested object ID; compare role responses | Deny foreign objects without leaking financial/credential data; viewer read-only and technician permissions explicit |
| Credential minimization | Inspect DTOs, HTML, errors and audit entries | No subscriber passwords/ciphers, gateway tokens, NAS shared secrets, SNMP credentials or enrollment bundle contents appear in customer detail |
| Customer-stage semantics | Update lead/current/inactive informational stage while paid policy exists | No invoice, desired access command, subscriber expiry or actual access state changes; UI describes the field as informational |
| Complete bounded customer context | Seed customer older than fleet's latest 1,000 and more than one history page | Direct detail still works; totals cover all matching records; each limited section advertises truncation/cursor and orders deterministically |
| Relationship integrity | Link a job to another customer's service, other branch's gateway/asset or nonexistent ID | Reject atomically; no job or audit partial write, no arbitrary cross-branch references |
| Job evidence | Attempt completion with missing required items, removed required item IDs, invalid booleans or empty required resolution | Server rejects; persisted template requirements cannot be removed through a state-change payload |
| Job completion has no hidden authority | Complete an installation/repair, then inspect financial rows, activation commands and device-write adapters | Only work-order evidence/state/history changes; UI does not claim ONU verified or service activated |
| Concurrent editing | Two requests use the same expected version on customer, plan or work order | Exactly one commits; the other returns a conflict with no stale overwrite; legacy mutation routes enforce the same rule |
| Retry identity | Repeat identical create/update request and reuse its request UUID with changed payload | Identical retry returns its original result where promised; changed payload is rejected; no duplicate history or job/service |
| Operational visibility | Open customer detail for paid-but-pending, failed, stale/offline and applied service | Desired payment/access state is distinguished from gateway-confirmed result and source freshness |
| Audit trail | Exercise successful mutation, rejection and idempotent retry | Actor, branch, entity and meaningful action are traceable; rejected writes and identical retries do not fabricate successful change events |
| Regression and recovery | Native PostgreSQL concurrency tests, existing coin/subscriber/RADIUS suites, backup compatibility, live read-only UI checks | No paid-access/accounting regression, no production test charges, and new data participates in normal database backups |
| Responsive operation | Render customer workspace and job forms at 320/390/768/1440 widths | No page overflow, accessible labels/keyboard interaction, bounded table scrolling and no polling that erases an open dirty form |

## Final review procedure

Review the integrated diff independently after implementation. Validate the
matrix with native PostgreSQL, including real concurrent requests and direct
API tests that bypass GUI restrictions. Run protocol/coin regressions for any
changed shared modules. Re-read deployed API/UI results after release and
report unavailable physical OLT tests as unavailable, rather than substituting
operator checklist completion for a device verification result.

No automatic customer email/SMS is part of this scope. Planned service creation
and checklists are operational records; posted financial records continue to
use the existing protected ledger.

## Integrated review — v0.14 candidate

Independent source review on 9 December 2026 found no remaining release blocker
in the catalog, customer workspace or structured field-work scope. This verdict
applies to the integrated candidate, not to untested physical OLT provisioning.

- `isp-crm.createService` locks the quoted plan, requires its expected revision,
  freezes commercial terms in the immutable snapshot and creates only planned
  inventory. Identical request replay returns the prior service before checking
  subsequent catalog changes; changing the request payload is rejected.
- CRM writes require administrator credentials and central authority. Technician
  field-work writes retain branch authorization and the transactional authority
  guard. Contact edits and both current and legacy work-order updates require
  the current revision; GUI permissions are not the enforcement boundary.
- Installation completion validates the service/customer relationship, prior
  workflow state, assigned technician, checklist and completion notes. Checklist
  actor/time evidence is stamped by the server. Completion has no billing,
  activation or device-provisioning side effect.
- Customer detail reads scope every entity to the selected branch/customer and
  whitelist policy, command and gateway fields. Current command revision/result
  and gateway freshness are visible separately from desired access. Financial
  aggregates cover all customer invoices, while bounded lists disclose limits.
- The UI submits revision/request tokens and guards asynchronous customer-detail
  responses against branch or login changes. Both compact and full service cells
  expose access failure and gateway freshness. Central-to-edge responsibility
  checks include catalog/customer/profile/work-order ownership, with their schema
  initialization completed before background connection verification begins.

Reviewer execution: the focused CRM/work-order test command passed both pure
tests with zero failures; three native PostgreSQL cases were skipped locally
because this review environment did not provide a test database. The integration
runner separately reported 241 passing tests, zero failures and two root-installer
skips, plus passing browser checks at 320, 390, 768 and 1440 pixels after the final
mobile visibility changes. Those native/browser results are integration-runner
evidence, not a claim of independent rerun here. No physical OLT write or customer
charge was used for this review.
