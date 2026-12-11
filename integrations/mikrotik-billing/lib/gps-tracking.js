'use strict';

// Central GPS ingestion and health service. Browser, offline batch and native Android
// points all pass through the same validation, idempotency and audit rules.
const crypto = require('crypto');
const { EventEmitter } = require('events');
const db = require('../db/database');
const { localDateTimeStr } = require('./dates');
const APP_VERSION = '67';

const events = new EventEmitter();
events.setMaxListeners(200);

function setting(name, fallback) {
  try {
    const value = require('./settings').get(name);
    return value == null || value === '' ? fallback : value;
  } catch (_) { return fallback; }
}
function numberSetting(name, fallback, min, max) {
  const n = Number(setting(name, fallback));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function ensureSchema() {
  db.exec(`CREATE TABLE IF NOT EXISTS employee_locations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    lat REAL, lng REAL, accuracy REAL,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
  const columns = [
    ['point_uuid', 'TEXT'], ['captured_at', 'TEXT'], ['received_at', 'TEXT'],
    ['speed_mps', 'REAL'], ['heading_deg', 'REAL'], ['altitude_m', 'REAL'],
    ['battery_pct', 'REAL'], ['battery_optimized', 'INTEGER'], ['device_id', 'TEXT'], ['source', 'TEXT'],
    ['mocked', 'INTEGER DEFAULT 0'], ['accepted', 'INTEGER DEFAULT 1'],
    ['quality', "TEXT DEFAULT 'good'"], ['reject_reason', 'TEXT'],
    ['duty_state', 'INTEGER DEFAULT 0'], ['ticket_id', 'INTEGER']
  ];
  const existing = new Set(db.prepare('PRAGMA table_info(employee_locations)').all().map(c => c.name));
  for (const [name, type] of columns) if (!existing.has(name)) {
    try { db.exec(`ALTER TABLE employee_locations ADD COLUMN ${name} ${type}`); } catch (_) {}
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_emp_location_uuid
             ON employee_locations(employee_id,point_uuid) WHERE point_uuid IS NOT NULL;
           CREATE INDEX IF NOT EXISTS idx_emp_location_quality_time
             ON employee_locations(employee_id,accepted,captured_at);
           CREATE TABLE IF NOT EXISTS employee_gps_devices (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
             device_id TEXT NOT NULL,
             platform TEXT,
             app_version TEXT,
             source TEXT,
             approved INTEGER DEFAULT 1,
             first_seen_at TEXT DEFAULT (datetime('now','localtime')),
             last_seen_at TEXT DEFAULT (datetime('now','localtime')),
             battery_pct REAL,
             battery_optimized INTEGER,
             permission_state TEXT,
             UNIQUE(employee_id,device_id)
           );
           CREATE INDEX IF NOT EXISTS idx_gps_device_employee ON employee_gps_devices(employee_id,last_seen_at);
           CREATE TABLE IF NOT EXISTS employee_gps_alerts (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
             kind TEXT NOT NULL,
             status TEXT DEFAULT 'open',
             message TEXT,
             opened_at TEXT DEFAULT (datetime('now','localtime')),
             resolved_at TEXT,
             last_notified_at TEXT
           );
           CREATE INDEX IF NOT EXISTS idx_gps_alert_open ON employee_gps_alerts(employee_id,status,kind);`);
  const deviceCols = new Set(db.prepare('PRAGMA table_info(employee_gps_devices)').all().map(c => c.name));
  if (!deviceCols.has('battery_optimized')) try { db.exec('ALTER TABLE employee_gps_devices ADD COLUMN battery_optimized INTEGER'); } catch (_) {}
}
ensureSchema();

function policy() {
  return {
    heartbeat_seconds: numberSetting('gps_heartbeat_seconds', 60, 15, 600),
    moving_seconds: numberSetting('gps_moving_seconds', 30, 10, 300),
    max_accuracy_m: numberSetting('gps_max_accuracy_m', 100, 10, 1000),
    auto_arrive_accuracy_m: numberSetting('gps_auto_arrive_accuracy_m', 75, 10, 500),
    auto_arrive_radius_m: numberSetting('gps_auto_arrive_radius_m', 100, 25, 500),
    max_speed_kmh: numberSetting('gps_max_speed_kmh', 160, 20, 400),
    stale_minutes: numberSetting('gps_stale_minutes', 5, 2, 60),
    alert_minutes: numberSetting('gps_alert_minutes', 10, 3, 120),
    track_off_duty: String(setting('gps_track_off_duty', '0')) === '1',
    retention_days: numberSetting('retention_employee_locations_days', 30, 1, 365),
  };
}

function finite(value, min, max) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}
function haversineM(aLat, aLng, bLat, bLng) {
  if ([aLat, aLng, bLat, bLng].some(v => v == null || !Number.isFinite(Number(v)))) return null;
  const r = 6371000, rad = x => Number(x) * Math.PI / 180;
  const dLat = rad(Number(bLat) - Number(aLat)), dLng = rad(Number(bLng) - Number(aLng));
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return r * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function parsedTime(value, received) {
  if (!value) return { text: received, ms: new Date(received.replace(' ', 'T')).getTime(), valid: true };
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) return { text: received, ms: Date.now(), valid: false };
  return { text: localDateTimeStr(d), ms: d.getTime(), valid: true };
}
function pointUuid(value) {
  const clean = String(value || '').trim().slice(0, 96);
  return clean || crypto.randomUUID();
}
function currentTicket(employeeId) {
  try {
    const row = db.prepare(`SELECT t.id FROM tickets t
      WHERE t.archived_at IS NULL AND t.status IN ('assigned','ongoing')
        AND (t.assigned_employee_id=? OR EXISTS
          (SELECT 1 FROM ticket_assignees ta WHERE ta.ticket_id=t.id AND ta.employee_id=?))
      ORDER BY CASE t.status WHEN 'ongoing' THEN 0 ELSE 1 END, t.created_at LIMIT 1`).get(employeeId, employeeId);
    return row ? Number(row.id) : null;
  } catch (_) { return null; }
}
function upsertDevice(employeeId, p, meta, received) {
  const deviceId = String(p.device_id || meta.device_id || '').trim().slice(0, 128);
  if (!deviceId) return null;
  const existing = db.prepare('SELECT id,approved FROM employee_gps_devices WHERE employee_id=? AND device_id=?').get(employeeId, deviceId);
  const approved = existing ? Number(existing.approved) :
    (db.prepare('SELECT COUNT(*) n FROM employee_gps_devices WHERE employee_id=? AND approved=1').get(employeeId).n ? 0 : 1);
  db.prepare(`INSERT INTO employee_gps_devices
      (employee_id,device_id,platform,app_version,source,approved,last_seen_at,battery_pct,battery_optimized,permission_state)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(employee_id,device_id) DO UPDATE SET
        platform=COALESCE(excluded.platform,platform),app_version=COALESCE(excluded.app_version,app_version),
        source=COALESCE(excluded.source,source),last_seen_at=excluded.last_seen_at,
        battery_pct=COALESCE(excluded.battery_pct,battery_pct),battery_optimized=COALESCE(excluded.battery_optimized,battery_optimized),
        permission_state=COALESCE(excluded.permission_state,permission_state)`)
    .run(employeeId, deviceId, String(p.platform || meta.platform || '').slice(0, 80) || null,
      String(meta.app_version || p.app_version || '').slice(0, 24) || null,
      String(p.source || meta.source || 'pwa').slice(0, 30), approved, received,
      finite(p.battery_pct, 0, 100), p.battery_optimized == null ? null : (p.battery_optimized ? 1 : 0),
      String(p.permission_state || '').slice(0, 30) || null);
  return { deviceId, approved: !!approved };
}

function ingest(employee, raw, meta = {}) {
  const p = raw || {}, employeeId = Number(employee && employee.id);
  if (!employeeId) return { accepted: false, code: 'EMPLOYEE_REQUIRED', error: 'Employee is required' };
  const lat = finite(p.lat, -90, 90), lng = finite(p.lng, -180, 180);
  if (lat == null || lng == null) return { accepted: false, code: 'INVALID_COORDINATES', error: 'Valid latitude and longitude are required' };

  const cfg = policy(), received = localDateTimeStr(), captured = parsedTime(p.captured_at, received);
  const uuid = pointUuid(p.point_uuid), accuracy = finite(p.accuracy, 0, 100000);
  const mocked = p.mocked === true || p.mocked === 1 || p.mocked === '1';
  const dutyState = employee.on_duty ? 1 : 0, ticketId = finite(p.ticket_id, 1, Number.MAX_SAFE_INTEGER) || currentTicket(employeeId);
  const source = String(p.source || meta.source || 'pwa').slice(0, 30);
  const device = upsertDevice(employeeId, p, meta, received), deviceId = device && device.deviceId;

  const priorDuplicate = db.prepare('SELECT id,accepted,quality,reject_reason FROM employee_locations WHERE employee_id=? AND point_uuid=?').get(employeeId, uuid);
  if (priorDuplicate) return { ok: true, duplicate: true, trail_id: priorDuplicate.id, accepted: !!priorDuplicate.accepted, quality: priorDuplicate.quality, reject_reason: priorDuplicate.reject_reason || null };

  let accepted = 1, quality = 'good', reason = null;
  const now = Date.now(), ageMs = now - captured.ms;
  if (device && !device.approved) { accepted = 0; quality = 'rejected'; reason = 'device_unapproved'; }
  else if (!captured.valid) { accepted = 0; quality = 'rejected'; reason = 'invalid_capture_time'; }
  else if (captured.ms > now + 10 * 60 * 1000) { accepted = 0; quality = 'rejected'; reason = 'future_capture_time'; }
  else if (ageMs > cfg.retention_days * 86400000) { accepted = 0; quality = 'rejected'; reason = 'outside_retention_window'; }
  else if (mocked) { accepted = 0; quality = 'rejected'; reason = 'mock_location'; }
  else if (accuracy == null) { quality = 'fair'; }
  else if (accuracy > cfg.max_accuracy_m) { accepted = 0; quality = 'poor'; reason = 'accuracy_too_low'; }

  let calculatedSpeedKmh = null;
  const previous = db.prepare(`SELECT lat,lng,COALESCE(captured_at,created_at) at
    FROM employee_locations WHERE employee_id=? AND accepted=1 ORDER BY id DESC LIMIT 1`).get(employeeId);
  if (accepted && previous) {
    const previousMs = new Date(String(previous.at).replace(' ', 'T')).getTime();
    const seconds = (captured.ms - previousMs) / 1000;
    const distance = haversineM(previous.lat, previous.lng, lat, lng);
    if (seconds > 0 && distance != null) calculatedSpeedKmh = distance / seconds * 3.6;
    if (seconds >= 5 && calculatedSpeedKmh > cfg.max_speed_kmh) {
      accepted = 0; quality = 'rejected'; reason = 'impossible_speed';
    }
  }

  const result = db.prepare(`INSERT INTO employee_locations
    (employee_id,lat,lng,accuracy,point_uuid,captured_at,received_at,speed_mps,heading_deg,altitude_m,
     battery_pct,battery_optimized,device_id,source,mocked,accepted,quality,reject_reason,duty_state,ticket_id,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      employeeId, lat, lng, accuracy, uuid, captured.text, received,
      finite(p.speed_mps, 0, 200), finite(p.heading_deg, 0, 360), finite(p.altitude_m, -1000, 20000),
      finite(p.battery_pct, 0, 100), p.battery_optimized == null ? null : (p.battery_optimized ? 1 : 0),
      deviceId, source, mocked ? 1 : 0, accepted, quality, reason,
      dutyState, ticketId, captured.text);

  if (accepted) {
    db.prepare('UPDATE employees SET last_lat=?,last_lng=?,last_location_at=? WHERE id=?').run(lat, lng, received, employeeId);
    db.prepare("UPDATE employee_gps_alerts SET status='resolved',resolved_at=? WHERE employee_id=? AND status='open'").run(received, employeeId);
    events.emit('point', { employee_id: employeeId, lat, lng, accuracy, captured_at: captured.text,
      received_at: received, speed_kmh: calculatedSpeedKmh, heading_deg: finite(p.heading_deg, 0, 360),
      battery_pct: finite(p.battery_pct, 0, 100), battery_optimized: p.battery_optimized == null ? null : !!p.battery_optimized,
      source, quality, duty_state: !!dutyState, ticket_id: ticketId });
  }
  return { ok: true, duplicate: false, trail_id: result.lastInsertRowid, accepted: !!accepted,
    quality, reject_reason: reason, calculated_speed_kmh: calculatedSpeedKmh == null ? null : Math.round(calculatedSpeedKmh * 10) / 10,
    server_time: received, policy: cfg };
}

function ingestBatch(employee, points, meta = {}) {
  if (!Array.isArray(points)) throw Object.assign(new Error('points must be an array'), { status: 400 });
  if (points.length > 500) throw Object.assign(new Error('A maximum of 500 GPS points may be uploaded at once'), { status: 400 });
  const results = points.map(point => ingest(employee, point, meta));
  return { ok: true, received: points.length, accepted: results.filter(r => r.accepted).length,
    rejected: results.filter(r => !r.accepted).length, results };
}

function activeTrackingRows() {
  return db.prepare(`SELECT e.id,e.name,e.on_duty,e.last_location_at,e.last_lat,e.last_lng,
    EXISTS(SELECT 1 FROM tickets t WHERE t.archived_at IS NULL AND t.status IN ('assigned','ongoing')
      AND (t.assigned_employee_id=e.id OR EXISTS
        (SELECT 1 FROM ticket_assignees ta WHERE ta.ticket_id=t.id AND ta.employee_id=e.id))) active_job
    FROM employees e WHERE COALESCE(e.status,'active')='active'`).all();
}
function minutesSince(text) {
  if (!text) return null;
  const ms = new Date(String(text).replace(' ', 'T')).getTime();
  return Number.isNaN(ms) ? null : Math.max(0, Math.floor((Date.now() - ms) / 60000));
}
function scanStale() {
  const cfg = policy(), now = localDateTimeStr();
  let opened = 0, resolved = 0;
  for (const employee of activeTrackingRows()) {
    const required = !!employee.on_duty || !!employee.active_job;
    const mins = minutesSince(employee.last_location_at);
    const stale = required && (mins == null || mins >= cfg.alert_minutes);
    const open = db.prepare("SELECT id FROM employee_gps_alerts WHERE employee_id=? AND kind='no_signal' AND status='open' ORDER BY id DESC LIMIT 1").get(employee.id);
    if (stale && !open) {
      const message = `${employee.name}: no GPS signal${mins == null ? '' : ' for ' + mins + ' minutes'}`;
      db.prepare("INSERT INTO employee_gps_alerts (employee_id,kind,status,message,last_notified_at) VALUES (?,'no_signal','open',?,?)").run(employee.id, message, now);
      opened++;
      try { require('./webpush').notifyEmployee(employee.id, { title: 'GPS signal required', body: 'Open the Employee App and restore Location access.', url: '/employee', tag: 'gps-health' }); } catch (_) {}
      events.emit('health', { employee_id: employee.id, status: 'stale', message, at: now });
    } else if (!stale && open) {
      db.prepare("UPDATE employee_gps_alerts SET status='resolved',resolved_at=? WHERE id=?").run(now, open.id);
      resolved++;
      events.emit('health', { employee_id: employee.id, status: 'recovered', at: now });
    }
  }
  return { opened, resolved, message: `${opened} GPS alert(s) opened; ${resolved} resolved` };
}

module.exports = { APP_VERSION, ensureSchema, policy, ingest, ingestBatch, scanStale, events, haversineM, minutesSince };
