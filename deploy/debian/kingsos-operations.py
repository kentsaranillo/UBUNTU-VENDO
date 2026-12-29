#!/usr/bin/env python3
"""Fixed-operation root broker. Web requests cannot choose commands or file paths."""
import datetime
import errno
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import signal
import stat
import subprocess
import tempfile
import time
import uuid

APP=Path('/opt/debian-vendoos')
STATE=Path('/var/lib/kingsos-operations')
REQUESTS=Path('/run/debian-vendoos/operations-requests')
BACKUPS=Path('/var/backups/debian-vendoos')
CONFIG=Path('/etc/debian-vendoos/operations.json')
TASKS={'test','capacity','bundle','drill','pitr-plan','pitr-stage','configure'}
ID=re.compile(r'^[a-f0-9-]{36}$')
STOP_REQUESTED=False

def interrupted(signum, frame):
    global STOP_REQUESTED
    if not STOP_REQUESTED:
        STOP_REQUESTED=True
        raise KeyboardInterrupt()

def stamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()

def write_json(file, data, public=False):
    file.parent.mkdir(parents=True, exist_ok=True, mode=0o750 if public else 0o700)
    temp=file.with_suffix('.tmp')
    with open(temp,'w',encoding='utf8') as output:
        os.chmod(temp,0o640 if public else 0o600)
        if public:
            os.chown(temp,0,pwd.getpwnam('vendo').pw_gid)
        json.dump(data,output,separators=(',',':'))
        output.flush()
        os.fsync(output.fileno())
    os.replace(temp,file)
    descriptor=os.open(file.parent,os.O_RDONLY|os.O_DIRECTORY)
    try: os.fsync(descriptor)
    finally: os.close(descriptor)

def read_env(file):
    result={}
    for raw in file.read_text().splitlines():
        line=raw.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        key,value=line.split('=',1)
        if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*',key):
            if len(value)>1 and value[0]==value[-1] and value[0] in "\"'": value=value[1:-1]
            result[key]=value
    return result

def load(name, file):
    spec=importlib.util.spec_from_file_location(name,file)
    module=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

def config():
    default={'daily_bundle':True,'weekly_drill':True,'include_zerotier':False}
    try:
        saved=json.loads(CONFIG.read_text())
        return {k:saved.get(k,v) if isinstance(saved.get(k,v),bool) else v for k,v in default.items()}
    except (OSError,ValueError): return default

def worker_ready():
    try:
        return all(subprocess.run(['/usr/bin/systemctl','is-active','--quiet',unit],timeout=5,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0 for unit in ('kingsos-operations.path','kingsos-operations.timer'))
    except (OSError,subprocess.SubprocessError): return False

def validate_request(file, uid):
    flags=os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK
    fd=os.open(file,flags)
    try:
        st=os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid not in (0,uid) or st.st_size>16384 or st.st_mode&0o077:
            raise ValueError('Unsafe operation request')
        with os.fdopen(fd,'r') as source:
            fd=-1
            data=json.load(source)
    finally:
        if fd!=-1: os.close(fd)
    if not isinstance(data,dict) or not ID.fullmatch(str(data.get('id',''))) or file.stem!=data['id'] or data.get('task') not in TASKS:
        raise ValueError('Invalid operation request')
    if not isinstance(data.get('options'),dict): raise ValueError('Invalid operation options')
    allowed={'configure':{'daily_bundle','weekly_drill','include_zerotier'},'bundle':{'encrypted','password','include_zerotier'}}.get(data['task'],set())
    if set(data['options'])-allowed: raise ValueError('Unsupported operation option')
    if data['task']=='configure' and (set(data['options'])!=allowed or not all(isinstance(v,bool) for v in data['options'].values())): raise ValueError('Invalid schedule')
    password=data['options'].get('password','')
    if not isinstance(password,str) or data['options'].get('encrypted') and not 16<=len(password)<=256: raise ValueError('Invalid export password')
    for key in ('encrypted','include_zerotier'):
        if key in data['options'] and not isinstance(data['options'][key],bool): raise ValueError('Invalid bundle setting')
    return data

def sync_directory(directory):
    descriptor=os.open(directory,os.O_RDONLY|os.O_DIRECTORY)
    try: os.fsync(descriptor)
    finally: os.close(descriptor)

def claim_request(source, destination, uid):
    """Copy a bounded pinned request across tmpfs/ext4, publish then unlink.

    /run and /var/lib are normally different filesystems. The private copy is
    validated before publication and the web UID cannot replace it afterward.
    """
    with tempfile.TemporaryDirectory(prefix='.claim-',dir=destination.parent) as temporary:
        private=Path(temporary)/source.name
        descriptor=os.open(source,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
        try:
            before=os.fstat(descriptor)
            if not stat.S_ISREG(before.st_mode) or before.st_uid not in (0,uid) or before.st_size>16384 or before.st_mode&0o077:
                raise ValueError('Unsafe operation request')
            with os.fdopen(descriptor,'rb',closefd=False) as incoming,open(private,'xb') as outgoing:
                os.chmod(private,0o600)
                payload=incoming.read(16385)
                after=os.fstat(descriptor)
                if len(payload)>16384 or len(payload)!=before.st_size or (before.st_ino,before.st_size,before.st_mtime_ns,before.st_ctime_ns)!=(after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns):
                    raise ValueError('Operation request changed while being read')
                outgoing.write(payload); outgoing.flush(); os.fsync(outgoing.fileno())
            request=validate_request(private,uid)
            os.link(private,destination,follow_symlinks=False)
            sync_directory(destination.parent)
            current=source.lstat()
            if (current.st_ino,current.st_dev)==(before.st_ino,before.st_dev):
                source.unlink(); sync_directory(source.parent)
            return request
        finally: os.close(descriptor)

def reject_request(source):
    # Same-directory rename also handles unsafe links/directories without
    # following them or recursively deleting any user-controlled contents.
    try:
        os.rename(source,source.with_name('.rejected-'+uuid.uuid4().hex))
        sync_directory(source.parent)
    except FileNotFoundError: pass

def schedule(summary, settings, at=None):
    at=at or time.time()
    # Scheduling starts after the first attended operation. First boot never
    # launches a lengthy drill or copies all assets during controller startup.
    if not summary.get('initialized_at'): return None
    for task,key,period in [('bundle','daily_bundle',86400),('drill','weekly_drill',7*86400)]:
        previous=summary.get('last_'+task+'_attempt_at',summary['initialized_at'])
        try: age=at-datetime.datetime.fromisoformat(previous).timestamp()
        except (ValueError,TypeError): age=0
        if settings[key] and age>=period: return task
    return None

def safe_summary(result):
    # Modules return diagnostic results only; never serialize the broker env,
    # passwords, extracted configurations, command environment or request body.
    encoded=json.dumps(result)
    if len(encoded)>180000: return {'ok':False,'error':'Result exceeded diagnostic limit; inspect the root-only job log.'}
    return result

def copy_export(source, target):
    temporary=target.with_suffix('.partial')
    try:
        space=shutil.disk_usage(target.parent)
        if space.free-source.stat().st_size<max(2*1024**3,space.total//10): raise ValueError('Not enough disk headroom for the encrypted download copy. Existing backups were retained.')
        with open(source,'rb') as incoming,open(temporary,'xb') as outgoing:
            os.chmod(temporary,0o600)
            while True:
                block=incoming.read(4*1024**2)
                if not block: break
                current=shutil.disk_usage(target.parent)
                if current.free-len(block)<max(2*1024**3,current.total//10): raise ValueError('Encrypted download stopped to preserve database disk headroom.')
                outgoing.write(block)
            outgoing.flush(); os.fsync(outgoing.fileno())
        os.chown(temporary,0,pwd.getpwnam('vendo').pw_gid); os.chmod(temporary,0o640)
        os.replace(temporary,target)
        descriptor=os.open(target.parent,os.O_RDONLY|os.O_DIRECTORY)
        try: os.fsync(descriptor)
        finally: os.close(descriptor)
    finally: temporary.unlink(missing_ok=True)

def interrupted_status(old, pending_ids):
    if old.get('phase')=='running' or old.get('phase')=='queued' and old.get('id') not in pending_ids:
        return {**old,'phase':'failed','message':'Interrupted operation. Live data was not restored or rewound.','updated_at':stamp()}
    return None

def execute(request, summary):
    ident=request['id']; task=request['task']; options=request['options']
    directory=STATE/'jobs'/ident
    job={'id':ident,'task':task,'phase':'running','created_at':stamp(),'updated_at':stamp(),'message':'Running in isolation' if task in ('test','capacity','drill') else 'Running'}
    status_file=STATE/'status'/(ident+'.json')
    write_json(status_file,job,True)
    password_file=None
    try:
        directory.mkdir(parents=True,mode=0o700,exist_ok=False)
        context={'app':APP,'state':STATE,'backups':BACKUPS,'job':directory,'env':read_env(Path('/etc/debian-vendoos/vendo.env'))}
        recovery=load('kingsos_recovery',APP/'tools/recovery-system.py')
        if task=='configure':
            write_json(CONFIG,options)
            result={'ok':True,'settings':config()}
        elif task in ('test','capacity'):
            rehearsal=load('kingsos_rehearsal',APP/'tools/system-rehearsal.py')
            (directory/'isolated').mkdir(mode=0o700)
            result=rehearsal.run_rehearsal(app=APP,workdir=directory/'isolated',mode='smoke' if task=='test' else 'capacity',timeout=1200)
        elif task=='bundle':
            encrypted=options.get('encrypted',False)
            if encrypted:
                password_file=directory/'export-password'
                password_file.write_text(options['password']); os.chmod(password_file,0o600)
            result=recovery.create_bundle(context,encrypted=encrypted,password_file=password_file,include_zerotier=options.get('include_zerotier',config()['include_zerotier']))
            if encrypted:
                source=Path(result['path'])
                if not source.name.endswith('.enc') or not source.is_file() or source.is_symlink(): raise ValueError('Invalid encrypted export')
                exported=STATE/'exports'/(ident+'.kingsos.enc')
                copy_export(source,exported)
                result['download_id']=ident
            else:
                summary['latest_bundle']=str(result['path'])
        elif task=='drill':
            source=summary.get('latest_bundle')
            if not source: raise ValueError('Create a full recovery bundle before the restore drill.')
            result=recovery.drill_bundle(context,path=Path(source))
        elif task=='pitr-plan': result=recovery.pitr_plan(context)
        elif task=='pitr-stage': result=recovery.pitr_apply(context)
        else: raise ValueError('Unsupported operation')
        success=result.get('ok',True) is not False
        job.update(phase='complete' if success else 'failed',message='Passed' if success else 'Failed — inspect results',result=safe_summary(result))
        if success: summary['last_'+task+'_at']=stamp()
    except KeyboardInterrupt:
        job.update(phase='failed',message='Operation interrupted. Private test processes were stopped; live data was not restored or rewound.')
    except Exception as error:
        # Error strings can contain connection strings from subprocess errors.
        # Keep detailed exceptions root-only and show a bounded safe operator hint.
        detail=directory/'error.txt'
        if directory.is_dir() and not directory.is_symlink():
            detail.write_text(type(error).__name__+': '+str(error)); os.chmod(detail,0o600)
        hint='Check the root-only job log and service journal.'
        if (isinstance(error,ValueError) or type(error).__name__ in ('RecoveryError','RehearsalError')) and not any(s in str(error).lower() for s in ('password=','postgresql://','postgres://')): hint=str(error)[:240]
        job.update(phase='failed',message='Operation failed. '+hint)
    finally:
        if password_file: password_file.unlink(missing_ok=True)
        job['updated_at']=stamp(); write_json(status_file,job,True)
        summary['settings']=config(); summary.setdefault('initialized_at',stamp()); summary['updated_at']=stamp()
        summary['worker_ready']=worker_ready()
        summary['last_'+task+'_attempt_at']=stamp()
        # Never publish the private latest-bundle path or secret context.
        write_json(STATE/'private-summary.json',summary)
        write_json(STATE/'summary.json',{k:v for k,v in summary.items() if k!='latest_bundle'},True)

def main():
    if os.geteuid()!=0: raise SystemExit('Root broker required')
    signal.signal(signal.SIGTERM,interrupted)
    signal.signal(signal.SIGINT,interrupted)
    uid=pwd.getpwnam('vendo').pw_uid
    # Drain the watched directory even when an update holds the shared lock.
    # Pending jobs remain durable and the timer retries without a path-unit loop.
    for file in sorted(REQUESTS.glob('*.request'))[:20]:
        claimed=STATE/'pending'/file.name
        try:
            if claimed.exists():
                file.unlink(); continue
            request=claim_request(file,claimed,uid)
            status_file=STATE/'status'/(request['id']+'.json')
            if status_file.exists():
                claimed.unlink(); continue
            write_json(status_file,{'id':request['id'],'task':request['task'],'phase':'queued','message':'Waiting for the maintenance lock','created_at':stamp(),'updated_at':stamp()},True)
        except ValueError:
            reject_request(file)
        except OSError as error:
            if error.errno in (errno.ELOOP,errno.EISDIR,errno.EINVAL):
                reject_request(file); continue
            if error.errno==errno.ENOENT: continue
            # Keep a valid request when storage is temporarily unavailable;
            # the timer retries after the service start-limit backoff.
            raise
    with open('/run/vendoos-deployment.lock','a') as lock:
        try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError: return
        summary={}
        try: summary=json.loads((STATE/'private-summary.json').read_text())
        except (OSError,ValueError): pass
        for file in (STATE/'status').glob('*.json'):
            try:
                old=json.loads(file.read_text())
                repaired=interrupted_status(old,{p.stem for p in (STATE/'pending').glob('*.request')})
                if repaired: write_json(file,repaired,True)
            except (OSError,ValueError): pass
        files=sorted((STATE/'pending').glob('*.request'))[:20]
        for file in files:
            # Rename first into a root-only directory; the web UID can no
            # longer replace the file after validation or read its password.
            try:
                request=validate_request(file,uid)
            except (OSError,ValueError):
                file.unlink(missing_ok=True); continue
            write_json(STATE/'status'/(request['id']+'.json'),{'id':request['id'],'task':request['task'],'phase':'running','message':'Starting operation','created_at':stamp(),'updated_at':stamp()},True)
            file.unlink(missing_ok=True)
            execute(request,summary)
            if STOP_REQUESTED: return
        if not files:
            task=schedule(summary,config())
            if task:
                execute({'id':str(uuid.uuid4()),'task':task,'options':{}},summary)
            else:
                heartbeat={k:v for k,v in summary.items() if k!='latest_bundle'}
                heartbeat.update(settings=config(),updated_at=stamp(),worker_ready=worker_ready())
                write_json(STATE/'summary.json',heartbeat,True)

if __name__=='__main__':
    try: main()
    except KeyboardInterrupt: pass
