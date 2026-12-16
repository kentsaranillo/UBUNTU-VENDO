"""Private ingress preflight/certificate tests; no service/network changes."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from contextlib import contextmanager, ExitStack
from unittest.mock import Mock
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('ingress', Path(__file__).parents[1] / 'deploy/debian/setup-genieacs-ingress.py')
ingress = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ingress)


class Ingress(unittest.TestCase):
    @contextmanager
    def migration_fixture(self, *, existing_dropin=False):
        original_run = ingress.acs.run
        original_stat = Path.stat
        calls = []
        def run(args, **kwargs):
            if args[0] == 'openssl':
                return original_run([os.environ.get('OPENSSL', 'openssl'), *args[1:]], **kwargs)
            calls.append(args)
            if args[:2] == ['systemctl', 'is-active']:
                return 'active'
            return ''
        with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
            root = Path(tmp)
            etc = root / 'etc'
            etc.mkdir()
            systemd = root / 'systemd'
            systemd.mkdir(mode=0o755)
            dropin = systemd / 'proxy.service.d/management.conf'
            if existing_dropin:
                dropin.parent.mkdir(mode=0o755)
                dropin.write_text('[Service]\nRestartSec=7\n')
            # Windows chmod does not model Unix group/other bits. Model only
            # the already-tested Unix key/private-backup modes for these tests.
            def stat_result(path, *args, **kwargs):
                result = original_stat(path, *args, **kwargs)
                if os.name == 'nt':
                    values = list(result)
                    if path.name in ('ca.key', 'server.key') or path == etc / 'migrations':
                        values[0] &= ~0o077
                    elif path.is_relative_to(systemd):
                        values[0] &= ~0o022
                    return os.stat_result(values)
                return result
            stack.enter_context(patch.object(Path, 'stat', stat_result))
            stack.enter_context(patch.object(ingress, 'ETC', etc))
            stack.enter_context(patch.object(ingress, 'DROPIN', dropin))
            stack.enter_context(patch.object(ingress.acs, 'protected'))
            stack.enter_context(patch.object(ingress.acs, 'run', run))
            stack.enter_context(patch.object(ingress, 'preflight', return_value={'schema': 1, 'address': '10.69.0.1', 'port': 7548}))
            cpe = stack.enter_context(patch.object(ingress, 'no_existing_cpes'))
            health = stack.enter_context(patch.object(ingress, 'health'))
            old = {'schema': 1, 'address': '172.16.20.11', 'port': 7548}
            (etc / 'config.json').write_text(json.dumps(old) + '\n')
            ingress.certificate(old['address'])
            before = {n: (etc / n).read_bytes() for n in ('ca.key', 'ca.crt', 'server.key', 'server.crt', 'config.json', 'server.extensions')}
            calls.clear()
            yield etc, dropin, before, calls, cpe, health

    def test_only_assigned_private_address(self):
        with patch.object(ingress.acs, 'run', return_value=json.dumps([{'addr_info': [{'local': '172.16.20.11'}]}])):
            self.assertEqual(ingress.validate_address('172.16.20.11'), '172.16.20.11')
            for value in ('8.8.8.8', '0.0.0.0', '127.0.0.1', '169.254.1.1', '172.16.20.12', '::1'):
                with self.assertRaises(ingress.acs.InstallError):
                    ingress.validate_address(value)

    def test_conflicting_port_refused_without_writes(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(ingress, 'ETC', Path(tmp) / 'etc'), patch.object(ingress, 'BASE', Path(tmp) / 'opt'), patch.object(ingress.shutil, 'which', return_value='/bin/tool'), patch.object(ingress, 'validate_address', return_value='172.16.20.11'), patch.object(ingress.acs, 'preflight', return_value=True), patch.object(ingress.acs, 'node_db'), patch.object(ingress.acs, 'protected'), patch.object(ingress.acs, 'listening', return_value='LISTEN 0 64 172.16.20.11:7548 0.0.0.0:*'), patch.object(ingress.acs, 'write') as write:
            with self.assertRaises(ingress.acs.InstallError):
                ingress.preflight('172.16.20.11', 7548)
            write.assert_not_called()

    def test_systemd_separates_proxy_key_and_engine(self):
        unit = ingress.unit_text()
        self.assertIn('User=vendo-acs-proxy', unit)
        self.assertIn('LoadCredential=server.key:', unit)
        self.assertIn('ProtectSystem=strict', unit)
        self.assertNotIn('engine.env', unit)
        self.assertNotIn('7557', unit)

    def test_real_certificate_ip_san_and_rerun_preserves_trust(self):
        original = ingress.acs.run
        def openssl(args, **kwargs):
            return original([os.environ.get('OPENSSL', 'openssl'), *args[1:]], **kwargs)
        with tempfile.TemporaryDirectory() as tmp, patch.object(ingress, 'ETC', Path(tmp)), patch.object(ingress.acs, 'protected'), patch.object(ingress.acs, 'run', openssl):
            ingress.certificate('172.16.20.11')
            before = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in Path(tmp).glob('*')}
            ingress.certificate('172.16.20.11')
            after = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in Path(tmp).glob('*')}
            self.assertEqual(before, after)
            with self.assertRaises(ingress.acs.InstallError):
                ingress.certificate('172.16.20.12')

    def test_explicit_migration_preserves_ca_key_and_dual_ip_san(self):
        with self.migration_fixture() as (etc, dropin, before, calls, cpe, health):
            new = {'schema': 1, 'address': '10.69.0.1', 'port': 7548}
            backup = ingress.migrate_address(new)
            for name in ('ca.key', 'ca.crt', 'server.key'):
                self.assertEqual((etc / name).read_bytes(), before[name])
            self.assertNotEqual((etc / 'server.crt').read_bytes(), before['server.crt'])
            ingress.verify_certificate('10.69.0.1', etc / 'server.crt')
            ingress.verify_certificate('172.16.20.11', etc / 'server.crt')
            self.assertEqual(json.loads((etc / 'config.json').read_text()), new)
            self.assertEqual((backup / 'old-server.crt').read_bytes(), before['server.crt'])
            self.assertEqual(json.loads((backup / 'manifest.json').read_text())['state'], 'applied')
            self.assertIn('After=vendo-vlan-sync.service', dropin.read_text())
            self.assertFalse((etc / 'migration-pending.json').exists())
            self.assertEqual(cpe.call_count, 2)
            health.assert_called_once_with('10.69.0.1', 7548)
            self.assertTrue(all(c[2] == ingress.SERVICE for c in calls if c[:2] in (['systemctl', 'stop'], ['systemctl', 'start'])))

    def test_health_failure_restores_exact_config_certificate_and_dropin(self):
        with self.migration_fixture(existing_dropin=True) as (etc, dropin, before, calls, cpe, health):
            old_dropin = dropin.read_bytes()
            health.side_effect = [ingress.acs.InstallError('new listener failed'), None]
            with self.assertRaisesRegex(ingress.acs.InstallError, 'previous endpoint and proxy state restored'):
                ingress.migrate_address({'schema': 1, 'address': '10.69.0.1', 'port': 7548})
            for name, value in before.items():
                self.assertEqual((etc / name).read_bytes(), value)
            self.assertEqual(dropin.read_bytes(), old_dropin)
            self.assertEqual(health.call_args_list[-1].args, ('172.16.20.11', 7548))
            self.assertFalse((etc / 'migration-pending.json').exists())
            manifests = list((etc / 'migrations').glob('*/manifest.json'))
            self.assertEqual(json.loads(manifests[0].read_text())['state'], 'rolled_back')

    def test_mismatched_candidate_certificate_never_stops_proxy(self):
        with self.migration_fixture() as (etc, dropin, before, calls, cpe, health):
            verify = ingress.verify_certificate
            def mismatched(address, cert):
                if cert.name == 'new-server.crt':
                    raise ingress.acs.InstallError('candidate key mismatch')
                return verify(address, cert)
            with patch.object(ingress, 'verify_certificate', mismatched), self.assertRaisesRegex(ingress.acs.InstallError, 'mismatch'):
                ingress.migrate_address({'schema': 1, 'address': '10.69.0.1', 'port': 7548})
            self.assertFalse(any(c[:2] == ['systemctl', 'stop'] for c in calls))
            self.assertEqual((etc / 'config.json').read_bytes(), before['config.json'])
            self.assertEqual((etc / 'server.crt').read_bytes(), before['server.crt'])

    def test_existing_cpe_refuses_migration_without_service_changes(self):
        with self.migration_fixture() as (etc, dropin, before, calls, cpe, health):
            cpe.side_effect = ingress.acs.InstallError('zero existing CPE registrations required')
            with self.assertRaisesRegex(ingress.acs.InstallError, 'zero existing'):
                ingress.migrate_address({'schema': 1, 'address': '10.69.0.1', 'port': 7548})
            self.assertFalse(any(c[:2] == ['systemctl', 'stop'] for c in calls))
            self.assertEqual((etc / 'config.json').read_bytes(), before['config.json'])

    def test_ordinary_rerun_refuses_address_change_and_migration_refuses_port_change(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(ingress, 'ETC', Path(tmp)), patch.object(ingress, 'BASE', Path(tmp)), patch.object(ingress.shutil, 'which', return_value='/bin/tool'), patch.object(ingress, 'validate_address', side_effect=lambda v: v), patch.object(ingress.acs, 'preflight', return_value=True), patch.object(ingress.acs, 'node_db'), patch.object(ingress.acs, 'protected'), patch.object(ingress.acs, 'listening', return_value=''):
            (Path(tmp) / 'config.json').write_text(json.dumps({'schema': 1, 'address': '172.16.20.11', 'port': 7548}))
            with self.assertRaisesRegex(ingress.acs.InstallError, 'migration required'):
                ingress.preflight('10.69.0.1', 7548)
            with self.assertRaisesRegex(ingress.acs.InstallError, 'changes only the address'):
                ingress.preflight('10.69.0.1', 7549, migration=True)
            self.assertEqual(ingress.preflight('10.69.0.1', 7548, migration=True)['address'], '10.69.0.1')


if __name__ == '__main__':
    unittest.main()
