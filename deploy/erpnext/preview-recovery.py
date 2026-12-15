"""Coordinated, offline snapshots and isolated restore proof for this preview.

Never targets an arbitrary project or live Vendo database. Raw database snapshots
require the exact pinned images. Stop all application writers before copying.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
from uuid import uuid4
import runpy

HERE = Path(__file__).resolve().parent
PROJECT = "kingslink-erpnext-dev"
VOLUMES = ("db-data", "sites", "gateway-db", "gateway-data")
WRITERS = ("frontend", "backend", "worker", "scheduler", "websocket", "gateway", "bridge-tls")
PRIVATE_FILES = ("preview.env", "BRIDGE_TRUST_DIR/ca.crt", "BRIDGE_TLS_DIR/tls.crt",
                 "BRIDGE_TLS_DIR/tls.key", "BRIDGE_CONFIG_DIR/config.json")
RECOVERY_TOOLS = ("compose.yaml", "preview-recovery.py", "create-preview.py", "secret_init.py", "bridge_tls.py", "README.md")
ERROR_LOG = None


def run(args, *, env=None, source=None):
    result = subprocess.run(args, input=source, env=env, text=True, capture_output=True)
    if result.returncode:
        if ERROR_LOG:
            with ERROR_LOG.open("a", encoding="utf-8") as file:
                file.write("Command: " + json.dumps(args) + "\n" + result.stderr + "\n")
            if os.name != "nt": ERROR_LOG.chmod(0o600)
        # Docker can echo expanded environment in diagnostics; do not print it.
        raise RuntimeError("Recovery command failed: " + " ".join(args[:3]))
    return result.stdout


def compose(values, env_file, project=PROJECT):
    environment = runpy.run_path(str(HERE / "create-preview.py"))["runtime_environment"](values)
    return (["docker", "compose", "--project-name", project, "--env-file", str(env_file),
             "-f", str(HERE / "compose.yaml"), "--profile", "gateway-test"], environment)


def command(base, environment, *args, source=None):
    return run(base + list(args), env=environment, source=source)


def snapshot(base, environment, *, transient=False):
    erp = '''import os,json,hashlib
os.chdir('/home/frappe/frappe-bench/sites')
import frappe
frappe.init(site='kingslink.localhost',sites_path='/home/frappe/frappe-bench/sites');frappe.connect()
assert frappe.conf.get('kingslink_isp_preview'), 'Preview marker required'
frappe.set_user('Administrator')
frappe.db.sql('START TRANSACTION READ ONLY')
from frappe.utils.password import decrypt
counts={name:frappe.db.count(name) for name in ['Company','Customer','Sales Invoice','Payment Entry','GL Entry','ISP Branch','ISP Gateway','ISP Plan','ISP Subscription','ISP Billing Period','ISP Outbox']}
totals=frappe.db.sql('SELECT COALESCE(SUM(debit),0),COALESCE(SUM(credit),0) FROM `tabGL Entry`')[0]
assert totals[0]==totals[1], 'Unbalanced native ledger'
for row in frappe.get_all('ISP Outbox',fields=['payload_cipher']): decrypt(row.payload_cipher)
subs=frappe.db.sql('SELECT name,external_key,configuration_revision,desired_sequence,desired_enabled,desired_fingerprint FROM `tabISP Subscription` ORDER BY name',as_dict=True)
print(json.dumps({'counts':counts,'gl_debit':str(totals[0]),'gl_credit':str(totals[1]),'subscriptions':subs,'encryption_key_sha256':hashlib.sha256(frappe.conf.encryption_key.encode()).hexdigest()},sort_keys=True,default=str))
frappe.db.rollback();frappe.destroy()
'''
    gateway = '''const crypto=require('node:crypto');
(async()=>{
 const {PostgresDatabase}=require('/app/postgres-db'), db=new PostgresDatabase();
 try {
  const store=require('/app/tools/subscribers').secretStore('/data');
  const counts={}; for(const table of ['isp_customers','isp_services','isp_invoices','isp_payments','isp_erpnext_requests','isp_erpnext_services','isp_service_policies']){
   if((await db.get('SELECT to_regclass($1) AS name',[table])).name) counts[table]=(await db.get('SELECT count(*) AS n FROM '+table)).n;
  }
  for(const row of await db.all("SELECT password_cipher FROM isp_service_policies WHERE password_cipher IS NOT NULL AND password_cipher<>''")) store.decrypt(row.password_cipher);
  const key=require('node:fs').readFileSync('/data/subscriber-encryption.key');
  const terms=await db.all("SELECT m.service_id,p.billing_owner,m.last_sequence,m.term_enabled,m.valid_until FROM isp_erpnext_services m JOIN isp_service_policies p ON p.service_id=m.service_id WHERE p.billing_owner='erpnext' ORDER BY m.service_id");
  console.log(JSON.stringify({counts,terms,encryption_key_sha256:crypto.createHash('sha256').update(key).digest('hex')}));
 } finally {await db.close();}
})().catch(()=>{console.error('Preview gateway snapshot failed');process.exitCode=1});
'''
    if transient:
        erp_args = ["run", "--rm", "--no-deps", "--entrypoint", "env/bin/python", "backend", "-"]
        gateway_args = ["run", "--rm", "--no-deps", "--entrypoint", "node", "gateway", "-"]
    else:
        erp_args = ["exec", "-T", "backend", "env/bin/python", "-"]
        gateway_args = ["exec", "-T", "gateway", "node", "-"]
    output = {}
    for name, args, code in (("erp", erp_args, erp), ("gateway", gateway_args, gateway)):
        text = command(base, environment, *args, source=code)
        output[name] = json.loads(next(line for line in reversed(text.splitlines()) if line.startswith("{")))
    return output


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b""): result.update(chunk)
    return result.hexdigest()


def volume(project, suffix):
    name = project + "_" + suffix
    info = json.loads(run(["docker", "volume", "inspect", name]))[0]
    labels = info.get("Labels") or {}
    if labels.get("com.docker.compose.project") != project or labels.get("com.docker.compose.volume") != suffix:
        raise RuntimeError("Refusing a volume without matching ownership labels")
    return name


def images(base, environment):
    output = {}
    for service in ("db", "gateway-db", "backend", "gateway"):
        container = command(base, environment, "ps", "--all", "-q", service).strip()
        if not container or "\n" in container: raise RuntimeError("Expected one owned service container")
        output[service] = run(["docker", "inspect", container, "--format", "{{.Image}}"]).strip()
    return output


def transfer(image, name, directory, archive, *, restore=False):
    # These archive paths are fixed allowlisted names, not arbitrary shell input.
    mode = "" if restore else ",readonly"
    script = ("test -z \"$(ls -A /volume)\"; tar --numeric-owner -C /volume -xzf /backup/" + archive
              if restore else "umask 077; tar --numeric-owner -C /volume -czf /backup/" + archive + " .")
    run(["docker", "run", "--rm", "--network", "none", "--user", "0:0", "--cap-drop", "ALL",
         "--cap-add", "CHOWN", "--cap-add", "FOWNER", "--cap-add", "DAC_OVERRIDE", "--entrypoint", "bash",
         "--mount", f"type=volume,source={name},target=/volume{mode}",
         "--mount", f"type=bind,source={directory},target=/backup" + (",readonly" if restore else ""),
         image, "-ec", script])


def main():
    global ERROR_LOG
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("backup", "restore-check"))
    parser.add_argument("--env-file", required=True)
    parser.add_argument("--directory", required=True)
    args = parser.parse_args()
    env_file, directory = Path(args.env_file).resolve(), Path(args.directory).resolve()
    values = dict(line.split("=", 1) for line in env_file.read_text(encoding="utf-8").splitlines() if line and not line.startswith("#"))
    if values.get("COMPOSE_PROJECT_NAME") != PROJECT or values.get("SITE_NAME") != "kingslink.localhost":
        raise SystemExit("Only the isolated named development preview is permitted")
    helpers = runpy.run_path(str(HERE / "create-preview.py"))
    helpers["external_directory"](directory)
    helpers["docker_context"]()
    base, environment = compose(values, env_file)
    image = values.get("KINGS_IMAGE", "kingslink/isp-erpnext:0.2.0")
    if args.action == "backup":
        image_id = run(["docker", "image", "inspect", image, "--format", "{{.Id}}"]).strip()
        if directory.exists() and any(directory.iterdir()): raise SystemExit("Use an empty backup directory")
        directory.mkdir(parents=True, exist_ok=True)
        helpers["restrict"](directory)
        ERROR_LOG = directory / "recovery-errors.log"
        statuses = [json.loads(row) for row in command(base, environment, "ps", "--format", "json").splitlines() if row.startswith("{")]
        running = {row["Service"] for row in statuses if row.get("State") == "running"}
        if not {"backend", "gateway", "db", "gateway-db"}.issubset(running):
            raise RuntimeError("Both isolated applications must be available for a coordinated snapshot")
        metadata = {"format_version": 2, "project": PROJECT, "image": image, "image_id": image_id, "archives": {}, "images": images(base, environment), "private_files": {}, "recovery_tools": {}}
        if metadata["images"]["backend"] != image_id:
            raise RuntimeError("Build tag differs from running backend; reconcile before backup")
        # Mutable build tags may discard their old image manifest after an update.
        # Retain unique local tags AND a self-contained offline image archive.
        recovery_id = uuid4().hex[:12]
        metadata["retained_image_tags"] = {}
        for service, identity in metadata["images"].items():
            tag = "kingslink/erp-recovery:" + recovery_id + "-" + service
            run(["docker", "image", "tag", identity, tag])
            metadata["retained_image_tags"][service] = tag
        image_archive = directory / "images.tar"
        run(["docker", "image", "save", "--output", str(image_archive), *metadata["retained_image_tags"].values()])
        metadata["images_archive"] = {"sha256": digest(image_archive), "bytes": image_archive.stat().st_size}
        try:
            command(base, environment, "stop", "--timeout", "40", *[name for name in WRITERS if name in running])
            metadata["snapshot"] = snapshot(base, environment, transient=True)
            command(base, environment, "stop", "--timeout", "40", "db", "gateway-db")
            for suffix in VOLUMES:
                archive = suffix + ".tar.gz"
                transfer(image_id, volume(PROJECT, suffix), str(directory), archive)
                metadata["archives"][archive] = {"sha256": digest(directory / archive), "bytes": (directory / archive).stat().st_size}
            private = directory / "private"
            private.mkdir(mode=0o700)
            (private / "preview.env").write_text(env_file.read_text(encoding="utf-8"), encoding="utf-8")
            for field, files in (("BRIDGE_TRUST_DIR", ("ca.crt",)), ("BRIDGE_TLS_DIR", ("tls.crt", "tls.key")), ("BRIDGE_CONFIG_DIR", ("config.json",))):
                target = private / field
                target.mkdir(mode=0o700)
                for file in files:
                    source = Path(values[field]) / file
                    (target / file).write_bytes(source.read_bytes())
            for file in PRIVATE_FILES:
                path = private / file
                metadata["private_files"][file] = {"sha256": digest(path), "bytes": path.stat().st_size}
            tools_dir = directory / "recovery-tools" / "deploy" / "erpnext"
            tools_dir.mkdir(parents=True)
            for name in RECOVERY_TOOLS:
                retained_tool = tools_dir / name
                retained_tool.write_bytes((HERE / name).read_bytes())
                metadata["recovery_tools"][name] = {"sha256": digest(retained_tool), "bytes": retained_tool.stat().st_size}
            (directory / "manifest.json").write_text(json.dumps(metadata, indent=2), encoding="utf-8")
            for path in directory.rglob("*"):
                if path.is_file() and os.name != "nt": path.chmod(0o600)
        finally:
            command(base, environment, "up", "-d", *sorted(running))
        print(json.dumps({"backup": "coordinated offline snapshot", "archives": metadata["archives"], "offline_images": metadata["images_archive"], "applications_resumed": True}))
    else:
        ERROR_LOG = directory / "recovery-errors.log"
        metadata = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
        if metadata.get("format_version") != 2 or metadata["project"] != PROJECT:
            raise RuntimeError("Unexpected backup owner")
        if set(metadata.get("recovery_tools", {})) != set(RECOVERY_TOOLS):
            raise RuntimeError("Matching recovery tools are missing")
        for name, info in metadata["recovery_tools"].items():
            if digest(directory / "recovery-tools" / "deploy" / "erpnext" / name) != info["sha256"]:
                raise RuntimeError("Recovery tool checksum mismatch")
        expected = {suffix + ".tar.gz" for suffix in VOLUMES}
        if set(metadata["archives"]) != expected: raise RuntimeError("Unexpected archive set")
        for name, info in metadata["archives"].items():
            if digest(directory / name) != info["sha256"]: raise RuntimeError("Backup checksum mismatch")
        if set(metadata.get("private_files", {})) != set(PRIVATE_FILES):
            raise RuntimeError("Incomplete retained private bundle")
        actual_private = {path.relative_to(directory / "private").as_posix() for path in (directory / "private").rglob("*") if path.is_file()}
        if actual_private != set(PRIVATE_FILES): raise RuntimeError("Unexpected private recovery file set")
        for name, info in metadata["private_files"].items():
            path = directory / "private" / name
            if not path.is_file() or path.is_symlink() or digest(path) != info["sha256"]:
                raise RuntimeError("Private recovery bundle checksum mismatch")
        # The caller's current env only identifies the permitted source preview.
        # Recovery credentials, images and private inputs come from this snapshot.
        restored_env_file = directory / "private" / "preview.env"
        retained = dict(line.split("=", 1) for line in restored_env_file.read_text(encoding="utf-8").splitlines() if line and not line.startswith("#"))
        if retained.get("COMPOSE_PROJECT_NAME") != PROJECT or retained.get("SITE_NAME") != "kingslink.localhost":
            raise RuntimeError("Unexpected retained preview owner")
        image_id = metadata["image_id"]
        image_archive = directory / "images.tar"
        expected_image_archive = metadata.get("images_archive")
        if not expected_image_archive or not image_archive.is_file() or digest(image_archive) != expected_image_archive["sha256"]:
            raise RuntimeError("Exact offline recovery images are missing or altered")
        # Load only this backup's unique tags; current application tags stay intact.
        run(["docker", "image", "load", "--input", str(image_archive)])
        if run(["docker", "image", "inspect", image_id, "--format", "{{.Id}}"]).strip() != image_id:
            raise RuntimeError("Retain the exact backed-up image before restoring")
        project = "kingslink-erpnext-restore-" + uuid4().hex[:8]
        for kind in ("container", "volume", "network"):
            listing = ["docker", "ps", "--all", "--quiet"] if kind == "container" else ["docker", kind, "ls", "--quiet"]
            if run(listing + ["--filter", "label=com.docker.compose.project=" + project]).strip():
                raise RuntimeError("Restore project already exists; refusing reuse")
        restore_values = dict(retained, ERP_PRIVATE_SUBNET="172.31.253.0/24", BRIDGE_TLS_IP="172.31.253.250",
                              KINGS_IMAGE=image_id, GATEWAY_IMAGE=metadata["images"]["gateway"],
                              MARIADB_IMAGE=metadata["images"]["db"], POSTGRES_IMAGE=metadata["images"]["gateway-db"])
        for name in ("BRIDGE_TRUST_DIR", "BRIDGE_TLS_DIR", "BRIDGE_CONFIG_DIR"):
            restore_values[name] = (directory / "private" / name).as_posix()
        # Compose --env-file remains the retained original, while sanitized process
        # overrides supply the new paths/subnet. Original live secrets are unused.
        restore_base, restore_env = compose(restore_values, restored_env_file, project)
        # Restore only into fresh empty volumes. Image mount-point directories can
        # otherwise seed sites or PG18 data before the archives are extracted.
        override = directory / "restore-volumes.yaml"
        override.write_text("""services:
  db:
    volumes:
      - type: volume
        source: db-data
        target: /var/lib/mysql
        volume: {nocopy: true}
  gateway-db:
    volumes:
      - type: volume
        source: gateway-db
        target: /var/lib/postgresql
        volume: {nocopy: true}
  backend:
    volumes:
      - type: volume
        source: sites
        target: /home/frappe/frappe-bench/sites
        volume: {nocopy: true}
  gateway:
    volumes:
      - type: volume
        source: gateway-data
        target: /data
        volume: {nocopy: true}
""", encoding="utf-8")
        restore_base += ["-f", str(override)]
        try:
            command(restore_base, restore_env, "create", "db", "gateway-db", "backend", "gateway", "redis-cache", "redis-queue")
            if images(restore_base, restore_env) != metadata["images"]:
                raise RuntimeError("Restore requires the exact app and database images")
            for suffix in VOLUMES:
                transfer(image_id, volume(project, suffix), str(directory), suffix + ".tar.gz", restore=True)
            # The clone's unarchived logs volume starts empty/root-owned. Use
            # only the retained bundle's initializer to materialize secrets and
            # assign mount roots; never run configurator on restored settings.
            command(restore_base, restore_env, "run", "--rm", "--no-deps", "secrets-init")
            command(restore_base, restore_env, "up", "-d", "--wait", "db", "gateway-db", "redis-cache", "redis-queue")
            restored = snapshot(restore_base, restore_env, transient=True)
            if restored != metadata["snapshot"]: raise RuntimeError("Restored native records/ledger/sequences/keys differ")
            # No application server, worker, TLS listener or writer is started.
            result = {"restore_project": project, "record_ledger_sequence_key_match": True,
                      "application_workers_started": False, "snapshot": restored}
            (directory / "restore-result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
            print(json.dumps({key: value for key, value in result.items() if key != "snapshot"}))
        finally:
            # Remove only this freshly created clone's containers/network. Keep
            # its labelled data volumes/evidence. The subnet is then reusable.
            command(restore_base, restore_env, "down", "--timeout", "40")


if __name__ == "__main__":
    main()
