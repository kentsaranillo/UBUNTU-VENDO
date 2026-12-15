"""Materialize private bind files into application-owned, isolated Docker volumes.

Container root in a rootless daemon maps to the invoking host user. Application
UID 1000 maps to a subordinate UID and cannot directly read host-private binds.
This one-shot helper avoids weakening host permissions or exposing keys in env.
"""
import os
from pathlib import Path
from uuid import uuid4

if not Path("/.dockerenv").exists() or os.geteuid() != 0:
    raise SystemExit("Run only in the dedicated secrets-init container")

os.umask(0o077)
entries = (
    ("/input/trust/ca.crt", "/output/trust/ca.crt", 0o644),
    ("/input/tls/tls.crt", "/output/tls/tls.crt", 0o644),
    ("/input/tls/tls.key", "/output/tls/tls.key", 0o600),
    ("/input/bridge/config.json", "/output/bridge/config.json", 0o600),
)
payloads = []
for source, target, mode in entries:
    original, destination = Path(source), Path(target)
    if original.is_symlink() or not original.is_file() or original.stat().st_size > 131072:
        raise SystemExit("Expected a bounded private input file")
    payloads.append((destination, mode, original.read_bytes()))

# Empty nocopy volumes start as container root on a fresh Linux daemon. Only
# change these dedicated mount roots, never recursively alter existing records.
application_directories = [Path('/output/sites'), Path('/output/logs')]
for directory in application_directories:
    if directory.is_symlink() or not directory.is_dir():
        raise SystemExit('Expected the dedicated application volume mounts')

directories = {destination.parent for destination, _, _ in payloads}
for directory in directories:
    directory.mkdir(parents=True, exist_ok=True)
    os.chown(directory, 0, 0)
    directory.chmod(0o700)
for destination, mode, content in payloads:
    staging = destination.with_suffix(destination.suffix + "." + uuid4().hex)
    staging.write_bytes(content)
    staging.chmod(mode)
    os.chown(staging, 1000, 1000)
    staging.replace(destination)
for directory in directories:
    os.chown(directory, 1000, 1000)
for directory in application_directories:
    os.chown(directory, 1000, 1000)
print("Private development secrets materialized; values omitted.")
