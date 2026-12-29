"""Adversarial filesystem boundary checks for the root operations handoff.

Temporary paths only. No database, network or systemd actions are invoked.
"""
import errno
import importlib.util
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('operations_claim', Path(__file__).resolve().parents[1] / 'deploy/debian/kingsos-operations.py')
ops = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)


@unittest.skipUnless(os.name == 'posix', 'Linux request filesystem boundary required')
class ClaimReview(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory(prefix='kingsos-claim-review-')
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name)
        self.requests = self.root / 'requests'
        self.pending = self.root / 'pending'
        self.requests.mkdir(mode=0o770)
        self.pending.mkdir(mode=0o700)
        self.ident = '12345678-1234-1234-1234-123456789012'
        self.source = self.requests / (self.ident + '.request')
        self.target = self.pending / self.source.name
        self.payload = {'id': self.ident, 'task': 'bundle', 'options': {'encrypted': True, 'password': 'private-export-passphrase'}}
        self.source.write_text(json.dumps(self.payload))
        self.source.chmod(0o600)

    def test_private_copy_cannot_be_mutated_through_original_open_descriptor(self):
        with open(self.source, 'r+b') as retained:
            original_inode = os.fstat(retained.fileno()).st_ino
            ops.claim_request(self.source, self.target, os.getuid())
            retained.seek(0)
            retained.write(b'changed through retained web descriptor')
            retained.truncate()
            retained.flush()
        self.assertNotEqual(self.target.stat().st_ino, original_inode)
        self.assertEqual(json.loads(self.target.read_text()), self.payload)
        self.assertEqual(stat.S_IMODE(self.target.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.pending.stat().st_mode), 0o700)
        if os.geteuid() == 0: self.assertEqual(self.target.stat().st_uid, 0)

    def test_preexisting_pending_collision_is_never_overwritten_or_deleted(self):
        self.target.write_text('existing durable request')
        before = self.target.stat()
        with self.assertRaises(FileExistsError):
            ops.claim_request(self.source, self.target, os.getuid())
        self.assertEqual(self.target.read_text(), 'existing durable request')
        self.assertEqual(self.target.stat().st_ino, before.st_ino)
        self.assertTrue(self.source.is_file())

    def test_publication_error_keeps_original_and_published_copy_for_retry(self):
        with patch.object(ops, 'sync_directory', side_effect=OSError(errno.EIO, 'injected directory sync failure')):
            with self.assertRaises(OSError): ops.claim_request(self.source, self.target, os.getuid())
        self.assertEqual(json.loads(self.source.read_text()), self.payload)
        self.assertEqual(json.loads(self.target.read_text()), self.payload)
        self.assertEqual(stat.S_IMODE(self.target.stat().st_mode), 0o600)

    def test_invalid_and_excessively_readable_input_cannot_publish(self):
        self.source.chmod(0o660)
        with self.assertRaises(ValueError): ops.claim_request(self.source, self.target, os.getuid())
        self.assertFalse(self.target.exists())
        self.source.chmod(0o600)
        self.source.write_text('{invalid-json')
        with self.assertRaises(ValueError): ops.claim_request(self.source, self.target, os.getuid())
        self.assertFalse(self.target.exists())
        self.assertTrue(self.source.exists())

    def test_rejection_quarantines_link_without_following_target(self):
        outside = self.root / 'protected-record'
        outside.write_text('keep protected record')
        self.source.unlink()
        self.source.symlink_to(outside)
        with self.assertRaises(OSError): ops.claim_request(self.source, self.target, os.getuid())
        ops.reject_request(self.source)
        rejected = list(self.requests.glob('.rejected-*'))
        self.assertEqual(len(rejected), 1)
        self.assertTrue(rejected[0].is_symlink())
        self.assertEqual(outside.read_text(), 'keep protected record')
        self.assertFalse(self.target.exists())

    def test_rejection_does_not_recursively_remove_directory_contents(self):
        self.source.unlink()
        self.source.mkdir()
        (self.source / 'preserve').write_text('nested record')
        with self.assertRaises(ValueError): ops.claim_request(self.source, self.target, os.getuid())
        ops.reject_request(self.source)
        rejected = next(self.requests.glob('.rejected-*'))
        self.assertEqual((rejected / 'preserve').read_text(), 'nested record')

    def test_fifo_refused_without_waiting_for_a_writer(self):
        self.source.unlink()
        os.mkfifo(self.source, 0o600)
        with self.assertRaises(ValueError): ops.claim_request(self.source, self.target, os.getuid())
        self.assertFalse(self.target.exists())

    def test_cross_filesystem_publication_retains_private_permissions(self):
        if not Path('/dev/shm').is_dir(): self.skipTest('tmpfs required')
        with tempfile.TemporaryDirectory(prefix='kingsos-claim-target-', dir='/dev/shm') as scratch:
            target = Path(scratch) / self.source.name
            if self.source.stat().st_dev == target.parent.stat().st_dev: self.skipTest('two filesystems required')
            self.assertEqual(ops.claim_request(self.source, target, os.getuid()), self.payload)
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)
            self.assertFalse(self.source.exists())


if __name__ == '__main__': unittest.main()
