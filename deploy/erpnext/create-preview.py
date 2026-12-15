"""Generate private, local-only preview credentials; never overwrite an installation.

Requires cryptography. The resulting directory stays outside the checkout.
"""
import argparse
import ipaddress
import json
import os
from pathlib import Path
import secrets
import subprocess
from uuid import uuid4
from datetime import datetime, timedelta, timezone

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID, ExtendedKeyUsageOID


def restrict(directory):
    if os.name == "nt":
        sid = json.loads(subprocess.check_output([
            "powershell", "-NoProfile", "-Command",
            "([Security.Principal.WindowsIdentity]::GetCurrent()).User.Value | ConvertTo-Json"
        ], text=True))
        subprocess.run(["icacls", str(directory), "/grant:r", f"*{sid}:(OI)(CI)F", "/inheritance:r"],
                       check=True, stdout=subprocess.DEVNULL)
    else:
        directory.chmod(0o700)


def external_directory(directory):
    checkout = Path(__file__).resolve().parents[2]
    if directory == checkout or directory.is_relative_to(checkout):
        raise SystemExit("Private preview files must stay outside the checkout")
    ancestor = directory
    while not ancestor.exists() and ancestor != ancestor.parent:
        ancestor = ancestor.parent
    probe = subprocess.run(["git", "-C", str(ancestor), "rev-parse", "--show-toplevel"], capture_output=True, text=True)
    if probe.returncode == 0:
        raise SystemExit("Private preview files must stay outside all Git checkouts")


def docker_context():
    if os.name != "nt":
        os.environ["DOCKER_CONTEXT"] = "rootless"
        result = subprocess.run(["docker", "info", "--format", "{{json .SecurityOptions}}"], capture_output=True, text=True)
        if result.returncode or "name=rootless" not in result.stdout:
            raise SystemExit("A verified rootless Docker context is required on Linux")


def runtime_environment(values):
    if any(key.startswith("DOCKER_") for key in values):
        raise SystemExit("Private application env must not override the Docker daemon")
    environment = dict(os.environ, **values)
    if os.name != "nt": environment["DOCKER_CONTEXT"] = "rootless"
    return environment


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--directory", required=True)
    parser.add_argument("--bridge-ip", default="172.31.252.250")
    parser.add_argument("--renew-certificate", action="store_true")
    args = parser.parse_args()
    directory = Path(args.directory).resolve()
    external_directory(directory)
    env_file = directory / "preview.env"
    if env_file.exists() and not args.renew_certificate:
        raise SystemExit("Existing preview credentials preserved; use that private env file.")
    values = None
    if args.renew_certificate:
        if not env_file.is_file(): raise SystemExit("Existing preview env required for renewal")
        values = dict(line.split("=", 1) for line in env_file.read_text(encoding="utf-8").splitlines() if line and not line.startswith("#"))
        if values.get("COMPOSE_PROJECT_NAME") != "kingslink-erpnext-dev" or values.get("SITE_NAME") != "kingslink.localhost":
            raise SystemExit("Only the isolated preview certificate can be renewed here")
    elif directory.exists() and any(directory.iterdir()):
        raise SystemExit("Use an empty private directory for a new preview")
    ipaddress.ip_address(args.bridge_ip)
    directory.mkdir(parents=True, exist_ok=True)
    restrict(directory)
    bundle = directory / "certificates" / uuid4().hex
    for child in ("trust", "tls"):
        (bundle / child).mkdir(parents=True, exist_ok=False)
    now = datetime.now(timezone.utc)
    ca_key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Kingslink isolated preview CA")])
    ca = (x509.CertificateBuilder().subject_name(ca_name).issuer_name(ca_name)
          .public_key(ca_key.public_key()).serial_number(x509.random_serial_number())
          .not_valid_before(now - timedelta(minutes=5)).not_valid_after(now + timedelta(days=365))
          .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
          .add_extension(x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key()), critical=False)
          .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False)
          .add_extension(x509.KeyUsage(digital_signature=True, content_commitment=False, key_encipherment=False,
                         data_encipherment=False, key_agreement=False, key_cert_sign=True, crl_sign=True,
                         encipher_only=False, decipher_only=False), critical=True)
          .sign(ca_key, hashes.SHA256()))
    key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
    cert = (x509.CertificateBuilder().subject_name(x509.Name([
                x509.NameAttribute(NameOID.COMMON_NAME, "Kingslink preview bridge")]))
            .issuer_name(ca_name).public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(minutes=5)).not_valid_after(now + timedelta(days=90))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address(args.bridge_ip))]), critical=False)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
            .add_extension(x509.KeyUsage(digital_signature=True, content_commitment=False, key_encipherment=True,
                           data_encipherment=False, key_agreement=False, key_cert_sign=False, crl_sign=False,
                           encipher_only=False, decipher_only=False), critical=True)
            .sign(ca_key, hashes.SHA256()))
    (bundle / "trust/ca.crt").write_bytes(ca.public_bytes(serialization.Encoding.PEM))
    (bundle / "tls/tls.crt").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (bundle / "tls/tls.key").write_bytes(key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    # No CA private key is retained: this preview cannot sign any other certificate.
    if args.renew_certificate:
        values["BRIDGE_TLS_IP"] = args.bridge_ip
    else:
        (directory / "bridge").mkdir(exist_ok=False)
        (directory / "bridge/config.json").write_text(json.dumps({"enabled": False, "keys": []}), encoding="utf-8")
        values = {
        "COMPOSE_PROJECT_NAME": "kingslink-erpnext-dev", "BIND_IP": "127.0.0.1",
        "ERP_HTTP_PORT": "8088", "GATEWAY_HTTP_PORT": "3088", "SITE_NAME": "kingslink.localhost",
        "DB_PASSWORD": secrets.token_hex(24), "ERP_ADMIN_PASSWORD": secrets.token_urlsafe(30),
        "GATEWAY_DB_PASSWORD": secrets.token_hex(24), "GATEWAY_ADMIN_PASSWORD": secrets.token_urlsafe(30),
        "GATEWAY_PROVISION_KEY": secrets.token_hex(32), "BRIDGE_SECRET": secrets.token_hex(32),
        "BRIDGE_CONFIG_DIR": (directory / "bridge").as_posix(),
        "BRIDGE_TLS_IP": args.bridge_ip,
        }
    # Publish the complete immutable certificate bundle with one atomic env swap.
    # Existing containers keep their old mounts until explicitly recreated.
    values["BRIDGE_TRUST_DIR"] = (bundle / "trust").as_posix()
    values["BRIDGE_TLS_DIR"] = (bundle / "tls").as_posix()
    next_env = directory / "preview.env.next"
    next_env.write_text("".join(f"{key}={value}\n" for key, value in values.items()), encoding="utf-8")
    next_env.replace(env_file)
    for path in directory.rglob("*"):
        if path.is_file() and os.name != "nt": path.chmod(0o600)
    print("Private preview credentials and certificate created. No values printed.")


if __name__ == "__main__":
    main()
