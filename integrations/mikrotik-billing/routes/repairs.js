'use strict';
/* ───────────────────────────────────────────────────────────────────────────────
 * Repair Center + Warranty (Module 5). Equipment intake → diagnosis → repair → ready →
 * released / scrapped, with cost + parts + technician, tied to the serialized-asset lifecycle
 * (a repair puts its asset in 'repair'; release → available; scrap → disposed). Warranty claims
 * against suppliers. Reports: defective items, repair cost, warranty claims.
 * ─────────────────────────────────────────────────────────────────────────────── */
const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { localDateStr, localDateTimeStr } = require('../lib/dates');

const n = v => (v == null || v === '') ? null : v;
const who = req => (req.user && req.user.username) || 'System';
const adminish = (req, res, next) => { if (!req.user || (req.user.role && !['admin', 'inventory', 'warehouse', 'technician'].includes(req.user.role))) return res.status(403).json({ error: 'Not permitted' }); next(); };
const pad = (p, id) => p + '-' + String(id).padStart(6, '0');

const REPAIR_STATUS = ['received', 'diagnosing', 'repairing', 'ready', 'released', 'scrapped'];
const REPAIR_NEXT = { received: ['diagnosing', 'scrapped'], diagnosing: ['repairing', 'ready', 'scrapped'], repairing: ['ready', 'scrapped'], ready: ['released', 'repairing'], released: [], scrapped: [] };

(function migrate() {
  db.exec(`CREATE TABLE IF NOT EXISTS repairs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, repair_no TEXT, asset_id INTEGER, item_id INTEGER, customer_id INTEGER,
    reported_fault TEXT, diagnosis TEXT, status TEXT NOT NULL DEFAULT 'received', technician_id INTEGER,
    repair_cost REAL, parts_used TEXT, under_warranty INTEGER DEFAULT 0, notes TEXT,
    received_at TEXT DEFAULT (datetime('now','localtime')), released_at TEXT, received_by TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS warranty_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT, claim_no TEXT, asset_id INTEGER, supplier_id INTEGER, repair_id INTEGER,
    status TEXT NOT NULL DEFAULT 'open', fault TEXT, resolution TEXT, notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime')), closed_at TEXT, created_by TEXT)`);
  for (const s of ['CREATE INDEX IF NOT EXISTS idx_repairs_status ON repairs(status)',
    'CREATE INDEX IF NOT EXISTS idx_repairs_asset ON repairs(asset_id)',
    'CREATE INDEX IF NOT EXISTS idx_wc_status ON warranty_claims(status)']) { try { db.exec(s); } catch (_) {} }
})();

const setAsset = (assetId, status, note, actor) => {
  if (!assetId) return;
  try {
    const a = db.prepare('SELECT status FROM serialized_assets WHERE id=?').get(assetId); if (!a) return;
    db.prepare('UPDATE serialized_assets SET status=? WHERE id=?').run(status, assetId);
    db.prepare('INSERT INTO asset_history (asset_id,from_status,to_status,action,notes,actor) VALUES (?,?,?,?,?,?)').run(assetId, a.status, status, 'repair', note || null, actor || 'System');
  } catch (_) {}
};

// ── Repairs ──────────────────────────────────────────────────────────────────
router.get('/', (req, res) => {
  try {
    const cond = [], p = [];
    if (req.query.status) { cond.push('r.status=?'); p.push(req.query.status); }
    if (req.query.open) cond.push("r.status NOT IN ('released','scrapped')");
    const where = cond.length ? ' WHERE ' + cond.join(' AND ') : '';
    res.json(db.prepare(`SELECT r.*, a.serial_number, a.category, a.model, c.name AS customer_name, e.name AS technician_name
      FROM repairs r LEFT JOIN serialized_assets a ON a.id=r.asset_id LEFT JOIN clients c ON c.id=r.customer_id LEFT JOIN employees e ON e.id=r.technician_id
      ${where} ORDER BY r.id DESC LIMIT 500`).all(...p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/summary', (req, res) => {
  try {
    const byStatus = Object.fromEntries(REPAIR_STATUS.map(s => [s, 0]));
    for (const r of db.prepare('SELECT status, COUNT(*) c FROM repairs GROUP BY status').all()) byStatus[r.status] = r.c;
    res.json({ open: db.prepare("SELECT COUNT(*) c FROM repairs WHERE status NOT IN ('released','scrapped')").get().c,
      total_cost: db.prepare("SELECT COALESCE(SUM(repair_cost),0) c FROM repairs").get().c,
      scrapped: byStatus.scrapped, by_status: byStatus, next: REPAIR_NEXT,
      open_claims: db.prepare("SELECT COUNT(*) c FROM warranty_claims WHERE status NOT IN ('closed','rejected','replaced')").get().c });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/:id', (req, res) => {
  try {
    const r = db.prepare(`SELECT r.*, a.serial_number, a.category, a.model, c.name AS customer_name, e.name AS technician_name
      FROM repairs r LEFT JOIN serialized_assets a ON a.id=r.asset_id LEFT JOIN clients c ON c.id=r.customer_id LEFT JOIN employees e ON e.id=r.technician_id WHERE r.id=?`).get(req.params.id);
    if (!r) return res.status(404).json({ error: 'Not found' });
    r.next = REPAIR_NEXT[r.status] || [];
    r.claims = db.prepare('SELECT * FROM warranty_claims WHERE repair_id=? ORDER BY id DESC').all(req.params.id);
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Intake — receive equipment for repair (puts the linked asset in 'repair').
router.post('/', adminish, (req, res) => {
  try {
    const b = req.body || {};
    if (!b.asset_id && !b.item_id) return res.status(400).json({ error: 'Pick a serialized asset or an item' });
    let id;
    db.exec('BEGIN');
    try {
      const r = db.prepare(`INSERT INTO repairs (asset_id,item_id,customer_id,reported_fault,technician_id,under_warranty,notes,received_by)
        VALUES (?,?,?,?,?,?,?,?)`).run(n(b.asset_id) ? +b.asset_id : null, n(b.item_id) ? +b.item_id : null, n(b.customer_id) ? +b.customer_id : null,
        n(b.reported_fault), n(b.technician_id) ? +b.technician_id : null, b.under_warranty ? 1 : 0, n(b.notes), who(req));
      id = r.lastInsertRowid; db.prepare('UPDATE repairs SET repair_no=? WHERE id=?').run(pad('RMA', id), id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    if (b.asset_id) setAsset(+b.asset_id, 'repair', 'Received for repair ' + pad('RMA', id), who(req));
    res.json({ id, repair_no: pad('RMA', id) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/:id', adminish, (req, res) => {
  try {
    const b = req.body || {};
    db.prepare('UPDATE repairs SET diagnosis=COALESCE(?,diagnosis), technician_id=COALESCE(?,technician_id), repair_cost=COALESCE(?,repair_cost), parts_used=COALESCE(?,parts_used), notes=COALESCE(?,notes) WHERE id=?')
      .run(n(b.diagnosis), n(b.technician_id) ? +b.technician_id : null, n(b.repair_cost) != null ? +b.repair_cost : null, n(b.parts_used), n(b.notes), req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Advance repair status; release → asset available, scrap → asset disposed.
router.post('/:id/status', adminish, (req, res) => {
  try {
    const to = (req.body || {}).status;
    const r = db.prepare('SELECT * FROM repairs WHERE id=?').get(req.params.id);
    if (!r) return res.status(404).json({ error: 'Not found' });
    if (!REPAIR_STATUS.includes(to)) return res.status(400).json({ error: 'Unknown status' });
    const allowed = REPAIR_NEXT[r.status] || [];
    if (to !== r.status && !allowed.includes(to)) return res.status(400).json({ error: `Cannot move ${r.status} → ${to}. Allowed: ${allowed.join(', ') || '(none)'}` });
    db.prepare('UPDATE repairs SET status=?' + (to === 'released' || to === 'scrapped' ? ', released_at=?' : '') + ' WHERE id=?')
      .run(...(to === 'released' || to === 'scrapped' ? [to, localDateTimeStr(), r.id] : [to, r.id]));
    if (r.asset_id && to === 'released') setAsset(r.asset_id, 'available', 'Repair released — back to stock', who(req));
    if (r.asset_id && to === 'scrapped') setAsset(r.asset_id, 'disposed', 'Scrapped from repair', who(req));
    res.json({ ok: true, status: to });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Warranty claims ──────────────────────────────────────────────────────────
router.get('/warranty/claims', (req, res) => {
  try {
    const where = req.query.status ? ' WHERE wc.status=?' : '';
    res.json(db.prepare(`SELECT wc.*, a.serial_number, s.name AS supplier_name FROM warranty_claims wc
      LEFT JOIN serialized_assets a ON a.id=wc.asset_id LEFT JOIN suppliers s ON s.id=wc.supplier_id${where} ORDER BY wc.id DESC`).all(...(req.query.status ? [req.query.status] : [])));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/warranty/claims', adminish, (req, res) => {
  try {
    const b = req.body || {}; if (!b.asset_id && !b.repair_id) return res.status(400).json({ error: 'asset or repair required' });
    const r = db.prepare('INSERT INTO warranty_claims (asset_id,supplier_id,repair_id,status,fault,notes,created_by) VALUES (?,?,?,?,?,?,?)')
      .run(n(b.asset_id) ? +b.asset_id : null, n(b.supplier_id) ? +b.supplier_id : null, n(b.repair_id) ? +b.repair_id : null, 'open', n(b.fault), n(b.notes), who(req));
    const id = r.lastInsertRowid; db.prepare('UPDATE warranty_claims SET claim_no=? WHERE id=?').run(pad('WC', id), id);
    res.json({ id, claim_no: pad('WC', id) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/warranty/claims/:id/status', adminish, (req, res) => {
  try {
    const b = req.body || {}; if (!['open', 'approved', 'rejected', 'replaced', 'closed'].includes(b.status)) return res.status(400).json({ error: 'Invalid status' });
    const term = ['rejected', 'replaced', 'closed'].includes(b.status);
    db.prepare('UPDATE warranty_claims SET status=?, resolution=COALESCE(?,resolution)' + (term ? ', closed_at=?' : '') + ' WHERE id=?')
      .run(...(term ? [b.status, n(b.resolution), localDateTimeStr(), req.params.id] : [b.status, n(b.resolution), req.params.id]));
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
