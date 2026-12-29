'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const DATABASE = 'postgresql://root@localhost/kingsos_rehearsal?host=/run/postgresql';
function guard(spec) {
  assert.equal(process.getuid(), 0, 'Private worker requires root');
  assert.equal(spec.read_only_paths_verified, true, 'Read-only installed source/backups guard was not verified');
  for (const kind of ['net', 'mnt', 'pid', 'ipc']) {
    assert(spec.host_namespaces[kind], 'Missing original namespace');
    assert.notEqual(fs.readlinkSync('/proc/self/ns/' + kind), spec.host_namespaces[kind], 'Missing private ' + kind);
  }
  for (const target of ['/etc/debian-vendoos/vendo.env', '/run/systemd/private', '/run/dbus/system_bus_socket']) {
    assert(!fs.existsSync(target), 'Host control or credential path is visible');
  }
  for (const key of Object.keys(process.env)) {
    if (/^(?:DATABASE_URL|TEST_DATABASE_URL|PRODUCTION_DATABASE_URL|PGHOST|PGPORT|PGUSER|PGPASSWORD|PGSERVICE|PGSERVICEFILE)$/.test(key)) {
      assert(['DATABASE_URL', 'TEST_DATABASE_URL'].includes(key) && process.env[key] === DATABASE, 'Inherited database configuration refused');
    }
  }
}
module.exports = { guard, DATABASE };
