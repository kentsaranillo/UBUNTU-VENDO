#!/bin/sh
set -eu
umask 077
[ "$(id -u)" = 0 ] || { echo 'Root is required'; exit 1; }
PIN=70542878e8e9e24aee1e44db2a11f8a205d53e1d
STATE=/run/debian-vendoos/subscriber-install.json
mkdir -p /run/debian-vendoos /usr/local/src
status() { printf '{"state":"%s","message":"%s"}\n' "$1" "$2" > "$STATE.tmp"; chmod 644 "$STATE.tmp"; mv "$STATE.tmp" "$STATE"; }
trap 'status failed "Engine installation failed. Review journalctl -u vendo-subscriber-install."' EXIT
status installing 'Installing compiler dependencies'
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends build-essential cmake git libpcre2-dev libssl-dev liblua5.1-0-dev
SRC=/usr/local/src/vendo-accel-ppp
if [ ! -d "$SRC/.git" ]; then git clone https://github.com/accel-ppp/accel-ppp.git "$SRC"; fi
git -C "$SRC" fetch origin "$PIN"
git -C "$SRC" checkout --detach "$PIN"
[ "$(git -C "$SRC" rev-parse HEAD)" = "$PIN" ]
status building 'Building pinned Accel-PPP with IPoE and traffic shaping'
cmake -S "$SRC" -B "$SRC/build-vendo" -DCMAKE_INSTALL_PREFIX=/opt/vendo-accel -DCMAKE_INSTALL_SYSCONFDIR=/opt/vendo-accel/etc -DCMAKE_INSTALL_LOCALSTATEDIR=/var/lib/debian-vendoos/subscribers -DLUA=TRUE -DSHAPER=TRUE -DBUILD_IPOE_DRIVER=FALSE -DBUILD_VLAN_MON_DRIVER=FALSE
cmake --build "$SRC/build-vendo" --parallel 2
cmake --install "$SRC/build-vendo"
# Binaries are public executable assets; generated credentials stay in the private data directory.
find /opt/vendo-accel -type d -exec chmod 755 {} +
status complete 'PPPoE engine installed; configure the dedicated subscriber VLAN'
trap - EXIT
