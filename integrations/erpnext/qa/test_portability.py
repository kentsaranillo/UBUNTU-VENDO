"""Pure host-side guards only. Never calls Docker or a database."""
import importlib.util
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('qa_run_preview',HERE/'run_preview.py')
qa=importlib.util.module_from_spec(spec);spec.loader.exec_module(qa)

class Portability(unittest.TestCase):
    def test_dynamic_identity_and_tls(self):
        current={'branch_id':str(uuid4()),'gateway_id':str(uuid4())}
        qa.verify_identity(current,dict(current))
        with self.assertRaises(RuntimeError):qa.verify_identity(current,{**current,'gateway_id':str(uuid4())})
        with self.assertRaises(RuntimeError):qa.identity({**current,'branch_id':' '+current['branch_id']})
        self.assertEqual(qa.bridge_url({'BRIDGE_TLS_IP':'10.23.45.67'}),'https://10.23.45.67:8443')
        self.assertEqual(qa.bridge_url({}),'https://172.31.252.250:8443')
        for address in ('8.8.8.8','169.254.169.254','127.0.0.1','0.0.0.0','example.com'):
            with self.assertRaises(RuntimeError):qa.bridge_url({'BRIDGE_TLS_IP':address})

    def test_shared_rootless_environment_rejects_daemon_overrides(self):
        helpers=runpy.run_path(str(qa.ROOT/'deploy/erpnext/create-preview.py'))
        for key in ('DOCKER_HOST','DOCKER_CONTEXT','DOCKER_TLS_VERIFY'):
            with self.assertRaises(SystemExit):helpers['runtime_environment']({key:'forbidden'})
        with patch.object(os,'name','posix'),patch.dict(os.environ,{},clear=True),patch.object(subprocess,'run',return_value=subprocess.CompletedProcess([],0,'["name=rootless"]','')) as called:
            helpers['docker_context']()
            self.assertEqual(helpers['runtime_environment']({})['DOCKER_CONTEXT'],'rootless')
            self.assertEqual(called.call_args.args[0][0:2],['docker','info'])
        with patch.object(os,'name','posix'),patch.dict(os.environ,{},clear=True),patch.object(subprocess,'run',return_value=subprocess.CompletedProcess([],0,'[]','')):
            with self.assertRaises(SystemExit):helpers['docker_context']()

    def test_discovery_pins_project_and_does_not_create_private_state(self):
        with tempfile.TemporaryDirectory() as directory:
            env=Path(directory)/'preview.env';env.write_text('COMPOSE_PROJECT_NAME='+qa.PROJECT+'\nSITE_NAME=kingslink.localhost\n')
            discovered={'branch_id':str(uuid4()),'gateway_id':str(uuid4()),'marker_state':'uninitialized','pristine':True,'database_marker':{}}
            helpers={'external_directory':lambda p:None,'runtime_environment':lambda v:{'DOCKER_CONTEXT':'rootless'},'docker_context':lambda:None}
            calls=[]
            def fake(args,payload=None):
                calls.append((args,payload))
                if 'ps' in args:return 'owned-container'
                if 'inspect' in args:return qa.PROJECT
                return json.dumps(discovered)
            with patch.object(qa.runpy,'run_path',return_value=helpers),patch.object(qa,'run',side_effect=fake),patch.object(sys,'argv',['run_preview.py','--env-file',str(env),'--stage','discover']),patch('builtins.print'):
                qa.main()
            self.assertEqual(sorted(p.name for p in Path(directory).iterdir()),['preview.env'])
            for args,_ in calls:
                if args[:2]==['docker','compose']:
                    self.assertEqual(args[2:4],['--project-name',qa.PROJECT])
            self.assertEqual(calls[-1][0][-5:],['-T','gateway','node','-','discover'])
            self.assertIsNotNone(calls[-1][1])
            (Path(directory)/'development-map.json').write_text(json.dumps({'version':1,'project':qa.PROJECT,**discovered,'gateway_id':str(uuid4())}))
            with patch.object(qa.runpy,'run_path',return_value=helpers),patch.object(qa,'run',side_effect=fake),patch.object(sys,'argv',['run_preview.py','--env-file',str(env),'--stage','discover']):
                with self.assertRaisesRegex(RuntimeError,'does not match'):qa.main()

    def test_subprocess_receives_verified_runtime_environment(self):
        previous=qa.RUNTIME_ENV
        try:
            qa.RUNTIME_ENV={'DOCKER_CONTEXT':'rootless'}
            with patch.object(qa.subprocess,'run',return_value=subprocess.CompletedProcess([],0,'safe','')) as called:
                self.assertEqual(qa.run(['docker','inspect','fixture']),'safe')
                self.assertEqual(called.call_args.kwargs['env'],qa.RUNTIME_ENV)
        finally:qa.RUNTIME_ENV=previous

if __name__=='__main__':unittest.main()
