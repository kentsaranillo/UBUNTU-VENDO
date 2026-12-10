#!/usr/bin/env python3
"""Private, signed MongoDB tools fallback for stock loader exit 127 only.

Does not install Debian packages, alter APT sources, contact a database or change
services/firewalls. The Jammy binary is pinned and must run on this CPU before
the private directory is published. Official compatibility documentation:
https://www.mongodb.com/docs/database-tools/
"""
import argparse
import gzip
import hashlib
import io
import json
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

VERSION = '100.20.1'
PACKAGE = 'mongodb-database-tools'
ARCH = 'amd64'
PACKAGE_SHA256 = '978ad86b4288b9d73e28683b9acf52b422332b24b3f3e8c42e3f648d1ebf2c95'
PACKAGE_SIZE = 69151152
BASE = Path('/opt/vendo-acs-tools')
TOOLS = ('mongodump', 'mongorestore')
REPO = 'https://repo.mongodb.org/apt/ubuntu/'
INDEX = 'multiverse/binary-amd64/Packages.gz'
KEY9 = Path('/usr/share/keyrings/vendo-acs-mongodb-9.gpg')
FINGERPRINT9 = 'B3B42B6C39E5CDDEC0A27E3CF366D55B602E502D'
FINGERPRINT8 = '4B0752C1BCA238C0B4EE14DC41DE058A4E7DCA05'


class ToolsError(RuntimeError):
    pass


class RepositoryUnavailable(ToolsError):
    """Only absence of the primary repository permits trying the older repo."""


def sha256(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def run(command, timeout=30):
    """Never relay tool output; callers do not pass database credentials."""
    try:
        result = subprocess.run(command, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, timeout=timeout,
                                check=False, env={**os.environ, 'LC_ALL': 'C'})
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ToolsError('Required tool could not execute: ' + Path(command[0]).name) from error
    if result.returncode:
        raise ToolsError('Tool failed: ' + Path(command[0]).name +
                         ' (exit ' + str(result.returncode) + ')')
    if len(result.stdout) > 1024 * 1024:
        raise ToolsError('Unexpectedly large command output')
    return result.stdout.decode('utf-8', errors='strict')


class HTTPSOnlyRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old, new = urllib.parse.urlsplit(req.full_url), urllib.parse.urlsplit(newurl)
        if (new.scheme != 'https' or new.hostname != old.hostname or
                new.username or new.password or new.port not in (None, 443)):
            raise ToolsError('Repository redirected outside its verified HTTPS origin')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def download(url, target, limit, expected_size=None, expected_sha=None):
    u = urllib.parse.urlsplit(url)
    if (u.scheme != 'https' or u.hostname not in ('repo.mongodb.org', 'pgp.mongodb.com')
            or u.username or u.password or u.port not in (None, 443) or u.fragment):
        raise ToolsError('Unapproved download origin')
    opener = urllib.request.build_opener(HTTPSOnlyRedirect())
    start, size, digest = time.monotonic(), 0, hashlib.sha256()
    try:
        with opener.open(urllib.request.Request(url, headers={
                'User-Agent': 'Vendo-ACS-tools-verifier/1',
                'Accept-Encoding': 'identity'}), timeout=20) as response:
            declared = response.headers.get('Content-Length')
            if declared and (not declared.isdigit() or int(declared) > limit or
                             expected_size is not None and int(declared) != expected_size):
                raise ToolsError('Repository content length does not match the bound')
            with Path(target).open('xb') as stream:
                while True:
                    chunk = response.read(64 * 1024)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > limit or time.monotonic() - start > 180:
                        raise ToolsError('Repository download exceeded its size or time bound')
                    digest.update(chunk)
                    stream.write(chunk)
    except urllib.error.HTTPError as error:
        if error.code in (404, 410):
            raise RepositoryUnavailable('Official repository object is unavailable') from error
        raise ToolsError('Official HTTPS download failed') from error
    except (urllib.error.URLError, TimeoutError) as error:
        raise ToolsError('Official HTTPS download failed') from error
    if expected_size is not None and size != expected_size:
        raise ToolsError('Downloaded size does not match signed metadata')
    if expected_sha is not None and digest.hexdigest() != expected_sha:
        raise ToolsError('Downloaded SHA256 does not match signed metadata')
    return digest.hexdigest(), size


def fields(text):
    """Strict Debian control stanza parser, retaining folded description lines."""
    result, current = {}, None
    for line in text.splitlines():
        if not line:
            continue
        if line[0].isspace():
            if current is None:
                raise ToolsError('Malformed repository metadata')
            result[current] += '\n' + line[1:]
            continue
        if ':' not in line:
            raise ToolsError('Malformed repository metadata')
        key, value = line.split(':', 1)
        if key in result or not re.fullmatch(r'[A-Za-z0-9-]+', key):
            raise ToolsError('Duplicate or invalid repository field')
        result[key], current = value.strip(), key
    return result


def release_index(release):
    stanza = fields(release)
    matches = []
    for line in stanza.get('SHA256', '').splitlines():
        parts = line.split()
        if len(parts) == 3 and parts[2] == INDEX:
            if not re.fullmatch(r'[a-f0-9]{64}', parts[0]) or not parts[1].isdigit():
                raise ToolsError('Invalid SHA256 index entry')
            matches.append((parts[0], int(parts[1])))
    if len(matches) != 1 or not 0 < matches[0][1] <= 4 * 1024 * 1024:
        raise ToolsError('Signed Release has no unique bounded amd64 package index')
    return matches[0]


def package_record(index, series):
    matches = []
    for block in re.split(r'\n\s*\n', index.strip()):
        row = fields(block)
        if row.get('Package') == PACKAGE and row.get('Version') == VERSION and row.get('Architecture') == ARCH:
            matches.append(row)
    expected_path = ('dists/jammy/mongodb-org/' + series +
                     '/multiverse/binary-amd64/mongodb-database-tools_' + VERSION + '_amd64.deb')
    if not matches:
        raise RepositoryUnavailable('Pinned tools version is absent from this signed index')
    if len(matches) != 1:
        raise ToolsError('Signed index has no unique pinned database-tools version')
    row = matches[0]
    if (row.get('Filename') != expected_path or row.get('SHA256') != PACKAGE_SHA256 or
            row.get('Size') != str(PACKAGE_SIZE) or
            any(part == '..' for part in PurePosixPath(row.get('Filename', '')).parts)):
        raise ToolsError('Pinned database-tools package metadata differs from reviewed values')
    return {'package': PACKAGE, 'version': VERSION, 'architecture': ARCH,
            'filename': expected_path, 'sha256': PACKAGE_SHA256, 'size': PACKAGE_SIZE}


def check_keyring(path, fingerprint, home):
    path = Path(path)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise ToolsError('Signing keyring is not a root-owned protected regular file')
    output = run(['gpg', '--batch', '--no-options', '--homedir', str(home),
                  '--with-colons', '--show-keys', str(path)])
    primary, need_fpr = [], False
    for line in output.splitlines():
        row = line.split(':')
        if row[0] == 'pub':
            need_fpr = True
        elif row[0] == 'fpr' and need_fpr:
            primary.append(row[9])
            need_fpr = False
    if primary != [fingerprint]:
        raise ToolsError('Signing key fingerprint does not match the pinned MongoDB key')


def repository_package(directory, series='9.0'):
    directory = Path(directory)
    home = directory / 'gnupg'
    home.mkdir(mode=0o700)
    if series == '9.0':
        keyring, fingerprint = KEY9, FINGERPRINT9
    elif series == '8.0':
        # Isolated temporary key only; never adds a trusted APT key/source.
        asc, keyring = directory / 'server-8.asc', directory / 'server-8.gpg'
        download('https://pgp.mongodb.com/server-8.0.asc', asc, 100000)
        run(['gpg', '--batch', '--no-options', '--homedir', str(home),
             '--dearmor', '--output', str(keyring), str(asc)])
        fingerprint = FINGERPRINT8
    else:
        raise ToolsError('Unsupported repository series')
    check_keyring(keyring, fingerprint, home)
    base = REPO + 'dists/jammy/mongodb-org/' + series + '/'
    release, signature, packages = directory / 'Release', directory / 'Release.gpg', directory / 'Packages.gz'
    download(base + 'Release', release, 128 * 1024)
    download(base + 'Release.gpg', signature, 128 * 1024)
    status = run(['gpgv', '--homedir', str(home), '--status-fd', '1',
                  '--keyring', str(keyring), str(signature), str(release)])
    if '[GNUPG:] VALIDSIG ' not in status or any(word in status for word in (
            'BADSIG', 'ERRSIG', 'EXPSIG', 'EXPKEYSIG', 'REVKEYSIG')):
        raise ToolsError('Repository Release signature is not valid')
    index_sha, index_size = release_index(release.read_text(encoding='utf-8'))
    download(base + INDEX, packages, 4 * 1024 * 1024, index_size, index_sha)
    with gzip.GzipFile(fileobj=io.BytesIO(packages.read_bytes())) as stream:
        decoded = stream.read(32 * 1024 * 1024 + 1)
    if len(decoded) > 32 * 1024 * 1024:
        raise ToolsError('Expanded package index is too large')
    record = package_record(decoded.decode('utf-8'), series)
    deb = directory / 'database-tools.deb'
    download(REPO + record['filename'], deb, 96 * 1024 * 1024, record['size'], record['sha256'])
    for field, expected in (('Package', PACKAGE), ('Version', VERSION), ('Architecture', ARCH)):
        if run(['dpkg-deb', '--field', str(deb), field]).strip() != expected:
            raise ToolsError('Downloaded Debian control fields do not match the pin')
    return deb, {**record, 'series': series, 'release_sha256': sha256(release),
                 'packages_sha256': index_sha, 'key_fingerprint': fingerprint,
                 'origin': REPO}


def protected(path, mode=None):
    path = Path(path)
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or info.st_gid != 0 or info.st_mode & 0o022:
        raise ToolsError('Private tools path must be root-owned and protected')
    if mode is not None and stat.S_IMODE(info.st_mode) != mode:
        raise ToolsError('Unexpected private tools permissions')
    return info


def version_check(path):
    output = run([str(path), '--version'], timeout=15)
    if not re.search(r'\b' + re.escape(VERSION) + r'\b', output):
        raise ToolsError('Private database tool version does not match the pin')


def verify_installed(base=BASE):
    base = Path(base)
    if not stat.S_ISDIR(protected(base, 0o755).st_mode):
        raise ToolsError('Private tool location is not a directory')
    if set(p.name for p in base.iterdir()) != {'manifest.json', *TOOLS}:
        raise ToolsError('Private tool location contains unexpected files')
    protected(base / 'manifest.json', 0o644)
    manifest = json.loads((base / 'manifest.json').read_text(encoding='utf-8'))
    if (manifest.get('schema') != 1 or manifest.get('version') != VERSION or
            manifest.get('package_sha256') != PACKAGE_SHA256 or
            manifest.get('package_size') != PACKAGE_SIZE):
        raise ToolsError('Private tools manifest does not match the pin')
    for name in TOOLS:
        file = base / name
        info = protected(file, 0o755)
        entry = manifest.get('binaries', {}).get(name, {})
        if not stat.S_ISREG(info.st_mode) or info.st_size != entry.get('size') or sha256(file) != entry.get('sha256'):
            raise ToolsError('Private database tool checksum does not match its manifest')
    # Verify hashes/ownership before executing anything from this directory.
    for name in TOOLS:
        version_check(base / name)
    return {name: str(base / name) for name in TOOLS}


def stock_status():
    statuses = {}
    for name in TOOLS:
        path = Path('/usr/bin') / name
        if not path.is_file():
            raise ToolsError('Install the stock MongoDB database-tools package first')
        try:
            result = subprocess.run([str(path), '--version'], stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, timeout=15, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise ToolsError('Stock tool failed outside the supported loader-127 case') from error
        statuses[name] = result.returncode
    return statuses


def ensure_compatible_tools():
    if sys.platform != 'linux' or platform.machine().lower() not in ('x86_64', 'amd64'):
        raise ToolsError('This optional compatibility bundle supports Linux amd64 only')
    if os.geteuid() != 0:
        raise ToolsError('Run this optional installer as root')
    statuses = stock_status()
    if all(code == 0 for code in statuses.values()):
        return {'installed': False, 'reason': 'stock_tools_available',
                'tools': {name: '/usr/bin/' + name for name in TOOLS}}
    if 127 not in statuses.values() or any(code not in (0, 127) for code in statuses.values()):
        raise ToolsError('Compatibility fallback is restricted to stock tool loader exit 127')
    import fcntl
    descriptor = os.open('/run/lock/vendo-acs-tools.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(descriptor, 'a') as lock:
            lock_info = os.fstat(lock.fileno())
            if (not stat.S_ISREG(lock_info.st_mode) or lock_info.st_uid != 0 or
                    lock_info.st_gid != 0 or lock_info.st_mode & 0o022):
                raise ToolsError('Compatibility installer lock is not protected')
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
            protected(Path('/opt'))
            if BASE.exists() or BASE.is_symlink():
                return {'installed': True, 'reused': True, 'tools': verify_installed()}
            with tempfile.TemporaryDirectory(prefix='vendo-acs-tools-') as work:
                root = Path(work)
                first = root / 'jammy9'
                first.mkdir(mode=0o700)
                try:
                    deb, provenance = repository_package(first, '9.0')
                except RepositoryUnavailable:
                    alternate = root / 'jammy8'
                    alternate.mkdir(mode=0o700)
                    deb, provenance = repository_package(alternate, '8.0')
                extracted = root / 'extracted'
                extracted.mkdir(mode=0o700)
                run(['dpkg-deb', '--extract', str(deb), str(extracted)], timeout=120)
                stage = Path(tempfile.mkdtemp(prefix='.vendo-acs-tools-', dir='/opt'))
                try:
                    binaries = {}
                    for name in TOOLS:
                        source = extracted / 'usr/bin' / name
                        if not source.is_file() or source.is_symlink() or not source.resolve().is_relative_to(extracted.resolve()):
                            raise ToolsError('Expected database tool is not a regular package file')
                        target = stage / name
                        shutil.copyfile(source, target, follow_symlinks=False)
                        os.chown(target, 0, 0)
                        target.chmod(0o755)
                        binaries[name] = {'sha256': sha256(target), 'size': target.stat().st_size}
                        version_check(target)
                    manifest = {'schema': 1, 'version': VERSION, 'package_sha256': PACKAGE_SHA256,
                                'package_size': PACKAGE_SIZE, 'provenance': provenance, 'binaries': binaries,
                                'installed_at': datetime.now(timezone.utc).isoformat()}
                    marker = stage / 'manifest.json'
                    marker.write_text(json.dumps(manifest, sort_keys=True, indent=2) + '\n', encoding='utf-8')
                    os.chown(marker, 0, 0)
                    marker.chmod(0o644)
                    os.chown(stage, 0, 0)
                    stage.chmod(0o755)
                    verify_installed(stage)
                    if BASE.exists() or BASE.is_symlink():
                        raise ToolsError('Private tools location appeared during installation')
                    os.rename(stage, BASE)
                    stage = None
                    return {'installed': True, 'reused': False, 'tools': verify_installed()}
                finally:
                    if stage is not None:
                        shutil.rmtree(stage)
    except FileNotFoundError as error:
        raise ToolsError('Required signing keyring or package utility is unavailable') from error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='verify the existing private bundle; install nothing')
    args = parser.parse_args()
    try:
        os.umask(0o077)
        result = {'verified': True, 'tools': verify_installed()} if args.check else ensure_compatible_tools()
        print(json.dumps(result, sort_keys=True))
    except (ToolsError, OSError, ValueError, UnicodeError) as error:
        # No provider response, DB URI, captured binary output or credential is printed.
        print('ACS tools compatibility setup failed: ' + str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
