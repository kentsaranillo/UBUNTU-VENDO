#!/bin/sh
set -eu
case "$1" in bound|renew)
 ip address replace "$ip/24" dev "$interface"
 ip route replace default via "${router%% *}" dev "$interface"
 : > /etc/resolv.conf
 for resolver in $dns;do printf 'nameserver %s\n' "$resolver" >> /etc/resolv.conf;done
esac
