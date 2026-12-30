# KingsOS system operations

These tools remain inside Overview and System. They do not add ISP billing modules.

| Location | Function |
| --- | --- |
| Overview → Test system; System → Tools | Run two virtual clients through DHCP, DNS, authenticated simulated ESP coin credit, duplicate protection, real kernel access, vouchers, pause and resume, and a controlled TLS upstream. |
| System → Tools → Capacity test | Progress through 100, 500 and 1,000 API clients, with bounded concurrency, latency, database waits and proportional memory measurements. Stop on errors or safety limits. |
| System → Backups | Create a full gateway bundle, an encrypted download, or an isolated restore test. Configure daily bundles and weekly restore tests. |
| System → Backups → WAL recovery | Inspect and stage a PostgreSQL archiving plan. Activation requires a planned database maintenance window. |
| Overview → Needs attention | Confirmed incidents, cause, action, acknowledgement and temporary mute. Recovery is recorded once. |
| System → Tools → Credit checks | Compare accepted pulses, committed amounts, stored rate quotes, settlement receipts and sales. The access worker independently verifies current paid kernel authorization. |
| System → Updates | Pinned GitHub releases, affected-service reloads, preservation checks and source rollback. |

## Safety boundaries

Operations requests contain fixed task names and validated options. Owner/Admin credentials are required. The web process cannot choose shell commands, remote load targets, database URLs or restore paths. A root worker claims requests into a private directory and holds the shared deployment lock. CPU quota is 25%, memory is capped at 768 MiB, and at most 256 tasks may run. Status survives controller restarts; interrupted jobs become terminal on worker recovery. Path and timer readiness come from a cached root heartbeat, not probes on each GUI refresh.

Rehearsals have private network, mount, PID and IPC namespaces, a fresh PostgreSQL cluster and private configuration/socket directories. Installed source and existing backups are recursively read-only. No real ESP, Wi-Fi radio or external customer's browser is exercised. Capacity reports describe the measured virtual/API load and concurrency, not a certified number of physical Wi-Fi subscribers.

Rate quotes are stored with accepted pulses in the same PostgreSQL transaction. Settlement locks the station and session, checks the pulse total, grants paid time, records the sale and marks its receipt applied atomically. A retry uses the stored quote. A completed transaction is never replayed; changed ledgers are flagged for review. Existing blocked-device restrictions still apply. The access worker retries only authorization computed from current unexpired entitlements, and publishes a bounded, fresh kernel observation for the web controller.

Full recovery includes the database, server configuration, required encryption keys, uploaded assets and optional ZeroTier identity. Local secret-bearing bundles remain root-only; browser exports use authenticated encryption and short-lived one-use downloads streamed by the browser. A restore drill authenticates the archive, validates paths/types/hashes, restores into a private database, checks essential Vendo tables and decrypts configured subscriber and Vendo payment credentials. It never replaces the live database. Disk headroom checks protect database space. Existing backups are never automatically pruned by these jobs.

Daily and weekly scheduling starts after an attended operation. Failed scheduled attempts wait until their next interval. No recurring capacity load test is enabled. The existing database-only daily backup also uses literal configuration parsing and the shared deployment lock. Off-site transfer remains operator-configured; local recovery copies alone do not protect against server disk loss.

PITR requires a valid base backup and complete WAL chain. Preparing the plan does not enable archiving or restart PostgreSQL. Review its paths and free space, arrange the maintenance window, enable and verify archiving, take the base backup, then verify an isolated recovery before claiming PITR readiness.

## Verification

Run `npm run check` and the PostgreSQL suite against an explicitly disposable database. Python boundary suites are `test/test_system_operations.py`, `test/test_system_rehearsal.py`, `test/test_recovery_system.py` and `test/github-update.test.py`. Native root rehearsals require Linux network namespaces, PostgreSQL tools, BusyBox's DHCP client, mount, curl and OpenSSL; the fresh installer includes them. Existing gateways need these prerequisites during the guarded Operations bootstrap. Use a disposable VM/container rather than the live database. The runtime rehearsal fixtures under `test/fixtures/system-rehearsal` must be included in installed releases.
