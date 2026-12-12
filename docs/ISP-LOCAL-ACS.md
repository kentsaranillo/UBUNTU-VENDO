# Optional local GenieACS engine

The ISP dashboard is the operator interface. GenieACS supplies the CWMP protocol engine; it keeps its own MongoDB database, independent of the platform PostgreSQL database. This optional installer is for the existing Ubuntu 26.04 amd64 server with AVX, existing Node.js >=18/npm, systemd, and at least 3 GiB free storage.

## Install and verify

From the project checkout, as root:

```sh
python3 deploy/debian/install-genieacs.py --check
python3 deploy/debian/install-genieacs.py
systemctl is-active vendo-acs-mongodb vendo-acs-nbi vendo-acs-cwmp
curl --fail --silent 'http://127.0.0.1:7557/devices/?limit=1'
```

`--check` performs read-only OS/CPU/dependency/path/process/listener checks. It does not install packages, generate credentials, or change services. The installer refuses unknown existing MongoDB processes, installations, conflicting ports, and unrecognized ACS state. It never stops or restarts Vendo, changes interfaces/firewall rules, or uses Docker.

The first install downloads the official MongoDB 9 signing key from `https://pgp.mongodb.com/server-9.asc`, checks its primary fingerprint `B3B42B6C39E5CDDEC0A27E3CF366D55B602E502D`, and uses a dedicated `signed-by` APT source for the official Ubuntu `resolute/mongodb-org/9.0` repository. The stock Mongo service is masked before installing a fresh package. No pre-existing Mongo service is adopted or modified.

GenieACS is pinned to **1.2.16**, installed under `/opt/vendo-acs` with an npm dependency lockfile; reruns do not upgrade it or MongoDB. Exact installed Mongo version is recorded in `/etc/vendo-acs/installation.json`. Modified existing service/env/config files cause a refusal rather than a silent overwrite. A staged failed installation can be rerun; generated credentials and database contents are retained. Do not remove the credentials or marker to force a new install over existing data.

On older AVX-capable CPUs, the Ubuntu 26.04 database-tools package can exit 127 because it requires the x86-64-v3 instruction set. The installer tests both tools and, only for that loader failure, uses `setup-acs-tools.py` to install the pinned official Jammy **100.20.1** tools privately under `/opt/vendo-acs-tools`. It verifies the MongoDB signing key, signed repository Release, package-index checksum and exact package SHA256/size before extraction; both binaries must run successfully before publication. It changes no installed package or APT source for this fallback. Backups verify the private binary hashes and include the bundle. Inspect it with `python3 deploy/debian/setup-acs-tools.py --check`. MongoDB documents 100.20.1 support for server 9.0 in its [database-tools compatibility guide](https://www.mongodb.com/docs/database-tools/).

| Component | Listener | Identity / limits |
| --- | --- | --- |
| MongoDB | `127.0.0.1:27018` | `vendo-acs-db`, separate `/var/lib/vendo-acs/mongodb`, authentication enabled, 512 MiB WiredTiger cache, 1 GiB systemd MemoryMax |
| GenieACS NBI | `127.0.0.1:7557` | `vendo-acs`, one worker, 512 MiB MemoryMax |
| GenieACS CWMP | `127.0.0.1:7547` | `vendo-acs`, one worker, 512 MiB MemoryMax |

Mongo admin, restricted engine database, and CPE CWMP credentials are independently generated. `/etc/vendo-acs/credentials.json` and `engine.env` are root-owned mode `0600`; systemd reads the environment file and supplies only the restricted engine Mongo credential. The engine user receives `readWrite` solely on database `genieacs`. Credentials are never included in installer output or command arguments. Mongo `cwmp.auth` is seeded with `AUTH(randomUsername, randomPassword)` and verified before CWMP is enabled, so the default permissive GenieACS authentication is never intentionally exposed.

## Connect the ISP dashboard

In **ISP → Network → Devices → TR-069 → ACS settings**, an owner/admin can set:

- API URL: `http://127.0.0.1:7557`
- Username/password: empty for this private local NBI (GenieACS NBI has no built-in HTTP authentication here)
- Enable polling, then **Sync ACS**.

NBI is a privileged management API. It is intentionally reachable only from the server itself. Do not bind or proxy it publicly. Local privileged processes/users remain part of the trusted server boundary.

The CWMP listener also remains **loopback-only** until the operator has selected the CPE-reachable address, TLS endpoint/certificate, device credentials and access policy. No remote CPE can enroll while it remains loopback-only. This initial private installation is not a claim that an ONU is enrolled or provisioned. Retrieve CPE credentials locally from the root-only file when configuring an actual device; do not copy them into chats, screenshots, shell arguments or public notes. Configure the corresponding `Device.ManagementServer` or `InternetGatewayDevice.ManagementServer` values supported by that device. A separate reviewed TLS/private-network setup is required before remote enrollment; the installer does not expose a public listener.

Queued provider jobs, last Inform timestamps and missing provider tasks do not prove current connectivity or successful device application. The dashboard keeps these states distinct. No factory reset, firmware flashing, model-specific OLT write commands, or invented production devices are installed.

## Dynamic management

From version 0.35.0, **ISP → Network → TR-069 → Edit network** controls the management VLAN, addressing, DHCP policy and HTTPS port. Enable endpoint synchronization with the current matching configuration before changing the network. The managed worker preserves the installed CA/server key, renews the leaf certificate, checks listener readiness and participates in network rollback. Existing device registrations block disruptive changes. See [dynamic TR-069 settings](ISP-TR069.md#dynamic-system-settings). The commands below remain available for initial installation and explicit manual recovery.

## Optional CPE-facing private HTTPS ingress

The management rollout uses static gateway **`10.69.0.1/24`** on bridge `br-tr069`, with tagged management port `enp2s0f1.4091` (VLAN 4091). The CPE-facing endpoint is **`https://10.69.0.1:7548/`** after the network coordinator has made that gateway ready and the explicit migration succeeds. The earlier `172.16.20.11` endpoint used a DHCP uplink address; it is retained only as a rollback address in the migration certificate, not as an additional listener. The ACS helper does not create the VLAN/DHCP/firewall or change WAN routing and never changes the NBI/CWMP loopback engine binds. The network module owns the management access policy: remote CPE HTTPS access to `10.69.0.1:7548` is limited to `br-tr069`/the owned management VLAN 4091 path, while server-local loopback health checks remain allowed. Other incoming interfaces cannot use that endpoint. The admin CA download still uses the normal authenticated admin interface on port 3080; it does not open the ACS endpoint to the WAN or PC management uplink.

```sh
python3 deploy/debian/setup-genieacs-ingress.py --address 10.69.0.1 --check
python3 deploy/debian/setup-genieacs-ingress.py --address 10.69.0.1
systemctl is-active vendo-acs-https
curl --cacert /etc/vendo-acs-ingress/ca.crt https://10.69.0.1:7548/
```

For a fresh ingress, the commands above require the management address to be assigned first. For the existing uplink ingress, use the explicit migration below; ordinary reruns reject a different saved address. A separate Node HTTPS service terminates TLS using a locally issued certificate with this exact IP SAN and forwards only to fixed CWMP `127.0.0.1:7547`. NBI remains private at `127.0.0.1:7557`; there is no NBI/public management proxy. CWMP authentication is still enforced by the engine's existing `cwmp.auth`. The proxy preserves authentication challenges and session cookies, strips hop-by-hop/spoofed forwarded headers, restricts methods to GET/POST, caps requests at 2 MiB, and uses TLS 1.2 or newer. It performs no device provisioning and sends no CPE credentials in setup output.

### Explicit zero-CPE migration to management VLAN 4091

After the network coordinator reports the new gateway ready:

```sh
python3 deploy/debian/setup-genieacs-ingress.py --address 10.69.0.1 --migrate-address --check
python3 deploy/debian/setup-genieacs-ingress.py --address 10.69.0.1 --migrate-address
curl --cacert /etc/vendo-acs-ingress/ca.crt https://10.69.0.1:7548/
```

Migration requires zero actual CPE registrations from the private NBI, checked before and again after stopping only the HTTPS proxy. Both the new address and old rollback address must already be assigned locally. The port remains 7548. The existing CA, CA key, server key, CWMP credentials and private NBI/CWMP binds are preserved. A new leaf certificate includes the new IP and old IP SAN, while the listener binds only `10.69.0.1`. No CPE is invented or claimed enrolled by the migration.

The helper verifies the staged leaf's CA, both IP SANs, expiry and matching existing server key before stopping the proxy. It atomically publishes a root-only backup under `/etc/vendo-acs-ingress/migrations/<timestamp>-<random>/`, containing exact original config/certificate/extension/drop-in bytes and modes plus a manifest. A management-only systemd drop-in orders the proxy after and wants `vendo-vlan-sync.service`; the network coordinator still owns gateway readiness. Any previous management drop-in text is preserved and backed up.

If starting or validating the new TLS listener fails, the helper restores the exact old config, certificate, extensions, management drop-in and previous proxy active state, verifies the old endpoint when it was running, and records `rolled_back`. It stops no MongoDB, NBI, CWMP or Vendo service. A process crash or failed rollback leaves `migration-pending.json`; later setup runs refuse further changes. Recovery then requires inspecting its protected backup manifest, restoring the saved files/modes and previous drop-in presence, reloading systemd, restoring the saved proxy active state and verifying its saved old endpoint before clearing that marker. Keep the CA/private keys unchanged during recovery.

Each downstream CPE TLS connection owns its own upstream keep-alive socket, because GenieACS associates authentication/session state with that socket. Connections are never pooled across CPEs. Administrators can see the configured endpoint, certificate expiry and **Download CA** action in **ISP → Network → Devices → TR-069**. The authenticated download contains only the public CA certificate. Credentials and private keys remain root-only on the server.

The dedicated `vendo-acs-https` unit runs as `vendo-acs-proxy`; systemd supplies the root-only server key through `LoadCredential`. The public CA is `/etc/vendo-acs-ingress/ca.crt`. **Install that CA on each supported CPE through its documented trusted-certificate facility before setting the ACS URL.** Do not disable CPE certificate verification. Some CPEs cannot import a private CA or support the required TLS; those devices need a separately designed supported trust/address solution. Installing this listener does not establish CPE compatibility or remote enrollment. Test one actual CPE before rollout.

The leaf certificate lasts 365 days; the helper refuses a rerun when it expires within seven days and does not silently rotate the CA. Plan controlled certificate renewal while preserving the CA/trust chain. An address change requires the explicit zero-CPE migration above; changing the port or recovering partial certificate state requires manual review. An existing endpoint is not overwritten. The helper verifies local address assignment, secured ACS engine, conflicting listeners, the certificate chain/IP SAN and a CA-verified HTTPS handshake plus a response from the fixed local CWMP upstream before reporting readiness. It makes no firewall allowance; use the existing private-network path and separately authorize any future firewall change.

Back up `/etc/vendo-acs-ingress` (including its private CA/server keys), `/opt/vendo-acs-ingress/proxy.cjs`, and `/etc/systemd/system/vendo-acs-https.service` plus its `.service.d` directory as root-only secret material alongside the ACS archive. The ACS backup helper automatically includes these optional ingress paths when present, including the CA/private server keys, and pauses a running ingress before CWMP. Never distribute `ca.key` or `server.key`; only `ca.crt` is a trust artifact for CPEs.

## Separate protected ACS backup

The platform PostgreSQL backup does **not** include MongoDB, CPE registrations, ACS jobs, CWMP credentials or this engine configuration. Back up the ACS separately:

```sh
install -d -m 700 /root/acs-backups
python3 deploy/debian/backup-genieacs.py --quiesce \
  --output /root/acs-backups/acs-2026-12-10.tar.gz
```

Use a new archive filename. The helper requires explicit `--quiesce`, briefly pauses only a previously running optional HTTPS ingress, then the ACS NBI/CWMP units, dumps the dedicated Mongo instance including users/roles, archives credentials/configuration/units/npm lockfile, then starts the CWMP/NBI engine before restoring only the ingress that was running. Vendo and MongoDB stay running. This avoids an inconsistent standalone dump while ACS writers are active. Run it during an ACS maintenance period; CPE requests may fail during this brief pause. The helper shares the installer lock, keeps the database password in a temporary protected mongodump config instead of argv, publishes a mode `0600` archive atomically, and requires a root-only destination directory. Do not write directly to cloud/public/web directories. This archive contains secrets and is not encrypted; store an encrypted off-server copy using the organization's protected backup system.

No automatic restore is provided. Recovery needs an operator-controlled maintenance window: inspect the archive manifest, preserve the existing engine, rebuild an isolated compatible Mongo/GenieACS installation, stop only ACS NBI/CWMP, restore the Mongo archive and matching root-only credentials/configuration into the dedicated instance; when ingress is present, restore its original CA/private keys and certificate together so existing CPE trust is retained, verify restrictive roles and `cwmp.auth`, then start and test private NBI/CWMP before reconnecting CPEs. Never restore this dump into the platform PostgreSQL database or an unrelated Mongo installation. A real restore rehearsal on an isolated host remains necessary before treating the archive as proven recovery.

The initial archive was rehearsed on a separate loopback MongoDB instance at port **27019**, with no connection to production MongoDB. Bootstrap that empty instance with the backed-up administrator credentials, then restore in **two separate processes: application data first, administrator identities last**. The first `mongorestore --drop` pass excludes `admin.*`; the second includes only `admin.*` and uses `--numParallelCollections=1`. Both use a root-only configuration file containing the isolated destination and password, with credentials omitted from command arguments. Restoring administrator users invalidates existing authenticated sessions, so this ordering lets application indexes finish before identities are replaced. Reconnect afterward with the restored credentials and verify the restricted service account, rejected anonymous reads, `cwmp.auth` and configuration hashes. Preserve the original CA and private keys when restoring ingress trust. Replacement-host recovery still requires its own rehearsal.

## Troubleshooting

```sh
systemctl status vendo-acs-mongodb vendo-acs-nbi vendo-acs-cwmp
journalctl -u vendo-acs-mongodb -u vendo-acs-nbi -u vendo-acs-cwmp --since '-10 minutes'
ss -ltn 'sport = :27018 or sport = :7557 or sport = :7547'
```

Treat journals as private operational data. The installer prints bounded failure categories and does not echo raw child stderr or Mongo URLs. A partially installed engine does not require stopping Vendo to diagnose it. Running `--check` validates ownership/listener boundaries, while a normal rerun also verifies authenticated access, rejected unauthenticated reads, the exact CWMP auth expression, and private NBI HTTP health.

## Primary references

- [GenieACS installation guide, stable 1.2.16](https://docs.genieacs.com/en/stable/installation-guide.html)
- [GenieACS environment variables](https://docs.genieacs.com/en/stable/environment-variables.html)
- [GenieACS CPE authentication and AUTH expression](https://docs.genieacs.com/en/stable/cpe-authentication.html)
- [GenieACS NBI API behavior](https://docs.genieacs.com/en/stable/api-reference.html)
- [MongoDB Community installation](https://www.mongodb.com/docs/manual/administration/install-community-linux/)

The seven isolated installer/backup tests cover secret separation, loopback configuration, service identities/resource limits, credential-free process arguments, nonleaking errors, protected settings, authentication-before-CWMP ordering and ingress backup pause/resume ordering. Nine ingress Python tests cover address/conflict checks, key isolation, actual certificate SAN/trust preservation, explicit migration gating, CA/server-key preservation, exact config/certificate/drop-in rollback, candidate mismatch and refusal when CPEs exist. Two Node tests exercise real TLS, certificate trust/name rejection, CWMP challenge/header/body forwarding, bounded requests and isolated upstream socket reuse for two interleaved CPE connections. These tests do not replace Ubuntu runtime verification or actual hardware enrollment.
