# Non-payment access and automatic restoration

Billing suspension must remove general internet entitlement while preserving a deliberately restricted transport. This feature keeps `desired.enabled=false` for debt; `access_mode=restricted` is a separate permission. Manual holds, disabled agreements, archived customers, closed services, scheduled starts and roaming never acquire recovery access.

## Operator workflow

1. In **Billing → Non-payment portal**, choose the server’s stable private subscriber gateway address and enable the branch profile. The direct account URL is `http://<private-address>:3081/customer`. Use an existing enabled customer portal login, not an administrator or PPPoE credential.
2. Configure **Billing → Payment gateway** with valid merchant credentials and a public HTTPS callback/return deployment. Add the exact tested checkout, wallet, assets and return hostnames to the recovery profile. No wildcard, arbitrary URL or universal internet exception is accepted.
3. Confirm the native worker’s cached status is current. “Saved · awaiting gateway” is desired configuration; “Portal worker ready” proves current local worker application, not external merchant acceptance. Validate the complete chosen wallet flow with an isolated provider sandbox customer before enabling real acceptance.
4. A customer opens the account, selects an unpaid invoice and pays through hosted checkout. Checkout opens separately so the private account session is retained; a regular Continue checkout link handles blocked popups. The original page polls verified order state and then current gateway acknowledgement.
5. A verified full term restores paid policy automatically. Duplicate webhook deliveries create no second receipt. Partial payments, return URL parameters and unconfirmed checkouts do not restore service. Holds still require operator review.

PayMongo’s [hosted checkout](https://docs.paymongo.com/docs/payment-channels-hosted-checkout) supports the payment workflow; verify its [signature contract](https://docs.paymongo.com/docs/developer-tools-webhook-setup-management) and [public HTTPS webhook requirements](https://docs.paymongo.com/docs/developer-tools-webhooks-key-concepts). Merchant settings must use the provider’s actual tested dependencies. `checkout.paymongo.com` alone is not a complete wallet dependency list.

## Native Ubuntu gateway

The application’s separate listener uses `CUSTOMER_PORTAL_PORT=3081`. Fresh installations configure it; existing deployments must enable it during the controlled source update. It dispatches only the customer HTML, exact customer/print/logo assets and `/api/customer/*`. Administrator, ERP, internal and webhook paths are denied. Provider callbacks arrive through the explicit public webhook route on the main service, not this customer-only listener.

Private HTTP accounts continue to work when `CUSTOMER_PORTAL_SECURE_COOKIES=1` is configured for the public deployment. A local HTTPS terminator may proxy customer requests to port3081 with the original Host, `X-Forwarded-Proto: https` and a single validated client IP in `X-Forwarded-For`; it must replace user-supplied forwarded headers. Only an actual loopback socket and this explicit setting enable that trust. The public proxy receives Secure cookies and HTTPS origin checks; direct subscriber sockets ignore forwarded headers and use HTTP cookies/origin checks. The main administrator listener never gains forwarded-header trust from this setting. No proxy, domain, certificate or public route is created automatically.

The subscriber worker runs an independent UDP/TCP DNS service on 5355. Only admitted restricted source identities can reach it through DNS redirection. It answers exact configured A names, refuses arbitrary/AAAA queries, flattens public address responses and installs bounded source/destination/TCP443 permissions before replying. Direct alternate DNS, QUIC, arbitrary ports, other private networks and administrator3080 are denied. The portal exception is the exact source/private-address/TCP3081 tuple. Generic local443 is deliberately not opened: public HTTPS return traffic must use a qualified external/customer-only proxy deployment. A hostname resolving to a local listener is reported as unsupported.

Grants expire after a daily-bucket48–72hour window and are renewed by normal billing reconciliation. Paid accounts can carry this finite recovery capability so local expiry downgrades them while central reconciliation catches up. Commercial paid validity is never extended by recovery. When a capability, DNS permission, listener or rule application cannot be verified, traffic fails closed. Short-lived nft sets prevent stale full authorization from surviving a stalled worker.

PPPoE keeps its credentials/session through mode-only changes, with observed speed changes before admission. Restoration is prioritized in bounded batches of up to50shaper commands with a strict command/readback budget; no5000-session latency benchmark is claimed. IPoE keeps registered DHCP identity with restricted shaping. Recovery sessions are distinct from paid active sessions in runtime evidence. IPoE uses registered MAC/IP identity; access-edge port isolation/anti-spoofing remains a deployment responsibility.

Current native recovery is for the local gateway. Remote native edges and roaming remain blocked for recovery rather than assuming an old receiver supports the new policy. Existing paid service paths remain available. DNS pin storage is bounded at131,072 entries; capacity/lookup failures deny the requested checkout destination rather than expand access. A shared approved public IP can serve other HTTPS hostnames; packet filtering does not prove hostname isolation or TLS SNI enforcement.

## MikroTik PPPoE

This is an opt-in alternative on a separate, reviewed PPP gateway. It never edits shared router firewall, DNS or PPP profiles automatically. Existing RouterOS IPoE policies or reserved bindings prevent restricted-PPP opt-in until an explicit migration is complete.

The operator-preinstalled contract requires a separate restricted PPP profile/interface list, strict source validation, no IPv6/MPLS/UPnP/bridge, main-only symmetric routing, static-only exact DNS mappings with no recursive/DoH resolver, and first input/forward guards into closed allow/default-drop chains. FastTrack or early established accepts must not bypass those guards. The portal tuple and provider public addresses must match the approved grant manifest. Static maps require renewed review after provider address changes.

The worker stages a service-owned timed source permission and restricted speed/profile, removes prior full sessions, verifies interface/rule/DNS/source/rate readback, and only then acknowledges the requested restricted mode. Dead, changed or unqualified grants hard-block owned accounts. Expired full commands and restricted-to-blocked fallback never acknowledge the original requested full/restricted state. Current observed mode is separate from desired mode in the customer API.

See [PPP profile behavior](https://manual.mikrotik.com/docs/cli-reference/ppp/profile/), [PPP authentication/profile precedence](https://manual.mikrotik.com/docs/authentication-authorization-accounting/ppp-aaa/), [DNS behavior](https://manual.mikrotik.com/docs/network-management/dns/) and [connection tracking/FastTrack](https://manual.mikrotik.com/docs/firewall-and-quality-of-service/connection-tracking/). Hardware packet paths and real merchant checkout require a separate physical canary; read-only qualification is not that canary.

## Verification

- `test/isp-payment-access.test.js`: policy/RBAC/revision/idempotency, debt/hold priority, partial/full billing and listener boundaries.
- `test/isp-payment-recovery-http.test.js`: actual loopback app and dedicated listener, actual customer checkout POST with cookie/CSRF, explicit fake provider only, signed HTTP settlements for prepaid/postpaid, forged/replayed signatures, stale/fresh native acknowledgement and late-ACK hold protection. Own schema/child/files are removed.
- `test/subscriber-payment-access.test.js`: native credentials, DHCP/session admission, shaping/rate evidence, expiry and local RADIUS behavior.
- `test/isp-routeros-restricted.test.js`: strict contract/readback, expiry compensation, ownership, incompatible IPoE records and truthful mode acknowledgement.
- `test/isp-payment-recovery.browser.cjs`: owner/viewer settings, stable retry/stale edit, phone/desktop recovery, separate checkout, popup fallback, holds, partial funds and observed restoration.
- `test/subscriber-payment-netns.py`: guarded Linux-only owned namespaces using actual rendered nft/DNS and fixture endpoints. Tests protocol denial, source identity, expired pins, established-flow revocation and full restore. It does not contact a provider or prove ONU/PPPoE wire negotiation. The normal CI network job runs it with `RUN_SUBSCRIBER_PAYMENT_NETNS=1`.
