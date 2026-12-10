"""Private ingress preflight/certificate tests; no service/network changes."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('ingress', Path(__file__).parents[1] / 'deploy/debian/setup-genieacs-ingress.py')
ingress = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ingress)


class Ingress(unittest.TestCase):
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


if __name__ == '__main__':
    unittest.main()
