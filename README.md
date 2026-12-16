# Debian VendoOS

## Separate ISP ERP development

ERPNext with HRMS and the actual Nexus Theme is the main ISP ERP development
application. Vendo remains a separate system. Both can share one development
server with independent databases, data directories and logins. Use the
[dedicated ERPNext setup and recovery guide](deploy/erpnext/README.md); the
Vendo installer and the embedded ISP screens below remain independent.

Start with the [six-module ERPNext operating guide](integrations/erpnext/MODULES.md)
and [ISP ERPNext 0.2.1 release](docs/releases/isp-erpnext-0.2.1.md). Customer,
billing, network, operations, business and settings work stays inside ERPNext.
ERPNext uses its native accounting and HRMS records; the legacy embedded ISP
tables below are not a second source of truth for this new application.

## Legacy embedded ISP workspace

The following sections describe the independent Vendo application's existing
embedded ISP features. They are retained for its users, not installed into or
silently migrated to the separate ERPNext development system.

Release [0.43.1](docs/releases/v0.43.1.md) moves branch selection into the workspace menu and corrects authenticated subscriber DNS when streaming policies redirect requests. See the [controlled live billing test boundaries](docs/ISP-LIVE-BILLING-VERIFICATION.md).

The [0.43.0 workspace refinement](docs/ISP-UX-REFINEMENT.md) simplifies all eight ISP task groups, phone navigation, billing search, customer actions and Business workflows. Start with **Settings → Company setup checklist**. Company reports are under **Business → Accounting → Accounting tools → All branch reports**. See the [release and inspected screenshots](docs/releases/v0.43.0.md).

The current [ERP workflow and UX design](docs/ISP-ERP-UX-AND-SYSTEM-DESIGN.md) brings the Kingslink branches into one operating model: one login, shared customer/service context, one company ledger and branch-scoped permissions. Start with **ISP → Settings → Company setup checklist**. Core service steps appear first; additional tools expand when needed. Use **Business → Accounting → All branch reports**, **Operations → Work orders → Dispatcher**, and **Fiber drums** in Purchasing or Inventory for company reporting, technician bookings and measured cable custody. See [company reports](docs/ISP-COMPANY-FINANCE.md), [dispatch](docs/ISP-WORK-SCHEDULE.md) and [cable inventory](docs/ISP-FIBER-DRUMS.md). This current design supersedes the operating sequence in older, dated research snapshots.

The central multi-branch workspace is available under **Admin → ISP platform** on the existing server. It includes branch access assignments, customer/service inventory, invoices and partial manual payments, a financial journal, gateway enrollment and cached telemetry, durable sale receipt synchronization, FTTH inventory/port assignments, pole survey printing and work orders. See [setup, billing rules and current limits](docs/ISP-OPERATIONS.md).

HSGQ and VSOL use read-only standard SNMP monitoring with configurable model OIDs. Enrolled monthly services receive recurring prepaid invoices and payment-triggered activation with gateway acknowledgements. Private FreeRADIUS provides PAP/CHAP and bounded PPPoE subscription roaming; the built-in gateway has an explicit RADIUS mode. Optical OIDs need the actual model MIB, and OLT write provisioning and shared coin-wallet roaming remain separate stages. Existing local paid access continues independently. See the [architecture](docs/CENTRAL-ISP-PLATFORM.md) and [feature roadmap](docs/FEATURE-ROADMAP.md).

The [research-led customer workflow](docs/ISP-CUSTOMER-WORKFLOW.md) adds a plan catalog, frozen sold-service terms, customer workspace and service-linked installation checklists. See the [platform comparison and delivery sequence](docs/ISP-RESEARCH-AND-BUILD.md).

The [support and customer portal](docs/ISP-SUPPORT-AND-PORTAL.md) connects scoped tickets, SLA queues, correlated incidents and physical circuits. Customers can use [hosted invoice checkout](docs/ISP-INVOICE-CHECKOUT.md) when the gateway is configured. Provisioning readiness exposes missing hardware qualifications rather than guessing OLT write commands.

The current workflow is **Add client → plan and billing policy → Done**. Complete installation to start the saved prepaid or postpaid monthly agreement automatically. Future invoices, overdue suspension and confirmed-payment reconnection follow that policy. The customer directory has separate connection and billing status, row actions and printable statements. See [the simple client guide](docs/ISP-CLIENT-DIRECTORY.md).

Optional [managed reminder delivery](docs/ISP-MANAGED-NOTIFICATIONS.md) connects Android SMS Gateway and Resend through the existing Billing reminders screen. New routes start paused; branch overrides, consent, original message identity and delivery evidence stay explicit.

## TR-069 and OLT management

**ISP → Network → Devices** groups OLTs and TR-069 CPEs in one place. OLT status,
ports and ONU inventory come from background read-only SNMP collectors. The
Queenslink QLT-E04I profile is qualified for the observed V3.4.3 firmware's
MAC/position/status table; optical and distance fields remain unknown until their
model mapping is verified. See [OLT management](docs/ISP-OLT-MANAGEMENT.md).

The [TR-069 integration](docs/ISP-TR069.md) connects GenieACS, links CPEs to branch
services and records refresh, reboot and proven WiFi operations. Commands keep
queued, uncertain and observed outcomes distinct. Administrator review of an
uncertain job records an acknowledgment without retrying or claiming success.

The optional [local ACS installer and backup](docs/ISP-LOCAL-ACS.md) hosts GenieACS
with a separate authenticated MongoDB instance. Platform records stay in
PostgreSQL. Initial protocol listeners are private; CPE ingress is configured
separately for a stable address and access policy.

## Compact admin console

All eleven admin modules, including Network, use compact headers, tables and consistent action icons. Hover or focus an icon for its hint. Help buttons open explanations without leaving the form; Escape closes help. Mobile controls retain 44px touch targets, and lengthy tables scroll within their panels. Customer portal designs remain independent of these admin styles.

## Network reliability and diagnostics

Network is organized as **Health · WAN · Customers · Diagnostics · Changes**. It adds timed confirmation and configuration rollback, serialized network applies, cached WAN quality and DNS checks, customer diagnostics, conflict preflight, sampled connections, WAN drain mode and redacted configuration history. Customer IPv6 is explicitly blocked while paid access remains IPv4-only. See [network operations, limits and recovery](docs/NETWORK-OPERATIONS.md).

Stations show a sortable **Active clients** count and the same count in station details. The visible Stations page refreshes counts every five seconds using one grouped read query. Counts include active, unexpired paid access attributed to the last credited station; paused, expired, blocked and unassigned access is excluded. This is paid-session attribution, rather than a physical AP association count.

Connected customers defaults to **Active paid only**. Click a station’s active-client count to open that station’s active paid sessions; station matching uses IDs, so identically named stations remain separate. Choose **All sessions** to manage paused or blocked records. Counts compare expiration timestamps as timestamps, including legacy UTC values and explicit timezone offsets.

Select customer checkboxes or the header checkbox, then **Delete selected** to remove up to 500 explicit records in one confirmed batch. Selection survives live polling and is cleared when filters change; records leaving the current view are deselected. Deletion removes paid access and remaining time while retaining sales, points, device identities and bypass configuration. Any selected customer with open or recoverable coin insertion blocks the entire batch. Single-record deletion uses the same protection. Owner/Admin and Technician session-management permissions apply; Viewer cannot delete.

## WAN sources

Use **Network → WAN & Failover → Add WAN source** for DHCP, static IPv4 or PPPoE, with an optional VLAN tag. See [WAN source setup](docs/WAN-SOURCES.md).

## Multi-WAN balancing

**Network → WAN & Failover** offers Sticky connections, PCC, per-device affinity, ECMP and failover. See [mode behavior and limitations](docs/MULTIWAN-MODES.md).

## Update an installed server

Open **System → Updates**, click **Check for updates**, then **Update from GitHub**. Owner/Admin access is required. The updater uses this repository’s `main` branch, saves backups, reports progress and restores the previous application if startup fails. See [GitHub update details](docs/GITHUB-UPDATES.md).

## Install from GitHub

On a **fresh Ubuntu or Debian server**, download and run the GitHub installer:

```sh
sudo apt-get update
sudo apt-get install -y curl
curl -fsSL https://raw.githubusercontent.com/kentsaranillo/UBUNTU-VENDO/main/install.sh -o install-vendo.sh
sudo bash install-vendo.sh
```

The installer lists interfaces and asks for your WAN port, dedicated customer port, and trusted management IPv4 subnet. External access point/LAN mode is the default. It downloads the source from GitHub, installs prerequisites, Node.js and PostgreSQL, configures VendoOS services, and prints the generated administrator password. The selected Git commit is recorded in `/opt/debian-vendoos/INSTALL-SOURCE`. WAN addressing stays under the existing DHCP/static configuration.

To check settings first, replace the example interface names and subnet with your own:

```sh
sudo bash install-vendo.sh --check \
  --wan-if enp2s0f0 --customer-if enp2s0f1 \
  --management-cidr 192.168.1.0/24
```

Remove `--check` to install. Add `--mode wifi` for a supported WiFi AP adapter, `--ref v0.10.5` for the published installer revision, or `--yes` for unattended installation with all three network settings supplied. Use local console access for the first network setup. Open `http://SERVER-IP:3080/admin` afterward. See [GitHub installer options and verification](docs/GITHUB-INSTALLER.md).

An existing VendoOS installation is refused **before any package, application or network changes**. For an installed system, use the release deployment workflow below; do not rerun the fresh installer.

Recent features include Lite, Neon and Battle Royale portals, voucher print templates, pause/resume, PayMongo settings, backup and restore, weighted Multi-WAN routing, HTTPS and DNS-over-HTTPS WAN checks, per-WAN diagnostics, and ESP fleet firmware downloads. Payment setup is documented in [payments and loyalty](docs/payments-ads-loyalty.md). Firmware builds and installation-key requirements are in [fleet firmware](firmware/fleet/README.md).

For application source updates, use the validated release installer on the server:

```sh
sudo sh /opt/debian-vendoos/deploy/debian/deploy-release.sh /path/to/release.tar.gz
```

It backs up source and the database, validates syntax, restores executable permissions, checks startup, and restores the previous source release if startup fails. Operating-system service changes require installation of the updated unit files separately.

Version 0.4 adds centralized fleet operations and Debian-managed customer VLANs: live customer control, per-station rates, voucher batches and sellers, sales exports, cash variance, gateway health, backups, staged ESP firmware releases, automatic 802.1Q interfaces, VLAN DHCP scopes and captive firewall membership. It also adds configurable WAN/customer/AP-bridge roles, per-VLAN CAKE shaping, automatic vendo selection by customer zone, and browser-bound recovery when a phone rotates its private MAC. It remains a fully Debian-native gateway and does not require MikroTik RouterOS.

A self-contained WiFi-vendo gateway for Debian. It does **not** require MikroTik, RouterOS, RADIUS, Docker, or a cloud connection.

Debian performs all gateway duties:

- WiFi access point through `hostapd`, or an external access point through a dedicated LAN port
- DHCP, DNS, and captive-portal discovery through `dnsmasq`
- internet NAT and MAC-based access enforcement through `nftables`
- Node.js controller and responsive customer/admin interfaces
- PostgreSQL database, automatic backups, sales, vouchers, rates, and audit events
- multiple ESP vendo stations, exclusive 60-second coin-slot leases, duplicate-safe pulses, and remote commands
- time stacking, pausing/resuming, live countdowns, and automatic connection when a paid coin lease expires

## Network layout

All roles sign in at `/admin` with their own credentials. Seller accounts automatically open `/seller`, Collector accounts open `/collector`, and administrative roles open their permitted dashboard modules. An Owner or Admin creates those accounts under System → Team access. The Staff portal access form links a seller code or assigns collector stations. Reload accounts in that form after creating a new account.

Sellers issue vouchers using enabled Admin rates, print their own stock, and record received payments with Mark sold. Issued voucher face value is separate from recorded sales. Collectors see assigned station balances and record counted cash, variance and notes. Collection receipts belong to the signed-in collector. Submissions use idempotency keys to prevent duplicate financial operations on retries. These roles use dedicated scoped APIs and are redirected from the Admin dashboard.

```text
Internet
   |
[Debian WAN: eth0]
[Debian VendoOS]
[Customer WiFi/LAN: wlan0 or enp2s0] --- phones + ESP vendo stations
```

Use a dedicated customer interface. Never use the same interface for both WAN and customer traffic.

### Multi-WAN load balancing and failover

Open **Network → Multi-WAN**, add each internet interface, confirm its IPv4 gateway, choose a weight, and set a health target. Saving while the enable switch is off stores the configuration without changing live routes. When enabled, VendoOS installs a weighted ECMP default route at metric 20 while retaining the DHCP/static default route as an emergency fallback.

- Weight `2` receives approximately twice as many new connections as weight `1`.
- Load balancing is per connection, so a single download uses one WAN rather than bonding both links.
- A WAN leaves the route after two failed five-second checks and returns automatically after a successful check.
- The firewall and NAT WAN-interface set follows all configured uplinks automatically.
- Do not assign a customer LAN, AP bridge, or VLAN trunk interface as a WAN.

### Mode A: Debian creates the WiFi network

The WiFi adapter must support AP mode (`iw list` should show `AP`).

```sh
sudo CUSTOMER_IF=wlan0 WAN_IF=eth0 HOTSPOT_MODE=wifi \
  SSID=VendoOS-WiFi bash deploy/debian/install.sh
```

### Mode B: external access point

Connect a dedicated Debian Ethernet port to an access point configured in **AP/bridge mode**. Disable DHCP and NAT on that access point.

```sh
sudo CUSTOMER_IF=enp2s0 WAN_IF=eth0 HOTSPOT_MODE=lan \
  bash deploy/debian/install.sh
```

If the WAN interface is also connected to a trusted management LAN, allow only that subnet to reach the dashboard:

```sh
sudo CUSTOMER_IF=enp2s0 WAN_IF=eth0 HOTSPOT_MODE=lan \
  MANAGEMENT_CIDR=172.16.20.0/28 bash deploy/debian/install.sh
```

The installer supports Debian/Ubuntu on amd64, arm64, and armhf. It installs Node.js 22, creates a restricted service account, generates the secrets, configures services, and runs a health check.

## First login

At the end of installation the terminal displays the generated admin password.

- Portal: `http://10.88.0.1:3080/`
- Admin: `http://10.88.0.1:3080/admin`
- Configuration and secrets: `/etc/debian-vendoos/vendo.env`
- Database: PostgreSQL `vendoos`, configured by `DATABASE_URL`
- Backups: `/var/backups/debian-vendoos/`

Do not expose port 3080 on the public WAN. Remote administration should use a VPN such as WireGuard or Tailscale.

## Enroll a vendo station

The ESP calls `POST /api/device/provision` once after a reset using the provisioning key in `/etc/debian-vendoos/vendo.env`. The server returns its unique device token. It then sends a heartbeat every 15 seconds.

Each heartbeat tells the controller whether a customer owns the coin slot. The enable output is active only during that lease. Coin pulses are accepted only for the active customer, and every pulse has a unique ID so retries never double-credit.

See [ESP protocol](docs/esp-protocol.md) for the exact requests.

## Multiple stations on one customer network

All online vendos can share the same customer network. A captive popup cannot physically know which coin slot a person is standing beside, so VendoOS provides two reliable association methods:

1. the customer selects the nearby station by name; or
2. a station-specific QR/NFC link opens `http://10.88.0.1:3080/?machine=ID` and locks the portal to that online station.

This is safer than guessing by signal strength or IP address.

## Operations

```sh
sudo systemctl status debian-vendoos vendo-access-sync vendo-multiwan vendo-dnsmasq vendo-hostapd
sudo journalctl -u debian-vendoos -f
sudo /opt/debian-vendoos/deploy/debian/health-check.sh
sudo systemctl reload vendo-firewall
sudo systemctl start vendo-backup.service
```

### Verify and restore a database backup

Daily and dashboard-created backups are checked with PostgreSQL dump validation. From **Admin → System → Backups**, admins can download any listed copy, run **Verify** to test a temporary restore copy, or use **Restore** to replace the live database after an explicit confirmation. The UI restore pauses the controller briefly and saves a pre-restore safety copy first. To test a backup from the shell without changing the live database, run:

```sh
sudo /opt/debian-vendoos/deploy/debian/restore.sh --test vendo-YYYYMMDDTHHMMSSZ.dump
```

To restore after checking the filename and timestamp, run:

```sh
sudo /opt/debian-vendoos/deploy/debian/restore.sh --apply vendo-YYYYMMDDTHHMMSSZ.dump
```

The restore script validates the file and asks the operator to type `RESTORE`. It first saves the current database as `pre-restore-*.dump`, pauses the controller and database sync services, then swaps in the backup and restarts them. A restore rolls back the entire database, including sales, vouchers, users, rates, and network settings; it is not a partial restore. The safety copy can be restored by the same command if needed.

Edit `/etc/debian-vendoos/vendo.env`, then restart affected services:

```sh
sudo systemctl restart vendo-network vendo-dnsmasq vendo-hostapd vendo-firewall debian-vendoos vendo-access-sync
```

The firewall installer owns only `table inet vendo`; it does not flush unrelated nftables rules.

## Captive portal behavior

The customer portal stays on HTTP. Android, iOS, Windows, Firefox and many Linux clients use platform connectivity-check endpoints, which VendoOS answers locally. Captive clients receive an HTTP redirect; authorized clients receive the expected success response. HTTPS is not intercepted.

HTTP installations do not advertise DHCP option 114: RFC 8908 requires an HTTPS captive API. The local `/api/captive` diagnostic returns `application/captive+json`, private/no-store responses and active-session remaining seconds. This HTTP deployment is not a full RFC 8908/8910 CAPPORT implementation.

Each theme loads one fingerprinted stylesheet and one compatible script. Run `npm run build:portal` after editing portal JavaScript or CSS and commit `public/portal-dist/`. The Lite stylesheet is approximately 7.6 KiB gzipped. The script uses XHR when fetch is unavailable and memory storage when browsers block local/session storage. Dialog keyboard focus, inline voucher errors, readable input text and visible focus indicators support captive webviews and assistive technology. Current Chromium, Firefox and WebKit are covered by automated checks; unsupported historical browsers are not guaranteed.

## Station rates

In **Vendo Stations**, use the **Rates** tag icon on a station to open its current package selections. Select packages and save station rates. Package edits are shared across stations using that package; create a new non-default package and assign it to one station for a different price or duration. Only Owner/Admin can change rates.

## ZeroTier remote administration

Open **System > Remote access** as Owner/Admin and select **Automatic setup**. VendoOS installs ZeroTier if missing, creates a private self-hosted network, joins the server and displays its Network ID and remote admin address. No pre-existing Network ID or Central account is needed. Install ZeroTier on a trusted phone/PC, join the displayed ID, then authorize its Node ID in this panel. Revoke access in the same table.

To join a network owned by another ZeroTier account, enter its 16-character Network ID under **Join another ZeroTier network**. The owner authorizes the displayed Server Node ID in their controller/Central account. Joined networks show their authorization status and admin addresses; **Leave** removes an external membership while the automatic management network is protected. Multiple memberships are supported. Only non-conflicting private IPv4 addresses are applied; imported managed routes, default routes and DNS are disabled. This feature joins ZeroTier networks, not OpenVPN or WireGuard accounts. See the [ZeroTier CLI documentation](https://docs.zerotier.com/cli/).

Remote access permits SSH (22) and the admin HTTP service (3080), plus diagnostic ICMP. It does not route into customer LANs or alter WAN default routes/DNS. HTTP admin traffic travels inside the encrypted ZeroTier tunnel. Setup and refresh run in a fixed root service; the web process cannot read ZeroTier's API token. A path unit processes requests and a timer refreshes status and restores remote firewall rules after reloads. Both start on boot.

New installations use the supported 1.14 package branch, pinned in `/etc/apt/preferences.d/vendo-zerotier`; its published license changes to Apache-2.0 on 2026-01-01. Existing ZeroTier packages are preserved. Review licensing before choosing newer self-hosted controller versions. Vendor references: [support](https://github.com/zerotier/ZeroTierOne/security) and [1.14 license](https://github.com/zerotier/ZeroTierOne/blob/1.14.2/LICENSE.txt).

PostgreSQL backups do not contain the remote controller identity. Preserve `/var/lib/zerotier-one` and `/var/lib/vendoos-remote` separately in an encrypted, root-only system backup. Restoring a different node identity changes the controller Network ID; repair refuses to overwrite an existing identity.

After coin or voucher credit, the entitlement synchronizer puts the device MAC in a timed nftables set. Internet forwarding then starts without adding a RouterOS user or profile.

## Development

Requires Node.js 22.5 or newer and PostgreSQL. See [PostgreSQL operations](docs/postgresql.md) for installation, cutover, backup and test configuration.

```powershell
$env:TEST_DATABASE_URL='postgresql://test_user:test_password@localhost/vendo_test'
$env:DATABASE_URL=$env:TEST_DATABASE_URL
$env:ADMIN_PASSWORD='Development-password-123!'
$env:PROVISION_KEY='development-provision-key-123456'
$env:ALLOW_TEST_MAC='1'
npm.cmd test
npm.cmd run check
node server.js
```

The automated end-to-end test uses a temporary database and covers provisioning, heartbeat, coin leasing, duplicate pulses, time credit, pause/resume, vouchers, remote commands, admin authorization, and the portal assets.

## Current production boundary

This first release is a solid single-gateway system. One gateway can run many ESP stations and customer devices on its hotspot zone. For multi-site roaming or tens of thousands of concurrent clients, add a central PostgreSQL/control plane and site gateways; do not stretch one Layer-2 customer network between sites.
# Payments, sponsored ads, loyalty and offsite recovery

See [payments, ads, loyalty, and backup setup](docs/payments-ads-loyalty.md) for PayMongo Hosted Checkout configuration, public HTTPS/webhook requirements, campaign management, reward points, and optional encrypted offsite backups.

Voucher batch reprints: in **Vouchers > Manage vouchers**, enter the original batch code, choose a status filter and select **Reprint batch**. Existing voucher codes, validity and redemption status are retained. The print preview offers economy, strip and card templates. Used, disabled and expired codes remain visibly marked. Batches above 10,000 require a narrower selection.

Each **Vendo stations** row includes **Reset sales** for Owner/Admin. Confirmation identifies the selected station. The controller creates a PostgreSQL backup, then clears that station's sales history and cash-waiting total in one transaction. Active coin insertion blocks the reset. Other stations and existing customer access time are retained.

The station inventory uses compact desktop rows and responsive mobile cards. Icon actions provide View, Restart, Edit, Reset sales and Delete with accessible names and tooltips. View opens a read-only details dialog containing firmware, GPIO assignments, network and heartbeat telemetry. Existing write permissions and reset confirmations apply.

Admin module presentation is enhanced by `public/admin-workspace.css` and `public/admin-workspace.js`. It provides compact tables, labeled filters, scoped summary metrics, action icons and responsive forms across the operational modules. Network is explicitly excluded from DOM enhancement and styling; changes must preserve its computed layout and controls. The customer portal and its editor preview are excluded from action enhancement.

IPoE and PPPoE subscriber servers are managed in **Network → Customers → IPoE / PPPoE**. See [subscriber setup, architecture and verification](docs/SUBSCRIBER-SERVERS.md).


### Unified FTTH operating workflow (v0.16)

The ISP workspace connects subscriber CRM, installation work, physical fiber
assignments, recurring prepaid billing, payment records, gateway/RADIUS access,
stock custody and support in five task groups. **New connection** creates a
customer, a quoted-plan service and an installation order in one retry-safe
transaction. It never bills or enables access by itself.

[End-to-end operator guide](docs/ISP-END-TO-END.md) ·
[Inventory and material controls](docs/ISP-INVENTORY.md) ·
[Workspace navigation](docs/ISP-WORKSPACE.md).

Customer progress separates operator installation evidence, physical circuits,
ONU verification, payment eligibility and gateway-confirmed application. Exact
HSGQ/VSOL provisioning requires a qualified model/firmware adapter and live
read-back; the dashboard cannot infer it from a connected circuit.


### Clear business navigation (v0.17)

Vendo and ISP use separate workspace menus in one sidebar. ISP daily work is
organized as Today, Customers, Billing, Network and Operations; Setup is separate.
Customers open on their own page with Summary, Services, Billing, Work and Support
sections. Billing separates Invoices, Payments, Recurring billing and Reports.
[Navigation and operating process guide](docs/ISP-NAVIGATION-AND-PROCESSES.md).


### Workflow contracts (v0.18)

Billing edits use a configuration revision so two operators cannot silently
overwrite one another. Work orders validate branch staff and legal transitions
with explicit reasons and completion evidence. Network writes remain coordinated
independently of recovery mode, and network/coin admission is protected against
concurrent starts. GUI actions follow these backend contracts.
[ISP development standard](docs/ISP-DEVELOPMENT-STANDARD.md).

Client billing and directory: [simple monthly workflow, status labels and client actions](docs/ISP-CLIENT-DIRECTORY.md). Latest: [0.27.0](docs/releases/v0.27.0.md).
