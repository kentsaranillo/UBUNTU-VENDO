# KingsOS recovery

Settings → Operations creates a **system recovery bundle** and runs a **restore drill**. Existing database backup downloads and the explicit database restore screen retain their `.dump` contract. A system bundle is a separate artifact; it never replaces a database or changes network services.

## Contents and privacy

The bundle contains a consistent PostgreSQL custom-format dump, application source with a version and file-hash manifest, durable `DATA_DIR` files, portal uploads, station configuration/credentials, subscriber/payment encryption keys, `/etc/debian-vendoos`, PostgreSQL and network configuration, managed service files and masks, and remote-access settings. ZeroTier identity is an explicit option. Dependencies, Git history, build/test outputs, caches, logs, sockets and runtime pause markers are excluded. Source and data files are streamed and checked for changes during copying. A durable-file inventory is captured before the database snapshot, compared after the dump/archive, and checked by identity, timestamps and content hash immediately before publication. A new first-use key/upload, removal or rewrite fails the bundle and leaves the live write intact; live coin/payment requests are not paused. The owner can retry when file changes have completed. Configuration operations are also serialized by the operations supervisor.

Every new bundle is root-owned mode `0600`; work directories are `0700`. Plain bundles contain secrets and remain local. Export uses Python `cryptography` AES-256-GCM with a fresh nonce/salt and Scrypt-derived key. The passphrase comes only from a root-owned `0600` file, never process arguments, logs or status APIs. Install `python3-cryptography`; missing encryption support fails closed. Keep an independent offline copy of the recovery passphrase: the bundle cannot recover a lost passphrase.

Access-sync's temporary `DATA_DIR/nft-batch-XXXXXX` directories are excluded only at the data root with an exact six-character alphanumeric suffix. Matching names inside portal assets, matching regular files and other lookalike directories remain durable inputs.

The remote-access root excludes only its exact status/job/active-request JSON files, derived `firewall.nft`, and the worker's known atomic-write staging names. Durable `network.json`, identity/configuration files and nested files remain included. `joined-networks.json` is also included, but byte-identical atomic replacement by its refresh timer is allowed; any membership/address-content change still fails the bundle. Recovery never blocks or restarts ZeroTier.

Archive verification hashes every regular member against the manifest. Imports reject absolute/traversing/unexpected paths, duplicate entries, symlinks, hardlinks, devices, sparse files and oversized content. Extraction creates regular files manually; it does not restore ownership, permissions or executable metadata from an untrusted archive. Systemd `/dev/null` masks are represented as JSON data rather than links. The job result exposes counts, timestamps, checksums and version, not environment values, manifest bodies or key material.

No recovery operation prunes existing archives. Daily `backup.sh` now parses environment assignments as data and holds `/run/vendoos-deployment.lock`; it retains the existing `.dump` names, access permissions and optional encrypted SSH offsite format. Same-second collisions refuse to replace a backup. Incomplete offsite settings preserve the local backup and report failure.

Before creating artifacts, recovery measures the controller's actual database and selected files and requires four times the estimate plus a reserve of at least 2 GiB or 10% of the filesystem. It checks available space again during copying/encryption, while PostgreSQL writes its dump, and before publishing. Low space stops the job and removes only its new temporary files. The publication directory is fsynced after the no-clobber atomic link so a completed job is durable across a crash. Daily database backups use the same safeguards.

Database/socket/port come from the controller's `DATABASE_URL`, including a query-string socket override. A stale `POSTGRES_DB` value cannot silently select another database. Credentials are kept in the child environment rather than command arguments. Root backups use the local PostgreSQL administrator over Unix peer authentication. This local worker explicitly refuses remote database URLs; remote databases need their own matching backup worker.

## Restore drills

The root worker creates new mount, network, PID and IPC namespaces and verifies they differ from the host before starting PostgreSQL. The private environment hides host configuration, PostgreSQL/service-manager sockets, application state and user home directories. There is no inherited WAN or customer interface. A new PostgreSQL cluster listens only on its private Unix socket. The dump is restored through a non-superuser database role; essential Vendo tables and encrypted subscriber credentials are verified using the bundled data keys. Stored PayMongo API and webhook ciphers are independently decrypted against `paymongo.key`; a missing or wrong key fails the drill even when archive hashes are valid. The source bundle and live records are unchanged. Timeout exits kill the private namespace child.

This verifies database restore and key availability. It does not rewind a live database, transmit firmware, change WAN/VLAN/DHCP rules or claim a physical coin/phone test. Recovery onto a replacement server still requires reinstalling the matching application/dependencies, mapping service ownership/permissions, restoring files, and an explicit maintenance cutover. Root service capabilities must allow `unshare` and private mounts; PostgreSQL tools, Node, `mount` and `ip` must be installed. CPU, memory, process and timeout bounds belong to the operations service.

The private database lives on the job's disk-backed payload at `/mnt/.private-postgres`, not the RAM-backed `/tmp` mount. Only the bind root permits traversal; archived data/configuration directories remain root-only. Bundles record a bounded measured source database size so drill headroom accounts for the restored database rather than just its compressed dump. Older bundles use a conservative fallback. A disk-space monitor can stop `pg_restore` before consuming the filesystem reserve; cleanup still stops the private server even after that guard trips.

Schedules are handled by the operations supervisor. A weekly drill uses the latest local system bundle, with a separate success/failure result; a hash-only verification is not reported as a database restore drill.

## Point-in-time recovery (PITR)

The readiness check is read-only. **Plan** and **Apply** stage a configuration packet in the job directory and return `staged-maintenance-required`; neither installs an active PostgreSQL configuration nor restarts/reloads the shared cluster. Enabling `archive_mode` needs an owner-arranged maintenance window. During that window, install the reviewed staged file into the correct active cluster's `conf.d` as `postgres:postgres`, mode `0640`; its root-only staged copy is not directly usable by the PostgreSQL user.

Prepare only the new WAL directory as `postgres:postgres`, mode `0700`. Review the existing backup path's parent permissions and use narrowly reviewed traversal-only ACLs for the PostgreSQL user where required. Do not chown, recursively chmod, or grant read/list access to the existing backup tree. Before restarting PostgreSQL, test as the `postgres` OS user that the installed configuration and archive helper can be read, every parent directory can be traversed, and a new private probe file can be created, fsynced, read and removed inside the WAL directory. Never use an active or incomplete WAL segment as a permission probe. These steps are instructions only; planning does not apply ownership, ACLs, permissions or service changes.

After permission tests pass and the owner approves the maintenance restart, enable archiving, verify successful segments, and take a complete physical base backup. Copy configuration separately because WAL does not include configuration-file changes. Logical `.dump` files are not PITR base backups. [PostgreSQL continuous-archiving documentation](https://www.postgresql.org/docs/18/continuous-archiving.html).

The archive helper writes and fsyncs a new segment without overwriting an existing one. Identical retries are allowed; conflicting content fails. No WAL or base backup is automatically deleted. Preserve the entire WAL chain required by every retained base backup and its timeline/history files. Store an encrypted off-server copy; disk-local recovery alone does not cover disk loss.

The helper can create a physical base backup only when archiving already reports success. It uses a new PostgreSQL-owned private staging directory, then copies completed files as root into a new root-only backup directory; it does not change ownership or permissions on the existing backup root. Custom tablespaces require an explicit recovery mapping and are refused by the generic helper. PostgreSQL base backups cover the entire cluster, including other databases; isolate and approve the cluster recovery plan before enabling this on a shared development server. [PostgreSQL `pg_basebackup` documentation](https://www.postgresql.org/docs/18/app-pgbasebackup.html).

## Backend interface

`tools/recovery-system.py` is imported by the root operations worker. Trusted context fields are `app`, `state`, `backups`, `job` (`Path`), and parsed `env`. `job` must be below `state`. An optional `root_config` file is included in the bundle. Paths must not be accepted directly from HTTP requests.

```python
create_bundle(context, encrypted=False, password_file=None, include_zerotier=False)
inspect_bundle(path, context=context, password_file=None)
verify_bundle(context, path=path, password_file=None)
drill_bundle(context, path=path, password_file=None)
pitr_status(context)
pitr_plan(context)
pitr_apply(context)  # staged; never restarts shared PostgreSQL
```

Unit tests inject `runner` and `drill_runner`; production contexts must never expose those hooks or `testing` to an API caller. `read_environment` parses literal dotenv assignments; it never evaluates shell substitution.

## Reproducible checks

```text
python -m unittest discover -s test -p test_recovery_system.py -v
```

`test/recovery-system-linux.py` runs real plain/encrypted bundle restore drills in a new disconnected privileged Docker container. It requires `KINGSOS_RECOVERY_QA=1`, `/.dockerenv`, and only the `lo` interface, preventing accidental use as a host test. Mount the repository read-only at `/opt/debian-vendoos`, provide PostgreSQL/Node/Python cryptography, and run the fixture with `--network none --privileged`. The fixture checks source record/key preservation and destroys only its generated test workspaces.
