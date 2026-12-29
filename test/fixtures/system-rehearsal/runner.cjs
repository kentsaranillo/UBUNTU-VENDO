'use strict';
const fs = require('node:fs');
const cp = require('node:child_process');
const path = require('node:path');
const assert = require('node:assert/strict');
const spec = JSON.parse(fs.readFileSync(process.env.KINGSOS_REHEARSAL_SPEC, 'utf8'));
const { guard } = require('./guard.cjs');
guard(spec);
assert.equal(process.pid, 1, 'Runner must own the disposable PID namespace');
const data = '/tmp/kingsos-rehearsal-pg';
const uid = spec.pg_uid, gid = spec.pg_gid;
fs.mkdirSync(data, { mode: 0o700 });
fs.chownSync(data, uid, gid);
fs.chownSync('/run/postgresql', uid, gid);
const pg = (command, args) => cp.execFileSync(path.join(spec.pg_bin, command), args,
  { uid, gid, cwd: '/tmp', encoding: 'utf8', timeout: 60000, maxBuffer: 256 * 1024 });
let started = false, child;
async function main() {
  try {
    pg('initdb', ['-D', data, '--no-locale', '--encoding=UTF8', '--auth-local=trust', '--auth-host=reject']);
    fs.appendFileSync(data + '/postgresql.conf', "\nlisten_addresses=''\nunix_socket_directories='/run/postgresql'\nmax_locks_per_transaction=512\nshared_buffers=32MB\nmax_connections=40\nfsync=off\nmax_wal_size=64MB\nmin_wal_size=32MB\n");
    pg('pg_ctl', ['-D', data, '-l', '/tmp/private-postgres.log', '-w', 'start']);
    started = true;
    pg('createuser', ['-h', '/run/postgresql', '--superuser', 'root']);
    pg('createdb', ['-h', '/run/postgresql', '-O', 'root', 'kingsos_rehearsal']);
    let retained = 0;
    const log = fs.openSync(spec.job + '/flow.log', 'wx', 0o600);
    child = cp.spawn(process.execPath, [path.join(__dirname, 'flow.cjs')], { env: process.env, cwd: spec.app, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
      const keep = chunk.subarray(0, Math.max(0, 256 * 1024 - retained));
      if (keep.length) { fs.writeSync(log, keep); retained += keep.length; }
    });
    const code = await new Promise(resolve => { child.once('error', () => resolve(1)); child.once('exit', resolve); });
    fs.closeSync(log);
    assert.equal(code, 0, 'Private flow failed; inspect flow.log');
    const result = JSON.parse(fs.readFileSync(spec.job + '/checks.json'));
    assert.equal(result.passed, true);
    console.log(JSON.stringify({ passed: true, private_postgres_major: Number(path.basename(path.dirname(spec.pg_bin))) }));
  } finally {
    if (child && child.exitCode === null) child.kill('SIGTERM');
    if (started) {
      try { pg('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop']); } catch (error) { console.error('Private PostgreSQL cleanup:', error.message); }
    }
  }
}
process.on('SIGTERM', () => { if (child) child.kill('SIGTERM'); });
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
