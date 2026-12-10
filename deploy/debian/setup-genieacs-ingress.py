#!/usr/bin/env python3
"""Create a separate private HTTPS CWMP ingress; never changes engine binds/network."""
import argparse
import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import secrets
import shutil
import stat
import sys

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('local_acs', HERE / 'install-genieacs.py')
acs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acs)
ETC = Path('/etc/vendo-acs-ingress')
BASE = Path('/opt/vendo-acs-ingress')
SERVICE = 'vendo-acs-https'


def unit_text():
    return '''[Unit]
Description=Vendo private HTTPS CWMP ingress
After=network-online.target vendo-acs-cwmp.service
Wants=network-online.target vendo-acs-cwmp.service

[Service]
Type=simple
User=vendo-acs-proxy
Group=vendo-acs-proxy
ExecStart=/usr/bin/node --max-old-space-size=64 /opt/vendo-acs-ingress/proxy.cjs
LoadCredential=server.key:/etc/vendo-acs-ingress/server.key
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
RestrictSUIDSGID=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
CapabilityBoundingSet=
MemoryMax=192M
TasksMax=48

[Install]
WantedBy=multi-user.target
'''


def validate_address(value):
    ip = ipaddress.ip_address(value)
    if ip.version != 4 or not ip.is_private or ip.is_loopback or ip.is_unspecified or ip.is_link_local or ip.is_multicast:
        raise acs.InstallError('Choose an assigned private IPv4 address')
    links = json.loads(acs.run(['ip', '-j', '-4', 'address', 'show']))
    if not any(a.get('local') == value for link in links for a in link.get('addr_info', [])):
        raise acs.InstallError('Selected address is not currently assigned to this server')
    return str(ip)


def preflight(address, port):
    for command in ('ip', 'openssl'):
        if not shutil.which(command):
            raise acs.InstallError('Required existing command: ' + command)
    if not 1024 <= port <= 65535 or port in (7547, 7557, 27018):
        raise acs.InstallError('Choose a distinct unprivileged ingress port')
    address = validate_address(address)
    if not acs.preflight():
        raise acs.InstallError('Install the managed private ACS engine first')
    acs.node_db('verify')
    for directory in (ETC, BASE):
        acs.protected(directory, directory=True)
    config = {'schema': 1, 'address': address, 'port': port}
    prior = ETC / 'config.json'
    if ETC.exists():
        if not prior.exists():
            raise acs.InstallError('Unrecognized ingress directory')
        acs.protected(prior)
        if json.loads(prior.read_text()) != config:
            raise acs.InstallError('Existing ingress settings differ; manual address/certificate migration required')
    elif BASE.exists():
        raise acs.InstallError('Unrecognized ingress code directory')
    value = acs.listening(port)
    if value:
        if not prior.exists() or acs.run(['systemctl', 'is-active', SERVICE], ok=(0, 3, 4)) != 'active':
            raise acs.InstallError('Ingress port is already occupied')
        if any(line.split()[3] != address + ':' + str(port) for line in value.splitlines()):
            raise acs.InstallError('Ingress port has another or nonprivate binding')
    return config


def certificate(address):
    # Generate only once; reruns preserve CPE trust and private keys.
    paths = [ETC / n for n in ('ca.key', 'ca.crt', 'server.key', 'server.crt')]
    for path in paths:
        acs.protected(path)
    present = [p.exists() for p in paths]
    if any(present) and not all(present):
        raise acs.InstallError('Partial certificate state requires manual review; no CA rotation attempted')
    if not any(present):
        acs.run(['openssl', 'req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-sha256', '-days', '3650',
                 '-keyout', str(paths[0]), '-out', str(paths[1]), '-subj', '/CN=Vendo Private CWMP CA',
                 '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'])
        csr = ETC / 'server.csr'
        acs.run(['openssl', 'req', '-new', '-newkey', 'rsa:3072', '-nodes', '-sha256', '-keyout', str(paths[2]),
                 '-out', str(csr), '-subj', '/CN=' + address])
        extensions = ETC / 'server.extensions'
        acs.write(extensions, 'subjectAltName=IP:' + address + '\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n')
        acs.run(['openssl', 'x509', '-req', '-in', str(csr), '-CA', str(paths[1]), '-CAkey', str(paths[0]),
                 '-set_serial', '0x' + secrets.token_hex(16), '-days', '365', '-sha256', '-extfile', str(extensions), '-out', str(paths[3])])
        csr.unlink()
    for path in (paths[0], paths[2]):
        path.chmod(0o600)
    for path in (paths[1], paths[3]):
        path.chmod(0o644)
    acs.run(['openssl', 'verify', '-CAfile', str(paths[1]), '-verify_ip', address, str(paths[3])])
    acs.run(['openssl', 'x509', '-in', str(paths[3]), '-checkend', '604800', '-noout'])
    if acs.run(['openssl', 'x509', '-in', str(paths[3]), '-pubkey', '-noout']) != acs.run(['openssl', 'pkey', '-in', str(paths[2]), '-pubout']):
        raise acs.InstallError('Ingress certificate and server key do not match')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--address', required=True, help='Assigned private CPE-facing IPv4, e.g. 172.16.20.11')
    parser.add_argument('--port', type=int, default=7548)
    parser.add_argument('--check', action='store_true', help='Read-only preflight; do not generate certificates or start services')
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise acs.InstallError('Run as root')
    os.umask(0o077)
    config = preflight(args.address, args.port)
    if args.check:
        print('Private CWMP HTTPS ingress preflight passed. No changes made.')
        return
    import pwd
    lock = acs.installation_lock()
    preflight(args.address, args.port)
    ETC.mkdir(mode=0o700, exist_ok=True)
    BASE.mkdir(mode=0o755, exist_ok=True)
    BASE.chmod(0o755)
    acs.managed_file(ETC / 'config.json', json.dumps(config, indent=2) + '\n', 0o644)
    certificate(args.address)
    ETC.chmod(0o711)
    try:
        account = pwd.getpwnam('vendo-acs-proxy')
        if account.pw_shell not in ('/usr/sbin/nologin', '/bin/false'):
            raise acs.InstallError('Unexpected existing ingress account')
    except KeyError:
        acs.run(['useradd', '--system', '--no-create-home', '--user-group', '--shell', '/usr/sbin/nologin', 'vendo-acs-proxy'])
    acs.managed_file(BASE / 'proxy.cjs', (HERE / 'genieacs-cwmp-proxy.cjs').read_text(), 0o644)
    acs.managed_file('/etc/systemd/system/' + SERVICE + '.service', unit_text(), 0o644)
    acs.run(['systemctl', 'daemon-reload'])
    acs.run(['systemctl', 'enable', '--now', SERVICE])
    # A verified TLS handshake trusts only this CA and checks the IP SAN.
    import ssl
    import urllib.request
    import urllib.error
    import time
    context = ssl.create_default_context(cafile=str(ETC / 'ca.crt'))
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context))
    url = 'https://' + args.address + ':' + str(args.port) + '/'
    for _ in range(20):
        try:
            request = urllib.request.Request(url, method='GET')
            try:
                with opener.open(request, timeout=2) as response:
                    code = response.status
            except urllib.error.HTTPError as error:
                code = error.code
            if code in (200, 204, 400, 401, 403, 404, 405):
                break
        except (OSError, ValueError):
            pass
        time.sleep(1)
    else:
        raise acs.InstallError('Ingress TLS/upstream health check failed')
    preflight(args.address, args.port)
    print('CWMP endpoint: ' + url)
    print('CPE trust CA certificate: /etc/vendo-acs-ingress/ca.crt')
    print('Reserve this DHCP address before enrolling CPEs. CA trust must be installed on supported CPEs.')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('CWMP ingress setup stopped: ' + (str(error) if isinstance(error, acs.InstallError) else type(error).__name__) + '. Engine binds and network settings were not changed.', file=sys.stderr)
        sys.exit(1)
