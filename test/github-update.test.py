"""Sandbox-only updater rehearsal: no network, database or systemctl mutations."""
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import tarfile
import tempfile
import sys
import types
import unittest
from unittest.mock import patch

for module in ('fcntl', 'grp', 'pwd'):
    try: __import__(module)
    except ImportError: sys.modules[module] = types.ModuleType(module)

spec = importlib.util.spec_from_file_location('updater', Path(__file__).resolve().parents[1] / 'deploy/debian/github-update.py')
u = importlib.util.module_from_spec(spec)
spec.loader.exec_module(u)


class UpdaterTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for key in ('APP', 'STATE', 'BACKUPS', 'UNITS'):
            p = patch.object(u, key, self.root / key)
            p.start()
            self.addCleanup(p.stop)
            getattr(u, key).mkdir()
        (u.STATE / 'status').mkdir()
        (u.APP / 'server.js').write_text('old code')
        (u.APP / 'firmware').mkdir()
        (u.APP / 'firmware/private.bin').write_text('keep firmware')
        (u.APP / 'node_modules').mkdir()
        (u.APP / 'node_modules/old').write_text('old dependency')
        (u.APP / 'data').mkdir()
        (u.APP / 'data/coins.db').write_text('preserve records')
        (u.APP / '.env').write_text('preserve environment')
        (u.APP / 'erp').mkdir()
        (u.APP / 'erp/app.js').write_text('old retired app')
        (u.APP / 'erp/local-note.txt').write_text('preserve local note')
        (u.APP / 'tools').mkdir()
        (u.APP / 'tools/isp-billing.js').write_text('old retired billing')
        for unit in u.SNAPSHOT_UNITS:
            (u.UNITS / unit).write_text('old unit')
        self.sha = 'a' * 40
        self.archive = self.root / 'fixture.tar.gz'
        self.make_archive()
        self.job = dict(id='b' * 32, commit=self.sha)
        self.pause = self.root / 'postgres-cutover.pause'
        self.verify_vendo = u.verify_vendo
        def atomic(file, value):
            file.write_text(json.dumps(value))
        def download(url, target=None, **kwargs):
            if target:
                shutil.copyfile(self.archive, target)
            else:
                return json.dumps({'object': {'sha': self.sha}}).encode()
        self.commands = []
        def run(args, **kwargs):
            self.commands.append(args)
            if args[:2] == ['npm', 'ci']:
                (Path(kwargs['cwd']) / 'node_modules').mkdir()
                (Path(kwargs['cwd']) / 'node_modules/new').write_text('new dependency')
            if args[0] == 'pg_dump':
                Path(args[-1].split('=', 1)[1]).write_text('database backup')
            if args[0] == 'rsync':
                source, target = Path(args[-2].rstrip('/')), Path(args[-1].rstrip('/'))
                excluded = {arg.split('=', 1)[1] for arg in args if arg.startswith('--exclude=')}
                if '--delete' in args and target.exists():
                    for child in target.iterdir():
                        if child.name in excluded: continue
                        if child.is_dir(): shutil.rmtree(child)
                        else: child.unlink()
                target.mkdir(parents=True, exist_ok=True)
                for child in source.iterdir():
                    if child.name in excluded: continue
                    if child.is_dir(): shutil.copytree(child, target / child.name, dirs_exist_ok=True)
                    else: shutil.copy2(child, target / child.name)
                # rsync -a also copies the source directory's permissions.
                shutil.copystat(source, target)
            return b''
        mocks = {'atomic': atomic, 'download': download, 'run': run, 'active_coins': lambda env: False,
                 'healthy': lambda port: None, 'verify_vendo': lambda port: None,
                 'radius_state': lambda: {name: {'enabled': True, 'active': True} for name in u.RETIRED_RADIUS_UNITS},
                 'configuration': lambda: ({'DATA_DIR': str(self.root), 'PORT': '3080'}, {}),
                 'subprocess.run': None}
        del mocks['subprocess.run']
        for name, value in mocks.items():
            p = patch.object(u, name, value)
            p.start(); self.addCleanup(p.stop)
        p = patch.object(u.subprocess, 'run', return_value=type('Result', (), {'returncode': 0})())
        p.start(); self.addCleanup(p.stop)
        p = patch.object(u.os, 'chown', return_value=None, create=True)
        p.start(); self.addCleanup(p.stop)
        p = patch.object(u.grp, 'getgrnam', return_value=types.SimpleNamespace(gr_gid=0), create=True)
        p.start(); self.addCleanup(p.stop)

    def make_archive(self, extra=None):
        files = {name: 'new code' for name in ['server.js', 'system-updates.js', 'package-lock.json', 'deploy/debian/github-update.py']}
        files['package.json'] = '{"version":"0.5.9"}'
        files.update({name: 'new core asset' for name in u.CORE_FILES})
        files['deploy/debian/retired-isp-files.json'] = json.dumps(['erp/app.js', 'tools/isp-billing.js'])
        files['firmware/private.bin'] = 'must not overwrite'
        files.update({'deploy/debian/' + unit: 'new unit' for unit in u.UNIT_FILES})
        if extra:
            files.update(extra)
        with tarfile.open(self.archive, 'w:gz') as archive:
            for name, body in files.items():
                member = tarfile.TarInfo('UBUNTU-VENDO-' + self.sha + '/' + name)
                member.size = len(body)
                archive.addfile(member, io.BytesIO(body.encode()))

    def status(self):
        return json.loads((u.STATE / 'status/latest.json').read_text())

    def test_success_preserves_firmware_and_saves_database(self):
        previous = os.umask(0o027)
        try:
            u.perform(self.job)
        finally:
            os.umask(previous)
        self.assertEqual(self.status()['phase'], 'complete')
        self.assertEqual((u.APP / 'server.js').read_text(), 'new code')
        if os.name != 'nt':
            self.assertEqual((u.APP / 'server.js').stat().st_mode & 0o777, 0o644)
            self.assertEqual(u.APP.stat().st_mode & 0o777, 0o755)
        self.assertEqual((u.APP / 'firmware/private.bin').read_text(), 'keep firmware')
        self.assertTrue((u.BACKUPS / self.status()['backup']).exists())
        self.assertFalse(self.pause.exists())
        self.assertFalse((u.STATE / 'recovery.json').exists())
        self.assertFalse((u.APP / 'erp/app.js').exists())
        self.assertFalse((u.APP / 'tools/isp-billing.js').exists())
        self.assertEqual((u.APP / 'erp/local-note.txt').read_text(), 'preserve local note')
        self.assertEqual((u.APP / 'data/coins.db').read_text(), 'preserve records')
        self.assertEqual((u.APP / '.env').read_text(), 'preserve environment')
        archived = u.BACKUPS / ('github-' + self.job['id'])
        self.assertEqual((archived / 'source/erp/app.js').read_text(), 'old retired app')
        self.assertEqual(len(json.loads((archived / 'retired-files.json').read_text())['files']), 2)
        for unit in u.RETIRED_RADIUS_UNITS:
            self.assertIn(['systemctl', 'disable', '--now', unit], self.commands)

    def test_failed_health_restores_source_dependencies_units_and_clears_guard(self):
        with patch.object(u, 'healthy', side_effect=[RuntimeError('unhealthy'), None]):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertEqual((u.APP / 'server.js').read_text(), 'old code')
        self.assertTrue((u.APP / 'node_modules/old').exists())
        self.assertEqual((u.UNITS / 'debian-vendoos.service').read_text(), 'old unit')
        self.assertFalse(self.pause.exists())
        self.assertEqual((u.APP / 'erp/app.js').read_text(), 'old retired app')
        self.assertEqual((u.APP / 'tools/isp-billing.js').read_text(), 'old retired billing')
        self.assertEqual((u.APP / 'data/coins.db').read_text(), 'preserve records')
        for unit in u.RETIRED_RADIUS_UNITS:
            self.assertIn(['systemctl', 'enable', unit], self.commands)
            self.assertIn(['systemctl', 'start', unit], self.commands)

    def test_coin_guard_does_not_stop_or_install(self):
        with patch.object(u, 'active_coins', return_value=True):
            u.perform(self.job)
        self.assertIn('Coin insertion', self.status()['message'])
        self.assertEqual((u.APP / 'server.js').read_text(), 'old code')
        self.assertFalse((u.STATE / 'recovery.json').exists())

    def test_download_failure_does_not_pause(self):
        with patch.object(u, 'download', side_effect=OSError('offline')):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertFalse(self.pause.exists())

    def test_radius_dependency_fails_before_any_install_or_service_stop(self):
        with patch.object(u, 'radius_dependencies', side_effect=ValueError('Active RADIUS dependency')):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertIn('RADIUS', self.status()['message'])
        self.assertFalse(any(args[0] in ('rsync', 'pg_dump') or args[:2] == ['systemctl', 'stop'] for args in self.commands))
        self.assertEqual((u.APP / 'erp/app.js').read_text(), 'old retired app')
        self.assertFalse(self.pause.exists())

    def test_core_assets_and_retired_statuses_are_verified_without_network(self):
        for name in u.CORE_FILES:
            file = u.APP / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text('fixture ' + name)
        routes = {'/admin': ('public/admin.html', 'text/html'),
                  '/assets/admin.js': ('public/admin.js', 'text/javascript'),
                  '/assets/portal.css': ('public/portal.css', 'text/css'),
                  '/assets/app.js': ('public/app.js', 'text/javascript')}
        class Response:
            status = 200
            def __init__(self, url, mime, body):
                self.url, self.body = url, body
                self.headers = types.SimpleNamespace(get_content_type=lambda: mime)
            def geturl(self): return self.url
            def read(self, size): return self.body[:size]
            def __enter__(self): return self
            def __exit__(self, *args): pass
        seen = []
        def open_fixture(url, **kwargs):
            seen.append(url)
            route = u.urlparse(url).path
            if route in routes:
                filename, mime = routes[route]
                return Response(url, mime, (u.APP / filename).read_bytes())
            if route == '/': return Response(url, 'text/html', b'<main id="coinModal"></main>')
            raise u.urllib.error.HTTPError(url, 410, 'Gone', None, None)
        opener = types.SimpleNamespace(open=open_fixture)
        with patch.object(u.urllib.request, 'build_opener', return_value=opener):
            self.verify_vendo(3080)
        self.assertIn('http://127.0.0.1:3080/api/admin/isp/snapshot', seen)
        self.assertIn('http://127.0.0.1:3080/assets/admin.js', seen)

    def test_traversal_and_links_rejected(self):
        self.make_archive({'../../escape': 'bad'})
        with self.assertRaisesRegex(ValueError, 'Unsafe'):
            u.extract(self.archive, self.root / 'extract', self.sha)
        with tarfile.open(self.archive, 'w:gz') as archive:
            member = tarfile.TarInfo('UBUNTU-VENDO-' + self.sha + '/server.js')
            member.type = tarfile.SYMTYPE
            member.linkname = '/etc/passwd'
            archive.addfile(member)
        with self.assertRaisesRegex(ValueError, 'links'):
            u.extract(self.archive, self.root / 'extract2', self.sha)

    def test_interrupted_install_can_recover_from_durable_journal(self):
        # Simulate power loss during source installation, then recover using persisted intent.
        original = u.run
        def interrupted(args, **kwargs):
            if args[0] == 'rsync':
                (u.APP / 'server.js').write_text('partial install')
                raise KeyboardInterrupt()
            return original(args, **kwargs)
        with patch.object(u, 'run', side_effect=interrupted):
            with self.assertRaises(KeyboardInterrupt):
                u.perform(self.job)
        self.assertTrue(self.pause.exists())
        job = json.loads((u.STATE / 'recovery.json').read_text())
        u.rollback(job)
        self.assertEqual((u.APP / 'server.js').read_text(), 'old code')
        self.assertFalse(self.pause.exists())
        self.assertEqual(self.status()['phase'], 'failed')


if __name__ == '__main__':
    unittest.main()
