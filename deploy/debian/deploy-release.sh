#!/bin/sh
# Usage: sudo deploy-release.sh /absolute/path/to/release.tar.gz
set -eu
APP=/opt/debian-vendoos
BACKUPS=/var/backups/debian-vendoos
[ "$(id -u)" = 0 ] || { echo "Run as root" >&2; exit 1; }
[ "$#" = 1 ] && [ -f "$1" ] || { echo "Supply a release archive" >&2; exit 1; }
exec 9>/run/vendoos-deployment.lock
flock -n 9 || { echo "Another deployment is running" >&2; exit 1; }
stage=$(mktemp -d)
unit_backup=$(mktemp -d)
stamp=$(date -u +%Y%m%dT%H%M%SZ)
backup="$BACKUPS/release-$stamp.tar.gz"
changed=0
UNITS='debian-vendoos.service vendo-access-sync.service vendo-multiwan.service vendo-vlan-sync.service vendo-dnsmasq.service vendo-radius-worker.service vendo-radius.service vendo-radius-install.service vendo-subscriber-worker.service vendo-subscriber-engine.service vendo-subscriber-install.service vendo-restore.service vendo-restore.path'
subscriber_active=0
systemctl is-active --quiet vendo-subscriber-worker.service && subscriber_active=1
timer_active=0
systemctl is-active --quiet vendo-recovery.timer && timer_active=1
cleanup() {
  result=$?
  trap - EXIT INT TERM
  if [ "$result" != 0 ] && [ "$changed" = 1 ]; then
    echo "Deployment failed. Restoring $backup" >&2
    tar -xzf "$backup" -C "$APP"
    for unit in $UNITS; do
      rm -f "/etc/systemd/system/$unit"
      if [ -e "$unit_backup/$unit" ] || [ -L "$unit_backup/$unit" ]; then
        cp -a "$unit_backup/$unit" "/etc/systemd/system/$unit"
      fi
    done
    systemctl daemon-reload
    systemctl restart debian-vendoos vendo-access-sync vendo-multiwan vendo-vlan-sync || true
    curl --fail --silent --max-time 5 http://127.0.0.1:3080/health || echo "Rollback needs attention" >&2
  fi
  if [ "$result" != 0 ] && [ "$subscriber_active" = 1 ]; then
    systemctl start vendo-subscriber-worker.service || true
  fi
  [ "$timer_active" = 0 ] || systemctl start vendo-recovery.timer
  rm -rf -- "$stage" "$unit_backup"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
# Reject traversal, links, runtime data and unrelated top-level paths.
python3 - "$1" "$stage" <<'PY'
import pathlib, sys, tarfile
allowed = {'install.sh','server.js', 'postgres-db.js', 'postgres-network.js', 'postgres-reads.js','coin-updates.js','interface-telemetry.js','system-updates.js', 'postgres-schema.js', 'postgres-finance.js', 'postgres-store.js', 'package-lock.json', 'access-sync.js', 'multiwan-sync.js', 'vlan-sync.js', 'staff-portals.js',
           'package.json', 'public', 'deploy', 'docs', 'firmware', 'tools', 'test',
           'README.md', '.gitignore', '.gitattributes'}
with tarfile.open(sys.argv[1]) as archive:
    for member in archive.getmembers():
        path = pathlib.PurePosixPath(member.name)
        if path.is_absolute() or '..' in path.parts or not path.parts or path.parts[0] not in allowed:
            raise ValueError('Unsafe release path: ' + member.name)
        if not (member.isfile() or member.isdir()):
            raise ValueError('Links and special files are forbidden')
    archive.extractall(sys.argv[2], filter='data')
PY
for file in server.js system-updates.js interface-telemetry.js access-sync.js multiwan-sync.js vlan-sync.js staff-portals.js; do
  [ ! -f "$stage/$file" ] || /usr/local/bin/node --check "$stage/$file"
done
if [ -d "$stage/deploy" ]; then
  find "$stage/deploy" -name '*.sh' -type f -exec sh -c 'for script do bash -n "$script" || exit 1; done' sh {} +
fi
if [ -d "$stage/public" ]; then
  find "$stage/public" -name '*.js' -type f -exec sh -c 'for script do /usr/local/bin/node --check "$script" || exit 1; done' sh {} +
fi
# Normalize Windows archive modes before copying.
find "$stage" -type d -exec chmod 755 {} +
find "$stage" -type f -exec chmod 644 {} +
if [ -d "$stage/deploy/debian" ]; then
  find "$stage/deploy/debian" -name '*.sh' -type f -exec chmod 755 {} +
  [ ! -f "$stage/deploy/debian/vendoos-power" ] || chmod 755 "$stage/deploy/debian/vendoos-power"
fi
mkdir -p "$BACKUPS"
tar -czf "$backup" -C "$APP" --exclude=./data --exclude=./.git --exclude='*/.pio' --exclude=./backups .
sh "$APP/deploy/debian/backup.sh"
mkdir -p "$unit_backup"
for unit in $UNITS; do
  if [ -e "/etc/systemd/system/$unit" ] || [ -L "/etc/systemd/system/$unit" ]; then
    cp -a "/etc/systemd/system/$unit" "$unit_backup/$unit"
  fi
done
systemctl stop vendo-recovery.timer
[ ! -f /etc/systemd/system/vendo-subscriber-worker.service ] || systemctl stop vendo-subscriber-worker.service
changed=1
cp -a "$stage/." "$APP/"
for unit in $UNITS; do
  [ ! -f "$APP/deploy/debian/$unit" ] || install -m 0644 "$APP/deploy/debian/$unit" "/etc/systemd/system/$unit"
done
systemctl daemon-reload
(cd "$APP" && npm ci --omit=dev --ignore-scripts)
chown -R root:root "$APP/public" "$APP/deploy"
systemctl restart debian-vendoos vendo-access-sync vendo-multiwan vendo-vlan-sync
[ ! -f "$APP/tools/subscriber-worker.js" ] || systemctl enable --now vendo-subscriber-worker.service
attempt=0
healthy() {
  for service in debian-vendoos vendo-access-sync vendo-multiwan vendo-vlan-sync; do
    systemctl is-active --quiet "$service" || return 1
  done
  curl --fail --silent --max-time 3 http://127.0.0.1:3080/health
}
until healthy; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 20 ] || exit 1
  sleep 2
done
sleep 5
healthy || exit 1
changed=0
echo "Release healthy. Rollback archive: $backup"

[ ! -f "$APP/tools/isp-radius-worker.js" ] || systemctl enable --now vendo-radius-worker.service
