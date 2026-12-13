#!/usr/bin/env bash
# GitHub-hosted Linux verification only. Never point this at a real installation.
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted || $(uname -s) != Linux ]]; then
  printf '%s\n' 'This helper runs only in an ephemeral GitHub-hosted Linux job.' >&2
  exit 2
fi
if [[ ${TEST_DATABASE_URL:-} != postgresql://vendo_erp_ci@127.0.0.1:55432/vendo_erp_ci ]]; then
  printf '%s\n' 'Refusing a database outside the dedicated loopback CI contract.' >&2
  exit 2
fi
if [[ ! ${CI_POSTGRES_SERVICE_ID:-} =~ ^[a-f0-9]{64}$ ]]; then
  printf '%s\n' 'An explicit GitHub job PostgreSQL service container ID is required.' >&2
  exit 2
fi
if [[ $(id -u) == 0 ]]; then
  printf '%s\n' 'Run the application suite as the ordinary hosted runner user.' >&2
  exit 2
fi

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
service_id=$CI_POSTGRES_SERVICE_ID
[[ $(docker inspect --format '{{.Config.Image}}' "$service_id") == postgres:18 ]] || { printf '%s\n' 'Unexpected PostgreSQL service image.' >&2; exit 2; }
binding=$(docker inspect --format '{{with index .NetworkSettings.Ports "5432/tcp"}}{{range .}}{{.HostIp}}:{{.HostPort}}{{end}}{{end}}' "$service_id")
[[ $binding == 127.0.0.1:55432 ]] || { printf '%s\n' 'The disposable PostgreSQL service must be published only on loopback.' >&2; exit 2; }

# Schema-heavy isolated tests need a larger lock table. Only this job-owned,
# throw-away container is changed/restarted; no host PostgreSQL/service is touched.
docker exec "$service_id" psql -U vendo_erp_ci -d vendo_erp_ci -v ON_ERROR_STOP=1 -c 'ALTER SYSTEM SET max_locks_per_transaction = 512;'
docker restart "$service_id" >/dev/null
ready=0
for ((attempt=0; attempt<60; attempt++)); do
  if docker exec "$service_id" pg_isready -U vendo_erp_ci -d vendo_erp_ci >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[[ $ready == 1 ]] || { printf '%s\n' 'The ephemeral PostgreSQL service did not become ready.' >&2; exit 1; }

# Reject inherited provider/branch credentials and reset selectors that could
# accidentally reduce the full suite. Fixture tests supply their own fake values.
unset ISP_CENTRAL_URL ISP_GATEWAY_TOKEN ISP_GATEWAY_PIN ISP_GATEWAY_ID ISP_CENTRAL_ID
unset PAYMONGO_SECRET_KEY PAYMONGO_WEBHOOK_SECRET PAYMONGO_RETURN_BASE_URL NODE_AUTH_TOKEN
unset TEST_API_ONLY TEST_STATIC_ONLY TEST_PG_RUNTIME FINANCE_ALREADY_TESTED
unset NETWORK_SAFE_APPLY
export DATABASE_URL=$TEST_DATABASE_URL RUN_RADIUS_REHEARSAL=1 DISABLE_SYSTEM_POWER=1
export NODE_BINARY
NODE_BINARY=$(command -v node)

node <<'NODE'
const {Client}=require('pg');
(async()=>{const client=new Client({connectionString:process.env.TEST_DATABASE_URL});try{await client.connect();const {rows:[r]}=await client.query("SELECT current_database() AS db,inet_server_addr()::text AS addr,current_setting('server_version_num')::int AS version,current_setting('max_locks_per_transaction')::int AS locks");if(r.db!=='vendo_erp_ci'||r.version<180000||r.version>=190000||r.locks<512)throw Error('Unexpected ephemeral PostgreSQL configuration');console.log('Verified isolated PostgreSQL 18; max_locks_per_transaction='+r.locks);}finally{await client.end();}})().catch(error=>{console.error(error.message);process.exitCode=1;});
NODE

test -x /usr/sbin/freeradius
test -x /usr/bin/radclient
# pg_wrapper without PGHOST may report the runner's preinstalled local cluster
# version. Verify the exact remote test connection context used for real backup.
client_env=(env -u PGSERVICE -u PGSERVICEFILE -u PGHOSTADDR -u PGOPTIONS -u PGPASSFILE -u PGPASSWORD -u PGCLUSTER PGHOST=127.0.0.1 PGPORT=55432 PGUSER=vendo_erp_ci PGDATABASE=vendo_erp_ci)
dump_version=$("${client_env[@]}" /usr/bin/pg_dump --version)
restore_version=$("${client_env[@]}" /usr/bin/pg_restore --version)
printf '%s\n' "$dump_version" "$restore_version"
[[ $dump_version =~ ^pg_dump\ \(PostgreSQL\)\ 18\. && $restore_version =~ ^pg_restore\ \(PostgreSQL\)\ 18\. ]] || { printf '%s\n' 'Effective remote backup clients must be PostgreSQL 18.' >&2; exit 1; }
npm run check
# This checked-in runner executes files sequentially and fails at the first error.
node tools/run-postgres-tests.js
