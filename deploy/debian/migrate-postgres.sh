#!/usr/bin/env bash
# One-time SQLite -> PostgreSQL cutover. Run only after the integration tests.
set -Eeuo pipefail
umask 077
[[ $(id -u) == 0 && $# == 1 && -f $1 ]] || { echo 'Usage: sudo migrate-postgres.sh RELEASE.tgz' >&2; exit 2; }
exec 9>/run/vendoos-deployment.lock
flock -n 9 || { echo 'A restore or deployment is running' >&2; exit 1; }
APP=/opt/debian-vendoos
ENV_FILE=/etc/debian-vendoos/vendo.env
set -a
. "$ENV_FILE"
set +a
[[ -z ${DATABASE_URL:-} ]] || { echo 'PostgreSQL is already configured; use the normal deploy tool' >&2; exit 1; }
DB_FILE=${DB_FILE:-/var/lib/debian-vendoos/vendo.db}
BACKUP_DIR=${BACKUP_DIR:-/var/backups/debian-vendoos}
DATABASE_NAME=${POSTGRES_DB:-vendoos}
[[ $DATABASE_NAME =~ ^[a-z][a-z0-9_]{0,40}$ ]] || exit 2
for bin in npm sqlite3 psql pg_dump pg_restore node python3; do command -v "$bin" >/dev/null; done
systemctl is-active --quiet vendo-restore.service && { echo 'Wait for the running restore to finish' >&2; exit 1; }
if find /run/debian-vendoos/restore-requests /run/debian-vendoos/restore-processing -name '*.request' -print -quit 2>/dev/null | grep -q .; then echo 'Complete pending restore requests first' >&2; exit 1; fi
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
SAVE="$BACKUP_DIR/postgres-cutover-$STAMP"
install -d -m 0700 "$SAVE"
STAGE=$(mktemp -d)
STOPPED=0
CHANGED=0
COMMITTED=0
PAUSE_FILE="${DATA_DIR:-/var/lib/debian-vendoos}/postgres-cutover.pause"
services=(debian-vendoos.service vendo-access-sync.service vendo-vlan-sync.service vendo-multiwan.service)
timers=()
for unit in vendo-backup.timer vendo-recovery.timer vendo-restore.path; do
  if systemctl is-active --quiet "$unit"; then timers+=("$unit"); fi
done
pg() { runuser -u postgres -- env PGHOST=/var/run/postgresql "$@"; }
services_healthy() { for unit in "${services[@]}"; do systemctl is-active --quiet "$unit" || return 1; done; }
cleanup() {
  result=$?
  trap - EXIT
  if (( result != 0 && CHANGED && ! COMMITTED )); then
    echo 'Cutover failed: restoring SQLite source and configuration' >&2
    systemctl stop "${services[@]}" || true
    tar -xzf "$SAVE/source.tgz" -C "$APP"
    cp -a "$SAVE/vendo.env" "$ENV_FILE"
    for file in "$SAVE/units/"*; do cp -a "$file" /etc/systemd/system/; done
    systemctl daemon-reload
  fi
  if (( result != 0 && STOPPED )); then systemctl start "${services[@]}" || true; fi
  rm -f -- "$PAUSE_FILE"
  if (( ${#timers[@]} )); then systemctl start "${timers[@]}" || true; fi
  rm -rf -- "$STAGE"
  exit "$result"
}
trap cleanup EXIT
python3 - "$1" "$STAGE" <<'PY'
import pathlib,sys,tarfile
allowed={'install.sh','server.js','staff-portals.js','access-sync.js','vlan-sync.js','multiwan-sync.js','postgres-db.js','postgres-network.js','postgres-reads.js','coin-updates.js','interface-telemetry.js','system-updates.js','postgres-schema.js','postgres-finance.js','postgres-store.js','package.json','package-lock.json','public','deploy','tools','test','docs','README.md','.gitignore','.gitattributes'}
with tarfile.open(sys.argv[1]) as archive:
    for member in archive.getmembers():
        path=pathlib.PurePosixPath(member.name)
        if path.is_absolute() or '..' in path.parts or not path.parts or path.parts[0] not in allowed or not (member.isfile() or member.isdir()):
            raise ValueError('Unsafe release archive')
    archive.extractall(sys.argv[2],filter='data')
PY
(cd "$STAGE" && npm ci --omit=dev --ignore-scripts)
for file in server.js system-updates.js staff-portals.js access-sync.js vlan-sync.js multiwan-sync.js interface-telemetry.js coin-updates.js postgres-reads.js postgres-network.js postgres-db.js postgres-schema.js postgres-finance.js; do node --check "$STAGE/$file"; done
for file in "$STAGE"/deploy/debian/*.sh; do bash -n "$file"; done
# Fixed local roles: neither application nor root network daemons are SQL superusers.
pg psql -v ON_ERROR_STOP=1 -qAtc "SELECT 1 FROM pg_roles WHERE rolname='vendo'" | grep -q 1 || pg createuser --no-superuser --no-createdb --no-createrole vendo
pg psql -v ON_ERROR_STOP=1 -qAtc "SELECT 1 FROM pg_roles WHERE rolname='root'" | grep -q 1 || pg createuser --no-superuser --no-createdb --no-createrole --role=vendo root
if pg psql -v ON_ERROR_STOP=1 -qAtc "SELECT 1 FROM pg_database WHERE datname='$DATABASE_NAME'" | grep -q 1; then
  echo "Target database $DATABASE_NAME already exists; refusing to overwrite it" >&2
  exit 1
fi
cp -a "$ENV_FILE" "$SAVE/vendo.env"
install -d -m 0700 "$SAVE/units"
for unit in "${services[@]}"; do cp -a "/etc/systemd/system/$unit" "$SAVE/units/"; done
tar -czf "$SAVE/source.tgz" -C "$APP" --exclude=./data --exclude=./backups --exclude=./.git --exclude='*/.pio' .
if (( ${#timers[@]} )); then systemctl stop "${timers[@]}"; fi
STOPPED=1
systemctl stop "${services[@]}"
printf 'PostgreSQL cutover validation\n' > "$PAUSE_FILE"
if [[ $(sqlite3 -readonly "$DB_FILE" "SELECT count(*) FROM coin_sessions WHERE status='open' AND julianday(lease_expires_at)>julianday('now');") != 0 ]]; then
  echo 'An active coin session must finish before cutover; resuming SQLite services' >&2
  exit 1
fi
sqlite3 "$DB_FILE" ".backup '$SAVE/final-sqlite.db'"
[[ $(sqlite3 -readonly "$SAVE/final-sqlite.db" 'PRAGMA integrity_check;') == ok ]]
pg createdb --owner=vendo "$DATABASE_NAME"
export DATABASE_URL="postgresql:///$DATABASE_NAME?host=/var/run/postgresql"
export POSTGRES_IMPORT_ROLE=vendo
node "$STAGE/tools/postgres-import.js" "$SAVE/final-sqlite.db" cutover_candidate > "$SAVE/verification.json"
# The target database was newly created by this script; public is empty.
pg psql -d "$DATABASE_NAME" -v ON_ERROR_STOP=1 -c 'DROP SCHEMA public; ALTER SCHEMA cutover_candidate RENAME TO public;'
[[ $(pg psql -d "$DATABASE_NAME" -qAtc "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tableowner<>'vendo'") == 0 ]]
pg pg_dump -d "$DATABASE_NAME" --format=custom --no-owner > "$SAVE/pre-start.dump"
CHANGED=1
find "$STAGE" -type d -exec chmod 0755 {} +
find "$STAGE" -type f -exec chmod 0644 {} +
find "$STAGE/deploy" -type f -name '*.sh' -exec chmod 0755 {} +
cp -a "$STAGE/." "$APP/"
chown -R root:root "$APP"
python3 - "$ENV_FILE" "$DATABASE_NAME" <<'PY'
import sys
path,name=sys.argv[1:]
lines=[line for line in open(path).read().splitlines() if not line.startswith(('DB_FILE=','DATABASE_URL=','POSTGRES_DB='))]
lines += ['DATABASE_URL=postgresql:///'+name+'?host=/var/run/postgresql','POSTGRES_DB='+name]
with open(path,'w') as stream: stream.write('\n'.join(lines)+'\n')
PY
chmod 0600 "$ENV_FILE"
for unit in "${services[@]}"; do install -m 0644 "$APP/deploy/debian/$unit" "/etc/systemd/system/$unit"; done
systemctl daemon-reload
systemctl start "${services[@]}"
READY=0
for attempt in {1..30}; do
  if curl --fail --silent --max-time 2 "http://127.0.0.1:${PORT:-3080}/health" > "$SAVE/health.json" && services_healthy; then READY=1; break; fi
  sleep 1
done
(( READY )) || exit 1
sleep 5
curl --fail --silent --max-time 2 "http://127.0.0.1:${PORT:-3080}/health" > "$SAVE/health.json"
services_healthy
COMMITTED=1
rm -f -- "$PAUSE_FILE"
STOPPED=0
echo "PostgreSQL cutover complete. Verified snapshot, source rollback and report: $SAVE"
