'use strict';
/**
 * OSP (Outside Plant) management for the Fiber Plant.
 * Four self-contained registries, all under /api/osp (gated by the `fiber` module):
 *   - cables      : what fiber, how many meters, from → to, who/when
 *   - readings    : optical loss with an auto-calculated link-loss budget (pass/fail)
 *   - equipment   : NAP / splice closure / PLC / FBT / OLT / ODF with GPS
 *   - activity    : one journal of every field job (who, where, when) — auto-fed
 *
 * Zero extra deps; tables are created idempotently on load.
 */
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { localDateTimeStr } = require('../lib/dates');

const n = v => (v == null || v === '') ? null : v;
const num = v => (v == null || v === '') ? null : (isNaN(+v) ? null : +v);
const nowStr = () => localDateTimeStr();

// ── Schema ──────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS osp_cables (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT,
    fiber_type TEXT,          -- ADSS | armored | drop | loose-tube | figure-8
    fiber_spec TEXT,          -- e.g. G.652D
    core_count INTEGER DEFAULT 0,
    length_m REAL DEFAULT 0,  -- span length in meters
    from_point TEXT,
    to_point TEXT,
    from_lat REAL, from_lng REAL,
    to_lat REAL,   to_lng REAL,
    route TEXT,
    status TEXT DEFAULT 'planned',   -- planned | installed | spare
    technician TEXT,
    installed_date TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS osp_readings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    label TEXT,
    from_point TEXT,
    to_point TEXT,
    fiber_no TEXT,
    wavelength INTEGER DEFAULT 1310,   -- nm
    distance_km REAL DEFAULT 0,
    atten_db_km REAL DEFAULT 0.35,     -- fiber attenuation per km
    splice_count INTEGER DEFAULT 0,
    splice_loss REAL DEFAULT 0.1,      -- dB per splice
    connector_count INTEGER DEFAULT 0,
    connector_loss REAL DEFAULT 0.3,   -- dB per connector
    splitter_loss REAL DEFAULT 0,      -- dB (e.g. 1:8 ≈ 10.5)
    other_loss REAL DEFAULT 0,
    budget_db REAL DEFAULT 28,         -- allowed link budget
    measured_db REAL,                  -- measured total loss (optional)
    tested_by TEXT,
    tested_at TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS osp_equipment (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL DEFAULT 'NAP',  -- NAP | SPLICE_CLOSURE | PLC | FBT | OLT | ODF | JC
    label TEXT,
    ratio TEXT,                        -- for PLC/FBT, e.g. 1:8
    capacity INTEGER DEFAULT 0,        -- ports
    used INTEGER DEFAULT 0,
    location_name TEXT,
    gps_lat REAL, gps_lng REAL,
    parent_id INTEGER,
    status TEXT DEFAULT 'planned',     -- planned | installed | faulty
    technician TEXT,
    installed_date TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS osp_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    activity_type TEXT,       -- pull cable | splice | install | test | repair | survey | other
                              -- faults: Fiber Cut | Pole Broken | Closure Damage | OLT Failure | NAP Damage | Splice Loss
    status TEXT DEFAULT 'done', -- done | open | resolved  (faults start 'open')
    resolved_at TEXT,
    description TEXT,
    technician TEXT,
    location_name TEXT,
    gps_lat REAL, gps_lng REAL,
    ref_type TEXT,            -- cable | reading | equipment | manual
    ref_id INTEGER,
    occurred_at TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
`);

// Idempotent migrations (safe if osp_activity was created by an earlier build).
try { db.exec("ALTER TABLE osp_activity ADD COLUMN status TEXT DEFAULT 'done'"); } catch (_) {}
try { db.exec("ALTER TABLE osp_activity ADD COLUMN resolved_at TEXT"); } catch (_) {}

// Auto-journal helper — every create/update feeds the activity log.
function logActivity(a) {
  try {
    db.prepare(`INSERT INTO osp_activity
      (activity_type, description, technician, location_name, gps_lat, gps_lng, ref_type, ref_id, occurred_at)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(n(a.activity_type), n(a.description), n(a.technician), n(a.location_name),
           num(a.gps_lat), num(a.gps_lng), n(a.ref_type), num(a.ref_id), a.occurred_at || nowStr());
  } catch (_) {}
}

// ── Loss-budget calculator ──────────────────────────────────────────────────
// calc = fiber attenuation + splices + connectors + splitter + other
function computeReading(r) {
  const calc = +(
    (r.distance_km || 0) * (r.atten_db_km || 0) +
    (r.splice_count || 0) * (r.splice_loss || 0) +
    (r.connector_count || 0) * (r.connector_loss || 0) +
    (r.splitter_loss || 0) + (r.other_loss || 0)
  ).toFixed(2);
  const effective = (r.measured_db != null) ? r.measured_db : calc;
  const budget = (r.budget_db != null) ? r.budget_db : 28;
  return {
    ...r,
    calc_loss_db: calc,
    effective_loss_db: +(+effective).toFixed(2),
    margin_db: +(budget - effective).toFixed(2),
    result: effective <= budget ? 'PASS' : 'FAIL',
  };
}

// ═══ CABLES ═════════════════════════════════════════════════════════════════
router.get('/cables', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM osp_cables ORDER BY id DESC').all();
    const total_m = rows.reduce((s, c) => s + (c.length_m || 0), 0);
    const total_cores = rows.reduce((s, c) => s + (c.core_count || 0), 0);
    res.json({ cables: rows, summary: {
      count: rows.length,
      total_m: +total_m.toFixed(1),
      total_km: +(total_m / 1000).toFixed(3),
      total_cores,
      installed: rows.filter(c => c.status === 'installed').length,
    }});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/cables', (req, res) => {
  try {
    const b = req.body || {};
    const r = db.prepare(`INSERT INTO osp_cables
      (code, fiber_type, fiber_spec, core_count, length_m, from_point, to_point,
       from_lat, from_lng, to_lat, to_lng, route, status, technician, installed_date, notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(n(b.code), n(b.fiber_type), n(b.fiber_spec), num(b.core_count) ?? 0, num(b.length_m) ?? 0,
           n(b.from_point), n(b.to_point), num(b.from_lat), num(b.from_lng), num(b.to_lat), num(b.to_lng),
           n(b.route), n(b.status) || 'planned', n(b.technician), n(b.installed_date), n(b.notes));
    logActivity({ activity_type: 'pull cable', description: `Cable ${b.code || '#' + r.lastInsertRowid} · ${num(b.length_m) ?? 0} m · ${b.from_point || '?'} → ${b.to_point || '?'}`,
      technician: b.technician, location_name: b.from_point, gps_lat: b.from_lat, gps_lng: b.from_lng, ref_type: 'cable', ref_id: r.lastInsertRowid });
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/cables/:id', (req, res) => {
  try {
    const b = req.body || {};
    db.prepare(`UPDATE osp_cables SET code=?, fiber_type=?, fiber_spec=?, core_count=?, length_m=?,
      from_point=?, to_point=?, from_lat=?, from_lng=?, to_lat=?, to_lng=?, route=?, status=?, technician=?, installed_date=?, notes=? WHERE id=?`)
      .run(n(b.code), n(b.fiber_type), n(b.fiber_spec), num(b.core_count) ?? 0, num(b.length_m) ?? 0,
           n(b.from_point), n(b.to_point), num(b.from_lat), num(b.from_lng), num(b.to_lat), num(b.to_lng),
           n(b.route), n(b.status), n(b.technician), n(b.installed_date), n(b.notes), req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/cables/:id', (req, res) => {
  try { db.prepare('DELETE FROM osp_cables WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══ READINGS (loss budget) ═════════════════════════════════════════════════
router.get('/readings', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM osp_readings ORDER BY id DESC').all().map(computeReading);
    res.json({ readings: rows, summary: {
      count: rows.length,
      pass: rows.filter(r => r.result === 'PASS').length,
      fail: rows.filter(r => r.result === 'FAIL').length,
    }});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/readings', (req, res) => {
  try {
    const b = req.body || {};
    const r = db.prepare(`INSERT INTO osp_readings
      (label, from_point, to_point, fiber_no, wavelength, distance_km, atten_db_km,
       splice_count, splice_loss, connector_count, connector_loss, splitter_loss, other_loss,
       budget_db, measured_db, tested_by, tested_at, notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(n(b.label), n(b.from_point), n(b.to_point), n(b.fiber_no), num(b.wavelength) ?? 1310,
           num(b.distance_km) ?? 0, num(b.atten_db_km) ?? 0.35, num(b.splice_count) ?? 0, num(b.splice_loss) ?? 0.1,
           num(b.connector_count) ?? 0, num(b.connector_loss) ?? 0.3, num(b.splitter_loss) ?? 0, num(b.other_loss) ?? 0,
           num(b.budget_db) ?? 28, num(b.measured_db), n(b.tested_by), n(b.tested_at) || nowStr(), n(b.notes));
    const saved = computeReading(db.prepare('SELECT * FROM osp_readings WHERE id=?').get(r.lastInsertRowid));
    logActivity({ activity_type: 'test', description: `Loss test ${b.label || ''} · ${saved.effective_loss_db} dB (${saved.result})`,
      technician: b.tested_by, location_name: b.from_point, ref_type: 'reading', ref_id: r.lastInsertRowid });
    res.json({ id: r.lastInsertRowid, ...saved });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/readings/:id', (req, res) => {
  try {
    const b = req.body || {};
    db.prepare(`UPDATE osp_readings SET label=?, from_point=?, to_point=?, fiber_no=?, wavelength=?,
      distance_km=?, atten_db_km=?, splice_count=?, splice_loss=?, connector_count=?, connector_loss=?,
      splitter_loss=?, other_loss=?, budget_db=?, measured_db=?, tested_by=?, tested_at=?, notes=? WHERE id=?`)
      .run(n(b.label), n(b.from_point), n(b.to_point), n(b.fiber_no), num(b.wavelength) ?? 1310,
           num(b.distance_km) ?? 0, num(b.atten_db_km) ?? 0.35, num(b.splice_count) ?? 0, num(b.splice_loss) ?? 0.1,
           num(b.connector_count) ?? 0, num(b.connector_loss) ?? 0.3, num(b.splitter_loss) ?? 0, num(b.other_loss) ?? 0,
           num(b.budget_db) ?? 28, num(b.measured_db), n(b.tested_by), n(b.tested_at), n(b.notes), req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/readings/:id', (req, res) => {
  try { db.prepare('DELETE FROM osp_readings WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══ EQUIPMENT (NAP / splice / PLC / FBT / OLT / ODF) ════════════════════════
router.get('/equipment', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM osp_equipment ORDER BY type, id DESC').all();
    const byType = {};
    for (const e of rows) byType[e.type] = (byType[e.type] || 0) + 1;
    res.json({ equipment: rows, summary: { count: rows.length, byType,
      with_gps: rows.filter(e => e.gps_lat && e.gps_lng).length }});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/equipment', (req, res) => {
  try {
    const b = req.body || {};
    const r = db.prepare(`INSERT INTO osp_equipment
      (type, label, ratio, capacity, used, location_name, gps_lat, gps_lng, parent_id, status, technician, installed_date, notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(n(b.type) || 'NAP', n(b.label), n(b.ratio), num(b.capacity) ?? 0, num(b.used) ?? 0,
           n(b.location_name), num(b.gps_lat), num(b.gps_lng), num(b.parent_id),
           n(b.status) || 'planned', n(b.technician), n(b.installed_date), n(b.notes));
    logActivity({ activity_type: 'install', description: `Installed ${b.type || 'NAP'} ${b.label || '#' + r.lastInsertRowid}`,
      technician: b.technician, location_name: b.location_name, gps_lat: b.gps_lat, gps_lng: b.gps_lng, ref_type: 'equipment', ref_id: r.lastInsertRowid });
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/equipment/:id', (req, res) => {
  try {
    const b = req.body || {};
    db.prepare(`UPDATE osp_equipment SET type=?, label=?, ratio=?, capacity=?, used=?, location_name=?,
      gps_lat=?, gps_lng=?, parent_id=?, status=?, technician=?, installed_date=?, notes=? WHERE id=?`)
      .run(n(b.type), n(b.label), n(b.ratio), num(b.capacity) ?? 0, num(b.used) ?? 0, n(b.location_name),
           num(b.gps_lat), num(b.gps_lng), num(b.parent_id), n(b.status), n(b.technician), n(b.installed_date), n(b.notes), req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/equipment/:id', (req, res) => {
  try { db.prepare('DELETE FROM osp_equipment WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══ ACTIVITY LOG ═══════════════════════════════════════════════════════════
router.get('/activity', (req, res) => {
  try {
    const limit = Math.min(+req.query.limit || 200, 1000);
    const rows = db.prepare('SELECT * FROM osp_activity ORDER BY COALESCE(occurred_at, created_at) DESC, id DESC LIMIT ?').all(limit);
    const open = db.prepare("SELECT COUNT(*) c FROM osp_activity WHERE status='open'").get().c;
    res.json({ activity: rows, summary: { count: rows.length, open_faults: open } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/activity', (req, res) => {
  try {
    const b = req.body || {};
    const r = db.prepare(`INSERT INTO osp_activity
      (activity_type, status, description, technician, location_name, gps_lat, gps_lng, ref_type, ref_id, occurred_at, notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(n(b.activity_type) || 'other', n(b.status) || 'done', n(b.description), n(b.technician), n(b.location_name),
           num(b.gps_lat), num(b.gps_lng), n(b.ref_type) || 'manual', num(b.ref_id), n(b.occurred_at) || nowStr(), n(b.notes));
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/activity/:id/resolve', (req, res) => {
  try { db.prepare("UPDATE osp_activity SET status='resolved', resolved_at=? WHERE id=?").run(nowStr(), req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/activity/:id', (req, res) => {
  try { db.prepare('DELETE FROM osp_activity WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══ PATH TRACE ═════════════════════════════════════════════════════════════
// Walk the cable graph (points joined by cables) to auto-derive a link's total
// distance and splice count (splices ≈ number of cable joins along the path).
router.get('/trace', (req, res) => {
  try {
    const from = String(req.query.from || '').trim();
    const to   = String(req.query.to || '').trim();
    if (!from || !to) return res.status(400).json({ error: 'from and to are required' });
    const key = s => String(s || '').trim().toLowerCase();
    const cables = db.prepare('SELECT id, code, from_point, to_point, length_m, core_count FROM osp_cables').all();
    const adj = {};
    for (const c of cables) {
      const a = key(c.from_point), b = key(c.to_point);
      if (!a || !b) continue;
      (adj[a] = adj[a] || []).push({ to: b, cable: c });
      (adj[b] = adj[b] || []).push({ to: a, cable: c });
    }
    const start = key(from), goal = key(to);
    const prev = {}, q = [start], seen = new Set([start]); let found = false;
    while (q.length) {
      const cur = q.shift();
      if (cur === goal) { found = true; break; }
      for (const e of (adj[cur] || [])) if (!seen.has(e.to)) { seen.add(e.to); prev[e.to] = { from: cur, cable: e.cable }; q.push(e.to); }
    }
    if (!found) return res.json({ found: false, from, to, message: 'No cable path found between these points.' });
    const path = []; let node = goal;
    while (node !== start) { const p = prev[node]; path.unshift(p.cable); node = p.from; }
    const total_m = path.reduce((s, c) => s + (c.length_m || 0), 0);
    res.json({
      found: true, from, to,
      segments: path.length,
      total_m: +total_m.toFixed(1),
      distance_km: +(total_m / 1000).toFixed(3),
      splice_count: Math.max(0, path.length - 1),
      min_cores: path.length ? Math.min(...path.map(c => c.core_count || 0)) : 0,
      path: path.map(c => ({ id: c.id, code: c.code, length_m: c.length_m })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══ DASHBOARD SUMMARY ══════════════════════════════════════════════════════
router.get('/summary', (req, res) => {
  try {
    const cables = db.prepare('SELECT COUNT(*) c, COALESCE(SUM(length_m),0) m, COALESCE(SUM(core_count),0) cores FROM osp_cables').get();
    const equip  = db.prepare('SELECT COUNT(*) c FROM osp_equipment').get().c;
    const reads  = db.prepare('SELECT * FROM osp_readings').all().map(computeReading);
    const acts   = db.prepare('SELECT COUNT(*) c FROM osp_activity').get().c;
    res.json({
      total_meters: +(cables.m || 0).toFixed(1),
      total_km: +((cables.m || 0) / 1000).toFixed(3),
      cable_count: cables.c,
      total_cores: cables.cores,
      equipment_count: equip,
      readings_count: reads.length,
      readings_pass: reads.filter(r => r.result === 'PASS').length,
      readings_fail: reads.filter(r => r.result === 'FAIL').length,
      activity_count: acts,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
