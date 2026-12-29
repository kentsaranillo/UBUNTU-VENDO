#!/bin/sh
set -eu
[ "$(id -u)" -eq 0 ] || { echo 'Run as root to disable replaced DHCP/AP services.' >&2; exit 1; }
# LAN installs do not have hostapd. Passing both names to systemctl at once can
# abort the whole operation and leave the stock dnsmasq enabled on next boot.
for unit in dnsmasq.service hostapd.service; do
  if systemctl cat "$unit" >/dev/null 2>&1; then
    systemctl disable --now "$unit"
    systemctl mask "$unit"
  fi
  systemctl reset-failed "$unit" >/dev/null 2>&1 || true
done
