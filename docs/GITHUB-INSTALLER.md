# Install KingsOS from GitHub

The entry point is `install.sh` at the repository root. It installs a fresh Ubuntu/Debian server with systemd. Source: https://github.com/kentsaranillo/UBUNTU-VENDO.

## Interactive install

```sh
sudo apt-get update
sudo apt-get install -y curl
curl -fsSL https://raw.githubusercontent.com/kentsaranillo/UBUNTU-VENDO/main/install.sh -o install-vendo.sh
sudo bash install-vendo.sh
```

Select separate internet/WAN and customer interfaces from `ip -br link`. Enter the trusted management computer's IPv4 `/32` or management subnet, such as `192.168.1.0/24`. The customer port must connect to an external access point in bridge/AP mode with DHCP/NAT disabled. The default customer gateway is `10.88.0.1/24`; connect a customer device there after setup. A local console is recommended while setting up a router.

## Settings and reproducible installation

```sh
sudo bash install-vendo.sh --check \
  --wan-if enp2s0f0 --customer-if enp2s0f1 \
  --management-cidr 192.168.1.0/24
```

`--check` performs only local validation; it does not fetch GitHub, install packages, write files, or change services/routes. Remove it to install with those settings. `--yes` skips the final prompt and requires all three network settings. `--mode wifi` uses a WiFi adapter with AP support instead of an external access point. `SSID`, `WIFI_COUNTRY`, `WIFI_CHANNEL` and the existing hotspot environment options are supported by the underlying installer.

```sh
sudo bash install-vendo.sh --ref v0.49.6 \
  --wan-if enp2s0f0 --customer-if enp2s0f1 \
  --management-cidr 192.168.1.0/24
```

A branch, tag or full Git commit may be selected with `--ref`. The default is `main`. Git fetches and checks out one exact commit; its hash and source repository are saved in `/opt/debian-vendoos/INSTALL-SOURCE`. For a fully pinned entry script, download `https://raw.githubusercontent.com/kentsaranillo/UBUNTU-VENDO/v0.49.6/install.sh` and run it with `--ref v0.49.6`. `--repo OWNER/REPO` supports a reviewed GitHub fork. Only GitHub HTTPS repository URLs are constructed; no personal credentials are embedded.

## Installation behavior

- Validates Ubuntu/Debian, systemd, separate existing interfaces and an IPv4 management CIDR before mutation. Rejects assigning the active SSH path as the customer interface.
- Refuses overlapping customer and existing interface networks. Gateway, CIDR, subnet, prefix, netmask and DHCP range must agree. Both the GitHub and native entry points perform these checks before package changes.
- Requires main port 3080, matching the gateway firewall and captive redirects. A non-default `PORT` is rejected before installation; port 3081 is reserved for the customer-only payment portal.
- Refuses an existing `/etc/debian-vendoos/vendo.env` or `/opt/debian-vendoos/server.js` before downloading or changing packages. Existing systems use `deploy/debian/deploy-release.sh`; SQLite installations need the documented PostgreSQL migration.
- Downloads source over HTTPS after acquiring the existing deployment/restore lock.
- Installs Git, certificates, curl, rsync, PostgreSQL server/client, nftables, dnsmasq, iproute2, kmod, sudo, PPP/PPPoE, OpenSSL, xz, Python and utility tools. WiFi mode adds hostapd and iw. Node.js is installed if below version 22.5, with a SHA-256 check against the official Node download manifest.
- Initializes the unprivileged `vendo` service account and PostgreSQL database, configures the customer gateway/firewall, and enables controller, access synchronization, VLAN, multi-WAN, backup and recovery services. Internet-interface addressing is not replaced with a fixed WAN IP.
- Creates shared PostgreSQL helpers as `vendo` and waits for controller schema initialization before starting root network workers.
- Loads connection tracking before its sysctl and persists that module load across reboot. Customer IPv6 sysctl paths support dotted VLAN interface names.
- Requires native service health and recent successful WAN, VLAN and access-worker acknowledgements before printing success. Diagnostics are saved in `/run/kingsos-install-readiness.log`. Secrets are stored root-only in `/etc/debian-vendoos/vendo.env`.

When changing the default customer subnet, pass a consistent set of settings. For example:

```sh
sudo env HOTSPOT_ADDRESS=10.99.0.1 HOTSPOT_CIDR=10.99.0.1/24 \
  HOTSPOT_SUBNET=10.99.0.0/24 HOTSPOT_PREFIX=24 HOTSPOT_NETMASK=255.255.255.0 \
  DHCP_START=10.99.0.20 DHCP_END=10.99.0.250 \
  bash install-vendo.sh --check --wan-if enp2s0f0 --customer-if enp2s0f1 \
  --management-cidr 192.168.1.0/24
```

Remove `--check` only when ready to install. The selected subnet must also be unused by remote/VPN routes and customer equipment; local interface checks cannot discover disconnected networks.

## Validation and limits

`node test/installer.test.js` covers worker readiness, read-only preflight, invalid/overlapping settings, active-SSH-path rejection, existing-install refusal, native preflight, successful mocked GitHub installation and cleanup on child failure. Run on Linux as root to include every fixture. Package, Git and network commands in the fixtures are mocked and do not affect the host.

KingsOS 0.49.6 also passed a [real fresh Ubuntu 24.04.5 VM installation and reboot test](testing/fresh-ubuntu-0.49.6.md), including DHCP/DNS, simulated coin credit to actual kernel authorization, public HTTPS, vouchers, pause/resume and backup restoration. No fresh install was executed on the production server. Physical coin acceptors, WiFi chipsets and other OS releases require their own testing.

If first installation fails after system changes begin, keep its error output and inspect `journalctl -u debian-vendoos -n 100`. The fresh installer deliberately refuses a partially created installation too; it does not delete data or guess whether a reinstall is safe.
