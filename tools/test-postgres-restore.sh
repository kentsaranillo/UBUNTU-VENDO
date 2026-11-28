#!/usr/bin/env bash
# Root-only rehearsal of the real apply path. systemctl/curl are mocked;
# PostgreSQL commands operate only on a newly created fixture database.
set -Eeuo pipefail
[[ $(id -u) == 0 && $# == 2 ]] || { echo 'Usage: sudo test-postgres-restore.sh RESTORE_SCRIPT FIXTURE.dump' >&2; exit 2; }
RESTORE_SCRIPT=$(realpath -e "$1")
FIXTURE=$(realpath -e "$2")
TEST_DB="vendo_restoreqa_$(openssl rand -hex 5)"
WORK=$(mktemp -d /tmp/vendo-restoreqa.XXXXXX)
chmod 0700 "$WORK"
trap 'runuser -u postgres -- dropdb --if-exists "$TEST_DB" >/dev/null 2>&1 || true; rm -rf -- "$WORK"' EXIT
cp "$FIXTURE" "$WORK/fixture.dump"
cat > "$WORK/systemctl" <<'SH'
#!/bin/sh
printf '%s\n' "$*" >> "$MOCK_LOG"
exit 0
SH
cat > "$WORK/curl" <<'SH'
#!/bin/sh
exit 0
SH
chmod 0700 "$WORK/systemctl" "$WORK/curl"
export MOCK_LOG="$WORK/service-calls.log"
runuser -u postgres -- createdb --owner=vendo "$TEST_DB"
runuser -u vendo -- pg_restore --clean --if-exists --exit-on-error --no-owner --no-privileges -d "$TEST_DB" < "$FIXTURE"
runuser -u vendo -- psql -d "$TEST_DB" -v ON_ERROR_STOP=1 -qc "INSERT INTO settings(key,value) VALUES('restore_qa_sentinel','must disappear')"
printf 'RESTORE\n' | env PATH="$WORK:$PATH" VENDO_RESTORE_BACKUP_DIR="$WORK" VENDO_RESTORE_DATABASE="$TEST_DB" VENDO_RESTORE_PAUSE_FILE="$WORK/pause" bash "$RESTORE_SCRIPT" --apply fixture.dump
[[ $(runuser -u vendo -- psql -d "$TEST_DB" -qAtc "SELECT count(*) FROM settings WHERE key='restore_qa_sentinel'") == 0 ]]
[[ $(find "$WORK" -name 'pre-restore-*.dump' | wc -l) == 1 ]]
grep -q '^stop ' "$MOCK_LOG"
grep -q '^start ' "$MOCK_LOG"
echo 'PostgreSQL apply-restore rehearsal passed; live service commands were mocked'
