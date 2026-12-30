"""Recovery boundary tests. No real service, network or database is accessed."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import tarfile
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("recovery", Path(__file__).resolve().parents[1] / "tools/recovery-system.py")
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)


class RecoveryTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        capacity = patch.object(r.shutil, "disk_usage", return_value=types.SimpleNamespace(
            total=100 * 1024**3, free=90 * 1024**3, used=10 * 1024**3))
        capacity.start()
        self.addCleanup(capacity.stop)
        self.root = Path(self.temp.name)
        for name in ("app", "state", "backups", "data", "config", "netplan", "postgresql"):
            (self.root / name).mkdir()
        self.job = self.root / "state/jobs/fixture"
        self.job.mkdir(parents=True)
        self.calls = []
        self.status = {"archive_mode": "off", "wal_level": "replica", "archive_command_set": False,
                       "archive_library_set": False, "last_archived_at": None, "last_failed_at": None,
                       "failed_count": 0, "archived_count": 0, "pending_restart": False, "extra_tablespaces": 0,
                       "cluster_bytes": 64 * 1024**2}
        self.context = {"testing": True, "app": self.root / "app", "state": self.root / "state",
                        "backups": self.root / "backups", "job": self.job,
                        "env": {"DATA_DIR": str(self.root / "data"), "POSTGRES_DB": "vendoos"},
                        "roots": {"config": self.root / "config", "system/netplan": self.root / "netplan",
                                  "system/postgresql": self.root / "postgresql"}, "runner": self.fake_run}
        (self.root / "app/package.json").write_text(json.dumps({"version": "0.49.6"}))
        (self.root / "app/server.js").write_text("// application fixture")
        (self.root / "app/node_modules").mkdir()
        (self.root / "app/node_modules/cache.js").write_text("must not be copied")
        (self.root / "data/subscriber-encryption.key").write_bytes(bytes(range(32)))
        (self.root / "data/paymongo.key").write_bytes(b"payment-secret")
        (self.root / "data/portal-assets").mkdir()
        (self.root / "data/portal-assets/logo.png").write_bytes(b"customer-logo")
        (self.root / "config/vendo.env").write_text("PROVISION_KEY=station-secret\nADMIN_PASSWORD=owner-secret\n")
        (self.root / "netplan/90-vendo.yaml").write_text("network: {version: 2}")
        (self.root / "postgresql/postgresql.conf").write_text("archive_mode=off")
        self.password = self.root / "recovery-password"
        self.password.write_bytes(b"long random recovery passphrase")
        os.chmod(self.password, 0o600)

    def fake_run(self, args, **kwargs):
        self.calls.append((args, kwargs))
        if "pg_dump" in args:
            kwargs["stdout"].write(b"PGDMP-fixture-consistent-snapshot")
        if "pg_basebackup" in args:
            target = Path(next(a.split("=", 1)[1] for a in args if a.startswith("--pgdata=")))
            for name in ("base.tar", "pg_wal.tar", "backup_manifest"):
                (target / name).write_bytes(b"physical-fixture-" + name.encode())
        if "psql" in args:
            if "SELECT pg_database_size(current_database())" in args:
                return types.SimpleNamespace(stdout=b"67108864")
            return types.SimpleNamespace(stdout=json.dumps(self.status).encode())
        return types.SimpleNamespace(stdout=b"verified")

    def bundle(self, **kwargs):
        return r.create_bundle(self.context, **kwargs)

    def members(self, path):
        with tarfile.open(path, "r:gz") as archive:
            return {m.name: archive.extractfile(m).read() for m in archive}

    def tampered(self, original, *, replacements=None, additions=(), missing=()):
        result = self.job / ("tampered-" + os.urandom(4).hex() + ".tar.gz")
        with tarfile.open(original, "r:gz") as src, tarfile.open(result, "w:gz") as out:
            for member in src:
                if member.name in missing:
                    continue
                body = (replacements or {}).get(member.name, src.extractfile(member).read())
                info = tarfile.TarInfo(member.name)
                info.size = len(body)
                out.addfile(info, io.BytesIO(body))
            for name, value, kind in additions:
                info = tarfile.TarInfo(name)
                info.type = kind
                if kind in (tarfile.SYMTYPE, tarfile.LNKTYPE):
                    info.linkname = "../../etc/passwd"
                else:
                    info.size = len(value)
                out.addfile(info, io.BytesIO(value) if info.isfile() else None)
        return result

    def test_bundle_contains_complete_durable_state_but_no_dependencies(self):
        result = self.bundle()
        files = self.members(result["path"])
        self.assertEqual(files[r.DATABASE], b"PGDMP-fixture-consistent-snapshot")
        self.assertEqual(files["data/subscriber-encryption.key"], bytes(range(32)))
        self.assertEqual(files["data/portal-assets/logo.png"], b"customer-logo")
        self.assertIn("config/vendo.env", files)
        self.assertIn("system/netplan/90-vendo.yaml", files)
        self.assertIn("system/postgresql/postgresql.conf", files)
        self.assertNotIn("source/node_modules/cache.js", files)
        self.assertTrue(result["verified"])
        self.assertEqual(result["sha256"], hashlib.sha256(Path(result["path"]).read_bytes()).hexdigest())
        self.assertEqual(len(self.calls), 3)
        self.assertIn("--lock-wait-timeout=5s", self.calls[1][0])
        self.assertNotIn("owner-secret", json.dumps(result))
        self.assertNotIn("station-secret", json.dumps(result))
        self.assertEqual(json.loads(files["manifest.json"])["source_database_bytes"], 64 * 1024**2)
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE(Path(result["path"]).stat().st_mode), 0o600)

    def test_existing_archives_unchanged_and_names_unique(self):
        old = self.root / "backups/old-records.dump"
        old.write_bytes(b"keep-records")
        before = old.stat()
        first, second = self.bundle(), self.bundle()
        self.assertNotEqual(first["path"], second["path"])
        self.assertEqual(old.read_bytes(), b"keep-records")
        self.assertEqual(before.st_mtime_ns, old.stat().st_mtime_ns)
        self.assertFalse(any(p.suffix == ".partial" for p in self.root.joinpath("backups").iterdir()))

    def test_traversal_links_devices_duplicate_and_unexpected_members_rejected(self):
        original = self.bundle()["path"]
        for name, kind in [("../../escape", tarfile.REGTYPE), ("/etc/passwd", tarfile.REGTYPE),
                           ("data/../escape", tarfile.REGTYPE), ("data\\escape", tarfile.REGTYPE),
                           ("arbitrary/file", tarfile.REGTYPE), ("data/link", tarfile.SYMTYPE),
                           ("data/hard", tarfile.LNKTYPE), ("data/device", tarfile.CHRTYPE),
                           (r.DATABASE, tarfile.REGTYPE)]:
            with self.subTest(name=name, kind=kind):
                path = self.tampered(original, additions=[(name, b"bad", kind)])
                with self.assertRaises(r.RecoveryError):
                    r.inspect_bundle(path, context=self.context)
        self.assertFalse((self.root / "escape").exists())

    def test_hash_mismatch_missing_members_and_malformed_manifest_fail(self):
        original = self.bundle()["path"]
        cases = [dict(replacements={r.DATABASE: b"changed database"}),
                 dict(missing=["data/subscriber-encryption.key"]),
                 dict(replacements={"manifest.json": b"{}"}),
                 dict(replacements={"manifest.json": b"not json"})]
        for case in cases:
            with self.subTest(case=case):
                with self.assertRaises(r.RecoveryError):
                    r.verify_bundle(self.context, path=self.tampered(original, **case))

    def test_encrypted_export_requires_passphrase_and_authenticates_tamper(self):
        result = self.bundle(encrypted=True, password_file=self.password)
        self.assertTrue(result["encrypted"])
        contents = Path(result["path"]).read_bytes()
        self.assertTrue(contents.startswith(r.MAGIC))
        self.assertNotIn(b"station-secret", contents)
        with self.assertRaises(r.RecoveryError):
            r.inspect_bundle(result["path"], context=self.context)
        status = r.inspect_bundle(result["path"], context=self.context, password_file=self.password)
        self.assertTrue(status["verified"])
        self.password.write_bytes(b"different sufficiently long password")
        with self.assertRaisesRegex(r.RecoveryError, "authentication failed"):
            r.inspect_bundle(result["path"], context=self.context, password_file=self.password)
        self.password.write_bytes(b"long random recovery passphrase")
        changed = self.job / "tampered.enc"
        changed.write_bytes(contents[:-1] + bytes([contents[-1] ^ 1]))
        with self.assertRaisesRegex(r.RecoveryError, "authentication failed"):
            r.inspect_bundle(changed, context=self.context, password_file=self.password)
        self.assertEqual(list(self.job.glob("decrypted-*")), [])

    def test_missing_crypto_never_falls_back_to_plain_export(self):
        with patch.object(r, "_crypto", side_effect=r.RecoveryError("Install python3-cryptography")):
            with self.assertRaisesRegex(r.RecoveryError, "cryptography"):
                self.bundle(encrypted=True, password_file=self.password)
        self.assertEqual(list(self.root.joinpath("backups").iterdir()), [])

    def test_weak_password_rejected(self):
        self.password.write_bytes(b"short")
        with self.assertRaisesRegex(r.RecoveryError, "16 characters"):
            self.bundle(encrypted=True, password_file=self.password)
        self.assertFalse(list(self.root.joinpath("backups").iterdir()))

    @unittest.skipIf(os.name == "nt", "Windows symlink creation depends on developer mode")
    def test_symlink_input_and_symlink_archive_rejected(self):
        source = self.root / "data/outside"
        source.symlink_to(self.password)
        with self.assertRaises(r.RecoveryError):
            self.bundle()
        source.unlink()
        output = self.bundle()["path"]
        link = self.job / "bundle-link.tar.gz"
        link.symlink_to(output)
        with self.assertRaises(r.RecoveryError):
            r.inspect_bundle(link, context=self.context)

    def test_bounds_enforced_before_publish(self):
        with patch.object(r, "MAX_FILES", 1):
            with self.assertRaisesRegex(r.RecoveryError, "safety limits"):
                self.bundle()
        with patch.object(r, "MAX_TOTAL", 10):
            with self.assertRaises(r.RecoveryError):
                self.bundle()
        self.assertEqual(list(self.root.joinpath("backups").iterdir()), [])

    def test_read_errors_do_not_leak_process_secrets(self):
        def fail(*args, **kwargs):
            raise subprocess.CalledProcessError(1, args[0], stderr=b"secret=do-not-expose")
        self.context["runner"] = fail
        with self.assertRaises(r.RecoveryError) as raised:
            self.bundle()
        self.assertNotIn("do-not-expose", str(raised.exception))

    def test_job_escape_and_backup_escape_rejected(self):
        self.context["job"] = self.root / "outside"
        with self.assertRaises(r.RecoveryError):
            self.bundle()
        self.context["job"] = self.job
        outsider = self.root / "not-a-backup.tar.gz"
        outsider.write_bytes(b"invalid")
        with self.assertRaisesRegex(r.RecoveryError, "inside backups"):
            r.inspect_bundle(outsider, context=self.context)

    def test_drill_uses_validated_payload_and_removes_only_its_workspace(self):
        output = self.bundle()["path"]
        before = Path(output).read_bytes()
        inspected = []
        def drill(request):
            payload = Path(request["payload"])
            inspected.append(payload)
            self.assertEqual((payload / r.DATABASE).read_bytes(), b"PGDMP-fixture-consistent-snapshot")
            self.assertEqual((payload / "data/subscriber-encryption.key").read_bytes(), bytes(range(32)))
            self.assertEqual(request["app"], str(self.context["app"]))
            return {"isolated": True, "restored": True, "tables_checked": 207, "credentials_checked": 2}
        self.context["drill_runner"] = drill
        result = r.drill_bundle(self.context, path=output)
        self.assertEqual(result["drill"], "passed")
        self.assertEqual(result["tables_checked"], 207)
        self.assertEqual(Path(output).read_bytes(), before)
        self.assertFalse(inspected[0].exists())
        self.assertFalse(any("createdb" in call[0] or "dropdb" in call[0] for call in self.calls))

    def test_drill_failure_cannot_report_passed(self):
        output = self.bundle()["path"]
        self.context["drill_runner"] = lambda request: {"isolated": False, "restored": True}
        with self.assertRaisesRegex(r.RecoveryError, "did not prove"):
            r.drill_bundle(self.context, path=output)
        self.assertFalse(list(self.job.glob("drill-*")))

    def test_pitr_readiness_does_not_claim_logical_dump_is_pitr(self):
        self.bundle()
        status = r.pitr_status(self.context)
        self.assertFalse(status["enabled"])
        self.assertFalse(status["ready"])
        self.assertEqual(status["base_backups"], 0)
        self.assertTrue(status["configuration_backup_required"])
        self.assertNotIn("archive_command", status)

    def test_pitr_apply_stages_only_without_restart_or_live_config_write(self):
        # Only the Linux deployment-path syntax check is injected on Windows.
        fullmatch = r.re.fullmatch
        def match(pattern, value):
            return True if os.name == "nt" and pattern == r"/[A-Za-z0-9_./-]+" else fullmatch(pattern, value)
        with patch.object(r.re, "fullmatch", side_effect=match):
            result = r.pitr_apply(self.context)
        text = Path(result["staged_configuration"]).read_text()
        self.assertIn("archive_mode = on", text)
        self.assertIn("--source %p --name %f", text)
        self.assertFalse(result["applied"])
        self.assertFalse(result["live_services_changed"])
        self.assertFalse(any("systemctl" in call[0] or "pg_ctl" in call[0] for call in self.calls))

    def test_base_backup_requires_active_archiving(self):
        with self.assertRaisesRegex(r.RecoveryError, "Enable and verify"):
            r.pitr_base_backup(self.context)
        self.status.update(archive_mode="on", archive_command_set=True, last_archived_at="2026-12-29T12:00:00Z", extra_tablespaces=1)
        with self.assertRaisesRegex(r.RecoveryError, "tablespaces"):
            r.pitr_base_backup(self.context)
        self.assertFalse(any("pg_basebackup" in call[0] for call in self.calls))

    def test_physical_base_backup_keeps_backup_root_permissions_and_chain(self):
        self.status.update(archive_mode="on", archive_command_set=True, last_archived_at="2026-12-29T12:00:00Z")
        root_before = self.context["backups"].stat()
        old = self.context["backups"] / "old.dump"
        old.write_bytes(b"existing chain")
        result = r.pitr_base_backup(self.context)
        self.assertTrue((Path(result["base"]) / "complete.json").exists())
        self.assertEqual(len(result["files"]), 3)
        self.assertTrue(Path(result["configuration_bundle"]).is_file())
        self.assertEqual(self.context["backups"].stat().st_mode, root_before.st_mode)
        self.assertEqual(old.read_bytes(), b"existing chain")
        self.assertFalse(any("systemctl" in call[0] for call in self.calls))

    def test_wal_archiving_idempotent_and_refuses_overwrite_or_traversal(self):
        old = os.getcwd()
        os.chdir(self.root)
        self.addCleanup(os.chdir, old)
        Path("pg_wal").mkdir()
        destination = self.root / "backups/wal"
        destination.mkdir()
        name = "000000010000000000000001"
        Path("pg_wal", name).write_bytes(b"segment-one")
        r.archive_wal("pg_wal/" + name, name, destination)
        r.archive_wal("pg_wal/" + name, name, destination)
        self.assertEqual((destination / name).read_bytes(), b"segment-one")
        Path("pg_wal", name).write_bytes(b"conflicting segment")
        with self.assertRaisesRegex(r.RecoveryError, "not overwritten"):
            r.archive_wal("pg_wal/" + name, name, destination)
        self.assertEqual((destination / name).read_bytes(), b"segment-one")
        with self.assertRaises(r.RecoveryError):
            r.archive_wal("../pg_wal/" + name, name, destination)
        with self.assertRaises(r.RecoveryError):
            r.archive_wal("pg_wal/../../etc/passwd", "../../etc/passwd", destination)
        self.assertEqual(list(destination.glob(".*")), [])

    def test_environment_is_data_not_executable_shell(self):
        file = self.root / "literal.env"
        file.write_text("# ignored\nADMIN_PASSWORD='a$b`touch nope`'\nPROVISION_KEY='$(touch /tmp/pwned)'\nexport EMPTY=\nDATABASE_URL=postgresql:///vendoos?host=/var/run/postgresql\n")
        values = r.read_environment(file)
        self.assertEqual(values["ADMIN_PASSWORD"], 'a$b`touch nope`')
        self.assertEqual(values["PROVISION_KEY"], '$(touch /tmp/pwned)')
        self.assertEqual(values["EMPTY"], "")
        self.assertFalse((self.root / "nope").exists())
        file.write_text("exit 1\n")
        with self.assertRaises(r.RecoveryError):
            r.read_environment(file)

    def test_daily_dump_contract_preserves_all_older_backups(self):
        old = self.root / "backups/vendo-20200101T000000Z.dump"
        old.write_bytes(b"old-restore-point")
        result = r.daily_backup(self.context)
        self.assertTrue(result["ok"])
        self.assertRegex(result["name"], r"^vendo-[0-9]{8}T[0-9]{6}Z\.dump$")
        self.assertEqual(old.read_bytes(), b"old-restore-point")
        self.assertEqual((self.root / "backups" / result["name"]).read_bytes(), b"PGDMP-fixture-consistent-snapshot")
        # Never overwrite a same-second backup.
        with self.assertRaises(FileExistsError):
            r.daily_backup(self.context)
        self.assertEqual(len(list(self.root.joinpath("backups").iterdir())), 2)

    def test_offsite_incomplete_config_keeps_local_dump(self):
        self.context["env"]["OFFSITE_BACKUP_PATH"] = "/srv/backups"
        with self.assertRaisesRegex(r.RecoveryError, "local dump has been preserved"):
            r.daily_backup(self.context)
        self.assertEqual(len(list(self.root.joinpath("backups").glob("vendo-*.dump"))), 1)
        self.assertFalse(any("scp" in call[0] for call in self.calls))

    def test_offsite_uses_legacy_encryption_and_pinned_ssh_contract(self):
        ssh = self.root / "ssh-key"
        ssh.write_bytes(b"fixture private key")
        self.context["env"].update(OFFSITE_BACKUP_SSH_TARGET="backups@backup.example.com",
            OFFSITE_BACKUP_PATH="/srv/kingsos", OFFSITE_BACKUP_SSH_KEY=str(ssh),
            OFFSITE_BACKUP_ENCRYPTION_KEY_FILE=str(self.password))
        result = r.daily_backup(self.context)
        openssl = next(args for args, _ in self.calls if args[0] == "openssl")
        scp = next(args for args, _ in self.calls if args[0] == "scp")
        self.assertIn("-aes-256-cbc", openssl)
        self.assertIn("-pbkdf2", openssl)
        self.assertIn("310000", openssl)
        self.assertIn("file:" + str(self.password), openssl)
        self.assertIn("StrictHostKeyChecking=yes", scp)
        self.assertIn("BatchMode=yes", scp)
        self.assertEqual(scp[-1], "backups@backup.example.com:/srv/kingsos/" + result["name"] + ".enc")
        self.assertEqual(list(self.context["backups"].glob(".*.enc")), [])
        self.assertFalse(any("long random recovery passphrase" in arg for arg in openssl))

    def test_low_disk_blocks_bundle_and_daily_before_output(self):
        usage = types.SimpleNamespace(total=20 * 1024**3, free=2 * 1024**3, used=18 * 1024**3)
        with patch.object(r.shutil, "disk_usage", return_value=usage):
            with self.assertRaisesRegex(r.RecoveryError, "storage headroom"):
                self.bundle()
            with self.assertRaisesRegex(r.RecoveryError, "storage headroom"):
                r.daily_backup(self.context)
        self.assertEqual(list(self.context["backups"].iterdir()), [])
        self.assertEqual(list(self.job.iterdir()), [])
        self.assertFalse(any("pg_dump" in call[0] for call in self.calls))

    def test_disk_fills_mid_dump_removes_only_new_temporary_files(self):
        old = self.context["backups"] / "keep.dump"
        old.write_bytes(b"existing records")
        before = old.stat().st_mtime_ns
        good = types.SimpleNamespace(total=20 * 1024**3, free=15 * 1024**3, used=5 * 1024**3)
        low = types.SimpleNamespace(total=20 * 1024**3, free=1024**3, used=19 * 1024**3)
        with patch.object(r.shutil, "disk_usage", return_value=good) as usage:
            def runner(args, **kwargs):
                result = self.fake_run(args, **kwargs)
                if "pg_dump" in args:
                    usage.return_value = low
                return result
            self.context["runner"] = runner
            with self.assertRaisesRegex(r.RecoveryError, "storage headroom"):
                self.bundle()
        self.assertEqual(old.read_bytes(), b"existing records")
        self.assertEqual(old.stat().st_mtime_ns, before)
        self.assertEqual(list(self.context["backups"].iterdir()), [old])
        self.assertEqual(list(self.job.iterdir()), [])

    def assert_snapshot_change_rejected(self, change):
        previous = self.context["backups"] / "previous.dump"
        previous.write_bytes(b"existing paid-user records")
        before = previous.stat().st_mtime_ns
        def runner(args, **kwargs):
            result = self.fake_run(args, **kwargs)
            if "pg_dump" in args:
                change()
            return result
        self.context["runner"] = runner
        with self.assertRaisesRegex(r.RecoveryError, "Durable recovery files changed"):
            self.bundle()
        self.assertEqual(previous.read_bytes(), b"existing paid-user records")
        self.assertEqual(previous.stat().st_mtime_ns, before)
        self.assertEqual(list(self.context["backups"].iterdir()), [previous])
        self.assertEqual(list(self.job.iterdir()), [])

    def test_first_payment_key_created_during_dump_fails_closed(self):
        key = self.root / "data/paymongo.key"
        key.unlink()
        self.assert_snapshot_change_rejected(lambda: key.write_bytes(b"first-use-payment-key".ljust(32, b"0")))
        # The web request's new durable key is retained; bundle cleanup only owns
        # its work files and must never roll back a legitimate payment write.
        self.assertEqual(key.read_bytes(), b"first-use-payment-key".ljust(32, b"0"))

    def test_first_portal_upload_created_during_dump_fails_closed(self):
        upload = self.root / "data/portal-assets/new-banner.png"
        self.assert_snapshot_change_rejected(lambda: upload.write_bytes(b"new customer banner"))
        self.assertEqual(upload.read_bytes(), b"new customer banner")

    def test_only_exact_root_nft_batch_runtime_directories_are_excluded(self):
        runtime = self.root / "data/nft-batch-Ab9xZ0"
        runtime.mkdir()
        (runtime / "rules.nft").write_bytes(b"temporary firewall batch")
        nested = self.root / "data/portal-assets/nft-batch-Ab9xZ0"
        nested.mkdir()
        (nested / "banner.png").write_bytes(b"durable customer upload")
        similar = self.root / "data/nft-batch-Ab9xZ00"
        similar.mkdir()
        (similar / "configuration").write_bytes(b"keep non-runtime directory")
        (self.root / "data/nft-batch-Ab9xZ1").write_bytes(b"keep matching regular file")
        # A normal rules update may remove its workspace during pg_dump.
        def runner(args, **kwargs):
            result = self.fake_run(args, **kwargs)
            if "pg_dump" in args:
                (runtime / "rules.nft").unlink()
                runtime.rmdir()
            return result
        self.context["runner"] = runner
        output = self.bundle()
        files = self.members(output["path"])
        self.assertFalse(any(name.startswith("data/nft-batch-Ab9xZ0/") for name in files))
        self.assertEqual(files["data/portal-assets/nft-batch-Ab9xZ0/banner.png"], b"durable customer upload")
        self.assertEqual(files["data/nft-batch-Ab9xZ00/configuration"], b"keep non-runtime directory")
        self.assertEqual(files["data/nft-batch-Ab9xZ1"], b"keep matching regular file")
        self.assertEqual(files["data/subscriber-encryption.key"], bytes(range(32)))
        self.assertEqual(files["data/paymongo.key"], b"payment-secret")
        self.assertEqual(files["data/portal-assets/logo.png"], b"customer-logo")

    def remote_fixture(self):
        remote = self.root / "remote"
        remote.mkdir()
        self.context["roots"]["remote"] = remote
        (remote / "network.json").write_text('{"id":"0123456789abcdef","server_ip":"172.30.250.1"}')
        (remote / "joined-networks.json").write_text('{"a123456789abcdef":{"addresses":["172.29.0.2/24"]}}')
        self.remote_runtime_files = ("status.json", "job.json", "active-request.json", "firewall.nft",
                                     "status.tmp", "job.tmp", "active-request.tmp", "joined-networks.tmp", "network.tmp")
        for name in self.remote_runtime_files:
            (remote / name).write_text("runtime state")
        return remote

    def test_remote_status_refresh_and_identical_membership_replace_do_not_fail(self):
        remote = self.remote_fixture()
        nested = remote / "saved-configuration"
        nested.mkdir()
        (nested / "status.json").write_text("durable nested configuration")
        (remote / "identity.config").write_text("durable identity configuration")
        joined = (remote / "joined-networks.json").read_bytes()
        def runner(args, **kwargs):
            result = self.fake_run(args, **kwargs)
            if "pg_dump" in args:
                for name in self.remote_runtime_files:
                    (remote / name).write_text("new runtime state")
                # This is the same atomic rename used by remote-access.refresh.
                (remote / "joined-networks.tmp").write_bytes(joined)
                os.replace(remote / "joined-networks.tmp", remote / "joined-networks.json")
            return result
        self.context["runner"] = runner
        output = self.bundle()
        files = self.members(output["path"])
        for name in self.remote_runtime_files:
            self.assertNotIn("remote/" + name, files)
        self.assertEqual(files["remote/joined-networks.json"], joined)
        self.assertIn("remote/network.json", files)
        self.assertEqual(files["remote/identity.config"], b"durable identity configuration")
        self.assertEqual(files["remote/saved-configuration/status.json"], b"durable nested configuration")
        self.assertEqual(files["data/subscriber-encryption.key"], bytes(range(32)))

    def test_remote_durable_network_configuration_change_fails_closed(self):
        remote = self.remote_fixture()
        network = remote / "network.json"
        changed = '{"id":"0123456789abcdef","server_ip":"172.30.250.9"}'
        self.assert_snapshot_change_rejected(lambda: network.write_text(changed))
        self.assertEqual(network.read_text(), changed)

    def test_remote_membership_content_change_fails_closed(self):
        remote = self.remote_fixture()
        joined = remote / "joined-networks.json"
        changed = '{"b123456789abcdef":{"addresses":[]}}'
        self.assert_snapshot_change_rejected(lambda: joined.write_text(changed))
        self.assertEqual(joined.read_text(), changed)

    def test_durable_file_removed_during_dump_fails_closed(self):
        upload = self.root / "data/portal-assets/logo.png"
        self.assert_snapshot_change_rejected(upload.unlink)
        self.assertFalse(upload.exists())

    def test_durable_key_rewritten_during_dump_fails_closed(self):
        key = self.root / "data/subscriber-encryption.key"
        self.assert_snapshot_change_rejected(lambda: key.write_bytes(b"replacement-key".ljust(32, b"1")))
        self.assertEqual(key.read_bytes(), b"replacement-key".ljust(32, b"1"))

    def test_upload_created_after_encryption_before_publish_fails_closed(self):
        upload = self.root / "data/portal-assets/late-banner.png"
        encrypt = r._encrypt
        def concurrent_upload(*args, **kwargs):
            encrypt(*args, **kwargs)
            upload.write_bytes(b"late upload")
        with patch.object(r, "_encrypt", side_effect=concurrent_upload):
            with self.assertRaisesRegex(r.RecoveryError, "Durable recovery files changed"):
                self.bundle(encrypted=True, password_file=self.password)
        self.assertEqual(upload.read_bytes(), b"late upload")
        self.assertEqual(list(self.context["backups"].iterdir()), [])
        self.assertEqual(list(self.job.iterdir()), [])

    def test_controller_url_selects_exact_database_socket_and_port(self):
        self.context["env"].update(DATABASE_URL="postgresql://vendo@localhost:5433/actualdb?host=/run/postgresql-qa", POSTGRES_DB="stale_db")
        self.bundle()
        for args, options in self.calls:
            if "pg_dump" in args or "psql" in args:
                self.assertEqual(options["env"]["PGDATABASE"], "actualdb")
                self.assertEqual(options["env"]["PGHOST"], "/run/postgresql-qa")
                self.assertEqual(options["env"]["PGPORT"], "5433")
                self.assertNotIn("stale_db", args)

    def test_url_credentials_are_not_in_process_arguments(self):
        self.context["env"]["DATABASE_URL"] = "postgresql://backup:p%24ss%40word@127.0.0.1:5433/vendoos"
        self.bundle()
        args, options = self.calls[1]
        self.assertEqual(options["env"]["PGPASSWORD"], "p$ss@word")
        self.assertFalse(any("p$ss@word" in item for item in args))
        self.assertEqual(options["env"]["PGUSER"], "backup")
        self.context["env"]["DATABASE_URL"] = "postgresql://backup:secret@remote.example.com/vendoos"
        with self.assertRaisesRegex(r.RecoveryError, "remote DATABASE_URL"):
            self.bundle()

    @unittest.skipIf(os.name == "nt", "Directory fsync is a POSIX durability primitive")
    def test_publication_syncs_backup_directory(self):
        with patch.object(r, "_sync_directory", wraps=r._sync_directory) as sync:
            self.bundle()
            r.daily_backup(self.context)
        self.assertEqual(sync.call_args_list.count(((self.context["backups"],), {})), 2)

    def test_preexisting_temporary_file_is_not_removed_on_collision(self):
        # A deliberately repeated random token must fail without deleting a file
        # left by a different job. Only successfully-created temporaries are owned.
        with patch.object(r.secrets, "token_hex", return_value="collision"):
            first = self.bundle()
            existing = self.job / (Path(first["path"]).name.removesuffix(".tar.gz") + ".dump")
            existing.write_bytes(b"older job temporary")
            with self.assertRaises(FileExistsError):
                self.bundle()
            self.assertEqual(existing.read_bytes(), b"older job temporary")

    def test_interrupt_kills_unshare_process_group(self):
        process = types.SimpleNamespace(pid=12345, communicate=lambda **kwargs: (_ for _ in ()).throw(KeyboardInterrupt()),
                                        poll=lambda: None, wait=lambda **kwargs: 0)
        with patch.object(r.subprocess, "Popen", return_value=process) as popen, patch.object(r.os, "killpg", create=True) as kill:
            with self.assertRaises(KeyboardInterrupt):
                r._run({}, ["unshare", "--mount", "--net"], timeout=1)
        self.assertTrue(popen.call_args.kwargs["start_new_session"])
        kill.assert_called_once_with(12345, getattr(r.signal, "SIGKILL", 9))

    def test_private_postgres_uses_owned_payload_disk_and_seals_keys(self):
        payload = self.job / "disk-payload"
        data = payload / "data"
        data.mkdir(parents=True)
        os.chmod(data, 0o755)
        key = data / "paymongo.key"
        key.write_bytes(b"private recovery key")
        os.chmod(key, 0o600)
        socket = self.root / "private-run/postgresql"
        cluster, actual_socket, guard = r._private_postgres_storage(payload, socket, 999, 999,
            source_database_bytes=64 * 1024**2, context={"testing": True})
        self.assertEqual(cluster, payload / ".private-postgres")
        self.assertEqual(cluster.parent, payload)
        self.assertEqual(actual_socket, socket)
        self.assertEqual(guard.paths, [payload])
        self.assertTrue(cluster.is_dir())
        self.assertEqual(key.read_bytes(), b"private recovery key")
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE(payload.stat().st_mode), 0o711)
            self.assertEqual(stat.S_IMODE(cluster.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(data.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(key.stat().st_mode), 0o600)

    @unittest.skipIf(os.name == "nt", "POSIX umask and file permission semantics")
    def test_private_identity_files_readable_under_umask_077_without_exposing_secrets(self):
        directory = self.root / "private-etc"
        directory.mkdir(mode=0o755)
        secret = directory / "recovery-secret"
        r._write(secret, b"must remain private")
        before = secret.stat()
        previous = os.umask(0o077)
        try:
            r._private_identity_files(directory, 999, 998)
        finally:
            os.umask(previous)
        for name in ("passwd", "group", "nsswitch.conf", "hosts"):
            self.assertEqual(stat.S_IMODE((directory / name).stat().st_mode), 0o644)
        self.assertIn("postgres:x:999:998:", (directory / "passwd").read_text())
        self.assertIn("postgres:x:998:", (directory / "group").read_text())
        self.assertEqual(secret.read_bytes(), b"must remain private")
        self.assertEqual(stat.S_IMODE(secret.stat().st_mode), 0o600)
        self.assertEqual(secret.stat().st_mtime_ns, before.st_mtime_ns)

    def test_private_postgres_disk_guard_rejects_before_creating_cluster(self):
        payload = self.job / "insufficient-disk"
        payload.mkdir(mode=0o700)
        usage = types.SimpleNamespace(total=20 * 1024**3, free=4 * 1024**3, used=16 * 1024**3)
        with patch.object(r.shutil, "disk_usage", return_value=usage):
            with self.assertRaisesRegex(r.RecoveryError, "storage headroom"):
                r._private_postgres_storage(payload, self.root / "run/postgres", 999, 999,
                    source_database_bytes=1024**3, context={"testing": True})
        self.assertEqual(list(payload.iterdir()), [])

    def test_restore_process_is_monitored_for_disk_exhaustion(self):
        guard = types.SimpleNamespace(check=Mock(side_effect=[None,
            r.RecoveryError("storage headroom exhausted")]))
        process = types.SimpleNamespace(pid=12345,
            communicate=lambda **kwargs: (_ for _ in ()).throw(subprocess.TimeoutExpired("pg_restore", 0.25)),
            poll=lambda: None, wait=lambda **kwargs: 0)
        with patch.object(r.subprocess, "Popen", return_value=process), patch.object(r.os, "killpg", create=True) as kill:
            with self.assertRaisesRegex(r.RecoveryError, "storage headroom exhausted"):
                r._run({"space_guard": guard}, [Path("/usr/lib/postgresql/18/bin/pg_restore"), "-d", "private"])
        self.assertEqual(guard.check.call_count, 2)
        kill.assert_called_once()

    def test_manifest_database_size_bounds_and_legacy_compatibility(self):
        original = self.bundle()["path"]
        manifest = json.loads(self.members(original)["manifest.json"])
        for value in (0, -1, True, "large", r.MAX_TOTAL + 1):
            with self.subTest(value=value):
                changed = {**manifest, "source_database_bytes": value}
                path = self.tampered(original, replacements={"manifest.json": json.dumps(changed).encode()})
                with self.assertRaisesRegex(r.RecoveryError, "source database size"):
                    r.inspect_bundle(path, context=self.context)
        del manifest["source_database_bytes"]
        legacy = self.tampered(original, replacements={"manifest.json": json.dumps(manifest).encode()})
        summary = r.inspect_bundle(legacy, context=self.context)
        self.assertIsNone(summary["source_database_bytes"])
        requests = []
        def runner(request):
            requests.append(request)
            return {"isolated": True, "restored": True}
        self.context["drill_runner"] = runner
        self.assertEqual(r.drill_bundle(self.context, path=legacy)["drill"], "passed")
        self.assertEqual(requests[0]["source_database_bytes"], min(r.MAX_TOTAL, summary["expanded_bytes"] * 4))

    def test_drill_headroom_uses_measured_database_not_dump_compression(self):
        original = self.bundle()["path"]
        manifest = json.loads(self.members(original)["manifest.json"])
        manifest["source_database_bytes"] = 1024**3
        path = self.tampered(original, replacements={"manifest.json": json.dumps(manifest).encode()})
        self.context["drill_runner"] = lambda request: self.fail("A restore without physical database headroom started")
        usage = types.SimpleNamespace(total=20 * 1024**3, free=4 * 1024**3, used=16 * 1024**3)
        with patch.object(r.shutil, "disk_usage", return_value=usage):
            with self.assertRaisesRegex(r.RecoveryError, "storage headroom"):
                r.drill_bundle(self.context, path=path)
        self.assertFalse(list(self.job.glob("drill-*")))


if __name__ == "__main__":
    unittest.main()
