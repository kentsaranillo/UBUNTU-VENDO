#!/usr/bin/env python3
"""Reconcile an already installed local HTTPS ingress from validated network settings."""
import importlib.util,json,os,sys
from pathlib import Path
spec=importlib.util.spec_from_file_location('ingress',Path(__file__).with_name('setup-genieacs-ingress.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

def recover():
 pending=m.ETC/'migration-pending.json'
 if not pending.exists():return
 m.acs.protected(pending);p=json.loads(pending.read_text());backup=Path(p['backup'])
 if backup.parent!=m.ETC/'migrations' or backup.is_symlink():raise m.acs.InstallError('Invalid recovery directory')
 m.acs.protected(backup,directory=True);manifest=backup/'manifest.json';m.acs.protected(manifest);state=json.loads(manifest.read_text())
 if state.get('schema')!=1 or state.get('managed') is not True:raise m.acs.InstallError('Manual migration requires operator recovery')
 expected={name:str(m.ETC/name) for name in ('config.json','server.crt','server.extensions')};expected['management-dropin.conf']=str(m.DROPIN)
 if set(state['files'])!=set(expected) or any(state['files'][k]['path']!=v for k,v in expected.items()):raise m.acs.InstallError('Invalid recovery files')
 for name,saved in state['files'].items():
  if saved['present']:m.acs.protected(backup/('old-'+name))
 m.acs.run(['systemctl','stop',m.SERVICE])
 for name,saved in state['files'].items():
  path=Path(saved['path'])
  if saved['present']:m.atomic_bytes(path,(backup/('old-'+name)).read_bytes(),saved['mode'])
  elif path.exists():path.unlink()
 m.acs.run(['systemctl','daemon-reload'])
 if state['was_active']:m.acs.run(['systemctl','start',m.SERVICE])
 state['state']='rolled_back';m.acs.write(manifest,json.dumps(state)+'\n');pending.unlink()

def sync(config):
 if set(config)!={'enabled','address','port','rollback'} or type(config['enabled']) is not bool or type(config['rollback']) is not bool:raise m.acs.InstallError('Invalid managed endpoint request')
 if not (m.ETC/'config.json').exists():raise m.acs.InstallError('Install and configure the local ACS HTTPS ingress first')
 recover();m.acs.protected(m.ETC/'config.json');old=json.loads((m.ETC/'config.json').read_text())
 if not config['enabled']:
  m.acs.run(['systemctl','stop',m.SERVICE]);return {'state':'disabled'}
 desired={'schema':1,'address':config['address'],'port':config['port']}
 if type(desired['port']) is not int:raise m.acs.InstallError('Invalid HTTPS port')
 m.preflight(desired['address'],desired['port'],migration=True,managed=True)
 valid=True
 try:m.verify_certificate(desired['address'],m.ETC/'server.crt')
 except m.acs.InstallError:valid=False
 if old!=desired or not valid:m.migrate_address(desired,managed=True,rollback=config['rollback'])
 m.acs.run(['systemctl','start',m.SERVICE]);m.health(desired['address'],desired['port'])
 return {'state':'applied','address':desired['address'],'port':desired['port'],'certificate_verified':True}

def main():
 if os.geteuid()!=0:raise m.acs.InstallError('Root required')
 os.umask(0o077);raw=sys.stdin.buffer.read(4097)
 if len(raw)>4096:raise m.acs.InstallError('Request too large')
 try:lock=m.acs.installation_lock()
 except BlockingIOError:
  print(json.dumps({'state':'deferred'}));return
 print(json.dumps(sync(json.loads(raw))))

if __name__=='__main__':
 try:main()
 except Exception:
  print(json.dumps({'state':'failed','error':'Local ACS synchronization failed. Review the protected ingress configuration and network change.'}));sys.exit(1)
