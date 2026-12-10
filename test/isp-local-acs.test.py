"""Installer contract checks, no packages/services/root or external writes."""
import importlib.util
import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('installer', Path(__file__).parents[1] / 'deploy/debian/install-genieacs.py')
acs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acs)


class LocalAcs(unittest.TestCase):
    def test_credentials_separate_strong_and_environment_least_privilege(self):
        c = acs.credentials()
        values = [c[k]['password'] for k in ('mongo_admin', 'mongo_service', 'cwmp')]
        self.assertEqual(len(set(values)), 3)
        self.assertTrue(all(len(v) == 64 for v in values))
        env = acs.environment(c)
        self.assertIn(c['mongo_service']['password'], env)
        self.assertNotIn(c['mongo_admin']['password'], env)
        self.assertNotIn(c['cwmp']['password'], env)
        self.assertIn('GENIEACS_CWMP_INTERFACE=127.0.0.1', env)
        self.assertIn('GENIEACS_NBI_INTERFACE=127.0.0.1', env)
        self.assertIn('CWMP_WORKER_PROCESSES=1', env)
        self.assertIn('NBI_WORKER_PROCESSES=1', env)

    def test_private_mongo_resource_limits_and_separate_identity(self):
        self.assertIn('bindIp: 127.0.0.1', acs.mongo_config())
        self.assertIn('port: 27018', acs.mongo_config())
        self.assertIn('authorization: enabled', acs.mongo_config())
        self.assertIn('cacheSizeGB: 0.5', acs.mongo_config())
        mongo = acs.unit_text('mongodb')
        self.assertIn('User=vendo-acs-db', mongo)
        self.assertIn('MemoryMax=1G', mongo)
        self.assertIn('ReadWritePaths=/var/lib/vendo-acs/mongodb', mongo)
        self.assertIn('RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK', mongo)
        for kind in ('nbi', 'cwmp'):
            unit = acs.unit_text(kind)
            self.assertIn('User=vendo-acs\n', unit)
            self.assertIn('Requires=vendo-acs-mongodb.service', unit)
            self.assertIn('EnvironmentFile=/etc/vendo-acs/engine.env', unit)
            self.assertNotIn('password', unit.lower())
            self.assertNotIn('AF_NETLINK', unit)

    def test_database_secrets_never_in_child_argv(self):
        seen = []
        def fake_run(args, **kwargs):
            seen.append((args, kwargs))
            return ''
        with patch.object(acs, 'run', fake_run):
            acs.node_db('bootstrap')
        args, kwargs = seen[0]
        self.assertEqual(args, ['node', '-'])
        code = kwargs['data']
        self.assertIn("readFileSync('/etc/vendo-acs/credentials.json'", code)
        self.assertIn("role:'readWrite',db:'genieacs'", code)
        self.assertIn("_id:'cwmp.auth'", code)
        self.assertIn('Unauthenticated database read accepted', code)
        self.assertNotIn('console.', code)

    def test_failure_never_echoes_tool_stderr(self):
        failed = subprocess.CompletedProcess(['mongodump'], 1, '', 'SECRET-MONGO-URI')
        with patch.object(acs.subprocess, 'run', return_value=failed):
            with self.assertRaises(acs.InstallError) as error:
                acs.run(['mongodump'])
        self.assertNotIn('SECRET', str(error.exception))

    def test_existing_settings_are_not_overwritten(self):
        path = unittest.mock.Mock()
        path.exists.return_value = True
        path.read_text.return_value = 'operator-owned settings'
        with patch.object(acs, 'Path', return_value=path), patch.object(acs, 'protected'), patch.object(acs, 'write') as write:
            with self.assertRaises(acs.InstallError):
                acs.managed_file('/etc/vendo-acs/engine.env', 'new settings')
            write.assert_not_called()

    def test_bootstrap_must_finish_before_cwmp_enable(self):
        source = Path(acs.__file__).read_text()
        self.assertLess(source.index("node_db('bootstrap')  #"), source.index("run(['systemctl', 'enable', '--now', 'vendo-acs-nbi'"))
        self.assertNotIn("'restart', 'debian-vendoos'", source)

    def test_backup_pauses_ingress_first_and_restores_only_previously_active_units(self):
        spec = importlib.util.spec_from_file_location('backup', Path(acs.__file__).with_name('backup-genieacs.py'))
        backup = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(backup)
        runner = unittest.mock.Mock()
        active = ['vendo-acs-https', 'vendo-acs-cwmp']
        backup.pause_units(runner, active)
        backup.resume_units(runner, active)
        self.assertEqual(runner.run.call_args_list, [unittest.mock.call(['systemctl', 'stop', 'vendo-acs-https']), unittest.mock.call(['systemctl', 'stop', 'vendo-acs-cwmp']), unittest.mock.call(['systemctl', 'start', 'vendo-acs-cwmp']), unittest.mock.call(['systemctl', 'start', 'vendo-acs-https'])])
        source = Path(backup.__file__).read_text()
        self.assertIn("Path('/etc/vendo-acs-ingress')", source)
        self.assertIn("Path('/opt/vendo-acs-ingress')", source)
        self.assertIn("Path('/etc/systemd/system/vendo-acs-https.service.d')", source)


if __name__ == '__main__':
    unittest.main()
