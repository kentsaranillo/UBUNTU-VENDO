# Network module audit — 2026-12-05

Release: 0.9.2. Scope: source review of network APIs, safe apply and recovery, interface/WAN reconciliation, diagnostics, and browser navigation; read-only live service and cached-health checks.

## Confirmed faults and fixes

1. **Automatic WAN gateway discovery could reuse a managed route.** Linux can return protocol 186 as `bgp`, so filtering only the numeric spelling allowed VendoOS's own route to masquerade as an upstream gateway after lease loss. Exclude numeric and named forms. Without an upstream route, report the automatic gateway unresolved; continue discovering DHCP renewals on subsequent syncs.
2. **Customer-role preflight missed secondary Multi-WAN ports.** Check every enabled source in enabled Multi-WAN, including configured VLAN parent interfaces, against customer and bridge roles. Reject newly introduced conflicts before saving, in addition to the existing primary-WAN and source-configuration checks.
3. **A recovered worker could leave confirmation blocked.** A transient error arriving after a change reached `awaiting_confirmation` remained on the change even after the worker recovered. Clear the error when every required worker reports success for that revision. Preserve the original deadline, worker requirements, and explicit confirmation; recovery never confirms a change automatically.
4. **Telemetry freshness accepted invalid or future timestamps.** Use a common timestamp validator in the recovery gate, telemetry API and WAN background monitor. Missing/invalid observations and future timestamps beyond five seconds are unverified. SQL fallback freshness checks the observation timestamp as well as the monitor heartbeat, so an old payload cannot look current merely because the monitor updated its recovery heartbeat.
5. **Health refresh failures retained a verified presentation.** Mark the last browser insights stale and propagate that state to the control center when refreshing insights/history fails. Keep the last sample visible with an interruption message. Maintenance also rejects stale alternate-WAN observations.

The audit also corrected an invalid text encoding in the archived-VLAN history label and its regression assertion.

## Verification

- Regression coverage for named/numeric managed routes, absent upstream routes and DHCP renewal.
- Preflight coverage for secondary WAN/customer conflicts, tagged WAN parents, and disabled sources.
- Missing, malformed, expired and future telemetry timestamp coverage, plus malformed SQL fallback payloads.
- Isolated PostgreSQL tests for worker-error recovery, future monitor rejection, serialized changes, timeout rollback, no-op history restore, paid-access preservation, bypass operations, role restrictions and concurrent service startup.
- Desktop/mobile navigation and control-center checks at 320–1440 px, including stale states, station filters, form-focus preservation, search, pagination and no document overflow.
- Live checks inspect services and cached WAN/worker state without intentionally disconnecting either production uplink.

## Operational limits

These checks do not certify every possible topology or simulate a physical ISP outage on the production server. Probe health does not prove that every customer destination is reachable. DNS-assisted streaming classification retains the documented CDN, encrypted-DNS and VPN limits. Customer IPv6 remains blocked until equivalent paid-access enforcement exists.

Independent multi-gateway synchronization and central RADIUS remain planned features, as recorded in [the feature roadmap](FEATURE-ROADMAP.md).
