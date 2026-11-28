# PostgreSQL operations

PostgreSQL is the only runtime database. The controller, seller/collector
routes, firewall accounting, VLAN configuration and multi-WAN configuration all
use asynchronous PostgreSQL queries. Payment configuration, vouchers, sales,
station tokens and customer balances remain in the same logical database.
SQLite is used only by the one-time importer and its historical-schema tests.

## Configuration

The default local installation uses Unix-socket peer authentication:

```sh
DATABASE_URL=postgresql:///vendoos?host=/var/run/postgresql
POSTGRES_DB=vendoos
```

The `vendo` database role owns the application's database and schema. Root network
daemons use the local `root` role, which inherits application privileges. Neither
role is a PostgreSQL superuser, role administrator or cluster database creator.
Privileged backup/restore operations use the local postgres administrator only
for database creation and swapping; archive SQL executes as `vendo`.

Each service uses a pool (default maximum 10), bounded connection/lock/statement
waits and per-operation transactions. Station/session/voucher row locks and
customer advisory locks protect financial changes. Unrelated customer writes
can proceed concurrently. Admin capacity metrics show PostgreSQL size and pool
queue depth. `/health` checks a real database query.

## Installation and upgrades

Fresh installations use `deploy/debian/install.sh`, which installs PostgreSQL,
creates the local roles/database, installs locked Node dependencies and configures
the services. Existing SQLite installations must use the cutover procedure:

```sh
sudo bash deploy/debian/migrate-postgres.sh /absolute/path/release.tgz
```

This tool refuses to overwrite an existing target database. It installs and
checks the release before stopping writers, verifies a fresh SQLite snapshot,
imports into a new schema, checks every table's row count and content checksum,
advances ID sequences and switches the application configuration. Active coin
sessions must finish first. During service validation, customer writes receive a
temporary retry response. On failure before accepting new writes, source and
SQLite configuration are restored automatically.

The cutover report, final SQLite snapshot, PostgreSQL dump, source archive and
configuration backup are kept in a root-only directory under
`/var/backups/debian-vendoos/postgres-cutover-TIMESTAMP/`. These are sensitive
recovery materials and are not downloadable through the public portal.

Once new financial writes have been accepted into PostgreSQL, rolling back to
SQLite requires reconciliation. Do not simply restart the old database.

## Backups and restores

Scheduled and dashboard backups are PostgreSQL custom-format `.dump` archives.
The daily timer retains normal daily dumps for 30 days and preserves the existing
optional encrypted offsite transfer configuration. Admin supports download,
batch deletion, temporary restore verification and apply-restore. Historical
SQLite `.db` files remain downloadable/deletable archives; they cannot replace
the PostgreSQL database.

```sh
sudo /opt/debian-vendoos/deploy/debian/restore.sh --test BACKUP.dump
sudo /opt/debian-vendoos/deploy/debian/restore.sh --apply BACKUP.dump
```

Apply requires `RESTORE`, fully restores and validates a temporary database,
pauses writers, creates a fresh safety dump and swaps databases. The previous
database is retained with connections disabled. Failed startup rolls back to
that database. Customer actions stay paused until validation completes.

These are database backups. Also protect `/etc/debian-vendoos/vendo.env`, the
PayMongo encryption key in the data directory, uploaded artwork and private
firmware artifacts when planning recovery onto another server. Database restore
does not recreate those files or undo OS/network configuration independently.

## Development and tests

Use Node.js 22.5+ and a **dedicated PostgreSQL test database**, never the live one.
The test role needs permission to create and remove schemas in that database.
Each API test uses its own random schema; test processes run separately.

```sh
npm ci
export TEST_DATABASE_URL='postgresql:///vendo_test?host=/var/run/postgresql'
# If this host requires a particular Node executable:
export NODE_BINARY=/usr/local/bin/node
npm test
npm run check
```

The consolidated suite runs 24 portal/regression checks, seller/collector
isolation and parallel retry tests, two import tests using embedded PostgreSQL,
and financial concurrency tests against both the low-level and runtime drivers.
The financial tests cover duplicate pulses, completion races, voucher races,
paused top-ups, blocked-customer rollback, exact pricing and independent row
writes. Restore verification additionally exercises a real temporary database.

The root-only `tools/test-postgres-restore.sh` can rehearse the actual apply path
against a fixture database while mocking service commands; it does not replace
the live database. `VENDO_RESTORE_DATABASE`, `VENDO_RESTORE_BACKUP_DIR` and
`VENDO_RESTORE_PAUSE_FILE` are root CLI overrides used by that test. Admin's
restore worker uses the configured production defaults.

To run the controller for development, set `DATABASE_URL`, `ADMIN_PASSWORD`,
`PROVISION_KEY` and optionally `ALLOW_TEST_MAC=1`, then run `npm start`.
`PG_SCHEMA` supports isolated test schemas; production defaults to `public`.
