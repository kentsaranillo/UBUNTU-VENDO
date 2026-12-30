'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Client } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const connectionString = process.env.TEST_DATABASE_URL;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function dedicatedDatabase(value) {
  let url;
  try { url = new URL(value); }
  catch { assert.fail('TEST_DATABASE_URL must be a valid dedicated local PostgreSQL test URL.'); }
  const host = url.searchParams.get('host') || url.hostname;
  assert(['postgres:', 'postgresql:'].includes(url.protocol), 'Use the dedicated PostgreSQL test database.');
  assert(/^\/(?:(?:kingsos|vendoos|vendo)_(?:test|tests|ci)|vendo_erp_ci)$/.test(url.pathname), 'TEST_DATABASE_URL must name a dedicated test database.');
  assert(['', 'localhost', '127.0.0.1', '::1', '[::1]', '/run/postgresql-qa', '/run/postgresql', '/var/run/postgresql'].includes(host), 'TEST_DATABASE_URL must use an isolated local PostgreSQL endpoint.');
  return value;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

test('controller restart preserves existing identity gaps, paused time and a custom zone; context repairs only the visiting device', {
  skip: !connectionString && 'Set TEST_DATABASE_URL to a dedicated local PostgreSQL test database.',
  timeout: 45000
}, async t => {
  const database = dedicatedDatabase(connectionString);
  const schema = 'test_startup_preserve_' + crypto.randomBytes(8).toString('hex');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kingsos-startup-preserve-'));
  const pause = path.join(directory, 'postgres-cutover.pause');
  const port = await freePort();
  let customerPort = await freePort();
  while (customerPort === port) customerPort = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const mac = '02:77:50:00:00:01';
  const ip = '10.88.0.55';
  const db = new Client({ connectionString: database, options: '-c search_path=' + schema + ',pg_catalog',
    connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  let running, connected = false;
  const env = { ...process.env, DATABASE_URL: database, TEST_DATABASE_URL: database, PG_SCHEMA: schema,
    HOST: '127.0.0.1', PORT: String(port), CUSTOMER_PORTAL_PORT: String(customerPort),
    DATA_DIR: directory, BACKUP_DIR: path.join(directory, 'backups'),
    ADMIN_USERNAME: 'startup-test-admin', ADMIN_PASSWORD: 'Startup-preservation-admin-2026!',
    PROVISION_KEY: 'startup-preservation-provision-2026', ALLOW_TEST_MAC: '1',
    DISABLE_SYSTEM_POWER: '1', NETWORK_SAFE_APPLY: '0', COIN_TRACE_GATEWAY_OBSERVER: '0',
    NETWORK_TELEMETRY_FILE: path.join(directory, 'absent-network.json'), ACCESS_OBSERVATION_FILE: '-',
    PORTAL_URL: base + '/', HOTSPOT_MODE: 'lan', HOTSPOT_ADDRESS: '10.88.0.1',
    HOTSPOT_SUBNET: '10.88.0.0/24', HOTSPOT_NETMASK: '255.255.255.0',
    DHCP_START: '10.88.0.20', DHCP_END: '10.88.0.250' };

  async function start() {
    let output = '', exited = false;
    const child = spawn(process.env.NODE_BINARY || process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe']
    });
    const done = new Promise(resolve => {
      child.once('error', () => { exited = true; resolve({ code: null, signal: 'spawn-error' }); });
      child.once('exit', (code, signal) => { exited = true; resolve({ code, signal }); });
    });
    const collect = chunk => { if (output.length < 32768) output += chunk.toString().slice(0, 32768 - output.length); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    running = { child, done };
    for (let attempt = 0; attempt < 150; attempt++) {
      if (exited) break;
      try {
        const response = await fetch(base + '/health', { signal: AbortSignal.timeout(500) });
        await response.arrayBuffer();
        if (response.ok) return;
      } catch {}
      await wait(50);
    }
    assert.fail('Isolated controller did not become healthy: ' + output.slice(-8000));
  }

  async function stop(required = true) {
    if (!running) return;
    const { child, done } = running;
    running = null;
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    let timeout;
    try {
      const result = await Promise.race([done, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(Error('Isolated controller shutdown timed out.')), 8000);
      })]);
      if (required) assert.equal(result.code, 0, 'Controller must shut down gracefully.');
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await done; }
    }
  }

  async function context(key) {
    const response = await fetch(base + '/api/public/context', { headers: {
      'x-test-client-mac': mac, 'x-test-client-ip': ip, ...(key ? { 'x-vendo-device-key': key } : {})
    }, signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, 'The real device context must be available outside maintenance.');
    return response.json();
  }

  async function snapshot(identity, entitlement, zone) {
    return {
      access: (await db.query('SELECT * FROM access_entitlements WHERE id=$1', [entitlement])).rows,
      identity: (await db.query('SELECT * FROM device_identities WHERE id=$1', [identity])).rows,
      history: (await db.query('SELECT * FROM device_mac_history WHERE identity_id=$1 ORDER BY id', [identity])).rows,
      zone: (await db.query('SELECT * FROM zones WHERE id=$1', [zone])).rows,
      theme: (await db.query("SELECT * FROM settings WHERE key='portal_theme'")).rows
    };
  }

  try {
    await db.connect();
    connected = true;
    t.diagnostic('PostgreSQL ' + (await db.query('SHOW server_version')).rows[0].server_version + '; dedicated local test database and random schema.');
    await start();
    const first = await context();
    assert(first.device_key && first.identity_id && first.zone.id, 'First boot must create a real device identity.');
    assert(Number.isFinite(Date.parse(first.zone.updated_at)), 'New default zones must receive their timestamp when created.');
    assert.equal((await db.query('SELECT count(*)::integer n FROM device_mac_history WHERE identity_id=$1', [first.identity_id])).rows[0].n, 1);
    await stop();

    // This models a preexisting row imported/created after context. Only this
    // private fixture is changed; the next boot must not silently migrate it.
    const entitlement = (await db.query(`INSERT INTO access_entitlements
      (zone_id,client_mac,status,expires_at,remaining_seconds,rate_limit,identity_id,ip_address,updated_at)
      VALUES($1,$2,'paused',NULL,12345,'7M/3M',NULL,$3,'2026-01-01T00:00:00.000Z') RETURNING id`,
    [first.zone.id, mac, ip])).rows[0].id;
    await db.query('DELETE FROM device_mac_history WHERE identity_id=$1', [first.identity_id]);
    await db.query('UPDATE zones SET name=$2,updated_at=$3 WHERE id=$1',
      [first.zone.id, 'Custom restart preservation hotspot', '']);
    await db.query("UPDATE settings SET value='command-legacy',updated_at='2026-01-01T00:00:00.000Z' WHERE key='portal_theme'");
    const before = await snapshot(first.identity_id, entitlement, first.zone.id);
    assert.equal(before.access[0].identity_id, null);
    assert.equal(before.history.length, 0);
    assert.equal(before.zone[0].updated_at, '');
    assert.equal(before.theme[0].value, 'command-legacy');
    fs.writeFileSync(pause, 'isolated-startup-preservation', { mode: 0o600 });

    await start();
    const pausedResponse = await fetch(base + '/api/public/context', { headers: { 'x-test-client-mac': mac },
      signal: AbortSignal.timeout(5000) });
    assert.equal(pausedResponse.status, 503, 'Maintenance must fence write-bearing context GETs.');
    await pausedResponse.arrayBuffer();
    assert.deepEqual(await snapshot(first.identity_id, entitlement, first.zone.id), before,
      'Startup must preserve identity gaps, history gaps, paused credit and custom zone details.');

    fs.unlinkSync(pause);
    const returning = await context(first.device_key);
    assert.equal(Number(returning.identity_id), Number(first.identity_id));
    assert.equal(returning.zone.name, 'Custom restart preservation hotspot');
    const brandingResponse = await fetch(base + '/api/public/branding', { signal: AbortSignal.timeout(5000) });
    assert.equal(brandingResponse.status, 200);
    const branding = await brandingResponse.json();
    assert.equal(branding.portal_theme, 'battle-royale', 'Unsupported saved themes use the supported public fallback.');
    const after = await snapshot(first.identity_id, entitlement, first.zone.id);
    assert.equal(Number(after.access[0].identity_id), Number(first.identity_id));
    assert.equal(after.history.length, 1);
    assert.equal(after.history[0].mac, mac);
    assert.equal(after.zone[0].updated_at, '', 'A legacy empty timestamp must not be silently backfilled.');
    assert.deepEqual(after.theme, before.theme, 'Public fallback must not rewrite the stored legacy theme.');
    for (const key of ['status', 'expires_at', 'remaining_seconds', 'rate_limit']) {
      assert.deepEqual(after.access[0][key], before.access[0][key], 'Context repair must preserve paid field ' + key);
    }
    assert.equal(Number(after.access[0].remaining_seconds), 12345);
    await stop();
  } finally {
    try { await stop(false); }
    finally {
      try { if (connected) await db.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE'); }
      finally { await db.end(); fs.rmSync(directory, { recursive: true, force: true }); }
    }
  }
});
