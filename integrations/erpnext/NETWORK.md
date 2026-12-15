# Native network management

Network records belong to one ISP branch. Owners configure adapters, exact
model profiles and OLT/ONU bindings in native Desk. Operators can request only
the capabilities explicitly reviewed for that exact observed identity. Finance
and viewer roles read their assigned branches. Submitted action history cannot
be rewritten through native forms.

## Supported flow

1. Add an **ISP Network Adapter**, paused by default. GenieACS requires an
   authenticated HTTPS reverse proxy on a literal RFC1918/ULA address, its
   reviewed private CIDR and a certificate trusted by the application image.
   Passwords use Frappe's encrypted Password store. Blank browser readbacks never
   expose credentials. DNS destinations, HTTP, loopback, link-local/metadata
   addresses, redirects and environment HTTP proxies are rejected.
2. Add an **ISP Network Profile** with exact manufacturer, model, OUI, product
   class, hardware and software identity. Enter only parameters documented and
   tested for that device. No vendor OIDs or parameter paths are invented.
   Document the firmware/capability test before marking it reviewed. Changing
   capability or identity fields without new review evidence clears that mark.
3. Bind an **ISP ONU** to its exact ACS device ID and serial, and optionally to
   its branch's OLT, PON port and subscription. The scheduler reads only bound,
   enabled devices; it does not discover or adopt other ACS devices.
4. Cached data includes source timestamps, collection time, LOS and optical
   receive/transmit values with explicit scaling. Old values become **Stale**;
   missing optical evidence remains **Unknown**. GET RPCs never probe devices.
5. Refresh, reboot and WiFi changes require an operator review, reason, ONU
   revision and stable request UUID. The encrypted outbox freezes the selected
   adapter/profile revisions and task. Unsented actions are cancelled if that
   configuration changes. Already-submitting work remains tracked; pausing an
   adapter does not promise to retract a command already sent.

The worker marks submission durably before POST. Timeout, worker loss or an
invalid task receipt becomes **Uncertain** and is never automatically posted
again. Replaying the original request returns its original action. Only a
queued, never-submitted action can be cancelled. An unresolved action blocks
another command for that ONU.

The official [GenieACS NBI API](https://docs.genieacs.com/en/latest/api-reference.html)
supports projected device reads and `getParameterValues`, `reboot` and
`setParameterValues` tasks. HTTP 202 means queued at ACS; HTTP 200 means ACS
reports execution. The UI labels those **Pending** and **Acknowledged**.
**Observed** requires newer independent nonsecret data or a newer boot witness.
Task disappearance alone is **Uncertain**. A WiFi password cannot be read back
and is never represented as independently observed. Task bodies/credentials are
never put into ordinary RPCs or error messages. NBI calls have bounded timeouts
and a 512 KiB response ceiling.

## OLT monitoring boundary

**Cached OLT** profiles support multivendor inventory and dated, attributable
operator observations. They do not execute SNMP/CLI commands. Vendor-specific
OLT polling/provisioning needs a separately qualified adapter and real model
documentation; HSGQ/VSOL support is not claimed by this generic inventory.
Native physical equipment, optical calibration and actual internet access
remain commissioning tasks. There is no firmware, factory-reset or arbitrary
parameter executor in this release.

## Integration and verification

The five native DocTypes are `ISP Network Adapter`, `ISP Network Profile`,
`ISP OLT`, `ISP ONU` and `ISP Network Action`. Their controllers enforce native
form invariants. Query and document permission hooks live in
`kingslink_isp.network_management`; `tick` is the bounded scheduler entry point.
The dashboard uses `network_dashboard` and `onu_details` cached RPCs.

Pure transport tests: `python -m unittest discover -s integrations/erpnext/qa -p test_network_adapter.py`.
Native fixture tests: `bench --site <disposable-site> run-tests --app kingslink_isp --module kingslink_isp.tests.test_network_management`.
The native tests require `kingslink_isp_test_site`, inject a fictional NBI and
roll back their inventory. No real account, number, ONU or OLT is contacted.

Remaining commissioning work: private CA installation, actual ACS credentials,
qualified model/firmware profiles, customer ONU enrollment, real optical
cross-checks and controlled physical refresh/reboot/WiFi acceptance tests.
