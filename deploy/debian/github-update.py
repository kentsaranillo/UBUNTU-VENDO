#!/usr/bin/env python3
"""Root-only, fixed-repository updater. No commands or URLs come from requests."""
import fcntl
from datetime import datetime, timezone
import grp
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import select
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
DEPLOYMENT_LOCK = Path('/run/vendoos-deployment.lock')
UNITS = Path('/etc/systemd/system')
SERVICES = ['debian-vendoos', 'vendo-access-sync', 'vendo-vlan-sync', 'vendo-multiwan']
UNIT_FILES = [name + '.service' for name in SERVICES] + ['vendo-dnsmasq.service', 'vendo-update.service', 'vendo-update.path', 'vendo-remote.service', 'vendo-remote.path', 'vendo-remote.timer', 'vendo-network-monitor.service', 'vendo-acs-reconcile.service', 'vendo-streaming-dns.service', 'vendo-network.service', 'vendo-firewall.service', 'vendo-subscriber-worker.service', 'vendo-subscriber-engine.service', 'vendo-subscriber-install.service', 'vendo-restore.service', 'vendo-restore.path', 'kingsos-operations.service', 'kingsos-operations.path', 'kingsos-operations.timer']
ALLOWED = {'install.sh', 'server.js', 'system-updates.js', 'postgres-db.js', 'postgres-network.js',
           'postgres-reads.js', 'postgres-schema.js', 'postgres-finance.js', 'postgres-store.js',
           'coin-updates.js', 'interface-telemetry.js', 'package.json', 'package-lock.json',
           'access-sync.js', 'multiwan-sync.js', 'vlan-sync.js', 'staff-portals.js',
           'public', 'client', 'deploy', 'docs', 'tools', 'test', 'README.md', '.gitignore', '.gitattributes'}
CORE_FILES = ('public/admin.html', 'public/admin.js', 'public/portal.html', 'public/portal.css', 'public/app.js', 'tools/retired-isp.js')
RETIRED_RADIUS_UNITS = ('vendo-radius-worker.service', 'vendo-radius.service', 'vendo-radius-install.service')
SNAPSHOT_UNITS = UNIT_FILES + list(RETIRED_RADIUS_UNITS)
STATIC_REFERENCES = {'integrations/mikrotik-billing/public/data/' + name for name in ('network-device-library-source.txt', 'network-device-library.json', 'pole-barangays-LICENSE.txt', 'pole-barangays.geojson')}
CONFIG = Path('/etc/debian-vendoos/vendo.env')
OPERATIONS_TMPFILES = Path('/etc/tmpfiles.d/kingsos-operations.conf')
OPERATIONS_STATE = Path('/var/lib/kingsos-operations')
OPERATIONS_REQUESTS = Path('/run/debian-vendoos/operations-requests')
OPERATIONS_FILES = ('tools/system-rehearsal.py', 'tools/recovery-system.py', 'test/fixtures/system-rehearsal/runner.cjs', 'deploy/debian/kingsos-operations-tmpfiles.conf')
SAFE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
OPERATIONS_TOOLS = ('unshare', 'mount', 'findmnt', 'ip', 'nft', 'dnsmasq', 'busybox', 'curl', 'openssl', 'node', 'python3', 'runuser', 'psql', 'pg_dump', 'pg_restore')
POSTGRES_BIN_ROOT = Path('/usr/lib/postgresql')
# These parsers normalize physical CRLF line endings. Shell/configuration files
# and opaque assets remain byte-sensitive (CRLF changes Linux shell syntax).
PARSER_TEXT_SUFFIXES = {'.js', '.cjs', '.mjs', '.json', '.html', '.htm', '.css', '.svg', '.xml', '.py'}
RUNTIME_TABLES = {'admin_sessions', 'events', 'network_telemetry', 'network_worker_state', 'subscriber_runtime', 'system_incidents', 'coin_trace_events'}
VOLATILE_COLUMNS = {'machines': {'last_seen_at', 'ip_address', 'updated_at', 'last_status_json'},
                    'access_entitlements': {'bytes_in', 'bytes_out'}}
SERVICE_ROOTS = {'debian-vendoos.service': 'server.js', 'vendo-access-sync.service': 'access-sync.js',
                 'vendo-vlan-sync.service': 'vlan-sync.js', 'vendo-multiwan.service': 'multiwan-sync.js',
                 'vendo-network-monitor.service': 'tools/network-monitor.js',
                 'vendo-streaming-dns.service': 'tools/streaming-dns.js',
                 'vendo-subscriber-worker.service': 'tools/subscriber-worker.js',
                 'vendo-acs-reconcile.service': 'tools/tr069-ingress-worker.js'}
PROTECTED_SERVICES = sorted(set(SNAPSHOT_UNITS) | set(SERVICE_ROOTS) | {
    'postgresql.service', 'vendo-hostapd.service', 'vendo-acs-cwmp.service',
    'vendo-acs-nbi.service', 'vendo-acs-mongodb.service', 'vendo-acs-https.service',
    'vendo-backup.service', 'vendo-recovery.service'})


class DatabaseGuard:
    """Hold the existing coordinator and coin-start advisory locks in one session."""
    def __init__(self, env):
        self.process = subprocess.Popen(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1'], env=env,
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.buffer = b''
        self.coordinator = False

    def sql(self, statement):
        marker = ('kingsos_' + os.urandom(12).hex()).encode()
        self.process.stdin.write(statement.encode() + b';\n\\echo ' + marker + b'\n')
        self.process.stdin.flush()
        deadline = time.monotonic() + 30
        while b'\n' + marker + b'\n' not in b'\n' + self.buffer:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([self.process.stdout], [], [], max(remaining, 0))[0]:
                raise RuntimeError('Database maintenance guard timed out.')
            chunk = os.read(self.process.stdout.fileno(), 65536)
            if not chunk: raise RuntimeError('Database maintenance guard disconnected.')
            self.buffer += chunk
        answer, self.buffer = (b'\n' + self.buffer).split(b'\n' + marker + b'\n', 1)
        return answer.decode().strip()

    def acquire(self):
        # Do not wait indefinitely behind an apply or an already-starting coin session.
        if self.sql('SELECT pg_try_advisory_lock(76192022)') != 't':
            raise ValueError('A network worker is applying changes. Try updating again shortly.')
        self.coordinator = True
        if self.sql('SELECT pg_try_advisory_lock(76192023)') != 't':
            raise ValueError('Coin insertion is starting. Try updating after it finishes.')

    def reacquire_coordinator(self):
        if self.coordinator: return
        for attempt in range(100):
            if self.sql('SELECT pg_try_advisory_lock(76192022)') == 't':
                self.coordinator = True
                return
            time.sleep(0.1)
        raise RuntimeError('Network coordinator is busy; source recovery remains guarded.')

    def release_coordinator(self):
        if self.coordinator:
            self.sql('SELECT pg_advisory_unlock(76192022)')
            self.coordinator = False

    def close(self):
        if self.process.poll() is None:
            self.process.stdin.close()
            try: self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        self.process.stdout.close()


def file_hash(file):
    digest = hashlib.sha256()
    with open(file, 'rb') as stream:
        for chunk in iter(lambda: stream.read(65536), b''): digest.update(chunk)
    return digest.hexdigest()


def directory_bytes(directory):
    total = 0
    for parent, directories, files in os.walk(directory, followlinks=False):
        directories[:] = [name for name in directories if not (Path(parent) / name).is_symlink()]
        total += sum((Path(parent) / name).stat().st_size for name in files if not (Path(parent) / name).is_symlink())
    return total


def ensure_space(directory, required):
    usage = shutil.disk_usage(directory)
    reserve = max(256 * 1024**2, usage.total // 50)
    if usage.free - required < reserve:
        raise ValueError('Insufficient safe update staging space. Free unused caches first; existing records and recovery files were not removed.')


def database_size(env):
    value = run(['psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', 'SELECT pg_database_size(current_database())'], env=env).strip()
    if not value.isdigit(): raise ValueError('Unable to estimate the PostgreSQL safety backup size.')
    return int(value)


def fsync_tree(root):
    for directory, _, files in os.walk(root, topdown=False):
        for name in files:
            source = Path(directory) / name
            if source.is_symlink(): continue
            with open(source, 'rb') as stream: os.fsync(stream.fileno())
        descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try: os.fsync(descriptor)
        finally: os.close(descriptor)
    descriptor = os.open(root.parent, os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(descriptor)
    finally: os.close(descriptor)


def sync_file(file):
    with open(file, 'rb') as stream: os.fsync(stream.fileno())
    descriptor = os.open(file.parent, os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(descriptor)
    finally: os.close(descriptor)


def remove_journal():
    journal = STATE / 'recovery.json'
    journal.unlink(missing_ok=True)
    descriptor = os.open(STATE, os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(descriptor)
    finally: os.close(descriptor)


def operations_ready():
    for directory in (OPERATIONS_STATE, OPERATIONS_REQUESTS, OPERATIONS_TMPFILES.parent):
        if directory.is_symlink() or not directory.is_dir():
            raise ValueError('Operations worker bootstrap is required. Install its directories, tmpfiles and updated updater unit through a guarded maintenance deployment first.')
        try:
            with tempfile.TemporaryFile(dir=directory) as stream:
                stream.write(b'kingsos updater readiness')
                stream.flush()
        except OSError:
            raise ValueError('The updater sandbox needs the Operations worker bootstrap before this release can be installed.') from None
    missing = [name for name in OPERATIONS_TOOLS if not shutil.which(name, path=SAFE_PATH)]
    if missing:
        raise ValueError('Local test/recovery prerequisites are missing: ' + ', '.join(missing) + '. Install these fixed tools through maintenance package setup before updating.')
    postgres_ready = any(re.fullmatch(r'[0-9]{1,2}', version.name) and int(version.name) >= 15
                         and all((version / 'bin' / tool).is_file() and os.access(version / 'bin' / tool, os.X_OK)
                                 for tool in ('initdb', 'pg_ctl', 'createuser', 'createdb'))
                         for version in POSTGRES_BIN_ROOT.glob('*'))
    if not postgres_ready:
        raise ValueError('Local test/recovery prerequisites need PostgreSQL server tools version 15 or newer. Prepare them before updating; no services were stopped.')
    try: run(['python3', '-c', 'from cryptography.fernet import Fernet'])
    except subprocess.CalledProcessError:
        raise ValueError('Install python3-cryptography before updating the recovery worker.') from None


def source_equal(relative, before, after):
    if file_hash(before) == file_hash(after): return True
    if PurePosixPath(relative).suffix.lower() not in PARSER_TEXT_SUFFIXES: return False
    old, new = before.read_bytes(), after.read_bytes()
    if b'\0' in old or b'\0' in new: return False
    try:
        old.decode('utf-8')
        new.decode('utf-8')
    except UnicodeDecodeError: return False
    return old.replace(b'\r\n', b'\n') == new.replace(b'\r\n', b'\n')


def source_delta(stage, files):
    return sorted(name for name in files if not regular_source(APP, name).exists()
                  or not source_equal(name, APP / name, stage / name))


def production_dependency_signature(root):
    """The locked npm --omit=dev tree, without release/build-only metadata.

    Modern npm marks dev-only packages with dev=true. devOptional instead
    includes a non-dev optional path, so omitting that record would be unsafe.
    https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json/#packages
    """
    package = json.loads((root / 'package.json').read_text())
    lock = json.loads((root / 'package-lock.json').read_text())
    if not isinstance(package, dict) or not isinstance(lock, dict) or lock.get('lockfileVersion') not in (2, 3):
        raise ValueError('Unsupported dependency lock format')
    packages = lock.get('packages')
    if not isinstance(packages, dict) or not isinstance(packages.get(''), dict):
        raise ValueError('Missing locked root package')
    declarations = ('dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta')

    def mapping(record, key):
        value = record.get(key, {})
        if not isinstance(value, dict): raise ValueError('Invalid dependency declaration')
        if key != 'peerDependenciesMeta' and any(not isinstance(v, str) for v in value.values()):
            raise ValueError('Invalid dependency specifier')
        if key == 'peerDependenciesMeta' and any(not isinstance(v, dict) or
                ('optional' in v and type(v['optional']) is not bool) for v in value.values()):
            raise ValueError('Invalid optional peer classification')
        return value

    # Even two identically stale locks must not make a manifest mismatch a no-op.
    if any(mapping(package, key) != mapping(packages[''], key) for key in declarations + ('devDependencies',)):
        raise ValueError('Manifest and lock production declarations disagree')
    root_keys = declarations + ('overrides', 'bundleDependencies', 'bundledDependencies', 'engines', 'os', 'cpu', 'libc', 'workspaces')
    manifest = {key: mapping(package, key) if key in declarations else package.get(key) for key in root_keys}
    locked_root = {key: mapping(packages[''], key) if key in declarations else packages[''].get(key)
                   for key in root_keys if key != 'overrides'}
    records = {}
    for location, descriptor in packages.items():
        if location == '': continue
        if not isinstance(location, str) or not isinstance(descriptor, dict):
            raise ValueError('Invalid locked package')
        if any(key in descriptor and type(descriptor[key]) is not bool for key in ('dev', 'optional', 'devOptional', 'peer', 'link')):
            raise ValueError('Invalid locked package classification')
        if descriptor.get('dev') and not descriptor.get('devOptional'): continue
        value = {key: item for key, item in descriptor.items()
                 if key not in ('dev', 'devOptional', 'devDependencies', 'license', 'funding', 'deprecated', 'optional', 'peer')}
        # Adding/removing a dev path to an unchanged production optional package
        # changes optional <-> devOptional, but not the production installation.
        value['optional'] = bool(descriptor.get('optional') or descriptor.get('devOptional'))
        value['peer'] = bool(descriptor.get('peer'))
        records[location] = value

    def resolve(location, name):
        if not isinstance(name, str) or not re.fullmatch(r'(?:@[^/\s]+/)?[^/\s]+', name) or name in ('.', '..'):
            raise ValueError('Invalid package name')
        parent = PurePosixPath(location)
        while True:
            if parent.name != 'node_modules':
                candidate = (parent / 'node_modules' / name).as_posix()
                if candidate in records: return records[candidate]
            if parent == PurePosixPath('.'): return None
            parent = parent.parent

    # Missing or incorrectly dev-marked required production nodes fail closed.
    # Optional dependencies/optional peers may legitimately be absent.
    for location, descriptor in [('', packages[''])] + [(key, packages[key]) for key in records]:
        optional = mapping(descriptor, 'optionalDependencies')
        for name in mapping(descriptor, 'dependencies'):
            if name not in optional and resolve(location, name) is None:
                raise ValueError('Missing locked production dependency')
        peer_meta = mapping(descriptor, 'peerDependenciesMeta')
        for name in mapping(descriptor, 'peerDependencies'):
            metadata = peer_meta.get(name, {})
            if not isinstance(metadata, dict): raise ValueError('Invalid optional peer metadata')
            if not metadata.get('optional') and resolve(location, name) is None:
                raise ValueError('Missing locked production peer')
        if descriptor.get('link') and descriptor.get('resolved') not in records:
            raise ValueError('Missing locked production link target')
    return manifest, locked_root, records


def dependencies_changed(stage):
    if not (APP / 'node_modules').is_dir(): return True
    try: return production_dependency_signature(APP) != production_dependency_signature(stage)
    except (OSError, ValueError, TypeError): return True


def dependencies(root, entry, seen=None):
    """Static local requires, resolved in both old and new source trees."""
    seen = set() if seen is None else seen
    if entry in seen: return seen
    seen.add(entry)
    source = root / entry
    if not source.is_file(): return seen
    for path in re.findall(r"require\(\s*['\"](\.[^'\"]+)['\"]\s*\)", source.read_text(encoding='utf-8', errors='replace')):
        target = source.parent / path
        options = (target, target.with_suffix('.js'), target / 'index.js')
        for option in options:
            try: relative = option.resolve().relative_to(root.resolve()).as_posix()
            except ValueError: continue
            if option.is_file():
                dependencies(root, relative, seen)
                break
    return seen


def affected_services(stage, changed, dependency_change=False):
    changed = set(changed)
    affected = set()
    for service, entry in SERVICE_ROOTS.items():
        if dependency_change or changed & (dependencies(APP, entry) | dependencies(stage, entry)):
            affected.add(service)
    if any(name.startswith('public/') for name in changed): affected.add('debian-vendoos.service')
    for unit in UNIT_FILES:
        if 'deploy/debian/' + unit in changed and unit.endswith('.service') and unit != 'vendo-update.service':
            affected.add(unit)
    # Templates and privileged scripts are executed on demand. Updating their source
    # does not require restarting a healthy WAN, VLAN, DHCP or firewall service.
    return sorted(affected)


def service_states():
    result = {}
    for unit in PROTECTED_SERVICES:
        output = run(['systemctl', 'show', unit, '--property=LoadState,ActiveState,UnitFileState,MainPID,NRestarts'], timeout=10)
        result[unit] = dict(line.split('=', 1) for line in output.decode().splitlines() if '=' in line)
    return result


def backup_manifest(exclude=None):
    result = {}
    if not BACKUPS.exists(): return result
    for root, directories, files in os.walk(BACKUPS, followlinks=False):
        directory = Path(root)
        directories[:] = [name for name in directories if not (exclude and directory / name == exclude)]
        for name in files + [name for name in directories if (directory / name).is_symlink()]:
            target = directory / name
            info = target.lstat()
            result[target.relative_to(BACKUPS).as_posix()] = [info.st_size, stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid, info.st_mtime_ns,
                                                            os.readlink(target) if target.is_symlink() else None]
    return result


def database_records(guard, expected=None):
    quote = lambda value: '"' + value.replace('"', '""') + '"'
    result = {}
    guard.sql('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    try:
        if expected is None:
            tables = json.loads(guard.sql("SELECT coalesce(json_object_agg(table_name,cols),'{}') FROM (SELECT table_name,json_agg(column_name ORDER BY ordinal_position) cols FROM information_schema.columns WHERE table_schema='public' GROUP BY table_name) t"))
            tables = {name: [column for column in columns if column not in VOLATILE_COLUMNS.get(name, set())]
                      for name, columns in tables.items() if name not in RUNTIME_TABLES}
        else: tables = {name: item['columns'] for name, item in expected.items()}
        for name, columns in sorted(tables.items()):
            projection = ','.join(quote(column) for column in columns)
            where = " WHERE key<>'customer_bypass_applied'" if name == 'settings' else ''
            query = ('SELECT json_build_object(\'count\',count(*),\'digest\',md5(coalesce(string_agg(h,\'\' ORDER BY h COLLATE "C"),\'\'))) '
                     'FROM (SELECT md5(row_to_json(r)::text) h FROM (SELECT ' + projection + ' FROM public.' + quote(name) + where + ') r) s')
            result[name] = dict(columns=columns, **json.loads(guard.sql(query)))
    finally: guard.sql('ROLLBACK')
    return result


def canonical_firewall(value):
    """Sort independent table blocks; never sort chains, rules or expressions."""
    if not isinstance(value, dict) or not isinstance(value.get('nftables'), list): return value
    tables = {}
    for row in value['nftables']:
        if not isinstance(row, dict) or len(row) != 1: return value
        kind, body = next(iter(row.items()))
        if not isinstance(body, dict): return value
        family = body.get('family')
        name = body.get('name') if kind == 'table' else body.get('table')
        # Unknown output stays byte/order-sensitive instead of being discarded.
        if not isinstance(family, str) or not isinstance(name, str) or not family or not name: return value
        tables.setdefault((family, name), []).append(row)
    return {**value, 'nftables': [row for key in sorted(tables) for row in tables[key]]}


def network_state():
    def clean(value):
        if isinstance(value, list): return [clean(item) for item in value if not isinstance(item, dict) or 'metainfo' not in item]
        if isinstance(value, dict):
            return {key: clean(item) for key, item in value.items()
                    if key not in {'metainfo', 'handle', 'packets', 'bytes', 'expires', 'valid_life_time', 'preferred_life_time', 'cache'}
                    and not (key == 'elem' and ('timeout' in value.get('flags', []) or value.get('name') in {'allowed_macs', 'accounting_upload', 'accounting_download'}))}
        return value
    result = {name: clean(json.loads(run(command))) for name, command in {
        'addresses': ['ip', '-j', '-4', 'address'], 'routes': ['ip', '-j', '-4', 'route', 'show', 'table', 'all'],
        'rules': ['ip', '-j', 'rule'], 'firewall': ['nft', '-j', 'list', 'ruleset']}.items()}
    result['firewall'] = canonical_firewall(result['firewall'])
    return result


def paid_state(guard):
    records = json.loads(guard.sql("SELECT coalesce(json_agg(json_build_object('id',id,'mac',lower(client_mac),'ip',ip_address,'expires_at',expires_at,'bytes_in',bytes_in,'bytes_out',bytes_out)),'[]') FROM access_entitlements WHERE status='active' AND expires_at IS NOT NULL AND expires_at::timestamptz>clock_timestamp()"))
    sets = {}
    for name in ('allowed_macs', 'accounting_upload', 'accounting_download'):
        response = json.loads(run(['nft', '-j', 'list', 'set', 'inet', 'vendo', name]))
        entries = next((item['set'].get('elem', []) for item in response.get('nftables', []) if 'set' in item), [])
        values = {}
        for raw in entries:
            item = raw.get('elem', raw) if isinstance(raw, dict) else raw
            value = item.get('val') if isinstance(item, dict) else item
            if value is not None:
                counter = item.get('counter', raw.get('counter', {})) if isinstance(item, dict) else {}
                values[str(value).lower()] = int(counter.get('bytes', 0))
        sets[name] = values
    return {'records': records, 'sets': sets}


def preservation_snapshot(guard, backup, expected=None):
    return {'records': database_records(guard, expected and expected['records']),
            'credentials': file_hash(CONFIG), 'backups': backup_manifest(backup),
            'services': service_states(), 'network': network_state(), 'paid': paid_state(guard)}


def verify_preservation(before, after, restart, introduced=()):
    for name in ('records', 'credentials'):
        if before[name] != after[name]: raise RuntimeError('Protected ' + name + ' changed during the update.')
    # Also canonicalize saved pre-fix journals during interrupted recovery.
    network_before = {**before['network'], 'firewall': canonical_firewall(before['network'].get('firewall'))}
    network_after = {**after['network'], 'firewall': canonical_firewall(after['network'].get('firewall'))}
    if network_before != network_after: raise RuntimeError('Protected network changed during the update.')
    for name, value in before['backups'].items():
        if after['backups'].get(name) != value: raise RuntimeError('An existing recovery file changed during the update.')
    for name, value in before['services'].items():
        current = after['services'].get(name)
        if name in introduced and value.get('LoadState') == 'not-found': continue
        if name in restart:
            for field in ('ActiveState', 'UnitFileState', 'NRestarts'):
                if value.get(field) != current.get(field): raise RuntimeError('Service state changed unexpectedly: ' + name)
        elif value != current:
            raise RuntimeError('An unrelated service changed during the update: ' + name)
    current = {str(row['id']): row for row in after.get('paid', {}).get('records', [])}
    for row in before.get('paid', {}).get('records', []):
        # Naturally expired access need not remain in timeout sets.
        if str(row['id']) not in current:
            try:
                expires = datetime.fromisoformat(str(row['expires_at']).replace('Z', '+00:00'))
                if expires.tzinfo is None: expires = expires.replace(tzinfo=timezone.utc)
                if expires.timestamp() <= time.time(): continue
            except (KeyError, ValueError): pass
            raise RuntimeError('An unexpired paid access record disappeared during the update.')
        for field in ('bytes_in', 'bytes_out'):
            if int(current[str(row['id'])][field]) < int(row[field]):
                raise RuntimeError('A paid customer traffic counter decreased during the update.')
        if row['mac'] not in after['paid']['sets']['allowed_macs']:
            raise RuntimeError('A paid customer lost kernel internet access during the update.')
        for name in ('accounting_upload', 'accounting_download'):
            value = before['paid']['sets'][name].get(row['ip'])
            if value is not None and after['paid']['sets'][name].get(row['ip'], -1) < value:
                raise RuntimeError('A paid customer kernel traffic counter decreased during the update.')


def verify_workers(env, restart, since):
    workers = {'vendo-access-sync.service': 'access', 'vendo-vlan-sync.service': 'vlan', 'vendo-multiwan.service': 'wan',
               'vendo-subscriber-worker.service': 'subscriber', 'vendo-acs-reconcile.service': 'acs'}
    for service in restart:
        if service not in workers: continue
        worker = workers[service]
        query = ("SELECT count(*) FROM network_worker_state WHERE worker='" + worker + "' AND error IS NULL "
                 "AND applied_at>=to_timestamp(" + str(since) + ") AND revision=COALESCE((SELECT revision FROM network_changes ORDER BY created_at DESC LIMIT 1),'baseline')")
        for attempt in range(60):
            if run(['psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', query], env=env).strip() == b'1': break
            time.sleep(1)
        else: raise RuntimeError('Updated worker has no fresh successful acknowledgement: ' + worker)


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


def atomic(file, value, private=False):
    temporary = file.with_suffix('.tmp')
    with open(temporary, 'w', encoding='utf8') as stream:
        if private: os.fchmod(stream.fileno(), 0o600)
        json.dump(value, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.chmod(temporary, 0o600 if private else 0o640)
    os.chown(temporary, 0, 0 if private else grp.getgrnam('vendo').gr_gid)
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
    for required in ['server.js', 'system-updates.js', 'package-lock.json', 'deploy/debian/github-update.py'] + ['deploy/debian/' + unit for unit in UNIT_FILES] + list(OPERATIONS_FILES):
        if required not in files:
            raise ValueError('Release is missing required updater/application files.')
    validate_core_assets(destination)
    retirement_manifest(destination)
    return files


def configuration():
    config = {}
    for line in CONFIG.read_text().splitlines():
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
    # An expired open session or pending recovery can still hold unfinalized money.
    result = run(['psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', "SELECT count(*) FROM coin_sessions WHERE status='open' OR coalesce((to_jsonb(coin_sessions)->>'recovery_pending')::integer,0)=1"], env=env)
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


def restore_timers(job):
    timers = job.get('paused_timers', ['vendo-recovery.timer'] if job.get('recovery_timer') else [])
    for unit in timers:
        if unit not in ('vendo-recovery.timer', 'vendo-backup.timer'): raise ValueError('Unexpected timer in recovery intent.')
        run(['systemctl', 'start', unit])


def finish_verified(job, recovery=False):
    """A verified journal is a commit point; never roll it back after clients resume."""
    if recovery:
        release = json.loads((APP / '.release.json').read_text())
        if release.get('commit') != job['commit']: raise RuntimeError('Verified release identity changed; administrator review is required.')
        healthy(job['port'], job.get('restart_services'))
        verify_vendo(job['port'])
    if job.get('new_operations'):
        atomic(STATE / 'operations-init.json', {'id': job['id'], 'new_operations': job['new_operations']}, private=True)
    clear_pause(job)
    restore_timers(job)
    for unit in job.get('new_operations', []):
        if unit not in ('kingsos-operations.path', 'kingsos-operations.timer'): raise ValueError('Unexpected operations unit in recovery intent.')
        run(['systemctl', 'enable', '--now', unit])
    report(job, 'complete', 100, 'Update installed; health, fresh worker and preservation checks passed.', version=job['version'], backup=job['database_backup'],
           changed_files=job['changed_files'], affected_services=job['affected_services'], restarted_services=job['restart_services'],
           preservation_verified=True, backup_validated='archive_read')
    remove_journal()


def initialize_operations():
    """Retry the first broker heartbeat only after the deployment flock closes."""
    marker = STATE / 'operations-init.json'
    try: info = marker.lstat()
    except FileNotFoundError: return
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 4096:
        raise ValueError('Unsafe pending Operations initialization marker; administrator review is required.')
    pending = json.loads(marker.read_text())
    units = pending.get('new_operations') if isinstance(pending, dict) else None
    if not isinstance(units, list) or not 1 <= len(units) <= 2 or any(not isinstance(unit, str) for unit in units) or len(set(units)) != len(units) or any(unit not in ('kingsos-operations.path', 'kingsos-operations.timer') for unit in units) or not isinstance(pending.get('id'), str) or not re.fullmatch(r'[a-f0-9]{32}', pending['id']):
        raise ValueError('Invalid pending Operations initialization marker; administrator review is required.')
    # Do not override a subsequently disabled trigger. A later explicit updater
    # run can retry the marker after the operator has enabled both triggers.
    try: run(['systemctl', 'is-active', '--quiet', 'kingsos-operations.path', 'kingsos-operations.timer'], timeout=10)
    except subprocess.CalledProcessError: return
    started = time.time()
    run(['systemctl', 'start', 'kingsos-operations.service'], timeout=120)
    try:
        summary = json.loads((OPERATIONS_STATE / 'summary.json').read_text())
        updated = datetime.fromisoformat(str(summary.get('updated_at', '')).replace('Z', '+00:00'))
        if updated.tzinfo is None: updated = updated.replace(tzinfo=timezone.utc)
        if summary.get('worker_ready') is not True or updated.timestamp() < started:
            raise ValueError()
    except (OSError, ValueError, TypeError, AttributeError):
        # A different root operation can win the flock between release and start.
        # Keep the durable marker rather than claiming its no-op exit initialized.
        raise RuntimeError('Operations initialization has no fresh ready heartbeat; it will retry.') from None
    marker.unlink()
    descriptor = os.open(STATE, os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(descriptor)
    finally: os.close(descriptor)


def healthy(port, services=None):
    services = list(services or ['debian-vendoos.service'])
    for _ in range(45):
        try:
            with urllib.request.urlopen('http://127.0.0.1:' + str(port) + '/health', timeout=2) as response:
                if response.status == 200:
                    run(['systemctl', 'is-active', '--quiet'] + services, timeout=10)
                    time.sleep(3)
                    run(['systemctl', 'is-active', '--quiet'] + services, timeout=10)
                    return
        except Exception:
            time.sleep(1)
    raise RuntimeError('Controller health check failed.')


def admin_asset_equal(expected, actual, headers):
    """Allow only the server's bounded fresh-nonce substitution, not other edits."""
    placeholder = b'__KINGSOS_EDITOR_NONCE__'
    if placeholder not in expected: return actual == expected
    pattern = br'<meta name="kingsos-editor-style-nonce" content="([A-Za-z0-9+/]{24})">'
    nonces = re.findall(pattern, actual)
    if len(nonces) != 1 or actual != expected.replace(placeholder, nonces[0]): return False
    if any(len(headers.get_all(key, [])) != 1 for key in ('content-security-policy', 'cache-control')): return False
    nonce = nonces[0].decode('ascii')
    policy = {"default-src": ["'self'"], "img-src": ["'self'", 'data:'],
              "style-src": ["'self'", "'nonce-" + nonce + "'"], "script-src": ["'self'"],
              "connect-src": ["'self'"], "worker-src": ["'self'"],
              "base-uri": ["'none'"], "frame-ancestors": ["'none'"]}
    observed = {}
    for directive in headers.get('content-security-policy', '').split(';'):
        parts = directive.split()
        if parts:
            if parts[0] in observed: return False
            observed[parts[0]] = parts[1:]
    return (observed == policy and headers.get('cache-control', '').strip().lower() == 'no-store'
            and headers.get('etag') is None and headers.get('last-modified') is None)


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
            actual = response.read(len(expected) + 1)
            matches = admin_asset_equal(expected, actual, response.headers) if route == '/admin' else actual == expected
            if response.status != 200 or response.geturl() != url or response.headers.get_content_type() != mime or not matches:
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


def save_source(stage, changed, retired, backup, dependency_change):
    names = sorted(set(changed) | set(retired) | {'.release.json'})
    (backup / 'source').mkdir()
    for name in names:
        source = regular_source(APP, name)
        if source.exists():
            destination = backup / 'source' / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, destination)
    if dependency_change and (APP / 'node_modules').exists():
        shutil.copytree(APP / 'node_modules', backup / 'node_modules', symlinks=True)
    (backup / 'units').mkdir()
    units = [unit for unit in UNIT_FILES if 'deploy/debian/' + unit in changed]
    for unit in units:
        if (UNITS / unit).exists(): shutil.copy2(UNITS / unit, backup / 'units' / unit)
    return names, units


def source_parent(directory):
    directory.relative_to(APP)
    missing, current = [], directory
    while not current.exists():
        if current.is_symlink(): raise ValueError('Source directories cannot be symbolic links.')
        missing.append(current)
        current = current.parent
    if current.is_symlink() or not current.is_dir(): raise ValueError('Source parent must be a regular directory.')
    for parent in reversed(missing):
        parent.mkdir(mode=0o755)
        parent.chmod(0o755)  # New source dirs must survive the root unit's 0027 umask.
        descriptor = os.open(parent.parent, os.O_RDONLY | os.O_DIRECTORY)
        try: os.fsync(descriptor)
        finally: os.close(descriptor)


def publish_source(stage, changed, units, dependency_change):
    # Per-file overlay cannot delete local-only data, uploads, credentials or firmware.
    for name in changed:
        target = regular_source(APP, name)
        source_parent(target.parent)
        descriptor, filename = tempfile.mkstemp(prefix='.kingsos-update-', dir=target.parent)
        os.close(descriptor)
        temporary = Path(filename)
        try:
            shutil.copy2(stage / name, temporary)
            with open(temporary, 'rb') as stream: os.fsync(stream.fileno())
            os.replace(temporary, target)
            sync_file(target)
        finally: temporary.unlink(missing_ok=True)
    if dependency_change:
        run(['rsync', '-a', '--delete', str(stage / 'node_modules') + '/', str(APP / 'node_modules') + '/'], timeout=180)
        fsync_tree(APP / 'node_modules')
    for unit in units:
        shutil.copy2(stage / 'deploy/debian' / unit, UNITS / unit)
        sync_file(UNITS / unit)


def rollback(job, guard=None):
    owned_guard = guard is None
    if owned_guard:
        _, env = configuration()
        guard = DatabaseGuard(env)
        try: guard.acquire()
        except BaseException:
            guard.close()
            raise
    try:
        if not owned_guard: guard.reacquire_coordinator()
        report(job, 'rolling_back', 90, 'Restoring application source. Live PostgreSQL records will not be rewound.')
        restart = job.get('restart_services', [name + '.service' for name in SERVICES])
        if restart: run(['systemctl', 'stop'] + restart)
        for unit in job.get('new_operations', []):
            if unit not in ('kingsos-operations.path', 'kingsos-operations.timer'): raise ValueError('Unexpected operations unit in recovery intent.')
            if (UNITS / unit).exists(): run(['systemctl', 'disable', '--now', unit])
        if job.get('changed'):
            backup = Path(job['backup'])
            names = job.get('source_files')
            if names is None:
                # Compatibility with a journal written by an older updater. Restore
                # allowlisted source only; never rsync --delete the application root.
                names = [p.relative_to(backup / 'source').as_posix() for p in (backup / 'source').rglob('*')
                         if p.is_file() and not p.is_symlink() and p.relative_to(backup / 'source').parts[0] in ALLOWED]
                if (backup / 'source/.release.json').is_file(): names.append('.release.json')
                retired = backup / 'retired-files.json'
                if retired.is_file(): names.extend(item['path'] for item in json.loads(retired.read_text()).get('files', []))
                if (backup / 'source/node_modules').is_dir():
                    run(['rsync', '-a', '--delete', str(backup / 'source/node_modules') + '/', str(APP / 'node_modules') + '/'], timeout=180)
            for name in names:
                target = regular_source(APP, name)
                source = regular_source(backup / 'source', name)
                if source.exists():
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(source, target)
                elif target.exists(): target.unlink()
            if job.get('dependency_change'):
                if (backup / 'node_modules').exists():
                    run(['rsync', '-a', '--delete', str(backup / 'node_modules') + '/', str(APP / 'node_modules') + '/'], timeout=180)
                elif (APP / 'node_modules').exists():
                    # No prior dependencies existed; retain the new directory rather
                    # than deleting an unreviewed runtime path during recovery.
                    raise RuntimeError('Dependency rollback requires administrator attention.')
            for unit in job.get('unit_files', SNAPSHOT_UNITS):
                if unit not in SNAPSHOT_UNITS: raise ValueError('Unexpected unit in recovery intent.')
                source = backup / 'units' / unit
                if source.exists(): shutil.copy2(source, UNITS / unit)
                elif unit in job.get('unit_files', []): (UNITS / unit).unlink(missing_ok=True)
            if job.get('operations_tmpfiles_changed'):
                source = backup / 'operations-tmpfiles.conf'
                if source.exists(): shutil.copy2(source, OPERATIONS_TMPFILES)
                else: OPERATIONS_TMPFILES.unlink(missing_ok=True)
        if job.get('unit_files') or 'source_files' not in job: run(['systemctl', 'daemon-reload'])
        if restart: run(['systemctl', 'start'] + restart)
        since = time.time()  # Old-process reports during shutdown cannot satisfy readiness.
        guard.release_coordinator()
        healthy(job['port'], restart)
        restore_radius(job)
        _, env = configuration()
        verify_workers(env, restart, since)
        baseline = Path(job['backup']) / 'preservation-before.json'
        if baseline.exists():
            guard.reacquire_coordinator()
            before = json.loads(baseline.read_text())
            after = preservation_snapshot(guard, Path(job['backup']), before)
            verify_preservation(before, after, restart)
        clear_pause(job)
        restore_timers(job)
        report(job, 'failed', 100, 'Update failed. Previous application source restored; live database and safety backup retained.', backup=job.get('database_backup'))
        remove_journal()
    finally:
        if owned_guard: guard.close()


def perform(job):
    journal = STATE / 'recovery.json'
    guard = None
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
        ensure_space(Path(tempfile.gettempdir()), 550 * 1024**2 + directory_bytes(APP / 'node_modules'))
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
            for root in (stage / 'tools', stage / 'deploy'):
                for source in root.rglob('*.py'):
                    compile(source.read_bytes(), str(source), 'exec')
            operations_ready()
            changed = source_delta(stage, files)
            dependency_change = dependencies_changed(stage)
            if dependency_change:
                run(['npm', 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--cache=' + str(temp / 'npm-cache')], cwd=stage, timeout=300)
            for source in (stage / 'deploy').rglob('*.sh'):
                run(['bash', '-n', str(source)])
            # The root service uses umask 0027. Installed source must remain
            # readable by the unprivileged controller, including npm packages.
            stage.chmod(0o755)
            for source in stage.rglob('*'):
                if not source.is_symlink():
                    source.chmod(0o755 if source.is_dir() or source.stat().st_mode & 0o111 else 0o644)
            old_source_bytes = sum((APP / name).stat().st_size for name in set(changed) | set(retired) if regular_source(APP, name).exists())
            dependency_bytes = directory_bytes(APP / 'node_modules') if dependency_change else 0
            ensure_space(BACKUPS, old_source_bytes + dependency_bytes + 2 * database_size(env) + 64 * 1024**2)
            ensure_space(APP, sum((stage / name).stat().st_size for name in changed) + (directory_bytes(stage / 'node_modules') if dependency_change else 0))
            backup = BACKUPS / ('github-' + job['id'])
            backup.mkdir(mode=0o700)
            job.update(backup=str(backup), changed=False)
            report(job, 'backing_up', 42, 'Saving the previous application and service definitions.')
            names, units = save_source(stage, changed, retired, backup, dependency_change)
            shutil.copy2(CONFIG, backup / 'vendo.env')
            (backup / 'vendo.env').chmod(0o600)
            if OPERATIONS_TMPFILES.exists(): shutil.copy2(OPERATIONS_TMPFILES, backup / 'operations-tmpfiles.conf')
            operations_changed = not OPERATIONS_TMPFILES.exists() or file_hash(OPERATIONS_TMPFILES) != file_hash(stage / 'deploy/debian/kingsos-operations-tmpfiles.conf')
            new_operations = [unit for unit in ('kingsos-operations.path', 'kingsos-operations.timer') if not (UNITS / unit).exists()]
            job.update(source_files=names, unit_files=units, dependency_change=dependency_change,
                       operations_tmpfiles_changed=operations_changed, new_operations=new_operations)
            guard = DatabaseGuard(env)
            guard.acquire()
            if active_network_change(env):
                raise ValueError('Network changes became active. Finish them before updating.')
            if active_coins(env):
                raise ValueError('Coin insertion became active. No application files were changed.')
            if Path(job['pause']).exists():
                raise ValueError('Another maintenance operation is active. Try again later.')
            radius_dependencies(env)
            job['retired_radius'] = radius_state()
            prior_services = service_states()
            if any(prior_services.get(unit, {}).get('ActiveState') in ('active', 'activating') for unit in ('vendo-backup.service', 'vendo-recovery.service')):
                raise ValueError('A backup or recovery job is running. Wait for it to finish before updating.')
            fsync_tree(backup)
            affected = affected_services(stage, changed, dependency_change)
            restart = [unit for unit in affected if prior_services.get(unit, {}).get('ActiveState') == 'active']
            job.update(restart_services=restart, changed_files=len(changed), affected_services=affected)
            # Write durable recovery intent before pausing/stopping any service.
            job['recovery_timer'] = subprocess.run(['systemctl', 'is-active', '--quiet', 'vendo-recovery.timer']).returncode == 0
            job['paused_timers'] = [unit for unit in ('vendo-recovery.timer', 'vendo-backup.timer')
                                    if subprocess.run(['systemctl', 'is-active', '--quiet', unit]).returncode == 0]
            atomic(journal, job)
            if job['paused_timers']: run(['systemctl', 'stop'] + job['paused_timers'])
            with open(job['pause'], 'x') as pause:
                pause.write(job['id'])
            if restart: run(['systemctl', 'stop'] + restart)
            # Fence controller writes before taking the record baseline. The
            # original service identities above are still the comparison target.
            before = preservation_snapshot(guard, backup)
            before['services'] = prior_services
            atomic(backup / 'preservation-before.json', before)
            radius_dependencies(env)
            for unit in job['retired_radius']:
                run(['systemctl', 'disable', '--now', unit])
            radius_dependencies(env)
            if active_coins(env):
                raise ValueError('Coin insertion started before maintenance. Update cancelled.')
            dump = BACKUPS / ('github-' + job['id'] + '.dump')
            run(['pg_dump', '--format=custom', '--file=' + str(dump)], env=env, timeout=180)
            # Fully read/decompress the archive without connecting pg_restore to a
            # database. Actual isolated restore drills are separate recovery jobs.
            run(['pg_restore', '--file=/dev/null', str(dump)], timeout=180)
            with open(dump, 'rb') as stream: os.fsync(stream.fileno())
            dump.chmod(0o640)
            os.chown(dump, 0, grp.getgrnam('vendo').gr_gid)
            job.update(database_backup=dump.name, changed=True)
            atomic(journal, job)
            report(job, 'installing', 65, 'Installing application files. The admin page will reconnect after restart.')
            retire_source(retired, backup)
            # Only allowlisted source is overlaid; firmware, uploads and env stay in place.
            publish_source(stage, changed, units, dependency_change)
            if operations_changed:
                shutil.copy2(stage / 'deploy/debian/kingsos-operations-tmpfiles.conf', OPERATIONS_TMPFILES)
                sync_file(OPERATIONS_TMPFILES)
                run(['systemd-tmpfiles', '--create', str(OPERATIONS_TMPFILES)])
            atomic(APP / '.release.json', dict(repo=REPO, commit=job['commit'], version=package['version']))
            if units: run(['systemctl', 'daemon-reload'])
            if restart: run(['systemctl', 'start'] + restart)
            since = time.time()
            guard.release_coordinator()  # Workers require this lock to report ready.
            report(job, 'verifying', 85, 'Checking fresh worker acknowledgements and protected records.', affected_services=affected)
            healthy(job['port'], restart)
            verify_vendo(job['port'])
            verify_workers(env, restart, since)
            guard.reacquire_coordinator()
            after = preservation_snapshot(guard, backup, before)
            atomic(backup / 'preservation-after.json', after)
            # Retired ISP services are intentionally disabled only after the existing
            # RADIUS dependency check; no other service is implicitly enabled.
            for unit in job['retired_radius']:
                before['services'].pop(unit, None)
                after['services'].pop(unit, None)
            verify_preservation(before, after, restart, units)
            job.update(verified=True, version=package['version'])
            atomic(journal, job)  # Durable commit point before reopening customer writes.
            finish_verified(job)
    except Exception as error:
        if job.get('verified'):
            if not journal.exists(): atomic(journal, job)
            report(job, 'finalization_pending', 95, 'Release verified. Finishing timer and status recovery without rewinding customer data.')
            raise
        if journal.exists():
            try:
                rollback(job, guard)
            except Exception:
                report(job, 'rollback_failed', 100, 'Automatic recovery needs administrator attention. Backups and maintenance guard retained.')
                raise
        else:
            command = Path(str(error.cmd[0])).name if isinstance(error, (subprocess.CalledProcessError, subprocess.TimeoutExpired)) and isinstance(error.cmd, list) else None
            safe = str(error) if isinstance(error, ValueError) else ('Preparation failed' + (' while running ' + command if command else '') + '. No application changes were installed. Check server internet access and updater service logs.')
            report(job, 'failed', 100, safe)
    finally:
        if guard: guard.close()


def main():
    if os.geteuid() != 0:
        raise SystemExit('Run through the root update service.')
    with open(DEPLOYMENT_LOCK, 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        recovery = STATE / 'recovery.json'
        if recovery.exists():
            pending = json.loads(recovery.read_text())
            try:
                if pending.get('verified'): finish_verified(pending, recovery=True)
                else: rollback(pending)
            except Exception:
                report(pending, 'finalization_pending' if pending.get('verified') else 'rollback_failed', 95 if pending.get('verified') else 100,
                       'Verified release finalization will retry.' if pending.get('verified') else 'Automatic recovery needs administrator attention. Backups and maintenance guard retained.')
                raise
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
    initialize_operations()


if __name__ == '__main__':
    main()
