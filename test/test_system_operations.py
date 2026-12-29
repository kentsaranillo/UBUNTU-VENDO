import datetime
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest

spec=importlib.util.spec_from_file_location('operations',Path(__file__).resolve().parents[1]/'deploy/debian/kingsos-operations.py')
ops=importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)

class BrokerTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup); self.root=Path(self.temp.name)

    def request(self,**changes):
        data={'id':'12345678-1234-1234-1234-123456789012','task':'test','options':{}}
        data.update(changes); file=self.root/(data['id']+'.request'); file.write_text(json.dumps(data)); file.chmod(0o600)
        return file

    def test_fixed_operations_and_literal_env(self):
        file=self.request(); self.assertEqual(ops.validate_request(file,os.getuid())['task'],'test')
        for task,options in [('shell',{}),('test',{'url':'https://attacker.invalid'}),('bundle',{'encrypted':True,'password':'short'}),('configure',{'daily_bundle':'yes'})]:
            file=self.request(task=task,options=options)
            with self.assertRaises(ValueError): ops.validate_request(file,os.getuid())
        env=self.root/'env'; env.write_text("ADMIN_PASSWORD=literal$never`run\nSSID='Kings Link'\n")
        self.assertEqual(ops.read_env(env)['ADMIN_PASSWORD'],'literal$never`run')
        self.assertEqual(ops.read_env(env)['SSID'],'Kings Link')

    def test_symlinks_and_group_writable_requests_rejected(self):
        file=self.request(); file.chmod(0o660)
        with self.assertRaises(ValueError): ops.validate_request(file,os.getuid())
        link=self.root/'link.request'; link.symlink_to(file)
        with self.assertRaises(OSError): ops.validate_request(link,os.getuid())

    def test_schedules_do_not_run_on_first_boot_or_retry_failed_drills_in_a_loop(self):
        settings={'daily_bundle':True,'weekly_drill':True,'include_zerotier':False}; now=datetime.datetime.now(datetime.timezone.utc)
        self.assertIsNone(ops.schedule({},settings,now.timestamp()))
        old=(now-datetime.timedelta(days=9)).isoformat(); recent=(now-datetime.timedelta(hours=1)).isoformat()
        summary={'initialized_at':old}; self.assertEqual(ops.schedule(summary,settings,now.timestamp()),'bundle')
        summary['last_bundle_attempt_at']=recent; self.assertEqual(ops.schedule(summary,settings,now.timestamp()),'drill')
        summary['last_drill_attempt_at']=recent; self.assertIsNone(ops.schedule(summary,settings,now.timestamp()))

    def test_orphaned_queued_and_interrupted_running_jobs_become_terminal(self):
        queued={'id':'test','phase':'queued'}
        self.assertEqual(ops.interrupted_status(queued,set())['phase'],'failed')
        self.assertIsNone(ops.interrupted_status(queued,{'test'}))
        self.assertEqual(ops.interrupted_status({'id':'test','phase':'running'},{'test'})['phase'],'failed')
        self.assertIsNone(ops.interrupted_status({'id':'test','phase':'complete'},set()))

    def test_request_claim_is_durable_across_distinct_filesystems(self):
        if not Path('/dev/shm').is_dir(): self.skipTest('Linux tmpfs required')
        with tempfile.TemporaryDirectory(prefix='kingsos-claim-',dir='/dev/shm') as directory:
            file=self.request(); destination=Path(directory)/file.name
            if file.stat().st_dev==destination.parent.stat().st_dev: self.skipTest('Distinct filesystems required')
            request=ops.claim_request(file,destination,os.getuid())
            self.assertEqual(request['task'],'test'); self.assertFalse(file.exists()); self.assertTrue(destination.is_file())
            self.assertEqual(destination.stat().st_mode&0o777,0o600)
            self.assertEqual(ops.validate_request(destination,os.getuid())['id'],request['id'])

if __name__=='__main__': unittest.main()
