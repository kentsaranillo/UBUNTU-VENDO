#!/bin/sh
set -eu
umask 077
set -a
. /etc/debian-vendoos/vendo.env
set +a
BACKUP_DIR=${BACKUP_DIR:-/var/backups/debian-vendoos}
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
install -d -m 0750 -o vendo -g vendo "$BACKUP_DIR"
BACKUP_FILE="$BACKUP_DIR/vendo-$STAMP.dump"
TEMP_FILE="$BACKUP_FILE.tmp"
trap 'rm -f "$TEMP_FILE"' EXIT HUP INT TERM
runuser -u postgres -- env PGHOST=/var/run/postgresql PGDATABASE="${POSTGRES_DB:-vendoos}" /usr/bin/pg_dump --format=custom --no-owner > "$TEMP_FILE"
/usr/bin/pg_restore --list "$TEMP_FILE" >/dev/null
[ -s "$TEMP_FILE" ] || exit 1
chown vendo:vendo "$TEMP_FILE"
chmod 0600 "$TEMP_FILE"
mv "$TEMP_FILE" "$BACKUP_FILE"
trap - EXIT HUP INT TERM
find "$BACKUP_DIR" -type f -name 'vendo-*.dump' -mtime +30 -delete
if [ -n "${OFFSITE_BACKUP_SSH_TARGET:-}" ] || [ -n "${OFFSITE_BACKUP_PATH:-}" ] || [ -n "${OFFSITE_BACKUP_SSH_KEY:-}" ] || [ -n "${OFFSITE_BACKUP_ENCRYPTION_KEY_FILE:-}" ]; then
  : "${OFFSITE_BACKUP_SSH_TARGET:?Set OFFSITE_BACKUP_SSH_TARGET to user@host when enabling offsite backup}"
  : "${OFFSITE_BACKUP_PATH:?Set OFFSITE_BACKUP_PATH when enabling offsite backup}"
  : "${OFFSITE_BACKUP_SSH_KEY:?Set OFFSITE_BACKUP_SSH_KEY when enabling offsite backup}"
  : "${OFFSITE_BACKUP_ENCRYPTION_KEY_FILE:?Set OFFSITE_BACKUP_ENCRYPTION_KEY_FILE when enabling offsite backup}"
  [ -r "$OFFSITE_BACKUP_SSH_KEY" ] || { echo "Offsite SSH key is not readable." >&2; exit 1; }
  [ -r "$OFFSITE_BACKUP_ENCRYPTION_KEY_FILE" ] || { echo "Offsite encryption key file is not readable." >&2; exit 1; }
  case "$OFFSITE_BACKUP_PATH" in /*) ;; *) echo "Offsite backup path must be absolute." >&2; exit 1 ;; esac
  OFFSITE_TEMP="$(mktemp /tmp/vendoos-backup.XXXXXX.enc)"
  trap 'rm -f "$OFFSITE_TEMP"' EXIT HUP INT TERM
  chmod 0600 "$OFFSITE_TEMP"
  openssl enc -aes-256-cbc -salt -pbkdf2 -iter 310000 \
    -pass "file:$OFFSITE_BACKUP_ENCRYPTION_KEY_FILE" \
    -in "$BACKUP_FILE" -out "$OFFSITE_TEMP"
  scp -q -i "$OFFSITE_BACKUP_SSH_KEY" \
    -o BatchMode=yes -o StrictHostKeyChecking=yes \
    "$OFFSITE_TEMP" "$OFFSITE_BACKUP_SSH_TARGET:$OFFSITE_BACKUP_PATH/$(basename "$BACKUP_FILE").enc"
  rm -f "$OFFSITE_TEMP"
  trap - EXIT HUP INT TERM
fi
