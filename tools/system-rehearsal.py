#!/usr/bin/env python3
"""Run the installed KingsOS code against disposable private kernel services.

This is a root-worker entry point, not a remote target/URL load tester. It never
loads vendo.env, reuses a database, or changes a host interface. The caller must
put its service in a CPUQuota/MemoryMax/TasksMax cgroup and serialize operations.
"""
import argparse
import contextlib
import json
import os
from pathlib import Path
try:
    import pwd
except ImportError:  # Guard/unit tests can run on the Windows development PC.
    pwd = None
import re
import shutil
import signal
import subprocess
import sys
import time

KINDS = ("net", "mnt", "pid", "ipc")
SAFE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
JOB_MOUNT = Path("/tmp/kingsos-rehearsal-job")
FIXTURES = Path(__file__).resolve().parents[1] / "test/fixtures/system-rehearsal"
MAX_LOG = 256 * 1024


class RehearsalError(RuntimeError):
    pass


def _atomic_json(path, value):
    temp = path.with_suffix(".json.tmp")
    with open(temp, "x", encoding="utf-8") as stream:
        os.chmod(temp, 0o600)
        json.dump(value, stream, indent=2)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temp, path)


def _checked_path(value, *, directory=True):
    path = Path(value)
    if not path.is_absolute() or path != path.resolve(strict=True):
        raise RehearsalError("Paths must be absolute, existing, and contain no symlinks")
    if directory and not path.is_dir():
        raise RehearsalError("Expected a directory")
    if path.stat().st_uid != 0 or path.stat().st_mode & 0o022:
        raise RehearsalError("Paths must be root-owned and not writable by group or others")
    return path


def _validate_options(mode, levels, timeout, concurrency, p95_limit_ms, memory_limit_mb):
    if mode not in ("smoke", "capacity"):
        raise RehearsalError("mode must be smoke or capacity")
    levels = list(levels)
    if not levels or levels != sorted(set(levels)) or any(type(n) is not int or n not in (100, 500, 1000) for n in levels):
        raise RehearsalError("levels must be an ordered subset of 100, 500, 1000")
    if type(timeout) is not int or not 60 <= timeout <= 1800:
        raise RehearsalError("timeout must be 60..1800 seconds")
    if type(concurrency) is not int or not 1 <= concurrency <= 16:
        raise RehearsalError("concurrency must be 1..16")
    if type(p95_limit_ms) is not int or not 100 <= p95_limit_ms <= 5000:
        raise RehearsalError("p95_limit_ms must be 100..5000")
    if type(memory_limit_mb) is not int or not 128 <= memory_limit_mb <= 640:
        raise RehearsalError("memory_limit_mb must be 128..640")
    return levels


def assert_isolation(host_namespaces, *, readlink=os.readlink, getpid=os.getpid, getuid=None):
    """Fail closed before any mount, database initialization, or network command."""
    getuid = getuid or getattr(os, "getuid", lambda: -1)
    if getuid() != 0 or getpid() != 1:
        raise RehearsalError("Rehearsal child must be root PID 1 in its private PID namespace")
    for kind in KINDS:
        original = host_namespaces.get(kind)
        if not original or readlink("/proc/self/ns/" + kind) == original:
            raise RehearsalError("Missing private " + kind + " namespace")


def validate_private_database(url):
    # No network host, alternate database, schema, or inherited credentials.
    if url != "postgresql://root@localhost/kingsos_rehearsal?host=/run/postgresql":
        raise RehearsalError("Only the disposable private PostgreSQL socket/database is allowed")
    return url


def _postgres_bin():
    choices = []
    for candidate in Path("/usr/lib/postgresql").glob("*/bin"):
        if re.fullmatch(r"[0-9]{1,2}", candidate.parent.name) and all((candidate / n).is_file() for n in ("initdb", "pg_ctl", "createuser", "createdb")):
            choices.append(candidate)
    if not choices:
        raise RehearsalError("PostgreSQL server binaries are unavailable; install them outside the rehearsal")
    return str(max(choices, key=lambda p: int(p.parent.name)))


def _bounded_run(command, env, timeout, log):
    process = subprocess.Popen(command, env=env, cwd="/", stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, start_new_session=True)
    started = time.monotonic()
    captured = bytearray()
    timed_out = False
    os.set_blocking(process.stdout.fileno(), False)
    try:
        while True:
            chunk = process.stdout.read(16384)
            if chunk and len(captured) < MAX_LOG:
                captured.extend(chunk[:MAX_LOG - len(captured)])
            if process.poll() is not None:
                # Drain the small remaining pipe buffer without unbounded retention.
                rest = process.stdout.read() or b""
                captured.extend(rest[:max(0, MAX_LOG - len(captured))])
                break
            if time.monotonic() - started > timeout:
                timed_out = True
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=5)
                break
            time.sleep(0.05)
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
        process.stdout.close()
        log.write_bytes(captured)
        os.chmod(log, 0o600)
    return process.returncode, timed_out


@contextlib.contextmanager
def _termination_cleanup():
    """Honor an outer broker handler; make the standalone default unwind too."""
    previous = signal.getsignal(signal.SIGTERM)
    installed = previous == signal.SIG_DFL
    if installed:
        def interrupted(_signum, _frame):
            raise KeyboardInterrupt("Isolated rehearsal interrupted")
        signal.signal(signal.SIGTERM, interrupted)
    try:
        yield
    finally:
        if installed:
            signal.signal(signal.SIGTERM, previous)


def run_rehearsal(*, app, workdir, mode="smoke", levels=(100, 500, 1000), timeout=900,
                  concurrency=8, p95_limit_ms=1500, memory_limit_mb=640):
    """Return a durable, JSON-serializable test result; never target a live service.

    ``workdir`` must be a fresh root-owned directory. ``app`` must be the
    root-owned installed source. The worker leaves only result JSON and bounded
    logs; all temporary DB/data/namespaces are private and die with PID 1.
    """
    levels = _validate_options(mode, levels, timeout, concurrency, p95_limit_ms, memory_limit_mb)
    if sys.platform != "linux" or os.geteuid() != 0:
        raise RehearsalError("Linux root with namespace capabilities is required")
    installed = _checked_path(app)
    job = _checked_path(workdir)
    if installed == job or installed in job.parents or job in installed.parents:
        raise RehearsalError("The installed app and output directory must not overlap")
    protected = (Path("/etc"), Path("/run"), Path("/var/backups"), Path("/usr"))
    if any(job.iterdir()) or str(job) in ("/", "/tmp", "/var/lib") or any(job == p or p in job.parents for p in protected):
        raise RehearsalError("A fresh dedicated output directory is required")
    if not (installed / "server.js").is_file() or not (installed / "node_modules/pg/package.json").is_file():
        raise RehearsalError("Installed KingsOS source and production pg dependency are required")
    for tool in ("unshare", "mount", "ip", "nft", "dnsmasq", "busybox", "curl", "openssl", "node"):
        if not shutil.which(tool, path=SAFE_PATH):
            raise RehearsalError("Required local tool is unavailable: " + tool)
    try:
        postgres = pwd.getpwnam("postgres")
    except KeyError as exc:
        raise RehearsalError("A non-root postgres OS user is required") from exc
    if postgres.pw_uid == 0:
        raise RehearsalError("PostgreSQL must not run as root")
    pg_bin = _postgres_bin()
    validate_private_database("postgresql://root@localhost/kingsos_rehearsal?host=/run/postgresql")
    runtime = job / ".runtime"
    runtime.mkdir(mode=0o700)
    fixture = runtime / "fixtures"
    try:
        shutil.copytree(FIXTURES, fixture)
    except Exception:
        shutil.rmtree(runtime)
        raise
    spec = {"app": str(installed), "job": str(job), "mode": mode, "levels": levels,
            "concurrency": concurrency, "p95_limit_ms": p95_limit_ms, "memory_limit_mb": memory_limit_mb,
            "pg_bin": pg_bin, "pg_uid": postgres.pw_uid, "pg_gid": postgres.pw_gid,
            "web_uid": 65530 if 65530 not in (postgres.pw_uid, postgres.pw_gid) else 65529,
            "web_gid": 65530 if 65530 not in (postgres.pw_uid, postgres.pw_gid) else 65529,
            "node": shutil.which("node", path=SAFE_PATH), "host_namespaces": {
                kind: os.readlink("/proc/self/ns/" + kind) for kind in KINDS}}
    specfile = runtime / "spec.json"
    specfile.write_text(json.dumps(spec), encoding="utf-8")
    os.chmod(specfile, 0o600)
    base = {"schema": 1, "mode": mode, "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "scope": "Disposable private PostgreSQL; virtual Ethernet clients and controlled upstream; simulated ESP/API requests",
            "live_database_access": False, "private_postgres_major": int(Path(pg_bin).parent.name), "physical_coin_acceptor_tested": False,
            "physical_esp_tested": False, "wifi_radio_or_phone_tested": False,
            "limits": {"timeout_seconds": timeout, "concurrency": concurrency, "p95_ms": p95_limit_ms,
                       "memory_mb": memory_limit_mb, "capacity_levels": levels,
                       "required_service_limits": "CPUQuota=25%, MemoryMax=768M, TasksMax=256; separate delegated rehearsal cgroup recommended"}}
    env = {"PATH": SAFE_PATH, "HOME": "/tmp", "LANG": "C.UTF-8", "TZ": "UTC"}
    command = [shutil.which("unshare", path=SAFE_PATH), "--net", "--mount", "--pid", "--ipc", "--fork",
               "--kill-child=KILL", "--mount-proc", sys.executable, str(Path(__file__).resolve()),
               "--isolation-child", str(specfile)]
    try:
        with _termination_cleanup():
            returncode, timed_out = _bounded_run(command, env, timeout, job / "launcher.log")
        child = job / "checks.json"
        try:
            detail = json.loads(child.read_text()) if child.is_file() and child.stat().st_size < 512 * 1024 else {}
            if not isinstance(detail, dict):
                detail = {"passed": False, "error": "Invalid isolated result document"}
        except (OSError, ValueError):
            detail = {"passed": False, "error": "Isolated result was interrupted before completion"}
        base.update(detail)
        base["passed"] = returncode == 0 and detail.get("passed") is True and not timed_out
        base["ok"] = base["passed"]
        base["timed_out"] = timed_out
        if not base["passed"]:
            base.setdefault("error", "Rehearsal timed out" if timed_out else "Isolated checks failed; inspect bounded logs")
        base["completed_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        _atomic_json(job / "result.json", base)
        return base
    finally:
        # Only the exact directory this invocation created; namespaces have exited.
        if runtime.parent == job and runtime.name == ".runtime":
            shutil.rmtree(runtime)


def _isolation_child(specfile):
    spec = json.loads(Path(specfile).read_text())
    assert_isolation(spec["host_namespaces"])
    os.umask(0o077)
    job = Path(spec["job"])
    runtime = job / ".runtime"
    etc = runtime / "etc"
    run = runtime / "run"
    for path in (etc / "ssl", etc / "netns", run / "postgresql", run / "netns", run / "debian-vendoos"):
        path.mkdir(parents=True, exist_ok=True)
    os.chmod(etc, 0o755)
    os.chmod(etc / "ssl", 0o755)
    os.chmod(run, 0o755)
    os.chmod(run / "postgresql", 0o755)
    os.chmod(run / "debian-vendoos", 0o750)
    os.chown(run / "debian-vendoos", 0, spec["web_gid"])
    uid, gid = spec["pg_uid"], spec["pg_gid"]
    entries = {"passwd": f"root:x:0:0:root:/tmp:/bin/sh\npostgres:x:{uid}:{gid}:postgres:/tmp:/bin/sh\nvendo:x:{spec['web_uid']}:{spec['web_gid']}:isolated web:/tmp:/usr/sbin/nologin\nnobody:x:65534:65534:nobody:/:/usr/sbin/nologin\n",
               "group": f"root:x:0:\npostgres:x:{gid}:\nvendo:x:{spec['web_gid']}:\nnogroup:x:65534:\n",
               "hosts": "127.0.0.1 localhost\n", "nsswitch.conf": "passwd: files\ngroup: files\nhosts: files dns\n",
               "resolv.conf": "nameserver 1.1.1.1\n"}
    for name, content in entries.items():
        (etc / name).write_text(content)
        os.chmod(etc / name, 0o644)
    for name in ("os-release", "ssl/openssl.cnf"):
        source = Path("/etc") / name
        if source.is_file():
            (etc / name).write_bytes(source.read_bytes())
            os.chmod(etc / name, 0o644)

    def mount(*args):
        subprocess.run(["/usr/bin/mount", *map(str, args)], check=True, timeout=15,
                       env={"PATH": SAFE_PATH}, stdout=subprocess.DEVNULL)

    mount("--make-rprivate", "/")
    # Keep a handle to output before private /var/lib and /tmp mask its host path.
    jobfd = os.open(job, os.O_RDONLY | os.O_DIRECTORY)
    mount("--bind", etc, "/etc")
    mount("--bind", run, "/run")
    for target, size in (("/tmp", "384m"), ("/var/tmp", "16m"), ("/var/lib", "16m"), ("/var/log", "16m"), ("/dev/shm", "32m")):
        mount("-t", "tmpfs", "-o", "mode=1777,nosuid,nodev," + ("exec," if target == "/tmp" else "noexec,") + "size=" + size, "tmpfs", target)
    JOB_MOUNT.mkdir(mode=0o700)
    mount("--bind", f"/proc/1/fd/{jobfd}", JOB_MOUNT)
    os.close(jobfd)
    mount("-t", "sysfs", "-o", "ro", "sysfs", "/sys")
    # Hide user homes and common mount locations so local credentials/data cannot be read.
    for target in ("/root", "/home", "/media", "/mnt"):
        if Path(target).is_dir() and not Path(spec["app"]).is_relative_to(target):
            mount("-t", "tmpfs", "-o", "mode=0700,size=1m", "tmpfs", target)
    for target in ("/usr", spec["app"], "/var/backups"):
        if Path(target).exists():
            mount("--rbind", target, target)
            # A read-only parent bind alone does not protect nested mount points.
            # Remount each cloned descendant; the mount tree is already private.
            mounted = []
            for line in Path("/proc/self/mountinfo").read_text().splitlines():
                escaped = line.split()[4]
                point = re.sub(r"\\([0-7]{3})", lambda match: chr(int(match.group(1), 8)), escaped)
                if point == target or point.startswith(target.rstrip("/") + "/"):
                    mounted.append(point)
            for point in sorted(set(mounted), key=lambda p: p.count("/"), reverse=True):
                mount("-o", "remount,bind,ro", point)
                if not os.statvfs(point).f_flag & os.ST_RDONLY:
                    raise RehearsalError("Read-only mount protection did not apply: " + point)
    spec["read_only_paths_verified"] = True
    for target in ("/etc/debian-vendoos/vendo.env", "/run/systemd/private", "/run/dbus/system_bus_socket"):
        if Path(target).exists():
            raise RehearsalError("Host control/credential path remained visible: " + target)
    if list(Path("/run/postgresql").iterdir()):
        raise RehearsalError("PostgreSQL socket directory is not private")
    interfaces = json.loads(subprocess.check_output(["/usr/sbin/ip", "-j", "link"], text=True))
    if [row["ifname"] for row in interfaces] != ["lo"]:
        raise RehearsalError("Unexpected inherited network interface")
    subprocess.run(["/usr/sbin/ip", "link", "set", "lo", "up"], check=True)
    spec["job"] = str(JOB_MOUNT)
    spec["fixtures"] = str(JOB_MOUNT / ".runtime/fixtures")
    (JOB_MOUNT / ".runtime/isolated-spec.json").write_text(json.dumps(spec))
    os.nice(10)
    env = {"PATH": SAFE_PATH, "HOME": "/tmp", "LANG": "C.UTF-8", "TZ": "UTC",
           "KINGSOS_REHEARSAL_SPEC": str(JOB_MOUNT / ".runtime/isolated-spec.json")}
    os.execve(spec["node"], [spec["node"], str(JOB_MOUNT / ".runtime/fixtures/runner.cjs")], env)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--isolation-child", help=argparse.SUPPRESS)
    parser.add_argument("--app")
    parser.add_argument("--workdir")
    parser.add_argument("--mode", choices=("smoke", "capacity"), default="smoke")
    parser.add_argument("--timeout", type=int, default=900)
    args = parser.parse_args()
    try:
        if args.isolation_child:
            _isolation_child(args.isolation_child)
        elif args.app and args.workdir:
            result = run_rehearsal(app=args.app, workdir=args.workdir, mode=args.mode, timeout=args.timeout)
            print(json.dumps(result))
            return 0 if result["passed"] else 1
        else:
            parser.error("--app and --workdir are required")
    except (RehearsalError, OSError, subprocess.SubprocessError, ValueError) as exc:
        print("Rehearsal refused/failed: " + str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
