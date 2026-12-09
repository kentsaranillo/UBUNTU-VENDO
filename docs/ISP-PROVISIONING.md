# Fiber circuits and provisioning readiness

The FTTH workspace records a real customer service, its ONU serial, NAP port and
PON reference. A physical attachment is an inventory record; marking it connected
does not authenticate a subscriber, activate billing or prove that an ONU is online.
Those outcomes remain in the existing billing/activation/monitoring pipelines.

## Reservations and circuit history

Configure a NAP's inventory `details.port_count` as an integer between 1 and 4096
before reserving a port. Technicians and administrators with branch access can
reserve or connect an ONU to a service in that branch. The service supplies the
customer ID; the caller cannot substitute another customer. ONU and NAP asset
types are checked, and all references must belong to the selected branch.

Active reservations have database-enforced exclusive service, ONU asset, normalized
ONU serial and NAP/port ownership. Serial normalization removes spaces, colons and
hyphens and uppercases letters; the resulting serial must contain 8–32 alphanumeric
characters. Serial ownership spans branches to prevent duplicate physical devices.
A conflicting request returns a generic conflict without revealing the other owner.

Each mutation carries a UUID request ID. Identical retries return the stored
response without a second reservation or history event; changing its details
returns a conflict. Every update also requires the current revision. Endpoints,
service, serial and PON are immutable within a reservation: release it with a
reason, then create a new reservation to move the circuit. Release is terminal and
preserves its events. Released resources can be reserved again. Release remains
possible after inventory metadata changes so an obsolete record cannot trap a port.

Legacy topology links also participate in port checks. An exact numeric port
already linked from the NAP must lead to the requested ONU, directly or through a
configured drop subtree. A path through a different NAP is rejected. Labels such
as `P1` or `01` are not guessed to mean port `1`: if a requested port cannot be
proved free because of ambiguous labels, reconcile the inventory first. A proven
canonical path is usable despite unrelated ambiguous branches. No links are
rewritten automatically. Shared topology and NAP row locks serialize reservation
checks with topology/capacity edits. Release does not delete a legacy cable link.

Circuit trace follows the configured `isp_links` tree, never an invented geographic
or optical path. A service trace includes its historical attachments and upstream
assets. An asset trace reports active descendant circuits affected by that asset;
upstream assets are displayed only for context. A disconnected ONU inventory tree
remains disconnected in the output. Trace rejects branches deeper than 64 hops or
larger than 3000 assets instead of presenting an incomplete result as complete.
The returned list limits are explicit; history is the latest 100 events.

## Provisioning qualification

Administrators can save durable, idempotent provisioning plans for an active
reservation and a branch OLT. The plan freezes attachment revision, serial, PON,
profile, operation, model and operator-entered firmware. It is **blocked** until an
adapter for the exact device and firmware has been qualified. No live write adapter
is included and there is no execute endpoint. A plan never returns `applied` merely
because its database record was saved.

Qualification must establish authorized management access, independently read the
device model and firmware, validate current ONU/profile state, take a recoverable
pre-change snapshot, apply an idempotent operation, read back the actual result and
verify rollback after injected failure. A firmware/model mismatch or changed
attachment revision must prevent execution. Credentials belong in the existing
encrypted secret store and must not appear in plans, browser DTOs or logs.

`rehearseAdapter` is an offline, dependency-injected test contract. Its simulated
adapter tests demonstrate identity mismatch rejection, duplicate request handling,
post-write verification and verified/unverified rollback outcomes. It is not a
production adapter and does not change the qualification status of any model.

## Research evidence — 9 December 2026

| Exact model | Manufacturer evidence | Implemented qualification |
| --- | --- | --- |
| HSGQ-G08L | [HSGQ product specification](https://www.hsgq.com/8-Ports-Integrated-GPON-OLT-Outdoor-FTTH-Access-pd558593578.html) lists CLI, web, SNMP/NMS and cloud management. | Inventory and generic read-only monitoring; no firmware-specific write command or API has been verified against hardware. |
| VSOL V1600G1-B | [VSOL firmware catalogue](https://www.vsolcn.com/downloads/all) separates firmware by model; [manufacturer ONU configuration guide](https://www.vsolcn.com/blog/vsol-gpon-onu-configuration.html) describes manual ONU registration and profile workflows. | Inventory and generic read-only monitoring; no exact firmware/write/read-back/rollback combination has been verified against hardware. |

These sources establish product capabilities and workflow context. They do not
establish a universal CLI or supported HTTP automation contract. No command from an
unrelated EPON/GPON model is treated as interchangeable. The registry's null firmware
means **unqualified**, not a wildcard that permits writes. Unknown models remain
usable in inventory but receive the same explicit blocked provisioning result.

To qualify the first hardware adapter, provide the actual OLT model, firmware,
private management IP, supported management method and authorized test access,
along with a spare ONU and isolated PON/service profile. Read-only SNMP already
requires explicit model OIDs for proprietary ONU optics; none are guessed here.

## API contract

- `GET /api/admin/isp/fiber?branch=…`: circuits, ONU/NAP/OLT selection inventory,
  services, read-only capability registry, recent jobs and role permissions.
- `POST …/fiber-attachment?branch=…`: `request_id`, `expected_revision` (zero for a
  new record), `service_id`, `onu_id`, `nap_id`, integer `nap_port`, `pon`, `serial`,
  and `state` (`reserved` or `connected`). Updates include `id`; unchanged endpoint
  fields may be omitted. A `released` update requires `reason`.
- `GET …/fiber-trace?branch=…&service=…` or `&asset=…`: configured topology,
  relevant circuits and reservation history.
- `POST …/fiber-provision-plan?branch=…`: `request_id`, `attachment_id`,
  `expected_revision` (attachment revision), `olt_id`, exact `firmware`, `profile`
  and `operation` (`activate` or `deactivate`). Returns a blocked job and reason.
- `GET …/fiber-provision-detail?branch=…&id=…`: scoped job and job events.

All routes require existing branch authorization. Attachment writes require
technician/administrator access; plan writes require administrator access. Both
write paths acquire the central-authority transaction lock and reject an enrolled
or paused edge. Read access does not expose management credentials.

## Validation

`node --test test/isp-fiber.test.js` runs pure serial/input and isolated adapter
contract tests. Set `TEST_DATABASE_URL` for the private-schema PostgreSQL suite:
concurrent retries, exclusive reservations, scope checks, circuit impact, stale
revisions, release/reuse history, role checks, financial/access separation and
paused-edge rejection. It creates only private test records and drops its schema.
No hardware provisioning test has been performed.
