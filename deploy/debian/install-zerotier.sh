#!/bin/bash
# Install from ZeroTier's signed vendor repository. Never execute downloaded code.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo 'Run as root' >&2; exit 1; }
if command -v zerotier-cli >/dev/null; then systemctl enable --now zerotier-one; exit 0; fi
if ! command -v gpg >/dev/null; then apt-get update; DEBIAN_FRONTEND=noninteractive apt-get install -y gnupg; fi
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
export GNUPGHOME="$stage/gnupg"
mkdir -m 700 "$GNUPGHOME"
curl -fsSL --max-time 40 https://install.zerotier.com/ -o "$stage/vendor-script"
python3 - "$stage" <<'PY'
from pathlib import Path
import sys
p=Path(sys.argv[1]);s=(p/'vendor-script').read_text()
key=s.split('cat >>/tmp/zt-gpg-key << END_OF_KEY\n',1)[1].split('\nEND_OF_KEY',1)[0]
(p/'key.asc').write_text('-----BEGIN PGP PUBLIC KEY BLOCK-----\n'+key+'\n-----END PGP PUBLIC KEY BLOCK-----\n')
PY
fingerprint=$(gpg --batch --show-keys --with-colons "$stage/key.asc" | awk -F: '$1=="fpr"{print $10;exit}')
[ "$fingerprint" = 74A5E9C458E1A431F1DA57A71657198823E52A61 ] || { echo 'Vendor signing key changed; update the installer after verification.' >&2; exit 1; }
gpg --batch --yes --dearmor --output "$stage/key.gpg" "$stage/key.asc"
install -m 644 "$stage/key.gpg" /usr/share/keyrings/zerotier-debian-package-key.gpg
. /etc/os-release
case "$ID" in ubuntu) suite=noble;; debian) suite=bookworm;; *) echo 'Automatic installation supports Ubuntu and Debian.' >&2; exit 1;; esac
printf 'deb [signed-by=/usr/share/keyrings/zerotier-debian-package-key.gpg] https://download.zerotier.com/debian/%s %s main\n' "$suite" "$suite" > "$stage/repo"
install -m 644 "$stage/repo" /etc/apt/sources.list.d/zerotier.list
# Keep new self-hosted installations on the supported 1.14 branch. Its
# published license changes to Apache-2.0 on 2026-01-01; 1.16 controllers
# require a separate commercial license. Existing installations are preserved.
install -d -m 755 /etc/apt/preferences.d
printf 'Package: zerotier-one\nPin: version 1.14.*\nPin-Priority: 1001\n' > /etc/apt/preferences.d/vendo-zerotier
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends 'zerotier-one=1.14.*'
systemctl enable --now zerotier-one
