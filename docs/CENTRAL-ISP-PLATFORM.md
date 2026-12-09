# Unified billing, NMS and FTTH platform

Target architecture · 2026-12-09 · First implementation available; see the status section and ISP operations guide.

## Purpose

One organization manages customers, billing, network operations and fiber assets across many areas, branches and independently operating gateways. A customer may have more than one service, at different addresses or branches, under one billing account. Customer internet exits through the serving branch's WANs.

This design extends the independence and synchronization rules in [FEATURE-ROADMAP.md](FEATURE-ROADMAP.md). Existing VendoOS IPoE/PPPoE, local PostgreSQL, coin accounting, network-change coordination and telemetry remain the gateway foundation. Cross-gateway synchronization, central billing and OLT adapters are proposed here; their presence in this document does not mean they are implemented.

## Topology

```mermaid
flowchart TB
  Staff[Owner, billing staff, NOC and field technicians] --> UI[Central dashboard and API]
  UI --> Billing[Customers, subscriptions, invoices and ledger]
  UI --> NMS[Monitoring, incidents and configuration jobs]
  UI --> FTTH[Fiber inventory, map and work orders]
  Billing --> DB[(Central PostgreSQL / PostGIS)]
  NMS --> DB
  FTTH --> DB
  UI --> Sync[Authenticated gateway sync and command service]
  Sync <-->|Outbound VPN and authenticated API| A[Branch A gateway and local PostgreSQL]
  Sync <-->|Outbound VPN and authenticated API| B[Branch B gateway and local PostgreSQL]
  A --> AUsers[Local IPoE, PPPoE and vendo customers]
  B --> BUsers[Local IPoE, PPPoE and vendo customers]
  A --> WAN_A[Branch A internet uplinks]
  B --> WAN_B[Branch B internet uplinks]
  A --> CollectA[Branch collector / device adapters]
  B --> CollectB[Branch collector / device adapters]
  CollectA --> OLT_A[OLT, ONUs, switches and APs]
  CollectB --> OLT_B[OLT, ONUs, switches and APs]
```

## Organization and identifiers

- Organization → region/area → branch/site → gateways. Keep branch and gateway separate: a branch can operate several gateways, and an address change does not change gateway identity.
- Organization-wide customer ID → billing account → one or more service subscriptions. Each service has its installation address, branch, gateway binding, plan and technical circuit.
- Use global UUIDs for central/synchronized entities. Preserve existing local integer IDs as a mapping `(gateway_id, local_type, local_id)` during migration.
- Every operational record carries organization and branch scope. Gateways, telemetry, sessions, transactions and commands also carry gateway identity where relevant.
- Enforce access scope on the server and database queries. Global owners see all branches; branch managers, collectors, sellers and technicians receive explicit branch/module permissions.

## Ownership boundaries

| Domain | Central authority | Branch responsibility |
| --- | --- | --- |
| Customer identity | Customer, billing account, service contract and assignment | Cached assigned identities and local device/session bindings |
| Billing | Invoices, journal/ledger entries, allocations, adjustments and payment-provider reconciliation | Durable local cash/coin receipts and upload queue |
| Access | Versioned service policies, plan and subscription validity | Local authentication, expiry enforcement, shaping and session accounting |
| FTTH | Authoritative assets, topology, port/core reservations and installation orders | Device observations, assigned work orders and field survey updates |
| NMS | Consolidated inventory, incidents, correlation and history | Independent polling, cached measurements and outage detection |
| Configuration | Desired version, approval and audit history | Validation, serialized safe apply, result reporting and rollback |

A payment, a network session and an ONU observation are different records. Do not infer payment from accounting traffic, or erase receipts when deleting an access record.

## Billing behavior

1. A billing account groups one or more subscriptions. Each subscription has its own serving gateway, address, technical profile and billing schedule. Consolidated invoices may list multiple services.
2. Posted financial entries are append-only. Corrections use reversals or adjustments. Store money in integer minor units. Keep invoices, payments and their allocation separate so partial payments, deposits and credits are explicit.
3. PayMongo payments are confirmed through verified, deduplicated provider events. A browser return page does not activate service by itself. The same provider payment cannot be allocated or credited twice.
4. A confirmed payment updates the central ledger and queues a versioned service entitlement. The gateway applies it and reports success. The UI distinguishes **Payment received**, **Activation pending**, **Active** and **Apply failed**.
5. Local cash/coin acceptance commits the receipt, local access grant and outbox event together before acknowledging success. The receipt ID survives retries. Central ingestion enforces uniqueness and commits before acknowledging delivery.
6. Central balance/credit has one spending owner. Cross-site prepaid use requires a reservation or explicit transfer. Offline voucher redemption stays issuer-bound unless credit was reserved for the destination gateway in advance.
7. Reports identify unsynchronized branches and distinguish posted central totals from provisional local receipts. Branch disconnection must not silently make totals look complete.

## Offline branch operation

The central database is not an authentication dependency for an already provisioned local service. Each gateway stores its assigned accounts, credentials, profiles, paid validity, local ledger and durable outbox in local PostgreSQL.

- During central/VPN failure, existing valid access and authorized local sales continue through working local WANs.
- Policies retain a defined validity/expiry. Central loss does not create unlimited paid time. Any grace allowance is bounded and configured by service type.
- Central payments cannot reach an isolated gateway until synchronization resumes. Show activation as pending; do not claim instant activation across a failed link.
- A central suspension cannot take effect at an isolated gateway immediately. Short policy leases or bounded offline validity are required where stronger revocation guarantees are needed. Display the pending/stale state to staff.
- Offline field staff can collect surveys and complete assigned work records. Reserving shared ports, ONUs or fiber cores requires central confirmation, or an exclusive allocation issued before going offline.
- Shared credit reservations cannot be reassigned because a gateway heartbeat went stale. Reconcile release or use fencing/expiry rules enforced by both sides.

## Synchronization and accounting

Use transactional outboxes at both central and gateway databases. Start with PostgreSQL-backed background jobs and at-least-once delivery; do not assume the network delivers an event once.

Each event includes `event_id`, `organization_id`, `branch_id`, `gateway_id`, local sequence, entity ID, schema version, occurrence time, receipt time and policy version where relevant. Financial and accounting streams use separate event types and reconciliation rules.

Central ingestion deduplicates by event ID. Sequence gaps and out-of-order events are visible. A command includes target gateway, command ID, expected configuration version, expiry and desired result. Duplicate commands return the stored result. Expired commands are rejected, and configuration goes through the existing gateway change coordinator.

Sessions use `(gateway_id, boot_id, session_id)` rather than a locally unique session number alone. Reconcile cumulative byte/time checkpoints without adding retransmissions again. Unclosed sessions are stale/unfinished, not automatically connected forever. RADIUS accounting is an adapter into this session model, not a financial receipt source.

Local RADIUS can support NAS/AP equipment that requires RADIUS. Existing local IPoE/PPPoE authentication remains usable independently. RADIUS Disconnect/CoA should be issued only through the appropriate device adapter and acknowledged explicitly.

## FTTH model and provisioning

Track OLTs, PON ports, ONUs/ONTs, ODFs, feeder/distribution/drop cables, individual fiber cores, splice closures, splitters, NAP/FAT ports, poles, cabinets and installation locations. Model connectivity as port/core relationships rather than a flat device list.

An example service path is:

`OLT PON → ODF → feeder core → splice closure → splitter → NAP port → drop cable → ONU → customer service`.

Link pole survey records to coordinates, municipality, barangay, pole code, cable type, attachment count, cooperative acknowledgment and remarks. Link cable spans to their supporting poles. Preserve raw survey observations separately from approved inventory changes.

The installation workflow is **Survey → Reserve resources → Assign technician → Register/authorize ONU → Apply service VLAN/profile → Bind IPoE or PPPoE account → Verify optical levels and session → Activate billing → Customer acceptance**.

Reserve ONU serials, ports and fiber cores transactionally. A failed provisioning job keeps its audit/result and does not make a resource available until the physical/device state is reconciled. Vendor-specific OLT commands belong in versioned adapters with tested rollback behavior.

## NMS and incident handling

Poll near the devices through branch collectors. Send cached observations to central; opening a dashboard must not launch an OLT query or network probe. Scope every observation to its device and measurement time. Keep raw short-term samples and longer-term aggregates using bounded retention.

Observe gateway/WAN state, latency, loss, interface rates/errors, CPU/RAM, subscriber sessions, OLT/PON state, ONU optical measurements and link events where supported. Device management capabilities vary by model: use supported SNMPv3, vendor APIs/NETCONF, and CPE TR-069/USP adapters rather than assuming one protocol works on every OLT/ONU.

Correlate upstream failures. A PON-port outage affecting many ONUs should produce a parent incident with affected subscribers, not hundreds of unrelated tickets. An equipment outage and a billing suspension remain distinct states. Suppress duplicate alerts without hiding affected customers.

## Dashboard design

Persistent top bar: **organization/branch/gateway selector, global search, synchronization status and user**. Carry the selected scope through tables, charts, exports and action dialogs. Show the target branch/gateway before any write.

Main navigation: **Overview · Customers · Billing · Network · FTTH · Work orders · Reports · Settings**.

- Overview: six concise metrics, branch health table, incidents, collections and branch sync freshness.
- Customer/service drawer: bill and payment history, service status, gateway session, ONU/PON/optics, physical path and support history together.
- Billing: due/overdue invoices, collections, unapplied payments, activation failures and reconciliation.
- Network: branch/gateway status, WANs, subscriber sessions, devices and incidents.
- FTTH: map plus inventory tables, topology trace, available resources and installation progress.
- Use compact tables, saved filters, icon actions with hints and side drawers. Mobile pages show a prioritized column set or a contained horizontally scrollable table. Use **Unknown/Stale** separately from **Offline**, and distinguish desired, applying, verified and failed state.

## Initial implementation architecture

Build a modular central application with explicit domain modules and background workers, one central PostgreSQL database, and PostGIS for fiber geography. Keep branch PostgreSQL instances independent. PostgreSQL-backed outbox/job tables are sufficient initially; add a broker or separate metrics store when measured load justifies it.

Use HTTPS for the central dashboard/API and an authenticated private management transport with outbound gateway enrollment and rotating per-gateway credentials. WAN DHCP changes must not change gateway identity. Keep customer internet traffic local. Local captive portals can retain their existing deployment behavior.

Keep device credentials in a protected secret store, never in browser responses or ESP firmware. Authorize every branch/gateway operation server-side, retain audit trails, sign/version access-policy packages, and test central/gateway backup restores including credential keys and deduplication state.

## Delivery sequence and acceptance

1. Organization, branches, gateway enrollment, scope/RBAC and one read-only multi-site dashboard.
2. Durable event sync, scoped session accounting, acknowledgments, replay tests and consolidated reporting.
3. Customer/services, central billing ledger, payment reconciliation and gateway activation/suspension acknowledgments.
4. NMS collectors, inventory, vendor adapters and incident correlation.
5. Fiber inventory/map, reservations, installation workflows and controlled device provisioning.
6. A two-branch pilot: central outage, gateway restart, duplicate/out-of-order delivery, payment-before-link-recovery, clock uncertainty, failed configuration rollback, key recovery and full restore rehearsals.

Acceptance requires local coin-credit/authentication latency to remain independent of central availability; no duplicate financial posting or credit spending; correct scope enforcement; stale-site visibility; reservation safety; and a complete customer-to-ONU-to-fiber-path-to-gateway trace.

Before building vendor adapters, inventory branch count, peak subscribers, gateway types, OLT/ONU vendors and firmware, management protocols, existing billing data and fiber survey formats. These determine adapter compatibility and deployment sizing; they do not change the ownership and offline-safety rules above.

## Standards references

- [RADIUS Accounting — RFC 2866](https://www.rfc-editor.org/info/rfc2866/)
- [RADIUS Dynamic Authorization — RFC 5176](https://www.rfc-editor.org/info/rfc5176/)
- [Broadband Forum USP / TR-369](https://usp.technology/specification/)

## Implementation status — v0.15.0

Branch enrollment/synchronization, recurring billing/activation, read-only monitoring and private RADIUS are implemented. Research-led plan catalogs, customer workspaces, structured field jobs, support/SLA queues, correlated incidents, fiber reservations and the separate customer payment/support portal extend the operational workflow. Model-specific production OLT writes remain unqualified until real hardware/firmware access is verified. This document remains the full target architecture; its later stages are not all delivered. See [ISP operations](ISP-OPERATIONS.md) for the exact available functions, enrollment procedure and remaining work.
