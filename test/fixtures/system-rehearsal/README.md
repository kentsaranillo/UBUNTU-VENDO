KingsOS isolated system rehearsal
================================

These fixtures are runtime assets for `tools/system-rehearsal.py`; include them
in installations and release bundles. They do not run on import. Do not invoke
the JavaScript files directly on a gateway.

The root operations worker calls:

    run_rehearsal(app='/opt/debian-vendoos',
                  workdir='<fresh root-owned empty job directory>',
                  mode='smoke', timeout=1200)

`mode='capacity'` runs the same packet tests plus the default 100/500/1000 API
client tiers, at eight concurrent requests. Supported keyword arguments are
`levels` (ordered subset of those three tiers), `concurrency` (1–16),
`p95_limit_ms` (100–5000), and `memory_limit_mb` (128–640). This worker must run
under a separate cgroup with CPUQuota=25%, MemoryMax=768M and TasksMax=256.
An outer timeout is also enforced. Tests stop on a request error, excessive
latency, database lock wait or measured private process memory. A stopped tier
is reported as failed and must not be presented as a certified capacity.

The result is a JSON object containing both `ok` and `passed`. The same object
is saved to `result.json`. `checks.json` and logs (maximum 256 KiB each) remain
in the job directory. Only synthetic test records are created. No existing
backup, configuration, credentials or customer records are loaded. Cleanup
removes `.runtime`; the private PostgreSQL data and network namespaces disappear
with the private PID/mount namespace.

Isolation is checked before network/database commands: root PID 1, fresh NET,
MNT, PID and IPC namespaces, private `/proc`, `/etc`, `/run`, `/var/lib`, `/tmp`,
`/var/tmp`, `/var/log` and `/dev/shm`. Installed source and backups are mounted
read-only. Homes are hidden. The child environment is rebuilt from a fixed
allowlist; no live database or service credentials are inherited. PostgreSQL
binds only its fresh private Unix socket and accepts no TCP connections.
No host service manager, modem, WAN or physical network interface is used.
The controller runs as a disposable non-root web UID without Linux network
capabilities; the access worker alone changes the private nftables rules. The
test verifies that Coin Trace reads its fresh group-readable observation cache.
It removes one private paid MAC, verifies automatic reauthorization and TLS,
and compares settled session seconds, sales and pulses before/after repair.
SIGTERM unwinds process-group and temporary-directory cleanup; a broker's own
interruption handler is retained so it can persist an interrupted job status.

Smoke checks exercise installed source through two real virtual Ethernet/DHCP
clients: controlled DNS, unpaid TLS denial, authenticated simulated ESP slot
acknowledgment, coin credit and duplicate protection, kernel nftables access,
voucher redemption, trusted TLS traffic, pause and resume. The TLS destination
is a controlled private upstream, **not the public internet**.

Capacity measures HTTP/API behavior for synthetic clients in the disposable DB,
with bounded concurrency, p50/p95, request errors, DB lock waits/deadlocks and
process PSS (RSS is retained as a diagnostic). Shared PostgreSQL pages must not
be summed as independent allocations; PSS apportions those pages correctly.
Every listed client is exercised before a tier can pass. The two real packet
clients must still pass after the API test.

These tests do **not** verify a physical ESP, coin acceptor, Wi-Fi radio, phone,
real WAN bandwidth or a production subscriber capacity guarantee. Results say
so explicitly. Missing kernel features/dependencies fail closed rather than
falling back to a host-network or live-database test. Runtime never installs
packages; installation must provide Python3, Node, PostgreSQL server binaries,
iproute2, nftables, dnsmasq, BusyBox with udhcpc/nslookup, curl, OpenSSL and
util-linux unshare/mount.

Local guard checks:

    python -m unittest discover -s test -p test_system_rehearsal.py -v

Do not modify installed network settings to make a rehearsal pass.
