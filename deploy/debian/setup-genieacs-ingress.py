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
import tempfile
import time

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('local_acs', HERE / 'install-genieacs.py')
acs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acs)
ETC = Path('/etc/vendo-acs-ingress')
BASE = Path('/opt/vendo-acs-ingress')
SERVICE = 'vendo-acs-https'
DROPIN = Path('/etc/systemd/system/vendo-acs-https.service.d/management.conf')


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


def preflight(address, port, migration=False, allow_pending=False, managed=False):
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
    if (ETC / 'migration-pending.json').exists() and not allow_pending:
        raise acs.InstallError('An interrupted migration requires operator recovery from its protected backup')
    if ETC.exists():
        if not prior.exists():
            raise acs.InstallError('Unrecognized ingress directory')
        acs.protected(prior)
        current = json.loads(prior.read_text())
        if migration:
            if managed:
                old_ip = ipaddress.ip_address(current.get('address'))
                if current.get('schema') != 1 or old_ip.version != 4 or not old_ip.is_private or old_ip.is_loopback or old_ip.is_unspecified or old_ip.is_link_local or not isinstance(current.get('port'), int):
                    raise acs.InstallError('Invalid managed ingress state')
            else:
                if current.get('schema') != 1 or current.get('port') != port or current.get('address') == address:
                    raise acs.InstallError('Migration changes only the address of an existing ingress; use an ordinary rerun for unchanged settings')
                validate_address(current.get('address'))  # Keep rollback possible before stopping anything.
        elif current != config:
            raise acs.InstallError('Existing ingress settings differ; manual address/certificate migration required')
    elif BASE.exists():
        raise acs.InstallError('Unrecognized ingress code directory')
    value = acs.listening(port)
    if value:
        if migration and managed and prior.exists() and current['port'] != port:
            raise acs.InstallError('Requested ACS HTTPS port is already occupied')
        if not prior.exists() or acs.run(['systemctl', 'is-active', SERVICE], ok=(0, 3, 4)) != 'active':
            raise acs.InstallError('Ingress port is already occupied')
        expected_address = current['address'] if migration else address
        if any(line.split()[3] != expected_address + ':' + str(port) for line in value.splitlines()):
            raise acs.InstallError('Ingress port has another or nonprivate binding')
    if migration and not prior.exists():
        raise acs.InstallError('Migration requires an existing configured ingress')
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
    verify_certificate(address, paths[3])


def verify_certificate(address, cert):
    acs.run(['openssl', 'verify', '-CAfile', str(ETC / 'ca.crt'), '-verify_ip', address, str(cert)])
    acs.run(['openssl', 'x509', '-in', str(cert), '-checkend', '604800', '-noout'])
    if acs.run(['openssl', 'x509', '-in', str(cert), '-pubkey', '-noout']) != acs.run(['openssl', 'pkey', '-in', str(ETC / 'server.key'), '-pubout']):
        raise acs.InstallError('Ingress certificate and server key do not match')


def no_existing_cpes():
    import urllib.request
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open('http://127.0.0.1:7557/devices/?projection=_id&limit=1', timeout=5) as response:
        devices = json.loads(response.read(1048576))
    if not isinstance(devices, list) or devices:
        raise acs.InstallError('Address migration requires zero existing CPE registrations')


def health(address, port):
    import ssl
    import urllib.request
    import urllib.error
    context = ssl.create_default_context(cafile=str(ETC / 'ca.crt'))
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context))
    url = 'https://' + address + ':' + str(port) + '/'
    for _ in range(20):
        try:
            try:
                with opener.open(urllib.request.Request(url, method='GET'), timeout=2) as response:
                    code = response.status
            except urllib.error.HTTPError as error:
                code = error.code
            if code in (200, 204, 400, 401, 403, 404, 405):
                return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise acs.InstallError('Ingress TLS/upstream health check failed')


def atomic_bytes(path, value, mode=0o600):
    """Preserve exact original bytes in backups/rollback, including line endings."""
    acs.protected(path)
    fd, temporary = tempfile.mkstemp(prefix='.ingress-', dir=path.parent)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(value)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def migrate_address(config, managed=False, rollback=False):
    """Explicit, zero-CPE migration. Only the HTTPS proxy may be stopped."""
    preflight(config['address'], config['port'], migration=True, managed=managed)
    old = json.loads((ETC / 'config.json').read_text())
    moving = old != config
    if (moving or not managed) and not (managed and rollback):
        no_existing_cpes()
    for name in ('ca.key', 'ca.crt', 'server.key', 'server.crt', 'config.json'):
        acs.protected(ETC / name)
        if not (ETC / name).is_file():
            raise acs.InstallError('Migration requires complete existing certificate state')
        if name.endswith('.key') and (ETC / name).stat().st_mode & 0o077:
            raise acs.InstallError('Existing ingress private keys must be root-only')
    if not managed:
        verify_certificate(old['address'], ETC / 'server.crt')
    directory = ETC / 'migrations'
    acs.protected(directory, directory=True)
    directory.mkdir(mode=0o700, exist_ok=True)
    if stat.S_IMODE(directory.stat().st_mode) != 0o700:
        raise acs.InstallError('Migration backups must be root-only')
    was_active = acs.run(['systemctl', 'is-active', SERVICE], ok=(0, 3, 4)) == 'active'
    acs.protected(DROPIN.parent, directory=True)
    if DROPIN.parent.exists() and DROPIN.parent.stat().st_mode & 0o022:
        raise acs.InstallError('Ingress unit drop-in directory is writable by another user')
    dropin_directory_present = DROPIN.parent.exists()
    with tempfile.TemporaryDirectory(prefix='.prepare-', dir=directory) as tmp:
        stage = Path(tmp)
        previous = {}
        originals = {name: ETC / name for name in ('config.json', 'server.crt', 'server.extensions')}
        originals['management-dropin.conf'] = DROPIN
        for name, path in originals.items():
            acs.protected(path)
            previous[name] = {'path': str(path), 'present': path.exists(), 'mode': stat.S_IMODE(path.stat().st_mode) if path.exists() else None}
            if path.exists():
                atomic_bytes(stage / ('old-' + name), path.read_bytes())
        extensions = 'subjectAltName=IP:' + config['address'] + ',IP:' + old['address'] + '\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n'
        acs.write(stage / 'new.extensions', extensions)
        acs.run(['openssl', 'req', '-new', '-key', str(ETC / 'server.key'), '-sha256', '-out', str(stage / 'server.csr'), '-subj', '/CN=' + config['address']])
        acs.run(['openssl', 'x509', '-req', '-in', str(stage / 'server.csr'), '-CA', str(ETC / 'ca.crt'), '-CAkey', str(ETC / 'ca.key'), '-set_serial', '0x' + secrets.token_hex(16), '-days', '365', '-sha256', '-extfile', str(stage / 'new.extensions'), '-out', str(stage / 'new-server.crt')])
        verify_certificate(config['address'], stage / 'new-server.crt')
        verify_certificate(old['address'], stage / 'new-server.crt')
        manifest = {'schema': 1, 'state': 'prepared', 'old': old, 'new': config, 'was_active': was_active, 'files': previous, 'dropin_directory_present': dropin_directory_present, 'managed': managed}
        acs.write(stage / 'manifest.json', json.dumps(manifest, indent=2) + '\n')
        backup = directory / (time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()) + '-' + secrets.token_hex(4))
        os.replace(stage, backup)  # Atomically publish the complete protected backup.
        # TemporaryDirectory cleanup is harmless after the prepared directory moves.
    pending = ETC / 'migration-pending.json'
    acs.write(pending, json.dumps({'schema': 1, 'backup': str(backup)}) + '\n')
    try:
        acs.run(['systemctl', 'stop', SERVICE])
        if (moving or not managed) and not (managed and rollback):
            no_existing_cpes()  # Recheck after closing external ingress.
        atomic_bytes(ETC / 'server.crt', (backup / 'new-server.crt').read_bytes(), previous['server.crt']['mode'])
        acs.write(ETC / 'server.extensions', extensions, previous['server.extensions']['mode'] if previous['server.extensions']['present'] else 0o600)
        acs.write(ETC / 'config.json', json.dumps(config, indent=2) + '\n', previous['config.json']['mode'])
        if not managed:
            if not DROPIN.parent.exists():
                DROPIN.parent.mkdir(mode=0o755)
                DROPIN.parent.chmod(0o755)
            old_dropin = (backup / 'old-management-dropin.conf').read_text() if previous['management-dropin.conf']['present'] else ''
            acs.write(DROPIN, old_dropin.rstrip() + '\n[Unit]\nAfter=vendo-vlan-sync.service\nWants=vendo-vlan-sync.service\n', previous['management-dropin.conf']['mode'] if previous['management-dropin.conf']['present'] else 0o644)
        acs.run(['systemctl', 'daemon-reload'])
        acs.run(['systemctl', 'start', SERVICE])
        health(config['address'], config['port'])
        preflight(config['address'], config['port'], allow_pending=True)
        if not was_active:
            acs.run(['systemctl', 'stop', SERVICE])
        manifest['state'] = 'applied'
        acs.write(backup / 'manifest.json', json.dumps(manifest, indent=2) + '\n')
        pending.unlink()
    except BaseException:
        try:
            acs.run(['systemctl', 'stop', SERVICE])
            for name, saved in previous.items():
                path = Path(saved['path'])
                if saved['present']:
                    atomic_bytes(path, (backup / ('old-' + name)).read_bytes(), saved['mode'])
                elif path.exists():
                    path.unlink()
            if not dropin_directory_present and DROPIN.parent.exists():
                DROPIN.parent.rmdir()
            acs.run(['systemctl', 'daemon-reload'])
            if was_active:
                acs.run(['systemctl', 'start', SERVICE])
                if not managed:
                    health(old['address'], old['port'])
            manifest['state'] = 'rolled_back'
            acs.write(backup / 'manifest.json', json.dumps(manifest, indent=2) + '\n')
            pending.unlink()
        except BaseException:
            raise acs.InstallError('Migration failed and rollback needs manual recovery from ' + str(backup)) from None
        raise acs.InstallError('Migration failed; previous endpoint and proxy state restored. Protected backup: ' + str(backup)) from None
    return backup


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--address', required=True, help='Assigned private CPE-facing IPv4, e.g. 10.69.0.1')
    parser.add_argument('--port', type=int, default=7548)
    parser.add_argument('--check', action='store_true', help='Read-only preflight; do not generate certificates or start services')
    parser.add_argument('--migrate-address', action='store_true', help='Explicit zero-CPE address migration preserving CA/server key with rollback')
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise acs.InstallError('Run as root')
    os.umask(0o077)
    config = preflight(args.address, args.port, migration=args.migrate_address)
    if args.migrate_address:
        no_existing_cpes()
    if args.check:
        print('Private CWMP HTTPS ingress preflight passed. No changes made.')
        return
    import pwd
    lock = acs.installation_lock()
    if args.migrate_address:
        backup = migrate_address(config)
        print('CWMP endpoint: https://' + args.address + ':' + str(args.port) + '/')
        print('CPE trust CA unchanged: /etc/vendo-acs-ingress/ca.crt')
        print('Protected migration backup: ' + str(backup))
        return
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
    url = 'https://' + args.address + ':' + str(args.port) + '/'
    health(args.address, args.port)
    preflight(args.address, args.port)
    print('CWMP endpoint: ' + url)
    print('CPE trust CA certificate: /etc/vendo-acs-ingress/ca.crt')
    print('Use a stable management address. CA trust must be installed on supported CPEs.')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('CWMP ingress setup stopped: ' + (str(error) if isinstance(error, acs.InstallError) else type(error).__name__) + '. Engine binds and network settings were not changed.', file=sys.stderr)
        sys.exit(1)
