#!/usr/bin/env python3
"""Root-only, fixed-repository updater. No commands or URLs come from requests."""
import fcntl
import grp
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import shlex
import shutil
import stat
import subprocess
import tarfile
import tempfile
import time
import urllib.request
import urllib.error
from urllib.parse import urlparse, unquote, parse_qs

REPO = 'kentsaranillo/UBUNTU-VENDO'
APP = Path('/opt/debian-vendoos')
STATE = Path('/var/lib/vendoos-updater')
BACKUPS = Path('/var/backups/debian-vendoos')
REQUESTS = Path('/run/debian-vendoos/update-requests')
PROCESSING = Path('/run/debian-vendoos/update-processing')
UNITS = Path('/etc/systemd/system')
SERVICES = ['debian-vendoos', 'vendo-access-sync', 'vendo-vlan-sync', 'vendo-multiwan']
UNIT_FILES = [name + '.service' for name in SERVICES] + ['vendo-dnsmasq.service', 'vendo-update.service', 'vendo-update.path', 'vendo-remote.service', 'vendo-remote.path', 'vendo-remote.timer', 'vendo-network-monitor.service', 'vendo-acs-reconcile.service', 'vendo-streaming-dns.service', 'vendo-network.service', 'vendo-firewall.service', 'vendo-subscriber-worker.service', 'vendo-subscriber-engine.service', 'vendo-subscriber-install.service', 'vendo-restore.service', 'vendo-restore.path']
ALLOWED = {'install.sh', 'server.js', 'system-updates.js', 'postgres-db.js', 'postgres-network.js',
           'postgres-reads.js', 'postgres-schema.js', 'postgres-finance.js', 'postgres-store.js',
           'coin-updates.js', 'interface-telemetry.js', 'package.json', 'package-lock.json',
           'access-sync.js', 'multiwan-sync.js', 'vlan-sync.js', 'staff-portals.js',
           'public', 'deploy', 'docs', 'tools', 'test', 'README.md', '.gitignore', '.gitattributes'}
CORE_FILES = ('public/admin.html', 'public/admin.js', 'public/portal.html', 'public/portal.css', 'public/app.js', 'tools/retired-isp.js')
RETIRED_RADIUS_UNITS = ('vendo-radius-worker.service', 'vendo-radius.service', 'vendo-radius-install.service')
SNAPSHOT_UNITS = UNIT_FILES + list(RETIRED_RADIUS_UNITS)
STATIC_REFERENCES = {'integrations/mikrotik-billing/public/data/' + name for name in ('network-device-library-source.txt', 'network-device-library.json', 'pole-barangays-LICENSE.txt', 'pole-barangays.geojson')}


def validate_core_assets(stage):
    for name in CORE_FILES:
        source = stage / name
        if source.is_symlink() or not source.is_file() or not 0 < source.stat().st_size <= 10000000:
            raise ValueError('Release is missing a valid required Vendo asset: ' + name)


def retirement_manifest(stage):
    manifest = stage / 'deploy/debian/retired-isp-files.json'
    if manifest.is_symlink(): raise ValueError('Retirement manifest cannot be a symlink.')
    if not manifest.exists(): return []
    if manifest.is_symlink() or not manifest.is_file() or manifest.stat().st_size > 1000000:
        raise ValueError('Invalid retired-source manifest.')
    values = json.loads(manifest.read_text(encoding='utf-8'))
    if not isinstance(values, list) or len(values) > 10000 or any(not isinstance(v, str) for v in values) or len(values) != len(set(values)):
        raise ValueError('Invalid retired-source manifest.')
    extra = {'public/print-documents.js', 'tools/erp-qa-fixture.cjs'}
    allowed = ('erp/', 'integrations/', 'deploy/erpnext/', 'tools/isp-', 'tools/payment-providers/', 'public/isp-')
    retired_units = {'deploy/debian/' + n for n in RETIRED_RADIUS_UNITS} | {'deploy/debian/install-radius.sh'}
    protected = {'data', 'config', 'backups', 'uploads', 'node_modules', 'logs', 'tmp', 'output', 'firmware', '.git'}
    result = []
    for value in values:
        if not value or '\\' in value or any(ord(c) < 32 for c in value):
            raise ValueError('Unsafe retired-source path.')
        relative = PurePosixPath(value)
        if relative.is_absolute() or '..' in relative.parts or relative.as_posix() != value or any(p.startswith('.env') for p in relative.parts):
            raise ValueError('Unsafe retired-source path.')
        if any(p in protected for p in relative.parts) and value not in STATIC_REFERENCES:
            raise ValueError('Runtime files cannot be retired by an update.')
        if relative.suffix.lower() in {'.db', '.sqlite', '.sqlite3', '.key', '.pem', '.log'}:
            raise ValueError('Runtime files cannot be retired by an update.')
        if not (value.startswith(allowed) or value in extra or value in retired_units or value in {'public/customer.html', 'public/customer.js', 'public/customer.css'}):
            raise ValueError('Path is outside the retired source families.')
        if (stage / value).exists() or (stage / value).is_symlink():
            raise ValueError('A release file is also listed as retired.')
        result.append(value)
    return result


def regular_source(root, relative):
    parsed = PurePosixPath(relative)
    if parsed.is_absolute() or '..' in parsed.parts or parsed.as_posix() != relative or '\\' in relative:
        raise ValueError('Unsafe retired-source target.')
    if root.is_symlink(): raise ValueError('Source root cannot be a symlink.')
    current = root
    for part in PurePosixPath(relative).parts:
        current = current / part
        if current.is_symlink(): raise ValueError('Retirement cannot follow source symlinks.')
    if current.exists() and not stat.S_ISREG(current.stat().st_mode):
        raise ValueError('Only regular source files may be retired.')
    return current


def retire_source(paths, backup):
    records = []
    # Validate all targets and their matching archived originals before unlinking.
    for relative in paths:
        target = regular_source(APP, relative)
        archived = regular_source(backup / 'source', relative)
        if not target.exists(): continue
        if not archived.is_file(): raise ValueError('Retired source has no archived original.')
        digest = hashlib.sha256(target.read_bytes()).hexdigest()
        if digest != hashlib.sha256(archived.read_bytes()).hexdigest():
            raise ValueError('Source changed after its safety backup.')
        records.append({'path': relative, 'sha256': digest, 'size': target.stat().st_size})
    archive = backup / 'retired-files.json'
    with open(archive, 'x', encoding='utf-8') as stream:
        json.dump({'source_backup': 'source', 'files': records}, stream)
        stream.flush()
        os.fsync(stream.fileno())
    archive.chmod(0o600)
    for item in records:
        target = regular_source(APP, item['path'])
        target.unlink()
        parent = target.parent
        while parent != APP:
            try: parent.rmdir()
            except OSError: break  # Never recursively remove local-only files.
            parent = parent.parent
    return records


def radius_dependencies(env):
    exists = run(['psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', "SELECT to_regclass('public.settings') IS NOT NULL"], env=env).strip()
    if exists == b't':
        raw = run(['psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', "SELECT value FROM settings WHERE key='network_subscriber_server'"], env=env).strip()
        config = json.loads(raw) if raw else {}
        if not isinstance(config, dict) or config.get('radius_auth', False) is not False:
            raise ValueError('Disable subscriber RADIUS authentication before retiring ISP services.')
    column = run(['psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', "SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='subscriber_accounts' AND column_name='radius_only')"], env=env).strip()
    if column == b't':
        count = run(['psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', 'SELECT count(*) FROM subscriber_accounts WHERE radius_only AND enabled'], env=env)
        if int(count.strip()) > 0: raise ValueError('Disable RADIUS-only subscriber accounts before retiring ISP services.')


def radius_state():
    result = {}
    for unit in RETIRED_RADIUS_UNITS:
        load = subprocess.run(['systemctl', 'show', unit, '--property=LoadState', '--value'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
        if load.stdout.strip() == b'not-found': continue
        if load.returncode or not load.stdout.strip():
            raise ValueError('Unable to inspect retired RADIUS services safely.')
        result[unit] = {'enabled': subprocess.run(['systemctl', 'is-enabled', '--quiet', unit], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10).returncode == 0,
                        'active': subprocess.run(['systemctl', 'is-active', '--quiet', unit], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10).returncode == 0}
    return result


def restore_radius(job):
    for unit, state in job.get('retired_radius', {}).items():
        if unit not in RETIRED_RADIUS_UNITS: raise ValueError('Unexpected retired unit in recovery intent.')
        run(['systemctl', 'enable' if state['enabled'] else 'disable', unit])
        run(['systemctl', 'start' if state['active'] else 'stop', unit])


def atomic(file, value):
    temporary = file.with_suffix('.tmp')
    with open(temporary, 'w', encoding='utf8') as stream:
        json.dump(value, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.chmod(temporary, 0o640)
    os.chown(temporary, 0, grp.getgrnam('vendo').gr_gid)
    os.replace(temporary, file)
    directory = os.open(file.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def report(job, phase, progress, message, **extra):
    value = dict(id=job['id'], commit=job['commit'], phase=phase, progress=progress,
                 message=message, updated_at=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), **extra)
    atomic(STATE / 'status' / (job['id'] + '.json'), value)
    atomic(STATE / 'status/latest.json', value)


def run(args, **kwargs):
    # Never expose command output: configuration and DB URLs can contain secrets.
    return subprocess.run(args, check=True, timeout=kwargs.pop('timeout', 120),
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kwargs).stdout


def download(url, target=None, limit=150000000):
    request = urllib.request.Request(url, headers={'User-Agent': 'VendoOS-Updater', 'Accept': 'application/vnd.github+json'})
    with urllib.request.urlopen(request, timeout=30) as response:
        output = bytearray()
        stream = open(target, 'wb') if target else None
        try:
            size = 0
            while True:
                chunk = response.read(65536)
                if not chunk:
                    break
                size += len(chunk)
                if size > limit:
                    raise ValueError('GitHub download exceeds allowed size.')
                if stream:
                    stream.write(chunk)
                else:
                    output.extend(chunk)
            return bytes(output)
        finally:
            if stream:
                stream.close()


def extract(archive, destination, commit):
    """No links, special files, traversal, runtime data or firmware are installed."""
    expected = 'UBUNTU-VENDO-' + commit
    files, size = [], 0
    with tarfile.open(archive) as package:
        members = package.getmembers()
        if len(members) > 30000:
            raise ValueError('Too many archive entries.')
        for member in members:
            name = PurePosixPath(member.name)
            if name.is_absolute() or '..' in name.parts or not name.parts or name.parts[0] != expected:
                raise ValueError('Unsafe release archive path.')
            if not (member.isfile() or member.isdir()):
                raise ValueError('Archive links and special files are forbidden.')
            if len(name.parts) < 2 or name.parts[1] not in ALLOWED:
                continue
            if len(name.parts) > 2 and name.parts[1:3] == ('deploy', 'erpnext'):
                continue
            relative = Path(*name.parts[1:])
            target = destination / relative
            size += member.size
            if size > 400000000:
                raise ValueError('Expanded release is too large.')
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with package.extractfile(member) as source, open(target, 'xb') as output:
                    shutil.copyfileobj(source, output)
                target.chmod(0o755 if relative.suffix == '.sh' else 0o644)
                files.append(relative.as_posix())
    for required in ['server.js', 'system-updates.js', 'package-lock.json', 'deploy/debian/github-update.py'] + ['deploy/debian/' + unit for unit in UNIT_FILES]:
        if required not in files:
            raise ValueError('Release is missing required updater/application files.')
    validate_core_assets(destination)
    retirement_manifest(destination)
    return files


def configuration():
    config = {}
    for line in Path('/etc/debian-vendoos/vendo.env').read_text().splitlines():
        parts = shlex.split(line, comments=True)
        if parts and '=' in parts[0]:
            key, value = parts[0].split('=', 1)
            config[key] = value
    database = urlparse(config.get('DATABASE_URL', ''))
    if database.scheme not in ('postgres', 'postgresql'):
        raise ValueError('PostgreSQL configuration is required.')
    env = dict(os.environ)
    for key in list(env):
        if key.startswith('PG'):
            del env[key]
    query = parse_qs(database.query)
    env.update(PGDATABASE=unquote(database.path.lstrip('/')), PGHOST=query.get('host', [database.hostname or '/var/run/postgresql'])[0], PGCONNECT_TIMEOUT='5')
    if database.port:
        env['PGPORT'] = str(database.port)
    if database.username:
        env['PGUSER'] = unquote(database.username)
    if database.password:
        env['PGPASSWORD'] = unquote(database.password)
    for key in ('sslmode', 'sslrootcert', 'sslcert', 'sslkey'):
        if key in query:
            env['PG' + key.upper()] = query[key][0]
    return config, env


def active_coins(env):
    result = run(['psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', "SELECT count(*) FROM coin_sessions WHERE status='open' AND lease_expires_at::timestamptz>clock_timestamp()"], env=env)
    return int(result.strip()) > 0


def active_network_change(env):
    exists=run(['psql','-XAt','-v','ON_ERROR_STOP=1','-c',"SELECT to_regclass('public.network_changes') IS NOT NULL"],env=env)
    if exists.strip()!=b't':return False
    result=run(['psql','-XAt','-v','ON_ERROR_STOP=1','-c',"SELECT count(*) FROM network_changes WHERE state IN ('saving','applying','awaiting_confirmation','rolling_back','rollback_failed')"],env=env)
    return int(result.strip())>0


def clear_pause(job):
    pause = Path(job['pause'])
    if pause.exists() and pause.read_text() == job['id']:
        pause.unlink()


def healthy(port):
    for _ in range(45):
        try:
            with urllib.request.urlopen('http://127.0.0.1:' + str(port) + '/health', timeout=2) as response:
                if response.status == 200:
                    run(['systemctl', 'is-active', '--quiet'] + SERVICES, timeout=10)
                    time.sleep(3)
                    run(['systemctl', 'is-active', '--quiet'] + SERVICES, timeout=10)
                    return
        except Exception:
            time.sleep(1)
    raise RuntimeError('Controller health check failed.')


def verify_vendo(port):
    """Verify core assets and retired read-only endpoints on the local service."""
    validate_core_assets(APP)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    routes = [('/admin', 'public/admin.html', 'text/html'),
              ('/assets/admin.js', 'public/admin.js', 'text/javascript'),
              ('/assets/portal.css', 'public/portal.css', 'text/css'),
              ('/assets/app.js', 'public/app.js', 'text/javascript')]
    for route, filename, mime in routes:
        url = 'http://127.0.0.1:' + str(port) + route
        expected = (APP / filename).read_bytes()
        with opener.open(url, timeout=5) as response:
            if response.status != 200 or response.geturl() != url or response.headers.get_content_type() != mime or response.read(len(expected) + 1) != expected:
                raise RuntimeError('Installed Vendo asset check failed: ' + route)
    with opener.open('http://127.0.0.1:' + str(port) + '/', timeout=5) as response:
        if response.status != 200 or response.headers.get_content_type() != 'text/html' or b'coinModal' not in response.read(1000000):
            raise RuntimeError('Installed coin portal check failed.')
    for route in ('/isp', '/erp', '/isp-billing', '/customer', '/api/admin/isp/snapshot', '/api/customer/summary', '/api/gateway/sync', '/api/erpnext-bridge/v1/request'):
        try:
            response = opener.open('http://127.0.0.1:' + str(port) + route, timeout=5)
            response.close()
        except urllib.error.HTTPError as error:
            status = error.code
            error.close()
            if status == 410: continue
        raise RuntimeError('Retired route did not return 410: ' + route)


def rollback(job):
    report(job, 'rolling_back', 90, 'Restoring the previous application after an interrupted or failed update.')
    if subprocess.run(['systemctl','is-active','--quiet','vendo-network-monitor.service']).returncode == 0:
        run(['systemctl','stop','vendo-network-monitor.service'])
    if (UNITS/'vendo-streaming-dns.service').exists():
        run(['systemctl','stop','vendo-streaming-dns.service'])
    if (UNITS/'vendo-subscriber-worker.service').exists():
        run(['systemctl','stop','vendo-subscriber-worker.service'])
    run(['systemctl', 'stop'] + SERVICES)
    if job.get('changed'):
        run(['rsync', '-a', '--delete', '--exclude=data', '--exclude=backups', '--exclude=firmware', str(Path(job['backup']) / 'source') + '/', str(APP) + '/'], timeout=180)
        for unit in SNAPSHOT_UNITS:
            source = Path(job['backup']) / 'units' / unit
            if source.exists():
                shutil.copy2(source, UNITS / unit)
    run(['systemctl', 'daemon-reload'])
    run(['systemctl', 'start'] + SERVICES)
    healthy(job['port'])
    restore_radius(job)
    if (APP/'tools/subscriber-worker.js').exists() and (UNITS/'vendo-subscriber-worker.service').exists():
        run(['systemctl','start','vendo-subscriber-worker.service'])
    elif (UNITS/'vendo-subscriber-engine.service').exists():
        run(['systemctl','stop','vendo-subscriber-engine.service'])
    if (APP/'tools/network-monitor.js').exists() and (UNITS/'vendo-network-monitor.service').exists():
        run(['systemctl','start','vendo-network-monitor.service'])
    clear_pause(job)
    if job.get('recovery_timer'):
        run(['systemctl', 'start', 'vendo-recovery.timer'])
    report(job, 'failed', 100, 'Update failed. Previous application restored. PostgreSQL safety backup retained.', backup=job.get('database_backup'))
    (STATE / 'recovery.json').unlink(missing_ok=True)


def perform(job):
    journal = STATE / 'recovery.json'
    try:
        report(job, 'checking', 5, 'Verifying the requested GitHub commit.')
        latest = json.loads(download(f'https://api.github.com/repos/{REPO}/git/ref/heads/main', limit=100000))
        if latest.get('object', {}).get('sha') != job['commit']:
            raise ValueError('GitHub main changed. Check for updates again.')
        config, env = configuration()
        radius_dependencies(env)
        job.update(pause=str(Path(config.get('DATA_DIR', '/var/lib/debian-vendoos')) / 'postgres-cutover.pause'), port=int(config.get('PORT', '3080')))
        if active_network_change(env):
            raise ValueError('Confirm or roll back the pending network change before updating.')
        if active_coins(env):
            raise ValueError('Coin insertion is active. Try updating after it finishes.')
        with tempfile.TemporaryDirectory(prefix='vendo-update-') as temporary:
            temp = Path(temporary)
            archive, stage = temp / 'release.tgz', temp / 'source'
            stage.mkdir()
            report(job, 'downloading', 12, 'Downloading the pinned release from GitHub.')
            download(f'https://codeload.github.com/{REPO}/tar.gz/{job["commit"]}', archive)
            files = extract(archive, stage, job['commit'])
            package = json.loads((stage / 'package.json').read_text())
            if not re.fullmatch(r'\d+\.\d+\.\d+(?:[-+][\w.-]+)?', package.get('version', '')):
                raise ValueError('Release version is invalid.')
            validate_core_assets(stage)
            retired = retirement_manifest(stage)
            report(job, 'validating', 25, 'Checking application syntax and preparing production dependencies.')
            for source in list(stage.glob('*.js')) + list((stage / 'public').glob('*.js')) + list((stage / 'tools').glob('*.js')):
                run(['/usr/local/bin/node', '--check', str(source)])
            run(['npm', 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--cache=' + str(temp / 'npm-cache')], cwd=stage, timeout=300)
            for source in (stage / 'deploy').rglob('*.sh'):
                run(['bash', '-n', str(source)])
            # The root service uses umask 0027. Installed source must remain
            # readable by the unprivileged controller, including npm packages.
            stage.chmod(0o755)
            for source in stage.rglob('*'):
                if not source.is_symlink():
                    source.chmod(0o755 if source.is_dir() or source.stat().st_mode & 0o111 else 0o644)
            backup = BACKUPS / ('github-' + job['id'])
            backup.mkdir(mode=0o700)
            job.update(backup=str(backup), changed=False)
            report(job, 'backing_up', 42, 'Saving the previous application and service definitions.')
            shutil.copytree(APP, backup / 'source', symlinks=True, ignore=shutil.ignore_patterns('.git', 'data', 'backups', '.pio', '__pycache__'))
            (backup / 'units').mkdir()
            for unit in SNAPSHOT_UNITS:
                if (UNITS / unit).exists():
                    shutil.copy2(UNITS / unit, backup / 'units' / unit)
            if active_network_change(env):
                raise ValueError('Network changes became active. Finish them before updating.')
            if active_coins(env):
                raise ValueError('Coin insertion became active. No application files were changed.')
            if Path(job['pause']).exists():
                raise ValueError('Another maintenance operation is active. Try again later.')
            radius_dependencies(env)
            job['retired_radius'] = radius_state()
            # Write durable recovery intent before pausing/stopping any service.
            job['recovery_timer'] = subprocess.run(['systemctl', 'is-active', '--quiet', 'vendo-recovery.timer']).returncode == 0
            atomic(journal, job)
            run(['systemctl', 'stop', 'vendo-recovery.timer', 'vendo-recovery.service'])
            with open(job['pause'], 'x') as pause:
                pause.write(job['id'])
            if subprocess.run(['systemctl','is-active','--quiet','vendo-network-monitor.service']).returncode == 0:
                run(['systemctl','stop','vendo-network-monitor.service'])
            if (UNITS/'vendo-streaming-dns.service').exists():
                run(['systemctl','stop','vendo-streaming-dns.service'])
            if (UNITS/'vendo-subscriber-worker.service').exists():
                run(['systemctl','stop','vendo-subscriber-worker.service'])
            run(['systemctl', 'stop'] + SERVICES)
            radius_dependencies(env)
            for unit in job['retired_radius']:
                run(['systemctl', 'disable', '--now', unit])
            radius_dependencies(env)
            if (UNITS/'vendo-acs-reconcile.service').exists():
                run(['systemctl','stop','vendo-acs-reconcile.service'])
            if active_coins(env):
                raise ValueError('Coin insertion started before maintenance. Update cancelled.')
            dump = BACKUPS / ('github-' + job['id'] + '.dump')
            run(['pg_dump', '--format=custom', '--file=' + str(dump)], env=env, timeout=180)
            dump.chmod(0o640)
            os.chown(dump, 0, grp.getgrnam('vendo').gr_gid)
            job.update(database_backup=dump.name, changed=True)
            atomic(journal, job)
            report(job, 'installing', 65, 'Installing application files. The admin page will reconnect after restart.')
            retire_source(retired, backup)
            # Only allowlisted source is overlaid; firmware, uploads and env stay in place.
            run(['rsync', '-a', str(stage) + '/', str(APP) + '/'], timeout=180)
            run(['rsync', '-a', '--delete', str(stage / 'node_modules') + '/', str(APP / 'node_modules') + '/'], timeout=120)
            for unit in UNIT_FILES:
                shutil.copy2(stage / 'deploy/debian' / unit, UNITS / unit)
            atomic(APP / '.release.json', dict(repo=REPO, commit=job['commit'], version=package['version']))
            run(['systemctl', 'daemon-reload'])
            run(['systemctl', 'start'] + SERVICES)
            report(job, 'verifying', 85, 'Waiting for controller and network services to become healthy.')
            healthy(job['port'])
            verify_vendo(job['port'])
            run(['systemctl','enable','--now','vendo-network-monitor.service'])
            run(['systemctl','enable','--now','vendo-subscriber-worker.service'])
            clear_pause(job)
            if job.get('recovery_timer'):
                run(['systemctl', 'start', 'vendo-recovery.timer'])
            report(job, 'complete', 100, 'Update installed and health checks passed.', version=package['version'], backup=dump.name)
            journal.unlink()
    except Exception as error:
        if journal.exists():
            try:
                rollback(job)
            except Exception:
                report(job, 'rollback_failed', 100, 'Automatic recovery needs administrator attention. Backups and maintenance guard retained.')
                raise
        else:
            command = Path(str(error.cmd[0])).name if isinstance(error, (subprocess.CalledProcessError, subprocess.TimeoutExpired)) and isinstance(error.cmd, list) else None
            safe = str(error) if isinstance(error, ValueError) else ('Preparation failed' + (' while running ' + command if command else '') + '. No application changes were installed. Check server internet access and updater service logs.')
            report(job, 'failed', 100, safe)


def main():
    if os.geteuid() != 0:
        raise SystemExit('Run through the root update service.')
    with open('/run/vendoos-deployment.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        recovery = STATE / 'recovery.json'
        if recovery.exists():
            rollback(json.loads(recovery.read_text()))
        # A crash before maintenance may leave a claimed request. Replay validation safely.
        for request in sorted((STATE / 'pending').glob('*.request')) + sorted(PROCESSING.glob('*.request')) + sorted(REQUESTS.glob('*.request')):
            if not re.fullmatch(r'[a-f0-9]{32}\.request', request.name):
                request.unlink(missing_ok=True)
                continue
            if request.parent == REQUESTS:
                claimed = PROCESSING / request.name
                os.replace(request, claimed)
                request = claimed
            try:
                info = request.lstat()
                expected_uid = 0 if request.parent == STATE / 'pending' else pwd.getpwnam('vendo').pw_uid
                if not stat.S_ISREG(info.st_mode) or info.st_size > 4096 or info.st_uid != expected_uid:
                    continue
                job = json.loads(request.read_text())
                if job.get('id') != request.stem or not re.fullmatch(r'[a-f0-9]{40}', job.get('commit', '')):
                    continue
                previous = STATE / 'status' / (job['id'] + '.json')
                if previous.exists() and json.loads(previous.read_text()).get('phase') in ('complete', 'failed'):
                    continue
                durable = STATE / 'pending' / request.name
                if request != durable:
                    atomic(durable, {key: job[key] for key in ('id', 'commit')})
                perform(job)
                durable.unlink(missing_ok=True)
            finally:
                request.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
