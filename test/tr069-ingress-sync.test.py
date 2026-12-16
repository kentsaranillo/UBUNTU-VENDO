"""Managed endpoint migration and recovery; no real listeners or service changes."""
import importlib.util,json,os,unittest
from pathlib import Path
from unittest.mock import patch
ROOT=Path(__file__).resolve().parent.parent
spec=importlib.util.spec_from_file_location('legacy_tests',ROOT/'test/tr069-acs-ingress.test.py');legacy=importlib.util.module_from_spec(spec);spec.loader.exec_module(legacy)
ingress=legacy.ingress
spec=importlib.util.spec_from_file_location('managed',ROOT/'deploy/debian/sync-genieacs-ingress.py');managed=importlib.util.module_from_spec(spec);spec.loader.exec_module(managed)
class Managed(unittest.TestCase):
 migration_fixture=legacy.Ingress.migration_fixture
 def test_address_and_port_change_preserves_ca_and_private_key(self):
  with self.migration_fixture() as (etc,dropin,before,calls,cpe,health):
   target={'schema':1,'address':'10.76.0.1','port':7550};backup=ingress.migrate_address(target,managed=True)
   self.assertEqual(json.loads((etc/'config.json').read_text()),target)
   for key in ['ca.key','ca.crt','server.key']:self.assertEqual((etc/key).read_bytes(),before[key])
   ingress.verify_certificate('10.76.0.1',etc/'server.crt');ingress.verify_certificate('172.16.20.11',etc/'server.crt')
   self.assertFalse(dropin.exists());self.assertTrue(json.loads((backup/'manifest.json').read_text())['managed']);self.assertEqual(cpe.call_count,2);health.assert_called_once_with('10.76.0.1',7550)
 def test_same_endpoint_renewal_does_not_require_zero_enrolled_devices(self):
  with self.migration_fixture() as (etc,dropin,before,calls,cpe,health):
   target=json.loads(before['config.json']);ingress.migrate_address(target,managed=True);cpe.assert_not_called()
   for key in ['ca.key','ca.crt','server.key']:self.assertEqual((etc/key).read_bytes(),before[key])
   ingress.verify_certificate(target['address'],etc/'server.crt')
 def test_failed_managed_health_restores_original_files_without_requiring_old_ip_to_be_assigned(self):
  with self.migration_fixture() as (etc,dropin,before,calls,cpe,health):
   health.side_effect=ingress.acs.InstallError('not ready')
   with self.assertRaisesRegex(ingress.acs.InstallError,'previous endpoint'):ingress.migrate_address({'schema':1,'address':'10.76.0.1','port':7550},managed=True)
   for key,value in before.items():self.assertEqual((etc/key).read_bytes(),value)
   self.assertFalse((etc/'migration-pending.json').exists());self.assertEqual(health.call_count,1)
 def test_trusted_rollback_can_restore_previous_endpoint_after_a_new_device_arrives(self):
  with self.migration_fixture() as (etc,dropin,before,calls,cpe,health):
   cpe.side_effect=ingress.acs.InstallError('registered device')
   ingress.migrate_address({'schema':1,'address':'10.76.0.1','port':7550},managed=True,rollback=True);cpe.assert_not_called()
 def test_managed_endpoint_change_refuses_registered_devices(self):
  with self.migration_fixture() as (etc,dropin,before,calls,cpe,health):
   cpe.side_effect=ingress.acs.InstallError('registered device')
   with self.assertRaisesRegex(ingress.acs.InstallError,'registered device'):ingress.migrate_address({'schema':1,'address':'10.76.0.1','port':7550},managed=True)
   self.assertFalse(any(c[:2]==['systemctl','stop'] for c in calls));self.assertEqual((etc/'config.json').read_bytes(),before['config.json'])
 def test_recovery_restores_only_known_protected_files_and_keeps_ca(self):
  with self.migration_fixture() as (etc,dropin,before,calls,cpe,health),patch.object(managed,'m',ingress):
   backup=ingress.migrate_address({'schema':1,'address':'10.76.0.1','port':7550},managed=True)
   (etc/'migration-pending.json').write_text(json.dumps({'backup':str(backup)}));managed.recover()
   for key,value in before.items():self.assertEqual((etc/key).read_bytes(),value)
   self.assertFalse((etc/'migration-pending.json').exists())
 def test_recovery_rejects_unknown_manifest_targets_before_service_changes(self):
  with self.migration_fixture() as (etc,dropin,before,calls,cpe,health),patch.object(managed,'m',ingress):
   backup=ingress.migrate_address({'schema':1,'address':'10.76.0.1','port':7550},managed=True);p=backup/'manifest.json';manifest=json.loads(p.read_text());manifest['files']['config.json']['path']='/etc/shadow';p.write_text(json.dumps(manifest));(etc/'migration-pending.json').write_text(json.dumps({'backup':str(backup)}));calls.clear()
   with self.assertRaisesRegex(ingress.acs.InstallError,'Invalid recovery files'):managed.recover()
   self.assertEqual(calls,[])
if __name__=='__main__':unittest.main()
