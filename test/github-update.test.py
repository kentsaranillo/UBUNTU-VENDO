"""Sandbox-only updater rehearsal: no network, database or systemctl mutations."""
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import tarfile
import tempfile
import unittest
from unittest.mock import patch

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
        for unit in u.UNIT_FILES:
            (u.UNITS / unit).write_text('old unit')
        self.sha = 'a' * 40
        self.archive = self.root / 'fixture.tar.gz'
        self.make_archive()
        self.job = dict(id='b' * 32, commit=self.sha)
        self.pause = self.root / 'postgres-cutover.pause'
        def atomic(file, value):
            file.write_text(json.dumps(value))
        def download(url, target=None, **kwargs):
            if target:
                shutil.copyfile(self.archive, target)
            else:
                return json.dumps({'object': {'sha': self.sha}}).encode()
        def run(args, **kwargs):
            if args[:2] == ['npm', 'ci']:
                (Path(kwargs['cwd']) / 'node_modules').mkdir()
                (Path(kwargs['cwd']) / 'node_modules/new').write_text('new dependency')
            if args[0] == 'pg_dump':
                Path(args[-1].split('=', 1)[1]).write_text('database backup')
            if args[0] == 'rsync':
                source, target = Path(args[-2].rstrip('/')), Path(args[-1].rstrip('/'))
                if '--delete' in args and target.exists():
                    shutil.rmtree(target)
                shutil.copytree(source, target, dirs_exist_ok=True)
            return b''
        mocks = {'atomic': atomic, 'download': download, 'run': run, 'active_coins': lambda env: False,
                 'healthy': lambda port: None, 'configuration': lambda: ({'DATA_DIR': str(self.root), 'PORT': '3080'}, {}),
                 'subprocess.run': None}
        del mocks['subprocess.run']
        for name, value in mocks.items():
            p = patch.object(u, name, value)
            p.start(); self.addCleanup(p.stop)
        p = patch.object(u.subprocess, 'run', return_value=type('Result', (), {'returncode': 0})())
        p.start(); self.addCleanup(p.stop)
        p = patch.object(u.os, 'chown', return_value=None)
        p.start(); self.addCleanup(p.stop)

    def make_archive(self, extra=None):
        files = {name: 'new code' for name in ['server.js', 'system-updates.js', 'package-lock.json', 'deploy/debian/github-update.py']}
        files['package.json'] = '{"version":"0.5.9"}'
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
        self.assertEqual((u.APP / 'server.js').stat().st_mode & 0o777, 0o644)
        self.assertEqual(u.APP.stat().st_mode & 0o777, 0o755)
        self.assertEqual((u.APP / 'firmware/private.bin').read_text(), 'keep firmware')
        self.assertTrue((u.BACKUPS / self.status()['backup']).exists())
        self.assertFalse(self.pause.exists())
        self.assertFalse((u.STATE / 'recovery.json').exists())

    def test_failed_health_restores_source_dependencies_units_and_clears_guard(self):
        with patch.object(u, 'healthy', side_effect=[RuntimeError('unhealthy'), None]):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertEqual((u.APP / 'server.js').read_text(), 'old code')
        self.assertTrue((u.APP / 'node_modules/old').exists())
        self.assertEqual((u.UNITS / 'debian-vendoos.service').read_text(), 'old unit')
        self.assertFalse(self.pause.exists())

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
