# Private RADIUS and PPPoE subscription roaming

## Setup

1. Open **ISP platform → RADIUS → Install / repair** if dependencies are missing.
   The custom server uses FreeRADIUS with its REST module. An existing, separately
   maintained distro RADIUS service is preserved.
2. Save an enabled listener on an address assigned to this server. Use the stable
   ZeroTier/VPN address for remote NAS clients; avoid DHCP WAN addresses. The
   customer captive portal remains HTTP. A loopback listener is also generated
   for the built-in PPPoE engine.
3. Add each NAS with its source IP, serving gateway and unique shared secret.
   Copy the secret once. Rotation keeps the NAS ID; revocation disables it.
   Access requests must carry Message-Authenticator. Unsupported clients fail
   closed rather than weakening this requirement.
4. For the built-in gateway, first wait for **RADIUS: Applied**, then enable
   **Network → Customers → Servers → PPPoE via local RADIUS**. This is an explicit
   subscriber-server change using the existing network-change coordinator.
   It changes PPPoE authentication and restarts subscriber connections.
5. Enroll a PPPoE/FTTH service in automatic billing, enable roaming in its policy,
   and record a verified full invoice payment. An IPoE policy remains tied to its
   home gateway. The central billing service never shares coin/voucher balances.

The separate `vendo-radius-worker` validates a staged configuration before
switching it into service. **Saved**, **Applying**, **Applied** and **Failed** are
separate states. The daemon runs as `freerad`; generated configurations are
private and the daemon cannot read the app database credentials or data folder.
Only configured private/local addresses receive authentication/accounting
listeners; no catch-all client subnet is generated.

## Authentication and accounting

PAP and CHAP are supported. The internal REST bridge requires a separate local
API key and accepts only loopback requests. NAS identity comes from the configured
FreeRADIUS client, not the request's claimed NAS-IP-Address. Gateway HTTPS
authorization verifies the password or CHAP challenge proof before returning
credentials for that authenticated subscriber's short offline cache.

The service must have a fully paid contiguous term, be enabled, not manually
suspended, and not closed. Grace is finite and only follows a paid term. RADIUS
returns a bounded Session-Timeout and a Class grant ID. The NAS must enforce
Session-Timeout and echo Class in its accounting packets. Mikrotik rate limits
are returned for compatible NAS devices. The built-in Accel-PPP bridge supplies
its assigned local address and standard Filter-Id rate, preserving local address
allocation, accounting, firewall authorization and shaping.

Accounting uses gateway + NAS session ID + issued Class grant as its identity.
Repeated event IDs are deduplicated; counters only advance; late interim updates
cannot reopen a stopped grant. Immutable issued-grant history allows delayed
reports after reauthentication. Gateway accounting is durably queued before its
protocol acknowledgement, then forwarded independently of coin response paths.

Legacy local PPPoE accounts and non-roaming managed home accounts continue to
authenticate locally when the built-in engine uses RADIUS mode. They are not
converted into globally spendable roaming accounts. A roaming policy cannot be
activated as a direct chap-secrets account: local RADIUS mode is required.

## Offline limits and handoff

One subscription has one serving gateway/device lease. A second gateway is
denied while that lease remains fenced. The lease duration is 30–300 seconds,
capped by paid access; Session-Timeout is conservatively reduced. The central
fence includes a 15-second delivery margin and is retained through its issued
deadline even after Stop. Handoff may therefore wait for the previous fence to
expire; this is not an instantaneous seamless transfer.

An edge gateway can reuse an already authenticated cache only for the same
device and the remaining grant duration. It never creates or extends an offline
grant. Cache eligibility uses the local monotonic clock and process epoch,
rather than trusting a gateway wall-clock timestamp. After app restart, offline
roaming caches fail closed until central authentication returns. Non-roaming
home subscriber access remains local to its paid expiry.

As with billing and any timed network access, keep the central server clock
synchronized. NAS devices must implement the returned timeout. This release
does not provide EAP/802.1X, shared prepaid coin wallets, seamless cross-AP layer-2
handoff, automatic cross-site IP transport, or a NAS-independent CoA/Disconnect
adapter. A policy change blocks subsequent authentication immediately; existing
RADIUS sessions end at their bounded NAS timeout. Built-in managed subscriber
suspension also uses its local disconnect/enforcement worker.

## Independent branch gateways

Use the existing gateway HTTPS sync configuration. The central server sends only
that authenticated gateway's activation commands, monitoring assignments and NAS
credentials. Passwords are encrypted under the branch's own key when received.
Remote authorization uses the same private HTTPS origin and rejects redirects.
OLT polling runs near its assigned gateway; the GUI reads cached samples.

Back up `subscriber-encryption.key` with the server data when moving databases.
Restore validation checks all subscriber, policy, monitoring, NAS and cached
command cipher columns before a database cutover. The local RADIUS API key can
be retained separately; the configuration worker preserves its value and fixes
its private ownership/mode.

## Verification

Automated tests cover real SNMPv3/v2c UDP exchange, concurrent recurring invoices
and payments, activation revision/worker acknowledgement, PAP/CHAP proofs,
FreeRADIUS UDP Access-Accept/Reject and Accounting-Response, cross-gateway lease
contention, late accounting, monotonic cache epochs, credential scoping and
restore-key rejection. The namespace rehearsal additionally exercises the
built-in PPPoE engine through RADIUS with fixed addressing, shaping and timeout.
Actual OLT/ONU readings still require a reachable device, its SNMP credentials
and any proprietary optical OIDs from the device's MIB.
