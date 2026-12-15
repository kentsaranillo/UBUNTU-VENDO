# Fictional cross-runtime preview rehearsal

These scripts mutate only the explicitly marked `kingslink.localhost` site in
the `kingslink-erpnext-dev` Docker project and its separate development gateway
database. The fictional company is Kingslink/PHP. Do not configure them against
the independent Vendo system, production databases or hardware.

The caller must already own this preview and explicitly authorize its fictional
submitted ERP invoices, cash Payment Entries, cancellations and subscriber
fixtures. Coordinate an exclusive financial test window with other preview
test writers. This is a persistent rehearsal, not a rollback-only unit test.
Fixture documents stay available for UI inspection and backup rehearsal.

`run_preview.py` reads a private `preview.env` outside every checkout. Only the
`seed` stage transmits the bridge secret, privately over Docker stdin to Frappe
Password storage. No secret is placed in process arguments, stdout or checked-in
files. Strict CA verification stays enabled. Branch/gateway UUIDs are discovered
from the dedicated database and retained only in private state; source files do
not contain an installation's UUIDs, passwords or keys. On Linux, the shared
`create-preview.py` helpers select and verify the rootless Docker context. The
private env cannot override `DOCKER_*`, and every Compose command explicitly
pins the `kingslink-erpnext-dev` project. Windows uses Docker Desktop through the
same shared environment guard.

```text
python integrations/erpnext/qa/run_preview.py --env-file <private>/preview.env --stage discover
python integrations/erpnext/qa/run_preview.py --env-file <private>/preview.env --refresh-isolated-gateway --stage seed
python integrations/erpnext/qa/run_preview.py --env-file <private>/preview.env --state-file <private-qa>/journey-state.json --stage begin
python integrations/erpnext/qa/journey_sequence.py --env-file <private>/preview.env --state-file <private-qa>/journey-state.json --evidence-file <private-qa>/journey.jsonl --stages native-ack,status,partial,native-ack,status,paid,native-ack,status,cancel,native-ack,status,reconnect,native-ack,status,native-hold,native-ack,status,native-release,native-ack,status,hold,native-ack,status,release,native-ack,status
```

Discovery executes a read-only PostgreSQL transaction without copying container
files, configuring services, creating a map or changing the database. It requires
the dedicated database/role/public schema, exactly one local non-revoked gateway
and one branch, no native financial rows, and no unmapped native customers,
services or subscriber accounts. It reads the QA marker
`settings.kingslink_isp_preview_gateway`; a present marker must agree with the
actual database and discovered UUIDs.

The first explicit seed establishes that marker only for a pristine database or
for a previously recorded private fixture identity with no legacy records. For
the earlier persistent Docker Desktop rehearsal, pass its existing private
`--state-file <private-qa>/journey-state.json` to this one-time seed; do not copy
its UUIDs onto a fresh server. A nonempty unmarked database without its earlier
private identity fails closed. No service/customer adoption is performed.

The map defaults to `<private>/development-map.json` beside `preview.env`;
`--map-file` can select another private path. Every stage compares both the map
and any supplied journey state against fresh read-only discovery before changing
anything. A mismatch rejects the run. New servers obtain new UUIDs automatically.
The seed configures the TLS URL from private `BRIDGE_TLS_IP` (default
`172.31.252.250`) with port 8443 and the fixed CA path `/bridge-trust/ca.crt`.

`--refresh-isolated-gateway` rewrites only the private bridge configuration,
materializes the dedicated secret volumes and recreates only `gateway` and
`bridge-tls`. It does not recreate ERP containers. Coordinate trust-volume/ERP
image refresh with their owner before probing a renewed certificate. Seed is
idempotent and creates enabled Development branch/gateway plus 100 Mbps PPPoE and
IPoE plans. The gateway configuration uses `subscribers.defaults()` and the fake
parent interface `test0`; no engine, nftables or interface commands run.

`begin` creates a generated-credential prepaid customer, a manual-credential
postpaid customer, and a newly fictional historical postpaid customer. The last
fixture changes only its new contract anchor to two months earlier through the
internal fixture model so the real bounded catch-up path can create overdue
contractual periods. Native invoices post on their actual creation date; this
does not backdate general-ledger entries or adopt earlier records.

The stages call actual Frappe controllers, submit native Sales Invoices/Payment
Entries, cancel submitted receipts, reconcile eligibility and deliver the real
encrypted outbox through verified TLS/HMAC to the separate gateway. Automatic
job enqueue calls are suppressed within each fixture process so its explicit
outbox dispatch is deterministic. No financial settlement gateway is called.
The evidence checks partial/full/cancel/reconnect, overdue debt, native and ERP
holds, finite deadlines, zero native invoices for externally owned customers,
and the distinction between queued and acknowledged configuration.

`native-ack` exercises actual activation receive/apply/acknowledgement functions.
Its worker account-version evidence is deliberately generated as
`SIMULATED_RUNTIME_WITNESS`, with `physical_hardware_verified:false` and
`internet_verified:false`. This is configuration-path qualification only. It
does not run a PPP engine, send real network packets, establish a physical
session, verify end-user internet or prove commercial payment settlement.
The Frappe/gateway DTO continues to report `internet_confirmed:false`.

Static guard regressions require no Docker daemon or database:

```text
python integrations/erpnext/qa/test_portability.py
node --test integrations/erpnext/qa/test_*.cjs
```

The native Desk boot regression loads the owned UI script in a small framework
stub. It covers uninitialized routes, delayed work, route/resize cleanup and
same-doctype document changes without a browser, network or database.

State and detailed JSONL evidence must remain outside the checkout. Inspect the
final statuses and release both holds before handing the preview to a backup or
restore rehearsal. Never prune containers, remove shared volumes or restart the
independent Vendo service as part of this harness.
