"""No root privileges, live services, or production database needed."""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
module_spec = importlib.util.spec_from_file_location("system_rehearsal", ROOT / "tools/system-rehearsal.py")
rehearsal = importlib.util.module_from_spec(module_spec)
module_spec.loader.exec_module(rehearsal)


class RehearsalGuards(unittest.TestCase):
    def setUp(self):
        self.host = {kind: kind + "[1]" for kind in rehearsal.KINDS}

    def test_rejects_any_shared_namespace_before_mutation(self):
        for shared in rehearsal.KINDS:
            with self.subTest(shared=shared):
                def readlink(path):
                    kind = path.rsplit("/", 1)[-1]
                    return self.host[kind] if kind == shared else kind + "[2]"
                with self.assertRaisesRegex(rehearsal.RehearsalError, "Missing private " + shared):
                    rehearsal.assert_isolation(self.host, readlink=readlink, getpid=lambda: 1, getuid=lambda: 0)

    def test_rejects_missing_namespace_evidence_and_host_pid(self):
        with self.assertRaises(rehearsal.RehearsalError):
            rehearsal.assert_isolation({}, getpid=lambda: 1, getuid=lambda: 0)
        with self.assertRaises(rehearsal.RehearsalError):
            rehearsal.assert_isolation(self.host, getpid=lambda: 521, getuid=lambda: 0)

    def test_accepts_all_four_fresh_namespaces(self):
        rehearsal.assert_isolation(self.host, readlink=lambda path: path + "[new]", getpid=lambda: 1, getuid=lambda: 0)

    def test_private_database_is_exact_no_network_or_live_socket(self):
        self.assertEqual(rehearsal.validate_private_database("postgresql://root@localhost/kingsos_rehearsal?host=/run/postgresql"),
                         "postgresql://root@localhost/kingsos_rehearsal?host=/run/postgresql")
        for url in ("postgresql:///vendoos?host=/var/run/postgresql", "postgresql://root@172.16.20.11/vendoos",
                    "postgresql://root@localhost/kingsos_rehearsal?host=/run/postgresql&port=5433", ""):
            with self.subTest(url=url), self.assertRaises(rehearsal.RehearsalError):
                rehearsal.validate_private_database(url)

    def test_bounded_capacity_options(self):
        self.assertEqual(rehearsal._validate_options("capacity", (100, 500, 1000), 900, 8, 1500, 640), [100, 500, 1000])
        for options in (("production", [100], 900, 8, 1500, 640), ("capacity", [500, 100], 900, 8, 1500, 640),
                        ("capacity", [5000], 900, 8, 1500, 640), ("capacity", [100], 1900, 8, 1500, 640),
                        ("capacity", [100], 900, 1000, 1500, 640), ("capacity", [100], 900, 8, 1500, 768)):
            with self.subTest(options=options), self.assertRaises(rehearsal.RehearsalError):
                rehearsal._validate_options(*options)

    def test_non_linux_refused_before_commands(self):
        with patch.object(rehearsal.sys, "platform", "win32"), patch.object(rehearsal.subprocess, "Popen") as popen:
            with self.assertRaisesRegex(rehearsal.RehearsalError, "Linux root"):
                rehearsal.run_rehearsal(app="/opt/debian-vendoos", workdir="/var/lib/test", mode="smoke")
            popen.assert_not_called()

    def test_runner_cannot_target_live_database_or_control_host_services(self):
        fixtures = ROOT / "test/fixtures/system-rehearsal"
        source = "\n".join(path.read_text() for path in fixtures.glob("*.cjs"))
        self.assertNotIn("systemctl", source)
        self.assertNotIn("modprobe", source)
        self.assertNotIn("PRODUCTION_DATABASE_URL||", source)
        self.assertIn("listen_addresses=''", source)
        self.assertIn("--auth-host=reject", source)
        self.assertIn("validated_controlled_upstream_tls", source)

    def test_sigterm_cleanup_respects_broker_handler_and_restores_default(self):
        custom = lambda signum, frame: None
        with patch.object(rehearsal.signal, "getsignal", return_value=custom), patch.object(rehearsal.signal, "signal") as install:
            with rehearsal._termination_cleanup():
                pass
            install.assert_not_called()
        with patch.object(rehearsal.signal, "getsignal", return_value=rehearsal.signal.SIG_DFL), patch.object(rehearsal.signal, "signal") as install:
            with self.assertRaises(KeyboardInterrupt):
                with rehearsal._termination_cleanup():
                    handler = install.call_args.args[1]
                    handler(rehearsal.signal.SIGTERM, None)
            self.assertEqual(install.call_args.args, (rehearsal.signal.SIGTERM, rehearsal.signal.SIG_DFL))

    @unittest.skipUnless(shutil.which("node"), "Node is not installed")
    def test_javascript_guard_rejects_live_environment_and_host_control_sockets(self):
        fixture = str(ROOT / "test/fixtures/system-rehearsal/guard.cjs")
        script = """
const fs=require('node:fs'),assert=require('node:assert/strict');
const {guard,DATABASE}=require(FIXTURE);
const oldUid=process.getuid,oldLink=fs.readlinkSync,oldExists=fs.existsSync,oldUrl=process.env.DATABASE_URL;
try {
 process.getuid=()=>0;fs.readlinkSync=()=> 'private';fs.existsSync=()=>false;
 const spec={host_namespaces:{net:'host',mnt:'host',pid:'host',ipc:'host'},read_only_paths_verified:true};
 delete process.env.DATABASE_URL;guard(spec);
 process.env.DATABASE_URL='postgresql:///vendoos?host=/var/run/postgresql';
 assert.throws(()=>guard(spec),/Inherited database/);
 process.env.DATABASE_URL=DATABASE;guard(spec);
 fs.existsSync=p=>p==='/run/systemd/private';assert.throws(()=>guard(spec),/Host control/);
 fs.existsSync=()=>false;fs.readlinkSync=()=> 'host';assert.throws(()=>guard(spec),/Missing private/);
} finally {
 if(oldUid)process.getuid=oldUid;else delete process.getuid;
 fs.readlinkSync=oldLink;fs.existsSync=oldExists;
 if(oldUrl===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=oldUrl;
}
""".replace("FIXTURE", json.dumps(fixture))
        # CI's disposable test URL is still an inherited DB configuration and
        # must not leak into the positive private-namespace guard scenario.
        child_env={k:v for k,v in os.environ.items() if k not in {"DATABASE_URL","TEST_DATABASE_URL","PRODUCTION_DATABASE_URL","PGHOST","PGPORT","PGUSER","PGPASSWORD","PGSERVICE","PGSERVICEFILE"}}
        completed = subprocess.run([shutil.which("node"), "-e", script], env=child_env, capture_output=True, text=True, timeout=10)
        self.assertEqual(completed.returncode, 0, completed.stderr)

    @unittest.skipUnless(sys.platform == "linux", "Linux process group semantics")
    def test_outer_timeout_stops_owned_child_and_bounds_log(self):
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory) / "timeout.log"
            code, timed_out = rehearsal._bounded_run([sys.executable, "-c", "import time;print('owned',flush=True);time.sleep(30)"],
                                                     {"PATH": rehearsal.SAFE_PATH}, 0.2, log)
            self.assertTrue(timed_out)
            self.assertNotEqual(code, 0)
            self.assertIn("owned", log.read_text())
            self.assertLessEqual(log.stat().st_size, rehearsal.MAX_LOG)


if __name__ == "__main__":
    unittest.main()
