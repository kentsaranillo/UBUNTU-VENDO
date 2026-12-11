'use strict';
/* ───────────────────────────────────────────────────────────────────────────────
 * Notifications center + Inventory dashboard KPIs (Module 6 — final asset-lifecycle module).
 * The generator scans the whole inventory estate and raises actionable alerts (low stock,
 * reorder, warranty expiring, POs awaiting approval, repairs ready). Idempotent per day+key.
 * The dashboard endpoint rolls up the estate into the spec's KPI cards.
 * ─────────────────────────────────────────────────────────────────────────────── */
const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { localDateStr } = require('../lib/dates');

const who = req => (req.user && req.user.username) || 'System';
const one = (sql, ...a) => { try { return db.prepare(sql).get(...a).n; } catch (_) { return 0; } };

(function migrate() {
  db.exec(`CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, title TEXT, body TEXT,
    ref_type TEXT, ref_id INTEGER, severity TEXT DEFAULT 'info', dedup_key TEXT,
    is_read INTEGER NOT NULL DEFAULT 0, created_at TEXT DEFAULT (datetime('now','localtime')))`);
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_notif_read ON notifications(is_read, created_at)'); } catch (_) {}
})();

// Raise a notification unless an UNREAD one with the same dedup_key already exists today.
function raise(kind, title, body, opts = {}) {
  const key = opts.dedup_key || (kind + ':' + localDateStr());
  if (db.prepare('SELECT 1 x FROM notifications WHERE dedup_key=? AND is_read=0').get(key)) return 0;
  db.prepare('INSERT INTO notifications (kind,title,body,ref_type,ref_id,severity,dedup_key) VALUES (?,?,?,?,?,?,?)')
    .run(kind, title, body || null, opts.ref_type || null, opts.ref_id || null, opts.severity || 'info', key);
  return 1;
}

// Scan the estate and raise alerts. Returns how many were created.
function generate() {
  let created = 0;
  try {
    const low = one("SELECT COUNT(*) n FROM inventory WHERE COALESCE(reorder_level,0)>0 AND quantity<=reorder_level");
    if (low) created += raise('low_stock', low + ' item(s) at/below reorder level', 'Open Procurement → Reorder to raise a purchase request.', { severity: 'warning', ref_type: 'reorder' });
    const oos = one('SELECT COUNT(*) n FROM inventory WHERE quantity<=0');
    if (oos) created += raise('out_of_stock', oos + ' item(s) out of stock', null, { severity: 'danger' });
  } catch (_) {}
  try {
    const w = one("SELECT COUNT(*) n FROM serialized_assets WHERE warranty_until IS NOT NULL AND date(warranty_until) BETWEEN date('now','localtime') AND date('now','localtime','+30 day') AND status NOT IN ('disposed','retired')");
    if (w) created += raise('warranty_expiring', w + ' asset warranty(ies) expiring in 30 days', null, { severity: 'warning' });
  } catch (_) {}
  try {
    for (const pr of db.prepare("SELECT id, pr_no FROM purchase_requests WHERE status='pending'").all())
      created += raise('po_approval', 'Purchase request ' + (pr.pr_no || '#' + pr.id) + ' awaits approval', null, { severity: 'info', ref_type: 'pr', ref_id: pr.id, dedup_key: 'pr-approve:' + pr.id });
  } catch (_) {}
  try {
    const ready = one("SELECT COUNT(*) n FROM repairs WHERE status='ready'");
    if (ready) created += raise('repair_complete', ready + ' repair(s) ready for release', null, { severity: 'success', ref_type: 'repair' });
  } catch (_) {}
  return created;
}
router.generate = generate;

// ── Notifications API ─────────────────────────────────────────────────────────
router.get('/', (req, res) => {
  try {
    const where = req.query.unread ? ' WHERE is_read=0' : '';
    res.json(db.prepare(`SELECT * FROM notifications${where} ORDER BY is_read ASC, id DESC LIMIT 100`).all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/count', (req, res) => { try { res.json({ unread: one('SELECT COUNT(*) n FROM notifications WHERE is_read=0') }); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/generate', (req, res) => { try { res.json({ ok: true, created: generate() }); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/:id/read', (req, res) => { try { db.prepare('UPDATE notifications SET is_read=1 WHERE id=?').run(req.params.id); res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/read-all', (req, res) => { try { const r = db.prepare('UPDATE notifications SET is_read=1 WHERE is_read=0').run(); res.json({ ok: true, marked: r.changes }); } catch (e) { res.status(500).json({ error: e.message }); } });

// ── Inventory dashboard KPIs ────────────────────────────────────────────────
router.get('/dashboard', (req, res) => {
  try {
    const r2 = v => Math.round((+v || 0) * 100) / 100;
    // dead stock = qty on hand but no outbound movement in 90 days; fast = most outbound in 30 days
    let dead = 0, fast = [];
    try { dead = one(`SELECT COUNT(*) n FROM inventory i WHERE i.quantity>0 AND NOT EXISTS
      (SELECT 1 FROM inventory_transactions t WHERE t.item_id=i.id AND t.type='out' AND date(t.date)>=date('now','localtime','-90 day'))`); } catch (_) {}
    try { fast = db.prepare(`SELECT i.name, COALESCE(SUM(t.quantity),0) moved FROM inventory_transactions t JOIN inventory i ON i.id=t.item_id
      WHERE t.type='out' AND date(t.date)>=date('now','localtime','-30 day') GROUP BY t.item_id ORDER BY moved DESC LIMIT 5`).all(); } catch (_) {}
    res.json({
      total_inventory_value: r2(db.prepare('SELECT COALESCE(SUM(quantity*unit_cost),0) v FROM inventory').get().v),
      total_items: one('SELECT COUNT(*) n FROM inventory'),
      low_stock: one("SELECT COUNT(*) n FROM inventory WHERE COALESCE(reorder_level,0)>0 AND quantity<=reorder_level"),
      out_of_stock: one('SELECT COUNT(*) n FROM inventory WHERE quantity<=0'),
      dead_stock: dead,
      fast_moving: fast,
      warehouses: one('SELECT COUNT(*) n FROM warehouses'),
      suppliers: one('SELECT COUNT(*) n FROM suppliers WHERE active=1'),
      pending_prs: one("SELECT COUNT(*) n FROM purchase_requests WHERE status='pending'"),
      open_pos: one("SELECT COUNT(*) n FROM purchase_orders WHERE status IN ('draft','sent','partial')"),
      serialized_available: one("SELECT COUNT(*) n FROM serialized_assets WHERE status='available'"),
      serialized_installed: one("SELECT COUNT(*) n FROM serialized_assets WHERE status='installed'"),
      warranty_expiring: one("SELECT COUNT(*) n FROM serialized_assets WHERE warranty_until IS NOT NULL AND date(warranty_until) BETWEEN date('now','localtime') AND date('now','localtime','+30 day') AND status NOT IN ('disposed','retired')"),
      open_repairs: one("SELECT COUNT(*) n FROM repairs WHERE status NOT IN ('released','scrapped')"),
      customer_assets_active: one("SELECT COUNT(*) n FROM customer_assets WHERE status='active'"),
      today_material_cost: r2(db.prepare("SELECT COALESCE(SUM(quantity*unit_cost),0) v FROM inventory_transactions WHERE movement_type='repair' AND date(date)=date('now','localtime')").get().v),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
