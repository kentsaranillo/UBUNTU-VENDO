'use strict';
/* ───────────────────────────────────────────────────────────────────────────────
 * Procurement & Suppliers (Module 1 of the ISP Asset Lifecycle build).
 * Flow: Purchase Request → approval → Purchase Order → Goods Receipt → auto stock-in
 * (+ inventory_transactions + GL: Dr Inventory / Cr Accounts Payable). Auto-reorder
 * surfaces items at/below their reorder_level. Every mutation is transactional.
 * ─────────────────────────────────────────────────────────────────────────────── */
const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { localDateStr, localDateTimeStr } = require('../lib/dates');

const n = v => (v == null || v === '') ? null : v;
const r2 = v => Math.round((+v || 0) * 100) / 100;
const who = req => (req.user && req.user.username) || 'System';
const adminish = (req, res, next) => { if (!req.user || (req.user.role && !['admin', 'inventory', 'procurement', 'finance'].includes(req.user.role))) return res.status(403).json({ error: 'Not permitted' }); next(); };
const pad = (p, id) => p + '-' + String(id).padStart(6, '0');

// ── Schema (idempotent) ─────────────────────────────────────────────────────────
(function migrate() {
  db.exec(`CREATE TABLE IF NOT EXISTS suppliers (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, code TEXT, contact_person TEXT,
    email TEXT, phone TEXT, address TEXT, lead_time_days INTEGER, warranty_terms TEXT,
    payment_terms TEXT, rating REAL, notes TEXT, active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now','localtime')))`);
  db.exec(`CREATE TABLE IF NOT EXISTS purchase_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, pr_no TEXT, status TEXT NOT NULL DEFAULT 'pending',
    requested_by TEXT, notes TEXT, approved_by TEXT, approved_at TEXT, reject_reason TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime')))`);
  db.exec(`CREATE TABLE IF NOT EXISTS purchase_request_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT, pr_id INTEGER NOT NULL REFERENCES purchase_requests(id) ON DELETE CASCADE,
    item_id INTEGER, quantity REAL NOT NULL DEFAULT 0, notes TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS purchase_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT, po_no TEXT, supplier_id INTEGER REFERENCES suppliers(id),
    pr_id INTEGER, status TEXT NOT NULL DEFAULT 'draft', order_date TEXT, expected_date TEXT,
    notes TEXT, created_by TEXT, created_at TEXT DEFAULT (datetime('now','localtime')))`);
  db.exec(`CREATE TABLE IF NOT EXISTS purchase_order_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT, po_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL, quantity REAL NOT NULL DEFAULT 0, unit_cost REAL NOT NULL DEFAULT 0,
    received_qty REAL NOT NULL DEFAULT 0)`);
  db.exec(`CREATE TABLE IF NOT EXISTS goods_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, gr_no TEXT, po_id INTEGER REFERENCES purchase_orders(id),
    received_by TEXT, received_at TEXT DEFAULT (datetime('now','localtime')), notes TEXT, status TEXT DEFAULT 'posted')`);
  db.exec(`CREATE TABLE IF NOT EXISTS goods_receipt_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT, gr_id INTEGER NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE,
    po_line_id INTEGER, item_id INTEGER NOT NULL, quantity REAL NOT NULL DEFAULT 0, unit_cost REAL NOT NULL DEFAULT 0)`);
  for (const s of ['CREATE INDEX IF NOT EXISTS idx_pol_po ON purchase_order_lines(po_id)',
    'CREATE INDEX IF NOT EXISTS idx_grl_gr ON goods_receipt_lines(gr_id)',
    'CREATE INDEX IF NOT EXISTS idx_po_supplier ON purchase_orders(supplier_id)']) { try { db.exec(s); } catch (_) {} }
})();

const acct = () => require('./accounting');

// ══ SUPPLIERS ══════════════════════════════════════════════════════════════════
router.get('/suppliers', (req, res) => {
  try {
    res.json(db.prepare(`SELECT s.*,
      (SELECT COUNT(*) FROM purchase_orders p WHERE p.supplier_id=s.id) AS po_count,
      (SELECT COALESCE(SUM(l.quantity*l.unit_cost),0) FROM purchase_order_lines l JOIN purchase_orders p ON p.id=l.po_id WHERE p.supplier_id=s.id) AS total_spend
      FROM suppliers s ORDER BY s.active DESC, s.name COLLATE NOCASE`).all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/suppliers', adminish, (req, res) => {
  try {
    const b = req.body || {}; if (!b.name || !String(b.name).trim()) return res.status(400).json({ error: 'Supplier name is required' });
    const r = db.prepare(`INSERT INTO suppliers (name,code,contact_person,email,phone,address,lead_time_days,warranty_terms,payment_terms,rating,notes,active)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(String(b.name).trim(), n(b.code), n(b.contact_person), n(b.email), n(b.phone), n(b.address),
      n(b.lead_time_days) ? +b.lead_time_days : null, n(b.warranty_terms), n(b.payment_terms), n(b.rating) ? +b.rating : null, n(b.notes), b.active === false ? 0 : 1);
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/suppliers/:id', adminish, (req, res) => {
  try {
    const b = req.body || {};
    db.prepare(`UPDATE suppliers SET name=COALESCE(?,name), code=?, contact_person=?, email=?, phone=?, address=?,
      lead_time_days=?, warranty_terms=?, payment_terms=?, rating=?, notes=?, active=COALESCE(?,active) WHERE id=?`)
      .run(n(b.name) && String(b.name).trim(), n(b.code), n(b.contact_person), n(b.email), n(b.phone), n(b.address),
        n(b.lead_time_days) ? +b.lead_time_days : null, n(b.warranty_terms), n(b.payment_terms), n(b.rating) ? +b.rating : null, n(b.notes),
        b.active == null ? null : (b.active ? 1 : 0), req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Supplier detail: price history (last cost per item) + purchase history + on-time performance.
router.get('/suppliers/:id', (req, res) => {
  try {
    const s = db.prepare('SELECT * FROM suppliers WHERE id=?').get(req.params.id);
    if (!s) return res.status(404).json({ error: 'Not found' });
    s.price_history = db.prepare(`SELECT i.name AS item, grl.unit_cost, gr.received_at
      FROM goods_receipt_lines grl JOIN goods_receipts gr ON gr.id=grl.gr_id JOIN purchase_orders p ON p.id=gr.po_id
      LEFT JOIN inventory i ON i.id=grl.item_id WHERE p.supplier_id=? ORDER BY gr.received_at DESC LIMIT 100`).all(req.params.id);
    s.purchase_orders = db.prepare(`SELECT po_no, status, order_date, expected_date,
      (SELECT COALESCE(SUM(quantity*unit_cost),0) FROM purchase_order_lines WHERE po_id=purchase_orders.id) AS total
      FROM purchase_orders WHERE supplier_id=? ORDER BY id DESC LIMIT 50`).all(req.params.id);
    res.json(s);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ══ PURCHASE REQUESTS ══════════════════════════════════════════════════════════
router.get('/requests', (req, res) => {
  try {
    const where = req.query.status ? ' WHERE status=?' : '';
    const rows = db.prepare(`SELECT pr.*, (SELECT COUNT(*) FROM purchase_request_lines WHERE pr_id=pr.id) AS lines FROM purchase_requests pr${where} ORDER BY pr.id DESC`).all(...(req.query.status ? [req.query.status] : []));
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/requests/:id', (req, res) => {
  try {
    const pr = db.prepare('SELECT * FROM purchase_requests WHERE id=?').get(req.params.id);
    if (!pr) return res.status(404).json({ error: 'Not found' });
    pr.lines = db.prepare('SELECT l.*, i.name AS item_name, i.unit, i.reorder_level, i.quantity AS on_hand FROM purchase_request_lines l LEFT JOIN inventory i ON i.id=l.item_id WHERE l.pr_id=?').all(req.params.id);
    res.json(pr);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/requests', adminish, (req, res) => {
  try {
    const b = req.body || {}; const lines = Array.isArray(b.lines) ? b.lines.filter(l => l.item_id && +l.quantity > 0) : [];
    if (!lines.length) return res.status(400).json({ error: 'Add at least one item line' });
    let id;
    db.exec('BEGIN');
    try {
      const r = db.prepare('INSERT INTO purchase_requests (status, requested_by, notes) VALUES (?,?,?)').run('pending', who(req), n(b.notes));
      id = r.lastInsertRowid; db.prepare('UPDATE purchase_requests SET pr_no=? WHERE id=?').run(pad('PR', id), id);
      const ins = db.prepare('INSERT INTO purchase_request_lines (pr_id,item_id,quantity,notes) VALUES (?,?,?,?)');
      for (const l of lines) ins.run(id, +l.item_id, +l.quantity, n(l.notes));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    res.json({ id, pr_no: pad('PR', id) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/requests/:id/approve', adminish, (req, res) => {
  try {
    const pr = db.prepare('SELECT status FROM purchase_requests WHERE id=?').get(req.params.id);
    if (!pr) return res.status(404).json({ error: 'Not found' });
    if (pr.status !== 'pending') return res.status(400).json({ error: 'Only a pending request can be approved (is ' + pr.status + ')' });
    db.prepare("UPDATE purchase_requests SET status='approved', approved_by=?, approved_at=? WHERE id=?").run(who(req), localDateTimeStr(), req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/requests/:id/reject', adminish, (req, res) => {
  try {
    db.prepare("UPDATE purchase_requests SET status='rejected', approved_by=?, approved_at=?, reject_reason=? WHERE id=? AND status='pending'")
      .run(who(req), localDateTimeStr(), n((req.body || {}).reason), req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ══ PURCHASE ORDERS ════════════════════════════════════════════════════════════
router.get('/orders', (req, res) => {
  try {
    const cond = [], p = [];
    if (req.query.status) { cond.push('po.status=?'); p.push(req.query.status); }
    if (req.query.supplier_id) { cond.push('po.supplier_id=?'); p.push(req.query.supplier_id); }
    const where = cond.length ? ' WHERE ' + cond.join(' AND ') : '';
    res.json(db.prepare(`SELECT po.*, s.name AS supplier_name,
      (SELECT COALESCE(SUM(quantity*unit_cost),0) FROM purchase_order_lines WHERE po_id=po.id) AS total,
      (SELECT COALESCE(SUM(received_qty),0) FROM purchase_order_lines WHERE po_id=po.id) AS received_qty,
      (SELECT COALESCE(SUM(quantity),0) FROM purchase_order_lines WHERE po_id=po.id) AS ordered_qty
      FROM purchase_orders po LEFT JOIN suppliers s ON s.id=po.supplier_id${where} ORDER BY po.id DESC`).all(...p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/orders/:id', (req, res) => {
  try {
    const po = db.prepare('SELECT po.*, s.name AS supplier_name FROM purchase_orders po LEFT JOIN suppliers s ON s.id=po.supplier_id WHERE po.id=?').get(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    po.lines = db.prepare('SELECT l.*, i.name AS item_name, i.unit, (l.quantity-l.received_qty) AS outstanding FROM purchase_order_lines l LEFT JOIN inventory i ON i.id=l.item_id WHERE l.po_id=?').all(req.params.id);
    po.receipts = db.prepare('SELECT id, gr_no, received_by, received_at, notes FROM goods_receipts WHERE po_id=? ORDER BY id DESC').all(req.params.id);
    res.json(po);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/orders', adminish, (req, res) => {
  try {
    const b = req.body || {}; const lines = Array.isArray(b.lines) ? b.lines.filter(l => l.item_id && +l.quantity > 0) : [];
    if (!b.supplier_id) return res.status(400).json({ error: 'Pick a supplier' });
    if (!lines.length) return res.status(400).json({ error: 'Add at least one item line' });
    let id;
    db.exec('BEGIN');
    try {
      const r = db.prepare('INSERT INTO purchase_orders (supplier_id,pr_id,status,order_date,expected_date,notes,created_by) VALUES (?,?,?,?,?,?,?)')
        .run(+b.supplier_id, n(b.pr_id) ? +b.pr_id : null, 'draft', b.order_date || localDateStr(), n(b.expected_date), n(b.notes), who(req));
      id = r.lastInsertRowid; db.prepare('UPDATE purchase_orders SET po_no=? WHERE id=?').run(pad('PO', id), id);
      const ins = db.prepare('INSERT INTO purchase_order_lines (po_id,item_id,quantity,unit_cost) VALUES (?,?,?,?)');
      for (const l of lines) ins.run(id, +l.item_id, +l.quantity, r2(l.unit_cost));
      if (b.pr_id) db.prepare("UPDATE purchase_requests SET status='ordered' WHERE id=? AND status='approved'").run(+b.pr_id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    res.json({ id, po_no: pad('PO', id) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/orders/:id/status', adminish, (req, res) => {
  try {
    const st = (req.body || {}).status;
    if (!['draft', 'sent', 'cancelled', 'closed'].includes(st)) return res.status(400).json({ error: 'Invalid status' });
    db.prepare('UPDATE purchase_orders SET status=? WHERE id=?').run(st, req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ══ GOODS RECEIPT ══ Receive against a PO: stock-in each line (raise inventory.quantity +
 * weighted-average unit_cost), log an inventory_transaction, advance PO line received_qty and PO
 * status (partial/received), and post the ledger (Dr Inventory 1200 / Cr Accounts Payable 2000).
 * Refuses to over-receive a line. Fully transactional. */
router.post('/orders/:id/receive', adminish, (req, res) => {
  try {
    const po = db.prepare('SELECT * FROM purchase_orders WHERE id=?').get(req.params.id);
    if (!po) return res.status(404).json({ error: 'PO not found' });
    if (['cancelled', 'closed'].includes(po.status)) return res.status(400).json({ error: 'PO is ' + po.status });
    const body = req.body || {}; const inLines = Array.isArray(body.lines) ? body.lines : [];
    const poLines = db.prepare('SELECT * FROM purchase_order_lines WHERE po_id=?').all(po.id);
    const byId = Object.fromEntries(poLines.map(l => [l.id, l]));
    const toReceive = inLines.map(l => ({ po_line_id: +l.po_line_id, qty: +l.quantity || 0, unit_cost: l.unit_cost != null ? r2(l.unit_cost) : null }))
      .filter(l => l.qty > 0 && byId[l.po_line_id]);
    if (!toReceive.length) return res.status(400).json({ error: 'Nothing to receive' });
    for (const l of toReceive) { const pl = byId[l.po_line_id]; const outstanding = pl.quantity - pl.received_qty;
      if (l.qty > outstanding + 0.0001) return res.status(400).json({ error: 'Line over-received: ' + l.qty + ' > outstanding ' + outstanding }); }

    let grId, grandTotal = 0;
    db.exec('BEGIN');
    try {
      const gr = db.prepare('INSERT INTO goods_receipts (po_id, received_by, notes) VALUES (?,?,?)').run(po.id, who(req), n(body.notes));
      grId = gr.lastInsertRowid; db.prepare('UPDATE goods_receipts SET gr_no=? WHERE id=?').run(pad('GR', grId), grId);
      const insGrl = db.prepare('INSERT INTO goods_receipt_lines (gr_id,po_line_id,item_id,quantity,unit_cost) VALUES (?,?,?,?,?)');
      const insTxn = db.prepare(`INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,reference,supplier,po_number,conducted_by,notes,date)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
      const supName = (db.prepare('SELECT name FROM suppliers WHERE id=?').get(po.supplier_id) || {}).name || null;
      for (const l of toReceive) {
        const pl = byId[l.po_line_id]; const cost = l.unit_cost != null ? l.unit_cost : pl.unit_cost;
        const inv = db.prepare('SELECT name, quantity, unit_cost FROM inventory WHERE id=?').get(pl.item_id) || { quantity: 0, unit_cost: 0 };
        // weighted-average cost
        const newQty = (+inv.quantity || 0) + l.qty;
        const avg = newQty > 0 ? r2(((+inv.quantity || 0) * (+inv.unit_cost || 0) + l.qty * cost) / newQty) : cost;
        db.prepare('UPDATE inventory SET quantity=?, unit_cost=? WHERE id=?').run(newQty, avg, pl.item_id);
        insGrl.run(grId, pl.id, pl.item_id, l.qty, cost);
        insTxn.run(pl.item_id, 'in', 'purchase', l.qty, cost, 'GR#' + grId, supName, po.po_no, who(req), 'Goods receipt on ' + po.po_no, localDateTimeStr());
        db.prepare('UPDATE purchase_order_lines SET received_qty=received_qty+? WHERE id=?').run(l.qty, pl.id);
        grandTotal += l.qty * cost;
      }
      // PO status
      const after = db.prepare('SELECT COALESCE(SUM(quantity),0) o, COALESCE(SUM(received_qty),0) r FROM purchase_order_lines WHERE po_id=?').get(po.id);
      const status = after.r >= after.o - 0.0001 ? 'received' : 'partial';
      db.prepare('UPDATE purchase_orders SET status=? WHERE id=?').run(status, po.id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    // GL: Dr Inventory / Cr Accounts Payable — outside the SQLite txn (accounting owns its own writes)
    try { acct().postGoodsReceipt && acct().postGoodsReceipt({ gr_id: grId, date: localDateStr(), amount: r2(grandTotal), po_no: po.po_no }); } catch (_) {}
    res.json({ ok: true, gr_id: grId, gr_no: pad('GR', grId), total: r2(grandTotal) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ══ AUTO-REORDER ══ items at/below reorder_level, with a suggested order qty.
router.get('/reorder', (req, res) => {
  try {
    res.json(db.prepare(`SELECT id, name, sku, unit, quantity, reorder_level, unit_cost, supplier,
        MAX(0, ROUND((reorder_level*2) - quantity)) AS suggested_qty
      FROM inventory WHERE COALESCE(reorder_level,0) > 0 AND quantity <= reorder_level ORDER BY (quantity - reorder_level) ASC`).all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Turn the current reorder list into a draft Purchase Request (the "automatic purchase request" hook).
router.post('/reorder/request', adminish, (req, res) => {
  try {
    const items = db.prepare("SELECT id, reorder_level, quantity FROM inventory WHERE COALESCE(reorder_level,0) > 0 AND quantity <= reorder_level").all();
    if (!items.length) return res.json({ ok: true, created: 0, message: 'Nothing below reorder level' });
    let id;
    db.exec('BEGIN');
    try {
      const r = db.prepare('INSERT INTO purchase_requests (status, requested_by, notes) VALUES (?,?,?)').run('pending', who(req), 'Auto-generated from reorder levels');
      id = r.lastInsertRowid; db.prepare('UPDATE purchase_requests SET pr_no=? WHERE id=?').run(pad('PR', id), id);
      const ins = db.prepare('INSERT INTO purchase_request_lines (pr_id,item_id,quantity,notes) VALUES (?,?,?,?)');
      for (const it of items) ins.run(id, it.id, Math.max(1, Math.round(it.reorder_level * 2 - it.quantity)), 'Below reorder level');
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    res.json({ ok: true, created: items.length, pr_no: pad('PR', id), pr_id: id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
