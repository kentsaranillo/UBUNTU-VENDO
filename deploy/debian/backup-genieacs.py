#!/usr/bin/env python3
"""Protected, quiesced backup of the separate ACS engine; no automatic restore."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

PAUSE_UNITS = ('vendo-acs-https', 'vendo-acs-nbi', 'vendo-acs-cwmp')


def pause_units(installer, active):
    # Explicit order closes optional ingress before pausing its CWMP upstream.
    for unit in PAUSE_UNITS:
        if unit in active:
            installer.run(['systemctl', 'stop', unit])


def resume_units(installer, active):
    # Restore the engine before exposing the optional ingress again.
    failed = []
    for unit in reversed(PAUSE_UNITS):
        if unit in active:
            try:
                installer.run(['systemctl', 'start', unit])
            except Exception:
                failed.append(unit)
    if failed:
        raise RuntimeError('ACS units need manual recovery: ' + ', '.join(failed))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True, help='New absolute archive path in a root-only directory')
    parser.add_argument('--quiesce', action='store_true', help='Explicitly pause only ACS NBI/CWMP while dumping; Vendo stays running')
    args = parser.parse_args()
    if not args.quiesce:
        raise ValueError('--quiesce is required for a consistent standalone MongoDB dump')
    if os.geteuid() != 0:
        raise ValueError('Run as root')
    os.umask(0o077)
    spec = importlib.util.spec_from_file_location('acs_installer', Path(__file__).with_name('install-genieacs.py'))
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    lock = installer.installation_lock()
    output = Path(args.output)
    if not output.is_absolute() or output.exists() or output.is_symlink():
        raise ValueError('Choose a new absolute archive path')
    installer.protected(output.parent, directory=True)
    if not output.parent.is_dir() or stat.S_IMODE(output.parent.stat().st_mode) & 0o077:
        raise ValueError('Output directory must be root-only (0700)')
    if not installer.preflight():
        raise ValueError('A managed ACS installation is required')
    installer.node_db('verify')
    tools = installer.database_tools()
    c = json.loads(installer.CREDENTIALS.read_text())
    active = [u for u in PAUSE_UNITS if installer.run(['systemctl', 'is-active', u], ok=(0, 3, 4)) == 'active']
    published = False
    try:
        pause_units(installer, active)
        with tempfile.TemporaryDirectory(prefix='.vendo-acs-backup-', dir=output.parent) as tmp:
            tmp = Path(tmp)
            config = tmp / 'dump.yml'
            # mongodump config keeps credentials out of process arguments.
            uri = 'mongodb://' + c['mongo_admin']['username'] + '@127.0.0.1:27018/?authSource=admin'
            config.write_text('uri: ' + json.dumps(uri) + '\npassword: ' + json.dumps(c['mongo_admin']['password']) + '\n')
            config.chmod(0o600)
            dump = tmp / 'mongodb.archive.gz'
            installer.run([tools['mongodump'], '--config=' + str(config), '--archive=' + str(dump), '--gzip'], timeout=1800)
            if not dump.exists() or dump.stat().st_size == 0:
                raise ValueError('Database dump was empty')
            manifest = tmp / 'manifest.json'
            manifest.write_text(json.dumps({'schema': 1, 'created_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                                             'consistent': 'ACS NBI/CWMP paused', 'mongo_port': 27018,
                                             'genieacs_version': installer.VERSION}, indent=2))
            archive = tmp / 'backup.tar.gz'
            with tarfile.open(archive, 'w:gz') as tar:
                tar.add(dump, arcname='mongodb.archive.gz')
                tar.add(manifest, arcname='manifest.json')
                for path in (installer.ETC, installer.BASE / 'package.json', installer.BASE / 'package-lock.json'):
                    tar.add(path, arcname=str(path).lstrip('/'))
                for name in installer.UNITS:
                    path = Path('/etc/systemd/system') / (name + '.service')
                    tar.add(path, arcname=str(path).lstrip('/'))
                for path in (Path('/etc/vendo-acs-ingress'), Path('/opt/vendo-acs-ingress'), Path('/etc/systemd/system/vendo-acs-https.service'), Path('/etc/systemd/system/vendo-acs-https.service.d'), Path('/opt/vendo-acs-tools')):
                    if path.exists() or path.is_symlink():
                        installer.protected(path)
                        tar.add(path, arcname=str(path).lstrip('/'))
            # Link publishes atomically and refuses an output created concurrently.
            os.link(archive, output)
            output.chmod(0o600)
            published = True
    finally:
        resume_units(installer, active)
    if published:
        print('Protected ACS backup created: ' + str(output))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        # Never echo dump-tool stderr, URIs, passwords or raw exception details.
        print('ACS backup stopped (' + type(exc).__name__ + '). Check only the ACS service status; Vendo was not stopped.', file=sys.stderr)
        sys.exit(1)
