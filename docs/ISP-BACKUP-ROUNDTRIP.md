# Actual PostgreSQL backup and restore rehearsal

`test/isp-backup-roundtrip.test.js` executes real PostgreSQL 18 client binaries against PostgreSQL 18. It is part of `tools/run-postgres-tests.js`, including the Linux CI gate. The test does not call production services, providers, gateways or hardware.

The test accepts only these exact loopback test contracts:

- `postgresql://vendo_erp_ci@127.0.0.1:55432/vendo_erp_ci` for the disposable GitHub job service.
- `postgresql://codex_erp_test@127.0.0.1:55432/vendo_erp_local_test` for the task-owned local development cluster.

Any other defined URL fails before constructing a database client. An undefined URL skips the native case. There is no arbitrary database/host parameter and no grant of privileges. The existing dedicated test role must already have CREATEDB.

The source is a generated `backup_rt_<16 hex>` schema. A custom-format `pg_dump --schema=<owned schema>` archive is restored with `pg_restore --exit-on-error --single-transaction --no-owner --no-acl` into a newly created `vendo_restore_<16 hex>` database. Commands use argument arrays and explicit database/host/user/port context; inherited PostgreSQL service, option, address and password selectors are removed. Linux uses the real `/usr/bin/pg_dump` and `/usr/bin/pg_restore`. Windows alone permits absolute `PG_DUMP_BINARY`/`PG_RESTORE_BINARY` test overrides, normally the installed PostgreSQL 18 binaries. Effective client/server major versions must be 18.

After restoration, verification uses a direct PostgreSQL client inside a read-only transaction. It does **not** call application initialization, migrations or seed functions that could reconstruct missing objects. It compares source and restored representative rows and combined company ledger, plus counts of tables, views, functions, validated foreign keys and enabled triggers. It exercises a restored date function and verifies a partially paid customer invoice, exact drum opening/issued/installed/remaining lengths, custody, movement history and stock valuation.

Managed notification credentials are fictional and saved paused. Their encrypted version and request records survive the dump. The original encryption-key file is copied separately into an owned restored-data directory; the application's actual restore-key guard accepts it. A newly generated foreign key is rejected. The database archive does not replace the separate server-key/data backup requirement.

Cleanup first closes the restored client, then drops only the exact database successfully created by this run, with its random-name prefix and recorded database OID checked. It drops only the exact generated source schema and removes its verified owned temporary directory. It does not enumerate databases for deletion, use a production target, force other sessions off, or drop a database merely because its name resembles the prefix. Cleanup failures fail the test and are retained alongside the original error.

A passing fixture demonstrates executable schema/data recovery and original-key requirements for the current software. It does not certify a particular production backup, recoverability at another timestamp, OS services, TLS identity, ACS MongoDB state, external provider state or real hardware. Production recovery still requires a separate complete backup bundle and an appropriately isolated rehearsal of that exact bundle.
