# PostgreSQL migration status — 2026-11-28

## Current state

**The live application still runs on SQLite. Do not set DATABASE_URL expecting
server.js to switch databases.** The new PostgreSQL store is asynchronous and
is not yet wired into the application. This is a migration rehearsal, not a
completed production cutover.

On kings (172.16.20.11), PostgreSQL 18.6 was installed. A consistent SQLite
snapshot was imported into isolated database `vendo_rehearsal_20261128`, schema
`candidate_20261128`. All 29 source tables passed count and SHA-256 row-content
verification. Constraints and explicit indexes were imported. Identity sequences
were advanced after copying IDs. A custom-format pg_dump was restored into
`vendo_restorecheck_20261128`; the restored schema contains all 29 tables.
The live application service remained active and its /health returned ok.

Protected files on the server:

- Original snapshot: `/var/backups/debian-vendoos/postgres-migration/pre-postgres-20261128.db`
- Rehearsal tool and snapshot: `/var/lib/postgresql/vendo-migration/`
- Restore-tested dump: `/var/lib/postgresql/vendo-migration/rehearsal.dump`

These snapshots are historical. **Take a fresh snapshot after stopping all
writers for the actual cutover.** New sales are still going into SQLite.

## Implemented foundations

- `postgres-store.js`: async pg pool, bounded connection/statement/lock waits,
  and transactions pinned to one connection through AsyncLocalStorage.
  It does not retry financial transactions automatically.
- `tools/postgres-import.js`: read-only consistent source transaction, integrity
  and foreign-key checks, new schema only, bounded inserts, cursor verification,
  atomic target rollback on error. Refuses existing target schema, missing keys,
  unsupported schema features, views/triggers and cyclic references.
- IDs and monetary amounts are BIGINT; applications must explicitly handle pg's
  string representation to avoid integer precision loss. Existing date strings
  remain UTC text to preserve data exactly. Username case-insensitive uniqueness
  is reproduced with an ASCII lower-case expression index.

Usage (connection URL supplied through environment; never commit it):

```sh
npm ci --omit=dev
node tools/postgres-import.js /path/to/consistent-snapshot.db new_candidate_schema
```

The migration CLI suppresses driver exception details to avoid accidentally
printing credentials or customer values. This tool must use a PostgreSQL account
allowed to create the isolated candidate schema. It does not need superuser.
The app's eventual runtime role must not be a superuser.

## Required before production cutover

1. Convert API, staff routes, access-sync, vlan-sync and multiwan-sync to async
   database calls. Do not simulate synchronous pg with a blocking worker bridge.
2. Replace SQLite SQL functions, placeholders, PRAGMAs, schema inspection,
   insert-result IDs, conflict/error handling and migrations with PostgreSQL SQL.
3. Lock relevant rows inside transactions for coin completion, voucher redemption,
   payment callbacks, seller sales and collector cash settlement. Test concurrent
   requests and duplicate IDs; do not translate BEGIN IMMEDIATE literally.
4. Update Admin backup, upload/download, restore validation, batch deletion and
   scheduled/offsite backups for pg_dump/pg_restore. Keep SQLite restore paths
   explicitly available for pre-cutover archives, not as a PostgreSQL restore.
5. Run full functional tests plus parallel financial request tests against real
   PostgreSQL. Verify request latency, lock wait/deadlocks and event-loop delay.
6. Create a dedicated least-privilege runtime role with local-only connectivity.
   Install production dependencies in the deployed release. Update deployment
   whitelist, installer, environment and systemd services.
7. Stop every SQLite writer, take and verify final backup, import a new candidate,
   reconcile table hashes and balances, start PostgreSQL-backed services and
   exercise customer coin/voucher flows and device heartbeat/firewall sync.
8. On rollback, stop PostgreSQL writers first. Once new financial writes exist
   in PostgreSQL, reconcile them before reverting; the old SQLite snapshot alone
   cannot restore those transactions.

Tests:

```sh
npm ci
node --test test/postgres-import.test.js
```

PGlite tests execute PostgreSQL for schema/import compatibility, constraints,
large integer preservation and rollback. They do not establish production
concurrency or pooling correctness. The on-server pg_dump/restore rehearsal
was performed with native PostgreSQL 18.6.
