'use strict';
/* ───────────────────────────────────────────────────────────────────────────────
 * Serialized Asset lifecycle (Module 3). Individually-tracked units (ONU/router/OLT/switch/
 * MikroTik/firewall/UPS/battery) with serial/MAC/GPON, a status state-machine, QR/barcode, and
 * a full asset_history trail. Every status change is validated against allowed transitions and
 * logged. Search by serial / MAC / GPON / barcode.
 * ─────────────────────────────────────────────────────────────────────────────── */
const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { localDateStr, localDateTimeStr } = require('../lib/dates');

const n = v => (v == null || v === '') ? null : v;
const who = req => (req.user && req.user.username) || 'System';
const adminish = (req, res, next) => { if (!req.user || (req.user.role && !['admin', 'inventory', 'warehouse', 'technician'].includes(req.user.role))) return res.status(403).json({ error: 'Not permitted' }); next(); };

const STATUSES = ['available', 'reserved', 'installed', 'testing', 'returned', 'repair', 'lost', 'disposed', 'retired'];
// Allowed transitions — the lifecycle. Terminal states (disposed/retired) have none.
const TRANSITIONS = {
  available: ['reserved', 'installed', 'testing', 'repair', 'lost', 'disposed', 'retired'],
  reserved: ['available', 'installed', 'testing'],
  installed: ['returned', 'repair', 'lost'],
  testing: ['available', 'repair', 'disposed', 'installed'],
  returned: ['testing', 'repair', 'available'],
  repair: ['available', 'testing', 'disposed'],
  lost: ['available'],
  disposed: [], retired: [],
};

(function migrate() {
  db.exec(`CREATE TABLE IF NOT EXISTS serialized_assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT, brand TEXT, model TEXT,
    serial_number TEXT, mac_address TEXT, gpon_serial TEXT, pon_password TEXT,
    item_id INTEGER, warehouse_id INTEGER, location_id INTEGER,
    purchase_date TEXT, warranty_until TEXT, cost REAL,
    status TEXT NOT NULL DEFAULT 'available', assigned_customer_id INTEGER, assigned_technician_id INTEGER,
    barcode TEXT, qr_code TEXT, notes TEXT, created_at TEXT DEFAULT (datetime('now','localtime')))`);
  db.exec(`CREATE TABLE IF NOT EXISTS asset_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, asset_id INTEGER NOT NULL REFERENCES serialized_assets(id) ON DELETE CASCADE,
    from_status TEXT, to_status TEXT, action TEXT, ref TEXT, notes TEXT, actor TEXT,
    at TEXT DEFAULT (datetime('now','localtime')))`);
  for (const s of ['CREATE INDEX IF NOT EXISTS idx_asset_serial ON serialized_assets(serial_number)',
    'CREATE INDEX IF NOT EXISTS idx_asset_mac ON serialized_assets(mac_address)',
    'CREATE INDEX IF NOT EXISTS idx_asset_status ON serialized_assets(status)',
    'CREATE INDEX IF NOT EXISTS idx_asset_hist ON asset_history(asset_id)']) { try { db.exec(s); } catch (_) {} }
})();

const logHist = (assetId, from, to, action, notes, actor, ref) =>
  db.prepare('INSERT INTO asset_history (asset_id,from_status,to_status,action,ref,notes,actor) VALUES (?,?,?,?,?,?,?)').run(assetId, from, to, action, n(ref), n(notes), actor);

// ── List / search ────────────────────────────────────────────────────────────
router.get('/', (req, res) => {
  try {
    const cond = [], p = [];
    if (req.query.status) { cond.push('a.status=?'); p.push(req.query.status); }
    if (req.query.category) { cond.push('a.category=?'); p.push(req.query.category); }
    if (req.query.item_id) { cond.push('a.item_id=?'); p.push(req.query.item_id); }
    if (req.query.q) { const q = '%' + String(req.query.q).trim() + '%'; cond.push('(a.serial_number LIKE ? OR a.mac_address LIKE ? OR a.gpon_serial LIKE ? OR a.barcode LIKE ? OR a.model LIKE ?)'); p.push(q, q, q, q, q); }
    const where = cond.length ? ' WHERE ' + cond.join(' AND ') : '';
    res.json(db.prepare(`SELECT a.*, c.name AS customer_name, e.name AS technician_name, w.name AS warehouse_name
      FROM serialized_assets a
      LEFT JOIN clients c ON c.id=a.assigned_customer_id
      LEFT JOIN employees e ON e.id=a.assigned_technician_id
      LEFT JOIN warehouses w ON w.id=a.warehouse_id
      ${where} ORDER BY a.id DESC LIMIT 500`).all(...p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Status counts for the filter chips / dashboard.
router.get('/summary', (req, res) => {
  try {
    const byStatus = Object.fromEntries(STATUSES.map(s => [s, 0]));
    for (const r of db.prepare('SELECT status, COUNT(*) c FROM serialized_assets GROUP BY status').all()) byStatus[r.status] = r.c;
    const byCat = db.prepare('SELECT COALESCE(category,\'(uncategorized)\') category, COUNT(*) c FROM serialized_assets GROUP BY category ORDER BY c DESC').all();
    res.json({ total: db.prepare('SELECT COUNT(*) c FROM serialized_assets').get().c, by_status: byStatus, by_category: byCat, transitions: TRANSITIONS });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/:id', (req, res) => {
  try {
    const a = db.prepare(`SELECT a.*, c.name AS customer_name, e.name AS technician_name, w.name AS warehouse_name
      FROM serialized_assets a LEFT JOIN clients c ON c.id=a.assigned_customer_id LEFT JOIN employees e ON e.id=a.assigned_technician_id LEFT JOIN warehouses w ON w.id=a.warehouse_id WHERE a.id=?`).get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Not found' });
    a.history = db.prepare('SELECT * FROM asset_history WHERE asset_id=? ORDER BY id DESC').all(req.params.id);
    a.allowed = TRANSITIONS[a.status] || [];
    res.json(a);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Create (auto QR/barcode) ─────────────────────────────────────────────────
router.post('/', adminish, (req, res) => {
  try {
    const b = req.body || {};
    if (!b.serial_number && !b.mac_address) return res.status(400).json({ error: 'Serial number or MAC is required' });
    const status = STATUSES.includes(b.status) ? b.status : 'available';
    const r = db.prepare(`INSERT INTO serialized_assets (category,brand,model,serial_number,mac_address,gpon_serial,pon_password,item_id,warehouse_id,location_id,purchase_date,warranty_until,cost,status,notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(n(b.category), n(b.brand), n(b.model), n(b.serial_number), n(b.mac_address), n(b.gpon_serial), n(b.pon_password),
      n(b.item_id) ? +b.item_id : null, n(b.warehouse_id) ? +b.warehouse_id : null, n(b.location_id) ? +b.location_id : null, n(b.purchase_date), n(b.warranty_until), n(b.cost) ? +b.cost : null, status, n(b.notes));
    const id = r.lastInsertRowid;
    // Auto QR + barcode. Barcode = serial (or ASSET-<id>); QR carries a small JSON payload.
    const barcode = (b.serial_number && String(b.serial_number).trim()) || ('ASSET-' + String(id).padStart(6, '0'));
    const qr = JSON.stringify({ t: 'asset', id, sn: b.serial_number || null, mac: b.mac_address || null });
    db.prepare('UPDATE serialized_assets SET barcode=?, qr_code=? WHERE id=?').run(barcode, qr, id);
    logHist(id, null, status, 'created', b.notes || null, who(req), null);
    res.json({ id, barcode });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/:id', adminish, (req, res) => {
  try {
    const b = req.body || {};
    db.prepare(`UPDATE serialized_assets SET category=?,brand=?,model=?,serial_number=?,mac_address=?,gpon_serial=?,pon_password=?,
      item_id=?,warehouse_id=?,location_id=?,purchase_date=?,warranty_until=?,cost=?,notes=? WHERE id=?`)
      .run(n(b.category), n(b.brand), n(b.model), n(b.serial_number), n(b.mac_address), n(b.gpon_serial), n(b.pon_password),
        n(b.item_id) ? +b.item_id : null, n(b.warehouse_id) ? +b.warehouse_id : null, n(b.location_id) ? +b.location_id : null,
        n(b.purchase_date), n(b.warranty_until), n(b.cost) ? +b.cost : null, n(b.notes), req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── Status transition (the state machine) ──────────────────────────────────────
 * Validates the move is allowed, applies assignment side-effects, logs history. */
router.post('/:id/transition', adminish, (req, res) => {
  try {
    const b = req.body || {}; const to = b.to;
    const a = db.prepare('SELECT * FROM serialized_assets WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Not found' });
    if (!STATUSES.includes(to)) return res.status(400).json({ error: 'Unknown status' });
    const allowed = TRANSITIONS[a.status] || [];
    if (to !== a.status && !allowed.includes(to)) return res.status(400).json({ error: `Cannot move ${a.status} → ${to}. Allowed: ${allowed.join(', ') || '(none — terminal)'}` });
    // Side-effects
    let custId = a.assigned_customer_id, techId = a.assigned_technician_id, whId = a.warehouse_id;
    if (to === 'installed') { if (!b.customer_id && !custId) return res.status(400).json({ error: 'Installing requires a customer' }); if (b.customer_id) custId = +b.customer_id; if (b.technician_id) techId = +b.technician_id; whId = null; }
    if (['available', 'returned', 'testing', 'repair', 'disposed', 'retired'].includes(to)) { custId = null; if (b.warehouse_id) whId = +b.warehouse_id; }
    db.exec('BEGIN');
    try {
      db.prepare('UPDATE serialized_assets SET status=?, assigned_customer_id=?, assigned_technician_id=?, warehouse_id=? WHERE id=?').run(to, custId, techId, whId, a.id);
      logHist(a.id, a.status, to, b.action || ('→ ' + to), b.notes || null, who(req), b.ref || null);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    // Auto-link to the customer's equipment on install (Module 4).
    if (to === 'installed' && custId) { try { require('./customer-assets').linkOnInstall(a.id, custId, techId); } catch (_) {} }
    res.json({ ok: true, status: to });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports.STATUSES = STATUSES;
module.exports.TRANSITIONS = TRANSITIONS;
