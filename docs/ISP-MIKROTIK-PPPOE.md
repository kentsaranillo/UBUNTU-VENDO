# MikroTik PPPoE integration

VendoOS connects monthly subscriber billing to an existing RouterOS v7 PPPoE access concentrator. The existing service, plan, payment and activation records remain the source of customer access decisions.

## Connect a router

Open **Network → MikroTik PPPoE** in ISP ERP. Only an owner or administrator can manage router connections.

1. Create a separate unused gateway in the selected branch. A gateway that already serves customers needs an explicit migration before RouterOS can own it.
2. Prepare the router's HTTPS management service, a dedicated REST user, an existing PPP profile and an enabled PPPoE server on its subscriber interface.
3. Save the connection settings below. Saving records settings without contacting or configuring the router.
4. Run **Read-only probe**. Review the observed router identity, serial, version, PPPoE server interface and protocol readiness.
5. Review the exact identity and settings revision. The worker rechecks them before changing subscriber access. Editing settings clears the previous approval.

| Setting | Required value |
| --- | --- |
| Gateway | Separate unused gateway in this branch |
| Name | Recognizable name for this MikroTik |
| Private HTTPS management address | Stable private IPv4 HTTPS origin, with an optional port; no `/rest` suffix |
| REST username and password | Dedicated router account; credentials remain encrypted |
| Trusted CA certificate | PEM CA when the router certificate is not already trusted by the controller |
| Existing PPP profile | Exact profile name used by managed PPP secrets |
| Adapter enabled | Paused while preparing; enabled and reviewed before dispatch |
| IPoE suspension address-list | Used for IPoE enforcement; PPPoE suspension uses the secret and active sessions |

The HTTPS certificate must cover the management IP and pass certificate verification. The dedicated user needs `read,write,api,rest-api,sensitive` for the integration's reads, subscriber changes and credential readback. Restrict management access to the controller's private or VPN source. RouterOS REST uses `www-ssl`, rather than the binary API service. See the official [REST API setup and permissions](https://manual.mikrotik.com/docs/developer-guides/rest-api/).

## PPPoE requirements

A PPP profile alone does not establish an access concentrator. The read-only probe also checks `/interface/pppoe-server/server`: at least one server must have an interface, explicitly report enabled, and not report invalid. The review shows its interface, service name and default profile. The managed secret supplies its configured profile, which can override the server's default profile. RouterOS documents the server and subscriber interface in its [PPPoE guide](https://manual.mikrotik.com/docs/virtual-private-networks/pppoe/).

Every managed service needs its own fixed private IPv4 address. Enter it during normal client signup when selecting a MikroTik gateway; both generated and manually entered PPPoE credentials use that saved address. The router profile must supply the local tunnel address and usable routing/DNS for that network. A secret's fixed remote address overrides a profile pool; VendoOS does not infer a safe fixed address from an arbitrary dynamic pool. Existing usernames, addresses, overlapping queues and unmanaged active sessions are checked before subscriber writes. See [PPP users, profiles and address precedence](https://manual.mikrotik.com/docs/authentication-authorization-accounting/ppp-aaa/).

FastTrack must not bypass the subscriber simple queues. The current adapter requires FastTrack rules disabled and IPv6 disabled before qualification. [MikroTik's packet flow documentation](https://manual.mikrotik.com/docs/firewall-and-quality-of-service/packet-flow-in-routeros/) explains the FastTrack bypass.

IPoE has a separate readiness result and additionally needs an unconditional first active forward-chain drop rule for its configured suspension source address-list. A missing PPPoE server does not disqualify an otherwise qualified IPoE connection.

## Billing and recovery

Installation completion enrolls the saved billing agreement and uses the generated or manually prepared subscriber login. Prepaid access waits for a fully paid service term; postpaid follows the saved deadline and grace terms. Billing reconciliation creates a desired access command for the selected gateway.

The RouterOS worker manages only records tagged with the immutable service UUID. Activation prepares the simple queue, writes the PPPoE secret and checks actual readback. Suspension disables the secret and removes its observed sessions. Reconnection restores the owned secret when billing permits access. Service state changes only after verified acknowledgement.

No existing router customers are imported or adopted. Gateway, protocol and fixed-address changes for a bound service need a migration plan. Roaming continues through the existing RADIUS path.

When a write outcome is uncertain, use **Recheck outcome** to read the router. A verified match can acknowledge the command. A recorded mismatch enables an explicit, revision-protected retry; there is no automatic retry after an ambiguous write. **Acknowledge** records operator review without proving success or repeating a command.

## Software verification

`node --test test/isp-routeros.test.js` covers server readiness, protocol separation, immutable ownership, activation/suspension readback and real HTTPS against a local fictional router fixture. The PostgreSQL integration case requires `TEST_DATABASE_URL` and creates an isolated schema.

`node test/isp-routeros-ui.browser.cjs` rehearses setup, server evidence, IPoE-only review, stable retries, permissions, branch expiry and layout at 390px and 1600px. `PLAYWRIGHT_MODULE`, `CHROME_PATH` and `QA_OUTPUT` can select the local browser tooling and artifact directory. These checks do not establish physical subscriber connectivity or authorize device configuration.
