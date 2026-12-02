# WAN sources

Open **Network → WAN & Failover → Add WAN source**. Choose a dedicated physical WAN port and optionally a VLAN ID (1–4094). Select DHCP, static IPv4, or PPPoE. Save to configure the source and add it to the multi-WAN list. Global balancing stays enabled or disabled as previously configured; select the desired balancing mode separately.

- DHCP discovers its gateway from the operating system on each synchronization, including after a lease/gateway change. Managed DHCP and PPPoE gateway fields are automatic. Use Edit source to change managed addressing; the editable gateway field is retained for unmanaged existing interfaces.
- Static sources require an IPv4 address with CIDR prefix and a gateway inside that subnet. DNS is optional; balance weights are configured in the multi-WAN table.
- PPPoE requires the ISP username and password. Service name is optional; MTU defaults to 1492. A blank password when editing keeps the saved secret. The actual PPP interface has a stable generated name and uses device-only routes. Firewall/NAT WAN membership, balancing, policy routing and status use that runtime interface.
- A VLAN tag is a transport choice, so VLAN sources can use any of the three address methods, including PPPoE over VLAN. Linux interface names are limited to 15 characters; unusually long parent names may not fit a dotted VLAN name.

Customer LAN, bridge and customer trunk ports cannot be provisioned as WAN sources. Dedicated WAN ports can carry several tagged sources. Configuring an existing uplink can briefly interrupt access on it; adding a source does not replace other multi-WAN entries or reset their weights. Physical source changes require confirmation in the form.

Secrets are excluded from network API responses and audit payloads. Saved credentials remain in the protected PostgreSQL database and root-readable PPP peer files. Generated Netplan YAML contains transport/IP configuration, not PPP credentials. The form clears the password after closing or saving.

Validation covers DHCP gateway renewal, retained manual gateways, stable PPP names and routes, all three VLAN source methods through the PostgreSQL API, secret redaction, pending VLAN edits, mobile/desktop form submissions, isolated VLAN traffic and Linux device-only policy routing. Netplan generation and PPP configuration parsing are checked without applying them to the host. ISP authentication still requires the customer's actual ISP credentials and service. No live uplink is converted to PPPoE or VLAN as part of deploying this feature.

The implementation follows [Netplan VLAN definitions](https://netplan.readthedocs.io/en/stable/netplan-yaml/) and the [pppd PPPoE options](https://manpages.debian.org/unstable/ppp/pppd.8.en.html).
