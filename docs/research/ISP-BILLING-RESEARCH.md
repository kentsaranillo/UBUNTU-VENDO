# ISP billing and customer workflow research

Research date: 2026-12-09 (Asia/Manila). Project baseline: `30b25d8`, v0.13.1.

This review reads official vendor documentation and local source. It does not
claim to have executed paid vendor products or verified vendor production
behavior. The workflows below are documented behavior; the project findings
come from inspected implementation. Product marketing claims are kept apart.

## Evidence and useful patterns

| Primary source | Documented workflow | Useful adaptation |
| --- | --- | --- |
| [Splynx: recurring plans](https://wiki.splynx.com/configuring_tariff_plans/recurring_plans) | Administrators create a reusable plan, then assign it as a customer service. Disabling a plan prevents new assignments. Editing a plan has explicit options controlling whether existing customer descriptions/prices are changed. | Add a plan catalog and immutable per-service commercial snapshot. Archive plans for future sales; preserve existing subscriptions and posted invoices. Keep bulk repricing a separate reviewed operation. |
| [Splynx: customer information](https://wiki.splynx.com/en/customer_management/customer_information) | A customer profile brings account/contact/billing details together with map, inventory and an updates area containing activity, to-dos and comments. The page distinguishes manual and automatic blocking. | Open a focused customer workspace from the customer table. Display commercial stage, paid entitlement and confirmed gateway state as separate facts. |
| [Splynx: customer portal](https://wiki.splynx.com/customer_portal) | Customers have private access to their services, usage, billing/financial documents, profile, messages and tickets. | A later customer portal should use customer-scoped authentication and data, rather than expose administrative branch endpoints. This research does not authorize impersonation, notifications or external messages. |
| [Sonar: creating a new account](https://docs.sonar.expert/accounts/creating-a-new-account) | Setup proceeds from an account to Services & Packages and then payment details. A Lead account can be prepared without automatic recurring charges. Services support an account-level price override and a recorded reason. | Make catalog-assisted service creation an inventory operation that does not enroll billing or grant internet time. Keep commercial onboarding distinct from enabling a billing policy. |
| [Sonar: adding a service](https://docs.sonar.expert/billing/how-to-adding-a-service-to-an-account) | A customer's explicit price override persists even when the catalog service's original price changes. Proration is an explicit service operation. | Copy catalog defaults into a service snapshot. Avoid silently propagating future catalog edits or inventing partial-month charges without a tested proration model. |
| [Sonar: account statuses](https://docs.sonar.expert/accounts/account-statuses-overview-example-use-cases) | Lead, Active and Inactive are default account statuses. Custom statuses can represent pending/failed installation and other operating states; activation settings determine billing behavior. | Introduce a small, explicitly informational commercial-stage vocabulary first. A label change must not bypass our payment, activation acknowledgement or offline enforcement rules. |
| [Sonar: delinquency billing](https://docs.sonar.expert/billing/delinquency-billing-best-practices) | The documented sequence separates invoice generation, due date, grace, delinquency/access action and a later status switch that stops future charges. The article distinguishes service access control from whether further charges accrue. | Keep billing enabled, manual access suspension, paid expiry and actual gateway application distinct. Any later lifecycle automation needs an explicit transition policy and concurrency tests. |
| [UISP: site/device management](https://help.uisp.com/hc/en-us/articles/22590965763991-UISP-Site-Device-Management) | A CRM client is a paying person/company; its services can exist at different locations. A service represents a connection and billing item, paired to network infrastructure. A network client device is a different entity. | Retain customer → services → gateway mapping. Do not conflate a phone, ONU, paid subscriber session and billing customer. Cross-branch consolidated accounts require a separate future account/ownership design. |
| [UISP: suspension and shaping](https://help.uisp.com/hc/en-us/articles/22590998317719-UISP-Suspension-Traffic-Shaping-and-Aggregation) | Administrators manage plans under CRM service plans/products. A CRM service paired with a network Client Site governs shaping/suspension; enforcement requires traffic to traverse the selected compatible gateway. | Show the assigned gateway and cached/apply status in the customer workspace. A saved plan or paid invoice alone is not proof that access changed. Preserve our typed, versioned gateway acknowledgements. |

### Marketing and deployment limits

[Splynx's customer-management product page](https://splynx.com/customer-management/)
advertises combined billing, communication history, documents and self-service.
Those are product claims, not evidence of latency, reliability or completeness
for our server. This review uses the detailed documentation above for concrete
workflow decisions.

[UISP's payment-gateway documentation](https://help.uisp.com/hc/en-us/articles/22590998395543-UISP-CRM-Ubiquiti-Payment-Gateway)
describes invoice-driven auto-payments and identifies its own gateway as
available to US UISP Cloud users. That does not establish availability for this
Philippine deployment. Existing PayMongo integration and verified-payment rules
remain unchanged; this change does not introduce automatic wallet charging.

## Existing project: inspected behavior and gaps

The review inspected `tools/isp-billing.js`, `tools/isp-platform.js` and
`public/isp-platform.js` at the baseline above.

| Area | Existing implementation | Concrete gap |
| --- | --- | --- |
| Catalog | A service is created with its own name, access kind, gateway and manually entered monthly fee. Policy enrollment separately asks for speeds and protocol. | No reusable plan catalog or frozen record of which plan/defaults were sold. Repeated manual entry can drift. |
| Customer workspace | Contacts are listed in one table; services, policies, invoices, payments and work orders are presented in separate workspace views. | No focused customer detail operation. Operators must correlate records across tables. Client-side table limits must not be mistaken for complete account balances. |
| Lifecycle | Customer records contain name, phone, address and billing reference. Service state records `planned`, `active`, `suspended` or `closed`. | No commercial lead/install/ready stage. Service actual state must not be reused as a sales or customer lifecycle label. |
| Billing integrity | Monthly prepaid periods, integer centavos, idempotent invoices/payments, immutable journal, paid-term grace and bounded catchup already exist. | Preserve these; a catalog is not permission to backfill new charges or rewrite posted amounts. |
| Provisioning | Versioned activation commands separate desired policy from acknowledged application. Credentials are encrypted. | Reuse that path when an operator later enrolls a planned service; do not add a second unacknowledged activation path. |
| Independent gateways | Central/edge role guards, receipt deduplication, private pinned transport and bounded offline RADIUS/paid expiry exist. | New commercial writes must remain central-only and branch-scoped. Read-only cached gateway status is sufficient for customer support. |

## Recommended smallest coherent build

Implement **plan catalog + customer workspace**, with small informational stage
labels. This improves the normal sell/install/support workflow without replacing
the accounting or network engines.

1. Maintain branch-scoped PPPoE/IPoE plans with code, name, monthly PHP price,
   download/upload limits, availability and optimistic revision. Archive a plan
   instead of deleting referenced commercial history.
2. Create a planned customer service from an enabled plan using a stable request
   ID. Copy the plan's price/protocol/speeds into an immutable service snapshot.
   Retrying the same request must return that same service; changing its payload
   must fail. This operation creates no invoice, billing policy or access credit.
3. Open a customer workspace containing contact details, commercial stage,
   services/plan snapshots, safe policy details, cached gateway state, invoices,
   receipts, actual all-record balance totals and the customer's work orders.
4. Support `lead`, `pending_install`, `ready` and `closed` as commercial labels,
   with existing customers defaulting to an explicit `existing` label. Stage
   changes are audited and optimistic. They are informational in this release;
   billing/access actions continue through the established controls.
5. Offer plan-derived policy defaults with billing initially disabled, leaving
   enrollment, first billing date and enabling automatic billing explicit.

### Acceptance checks

- Owner/Admin central writes only; no branch crossover or edge-side catalog,
  stage or service creation.
- Concurrent request retries create one planned service and one snapshot;
  changed replay payloads fail.
- Plan archive/edit does not change existing service fee, policy, paid expiry,
  immutable snapshot or posted invoice.
- Customer detail queries every relation by both branch and customer; safe
  policy fields never include encrypted or plaintext passwords.
- Balance totals cover all customer invoices, independent of bounded detail
  lists. No probes run in a customer detail request.
- Informational stage changes create no invoice, payment, activation command or
  internet-time credit.

Defer global bulk repricing, proration, autopay, tax/refund rules, subscriber
self-service and consolidated cross-branch billing until each has a dedicated
business rule, migration and verification contract.

## Implementation mapped to the research

The owned backend change is `tools/isp-crm.js`, with verification in
`test/isp-crm.test.js`. It implements the branch catalog, immutable sold-plan
snapshot, customer workspace and informational commercial stages above. A
service quote carries the displayed plan revision; a changed catalog revision
must be reviewed before the service can be created. Previously accepted request
IDs continue to return their original service even after later plan edits or
archive. Customer workspace results include only public policy fields and the
current policy revision's actual gateway-command result, keeping reconcile
errors distinct from activation failures.

The native test contract covers concurrent requests, optimistic edits,
cross-branch and edge-write rejection, no financial/access side effects,
customer lookup beyond the global 1,000-row list, full totals with bounded
invoice lists, immutable snapshots and credential redaction. Passing evidence
is recorded by the integrated release verification; this research note itself
does not assert that those runtime checks were executed.
