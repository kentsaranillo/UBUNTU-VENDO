'use strict';
/* ───────────────────────────────────────────────────────────────────────────────
 * Warehouses + locations (Module 2). Multi-warehouse with rack/shelf/bin, transfers,
 * cycle count / stock adjustment, and stock lock.
 *
 * NON-DISRUPTIVE INVARIANT: inventory.quantity stays the authoritative TOTAL across all
 * warehouses (every existing movement path already maintains it). Per-warehouse quantities live
 * in stock_levels, and the DEFAULT warehouse's quantity is DERIVED:
 *     default_qty(item) = inventory.quantity − Σ stock_levels(item, non-default warehouses)
 * So existing code that only touches inventory.quantity implicitly flows to the default warehouse,
 * and only explicit transfers/adjustments here ever write stock_levels. A transfer never changes
 * the total; a cycle-count adjustment changes the total by its delta.
 * ─────────────────────────────────────────────────────────────────────────────── */
const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { localDateTimeStr } = require('../lib/dates');

const n = v => (v == null || v === '') ? null : v;
const who = req => (req.user && req.user.username) || 'System';
const adminish = (req, res, next) => { if (!req.user || (req.user.role && !['admin', 'inventory', 'warehouse'].includes(req.user.role))) return res.status(403).json({ error: 'Not permitted' }); next(); };

(function migrate() {
  db.exec(`CREATE TABLE IF NOT EXISTS warehouses (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, code TEXT, branch TEXT, address TEXT,
    is_default INTEGER NOT NULL DEFAULT 0, locked INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now','localtime')))`);
  db.exec(`CREATE TABLE IF NOT EXISTS warehouse_locations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, warehouse_id INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'bin', code TEXT NOT NULL, parent_id INTEGER, notes TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS stock_levels (
    id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, warehouse_id INTEGER NOT NULL,
    quantity REAL NOT NULL DEFAULT 0, UNIQUE(item_id, warehouse_id))`);
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_stocklvl_wh ON stock_levels(warehouse_id)'); } catch (_) {}
  // Seed a default warehouse so single-warehouse operation keeps working out of the box.
  const hasDefault = db.prepare('SELECT id FROM warehouses WHERE is_default=1').get();
  if (!hasDefault) db.prepare("INSERT INTO warehouses (name, code, is_default) VALUES ('Main Warehouse','MAIN',1)").run();
})();

const defWh = () => db.prepare('SELECT * FROM warehouses WHERE is_default=1 ORDER BY id LIMIT 1').get();
const nonDefaultSum = itemId => db.prepare('SELECT COALESCE(SUM(quantity),0) q FROM stock_levels WHERE item_id=? AND warehouse_id<>?').get(itemId, defWh().id).q;
const levelAt = (itemId, whId) => {
  const d = defWh();
  if (whId == d.id) { const tot = (db.prepare('SELECT quantity q FROM inventory WHERE id=?').get(itemId) || { q: 0 }).q || 0; return Math.round((tot - nonDefaultSum(itemId)) * 1000) / 1000; }
  const r = db.prepare('SELECT quantity q FROM stock_levels WHERE item_id=? AND warehouse_id=?').get(itemId, whId);
  return r ? r.q : 0;
};
const setLevel = (itemId, whId, qty) => {
  db.prepare(`INSERT INTO stock_levels (item_id,warehouse_id,quantity) VALUES (?,?,?)
    ON CONFLICT(item_id,warehouse_id) DO UPDATE SET quantity=excluded.quantity`).run(itemId, whId, Math.round(qty * 1000) / 1000);
};
const logTxn = (itemId, movement, qty, cost, ref, notes, conductedBy) => {
  try { db.prepare(`INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,reference,notes,conducted_by,date)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(itemId, movement === 'transfer' ? 'transfer' : 'adjust', movement, qty, cost, ref, notes, conductedBy, localDateTimeStr()); } catch (_) {}
};

// ── Warehouses ───────────────────────────────────────────────────────────────
router.get('/', (req, res) => {
  try {
    const d = defWh();
    const totalAll = db.prepare('SELECT COALESCE(SUM(quantity),0) q FROM inventory').get().q;
    const nonDefTotal = db.prepare('SELECT COALESCE(SUM(quantity),0) q FROM stock_levels WHERE warehouse_id<>?').get(d.id).q;
    const rows = db.prepare('SELECT * FROM warehouses ORDER BY is_default DESC, name COLLATE NOCASE').all().map(w => {
      let qty, items;
      if (w.id === d.id) { qty = Math.round((totalAll - nonDefTotal) * 1000) / 1000; items = db.prepare('SELECT COUNT(*) c FROM inventory').get().c; }
      else { const s = db.prepare('SELECT COALESCE(SUM(quantity),0) q, COUNT(CASE WHEN quantity<>0 THEN 1 END) c FROM stock_levels WHERE warehouse_id=?').get(w.id); qty = s.q; items = s.c; }
      const locs = db.prepare('SELECT COUNT(*) c FROM warehouse_locations WHERE warehouse_id=?').get(w.id).c;
      return { ...w, stock_qty: qty, item_count: items, location_count: locs };
    });
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/', adminish, (req, res) => {
  try {
    const b = req.body || {}; if (!b.name || !String(b.name).trim()) return res.status(400).json({ error: 'Warehouse name is required' });
    const makeDefault = !!b.is_default;
    if (makeDefault) db.prepare('UPDATE warehouses SET is_default=0').run();
    const r = db.prepare('INSERT INTO warehouses (name,code,branch,address,is_default) VALUES (?,?,?,?,?)').run(String(b.name).trim(), n(b.code), n(b.branch), n(b.address), makeDefault ? 1 : 0);
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/:id', adminish, (req, res) => {
  try {
    const b = req.body || {};
    if (b.is_default) { db.prepare('UPDATE warehouses SET is_default=0').run(); db.prepare('UPDATE warehouses SET is_default=1 WHERE id=?').run(req.params.id); }
    db.prepare('UPDATE warehouses SET name=COALESCE(?,name), code=?, branch=?, address=?, active=COALESCE(?,active) WHERE id=?')
      .run(n(b.name) && String(b.name).trim(), n(b.code), n(b.branch), n(b.address), b.active == null ? null : (b.active ? 1 : 0), req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/:id/lock', adminish, (req, res) => {
  try { db.prepare('UPDATE warehouses SET locked=? WHERE id=?').run((req.body || {}).locked ? 1 : 0, req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Locations (rack / shelf / bin) ───────────────────────────────────────────
router.get('/:id/locations', (req, res) => {
  try { res.json(db.prepare('SELECT * FROM warehouse_locations WHERE warehouse_id=? ORDER BY kind, code').all(req.params.id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/:id/locations', adminish, (req, res) => {
  try {
    const b = req.body || {}; if (!b.code || !String(b.code).trim()) return res.status(400).json({ error: 'Location code is required' });
    const kind = ['rack', 'shelf', 'bin'].includes(b.kind) ? b.kind : 'bin';
    const r = db.prepare('INSERT INTO warehouse_locations (warehouse_id,kind,code,parent_id,notes) VALUES (?,?,?,?,?)').run(req.params.id, kind, String(b.code).trim(), n(b.parent_id) ? +b.parent_id : null, n(b.notes));
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/locations/:lid', adminish, (req, res) => {
  try { db.prepare('DELETE FROM warehouse_locations WHERE id=?').run(req.params.lid); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Per-warehouse stock ──────────────────────────────────────────────────────
router.get('/:id/stock', (req, res) => {
  try {
    const d = defWh(); const whId = +req.params.id;
    const items = db.prepare('SELECT id, name, sku, unit, unit_cost FROM inventory ORDER BY name COLLATE NOCASE').all();
    const rows = items.map(i => ({ ...i, quantity: levelAt(i.id, whId) })).filter(r => Math.abs(r.quantity) > 0.0001 || whId === d.id);
    res.json({ warehouse_id: whId, is_default: whId === d.id, rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Transfer between warehouses (never changes the item's total) ──────────────
router.post('/transfer', adminish, (req, res) => {
  try {
    const b = req.body || {}; const itemId = +b.item_id, fromId = +b.from_id, toId = +b.to_id, qty = Math.round((+b.quantity || 0) * 1000) / 1000;
    if (!itemId || !fromId || !toId) return res.status(400).json({ error: 'item, from and to are required' });
    if (fromId === toId) return res.status(400).json({ error: 'Source and destination must differ' });
    if (!(qty > 0)) return res.status(400).json({ error: 'Quantity must be greater than zero' });
    const from = db.prepare('SELECT * FROM warehouses WHERE id=?').get(fromId), to = db.prepare('SELECT * FROM warehouses WHERE id=?').get(toId);
    if (!from || !to) return res.status(404).json({ error: 'Warehouse not found' });
    if (from.locked || to.locked) return res.status(400).json({ error: 'A warehouse involved is locked for counting' });
    const d = defWh();
    const srcHave = levelAt(itemId, fromId);
    if (qty > srcHave + 0.0001) return res.status(400).json({ error: `Source holds only ${srcHave} of this item` });
    db.exec('BEGIN');
    try {
      if (fromId !== d.id) setLevel(itemId, fromId, srcHave - qty);       // default source is derived — nothing to write
      if (toId !== d.id) setLevel(itemId, toId, levelAt(itemId, toId) + qty);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    const cost = (db.prepare('SELECT unit_cost c FROM inventory WHERE id=?').get(itemId) || {}).c || null;
    logTxn(itemId, 'transfer', qty, cost, 'WH-XFER', `Transfer ${qty} from ${from.name} → ${to.name}`, who(req));
    res.json({ ok: true, from_qty: levelAt(itemId, fromId), to_qty: levelAt(itemId, toId) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Cycle count / stock adjustment at one warehouse (changes the total by the delta) ──
router.post('/:id/adjust', adminish, (req, res) => {
  try {
    const b = req.body || {}; const itemId = +b.item_id, whId = +req.params.id, counted = Math.round((+b.counted_qty) * 1000) / 1000;
    if (!itemId || !(counted >= 0)) return res.status(400).json({ error: 'item and a non-negative counted quantity are required' });
    const wh = db.prepare('SELECT * FROM warehouses WHERE id=?').get(whId); if (!wh) return res.status(404).json({ error: 'Warehouse not found' });
    const d = defWh();
    const current = levelAt(itemId, whId);
    const delta = Math.round((counted - current) * 1000) / 1000;
    if (Math.abs(delta) < 0.0001) return res.json({ ok: true, unchanged: true });
    db.exec('BEGIN');
    try {
      if (whId !== d.id) setLevel(itemId, whId, counted);
      // The count correction is a real gain/loss → adjust the authoritative total by the delta.
      db.prepare('UPDATE inventory SET quantity = ROUND(quantity + ?, 3) WHERE id=?').run(delta, itemId);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    const cost = (db.prepare('SELECT unit_cost c FROM inventory WHERE id=?').get(itemId) || {}).c || null;
    logTxn(itemId, 'adjustment', delta, cost, 'CYCLE-COUNT', `Cycle count at ${wh.name}: ${current} → ${counted} (${delta > 0 ? '+' : ''}${delta})` + (b.notes ? ' · ' + String(b.notes).slice(0, 100) : ''), who(req));
    res.json({ ok: true, warehouse: wh.name, was: current, now: counted, delta });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// One item's quantity across every warehouse (for the enriched item view).
router.get('/item/:itemId', (req, res) => {
  try {
    const itemId = +req.params.itemId;
    const rows = db.prepare('SELECT id, name, is_default FROM warehouses ORDER BY is_default DESC, name COLLATE NOCASE').all()
      .map(w => ({ warehouse_id: w.id, name: w.name, is_default: !!w.is_default, quantity: levelAt(itemId, w.id) }))
      .filter(r => Math.abs(r.quantity) > 0.0001 || r.is_default);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
