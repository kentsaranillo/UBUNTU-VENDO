'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { guard, DATABASE } = require('./guard.cjs');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function summary(values) {
  const ordered = [...values].sort((a, b) => a - b);
  const q = fraction => ordered.length ? Math.round(ordered[Math.min(ordered.length - 1, Math.floor(ordered.length * fraction))] * 100) / 100 : 0;
  return { samples: ordered.length, p50_ms: q(.5), p95_ms: q(.95), max_ms: q(1) };
}
function privateMemoryMb() {
  // /proc is mounted from the private PID namespace; never inspect host users.
  let rss = 0, pss = 0, complete = true;
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const current = Number(/^VmRSS:\s+(\d+)/m.exec(fs.readFileSync('/proc/' + name + '/status', 'utf8'))?.[1] || 0);
      rss += current;
      if (current) {
        try { pss += Number(/^Pss:\s+(\d+)/m.exec(fs.readFileSync('/proc/' + name + '/smaps_rollup', 'utf8'))?.[1] || current); }
        catch { pss += current; complete = false; }
      }
    } catch {}
  }
  return { rss_mb: Math.ceil(rss / 1024), pss_mb: Math.ceil(pss / 1024), complete };
}
async function run({ spec, env, child }) {
  guard(spec);
  assert.equal(env.DATABASE_URL, DATABASE);
  const { Client } = require(spec.app + '/node_modules/pg');
  const db = new Client({ connectionString: DATABASE, statement_timeout: 5000, connectionTimeoutMillis: 5000,
    application_name: 'kingsos-private-rehearsal-observer' });
  await db.connect();
  const initialMemory = privateMemoryMb();
  const report = { passed: true, tiers: [], max_lock_waiters: 0, max_lock_wait_ms: 0,
    peak_process_rss_mb: initialMemory.rss_mb, peak_process_pss_mb: initialMemory.pss_mb,
    memory_measurement: 'Aggregate proportional set size (PSS) in private PID namespace; RSS fallback if unavailable. Shared PostgreSQL pages are not counted per backend.', stopped_at_limit: false,
    scope: 'Simulated API clients in a fresh private database; bounded request concurrency. Not simultaneous Wi-Fi radios, physical coin acceptors, production WAN throughput or a production subscriber capacity guarantee.',
    client_levels: spec.levels, concurrency: spec.concurrency, duration_per_tier_seconds: 10,
    stop_thresholds: { any_request_error: true, p95_ms: spec.p95_limit_ms, process_pss_mb: spec.memory_limit_mb, any_db_lock_wait_over_ms: 2000 } };
  let server, monitor, busy = false, stopReason = '', sequence = 0;
  const fail = reason => { stopReason ||= reason; report.stopped_at_limit = true; };
  async function request(route, body, headers = {}, measured) {
    const start = performance.now();
    let status = 0;
    try {
      const response = await fetch('http://127.0.0.1:3090' + route, { method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(8000) });
      status = response.status;
      const data = await response.json();
      if (!response.ok) throw new Error('HTTP ' + status);
      return data;
    } catch (error) {
      if (measured) fail('Request failed: ' + route + ' (' + (status || error.name) + ')');
      throw error;
    } finally {
      if (measured) measured.push(performance.now() - start);
    }
  }
  async function observe() {
    if (busy) return;
    busy = true;
    try {
      const memory = privateMemoryMb();
      report.peak_process_rss_mb = Math.max(report.peak_process_rss_mb, memory.rss_mb);
      report.peak_process_pss_mb = Math.max(report.peak_process_pss_mb, memory.pss_mb);
      if (memory.pss_mb >= spec.memory_limit_mb) fail('Private process PSS reached memory stop threshold');
      const result = await db.query("SELECT count(*) FILTER(WHERE wait_event_type='Lock') AS n,COALESCE(max(extract(epoch FROM clock_timestamp()-query_start)*1000) FILTER(WHERE wait_event_type='Lock'),0) AS ms FROM pg_stat_activity WHERE datname=current_database() AND state='active'");
      report.max_lock_waiters = Math.max(report.max_lock_waiters, Number(result.rows[0].n));
      report.max_lock_wait_ms = Math.max(report.max_lock_wait_ms, Math.round(Number(result.rows[0].ms)));
      if (Number(result.rows[0].ms) > 2000) fail('Private PostgreSQL lock-wait stop threshold reached');
    } catch (error) { fail('Private database observer failed: ' + error.message); }
    finally { busy = false; }
  }
  try {
    const initial = Number((await db.query('SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()')).rows[0].deadlocks);
    for (const directory of ['/tmp/kingsos-capacity-data', '/tmp/kingsos-capacity-backups']) {
      fs.mkdirSync(directory, { mode: 0o700 }); fs.chownSync(directory, spec.web_uid, spec.web_gid);
    }
    server = child(process.execPath, [spec.app + '/server.js'], 'capacity-controller', { HOST: '127.0.0.1', PORT: '3090', CUSTOMER_PORTAL_PORT: '3092',
      ALLOW_TEST_MAC: '1', DATA_DIR: '/tmp/kingsos-capacity-data', BACKUP_DIR: '/tmp/kingsos-capacity-backups', PORTAL_URL: 'http://127.0.0.1:3090/' },
    { uid: spec.web_uid, gid: spec.web_gid });
    let ready = false;
    const readyDeadline = Date.now() + 180000;
    while (Date.now() < readyDeadline) {
      if (server.exitCode !== null || server.signalCode) throw Error('Private capacity controller exited before startup; inspect capacity-controller.log');
      try { if ((await fetch('http://127.0.0.1:3090/health', { signal: AbortSignal.timeout(1500) })).ok) { ready = true; break; } } catch {}
      await wait(100);
    }
    assert(ready, 'Private capacity controller did not start');
    const zone = (await db.query("SELECT id FROM zones WHERE enabled=1 ORDER BY id LIMIT 1")).rows[0].id;
    const nonce = crypto.randomBytes(5).toString('hex');
    const clients = [];
    const stations = [];
    for (let i = 0; i < spec.concurrency; i++) {
      const hardware = 'REHEARSAL-' + nonce + '-' + i;
      const device = await request('/api/device/provision', { hardware_id: hardware, name: 'Private simulated station ' + i }, { 'x-provision-key': env.PROVISION_KEY });
      stations.push({ id: device.machine.id, headers: { authorization: 'Bearer ' + device.token, 'x-vendo-device': hardware } });
      await request('/api/device/heartbeat', { coin_slot: 'disabled' }, stations.at(-1).headers);
    }
    monitor = setInterval(observe, 500);
    for (const level of spec.levels) {
      if (stopReason) break;
      // Client records are synthetic and only exist in this private cluster.
      for (let i = clients.length; i < level; i++) {
        const mac = '02:71:00:' + [i >> 16 & 255, i >> 8 & 255, i & 255].map(n => n.toString(16).padStart(2, '0')).join(':');
        const ip = '10.88.0.' + (50 + i % 150);
        await db.query("INSERT INTO access_entitlements(zone_id,client_mac,status,expires_at,remaining_seconds,rate_limit,ip_address) VALUES($1,$2,'active',$3,0,'5M/5M',$4)", [zone, mac, new Date(Date.now() + 3600000).toISOString(), ip]);
        clients.push({ 'x-test-client-mac': mac, 'x-test-client-ip': ip });
        if (i % 50 === 0) { await observe(); if (stopReason) break; }
      }
      if (stopReason) break;
      const latencies = [], operations = {}, visited = new Set(), tier = { simulated_clients: level, concurrency: spec.concurrency, errors: 0, requests: 0 };
      const started = performance.now();
      // Every listed client must receive a request. Then repeat bounded mixed load for at least 10s.
      let next = 0;
      await Promise.all(Array.from({ length: spec.concurrency }, async (_, worker) => {
        while (!stopReason && (next < level || performance.now() - started < 10000)) {
          const firstVisit = next < level, index = next++ % level, choice = sequence++ % 5, samples = [];
          const op = firstVisit ? 'access' : choice === 0 ? 'heartbeat' : choice === 1 ? 'context' : 'access';
          try {
            if (op === 'heartbeat') await request('/api/device/heartbeat', { coin_slot: 'disabled', uptime_seconds: sequence, free_heap: 24000, rssi: -50 }, stations[worker].headers, samples);
            else { await request(op === 'context' ? '/api/public/context' : '/api/public/access', undefined, clients[index], samples); visited.add(index); }
          } catch { tier.errors++; }
          tier.requests++;
          latencies.push(...samples);
          (operations[op] ||= []).push(...samples);
          if (latencies.length >= 50 && summary(latencies.slice(-50)).p95_ms > spec.p95_limit_ms) fail('Request p95 exceeded latency stop threshold');
        }
      }));
      tier.duration_seconds = Math.round((performance.now() - started) / 10) / 100;
      tier.clients_exercised = visited.size;
      tier.requests_per_second = Math.round(tier.requests / tier.duration_seconds * 100) / 100;
      Object.assign(tier, summary(latencies));
      tier.operations = Object.fromEntries(Object.entries(operations).map(([name, values]) => [name, summary(values)]));
      // Measure coin credit on each simulated station under this tier. Real packet checks are separate.
      const coins = [];
      if (!stopReason) await Promise.all(stations.map(async (station, i) => {
        try {
          const headers = clients[i], session = await request('/api/public/sessions', { machine_id: station.id }, headers, coins);
          await request('/api/device/heartbeat', { coin_slot: 'enabled', active_session_id: session.id }, station.headers, coins);
          const pulse = 'capacity-' + nonce + '-' + level + '-' + i;
          const first = await request('/api/device/pulse', { pulse_id: pulse, value_centavos: 100 }, station.headers, coins);
          const duplicate = await request('/api/device/pulse', { pulse_id: pulse, value_centavos: 100 }, station.headers, coins);
          assert.equal(first.amount_centavos, 100); assert.equal(duplicate.amount_centavos, 100);
          await request('/api/public/sessions/' + session.id + '/complete', {}, { ...headers, authorization: 'Bearer ' + session.token }, coins);
          await request('/api/device/heartbeat', { coin_slot: 'disabled', active_session_id: null }, station.headers, coins);
        } catch (error) { tier.errors++; fail('Simulated coin credit check failed: ' + error.message); }
      }));
      tier.coin_operations = summary(coins);
      tier.passed = tier.errors === 0 && visited.size === level && tier.p95_ms <= spec.p95_limit_ms && !stopReason;
      report.tiers.push(tier);
      await observe();
      console.log(JSON.stringify({ progress: 'capacity-tier', ...tier }));
    }
    report.deadlocks_delta = Number((await db.query('SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()')).rows[0].deadlocks) - initial;
    report.passed = !stopReason && report.deadlocks_delta === 0 && report.tiers.length === spec.levels.length && report.tiers.every(tier => tier.passed);
    report.highest_passed_simulated_clients = Math.max(0, ...report.tiers.filter(tier => tier.passed).map(tier => tier.simulated_clients));
    if (stopReason) report.stop_reason = stopReason;
    return report;
  } finally {
    clearInterval(monitor);
    while (busy) await wait(10);
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      await Promise.race([new Promise(resolve => server.once('exit', resolve)), wait(3000)]);
      if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    }
    await db.end();
  }
}
module.exports = { run, summary, privateMemoryMb };
