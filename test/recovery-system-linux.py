#!/usr/bin/env python3
"""Real restore drill fixture; run only in a disposable privileged container.

KINGSOS_RECOVERY_QA=1 python3 test/recovery-system-linux.py
The container must have --network none and the repository mounted read-only.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import secrets
import shutil
import subprocess
import tempfile

if os.environ.get("KINGSOS_RECOVERY_QA") != "1" or not Path("/.dockerenv").exists() or os.geteuid() != 0:
    raise SystemExit("Run only in a new disposable privileged Docker container with KINGSOS_RECOVERY_QA=1")

repo = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("recovery", repo / "tools/recovery-system.py")
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)

def run(*args, **kwargs):
    return subprocess.check_output([str(a) for a in args], stderr=subprocess.STDOUT, **kwargs)

if set(row["ifname"] for row in json.loads(run("ip", "-j", "link"))) != {"lo"}:
    raise SystemExit("This fixture requires a container with --network none")
socket = Path("/run/postgresql-recovery-qa")
if socket.exists() and list(socket.iterdir()):
    raise SystemExit("The disposable container already has PostgreSQL sockets")
pg = pwd.getpwnam("postgres")
pg_bin = sorted(Path("/usr/lib/postgresql").glob("[0-9]*/bin"), key=lambda p: int(p.parent.name))[-1]
scratch = Path(tempfile.mkdtemp(prefix="kingsos-recovery-qa-"))
os.chmod(scratch, 0o755)
app = Path("/opt/kingsos-recovery-qa-" + secrets.token_hex(8))
app.mkdir(mode=0o755)
cluster = scratch / "fixture-pg"
cluster.mkdir(mode=0o700)
os.chown(cluster, pg.pw_uid, pg.pw_gid)
socket.mkdir(mode=0o755, exist_ok=True)
os.chown(socket, pg.pw_uid, pg.pw_gid)
env = {"PATH": r.SAFE_PATH, "PGHOST": str(socket), "PGPORT": "5433", "PGUSER": "postgres", "LANG": "C.UTF-8"}
started = False
try:
    run(pg_bin / "initdb", "-D", cluster, "--no-locale", "--encoding=UTF8", "--auth-local=trust", "--auth-host=reject",
        user=pg.pw_uid, group=pg.pw_gid, extra_groups=[])
    with (cluster / "postgresql.conf").open("a") as out:
        out.write("\nlisten_addresses=''\nport=5433\nunix_socket_directories='/run/postgresql-recovery-qa'\n")
    run(pg_bin / "pg_ctl", "-D", cluster, "-l", cluster / "server.log", "-w", "start",
        user=pg.pw_uid, group=pg.pw_gid, extra_groups=[])
    started = True
    run(pg_bin / "createdb", "vendoos", env=env)
    for name in ("data", "config", "backups", "state/jobs/test"):
        (scratch / name).mkdir(parents=True)
    (app / "tools").mkdir()
    (app / "package.json").write_text('{"version":"recovery-fixture"}')
    for file in ("subscriber-restore-check.js", "subscribers.js"):
        shutil.copyfile(repo / "tools" / file, app / "tools" / file)
    (app / "node_modules").symlink_to(repo / "node_modules", target_is_directory=True)
    key = secrets.token_bytes(32)
    (scratch / "data/subscriber-encryption.key").write_bytes(key)
    payment_key = secrets.token_bytes(32)
    (scratch / "data/paymongo.key").write_bytes(payment_key)
    (scratch / "data/portal-assets").mkdir()
    (scratch / "data/portal-assets/test-logo").write_bytes(b"fixture customer logo")
    (scratch / "config/vendo.env").write_text("POSTGRES_DB=vendoos\nPROVISION_KEY=fixture-station-key\n")
    cipher = run("node", "-e", "const s=require(process.argv[1]).secretStore(process.argv[2]);process.stdout.write(s.encrypt('fixture-password'));",
                 app / "tools/subscribers.js", scratch / "data").decode()
    payment_cipher = json.loads(run("node", "-e", "const fs=require('node:fs'),c=require('node:crypto');const k=fs.readFileSync(process.argv[1]);process.stdout.write(JSON.stringify(['sk_test_fixture','whsec_fixture'].map(s=>{const n=c.randomBytes(12),d=c.createCipheriv('aes-256-gcm',k,n),b=Buffer.concat([d.update(s),d.final()]);return [n,d.getAuthTag(),b].map(x=>x.toString('base64')).join('.')})));",
                                  scratch / "data/paymongo.key"))
    sql = """CREATE TABLE settings(key text PRIMARY KEY,value text); INSERT INTO settings VALUES('sentinel','must stay');
    CREATE TABLE zones(id int); CREATE TABLE machines(id int); CREATE TABLE rates(id int); CREATE TABLE access_entitlements(id int);
    CREATE TABLE subscriber_accounts(password_cipher text NOT NULL); INSERT INTO subscriber_accounts VALUES('""" + cipher + "');" + (
        "CREATE TABLE payment_gateway_config(secret_key_cipher text,webhook_secret_cipher text);INSERT INTO payment_gateway_config VALUES('" +
        payment_cipher[0] + "','" + payment_cipher[1] + "');")
    run(pg_bin / "psql", "-d", "vendoos", "-v", "ON_ERROR_STOP=1", "-c", sql, env=env)
    context = {"testing": True, "app": app, "state": scratch / "state", "job": scratch / "state/jobs/test",
               "backups": scratch / "backups", "env": {"DATA_DIR": str(scratch / "data"), "POSTGRES_DB": "stale_database",
                   "DATABASE_URL": "postgresql://vendo@localhost:5433/vendoos?host=/run/postgresql-recovery-qa"},
               "roots": {"config": scratch / "config"}}
    bundle = r.create_bundle(context)
    before = hashlib.sha256(Path(bundle["path"]).read_bytes()).hexdigest()
    drill = r.drill_bundle(context, path=bundle["path"])
    assert drill["drill"] == "passed" and drill["credentials_checked"] == 3
    assert hashlib.sha256(Path(bundle["path"]).read_bytes()).hexdigest() == before
    assert run(pg_bin / "psql", "-d", "vendoos", "-qAtc", "SELECT value FROM settings WHERE key='sentinel';", env=env).strip() == b"must stay"
    assert (scratch / "data/subscriber-encryption.key").read_bytes() == key
    password = scratch / "recovery-passphrase"
    password.write_bytes(secrets.token_bytes(48).hex().encode())
    os.chmod(password, 0o600)
    encrypted = r.create_bundle(context, encrypted=True, password_file=password)
    encrypted_drill = r.drill_bundle(context, path=encrypted["path"], password_file=password)
    assert encrypted_drill["credentials_checked"] == 3
    negative_checks = []
    for invalid_key in (None, secrets.token_bytes(32)):
        payment_file = scratch / "data/paymongo.key"
        if invalid_key is None:
            payment_file.unlink()
        else:
            payment_file.write_bytes(invalid_key)
        broken = r.create_bundle(context)
        payment_file.write_bytes(payment_key)
        try:
            r.drill_bundle(context, path=broken["path"])
        except r.RecoveryError:
            negative_checks.append("missing key rejected" if invalid_key is None else "wrong key rejected")
        else:
            raise AssertionError("A hash-valid bundle with an invalid payment key passed its restore drill")
    status = r.pitr_status(context)
    assert not status["ready"]
    plan = r.pitr_apply(context)
    assert plan["live_services_changed"] is False and plan["applied"] is False
    print(json.dumps({"ok": True, "physical_source_postgres_major": int(pg_bin.parent.name),
                      "plain_drill": drill, "encrypted_drill": encrypted_drill,
                      "payment_key_negative_checks": negative_checks,
                      "source_records_and_keys_unchanged": True, "network": "disconnected container",
                      "controller_database_url": "exact socket and port used instead of stale POSTGRES_DB",
                      "pitr": "maintenance configuration staged without database restart"}, indent=2))
finally:
    if started:
        run(pg_bin / "pg_ctl", "-D", cluster, "-m", "immediate", "-w", "stop",
            user=pg.pw_uid, group=pg.pw_gid, extra_groups=[])
    shutil.rmtree(scratch)
    shutil.rmtree(app)
