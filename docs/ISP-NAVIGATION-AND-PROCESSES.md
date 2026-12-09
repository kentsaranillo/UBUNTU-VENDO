# ISP navigation and operating processes

This guide describes the ISP navigation and operating workflow. It changes no financial rules and makes no standards certification claim.

TM Forum describes eTOM as a common process vocabulary connecting business activities and their information. Its published process diagrams group operations into Fulfillment, Assurance and Billing. We use these ideas to organize connecting customers, maintaining service and collecting payment. The mapping below is our design choice, not a formal conformance assessment. Sources reviewed December 9, 2026: [eTOM overview](https://www.tmforum.org/oda/business-architecture/process-framework-etom), [published process diagram, page 5](https://www.tmforum.org/wp-content/uploads/2025/06/eTOM-24.0_Conformance_Mapping_Template-JioChargeIT-ODA-C-TMFC029-VFRF-1.pdf#page=5).

TM Forum describes eTOM and ITIL as complementary approaches to service delivery and support. This supports connecting customer requests, network faults and repair work while preserving their responsibilities. It does not establish that this application implements ITIL. [Relationship to ITIL](https://www.tmforum.org/business-process-framework/relationship-to-itil/).

## Find the task

Keep ISP work separate from Vendo. Select the branch before editing; branch scope applies to every list, detail and action. Use five primary destinations with Setup separate.

| Destination | Subsections | Purpose |
|---|---|---|
| Today | Action queues and current evidence | Find pending installations, unpaid terms, failed activation and reported faults; open the source record to act. |
| Customers | Customer list and customer pages | Find a person, start a connection and follow that person's services. |
| Billing | Invoices · Payments · Recurring billing · Reports | Inspect charges, record or reconcile receipts, configure explicit service billing policies and review totals. |
| Network | Health · Fiber plant · Outages | Inspect gateway/OLT observations, physical assignments and reported disruption. |
| Operations | Work orders · Support · Inventory | Assign field work, answer requests and track material custody. |
| Setup | Service plans · Branches and staff · Gateway enrollment · RADIUS and roaming | Configure authority and service delivery away from routine customer tasks. |

A selected customer opens its own page. Hide the main customer table while it is open. Show the customer name, account reference, branch and Back to customers action. Preserve the list search/filter on return. Customer tabs are Summary, Services, Billing, Work and Support. These expose the same records as the main destinations, rather than parallel editing systems.

## Connect a customer

1. Under Customers, choose New connection. Record contacts, select a plan and gateway, and assign the installation job. The quote retains its original plan terms. This does not create paid access.
2. Under Operations → Inventory, receive stock, then issue material to that exact work order. Serialized equipment needs a unique serial. Issuing material records custody without adding a customer charge.
3. Under Network → Fiber plant, reserve the customer's ONU and specific NAP port. Record the circuit as connected only with technician evidence. An assignment alone does not prove ONU operation.
4. Under Operations → Work orders, start installation, complete its checklist and record completion notes. This records technician evidence without settling invoices or enabling internet.
5. Under Billing → Recurring billing, explicitly configure service credentials, dates and access policy. Review the generated invoice, then record or reconcile its payment under Payments. Partial payment does not purchase a complete recurring term.
6. Inspect activation. An eligible paid term produces a versioned command; confirmed gateway application requires its acknowledgment and fresh gateway evidence. Independently verify the ONU through a qualified equipment adapter when available.

Reuse the customer, service, work-order, invoice and circuit identifiers at every handoff. Link to existing records instead of recreating them. Retry an unfinished request with its original request identifier to avoid duplicate stock movements, payments or orders.

## Keep service working

Open the customer's request under Support, relate it to the existing service and inspect Network → Health or Outages for shared causes. Create a repair work order when field work is needed. Issue replacements to that job and return only material previously issued to it. Update the customer-visible response after repair; internal notes remain private. Resolving a support request and closing an outage require separate evidence.

Connecting service corresponds to Fulfillment, investigating and repairing trouble to Assurance, and charging/receipting to Billing. Destinations are work locations: installation crosses Customers, Operations, Network and Billing.

## Read statuses correctly

- Invoice paid: the ledger records the full invoice amount. This does not prove internet works.
- Gateway access confirmed: the current eligible command was acknowledged and cached gateway evidence is fresh. This does not prove an individual subscriber session or ONU is online.
- ONU verified: qualified device read-back confirms equipment state. A checklist, reserved port, gateway heartbeat or unknown model cannot supply that proof.
- Installation complete: the technician recorded required checklist evidence. This does not imply payment or activation.

Show saved, applying, applied, failed and stale/unknown states where relevant. Name the measured gateway/device and show evidence timestamps. Avoid one green Online badge for the entire customer.

## Build and release changes

1. Define the operator task, outcome and failure case, including existing customer/service records it reuses.
2. Define states, data ownership, permissions, branch boundaries, retries and immutable history. Central records own commercial changes; gateways enforce accepted commands and absolute expiry locally.
3. Agree API fields, revisions, idempotency keys and safe public data. Exclude credentials and internal notes from public read models.
4. Build the UI around the task, with a clear primary action, readable tables, useful empty/error states and a route back to its source record.
5. Run native PostgreSQL tests for transactions, concurrency, authorization, retries and financial boundaries. Run browser tests for complete workflows and responsive layouts. Mock merchant/equipment calls in QA; software rehearsals do not prove physical provisioning.
6. Stage the integrated build and inspect screenshots and representative workflows without production charges or test customers.
7. Confirm a restorable backup, deploy the verified build, then verify version, migrations, workers, permissions and existing customer/coin service. Record the outcome and use the tested recovery process if verification fails.

Navigation changes retain existing financial rules and state transitions. A screen is complete when staff can find the correct record, understand its evidence, perform an authorized action and verify its result.
