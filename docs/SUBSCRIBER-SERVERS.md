# IPoE and PPPoE subscriber servers

Open **Network → Customers → IPoE / PPPoE**. Both protocols use a dedicated tagged subscriber VLAN. Existing vendo customer VLANs, paid coin sessions, and portal DHCP scopes remain separate.

```mermaid
flowchart LR
  C[Subscriber router / CPE] --> T[Dedicated subscriber VLAN]
  T --> I[IPoE: registered MAC + fixed DHCP address]
  T --> P[PPPoE: local username + password]
  I --> D[Existing scalable DHCP service]
  P --> A[Accel-PPP engine]
  D --> F[MAC/IP authorization + speed limit]
  A --> F
  F --> W[Existing multi-WAN routing + NAT]
  DB[(Local PostgreSQL)] --> D
  DB --> A
  F --> DB
```

## Shared ERP view

Open **ISP ERP → Network → Overview** to see the same saved subscriber VLAN, interface, address pool and PPPoE/IPoE flags. This read-only panel uses the existing Vendo configuration and native subscriber account records; it creates no second network configuration. Total account counts include Vendo and ERP accounts; ERP linked counts identify accounts managed by ISP service activation, and neither count is an online-session count. Applied requires a recent matching worker observation after the configuration was saved. Other branches do not display this server’s local VLAN settings.

## Deployment and accounts

- Use a free VLAN on a physical customer trunk, not a WAN port. The default is VLAN 4090 with subnet `100.64.10.0/24`, gateway `100.64.10.1`, and pool `.10` through `.250`. The server refuses conflicting customer VLANs and overlapping interface/customer subnets.
- Carry that VLAN as tagged traffic through switches/OLT equipment. Present it tagged to a capable CPE, or untag it on the subscriber access port.
- For PPPoE, install the engine using **Install engine**, add a username/password account, and set the CPE PPPoE service to the configured service name (default `KINGSLINK`). Passwords are retained when an edit leaves the password blank.
- For IPoE, register the CPE WAN MAC and use DHCP on the CPE. Only registered, enabled, unexpired MACs have fixed address reservations. No second DHCP listener or custom kernel driver is required.
- Addresses can be automatic from the configured pool or explicitly assigned inside it. IPs and usernames are unique. Set download/upload in kbps and an optional expiry date.
- Authentication stays local to the gateway and works without a central RADIUS connection. External RADIUS integration is not part of this implementation.

## Larger private pool

For 5,000 PPPoE plus 5,000 IPoE accounts, a checked private /18 provides headroom. The configuration prepared for the current server is VLAN 4090, subnet `172.20.0.0/18`, gateway `172.20.0.1`, pool `172.20.0.10`–`172.20.63.250`, and a 5,000 PPPoE session limit. This provides 16,369 pool addresses under the shared 10,000-account limit. Address capacity is separate from measured concurrent traffic throughput.

Server settings display pool capacity. When changing subnets, explicitly select **Move existing subscriber IPs into the new pool**. The preflight checks customer VLAN and interface overlaps in both directions, including attempts to add a WiFi Vendo VLAN inside the subscriber range. The save preserves account IDs, usernames, encrypted credentials, speed limits, expiry, enabled flags and accounting totals; it reassigns addresses outside the new pool and restarts subscriber connections. Fixed-address ERP services are rejected for a separate reviewed migration.

The network coordinator snapshots subscriber address mappings with server changes, so rollback restores both settings and addresses. Historical restores refuse to strand newer accounts outside the old pool or overwrite conflicting address assignments. Reassignment is an explicit action and is cleared after save and session changes. ERP and Vendo activation share the 10,000-account admission limit.

## Controls and status

The screen separates saved configuration, applying, applied, failed, and delayed telemetry. Server changes participate in the existing network-change coordinator and require connectivity confirmation; unconfirmed changes roll back. Account changes and workers use the same configuration lock.

Editing or disabling an account terminates its existing PPPoE session. **Disconnect** permits a valid PPPoE account to reconnect. IPoE **Disconnect** revokes forwarding for 30 seconds and clears tracked connections; an enabled account may resume afterward. Disable the account for a lasting block. DHCP leases can remain visible until expiry after an account is disabled; forwarding authorization is removed independently.

PPPoE live rows describe authenticated engine sessions. IPoE live rows explicitly describe active DHCP leases, which are not proof that a device is physically connected. PPPoE uptime and session counters come from the engine; IPoE usage is cumulative account traffic. Usage is also accumulated locally in PostgreSQL for both protocols. Counter samples and usage increments are committed together, so retrying a sample does not duplicate usage and a failed write cannot advance its checkpoint. A worker restart establishes a fresh counter baseline; it does not replay already counted bytes. Address changes cannot charge bytes left on another address counter.

## Implementation and operation

- `tools/subscribers.js`: validation, schema, credential encryption, DHCP and engine configuration rendering.
- `tools/subscriber-api.js`: authenticated account/server management; API responses omit password ciphertext.
- `tools/subscriber-worker.js`: configuration apply, session disconnects, expiring firewall authorizations, accounting, and cached telemetry.
- `vlan-sync.js`: includes subscriber static DHCP reservations in the existing DHCP configuration.
- `access-sync.js`: per-IP IPoE download/upload policing alongside existing paid-user shaping.
- `multiwan-sync.js`: classifies subscriber VLAN/PPP interfaces using the existing routing policies.
- `vendo-subscriber-worker.service`: always-on reconciler. `vendo-subscriber-engine.service` runs only when PPPoE is enabled. `vendo-subscriber-install.service` builds a pinned upstream revision under `/opt/vendo-accel`.

Credentials are encrypted with AES-256-GCM. Back up `subscriber-encryption.key` in the configured data directory together with the PostgreSQL database. The engine's generated credential file is private to root. Restore verification checks PPPoE credentials against the server key before accepting a backup or replacing the database. A database-only backup still requires the original key when moving to another server. Losing the encryption key requires resetting PPPoE passwords. Never move or expose generated credential files to the public assets directory.

IPv6 is denied on the subscriber VLAN and subscriber PPP interfaces. Routed access from subscribers to private, shared-address and link-local networks is blocked; the gateway accepts DHCP and authorized ICMP locally. IPoE authorization binds the configured MAC and IPv4 address; use switch port security/DHCP snooping where available, since MAC addresses alone are not cryptographic identities. Do not enable flow acceleration that skips the authorization, counters, or speed limits.

Inspect services with `systemctl status vendo-subscriber-worker vendo-subscriber-engine vendo-dnsmasq`. Installation logs are in `journalctl -u vendo-subscriber-install`. The worker reports failures in the Network screen; the browser reads cached status and never launches network probes.

## Verification

`test/subscribers.test.js` covers input conflicts, credential encryption/redaction, authentication configuration, and expiring firewall rules. PostgreSQL API tests cover account CRUD, unique addresses, password retention and role enforcement. `test/subscribers.browser.cjs` covers mobile/desktop navigation, edit preservation, IPoE fields and viewer permissions.

Run `sudo python3 test/subscriber-engine-rehearsal.py` on a Linux test gateway with the engine, dnsmasq, pppd, pppoe, nft, and BusyBox installed. It creates private network namespaces and a veth VLAN, tests valid/invalid PPPoE credentials and registered/unknown IPoE MACs, then removes its interfaces and namespaces. It never attaches production interfaces.

Upstream references: [Accel-PPP configuration](https://docs.accel-ppp.org/), [local authentication](https://docs.accel-ppp.org/configuration/chap_secrets.html), [dnsmasq DHCP static ranges and tags](https://thekelleys.org.uk/dnsmasq/docs/dnsmasq-man.html).
