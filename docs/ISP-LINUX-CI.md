# Linux ISP ERP verification

`.github/workflows/isp-erp.yml` runs on pushes to `main` and `codex/**`, pull requests and manual dispatch. It uses ephemeral GitHub-hosted Ubuntu 24.04 runners, Node.js 24 and a PostgreSQL 18 service published only on runner loopback `127.0.0.1:55432`. The trust-authenticated database contains test fixtures only and disappears with the job. No production credentials, equipment addresses, secrets, deployment or provider actions are configured.

The application job installs the locked npm dependencies, FreeRADIUS REST/utilities, OpenSSL and Python. It also installs `postgresql-client-18` from the official signed PGDG repository: the native backup/restore exercise uses the real `/usr/bin/pg_dump` and `/usr/bin/pg_restore`, and Ubuntu's older default client cannot dump PostgreSQL 18. The repository key's primary fingerprint is verified against the [official PostgreSQL Ubuntu instructions](https://www.postgresql.org/download/linux/ubuntu/); only client packages are requested, not a host database server.

`tools/ci-isp-postgres.sh` refuses non-hosted/non-Linux execution, root execution, another database URL, a missing/nonhex container ID, another image, or a nonloopback publication. It raises `max_locks_per_transaction` to 512 by altering and restarting only the explicit disposable job service. No host database or Vendo service is changed. It runs `npm run check` and the existing sequential `tools/run-postgres-tests.js`; additions to the native suite belong in that checked-in runner rather than a second CI-only list. Any failure fails the gate. `NETWORK_SAFE_APPLY` is deliberately unset so each fixture observes the normal safe coordinator behavior; `DISABLE_SYSTEM_POWER=1` remains enabled. Individual tests control their private environments explicitly.

The existing `RUN_RADIUS_REHEARSAL=1` test launches a private high-port loopback FreeRADIUS instance with fictional credentials, verifies PAP/CHAP rejection and accounting, then cleans it up. This is protocol software evidence, not qualification of an OLT, ONU, external NAS or physical subscriber link. The workflow does not install an acceleration engine or execute network-namespace/equipment rehearsals.

A separate root job runs the five `test/installer.test.js` fixture cases. Their paths are redirected to temporary directories and package/service/network tools are mocked. It does not run the actual installer against the runner. Application database tests run unprivileged; only that dedicated mocked installer check receives root.

The POSIX firmware storage/streaming integration requires Linux file-owner, mode and symlink semantics. Its Windows skip is explicit; portable metadata/range/validation tests still run on Windows. The Linux CI gate runs the full permission checks unchanged. Production artifact permission enforcement is not weakened to make a Windows fixture pass.

Actions are pinned to exact official release commits, verified against official release metadata and official git tag refs:

- [actions/checkout v7.0.1](https://github.com/actions/checkout/releases/tag/v7.0.1): `3d3c42e5aac5ba805825da76410c181273ba90b1`.
- [actions/setup-node v7.2.0](https://github.com/actions/setup-node/releases/tag/v7.2.0): `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`.
- Both releases declare the Node 24 action runtime in their official `action.yml`. [Checkout action](https://github.com/actions/checkout/blob/v7.0.1/action.yml), [setup-node action](https://github.com/actions/setup-node/blob/v7.2.0/action.yml).
- [GitHub PostgreSQL service documentation](https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers) describes disposable runner service containers. [Official PostgreSQL image documentation](https://github.com/docker-library/docs/blob/master/postgres/README.md) documents image settings and local-only development exposure.

Workflow permissions are `contents: read`; checkout does not persist its token, setup-node caching is disabled, and no PR creation/push is performed. Pull requests use the ordinary unprivileged `pull_request` event rather than a trusted `pull_request_target` context. Separate branch runs cancel older runs for the same ref; test files remain sequential inside a run.

The workflow must actually pass on GitHub before claiming Linux-native verification. Writing/parsing it on Windows is not equivalent to running its Linux tests. Production may remain powered off throughout this gate.
