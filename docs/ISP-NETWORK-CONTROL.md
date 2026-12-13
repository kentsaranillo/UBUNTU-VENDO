# RouterOS and ONU control

This release adds an optional RouterOS v7 adapter and typed ONU diagnostics. The Ubuntu gateway and current RADIUS paths remain available. No physical router/ONU write qualification was performed as part of the software tests.

## RouterOS setup and ownership

Create a separate gateway in the required branch. The existing local Ubuntu gateway cannot be converted. Save the router's stable **private IPv4 HTTPS** origin, dedicated REST username/password, trusted CA certificate, existing PPP profile and suspension address-list name. Credentials use the existing encrypted subscriber secret store. Restore-key validation must include `isp_routeros_adapters.secret_cipher` and `isp_routeros_requests.secret_cipher`; idempotency retains encrypted request secrets rather than password hashes. The browser receives no password or encrypted credentials.

Run the explicit read-only probe, then review the exact observed router serial, identity and RouterOS v7 version. Saving settings clears approval. Each dispatch probes identity and enforcement again. RouterOS must have IPv6 disabled until matching IPv6 access control is qualified; FastTrack must not bypass the per-subscriber simple queues. A PPP profile with the saved name must exist.

The adapter owns its gateway even while disabled or awaiting review. Activation export must exclude any gateway present in `isp_routeros_adapters`, preventing a second Ubuntu worker from applying the same service. Disabling settings holds work; it does not silently move live users between gateways.

Local PPPoE and fixed-IP IPoE require an assigned private IPv4 address. Roaming uses the existing RADIUS path rather than local PPP secrets. RouterOS records are identified by an exact service UUID comment; unmanaged account/queue names, overlapping enabled queues, duplicate markers, address collisions or unowned active sessions block writes. The REST user needs the privileges required for these specific resources, including reading sensitive PPP secret values for credential readback; missing credential readback leaves the result unverified. Do not grant a browser access to the REST password or expose an arbitrary RouterOS console proxy.

For IPoE, probe additionally requires the first active forward-chain rule to unconditionally drop the configured suspension source address-list. The application does not invent firewall rules or infer that list membership alone guarantees enforcement. PPP suspension disables its owned secret and removes observed active sessions. Account, queue and suspension/session readback must match before billing activation is acknowledged. Address/gateway/protocol migration requires a separate reviewed migration rather than leaving old access behind.

`routeros-job-reconcile` reads actual state after an uncertain outcome. It acknowledges only a verified match. `routeros-job-retry` requires the current job revision, an operator reason, explicit confirmation and a recorded mismatch for uncertain jobs. There is no automatic retry of a possibly applied write. Each attempt is retained in `isp_routeros_attempts`.

## CPE diagnostics and LAN controls

The common device workspace's Diagnose view offers observed CWMP TR-181 or legacy InternetGatewayDevice ping/traceroute parameters. Requests are bounded, typed and tied to exact device identity, assignment and firmware. The application queues one SetParameterValues request through the existing encrypted durable ACS queue. Bounded result reads never repeat the diagnostic. Task disappearance does not prove completion: a later device inform, matching target, fresh terminal diagnostic state and fresh result values are required. Missing results remain uncertain. A diagnostic completion error is shown as a failed test, not successful internet access.

Customer LAN interfaces can currently be **enabled only** when their standard writable Enable parameter and LAN role are proven. Upstream or unknown-role Ethernet interfaces are blocked. LAN disable is **not qualified** in this release. Neither a generic writable flag nor `Upstream=false` alone establishes management/PON independence.

## Qualification contract for additional hardware writes

Before allowing LAN disable or OLT zero-touch provisioning, persist a reviewed profile with:

1. Exact vendor, model, hardware and firmware identity; driver source/version digest; authoritative vendor MIB/API/CLI references and transport identity.
2. Observed parameter/port mapping, independent management/PON path and a read-only preflight which proves the target is a customer LAN or subscriber service resource.
3. A bounded change plan, canary target, maintenance window, original-state snapshot and exact rollback plan.
4. Actual persisted operation evidence for preflight, application, later readback and rollback on the same exact hardware/profile revision, reviewed by an authorized operator. A submitted boolean, transport success, guessed OID, task disappearance or mock test is not hardware qualification.
5. Revision/assignment checks at every dispatch, encrypted transport credentials, idempotent requests, operator-reviewed uncertainty and stop conditions when identity/readback/management reachability changes.

HSGQ/VSOL monitoring transports do not establish a universal provisioning command contract. Existing OLT write gates remain closed until a real exact-model adapter and its canary evidence exist. This qualification contract does not authorize equipment writes.

## Verification

`node --test test/isp-routeros.test.js test/isp-cpe-controls.test.js test/isp-tr069.test.js` includes bounded real HTTPS mock transport and pure control checks. Native PostgreSQL cases require `TEST_DATABASE_URL` and create random isolated schemas. `test/isp-cpe-controls.browser.cjs` rehearses the actual workspace using fictional local API responses at 390px and 1600px; `PLAYWRIGHT_MODULE` may point to an installed Playwright module.

Authoritative protocol references: [RouterOS REST](https://manual.mikrotik.com/docs/developer-guides/rest-api/), [GenieACS NBI](https://docs.genieacs.com/en/stable/api-reference.html), [BBF TR-181 CWMP](https://cwmp-data-models.broadband-forum.org/tr-181-2-18-1-cwmp.html), [legacy traceroute model](https://cwmp-data-models.broadband-forum.org/tr-157-1-2-0-igd.html).
