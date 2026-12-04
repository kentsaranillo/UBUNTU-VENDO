# Network operations and recovery

Network uses five task groups: **Health**, **WAN**, **Customers**, **Diagnostics**, and **Changes**. WAN and Customers contain focused secondary views, including advanced roles, QoS, VLAN enrollment and customer speed settings.

## Safe configuration changes

WAN source, Multi-WAN, PBR, interface/SQM settings, VLAN edits and VLAN enrollment use a shared PostgreSQL advisory lock with the WAN, VLAN, access and fixed firewall/baseline apply workers. A configuration snapshot is persisted before a write. Other configuration edits are rejected while confirmation or rollback is pending.

The browser shows a redacted before/after preview. After saving, all three reconciliation workers must acknowledge the same revision without an apply error. The operator then has the remainder of 120 seconds to verify management **and customer** connectivity and confirm the change. Worker acknowledgements verify successful application; they do not prove a customer can browse. If confirmation is absent, the independent monitor restores the saved settings and VLAN configuration. Rollback is shown complete only after workers acknowledge its new revision. PostgreSQL persistence allows recovery after a controller restart or reboot, provided the database and recovery service are available.

The snapshot includes network settings, protected WAN credentials and VLAN configuration. HTTP history redacts passwords, secrets and PPPoE usernames. It does not rewind sales, balances, paid-access time, existing per-customer speed changes or station records/assignments. Newly created VLANs are archived rather than deleted during rollback, preserving references and history. Review station assignments after rolling back enrollment. Individual customer actions remain separate from network configuration recovery.

**Changes** lists the actor, time, state and field differences. Restoring a completed configuration requires a fresh conflict scan, a current comparison preview, a working recovery monitor and a new confirmation window. The application updater refuses to run while a network change is pending.

## Background observations

`vendo-network-monitor.service` writes a cached snapshot in `/run/debian-vendoos/network-insights.json` approximately every five seconds. PostgreSQL receives a small recovery heartbeat each cycle and a durable quality snapshot approximately once a minute; connection rows stay in the runtime cache to limit database/WAL churn. DNS probes run approximately every 30 seconds. The GUI reads the cache; refresh does not launch network probes. Stale data is labeled and safe changes are refused when the recovery heartbeat is older than 45 seconds.

WAN quality retains up to one hour of observations and 50 outage records per WAN. Recent ICMP samples supply packet loss, mean latency and mean consecutive-sample RTT variation (jitter). ICMP filtering is indistinguishable from loss: it can mark quality degraded but does not independently decide WAN failover. The existing HTTPS/DNS WAN health checks retain their routing behavior. Monitoring continues when balancing is disabled.

DNS diagnostics query `example.com` using standard UDP and TCP port 53 against `8.8.8.8` and `1.1.1.1`, the resolvers currently advertised by VendoOS DHCP. Probes use Linux SO_BINDTODEVICE to bind to the WAN interface and follow DHCP address changes. These are server-originated checks, not simulated customer/VLAN path tests. Failure of these checks can expose a port-53 problem that DNS-over-HTTPS monitoring misses.

Connection tracking requires the `conntrack` package. The monitor reads a bounded sample of at most 5,000 IPv4 connections, never flushing them. The API returns at most 1,000 sampled entries to a browser, which filters that subset and displays up to 100 rows. Customer diagnosis can inspect the full server sample. Kernel total/capacity and sampled high-source counts are separate; sampled counts are not exact per-customer totals. Owned connection marks identify pinned WANs; unmarked and PBR-marked traffic is labeled rather than guessed.

Customer diagnosis combines DHCP lease, current or expired access record, VLAN, station name, speed limit, sampled WAN connections and the latest matching recorded warning. It does not modify paid access.

## Maintenance and policy

Drain mode stops assigning **new** marked connections to an ISP while keeping its healthy existing marks and route table. A second healthy non-draining WAN is required. Resume the WAN before changing to ECMP, and reassign/disable explicit PBR policies using the WAN before draining it. Draining does not bond uplinks, migrate established TCP sessions, or guarantee uninterrupted sessions if the ISP actually fails.

Customer interfaces and managed VLANs have IPv6 disabled and an IPv6 input/forward drop policy, protecting against access-control bypass while balancing and paid access remain IPv4-only. WAN and ZeroTier IPv6 settings are not changed. VendoOS does not enable packet flow offload; the normal accounting and shaping paths remain active. Firewall reloads replace owned chains atomically and preserve the existing paid MAC and accounting sets, including counters.

## Deployment and verification

Fresh installs include `conntrack` and enable the monitor. Existing installations must install the new `vendo-network-monitor.service`, updated `vendo-network.service`/`vendo-firewall.service` units and reload systemd on the first upgrade from a version without these units. Later GitHub updates manage these files and restart the monitor. Recovery checks also restart it if missing.

Tests use a separate PostgreSQL database/schema and mocked browser requests. Network namespace validation checks firewall syntax and counter preservation without changing live routing. Live verification should use a configuration difference with no routing effect, confirm worker acknowledgements, and verify confirmation/rollback before attempting disruptive IP changes remotely.
VendoOS also writes `/run/systemd/network/05-vendoos-customer.network` for the selected customer interface. The profile retains its configured static gateway, disables DHCP and router-advertisement clients, and is reconciled under the shared network lock. Only that interface is reconfigured if its active networkd profile differs. WAN DHCP clients and their lease addresses are not reconfigured by this guard. This prevents an early-boot catch-all networkd profile from turning the customer port into an unintended internet uplink.

Configuration restores update only changed settings and zone fields. Unchanged restores return immediately without creating a new network revision or reloading workers. Newly added zones absent from the saved configuration are disabled, while paid-access records remain intact. Restore history records the requesting administrator. A completed rollback restores its recovered configuration, not the rejected candidate.

## DHCP leases and internet bypass

Open **Network → Customers → DHCP leases** to search active leases by hostname, IPv4, MAC or customer network. Static leases are retained and expired/malformed leases are excluded. Choose **Bypass** beside a device to prefill its MAC and label.

**Customers → Internet bypass** supports exact unicast MAC, customer IPv4, or IP + MAC matches, labels, optional expiry, edit, enable/disable and removal. IP matches exclude network, broadcast and gateway addresses and must belong to an enabled customer network. IP access follows the address; use MAC or IP + MAC when DHCP addresses can change. Only administrators with Network write permission can edit rules. Changes are audited and stored in PostgreSQL; network configuration snapshots also include the bypass list.

The access worker reconciles dedicated nftables sets approximately every two seconds under the shared network lock. Applied status compares the desired list with the last successful firewall sync and a fresh worker heartbeat. Bypass skips captive HTTP interception for internet destinations and permits IPv4 forwarding only from customer interfaces to configured WANs. The local portal stays accessible; controller protection, IPv6 policy, Multi-WAN routing and interface QoS remain in place. Existing paid records, accounting counters and timers are unchanged; bypass does not pause or refund paid time.

Firewall permissions have a 60-second safety timeout and are renewed every 20 seconds, so a stopped worker cannot leave temporary bypass entries open indefinitely. Disabling, deleting or expiring a rule removes its permission. Established outbound traffic is checked against current authorization. For known non-paying addresses, the worker also deletes only that address's source/destination conntrack entries, closing return flows and stale captive redirects; it never flushes the whole connection table. MAC addresses are resolved using DHCP and complete ARP entries. If a static MAC device has neither record, new outbound traffic is blocked immediately, while residual inbound state expires normally. Rule changes and a firewall restart are reconciled after service restart or reboot.

`unshare -n python3 test/bypass-firewall-netns.py` validates real captive redirect, MAC/IP/pair bypass, unmatched-client denial, local portal access and paid counter preservation in isolated temporary namespaces. Never run this harness in the host network namespace.

PBR Custom rules support TCP, UDP, TCP + UDP, ICMP, GRE, ESP and any IPv4 protocol. TCP/UDP rules accept destination ports and ranges (1–65535); blank matches every port for that protocol. Port ranges are merged and validated. Other protocols reject port input. Smaller priority numbers match first, and existing connections retain their connection marks; changes apply to new connections. Existing Browsing, Gaming and Streaming presets keep their original matching behavior.

## Streaming provider learning

PBR Streaming offers YouTube, Netflix, custom provider domains, and backwards-compatible manual CIDRs. Provider presets are starting lists, not complete application signatures. A separate dnsmasq service on port 5354 learns IPv4 answers into bounded timeout nftables sets. With an enabled provider policy, only customer interfaces have ordinary TCP/UDP DNS redirected to that resolver; DHCP remains in its existing port=0 service. WAN access to the learning resolver is blocked. Identical and overlapping domain definitions feed all matching policy sets, with normal PBR priority deciding which rule matches. Learned addresses survive classifier reloads; marks keep their slots when another WAN goes offline.

This is DNS-assisted destination steering, not Layer 7 DPI. Encrypted DNS, cached client addresses, VPNs and shared CDN IPs limit identification; a shared address can steer other traffic too. Existing marked connections keep their route. Domain IPs expire after one hour and are relearned from subsequent DNS queries. The learning service stop hook removes DNS redirection, allowing normal DNS forwarding; the WAN worker checks/restarts it. A resolver failure therefore falls back to normal DNS/routing rather than identifying all streaming automatically.

The integration namespace harness sends UDP and TCP DNS questions through the redirect, verifies only the provider answer enters its set, checks the subsequent connection mark, preserves learned entries during a policy reload, and checks direct DNS after redirection is removed.

## Customer VLAN table and station ping

Customers → VLANs is a searchable, paginated table with VLAN/name, interface, network, gateway, active clients, inactive clients, state and management icons. Active means current paid or bypass authorization. Inactive includes known paused, expired, blocked or unpaid clients. DHCP observations and access records are deduplicated by zone and MAC; disabled zones have no active authorization. Counts do not assert physical device connectivity. Historical known clients can remain in the inactive count.

Station rows display cached server-to-station ICMP measurements: green below 100 ms, orange at or above 100 ms, red RTO, and gray when missing/stale. ICMP is independent of heartbeat status and WAN latency. The background monitor rotates up to 32 stations per cycle with eight probes at once; larger fleets take multiple cycles. The browser never launches ping processes.
