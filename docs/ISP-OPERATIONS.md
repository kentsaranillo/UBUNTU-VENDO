# Central ISP workspace — v0.15.0

Open **Admin → ISP platform**. The central workspace runs beside the existing
gateway on the first server. Existing coin portals, paid sessions, DHCP, PPPoE,
IPoE, WAN workers and shaping retain their local operation.

## Available now

- Branches with stable UUIDs, area labels and explicit staff assignments.
- Customer and service inventory, including multiple services per customer.
- Branch plan catalog with frozen sold-service terms, customer workspace and informational commercial stages.
- Posted PHP invoices, partial/manual payments, outstanding/overdue totals and
  an immutable debit/credit journal. Monetary values are integer centavos.
- Gateway enrollment with a credential displayed once, hashed credential
  storage, revocation, heartbeat freshness and cached subscriber/WAN telemetry.
- Durable receipt outbox captured in the same PostgreSQL transaction as a new
  sale. Central ingestion deduplicates event IDs and per-gateway sequences.
- FTTH asset inventory, coordinates, unique port/core assignments, downstream
  loop rejection, editable asset records and explicit port release.
- Pole survey printing: pole code, municipality, barangay, cable type, total
  attachments, cooperative acknowledgement, remarks and coordinates.
- Service-linked installation/repair work orders, schedules, priorities, operator checklists, completion gates and revision/audit history.
- HSGQ/VSOL read-only SNMP system/interface monitoring, configurable model OIDs, optical/ONU metric alerts and cached freshness.
- Monthly prepaid billing, explicit policy enrollment, partial-payment protection, versioned activation/suspension and gateway apply acknowledgements.
- Private FreeRADIUS PAP/CHAP authentication, accounting and bounded PPPoE subscription roaming.
- Scoped support tickets, public replies/private notes, assignments, SLA targets and deduplicated in-app escalations.
- Background incident correlation with delayed/unknown source states, parent grouping and mapped customer/service impact.
- Exclusive service/ONU/NAP reservations, circuit traces and explicit provisioning readiness.
- Separate customer account portal with own invoices, payments, services, support and password/session controls.
- Hosted GCash/Maya invoice checkout with signature verification, idempotent ledger allocation and financial-review reconciliation.

The initial `MAIN` branch and this server's gateway are created once. No
customers, invoices, payments, OLT readings or historical sales are invented.
Customer billing records are branch-owned in this first implementation.

See [support and customer portal](ISP-SUPPORT-AND-PORTAL.md),
[invoice checkout](ISP-INVOICE-CHECKOUT.md), and
[physical circuits and provisioning readiness](ISP-PROVISIONING.md). Live OLT
write adapters remain blocked until exact hardware/firmware and access are verified.

## Staff access

Owners and administrators can manage every branch. Create other administrator
users under the existing team-access screen, then assign them using
**ISP platform → Branches & access → Assign staff**. Technicians can manage
assigned branches' fiber inventory and work orders; viewers cannot write.
Sellers and collectors keep their existing dedicated functions and cannot
access this new workspace. Assignments apply to ISP endpoints; existing local
gateway module permissions retain their current behavior.

See [customer and installation workflow](ISP-CUSTOMER-WORKFLOW.md) and the
[ISP platform research](ISP-RESEARCH-AND-BUILD.md) for the new catalog/workspace flow.

## Billing rules

Invoice and payment references are unique within a branch. Repeating an
identical request returns the original record. Reusing a reference with changed
details fails. Concurrent payment requests lock the invoice before allocation;
the total cannot exceed its balance. Posted payments and journal records
cannot be changed or deleted through ordinary database DML.

GCash/Maya selections in the manual receipt form are **manual verified receipts**.
That form does not start a PayMongo checkout. Customer online
invoice checkout verifies its own provider notification before posting a payment.
Existing vendo voucher checkout remains separate. Do not record manual funds
until actually confirmed.

Monthly jobs create invoices only for explicitly enrolled service policies. A full payment advances the contiguous paid term and queues activation; partial payments do not activate. The gateway must apply its subscriber configuration before the service displays Active. A failed apply remains visible and retries. Grace requires a previously paid term and never gives the first unpaid term free access.

See [automatic billing](ISP-BILLING.md), [OLT monitoring](ISP-MONITORING.md), and [RADIUS and roaming setup](ISP-RADIUS.md). Taxes, credit notes/refunds, cross-branch consolidated invoices and model-specific OLT write provisioning remain outside these workflows.

## Enroll another gateway

Use **ISP platform > Gateway setup** on the controller to enable a private HTTPS
listener, then enroll the branch under **NMS**. Copy its one-time JSON bundle and
paste it in the branch gateway's **Gateway setup** screen. A background identity
check must succeed before the branch role is applied. See [branch onboarding and
recovery](ISP-ONBOARDING.md) for the complete procedure.

Pending receipt and RADIUS accounting events remain local during an outage or
manual pause. The worker retries after recovery; duplicate deliveries are
idempotent. Enrollment identity is immutable. Rotate the existing gateway token
rather than creating a replacement gateway for the same queued records. There
is no automatic ownership reassignment or historical receipt backfill.

## Monitoring and vendor limits

Gateway heartbeat, source measurement freshness and interface quality are
different states. A reporting gateway can have stale subscriber/WAN samples.
The GUI reads cached values and never runs network probes itself.

Overview and Reports show branch reporting coverage. A gateway heartbeat older
than 45 seconds is delayed; never-connected gateways and older firmware without
queue counts remain unknown. Reported receipt/accounting queues are reduced by
unique IDs accepted in the same batch transaction. A fresh zero queue means no
backlog was reported in that sample; it does not prove that historical sales
were imported. Revoked gateways are excluded from current coverage while their
imported history remains in totals. Delayed queue counts are historical, and
quarantined accounting is listed separately under RADIUS. Posted subscription
invoices/payments are separate from imported coin-sale receipts.

HSGQ/VSOL profiles use standard read-only system and IF-MIB polling. Optical and ONU metrics use administrator-supplied numeric OIDs with scale/enum mappings. An unsupported OID is shown as unsupported; no vendor value is invented. SNMPv3 authPriv is supported; legacy v2c is optional. Direct OLT write provisioning is not performed.

## Data and recovery

All `isp_*` records are in the existing PostgreSQL database and included in its
database backups. Managed branch credentials are encrypted; preserve the gateway's
subscriber encryption key and the controller's `isp-sync-tls` certificate/private
key directory with its protected data. Restore validation rejects missing or
mismatched identities. Legacy environment credentials still need a separate
protected copy of the root-only environment file.
Receipt imports are a separate reporting stream, never a second subscription
payment. Local sale IDs are qualified by stable gateway IDs.

Large tables display the latest 1,000 records, asset inventory up to 2,000 and
port assignments up to 3,000 per branch. Outstanding/overdue and imported-sale
totals are database aggregates over all records. This initial workspace needs
pagination before larger inventories are managed from the GUI.

See [the full architecture and remaining rollout](CENTRAL-ISP-PLATFORM.md) and
[the independent-gateway acceptance rules](FEATURE-ROADMAP.md). Shared prepaid coin-wallet roaming and model-specific OLT write provisioning remain separate future stages. This release provides monthly PPPoE subscription roaming; IPoE and coin vouchers remain gateway-bound.
