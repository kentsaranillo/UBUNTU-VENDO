#!/usr/bin/env python3
"""Root-only recovery artifacts. Nothing in this module restores a live database.

The operations supervisor owns authentication, scheduling and deployment locking.
Callers pass trusted roots, never HTTP-controlled filesystem paths. Archive imports
are treated as untrusted; PostgreSQL restores run only in a new private cluster.
"""
from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.parse import parse_qs, unquote, urlsplit


FORMAT = "kingsos-recovery-v1"
MAGIC = b"KINGSOSREC1\x00"
SAFE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
MAX_FILES = 100000
MAX_TOTAL = 8 * 1024**3
MAX_FILE = 2 * 1024**3
MAX_MANIFEST = 16 * 1024**2
EXCLUDE_SOURCE = {".git", "node_modules", "data", "backups", "output", ".pio", ".venv",
                  "__pycache__", ".pytest_cache", ".playwright-cli", "my-app"}
EXCLUDE_DATA = {"postgres-cutover.pause", "node_modules", ".cache", "tmp", "cache"}
REMOTE_RUNTIME_FILES = {"status.json", "job.json", "active-request.json", "firewall.nft",
                        "status.tmp", "job.tmp", "active-request.tmp", "joined-networks.tmp", "network.tmp"}
PREFIXES = {"source", "data", "config", "system", "zerotier", "remote", "operations"}
DATABASE = "database/vendo.dump"
ESSENTIAL_TABLES = {"settings", "zones", "machines", "rates", "access_entitlements"}
WAL_NAME = re.compile(r"(?:[0-9A-F]{24}|[0-9A-F]{8}\.history|[0-9A-F]{24}\.[0-9A-F]{8}\.backup)\Z")
PAYMENT_CHECK_JS = r"""
'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {Client}=require(path.join(process.argv[1],'node_modules/pg'));
(async()=>{
 const client=new Client({host:'/run/postgresql',database:process.argv[2]});
 await client.connect();
 try {
  let checked=0;
  if((await client.query("SELECT to_regclass('public.payment_gateway_config') IS NOT NULL ready")).rows[0].ready){
   const rows=(await client.query('SELECT secret_key_cipher,webhook_secret_cipher FROM payment_gateway_config')).rows;
   const values=rows.flatMap(row=>[row.secret_key_cipher,row.webhook_secret_cipher]).filter(Boolean);
   if(values.length){
    const key=fs.readFileSync(path.join(process.env.DATA_DIR,'paymongo.key'));
    if(key.length!==32)throw Error('Invalid recovery payment key');
    for(const value of values){
     const parts=String(value).split('.');if(parts.length!==3)throw Error('Invalid encrypted payment setting');
     const [nonce,tag,body]=parts.map(v=>Buffer.from(v,'base64'));
     if(nonce.length!==12||tag.length!==16||!body.length)throw Error('Invalid encrypted payment setting');
     const decipher=crypto.createDecipheriv('aes-256-gcm',key,nonce);decipher.setAuthTag(tag);
     if(!Buffer.concat([decipher.update(body),decipher.final()]).length)throw Error('Empty decrypted payment setting');
     checked++;
    }
   }
  }
  process.stdout.write(JSON.stringify({checked}));
 }finally{await client.end();}
})().catch(()=>{console.error('Stored payment gateway credentials cannot be decrypted with the recovery payment key');process.exitCode=1;});
"""


class RecoveryError(RuntimeError):
    """Safe, secret-free error suitable for an operations job result."""


def _root(context):
    if not context.get("testing") and (not hasattr(os, "geteuid") or os.geteuid() != 0):
        raise RecoveryError("Recovery operations require the root operations service")


def _time():
    return dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")


def read_environment(path):
    """Parse dotenv assignments as data, with no shell expansion or execution."""
    result = {}
    for line in _read(path, 1024**2).decode("utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        key, separator, value = line.partition("=")
        if not separator or not re.fullmatch(r"[A-Z_][A-Z0-9_]*", key):
            raise RecoveryError("Invalid environment assignment in server configuration")
        try:
            pieces = shlex.split(value, comments=False, posix=True)
        except ValueError:
            raise RecoveryError("Invalid quoted environment value in server configuration") from None
        if len(pieces) > 1:
            raise RecoveryError("Quote environment values containing whitespace")
        result[key] = pieces[0] if pieces else ""
    return result


def _safe_path(path):
    path = Path(path).absolute()
    for part in (path, *path.parents):
        if part.is_symlink():
            raise RecoveryError("Recovery paths must not contain symbolic links")
    return path


def _private_dir(path):
    path = _safe_path(path)
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not path.is_dir():
        raise RecoveryError("Recovery workspace must be a directory")
    os.chmod(path, 0o700)
    return path


def _job(context):
    _root(context)
    state = _safe_path(context["state"])
    state.mkdir(mode=0o750, parents=True, exist_ok=True)
    job = _safe_path(context["job"])
    if not job.is_relative_to(state) or job == state:
        raise RecoveryError("Recovery workspace must be inside operations state")
    return _private_dir(job)


def _read(path, limit=MAX_FILE):
    path = _safe_path(path)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags)
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_size > limit:
            raise RecoveryError("Recovery input must be a bounded regular file")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            result = stream.read(limit + 1)
        after = os.fstat(fd)
        if len(result) > limit or (before.st_size, before.st_mtime_ns, before.st_ino) != (
                after.st_size, after.st_mtime_ns, after.st_ino) or len(result) != before.st_size:
            raise RecoveryError("Recovery input changed while it was read")
        return result
    finally:
        os.close(fd)


def _write(path, value):
    path = _safe_path(path)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(value)
            stream.flush()
            os.fsync(stream.fileno())
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    return path


def _json(path, value):
    return _write(path, (json.dumps(value, indent=2, sort_keys=True) + "\n").encode())


def _sync_directory(path):
    if hasattr(os, "O_DIRECTORY"):
        fd = os.open(_safe_path(path), os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


class SpaceGuard:
    def __init__(self, paths, estimate=0, multiplier=4):
        self.paths = list(dict.fromkeys(_safe_path(p) for p in paths))
        self.last_check = 0
        self.check(additional=int(estimate) * multiplier, force=True)

    def check(self, *, additional=0, force=False):
        if not force and time.monotonic() - self.last_check < 0.25:
            return
        self.last_check = time.monotonic()
        for path in self.paths:
            usage = shutil.disk_usage(path)
            reserve = max(2 * 1024**3, usage.total // 10)
            if usage.free < reserve + additional:
                raise RecoveryError("Insufficient recovery storage headroom; existing backups were preserved")


def _pg_environment(context):
    env = context.get("env", {})
    values = {"PATH": SAFE_PATH, "LANG": "C.UTF-8", "PGHOST": "/var/run/postgresql",
              "PGDATABASE": str(env.get("POSTGRES_DB", "vendoos")), "PGUSER": "postgres"}
    uri = env.get("DATABASE_URL")
    if uri:
        try:
            parsed = urlsplit(uri)
            if parsed.scheme not in {"postgres", "postgresql"} or parsed.fragment:
                raise ValueError()
            query = parse_qs(parsed.query, keep_blank_values=True, strict_parsing=True)
            if any(len(v) != 1 for v in query.values()):
                raise ValueError()
            if set(query) - {"host", "port", "sslmode", "application_name", "sslrootcert"}:
                raise ValueError()
            values["PGDATABASE"] = unquote(parsed.path.removeprefix("/"))
            values["PGHOST"] = query.get("host", [parsed.hostname or "/var/run/postgresql"])[0]
            port = query.get("port", [str(parsed.port) if parsed.port else "5432"])[0]
            if not port.isdigit() or not 1 <= int(port) <= 65535:
                raise ValueError()
            values["PGPORT"] = port
            if values["PGHOST"].startswith("/"):
                # Use the local database administrator over peer auth, while
                # retaining the controller's exact database, socket and port.
                if not re.fullmatch(r"/[A-Za-z0-9_./-]+", values["PGHOST"]) or ".." in Path(values["PGHOST"]).parts:
                    raise ValueError()
            elif values["PGHOST"] in {"localhost", "127.0.0.1", "::1"}:
                values["PGUSER"] = unquote(parsed.username) if parsed.username else "postgres"
                if parsed.password is not None:
                    values["PGPASSWORD"] = unquote(parsed.password)
            else:
                raise RecoveryError("Local recovery does not support a remote DATABASE_URL; configure a matching remote backup worker")
            if "sslmode" in query:
                mode = query["sslmode"][0]
                if mode not in {"disable", "allow", "prefer", "require", "verify-ca", "verify-full"}:
                    raise ValueError()
                values["PGSSLMODE"] = mode
            if "sslrootcert" in query:
                values["PGSSLROOTCERT"] = query["sslrootcert"][0]
        except (ValueError, TypeError):
            raise RecoveryError("Invalid controller DATABASE_URL; recovery was not started") from None
    if not re.fullmatch(r"[a-z][a-z0-9_]{0,62}", values["PGDATABASE"]):
        raise RecoveryError("Invalid controller PostgreSQL database; recovery was not started")
    return values


def _database_bytes(context):
    try:
        value = int(_pg(context, "psql", "-v", "ON_ERROR_STOP=1", "-qAtc", "SELECT pg_database_size(current_database())"))
        if value <= 0 or value > MAX_TOTAL:
            raise ValueError()
        return value
    except (TypeError, ValueError):
        raise RecoveryError("Database recovery size is unavailable or exceeds the supported bundle limit") from None


def _run(context, args, **kwargs):
    """Never return process stderr: database tools can print connection secrets."""
    runner = context.get("runner", subprocess.run)
    options = dict(check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                   timeout=1800, env={"PATH": SAFE_PATH, "LANG": "C.UTF-8"})
    options.update(kwargs)
    guard = context.get("space_guard")
    try:
        if guard:
            guard.check(force=True)
        database_writer = any(Path(str(arg)).name in {"pg_dump", "pg_restore"} for arg in args)
        if runner is subprocess.run and (str(args[0]) == "unshare" or guard and database_writer):
            timeout = options.pop("timeout")
            options.pop("check")
            deadline = time.monotonic() + timeout
            process = subprocess.Popen([str(a) for a in args], start_new_session=True, **options)
            try:
                while True:
                    try:
                        stdout, _ = process.communicate(timeout=0.25)
                        if process.returncode:
                            raise subprocess.CalledProcessError(process.returncode, args)
                        result = type("Result", (), {"stdout": stdout})()
                        break
                    except subprocess.TimeoutExpired:
                        if guard:
                            guard.check(force=True)
                        if time.monotonic() > deadline:
                            raise RecoveryError("Recovery command exceeded its execution time limit")
            finally:
                if process.poll() is None:
                    try:
                        os.killpg(process.pid, getattr(signal, "SIGKILL", 9))
                    except ProcessLookupError:
                        pass
                    process.wait(timeout=5)
        else:
            result = runner([str(a) for a in args], **options)
        if guard:
            guard.check(force=True)
        return getattr(result, "stdout", b"")
    except (subprocess.SubprocessError, OSError):
        raise RecoveryError("Recovery command failed: " + Path(str(args[0])).name) from None


def _pg(context, command, *args, **kwargs):
    return _run(context, ["runuser", "-u", "postgres", "--preserve-environment", "--", command, *args],
                env=_pg_environment(context), **kwargs)


def _roots(context, include_zerotier):
    env = context.get("env", {})
    # Overrides are trusted dependency injection for isolated fixtures only.
    mapping = {
        "source": Path(context["app"]),
        "data": Path(env.get("DATA_DIR", "/var/lib/debian-vendoos")),
        "config": Path("/etc/debian-vendoos"),
        "system/netplan": Path("/etc/netplan"),
        "system/postgresql": Path("/etc/postgresql"),
        "system/dnsmasq.d": Path("/etc/dnsmasq.d"),
        "system/sysctl.d": Path("/etc/sysctl.d"),
        "system/udev-rules": Path("/etc/udev/rules.d"),
        "system/ppp": Path("/etc/ppp"),
        "system/units": Path("/etc/systemd/system"),
        "remote": Path("/var/lib/vendoos-remote"),
    }
    if include_zerotier:
        mapping["zerotier"] = Path("/var/lib/zerotier-one")
    if context.get("testing"):
        mapping.update({k: Path(v) for k, v in context.get("roots", {}).items()})
        mapping = {k: v for k, v in mapping.items() if v.exists()}
    return mapping


def _walk(root, prefix):
    root = _safe_path(root)
    if not root.exists():
        return
    if not root.is_dir():
        raise RecoveryError("Recovery root must be a directory")
    for current, dirs, files in os.walk(root, followlinks=False):
        current = Path(current)
        for name in list(dirs):
            if prefix == "data" and current == root and re.fullmatch(r"nft-batch-[A-Za-z0-9]{6}", name):
                # access-sync creates these short-lived mkdtemp workspaces on
                # every rules apply. They are not durable configuration. Limit
                # the exclusion to DATA_DIR's root so uploaded assets survive.
                dirs.remove(name)
                continue
            if prefix == "system/units" and current == root and not name.startswith(("vendo", "debian-vendoos", "kingsos")):
                dirs.remove(name)
                continue
            if (prefix == "source" and name in EXCLUDE_SOURCE) or (prefix == "data" and name in EXCLUDE_DATA):
                dirs.remove(name)
                continue
            if (current / name).is_symlink():
                raise RecoveryError("Symbolic links are not supported in recovery inputs")
        for name in sorted(files):
            if prefix == "remote" and current == root and name in REMOTE_RUNTIME_FILES:
                # Exact worker status/derived rules and known atomic-write
                # staging files, never durable network.json or nested assets.
                continue
            if prefix == "system/units" and current == root and not name.startswith(("vendo", "debian-vendoos", "kingsos")):
                continue
            if prefix in {"system/sysctl.d", "system/udev-rules", "system/dnsmasq.d"} and not any(tag in name for tag in ("vendo", "kingsos")):
                continue
            if prefix == "source" and (name == ".env" or name.endswith((".log", ".pid"))):
                continue
            if prefix == "data" and (name in EXCLUDE_DATA or name.endswith((".log", ".pid", ".sock"))):
                continue
            file = current / name
            if file.is_symlink():
                if prefix == "system/units" and current == root and os.readlink(file) == "/dev/null":
                    # A systemd mask is recorded as data, never archived as a link.
                    continue
                raise RecoveryError("Symbolic links are not supported in recovery inputs")
            if not file.is_file():
                # Sockets and volatile FIFOs are not durable recovery records.
                continue
            yield file, prefix + "/" + file.relative_to(root).as_posix()


def _fingerprint(info):
    # Windows path stat and descriptor stat expose different ctime semantics;
    # production Linux additionally uses inode change time. Hashes are checked
    # on both platforms before publication.
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns if os.name != "nt" else 0)


def _content_identity(identity):
    return identity is not None and identity[0] == "content"


def _same_stat(info, expected):
    return info.st_size == expected[2] if _content_identity(expected) else _fingerprint(info) == expected


def _inventory(context, roots):
    """A durable-file boundary around the SQL snapshot, without locking web writes."""
    try:
        selected = [(file, name) for prefix, root in roots.items() for file, name in _walk(root, prefix)]
        config = context.get("root_config")
        if config and Path(config).exists():
            selected.append((_safe_path(config), "operations/recovery-config.json"))
        captured = {}
        for file, name in selected:
            info = file.stat(follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode):
                raise RecoveryError("Durable recovery files changed during the snapshot; retry the bundle")
            if name == "remote/joined-networks.json":
                # refresh() atomically rewrites this durable membership cache
                # even when unchanged. Keep its bytes, allowing only identical
                # replacement; a join/leave/address-content change still fails.
                content = _read(file, 1024**2)
                captured[name] = ("content", 0, len(content), 0, hashlib.sha256(content).hexdigest())
            else:
                captured[name] = _fingerprint(info)
        masks = {}
        for prefix, root in roots.items():
            if prefix == "system/units" and root.is_dir():
                masks[prefix] = sorted(p.name for p in root.iterdir() if p.name.startswith(("vendo", "debian-vendoos", "kingsos"))
                                       and p.is_symlink() and os.readlink(p) == "/dev/null")
        return selected, captured, masks
    except OSError:
        raise RecoveryError("Durable recovery files changed during the snapshot; retry the bundle") from None


def _assert_inventory(context, roots, captured, masks, *, hashes=None, guard=None):
    selected, actual, actual_masks = _inventory(context, roots)
    if actual != captured or actual_masks != masks:
        raise RecoveryError("Durable recovery files changed during the snapshot; retry the bundle")
    if hashes is not None:
        for file, name in selected:
            if _digest(file, expected=captured[name], guard=guard) != hashes[name]:
                raise RecoveryError("Durable recovery files changed during the snapshot; retry the bundle")
        # Detect a new key/upload or a rewrite that occurred while hashing an
        # earlier member. Live coin/payment requests are never paused by this.
        _, after, after_masks = _inventory(context, roots)
        if after != captured or after_masks != masks:
            raise RecoveryError("Durable recovery files changed during the snapshot; retry the bundle")


def _member_name(name):
    if not isinstance(name, str) or not name or "\\" in name or "\x00" in name or len(name) > 1024:
        raise RecoveryError("Invalid recovery archive path")
    p = PurePosixPath(name)
    if p.is_absolute() or ".." in p.parts or "." in p.parts or p.as_posix() != name or ":" in name:
        raise RecoveryError("Invalid recovery archive path")
    if name not in {"manifest.json", DATABASE} and (p.parts[0] not in PREFIXES or len(p.parts) < 2):
        raise RecoveryError("Unexpected recovery archive member")
    return name


def _add(tar, name, data):
    _member_name(name)
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mode = 0o600
    info.mtime = 0
    info.uid = info.gid = 0
    tar.addfile(info, io.BytesIO(data))
    return {"path": name, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def _add_file(tar, name, file, guard=None, expected=None):
    """Stream large dumps/assets without holding them in operations-service RAM."""
    _member_name(name)
    file = _safe_path(file)
    with os.fdopen(os.open(file, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)), "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > MAX_FILE:
            raise RecoveryError("Recovery input must be a bounded regular file")
        if expected is not None and not _same_stat(before, expected):
            raise RecoveryError("Durable recovery files changed during the snapshot; retry the bundle")
        digest = hashlib.sha256()
        class HashedReader:
            def read(self, size):
                if guard:
                    guard.check()
                chunk = stream.read(size)
                digest.update(chunk)
                return chunk
        info = tarfile.TarInfo(name)
        info.size, info.mode = before.st_size, 0o600
        tar.addfile(info, HashedReader())
        after = os.fstat(stream.fileno())
        if _content_identity(expected):
            if digest.hexdigest() != expected[4]:
                raise RecoveryError("Durable recovery files changed during the snapshot; retry the bundle")
        elif _fingerprint(before) != _fingerprint(after):
            raise RecoveryError("Recovery input changed while it was copied")
        return {"path": name, "bytes": info.size, "sha256": digest.hexdigest()}


def _password(path):
    path = _safe_path(path)
    info = path.stat()
    if hasattr(os, "geteuid") and (info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o077):
        raise RecoveryError("Recovery password file must be root-owned and mode 0600")
    value = _read(path, 4096).rstrip(b"\r\n")
    if len(value) < 16:
        raise RecoveryError("Use a recovery passphrase with at least 16 characters")
    return value


def _crypto():
    try:
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
        from cryptography.hazmat.primitives.kdf.scrypt import Scrypt
        return Cipher, algorithms, modes, Scrypt
    except ImportError:
        raise RecoveryError("Install python3-cryptography to use encrypted recovery exports") from None


def _encrypt(source, target, password_file, guard=None):
    Cipher, algorithms, modes, Scrypt = _crypto()
    salt, nonce = secrets.token_bytes(16), secrets.token_bytes(12)
    header = MAGIC + salt + nonce
    key = Scrypt(salt=salt, length=32, n=32768, r=8, p=1).derive(_password(password_file))
    encryptor = Cipher(algorithms.AES(key), modes.GCM(nonce)).encryptor()
    encryptor.authenticate_additional_data(header)
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        with os.fdopen(fd, "wb") as dst, _safe_path(source).open("rb") as src:
            dst.write(header)
            for chunk in iter(lambda: src.read(1024**2), b""):
                if guard:
                    guard.check()
                dst.write(encryptor.update(chunk))
            dst.write(encryptor.finalize())
            dst.write(encryptor.tag)
            dst.flush()
            os.fsync(dst.fileno())
    except BaseException:
        target.unlink(missing_ok=True)
        raise


@contextlib.contextmanager
def _archive(context, path, password_file=None):
    _root(context)
    path = _safe_path(path)
    backups = _safe_path(context["backups"])
    job = _job(context)
    if not (path.is_relative_to(backups) or path.is_relative_to(job)):
        raise RecoveryError("Recovery file must be inside backups or this job")
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_TOTAL + MAX_MANIFEST:
        raise RecoveryError("Recovery export must be a bounded regular file")
    with path.open("rb") as stream:
        magic = stream.read(len(MAGIC))
    temp = None
    encrypted = magic == MAGIC
    if encrypted:
        if password_file is None:
            raise RecoveryError("This recovery export requires its recovery passphrase")
        Cipher, algorithms, modes, Scrypt = _crypto()
        size = path.stat().st_size
        if size < len(MAGIC) + 16 + 12 + 16 or size > MAX_TOTAL + MAX_MANIFEST:
            raise RecoveryError("Invalid encrypted recovery export")
        guard = SpaceGuard([job], estimate=size, multiplier=2)
        temp = job / ("decrypted-" + secrets.token_hex(8) + ".tar.gz")
        created = False
        try:
            fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
            created = True
            with os.fdopen(fd, "wb") as dst, path.open("rb") as src:
                header = src.read(len(MAGIC) + 28)
                salt, nonce = header[len(MAGIC):len(MAGIC)+16], header[-12:]
                key = Scrypt(salt=salt, length=32, n=32768, r=8, p=1).derive(_password(password_file))
                src.seek(-16, os.SEEK_END)
                tag = src.read(16)
                src.seek(len(header))
                decryptor = Cipher(algorithms.AES(key), modes.GCM(nonce, tag)).decryptor()
                decryptor.authenticate_additional_data(header)
                remaining = size - len(header) - 16
                while remaining:
                    guard.check()
                    chunk = src.read(min(1024**2, remaining))
                    if not chunk:
                        raise RecoveryError("Truncated encrypted recovery export")
                    remaining -= len(chunk)
                    dst.write(decryptor.update(chunk))
                dst.write(decryptor.finalize())
        except RecoveryError:
            if created:
                temp.unlink(missing_ok=True)
            raise
        except (KeyboardInterrupt, SystemExit):
            if created:
                temp.unlink(missing_ok=True)
            raise
        except Exception:
            if created:
                temp.unlink(missing_ok=True)
            raise RecoveryError("Recovery export authentication failed") from None
        path = temp
    try:
        yield path, encrypted
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def create_bundle(context, *, encrypted=False, password_file=None, include_zerotier=False):
    """Consistent logical database + durable files, stored root-only and never pruned.

    The PG dump has one MVCC snapshot. Files are copied with change detection;
    concurrent filesystem changes fail the job rather than silently saving a torn file.
    The supervisor should serialize configuration writes while this task runs.
    """
    job = _job(context)
    backups = _safe_path(context["backups"])
    backups.mkdir(mode=0o750, parents=True, exist_ok=True)
    if encrypted and password_file is None:
        raise RecoveryError("Configure a root-owned recovery passphrase before exporting")
    if encrypted:
        _crypto()
        _password(password_file)
    roots = _roots(context, include_zerotier)
    selected, captured, masks = _inventory(context, roots)
    asset_bytes = sum(identity[2] for identity in captured.values())
    if len(selected) > MAX_FILES - 3 or asset_bytes > MAX_TOTAL:
        raise RecoveryError("Recovery inputs exceed the configured bundle safety limits")
    source_database_bytes = _database_bytes(context)
    guard = SpaceGuard([job, backups], estimate=asset_bytes + source_database_bytes)
    context = {**context, "space_guard": guard}
    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    name = "kingsos-recovery-" + stamp + "-" + secrets.token_hex(4)
    dump = job / (name + ".dump")
    archive = job / (name + ".tar.gz")
    owned = set()
    try:
        _write(dump, b"")
        owned.add(dump)
        # stdout is opened root-only; postgres never needs access to the root job dir.
        with dump.open("wb") as out:
            _pg(context, "pg_dump", "--format=custom", "--no-owner", "--lock-wait-timeout=5s", stdout=out)
        if dump.stat().st_size == 0:
            raise RecoveryError("PostgreSQL returned an empty recovery dump")
        _run(context, ["pg_restore", "--list", dump])
        _assert_inventory(context, roots, captured, masks)
        package = json.loads(_read(Path(context["app"]) / "package.json", 1024**2))
        manifest = {"format": FORMAT, "created_at": _time(), "version": str(package.get("version", "unknown")),
                    "database_format": "postgresql-custom", "contains_secrets": True,
                    "source_database_bytes": source_database_bytes,
                    "zerotier_included": bool(include_zerotier), "files": [],
                    "restore_policy": "isolated verification; live restore is a separate explicit maintenance action",
                    "excluded_source": sorted(EXCLUDE_SOURCE), "excluded_data": sorted(EXCLUDE_DATA)}
        _write(archive, b"")
        owned.add(archive)
        total = 0
        with tarfile.open(archive, "w:gz", compresslevel=3) as tar:
            def add(name_, data_):
                nonlocal total
                if len(manifest["files"]) >= MAX_FILES or len(data_) > MAX_FILE or total + len(data_) > MAX_TOTAL:
                    raise RecoveryError("Recovery bundle exceeds its configured safety limits")
                total += len(data_)
                manifest["files"].append(_add(tar, name_, data_))
            def add_file(name_, file_):
                nonlocal total
                size = file_.stat().st_size
                if len(manifest["files"]) >= MAX_FILES or size > MAX_FILE or total + size > MAX_TOTAL:
                    raise RecoveryError("Recovery bundle exceeds its configured safety limits")
                entry = _add_file(tar, name_, file_, guard=guard, expected=captured.get(name_))
                total += entry["bytes"]
                manifest["files"].append(entry)
            add_file(DATABASE, dump)
            for file, member in selected:
                add_file(member, file)
            if "system/units" in masks:
                add("system/service-masks.json", json.dumps({"masked_units": masks["system/units"]}).encode())
            manifest["total_bytes"] = total
            _add(tar, "manifest.json", json.dumps(manifest, sort_keys=True).encode())
        _assert_inventory(context, roots, captured, masks)
        # Validate the complete artifact before publishing it into existing backups.
        verified = inspect_bundle(archive, context=context)
        extension = ".tar.gz.enc" if encrypted else ".tar.gz"
        output = backups / (name + extension)
        temporary = backups / ("." + name + ".partial")
        guard.check(force=True)
        if encrypted:
            _encrypt(archive, temporary, password_file, guard=guard)
            owned.add(temporary)
        else:
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
            owned.add(temporary)
            with os.fdopen(fd, "wb") as dst, archive.open("rb") as src:
                for chunk in iter(lambda: src.read(1024**2), b""):
                    guard.check()
                    dst.write(chunk)
                dst.flush()
                os.fsync(dst.fileno())
        hashes = {entry["path"]: entry["sha256"] for entry in manifest["files"] if entry["path"] in captured}
        _assert_inventory(context, roots, captured, masks, hashes=hashes, guard=guard)
        # link() is no-clobber; never replace any existing backup file.
        os.link(temporary, output)
        temporary.unlink()
        _sync_directory(backups)
        guard.check(force=True)
        return {**verified, "path": str(output), "name": output.name, "encrypted": bool(encrypted),
                "sha256": _digest(output), "bytes": output.stat().st_size}
    finally:
        for file in owned:
            file.unlink(missing_ok=True)


def _digest(path, *, expected=None, guard=None):
    result = hashlib.sha256()
    with os.fdopen(os.open(_safe_path(path), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)), "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > MAX_TOTAL:
            raise RecoveryError("Recovery digest input must be a bounded regular file")
        if expected is not None and not _same_stat(before, expected):
            raise RecoveryError("Durable recovery files changed during the snapshot; retry the bundle")
        for chunk in iter(lambda: stream.read(1024**2), b""):
            if guard:
                guard.check()
            result.update(chunk)
        if _content_identity(expected):
            if result.hexdigest() != expected[4]:
                raise RecoveryError("Durable recovery files changed during the snapshot; retry the bundle")
        elif _fingerprint(before) != _fingerprint(os.fstat(stream.fileno())):
            raise RecoveryError("Recovery input changed while it was checked")
    return result.hexdigest()


def _scan(path, extract=None, guard=None):
    seen, inventory, manifest, total = set(), {}, None, 0
    try:
        with tarfile.open(path, "r:gz") as tar:
            for member in tar:
                name = _member_name(member.name)
                if name in seen or not member.isfile() or member.issparse() or member.linkname:
                    raise RecoveryError("Recovery archive contains duplicate, linked or non-regular members")
                seen.add(name)
                if len(seen) > MAX_FILES + 1 or member.size < 0 or member.size > MAX_FILE:
                    raise RecoveryError("Recovery archive exceeds its safety limits")
                total += member.size
                if total > MAX_TOTAL + MAX_MANIFEST:
                    raise RecoveryError("Recovery archive expands beyond its safety limit")
                if name == "manifest.json" and member.size > MAX_MANIFEST:
                    raise RecoveryError("Recovery manifest is too large")
                digest = hashlib.sha256()
                destination = None
                if extract is not None:
                    destination = _safe_path(Path(extract) / name)
                    destination.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
                output = os.fdopen(os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                                            getattr(os, "O_NOFOLLOW", 0), 0o600), "wb") if destination else None
                contents = bytearray() if name == "manifest.json" else None
                try:
                    source = tar.extractfile(member)
                    count = 0
                    for chunk in iter(lambda: source.read(1024**2), b""):
                        if guard:
                            guard.check()
                        digest.update(chunk)
                        count += len(chunk)
                        if output:
                            output.write(chunk)
                        if contents is not None:
                            contents.extend(chunk)
                    if count != member.size:
                        raise RecoveryError("Truncated recovery archive")
                finally:
                    if output:
                        output.close()
                if contents is not None:
                    manifest = json.loads(contents)
                else:
                    inventory[name] = {"path": name, "bytes": count, "sha256": digest.hexdigest()}
    except (tarfile.TarError, OSError, ValueError, TypeError):
        raise RecoveryError("Recovery archive is unreadable or malformed") from None
    if not isinstance(manifest, dict) or manifest.get("format") != FORMAT or not isinstance(manifest.get("files"), list):
        raise RecoveryError("Unrecognized recovery manifest")
    database_bytes = manifest.get("source_database_bytes")
    if database_bytes is not None and (type(database_bytes) is not int or not 0 < database_bytes <= MAX_TOTAL):
        raise RecoveryError("Invalid source database size in recovery manifest")
    expected = {}
    for entry in manifest["files"]:
        if not isinstance(entry, dict) or set(entry) != {"path", "bytes", "sha256"}:
            raise RecoveryError("Invalid recovery inventory")
        name = _member_name(entry["path"])
        if name in expected:
            raise RecoveryError("Duplicate recovery manifest entry")
        expected[name] = entry
    if inventory != expected or DATABASE not in inventory or manifest.get("total_bytes") != sum(v["bytes"] for v in inventory.values()):
        raise RecoveryError("Recovery contents do not match the verified manifest")
    if "source/package.json" not in inventory or "config/vendo.env" not in inventory:
        raise RecoveryError("Recovery bundle is missing application or server configuration")
    return manifest


def inspect_bundle(path, *, context, password_file=None):
    """Authenticate + hash every member; only a non-secret summary is returned."""
    with _archive(context, path, password_file) as (plain, encrypted):
        manifest = _scan(plain)
    return {"format": FORMAT, "version": manifest["version"], "created_at": manifest["created_at"],
            "files": len(manifest["files"]), "expanded_bytes": manifest["total_bytes"],
            "source_database_bytes": manifest.get("source_database_bytes"),
            "contains_secrets": True, "encrypted": encrypted,
            "zerotier_included": bool(manifest.get("zerotier_included")), "verified": True}


def verify_bundle(context, *, path, password_file=None):
    return inspect_bundle(path, context=context, password_file=password_file)


def drill_bundle(context, *, path, password_file=None):
    """Verify files then restore only under new NET/MNT/PID/IPC namespaces.

    Tests can inject drill_runner(request) instead of invoking privileged unshare.
    The request contains a validated extracted payload path and no passwords.
    """
    job = _job(context)
    with _archive(context, path, password_file) as (plain, encrypted):
        summary = inspect_bundle(path, context=context, password_file=password_file)
        database_bytes = summary["source_database_bytes"] or min(MAX_TOTAL, summary["expanded_bytes"] * 4)
        guard = SpaceGuard([job], estimate=max(summary["expanded_bytes"], database_bytes))
        payload = _safe_path(job / ("drill-" + secrets.token_hex(8)))
        payload.mkdir(mode=0o700)
        try:
            _scan(plain, payload, guard=guard)
            request = {"payload": str(payload), "app": str(_safe_path(context["app"])),
                       "source_database_bytes": database_bytes,
                       "host_ns": {kind: os.readlink("/proc/self/ns/" + kind) for kind in ("mnt", "net", "pid", "ipc")}
                       if sys.platform == "linux" else {}}
            if context.get("drill_runner"):
                result = context["drill_runner"](request)
            else:
                request_path = _json(job / ("drill-request-" + secrets.token_hex(8) + ".json"), request)
                result = json.loads(_run(context, ["unshare", "--mount", "--net", "--pid", "--ipc", "--fork", "--kill-child=KILL",
                                                   "--mount-proc", sys.executable, str(Path(__file__).resolve()),
                                                   "drill-child", str(request_path)], timeout=3600))
            if not isinstance(result, dict) or result.get("isolated") is not True or result.get("restored") is not True:
                raise RecoveryError("Restore drill did not prove isolated database recovery")
            return {**summary, "drill": "passed", "isolated": True,
                    "tables_checked": result.get("tables_checked", 0), "credentials_checked": result.get("credentials_checked", 0)}
        finally:
            # payload is a generated child of this job and was extracted manually
            # without any links. Existing backups never pass through this cleanup.
            shutil.rmtree(payload)


def _private_postgres_storage(payload, socket, uid, gid, *, source_database_bytes, context):
    """Only the generated payload is writable; keys remain in root-only subdirs."""
    payload, socket = _safe_path(payload), _safe_path(socket)
    if type(source_database_bytes) is not int or not 0 < source_database_bytes <= MAX_TOTAL:
        raise RecoveryError("Invalid private database storage estimate")
    # Reserve data/index/WAL/sort growth on disk before changing permissions or
    # creating PGDATA. Unlike /tmp tmpfs, these pages can be reclaimed by Linux.
    guard = SpaceGuard([payload], estimate=source_database_bytes, multiplier=3)
    for path in payload.iterdir():
        if path.is_dir():
            # mkdir(parents=True) may give intermediate archive directories the
            # process umask's default mode. Seal every archived top-level tree
            # before permitting PostgreSQL traversal of this bind root.
            os.chmod(_safe_path(path), 0o700)
    os.chmod(payload, 0o711)
    cluster = payload / ".private-postgres"
    cluster.mkdir(mode=0o700)
    socket.mkdir(mode=0o700, parents=True)
    if not context.get("testing"):
        for path in (cluster, socket):
            os.chown(path, uid, gid)
    return cluster, socket, guard


def _private_identity_files(directory, uid, gid):
    """The private postgres UID must read these four nonsecret NSS files.

    The operations service deliberately keeps umask 0077 for recovery secrets;
    override it only on these freshly-created identity files, never a directory
    tree or archived keys.
    """
    directory = _safe_path(directory)
    files = {
        "passwd": f"root:x:0:0:root:/root:/bin/sh\npostgres:x:{uid}:{gid}:postgres:/var/lib/postgresql:/bin/sh\n",
        "group": f"root:x:0:\npostgres:x:{gid}:\n",
        "nsswitch.conf": "passwd: files\ngroup: files\nhosts: files\n",
        "hosts": "127.0.0.1 localhost\n",
    }
    for name, value in files.items():
        path = _write(directory / name, value.encode())
        os.chmod(path, 0o644)


def _drill_child(request_path):
    """Internal trusted subprocess: new namespaces are checked before any action."""
    if os.geteuid() != 0 or sys.platform != "linux":
        raise RecoveryError("Restore drills require Linux root isolation")
    request = json.loads(_read(request_path, 16384))
    import pwd
    postgres = pwd.getpwnam("postgres")
    uid, gid = postgres.pw_uid, postgres.pw_gid
    for kind in ("mnt", "net", "pid", "ipc"):
        if not request.get("host_ns", {}).get(kind) or os.readlink("/proc/self/ns/" + kind) == request["host_ns"][kind]:
            raise RecoveryError("Restore drill isolation was not established")
    context = {}
    mount = lambda *args: _run(context, ["mount", *args])
    mount("--make-rprivate", "/")
    payload, app = _safe_path(request["payload"]), _safe_path(request["app"])
    # /mnt exists on supported Ubuntu installs. Bind first so the workspace
    # survives hiding /var/lib (which contains the original job directory).
    if not Path("/mnt").is_dir() or Path("/mnt").is_symlink():
        raise RecoveryError("The standard /mnt isolation mountpoint is unavailable")
    mount("--bind", payload, "/mnt")
    for path in ("/etc", "/run", "/tmp", "/var/tmp", "/var/lib", "/var/log", "/dev/shm", "/root", "/home"):
        if Path(path).is_dir():
            mount("-t", "tmpfs", "-o", "mode=0755,nosuid,nodev", "tmpfs", path)
    # Recreate only operating-system identities; never expose host environment,
    # DB sockets, service manager sockets, credentials or customer network links.
    _private_identity_files(Path("/etc"), uid, gid)
    mount("--bind", app, app)
    mount("-o", "remount,bind,ro", app)
    for path in ("/usr", "/boot", "/var/backups"):
        if Path(path).exists():
            mount("--bind", path, path)
            mount("-o", "remount,bind,ro", path)
    _run(context, ["ip", "link", "set", "lo", "up"])
    versions = sorted((p for p in Path("/usr/lib/postgresql").iterdir() if p.name.isdigit() and int(p.name) >= 15), key=lambda p: int(p.name))
    if not versions or not (versions[-1] / "bin/initdb").is_file():
        raise RecoveryError("Compatible PostgreSQL tools are required for this restore drill")
    pg_bin = versions[-1] / "bin"
    cluster, socket, disk_guard = _private_postgres_storage(Path("/mnt"), Path("/run/postgresql"), uid, gid,
        source_database_bytes=request.get("source_database_bytes"), context=context)
    context = {**context, "space_guard": disk_guard}
    _run(context, [pg_bin / "initdb", "-D", cluster, "--no-locale", "--encoding=UTF8", "--auth-local=trust", "--auth-host=reject"],
         user=uid, group=gid, extra_groups=[])
    with (cluster / "postgresql.conf").open("a") as conf:
        conf.write("\nlisten_addresses=''\nunix_socket_directories='/run/postgresql'\nshared_buffers='32MB'\n"
                   "max_connections=15\nmax_locks_per_transaction=512\nmax_wal_size='128MB'\n")
    started = False
    try:
        _run(context, [pg_bin / "pg_ctl", "-D", cluster, "-l", cluster / "server.log", "-w", "start"], user=uid, group=gid, extra_groups=[])
        started = True
        env = {"PATH": SAFE_PATH, "LANG": "C.UTF-8", "PGHOST": str(socket), "PGUSER": "postgres"}
        _run(context, [pg_bin / "psql", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qAtc",
                       "CREATE ROLE root LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;"], env=env)
        database = "vendo_restore_" + secrets.token_hex(8)
        _run(context, [pg_bin / "createdb", "--owner=root", database], env=env)
        env["PGUSER"] = "root"
        _run(context, [pg_bin / "pg_restore", "--no-owner", "--no-privileges", "--exit-on-error", "--single-transaction",
                       "-d", database, "/mnt/" + DATABASE], env=env)
        raw = _run(context, [pg_bin / "psql", "-d", database, "-v", "ON_ERROR_STOP=1", "-qAtc",
                            "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename;"], env=env)
        tables = set(raw.decode().split())
        if not ESSENTIAL_TABLES.issubset(tables):
            raise RecoveryError("Restored database is missing Vendo service tables")
        env["DATA_DIR"] = "/mnt/data"
        checked = json.loads(_run(context, ["node", app / "tools/subscriber-restore-check.js", database], env=env))
        try:
            payment = json.loads(_run(context, ["node", "-e", PAYMENT_CHECK_JS, app, database], env=env))
        except RecoveryError:
            raise RecoveryError("Stored payment gateway credentials cannot be decrypted with the recovery payment key") from None
        return {"isolated": True, "restored": True, "tables_checked": len(tables),
                "credentials_checked": checked["checked"] + payment["checked"]}
    finally:
        if started:
            # Stopping the private server must work even after the free-space
            # guard has deliberately aborted its restore.
            _run({}, [pg_bin / "pg_ctl", "-D", cluster, "-m", "immediate", "-w", "stop"], user=uid, group=gid, extra_groups=[])


def pitr_status(context):
    """Read-only readiness; raw archive_command and configuration secrets stay private."""
    _root(context)
    sql = """SELECT json_build_object('archive_mode',current_setting('archive_mode'),
      'wal_level',current_setting('wal_level'),'archive_command_set',current_setting('archive_command')<>'',
      'archive_library_set',current_setting('archive_library')<>'',
      'last_archived_at',last_archived_time,'last_failed_at',last_failed_time,
      'failed_count',failed_count,'archived_count',archived_count,
      'cluster_bytes',(SELECT sum(pg_database_size(oid)) FROM pg_database),
      'pending_restart',EXISTS(SELECT 1 FROM pg_settings WHERE pending_restart),
      'extra_tablespaces',(SELECT count(*) FROM pg_tablespace WHERE spcname NOT IN ('pg_default','pg_global')))
      FROM pg_stat_archiver"""
    try:
        status = json.loads(_pg(context, "psql", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qAtc", sql))
    except (ValueError, TypeError):
        raise RecoveryError("PostgreSQL PITR readiness could not be read") from None
    status["enabled"] = status.get("archive_mode") in {"on", "always"} and status.get("wal_level") in {"replica", "logical"} and (
        status.get("archive_command_set") or status.get("archive_library_set"))
    pitr = _safe_path(Path(context["backups"]) / "pitr")
    status["base_backups"] = len(list((pitr / "base").glob("*/complete.json"))) if (pitr / "base").is_dir() else 0
    status["ready"] = bool(status["enabled"] and status.get("last_archived_at") and status["base_backups"])
    status["retention"] = "Preserve every base backup and WAL segment; no automatic pruning"
    status["configuration_backup_required"] = True
    status["maintenance_required"] = not bool(status["enabled"])
    return status


def pitr_plan(context):
    """Build a reviewable PITR configuration; this does not change PostgreSQL."""
    job = _job(context)
    status = pitr_status(context)
    pitr = _safe_path(Path(context["backups"]) / "pitr")
    app = _safe_path(context["app"])
    for path in (str(pitr), str(app)):
        if not re.fullmatch(r"/[A-Za-z0-9_./-]+", path):
            raise RecoveryError("PITR requires simple absolute Linux deployment paths")
    command = f"/usr/bin/python3 {app}/tools/recovery-system.py wal-archive --source %p --name %f --destination {pitr}/wal"
    conf = "# KingsOS PITR; requires PostgreSQL maintenance restart when archive_mode changes.\nwal_level = replica\narchive_mode = on\narchive_timeout = 300s\narchive_command = '" + command + "'\n"
    staged = _write(job / ("kingsos-pitr-" + secrets.token_hex(4) + ".conf"), conf.encode())
    return {"status": status, "staged_configuration": str(staged), "archive_directory": str(pitr / "wal"),
            "maintenance_required": not status["enabled"], "applied": False,
            "steps": ["Review the staged configuration and free space with the owner.",
                      "During approved maintenance, install the staged file into the reviewed active cluster conf.d as postgres:postgres mode 0640; the root-only staged file is not an active configuration.",
                      "Prepare only the new WAL directory as postgres:postgres mode 0700. Review minimal traversal-only PostgreSQL ACLs on restrictive parent directories; do not chown or open the existing backup tree.",
                      "Before any restart, test as the postgres OS user that the installed configuration and archive helper are readable, every archive-path parent is traversable, and a new private probe can be created, fsynced, read and removed in the WAL directory. Do not test using an active or incomplete WAL segment.",
                      "Restart PostgreSQL only after these permission tests pass and the owner has arranged the shared service maintenance window.",
                      "Confirm WAL archival succeeds, then take a bounded base backup and isolated restore drill.",
                      "Copy the complete base backup, WAL chain and server configuration to encrypted off-server storage."]}


def pitr_apply(context):
    """Stage a maintenance packet, never install active config/restart shared PG.

    The separate owner maintenance procedure is intentional: setting archive_mode
    needs a server restart. A background settings save must not interrupt coins.
    """
    result = pitr_plan(context)
    result["state"] = "staged-maintenance-required"
    result["applied"] = False
    result["live_services_changed"] = False
    return result


def pitr_base_backup(context):
    """Bounded physical base backup only after archiving is already enabled.

    Tar output avoids following tablespace symlinks or restoring to host paths.
    No replication slots, WAL switches, shared config changes or pruning occur.
    """
    job = _job(context)
    status = pitr_status(context)
    if not status["enabled"] or not status.get("last_archived_at"):
        raise RecoveryError("Enable and verify WAL archiving before taking a PITR base backup")
    if status.get("extra_tablespaces", 0):
        raise RecoveryError("Custom tablespaces need an explicit physical recovery mapping")
    estimate = status.get("cluster_bytes")
    if not isinstance(estimate, (int, float)) or estimate <= 0:
        raise RecoveryError("Physical cluster size must be measured before taking a base backup")
    # Bound even a cluster that unexpectedly grows while copying. RLIMIT_FSIZE
    # applies to each output tar; reserve for all outputs and the root copy.
    file_cap = min(MAX_TOTAL, max(256 * 1024**2, int(estimate) * 2 + 256 * 1024**2))
    reserve = file_cap * 6 + 1024**3
    if min(shutil.disk_usage(context["backups"]).free, shutil.disk_usage(tempfile.gettempdir()).free) < reserve:
        raise RecoveryError("Insufficient safe staging space for a bounded physical base backup")
    base = _private_dir(Path(context["backups"]) / "pitr" / "base")
    target = _safe_path(base / (dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + secrets.token_hex(4)))
    target.mkdir(mode=0o700)
    # Do not chmod/chown the existing backup root just to let postgres traverse
    # it. Use a new postgres-owned private staging directory, then copy as root.
    staging = Path(tempfile.mkdtemp(prefix="kingsos-pitr-base-"))
    try:
        if not context.get("testing"):
            import pwd
            pg = pwd.getpwnam("postgres")
            os.chown(staging, pg.pw_uid, pg.pw_gid)
        options = {}
        if not context.get("testing"):
            import resource
            options["preexec_fn"] = lambda: resource.setrlimit(resource.RLIMIT_FSIZE, (file_cap, file_cap))
        _pg(context, "pg_basebackup", "--host=/var/run/postgresql", "--pgdata=" + str(staging),
            "--format=tar", "--wal-method=stream", "--checkpoint=spread", "--max-rate=16M", "--manifest-checksums=SHA256", timeout=7200, **options)
        names = ("base.tar", "pg_wal.tar", "backup_manifest")
        required = [staging / name for name in names]
        if any(not p.is_file() or p.is_symlink() or p.stat().st_size == 0 for p in required):
            raise RecoveryError("Physical base backup is incomplete")
        if sum(p.stat().st_size for p in required) > MAX_TOTAL:
            raise RecoveryError("Physical base backup exceeds the supported recovery size")
        for name in names:
            with (staging / name).open("rb") as src, os.fdopen(os.open(target / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as dst:
                shutil.copyfileobj(src, dst, 1024**2)
                dst.flush()
                os.fsync(dst.fileno())
        configuration = create_bundle(context)
        result = {"created_at": _time(), "base": str(target), "configuration_bundle": configuration["path"],
                  "files": [{"name": name, "sha256": _digest(target / name), "bytes": (target / name).stat().st_size} for name in names],
                  "retention": "Never delete WAL independently of all retained base backups"}
        _json(target / "complete.json", result)
        return result
    finally:
        shutil.rmtree(staging)


def archive_wal(source, name, destination):
    """PostgreSQL archive_command: durable, no overwrite, identical retry allowed."""
    if not WAL_NAME.fullmatch(name):
        raise RecoveryError("Invalid PostgreSQL WAL archive name")
    source = Path(source)
    if source.is_absolute() or source.as_posix() != "pg_wal/" + name:
        raise RecoveryError("Archive source must be the current cluster pg_wal segment")
    destination = _safe_path(destination)
    if not destination.is_dir():
        raise RecoveryError("WAL archive destination must be prepared during maintenance")
    content = _read(source, 1024**3)
    target = destination / name
    if target.exists():
        if _read(target, 1024**3) != content:
            raise RecoveryError("Conflicting WAL archive already exists; it was not overwritten")
        return
    temporary = destination / ("." + name + "." + secrets.token_hex(8))
    owned = False
    try:
        _write(temporary, content)
        owned = True
        try:
            os.link(temporary, target)
        except FileExistsError:
            if _read(target, 1024**3) != content:
                raise RecoveryError("Conflicting WAL archive already exists; it was not overwritten") from None
        if hasattr(os, "O_DIRECTORY"):
            fd = os.open(destination, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
    finally:
        if owned:
            temporary.unlink(missing_ok=True)


def daily_backup(context):
    """The legacy daily .dump contract, without executable env or retention delete.

    The CLI holds /run/vendoos-deployment.lock. Existing filenames, ownership and
    optional OpenSSL offsite format stay compatible with previous deployments.
    """
    _root(context)
    env = context.get("env", {})
    backups = _safe_path(context.get("backups", env.get("BACKUP_DIR", "/var/backups/debian-vendoos")))
    backups.mkdir(mode=0o750, parents=True, exist_ok=True)
    guard = SpaceGuard([backups], estimate=_database_bytes(context))
    context = {**context, "space_guard": guard}
    name = "vendo-" + dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ") + ".dump"
    output = backups / name
    temporary = backups / ("." + name + "." + secrets.token_hex(6) + ".partial")
    encrypted_temp = None
    owned = set()
    try:
        _write(temporary, b"")
        owned.add(temporary)
        with temporary.open("wb") as stream:
            _pg(context, "pg_dump", "--format=custom", "--no-owner", "--lock-wait-timeout=5s", stdout=stream)
            stream.flush()
            os.fsync(stream.fileno())
        if temporary.stat().st_size == 0:
            raise RecoveryError("PostgreSQL returned an empty daily backup")
        _run(context, ["pg_restore", "--list", temporary])
        if not context.get("testing"):
            import pwd
            vendo = pwd.getpwnam("vendo")
            os.chown(temporary, vendo.pw_uid, vendo.pw_gid)
        os.chmod(temporary, 0o600)
        os.link(temporary, output)
        temporary.unlink()
        _sync_directory(backups)
        guard.check(force=True)
        keys = ("OFFSITE_BACKUP_SSH_TARGET", "OFFSITE_BACKUP_PATH", "OFFSITE_BACKUP_SSH_KEY", "OFFSITE_BACKUP_ENCRYPTION_KEY_FILE")
        if any(env.get(key) for key in keys):
            if not all(env.get(key) for key in keys):
                raise RecoveryError("Complete all four offsite backup settings; local dump has been preserved")
            target, remote, keyfile, passfile = (env[key] for key in keys)
            if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}@[A-Za-z0-9][A-Za-z0-9.-]{0,252}", target):
                raise RecoveryError("Invalid offsite SSH target; local dump has been preserved")
            if not re.fullmatch(r"/[A-Za-z0-9_./-]+", remote) or ".." in PurePosixPath(remote).parts:
                raise RecoveryError("Invalid offsite directory; local dump has been preserved")
            for file in (keyfile, passfile):
                if not _read(file, 1024**2):
                    raise RecoveryError("Offsite credential file is empty; local dump has been preserved")
            encrypted_temp = backups / ("." + name + "." + secrets.token_hex(6) + ".enc")
            _write(encrypted_temp, b"")
            owned.add(encrypted_temp)
            _run(context, ["openssl", "enc", "-aes-256-cbc", "-salt", "-pbkdf2", "-iter", "310000",
                           "-pass", "file:" + str(_safe_path(passfile)), "-in", output, "-out", encrypted_temp])
            _run(context, ["scp", "-q", "-i", _safe_path(keyfile), "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                           encrypted_temp, target + ":" + remote.rstrip("/") + "/" + name + ".enc"])
        return {"ok": True, "name": name, "bytes": output.stat().st_size, "existing_backups_unchanged": True}
    finally:
        for file in owned:
            file.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="operation", required=True)
    drill = sub.add_parser("drill-child", help=argparse.SUPPRESS)
    drill.add_argument("request")
    wal = sub.add_parser("wal-archive")
    for name in ("source", "name", "destination"):
        wal.add_argument("--" + name, required=True)
    sub.add_parser("daily-backup")
    args = parser.parse_args()
    try:
        if args.operation == "drill-child":
            print(json.dumps(_drill_child(args.request)))
        elif args.operation == "wal-archive":
            archive_wal(args.source, args.name, args.destination)
        elif args.operation == "daily-backup":
            if sys.platform != "linux" or os.geteuid() != 0:
                raise RecoveryError("Daily backups require the root Linux service")
            import fcntl
            with open("/run/vendoos-deployment.lock", "a+") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    print("Daily backup deferred: another deployment or recovery job is running")
                    return 0
                env = read_environment("/etc/debian-vendoos/vendo.env")
                print(json.dumps(daily_backup({"env": env, "backups": Path(env.get("BACKUP_DIR", "/var/backups/debian-vendoos"))})))
    except RecoveryError as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
