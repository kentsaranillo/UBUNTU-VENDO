#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
set -a
. /etc/debian-vendoos/vendo.env
set +a
BACKUP_DIR=${VENDO_RESTORE_BACKUP_DIR:-${BACKUP_DIR:-/var/backups/debian-vendoos}}
DATABASE_NAME=${VENDO_RESTORE_DATABASE:-${POSTGRES_DB:-vendoos}}
MODE=${1:-}
NAME=${2:-}
[[ $(id -u) == 0 && $# == 2 && $MODE =~ ^--(test|apply)$ ]] || { echo 'Usage: sudo restore.sh --test|--apply BACKUP.dump' >&2; exit 2; }
[[ $DATABASE_NAME =~ ^[a-z][a-z0-9_]{0,40}$ && $NAME =~ ^[A-Za-z0-9][A-Za-z0-9._-]*\.dump$ ]] || { echo 'Invalid PostgreSQL database or backup name' >&2; exit 2; }
BACKUP_DIR=$(realpath -e -- "$BACKUP_DIR")
[[ -f $BACKUP_DIR/$NAME && ! -L $BACKUP_DIR/$NAME ]] || { echo 'Backup must be a regular non-symlink file' >&2; exit 1; }
FILE=$(realpath -e -- "$BACKUP_DIR/$NAME")
[[ $(dirname -- "$FILE") == "$BACKUP_DIR" ]] || exit 1
exec 9>/run/vendoos-deployment.lock
flock -n 9 || { echo 'Another deployment or restore is running' >&2; exit 1; }
SUFFIX=$(openssl rand -hex 8)
STAGE="vendo_restore_$SUFFIX"
OLD="vendo_previous_$SUFFIX"
SWAPPED=0
STOPPED=0
OLD_RENAMED=0
PAUSE_FILE=${VENDO_RESTORE_PAUSE_FILE:-${DATA_DIR:-/var/lib/debian-vendoos}/postgres-cutover.pause}
pg() { runuser -u postgres -- env PGHOST=/var/run/postgresql "$@"; }
app() { runuser -u vendo -- env PGHOST=/var/run/postgresql "$@"; }
services=(debian-vendoos.service vendo-access-sync.service vendo-vlan-sync.service vendo-multiwan.service)
[ ! -f /etc/systemd/system/vendo-subscriber-worker.service ] || services+=(vendo-subscriber-worker.service)
start_services() {
  systemctl start "${services[@]}"
  for attempt in {1..20}; do
    healthy=1
    for unit in "${services[@]}"; do systemctl is-active --quiet "$unit" || healthy=0; done
    if (( healthy )) && curl --fail --silent --max-time 2 "http://127.0.0.1:${PORT:-3080}/health" >/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}
terminate() { pg psql -d postgres -v ON_ERROR_STOP=1 -qAtc "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='$1' AND pid<>pg_backend_pid()" >/dev/null; }
cleanup() {
  code=$?
  trap - EXIT
  if (( code != 0 && OLD_RENAMED )); then
    systemctl stop "${services[@]}" || true
    terminate "$DATABASE_NAME" || true
    if (( SWAPPED )); then pg psql -d postgres -v ON_ERROR_STOP=1 -c "ALTER DATABASE \"$DATABASE_NAME\" RENAME TO \"$STAGE\"" || true; fi
    pg psql -d postgres -v ON_ERROR_STOP=1 -c "ALTER DATABASE \"$OLD\" RENAME TO \"$DATABASE_NAME\"" || true
  fi
  if (( STOPPED && code != 0 )); then start_services || true; fi
  rm -f -- "$PAUSE_FILE"
  if (( SWAPPED && code != 0 )); then
    echo "Failed restore database retained as $STAGE for reconciliation" >&2
  else
    pg dropdb --if-exists "$STAGE" >/dev/null 2>&1 || true
  fi
  exit "$code"
}
trap cleanup EXIT
pg createdb --owner=vendo "$STAGE"
# Never execute an archive as PostgreSQL superuser.
app pg_restore --clean --if-exists --exit-on-error --no-owner --no-privileges -d "$STAGE" < "$FILE"
COUNT=$(app psql -d "$STAGE" -v ON_ERROR_STOP=1 -qAtc "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('settings','zones','machines','rates','access_entitlements')")
[[ $COUNT == 5 ]] || { echo 'Backup is missing VendoOS tables' >&2; exit 1; }
app psql -d "$STAGE" -v ON_ERROR_STOP=1 -qAtc 'SELECT count(*) FROM zones; SELECT count(*) FROM machines; SELECT count(*) FROM access_entitlements;' >/dev/null
# Validate encrypted subscriber credentials before allowing either verification or cutover.
app /usr/local/bin/node /opt/debian-vendoos/tools/subscriber-restore-check.js "$STAGE"
if [[ $MODE == --test ]]; then echo 'PostgreSQL temporary restore passed'; exit 0; fi
read -r confirmation
[[ $confirmation == RESTORE ]] || { echo 'Type RESTORE to apply' >&2; exit 1; }
# A database restore must not revive an old customer login session.
app psql -d "$STAGE" -v ON_ERROR_STOP=1 -qAtc "DO \$\$ BEGIN IF to_regclass('public.isp_portal_sessions') IS NOT NULL THEN DELETE FROM public.isp_portal_sessions; END IF; END \$\$;"

STOPPED=1
printf 'PostgreSQL restore validation\n' > "$PAUSE_FILE"
systemctl stop "${services[@]}"
[ ! -f /etc/systemd/system/vendo-acs-reconcile.service ] || systemctl stop vendo-acs-reconcile.service
SAFETY="$BACKUP_DIR/pre-restore-$(date -u +%Y%m%dT%H%M%SZ)-$SUFFIX.dump"
pg pg_dump --format=custom --no-owner -d "$DATABASE_NAME" > "$SAFETY"
chown root:vendo "$SAFETY"
chmod 0640 "$SAFETY"
terminate "$DATABASE_NAME"
pg psql -d postgres -v ON_ERROR_STOP=1 -c "ALTER DATABASE \"$DATABASE_NAME\" RENAME TO \"$OLD\""
OLD_RENAMED=1
pg psql -d postgres -v ON_ERROR_STOP=1 -c "ALTER DATABASE \"$STAGE\" RENAME TO \"$DATABASE_NAME\""
SWAPPED=1
start_services
STOPPED=0
pg psql -d postgres -v ON_ERROR_STOP=1 -c "ALTER DATABASE \"$OLD\" ALLOW_CONNECTIONS false"
rm -f -- "$PAUSE_FILE"
echo "PostgreSQL restore completed; safety backup: $(basename "$SAFETY")"
