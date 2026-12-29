#!/usr/bin/env bash
# Fresh installation from https://github.com/kentsaranillo/UBUNTU-VENDO
set -Eeuo pipefail
REPOSITORY=${VENDO_GITHUB_REPOSITORY:-kentsaranillo/UBUNTU-VENDO}
REF=${VENDO_GITHUB_REF:-main}
CUSTOMER_IF=${CUSTOMER_IF:-}
WAN_IF=${WAN_IF:-}
MANAGEMENT_CIDR=${MANAGEMENT_CIDR:-}
HOTSPOT_MODE=${HOTSPOT_MODE:-lan}
CHECK=0
YES=0
WORK=''
usage(){
  cat <<'HELP'
Usage: sudo bash install-vendo.sh [options]
  --wan-if IFACE             Internet interface (keeps its existing IP/DHCP)
  --customer-if IFACE        Dedicated customer LAN or WiFi interface
  --management-cidr CIDR     Trusted IPv4 address/subnet allowed to manage it
  --mode lan|wifi            External access point (default: lan) or WiFi AP
  --ref BRANCH_TAG_OR_SHA    GitHub revision (default: main)
  --repo OWNER/REPO          GitHub source (default: kentsaranillo/UBUNTU-VENDO)
  --check                   Validate settings only; no downloads or changes
  --yes                     Install without the final interactive prompt
  --help                    Show this help
Existing installations are refused. Use deploy-release.sh for source updates.
HELP
}
while (( $# )); do
  case "$1" in
    --wan-if|--customer-if|--management-cidr|--mode|--ref|--repo)
      (( $# >= 2 )) || { echo "Missing value for $1" >&2;exit 2; }
      case "$1" in
        --wan-if) WAN_IF=$2;; --customer-if) CUSTOMER_IF=$2;;
        --management-cidr) MANAGEMENT_CIDR=$2;; --mode) HOTSPOT_MODE=$2;;
        --ref) REF=$2;; --repo) REPOSITORY=$2;;
      esac;shift 2;;
    --check) CHECK=1;shift;; --yes) YES=1;shift;;
    --help|-h) usage;exit 0;; *) echo "Unknown option: $1" >&2;usage >&2;exit 2;;
  esac
done
fail(){ echo "Error: $*" >&2;exit 1; }
[[ ${PORT:-3080} == 3080 ]] || fail 'The main PORT must be 3080 to match captive redirects and firewall protection; 3081 is reserved for the customer-only payment portal.'
[[ -r /etc/os-release ]] || fail 'Ubuntu or Debian Linux is required.'
. /etc/os-release
case "${ID:-}:${ID_LIKE:-}" in *ubuntu*|*debian*) :;; *) fail 'Ubuntu or Debian Linux is required.';; esac
command -v systemctl >/dev/null && [[ -d /run/systemd/system ]] || fail 'A server booted with systemd is required.'
[[ ! -e /etc/debian-vendoos/vendo.env && ! -e /opt/debian-vendoos/server.js ]] || fail 'Existing VendoOS installation found; use deploy-release.sh. Nothing was changed.'
[[ $REPOSITORY =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail 'Invalid GitHub owner/repository.'
[[ $REF =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ && $REF != *..* ]] || fail 'Invalid GitHub revision.'
[[ $HOTSPOT_MODE == lan || $HOTSPOT_MODE == wifi ]] || fail 'Mode must be lan or wifi.'
command -v ip >/dev/null || fail 'Install iproute2 first: sudo apt-get update && sudo apt-get install -y iproute2'
if [[ -z $WAN_IF || -z $CUSTOMER_IF || -z $MANAGEMENT_CIDR ]]; then
  if (( YES || CHECK )) || [[ ! -t 0 ]]; then fail 'Specify --wan-if, --customer-if and --management-cidr (see --help).';fi
  ip -br link
  [[ -n $WAN_IF ]] || read -r -p 'Internet/WAN interface: ' WAN_IF
  [[ -n $CUSTOMER_IF ]] || read -r -p 'Dedicated customer interface: ' CUSTOMER_IF
  suggested=127.0.0.1/32
  if [[ ${SSH_CONNECTION:-} =~ ^([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)[[:space:]] ]]; then suggested=${BASH_REMATCH[1]}/32;fi
  if [[ -z $MANAGEMENT_CIDR ]];then read -r -p "Trusted management IPv4 CIDR [$suggested]: " MANAGEMENT_CIDR;MANAGEMENT_CIDR=${MANAGEMENT_CIDR:-$suggested};fi
fi
for iface in "$WAN_IF" "$CUSTOMER_IF"; do
  [[ $iface =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$ && $iface != lo ]] || fail "Invalid interface: $iface"
  ip link show dev "$iface" >/dev/null 2>&1 || fail "Interface not found: $iface"
done
[[ $WAN_IF != "$CUSTOMER_IF" ]] || fail 'WAN and customer interfaces must be different.'
# No external address is compiled into station firmware or controller settings.
if [[ -n ${SSH_CONNECTION:-} ]];then
  client=${SSH_CONNECTION%% *}
  route=$(ip route get "$client" 2>/dev/null || true)
  [[ " $route " != *" dev $CUSTOMER_IF "* ]] || fail 'The customer interface carries this SSH session. Use a separate interface or the local console.'
fi
# IPv4 CIDR validation needs no packages on a normal Ubuntu/Debian server.
[[ $MANAGEMENT_CIDR =~ ^[0-9.]+/[0-9]+$ ]] || fail 'Invalid management IPv4 CIDR.'
IFS=/ read -r management_ip prefix extra <<< "$MANAGEMENT_CIDR"
[[ -z ${extra:-} && $prefix =~ ^[0-9]{1,2}$ ]] || fail 'Management CIDR must be IPv4/prefix, for example 172.16.20.0/24.'
[[ 10#$prefix -le 32 ]] || fail 'IPv4 prefix must be 0 through 32.'
IFS=. read -r a b c d extra <<< "$management_ip"
[[ -z ${extra:-} ]] || fail 'Invalid management IPv4 address.'
for octet in "${a:-}" "${b:-}" "${c:-}" "${d:-}";do
  [[ $octet =~ ^[0-9]{1,3}$ ]] && (( 10#$octet <= 255 )) || fail 'Invalid management IPv4 address.'
done
# Canonical network addresses avoid nftables errors after network setup.
address=$(( (10#$a<<24) | (10#$b<<16) | (10#$c<<8) | 10#$d ))
mask=$(( (0xFFFFFFFF << (32-10#$prefix)) & 0xFFFFFFFF ))
(( (address & mask) == address )) || fail 'Use the network address for a subnet, or /32 for one management computer.'
# Refuse overlapping connected networks before packages or addressing change.
# Parse locally in Bash so preflight also works without Python installed.
network_range(){
  local value=$1 network_ip network_prefix x1 x2 x3 x4 remainder number network_mask
  [[ $value =~ ^[0-9.]+/[0-9]{1,2}$ ]] || fail "Invalid IPv4 interface CIDR: $value"
  IFS=/ read -r network_ip network_prefix <<< "$value"
  (( 10#$network_prefix <= 32 )) || fail "Invalid IPv4 interface CIDR: $value"
  IFS=. read -r x1 x2 x3 x4 remainder <<< "$network_ip"
  [[ -z ${remainder:-} ]] || fail "Invalid IPv4 interface CIDR: $value"
  for number in "${x1:-}" "${x2:-}" "${x3:-}" "${x4:-}";do
    [[ $number =~ ^[0-9]{1,3}$ ]] && (( 10#$number <= 255 )) || fail "Invalid IPv4 interface CIDR: $value"
  done
  number=$(( (10#$x1<<24) | (10#$x2<<16) | (10#$x3<<8) | 10#$x4 ))
  network_mask=$(( (0xFFFFFFFF << (32-10#$network_prefix)) & 0xFFFFFFFF ))
  RANGE_START=$((number & network_mask))
  RANGE_END=$((RANGE_START | (0xFFFFFFFF ^ network_mask)))
}
network_range "${HOTSPOT_CIDR:-10.88.0.1/24}"
customer_start=$RANGE_START customer_end=$RANGE_END
customer_ip=${HOTSPOT_CIDR:-10.88.0.1/24} customer_prefix=${HOTSPOT_CIDR:-10.88.0.1/24}
customer_ip=${customer_ip%/*} customer_prefix=${customer_prefix#*/}
[[ ${HOTSPOT_ADDRESS:-10.88.0.1} == "$customer_ip" ]] || fail 'HOTSPOT_ADDRESS must match the address in HOTSPOT_CIDR.'
[[ ${HOTSPOT_PREFIX:-24} =~ ^[0-9]{1,2}$ ]] && (( 10#${HOTSPOT_PREFIX:-24} == 10#$customer_prefix )) || fail 'HOTSPOT_PREFIX must match HOTSPOT_CIDR.'
network_range "${HOTSPOT_SUBNET:-10.88.0.0/24}"
(( RANGE_START == customer_start && RANGE_END == customer_end )) || fail 'HOTSPOT_SUBNET must match the network in HOTSPOT_CIDR.'
subnet_ip=${HOTSPOT_SUBNET:-10.88.0.0/24} subnet_ip=${subnet_ip%/*}
network_range "$subnet_ip/32"
(( RANGE_START == customer_start )) || fail 'HOTSPOT_SUBNET must use the network address.'
netmask=$(( (0xFFFFFFFF << (32-10#$customer_prefix)) & 0xFFFFFFFF ))
printf -v expected_netmask '%d.%d.%d.%d' "$((netmask>>24))" "$(((netmask>>16)&255))" "$(((netmask>>8)&255))" "$((netmask&255))"
[[ ${HOTSPOT_NETMASK:-255.255.255.0} == "$expected_netmask" ]] || fail 'HOTSPOT_NETMASK must match HOTSPOT_CIDR.'
network_range "$customer_ip/32";customer_gateway=$RANGE_START
(( customer_gateway > customer_start && customer_gateway < customer_end )) || fail 'The customer gateway must be a usable host address.'
network_range "${DHCP_START:-10.88.0.20}/32";pool_start=$RANGE_START
network_range "${DHCP_END:-10.88.0.250}/32";pool_end=$RANGE_START
(( pool_start > customer_start && pool_end < customer_end && pool_start <= pool_end )) || fail 'The DHCP range must contain usable addresses inside HOTSPOT_SUBNET.'
(( customer_gateway < pool_start || customer_gateway > pool_end )) || fail 'The DHCP range must not include the customer gateway.'
addresses=$(ip -o -4 address show) || fail 'Cannot inspect existing IPv4 interface networks.'
while read -r index iface family cidr rest;do
  [[ $family == inet && ${iface%%@*} != "$CUSTOMER_IF" ]] || continue
  network_range "$cidr"
  (( customer_start > RANGE_END || RANGE_START > customer_end )) || fail "Customer network ${HOTSPOT_CIDR:-10.88.0.1/24} overlaps $iface ($cidr). Choose a separate customer subnet."
done <<< "$addresses"
printf '\nGitHub source: https://github.com/%s\nRevision: %s\nWAN: %s (existing addressing retained)\nCustomer: %s\nMode: %s\nManagement: %s\n' "$REPOSITORY" "$REF" "$WAN_IF" "$CUSTOMER_IF" "$HOTSPOT_MODE" "$MANAGEMENT_CIDR"
echo 'The installer configures customer DHCP, firewall/NAT, PostgreSQL, Node.js and VendoOS services.'
if (( CHECK ));then echo 'Preflight passed. No packages, files, routes or services were changed.';exit 0;fi
(( EUID == 0 )) || fail 'Run with sudo bash install-vendo.sh.'
if (( ! YES ));then
  [[ -t 0 ]] || fail 'Download this script first and run it interactively, or supply --yes with all settings.'
  read -r -p 'Install on this server now? [y/N]: ' answer
  [[ $answer == y || $answer == Y ]] || { echo 'Installation cancelled.';exit 0; }
fi
exec 9>/run/vendoos-deployment.lock
flock -n 9 || fail 'Another installation, deployment or restore is running.'
# Recheck after acquiring the deployment lock.
[[ ! -e /etc/debian-vendoos/vendo.env && ! -e /opt/debian-vendoos/server.js ]] || fail 'An installation now exists; stopping.'
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates git curl
WORK=$(mktemp -d /tmp/vendo-github.XXXXXXXX)
cleanup(){ local result=$?;trap - EXIT;[[ -z $WORK ]] || rm -rf -- "$WORK";exit "$result"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
git init -q "$WORK/source"
git -C "$WORK/source" remote add origin "https://github.com/$REPOSITORY.git"
git -C "$WORK/source" fetch --depth=1 origin "$REF"
git -C "$WORK/source" checkout --detach -q FETCH_HEAD
commit=$(git -C "$WORK/source" rev-parse --verify HEAD)
echo "Installing GitHub commit: $commit"
[[ -f $WORK/source/deploy/debian/install.sh && -f $WORK/source/package-lock.json ]] || fail 'The selected source has no VendoOS installer/lockfile.'
export CUSTOMER_IF WAN_IF MANAGEMENT_CIDR HOTSPOT_MODE
bash "$WORK/source/deploy/debian/install.sh"
install -d -m 0755 /opt/debian-vendoos
printf 'repository=%s\ncommit=%s\ninstalled_at=%s\n' "$REPOSITORY" "$commit" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /opt/debian-vendoos/INSTALL-SOURCE
chmod 0644 /opt/debian-vendoos/INSTALL-SOURCE
