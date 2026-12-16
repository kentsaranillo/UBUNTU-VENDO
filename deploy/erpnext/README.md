# Kingslink ISP ERP development server

ERPNext is the main ISP ERP. **Vendo is a separate system.** Sharing a physical
development server does not share databases, logins, data directories or services.
Do not mount `/var/lib/debian-vendoos`, its environment file, PostgreSQL database,
Docker socket, host network or privileged network capabilities into this stack.

The `gateway-test` profile is a distinct telecom adapter sandbox. It uses the
existing ISP adapter code with a fresh database and fictional subscribers. It
does not connect to, adopt records from, or enable a bridge on the existing Vendo
installation. Its simulated network acknowledgements do not prove internet access.

## Components

| Component | Pinned version | Data owner |
| --- | --- | --- |
| Frappe / ERPNext | 16.65.0 /16.63.0, official image digest in Dockerfile.apps | ERPNext MariaDB |
| HRMS |16.60.3, exact commit in Dockerfile.apps | ERPNext MariaDB |
| Nexus Theme | exact version-16 commit `5e6615bf759b8cae80fb52c6e4249eeb45133940` | Theme Settings |
| Kingslink ISP | custom Frappe app in integrations/erpnext | ERPNext MariaDB |
| Development gateway | separate Node runtime | Its own PostgreSQL18 and data volume |

ERPNext supplies native CRM, invoices, payment entries, general ledger, buying,
stock, assets and reporting. HRMS supplies staff and payroll. Kingslink ISP adds
branches, plans, PPPoE/IPoE subscriptions, installation evidence, prepaid/postpaid
billing eligibility, durable outbox and authenticated cached network views.
One native ERPNext session opens these modules. Existing Vendo login remains independent.

Source and image versions are pinned before dependencies execute. Dependency
resolution still uses upstream release lockfiles; retain exact built images with
each backup. Images are built locally/on the server, not uploaded to a registry.

## Private preview setup

Requirements: Docker Compose, Python3.11+ with `cryptography`, Git, enough disk
for ERPNext images and **two** database snapshots. Reserve8GB RAM for this stack.
The private directory must be outside every Git checkout and web-served directory.

From the repository root:

```sh
python3 deploy/erpnext/create-preview.py --directory /home/administrator/isp-erp-development/private
docker build -f deploy/erpnext/Dockerfile.apps -t kingslink/erpnext-apps:16.63.0 deploy/erpnext
docker build -f deploy/erpnext/Dockerfile -t kingslink/isp-erpnext:0.2.1 integrations/erpnext
docker build -f deploy/erpnext/Dockerfile.gateway -t kingslink/vendo-gateway-test:0.45.0 .
docker compose -p kingslink-erpnext-dev --env-file /home/administrator/isp-erp-development/private/preview.env -f deploy/erpnext/compose.yaml --profile gateway-test config --quiet
docker compose -p kingslink-erpnext-dev --env-file /home/administrator/isp-erp-development/private/preview.env -f deploy/erpnext/compose.yaml --profile gateway-test up -d
python3 deploy/erpnext/preview-admin.py --env-file /home/administrator/isp-erp-development/private/preview.env install
python3 deploy/erpnext/preview-admin.py --env-file /home/administrator/isp-erp-development/private/preview.env bootstrap
```

Do not print `compose config` without `--quiet`: its expanded output contains
database secrets. Credentials are random, remain in private storage, and are not
default passwords. Owner login is native **Administrator**; the password is the
private `ERP_ADMIN_PASSWORD`. Never commit the env file, certificates or backups.

Bootstrap creates the editable native `Kingslink Sales Invoice` format from the
built-in Classic layout, with the native **Default** font using packaged assets.
It leaves the upstream standard format intact and preserves existing custom
formats/defaults on later runs. Explicit Google fonts can still require internet.
The initial native payment list includes paid amount, status, type and date;
existing global list settings and saved operator layouts are preserved.

Default HTTP access is loopback8088. On the shared development server keep that
binding and use an SSH forward from the development PC:

```sh
ssh -N -T -L 127.0.0.1:8089:127.0.0.1:8088 administrator@<current-server-SSH-IP>
```

Open `http://localhost:8089`; set private `ERP_BASE_URL` to that address before
running the install helper. The ERP listener/base URL then does not depend on a
WAN DHCP address. Reconnect SSH to the current management address if it changes.
Use `127.0.0.1:8088` for the separate PC-only QA installation so browser session
cookies remain isolated from the server's `localhost` session.
Publish no WAN listener, database, Redis or bridge port. The separate sandbox's
HTTP3088 remains loopback. `ERP_PRIVATE_SUBNET` and `BRIDGE_TLS_IP` must not collide
with other Docker networks. These addresses exist inside the container namespace,
not as customer VLANs or WAN addresses.

The pinned frontend image preserves browser Host/Origin (including the host
port), while the fixed `X-Frappe-Site-Name` selects the isolated ERP site. Native
same-origin polling GETs omit Origin, so only an absent header falls back to the
public scheme/host. Provided Origin values are never replaced. Socket.IO origin
and session checks remain enabled. Its authenticated internal
requests use `backend:8000`, rather than attempting to reach the PC's tunnel.
The image build fails if the pinned upstream proxy rules change unexpectedly.

After replacing development images, refresh the native cache before opening Desk.
Redis can retain an older asset manifest even when every container runs the new
image; that stale hash produces stylesheet 404s. Native web workers also retain
the shared map locally. Refresh clears Redis and restarts only the development
backend to discard those references. Expect a brief ERP pause; run it outside an
editing session. It changes no business records or operator settings:

```sh
python3 deploy/erpnext/preview-admin.py --env-file /home/administrator/isp-erp-development/private/preview.env refresh
```

`secrets-init` materializes private input files into app-owned named volumes.
This handles rootless UID mapping and Docker Desktop file modes without making
host private keys readable to other users. It has only user-namespace CHOWN
capability. It also assigns the empty site/log volume roots to application UID
1000 before the nonroot configurator runs; it never recursively changes existing
files. The configurator links an empty site's assets to the exact built image;
an existing unexpected asset target fails without being overwritten. It creates
an empty common configuration only when absent, before using native bench
settings commands; existing configuration is preserved. Normal app
containers are nonroot, drop all capabilities, use no host
network and receive read-only secret volumes.

## Linux rootless runtime

Use a rootless daemon on the shared Vendo host; a rootful Docker installation
can modify host firewall/NAT. The official procedure is
[Docker rootless installation](https://docs.docker.com/engine/security/rootless/).
Install `uidmap` and `slirp4netns`, use the official rootless installer as the
development user, verify release checksums for Compose/buildx plugins, and use
`docker --context rootless` for every build/run/compose command. Confirm:

```sh
docker --context rootless info --format '{{json .SecurityOptions}}'
docker --context rootless run --rm --network none hello-world
```

SecurityOptions must include `name=rootless`. Ubuntu's restricted user namespaces
may require a profile allowing `userns` **only** for the installed rootlesskit
binary. Load that specific AppArmor profile; do not globally disable AppArmor,
change WAN rules, or restart host networking. Enable user linger for this service
account if the development stack must survive SSH logout. This is development
hosting, not physical ONU/router qualification or a production data cutover.
The Python admin/recovery helpers explicitly select and verify the `rootless`
context on Linux before any Docker mutation. For shell commands use
`export DOCKER_CONTEXT=rootless` as well; Windows Docker Desktop is the separate
local preview mode used during development.

## Native theme and normal operation

Bootstrap uses native ERPNext's setup wizard to create a fictional Kingslink/PHP
company and native chart of accounts; it never runs on an unmarked site or a site
with another company. Installation creates only app metadata/permissions.
Nexus is actually installed and configured as `github-light`, `Compact`, with
its optional replacement home disabled. User theme preferences take precedence.

Use **ISP → Add subscriber → plan → Prepaid/Postpaid → Save**. PPPoE can be
automatic or manual; IPoE requires a MAC. Complete installation explicitly before
billing starts. Pay using native submitted Payment Entry allocations against the
invoice. Partial payment, draft receipt, write-off or browser return URL is not
payment proof. Payment cancellation, earlier overdue debt and manual holds affect
eligibility. Saved eligibility and gateway-confirmed application stay distinct.

Branch mapping and the private signed adapter are opt-in. See
[gateway setup](../../integrations/erpnext/GATEWAY.md) and
[exact protocol](../../integrations/erpnext/CONTRACT.md). Configure real gateway
credentials only after separate device/driver qualification. Online merchant
accounts, callbacks and a correct public HTTPS domain must be configured and
verified separately; the preview never makes a commercial charge.

## Certificates and key rotation

The preview CA signs only the isolated bridge's private IP certificate. Its
private signing key is discarded; private leaf key/trust material remains in the
protected generated directory. Strict verification stays enabled.

For renewal, schedule a short development maintenance window. Stop frontend,
workers/scheduler and gateway application writers; preserve both databases.
Run `create-preview.py --directory <private> --renew-certificate`, then run
`secrets-init`, and force-recreate `backend worker scheduler bridge-tls frontend
websocket gateway`. The generator atomically switches env paths to a complete
new immutable certificate bundle. Materializing named secret volumes changes
their contents for existing mounts; an old TLS process retains its loaded cert
until recreated. Restart the trusted clients/server together. Probe a signed
catalog request before resuming billing/outbox. Keep previous bundles until the
rotation is verified. Never work around failures with `verify=False`.

## Coordinated backup and restore rehearsal

This stack has **two** separate databases. A recovery set must keep both at the
same application checkpoint: ERP invoices/outbox/desired sequences, gateway
accepted sequences, and their original encryption keys. Restoring only one side
can reject newer grants as stale. Never regenerate either encryption key.

The preview helper pins the project, verifies Docker volume labels and refuses
arbitrary/live targets. It retains uniquely tagged exact application/database
images in a local `images.tar` (several GB; reserve adequate local disk), so later
build-tag updates cannot remove the only restorable image. It stops all application writers, records a read-only
snapshot, cleanly stops both databases, archives their data volumes plus site and
gateway data, retains private env/trust/key/config inputs, and resumes the exact
previously running development services. Expect a short development outage.

```sh
python3 deploy/erpnext/preview-recovery.py backup --env-file /home/administrator/isp-erp-development/private/preview.env --directory /home/administrator/isp-erp-development/backups/rehearsal-001
python3 deploy/erpnext/preview-recovery.py restore-check --env-file /home/administrator/isp-erp-development/private/preview.env --directory /home/administrator/isp-erp-development/backups/rehearsal-001
```

The restore check uses a new random `kingslink-erpnext-restore-*` project and new
volumes on a separate container subnet. Checksums and the exact app image must
match. It loads only the archive's unique recovery tags and restores the offline
volumes. The retained one-shot secrets initializer assigns the fresh log/site
mount roots and copies the retained private inputs; the configurator never runs
against restored settings. It then starts only databases/cache and verifies
native document counts and ordered full-record SHA256 digests, balanced GL,
subscription/gateway sequences, encryption key fingerprints and decryption using
the original keys. The digest coverage includes installed purchasing, stock,
staff, payroll, operations, fiber, network and payment records and their critical
child tables. Secret-bearing row contents are never printed. Private Salary Slip
attachments must resolve inside the exact site's private files directory; their
actual bytes, size and SHA256 are checked without fetching remote files. Restored
payment-link secrets must also match their stored token hashes. It never starts a web
server, scheduler, outbox worker, gateway daemon or network provisioning worker in
the restored copy. Its newly created containers/network are removed afterward;
evidence and owned data volumes remain for review. Do not remove a restore volume without verifying its
project/volume labels. Backups contain sensitive credentials and customer data;
retain them in protected offline storage and separately encrypt external copies.

For actual recovery, restore a matching complete set with **both bridges and
schedulers disabled**, verify records/keys/sequences, restore the retained private
input bundle with its env paths adjusted for the new host, reconcile ownership,
then explicitly resume one authoritative writer set. Do not run original and
restored active gateway/billing workers against the same physical network.

The helper's `images.tar` is local recovery storage, not a registry upload. For
manual image retention use `docker image save --output images.tar <exact-tags>`
and `docker image load --input images.tar`; keep the exported image IDs alongside
the matching database/key manifest. Do not rely on a mutable `latest`/build tag.

Each recovery set also retains checksummed matching tools under
`recovery-tools/deploy/erpnext`. On a replacement development host with a verified
rootless runtime, use that retained `preview-recovery.py` with the retained
`private/preview.env` and the recovery directory. It requires no original source
checkout, current passwords or application build tags. The restore check still
starts no application writers. Resume production services only through the
separate reviewed recovery sequence above.

Raw database archives require the exact pinned MariaDB/PostgreSQL images. Native
ERPNext database+files backups and PostgreSQL logical dumps are additionally
needed for cross-version upgrades; migrate a verified restored copy before
changing application/database versions, rather than applying a new image to the
only recovery set. Automatic retention/offsite scheduling is not enabled by this
development helper.

## Verification

```sh
python3 deploy/erpnext/preview-admin.py --env-file <private>/preview.env tests
```

The marked disposable site enables native Frappe tests. Test fixtures are
fictional and roll back; separate scripted UI/bridge rehearsals deliberately keep
named fictional records for review. See
[acceptance gates](../../integrations/erpnext/ACCEPTANCE.md). Physical internet,
arbitrary OLT models, live merchant settlement and production scale need their
own evidence and are never inferred from simulated acknowledgements.
