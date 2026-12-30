# Recovery operations verification

Verified locally on 2026-12-29. No production SSH, database, station or network was accessed by these tests.

| Gate | Evidence | Result |
| --- | --- | --- |
| Recovery unit boundaries | `python3 -m unittest discover -s test -p test_recovery_system.py -v` in a Linux container (Debian 12/Python 3.11) | 44 tests passed |
| Full local plaintext bundle | `test/recovery-system-linux.py`, disconnected privileged Ubuntu 26.04 container, PostgreSQL 18.7, Node 22.22.1 | Verified source/config/data inventory; private restore passed |
| Encrypted full bundle | Same fixture, Python `cryptography` 46.0.5 | Authentication and private restore passed |
| Restored subscriber/payment keys | Seven restored tables, subscriber cipher plus PayMongo API/webhook ciphers | All three ciphers decrypted successfully |
| Missing/wrong payment key | Two freshly created, hash-valid bundles with missing or different `paymongo.key` | Both real restore drills failed as required |
| Exact controller database | Real source PostgreSQL on socket `/run/postgresql-recovery-qa`, port `5433`, while `POSTGRES_DB` deliberately points at an absent stale database | Bundle/drills succeeded using `DATABASE_URL` target |
| Live source preservation | Fixture sentinel record, subscriber key, payment key and original archive SHA compared after drills | Unchanged |
| Archive defenses | Traversal, absolute paths, duplicates, symlinks, hardlinks, devices, malformed manifests and changed member hashes | All rejected |
| Credential/export defenses | Wrong passphrase, changed authentication tag, absent cryptography, short password, literal shell substitution in dotenv | Fail closed; no shell execution |
| Storage guards | Insufficient preflight space and free-space loss during a mocked dump | No new artifact published; only owned temporary files removed; old dump contents/mtime preserved |
| Durable snapshot inventory | First-use payment key/upload creation during dump, existing key rewrite, upload removal, and a new upload after encryption/before publication | Every inconsistent bundle failed closed; legitimate live files and old backups retained |
| Firewall runtime exclusion | Root `nft-batch-XXXXXX` disappears during dump; nested asset directory and lookalikes remain | Bundle succeeds; only the exact known root runtime directory is excluded |
| Remote runtime/configuration boundary | Status/derived files change and joined-membership bytes are atomically replaced; separate network/membership content changes | Runtime refresh succeeds; durable files/identity and nested configuration retained; actual configuration changes fail closed |
| Private database storage | Generated payload placement, root-key directory permissions, measured database headroom, legacy metadata, invalid sizes and running-restore disk exhaustion | Disk-backed cluster selected; no host/key paths exposed; low-space process cancelled |
| Private identity under service umask | Create only passwd/group/nsswitch.conf/hosts with umask 0077 and a separate existing 0600 secret | Four nonsecret NSS files are 0644; secret content/mode/mtime unchanged |
| Durability/collision | Directory-fsync assertion and repeated random-token temporary collision | Parent directories synced; existing temporary retained |
| Cancellation | Injected interrupt during tracked `unshare` subprocess | Whole child process group killed in `finally` |
| PITR maintenance safety | Real read-only readiness and staged apply on the private source cluster | No restart/reload or active PostgreSQL configuration changes |
| Daily backup compatibility | Filename/ownership policy, legacy encrypted-offsite arguments, same-second collision, older backup preservation | Existing `.dump` contract retained; no retention deletion |

The isolated fixture reports `isolated: true`, `tables_checked: 7`, `credentials_checked: 3`, `drill: passed` for both plain and encrypted bundles. It verifies separate NET/MNT/PID/IPC namespaces and private Unix-only PostgreSQL. No physical coin, Wi-Fi radio, phone browsing or live recovery cutover is claimed.

The test image was built from Ubuntu 26.04 with `python3`, `python3-cryptography`, `postgresql-18`, `postgresql-client-18`, `iproute2`, `util-linux`, `nodejs` and CA certificates. The repository was mounted read-only. Reproduce with a disposable image containing those packages:

```sh
docker run --rm --privileged --network none \
  --mount type=bind,source=ABSOLUTE_REPO_PATH,target=/opt/debian-vendoos,readonly \
  --env KINGSOS_RECOVERY_QA=1 \
  --entrypoint python3 IMAGE \
  /opt/debian-vendoos/test/recovery-system-linux.py
```

Windows focused tests pass with the two POSIX-only directory-fsync and symlink checks skipped; all checks run on Linux. The PostgreSQL 18 full-drill results above preceded the final change from private tmpfs to disk-backed PGDATA. That storage refinement has the additional unit coverage listed above; native service restore verification is recorded separately by the integration verifier. Evidence is retained under `D:\CodexQA\kingsos-recovery-final-20261229`.

The physical PITR base-backup path is unit tested with injected outputs and remains a separate maintenance helper. Continuous live WAL archiving, off-server transfer and a physical PITR cutover are not enabled or claimed by this verification.
