#!/usr/bin/env python3
"""Install the optional isolated local ACS. Never changes Vendo/network services."""
import argparse
import hashlib
import json
import os
import platform
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

VERSION = '1.2.16'
BASE = Path('/opt/vendo-acs')
ETC = Path('/etc/vendo-acs')
STATE = Path('/var/lib/vendo-acs')
CREDENTIALS = ETC / 'credentials.json'
MARKER = ETC / 'installation.json'
UNITS = ('vendo-acs-mongodb', 'vendo-acs-nbi', 'vendo-acs-cwmp')
KEY_FINGERPRINT = 'B3B42B6C39E5CDDEC0A27E3CF366D55B602E502D'
REPO = 'deb [arch=amd64 signed-by=/usr/share/keyrings/vendo-acs-mongodb-9.gpg] https://repo.mongodb.org/apt/ubuntu resolute/mongodb-org/9.0 multiverse\n'


class InstallError(Exception):
    pass


def run(args, *, data=None, timeout=600, ok=(0,), child_umask=None):
    # Captured command output is deliberately never printed: DB tools can include URIs.
    extra = {'umask': child_umask} if child_umask is not None else {}
    p = subprocess.run(args, input=data, text=True, capture_output=True, timeout=timeout, **extra,
                       env={**os.environ, 'DEBIAN_FRONTEND': 'noninteractive', 'NEEDRESTART_MODE': 'l'})
    if p.returncode not in ok:
        raise InstallError('Command failed: ' + Path(args[0]).name + ' (exit ' + str(p.returncode) + ')')
    return p.stdout.strip()


def protected(path, *, directory=False):
    """Reject symlink redirection and non-root-owned installer state."""
    path = Path(path)
    for part in [path, *path.parents]:
        if part.exists() or part.is_symlink():
            st = part.lstat()
            if stat.S_ISLNK(st.st_mode) or st.st_uid != 0:
                raise InstallError('Unsafe owner or symlink: ' + str(part))
            if part != path and st.st_mode & 0o022:
                raise InstallError('Writable parent: ' + str(part))
    if path.exists() and directory and not path.is_dir():
        raise InstallError('Expected directory: ' + str(path))


def installation_lock():
    import fcntl
    directory = Path('/run/vendo-acs')
    protected(directory, directory=True)
    directory.mkdir(mode=0o700, exist_ok=True)
    if stat.S_IMODE(directory.stat().st_mode) != 0o700:
        raise InstallError('Unsafe ACS runtime directory permissions')
    path = directory / 'install.lock'
    protected(path)
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    lock = os.fdopen(fd, 'r+')
    st = os.fstat(lock.fileno())
    if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o077 or st.st_nlink != 1:
        lock.close()
        raise InstallError('Unsafe ACS installation lock')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    return lock


def write(path, text, mode=0o600):
    path = Path(path)
    protected(path)
    fd, tmp = tempfile.mkstemp(prefix='.vendo-acs-', dir=path.parent)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def managed_file(path, text, mode=0o600):
    """Do not silently overwrite operator changes on rerun."""
    path = Path(path)
    if path.exists():
        protected(path)
        if path.read_text() != text or stat.S_IMODE(path.stat().st_mode) != mode:
            raise InstallError('Existing settings differ; review manually: ' + str(path))
    else:
        write(path, text, mode)


def listening(port):
    return run(['ss', '-H', '-ltn', 'sport', '=', ':' + str(port)], timeout=10)


def check_host():
    release = dict(line.split('=', 1) for line in Path('/etc/os-release').read_text().splitlines() if '=' in line)
    if release.get('ID', '').strip('"') != 'ubuntu' or release.get('VERSION_ID', '').strip('"') != '26.04':
        raise InstallError('This installer supports Ubuntu 26.04 only')
    if platform.machine() != 'x86_64' or ' avx ' not in ' ' + Path('/proc/cpuinfo').read_text().replace('\n', ' ') + ' ':
        raise InstallError('MongoDB requires an amd64 CPU exposing AVX')
    for cmd in ('node', 'npm', 'runuser', 'systemctl', 'ss', 'ps', 'apt-get', 'dpkg-query', 'gpg'):
        if not shutil.which(cmd):
            raise InstallError('Required existing command: ' + cmd)
    if int(run(['node', '-p', 'process.versions.node.split(".")[0]'])) < 18:
        raise InstallError('An existing supported Node.js >=18 is required; Vendo Node will not be changed')
    if not Path('/usr/bin/node').is_file():
        raise InstallError('The existing Node.js binary must be /usr/bin/node for the ACS units')
    if shutil.disk_usage('/var/lib').free < 3 * 1024**3:
        raise InstallError('At least 3 GiB free storage is required')


def preflight():
    check_host()
    for path in (BASE, ETC, STATE):
        protected(path, directory=True)
    managed = MARKER.exists()
    mongo_pids = run(['ps', '-C', 'mongod', '-o', 'pid='], ok=(0, 1)).split()
    owned_pid = run(['systemctl', 'show', 'vendo-acs-mongodb', '-p', 'MainPID', '--value'], ok=(0, 1, 4)) if managed else ''
    if any(pid != owned_pid for pid in mongo_pids):
        raise InstallError('An unknown MongoDB process is running; no changes attempted')
    if managed:
        protected(MARKER)
        protected(CREDENTIALS)
        if json.loads(MARKER.read_text()).get('schema') != 1:
            raise InstallError('Unknown ACS installation marker')
        if not CREDENTIALS.exists() or CREDENTIALS.stat().st_mode & 0o077:
            raise InstallError('Missing or insecure ACS credentials')
        if run(['systemctl', 'is-active', 'mongod'], ok=(0, 3, 4)) == 'active':
            raise InstallError('A stock MongoDB service is active; no package or service changes attempted')
    else:
        for path in (BASE, ETC, STATE):
            if path.exists():
                raise InstallError('Unrecognized existing ACS path: ' + str(path))
        if shutil.which('mongod') or Path('/etc/mongod.conf').exists() or Path('/var/lib/mongodb').exists():
            raise InstallError('Existing MongoDB needs a separate maintenance plan; nothing was changed')
        for unit in (*UNITS, 'mongod', 'mongodb'):
            if run(['systemctl', 'show', unit, '-p', 'LoadState', '--value'], ok=(0, 1, 4)) not in ('not-found', ''):
                raise InstallError('Existing service requires review: ' + unit)
    for port, unit in zip((27018, 7557, 7547), UNITS):
        value = listening(port)
        if value:
            active = run(['systemctl', 'is-active', unit], ok=(0, 3, 4)) == 'active'
            if not managed or not active or any(line.split()[3] != '127.0.0.1:' + str(port) for line in value.splitlines()):
                raise InstallError('Conflicting or non-loopback listener on port ' + str(port))
    return managed


def mongo_config():
    return '''storage:
  dbPath: /var/lib/vendo-acs/mongodb
  wiredTiger:
    engineConfig:
      cacheSizeGB: 0.5
net:
  bindIp: 127.0.0.1
  port: 27018
  unixDomainSocket:
    enabled: false
security:
  authorization: enabled
setParameter:
  diagnosticDataCollectionEnabled: false
'''


def environment(c):
    uri = 'mongodb://' + c['mongo_service']['username'] + ':' + c['mongo_service']['password'] + '@127.0.0.1:27018/genieacs?authSource=genieacs'
    return '\n'.join(('GENIEACS_MONGODB_CONNECTION_URL=' + uri,
                      'GENIEACS_CWMP_INTERFACE=127.0.0.1', 'GENIEACS_CWMP_PORT=7547',
                      'GENIEACS_NBI_INTERFACE=127.0.0.1', 'GENIEACS_NBI_PORT=7557',
                      'GENIEACS_CWMP_WORKER_PROCESSES=1', 'GENIEACS_NBI_WORKER_PROCESSES=1',
                      'NODE_OPTIONS=--max-old-space-size=256', ''))


def unit_text(kind):
    mongo = kind == 'mongodb'
    user = 'vendo-acs-db' if mongo else 'vendo-acs'
    command = '/usr/bin/mongod --config /etc/vendo-acs/mongod.conf' if mongo else '/usr/bin/node /opt/vendo-acs/node_modules/genieacs/bin/genieacs-' + kind
    return f'''[Unit]
Description=Vendo isolated ACS {kind}
After=network.target{' vendo-acs-mongodb.service' if not mongo else ''}
{'Requires=vendo-acs-mongodb.service' if not mongo else ''}

[Service]
Type=simple
User={user}
Group={user}
{'EnvironmentFile=/etc/vendo-acs/engine.env' if not mongo else ''}
ExecStart={command}
WorkingDirectory=/opt/vendo-acs
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
{'ReadWritePaths=/var/lib/vendo-acs/mongodb' if mongo else ''}
RestrictSUIDSGID=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6{' AF_NETLINK' if mongo else ''}
CapabilityBoundingSet=
MemoryMax={'1G' if mongo else '512M'}
TasksMax=96

[Install]
WantedBy=multi-user.target
'''


def node_db(operation):
    # Secrets are read inside the child from the root-only file, never argv/stdout.
    script = r'''
const fs=require('fs'),{MongoClient}=require('node:module').createRequire('/opt/vendo-acs/node_modules/genieacs/package.json')('mongodb');
const c=JSON.parse(fs.readFileSync('/etc/vendo-acs/credentials.json','utf8'));
const connect=(u,p,db)=>MongoClient.connect(`mongodb://${u}:${p}@127.0.0.1:27018/${db}?authSource=${db}`,{serverSelectionTimeoutMS:5000});
(async()=>{
let admin;
try {admin=await connect(c.mongo_admin.username,c.mongo_admin.password,'admin');await admin.db('admin').command({ping:1});}
catch(e){if(OP!=='bootstrap')throw e;const local=await MongoClient.connect('mongodb://127.0.0.1:27018/admin',{serverSelectionTimeoutMS:5000});try{await local.db('admin').command({createUser:c.mongo_admin.username,pwd:c.mongo_admin.password,roles:[{role:'root',db:'admin'}]});}finally{await local.close();}admin=await connect(c.mongo_admin.username,c.mongo_admin.password,'admin');}
try {
const db=admin.db('genieacs');
if(OP==='bootstrap'){
 const info=await db.command({usersInfo:c.mongo_service.username});
 if(!info.users.length)await db.command({createUser:c.mongo_service.username,pwd:c.mongo_service.password,roles:[{role:'readWrite',db:'genieacs'}]});
 const expression=`AUTH(${JSON.stringify(c.cwmp.username)}, ${JSON.stringify(c.cwmp.password)})`;
 const prior=await db.collection('config').findOne({_id:'cwmp.auth'});
 if(prior&&prior.value!==expression)throw Error('CWMP authentication differs');
 if(!prior)await db.collection('config').insertOne({_id:'cwmp.auth',value:expression});
}
const expression=`AUTH(${JSON.stringify(c.cwmp.username)}, ${JSON.stringify(c.cwmp.password)})`;
if((await db.collection('config').findOne({_id:'cwmp.auth'}))?.value!==expression)throw Error('CWMP authentication is not secured');
const account=await db.command({usersInfo:c.mongo_service.username});
if(account.users.length!==1||account.users[0].roles.length!==1||account.users[0].roles[0].role!=='readWrite'||account.users[0].roles[0].db!=='genieacs')throw Error('Unexpected ACS database privileges');
const service=await connect(c.mongo_service.username,c.mongo_service.password,'genieacs');try{await service.db().command({ping:1});}finally{await service.close();}
const unauth=await MongoClient.connect('mongodb://127.0.0.1:27018/genieacs',{serverSelectionTimeoutMS:5000});
try {let denied=false;try{await unauth.db().collection('config').findOne({});}catch(e){if(e.code===13)denied=true;else throw e;}if(!denied)throw Error('Unauthenticated database read accepted');}finally{await unauth.close();}
}finally{await admin.close();}
})().catch(()=>{process.exitCode=1;});
'''.replace('OP', json.dumps(operation))
    run(['node', '-'], data=script, timeout=30)


def packages():
    key = urllib.request.urlopen('https://pgp.mongodb.com/server-9.asc', timeout=30).read(100000)
    with tempfile.TemporaryDirectory(prefix='vendo-acs-key-') as tmp:
        asc = Path(tmp) / 'key.asc'
        asc.write_bytes(key)
        info = run(['gpg', '--batch', '--homedir', tmp, '--show-keys', '--with-colons', str(asc)])
        fingerprints = [line.split(':')[9] for line in info.splitlines() if line.startswith('fpr:')]
        if not fingerprints or fingerprints[0] != KEY_FINGERPRINT:
            raise InstallError('MongoDB signing key fingerprint mismatch')
        binary = Path(tmp) / 'key.gpg'
        run(['gpg', '--batch', '--yes', '--dearmor', '--output', str(binary), str(asc)])
        dest = Path('/usr/share/keyrings/vendo-acs-mongodb-9.gpg')
        protected(dest)
        if dest.exists() and dest.read_bytes() != binary.read_bytes():
            raise InstallError('Existing Mongo signing key differs')
        if not dest.exists():
            protected(dest)
            dest.write_bytes(binary.read_bytes())
            dest.chmod(0o644)
    managed_file('/etc/apt/sources.list.d/vendo-acs-mongodb-9.list', REPO, 0o644)
    # Fresh stock Mongo is masked BEFORE package scripts run; only our private unit starts.
    mask = Path('/etc/systemd/system/mongod.service')
    if mask.is_symlink() and os.readlink(mask) == '/dev/null':
        pass
    elif mask.exists() or mask.is_symlink():
        raise InstallError('Unexpected stock Mongo service override')
    else:
        mask.symlink_to('/dev/null')
    run(['apt-get', 'update'])
    candidate = run(['apt-cache', 'policy', 'mongodb-org-server'])
    version = next((line.split(':', 1)[1].strip() for line in candidate.splitlines() if line.strip().startswith('Candidate:')), '')
    if not version.startswith('9.0.'):
        raise InstallError('No signed MongoDB 9.0 package candidate')
    installed = run(['dpkg-query', '-W', '-f=${Version}', 'mongodb-org-server'], ok=(0, 1))
    if not installed:
        run(['apt-get', 'install', '-y', '--no-install-recommends', 'mongodb-org-server=' + version, 'mongodb-database-tools'])
    elif not installed.startswith('9.0.'):
        raise InstallError('Unexpected installed MongoDB version; no upgrade attempted')
    elif not shutil.which('mongodump'):
        run(['apt-get', 'install', '-y', '--no-install-recommends', 'mongodb-database-tools'])


def credentials():
    return {'schema': 1, 'genieacs_version': VERSION,
            'mongo_admin': {'username': 'vendo_acs_admin', 'password': secrets.token_hex(32)},
            'mongo_service': {'username': 'vendo_acs', 'password': secrets.token_hex(32)},
            'cwmp': {'username': 'cpe_' + secrets.token_hex(8), 'password': secrets.token_hex(32)}}


def database_tools(*, install=False):
    import importlib.util
    spec = importlib.util.spec_from_file_location('acs_compatible_tools', Path(__file__).with_name('setup-acs-tools.py'))
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    if install:
        return helper.ensure_compatible_tools()['tools']
    statuses = helper.stock_status()
    if all(code == 0 for code in statuses.values()):
        return {name: '/usr/bin/' + name for name in helper.TOOLS}
    return helper.verify_installed()


def install():
    import pwd
    with installation_lock():
        managed = preflight()
        if not managed:
            ETC.mkdir(mode=0o700)
            write(CREDENTIALS, json.dumps(credentials(), indent=2) + '\n')
            write(MARKER, json.dumps({'schema': 1, 'phase': 'staged'}) + '\n')
        c = json.loads(CREDENTIALS.read_text())
        packages()
        database_tools(install=True)
        BASE.mkdir(mode=0o755, exist_ok=True)
        STATE.mkdir(mode=0o755, exist_ok=True)
        # Explicit modes are required because the root installer umask is 077.
        BASE.chmod(0o755)
        STATE.chmod(0o711)
        for username in ('vendo-acs', 'vendo-acs-db'):
            try:
                account = pwd.getpwnam(username)
                if account.pw_shell not in ('/usr/sbin/nologin', '/bin/false'):
                    raise InstallError('Unexpected interactive ACS system account')
            except KeyError:
                run(['useradd', '--system', '--no-create-home', '--user-group', '--shell', '/usr/sbin/nologin', username])
        dbpath = STATE / 'mongodb'
        dbpath.mkdir(mode=0o700, exist_ok=True)
        account = pwd.getpwnam('vendo-acs-db')
        os.chown(dbpath, account.pw_uid, account.pw_gid)
        # No upgrade on rerun. npm's lockfile preserves the resolved dependency set.
        pkg = BASE / 'node_modules/genieacs/package.json'
        if not pkg.exists():
            managed_file(BASE / 'package.json', json.dumps({'private': True, 'dependencies': {'genieacs': VERSION}}) + '\n', 0o644)
            run(['npm', 'install', '--prefix', str(BASE), '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], child_umask=0o022)
        if json.loads(pkg.read_text())['version'].split('+')[0] != VERSION:
            raise InstallError('Installed GenieACS version differs; no upgrade attempted')
        run(['runuser', '-u', 'vendo-acs', '--', '/usr/bin/node', '-e',
             "require('node:module').createRequire('/opt/vendo-acs/node_modules/genieacs/package.json')('mongodb');const fs=require('fs');for(const s of ['nbi','cwmp'])fs.accessSync('/opt/vendo-acs/node_modules/genieacs/bin/genieacs-'+s,fs.constants.R_OK)"])
        managed_file(ETC / 'mongod.conf', mongo_config(), 0o644)
        # Mongo service needs to traverse config directory, never read root-only secrets.
        ETC.chmod(0o711)
        managed_file(ETC / 'engine.env', environment(c))
        for kind in ('mongodb', 'nbi', 'cwmp'):
            managed_file('/etc/systemd/system/vendo-acs-' + kind + '.service', unit_text(kind), 0o644)
        run(['systemctl', 'daemon-reload'])
        run(['systemctl', 'enable', '--now', 'vendo-acs-mongodb'])
        for _ in range(30):
            if listening(27018):
                break
            time.sleep(1)
        node_db('bootstrap')  # Required to succeed BEFORE enabling the CWMP listener.
        run(['systemctl', 'enable', '--now', 'vendo-acs-nbi', 'vendo-acs-cwmp'])
        for _ in range(30):
            try:
                with urllib.request.urlopen('http://127.0.0.1:7557/devices/?limit=1', timeout=2) as response:
                    if response.status == 200 and isinstance(json.loads(response.read(1000000)), list):
                        break
            except (OSError, ValueError):
                pass
            time.sleep(1)
        else:
            raise InstallError('Private ACS NBI health check failed')
        preflight()
        node_db('verify')
        for port, unit in zip((27018, 7557, 7547), UNITS):
            if not listening(port) or run(['systemctl', 'is-active', unit], ok=(0, 3, 4)) != 'active':
                raise InstallError('ACS service is not ready: ' + unit)
        write(MARKER, json.dumps({'schema': 1, 'phase': 'ready', 'genieacs_version': VERSION,
                                 'nbi_url': 'http://127.0.0.1:7557', 'cwmp_url': 'http://127.0.0.1:7547',
                                 'mongodb_version': run(['dpkg-query', '-W', '-f=${Version}', 'mongodb-org-server']),
                                 'ready_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}, indent=2) + '\n')
        print('Local ACS ready. NBI and authenticated CWMP are loopback-only. Credentials: /etc/vendo-acs/credentials.json (root only).')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Read-only host/path/listener preflight; install nothing')
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise InstallError('Run as root')
    os.umask(0o077)
    if args.check:
        managed = preflight()
        print('Preflight passed: ' + ('managed ACS installation' if managed else 'fresh isolated ACS installation') + '. No changes made.')
    else:
        install()


if __name__ == '__main__':
    try:
        main()
    except (InstallError, OSError, ValueError, subprocess.TimeoutExpired) as exc:
        # Do not print child stderr, credentials or database URLs.
        print('ACS installation stopped: ' + (str(exc) if isinstance(exc, InstallError) else type(exc).__name__) + '. Existing Vendo services were not changed.', file=sys.stderr)
        sys.exit(1)
