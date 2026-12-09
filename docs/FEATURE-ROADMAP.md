# Feature roadmap

## Independent gateways with central management and optional RADIUS

Accepted: 2026-12-05. Status: planned; multi-gateway synchronization and central RADIUS integration are not implemented by this document.

### Required behavior

Every VendoOS gateway remains a complete local system. A central-server, RADIUS, VPN, or inter-site connection failure must not prevent local coin purchases, local-account authentication, local voucher redemption, or continued use of locally authorized paid time. A site still needs a working local ISP connection to deliver internet access.

Central services coordinate shared accounts, cross-site roaming, policies, and consolidated reports. They are optional dependencies for local operation. Customer internet traffic exits through the site's own WANs, without passing through the central server.

| Gateway owns | Central system coordinates |
| --- | --- |
| Local PostgreSQL and durable transaction ledger | Consolidated accounting and site reports |
| Local accounts, vouchers, coin credit and session enforcement | Shared identities and roaming allowances |
| Portal, station control, DHCP, firewall, QoS and multi-WAN | Versioned policy distribution and fleet visibility |
| Local administration, backups and recovery | Site enrollment, operator scopes and audit history |
| Durable synchronization outbox and retry state | Duplicate-safe event ingestion and reconciliation |

Keep the existing local authentication path. Add local FreeRADIUS only where required for supported NAS or AP integration; a gateway must never fall back to unrestricted access when central RADIUS times out. The local PostgreSQL service remains a gateway dependency and requires its own recovery procedure.

### Financial and session ownership

- Each gateway and station has a stable identifier independent of DHCP WAN addressing. Use authenticated outbound VPN connections and per-gateway credentials.
- Persist each accepted local purchase and its outbox event in the same local database transaction. Acknowledge successful credit only after durable commit; central upload is outside the coin-credit request path.
- Give every financial event a globally unique identifier, origin gateway, local sequence, station reference, rate version and originating timestamp. Preserve the event ID across retries. Central ingestion enforces uniqueness and acknowledges durable receipt.
- Keep immutable purchase, grant, consumption, refund and correction records separate from mutable session state. Use integer amounts and durations. Do not resolve financial conflicts by last-write-wins replacement of a balance.
- Local credit is spendable only at the owning gateway until an explicit reconciled transfer occurs. Accounts and identifiers are scoped to their issuer where necessary to avoid collisions.
- Shared credit requires an atomic reservation or transfer from central ownership to one gateway. Offline allowance is deducted from central spendable credit before the gateway can use it. Concurrent requests at different gateways cannot reserve the same credit.
- A disconnected gateway may continue spending its assigned allowance. Unused reservations cannot be reassigned merely because a heartbeat expires: reconcile and prove release, or enforce a previously agreed fenced expiry that the gateway also obeys. Handle clock uncertainty conservatively.
- Bind vouchers eligible for offline redemption to their issuing gateway. Unrestricted cross-site voucher redemption requires central authorization; cached voucher lists alone cannot prevent double redemption.
- Define paid-time semantics for running sessions, pause, restart, expiry and transfers. Use monotonic elapsed time while running, durable checkpoints, and an explicit reboot-recovery rule so reconnection or replay cannot grant time again.

### Outage and reconnection policy

| Condition | Behavior |
| --- | --- |
| Central connection unavailable | Local accounts, local vouchers and local coin purchases continue |
| Existing local paid session | Continue under local time and access enforcement |
| Shared customer has a reserved site allowance | Allow access within that allowance and policy |
| Shared customer has no site allowance | Offer local purchase or local voucher; do not authorize unreserved shared credit |
| Event upload fails | Retain committed events durably; retry with backoff and jitter |
| Connection returns | Replay with original identifiers, reconcile ownership, and expose exceptions |
| Outbox storage approaches capacity | Alert locally; never discard unacknowledged financial events; stop accepting new purchases before durable storage becomes unavailable |

Local operation should use the same ownership rules whether the central link is up or down. Central timeout must not trigger a second independent authorization path that spends the same balance again. Recovery should tolerate duplicate, delayed and out-of-order delivery without requiring synchronized wall clocks for event ordering.

Keep local accounting and financial records as distinct streams. RADIUS Start, Interim-Update and Stop messages describe sessions, not coin-payment receipts. Identify a session using gateway identity, a boot/incarnation identifier and a session ID; reconcile cumulative counters without adding retransmitted totals twice. Report stale or unfinished sessions explicitly.

### Admin experience

- Sites: gateway identity, VPN and central connectivity, software version, WAN health, stations and last contact.
- Synchronization: pending-event count, oldest pending event, last successful sync, reconciliation errors and retry status.
- Accounts: local/shared ownership, site allowances, active sessions and transfer history.
- Accounting: site/session usage with last-report timestamps and stale-session indicators.
- Finance: local versus synchronized totals, sales by station/site, seller commissions and collector settlements. Label central reports incomplete while sites have unsynchronized events.
- Policies: local operation enabled by default, optional bounded offline roaming allowances, site voucher scope and versioned configuration status.
- Recovery: local admin access remains available; centrally issued changes use the existing serialized network-change coordinator and retain safe confirmation/rollback behavior.

Use scoped enrollment credentials, revocation, audit records and a private management transport. Do not expose PostgreSQL directly to remote gateways or embed central credentials in ESP firmware. Retain the last successfully applied configuration during central outages.

### Delivery milestones

1. **Site identity and contracts:** gateway enrollment, ownership model, event schema, account/voucher namespace, migration and rollback plan. Preserve existing single-gateway behavior.
2. **Durable synchronization:** transactional outbox, duplicate-safe central ingestion, retry/acknowledgment and local/central synchronization status. No remote shared-balance spending yet.
3. **Central management and accounting:** scoped site reporting, configuration versions, session reconciliation and optional RADIUS adapter. Central outages do not enter the local coin-credit path.
4. **Controlled roaming:** atomic reservations, site-bound offline allowances, explicit transfers, disconnect acknowledgment and fenced reservation release.
5. **Two-site pilot:** validate outages, restarts and reconciliation before enabling additional gateways. Add central redundancy after correctness is established.

### Release acceptance checks

- Disconnect VPN and central services while leaving local internet available: local login, new coin credit, local voucher redemption, paid sessions, local admin and WAN failover continue.
- Measure local coin-credit latency with central services healthy, slow and unreachable; central timeout must not delay the local credit acknowledgment.
- Restart a gateway after local commit but before upload, and after central commit but before acknowledgment: each purchase is credited exactly once and survives recovery.
- Replay duplicate/out-of-order events and RADIUS updates: financial totals and consumed time remain correct.
- Attempt simultaneous redemption and shared-balance use at two sites: reserved credit and vouchers cannot be spent twice.
- Test reservation expiry during a network partition and clock changes; stale gateway activity cannot consume reassigned credit.
- Confirm site outages and stale sessions appear in central reports without falsely marking old data current.
- Restore gateway and central backups in isolation; replay cannot duplicate previously accepted financial events, invalidate ownership, or revive spent vouchers.
- Verify revoked gateways cannot upload unauthorized events or receive new allocations, and site-scoped users cannot access another site's private data.
- Test queue/storage limits and reconnection bursts without starving local portal, coin processing or PostgreSQL connections.

This is the agreed development scope, not a claim of deployed functionality. Implementation and release verification must be tracked against the milestones above.

## v0.12.0 implementation update

Recurring monthly prepaid billing, versioned gateway activation acknowledgements, read-only HSGQ/VSOL SNMP monitoring with model OID mapping, and private PAP/CHAP RADIUS subscription roaming are implemented. This is PPPoE monthly subscription roaming with bounded leases, not a shared prepaid coin wallet or seamless layer-2 handoff. Existing financial ownership rules above still apply. See [ISP operations](ISP-OPERATIONS.md), [billing](ISP-BILLING.md), [monitoring](ISP-MONITORING.md), and [RADIUS setup and limits](ISP-RADIUS.md).
