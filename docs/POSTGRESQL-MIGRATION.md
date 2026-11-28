# PostgreSQL migration completed — November 28, 2026

The live system at `172.16.20.11` now uses PostgreSQL database `vendoos` for all application modules. Release: **0.5.0**. Cutover completed at approximately **19:48 Asia/Manila**.

The controller, seller/collector portals, access accounting/firewall synchronizer, VLAN synchronizer and multi-WAN synchronizer all use PostgreSQL. SQLite is not opened by any of the four running services. Its snapshots are retained for recovery and historical import only.

## Verification

- All **29 tables** passed row-count and SHA-256 content verification before starting the new services; IDs, balances, vouchers, sales, station credentials and settings were preserved.
- **30 tests passed**, with zero failures or skips, using native PostgreSQL for application and concurrency tests and embedded PostgreSQL for importer tests.
- Live Admin login and fourteen module endpoints returned success, including overview, capacity, network, stations, zones, rates, vouchers, sales, collections, backups, firmware, settings, gateway status and advertising campaigns.
- The live capacity endpoint reports `postgresql`. PostgreSQL activity shows all four service names with non-superuser application roles.
- Each running service had **zero SQLite file handles**.
- The daily backup path and Admin backup creation succeeded. A freshly created production dump passed full temporary restore validation.
- The actual apply-restore procedure passed a fixture-database rehearsal while service commands were mocked; live customer data was not replaced during that test.
- Backup/recovery timers and the Admin restore watcher are active.

Live verification found and fixed the remaining SQLite `GLOB` filter in traffic accounting. The network queries now have a native PostgreSQL regression test, and the synchronizer was checked again after restart.

## Recovery files on the server

Root-only cutover directory:

`/var/backups/debian-vendoos/postgres-cutover-20261128T114830Z/`

It contains `final-sqlite.db`, `verification.json`, `pre-start.dump`, `source.tgz`, the saved environment/units, health output and the live smoke-check report. The original SQLite file is retained; running services do not use it.

Do not revert to the old SQLite snapshot after accepting PostgreSQL transactions without reconciling the newer data first.

See [PostgreSQL operations](postgresql.md) for setup, backups, restores, tests and future deployment instructions.
