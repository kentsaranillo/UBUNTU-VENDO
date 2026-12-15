"""Guarded QA orchestration for the dedicated Docker development project only."""
import argparse
import ipaddress
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
from uuid import UUID, uuid4

PROJECT='kingslink-erpnext-dev'
ROOT=Path(__file__).resolve().parents[3]
HERE=Path(__file__).resolve().parent
RUNTIME_ENV=None

def run(args, payload=None):
    result=subprocess.run(args,input=payload,env=RUNTIME_ENV,text=True,encoding='utf-8',capture_output=True,cwd=ROOT)
    if result.returncode:
        # Never print raw Docker diagnostics, input parameters or credentials.
        try:
            safe=json.loads(result.stdout.strip().splitlines()[-1])
            if set(safe).issubset({'stage','error_type','error_code'}):print(json.dumps(safe))
        except (ValueError,IndexError):pass
        raise RuntimeError('Preview command failed: '+args[0]+' exit '+str(result.returncode))
    return result.stdout.strip()

def result_json(value):return json.loads(value.splitlines()[-1])

def identity(value):
    try:
        result={name:str(UUID(value[name])) for name in ('branch_id','gateway_id')}
        if any(result[name]!=value[name] for name in result):raise ValueError()
        return result
    except (KeyError,ValueError,TypeError,AttributeError):raise RuntimeError('Canonical preview identity required') from None

def verify_identity(discovered, persisted):
    if identity(discovered)!=identity(persisted):raise RuntimeError('Persistent preview identity does not match current dedicated database')

def bridge_url(values):
    try:
        address=ipaddress.IPv4Address(values.get('BRIDGE_TLS_IP','172.31.252.250'))
        if not address.is_private or address.is_loopback or address.is_link_local or address.is_multicast or address.is_unspecified:raise ValueError()
        return 'https://'+str(address)+':8443'
    except (ValueError,TypeError):raise RuntimeError('Use a private unicast bridge TLS IPv4') from None

def private_path(value, helpers):
    destination=Path(value).resolve();helpers['external_directory'](destination);return destination

def write_private_json(destination, value):
    destination.parent.mkdir(parents=True,exist_ok=True)
    temporary=destination.with_name(destination.name+'.'+uuid4().hex+'.tmp')
    fd=os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    try:
        with os.fdopen(fd,'w',encoding='utf-8') as file:json.dump(value,file,indent=2)
        temporary.replace(destination)
    finally:
        if temporary.exists():temporary.unlink()

def main():
    global RUNTIME_ENV
    parser=argparse.ArgumentParser()
    parser.add_argument('--env-file',required=True)
    parser.add_argument('--map-file')
    parser.add_argument('--refresh-isolated-gateway',action='store_true')
    parser.add_argument('--stage',choices=['discover','seed','begin','partial','paid','cancel','reconnect','hold','release','status','native-ack','native-hold','native-release','native-status'],default='seed')
    parser.add_argument('--state-file')
    args=parser.parse_args()
    helpers=runpy.run_path(str(ROOT/'deploy/erpnext/create-preview.py'))
    env_file=private_path(args.env_file,helpers)
    values=dict(line.split('=',1) for line in env_file.read_text(encoding='utf-8').splitlines() if line and not line.startswith('#'))
    if values.get('COMPOSE_PROJECT_NAME')!=PROJECT or values.get('SITE_NAME')!='kingslink.localhost':raise RuntimeError('Dedicated preview env required')
    # Reject private DOCKER_* overrides before daemon selection/inspection.
    RUNTIME_ENV=helpers['runtime_environment'](values)
    helpers['docker_context']()
    RUNTIME_ENV=helpers['runtime_environment'](values)
    compose=['docker','compose','--project-name',PROJECT,'--env-file',str(env_file),'-f',str(ROOT/'deploy/erpnext/compose.yaml'),'--profile','gateway-test']
    for service in (('gateway',) if args.stage=='discover' else ('backend','gateway','bridge-tls')):
        containers=run(compose+['ps','-q',service]).splitlines()
        if len(containers)!=1:raise RuntimeError('Exactly one running preview service required')
        observed=run(['docker','inspect','--format','{{ index .Config.Labels "com.docker.compose.project" }}',containers[0]])
        if observed!=PROJECT:raise RuntimeError('Preview container ownership mismatch')
    # node - consumes source on stdin; discover never copies files or writes SQL.
    discovered=result_json(run(compose+['exec','-T','gateway','node','-','discover'],(HERE/'gateway_preview.cjs').read_text(encoding='utf-8')))
    current=identity(discovered)
    state_file=private_path(args.state_file,helpers) if args.state_file else None
    map_file=private_path(args.map_file or env_file.parent/'development-map.json',helpers)
    persisted_map=json.loads(map_file.read_text(encoding='utf-8')) if map_file.exists() else None
    state=json.loads(state_file.read_text(encoding='utf-8')) if state_file and state_file.exists() else None
    for persisted in (persisted_map,state):
        if persisted is not None:verify_identity(current,persisted)
    if persisted_map and (persisted_map.get('project')!=PROJECT or persisted_map.get('version')!=1):raise RuntimeError('Unsupported private development map')
    if args.stage=='discover':
        if args.refresh_isolated_gateway:raise RuntimeError('Discovery cannot refresh containers')
        print(json.dumps(discovered));return
    if args.stage!='seed' and not state_file:raise RuntimeError('External QA state file required')
    if args.stage not in ('seed','begin') and not state:raise RuntimeError('Begin a new fictional journey first')
    trusted=bool(persisted_map or state)
    if discovered['marker_state']!='verified' and not (discovered['pristine'] or trusted):raise RuntimeError('Nonempty unmarked gateway requires its existing private fixture identity')
    if args.stage!='seed' and discovered['marker_state']!='verified':raise RuntimeError('Seed must establish the isolated database marker first')
    target_url=bridge_url(values)
    mapping={'version':1,'project':PROJECT,**current,'bridge_url':target_url,'database_marker':discovered['database_marker']}
    write_private_json(map_file,mapping)
    key_id='development-branch-key'
    if args.refresh_isolated_gateway:
        if args.stage!='seed':raise RuntimeError('Refresh only during explicit seed stage')
        config=private_path(Path(values['BRIDGE_CONFIG_DIR'])/'config.json',helpers)
        write_private_json(config,{'enabled':True,'keys':[{'key_id':key_id,'secret':values['BRIDGE_SECRET'],'branch_id':current['branch_id'],
            'operations':['catalog.read','subscriber.upsert','subscriber.entitlement','subscriber.status','network.read']}]})
        run(compose+['run','--rm','--no-deps','secrets-init'])
        run(compose+['up','-d','--no-deps','--force-recreate','gateway','bridge-tls'])
        print(json.dumps({'stage':'refresh','services':['secrets-init','gateway','bridge-tls'],'erp_restarted':False}))
    run(compose+['cp',str(HERE/'gateway_preview.cjs'),'gateway:/tmp/kingslink_gateway_preview.cjs'])
    if args.stage=='seed':
        parameters={**current,'project':PROJECT,'allow_marker_bootstrap':True,'persisted_identity_confirmed':trusted}
        print(run(compose+['exec','-T','gateway','node','/tmp/kingslink_gateway_preview.cjs','configure'],json.dumps(parameters)))
    if args.stage=='begin' and state and state.get('subscriptions'):raise RuntimeError('Use a fresh QA state file for a new financial journey')
    if not state:state={**current,'run_id':uuid4().hex[:8],'onboard_requests':{kind:str(uuid4()) for kind in ('prepaid','postpaid','historical')}}
    if args.stage=='begin':write_private_json(state_file,state)
    if args.stage.startswith('native-'):
        parameters={**current,'external_keys':list(state['external_keys'].values()),'prepaid_external_key':state['external_keys']['prepaid']}
        print(run(compose+['exec','-T','gateway','node','/tmp/kingslink_gateway_preview.cjs',args.stage[7:]],json.dumps(parameters)));return
    run(compose+['cp',str(HERE/'frappe_preview.py'),'backend:/tmp/kingslink_frappe_preview.py'])
    parameters={**current,'key_id':key_id,'secret':values['BRIDGE_SECRET'],'bridge_url':target_url} if args.stage=='seed' else state
    result=result_json(run(compose+['exec','-T','backend','env/bin/python','/tmp/kingslink_frappe_preview.py',args.stage],json.dumps(parameters)))
    if args.stage!='seed':
        state=result['state'];verify_identity(current,state)
        state['external_keys']={kind:row['external_service_key'] for kind,row in result['subscriptions'].items()}
        write_private_json(state_file,state);result.pop('state')
    print(json.dumps(result))

if __name__=='__main__':
    try:main()
    except Exception as error:
        print(json.dumps({'error_type':type(error).__name__,'error':str(error)}));sys.exit(1)
