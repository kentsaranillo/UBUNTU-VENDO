'use strict';
/**
 * Network Monitoring + Automatic Trouble Tickets.
 *
 * Three things, all fed into the existing tickets module and team-chat alerting:
 *  1. CLIENT PRESENCE + MASS-OUTAGE — polls PPPoE active sessions (via REST), stamps each
 *     client's last_online, and when MANY clients drop at once (an OLT/feeder/uplink outage)
 *     opens ONE infrastructure ticket + alert instead of dozens of individual tickets, and
 *     suppresses the per-client tickets for clients attributed to that outage. Isolated
 *     clients still get their own "offline" ticket once past the threshold.
 *  2. INFRA DEVICE MONITORING — pings a list of monitored devices (router, OLTs, switches,
 *     uplinks). After N consecutive failures a device is DOWN → event + ticket + alert; on
 *     recovery it resolves and notes the ticket. Zero-dependency ping via the OS `ping`.
 *  3. DASHBOARD DATA — a single /status endpoint powering the live network-health page.
 *
 * Gating: the `monitoring` segment maps to the `mikrotik` module in lib/access.js.
 */
const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { localDateTimeStr } = require('../lib/dates');
const { execFile } = require('child_process');
const secretbox = require('../lib/secretbox');
const liveEvents = require('../lib/live-events');

// ── Schema (idempotent) ───────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS network_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    type TEXT DEFAULT 'other',          -- router | olt | switch | uplink | ap | other
    ip TEXT NOT NULL,
    area TEXT,                          -- barangay/zone for grouping
    enabled INTEGER DEFAULT 1,
    status TEXT DEFAULT 'unknown',      -- up | down | unknown
    consecutive_fails INTEGER DEFAULT 0,
    last_up TEXT,
    last_change TEXT,
    latency_ms REAL,
    notes TEXT,
    ticket_id INTEGER,                  -- open down-ticket, if any
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS network_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,                 -- device_down | mass_outage
    target TEXT,                        -- device name / area label / 'network-wide'
    detail TEXT,
    client_count INTEGER DEFAULT 0,
    severity TEXT DEFAULT 'high',
    status TEXT DEFAULT 'open',         -- open | resolved
    ticket_id INTEGER,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    resolved_at TEXT
  );
`);
// attribute a client's current offline to a mass-outage event (suppresses its own ticket)
try { db.exec("ALTER TABLE clients ADD COLUMN outage_event_id INTEGER"); } catch (_) {}
// Current PPPoE presence is different from last_online.  last_online is historical and was
// previously treated as "still online for ten minutes", which made a live monitor lag behind
// RouterOS.  Store the result of every active-session snapshot explicitly instead.
try { db.exec("ALTER TABLE clients ADD COLUMN monitor_online INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE clients ADD COLUMN monitor_checked_at TEXT"); } catch (_) {}
// timestamp of a customer broadcast for a mass outage (so we don't blast twice)
try { db.exec("ALTER TABLE network_events ADD COLUMN notified_at TEXT"); } catch (_) {}
// parent/uplink device — if a device's parent is down, the device's outage is a SYMPTOM of
// the parent's, so we don't raise a separate ticket for it (root-cause correlation).
try { db.exec("ALTER TABLE network_devices ADD COLUMN parent_id INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE network_devices ADD COLUMN down_reason TEXT"); } catch (_) {}   // 'root' | 'downstream:<parent>'
try { db.exec("ALTER TABLE network_devices ADD COLUMN mac TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_devices ADD COLUMN gps_lat REAL"); } catch (_) {}
try { db.exec("ALTER TABLE network_devices ADD COLUMN gps_lng REAL"); } catch (_) {}
// Vendo sales telemetry captured from Kitifi (display only — not the accounting engine).
try { db.exec("ALTER TABLE network_devices ADD COLUMN sales_total REAL"); } catch (_) {}     // cumulative ₱
try { db.exec("ALTER TABLE network_devices ADD COLUMN sales_current REAL"); } catch (_) {}   // uncollected ₱ since last coins-out
try { db.exec("ALTER TABLE network_devices ADD COLUMN active_users INTEGER"); } catch (_) {} // users connected now
try { db.exec("ALTER TABLE network_devices ADD COLUMN vendo_seen_at TEXT"); } catch (_) {}   // Kitifi last-seen
try { db.exec("ALTER TABLE network_devices ADD COLUMN unit_cost REAL"); } catch (_) {}        // per-machine hardware cost override (ROI)
// Reseller/partner group each vendo belongs to + its % share of gross (from the operator's sheet).
try { db.exec("ALTER TABLE network_devices ADD COLUMN reseller TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_devices ADD COLUMN reseller_pct REAL"); } catch (_) {}
// Seed unassigned vendos to the main group so shares compute out of the box; reassign in the UI.
try { db.exec("UPDATE network_devices SET reseller='KINGSLINK', reseller_pct=30 WHERE type='vendo' AND (reseller IS NULL OR reseller='')"); } catch (_) {}
// When a machine is renamed to its real (partner) name, lock it so the Kitifi sync won't revert it.
try { db.exec("ALTER TABLE network_devices ADD COLUMN name_locked INTEGER DEFAULT 0"); } catch (_) {}
// Monitor-only devices (alerting=0): the Infra Device Monitor still pings and tracks up/down
// status, but never opens a ticket, fires a team/owner alert, or texts a seller — for hosts
// that go offline as a matter of course (e.g. piso-WiFi coin boxes powered off nightly).
try { db.exec("ALTER TABLE network_devices ADD COLUMN alerting INTEGER DEFAULT 1"); } catch (_) {}
// Timestamp every completed reachability sweep, including devices that remain down.  Deriving
// freshness from last_up made a down device look as though it had not been checked recently.
try { db.exec("ALTER TABLE network_devices ADD COLUMN checked_at TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_devices ADD COLUMN consecutive_successes INTEGER DEFAULT 0"); } catch (_) {}
try { db.exec("ALTER TABLE network_devices ADD COLUMN maintenance_until TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_devices ADD COLUMN maintenance_note TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_devices ADD COLUMN maintenance_by TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_devices ADD COLUMN check_source TEXT"); } catch (_) {}
// Indexes for scale: mac is the vendo/monitoring join key; type/status/parent_id are
// filtered on every scan. Without these, a growing fleet turns each into a full-table scan
// (and node:sqlite is synchronous, so that would stall the event loop).
try { db.exec("CREATE INDEX IF NOT EXISTS idx_netdev_mac ON network_devices(mac)"); } catch (_) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_netdev_type_status ON network_devices(type, status)"); } catch (_) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_netdev_enabled ON network_devices(enabled)"); } catch (_) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_netdev_parent ON network_devices(parent_id)"); } catch (_) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_netevt_status_kind ON network_events(status, kind)"); } catch (_) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_clients_dueday ON clients(due_day)"); } catch (_) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_smsoutbox_created ON sms_outbox(created_at)"); } catch (_) {}
try {
  db.exec(`CREATE TABLE IF NOT EXISTS monitor_samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    online INTEGER DEFAULT 0,
    offline INTEGER DEFAULT 0,
    unknown INTEGER DEFAULT 0,
    total INTEGER DEFAULT 0,
    detail TEXT,
    captured_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_monitor_samples_source_time ON monitor_samples(source,captured_at);
  CREATE TABLE IF NOT EXISTS network_device_transitions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id INTEGER NOT NULL,
    from_state TEXT,
    to_state TEXT NOT NULL,
    source TEXT,
    reason TEXT,
    changed_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_netdev_transition_device_time ON network_device_transitions(device_id,changed_at);
  CREATE TABLE IF NOT EXISTS client_presence_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL,
    online INTEGER NOT NULL,
    changed_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_client_presence_client_time ON client_presence_events(client_id,changed_at);
  `);
} catch (_) {}
// Daily snapshot of each vendo's Kitifi counter. Kitifi's absolute total is unreliable
// (never resets, counts only since a machine was added), so we measure REAL earnings from
// the day-over-day increase instead. One row per machine per day (updated to the latest
// value seen that day).
try {
  db.exec(`CREATE TABLE IF NOT EXISTS vendo_daily (
    mac TEXT NOT NULL,
    day TEXT NOT NULL,
    sales_total REAL,
    captured_at TEXT DEFAULT (datetime('now','localtime')),
    PRIMARY KEY (mac, day)
  )`);
} catch (_) {}
// Physical coin-collection log → reconciled against what the system counted.
// system_reading = the Kitifi counter at collection time; prev_reading = the counter at the
// previous collection; expected = system_reading - prev_reading (what the system says was
// earned since last collection); variance = actual amount collected - expected.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS vendo_collections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id INTEGER,
    mac TEXT,
    name TEXT,
    area TEXT,
    amount REAL NOT NULL,           -- actual coins collected
    system_reading REAL,            -- Kitifi counter now
    prev_reading REAL,              -- Kitifi counter at previous collection
    expected REAL,                  -- system_reading - prev_reading
    variance REAL,                  -- amount - expected
    note TEXT,
    recorded_by TEXT,
    collected_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
} catch (_) {}
try { db.exec("ALTER TABLE vendo_collections ADD COLUMN reseller TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_collections ADD COLUMN reseller_pct REAL"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_collections ADD COLUMN reseller_share REAL"); } catch (_) {}

// ── Settings helpers ──────────────────────────────────────────────────────────
function setting(key, def) {
  try { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(key); return (r && r.value != null && r.value !== '') ? r.value : def; }
  catch (_) { return def; }
}
function setSetting(key, val) {
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(val));
}
function secretSetting(key) {
  const v = setting(key, '');
  if (!v) return '';
  try { return secretbox.isProtected(v) ? secretbox.reveal(v) : v; } catch (_) { return ''; }
}
function setSecretSetting(key, val) {
  setSetting(key, val ? secretbox.protect(String(val)) : '');
}
function insertSample(source, online, offline, unknown, detail) {
  try {
    db.prepare('INSERT INTO monitor_samples (source,online,offline,unknown,total,detail) VALUES (?,?,?,?,?,?)')
      .run(source, online || 0, offline || 0, unknown || 0, (online || 0) + (offline || 0) + (unknown || 0), String(detail || '').slice(0, 500));
    // Bounded local history: enough for 90-day trends without unbounded growth.
    db.prepare("DELETE FROM monitor_samples WHERE captured_at < datetime('now','localtime','-90 days')").run();
    db.prepare("DELETE FROM network_device_transitions WHERE changed_at < datetime('now','localtime','-365 days')").run();
    db.prepare("DELETE FROM client_presence_events WHERE changed_at < datetime('now','localtime','-90 days')").run();
  } catch (_) {}
}
function recordDeviceTransition(device, toState, source, reason) {
  if (!device || device.status === toState) return;
  try { db.prepare('INSERT INTO network_device_transitions (device_id,from_state,to_state,source,reason) VALUES (?,?,?,?,?)')
    .run(device.id, device.status || 'unknown', toState, source || null, reason || null); } catch (_) {}
}

// Lightweight live event stream.  Payloads only announce that a source changed; clients refetch
// the authorized status endpoint, so no account/device data is pushed through the stream itself.
function broadcastMonitor(source) {
  liveEvents.publish('monitoring', source);
}
function sourceResult(name, ok, message) {
  setSetting(`monitor_${name}_checked_at`, localDateTimeStr());
  setSetting(`monitor_${name}_status`, ok ? 'ok' : 'error');
  setSetting(`monitor_${name}_message`, String(message || '').slice(0, 500));
}
function sourceState(name, staleSeconds) {
  const checkedAt = setting(`monitor_${name}_checked_at`, '') || null;
  const status = setting(`monitor_${name}_status`, checkedAt ? 'ok' : 'never');
  const message = setting(`monitor_${name}_message`, '') || null;
  let ageSeconds = null;
  if (checkedAt) {
    try {
      const row = db.prepare("SELECT MAX(0,CAST((julianday('now','localtime')-julianday(?))*86400 AS INTEGER)) age").get(checkedAt);
      ageSeconds = row && row.age != null ? row.age : null;
    } catch (_) {}
  }
  return { checked_at: checkedAt, age_seconds: ageSeconds, status, message,
    stale: !checkedAt || status !== 'ok' || ageSeconds == null || ageSeconds > staleSeconds };
}
function ageSeconds(ts) {
  if (!ts) return null;
  try { const r = db.prepare("SELECT MAX(0,CAST((julianday('now','localtime')-julianday(?))*86400 AS INTEGER)) age").get(ts); return r && r.age != null ? r.age : null; }
  catch (_) { return null; }
}
function decorateDevice(d) {
  const maintenance = !!(d.maintenance_until && db.prepare("SELECT ? > datetime('now','localtime') ok").get(d.maintenance_until).ok);
  const espAge = ageSeconds(d.esp_last_seen), kitifiAge = ageSeconds(d.vendo_seen_at), checkedAge = ageSeconds(d.checked_at);
  const source = d.check_source || (d.type === 'vendo' && espAge != null ? 'esp'
    : d.type === 'vendo' && kitifiAge != null ? 'kitifi' : 'ping');
  const telemetryAge = source === 'esp' ? espAge : source === 'kitifi' ? kitifiAge : checkedAge;
  const pingSource = String(source).includes('ping');
  const stale = telemetryAge == null || telemetryAge > (pingSource ? 150 : 900);
  let liveState = maintenance ? 'maintenance'
    : d.status === 'unknown' || !d.checked_at ? 'unknown'
    : d.status === 'down' ? 'offline'
    // `status=down` is already the confirmed outcome of the authoritative source. In
    // particular, Kitifi marks a Vendo down when its own heartbeat is stale; classifying that
    // same row as merely "stale" hid confirmed Kitifi outages from the Network Monitor's down
    // count and ticket actions. Reserve `stale` for telemetry that is old while the last known
    // device state is still up.
    : (!pingSource && stale) ? 'stale'
    : (d.consecutive_fails || 0) > 0 ? 'checking' : 'online';
  return { ...d, live_state: liveState, telemetry_source: source, telemetry_age_seconds: telemetryAge,
    telemetry_stale: stale, active_users: kitifiAge != null && kitifiAge <= 900 ? d.active_users : null };
}

/**
 * Sanitized operational snapshot for the Employee App.
 *
 * This deliberately does not reuse the staff /status payload: that response contains device
 * IP/MAC/GPS, seller contacts, customer identities, ticket controls and monitor configuration.
 * Employees only need enough information to see where a field problem is, never enough to
 * administer the monitor or browse subscriber PII.
 */
function employeeSnapshot() {
  const one = sql => { try { const row = db.prepare(sql).get(); return Number(row && row.c) || 0; } catch (_) { return 0; } };
  const activeClients = one("SELECT COUNT(*) c FROM clients WHERE status='active' AND pppoe_username IS NOT NULL AND pppoe_username!=''");
  const onlineClients = one("SELECT COUNT(*) c FROM clients WHERE status='active' AND pppoe_username IS NOT NULL AND pppoe_username!='' AND monitor_online=1");
  const offlineClients = one("SELECT COUNT(*) c FROM clients WHERE status='active' AND pppoe_username IS NOT NULL AND pppoe_username!='' AND monitor_online=0");
  const clientAreas = db.prepare(`SELECT COALESCE(NULLIF(TRIM(barangay),''),'(no area)') area, COUNT(*) offline_clients
      FROM clients WHERE status='active' AND pppoe_username IS NOT NULL AND pppoe_username!='' AND monitor_online=0
      GROUP BY COALESCE(NULLIF(TRIM(barangay),''),'(no area)')`).all();
  // Field staff need to identify an affected subscription, but not administer it. Keep this
  // projection intentionally narrow: no PPPoE username/password, contact, address, balance,
  // invoice, GPS, router profile or internal client id.
  const pppoeClients = db.prepare(`SELECT c.name,c.account_no,
        COALESCE(NULLIF(TRIM(c.barangay),''),'(no area)') area,p.name plan_name,
        c.monitor_online,c.last_online,c.monitor_checked_at
      FROM clients c LEFT JOIN plans p ON p.id=c.plan_id
      WHERE c.status='active' AND c.pppoe_username IS NOT NULL AND c.pppoe_username!=''
      ORDER BY CASE c.monitor_online WHEN 0 THEN 0 WHEN 1 THEN 2 ELSE 1 END,c.name`).all().map(c => ({
        name: c.name,
        account_no: c.account_no || null,
        area: c.area,
        plan_name: c.plan_name || null,
        state: c.monitor_online === 1 ? 'online' : c.monitor_online === 0 ? 'offline' : 'unknown',
        last_online: c.last_online || null,
        last_seen_age_seconds: ageSeconds(c.last_online),
        checked_at: c.monitor_checked_at || null,
        checked_age_seconds: ageSeconds(c.monitor_checked_at),
      }));

  const raw = db.prepare(`SELECT d.name,d.type,d.area,d.status,d.latency_ms,d.consecutive_fails,
        d.last_change,d.checked_at,d.vendo_seen_at,d.active_users,d.check_source,d.maintenance_until,
        p.name AS parent_name, vm.esp_last_seen
      FROM network_devices d
      LEFT JOIN network_devices p ON d.parent_id=p.id
      LEFT JOIN vendo_machines vm ON vm.id=(SELECT v.id FROM vendo_machines v
        WHERE v.network_device_id=d.id
          OR (d.mac IS NOT NULL AND UPPER(REPLACE(REPLACE(REPLACE(v.mac,':',''),'-',''),'.',''))=UPPER(REPLACE(REPLACE(REPLACE(d.mac,':',''),'-',''),'.','')))
          OR UPPER(TRIM(v.name))=UPPER(TRIM(d.name))
        ORDER BY CASE WHEN v.network_device_id=d.id THEN 0 WHEN v.mac IS NOT NULL THEN 1 ELSE 2 END,v.id LIMIT 1)
      WHERE d.enabled=1 ORDER BY d.status='down' DESC,d.name`).all();
  const devices = raw.map(decorateDevice).map(d => ({
    name: d.name,
    type: d.type || 'device',
    area: d.area || '(no area)',
    state: d.live_state,
    latency_ms: d.latency_ms == null ? null : Number(d.latency_ms),
    checked_at: d.checked_at || null,
    last_change: d.last_change || null,
    parent_name: d.parent_name || null,
    telemetry_source: d.telemetry_source || null,
    telemetry_age_seconds: d.telemetry_age_seconds == null ? null : Number(d.telemetry_age_seconds),
    active_users: d.active_users == null ? null : Number(d.active_users),
  }));

  const states = { online: 0, offline: 0, stale: 0, checking: 0, maintenance: 0, unknown: 0 };
  for (const d of devices) states[d.state] = (states[d.state] || 0) + 1;
  const areaMap = new Map(clientAreas.map(a => [a.area, {
    area: a.area, offline_clients: Number(a.offline_clients) || 0, device_problems: 0,
  }]));
  for (const d of devices) {
    if (!['offline', 'stale', 'checking', 'unknown'].includes(d.state)) continue;
    if (!areaMap.has(d.area)) areaMap.set(d.area, { area: d.area, offline_clients: 0, device_problems: 0 });
    areaMap.get(d.area).device_problems++;
  }
  const sources = {};
  for (const [name, staleSeconds] of [['pppoe', 90], ['kitifi', 90], ['devices', 150]]) {
    const s = sourceState(name, staleSeconds);
    sources[name] = { checked_at: s.checked_at, age_seconds: s.age_seconds, status: s.status, stale: s.stale };
  }
  return {
    generated_at: localDateTimeStr(),
    sources,
    clients: {
      active: activeClients,
      online: onlineClients,
      offline: offlineClients,
      unknown: Math.max(0, activeClients - onlineClients - offlineClients),
    },
    device_counts: { total: devices.length, ...states },
    areas: [...areaMap.values()]
      .filter(a => a.offline_clients || a.device_problems)
      .sort((a, b) => (b.offline_clients + b.device_problems) - (a.offline_clients + a.device_problems) || a.area.localeCompare(b.area)),
    pppoe_clients: pppoeClients,
    devices,
    read_only: true,
  };
}
const cfg = () => ({
  enabled:        setting('monitor_enabled', '1') === '1',
  offline_hours:  parseFloat(setting('offline_ticket_hours', '24')) || 24,   // isolated-client ticket threshold
  mass_threshold: parseInt(setting('monitor_mass_threshold', '8'), 10) || 8, // clients dropping together = outage
  spike_minutes:  parseInt(setting('monitor_spike_minutes', '15'), 10) || 15,// window that counts as "together"
  device_fails:   parseInt(setting('monitor_device_fails', '3'), 10) || 3,   // consecutive ping fails = down
  device_recoveries: parseInt(setting('monitor_device_recoveries', '2'), 10) || 2,
  owner_alert_phone: setting('owner_alert_phone', ''),                       // SMS this number on mass outage
  watchdog_enabled: setting('monitor_watchdog_enabled', '0') === '1',
  watchdog_url: setting('monitor_watchdog_url', ''),
  watchdog_token_set: !!secretSetting('monitor_watchdog_token'),
  // Close only system-generated outage tickets when the authoritative live source confirms
  // the exact client/device recovered. Manual/customer tickets are never included.
  auto_close_on_recovery: setting('auto_close_on_recovery', '1') === '1',
});

// ── team-chat alert (mirrors server.js alertAdmin; throttled per key) ──────────
const _alertedAt = {};
function alert(key, message) {
  try {
    const now = Date.now();
    if (_alertedAt[key] && now - _alertedAt[key] < 30 * 60 * 1000) return;
    _alertedAt[key] = now;
    require('../lib/chat').addMessage({ sender_type: 'system', sender_id: 0, sender_name: 'Network Monitor', message: '🌐 ' + message });
    console.warn('[monitor]', message);
  } catch (_) {}
}
// ── owner SMS alert (critical infra events only; idempotent per event key) ─────
// Texts the number in the `owner_alert_phone` setting. No-op if unset. The SMS
// `key` dedups so the same outage never texts twice.
function smsOwner(key, message) {
  try {
    const to = setting('owner_alert_phone', '');
    if (!to) return;
    require('../lib/sms').sendSMS({ number: to, message, type: 'alert', category: 'owner_alert', key: 'owneralert:' + key })
      .catch(() => {});
  } catch (_) {}
}

// ── zero-dependency ping (OS ping; up = exit 0) ───────────────────────────────
function ping(ip, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const win = process.platform === 'win32';
    const args = win ? ['-n', '1', '-w', String(timeoutMs), ip] : ['-c', '1', '-W', String(Math.ceil(timeoutMs / 1000)), ip];
    const child = execFile('ping', args, { timeout: timeoutMs + 1500, windowsHide: true }, (err, stdout) => {
      const out = stdout || '';
      // A real reply carries a latency AND a TTL. Windows can exit 0 while printing
      // "Destination host unreachable" (a reply FROM the gateway, not the target) — so don't
      // trust the exit code alone; require a genuine echo reply and reject failure phrases.
      const replied = /time[=<]\s*[\d.]+\s*ms/i.test(out) && /ttl[=\s]*\d+/i.test(out)
        && !/unreachable|100%\s*(packet\s*)?loss|request timed out|general failure/i.test(out);
      if (err || !replied) return resolve({ up: false, latency: null });
      const m = /time[=<]\s*([\d.]+)\s*ms/i.exec(out);
      resolve({ up: true, latency: m ? parseFloat(m[1]) : null });
    });
    child.on('error', () => resolve({ up: false, latency: null }));
  });
}
// Ping with immediate retries — a single dropped packet must not read as "down". Returns
// up as soon as ANY attempt replies; only all-failed counts as a failure for this pass.
async function pingRetry(ip, retries = 3, timeoutMs = 1200) {
  for (let i = 0; i < retries; i++) {
    const r = await ping(ip, timeoutMs);
    if (r.up) return r;
  }
  return { up: false, latency: null };
}

// Is a mass outage currently open? While one is, we run in "power-outage mode": every
// individual client-offline and device-down ticket is suppressed and folded under the one
// outage ticket, so a multi-hour outage never trickles out a storm of individual tickets.
/* Classify a mass drop: grid power, or our infrastructure?
 *
 * Every subscriber and every field vendo box runs on mains power; the core site runs on
 * backup. So when the grid dips, clients and vendo boxes fall over together while the OLTs
 * and uplinks stay perfectly reachable — and that is measurable, not a guess. Across 226
 * device_down events on this network, not one was an OLT or uplink.
 *
 * The distinction matters because the alert is the product. Firing "URGENT — MASS OUTAGE"
 * for a ten-minute brownout, several times a week, teaches everyone to ignore it — and then
 * the first real fibre cut looks exactly like Tuesday. Grid events become informational;
 * urgency is reserved for the case where our own kit is actually down.
 *
 * Deliberately conservative: anything other than "core clearly healthy" is treated as
 * infrastructure. Crying wolf wastes a trip, but shrugging off a real outage costs a day.
 */
function classifyOutage() {
  let core = [];
  try {
    core = db.prepare(`SELECT name, type, status, consecutive_fails FROM network_devices
      WHERE type IN ('olt','uplink') AND enabled=1`).all();
  } catch (_) { return { kind: 'infrastructure', reason: 'core status unavailable', core_down: [], core_total: 0 }; }

  if (!core.length) return { kind: 'infrastructure', reason: 'no core devices are monitored', core_down: [], core_total: 0 };

  const down = core.filter(d => d.status === 'down' || (d.consecutive_fails || 0) > 0);
  if (down.length) {
    return {
      kind: 'infrastructure',
      // Most device names already start with their type ("OLT HSGQ-TIG"), so only prefix
      // when it isn't already there — "OLT OLT HSGQ-TIG" reads like a bug in the alert.
      reason: down.map(d => {
        const t = String(d.type || '').toUpperCase(), n = String(d.name || '');
        return n.toUpperCase().startsWith(t) ? n : (t + ' ' + n);
      }).join(', ') + ' unreachable',
      core_down: down.map(d => d.name), core_total: core.length,
    };
  }
  // Corroboration: field vendo boxes have no battery, so they fall with the grid. Their
  // absence does not disprove a power cut (not every area has one), it only strengthens it.
  let vendoDown = 0;
  try {
    vendoDown = db.prepare(`SELECT COUNT(*) n FROM network_devices
      WHERE type='vendo' AND enabled=1 AND status='down'`).get().n;
  } catch (_) {}
  return {
    kind: 'power',
    reason: 'all ' + core.length + ' core devices (OLT/uplink) reachable'
          + (vendoDown ? ' while ' + vendoDown + ' unbattery-backed field box(es) are also down' : ''),
    core_down: [], core_total: core.length, vendo_down: vendoDown,
  };
}

router.classifyOutage = classifyOutage;   // exported so the verdict can be tested and surfaced

function massOutageOpen() {
  try { return !!db.prepare("SELECT 1 FROM network_events WHERE kind='mass_outage' AND status='open' LIMIT 1").get(); }
  catch (_) { return false; }
}
// ── 1) Client presence + mass-outage scan ────────────────────────────────────
async function scanOnce() {
  const c = cfg();
  if (!c.enabled) return 'monitoring disabled';
  // Presence is read from the PPPoE router — never a vendo-only box (which has no PPPoE
  // sessions, so it would read every client as offline and trigger a false mass outage).
  // Matches the role filter used by jobEnforce/jobSync/jobOfflineTickets in server.js.
  const router_ = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 AND (role IS NULL OR role != 'vendo') ORDER BY id LIMIT 1").get();
  if (!router_) return 'no PPPoE router configured';
  const clients = db.prepare("SELECT id, name, pppoe_username AS user, barangay, address, contact, monitor_online FROM clients WHERE status='active' AND pppoe_username IS NOT NULL AND pppoe_username != ''").all();
  if (!clients.length) return '0 active clients';

  const { withRestClient } = require('../lib/routeros');
  let online = new Set();
  await withRestClient({ host: router_.host, port: router_.port, user: router_.username, password: router_.password }, async cl => {
    const active = await cl.write('/ppp/active/print');
    online = new Set(active.map(a => String(a.name || '').toLowerCase()));
  });   // throws on router error → scheduler records + alert wrapper (server.js) fires

  const tickets = require('./tickets');
  const stampOnline = db.prepare("UPDATE clients SET last_online=datetime('now','localtime'), outage_event_id=NULL, monitor_online=1, monitor_checked_at=datetime('now','localtime') WHERE id=?");
  const stampOffline = db.prepare("UPDATE clients SET monitor_online=0, monitor_checked_at=datetime('now','localtime') WHERE id=?");
  const presenceEvent = db.prepare('INSERT INTO client_presence_events (client_id,online) VALUES (?,?)');
  const offlineInfo = db.prepare("SELECT last_online, (julianday('now','localtime')-julianday(last_online))*24.0 AS hrs, (julianday('now','localtime')-julianday(last_online))*1440.0 AS mins FROM clients WHERE id=?");

  const offline = [];      // clients offline now
  let stamped = 0, notes = 0;
  for (const cl of clients) {
    if (online.has(String(cl.user).toLowerCase())) {
      if (cl.monitor_online !== 1) presenceEvent.run(cl.id, 1);
      stampOnline.run(cl.id); stamped++;
      try { notes += tickets.noteReconnected(cl.id) || 0; } catch (_) {}
    } else {
      if (cl.monitor_online !== 0) presenceEvent.run(cl.id, 0);
      stampOffline.run(cl.id);
      offline.push(cl);
    }
  }

  // Newly-offline = offline now but online within the spike window → a fresh drop.
  const fresh = offline.filter(cl => { const i = offlineInfo.get(cl.id); return i && i.last_online && i.mins != null && i.mins <= c.spike_minutes; });

  // MASS OUTAGE: a big simultaneous drop. Detect network-wide and per-area (barangay).
  let massMsg = '';
  const byArea = {};
  for (const cl of fresh) { const a = cl.barangay || '(no area)'; (byArea[a] = byArea[a] || []).push(cl); }
  const areaHit = Object.entries(byArea).filter(([, arr]) => arr.length >= c.mass_threshold);

  if (fresh.length >= c.mass_threshold) {
    // network-wide (or the largest single event) — open ONE event if none open
    const openEv = db.prepare("SELECT id FROM network_events WHERE kind='mass_outage' AND status='open' ORDER BY id DESC LIMIT 1").get();
    if (openEv) {
      // Outage already open — fold this fresh wave into it so recovery tracking stays honest
      // across a long, staggered outage (and no new event/alert is raised).
      const attr = db.prepare('UPDATE clients SET outage_event_id=? WHERE id=? AND outage_event_id IS NULL');
      let added = 0; for (const cl of fresh) added += attr.run(openEv.id, cl.id).changes;
      if (added) { db.prepare('UPDATE network_events SET client_count=client_count+? WHERE id=?').run(added, openEv.id); massMsg = ', +' + added + ' folded into open outage'; }
    } else {
      const areaLabel = areaHit.length === 1 ? areaHit[0][0] : (areaHit.length > 1 ? areaHit.length + ' areas' : 'network-wide');
      // ── Full details: per-area breakdown, affected client names, and common threads ──
      const areaCounts = Object.entries(byArea).sort((a, b) => b[1].length - a[1].length);
      const areaBreak = areaCounts.map(([a, arr]) => arr.length + '× ' + a).join(', ');
      const names = fresh.map(cl => cl.name || ('#' + cl.id));
      const namesShort = names.slice(0, 6).join(', ') + (names.length > 6 ? ' +' + (names.length - 6) + ' more' : '');
      // Common thread: a shared PPPoE prefix (before a digit/dash) often == one NAP/OLT branch.
      const pfx = {};
      for (const cl of fresh) { const m = String(cl.user || '').match(/^([A-Za-z][A-Za-z]+)/); const k = m ? m[1].toLowerCase() : '?'; pfx[k] = (pfx[k] || 0) + 1; }
      const topPfx = Object.entries(pfx).sort((a, b) => b[1] - a[1])[0];
      const threadHint = (topPfx && topPfx[1] >= Math.ceil(fresh.length * 0.6) && topPfx[0] !== '?')
        ? ' · most share PPPoE prefix "' + topPfx[0] + '" (likely one NAP/OLT branch)' : '';
      // Grid power, or our own kit? Decided from measured core reachability, not inferred.
      const cls = classifyOutage();
      const isPower = cls.kind === 'power';
      const verdict = isPower
        ? 'GRID POWER — ' + cls.reason + '. Our equipment is healthy; service returns when mains does. No dispatch needed.'
        : 'INFRASTRUCTURE — ' + cls.reason + '. This is ours to fix — dispatch.';
      const detailFull = fresh.length + ' clients dropped within ' + c.spike_minutes + ' min. Areas: ' + (areaBreak || 'n/a')
        + '. Affected: ' + names.join(', ') + threadHint + '. ' + verdict;
      // Severity follows the verdict: a brownout that fixes itself is not an emergency, and
      // marking it as one is what makes people stop reading these.
      const severity = isPower ? 'info' : 'urgent';
      const ev = db.prepare("INSERT INTO network_events (kind, target, detail, client_count, severity, status) VALUES ('mass_outage', ?, ?, ?, ?, 'open')")
        .run(areaLabel, detailFull, fresh.length, severity);
      const evId = ev.lastInsertRowid;
      // attribute the fresh-offline clients so their individual tickets are suppressed
      const attr = db.prepare('UPDATE clients SET outage_event_id=? WHERE id=?');
      for (const cl of fresh) attr.run(evId, cl.id);
      // one infrastructure ticket — carries the full client list + thread hint for the tech
      let tid = null;
      try { tid = tickets.createOutageTicket ? tickets.createOutageTicket({ area: areaLabel, count: fresh.length, event_id: evId, detail: detailFull, power: isPower }) : null; } catch (_) {}
      if (tid) db.prepare('UPDATE network_events SET ticket_id=? WHERE id=?').run(tid, evId);
      // Team chat gets the full breakdown (no length limit).
      alert('mass-outage', (isPower ? '⚡ GRID POWER OUTAGE — ' : '🚨 INFRASTRUCTURE OUTAGE — ') + fresh.length
        + ' clients offline together (' + areaBreak + ')' + threadHint
        + '.\n' + verdict
        + '\nAffected: ' + names.join(', ')
        + '.\nOne infra ticket' + (tid ? ' #' + tid : '') + ' opened; individual tickets suppressed.');
      /* Owner SMS: only for outages that need a human. Texting the owner about every brownout
       * is how a real alert gets swiped away — the chat message and the ticket still record it. */
      if (!isPower) {
        smsOwner('outage-' + evId, '🚨 INFRASTRUCTURE OUTAGE: ' + fresh.length + ' clients down'
          + (areaBreak ? ' (' + areaBreak + ')' : '') + '. ' + cls.reason + '. ' + namesShort + '. Dispatch needed.');
      }
      massMsg = ', ' + (isPower ? 'GRID POWER' : 'INFRASTRUCTURE') + ' outage opened (' + fresh.length + ')';
    }
  }
  // Resolve every open mass-outage once its own attributed clients are mostly back. The old
  // query checked only the newest event and did not SELECT ticket_id, so the subsequent
  // ticket handoff was always undefined and Grid Power tickets remained open indefinitely.
  const openEvents = db.prepare("SELECT id, client_count, ticket_id FROM network_events WHERE kind='mass_outage' AND status='open' ORDER BY id").all();
  let resolvedEvents = 0;
  for (const openEv of openEvents) {
    const stillDown = db.prepare("SELECT COUNT(*) n FROM clients WHERE outage_event_id=?").get(openEv.id).n;
    if (stillDown <= Math.max(1, Math.floor(openEv.client_count * 0.2))) {
      db.prepare("UPDATE network_events SET status='resolved', resolved_at=datetime('now','localtime') WHERE id=?").run(openEv.id);
      db.prepare('UPDATE clients SET outage_event_id=NULL WHERE outage_event_id=?').run(openEv.id);
      if (openEv.ticket_id) { try { tickets.noteOutageRestored && tickets.noteOutageRestored(openEv.ticket_id); } catch (_) {} }
      resolvedEvents++;
      alert('mass-outage-resolved-' + openEv.id, 'Mass outage resolved — clients are back online.');
      smsOwner('outage-resolved-' + openEv.id, '✅ Mass outage resolved — clients are back online.');
    }
  }
  // Backfill cleanup: catches Grid tickets left open by the old missing-ticket_id bug even
  // though their network event was already marked resolved on a previous scan.
  let autoClosedGrid = 0;
  try { autoClosedGrid = tickets.autoCloseRecoveredGridPowerTickets ? tickets.autoCloseRecoveredGridPowerTickets().closed : 0; } catch (_) {}

  // INDIVIDUAL offline tickets: past the hours threshold AND not part of a live outage.
  // POWER-OUTAGE MODE: while any mass outage is open, suppress ALL individual offline tickets —
  // a long outage drops clients in staggered waves that would otherwise trickle in past the
  // threshold. Everything stays under the one outage ticket until it resolves.
  let created = 0;
  if (!massOutageOpen()) {
    for (const cl of offline) {
      const info = offlineInfo.get(cl.id);
      if (!info || !info.last_online || info.hrs < c.offline_hours) continue;
      const attributed = db.prepare('SELECT outage_event_id FROM clients WHERE id=?').get(cl.id);
      if (attributed && attributed.outage_event_id) continue;   // covered by a mass outage
      try { if (tickets.createOfflineTicket(cl.id, Math.round(info.hrs))) created++; } catch (_) {}
    }
  }

  db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(router_.id);
  const message = `${stamped} online, ${offline.length} offline, ${created} ticket(s), ${notes} reconnect note(s), ${resolvedEvents} outage(s) resolved, ${autoClosedGrid} Grid ticket(s) auto-closed${massMsg}`;
  insertSample('pppoe', stamped, offline.length, 0, message);
  return message;
}

// Scheduler ticks, a manual run and a dashboard refresh can arrive together.  Reuse the active
// RouterOS snapshot instead of opening duplicate sessions or racing outage transitions.
let scanInFlight = null;
async function scan() {
  if (scanInFlight) return scanInFlight;
  const run = (async () => {
    try {
      const result = await scanOnce();
      sourceResult('pppoe', true, result);
      broadcastMonitor('pppoe');
      liveEvents.publish('tickets', 'pppoe-monitor');
      return result;
    } catch (e) {
      sourceResult('pppoe', false, e.message);
      throw e;
    }
  })();
  scanInFlight = run;
  try { return await run; }
  finally { if (scanInFlight === run) scanInFlight = null; }
}

// Vendo machines sit on hotspot VLAN IPs the monitoring server usually can't route to, and many
// simply don't answer ICMP even while fully online — so ping gives false "down". Their accurate
// liveness signal is the Kitifi counter / ESP heartbeat freshness. Returns true (fresh = up),
// false (stale = down), or null (no telemetry on file → caller should fall back to ping).
function vendoHeartbeat(mac) {
  if (!mac) return null;
  const fresh = seen => !!db.prepare("SELECT ? >= datetime('now','localtime','-15 minutes') AS ok").get(seen).ok;
  try {
    // 1) The real ESP hardware heartbeat (own-hotspot boxes) is the strongest proof and wins when
    //    present. NB: vendo_machines.counter_seen_at is our Kitifi SCRAPE time (bumped every sync
    //    for every machine) and must NEVER be used as liveness — it kept dead boxes "up" forever.
    const esp = db.prepare('SELECT esp_last_seen AS seen FROM vendo_machines WHERE mac=? AND esp_last_seen IS NOT NULL').get(mac);
    if (esp && esp.seen) return { fresh: fresh(esp.seen), source: 'esp', seen: esp.seen };
    // 2) Kitifi's OWN per-machine last-seen (persisted by syncFromKitifi into vendo_seen_at as the
    //    machine's real check-in time, NOT our scrape time). Kitifi monitors every box from inside
    //    the vendo VLANs, so a heartbeat within 15 min = alive — authoritative, and exactly what the
    //    Kitifi panel shows. This is what stops NAT'd boxes we can't ping from reading "down".
    const k = db.prepare("SELECT vendo_seen_at AS seen FROM network_devices WHERE mac=? AND type='vendo' AND vendo_seen_at IS NOT NULL").get(mac);
    if (k && k.seen) return { fresh: fresh(k.seen), source: 'kitifi', seen: k.seen };
    // No heartbeat data at all → return null so the caller pings (router-side for 10.x) for a real
    // up/down instead of guessing.
    return null;
  } catch (_) { return null; }
}
// RouterOS ping time ("456us" / "1ms200us" / "12ms") → whole milliseconds.
function parseRosTime(t) {
  if (!t) return null; let ms = 0; const s = String(t);
  const mm = s.match(/([\d.]+)ms/); if (mm) ms += parseFloat(mm[1]);
  const us = s.match(/([\d.]+)us/); if (us) ms += parseFloat(us[1]) / 1000;
  const sec = s.match(/(?:^|[^m])([\d.]+)s(?!$)?/); if (!mm && !us && /s$/.test(s)) { const v = parseFloat(s); if (!isNaN(v)) ms = v * 1000; }
  return ms ? Math.round(ms) : null;
}
// Ping a set of IPs FROM the MikroTik (binary /ping) — for hotspot-VLAN devices on 10.x the
// monitoring server can't route to. The router IS on those VLANs, so its answer is authoritative.
// Returns { ip: {up, latency} }; {} if no router / connection failed (caller falls back to a
// server-side ping so a router hiccup never blanks the whole device sweep).
async function routerPingMap(ips) {
  const out = {};
  if (!ips.length) return out;
  const r = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 AND (role='vendo' OR role='both') ORDER BY id LIMIT 1").get()
         || db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 ORDER BY id LIMIT 1").get();
  if (!r) return out;
  const { withClient } = require('../lib/routeros');
  try {
    await withClient({ host: r.host, port: r.port, user: r.username, password: r.password }, async cl => {
      for (const ip of ips) {
        try {
          const res = await cl.write('/ping', { address: ip, count: '2' });
          const arr = Array.isArray(res) ? res : [];
          const up = arr.some(x => x && +(x.received || 0) > 0);
          out[ip] = { up, latency: up ? parseRosTime(arr.map(x => x && x.time).find(Boolean)) : null };
        } catch (_) { /* leave unset → this ip falls back to a server ping */ }
      }
    });
  } catch (_) { return {}; }
  return out;
}
// ── 2) Infra device monitoring ────────────────────────────────────────────────
async function deviceMonitorOnce() {
  const c = cfg();
  if (!c.enabled) return 'monitoring disabled';
  const devices = db.prepare("SELECT * FROM network_devices WHERE enabled=1").all();
  if (!devices.length) return 'no devices configured';
  const tickets = require('./tickets');
  const now = localDateTimeStr();
  const byId = Object.fromEntries(devices.map(d => [d.id, d]));
  const outageOpen = massOutageOpen();   // power-outage mode: suppress device tickets while it's on
  const maintenanceActive = d => !!(d.maintenance_until && db.prepare("SELECT ? > datetime('now','localtime') ok").get(d.maintenance_until).ok);

  // PASS 1 — ping every device (with retries), compute this pass's reachability + the running
  // consecutive-fail count, and whether each has now CROSSED the "confirmed down" threshold.
  // Pinged in parallel batches — with 100s+ of devices (e.g. every vendo machine), a down
  // device costs the full retry timeout, so sequential pinging could exceed the poll interval.
  const pass = {};
  const CONCURRENCY = 25;
  // Devices on hotspot VLANs (10.x) the server can't route to — ping them THROUGH the MikroTik
  // (which is on those VLANs) so their up/down is real instead of a routing artifact. Vendo
  // machines with a Kitifi heartbeat are handled by that instead and skip both pings.
  const rpTargets = [...new Set(devices.filter(d => {
    const hb = vendoHeartbeat(d.mac);
    return /^10\./.test(d.ip || '') && (!hb || !hb.fresh);
  }).map(d => d.ip))];
  const rpMap = await routerPingMap(rpTargets);
  for (let i = 0; i < devices.length; i += CONCURRENCY) {
    await Promise.all(devices.slice(i, i + CONCURRENCY).map(async d => {
      let up, latency = null;
      const hb = vendoHeartbeat(d.mac);
      let source = 'server-ping';
      if (hb && hb.fresh) {
        up = true; source = hb.source;                // fresh Kitifi/ESP heartbeat is authoritative
      } else if (rpMap[d.ip] !== undefined) {
        up = rpMap[d.ip].up; latency = rpMap[d.ip].latency; source = 'router-ping';
      } else {
        const res = await pingRetry(d.ip, 3, 1200); up = res.up; latency = res.latency;
      }
      const fails = up ? 0 : (d.consecutive_fails || 0) + 1;
      pass[d.id] = { up, latency, source, fails, confirmedDown: !up && fails >= c.device_fails };
    }));
  }
  // One authoritative completion timestamp for the whole sweep.  It advances for UP and DOWN
  // devices alike, so the UI can tell a current outage from a frozen historical result.
  db.prepare("UPDATE network_devices SET checked_at=datetime('now','localtime') WHERE enabled=1").run();
  // "effectively down right now" = confirmed-down this pass, or already marked down and still failing.
  const isDown = (id) => { const p = pass[id]; const d = byId[id]; return p && (p.confirmedDown || (!p.up && d.status === 'down')); };
  // Walk up the parent chain: is ANY ancestor down? Then this device's outage is a symptom.
  function downstreamOf(d) {
    let pid = d.parent_id, guard = 0;
    while (pid && byId[pid] && guard++ < 20) {
      if (isDown(pid)) return byId[pid].name;
      pid = byId[pid].parent_id;
    }
    return null;
  }

  // PASS 2 — apply state changes and ticket ONLY root-cause devices.
  let up = 0, down = 0, flipped = 0, suppressed = 0;
  // Recoveries are COLLECTED, not announced one by one. Power returns to a barangay and twelve
  // boxes answer ping in the same sweep — that was twelve chat messages, and it is why 138 of
  // the 210 messages in team chat read "Device back UP" and 91% of the thread was written by
  // the Network Monitor. The team's own conversation had been pushed out of its own room by a
  // machine narrating a device log. One line per sweep, naming what came back.
  const backUp = [], wentDown = [];
  for (const d of devices) {
    const p = pass[d.id];
    const inMaintenance = maintenanceActive(d);
    if (p.up) {
      const successes = (d.consecutive_successes || 0) + 1;
      // A device confirmed DOWN must answer on consecutive sweeps before recovery. This
      // hysteresis stops a single lucky packet from closing its ticket and sending a false
      // "back online" notification.
      if (d.status === 'down' && successes < c.device_recoveries) {
        down++;
        db.prepare("UPDATE network_devices SET consecutive_fails=0,consecutive_successes=?,last_up=?,latency_ms=?,check_source=? WHERE id=?")
          .run(successes, now, p.latency, p.source, d.id);
        continue;
      }
      up++;
      if (d.status !== 'up') {
        flipped++;
        recordDeviceTransition(d, 'up', p.source, 'confirmed recovery');
        db.prepare("UPDATE network_devices SET status='up', consecutive_fails=0, consecutive_successes=?, last_up=?, last_change=?, latency_ms=?, check_source=?, down_reason=NULL WHERE id=?").run(successes, now, now, p.latency, p.source, d.id);
        db.prepare("UPDATE network_events SET status='resolved', resolved_at=? WHERE kind='device_down' AND target=? AND status='open'").run(now, d.name);
        // Search by exact device id, not only the cached ticket_id. This closes orphaned older
        // auto-device tickets too, while never touching a manually-created support ticket.
        try { tickets.autoCloseRecoveredDevice && tickets.autoCloseRecoveredDevice(d.id,
          `Device online confirmed by ${p.source}.`); } catch (_) {}
        if (d.ticket_id) db.prepare('UPDATE network_devices SET ticket_id=NULL WHERE id=?').run(d.id);
        if (d.status === 'down' && d.alerting !== 0 && !inMaintenance) backUp.push(d);
        if (d.status === 'down' && d.type === 'vendo' && d.alerting !== 0 && !inMaintenance) { try { require('./vendo').notifySellerRecovered(d); } catch (_) {} }
      } else {
        db.prepare("UPDATE network_devices SET consecutive_fails=0, consecutive_successes=?, last_up=?, latency_ms=?, check_source=? WHERE id=?").run(successes, now, p.latency, p.source, d.id);
      }
      continue;
    }
    // failing this pass
    db.prepare("UPDATE network_devices SET consecutive_fails=?, consecutive_successes=0, latency_ms=NULL, check_source=? WHERE id=?").run(p.fails, p.source, d.id);
    if (!p.confirmedDown) { if (d.status === 'down') down++; continue; }   // not yet past the threshold

    const parentDown = downstreamOf(d);
    const maintenanceCarry = d.status === 'down' && d.down_reason === 'maintenance' && !inMaintenance;
    if (d.status !== 'down' || maintenanceCarry) {
      // first confirmation this device is down
      down++; flipped++;
      const reason = inMaintenance ? 'maintenance' : (parentDown ? ('downstream:' + parentDown) : 'root');
      if (d.status !== 'down') recordDeviceTransition(d, 'down', p.source, reason);
      db.prepare("UPDATE network_devices SET status='down', last_change=?, down_reason=? WHERE id=?").run(now, reason, d.id);
      if (inMaintenance) {
        // Planned work remains visible but never pages, texts or opens a ticket.
        suppressed++;
      } else if (parentDown) {
        // SYMPTOM — its parent/uplink is down. Log the event but do NOT open a ticket or alert;
        // the root device already carries one. Keeps one ticket per real fault.
        db.prepare("INSERT INTO network_events (kind, target, detail, severity, status) VALUES ('device_down', ?, ?, 'high', 'open')")
          .run(d.name, (d.type || 'device') + ' ' + d.ip + ' down — downstream of "' + parentDown + '" (no separate ticket)');
        suppressed++;
      } else if (outageOpen) {
        // POWER-OUTAGE MODE — a mass outage is open, so a device going down is expected collateral.
        // Record the event, but no ticket / alert / seller-SMS; it surfaces normally once the
        // outage clears and the device is still down on a later scan.
        db.prepare("INSERT INTO network_events (kind, target, detail, severity, status) VALUES ('device_down', ?, ?, 'high', 'open')")
          .run(d.name, (d.type || 'device') + ' ' + d.ip + ' down during mass outage (no separate ticket)');
        suppressed++;
      } else if (d.alerting === 0) {
        // MONITOR-ONLY — track status for the dashboard but never ticket/alert/SMS (e.g. coin
        // boxes that power off nightly). Record a low-severity event for history only.
        db.prepare("INSERT INTO network_events (kind, target, detail, severity, status) VALUES ('device_down', ?, ?, 'low', 'open')")
          .run(d.name, (d.type || 'device') + ' ' + d.ip + ' down (monitor-only, no ticket)');
        suppressed++;
      } else {
        // ROOT CAUSE — ticket + alert.
        const ev = db.prepare("INSERT INTO network_events (kind, target, detail, severity, status) VALUES ('device_down', ?, ?, 'urgent', 'open')")
          .run(d.name, (d.type || 'device') + ' ' + d.ip + ' unreachable (' + p.fails + ' consecutive fails)');
        let tid = null;
        try { tid = tickets.createDeviceTicket ? tickets.createDeviceTicket(d) : null; } catch (_) {}
        if (tid) { db.prepare('UPDATE network_devices SET ticket_id=? WHERE id=?').run(tid, d.id); db.prepare('UPDATE network_events SET ticket_id=? WHERE id=?').run(tid, ev.lastInsertRowid); }
        // Collected, like the recoveries. A ticket per device is right — each is real work —
        // but a chat line per device is not: 42 of these are in the thread, and one sweep put
        // 35 messages into the room inside a single minute.
        wentDown.push({ ...d, _tid: tid });
        // Vendo seller offline SMS — ROOT-CAUSE only. When the site uplink/power is down
        // (downstream), texting every seller "your machine is offline" is noise + SIM burn.
        if (d.type === 'vendo') { try { require('./vendo').notifySellerOffline(d); } catch (_) {} }
      }
    } else { down++; }
  }
  // One line for the whole sweep's recoveries, grouped by area so it reads like what actually
  // happened ("power came back in EDRES") instead of twelve separate facts. The dedup key
  // carries the ids, so a genuinely different set of devices still announces itself while the
  // same set recovering twice does not repeat.
  const summarise = (list, verb, icon) => {
    if (!list.length) return;
    const names = list.map(d => d.name);
    const areas = [...new Set(list.map(d => d.area).filter(Boolean))];
    const key = verb + '-' + list.map(d => d.id).sort((a, b) => a - b).join('.');
    if (list.length === 1) {
      const d = list[0];
      alert(key, verb === 'up'
        ? `${icon} Device back UP: ${d.name} (${d.ip})`
        : `${icon} Device DOWN: ${d.name} (${d.type || 'device'} ${d.ip})${d._tid ? '. Ticket opened.' : ''}`);
      return;
    }
    // Areas first — "power came back in BANISAN" is the sentence, the device list is the
    // footnote. Both are capped: a summary that runs to twenty names is the flood again with
    // extra steps.
    const areaTxt = areas.length
      ? ' — ' + areas.slice(0, 3).join(', ') + (areas.length > 3 ? ` +${areas.length - 3} areas` : '')
      : '';
    alert(key, `${icon} ${list.length} devices ${verb === 'up' ? 'back UP' : 'DOWN'}${areaTxt}`
      + '\n' + names.slice(0, 6).join(', ') + (names.length > 6 ? ` +${names.length - 6} more` : '')
      + (verb === 'down' ? `\n${list.filter(d => d._tid).length} ticket(s) opened.` : ''));
  };
  summarise(wentDown, 'down', '🔴');
  summarise(backUp, 'up', '✅');
  const unknown = Math.max(0, devices.length - up - down);
  const message = `${up} up, ${down} down${flipped ? ', ' + flipped + ' changed' : ''}${suppressed ? ', ' + suppressed + ' suppressed (no ticket)' : ''}`;
  insertSample('devices', up, down, unknown, message);
  return message;
}

let deviceMonitorInFlight = null;
async function deviceMonitor() {
  if (deviceMonitorInFlight) return deviceMonitorInFlight;
  const run = (async () => {
    try {
      const result = await deviceMonitorOnce();
      sourceResult('devices', true, result);
      broadcastMonitor('devices');
      liveEvents.publish('tickets', 'device-monitor');
      return result;
    } catch (e) {
      sourceResult('devices', false, e.message);
      throw e;
    }
  })();
  deviceMonitorInFlight = run;
  try { return await run; }
  finally { if (deviceMonitorInFlight === run) deviceMonitorInFlight = null; }
}

// ── API ───────────────────────────────────────────────────────────────────────
// Dashboard: live counts, current outages, devices, offline clients grouped by area.
router.get('/status', (req, res) => {
  try {
    const one = s => { try { return db.prepare(s).get().c; } catch (_) { return 0; } };
    const activeClients = one("SELECT COUNT(*) c FROM clients WHERE status='active' AND pppoe_username IS NOT NULL AND pppoe_username != ''");
    const onlineClients = one("SELECT COUNT(*) c FROM clients WHERE status='active' AND pppoe_username IS NOT NULL AND pppoe_username!='' AND monitor_online=1");
    // Exact result of the latest RouterOS /ppp/active snapshot.  last_online remains useful for
    // "offline for" history, but no longer keeps a disconnected client green for ten minutes.
    const offline = db.prepare(`SELECT id, name, barangay, last_online, monitor_checked_at,
        (julianday('now','localtime')-julianday(last_online))*1440.0 AS mins_off
      FROM clients WHERE status='active' AND pppoe_username IS NOT NULL AND pppoe_username!=''
        AND monitor_online=0
      ORDER BY mins_off DESC`).all();
    const byArea = {};
    for (const o of offline) { const a = o.barangay || '(no area)'; byArea[a] = (byArea[a] || 0) + 1; }
    const devicesRaw = db.prepare(`SELECT d.id,d.name,d.type,d.ip,d.area,d.status,d.latency_ms,d.consecutive_fails,d.consecutive_successes,d.last_up,d.last_change,d.checked_at,d.vendo_seen_at,d.active_users,d.check_source,d.parent_id,d.down_reason,d.mac,d.gps_lat,d.gps_lng,d.alerting,
        d.maintenance_until,d.maintenance_note,d.maintenance_by,
        p.name AS parent_name,
        vm.id AS vendo_machine_id, vm.partner_name AS seller_name, vm.partner_contact AS seller_contact, vm.esp_last_seen,
        (SELECT t.id       FROM tickets t WHERE t.source='auto-device' AND t.target_type='device' AND t.target_id=d.id AND t.status NOT IN ('completed','cancelled','resolved','closed') ORDER BY t.id DESC LIMIT 1) AS open_ticket_id,
        (SELECT t.ticket_no FROM tickets t WHERE t.source='auto-device' AND t.target_type='device' AND t.target_id=d.id AND t.status NOT IN ('completed','cancelled','resolved','closed') ORDER BY t.id DESC LIMIT 1) AS open_ticket_no
        FROM network_devices d LEFT JOIN network_devices p ON d.parent_id=p.id
        LEFT JOIN vendo_machines vm ON vm.id=(SELECT v.id FROM vendo_machines v WHERE v.network_device_id=d.id OR (d.mac IS NOT NULL AND UPPER(REPLACE(REPLACE(REPLACE(v.mac,':',''),'-',''),'.',''))=UPPER(REPLACE(REPLACE(REPLACE(d.mac,':',''),'-',''),'.',''))) OR UPPER(TRIM(v.name))=UPPER(TRIM(d.name)) ORDER BY CASE WHEN v.network_device_id=d.id THEN 0 WHEN v.mac IS NOT NULL THEN 1 ELSE 2 END,v.id LIMIT 1)
      WHERE d.enabled=1 ORDER BY d.status='down' DESC, d.name`).all();
    const devices = devicesRaw.map(decorateDevice);
    const events = db.prepare(`SELECT ne.*, t.status AS ticket_status, t.subject AS ticket_subject,
        CASE WHEN t.subject LIKE 'GRID POWER OUTAGE%' THEN 1 ELSE 0 END AS is_power
      FROM network_events ne LEFT JOIN tickets t ON t.id=ne.ticket_id
      WHERE ne.status='open' ORDER BY ne.id DESC`).all();
    const recent = db.prepare("SELECT * FROM network_events ORDER BY id DESC LIMIT 20").all();
    const sources = {
      pppoe: sourceState('pppoe', 90),
      kitifi: sourceState('kitifi', 90),
      devices: sourceState('devices', 150),
    };
    res.json({
      server_time: localDateTimeStr(),
      sources,
      config: cfg(),
      clients: { active: activeClients, online: onlineClients, offline: offline.length,
        unknown: Math.max(0, activeClients - onlineClients - offline.length), checked_at: sources.pppoe.checked_at,
        offline_in_outage: one('SELECT COUNT(*) c FROM clients WHERE outage_event_id IS NOT NULL') },
      offline_by_area: Object.entries(byArea).map(([area, count]) => ({ area, count })).sort((a, b) => b.count - a.count),
      offline_clients: offline.slice(0, 100),
      devices,
      devices_down: devices.filter(d => d.status === 'down').length,
      /* When the device sweep last actually ran. The Devices tab had no way to tell fresh
       * results from frozen ones, so a job that had not fired in 100 minutes still rendered
       * as a live board — 35 machines reported "offline" that were fine. Surfacing the age
       * lets the UI say "checked 2h ago" instead of quietly implying "checked just now". */
      devices_checked_at: (() => { try {
        const r = db.prepare("SELECT MAX(checked_at) c FROM network_devices WHERE enabled=1").get();
        return r ? r.c : null; } catch (_) { return null; } })(),
      // Nav-badge "problems" exclude monitor-only devices (e.g. coin boxes off at night).
      devices_down_alerting: devices.filter(d => d.live_state === 'offline' && d.alerting !== 0).length,
      identity: {
        vendo_total: devices.filter(d => d.type === 'vendo').length,
        kitifi_linked: devices.filter(d => d.type === 'vendo' && d.mac).length,
        missing_identity: devices.filter(d => d.type === 'vendo' && !d.mac).length,
        register_unlinked: one("SELECT COUNT(*) c FROM vendo_machines WHERE network_device_id IS NULL"),
      },
      open_events: events,
      recent_events: recent,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/stream', (req, res) => {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders && res.flushHeaders();
  res.write('retry: 3000\n');
  res.write(`event: ready\ndata: ${JSON.stringify({ at: localDateTimeStr() })}\n\n`);
  const send = payload => { try { res.write(`event: monitor\ndata: ${JSON.stringify(payload)}\n\n`); } catch (_) {} };
  liveEvents.bus.on('monitoring', send);
  const keepalive = setInterval(() => { try { res.write(': keepalive\n\n'); } catch (_) {} }, 20000);
  req.on('close', () => { clearInterval(keepalive); liveEvents.bus.off('monitoring', send); });
});

router.get('/reliability', (req, res) => {
  try {
    const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 7));
    const since = `-${days} days`;
    const summary = db.prepare(`SELECT source,COUNT(*) samples,
        ROUND(AVG(CASE WHEN total>0 THEN online*100.0/total END),2) availability_pct,
        MAX(captured_at) last_sample
      FROM monitor_samples WHERE captured_at>=datetime('now','localtime',?) GROUP BY source ORDER BY source`).all(since);
    const series = db.prepare(`SELECT source,strftime('%Y-%m-%d %H:00',captured_at) bucket,
        ROUND(AVG(CASE WHEN total>0 THEN online*100.0/total END),2) availability_pct,
        ROUND(AVG(online),1) online,ROUND(AVG(offline),1) offline
      FROM monitor_samples WHERE captured_at>=datetime('now','localtime',?)
      GROUP BY source,bucket ORDER BY bucket`).all(since);
    const flapping = db.prepare(`SELECT d.id,d.name,d.type,d.area,COUNT(*) transitions,MAX(t.changed_at) last_change
      FROM network_device_transitions t JOIN network_devices d ON d.id=t.device_id
      WHERE t.changed_at>=datetime('now','localtime',?) GROUP BY d.id HAVING COUNT(*)>=2
      ORDER BY transitions DESC,last_change DESC LIMIT 20`).all(since);
    const transitions = db.prepare(`SELECT t.*,d.name,d.type,d.area FROM network_device_transitions t
      JOIN network_devices d ON d.id=t.device_id WHERE t.changed_at>=datetime('now','localtime',?)
      ORDER BY t.id DESC LIMIT 100`).all(since);
    res.json({ days, summary, series, flapping, transitions,
      note: 'Availability history begins when enhanced monitoring was enabled; older time is not inferred.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/devices/:id(\\d+)/history', (req, res) => {
  try {
    const device = db.prepare('SELECT * FROM network_devices WHERE id=?').get(req.params.id);
    if (!device) return res.status(404).json({ error: 'Device not found' });
    const transitions = db.prepare('SELECT * FROM network_device_transitions WHERE device_id=? ORDER BY id DESC LIMIT 100').all(device.id);
    const events = db.prepare("SELECT * FROM network_events WHERE kind='device_down' AND target=? ORDER BY id DESC LIMIT 50").all(device.name);
    res.json({ device: decorateDevice(device), transitions, events });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/devices/:id(\\d+)/maintenance', (req, res) => {
  try {
    const d = db.prepare('SELECT * FROM network_devices WHERE id=?').get(req.params.id);
    if (!d) return res.status(404).json({ error: 'Device not found' });
    const b = req.body || {}, actor = (req.user && req.user.username) || 'Staff';
    const minutes = Math.max(0, Math.min(7 * 24 * 60, parseInt(b.minutes, 10) || 0));
    if (!minutes) {
      db.prepare("UPDATE network_devices SET maintenance_until=NULL,maintenance_note=NULL,maintenance_by=NULL,status=CASE WHEN down_reason='maintenance' THEN 'unknown' ELSE status END,down_reason=CASE WHEN down_reason='maintenance' THEN NULL ELSE down_reason END,consecutive_fails=0,consecutive_successes=0 WHERE id=?").run(d.id);
      broadcastMonitor('maintenance');
      return res.json({ ok: true, active: false });
    }
    const note = String(b.note || '').trim();
    if (note.length < 3) return res.status(400).json({ error: 'Add a maintenance reason of at least 3 characters' });
    db.prepare("UPDATE network_devices SET maintenance_until=datetime('now','localtime',?),maintenance_note=?,maintenance_by=? WHERE id=?")
      .run(`+${minutes} minutes`, note.slice(0, 300), actor, d.id);
    broadcastMonitor('maintenance');
    res.json({ ok: true, active: true, maintenance_until: db.prepare('SELECT maintenance_until FROM network_devices WHERE id=?').get(d.id).maintenance_until });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function identityReconciliation(apply) {
  const norm = s => String(s || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  const devs = db.prepare("SELECT * FROM network_devices WHERE type='vendo'").all();
  const macDevs = devs.filter(d => d.mac);
  const macByKey = new Map(macDevs.map(d => [String(d.mac).replace(/[^A-Fa-f0-9]/g, '').toUpperCase(), d]));
  const named = new Map();
  for (const d of macDevs) { const k = norm(d.name); if (!named.has(k)) named.set(k, []); named.get(k).push(d); }
  const duplicateDevices = [];
  for (const d of devs.filter(x => !x.mac && x.enabled)) {
    const c = named.get(norm(d.name)) || [];
    if (c.length === 1) duplicateDevices.push({ duplicate_id: d.id, duplicate_name: d.name, target_id: c[0].id, target_mac: c[0].mac, safe: !d.ticket_id });
  }
  const register = db.prepare('SELECT id,name,mac,network_device_id FROM vendo_machines').all();
  const registerLinks = [];
  for (const m of register) {
    if (m.network_device_id && devs.some(d => d.id === m.network_device_id)) continue;
    const mk = String(m.mac || '').replace(/[^A-Fa-f0-9]/g, '').toUpperCase();
    let target = mk && macByKey.get(mk);
    if (!target) { const c = named.get(norm(m.name)) || []; if (c.length === 1) target = c[0]; }
    if (target) registerLinks.push({ machine_id: m.id, machine_name: m.name, target_id: target.id, target_mac: target.mac });
  }
  let linked = 0, disabledDuplicates = 0;
  if (apply) db.transaction(() => {
    const link = db.prepare("UPDATE vendo_machines SET network_device_id=?,mac=CASE WHEN mac IS NULL OR mac='' THEN ? ELSE mac END WHERE id=?");
    for (const x of registerLinks) linked += link.run(x.target_id, x.target_mac, x.machine_id).changes;
    const disable = db.prepare("UPDATE network_devices SET enabled=0,notes=TRIM(COALESCE(notes,'')||' Merged with Kitifi device #'||?) WHERE id=? AND ticket_id IS NULL");
    for (const x of duplicateDevices.filter(x => x.safe)) {
      db.prepare('UPDATE vendo_machines SET network_device_id=? WHERE network_device_id=?').run(x.target_id, x.duplicate_id);
      disabledDuplicates += disable.run(x.target_id, x.duplicate_id).changes;
    }
  })();
  return { apply: !!apply, register_links: registerLinks, duplicate_devices: duplicateDevices, linked, disabled_duplicates: disabledDuplicates,
    remaining_macless: db.prepare("SELECT COUNT(*) c FROM network_devices WHERE type='vendo' AND enabled=1 AND (mac IS NULL OR mac='')").get().c };
}
router.post('/kitifi/reconcile', (req, res) => {
  try { const out = identityReconciliation(!!(req.body && req.body.apply)); if (out.apply) broadcastMonitor('identity'); res.json({ ok: true, ...out }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// Devices CRUD
router.get('/devices', (req, res) => { try { res.json(db.prepare('SELECT * FROM network_devices ORDER BY name').all()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/devices', (req, res) => {
  try {
    const b = req.body || {};
    if (!b.name || !b.ip) return res.status(400).json({ error: 'name and ip are required' });
    const r = db.prepare("INSERT INTO network_devices (name,type,ip,area,enabled,notes,parent_id,alerting) VALUES (?,?,?,?,?,?,?,?)")
      .run(String(b.name).trim(), ['router', 'olt', 'switch', 'uplink', 'ap', 'vendo', 'other'].includes(b.type) ? b.type : 'other', String(b.ip).trim(), b.area || null, b.enabled === false ? 0 : 1, b.notes || null, b.parent_id ? +b.parent_id : null, b.alerting === false || b.alerting === 0 ? 0 : 1);
    res.json({ ok: true, id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/devices/:id(\\d+)', (req, res) => {
  try {
    const d = db.prepare('SELECT * FROM network_devices WHERE id=?').get(req.params.id);
    if (!d) return res.status(404).json({ error: 'Device not found' });
    const b = req.body || {};
    // guard against a device being its own parent (trivial loop); deeper loops are bounded in the monitor.
    const parent = b.parent_id !== undefined ? (b.parent_id && +b.parent_id !== d.id ? +b.parent_id : null) : d.parent_id;
    const newName = b.name != null ? String(b.name).trim() : d.name;
    // A manual rename locks the name so the Kitifi sync won't revert it.
    const nameLocked = (b.name != null && newName !== d.name) ? 1 : (d.name_locked || 0);
    const alerting = b.alerting !== undefined ? (b.alerting === false || b.alerting === 0 ? 0 : 1) : (d.alerting != null ? d.alerting : 1);
    db.prepare("UPDATE network_devices SET name=?, type=?, ip=?, area=?, enabled=?, notes=?, parent_id=?, name_locked=?, alerting=? WHERE id=?")
      .run(newName, ['router', 'olt', 'switch', 'uplink', 'ap', 'vendo', 'other'].includes(b.type) ? b.type : d.type,
           b.ip != null ? String(b.ip).trim() : d.ip, b.area !== undefined ? b.area : d.area, b.enabled === false ? 0 : (b.enabled === true ? 1 : d.enabled), b.notes !== undefined ? b.notes : d.notes, parent, nameLocked, alerting, d.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/devices/:id(\\d+)', (req, res) => { try { db.prepare('DELETE FROM network_devices WHERE id=?').run(req.params.id); res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); } });
// Bulk import — paste a list from a vendo/other dashboard. Accepts `rows` (array of
// {name, ip, type, area}) OR `text` (one device per line: any format that contains a name
// and an IPv4, e.g. "Vendo-Palinta 172.16.30.5", "Vendo 3, 172.16.30.7, Palinta", CSV, TSV).
// Skips lines with no IPv4 and devices whose IP already exists. Default type = 'vendo'.
router.post('/devices/import', (req, res) => {
  try {
    const b = req.body || {};
    const IPV4 = /\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/;
    let rows = [];
    if (Array.isArray(b.rows)) rows = b.rows;
    else if (typeof b.text === 'string') {
      for (const raw of b.text.split(/\r?\n/)) {
        const line = raw.trim(); if (!line) continue;
        const ipm = IPV4.exec(line); if (!ipm) { rows.push({ _noip: line }); continue; }
        const ip = ipm[1];
        // name = the text before the IP (strip trailing separators); fallback to text after.
        let name = line.slice(0, ipm.index).trim().replace(/[,;\t|]+$/, '').trim();
        const after = line.slice(ipm.index + ip.length).replace(/^[,;\t|]+/, '').trim();
        if (!name) name = after || ip;
        // area = a remaining comma/tab field after the IP, if any
        const area = after && after !== name ? after.split(/[,\t|]/)[0].trim() || null : null;
        rows.push({ name, ip, area });
      }
    }
    const defType = ['router', 'olt', 'switch', 'uplink', 'ap', 'vendo', 'other'].includes(b.type) ? b.type : 'vendo';
    res.json({ ok: true, ...applyDeviceSync(rows, defType, b.area || null) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Shared upsert-sync: given rows [{name, ip, area, type?}], insert new devices, update changed
// name/area/mac/gps on existing ones, dedup within the batch, and report devices of `defType`
// that were NOT in the batch (removed upstream). Used by paste-import AND the Kitifi auto-sync.
//
// opts.keyBy: 'ip' (default) matches existing devices by IP — right for paste lists with no MAC.
// 'mac' matches by MAC (the stable identity) and CORRECTS the IP in place — vendo IPs are
// dynamic (DHCP), so keying by IP would duplicate a machine every time its lease changes.
function applyDeviceSync(rows, defType, defArea, opts = {}) {
  const keyByMac = opts.keyBy === 'mac';
  const IPV4 = /\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/;
  const all = db.prepare('SELECT id,ip,name,area,type,mac,gps_lat,gps_lng,name_locked,sales_total,sales_current FROM network_devices').all();
  const byIp = new Map(all.map(r => [r.ip, r]));
  const byMac = new Map(all.filter(r => r.mac).map(r => [String(r.mac).toUpperCase(), r]));
  const normName = s => String(s || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  const byName = new Map();
  for (const row of all.filter(x => x.type === defType && !x.mac)) {
    const k = normName(row.name); if (!k) continue;
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(row);
  }
  const ins = db.prepare("INSERT INTO network_devices (name,type,ip,area,mac,gps_lat,gps_lng,sales_total,sales_current,enabled) VALUES (?,?,?,?,?,?,?,?,?,1)");
  // COALESCE keeps existing mac/gps when a source (e.g. paste-import) doesn't supply them.
  const upd    = db.prepare("UPDATE network_devices SET name=?, area=?, mac=COALESCE(?,mac), gps_lat=COALESCE(?,gps_lat), gps_lng=COALESCE(?,gps_lng), sales_total=COALESCE(?,sales_total), sales_current=COALESCE(?,sales_current) WHERE id=?");
  // MAC-keyed path also writes the current IP (the whole point — keep IP details correct).
  // name is preserved when name_locked=1 (operator renamed it to the real partner name).
  const updMac = db.prepare("UPDATE network_devices SET name=CASE WHEN name_locked=1 THEN name ELSE ? END, area=?, ip=?, mac=COALESCE(?,mac), gps_lat=COALESCE(?,gps_lat), gps_lng=COALESCE(?,gps_lng), sales_total=COALESCE(?,sales_total), sales_current=COALESCE(?,sales_current) WHERE id=?");
  let added = 0, adopted = 0, updated = 0, unchanged = 0; const noip = [];
  const seenIps = new Set(), seenIds = new Set();
  for (const r of rows) {
    if (r && r._noip) { noip.push(r._noip); continue; }
    if (!r || !r.ip || !IPV4.test(r.ip)) { noip.push((r && r.name) || '(unnamed)'); continue; }
    const name = String(r.name || r.ip).slice(0, 80);
    const area = r.area || defArea || null;
    const mac = r.mac ? String(r.mac).toUpperCase() : null;
    const lat = (r.gps_lat != null ? r.gps_lat : null), lng = (r.gps_lng != null ? r.gps_lng : null);
    const salesTotal = r.sales_total != null && isFinite(+r.sales_total) ? +r.sales_total : null;
    const salesCurrent = r.sales_current != null && isFinite(+r.sales_current) ? +r.sales_current : null;
    // Prefer MAC match (stable) when requested; otherwise match by IP.
    let ex = (keyByMac && mac && byMac.has(mac)) ? byMac.get(mac) : byIp.get(r.ip);
    // Safely adopt a legacy MAC-less device when the Kitifi name is an exact unique match.
    // Ambiguous names are intentionally left alone and surfaced in the reconciliation report.
    if (!ex && keyByMac && mac) {
      const candidates = byName.get(normName(name)) || [];
      if (candidates.length === 1 && !seenIds.has(candidates[0].id)) { ex = candidates[0]; adopted++; }
    }
    if (ex && seenIds.has(ex.id)) { unchanged++; continue; }     // same device twice in one batch
    if (!ex) {
      if (seenIps.has(r.ip)) { unchanged++; continue; }          // same fresh IP twice in one batch
      const info = ins.run(name, ['router', 'olt', 'switch', 'uplink', 'ap', 'vendo', 'other'].includes(r.type) ? r.type : defType, r.ip, area, mac, lat, lng, salesTotal, salesCurrent);
      const rec = { id: info.lastInsertRowid, ip: r.ip, name, area, mac, gps_lat: lat, gps_lng: lng, sales_total: salesTotal, sales_current: salesCurrent };
      byIp.set(r.ip, rec); if (mac) byMac.set(mac, rec); seenIds.add(rec.id); added++;
    } else {
      const ipChanged = keyByMac && ex.ip !== r.ip;
      const nameChanged = !ex.name_locked && ex.name !== name;   // locked names are never "changed" by the sync
      const changed = nameChanged || (ex.area || null) !== area
        || (mac && ex.mac !== mac) || (lat != null && ex.gps_lat !== lat) || (lng != null && ex.gps_lng !== lng)
        || (salesTotal != null && (ex.sales_total == null || +ex.sales_total !== salesTotal))
        || (salesCurrent != null && (ex.sales_current == null || +ex.sales_current !== salesCurrent)) || ipChanged;
      if (changed) {
        if (keyByMac) updMac.run(name, area, r.ip, mac, lat, lng, salesTotal, salesCurrent, ex.id);
        else          upd.run(name, area, mac, lat, lng, salesTotal, salesCurrent, ex.id);
        ex.ip = r.ip; ex.mac = mac || ex.mac;
        if (salesTotal != null) ex.sales_total = salesTotal;
        if (salesCurrent != null) ex.sales_current = salesCurrent;
        updated++;
      } else unchanged++;
      byIp.set(r.ip, ex); if (mac) byMac.set(mac, ex); seenIds.add(ex.id);
    }
    seenIps.add(r.ip);
  }
  // Missing-detection is scoped to whichever set this sync is authoritative over, so the two
  // sources never reconcile away each other's devices:
  //   • MAC-keyed (Kitifi auto-sync): only MAC-carrying devices. MAC-less vendo devices were
  //     added manually (paste/UI) and must survive, otherwise every 5-min Kitifi sync wipes them.
  //   • IP-keyed (paste import): only MAC-less devices. A manual paste isn't authoritative over
  //     the auto-synced (MAC-carrying) fleet, but IS over the devices it manages by IP.
  const missing = db.prepare(
    "SELECT id,name,ip FROM network_devices WHERE type=? AND " +
    (keyByMac ? "mac IS NOT NULL AND mac<>''" : "(mac IS NULL OR mac='')")
  ).all(defType).filter(d => !seenIds.has(d.id));
  return { added, adopted, updated, unchanged, no_ip: noip.length, no_ip_lines: noip.slice(0, 20),
    missing: missing.map(d => ({ id: d.id, name: d.name, ip: d.ip })), missing_count: missing.length };
}

// ── Kitifi vendo-platform auto-sync ───────────────────────────────────────────
// Kitifi (AdminLTE PHP panel) has no public API. Its login is POST <base>/api/login
// {username,password} (JSON) → session cookie; the vendo grid is a server-side DataTables
// POST to <base>/api/pages/home.php. We log in server-side (billing box can reach Kitifi),
// fetch the full list, and upsert into monitoring. Credentials live in settings, entered in
// the app — NOT in code. Fragile by nature (undocumented) so every step reports clearly.
const kitifiCfg = () => ({
  base: (setting('kitifi_url', '') || '').replace(/\/+$/, ''),   // e.g. http://10.0.0.4/admin
  user: setting('kitifi_user', ''),
  pass: secretSetting('kitifi_pass'),
  enabled: setting('kitifi_sync_enabled', '0') === '1',
  context: setting('kitifi_context', 'vendo'),                   // the ?home= / page context
});
let kitifiSession = { key: '', cookie: '', expiresAt: 0, failures: 0, backoffUntil: 0 };
function kitifiSessionKey(c) { return `${c.base}\n${c.user}\n${c.context}`; }
function resetKitifiSession() { kitifiSession = { key: '', cookie: '', expiresAt: 0, failures: 0, backoffUntil: 0 }; }
async function kitifiLogin(cfg) {
  const ms = 12000;
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(cfg.base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: cfg.user, password: cfg.pass }), redirect: 'manual', signal: ac.signal });
    const setCookie = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')].filter(Boolean));
    const cookie = setCookie.map(c => String(c).split(';')[0]).join('; ');
    let body = null; try { body = await r.json(); } catch (_) {}
    return { ok: r.status < 400 && cookie && !(body && body.status === false), status: r.status, cookie, body };
  } catch (e) {
    // Translate the opaque AbortError ("This operation was aborted") into a clear timeout.
    if (e.name === 'AbortError') { const err = new Error('Kitifi login timed out after ' + ms + 'ms (' + cfg.base + ' slow or unreachable)'); err.timeout = true; throw err; }
    throw new Error('Kitifi login request failed: ' + e.message);
  } finally { clearTimeout(t); }
}
async function kitifiCookie(cfg, force) {
  const key = kitifiSessionKey(cfg);
  if (!force && kitifiSession.key === key && kitifiSession.cookie && kitifiSession.expiresAt > Date.now())
    return { cookie: kitifiSession.cookie, reused: true };
  const login = await kitifiLogin(cfg);
  if (!login.ok) throw new Error('Kitifi login failed (HTTP ' + login.status + ')');
  kitifiSession.key = key;
  kitifiSession.cookie = login.cookie;
  kitifiSession.expiresAt = Date.now() + 20 * 60 * 1000;
  return { cookie: login.cookie, reused: false, status: login.status };
}
// DataTables server-side fetch of the vendo grid. home.php selects the grid from the POST
// body param `page=<context>` (verified: page=vendo returns the full list). Returns
// { rows, raw } for diagnostics.
async function kitifiFetchVendos(cfg, cookie) {
  const params = new URLSearchParams();
  params.set('page', cfg.context);   // ← the context selector Kitifi's home.php reads
  params.set('draw', '1'); params.set('start', '0'); params.set('length', '2000');
  params.set('search[value]', ''); params.set('order[0][column]', '0'); params.set('order[0][dir]', 'asc');
  const ms = 25000;   // the grid pulls the whole fleet (100s of rows) from a slow PHP panel
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms);
  let text;
  try {
    const r = await fetch(cfg.base + '/api/pages/home.php', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest', Cookie: cookie, Referer: cfg.base + '/?home=' + cfg.context },
      body: params, signal: ac.signal });
    text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (_) {}
    const strip = s => String(s == null ? '' : s).replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();
    const IPV4 = /\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/;
    const rows = [];
    const num = v => { const n = parseFloat(v); return isFinite(n) && Math.abs(n) > 0.0001 ? n : null; };  // coordinates/latency: skip empty zero
    const money = v => { const n = parseFloat(v); return isFinite(n) ? n : null; }; // sales zero is meaningful after coins-out
    if (json && Array.isArray(json.data)) {
      // Kitifi returns objects with named columns (name/ip/mac/server/location/latitude/longitude).
      for (const row of json.data) {
        const ipRaw = strip(row.ip);
        if (!IPV4.test(ipRaw)) continue;
        const loc = strip(row.location);
        const area = loc ? (loc.replace(/\(.*?\)/g, '').split(',')[0].trim() || null) : null;
        const mac = strip(row.mac); const macClean = /^[0-9A-Fa-f:]{17}$/.test(mac) ? mac.toUpperCase() : null;
        const int = v => { const n = parseInt(v, 10); return isFinite(n) ? n : null; };
        // Live Kitifi calls this primary key `row_id`; older/test builds used `id`.
        rows.push({ kitifi_id: int(row.row_id ?? row.id), name: strip(row.name) || strip(row.server) || ipRaw, ip: IPV4.exec(ipRaw)[1], area,
          mac: macClean, gps_lat: num(row.latitude), gps_lng: num(row.longitude),
          sales_total: money(row.total_sales_value), sales_current: money(row.current_sales_value),
          active_users: int(row.active_user_value), vendo_seen_at: strip(row.last_seen) || null,
          // Kitifi's OWN per-machine heartbeat: last_seen_value is the epoch the box last checked
          // in to Kitifi, latency_value its ping time from Kitifi's vantage. This is the real
          // liveness signal (Kitifi sits on the vendo VLANs and monitors every box) — we persist
          // and use it so a NAT'd machine we can't ping doesn't read "down" while Kitifi saw it
          // seconds ago. NB: status_value (0/1/2) is NOT online/offline — both 1 and 2 are online.
          seen_epoch: int(row.last_seen_value), latency: num(row.latency_value) });
      }
    }
    return { rows, status: r.status, authFailed: r.status === 401 || r.status === 403 || /login|sign\s*in/i.test(String(r.url || '')),
      recordsTotal: json && (json.iTotalRecords || json.recordsTotal), raw: text.slice(0, 400) };
  } catch (e) {
    if (e.name === 'AbortError') { const err = new Error('Kitifi grid fetch timed out after ' + ms + 'ms (' + cfg.base + ' slow or unreachable)'); err.timeout = true; throw err; }
    throw new Error('Kitifi grid fetch failed: ' + e.message);
  } finally { clearTimeout(t); }
}

function normalizedMac(value) { return String(value || '').replace(/[^0-9a-f]/gi, '').toUpperCase(); }

// Perform the same "Reset Sales" operation as Kitifi's own vendo page, then refetch the grid and
// prove that Current Sales is zero.  The caller deliberately records approval independently: a
// slow/unavailable Kitifi panel must be an auditable reset failure, never a lost cash collection.
async function resetKitifiSalesByMac(mac) {
  const wanted = normalizedMac(mac);
  if (!wanted) return { ok: false, status: 'not_linked', error: 'Vendo machine has no Kitifi MAC link.' };
  const cfg = kitifiCfg();
  if (!cfg.base || !cfg.user || !cfg.pass) return { ok: false, status: 'not_configured', error: 'Kitifi connection is not configured.' };

  let cookie;
  try { cookie = (await kitifiCookie(cfg, false)).cookie; }
  catch (e) { return { ok: false, status: 'failed', error: e.message }; }

  let fetched;
  try {
    fetched = await kitifiFetchVendos(cfg, cookie);
    if (fetched.authFailed) {
      resetKitifiSession();
      cookie = (await kitifiCookie(cfg, true)).cookie;
      fetched = await kitifiFetchVendos(cfg, cookie);
    }
  } catch (e) { return { ok: false, status: 'failed', error: e.message }; }

  const row = fetched.rows.find(r => normalizedMac(r.mac) === wanted);
  if (!row) return { ok: false, status: 'not_found', error: 'Machine MAC was not found in Kitifi.' };
  if (!Number.isInteger(row.kitifi_id) || row.kitifi_id < 1)
    return { ok: false, status: 'failed', error: 'Kitifi did not return a valid machine row ID.' };
  const before = row.sales_current != null ? +row.sales_current : null;
  const total = row.sales_total != null ? +row.sales_total : null;
  if (before == null) return { ok: false, status: 'failed', total, error: 'Kitifi did not return Current Sales for this machine.' };
  if (Math.abs(before) < 0.005) {
    try { db.prepare("UPDATE network_devices SET sales_current=0,sales_total=COALESCE(?,sales_total) WHERE type='vendo' AND UPPER(REPLACE(REPLACE(REPLACE(mac,':',''),'-',''),'.',''))=?").run(total, wanted); } catch (_) {}
    return { ok: true, status: 'already_zero', before: 0, after: 0, total };
  }

  const ms = 15000;
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), ms);
  try {
    const response = await fetch(cfg.base + '/api/pages/home.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', Cookie: cookie, Referer: cfg.base + '/?home=' + cfg.context },
      // Match Kitifi's own per-machine Reset Sales button. `coinsout` was accepted with a
      // success-shaped response by some builds but did not clear Current Sales; the live panel
      // uses `resetsalespervendo`, which is also what our verified maintenance script uses.
      body: JSON.stringify({ id: row.kitifi_id, name: row.name, action: 'resetsalespervendo' }),
      signal: ac.signal,
    });
    const text = await response.text();
    let payload = null; try { payload = JSON.parse(text); } catch (_) {}
    if (!response.ok || (payload && (payload.status === false || payload.success === false))) {
      return { ok: false, status: 'failed', before, total,
        error: (payload && (payload.message || payload.error)) || `Kitifi reset returned HTTP ${response.status}.` };
    }
  } catch (e) {
    return { ok: false, status: 'failed', before, total,
      error: e.name === 'AbortError' ? `Kitifi reset timed out after ${ms}ms.` : 'Kitifi reset request failed: ' + e.message };
  } finally { clearTimeout(timer); }

  try {
    const verify = await kitifiFetchVendos(cfg, cookie);
    const afterRow = verify.rows.find(r => normalizedMac(r.mac) === wanted);
    const after = afterRow && afterRow.sales_current != null ? +afterRow.sales_current : null;
    if (after == null || Math.abs(after) >= 0.005) {
      return { ok: false, status: 'unverified', before, after, total,
        error: after == null ? 'Kitifi reset could not be verified.' : `Kitifi Current Sales is still ${after.toFixed(2)} after reset.` };
    }
    try { db.prepare("UPDATE network_devices SET sales_current=0,sales_total=COALESCE(?,sales_total) WHERE type='vendo' AND UPPER(REPLACE(REPLACE(REPLACE(mac,':',''),'-',''),'.',''))=?").run(afterRow.sales_total, wanted); } catch (_) {}
    return { ok: true, status: 'reset', before, after: 0, total: afterRow.sales_total != null ? +afterRow.sales_total : total };
  } catch (e) {
    return { ok: false, status: 'unverified', before, total, error: 'Kitifi reset was sent but verification failed: ' + e.message };
  }
}
async function syncFromKitifiOnce() {
  const cfg = kitifiCfg();
  if (!cfg.enabled) return 'Kitifi sync disabled';
  if (!cfg.base || !cfg.user || !cfg.pass) return 'Kitifi not configured';
  if (kitifiSession.backoffUntil > Date.now()) {
    const wait = Math.max(1, Math.ceil((kitifiSession.backoffUntil - Date.now()) / 1000));
    return `Kitifi temporarily backing off after repeated failures · retry in ${wait}s`;
  }
  // Kitifi is an undocumented PHP panel reached over the LAN — a single slow response shouldn't
  // fail the whole 5-minute run, so retry once on a timeout before giving up.
  let fetched, lastErr = null, reused = false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const session = await kitifiCookie(cfg, attempt > 1);
      reused = session.reused;
      fetched = await kitifiFetchVendos(cfg, session.cookie);
      if (fetched.authFailed) { resetKitifiSession(); throw Object.assign(new Error('Kitifi session expired'), { auth: true }); }
      lastErr = null; break;
    } catch (e) { lastErr = e; if ((e.timeout || e.auth) && attempt < 2) continue; break; }
  }
  if (lastErr) {
    kitifiSession.failures++;
    kitifiSession.backoffUntil = Date.now() + Math.min(5 * 60 * 1000, 15000 * Math.pow(2, Math.min(kitifiSession.failures - 1, 5)));
    throw lastErr;
  }
  kitifiSession.failures = 0; kitifiSession.backoffUntil = 0;
  if (!fetched.rows.length) throw new Error('Kitifi returned no vendo rows (HTTP ' + fetched.status + ') — check the context param');
  const r = applyDeviceSync(fetched.rows, 'vendo', null, { keyBy: 'mac' });   // MAC = stable identity; IP is dynamic
  // Relay counter telemetry to the Vendo module (it owns all sales data; we just pass it through).
  try { require('./vendo').recordKitifiTelemetry(fetched.rows); } catch (_) {}
  // Persist each machine's Kitifi heartbeat onto its device row. vendo_seen_at is the machine's
  // OWN last check-in (from Kitifi's last_seen), normalised to the app's 'YYYY-MM-DD HH:MM:SS' so
  // datetime() comparisons work — NOT our scrape time. deviceMonitor reads this as the vendo
  // liveness signal (see vendoHeartbeat): a fresh heartbeat means the box is up even when the
  // billing server can't route to its NAT'd 10.x IP. Without this every such box read "down" while
  // Kitifi saw it seconds ago. active_users/latency are refreshed for the dashboard at the same
  // time. Stamp source/status here too: waiting for the separate ping sweep made a successful
  // ten-second Kitifi scrape look stale on the Vendo screen.
  let recoveredTickets = 0, openedTickets = 0;
  try {
    const setHb = db.prepare(`UPDATE network_devices SET
      vendo_seen_at=COALESCE(?,vendo_seen_at), active_users=?, latency_ms=COALESCE(?,latency_ms), checked_at=?, check_source='kitifi',
      status=?, last_up=CASE WHEN ?='up' THEN ? ELSE last_up END,
      last_change=CASE WHEN status<>? THEN ? ELSE last_change END,
      down_reason=CASE WHEN ?='down' THEN 'kitifi-stale' ELSE NULL END
      WHERE mac=? AND type='vendo'`);
    let hb = 0;
    db.transaction(rows => {
      for (const row of rows) {
        if (!row.mac) continue;
        const now = localDateTimeStr();
        const seen = row.seen_epoch ? localDateTimeStr(new Date(row.seen_epoch * 1000)) : null;
        const state = row.seen_epoch && (Date.now() / 1000 - row.seen_epoch) <= 15 * 60 ? 'up' : 'down';
        setHb.run(seen, row.active_users != null ? row.active_users : 0,
          row.latency != null ? row.latency : null, now, state, state, now, state, now, state, row.mac);
        hb++;
      }
    })(fetched.rows);

    // Kitifi runs every ten seconds and writes the live status before the 60-second ping sweep.
    // Close the exact machine's system outage here so that update cannot hide the transition
    // from deviceMonitor and leave a recovered Vendo ticket open for another minute (or forever).
    const findDevice = db.prepare(`SELECT * FROM network_devices WHERE type='vendo'
      AND UPPER(REPLACE(REPLACE(REPLACE(mac,':',''),'-',''),'.',''))=? LIMIT 1`);
    const tickets = require('./tickets');
    const allDevices = db.prepare('SELECT id,name,parent_id,status FROM network_devices WHERE enabled=1').all();
    const byId = Object.fromEntries(allDevices.map(d => [d.id, d]));
    const parentDown = device => {
      let parent = device.parent_id, guard = 0;
      while (parent && byId[parent] && guard++ < 20) {
        if (byId[parent].status === 'down') return byId[parent].name;
        parent = byId[parent].parent_id;
      }
      return null;
    };
    const outageOpen = massOutageOpen();
    for (const row of fetched.rows) {
      if (!row.mac) continue;
      const key = String(row.mac).toUpperCase().replace(/[:.\-]/g, '');
      const device = findDevice.get(key);
      if (!device) continue;
      const fresh = row.seen_epoch && (Date.now() / 1000 - row.seen_epoch) <= 15 * 60;
      if (fresh) {
        recoveredTickets += tickets.autoCloseRecoveredDevice
          ? tickets.autoCloseRecoveredDevice(device.id, 'Vendo online heartbeat confirmed by Kitifi.') : 0;
        db.prepare("UPDATE network_events SET status='resolved',resolved_at=? WHERE kind='device_down' AND target=? AND status='open'")
          .run(localDateTimeStr(), device.name);
        continue;
      }

      // A missing heartbeat or one older than 15 minutes is already a sustained failure; do not
      // wait for the minute ping sweep, which cannot reliably reach NAT'd Vendo VLAN devices.
      // Suppress the same cases as deviceMonitor: planned maintenance, monitor-only boxes,
      // downstream symptoms, and a currently open mass outage.
      const maintenance = device.maintenance_until
        && db.prepare("SELECT ? > datetime('now','localtime') ok").get(device.maintenance_until).ok;
      const upstream = parentDown(device);
      if (device.alerting === 0 || maintenance || outageOpen || upstream) continue;
      const lastSeen = row.seen_epoch ? localDateTimeStr(new Date(row.seen_epoch * 1000)) : null;
      const evidence = lastSeen
        ? `vendo "${device.name}" at ${device.ip} has not checked in to Kitifi since ${lastSeen}`
        : `vendo "${device.name}" at ${device.ip} returned no Kitifi heartbeat`;
      const tid = tickets.createDeviceTicket ? tickets.createDeviceTicket(device, { source: 'Kitifi', evidence }) : null;
      if (!tid) continue; // existing open auto-device ticket: de-duplicated
      db.prepare("INSERT INTO network_events (kind,target,detail,severity,status,ticket_id) VALUES ('device_down',?,?, 'urgent','open',?)")
        .run(device.name, evidence, tid);
      db.prepare("UPDATE network_devices SET ticket_id=?,down_reason='kitifi-stale' WHERE id=?").run(tid, device.id);
      openedTickets++;
      try { require('./vendo').notifySellerOffline(device); } catch (_) {}
      alert('kitifi-stale-' + device.id, `🔴 Vendo stale/no response: ${device.name} (${device.ip}). Ticket #${tid} opened.`);
    }
  } catch (e) { console.warn('[Kitifi] heartbeat persist failed:', e.message); }
  // Delete machines removed upstream ("the old"), but ONLY when the fetch looks COMPLETE —
  // if Kitifi returned a partial page we must not nuke live devices. Guard on its own
  // recordsTotal, and never delete more than half the fleet in a single run.
  let removed = 0; let removalNote = '';
  const total = fetched.recordsTotal;
  const complete = (!total || fetched.rows.length >= total);
  if (!complete) {
    removalNote = ` · ${r.missing_count} stale kept (partial fetch)`;
  } else if (r.missing.length) {
    const fleet = db.prepare("SELECT COUNT(*) c FROM network_devices WHERE type='vendo'").get().c;
    if (r.missing.length > Math.max(5, Math.floor(fleet * 0.5))) {
      removalNote = ` · ${r.missing_count} stale kept (too many to auto-remove — check Kitifi)`;
    } else {
      const del = db.prepare('DELETE FROM network_devices WHERE id=?');
      db.transaction(ids => { for (const id of ids) del.run(id); })(r.missing.map(m => m.id));
      removed = r.missing.length;
    }
  }
  const message = `Kitifi sync: ${fetched.rows.length} machines · ${r.added} added, ${r.adopted || 0} legacy identity adopted, ${r.updated} updated, ${removed} removed${openedTickets ? `, ${openedTickets} stale ticket(s) opened` : ''}${recoveredTickets ? `, ${recoveredTickets} recovered ticket(s) closed` : ''} · session ${reused ? 'reused' : 'renewed'}${removalNote}`;
  const fresh = fetched.rows.filter(x => x.seen_epoch && (Date.now() / 1000 - x.seen_epoch) <= 15 * 60).length;
  insertSample('kitifi', fresh, Math.max(0, fetched.rows.length - fresh), 0, message);
  return message;
}

// Kitifi is an undocumented LAN panel.  A slow request must never stack with the next timer or a
// manual Sync click; all callers share the same in-flight fetch and receive the same result.
let kitifiSyncInFlight = null;
async function syncFromKitifi() {
  if (kitifiSyncInFlight) return kitifiSyncInFlight;
  const run = (async () => {
    try {
      const result = await syncFromKitifiOnce();
      const ok = !/disabled|not configured|backing off/i.test(result);
      sourceResult('kitifi', ok, result);
      broadcastMonitor('kitifi');
      return result;
    } catch (e) {
      sourceResult('kitifi', false, e.message);
      throw e;
    }
  })();
  kitifiSyncInFlight = run;
  try { return await run; }
  finally { if (kitifiSyncInFlight === run) kitifiSyncInFlight = null; }
}
// Config
router.get('/kitifi/config', (req, res) => { const c = kitifiCfg(); res.json({ base: c.base, user: c.user, enabled: c.enabled, context: c.context, pass_set: !!c.pass }); });
router.put('/kitifi/config', (req, res) => {
  try {
    const b = req.body || {};
    if (b.base !== undefined) setSetting('kitifi_url', String(b.base || '').replace(/\/+$/, ''));
    if (b.user !== undefined) setSetting('kitifi_user', String(b.user || ''));
    if (b.pass) setSecretSetting('kitifi_pass', String(b.pass));   // only overwrite when a value is sent
    if (b.enabled !== undefined) setSetting('kitifi_sync_enabled', b.enabled ? '1' : '0');
    if (b.context !== undefined) setSetting('kitifi_context', String(b.context || 'vendo'));
    resetKitifiSession();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Test connection — logs in + fetches, returns diagnostics WITHOUT syncing. Powers the tune loop.
router.post('/kitifi/test', async (req, res) => {
  try {
    const cfg = kitifiCfg();
    if (!cfg.base || !cfg.user || !cfg.pass) return res.status(400).json({ error: 'Enter the Kitifi URL, username and password first.' });
    const login = await kitifiLogin(cfg);
    if (!login.ok) return res.json({ ok: false, step: 'login', status: login.status, detail: 'Login failed — check URL/credentials.', body: login.body });
    const fetched = await kitifiFetchVendos(cfg, login.cookie);
    res.json({ ok: fetched.rows.length > 0, step: 'fetch', login_status: login.status, http: fetched.status,
      records_total: fetched.recordsTotal, parsed: fetched.rows.length, sample: fetched.rows.slice(0, 3), raw_head: fetched.raw });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Sync now (manual trigger of the same job)
router.post('/kitifi/sync', async (req, res) => { try { res.json({ ok: true, result: await syncFromKitifi() }); } catch (e) { res.status(502).json({ error: e.message }); } });
// Ping a device on demand. Retries like the background monitor so a single dropped packet
// doesn't show a healthy device as "no reply".
router.post('/devices/:id(\\d+)/ping', async (req, res) => {
  try { const d = db.prepare('SELECT * FROM network_devices WHERE id=?').get(req.params.id); if (!d) return res.status(404).json({ error: 'Not found' }); res.json({ ...(await pingRetry(d.ip, 3, 1500)), ip: d.ip }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// Manually raise (or fetch) the trouble ticket for one device — powers the "Create ticket" button.
// Returns the existing open ticket if there already is one (createDeviceTicket dedups).
router.post('/devices/:id(\\d+)/ticket', (req, res) => {
  try {
    const d = db.prepare('SELECT * FROM network_devices WHERE id=?').get(req.params.id);
    if (!d) return res.status(404).json({ error: 'Device not found' });
    const tickets = require('./tickets');
    const existing = db.prepare("SELECT id, ticket_no FROM tickets WHERE source='auto-device' AND target_type='device' AND target_id=? AND status NOT IN ('completed','cancelled','resolved','closed') ORDER BY id DESC").get(d.id);
    if (existing) {
      db.prepare('UPDATE network_devices SET ticket_id=? WHERE id=?').run(existing.id, d.id);
      return res.json({ ok: true, already_open: true, ticket_id: existing.id, ticket_no: existing.ticket_no });
    }
    const tid = tickets.createDeviceTicket(d);
    if (!tid) return res.status(500).json({ error: 'Could not create ticket' });
    db.prepare('UPDATE network_devices SET ticket_id=? WHERE id=?').run(tid, d.id);
    const t = db.prepare('SELECT ticket_no FROM tickets WHERE id=?').get(tid);
    res.json({ ok: true, created: true, ticket_id: tid, ticket_no: t && t.ticket_no });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Bulk: raise a ticket for every DOWN device that doesn't already have an open one.
router.post('/devices/tickets-for-down', (req, res) => {
  try {
    const tickets = require('./tickets');
    const down = db.prepare("SELECT * FROM network_devices WHERE status='down' AND enabled=1 AND (maintenance_until IS NULL OR maintenance_until<=datetime('now','localtime'))")
      .all().map(decorateDevice).filter(d => d.live_state === 'offline');
    let created = 0, skipped = 0;
    for (const d of down) {
      let tid = null; try { tid = tickets.createDeviceTicket(d); } catch (_) {}
      if (tid) { db.prepare('UPDATE network_devices SET ticket_id=? WHERE id=?').run(tid, d.id); created++; }
      else skipped++;
    }
    res.json({ ok: true, down: down.length, created, skipped });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

async function sendWatchdogHeartbeat() {
  const c = cfg();
  if (!c.watchdog_enabled) return 'external watchdog disabled';
  if (!c.watchdog_url) return 'external watchdog URL not configured';
  let url;
  try { url = new URL(c.watchdog_url); } catch (_) { throw new Error('External watchdog URL is invalid'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('External watchdog URL must use HTTP or HTTPS');
  url.searchParams.set('status', 'up');
  url.searchParams.set('service', 'mikrotik-billing');
  url.searchParams.set('time', localDateTimeStr());
  const token = secretSetting('monitor_watchdog_token');
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 8000);
  try {
    const response = await fetch(url, { method: 'GET', headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: ac.signal });
    if (!response.ok) throw new Error(`External watchdog returned HTTP ${response.status}`);
    const message = `External watchdog acknowledged HTTP ${response.status}`;
    sourceResult('watchdog', true, message);
    return message;
  } catch (e) {
    const message = e.name === 'AbortError' ? 'External watchdog timed out after 8s' : e.message;
    sourceResult('watchdog', false, message);
    throw new Error(message);
  } finally { clearTimeout(timer); }
}
router.post('/watchdog/test', async (req, res) => {
  try { res.json({ ok: true, result: await sendWatchdogHeartbeat() }); }
  catch (e) { res.status(502).json({ error: e.message }); }
});
// Config
router.get('/config', (req, res) => res.json({ ...cfg(), watchdog: sourceState('watchdog', 180) }));
router.put('/config', (req, res) => {
  try {
    const b = req.body || {};
    if (b.monitor_enabled !== undefined) setSetting('monitor_enabled', b.monitor_enabled ? '1' : '0');
    if (b.offline_ticket_hours !== undefined) setSetting('offline_ticket_hours', parseFloat(b.offline_ticket_hours) || 24);
    if (b.monitor_mass_threshold !== undefined) setSetting('monitor_mass_threshold', parseInt(b.monitor_mass_threshold, 10) || 8);
    if (b.monitor_spike_minutes !== undefined) setSetting('monitor_spike_minutes', parseInt(b.monitor_spike_minutes, 10) || 15);
    if (b.monitor_device_fails !== undefined) setSetting('monitor_device_fails', parseInt(b.monitor_device_fails, 10) || 3);
    if (b.monitor_device_recoveries !== undefined) setSetting('monitor_device_recoveries', Math.min(5, Math.max(1, parseInt(b.monitor_device_recoveries, 10) || 2)));
    if (b.owner_alert_phone !== undefined) setSetting('owner_alert_phone', String(b.owner_alert_phone || '').trim());
    if (b.auto_close_on_recovery !== undefined) setSetting('auto_close_on_recovery', b.auto_close_on_recovery ? '1' : '0');
    if (b.monitor_watchdog_url !== undefined) {
      const raw = String(b.monitor_watchdog_url || '').trim();
      if (raw) { let u; try { u = new URL(raw); } catch (_) { return res.status(400).json({ error: 'External watchdog URL is invalid' }); }
        if (!['http:', 'https:'].includes(u.protocol)) return res.status(400).json({ error: 'External watchdog URL must use HTTP or HTTPS' }); }
      setSetting('monitor_watchdog_url', raw);
    }
    if (b.monitor_watchdog_token) setSecretSetting('monitor_watchdog_token', String(b.monitor_watchdog_token));
    if (b.monitor_watchdog_enabled !== undefined) setSetting('monitor_watchdog_enabled', b.monitor_watchdog_enabled ? '1' : '0');
    res.json({ ok: true, config: cfg() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/events', (req, res) => { try { res.json(db.prepare('SELECT * FROM network_events ORDER BY id DESC LIMIT 100').all()); } catch (e) { res.status(500).json({ error: e.message }); } });

// Outage history — every mass outage with duration (min) and affected count. Printable report.
/* Who is actually affected by the devices that are down.
 *
 * Monitoring could previously say "a device is down" but never "these customers are down",
 * because barangay was set on 2 of 109 clients. It is now on 84, so the join is finally
 * possible — but only through canonicalArea(): the device side writes "SIMBOL P2",
 * "CONCEPTIONP4", "T DANDA P1" while the client side says "SIMBOL", "CONCEPCION",
 * "TIMUAY DANDA". Matching the raw strings would return a confident, precise, wrong number.
 *
 * Coverage is reported rather than assumed. 9 canonical device areas have no clients on file
 * and 25 clients still have no barangay, so `affected` is a floor, not a total — an operator
 * texting customers needs to know the list may be short, not be told it is complete.
 */
router.get('/outage-impact', (req, res) => {
  const { canonicalArea } = require('../lib/areas');
  try {
    const down = db.prepare(`SELECT id, name, type, area, down_reason, last_up
      FROM network_devices WHERE enabled=1 AND status='down'`).all();

    const clients = db.prepare(`SELECT id, name, contact, barangay, status, pppoe_username
      FROM clients WHERE COALESCE(status,'active') NOT IN ('cancelled','terminated')`).all();

    const byArea = new Map();                       // canonical area -> clients
    let clientsNoArea = 0;
    for (const c of clients) {
      const a = canonicalArea(c.barangay);
      if (!a) { clientsNoArea++; continue; }
      if (!byArea.has(a)) byArea.set(a, []);
      byArea.get(a).push(c);
    }

    const areas = new Map();                        // canonical area -> impact row
    let devicesNoArea = 0;
    const needArea = [];                            // named, so they can actually be fixed
    for (const d of down) {
      const a = canonicalArea(d.area);
      if (!a) {
        devicesNoArea++;
        needArea.push({ id: d.id, name: d.name, type: d.type, raw_area: d.area || null });
        continue;
      }
      if (!areas.has(a)) areas.set(a, { area: a, devices_down: [], affected: [], device_total: 0 });
      areas.get(a).devices_down.push({ id: d.id, name: d.name, type: d.type, down_reason: d.down_reason, last_up: d.last_up });
    }
    // How many devices the area has in total — "3 down" only suggests a grid failure when the
    // area is mostly dark, so the denominator has to travel with the numerator.
    for (const r of db.prepare("SELECT area, COUNT(*) c FROM network_devices WHERE enabled=1 AND area IS NOT NULL GROUP BY area").all()) {
      const a = canonicalArea(r.area);
      if (a && areas.has(a)) areas.get(a).device_total += r.c;
    }
    for (const [a, row] of areas) row.affected = byArea.get(a) || [];

    const rows = [...areas.values()].map(r => ({
      area: r.area,
      devices_down: r.devices_down.length,
      device_total: r.device_total,
      share_down: r.device_total ? Math.round(r.devices_down.length * 100 / r.device_total) : null,
      affected_count: r.affected.length,
      devices: r.devices_down,
      affected: r.affected.map(c => ({ id: c.id, name: c.name, contact: c.contact, pppoe_username: c.pppoe_username })),
      no_clients_on_file: r.affected.length === 0,
    })).sort((x, y) => y.affected_count - x.affected_count || y.devices_down - x.devices_down);

    const affectedTotal = rows.reduce((n, r) => n + r.affected_count, 0);
    const areasWithoutClients = rows.filter(r => r.no_clients_on_file).map(r => r.area);

    const caveats = [];
    if (devicesNoArea) caveats.push(`${devicesNoArea} down device(s) have no usable area (blank, or a vendo group name rather than a barangay), so nobody can be linked to them — see devices_needing_area.`);
    if (areasWithoutClients.length) caveats.push(`no clients are on file for ${areasWithoutClients.join(', ')} — either genuinely unserved, or their address never named the barangay.`);
    if (clientsNoArea) caveats.push(`${clientsNoArea} client(s) still have no barangay and cannot appear in any area.`);

    res.json({
      classification: classifyOutage(),
      devices_down: down.length,
      affected_subscribers: affectedTotal,
      areas: rows,
      coverage: {
        devices_without_area: devicesNoArea,
        clients_without_area: clientsNoArea,
        areas_without_clients: areasWithoutClients,
      },
      // Named rather than counted: a count is a complaint, a list is a worklist. Setting a real
      // barangay on these is the single highest-value edit for outage reporting.
      devices_needing_area: needArea,
      // Stated plainly: this is a lower bound, never a complete customer list.
      caveat: caveats.length ? 'This is a MINIMUM. ' + caveats.join(' ') : null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Down devices, placed on a map and grouped by area.
 *
 * This is what makes the power-vs-infrastructure call auditable instead of something you take on
 * faith: a whole barangay going dark at once looks obviously like grid power, while a single dead
 * box among healthy neighbours looks like a real fault. The classifier's verdict is returned
 * alongside so the two can be compared rather than the map quietly implying its own answer.
 *
 * Most devices carry no coordinates of their own, but a vendo device and its machine share a MAC,
 * and the machines were surveyed in the field — so position is resolved by MAC first, then by an
 * exact name match. Anything still unplaced is counted and returned, never dropped: a map showing
 * 3 of 14 outages while looking complete is worse than one that admits the gap.
 */
router.get('/outage-map', (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT d.id, d.name, d.type, d.area, d.status, d.down_reason, d.last_up, d.last_change,
             d.consecutive_fails, d.gps_lat AS own_lat, d.gps_lng AS own_lng,
             mm.gps_lat AS mac_lat, mm.gps_lng AS mac_lng,
             mn.gps_lat AS name_lat, mn.gps_lng AS name_lng
        FROM network_devices d
        LEFT JOIN vendo_machines mm ON mm.mac = d.mac AND mm.gps_lat IS NOT NULL
        LEFT JOIN vendo_machines mn ON UPPER(TRIM(mn.name)) = UPPER(TRIM(d.name)) AND mn.gps_lat IS NOT NULL
       WHERE d.enabled = 1 AND d.status = 'down'`).all();

    const placed = [], unplaced = [];
    for (const r of rows) {
      const lat = r.own_lat != null ? r.own_lat : (r.mac_lat != null ? r.mac_lat : r.name_lat);
      const lng = r.own_lng != null ? r.own_lng : (r.mac_lng != null ? r.mac_lng : r.name_lng);
      const src = r.own_lat != null ? 'device' : (r.mac_lat != null ? 'machine (MAC)' : (r.name_lat != null ? 'machine (name)' : null));
      const base = {
        id: r.id, name: r.name, type: r.type, area: r.area || null, down_reason: r.down_reason || null,
        last_up: r.last_up, last_change: r.last_change, consecutive_fails: r.consecutive_fails || 0,
      };
      if (lat != null && lng != null) placed.push({ ...base, lat, lng, coord_source: src });
      else unplaced.push(base);
    }

    // Area clusters. A count on its own is not evidence of a grid failure — it is only suggestive
    // when the area is mostly dark, so the healthy total is returned next to it.
    const areas = {};
    for (const r of rows) {
      const a = r.area || '(no area)';
      if (!areas[a]) areas[a] = { area: a, down: 0, total: 0 };
      areas[a].down++;
    }
    for (const r of db.prepare("SELECT COALESCE(area,'(no area)') a, COUNT(*) c FROM network_devices WHERE enabled=1 GROUP BY 1").all()) {
      if (areas[r.a]) areas[r.a].total = r.c;
    }
    const clusters = Object.values(areas)
      .map(a => ({ ...a, share_down: a.total ? Math.round(a.down * 100 / a.total) : null }))
      .sort((x, y) => y.down - x.down);

    res.json({
      classification: classifyOutage(),
      down_total: rows.length, placed, unplaced,
      unplaced_count: unplaced.length, clusters,
      note: unplaced.length
        ? `${unplaced.length} of ${rows.length} down device(s) have no coordinates and are not on the map — use the area list for those.`
        : null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/outages', (req, res) => {
  try {
    res.json(db.prepare(`SELECT ne.id, ne.target, ne.detail, ne.client_count, ne.severity, ne.status,
        ne.ticket_id, ne.notified_at, ne.created_at AS started_at, ne.resolved_at,
        t.status AS ticket_status, t.subject AS ticket_subject,
        CASE WHEN t.subject LIKE 'GRID POWER OUTAGE%' THEN 1 ELSE 0 END AS is_power,
        CAST((julianday(COALESCE(ne.resolved_at, datetime('now','localtime'))) - julianday(ne.created_at)) * 1440 AS INTEGER) AS minutes
      FROM network_events ne LEFT JOIN tickets t ON t.id=ne.ticket_id
      WHERE ne.kind='mass_outage' ORDER BY ne.id DESC LIMIT 200`).all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// One guarded action for the record-only ticket created by a confirmed grid-power outage.
// Closing it also releases the outage attribution so monitoring can resume normal ticketing.
router.post('/outages/:id(\\d+)/close-ticket', (req, res) => {
  try {
    if (!req.body || req.body.confirmed !== true)
      return res.status(400).json({ error: 'Confirm that power and affected service have been restored' });
    const ev = db.prepare("SELECT * FROM network_events WHERE id=? AND kind='mass_outage'").get(req.params.id);
    if (!ev) return res.status(404).json({ error: 'Outage not found' });
    if (!ev.ticket_id) return res.status(409).json({ error: 'This outage has no linked ticket' });

    const actor = (req.user && req.user.username) || 'Staff';
    const reason = String(req.body.reason || 'Power restored and affected service returned.').trim().slice(0, 500);
    let closeResult, released = 0;
    db.transaction(() => {
      closeResult = require('./tickets').closePowerOutageTicket(ev.ticket_id, actor, reason);
      if (closeResult.error) throw Object.assign(new Error(closeResult.error), { status: closeResult.code || 409 });
      if (ev.status === 'open') {
        db.prepare("UPDATE network_events SET status='resolved', resolved_at=datetime('now','localtime') WHERE id=?").run(ev.id);
        released = db.prepare('UPDATE clients SET outage_event_id=NULL WHERE outage_event_id=?').run(ev.id).changes;
      }
    })();
    res.json({ ok: true, outage_id: ev.id, ticket_id: ev.ticket_id, outage_status: 'resolved',
      already_closed: !!closeResult.already_closed, affected_released: released });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// One-tap: text the customers attributed to an outage that we're aware and working on it.
// Cuts inbound calls during exactly the events the power-outage mode was built for.
router.post('/outages/:id(\\d+)/notify', async (req, res) => {
  try {
    const ev = db.prepare("SELECT * FROM network_events WHERE id=? AND kind='mass_outage'").get(req.params.id);
    if (!ev) return res.status(404).json({ error: 'Outage not found' });
    const clients = db.prepare("SELECT id, name, contact FROM clients WHERE outage_event_id=? AND contact IS NOT NULL AND contact!=''").all(ev.id);
    if (!clients.length) return res.json({ ok: true, sent: 0, total: 0, note: 'No affected customers with a contact number are currently attributed to this outage.' });
    const sms = require('../lib/sms');
    let company = 'Your ISP'; try { company = require('../lib/company').name(company); } catch (_) {}
    let sent = 0;
    for (const c of clients) {
      const first = String(c.name || '').trim().split(/\s+/)[0] || 'there';
      try { const r = await sms.sendSMS({ client_id: c.id, number: c.contact, type: 'outage_notice',
        message: `Hi ${first}, we're aware of a service interruption in your area and our team is working to restore it as soon as possible. Thank you for your patience. — ${company}` });
        if (r && (r.ok || r.queued)) sent++; } catch (_) {}
    }
    try { db.prepare("UPDATE network_events SET notified_at=datetime('now','localtime') WHERE id=?").run(ev.id); } catch (_) {}
    res.json({ ok: true, sent, total: clients.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports.scan = scan;
module.exports.deviceMonitor = deviceMonitor;
module.exports.ping = ping;
module.exports.syncFromKitifi = syncFromKitifi;
module.exports.resetKitifiSalesByMac = resetKitifiSalesByMac;
module.exports.sendWatchdogHeartbeat = sendWatchdogHeartbeat;
module.exports.identityReconciliation = identityReconciliation;
module.exports.employeeSnapshot = employeeSnapshot;
