"""Offline ERP update packaging/health rehearsal. Never installs or probes services."""
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import types
import unittest
from email.message import Message
from unittest.mock import patch, Mock

# The root updater runs on Linux. Only pure extraction/HTTP-mock checks run on
# Windows; Unix-only imports are placeholders, never used to perform operations.
if os.name != 'posix':
    for name in ('fcntl', 'grp', 'pwd'):
        sys.modules.setdefault(name, types.ModuleType(name))
spec = importlib.util.spec_from_file_location('legacy_updater_tests', Path(__file__).with_name('github-update.test.py'))
legacy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(legacy)
u = legacy.u
SHA = 'a' * 40
ASSETS = {'erp/index.html': '<!doctype html><title>ISP ERP</title>', 'erp/app.js': "'use strict';", 'erp/style.css': 'body{color:black}'}


def archive_file(path, version='0.22.1', assets=True, extra=None):
    files = {name: 'fixture source' for name in ['server.js', 'system-updates.js', 'package-lock.json', 'deploy/debian/github-update.py']}
    files.update({'deploy/debian/' + unit: 'fixture unit' for unit in u.UNIT_FILES})
    files['package.json'] = json.dumps({'version': version})
    if assets:
        files.update(ASSETS)
    files.update(extra or {})
    with tarfile.open(path, 'w:gz') as archive:
        for name, value in files.items():
            data = value.encode()
            member = tarfile.TarInfo('UBUNTU-VENDO-' + SHA + '/' + name)
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))


class ErpPackaging(unittest.TestCase):
    def test_imported_billing_source_excludes_runtime_data(self):
        source = 'integrations/mikrotik-billing/'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive_file(root / 'ok.tgz', extra={source + 'public/index.html': '<title>Billing</title>', source + 'db/database.js': '// schema source', source + 'public/data/network-device-library.json': '{}'})
            files = u.extract(root / 'ok.tgz', root / 'ok', SHA)
            self.assertIn(source + 'public/index.html', files)
            self.assertIn(source + 'db/database.js', files)
            for i, name in enumerate(['db/billing.db', 'config/session-secret', '.env', 'uploads/private.jpg', 'public/data/customer.json']):
                archive_file(root / ('bad' + str(i) + '.tgz'), extra={source + name: 'private'})
                with self.assertRaisesRegex(ValueError, 'forbidden|public reference'):
                    u.extract(root / ('bad' + str(i) + '.tgz'), root / ('bad' + str(i)), SHA)

    def test_version_gate_keeps_old_releases_compatible(self):
        for version in ('0.21.9', '0.5.9'):
            self.assertFalse(u.requires_erp(version))
        for version in ('0.22.0', '0.22.1', '0.22.1-rc.1', '1.0.0'):
            self.assertTrue(u.requires_erp(version))

    def test_archive_extracts_all_erp_files_and_preserves_runtime_allowlist(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive_file(root / 'release.tgz', extra={'firmware/private.bin': 'not deployed', 'data/secrets': 'not deployed'})
            files = u.extract(root / 'release.tgz', root / 'source', SHA)
            for filename, value in ASSETS.items():
                self.assertIn(filename, files)
                self.assertEqual((root / 'source' / filename).read_text(), value)
            self.assertFalse((root / 'source/firmware').exists())
            self.assertFalse((root / 'source/data').exists())

    def test_new_release_missing_or_empty_erp_is_rejected_before_install(self):
        for extra in ({}, {'erp/app.js': ''}):
            with self.subTest(extra=extra), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                archive_file(root / 'release.tgz', assets=bool(extra), extra=extra)
                with self.assertRaisesRegex(ValueError, 'required ERP asset'):
                    u.extract(root / 'release.tgz', root / 'source', SHA)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive_file(root / 'old.tgz', version='0.21.9', assets=False)
            u.extract(root / 'old.tgz', root / 'source', SHA)

    def test_native_dashboard_requires_and_verifies_tools_assets(self):
        extra = {'erp/tools.css': 'body{color:black}', 'public/isp-platform.js': "'use strict';", 'public/isp-platform.css': '.isp-table{border:0}'}
        with tempfile.TemporaryDirectory() as tmp, patch.object(u, 'APP', Path(tmp) / 'source'):
            root = Path(tmp)
            archive_file(root / 'missing.tgz', version='0.23.0')
            with self.assertRaisesRegex(ValueError, 'required ERP asset'):
                u.extract(root / 'missing.tgz', root / 'missing', SHA)
            archive_file(root / 'release.tgz', version='0.23.0', extra=extra)
            u.extract(root / 'release.tgz', u.APP, SHA)
            routes = {}
            for prefix in ('/isp', '/erp'):
                for suffix, filename, mime in [('', 'erp/index.html', 'text/html'), ('/', 'erp/index.html', 'text/html'), ('/assets/app.js', 'erp/app.js', 'text/javascript'), ('/assets/style.css', 'erp/style.css', 'text/css'), ('/assets/tools.js', 'public/isp-platform.js', 'text/javascript'), ('/assets/tools-base.css', 'public/isp-platform.css', 'text/css'), ('/assets/tools.css', 'erp/tools.css', 'text/css')]:
                    routes['http://127.0.0.1:3080' + prefix + suffix] = (filename, mime)
            seen = []
            def response(url, **kwargs):
                seen.append(url)
                filename, mime = routes[url]
                headers = Message()
                headers['Content-Type'] = mime
                result = Mock(status=200, headers=headers)
                result.geturl.return_value = url
                result.read.return_value = (u.APP / filename).read_bytes()
                result.__enter__ = Mock(return_value=result)
                result.__exit__ = Mock(return_value=False)
                return result
            opener = Mock()
            opener.open.side_effect = response
            with patch.object(u.urllib.request, 'build_opener', return_value=opener):
                u.verify_erp(3080, '0.23.0')
                self.assertEqual(set(seen), set(routes))
                self.assertEqual(len(seen), 14)
                def corrupt(url, **kwargs):
                    r = response(url)
                    if url.endswith('/tools.js'):
                        r.read.return_value = b'wrong component'
                    return r
                opener.open.side_effect = corrupt
                with self.assertRaisesRegex(RuntimeError, 'ERP route health'):
                    u.verify_erp(3080, '0.23.0')

    def test_erp_traversal_and_symlink_still_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive_file(root / 'bad.tgz', extra={'erp/../../escape': 'bad'})
            with self.assertRaisesRegex(ValueError, 'Unsafe'):
                u.extract(root / 'bad.tgz', root / 'source', SHA)
            with tarfile.open(root / 'link.tgz', 'w:gz') as archive:
                member = tarfile.TarInfo('UBUNTU-VENDO-' + SHA + '/erp/app.js')
                member.type = tarfile.SYMTYPE
                member.linkname = '/etc/passwd'
                archive.addfile(member)
            with self.assertRaisesRegex(ValueError, 'links'):
                u.extract(root / 'link.tgz', root / 'link-source', SHA)

    def test_postinstall_checks_exact_routes_mime_and_committed_contents(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(u, 'APP', Path(tmp)):
            for filename, value in ASSETS.items():
                path = u.APP / filename
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(value.encode())
            urls = []
            def response(url, **kwargs):
                urls.append(url)
                filename, mime = ('erp/index.html', 'text/html') if url.endswith(('/erp', '/erp/', '/isp', '/isp/')) else ('erp/app.js', 'text/javascript') if url.endswith('app.js') else ('erp/style.css', 'text/css')
                headers = Message()
                headers['Content-Type'] = mime
                result = Mock(status=200, headers=headers)
                result.geturl.return_value = url
                result.read.return_value = ASSETS[filename].encode()
                result.__enter__ = Mock(return_value=result)
                result.__exit__ = Mock(return_value=False)
                return result
            opener = Mock()
            opener.open.side_effect = response
            with patch.object(u.urllib.request, 'build_opener', return_value=opener):
                u.verify_erp(3080, '0.22.1')
                self.assertEqual(urls, ['http://127.0.0.1:3080/erp', 'http://127.0.0.1:3080/erp/', 'http://127.0.0.1:3080/erp/assets/app.js', 'http://127.0.0.1:3080/erp/assets/style.css'])
                urls.clear()
                u.verify_erp(3080, '0.22.2')
                self.assertEqual(len(urls), 8)
                self.assertEqual(urls[4:], ['http://127.0.0.1:3080/isp', 'http://127.0.0.1:3080/isp/', 'http://127.0.0.1:3080/isp/assets/app.js', 'http://127.0.0.1:3080/isp/assets/style.css'])
                for failure in ('redirect', 'wrong-body', 'wrong-mime', '404'):
                    def invalid(url, **kwargs):
                        r = response(url)
                        if failure == 'redirect': r.geturl.return_value = 'http://127.0.0.1:3080/'
                        if failure == 'wrong-body': r.read.return_value = b'captive portal'
                        if failure == 'wrong-mime': r.headers.replace_header('Content-Type', 'text/plain')
                        if failure == '404': r.status = 404
                        return r
                    opener.open.side_effect = invalid
                    with self.subTest(failure=failure), self.assertRaisesRegex(RuntimeError, 'ERP route health'):
                        u.verify_erp(3080, '0.22.1')
            with patch.object(u.urllib.request, 'build_opener') as network:
                u.verify_erp(3080, '0.21.9')
                network.assert_not_called()


@unittest.skipUnless(os.name == 'posix', 'Root updater service rehearsal requires Unix filesystem semantics')
class ErpProtectedUpdate(unittest.TestCase):
    setUp = legacy.UpdaterTest.setUp
    make_archive = legacy.UpdaterTest.make_archive
    status = legacy.UpdaterTest.status

    def test_stage_checks_erp_javascript_and_installs_complete_package(self):
        self.make_archive({'package.json': '{"version":"0.22.1"}', **ASSETS})
        with patch.object(u, 'verify_erp') as verify, patch.object(u, 'run', wraps=u.run) as commands, patch.object(u.grp, 'getgrnam', return_value=types.SimpleNamespace(gr_gid=0)):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'complete')
        self.assertTrue(any(call.args[0][1:2] == ['--check'] and call.args[0][-1].endswith('/erp/app.js') for call in commands.call_args_list))
        verify.assert_called_once_with(3080, '0.22.1')
        self.assertTrue((u.APP / 'erp/index.html').is_file())

    def test_failed_erp_health_uses_existing_rollback_and_never_marks_complete(self):
        self.make_archive({'package.json': '{"version":"0.22.1"}', **ASSETS})
        with patch.object(u, 'verify_erp', side_effect=RuntimeError('ERP route missing')), patch.object(u.grp, 'getgrnam', return_value=types.SimpleNamespace(gr_gid=0)):
            u.perform(self.job)
        self.assertEqual(self.status()['phase'], 'failed')
        self.assertEqual((u.APP / 'server.js').read_text(), 'old code')
        self.assertTrue((u.APP / 'node_modules/old').is_file())
        self.assertFalse(self.pause.exists())
        self.assertFalse((u.STATE / 'recovery.json').exists())


if __name__ == '__main__':
    unittest.main()
