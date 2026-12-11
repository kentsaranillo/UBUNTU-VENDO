'use strict';
/* ───────────────────────────────────────────────────────────────────────────────
 * Customer Asset tracking (Module 4). Binds equipment (ONU/router/drop cable/splitter port/
 * fiber core) to a customer on install, and recovers it on disconnect. Auto-links from the
 * serialized-asset lifecycle: an asset moving to 'installed' with a customer creates a
 * customer_assets row here; recovering a customer sends their serialized assets back to 'testing'.
 * ─────────────────────────────────────────────────────────────────────────────── */
const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { localDateStr, localDateTimeStr } = require('../lib/dates');

const n = v => (v == null || v === '') ? null : v;
const who = req => (req.user && req.user.username) || 'System';
const adminish = (req, res, next) => { if (!req.user || (req.user.role && !['admin', 'inventory', 'warehouse', 'technician'].includes(req.user.role))) return res.status(403).json({ error: 'Not permitted' }); next(); };

(function migrate() {
  db.exec(`CREATE TABLE IF NOT EXISTS customer_assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, asset_id INTEGER, item_id INTEGER,
    kind TEXT, label TEXT, quantity REAL, splitter_port TEXT, fiber_core TEXT,
    technician_id INTEGER, install_date TEXT, warranty_until TEXT, gps_lat REAL, gps_lng REAL, photo TEXT,
    status TEXT NOT NULL DEFAULT 'active', recovered_at TEXT, recovered_by TEXT, notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime')))`);
  for (const s of ['CREATE INDEX IF NOT EXISTS idx_custasset_cust ON customer_assets(customer_id, status)',
    'CREATE INDEX IF NOT EXISTS idx_custasset_asset ON customer_assets(asset_id)']) { try { db.exec(s); } catch (_) {} }
})();

// Auto-link an installed serialized asset to a customer (called from the asset state-machine).
// Idempotent: one ACTIVE row per (asset, customer).
function linkOnInstall(assetId, customerId, technicianId) {
  try {
    if (!assetId || !customerId) return 0;
    if (db.prepare("SELECT 1 x FROM customer_assets WHERE asset_id=? AND customer_id=? AND status='active'").get(assetId, customerId)) return 0;
    const a = db.prepare('SELECT category, model, serial_number, warranty_until FROM serialized_assets WHERE id=?').get(assetId) || {};
    db.prepare(`INSERT INTO customer_assets (customer_id, asset_id, kind, label, technician_id, install_date, warranty_until, status)
      VALUES (?,?,?,?,?,?,?, 'active')`).run(customerId, assetId, (a.category || 'equipment').toLowerCase(),
      [a.model, a.serial_number].filter(Boolean).join(' ') || null, technicianId || null, localDateStr(), a.warranty_until || null);
    return 1;
  } catch (_) { return 0; }
}
router.linkOnInstall = linkOnInstall;

/* Recover a customer's equipment when they disconnect: mark every ACTIVE customer_assets row
 * recovered, and send any linked serialized asset back to 'testing' (available again after QA),
 * clearing its customer. Returns how many were recovered. Idempotent. */
function recoverCustomer(customerId, actor) {
  if (!customerId) return { recovered: 0, assets_returned: 0 };
  const rows = db.prepare("SELECT * FROM customer_assets WHERE customer_id=? AND status='active'").all(customerId);
  if (!rows.length) return { recovered: 0, assets_returned: 0 };
  const now = localDateTimeStr();
  let returned = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      db.prepare("UPDATE customer_assets SET status='recovered', recovered_at=?, recovered_by=? WHERE id=?").run(now, actor || 'System', r.id);
      if (r.asset_id) {
        const a = db.prepare('SELECT status FROM serialized_assets WHERE id=?').get(r.asset_id);
        if (a && a.status === 'installed') {
          db.prepare("UPDATE serialized_assets SET status='testing', assigned_customer_id=NULL WHERE id=?").run(r.asset_id);
          try { db.prepare("INSERT INTO asset_history (asset_id,from_status,to_status,action,notes,actor) VALUES (?,?,?,?,?,?)").run(r.asset_id, 'installed', 'testing', 'recovered', 'Customer disconnected — recovered to testing', actor || 'System'); } catch (_) {}
          returned++;
        }
      }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { recovered: rows.length, assets_returned: returned };
}
router.recoverCustomer = recoverCustomer;

// ── API ──────────────────────────────────────────────────────────────────────
router.get('/', (req, res) => {
  try {
    const cond = [], p = [];
    if (req.query.customer_id) { cond.push('ca.customer_id=?'); p.push(req.query.customer_id); }
    if (req.query.status) { cond.push('ca.status=?'); p.push(req.query.status); }
    if (req.query.kind) { cond.push('ca.kind=?'); p.push(req.query.kind); }
    const where = cond.length ? ' WHERE ' + cond.join(' AND ') : '';
    res.json(db.prepare(`SELECT ca.*, c.name AS customer_name, c.account_no, e.name AS technician_name,
      a.serial_number, a.mac_address, a.status AS asset_status
      FROM customer_assets ca LEFT JOIN clients c ON c.id=ca.customer_id LEFT JOIN employees e ON e.id=ca.technician_id
      LEFT JOIN serialized_assets a ON a.id=ca.asset_id ${where} ORDER BY ca.id DESC LIMIT 500`).all(...p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Report rollup: installed by kind + recovered count.
router.get('/summary', (req, res) => {
  try {
    const active = db.prepare("SELECT COALESCE(kind,'other') kind, COUNT(*) c FROM customer_assets WHERE status='active' GROUP BY kind ORDER BY c DESC").all();
    res.json({ active_total: db.prepare("SELECT COUNT(*) c FROM customer_assets WHERE status='active'").get().c,
      recovered_total: db.prepare("SELECT COUNT(*) c FROM customer_assets WHERE status='recovered'").get().c,
      active_by_kind: active });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Manually assign equipment to a customer (serialized asset, or a bulk material line).
router.post('/', adminish, (req, res) => {
  try {
    const b = req.body || {}; if (!b.customer_id) return res.status(400).json({ error: 'customer is required' });
    if (b.asset_id) { const r = linkOnInstall(+b.asset_id, +b.customer_id, n(b.technician_id) ? +b.technician_id : null); return res.json({ ok: true, linked: r }); }
    const r = db.prepare(`INSERT INTO customer_assets (customer_id,item_id,kind,label,quantity,splitter_port,fiber_core,technician_id,install_date,gps_lat,gps_lng,notes,status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'active')`).run(+b.customer_id, n(b.item_id) ? +b.item_id : null, n(b.kind), n(b.label), n(b.quantity) ? +b.quantity : null,
      n(b.splitter_port), n(b.fiber_core), n(b.technician_id) ? +b.technician_id : null, b.install_date || localDateStr(), n(b.gps_lat), n(b.gps_lng), n(b.notes));
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Recover one line, or a whole customer.
router.post('/:id/recover', adminish, (req, res) => {
  try {
    const r = db.prepare('SELECT * FROM customer_assets WHERE id=?').get(req.params.id);
    if (!r) return res.status(404).json({ error: 'Not found' });
    if (r.status !== 'active') return res.json({ ok: true, unchanged: true });
    db.prepare("UPDATE customer_assets SET status='recovered', recovered_at=?, recovered_by=? WHERE id=?").run(localDateTimeStr(), who(req), r.id);
    if (r.asset_id) { try { db.prepare("UPDATE serialized_assets SET status='testing', assigned_customer_id=NULL WHERE id=? AND status='installed'").run(r.asset_id); db.prepare("INSERT INTO asset_history (asset_id,from_status,to_status,action,notes,actor) VALUES (?,?,?,?,?,?)").run(r.asset_id, 'installed', 'testing', 'recovered', 'Recovered from customer', who(req)); } catch (_) {} }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/recover-customer/:customer_id', adminish, (req, res) => {
  try { res.json({ ok: true, ...recoverCustomer(+req.params.customer_id, who(req)) }); } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
