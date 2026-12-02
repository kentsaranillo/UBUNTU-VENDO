# Multi-WAN balancing modes

Choose **Network → WAN & Failover → Balancing mode**, then save. Existing WAN interfaces, gateways, health targets and weights are retained. New installations and upgraded servers default to Sticky connections.

| Mode | Selection for a new connection | Existing healthy connections |
| --- | --- | --- |
| Sticky connections | Weighted random WAN | Keep their WAN across pool changes and synchronizer restarts |
| PCC | Fixed hash of client and destination IPv4 addresses into weighted buckets | Keep their WAN; connections for the same address pair normally select the same WAN |
| Per-device affinity | Fixed hash of client IPv4 into weighted buckets | Keep their WAN; new connections from one IP prefer one WAN while the healthy pool is unchanged |
| ECMP | Linux weighted multipath routing | Kernel routing hash; no explicit connection pinning across pool changes |
| Failover | First healthy WAN in configured row order; weights ignored | Remain on a healthy backup even after the primary recovers; new connections use the primary |

Weights are relative shares, not rate limits or bandwidth bonding. A 1:3 ratio targets roughly 25%/75% of new random connections or hash buckets. Bytes and Mbps can differ because flows have different sizes, and a small number of clients/destinations can concentrate hash modes on one WAN. One connection does not combine uplink speeds.

The marked modes save selection in IPv4 conntrack marks. WAN identity is derived from the interface name so row reordering and service restarts do not change marks. Only the updater's reserved `0x2xxxxxxx` mark namespace and priority-12000 policy rules are managed. Explicit traffic policies run first and have higher routing priority. Local, private, shared-address, multicast and directly connected destinations bypass balancing; server-generated management traffic is not classified. IPv6 is outside these modes.

A failed WAN is removed using existing health checks and hysteresis. Its marked traffic can select a healthy WAN, but changing the internet source address can break TCP, gaming or payment sessions; affected applications must reconnect. Healthy WAN flows are not globally flushed or reassigned. Hash affinity is based on IPv4 address, not login account or physical MAC; a pool, weight or row-order change can alter the choice for new flows. Changing to ECMP or disabling multi-WAN removes managed pinning rules. If all probes fail, the existing operating-system default route remains as the prior implementation's fallback.

Rules are syntax-checked and replaced in one nftables transaction. New policy routes are prepared before classification switches; obsolete owned routes are removed afterward. The synchronizer detects a missing classifier after firewall reload and recreates it.

Validation: unit tests cover classifier weights, mark ownership, policy precedence ordering, failover/recovery and route staging. `sudo unshare -n node test/sticky-wan-linux.js` rehearses actual UDP traffic through two virtual WANs in an isolated network namespace. It refuses the host namespace, creates only temporary child namespaces/interfaces and checks weighted traffic, repeated flows, WAN recovery, synchronizer restart, PCC/device affinity, failover, explicit policy priority, local bypass and ECMP. PostgreSQL API tests validate all mode values and reject unsupported modes.
