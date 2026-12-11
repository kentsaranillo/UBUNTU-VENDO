'use strict';
/**
 * Construction / OSP build records.
 * Tracks FTTH construction projects (aerial, underground, FDH, drop, backbone)
 * with milestone tasks, as-built splice records, permit tracking, budget-vs-actual,
 * and photo references (before/after/site/permit). Optionally links to a fiber feeder.
 */
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { localDateStr } = require('../lib/dates');

const TYPES    = ['aerial', 'underground', 'fdh', 'drop', 'backbone', 'other'];
const STATUSES = ['planned', 'permitting', 'in_progress', 'as_built', 'closed'];
const TASK_CATS = ['survey', 'permit', 'pole', 'trenching', 'cable', 'splicing', 'testing', 'handover'];

db.exec(`
  CREATE TABLE IF NOT EXISTS construction_projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    type TEXT DEFAULT 'aerial',
    status TEXT DEFAULT 'planned',
    area TEXT,
    feeder_id INTEGER,
    contractor TEXT,
    crew TEXT,
    permit_no TEXT,
    permit_status TEXT,
    start_date TEXT,
    target_date TEXT,
    completed_date TEXT,
    planned_length_m REAL DEFAULT 0,
    actual_length_m REAL DEFAULT 0,
    budget REAL DEFAULT 0,
    actual_cost REAL DEFAULT 0,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS construction_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES construction_projects(id),
    title TEXT NOT NULL,
    category TEXT DEFAULT 'survey',
    status TEXT DEFAULT 'pending',
    assigned_to TEXT,
    due_date TEXT,
    done_date TEXT,
    notes TEXT,
    sort INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS construction_splices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES construction_projects(id),
    enclosure TEXT,
    tray TEXT,
    fiber_in TEXT,
    fiber_out TEXT,
    loss_db REAL,
    technician TEXT,
    spliced_at TEXT,
    photo_before TEXT,
    photo_after TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS construction_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES construction_projects(id),
    kind TEXT DEFAULT 'site',
    caption TEXT,
    url TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
`);

function rollup(p) {
  const t = db.prepare("SELECT COUNT(*) total, SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) done FROM construction_tasks WHERE project_id=?").get(p.id);
  const splices = db.prepare('SELECT COUNT(*) c FROM construction_splices WHERE project_id=?').get(p.id).c;
  const photos  = db.prepare('SELECT COUNT(*) c FROM construction_photos WHERE project_id=?').get(p.id).c;
  const progress = t.total ? Math.round((t.done || 0) / t.total * 100) : (p.status === 'as_built' || p.status === 'closed' ? 100 : 0);
  return { ...p, task_total: t.total || 0, task_done: t.done || 0, progress, splice_count: splices, photo_count: photos,
    variance: +(( (p.actual_cost || 0) - (p.budget || 0) )).toFixed(2) };
}
const getProject = id => db.prepare('SELECT * FROM construction_projects WHERE id=?').get(id);
const n = v => (v === undefined || v === '' ? null : v);

// ── Projects ──────────────────────────────────────────────────────────────────
router.get('/projects', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM construction_projects ORDER BY created_at DESC').all();
    res.json(rows.map(rollup));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/summary', (req, res) => {
  try {
    const byStatus = db.prepare('SELECT status, COUNT(*) c FROM construction_projects GROUP BY status').all();
    const money = db.prepare('SELECT COALESCE(SUM(budget),0) budget, COALESCE(SUM(actual_cost),0) actual FROM construction_projects').get();
    const active = db.prepare("SELECT COUNT(*) c FROM construction_projects WHERE status IN ('permitting','in_progress')").get().c;
    res.json({ by_status: byStatus, total_budget: money.budget, total_actual: money.actual, active });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function detail(p) {
  const tasks   = db.prepare('SELECT * FROM construction_tasks WHERE project_id=? ORDER BY sort, id').all(p.id);
  const splices = db.prepare('SELECT * FROM construction_splices WHERE project_id=? ORDER BY id DESC').all(p.id);
  const photos  = db.prepare('SELECT * FROM construction_photos WHERE project_id=? ORDER BY id DESC').all(p.id);
  return { ...rollup(p), tasks, splices, photos };
}
router.get('/projects/:id(\\d+)', (req, res) => {
  try {
    const p = getProject(req.params.id); if (!p) return res.status(404).json({ error: 'Not found' });
    res.json(detail(p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Build record linked to a feeder (1:1). Returns the project detail or null.
router.get('/by-feeder/:fid(\\d+)', (req, res) => {
  try {
    const p = db.prepare('SELECT * FROM construction_projects WHERE feeder_id=? ORDER BY id LIMIT 1').get(req.params.fid);
    res.json(p ? detail(p) : null);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/projects', (req, res) => {
  try {
    const b = req.body || {};
    if (!b.name || !String(b.name).trim()) return res.status(400).json({ error: 'Project name required' });
    const type = TYPES.includes(b.type) ? b.type : 'aerial';
    const status = STATUSES.includes(b.status) ? b.status : 'planned';
    const r = db.prepare(`INSERT INTO construction_projects
      (name,type,status,area,feeder_id,contractor,crew,permit_no,permit_status,start_date,target_date,completed_date,planned_length_m,actual_length_m,budget,actual_cost,notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      String(b.name).trim(), type, status, n(b.area), n(b.feeder_id), n(b.contractor), n(b.crew),
      n(b.permit_no), n(b.permit_status), n(b.start_date), n(b.target_date), n(b.completed_date),
      +b.planned_length_m || 0, +b.actual_length_m || 0, +b.budget || 0, +b.actual_cost || 0, n(b.notes));
    // seed a standard milestone checklist
    const ins = db.prepare('INSERT INTO construction_tasks (project_id,title,category,sort) VALUES (?,?,?,?)');
    TASK_CATS.forEach((c, i) => ins.run(r.lastInsertRowid, c.charAt(0).toUpperCase() + c.slice(1), c, i));
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/projects/:id(\\d+)', (req, res) => {
  try {
    const p = getProject(req.params.id); if (!p) return res.status(404).json({ error: 'Not found' });
    const b = req.body || {};
    const g = (k, def) => (b[k] !== undefined ? b[k] : def);
    db.prepare(`UPDATE construction_projects SET name=?,type=?,status=?,area=?,feeder_id=?,contractor=?,crew=?,
      permit_no=?,permit_status=?,start_date=?,target_date=?,completed_date=?,planned_length_m=?,actual_length_m=?,budget=?,actual_cost=?,notes=? WHERE id=?`).run(
      g('name', p.name), TYPES.includes(b.type) ? b.type : p.type, STATUSES.includes(b.status) ? b.status : p.status,
      n(g('area', p.area)), n(g('feeder_id', p.feeder_id)), n(g('contractor', p.contractor)), n(g('crew', p.crew)),
      n(g('permit_no', p.permit_no)), n(g('permit_status', p.permit_status)), n(g('start_date', p.start_date)),
      n(g('target_date', p.target_date)), n(g('completed_date', p.completed_date)),
      +g('planned_length_m', p.planned_length_m) || 0, +g('actual_length_m', p.actual_length_m) || 0,
      +g('budget', p.budget) || 0, +g('actual_cost', p.actual_cost) || 0, n(g('notes', p.notes)), p.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/projects/:id(\\d+)', (req, res) => {
  try {
    const id = req.params.id;
    db.transaction(() => {
      db.prepare('DELETE FROM construction_tasks WHERE project_id=?').run(id);
      db.prepare('DELETE FROM construction_splices WHERE project_id=?').run(id);
      db.prepare('DELETE FROM construction_photos WHERE project_id=?').run(id);
      db.prepare('DELETE FROM construction_projects WHERE id=?').run(id);
    })();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Milestone tasks ───────────────────────────────────────────────────────────
router.post('/projects/:id(\\d+)/tasks', (req, res) => {
  try {
    const p = getProject(req.params.id); if (!p) return res.status(404).json({ error: 'Not found' });
    const b = req.body || {};
    if (!b.title) return res.status(400).json({ error: 'Task title required' });
    const sort = db.prepare('SELECT COALESCE(MAX(sort),0)+1 s FROM construction_tasks WHERE project_id=?').get(p.id).s;
    const r = db.prepare('INSERT INTO construction_tasks (project_id,title,category,assigned_to,due_date,notes,sort) VALUES (?,?,?,?,?,?,?)')
      .run(p.id, b.title, TASK_CATS.includes(b.category) ? b.category : 'survey', n(b.assigned_to), n(b.due_date), n(b.notes), sort);
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/tasks/:id(\\d+)', (req, res) => {
  try {
    const t = db.prepare('SELECT * FROM construction_tasks WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Not found' });
    const b = req.body || {};
    const status = ['pending', 'in_progress', 'done', 'blocked'].includes(b.status) ? b.status : t.status;
    const doneDate = status === 'done' ? (t.done_date || localDateStr()) : null;
    db.prepare('UPDATE construction_tasks SET title=?,category=?,status=?,assigned_to=?,due_date=?,done_date=?,notes=? WHERE id=?').run(
      b.title !== undefined ? b.title : t.title, TASK_CATS.includes(b.category) ? b.category : t.category,
      status, b.assigned_to !== undefined ? n(b.assigned_to) : t.assigned_to,
      b.due_date !== undefined ? n(b.due_date) : t.due_date, doneDate,
      b.notes !== undefined ? n(b.notes) : t.notes, t.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/tasks/:id(\\d+)', (req, res) => {
  try { db.prepare('DELETE FROM construction_tasks WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── As-built splice records ───────────────────────────────────────────────────
router.post('/projects/:id(\\d+)/splices', (req, res) => {
  try {
    const p = getProject(req.params.id); if (!p) return res.status(404).json({ error: 'Not found' });
    const b = req.body || {};
    const r = db.prepare(`INSERT INTO construction_splices
      (project_id,enclosure,tray,fiber_in,fiber_out,loss_db,technician,spliced_at,photo_before,photo_after,notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      p.id, n(b.enclosure), n(b.tray), n(b.fiber_in), n(b.fiber_out),
      b.loss_db != null && b.loss_db !== '' ? +b.loss_db : null, n(b.technician),
      n(b.spliced_at) || localDateStr(), n(b.photo_before), n(b.photo_after), n(b.notes));
    // Interfunctional bridge: an as-built splice can light/allocate a real feeder core
    let bridged = null;
    if (p.feeder_id && b.core != null && b.core !== '') {
      const st = ['LIT', 'SPLITTER_INPUT', 'SPLITTER_OUTPUT', 'RESERVED'].includes(b.core_status) ? b.core_status : 'LIT';
      const core = db.prepare('SELECT * FROM fiber_cores WHERE feeder_id=? AND global_core=?').get(p.feeder_id, +b.core);
      if (core && core.status === 'DARK') {
        db.prepare('UPDATE fiber_cores SET status=?, connected_node=?, splice_tray=?, remarks=? WHERE id=?')
          .run(st, n(b.fiber_out) || n(b.technician) || 'as-built', n(b.tray), 'As-built splice (project #' + p.id + ')', core.id);
        db.prepare('INSERT INTO fiber_changelog (feeder_id,action,cores,node,result) VALUES (?,?,?,?,?)')
          .run(p.feeder_id, 'AS-BUILT SPLICE', '' + b.core, n(b.enclosure), `Core #${b.core} → ${st}`);
        bridged = { core: +b.core, status: st };
      }
    }
    res.json({ id: r.lastInsertRowid, bridged });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/splices/:id(\\d+)', (req, res) => {
  try { db.prepare('DELETE FROM construction_splices WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Photo references (store links/paths, not binary) ──────────────────────────
router.post('/projects/:id(\\d+)/photos', (req, res) => {
  try {
    const p = getProject(req.params.id); if (!p) return res.status(404).json({ error: 'Not found' });
    const b = req.body || {};
    if (!b.url) return res.status(400).json({ error: 'Photo url/reference required' });
    const kind = ['before', 'after', 'site', 'permit'].includes(b.kind) ? b.kind : 'site';
    const r = db.prepare('INSERT INTO construction_photos (project_id,kind,caption,url) VALUES (?,?,?,?)')
      .run(p.id, kind, n(b.caption), b.url);
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/photos/:id(\\d+)', (req, res) => {
  try { db.prepare('DELETE FROM construction_photos WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
