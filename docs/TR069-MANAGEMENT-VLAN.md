# TR-069 management VLAN

VendoOS reserves VLAN 4091 for device management independently of paid customer and subscriber networks. It is disabled on installation; the administrator stages it through `/api/admin/network/tr069-management` and the existing network-change coordinator. The apply window is five minutes for this route; other network changes keep their existing deadline. Successful worker application still requires confirmation.

## Deployed network

| Setting | Value |
| --- | --- |
| Tagged trunk | enp2s0f1.4091 |
| Management bridge | br-tr069 |
| Subnet / gateway | 10.69.0.0/24 / 10.69.0.1 |
| DHCP pool | 10.69.0.10–10.69.0.250, 12 hours |
| ACS HTTPS URL | https://10.69.0.1:7548/ |
| DNS | No DNS server offered; ACS uses its literal IP |

The OLT and any intervening switches must carry tagged VLAN 4091. An ONU requires a separate routed TR-069 WAN using VLAN 4091 and DHCP, the private ACS CA, and its configured CWMP credentials. Its customer internet WAN stays separate. Do not select an arbitrary subscriber ONU for testing.

The VLAN worker creates only owned bridge/VLAN links and early systemd-networkd profiles. The management network is excluded from captive access, customer accounting, NAT eligibility and SQM. Dedicated nftables input/forward hooks run before the customer firewall: DHCP bootstrap, gateway ping and HTTPS CWMP are allowed from management; unrelated local services and routed forwarding in either direction are dropped. IPv6 is disabled on the owned management interfaces and also denied by the management firewall. Internal CWMP, NBI and MongoDB remain loopback-only. The ACS HTTPS destination rejects ingress from other interfaces; loopback remains available for health checks.

## Apply and recover

GET the endpoint for current `config`, `fingerprint`, cached `actual`, leases and pending change. POST `{config, expected_fingerprint}` as an administrator through the coordinator. It checks conflicting customer/subscriber VLANs, WAN parents and overlapping IPv4 networks. Customer, subscriber and WAN changes also check for conflicts against enabled management settings. Settings snapshots and rollback include the management configuration.

Once the interface and DHCP worker are ready, explicitly migrate the existing zero-CPE ACS endpoint as root:

```sh
python3 deploy/debian/setup-genieacs-ingress.py --address 10.69.0.1 --migrate-address --check
python3 deploy/debian/setup-genieacs-ingress.py --address 10.69.0.1 --migrate-address
```

The helper preserves the CA and server key, signs a leaf certificate with both old and new IP SANs, saves exact prior files/modes under `/etc/vendo-acs-ingress/migrations`, and rolls back the proxy on migration failure. It refuses existing CPE registrations, an interrupted migration, implicit address changes and mismatched credentials/listeners. The managed service drop-in starts the HTTPS listener after VLAN sync. The ACS backup archive includes this drop-in.

Test DHCP, tagged traffic, CA/IP validation, CWMP authentication and service/forwarding isolation before confirming the network change. If later tests fail, restore the protected ACS migration files and prior proxy state, then roll back the pending network change. Database rollback alone cannot restore a separately migrated certificate or listener. Never rotate the CA as a recovery shortcut.

The admin ISP Network → Devices → TR-069 screen shows cached management state to administrators with Network access. Page refreshes read cached worker status rather than run privileged probes.

## Verification boundary

Unit and database tests cover validation, reciprocal conflicts, ownership, firewall-before-activation, networkd retries, settings rollback and permission checks. A native Linux namespace client can prove DHCP DORA and 802.1Q tagging through the server bridge, TLS/authentication and firewall isolation without creating production CPE records. This does not prove the physical switch/OLT/PON path or a real ONU’s CA support; those need an identified test ONU and separate hardware enrollment evidence.
