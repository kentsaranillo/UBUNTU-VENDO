# Payment and subscriber-access qualification contract

This is an acceptance contract, not a declaration that a router, firewall or payment garden is already applied. The production server remains off. Local PostgreSQL and simulated HTTP regressions establish application behavior; they do not establish Linux packet-path behavior on the deployed gateway.

## Keep the evidence layers separate

1. **Commercial entitlement:** saved plan agreement, prepaid/postpaid terms, due date, finite grace, verified receipts, suspension/closure and removal holds.
2. **Desired configuration:** the immutable gateway identity and the current service revision, access protocol, account, speed and finite expiry requested by billing.
3. **Applied configuration:** an exact current-revision acknowledgment, matching account/expiry and a fresh collector report. A stale acknowledgment or enabled setting is insufficient.
4. **Actual session:** a current, correctly bound PPPoE/RADIUS or IPoE session observation.
5. **Verified packet path:** independent evidence that eligible traffic passes, restricted traffic fails, and management exclusions remain protected.

Expose unknown, configured, applying, failed and stale states honestly. A ledger receipt, DHCP lease, reachable ONU, RADIUS accept, control ACK or setup checklist alone does not prove working customer internet. [UISP's suspension/shaping documentation](https://help.uisp.com/hc/en-us/articles/22590998317719-UISP-Suspension-Traffic-Shaping-and-Aggregation) likewise ties a CRM service to an enforcement site/gateway, excludes management addresses and requires customer traffic to traverse that gateway.

## Known access behavior and the garden boundary

The current application treats prepaid unpaid/expired service differently from an authorized postpaid term that has not reached its due/grace cutoff. Only overdue subscription debt with exhausted entitlement should trigger non-payment suspension. Unrelated equipment invoices must not silently disconnect service. Manual holds, archived customers and closed services take precedence over a payment.

The local subscriber implementation currently prepares active PPPoE accounts in its authentication source, renders PPP IPv6 denial, and advertises IPoE static DHCP assignments only for known active accounts. These are source/configuration facts, not a new hardware qualification:

| Path | What denial means | Payment-page implication |
| --- | --- | --- |
| PPPoE authentication denied | No authenticated PPP IP session is established | HTTP redirection cannot operate through a nonexistent IP session. A separate accessible portal path or a specifically qualified restricted-session design is needed. |
| Strict IPoE admission | An unpaid/unknown account may receive no subscriber DHCP assignment | No lease is not proof of isolation. A retained or manually configured address must still be blocked by the actual access path. A garden needs an explicit restricted-address design. |
| Existing WiFi captive network | The portal and selected bootstrap services may be reachable before paid access | This is a separate tested policy, not an automatic property of PPPoE or subscriber IPoE. |

An optional garden must be qualified per **adapter/version, immutable gateway, subscriber interface/VLAN and protocol**. Do not enable it universally because an OLT vendor or saved plan is recognized. [UISP's documented suspension behavior](https://help.uisp.com/hc/en-us/articles/22590998317719-UISP-Suspension-Traffic-Shaping-and-Aggregation) also distinguishes reachable exceptions and HTTP redirection from HTTPS behavior; HTTPS interception must not be represented as a reliable suspension-page redirect.

## Network and provider evidence gates

- Define protected management paths separately from customer exceptions: controller administration, OLT/ONU management, TR-069, SSH, database and private VPN access must not become customer garden destinations.
- Test IPv4 and IPv6 independently, including already-established traffic, routing changes and alternate gateways. If matching IPv6 access enforcement is unqualified, retain explicit subscriber IPv6 denial rather than an accidental bypass.
- Test DHCP identity changes, static-IP attempts, MAC/IP binding, PPP reconnects, shaping, NAT and counters. A renewed DHCP lease or a stopped accounting record does not by itself terminate an existing flow.
- Document the exact DNS exceptions. Resolver reachability is not proof that arbitrary internet, DNS tunneling, encrypted DNS or QUIC is restricted. Verify both allowed bootstrap resolution and denied non-garden traffic.
- Derive any payment-provider domains/prefixes from the configured checkout flow and current provider documentation, then test their complete redirect/DNS dependency chain. Do not invent GCash/Maya/PayMongo CIDRs, broadly exempt a shared CDN, or treat all addresses in a provider ASN as a safe garden. Record provenance, expiry/review date and fallback behavior when an address changes. Keep customer checkout access distinct from server-side webhook/API reachability.

The existing HTTP portal remains the user's explicit choice. Do not advertise RFC 8910 option 114 or claim standards-compliant CAPPORT until a suitable TLS API is separately qualified. [RFC 8908](https://www.rfc-editor.org/rfc/rfc8908.html) requires TLS and defines captive state and remaining validity; [RFC 8910](https://www.rfc-editor.org/rfc/rfc8910.html) covers discovery. Legacy HTTP connectivity probes are a separate compatibility mechanism.

## Payment, failure and recovery rehearsal

For a disposable test service, prove all of the following before marking a network adapter qualified:

- Partial, pending, failed or unconfirmed checkout does not establish a fully paid term. Verified full settlement commits one receipt and a durable reconciliation request, preserving the original reference/body across ambiguous retries.
- Expiry or overdue debt after finite grace requests disablement and blocks both new and established restricted traffic. Test actual packets, not only an account's enabled field.
- Verified recovery reuses the bound account, requests a new current revision and becomes applied only after matching acknowledgment. A timeout, wrong revision, stale report or failed application remains pending/failed; do not lose a committed receipt or blindly repeat a charge.
- Offline gateways continue only previously accepted finite entitlement and approved local policy. Loss of the central link must not create indefinite free access or reassign queued financial events.
- Accounting retries, duplicate and delayed Start/Stop records preserve monotonic usage and do not revoke a newer grant. Bind the record to the immutable NAS/gateway plus session/grant identity. [RFC 2866](https://www.rfc-editor.org/rfc/rfc2866.html) describes accounting and retransmission; [RFC 5176](https://www.rfc-editor.org/rfc/rfc5176.html) distinguishes authenticated disconnect/authorization outcomes. A CoA/Disconnect ACK is control evidence, followed by session/path verification.

Qualification evidence should record the tested software/firmware, protocol, VLAN/interface, IPv4/IPv6 scope, allowed exceptions, exact test cases/results, timing, recovery and rollback checks, and the reviewer. Kernel/network tests and model-specific equipment qualification remain pending while production is off. No new packet rules, provider requests or outbound customer messages are authorized by this document.
