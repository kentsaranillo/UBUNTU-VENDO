# KingsOS 0.49.6 fresh Ubuntu verification

Verified on 2026-12-29. Fresh installation source: [`442cdfb2c8b86c69ab6790c59e4769adcb652761`](https://github.com/kentsaranillo/UBUNTU-VENDO/commit/442cdfb2c8b86c69ab6790c59e4769adcb652761), fetched by the GitHub installer. The follow-up stock-service helper from [`a606c3c5119da9b39db38d338102e0badc41cc56`](https://github.com/kentsaranillo/UBUNTU-VENDO/commit/a606c3c5119da9b39db38d338102e0badc41cc56) was downloaded from GitHub, applied to that isolated installation and verified through another cold reboot. Release documentation does not change the tested code.

## Environment and isolation

- Fresh Ubuntu 24.04.5 amd64 cloud image, kernel `6.8.0-155-generic`, Node.js `22.24.0`, PostgreSQL `16.16`, nftables `1.0.9`.
- QEMU VM with its own kernel, writable system disk, network, systemd and database. Its local Docker runner was unprivileged, without host filesystem mounts, published ports or Docker socket access. Ubuntu and Node downloads passed their SHA-256 checks.
- LAN/external-AP mode with a real virtual 802.1Q customer interface, `lan0.10`, and a separate DHCP WAN. Two simulated customer devices used DHCP, their actual MAC addresses and normal gateway access rules. No test MAC header bypass was enabled.
- The production gateway was not accessed or deployed to. Live users, existing records and restorable production backups were not mounted, copied, edited or deleted.

## Runtime results

| Check | Result |
| --- | --- |
| Invalid port and overlapping network | Rejected on the actual Ubuntu VM before installation; consistent settings accepted. |
| Fresh GitHub installation | Exit 0; native service health and current successful WAN, VLAN and access-worker acknowledgements required. |
| Database ownership | `vendo_date` and `vendo_datetime` owned by `vendo` after installation and reboot. |
| Customer DHCP/DNS | Both clients received addresses and the advertised external resolvers; real DNS queries succeeded. |
| Unpaid access | Captive HTTP handling worked; unpaid HTTPS traffic was blocked. |
| Coin flow | Authenticated simulated station provisioned, slot acknowledged, pulse credited, duplicate rejected, session completed and kernel access granted. Public HTTPS with certificate verification succeeded. |
| Voucher flow | Generated voucher redeemed for the second client; upstream HTTPS succeeded. Pause blocked traffic and resume restored it. |
| Backup restoration | A newly generated backup restored its schema/data transactionally into a separate test database. Machine, pulse, voucher and entitlement counts matched; the restore database was removed afterward. |
| Reinstall protection | Existing installation refused; environment-file hash unchanged. |
| Reboot recovery | Two cold boots verified changed boot IDs. Core services had zero automatic restarts, worker acknowledgements succeeded, original coin/voucher records remained, and the paid voucher client regained internet access. |
| Replaced stock services | Stock `dnsmasq` remained masked after the final reboot, KingsOS DHCP stayed active, and the OS reported no failed units. |
| Persistent network settings | WAN DHCP retained, conntrack timeout remained `86400`, and customer IPv6 remained disabled on the dotted interface. |

## Failures found and fixed

The original installer could report success while the access worker failed with `Not a regular file: /dev/stdin`. Ubuntu's nftables 1.0.9 rejected Node's socket-backed stdin, leaving stored coin credit without kernel internet authorization. The worker now uses bounded batches in private regular files with cleanup on success and failure.

A subsequent fresh run exposed a startup race: a root worker could create shared PostgreSQL functions before the controller, preventing the `vendo` account from replacing them. The installer now bootstraps those functions as `vendo` and waits for controller schema initialization before starting root workers. The final pristine installation and cold reboot passed without manual database repair.

Port/subnet consistency checks, dotted-interface sysctl paths, persistent conntrack module loading and worker-readiness checks were also added. A missing `conntrack` dependency in the isolated CI packet job was corrected without weakening its assertions.

The final OS check also found that a missing optional `hostapd` could abort a combined service-disable command, leaving stock `dnsmasq` enabled and failing on boot. Each replaced stock service is now handled independently and masked. The follow-up helper passed its failure-propagation fixtures and actual Ubuntu reboot checks without interrupting KingsOS DHCP or paid access.

## Regression verification

[GitHub verification run 52538729034](https://github.com/kentsaranillo/UBUNTU-VENDO/actions/runs/52538729034) passed all four jobs for the final code:

- PostgreSQL 18 application contracts, with root-only cases exercised separately.
- Separate root installer verification: all nine cases passed, including the root-only paths.
- Desktop/mobile workflows: all 25 browser suites passed.
- Isolated packet checks: subscriber DNS, restricted payment access, dual-WAN failover/recovery and connection-accounting preservation passed.

## Limits

Coin input was simulated through the authenticated device API. No physical ESP, coin acceptor, WiFi radio or customer phone was used. WiFi-adapter AP mode and individual hardware models need separate hardware testing. These results do not certify every Ubuntu/Debian version or upstream ISP connection.
