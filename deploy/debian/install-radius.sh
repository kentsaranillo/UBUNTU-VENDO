#!/bin/sh
set -eu
umask 077
[ "$(id -u)" = 0 ] || { echo 'Root is required'; exit 1; }
STATE=/run/debian-vendoos/radius-install.json
mkdir -p /run/debian-vendoos
status() { printf '{"state":"%s","message":"%s"}\n' "$1" "$2" > "$STATE.tmp"; chmod 644 "$STATE.tmp"; mv "$STATE.tmp" "$STATE"; }
trap 'status failed "RADIUS installation failed. Review journalctl -u vendo-radius-install."' EXIT
installed() { [ "$(dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null || true)" = installed ]; }
missing=''
for package in freeradius freeradius-rest freeradius-utils; do if ! installed "$package"; then missing="$missing $package"; fi; done
if [ -z "$missing" ]; then
 status complete 'FreeRADIUS and the REST bridge are already installed'
 trap - EXIT
 exit 0
fi
status installing 'Checking for an existing RADIUS service'
fresh=0
if ! installed freeradius && [ ! -x /usr/sbin/freeradius ] && [ ! -f /etc/freeradius/3.0/radiusd.conf ]; then fresh=1; fi
if [ "$fresh" = 1 ]; then
 # A fresh package must not auto-start the stock server on all interfaces.
 # This mask is kept; VendoOS starts only its separate saved-config unit.
 if [ -e /etc/systemd/system/freeradius.service ] && [ ! -L /etc/systemd/system/freeradius.service ]; then
  status failed 'An existing custom FreeRADIUS unit requires manual package maintenance'
  trap - EXIT
  exit 1
 fi
 systemctl mask freeradius.service
else
 # Never stop/mask/restart a user's existing RADIUS installation in order to
 # add this optional feature. An active or enabled stock server needs its own
 # maintenance window if any packages are missing.
 if systemctl is-active --quiet freeradius.service || systemctl is-enabled --quiet freeradius.service; then
  status failed 'An existing RADIUS service needs manual dependency installation during its maintenance window'
  trap - EXIT
  exit 1
 fi
 if ! installed freeradius; then
  status failed 'Existing RADIUS files were found; install dependencies manually to preserve that configuration'
  trap - EXIT
  exit 1
 fi
fi
status installing 'Installing FreeRADIUS REST and test utilities'
apt-get update
if [ "$fresh" = 1 ]; then
 DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends freeradius freeradius-rest freeradius-utils
else
 # Pin the already installed daemon: optional REST/utils installation must
 # not upgrade and restart a separately maintained stock daemon implicitly.
 version=$(dpkg-query -W -f='${Version}' freeradius)
 # $missing contains only the fixed package names from the loop above.
 DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "freeradius=$version" $missing
fi
for package in freeradius freeradius-rest freeradius-utils; do installed "$package" || exit 1; done
status complete 'RADIUS dependencies installed; enable the private listener in ISP settings'
trap - EXIT
