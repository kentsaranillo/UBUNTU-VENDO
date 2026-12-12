#!/usr/bin/env python3
"""Reconcile private firmware delivery on an already installed local ACS.

Reads only {address, port} from stdin. This does not install services, change
listeners, fetch vendor images, or enqueue any device operation.
"""
import importlib.util
import json
import os
from pathlib import Path
import secrets
import ssl
import stat
import sys
import time
import urllib.error
import urllib.request

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('firmware_ingress', HERE / 'setup-genieacs-ingress.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
SOURCE = HERE / 'genieacs-cwmp-proxy.cjs'
PROXY = m.BASE / 'proxy.cjs'
DROPIN = Path('/etc/systemd/system/vendo-acs-cwmp.service.d/30-vendo-firmware.conf')
BACKUPS = m.acs.ETC / 'firmware-migrations'
PENDING = BACKUPS / 'pending.json'
STATUS = Path('/run/debian-vendoos/acs-firmware-status.json')
CWMP = 'vendo-acs-cwmp'
HEADER = '# Managed by VendoOS private firmware delivery v1\n'


def regular(path, maximum=1048576):
    m.acs.protected(path)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_size > maximum:
        raise m.acs.InstallError('Unsafe firmware delivery state')
    return info


def mkdir(path):
    m.acs.protected(path, directory=True)
    path.mkdir(mode=0o700, parents=False, exist_ok=True)
    if not path.is_dir() or path.stat().st_mode & 0o022:
        raise m.acs.InstallError('Unsafe firmware delivery directory')


def status(state, prefix=None):
    m.acs.protected(STATUS.parent, directory=True)
    if not STATUS.parent.is_dir():
        raise m.acs.InstallError('The protected application runtime directory is missing')
    value = {'state': state, 'sampled_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}
    if prefix:
        value['prefix'] = prefix
    # The application user must read this non-secret status despite root UMask.
    m.acs.write(STATUS, json.dumps(value) + '\n', 0o644)


def environment(prefix):
    pid = m.acs.run(['systemctl', 'show', CWMP, '--property=MainPID', '--value'], timeout=10)
    if not pid.isdecimal() or int(pid) < 2:
        raise m.acs.InstallError('CWMP is not running')
    data = (Path('/proc') / pid / 'environ').read_bytes()
    # Do not log the rest of the process environment: it includes DB credentials.
    values = [entry for entry in data.split(b'\0') if entry.startswith(b'GENIEACS_FS_URL_PREFIX=')]
    if values != [('GENIEACS_FS_URL_PREFIX=' + prefix).encode()]:
        raise m.acs.InstallError('CWMP firmware prefix is not active')


def health(address, port):
    context = ssl.create_default_context(cafile=str(m.ETC / 'ca.crt'))
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context), NoRedirect())
    # A deliberately nonexistent capability must reach only the protected route.
    target = 'https://' + address + ':' + str(port) + '/firmware/00000000-0000-0000-0000-000000000000-' + '0' * 64 + '.bin'
    for attempt in range(4):
        try:
            try:
                response = opener.open(urllib.request.Request(target, method='HEAD'), timeout=2)
            except urllib.error.HTTPError as error:
                response = error
            with response:
                if response.code == 404 and response.headers.get('X-Vendo-Firmware-Delivery') == '1':
                    return
        except (OSError, ValueError):
            pass
        if attempt < 3:
            time.sleep(0.5)
    raise m.acs.InstallError('Private firmware HTTPS health check failed')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def snapshot():
    mkdir(BACKUPS)
    backup = BACKUPS / (time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()) + '-' + secrets.token_hex(8))
    mkdir(backup)
    files = {}
    for name, target in (('proxy.cjs', PROXY), ('dropin.conf', DROPIN)):
        present = target.exists()
        if present:
            info = regular(target)
            m.atomic_bytes(backup / ('old-' + name), target.read_bytes(), 0o600)
        files[name] = {'present': present, 'mode': stat.S_IMODE(info.st_mode) if present else None}
    state = {'schema': 1, 'files': files, 'state': 'pending'}
    m.acs.write(backup / 'manifest.json', json.dumps(state) + '\n')
    m.acs.write(PENDING, json.dumps({'backup': backup.name}) + '\n')
    return backup


def restore(backup):
    if backup.parent != BACKUPS or not backup.name or backup.name.startswith('.'):
        raise m.acs.InstallError('Invalid firmware recovery directory')
    m.acs.protected(backup, directory=True)
    regular(backup / 'manifest.json', 8192)
    saved = json.loads((backup / 'manifest.json').read_text())
    if saved.get('schema') != 1 or set(saved.get('files', {})) != {'proxy.cjs', 'dropin.conf'}:
        raise m.acs.InstallError('Invalid firmware recovery manifest')
    for name, target in (('proxy.cjs', PROXY), ('dropin.conf', DROPIN)):
        old = saved['files'][name]
        if set(old) != {'present', 'mode'} or type(old['present']) is not bool:
            raise m.acs.InstallError('Invalid firmware recovery file')
        if old['present']:
            if old['mode'] not in (0o600, 0o644):
                raise m.acs.InstallError('Invalid firmware recovery mode')
            regular(backup / ('old-' + name))
    for name, target in (('proxy.cjs', PROXY), ('dropin.conf', DROPIN)):
        old = saved['files'][name]
        if old['present']:
            m.atomic_bytes(target, (backup / ('old-' + name)).read_bytes(), old['mode'])
        elif target.exists():
            m.acs.protected(target)
            target.unlink()
    m.acs.run(['systemctl', 'daemon-reload'], timeout=15)
    m.acs.run(['systemctl', 'restart', CWMP], timeout=25)
    m.acs.run(['systemctl', 'restart', m.SERVICE], timeout=25)
    saved['state'] = 'rolled_back'
    m.acs.write(backup / 'manifest.json', json.dumps(saved) + '\n')
    PENDING.unlink()


def recover():
    if not PENDING.exists():
        return
    regular(PENDING, 4096)
    record = json.loads(PENDING.read_text())
    if set(record) != {'backup'} or not isinstance(record['backup'], str) or '/' in record['backup'] or '\\' in record['backup']:
        raise m.acs.InstallError('Invalid firmware recovery request')
    restore(BACKUPS / record['backup'])


def sync(config):
    if not isinstance(config, dict) or set(config) != {'address', 'port'} or type(config['port']) is not int or not isinstance(config['address'], str):
        raise m.acs.InstallError('Invalid firmware delivery request')
    if not 1024 <= config['port'] <= 65535 or config['port'] in (7547, 7557, 27018):
        raise m.acs.InstallError('Invalid private HTTPS port')
    address = m.validate_address(config['address'])
    regular(m.ETC / 'config.json', 4096)
    actual = json.loads((m.ETC / 'config.json').read_text())
    if actual != {'schema': 1, 'address': address, 'port': config['port']}:
        raise m.acs.InstallError('Reconcile the private ACS endpoint first')
    regular(m.acs.MARKER, 65536)
    m.verify_certificate(address, m.ETC / 'server.crt')
    regular(SOURCE)
    regular(PROXY)
    mkdir(DROPIN.parent)
    mkdir(BACKUPS)
    status('applying')
    recover()
    prefix = 'https://' + address + ':' + str(config['port']) + '/firmware/'
    text = HEADER + '[Service]\nEnvironment="GENIEACS_FS_URL_PREFIX=' + prefix + '"\n'
    if DROPIN.exists():
        regular(DROPIN, 4096)
        old = DROPIN.read_text()
        if not old.startswith(HEADER) or len(old.splitlines()) != 3:
            raise m.acs.InstallError('Review the existing firmware service override')
    m.acs.run(['node', '--check', str(SOURCE)], timeout=10)
    proxy_changed = PROXY.read_bytes() != SOURCE.read_bytes()
    cwmp_changed = not DROPIN.exists() or DROPIN.read_text() != text
    backup = snapshot() if proxy_changed or cwmp_changed else None
    try:
        if proxy_changed:
            m.atomic_bytes(PROXY, SOURCE.read_bytes(), 0o644)
        if cwmp_changed:
            m.acs.write(DROPIN, text)
            m.acs.run(['systemctl', 'daemon-reload'], timeout=15)
            m.acs.run(['systemctl', 'restart', CWMP], timeout=25)
        if proxy_changed:
            m.acs.run(['systemctl', 'restart', m.SERVICE], timeout=25)
        environment(prefix)
        m.health(address, config['port'])
        health(address, config['port'])
        if backup:
            manifest = json.loads((backup / 'manifest.json').read_text())
            manifest['state'] = 'applied'
            m.acs.write(backup / 'manifest.json', json.dumps(manifest) + '\n')
            PENDING.unlink()
        status('ready', prefix)
        return {'ok': True, 'state': 'ready', 'changed': bool(backup), 'prefix': prefix}
    except Exception:
        if backup:
            restore(backup)
        status('unavailable')
        raise


def main():
    if os.geteuid() != 0:
        raise m.acs.InstallError('Root required')
    os.umask(0o077)
    raw = sys.stdin.buffer.read(4097)
    if len(raw) > 4096:
        raise m.acs.InstallError('Request too large')
    try:
        lock = m.acs.installation_lock()
    except BlockingIOError:
        print(json.dumps({'state': 'deferred'}))
        return
    with lock:
        print(json.dumps(sync(json.loads(raw))))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        try:
            status('unavailable')
        except Exception:
            pass
        print(json.dumps({'state': 'failed', 'error': 'Private firmware delivery could not be reconciled. Review protected ACS service settings.'}))
        sys.exit(1)
