# Guided device diagnostics and linked alerts

Device diagnostics read existing management status, DHCP leases, ACS cache, customer connection records and incident findings. GET requests do not ping, reconnect, reboot, change billing or submit an ACS task.

## API

All routes use `/api/admin/isp/<route>?branch=<UUID>` and the existing ISP session and CSRF checks.

| Route | Method | Purpose |
|---|---|---|
| `device-diagnostics` | GET | Pass `device=<UUID>`, or `service=<UUID>` / `customer=<UUID>`. Returns scoped device, `checks`, linked incidents, selected connection evidence and refresh permissions. A service without a linked ONU still returns management, billing, session and fiber checks. Multiple linked ACS devices require selecting one. |
| `diagnostic-refresh` | POST | `{device_id, expected_revision, request_id}` queues the existing fixed TR-069 refresh operation. It uses the normal encrypted task queue, idempotency and pending/uncertain-operation fence. It does not assert an immediate CPE response. |
| `device-alert-policy` | GET | Returns branch policy, collector timestamps and configure permission. Global batch counts are limited to administrators. |
| `device-alert-policy` | POST | Owner/admin only, with `expected_revision` and all policy fields. Edits are revision fenced and central-mode only. |

Owner/admin/technician roles can read diagnostics for their assigned branch. Other-branch device/customer/service references are rejected. Technicians do not receive global management VLAN/gateway configuration. An administrator may inspect an unassigned discovered device without receiving unrelated customer records.

Policy defaults are `enabled:true`, `missed_multiplier:3`, `min_delay_seconds:300`, `boot_threshold:3`, `boot_window_seconds:3600`, with initial revision `0`. Bounds are 2–10 expected-inform multiples, 60–86,400 seconds minimum missed-contact delay, 2–20 observed uptime resets, and a 300–86,400 second reset window. Disabling alerts resolves this branch's existing TR-069 findings without changing equipment or access.

Checks use `good`, `warning`, `failed` or `unknown`, each with a summary, observation timestamp and suggested next action. DHCP/static addressing, last ACS contact, billed access, subscriber session and end-to-end internet service remain distinct. No DHCP match is unknown because static management addresses are valid. An unrecognized numeric OLT status is unknown. The response always reports `internet_verified:false`.

## Linked findings

The existing support incident worker calls the bounded device alert collector under its existing database transaction and advisory lock. No additional worker or separate incident system is introduced. Each tick visits up to 500 assigned devices using a persistent UUID cursor. State writes use a bulk PostgreSQL upsert.

Expected-inform alerts are evaluated only when the ACS collector is enabled, has a recent successful page, and the selected device cache is current for the fleet sweep size. An unknown expected inform interval or delayed collector does not establish a device outage. Collector failure marks existing device findings as delayed instead of resolving them or opening new failures.

Repeated resets are based on newer, timestamped uptime observations that decrease by more than 30 seconds while a newer inform is present. Duplicate cache polls do not add resets. The bounded window stores at most 64 observation timestamps and resets when the branch/service assignment revision changes. This detects observed counter resets; it does not determine a physical power or firmware cause.

Findings use the existing `isp_incidents` table with source type `tr069`. Their impact contains the assigned service and customer IDs. A fresh upstream OLT poll-failure finding, or fresh gateway finding, may become the parent. Delayed upstream telemetry does not suppress a known device finding. Correlation groups observations without proving causation. When an upstream finding clears, child findings remain until their own evidence recovers.

Unlinking/reassigning a device resolves the old assignment's findings. A fresh contact resolves a missed-inform finding; reset findings resolve as their time window expires. Existing support tickets can reference the incident through the current ticket workflow. No external messages or automatic device/billing actions are sent.

## Storage and verification

`isp_device_alert_policy` stores branch policy and its revision. `isp_device_health_state` stores only assignment identity, safe cache/uptime timestamps and reset timestamps. `isp_device_alert_runtime` stores cursor and sweep progress. These tables contain no subscriber/WiFi secrets or raw provider documents.

`test/isp-device-diagnostics.test.js` has pure boundary, timestamp, deduplication, DHCP and OLT-status checks. With a dedicated `TEST_DATABASE_URL`, its random private schema checks scoped read-only diagnostics, no-ONU service guidance, finding lifecycle, collector delays, uptime windows, OLT grouping, bounded cursor progress, reassignment, task retry, policy concurrency and edge restrictions. All equipment observations are fictional; these tests do not establish physical ONU interoperability or internet access.
