"""Sandbox-only updater rehearsal: no network, database or systemctl mutations."""
import importlib.util
import io
import copy
import json
import os
from pathlib import Path
from email.message import Message
import shutil
import tarfile
import tempfile
import sys
import types
import unittest
from unittest.mock import patch

for module in ('fcntl', 'grp', 'pwd'):
    try: __import__(module)
    except ImportError: sys.modules[module] = types.ModuleType(module)

spec = importlib.util.spec_from_file_location('updater', Path(__file__).resolve().parents[1] / 'deploy/debian/github-update.py')
u = importlib.util.module_from_spec(spec)
spec.loader.exec_module(u)


class DependencySignatureTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.old = Path(self.temp.name) / 'old'
        self.stage = Path(self.temp.name) / 'stage'
        self.old.mkdir(); self.stage.mkdir(); (self.old / 'node_modules').mkdir()
        p = patch.object(u, 'APP', self.old); p.start(); self.addCleanup(p.stop)

    def tree(self):
        package = {'name': 'fixture', 'version': '1.0.0', 'dependencies': {'pg': '^8'},
                   'devDependencies': {'builder': '^1'}, 'engines': {'node': '>=22'}}
        lock = {'name': 'fixture', 'version': '1.0.0', 'lockfileVersion': 3, 'packages': {
            '': copy.deepcopy(package),
            'node_modules/pg': {'version': '8.0.0', 'resolved': 'https://fixture/pg.tgz', 'integrity': 'sha512-pg',
                                'dependencies': {'child': '^1'}, 'optionalDependencies': {'optional': '^1'},
                                'peerDependencies': {'peer': '^1', 'absent-peer': '^1'},
                                'peerDependenciesMeta': {'absent-peer': {'optional': True}}},
            'node_modules/child': {'version': '1.0.0', 'integrity': 'sha512-child'},
            'node_modules/optional': {'version': '1.0.0', 'optional': True, 'integrity': 'sha512-opt'},
            'node_modules/peer': {'version': '1.0.0', 'peer': True, 'integrity': 'sha512-peer'},
            'node_modules/builder': {'version': '1.0.0', 'dev': True, 'dependencies': {'dev-child': '^1'}},
            'node_modules/dev-child': {'version': '1.0.0', 'dev': True, 'optional': True}}}
        return package, lock

    def write(self, root, tree):
        for filename, value in zip(('package.json', 'package-lock.json'), tree):
            (root / filename).write_text(json.dumps(value))

    def changed(self, original, staged):
        self.write(self.old, original); self.write(self.stage, staged)
        return u.dependencies_changed(self.stage)

    def test_dev_only_add_remove_and_update_do_not_change_production_dependencies(self):
        original = self.tree(); staged = copy.deepcopy(original)
        staged[0]['devDependencies']['codemirror'] = '6.0.2'
        staged[1]['packages']['']['devDependencies'] = copy.deepcopy(staged[0]['devDependencies'])
        staged[1]['packages']['node_modules/codemirror'] = {'version': '6.0.2', 'dev': True, 'integrity': 'sha512-new', 'dependencies': {'dev-child': '^1'}}
        staged[1]['packages']['node_modules/dev-child'].update(version='2.0.0', integrity='sha512-dev-update')
        self.assertFalse(self.changed(original, staged))
        self.assertFalse(self.changed(staged, original))
        staged[1]['packages']['node_modules/builder'].update(resolved='https://fixture/new-dev.tgz', license='MIT')
        self.assertFalse(self.changed(original, staged))

    def test_version_and_legacy_lock_mirror_changes_do_not_change_production_tree(self):
        original = self.tree(); staged = copy.deepcopy(original)
        staged[0]['version'] = staged[1]['version'] = staged[1]['packages']['']['version'] = '2.0.0'
        staged[1]['lockfileVersion'] = 2
        staged[1]['dependencies'] = {'builder': {'version': 'changed legacy mirror', 'dev': True}}
        self.assertFalse(self.changed(original, staged))

    def test_shared_dev_optional_is_included_but_dev_path_alone_is_ignored(self):
        original = self.tree(); staged = copy.deepcopy(original)
        staged[0]['devDependencies']['optional'] = '^1'
        staged[1]['packages']['']['devDependencies'] = copy.deepcopy(staged[0]['devDependencies'])
        record = staged[1]['packages']['node_modules/optional']
        record.pop('optional'); record['devOptional'] = True
        self.assertFalse(self.changed(original, staged))
        self.assertFalse(self.changed(staged, original))
        record['dev'] = True  # Never drop a record that declares a non-dev optional path.
        self.assertFalse(self.changed(original, staged))
        record['integrity'] = 'sha512-production-optional-change'
        self.assertTrue(self.changed(original, staged))

    def test_transitive_production_identity_integrity_resolution_and_metadata_changes_are_detected(self):
        original = self.tree()
        for key, value in [('version', '2.0.0'), ('integrity', 'sha512-changed'), ('resolved', 'https://fixture/other.tgz'),
                           ('optional', True), ('peer', True), ('engines', {'node': '>=24'}), ('os', ['linux']),
                           ('cpu', ['arm64']), ('libc', ['glibc']), ('hasInstallScript', True), ('bin', {'child': 'cli.js'})]:
            with self.subTest(key=key):
                staged = copy.deepcopy(original); staged[1]['packages']['node_modules/child'][key] = value
                self.assertTrue(self.changed(original, staged))
        staged = copy.deepcopy(original)
        staged[1]['packages']['node_modules/pg/node_modules/child'] = staged[1]['packages'].pop('node_modules/child')
        self.assertTrue(self.changed(original, staged), 'Physical production resolution paths matter')

    def test_production_optional_peer_declarations_and_overrides_are_not_ignored(self):
        original = self.tree()
        for field, value in [('optionalDependencies', {'extra': '^1'}), ('peerDependencies', {'peer': '^2'}),
                             ('peerDependenciesMeta', {'peer': {'optional': True}}), ('overrides', {'child': '2.0.0'}),
                             ('bundleDependencies', ['pg'])]:
            with self.subTest(field=field):
                staged = copy.deepcopy(original); staged[0][field] = value
                if field != 'overrides': staged[1]['packages'][''][field] = copy.deepcopy(value)
                self.assertTrue(self.changed(original, staged))
        staged = copy.deepcopy(original)
        staged[1]['packages']['node_modules/pg']['peerDependenciesMeta']['absent-peer']['optional'] = False
        self.assertTrue(self.changed(original, staged))

    def test_manifest_lock_mismatch_missing_required_nodes_and_malformed_metadata_fail_closed(self):
        original = self.tree()
        for field in ('dependencies', 'devDependencies'):
            broken = copy.deepcopy(original); broken[0][field]['new'] = '^1'
            self.assertTrue(self.changed(broken, broken), 'Identically invalid manifests must not compare as safe')
        for mutation in ('missing-root', 'missing-child', 'dev-child', 'bad-flag', 'bad-peer-flag', 'old-lock', 'bad-packages'):
            with self.subTest(mutation=mutation):
                broken = copy.deepcopy(original)
                if mutation == 'missing-root': broken[1]['packages'].pop('')
                elif mutation == 'missing-child': broken[1]['packages'].pop('node_modules/child')
                elif mutation == 'dev-child': broken[1]['packages']['node_modules/child']['dev'] = True
                elif mutation == 'bad-flag': broken[1]['packages']['node_modules/child']['dev'] = 'false'
                elif mutation == 'bad-peer-flag': broken[1]['packages']['node_modules/pg']['peerDependenciesMeta']['absent-peer']['optional'] = 'false'
                elif mutation == 'old-lock': broken[1]['lockfileVersion'] = 1
                else: broken[1]['packages'] = []
                self.assertTrue(self.changed(broken, broken))
        self.write(self.old, original); self.write(self.stage, original)
        (self.stage / 'package-lock.json').write_text('not JSON')
        self.assertTrue(u.dependencies_changed(self.stage))
        self.write(self.stage, original); shutil.rmtree(self.old / 'node_modules')
        self.assertTrue(u.dependencies_changed(self.stage))


class AdminAssetVerificationTest(unittest.TestCase):
    def sample(self, nonce='AbCdEfGhIjKlMnOpQrStUvWx'):
        expected = b'<!doctype html><head><meta name="kingsos-editor-style-nonce" content="__KINGSOS_EDITOR_NONCE__"></head><body>Trusted admin</body>'
        actual = expected.replace(b'__KINGSOS_EDITOR_NONCE__', nonce.encode())
        headers = Message(); headers['content-type'] = 'text/html'
        headers['content-security-policy'] = "default-src 'self'; img-src 'self' data:; style-src 'self' 'nonce-" + nonce + "'; script-src 'self'; connect-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'"
        headers['cache-control'] = 'no-store'
        return expected, actual, headers

    def test_only_fresh_nonce_substitution_is_accepted(self):
        for nonce in ('AbCdEfGhIjKlMnOpQrStUvWx', '1234567890+/abcdefghABCD'):
            expected, actual, headers = self.sample(nonce)
            self.assertTrue(u.admin_asset_equal(expected, actual, headers))
        self.assertTrue(u.admin_asset_equal(b'old static admin', b'old static admin', Message()))
        self.assertFalse(u.admin_asset_equal(b'old static admin', b'changed admin', Message()))

    def test_changed_markup_invalid_nonce_extra_bytes_and_caching_headers_are_rejected(self):
        expected, actual, headers = self.sample()
        for bad in (actual.replace(b'Trusted admin', b'Injected admin'), actual + b' ', expected,
                    actual.replace(b'AbCdEfGhIjKlMnOpQrStUvWx', b'bad-nonce'), actual.replace(b'</head>', b'<script>alert(1)</script></head>')):
            self.assertFalse(u.admin_asset_equal(expected, bad, headers))
        for key, value in [('etag', '"cached"'), ('last-modified', 'yesterday'), ('cache-control', 'public, max-age=3600'),
                           ('content-security-policy', headers['content-security-policy'].replace("script-src 'self'", "script-src 'self' 'unsafe-inline'")),
                           ('content-security-policy', headers['content-security-policy'].replace('AbCdEfGhIjKlMnOpQrStUvWx', '1234567890+/abcdefghABCD'))]:
            with self.subTest(key=key, value=value):
                changed = copy.deepcopy(headers)
                if key in changed: del changed[key]
                changed[key] = value
                self.assertFalse(u.admin_asset_equal(expected, actual, changed))
        changed = copy.deepcopy(headers); changed['content-security-policy'] += "; script-src 'self'"
        self.assertFalse(u.admin_asset_equal(expected, actual, changed))

    def test_full_asset_guard_accepts_only_nonce_transformation_and_keeps_other_assets_exact(self):
        with tempfile.TemporaryDirectory() as folder:
            app = Path(folder)
            for name in u.CORE_FILES:
                file = app / name; file.parent.mkdir(parents=True, exist_ok=True); file.write_text('trusted '+name)
            expected, actual, headers = self.sample()
            (app / 'public/admin.html').write_bytes(expected)
            routes = {'/admin': ('public/admin.html', 'text/html'), '/assets/admin.js': ('public/admin.js', 'text/javascript'),
                      '/assets/portal.css': ('public/portal.css', 'text/css'), '/assets/app.js': ('public/app.js', 'text/javascript')}
            class Response:
                status = 200
                def __init__(self, url, body, mime, custom_headers=None):
                    self.url, self.body = url, body
                    self.headers = copy.deepcopy(custom_headers) if custom_headers else Message()
                    if 'content-type' in self.headers: del self.headers['content-type']
                    self.headers['content-type'] = mime
                def geturl(self): return self.url
                def read(self, size): return self.body[:size]
                def __enter__(self): return self
                def __exit__(self, *args): pass
            corrupt = None
            def open_fixture(url, **kwargs):
                route = u.urlparse(url).path
                if route in routes:
                    filename, mime = routes[route]; body = actual if route == '/admin' else (app / filename).read_bytes()
                    if route == corrupt: body += b'changed source'
                    return Response(url, body, mime, headers if route == '/admin' else None)
                if route == '/': return Response(url, b'<main id="coinModal"></main>', 'text/html')
                raise u.urllib.error.HTTPError(url, 410, 'Gone', None, None)
            opener = types.SimpleNamespace(open=open_fixture)
            with patch.object(u, 'APP', app), patch.object(u.urllib.request, 'build_opener', return_value=opener):
                u.verify_vendo(3080)
                for corrupt in routes:
                    with self.subTest(route=corrupt), self.assertRaisesRegex(RuntimeError, 'asset check failed'):
                        u.verify_vendo(3080)


class EditorSourceAllowlistTest(unittest.TestCase):
    def test_fixed_client_sources_extract_without_restarting_runtime_services(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); app = root / 'app'; stage = root / 'stage'; app.mkdir()
            archive = root / 'source.tar.gz'; commit = 'a' * 40
            files = {name: 'trusted fixture' for name in u.CORE_FILES}
            files.update({'server.js': 'trusted controller', 'system-updates.js': 'trusted updater',
                          'package-lock.json': '{}', 'deploy/debian/github-update.py': '# trusted updater',
                          'client/portal-code-engine.js': '// authored engine', 'client/portal-code-format-worker.js': '// authored formatter',
                          'untrusted-root/not-allowed.js': '// must remain excluded'})
            files.update({'deploy/debian/'+unit: 'trusted unit' for unit in u.UNIT_FILES})
            files.update({name: 'trusted operations fixture' for name in u.OPERATIONS_FILES})
            with tarfile.open(archive, 'w:gz') as stream:
                for name, text in files.items():
                    member = tarfile.TarInfo('UBUNTU-VENDO-'+commit+'/'+name); body = text.encode(); member.size = len(body)
                    stream.addfile(member, io.BytesIO(body))
            with patch.object(u, 'APP', app):
                extracted = u.extract(archive, stage, commit)
                self.assertIn('client/portal-code-engine.js', extracted)
                self.assertIn('client/portal-code-format-worker.js', extracted)
                self.assertFalse((stage / 'untrusted-root').exists())
                self.assertEqual(u.affected_services(stage, ['client/portal-code-engine.js', 'client/portal-code-format-worker.js']), [])


class UpdaterTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for key in ('APP', 'STATE', 'BACKUPS', 'UNITS', 'REQUESTS', 'PROCESSING'):
            p = patch.object(u, key, self.root / key)
            p.start()
            self.addCleanup(p.stop)
            getattr(u, key).mkdir()
        (u.STATE / 'status').mkdir()
        (u.STATE / 'pending').mkdir()
        p = patch.object(u, 'DEPLOYMENT_LOCK', self.root / 'deployment.lock')
        p.start(); self.addCleanup(p.stop)
        (u.APP / 'server.js').write_text('old code')
        (u.APP / 'firmware').mkdir()
        (u.APP / 'firmware/private.bin').write_text('keep firmware')
        (u.APP / 'node_modules').mkdir()
        (u.APP / 'node_modules/old').write_text('old dependency')
        (u.APP / 'data').mkdir()
        (u.APP / 'data/coins.db').write_text('preserve records')
        (u.APP / '.env').write_text('preserve environment')
        p = patch.object(u, 'CONFIG', self.root / 'vendo.env')
        p.start(); self.addCleanup(p.stop)
        u.CONFIG.write_text('preserve external credentials')
        p = patch.object(u, 'OPERATIONS_TMPFILES', self.root / 'kingsos-operations.conf')
        p.start(); self.addCleanup(p.stop)
        for key in ('OPERATIONS_STATE', 'OPERATIONS_REQUESTS'):
            p = patch.object(u, key, self.root / key)
            p.start(); self.addCleanup(p.stop)
            getattr(u, key).mkdir()
        p = patch.object(u, 'POSTGRES_BIN_ROOT', self.root / 'postgresql')
        p.start(); self.addCleanup(p.stop)
        binaries = u.POSTGRES_BIN_ROOT / '18/bin'
        binaries.mkdir(parents=True)
        for name in ('initdb', 'pg_ctl', 'createuser', 'createdb'):
            (binaries / name).write_text('# fixture executable')
            (binaries / name).chmod(0o755)
        p = patch.object(u.shutil, 'which', side_effect=lambda name, path=None: '/usr/bin/' + name)
        p.start(); self.addCleanup(p.stop)
        (u.APP / 'erp').mkdir()
        (u.APP / 'erp/app.js').write_text('old retired app')
        (u.APP / 'erp/local-note.txt').write_text('preserve local note')
        (u.APP / 'tools').mkdir()
        (u.APP / 'tools/isp-billing.js').write_text('old retired billing')
        for unit in u.SNAPSHOT_UNITS:
            (u.UNITS / unit).write_text('old unit')
        self.sha = 'a' * 40
        self.archive = self.root / 'fixture.tar.gz'
        self.make_archive()
        self.job = dict(id='b' * 32, commit=self.sha)
        self.pause = self.root / 'postgres-cutover.pause'
        self.verify_vendo = u.verify_vendo
        self.verify_workers = u.verify_workers
        def atomic(file, value, private=False):
            file.write_text(json.dumps(value))
            if private: file.chmod(0o600)
        def download(url, target=None, **kwargs):
            if target:
                shutil.copyfile(self.archive, target)
            else:
                return json.dumps({'object': {'sha': self.sha}}).encode()
        self.commands = []
        def run(args, **kwargs):
            self.commands.append(args)
            if args[:2] == ['npm', 'ci']:
                (Path(kwargs['cwd']) / 'node_modules').mkdir()
                (Path(kwargs['cwd']) / 'node_modules/new').write_text('new dependency')
            if args[0] == 'pg_dump':
                Path(args[-1].split('=', 1)[1]).write_text('database backup')
            if args[0] == 'rsync':
                source, target = Path(args[-2].rstrip('/')), Path(args[-1].rstrip('/'))
                excluded = {arg.split('=', 1)[1] for arg in args if arg.startswith('--exclude=')}
                if '--delete' in args and target.exists():
                    for child in target.iterdir():
                        if child.name in excluded: continue
                        if child.is_dir(): shutil.rmtree(child)
                        else: child.unlink()
                target.mkdir(parents=True, exist_ok=True)
                for child in source.iterdir():
                    if child.name in excluded: continue
                    if child.is_dir(): shutil.copytree(child, target / child.name, dirs_exist_ok=True)
                    else: shutil.copy2(child, target / child.name)
                # rsync -a also copies the source directory's permissions.
                shutil.copystat(source, target)
            return b''
        class Guard:
            def __init__(self, env): pass
            def acquire(self): pass
            def release_coordinator(self): pass
            def reacquire_coordinator(self): pass
            def close(self): pass
        states = {name: {'LoadState': 'loaded', 'ActiveState': 'active', 'UnitFileState': 'enabled', 'MainPID': '101', 'NRestarts': '0'} for name in u.PROTECTED_SERVICES}
        states['vendo-subscriber-worker.service'] = dict(states['vendo-subscriber-worker.service'], ActiveState='inactive', UnitFileState='disabled', MainPID='0')
        for unit in ('vendo-backup.service', 'vendo-recovery.service'):
            states[unit] = dict(states[unit], ActiveState='inactive', MainPID='0')
        self.snapshot = {'records': {'fixture': {'columns': ['id'], 'count': 2, 'digest': 'abc'}}, 'credentials': 'unchanged',
                         'backups': {}, 'network': {'rules': 'unchanged'}, 'services': states}
        mocks = {'atomic': atomic, 'download': download, 'run': run, 'active_coins': lambda env: False,
                 'healthy': lambda port, services=None: None, 'verify_vendo': lambda port: None,
                 'DatabaseGuard': Guard, 'verify_workers': lambda env, restart, since: None,
                 'database_size': lambda env: 4096,
                 'preservation_snapshot': lambda *args: copy.deepcopy(self.snapshot),
                 'service_states': lambda: copy.deepcopy(self.snapshot['services']),
                 'radius_state': lambda: {name: {'enabled': True, 'active': True} for name in u.RETIRED_RADIUS_UNITS},
                 'configuration': lambda: ({'DATA_DIR': str(self.root), 'PORT': '3080'}, {}),
                 'subprocess.run': None}
        del mocks['subprocess.run']
        for name, value in mocks.items():
            p = patch.object(u, name, value)
            p.start(); self.addCleanup(p.stop)
        p = patch.object(u.subprocess, 'run', return_value=type('Result', (), {'returncode': 0})())
        p.start(); self.addCleanup(p.stop)
        p = patch.object(u.os, 'chown', return_value=None, create=True)
        p.start(); self.addCleanup(p.stop)
        p = patch.object(u.grp, 'getgrnam', return_value=types.SimpleNamespace(gr_gid=0), create=True)
        p.start(); self.addCleanup(p.stop)

    def make_archive(self, extra=None):
        files = {name: 'new code' for name in ['server.js', 'system-updates.js']}
        files['deploy/debian/github-update.py'] = '# new updater code'
        files['package-lock.json'] = '{"name":"fixture","version":"0.5.9","lockfileVersion":3,"packages":{"":{"version":"0.5.9"}}}'
        files['package.json'] = '{"version":"0.5.9"}'
        files.update({name: 'new core asset' for name in u.CORE_FILES})
        files['deploy/debian/retired-isp-files.json'] = json.dumps(['erp/app.js', 'tools/isp-billing.js'])
        files['firmware/private.bin'] = 'must not overwrite'
        files.update({'deploy/debian/' + unit: 'new unit' for unit in u.UNIT_FILES})
        files.update({name: '# new recovery worker fixture' if name.endswith('.py') else 'new recovery worker fixture' for name in u.OPERATIONS_FILES})
        if extra:
            files.update(extra)
        with tarfile.open(self.archive, 'w:gz') as archive:
            for name, body in files.items():
                member = tarfile.TarInfo('UBUNTU-VENDO-' + self.sha + '/' + name)
                member.size = len(body)
                archive.addfile(member, io.BytesIO(body.encode()))

    def status(self):
        return json.loads((u.STATE / 'status/latest.json').read_text())

    def install_matching_source(self):
        stage = self.root / 'matching-source'
        stage.mkdir()
        for name in u.extract(self.archive, stage, self.sha):
            target = u.APP / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(stage / name, target)
        return stage

    def init_marker(self):
        marker = u.STATE / 'operations-init.json'
        u.atomic(marker, {'id': self.job['id'], 'new_operations': ['kingsos-operations.path', 'kingsos-operations.timer']}, private=True)
        return marker

    def ready_heartbeat(self):
        (u.OPERATIONS_STATE / 'summary.json').write_text(json.dumps({
            'worker_ready': True, 'updated_at': u.datetime.now(u.timezone.utc).isoformat()}))

    def worker_main(self):
        # The root entry guard is mocked; the private marker retains the real
        # test UID. Flock itself and all temporary file operations are real.
        actual = os.geteuid()
        with patch.object(u.os, 'geteuid', side_effect=[0, actual]): u.main()

    def test_success_preserves_firmware_and_saves_database(self):
        previous = os.umask(0o027)
        try:
            u.perform(self.job)
        finally:
            os.umask(previous)
        self.assertEqual(self.status()['phase'], 'complete')
        self.assertEqual((u.APP / 'server.js').read_text(), 'new code')
        if os.name != 'nt':
            self.assertEqual((u.APP / 'server.js').stat().st_mode & 0o777, 0o644)
        self.assertEqual((u.APP / 'firmware/private.bin').read_text(), 'keep firmware')
        self.assertTrue((u.BACKUPS / self.status()['backup']).exists())
        self.assertFalse(self.pause.exists())
        self.assertFalse((u.STATE / 'recovery.json').exists())
        self.assertFalse((u.APP / 'erp/app.js').exists())
        self.assertFalse((u.APP / 'tools/isp-billing.js').exists())
        self.assertEqual((u.APP / 'erp/local-note.txt').read_text(), 'preserve local note')
        self.assertEqual((u.APP / 'data/coins.db').read_text(), 'preserve records')
        self.assertEqual((u.APP / '.env').read_text(), 'preserve environment')
        self.assertEqual(u.CONFIG.read_text(), 'preserve external credentials')
        self.assertTrue(self.status()['preservation_verified'])
        self.assertEqual(self.status()['backup_validated'], 'archive_read')
        archived = u.BACKUPS / ('github-' + self.job['id'])
        self.assertEqual((archived / 'source/erp/app.js').read_text(), 'old retired app')
        self.assertEqual(len(json.loads((archived / 'retired-files.json').read_text())['files']), 2)
        for unit in u.RETIRED_RADIUS_UNITS:
            self.assertIn(['systemctl', 'disable', '--now', unit], self.commands)
        self.assertFalse(any(args[:2] == ['systemctl', 'enable'] and any('subscriber' in a or 'monitor' in a for a in args) for args in self.commands))

    def test_new_source_directories_readable_under_restrictive_umask_existing_modes_unchanged(self):
        public = u.APP / 'public'
        public.mkdir()
        public.chmod(0o711)
        self.make_archive({'public/new/deep/icon.svg': '<svg></svg>'})
        previous = os.umask(0o027)
        try: u.perform(self.job)
        finally: os.umask(previous)
        self.assertEqual(self.status()['phase'], 'complete')
        self.assertEqual(public.stat().st_mode & 0o777, 0o711)
        for directory in (public / 'new', public / 'new/deep'):
            self.assertEqual(directory.stat().st_mode & 0o777, 0o755)
        self.assertEqual((public / 'new/deep/icon.svg').stat().st_mode & 0o777, 0o644)

    def test_failed_health_restores_source_dependencies_units_and_clears_guard(self):
        with patch.object(u, 'healthy', side_effect=[RuntimeError('unhealthy'), None]):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertEqual((u.APP / 'server.js').read_text(), 'old code')
        self.assertTrue((u.APP / 'node_modules/old').exists())
        self.assertEqual((u.UNITS / 'debian-vendoos.service').read_text(), 'old unit')
        self.assertFalse(self.pause.exists())
        self.assertEqual((u.APP / 'erp/app.js').read_text(), 'old retired app')
        self.assertEqual((u.APP / 'tools/isp-billing.js').read_text(), 'old retired billing')
        self.assertEqual((u.APP / 'data/coins.db').read_text(), 'preserve records')
        for unit in u.RETIRED_RADIUS_UNITS:
            self.assertIn(['systemctl', 'enable', unit], self.commands)
            self.assertIn(['systemctl', 'start', unit], self.commands)

    def test_coin_guard_does_not_stop_or_install(self):
        with patch.object(u, 'active_coins', return_value=True):
            u.perform(self.job)
        self.assertIn('Coin insertion', self.status()['message'])
        self.assertEqual((u.APP / 'server.js').read_text(), 'old code')
        self.assertFalse((u.STATE / 'recovery.json').exists())
        self.assertFalse(any(args[:2] == ['systemctl', 'stop'] for args in self.commands))

    def test_web_only_release_keeps_wan_vlan_and_disabled_workers_untouched(self):
        self.install_matching_source()
        (u.APP / 'server.js').write_text('previous controller')
        u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'complete')
        self.assertEqual(self.status()['restarted_services'], ['debian-vendoos.service'])
        self.assertFalse(any(args[:2] == ['npm', 'ci'] for args in self.commands))
        for command in self.commands:
            if command[:2] in (['systemctl', 'start'], ['systemctl', 'stop']):
                self.assertFalse(any(name in command for name in ['vendo-vlan-sync.service', 'vendo-multiwan.service', 'vendo-access-sync.service', 'vendo-subscriber-worker.service']))

    def test_access_only_release_restarts_access_without_wan_vlan_or_web(self):
        self.make_archive({'access-sync.js': 'new access'})
        self.install_matching_source()
        (u.APP / 'access-sync.js').write_text('old access')
        u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'complete')
        self.assertEqual(self.status()['restarted_services'], ['vendo-access-sync.service'])

    def test_version_only_change_does_not_reinstall_dependencies(self):
        self.install_matching_source()
        (u.APP / 'package.json').write_text('{"version":"0.5.8"}')
        (u.APP / 'package-lock.json').write_text('{"name":"fixture","version":"0.5.8","lockfileVersion":3,"packages":{"":{"version":"0.5.8"}}}')
        u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'complete')
        self.assertFalse(any(args[:2] == ['npm', 'ci'] for args in self.commands))
        self.assertNotIn('vendo-subscriber-worker.service', self.status()['restarted_services'])

    def test_coin_start_during_preparation_refuses_without_stopping_services(self):
        with patch.object(u, 'active_coins', side_effect=[False, True]):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertFalse(any(args[:2] == ['systemctl', 'stop'] for args in self.commands))
        self.assertEqual((u.APP / 'server.js').read_text(), 'old code')

    def test_failed_verification_rolls_back_source_without_rewinding_new_runtime_files(self):
        original = u.publish_source
        def fail_after_publish(*args):
            original(*args)
            (u.APP / 'data/coins.db').write_text('new live record')
            (u.APP / '.env').write_text('new live local config')
            raise RuntimeError('verification failed')
        with patch.object(u, 'publish_source', side_effect=fail_after_publish):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertEqual((u.APP / 'server.js').read_text(), 'old code')
        self.assertEqual((u.APP / 'data/coins.db').read_text(), 'new live record')
        self.assertEqual((u.APP / '.env').read_text(), 'new live local config')
        self.assertFalse(any(args[0] == 'pg_restore' and any(a.startswith('--dbname') or a == '-d' for a in args) for args in self.commands))

    def test_stale_worker_cannot_complete_update(self):
        with patch.object(u, 'verify_workers', side_effect=[RuntimeError('stale acknowledgement'), None]):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertEqual((u.APP / 'server.js').read_text(), 'old code')

    def test_fresh_worker_query_rejects_old_revision_or_timestamp(self):
        queries = []
        def stale(args, **kwargs):
            queries.append(args[-1])
            return b'0\n'
        with patch.object(u, 'run', side_effect=stale), patch.object(u.time, 'sleep'):
            with self.assertRaisesRegex(RuntimeError, 'fresh successful acknowledgement'):
                self.verify_workers({}, ['vendo-access-sync.service'], 1234.5)
        self.assertIn('applied_at>=to_timestamp(1234.5)', queries[0])
        self.assertIn("revision=COALESCE((SELECT revision", queries[0])

    def test_shared_dependencies_identify_only_actual_consumers(self):
        stage = self.install_matching_source()
        for root in (u.APP, stage):
            (root / 'tools/shared.js').write_text('module.exports=1')
            (root / 'server.js').write_text("require('./tools/shared')")
            (root / 'access-sync.js').write_text("require('./tools/shared')")
            (root / 'vlan-sync.js').write_text("require('./tools/vlan-only')")
        self.assertEqual(u.affected_services(stage, ['tools/shared.js']), ['debian-vendoos.service', 'vendo-access-sync.service'])

    def test_crlf_only_shared_modules_are_not_published_or_restart_network_workers(self):
        self.make_archive({
            'server.js': "require('./postgres-db');\nconsole.log('controller-new');\n",
            'access-sync.js': "require('./postgres-db');\nconsole.log('access-new');\n",
            'multiwan-sync.js': "require('./postgres-db');\nrequire('./postgres-network');\n",
            'vlan-sync.js': "require('./postgres-db');\n",
            'tools/network-monitor.js': "require('../postgres-db');\n",
            'postgres-db.js': 'module.exports={shared:true};\n',
            'postgres-network.js': "module.exports={sql:'SELECT 1'};\n"})
        self.install_matching_source()
        (u.APP / 'server.js').write_text("require('./postgres-db');\nconsole.log('controller-old');\n")
        (u.APP / 'access-sync.js').write_text("require('./postgres-db');\nconsole.log('access-old');\n")
        original = {}
        for name in ('postgres-db.js', 'postgres-network.js'):
            file = u.APP / name
            original[name] = file.read_bytes().replace(b'\n', b'\r\n')
            file.write_bytes(original[name])
        u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'complete')
        self.assertEqual(self.status()['restarted_services'], ['debian-vendoos.service', 'vendo-access-sync.service'])
        for name, contents in original.items(): self.assertEqual((u.APP / name).read_bytes(), contents)
        self.assertFalse(any(args[:2] == ['npm', 'ci'] for args in self.commands))

    def test_binary_shell_and_opaque_files_keep_exact_byte_comparison(self):
        stage = self.root / 'text-comparison'
        stage.mkdir()
        for name, original, candidate in [
            ('public/logo.png', b'opaque\r\npayload', b'opaque\npayload'),
            ('deploy/debian/example.sh', b'#!/bin/sh\r\necho valid\r\n', b'#!/bin/sh\necho valid\n'),
            ('tools/opaque.js', b'\0data\r\n', b'\0data\n'),
            ('tools/non-utf8.js', b'\xffdata\r\n', b'\xffdata\n')]:
            for root, contents in ((u.APP, original), (stage, candidate)):
                file = root / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(contents)
            self.assertEqual(u.source_delta(stage, [name]), [name], name)

    def test_actual_code_changes_are_not_hidden_by_line_ending_comparison(self):
        stage = self.root / 'real-code-change'
        stage.mkdir()
        for root, contents in ((u.APP, b'const enabled=false;\r\n'), (stage, b'const enabled=true;\n')):
            (root / 'real-change.js').write_bytes(contents)
        self.assertEqual(u.source_delta(stage, ['real-change.js']), ['real-change.js'])

    def firewall_tables(self):
        first = [
            {'table': {'family': 'inet', 'name': 'vendo'}},
            {'chain': {'family': 'inet', 'table': 'vendo', 'name': 'forward', 'policy': 'drop'}},
            {'chain': {'family': 'inet', 'table': 'vendo', 'name': 'second'}},
            {'rule': {'family': 'inet', 'table': 'vendo', 'chain': 'forward', 'expr': [{'accept': None}]}},
            {'rule': {'family': 'inet', 'table': 'vendo', 'chain': 'forward', 'expr': [{'drop': None}]}}
        ]
        second = [
            {'table': {'family': 'ip', 'name': 'other'}},
            {'chain': {'family': 'ip', 'table': 'other', 'name': 'input', 'policy': 'accept'}}
        ]
        return first, second

    def test_firewall_table_order_is_canonical_in_new_and_saved_baselines(self):
        first, second = self.firewall_tables()
        before = copy.deepcopy(self.snapshot)
        before['network']['firewall'] = {'nftables': second + first}
        saved = copy.deepcopy(before)
        after = copy.deepcopy(before)
        after['network']['firewall'] = {'nftables': first + second}
        u.verify_preservation(before, after, [])
        self.assertEqual(before, saved, 'Do not rewrite a retained preservation baseline.')
        responses = iter([second + first, first + second])
        def snapshot_run(args, **kwargs):
            return json.dumps({'nftables': next(responses)} if args[0] == 'nft' else []).encode()
        with patch.object(u, 'run', side_effect=snapshot_run):
            self.assertEqual(u.network_state(), u.network_state())

    def test_firewall_chain_rule_and_expression_changes_still_fail_preservation(self):
        first, second = self.firewall_tables()
        before = copy.deepcopy(self.snapshot)
        before['network']['firewall'] = {'nftables': first + second}
        for changed in [
            [first[0], first[2], first[1], first[3], first[4]],
            [first[0], first[1], first[2], first[4], first[3]]]:
            after = copy.deepcopy(before)
            after['network']['firewall'] = {'nftables': second + changed}
            with self.assertRaisesRegex(RuntimeError, 'Protected network'):
                u.verify_preservation(before, after, [])
        after = copy.deepcopy(before)
        after['network']['firewall']['nftables'][3]['rule']['expr'] = [{'drop': None}]
        with self.assertRaisesRegex(RuntimeError, 'Protected network'):
            u.verify_preservation(before, after, [])

    def test_unknown_firewall_output_is_not_discarded_or_order_normalized(self):
        first, second = self.firewall_tables()
        before = {'nftables': [{'future-global': {'unknown': True}}] + first + second}
        after = {'nftables': [{'future-global': {'unknown': True}}] + second + first}
        self.assertNotEqual(u.canonical_firewall(before), u.canonical_firewall(after))

    def test_preservation_check_rejects_changed_records_and_unrelated_service(self):
        before = copy.deepcopy(self.snapshot)
        after = copy.deepcopy(before)
        after['records']['fixture']['count'] = 1
        with self.assertRaisesRegex(RuntimeError, 'records'):
            u.verify_preservation(before, after, [])
        after = copy.deepcopy(before)
        after['services']['vendo-multiwan.service']['MainPID'] = '999'
        with self.assertRaisesRegex(RuntimeError, 'unrelated service'):
            u.verify_preservation(before, after, ['debian-vendoos.service'])

    def test_pinned_commit_change_refuses_before_maintenance(self):
        with patch.object(u, 'download', return_value=json.dumps({'object': {'sha': 'c' * 40}}).encode()):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertIn('GitHub main changed', self.status()['message'])
        self.assertFalse(any(args[:2] == ['systemctl', 'stop'] for args in self.commands))

    def test_operations_bootstrap_missing_refuses_before_any_service_stop(self):
        u.OPERATIONS_REQUESTS.rmdir()
        u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertIn('bootstrap', self.status()['message'])
        self.assertFalse(any(args[:2] == ['systemctl', 'stop'] for args in self.commands))

    def test_missing_busybox_and_mount_refuse_before_stopping_core_services(self):
        with patch.object(u.shutil, 'which', side_effect=lambda name, path=None: None if name in ('busybox', 'mount') else '/usr/bin/' + name):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertIn('Local test/recovery prerequisites', self.status()['message'])
        self.assertIn('busybox', self.status()['message'])
        self.assertIn('mount', self.status()['message'])
        self.assertFalse(any(args[:2] == ['systemctl', 'stop'] for args in self.commands))
        self.assertEqual((u.APP / 'server.js').read_text(), 'old code')
        self.assertFalse((u.STATE / 'recovery.json').exists())

    def test_missing_postgresql_server_binaries_refuse_before_maintenance(self):
        (u.POSTGRES_BIN_ROOT / '18/bin/initdb').unlink()
        u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertIn('PostgreSQL server tools', self.status()['message'])
        self.assertFalse(any(args[:2] == ['systemctl', 'stop'] for args in self.commands))
        self.assertEqual((u.APP / 'server.js').read_text(), 'old code')

    def test_rehearsal_tools_are_resolved_only_from_the_fixed_system_path(self):
        with patch.object(u.shutil, 'which', return_value='/usr/bin/fixture') as which:
            u.operations_ready()
        self.assertEqual({call.args[0] for call in which.call_args_list}, set(u.OPERATIONS_TOOLS))
        self.assertTrue(all(call.kwargs.get('path') == u.SAFE_PATH for call in which.call_args_list))

    def test_low_disk_space_refuses_without_deleting_recovery_files(self):
        old = u.BACKUPS / 'existing.dump'
        old.write_text('restorable backup')
        usage = types.SimpleNamespace(total=16*1024**3, free=128*1024**2)
        with patch.object(u.shutil, 'disk_usage', return_value=usage): u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertIn('staging space', self.status()['message'])
        self.assertEqual(old.read_text(), 'restorable backup')
        self.assertFalse(any(args[:2] == ['systemctl', 'stop'] for args in self.commands))

    def test_preexisting_disabled_operations_triggers_stay_disabled(self):
        u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'complete')
        self.assertFalse(any(args[:3] == ['systemctl', 'enable', '--now'] and any(a.startswith('kingsos-operations.') for a in args) for args in self.commands))
        self.assertFalse((u.STATE / 'operations-init.json').exists())
        self.assertNotIn(['systemctl', 'start', 'kingsos-operations.service'], self.commands)

    def test_only_new_operations_triggers_are_enabled(self):
        for unit in ('kingsos-operations.path', 'kingsos-operations.timer'):
            (u.UNITS / unit).unlink()
            self.snapshot['services'][unit] = {'LoadState': 'not-found'}
        u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'complete')
        for unit in ('kingsos-operations.path', 'kingsos-operations.timer'):
            self.assertIn(['systemctl', 'enable', '--now', unit], self.commands)
        marker = u.STATE / 'operations-init.json'
        self.assertEqual(marker.stat().st_mode & 0o777, 0o600)
        self.assertNotIn(['systemctl', 'start', 'kingsos-operations.service'], self.commands)

    @unittest.skipUnless(hasattr(u.fcntl, 'flock'), 'POSIX deployment flock required')
    def test_first_operations_initialization_runs_only_after_deployment_flock_closes(self):
        marker = self.init_marker()
        original = u.run
        def start(args, **kwargs):
            if args == ['systemctl', 'start', 'kingsos-operations.service']:
                with open(u.DEPLOYMENT_LOCK, 'a') as probe:
                    u.fcntl.flock(probe, u.fcntl.LOCK_EX | u.fcntl.LOCK_NB)
                self.ready_heartbeat()
            return original(args, **kwargs)
        with patch.object(u, 'run', side_effect=start): self.worker_main()
        self.assertFalse(marker.exists())
        self.assertEqual(self.commands.count(['systemctl', 'start', 'kingsos-operations.service']), 1)

    @unittest.skipUnless(hasattr(u.fcntl, 'flock'), 'POSIX deployment flock required')
    def test_pending_operations_initialization_survives_failure_and_retries_next_worker_start(self):
        marker = self.init_marker()
        original = u.run
        attempts = []
        def start(args, **kwargs):
            if args == ['systemctl', 'start', 'kingsos-operations.service']:
                with open(u.DEPLOYMENT_LOCK, 'a') as probe:
                    u.fcntl.flock(probe, u.fcntl.LOCK_EX | u.fcntl.LOCK_NB)
                attempts.append(True)
                if len(attempts) == 1: raise RuntimeError('temporary broker start failure')
                self.ready_heartbeat()
            return original(args, **kwargs)
        with patch.object(u, 'run', side_effect=start):
            with self.assertRaisesRegex(RuntimeError, 'temporary broker'): self.worker_main()
            self.assertTrue(marker.exists())
            self.assertEqual(marker.stat().st_mode & 0o777, 0o600)
            self.worker_main()
        self.assertFalse(marker.exists())
        self.assertEqual(len(attempts), 2)

    def test_disabled_operations_trigger_is_not_started_by_pending_initialization(self):
        marker = self.init_marker()
        original = u.run
        def disabled(args, **kwargs):
            if args[:3] == ['systemctl', 'is-active', '--quiet']:
                raise u.subprocess.CalledProcessError(3, args)
            return original(args, **kwargs)
        with patch.object(u, 'run', side_effect=disabled): u.initialize_operations()
        self.assertTrue(marker.exists())
        self.assertNotIn(['systemctl', 'start', 'kingsos-operations.service'], self.commands)
        self.assertFalse(any(args[:2] == ['systemctl', 'enable'] for args in self.commands))

    def test_no_fresh_heartbeat_keeps_initialization_marker_for_retry(self):
        marker = self.init_marker()
        (u.OPERATIONS_STATE / 'summary.json').write_text('{"worker_ready":true,"updated_at":"2001-01-01T00:00:00Z"}')
        with self.assertRaisesRegex(RuntimeError, 'fresh ready heartbeat'): u.initialize_operations()
        self.assertTrue(marker.exists())

    def test_untrusted_pending_initialization_marker_cannot_start_services(self):
        marker = self.init_marker()
        marker.chmod(0o644)
        with self.assertRaisesRegex(ValueError, 'Unsafe pending Operations'): u.initialize_operations()
        self.assertNotIn(['systemctl', 'start', 'kingsos-operations.service'], self.commands)

    def test_paid_access_and_kernel_counters_are_protected(self):
        before = copy.deepcopy(self.snapshot)
        before['paid'] = {'records': [{'id': 1, 'mac': 'aa:bb:cc:dd:ee:ff', 'ip': '10.88.0.2', 'bytes_in': 100, 'bytes_out': 100}],
                          'sets': {'allowed_macs': {'aa:bb:cc:dd:ee:ff': 0}, 'accounting_upload': {'10.88.0.2': 50}, 'accounting_download': {'10.88.0.2': 50}}}
        after = copy.deepcopy(before)
        after['paid']['sets']['allowed_macs'] = {}
        with self.assertRaisesRegex(RuntimeError, 'lost kernel internet access'):
            u.verify_preservation(before, after, [])
        after = copy.deepcopy(before)
        after['paid']['sets']['accounting_upload']['10.88.0.2'] = 0
        with self.assertRaisesRegex(RuntimeError, 'kernel traffic counter decreased'):
            u.verify_preservation(before, after, [])
        before['paid']['records'][0]['expires_at'] = '2099-01-01T00:00:00Z'
        after = copy.deepcopy(before)
        after['paid']['records'] = []
        with self.assertRaisesRegex(RuntimeError, 'unexpired paid access record disappeared'):
            u.verify_preservation(before, after, [])
        before['paid']['records'][0]['expires_at'] = '2001-01-01T00:00:00Z'
        u.verify_preservation(before, after, [])

    def test_verified_commit_resumes_finalization_without_source_rollback(self):
        with patch.object(u, 'finish_verified', side_effect=OSError('timer temporarily unavailable')):
            with self.assertRaises(OSError): u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'finalization_pending')
        journal = json.loads((u.STATE / 'recovery.json').read_text())
        self.assertTrue(journal['verified'])
        self.assertEqual((u.APP / 'server.js').read_text(), 'new code')
        self.commands.clear()
        u.finish_verified(journal, recovery=True)
        self.assertEqual(self.status()['phase'], 'complete')
        self.assertFalse(any(args[:2] == ['systemctl', 'stop'] for args in self.commands))
        self.assertFalse((u.STATE / 'recovery.json').exists())

    def test_preservation_failure_cannot_be_reported_as_a_successful_rollback(self):
        changed = copy.deepcopy(self.snapshot)
        changed['records']['fixture']['count'] = 1
        with patch.object(u, 'preservation_snapshot', side_effect=[copy.deepcopy(self.snapshot), changed, changed]):
            with self.assertRaisesRegex(RuntimeError, 'records'): u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'rollback_failed')
        self.assertTrue(self.pause.exists())
        self.assertTrue((u.STATE / 'recovery.json').exists())

    def test_download_failure_does_not_pause(self):
        with patch.object(u, 'download', side_effect=OSError('offline')):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertFalse(self.pause.exists())

    def test_invalid_python_worker_is_rejected_before_maintenance(self):
        self.make_archive({'tools/recovery-system.py': 'def invalid(:'})
        u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertFalse(any(args[:2] == ['systemctl', 'stop'] for args in self.commands))

    def test_radius_dependency_fails_before_any_install_or_service_stop(self):
        with patch.object(u, 'radius_dependencies', side_effect=ValueError('Active RADIUS dependency')):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertIn('RADIUS', self.status()['message'])
        self.assertFalse(any(args[0] in ('rsync', 'pg_dump') or args[:2] == ['systemctl', 'stop'] for args in self.commands))
        self.assertEqual((u.APP / 'erp/app.js').read_text(), 'old retired app')
        self.assertFalse(self.pause.exists())

    def test_core_assets_and_retired_statuses_are_verified_without_network(self):
        for name in u.CORE_FILES:
            file = u.APP / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text('fixture ' + name)
        routes = {'/admin': ('public/admin.html', 'text/html'),
                  '/assets/admin.js': ('public/admin.js', 'text/javascript'),
                  '/assets/portal.css': ('public/portal.css', 'text/css'),
                  '/assets/app.js': ('public/app.js', 'text/javascript')}
        class Response:
            status = 200
            def __init__(self, url, mime, body):
                self.url, self.body = url, body
                self.headers = types.SimpleNamespace(get_content_type=lambda: mime)
            def geturl(self): return self.url
            def read(self, size): return self.body[:size]
            def __enter__(self): return self
            def __exit__(self, *args): pass
        seen = []
        def open_fixture(url, **kwargs):
            seen.append(url)
            route = u.urlparse(url).path
            if route in routes:
                filename, mime = routes[route]
                return Response(url, mime, (u.APP / filename).read_bytes())
            if route == '/': return Response(url, 'text/html', b'<main id="coinModal"></main>')
            raise u.urllib.error.HTTPError(url, 410, 'Gone', None, None)
        opener = types.SimpleNamespace(open=open_fixture)
        with patch.object(u.urllib.request, 'build_opener', return_value=opener):
            self.verify_vendo(3080)
        self.assertIn('http://127.0.0.1:3080/api/admin/isp/snapshot', seen)
        self.assertIn('http://127.0.0.1:3080/assets/admin.js', seen)

    def test_traversal_and_links_rejected(self):
        self.make_archive({'../../escape': 'bad'})
        with self.assertRaisesRegex(ValueError, 'Unsafe'):
            u.extract(self.archive, self.root / 'extract', self.sha)
        with tarfile.open(self.archive, 'w:gz') as archive:
            member = tarfile.TarInfo('UBUNTU-VENDO-' + self.sha + '/server.js')
            member.type = tarfile.SYMTYPE
            member.linkname = '/etc/passwd'
            archive.addfile(member)
        with self.assertRaisesRegex(ValueError, 'links'):
            u.extract(self.archive, self.root / 'extract2', self.sha)

    def test_interrupted_install_can_recover_from_durable_journal(self):
        # Simulate power loss during source installation, then recover using persisted intent.
        def interrupted(*args):
            (u.APP / 'server.js').write_text('partial install')
            raise KeyboardInterrupt()
        with patch.object(u, 'publish_source', side_effect=interrupted):
            with self.assertRaises(KeyboardInterrupt):
                u.perform(self.job)
        self.assertTrue(self.pause.exists())
        job = json.loads((u.STATE / 'recovery.json').read_text())
        u.rollback(job)
        self.assertEqual((u.APP / 'server.js').read_text(), 'old code')
        self.assertFalse(self.pause.exists())
        self.assertEqual(self.status()['phase'], 'failed')


if __name__ == '__main__':
    unittest.main()
