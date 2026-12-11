'use strict';
/**
 * POS — over-the-counter sales of inventory items and custom/service lines.
 * - Stock is deducted transactionally (and restored on void)
 * - Every movement is recorded in inventory_transactions
 * - Payment methods: cash (with tendered/change), gcash, bank, card, other
 */
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { localDateStr } = require('../lib/dates');

const f2 = v => parseFloat((+v || 0).toFixed(2));

// ── Schema ────────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS pos_sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_no TEXT UNIQUE,
    date TEXT DEFAULT (date('now','localtime')),
    cashier TEXT,
    customer_name TEXT,
    subtotal REAL DEFAULT 0,
    discount REAL DEFAULT 0,
    total REAL DEFAULT 0,
    payment_method TEXT DEFAULT 'cash',
    amount_tendered REAL,
    change_due REAL,
    reference TEXT,
    notes TEXT,
    status TEXT DEFAULT 'completed',
    voided_at TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS pos_sale_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id INTEGER NOT NULL REFERENCES pos_sales(id) ON DELETE CASCADE,
    item_id INTEGER REFERENCES inventory(id),
    description TEXT NOT NULL,
    qty REAL NOT NULL DEFAULT 1,
    unit_price REAL NOT NULL DEFAULT 0,
    line_total REAL NOT NULL DEFAULT 0
  );
`);
// Selling price on inventory (unit_cost is the purchase cost)
(function migrate() {
  const cols = db.prepare('PRAGMA table_info(inventory)').all().map(c => c.name);
  if (!cols.includes('selling_price')) db.prepare('ALTER TABLE inventory ADD COLUMN selling_price REAL DEFAULT 0').run();
  const saleCols = db.prepare('PRAGMA table_info(pos_sales)').all().map(c => c.name);
  if (!saleCols.includes('shift_id'))  db.prepare('ALTER TABLE pos_sales ADD COLUMN shift_id INTEGER').run();
  if (!saleCols.includes('client_id')) db.prepare('ALTER TABLE pos_sales ADD COLUMN client_id INTEGER REFERENCES clients(id)').run();
  // COGS: capture the item's cost at sale time so margin reports are accurate
  const lineCols = db.prepare('PRAGMA table_info(pos_sale_items)').all().map(c => c.name);
  if (!lineCols.includes('unit_cost')) {
    db.prepare('ALTER TABLE pos_sale_items ADD COLUMN unit_cost REAL DEFAULT 0').run();
    // Backfill old lines from current inventory cost (best available estimate)
    db.prepare(`UPDATE pos_sale_items SET unit_cost =
      COALESCE((SELECT i.unit_cost FROM inventory i WHERE i.id = pos_sale_items.item_id), 0)`).run();
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS pos_shifts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cashier TEXT NOT NULL,
      opening_cash REAL DEFAULT 0,
      closing_cash REAL,
      expected_cash REAL,
      over_short REAL,
      status TEXT DEFAULT 'open',
      opened_at TEXT DEFAULT (datetime('now','localtime')),
      closed_at TEXT
    );
  `);
})();

function currentShift(cashier) {
  return db.prepare("SELECT * FROM pos_shifts WHERE cashier=? AND status='open' ORDER BY id DESC LIMIT 1").get(cashier);
}

function shiftTotals(shift) {
  const rows = db.prepare(`
    SELECT payment_method, COUNT(*) count, COALESCE(SUM(total),0) total
    FROM pos_sales WHERE shift_id=? AND status='completed' GROUP BY payment_method`).all(shift.id);
  const cashSales = rows.find(r => r.payment_method === 'cash');
  const totals = {
    by_method: rows,
    sales: rows.reduce((s, r) => s + r.count, 0),
    revenue: f2(rows.reduce((s, r) => s + r.total, 0)),
    cash_sales: f2(cashSales ? cashSales.total : 0),
    voided: db.prepare("SELECT COUNT(*) c FROM pos_sales WHERE shift_id=? AND status='voided'").get(shift.id).c,
  };
  totals.expected_cash = f2((shift.opening_cash || 0) + totals.cash_sales);
  return totals;
}

function nextSaleNo() {
  const today = localDateStr().replace(/-/g, '');
  const count = db.prepare("SELECT COUNT(*) c FROM pos_sales WHERE sale_no LIKE ?").get('POS-' + today + '%').c;
  return `POS-${today}-${String(count + 1).padStart(4, '0')}`;
}

// ── Accounting integration (double-entry) ─────────────────────────────────────
// Debit: 1000 Cash on Hand (cash) or 1050 Digital Wallets & Bank (gcash/bank/card)
// Credit: 4100 POS Sales Revenue
function ensureAccount(code, name, type) {
  let acc = db.prepare('SELECT id FROM accounts WHERE code=?').get(code);
  if (!acc) {
    const r = db.prepare('INSERT INTO accounts (code, name, type) VALUES (?,?,?)').run(code, name, type);
    acc = { id: r.lastInsertRowid };
  }
  return acc.id;
}

function postSaleJournal(sale, reverse = false) {
  try {
    const debitCode = sale.payment_method === 'cash' ? '1000' : '1050';
    const debitId  = sale.payment_method === 'cash'
      ? ensureAccount('1000', 'Cash on Hand', 'asset')
      : ensureAccount('1050', 'Digital Wallets & Bank', 'asset');
    const creditId = ensureAccount('4100', 'POS Sales Revenue', 'income');
    const amt = f2(sale.total);
    if (amt <= 0) return;
    const desc = (reverse ? 'VOID POS sale ' : 'POS sale ') + sale.sale_no;
    const je = db.prepare('INSERT INTO journal_entries (date, description, reference) VALUES (?,?,?)')
      .run(localDateStr(), desc, sale.sale_no);
    const line = db.prepare('INSERT INTO journal_lines (entry_id, account_id, debit, credit) VALUES (?,?,?,?)');
    if (!reverse) {
      line.run(je.lastInsertRowid, debitId,  amt, 0);
      line.run(je.lastInsertRowid, creditId, 0,  amt);
    } else {
      line.run(je.lastInsertRowid, creditId, amt, 0);
      line.run(je.lastInsertRowid, debitId,  0,  amt);
    }
  } catch (e) { console.warn('[POS journal]', e.message); }
  // Cost side (Dr 5500 COGS / Cr 1200 Inventory). routes/accounting.js owns the decision —
  // it no-ops unless the inventory ledger bridge is opened and armed.
  try { require('./accounting').postPosCogs(sale, reverse); } catch (e) { console.warn('[POS COGS]', e.message); }
}

// ── Items for the register (search by name / sku / barcode, filter by category)
router.get('/items', (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    const cat = req.query.category;
    const conds = [], params = [];
    if (q) { conds.push('(name LIKE ? OR sku LIKE ? OR barcode = ?)'); params.push('%'+q+'%', '%'+q+'%', q); }
    if (cat) { conds.push('category_id = ?'); params.push(cat); }
    let sql = `SELECT id, name, sku, barcode, unit, quantity, unit_cost, selling_price, category_id FROM inventory`;
    if (conds.length) sql += ' WHERE ' + conds.join(' AND ');
    sql += ' ORDER BY name LIMIT 100';
    res.json(db.prepare(sql).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Cashier shifts / cash drawer ──────────────────────────────────────────────
router.get('/shift', (req, res) => {
  try {
    const shift = currentShift(req.user.username);
    if (!shift) return res.json({ open: false });
    res.json({ open: true, shift, ...shiftTotals(shift) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/shift/open', (req, res) => {
  try {
    if (currentShift(req.user.username)) return res.status(400).json({ error: 'You already have an open shift — close it first' });
    const opening = f2(req.body && req.body.opening_cash);
    if (opening < 0) return res.status(400).json({ error: 'Opening cash cannot be negative' });
    const r = db.prepare('INSERT INTO pos_shifts (cashier, opening_cash) VALUES (?,?)').run(req.user.username, opening);
    res.json({ ok: true, id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/shift/close', (req, res) => {
  try {
    const shift = currentShift(req.user.username);
    if (!shift) return res.status(400).json({ error: 'No open shift' });
    const closing = f2(req.body && req.body.closing_cash);
    const t = shiftTotals(shift);
    const overShort = f2(closing - t.expected_cash);
    db.prepare(`UPDATE pos_shifts SET status='closed', closing_cash=?, expected_cash=?, over_short=?, closed_at=datetime('now','localtime') WHERE id=?`)
      .run(closing, t.expected_cash, overShort, shift.id);
    res.json({ ok: true, expected_cash: t.expected_cash, closing_cash: closing, over_short: overShort, ...t });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/shifts', (req, res) => {
  try {
    res.json(db.prepare('SELECT * FROM pos_shifts ORDER BY id DESC LIMIT 50').all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Quick price update from the register (admin/accounting typically)
router.put('/items/:id/price', (req, res) => {
  try {
    db.prepare('UPDATE inventory SET selling_price=? WHERE id=?').run(f2(req.body.selling_price), req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Create sale ───────────────────────────────────────────────────────────────
router.post('/sales', (req, res) => {
  try {
    const { items, discount, payment_method, amount_tendered, reference, customer_name, notes, client_id } = req.body || {};
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'No items in cart' });

    // Validate + compute
    let subtotal = 0;
    const lines = [];
    for (const it of items) {
      const qty = f2(it.qty);
      const price = f2(it.unit_price);
      if (qty <= 0) return res.status(400).json({ error: 'Quantity must be positive: ' + (it.description || '') });
      if (price < 0) return res.status(400).json({ error: 'Price cannot be negative' });
      let desc = String(it.description || '').trim();
      let itemId = null, unitCost = 0;
      if (it.item_id) {
        const inv = db.prepare('SELECT * FROM inventory WHERE id=?').get(it.item_id);
        if (!inv) return res.status(400).json({ error: 'Unknown inventory item id ' + it.item_id });
        if ((inv.quantity || 0) < qty)
          return res.status(400).json({ error: `Insufficient stock for ${inv.name}: have ${inv.quantity}, need ${qty}` });
        itemId = inv.id;
        unitCost = f2(inv.unit_cost);
        if (!desc) desc = inv.name;
      }
      if (!desc) return res.status(400).json({ error: 'Line description required' });
      const lineTotal = f2(qty * price);
      subtotal = f2(subtotal + lineTotal);
      lines.push({ item_id: itemId, description: desc, qty, unit_price: price, unit_cost: unitCost, line_total: lineTotal });
    }
    // Guard duplicate cart lines from overselling the same item (validate cumulative qty).
    const needByItem = {};
    for (const l of lines) if (l.item_id) needByItem[l.item_id] = (needByItem[l.item_id] || 0) + l.qty;
    for (const id of Object.keys(needByItem)) {
      const inv = db.prepare('SELECT name, quantity FROM inventory WHERE id=?').get(id);
      if (inv && (inv.quantity || 0) < needByItem[id])
        return res.status(400).json({ error: `Insufficient stock for ${inv.name}: have ${inv.quantity}, need ${needByItem[id]}` });
    }
    const disc = Math.max(0, Math.min(f2(discount), subtotal));   // clamp 0..subtotal
    const total = f2(subtotal - disc);
    const method = (payment_method || 'cash').toLowerCase();
    let tendered = null, change = null;
    if (method === 'cash') {
      tendered = f2(amount_tendered);
      if (tendered < total) return res.status(400).json({ error: `Insufficient cash: total is ${total.toFixed(2)}, tendered ${tendered.toFixed(2)}` });
      change = f2(tendered - total);
    } else if (!reference || !String(reference).trim()) {
      return res.status(400).json({ error: 'Reference number required for ' + method + ' payments' });
    }

    const saleNo = nextSaleNo();
    const cashier = req.user ? req.user.username : null;
    const shift = cashier ? currentShift(cashier) : null;
    let custName = customer_name || null;
    if (client_id) {
      const cl = db.prepare('SELECT name FROM clients WHERE id=?').get(client_id);
      if (!cl) return res.status(400).json({ error: 'Unknown client' });
      if (!custName) custName = cl.name;
    }
    const result = db.transaction(() => {
      const r = db.prepare(`
        INSERT INTO pos_sales (sale_no, date, cashier, customer_name, client_id, shift_id, subtotal, discount, total,
          payment_method, amount_tendered, change_due, reference, notes)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(saleNo, localDateStr(), cashier,
        custName, client_id || null, shift ? shift.id : null, subtotal, disc, total, method, tendered, change,
        reference || null, notes || null);
      const saleId = r.lastInsertRowid;
      const insItem = db.prepare(
        'INSERT INTO pos_sale_items (sale_id, item_id, description, qty, unit_price, unit_cost, line_total) VALUES (?,?,?,?,?,?,?)');
      const decStock = db.prepare('UPDATE inventory SET quantity = quantity - ? WHERE id=?');
      const insTx = db.prepare(`
        INSERT INTO inventory_transactions (item_id, type, quantity, unit_cost, reference, movement_type, notes)
        VALUES (?, 'remove', ?, ?, ?, 'pos-sale', ?)`);
      for (const l of lines) {
        insItem.run(saleId, l.item_id, l.description, l.qty, l.unit_price, l.unit_cost || 0, l.line_total);
        if (l.item_id) {
          decStock.run(l.qty, l.item_id);
          insTx.run(l.item_id, l.qty, l.unit_price, saleNo, 'POS sale');
        }
      }
      // Double-entry: debit cash/wallet, credit POS Sales Revenue
      postSaleJournal({ sale_no: saleNo, total, payment_method: method });
      return saleId;
    })();

    // Payment confirmation SMS for a counter sale charged to a client account. Walk-in
    // sales (no client_id) have no number to reach and are skipped. Fully paid at POS,
    // so no balance note. Fire-and-forget — never affects the sale response.
    if (client_id) {
      try { require('../lib/sms').sendPaymentConfirmation({ client_id, amount: total, method, reference: saleNo }); } catch (_) {}
    }

    res.json({ ok: true, id: result, sale_no: saleNo, total, change_due: change });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── List sales ────────────────────────────────────────────────────────────────
router.get('/sales', (req, res) => {
  try {
    const { date, from, to, limit, q: search, cashier } = req.query;
    const conds = [], params = [];
    if (date)    { conds.push('s.date=?'); params.push(date); }
    if (from)    { conds.push('s.date>=?'); params.push(from); }
    if (to)      { conds.push('s.date<=?'); params.push(to); }
    if (cashier) { conds.push('s.cashier=?'); params.push(cashier); }
    if (search)  { conds.push('(s.sale_no LIKE ? OR s.customer_name LIKE ? OR s.reference LIKE ?)'); params.push('%'+search+'%','%'+search+'%','%'+search+'%'); }
    let q = `SELECT s.*, (SELECT COUNT(*) FROM pos_sale_items i WHERE i.sale_id=s.id) as item_count FROM pos_sales s`;
    if (conds.length) q += ' WHERE ' + conds.join(' AND ');
    q += ' ORDER BY s.id DESC LIMIT ?';
    params.push(Math.min(+limit || 50, 500));
    res.json(db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Sale detail (receipt data) ────────────────────────────────────────────────
router.get('/sales/:id', (req, res) => {
  try {
    const sale = db.prepare('SELECT * FROM pos_sales WHERE id=?').get(req.params.id);
    if (!sale) return res.status(404).json({ error: 'Sale not found' });
    sale.items = db.prepare('SELECT * FROM pos_sale_items WHERE sale_id=?').all(sale.id);
    res.json(sale);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Void sale (restores stock) ────────────────────────────────────────────────
router.post('/sales/:id/void', (req, res) => {
  try {
    const sale = db.prepare('SELECT * FROM pos_sales WHERE id=?').get(req.params.id);
    if (!sale) return res.status(404).json({ error: 'Sale not found' });
    if (sale.status === 'voided') return res.status(400).json({ error: 'Sale is already voided' });
    const items = db.prepare('SELECT * FROM pos_sale_items WHERE sale_id=?').all(sale.id);
    db.transaction(() => {
      const incStock = db.prepare('UPDATE inventory SET quantity = quantity + ? WHERE id=?');
      const insTx = db.prepare(`
        INSERT INTO inventory_transactions (item_id, type, quantity, unit_cost, reference, movement_type, notes)
        VALUES (?, 'add', ?, ?, ?, 'pos-void', ?)`);
      for (const it of items) {
        if (it.item_id) {
          incStock.run(it.qty, it.item_id);
          insTx.run(it.item_id, it.qty, it.unit_price, sale.sale_no, 'POS sale voided');
        }
      }
      db.prepare("UPDATE pos_sales SET status='voided', voided_at=datetime('now','localtime') WHERE id=?").run(sale.id);
      // Reverse the sale's journal entry
      postSaleJournal(sale, true);
    })();
    res.json({ ok: true, message: 'Sale voided — stock restored' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Daily summary (mini Z-report) ─────────────────────────────────────────────
router.get('/summary', (req, res) => {
  try {
    const date = req.query.date || localDateStr();
    const totals = db.prepare(`
      SELECT COUNT(*) sales, COALESCE(SUM(total),0) revenue, COALESCE(SUM(discount),0) discounts
      FROM pos_sales WHERE date=? AND status='completed'`).get(date);
    const byMethod = db.prepare(`
      SELECT payment_method, COUNT(*) count, COALESCE(SUM(total),0) total
      FROM pos_sales WHERE date=? AND status='completed'
      GROUP BY payment_method ORDER BY total DESC`).all(date);
    const topItems = db.prepare(`
      SELECT i.description, SUM(i.qty) qty, SUM(i.line_total) total
      FROM pos_sale_items i JOIN pos_sales s ON i.sale_id=s.id
      WHERE s.date=? AND s.status='completed'
      GROUP BY i.description ORDER BY total DESC LIMIT 5`).all(date);
    const voided = db.prepare("SELECT COUNT(*) c FROM pos_sales WHERE date=? AND status='voided'").get(date).c;
    res.json({ date, ...totals, voided, by_method: byMethod, top_items: topItems });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
