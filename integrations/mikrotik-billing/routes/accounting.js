'use strict';
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { localDateStr, localMonthStr } = require('../lib/dates');

function validLocalDate(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3];
}

function validMonth(value) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(value || ''));
}

// Recurring / fixed monthly expenses (rent, salaries, upstream bandwidth, etc.)
db.exec(`
  CREATE TABLE IF NOT EXISTS recurring_expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,
    description TEXT,
    amount REAL NOT NULL,
    account_id INTEGER REFERENCES accounts(id),
    day_of_month INTEGER DEFAULT 1,
    active INTEGER DEFAULT 1,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
`);

// ── Chart of Accounts ─────────────────────────────────────────────────────────

router.get('/accounts', (req, res) => {
  res.json(db.prepare('SELECT * FROM accounts ORDER BY code').all());
});
router.post('/accounts', (req, res) => {
  try {
    const { code, name, type, notes } = req.body || {};
    const cleanCode = String(code || '').trim(), cleanName = String(name || '').trim();
    const cleanType = String(type || '').toLowerCase();
    if (!cleanCode || !cleanName || !['asset','liability','equity','income','revenue','expense'].includes(cleanType))
      return res.status(400).json({ error: 'code, name, and a valid account type are required' });
    if (db.prepare('SELECT id FROM accounts WHERE lower(code)=lower(?)').get(cleanCode))
      return res.status(409).json({ error: 'Account code already exists' });
    const r = db.prepare('INSERT INTO accounts (code,name,type,notes) VALUES (?,?,?,?)').run(cleanCode, cleanName, cleanType, notes || null);
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/accounts/:id', (req, res) => {
  try {
    const { code, name, type, notes } = req.body || {};
    const cleanCode = String(code || '').trim(), cleanName = String(name || '').trim();
    const cleanType = String(type || '').toLowerCase();
    if (!db.prepare('SELECT id FROM accounts WHERE id=?').get(req.params.id)) return res.status(404).json({ error: 'Account not found' });
    if (!cleanCode || !cleanName || !['asset','liability','equity','income','revenue','expense'].includes(cleanType))
      return res.status(400).json({ error: 'code, name, and a valid account type are required' });
    if (db.prepare('SELECT id FROM accounts WHERE lower(code)=lower(?) AND id<>?').get(cleanCode, req.params.id))
      return res.status(409).json({ error: 'Account code already exists' });
    db.prepare('UPDATE accounts SET code=?,name=?,type=?,notes=? WHERE id=?').run(cleanCode, cleanName, cleanType, notes || null, req.params.id);
    res.json({ message: 'Updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/accounts/:id', (req, res) => {
  try {
    const r = db.prepare('DELETE FROM accounts WHERE id=?').run(req.params.id);
    if (!r.changes) return res.status(404).json({ error: 'Account not found' });
    res.json({ message: 'Deleted' });
  } catch (e) { res.status(400).json({ error: 'Account in use' }); }
});

// ── Journal helpers ───────────────────────────────────────────────────────────
function ensureAccount(code, name, type) {
  let acc = db.prepare('SELECT id FROM accounts WHERE code=?').get(code);
  if (!acc) { const r = db.prepare('INSERT INTO accounts (code,name,type) VALUES (?,?,?)').run(code, name, type); acc = { id: r.lastInsertRowid }; }
  return acc.id;
}
// Post (or re-post) the double-entry journal for an expense:
// debit the expense's account (or 5000 Operating Expenses), credit 1000 Cash on Hand.
function postExpenseJournal(exp) {
  const ref = 'expense:' + exp.id;
  // remove any existing entry for this expense (edit/re-post)
  const old = db.prepare('SELECT id FROM journal_entries WHERE reference=?').all(ref);
  for (const e of old) { db.prepare('DELETE FROM journal_lines WHERE entry_id=?').run(e.id); db.prepare('DELETE FROM journal_entries WHERE id=?').run(e.id); }
  const amt = +exp.amount || 0;
  if (amt <= 0) return;
  const debitId  = exp.account_id || ensureAccount('5000', 'Operating Expenses', 'expense');
  const creditId = ensureAccount('1000', 'Cash on Hand', 'asset');
  const je = db.prepare('INSERT INTO journal_entries (date,description,reference) VALUES (?,?,?)')
    .run(exp.date, (exp.category ? exp.category + ' — ' : '') + (exp.description || 'Expense'), ref);
  const line = db.prepare('INSERT INTO journal_lines (entry_id,account_id,debit,credit,notes) VALUES (?,?,?,?,?)');
  line.run(je.lastInsertRowid, debitId, amt, 0, exp.description || '');
  line.run(je.lastInsertRowid, creditId, 0, amt, 'Cash paid');
}
function removeExpenseJournal(id) {
  const ref = 'expense:' + id;
  const old = db.prepare('SELECT id FROM journal_entries WHERE reference=?').all(ref);
  for (const e of old) { db.prepare('DELETE FROM journal_lines WHERE entry_id=?').run(e.id); db.prepare('DELETE FROM journal_entries WHERE id=?').run(e.id); }
}

// ── Expenses ──────────────────────────────────────────────────────────────────

router.get('/expenses', (req, res) => {
  const { month, from, to } = req.query;
  let q = 'SELECT e.*, a.name as account_name FROM expenses e LEFT JOIN accounts a ON e.account_id=a.id WHERE 1=1';
  const p = [];
  if (month) { q += " AND strftime('%Y-%m',e.date)=?"; p.push(month); }
  if (from)  { q += ' AND e.date>=?'; p.push(from); }
  if (to)    { q += ' AND e.date<=?'; p.push(to); }
  q += ' ORDER BY e.date DESC';
  res.json(db.prepare(q).all(...p));
});
router.post('/expenses', (req, res) => {
  try {
    const { category, description, amount, account_id, date, reference, notes } = req.body;
    if (!category || !Number.isFinite(+amount) || +amount <= 0 || !validLocalDate(date))
      return res.status(400).json({ error: 'category, a positive amount, and a valid YYYY-MM-DD date are required' });
    if (account_id && !db.prepare("SELECT id FROM accounts WHERE id=? AND type='expense'").get(account_id))
      return res.status(400).json({ error: 'Expense account not found' });
    if (periodClosed(date)) return res.status(423).json({ error: `Period ${String(date).slice(0,7)} is closed.` });
    let id;
    db.transaction(() => {
      const r = db.prepare('INSERT INTO expenses (category,description,amount,account_id,date,reference,notes) VALUES (?,?,?,?,?,?,?)').run(
        category, description || null, +amount, account_id || null, date, reference || null, notes || null
      );
      id = r.lastInsertRowid;
      postExpenseJournal({ id, category, description, amount: +amount, account_id: account_id || null, date });
    })();
    res.json({ id });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
router.put('/expenses/:id', (req, res) => {
  try {
    const { category, description, amount, account_id, date, reference, notes } = req.body;
    const prevExp = db.prepare('SELECT date FROM expenses WHERE id=?').get(req.params.id);
    if (!prevExp) return res.status(404).json({ error: 'Expense not found' });
    if (!category || !Number.isFinite(+amount) || +amount <= 0 || !validLocalDate(date))
      return res.status(400).json({ error: 'category, a positive amount, and a valid YYYY-MM-DD date are required' });
    if (account_id && !db.prepare("SELECT id FROM accounts WHERE id=? AND type='expense'").get(account_id))
      return res.status(400).json({ error: 'Expense account not found' });
    if (periodClosed(date) || (prevExp && periodClosed(prevExp.date)))
      return res.status(423).json({ error: `Period is closed.` });
    db.transaction(() => {
      db.prepare('UPDATE expenses SET category=?,description=?,amount=?,account_id=?,date=?,reference=?,notes=? WHERE id=?').run(
        category, description || null, +amount, account_id || null, date, reference || null, notes || null, req.params.id
      );
      postExpenseJournal({ id: +req.params.id, category, description, amount: +amount, account_id: account_id || null, date });
    })();
    res.json({ message: 'Updated' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
router.delete('/expenses/:id', (req, res) => {
  const ex = db.prepare('SELECT date FROM expenses WHERE id=?').get(req.params.id);
  if (!ex) return res.status(404).json({ error: 'Expense not found' });
  if (ex && periodClosed(ex.date)) return res.status(423).json({ error: `Period ${String(ex.date).slice(0,7)} is closed.` });
  db.transaction(() => {
    removeExpenseJournal(+req.params.id);
    db.prepare('DELETE FROM expenses WHERE id=?').run(req.params.id);
  })();
  res.json({ message: 'Deleted' });
});

// Backfill journal entries for expenses that don't have one yet
router.post('/expenses/backfill-journal', (req, res) => {
  try {
    const missing = db.prepare(`
      SELECT e.* FROM expenses e
      WHERE NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.reference = 'expense:' || e.id)`).all();
    db.transaction(() => { for (const e of missing) postExpenseJournal(e); })();
    res.json({ ok: true, posted: missing.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Journal ───────────────────────────────────────────────────────────────────

router.get('/journal', (req, res) => {
  const { month, from, to } = req.query;
  let q = 'SELECT * FROM journal_entries WHERE 1=1';
  const p = [];
  if (month) { q += " AND strftime('%Y-%m',date)=?"; p.push(month); }
  if (from)  { q += ' AND date>=?'; p.push(from); }
  if (to)    { q += ' AND date<=?'; p.push(to); }
  q += ' ORDER BY date DESC LIMIT 200';
  const entries = db.prepare(q).all(...p);
  for (const e of entries) {
    e.lines = db.prepare('SELECT jl.*,a.name as account_name,a.code FROM journal_lines jl JOIN accounts a ON jl.account_id=a.id WHERE jl.entry_id=?').all(e.id);
  }
  res.json(entries);
});
router.post('/journal', (req, res) => {
  const { date, description, reference, lines } = req.body;
  if (!validLocalDate(date)) return res.status(400).json({ error: 'A valid journal date (YYYY-MM-DD) is required' });
  if (!String(description || '').trim()) return res.status(400).json({ error: 'Journal description is required' });
  if (periodClosed(date)) return res.status(423).json({ error: `Period ${String(date||'').slice(0,7)} is closed. Post a reversing entry instead.` });
  if (!Array.isArray(lines) || lines.length < 2) return res.status(400).json({ error: 'Journal must have at least two lines' });
  const accountIds = new Set(db.prepare('SELECT id FROM accounts').all().map(a => Number(a.id)));
  for (const l of lines) {
    const debit = Number(l.debit || 0), credit = Number(l.credit || 0);
    if (!accountIds.has(Number(l.account_id))) return res.status(400).json({ error: 'Every journal line must use an existing account' });
    if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0)
      return res.status(400).json({ error: 'Journal debit and credit amounts must be non-negative numbers' });
    if ((debit > 0) === (credit > 0))
      return res.status(400).json({ error: 'Each journal line must contain either a debit or a credit, but not both' });
  }
  const totalDebit  = lines.reduce((s, l) => s + (+l.debit  || 0), 0);
  const totalCredit = lines.reduce((s, l) => s + (+l.credit || 0), 0);
  if (totalDebit <= 0 || totalCredit <= 0) return res.status(400).json({ error: 'Journal totals must be greater than zero' });
  if (Math.abs(totalDebit - totalCredit) > 0.01) return res.status(400).json({ error: `Journal not balanced: debit ${totalDebit.toFixed(2)} vs credit ${totalCredit.toFixed(2)}` });
  let id;
  db.transaction(() => {
    const entry = db.prepare('INSERT INTO journal_entries (date,description,reference) VALUES (?,?,?)').run(date, String(description).trim(), reference || null);
    id = entry.lastInsertRowid;
    const ins = db.prepare('INSERT INTO journal_lines (entry_id,account_id,debit,credit,notes) VALUES (?,?,?,?,?)');
    for (const l of lines) ins.run(id, l.account_id, +l.debit || 0, +l.credit || 0, l.notes || '');
  })();
  res.json({ id });
});
router.delete('/journal/:id', (req, res) => {
  const je = db.prepare('SELECT date FROM journal_entries WHERE id=?').get(req.params.id);
  if (!je) return res.status(404).json({ error: 'Journal entry not found' });
  if (je && periodClosed(je.date)) return res.status(423).json({ error: `Period ${String(je.date).slice(0,7)} is closed. Post a reversing entry instead.` });
  db.transaction(() => {
    db.prepare('DELETE FROM journal_lines WHERE entry_id=?').run(req.params.id);
    db.prepare('DELETE FROM journal_entries WHERE id=?').run(req.params.id);
  })();
  res.json({ message: 'Deleted' });
});

// ── Payments (income feed) ────────────────────────────────────────────────────

router.get('/payments', (req, res) => {
  const { month } = req.query;
  // LEFT JOIN so null-client payments still appear; parameterized to prevent injection
  if (month) {
    res.json(db.prepare("SELECT p.*,c.name as client_name FROM payments p LEFT JOIN clients c ON p.client_id=c.id WHERE strftime('%Y-%m',p.date)=? ORDER BY p.date DESC").all(month));
  } else {
    res.json(db.prepare('SELECT p.*,c.name as client_name FROM payments p LEFT JOIN clients c ON p.client_id=c.id ORDER BY p.date DESC').all());
  }
});

// ── Overview summary ──────────────────────────────────────────────────────────

function posMonthTotal(month) {
  try {
    return db.prepare("SELECT COALESCE(SUM(total),0) t FROM pos_sales WHERE status='completed' AND strftime('%Y-%m',date)=?").get(month).t;
  } catch (_) { return 0; }
}

/* Dashboard cards. Revenue/expense/net come straight from computeProfitLoss so the cards can
   never tell a different story from the income statement — they previously summed only the
   `expenses` table and reported the partner share and payroll as profit. */
router.get('/summary', (req, res) => {
  try {
    const m = req.query.month || localMonthStr();
    const pl = computeProfitLoss({ month: m });
    const unpaid   = db.prepare("SELECT COUNT(*) as count, COALESCE(SUM(amount - (SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)),0) as total FROM invoices WHERE status IN ('unpaid','partial') AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005").get();
    // Category breakdown = the expenses table PLUS the journal-only lines, so the chart adds
    // up to the Expenses card instead of quietly omitting payroll and the partner share.
    const expCat   = db.prepare("SELECT category,SUM(amount) as total FROM expenses WHERE strftime('%Y-%m',date)=? GROUP BY category ORDER BY total DESC").all(m);
    const tableCats = new Set(expCat.map(c => c.category));
    for (const r of pl.expenses.rows) if (!tableCats.has(r.category)) expCat.push({ category: r.category, total: r.total });
    expCat.sort((a, b) => b.total - a.total);
    const monthly12    = db.prepare("SELECT strftime('%Y-%m',date) as month,SUM(amount) as total FROM payments GROUP BY month ORDER BY month DESC LIMIT 12").all();
    const monthlyExp12 = db.prepare("SELECT strftime('%Y-%m',date) as month,SUM(amount) as total FROM expenses GROUP BY month ORDER BY month DESC LIMIT 12").all();
    res.json({
      income: pl.revenue.isp, vendo_income: pl.revenue.vendo, pos_income: pl.revenue.pos,
      expenses: round2(pl.expenses.total + pl.cogs.total),   // everything that reduces profit
      net: pl.net_income,
      unpaid, expenseByCategory: expCat, monthlyIncome: monthly12, monthlyExpenses: monthlyExp12,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Income Statement (P&L) ────────────────────────────────────────────────────

/* THE income statement. Every screen that quotes profit must come through here.
 *
 * Four reports used to each total expenses their own way, and three of them summed only the
 * `expenses` table — so /summary told the operator "Net Income 44,424" while this report said
 * −6,318.90 for the same data: the whole vendo partner share and the whole payroll were
 * missing from the dashboard because those live only in the journal. One function now, so
 * they cannot disagree again. */
function computeProfitLoss({ from, to, month } = {}) {
  let dateFilter, params;
  if (month) {
    dateFilter = "strftime('%Y-%m',date)=?";
    params = [month];
  } else {
    dateFilter = 'date>=? AND date<=?';
    params = [from || '2000-01-01', to || '2099-12-31'];
  }

  const isp = db.prepare(`SELECT COALESCE(SUM(amount),0) as t FROM payments WHERE ${dateFilter}`).get(...params).t;

  /* Vendo revenue = coins IN minus change the hopper paid OUT. SUM(coins_in) alone counted
     change handed back to players as income, and disagreed with the journal, which credits
     6000 with (coins_in − coins_out). The partner's cut is NOT netted off here: it is real
     revenue that arrives as cash and is then paid away, so it shows gross and the payout
     lands in expenses via account 6100 (see JOURNAL_ONLY_EXPENSES) — the same gross-then-
     expense shape the journal already uses. */
  const vendoFilter = dateFilter.replace(/\bdate\b/g, 'start_time');
  const vendo = db.prepare(`SELECT COALESCE(SUM(coins_in),0) - COALESCE(SUM(coins_out),0) as t FROM vendo_sessions WHERE ${vendoFilter}`).get(...params).t;

  // POS: revenue and cost of goods sold (cost captured at sale time)
  let pos = 0, posCogs = 0;
  try {
    pos = db.prepare(`SELECT COALESCE(SUM(total),0) t FROM pos_sales WHERE status='completed' AND ${dateFilter}`).get(...params).t;
    posCogs = db.prepare(`
      SELECT COALESCE(SUM(i.qty * COALESCE(i.unit_cost,0)),0) t FROM pos_sale_items i
      JOIN pos_sales s ON i.sale_id = s.id
      WHERE s.status='completed' AND ${dateFilter.replace(/\bdate\b/g, 's.date')}`).get(...params).t;
  } catch (_) {}

  const expRows  = db.prepare(`SELECT category,COALESCE(SUM(amount),0) as total FROM expenses WHERE ${dateFilter} GROUP BY category ORDER BY total DESC`).all(...params);

  // Depreciation is a non-cash expense living in the journal (acct 5900), not the
  // expenses table — pull it for the same period and surface it as its own line.
  let depreciation = 0;
  try {
    const dFilter = dateFilter.replace(/\bdate\b/g, 'je.date');
    depreciation = db.prepare(`
      SELECT COALESCE(SUM(jl.debit),0) t FROM journal_lines jl
      JOIN journal_entries je ON je.id=jl.entry_id
      JOIN accounts a ON a.id=jl.account_id
      WHERE a.code='5900' AND ${dFilter}`).get(...params).t;
  } catch (_) {}
  if (depreciation > 0) expRows.push({ category: 'Depreciation', total: round2(depreciation) });

  /* Journal-only expenses. This report builds its expense rows from the `expenses` table, so
     anything posted straight to the ledger is invisible here unless pulled in by hand — which
     is exactly why depreciation above needed its own query. Inventory issues post to 5510 and
     5520, and POS COGS to 5500, none of which ever appear in `expenses`.
     They are DEDICATED accounts precisely so this cannot double-count: postExpenseJournal
     mirrors the expenses table into 5000/5300, and those codes are deliberately absent here. */
  let ledgerCogs = 0;
  for (const acct of JOURNAL_ONLY_EXPENSES) {
    let t = 0;
    try {
      const dFilter2 = dateFilter.replace(/\bdate\b/g, 'je.date');
      t = db.prepare(`SELECT COALESCE(SUM(jl.debit),0) - COALESCE(SUM(jl.credit),0) t FROM journal_lines jl
        JOIN journal_entries je ON je.id=jl.entry_id JOIN accounts a ON a.id=jl.account_id
        WHERE a.code=? AND ${dFilter2}`).get(acct.code, ...params).t;
    } catch (_) {}
    if (!(t > 0)) continue;
    if (acct.code === '5500') ledgerCogs = round2(t);        // COGS is not an operating expense
    else expRows.push({ category: acct.label, total: round2(t) });
  }
  const totalExp = expRows.reduce((s, r) => s + r.total, 0);

  const monthly = db.prepare(`
    SELECT strftime('%Y-%m',date) as month, SUM(amount) as revenue, 0 as expenses
    FROM payments WHERE ${dateFilter}
    GROUP BY month ORDER BY month
  `).all(...params);

  const totalRevenue = isp + vendo + pos;
  /* Two possible sources for COGS, and using both would double-count.
     `posCogs` is derived from the sale lines (the cost captured at sale time). `ledgerCogs` is
     account 5500, which only carries a balance once inventory posting is switched on.
     The ledger wins when it has anything, because then it is the system of record. `source`
     is reported so nobody has to guess which number they are reading. */
  const cogsTotal = ledgerCogs > 0 ? ledgerCogs : posCogs;
  const cogsSource = ledgerCogs > 0 ? 'ledger:5500' : 'pos_sale_items';
  return {
    period: month || ((from || '2000-01-01') + ' to ' + (to || '2099-12-31')),
    revenue: { isp, vendo, pos, total: round2(totalRevenue) },
    cogs: { pos: posCogs, ledger: ledgerCogs, total: cogsTotal, source: cogsSource },
    expenses: { rows: expRows, total: round2(totalExp) },
    gross_profit: round2(totalRevenue - cogsTotal),
    net_income: round2(totalRevenue - cogsTotal - totalExp),
    monthly,
  };
}
router.get('/reports/profit-loss', (req, res) => {
  try { res.json(computeProfitLoss(req.query)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── Cash In / Cash Out (the cash book) ────────────────────────────────────────
 * The real movement of money, straight from the journal's cash accounts (1000 Cash on Hand
 * and 1050 Digital Wallets & Bank) — NOT from the source tables.
 *
 * This is deliberately different from /reports/cash-flow, which answers "did we earn more
 * than we spent" from revenue and expenses. This answers "where did the money physically go",
 * so it includes movements that are not income or expense at all — owner capital coming in,
 * equipment bought, stock capitalised — and it reconciles to the cash balance on the balance
 * sheet. A report built from payments+expenses can never do that.
 *
 * Rows are grouped by what the entry WAS, derived from its reference prefix, so the operator
 * sees "Vendo collections 65,355 in / partner payouts 19,606.50 out" rather than 105 opaque
 * lines.
 */
const CASH_CODES = ['1000', '1050'];
function cashMovements({ from, to } = {}) {
  const f = from || '2000-01-01', t = to || '2099-12-31';
  const codes = CASH_CODES.map(() => '?').join(',');
  // Opening balance = every cash movement strictly BEFORE the window.
  const open = db.prepare(`SELECT COALESCE(SUM(jl.debit),0)-COALESCE(SUM(jl.credit),0) t
    FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id
    JOIN accounts a ON a.id=jl.account_id
    WHERE a.code IN (${codes}) AND je.date < ?`).get(...CASH_CODES, f).t;
  const rows = db.prepare(`SELECT
      CASE
        WHEN je.reference = 'opening-cash'          THEN 'Opening cash (owner capital)'
        WHEN je.reference LIKE 'vendo-session:%'    THEN 'Vendo collections'
        WHEN je.reference LIKE 'vendo-payout:%'     THEN 'Vendo partner payouts'
        WHEN je.reference LIKE 'payment:%'          THEN 'Customer payments'
        WHEN je.reference LIKE 'payroll:%'          THEN 'Payroll'
        WHEN je.reference LIKE 'expense:%'          THEN 'Expenses'
        WHEN je.reference LIKE 'asset:%'            THEN 'Equipment / fixed assets'
        WHEN je.reference LIKE 'possale%'           THEN 'POS sales'
        WHEN je.reference LIKE 'inv-purchase:%'     THEN 'Inventory purchases'
        WHEN je.reference = 'inventory-opening'     THEN 'Inventory opening'
        ELSE COALESCE(NULLIF(je.description,''), 'Other')
      END AS kind,
      COUNT(DISTINCT je.id) n,
      ROUND(COALESCE(SUM(jl.debit),0),2)  AS cash_in,
      ROUND(COALESCE(SUM(jl.credit),0),2) AS cash_out
    FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id
    JOIN accounts a ON a.id=jl.account_id
    WHERE a.code IN (${codes}) AND je.date >= ? AND je.date <= ?
    GROUP BY kind
    ORDER BY cash_in DESC, cash_out DESC`).all(...CASH_CODES, f, t);
  // Split by account too, so "cash in the drawer" vs "money in GCash/bank" is visible.
  const byAccount = db.prepare(`SELECT a.code, a.name,
      ROUND(COALESCE(SUM(jl.debit),0),2) cash_in, ROUND(COALESCE(SUM(jl.credit),0),2) cash_out,
      ROUND(COALESCE(SUM(jl.debit),0)-COALESCE(SUM(jl.credit),0),2) net
    FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id
    JOIN accounts a ON a.id=jl.account_id
    WHERE a.code IN (${codes}) AND je.date >= ? AND je.date <= ?
    GROUP BY a.id ORDER BY a.code`).all(...CASH_CODES, f, t);
  const totalIn  = round2(rows.reduce((s, r) => s + r.cash_in, 0));
  const totalOut = round2(rows.reduce((s, r) => s + r.cash_out, 0));
  return {
    period: f + ' to ' + t,
    opening_balance: round2(open),
    rows: rows.map(r => ({ ...r, net: round2(r.cash_in - r.cash_out) })),
    by_account: byAccount,
    totals: { cash_in: totalIn, cash_out: totalOut, net: round2(totalIn - totalOut) },
    closing_balance: round2(open + totalIn - totalOut),
  };
}
router.get('/reports/cash-movements', (req, res) => {
  try { res.json(cashMovements(req.query)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Balance Sheet ─────────────────────────────────────────────────────────────

router.get('/reports/balance-sheet', (req, res) => {
  const asOf = req.query.date || localDateStr();
  const cash         = db.prepare("SELECT COALESCE(SUM(amount),0) as t FROM payments WHERE date<=?").get(asOf).t;
  const vendoCash    = db.prepare("SELECT COALESCE(SUM(coins_in),0) as t FROM vendo_sessions WHERE date(start_time)<=?").get(asOf).t;
  let posCash = 0;
  try { posCash = db.prepare("SELECT COALESCE(SUM(total),0) t FROM pos_sales WHERE status='completed' AND date<=?").get(asOf).t; } catch (_) {}
  const ar           = db.prepare("SELECT COALESCE(SUM(amount - (SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)),0) as t FROM invoices WHERE status IN ('unpaid','partial') AND issue_date<=? AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005").get(asOf).t;
  const inventoryVal = db.prepare("SELECT COALESCE(SUM(unit_cost*quantity),0) as t FROM inventory WHERE quantity>0").get().t;
  const totalExpenses= db.prepare("SELECT COALESCE(SUM(amount),0) as t FROM expenses WHERE date<=?").get(asOf).t;

  // Fixed assets: gross cost of non-disposed assets less accumulated depreciation posted through `asOf`.
  let faCost = 0, faAccum = 0;
  try {
    faCost = db.prepare("SELECT COALESCE(SUM(cost),0) t FROM fixed_assets WHERE status!='disposed' AND acquire_date<=?").get(asOf).t;
    /* 1590 Accumulated Depreciation is a contra-asset: runDepreciation CREDITS it. Summing
       only its debits returned 0 forever, so the balance sheet showed no depreciation at all
       and carried every asset at full cost. Net of both directions is the real balance. */
    faAccum = db.prepare(`
      SELECT COALESCE(SUM(jl.credit),0) - COALESCE(SUM(jl.debit),0) t FROM journal_lines jl
      JOIN journal_entries je ON je.id=jl.entry_id
      JOIN accounts a ON a.id=jl.account_id
      WHERE a.code='1590' AND je.date<=?`).get(asOf).t;
  } catch (_) {}
  const fixedNet = +(faCost - faAccum).toFixed(2);
  const totalAssets  = cash + vendoCash + posCash + ar + inventoryVal + fixedNet;

  // Partner-related equity/liability, sourced from the ledger
  let partnerCapital = 0, partnerPayoutsDue = 0, retainedFund = 0, taxSetAside = 0;
  try {
    partnerCapital = db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN type='withdrawal' THEN -amount ELSE amount END),0) t
      FROM partner_capital WHERE date<=?`).get(asOf).t;
  } catch (_) {}
  try {
    const earned = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM partner_distributions WHERE date(created_at)<=?").get(asOf).t;
    const paid   = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM partner_payouts WHERE date<=?").get(asOf).t;
    partnerPayoutsDue = +(earned - paid).toFixed(2);
  } catch (_) {}
  try {
    retainedFund = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM distribution_buckets WHERE kind='retained' AND month<=strftime('%Y-%m',?)").get(asOf).t;
    taxSetAside  = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM distribution_buckets WHERE kind='tax' AND month<=strftime('%Y-%m',?)").get(asOf).t;
  } catch (_) {}

  const liabilities = +(partnerPayoutsDue + taxSetAside).toFixed(2);
  const retainedEarnings = +(totalAssets - totalExpenses - partnerCapital - liabilities).toFixed(2);
  res.json({
    as_of: asOf,
    assets: { cash_isp: cash, cash_vendo: vendoCash, cash_pos: posCash, accounts_receivable: ar, inventory: inventoryVal,
              fixed_assets_cost: +faCost.toFixed(2), accumulated_depreciation: +faAccum.toFixed(2), fixed_assets_net: fixedNet, total: totalAssets },
    liabilities: { partner_payouts_due: +partnerPayoutsDue.toFixed(2), tax_set_aside: +taxSetAside.toFixed(2), total: liabilities },
    equity: {
      partner_capital: +partnerCapital.toFixed(2),
      retained_fund_reserve: +retainedFund.toFixed(2),
      retained_earnings: retainedEarnings,
      total_expenses_paid: totalExpenses,
      total: +(partnerCapital + retainedEarnings).toFixed(2),
    },
  });
});

// ── Cash Flow ─────────────────────────────────────────────────────────────────

router.get('/reports/cash-flow', (req, res) => {
  const months = db.prepare(`
    SELECT m.month,
      COALESCE(p.income,0) as income,
      COALESCE(v.vendo,0)  as vendo,
      COALESCE(ps.pos,0)   as pos,
      COALESCE(e.expenses,0) as expenses
    FROM (
      SELECT strftime('%Y-%m',date) as month FROM payments
      UNION SELECT strftime('%Y-%m',date) FROM expenses
      UNION SELECT strftime('%Y-%m',date) FROM pos_sales WHERE status='completed'
    ) m
    LEFT JOIN (SELECT strftime('%Y-%m',date) as month,SUM(amount) as income FROM payments GROUP BY month) p ON p.month=m.month
    LEFT JOIN (SELECT strftime('%Y-%m',start_time) as month,SUM(coins_in)-SUM(coins_out) as vendo FROM vendo_sessions GROUP BY month) v ON v.month=m.month
    LEFT JOIN (SELECT strftime('%Y-%m',date) as month,SUM(total) as pos FROM pos_sales WHERE status='completed' GROUP BY month) ps ON ps.month=m.month
    LEFT JOIN (SELECT strftime('%Y-%m',date) as month,SUM(amount) as expenses FROM expenses GROUP BY month) e ON e.month=m.month
    GROUP BY m.month ORDER BY m.month DESC LIMIT 24
  `).all();
  /* Cash actually leaving the business includes the journal-only costs — the partner share and
     payroll are both paid in cash. Summing the `expenses` table alone reported them as net cash
     kept, which is how this disagreed with the income statement. */
  for (const r of months) {
    const pl = computeProfitLoss({ month: r.month });
    r.expenses = round2(pl.expenses.total + pl.cogs.total);
    r.net = round2(r.income + r.vendo + r.pos - r.expenses);
  }
  const totals = months.reduce((a, r) => ({
    income: a.income + r.income, vendo: a.vendo + r.vendo, pos: a.pos + r.pos,
    expenses: a.expenses + r.expenses, net: a.net + r.net,
  }), { income: 0, vendo: 0, pos: 0, expenses: 0, net: 0 });
  res.json({ months: months.reverse(), totals });
});

// ── POS Sales Report (linked to accounting) ───────────────────────────────────
router.get('/reports/pos-sales', (req, res) => {
  try {
    const from = req.query.from || localMonthStr() + '-01';
    const to   = req.query.to   || localDateStr();
    const daily = db.prepare(`
      SELECT date, COUNT(*) sales, COALESCE(SUM(subtotal),0) subtotal, COALESCE(SUM(discount),0) discounts, COALESCE(SUM(total),0) revenue
      FROM pos_sales WHERE status='completed' AND date BETWEEN ? AND ?
      GROUP BY date ORDER BY date`).all(from, to);
    const byMethod = db.prepare(`
      SELECT payment_method, COUNT(*) count, COALESCE(SUM(total),0) total
      FROM pos_sales WHERE status='completed' AND date BETWEEN ? AND ?
      GROUP BY payment_method ORDER BY total DESC`).all(from, to);
    const byItem = db.prepare(`
      SELECT i.description,
        SUM(i.qty) qty,
        COALESCE(SUM(i.line_total),0) revenue,
        COALESCE(SUM(i.qty * COALESCE(i.unit_cost,0)),0) cost,
        COALESCE(SUM(i.line_total) - SUM(i.qty * COALESCE(i.unit_cost,0)),0) margin
      FROM pos_sale_items i JOIN pos_sales s ON i.sale_id=s.id
      WHERE s.status='completed' AND s.date BETWEEN ? AND ?
      GROUP BY i.description ORDER BY revenue DESC LIMIT 100`).all(from, to);
    const voided = db.prepare(`
      SELECT COUNT(*) c, COALESCE(SUM(total),0) t FROM pos_sales WHERE status='voided' AND date BETWEEN ? AND ?`).get(from, to);
    const totals = {
      sales:     daily.reduce((s, d) => s + d.sales, 0),
      revenue:   +daily.reduce((s, d) => s + d.revenue, 0).toFixed(2),
      discounts: +daily.reduce((s, d) => s + d.discounts, 0).toFixed(2),
      cost:      +byItem.reduce((s, r) => s + r.cost, 0).toFixed(2),
      margin:    +byItem.reduce((s, r) => s + r.margin, 0).toFixed(2),
      voided_count: voided.c,
      voided_amount: voided.t,
    };
    totals.margin_pct = totals.revenue ? +(totals.margin / totals.revenue * 100).toFixed(1) : 0;
    res.json({ from, to, daily, by_method: byMethod, by_item: byItem, totals });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── AR Aging ──────────────────────────────────────────────────────────────────

router.get('/reports/ar-aging', (req, res) => {
  const rows = db.prepare(`
    SELECT c.name as client_name, c.contact,
      i.id as invoice_id, i.amount AS original_amount,
      ROUND(COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0),2) AS paid_amount,
      ROUND(MAX(0, i.amount-COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0)),2) AS amount,
      i.due_date, i.issue_date,
      CAST(julianday('now') - julianday(i.due_date) AS INTEGER) as days_overdue
    FROM invoices i JOIN clients c ON i.client_id=c.id
    WHERE i.status IN ('unpaid','partial')
      AND i.amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=i.id)>0.005
    ORDER BY days_overdue DESC, c.name
  `).all();
  const buckets = {
    current: { label: 'Not Yet Due', rows: [], total: 0 },
    d30:     { label: '1-30 Days',   rows: [], total: 0 },
    d60:     { label: '31-60 Days',  rows: [], total: 0 },
    d90:     { label: '61-90 Days',  rows: [], total: 0 },
    over90:  { label: '90+ Days',    rows: [], total: 0 },
  };
  for (const r of rows) {
    const d = r.days_overdue;
    const bucket = d <= 0 ? 'current' : d <= 30 ? 'd30' : d <= 60 ? 'd60' : d <= 90 ? 'd90' : 'over90';
    buckets[bucket].rows.push(r);
    buckets[bucket].total += r.amount;
  }
  res.json({ buckets, grandTotal: rows.reduce((s, r) => s + r.amount, 0), count: rows.length });
});

// ── Detailed Expense Ledger ───────────────────────────────────────────────────

router.get('/reports/expense-ledger', (req, res) => {
  try {
    const { from, to, month, category } = req.query;
    let dateFilter, params;
    if (month) { dateFilter = "strftime('%Y-%m',e.date)=?"; params = [month]; }
    else { dateFilter = 'e.date>=? AND e.date<=?'; params = [from || '2000-01-01', to || '2099-12-31']; }
    if (category) { dateFilter += ' AND e.category=?'; params.push(category); }

    const rows = db.prepare(`
      SELECT e.*, a.name as account_name, a.code as account_code
      FROM expenses e LEFT JOIN accounts a ON e.account_id = a.id
      WHERE ${dateFilter} ORDER BY e.date DESC, e.id DESC
    `).all(...params);

    const byCategory = {};
    for (const r of rows) {
      const cat = r.category || 'Uncategorized';
      if (!byCategory[cat]) byCategory[cat] = { rows: [], total: 0 };
      byCategory[cat].rows.push(r);
      byCategory[cat].total += r.amount;
    }
    const categories = Object.entries(byCategory)
      .map(([name, data]) => ({ name, total: data.total, count: data.rows.length }))
      .sort((a, b) => b.total - a.total);
    const grandTotal = rows.reduce((s, r) => s + r.amount, 0);
    const availableCategories = db.prepare('SELECT DISTINCT category FROM expenses WHERE category IS NOT NULL ORDER BY category').all().map(r => r.category);
    res.json({ rows, byCategory, categories, grandTotal, count: rows.length, availableCategories });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Tax Summary ───────────────────────────────────────────────────────────────

router.get('/reports/tax-summary', (req, res) => {
  const { month, year } = req.query;
  let dateFilter = "strftime('%Y-%m',date)=?";
  let param = month || localMonthStr();
  if (year && !month) { dateFilter = "strftime('%Y',date)=?"; param = year; }

  const payments = db.prepare(`SELECT COALESCE(SUM(amount),0) as gross FROM payments WHERE ${dateFilter}`).get(param).gross;
  const vendoF   = dateFilter.replace(/\bdate\b/g, 'start_time');
  const vendo    = db.prepare(`SELECT COALESCE(SUM(coins_in),0) as t FROM vendo_sessions WHERE ${vendoF}`).get(param).t;
  const expenses = db.prepare(`SELECT COALESCE(SUM(amount),0) as t FROM expenses WHERE ${dateFilter}`).get(param).t;

  const grossRevenue = payments + vendo;
  const vatExclusive = grossRevenue / 1.12;
  const vatCollected = grossRevenue - vatExclusive;
  const inputVat     = expenses * 0.12;
  const vatPayable   = vatCollected - inputVat;

  const monthly = db.prepare(`
    SELECT strftime('%Y-%m',date) as month,
      SUM(amount) as gross,
      SUM(amount)/1.12 as net,
      SUM(amount) - SUM(amount)/1.12 as vat
    FROM payments GROUP BY month ORDER BY month DESC LIMIT 12
  `).all();

  res.json({ period: param, grossRevenue, vatExclusive: +vatExclusive.toFixed(2), vatCollected: +vatCollected.toFixed(2), inputVat: +inputVat.toFixed(2), vatPayable: +vatPayable.toFixed(2), expenses, monthly });
});

// ── Expense Summary (Daily / Monthly / Quarterly / Yearly) ────────────────────
router.get('/reports/expense-summary', (req, res) => {
  try {
    const { period = 'monthly', year } = req.query;
    const yr = year || new Date().getFullYear().toString();
    let rows;
    if (period === 'daily') {
      rows = db.prepare(`
        SELECT date as period,
               SUM(amount) as total,
               COUNT(*) as count,
               GROUP_CONCAT(DISTINCT category) as categories
        FROM expenses WHERE strftime('%Y',date)=?
        GROUP BY date ORDER BY date DESC
      `).all(yr);
    } else if (period === 'monthly') {
      rows = db.prepare(`
        SELECT strftime('%Y-%m',date) as period,
               SUM(amount) as total,
               COUNT(*) as count,
               GROUP_CONCAT(DISTINCT category) as categories
        FROM expenses WHERE strftime('%Y',date)=?
        GROUP BY period ORDER BY period DESC
      `).all(yr);
    } else if (period === 'quarterly') {
      rows = db.prepare(`
        SELECT strftime('%Y',date)||'-Q'||
               CAST((CAST(strftime('%m',date) AS INTEGER)+2)/3 AS TEXT) as period,
               SUM(amount) as total,
               COUNT(*) as count
        FROM expenses WHERE strftime('%Y',date)=?
        GROUP BY period ORDER BY period DESC
      `).all(yr);
    } else { // yearly
      rows = db.prepare(`
        SELECT strftime('%Y',date) as period,
               SUM(amount) as total,
               COUNT(*) as count
        FROM expenses
        GROUP BY period ORDER BY period DESC LIMIT 10
      `).all();
    }
    // Also get category breakdown for the period
    let catFilter = `strftime('%Y',date)=?`;
    const catRows = db.prepare(`
      SELECT category, SUM(amount) as total, COUNT(*) as count
      FROM expenses WHERE ${catFilter}
      GROUP BY category ORDER BY total DESC
    `).all(yr);
    const grand = rows.reduce((s,r) => s + (r.total||0), 0);
    const prevYr = (parseInt(yr)-1).toString();
    const prevRows = db.prepare(`SELECT COALESCE(SUM(amount),0) as total FROM expenses WHERE strftime('%Y',date)=?`).get(prevYr);
    res.json({ period, year: yr, rows, catRows, grand, prevYearTotal: prevRows.total });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Trial Balance (journal-based — proves debits = credits) ───────────────────
router.get('/reports/trial-balance', (req, res) => {
  try {
    const to = req.query.to || '9999-12-31';
    const rows = db.prepare(`
      SELECT a.id, a.code, a.name, a.type,
        COALESCE(SUM(jl.debit),0)  AS debit,
        COALESCE(SUM(jl.credit),0) AS credit
      FROM accounts a
      LEFT JOIN journal_lines jl ON jl.account_id = a.id
        AND jl.entry_id IN (SELECT id FROM journal_entries WHERE date <= ?)
      GROUP BY a.id
      HAVING debit <> 0 OR credit <> 0
      ORDER BY a.code`).all(to);
    // Show each account's net balance on its natural side. Because every journal
    // entry balances, total debit always equals total credit.
    const accounts = rows.map(r => {
      const net = r.debit - r.credit;
      return {
        code: r.code, name: r.name, type: r.type,
        debit:  net > 0 ? +net.toFixed(2) : 0,
        credit: net < 0 ? +(-net).toFixed(2) : 0,
      };
    });
    const totalDebit  = +accounts.reduce((s, a) => s + a.debit, 0).toFixed(2);
    const totalCredit = +accounts.reduce((s, a) => s + a.credit, 0).toFixed(2);
    res.json({ as_of: req.query.to || 'all time', accounts, total_debit: totalDebit, total_credit: totalCredit, balanced: Math.abs(totalDebit - totalCredit) < 0.01 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── General Ledger (all postings for one account, running balance) ────────────
router.get('/reports/general-ledger', (req, res) => {
  try {
    const { account_id, from, to } = req.query;
    if (!account_id) return res.status(400).json({ error: 'account_id required' });
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(account_id);
    if (!acc) return res.status(404).json({ error: 'Account not found' });
    const conds = ['jl.account_id = ?']; const params = [account_id];
    if (from) { conds.push('je.date >= ?'); params.push(from); }
    if (to)   { conds.push('je.date <= ?'); params.push(to); }
    const lines = db.prepare(`
      SELECT je.date, je.description, je.reference, jl.debit, jl.credit
      FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
      WHERE ${conds.join(' AND ')}
      ORDER BY je.date, je.id`).all(...params);
    const debitNormal = (acc.type === 'asset' || acc.type === 'expense');
    let running = 0;
    const rows = lines.map(l => {
      running += debitNormal ? (l.debit - l.credit) : (l.credit - l.debit);
      return { ...l, balance: +running.toFixed(2) };
    });
    res.json({ account: { code: acc.code, name: acc.name, type: acc.type }, rows,
      totals: { debit: +lines.reduce((s, l) => s + l.debit, 0).toFixed(2), credit: +lines.reduce((s, l) => s + l.credit, 0).toFixed(2), balance: +running.toFixed(2) } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Recurring expenses ────────────────────────────────────────────────────────
router.get('/recurring', (req, res) => {
  try {
    res.json(db.prepare(`
      SELECT r.*, a.name as account_name FROM recurring_expenses r
      LEFT JOIN accounts a ON r.account_id=a.id ORDER BY r.active DESC, r.category`).all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/recurring', (req, res) => {
  try {
    const { category, description, amount, account_id, day_of_month, notes } = req.body || {};
    if (!category || !Number.isFinite(+amount) || +amount <= 0) return res.status(400).json({ error: 'category and a positive amount are required' });
    const dom = day_of_month == null || day_of_month === '' ? 1 : Number(day_of_month);
    if (!Number.isInteger(dom) || dom < 1 || dom > 28) return res.status(400).json({ error: 'day_of_month must be a whole number from 1 to 28' });
    if (account_id && !db.prepare('SELECT id FROM accounts WHERE id=?').get(account_id)) return res.status(400).json({ error: 'Account not found' });
    const r = db.prepare('INSERT INTO recurring_expenses (category,description,amount,account_id,day_of_month,notes) VALUES (?,?,?,?,?,?)')
      .run(category, description || null, +amount, account_id || null, dom, notes || null);
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/recurring/:id', (req, res) => {
  try {
    const { category, description, amount, account_id, day_of_month, active, notes } = req.body || {};
    if (!db.prepare('SELECT id FROM recurring_expenses WHERE id=?').get(req.params.id)) return res.status(404).json({ error: 'Recurring expense not found' });
    if (!category || !Number.isFinite(+amount) || +amount <= 0) return res.status(400).json({ error: 'category and a positive amount are required' });
    const dom = day_of_month == null || day_of_month === '' ? 1 : Number(day_of_month);
    if (!Number.isInteger(dom) || dom < 1 || dom > 28) return res.status(400).json({ error: 'day_of_month must be a whole number from 1 to 28' });
    if (account_id && !db.prepare('SELECT id FROM accounts WHERE id=?').get(account_id)) return res.status(400).json({ error: 'Account not found' });
    db.prepare('UPDATE recurring_expenses SET category=?,description=?,amount=?,account_id=?,day_of_month=?,active=?,notes=? WHERE id=?')
      .run(category, description || null, +amount, account_id || null, dom, active ? 1 : 0, notes || null, req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/recurring/:id', (req, res) => {
  const r = db.prepare('DELETE FROM recurring_expenses WHERE id=?').run(req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'Recurring expense not found' });
  res.json({ ok: true });
});

/**
 * Generate the month's due recurring expenses.
 * Each template posts at most once per month (deduped by reference
 * 'recurring:<id>:<YYYY-MM>'). Catch-up safe: if the server was off on the
 * due day, it still posts once the day has passed. Only posts on/after the
 * template's day_of_month for the current month; past months post immediately.
 */
function generateRecurring(month) {
  const m = month || localMonthStr();
  if (!validMonth(m)) { const e = new Error('month must be a valid YYYY-MM'); e.status = 400; throw e; }
  const today = localDateStr();
  const isCurrentMonth = m === today.slice(0, 7);
  const todayDom = Number(today.slice(8, 10));
  const templates = db.prepare('SELECT * FROM recurring_expenses WHERE active=1').all();
  let posted = 0;
  const ins = db.prepare('INSERT INTO expenses (category,description,amount,account_id,date,reference,notes) VALUES (?,?,?,?,?,?,?)');
  db.transaction(() => {
    for (const t of templates) {
      if (isCurrentMonth && t.day_of_month > todayDom) continue;   // not due yet this month
      const ref = `recurring:${t.id}:${m}`;
      const exists = db.prepare('SELECT id FROM expenses WHERE reference=?').get(ref);
      if (exists) continue;
      const day = String(Math.min(t.day_of_month, 28)).padStart(2, '0');
      const date = m + '-' + day;
      if (periodClosed(date)) { const e = new Error(`Period ${m} is closed; recurring expenses were not posted.`); e.status = 423; throw e; }
      const r = ins.run(t.category, t.description || 'Recurring', t.amount, t.account_id || null, date, ref, t.notes || null);
      postExpenseJournal({ id: r.lastInsertRowid, category: t.category, description: t.description, amount: t.amount, account_id: t.account_id || null, date });
      posted++;
    }
  })();
  return posted;
}

router.post('/recurring/run', (req, res) => {
  try {
    const posted = generateRecurring(req.body && req.body.month);
    res.json({ ok: true, posted });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ACCOUNTANT-GRADE EXTENSIONS
//   1) Income journalization  — payments / POS / vendo posted as Dr Cash / Cr Revenue
//   2) Fixed assets & depreciation — straight-line + declining balance
//   3) Bank reconciliation — mark-cleared against a statement balance
// ═══════════════════════════════════════════════════════════════════════════════

// ── Schema (idempotent) ────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS fixed_assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT,
    acquire_date TEXT NOT NULL,
    cost REAL NOT NULL,
    salvage_value REAL DEFAULT 0,
    life_months INTEGER NOT NULL,
    method TEXT DEFAULT 'straight',      -- 'straight' | 'declining'
    rate REAL,                            -- annual rate for declining balance (e.g. 0.40)
    status TEXT DEFAULT 'active',         -- 'active' | 'disposed'
    disposed_date TEXT,
    disposal_amount REAL,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS bank_reconciliations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER REFERENCES accounts(id),
    statement_date TEXT NOT NULL,
    statement_balance REAL NOT NULL,
    cleared_balance REAL DEFAULT 0,
    difference REAL DEFAULT 0,
    line_count INTEGER DEFAULT 0,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
`);
// mark-cleared columns on journal_lines (guarded — safe to re-run)
try { db.exec('ALTER TABLE journal_lines ADD COLUMN cleared INTEGER DEFAULT 0'); } catch (_) {}
try { db.exec('ALTER TABLE journal_lines ADD COLUMN recon_id INTEGER'); } catch (_) {}

function delEntriesByRef(ref) {
  const rows = db.prepare('SELECT id FROM journal_entries WHERE reference=?').all(ref);
  for (const e of rows) {
    db.prepare('DELETE FROM journal_lines WHERE entry_id=?').run(e.id);
    db.prepare('DELETE FROM journal_entries WHERE id=?').run(e.id);
  }
}
function postEntry(date, description, reference, lines) {
  const je = db.prepare('INSERT INTO journal_entries (date,description,reference) VALUES (?,?,?)').run(date, description, reference);
  const ins = db.prepare('INSERT INTO journal_lines (entry_id,account_id,debit,credit,notes) VALUES (?,?,?,?,?)');
  for (const l of lines) ins.run(je.lastInsertRowid, l.account_id, +l.debit || 0, +l.credit || 0, l.notes || '');
  return je.lastInsertRowid;
}

/* ── Inventory ↔ ledger bridge ──────────────────────────────────────────────────
 *
 * Inventory has never touched the ledger: no Inventory account, no COGS account, no journal
 * entry for any purchase. Everything below exists to close that, and is DISABLED until the
 * operator posts an opening entry, because crediting Inventory for stock that was never
 * debited drives the account negative while the trial balance still balances — wrong, and
 * wrong in a way that looks right.
 *
 * The expense accounts here are DEDICATED. The P&L reads operating expenses from the
 * `expenses` table, and `postExpenseJournal` also mirrors those into 5000/5300. Posting
 * inventory issues to those same accounts would double-count against the expenses table.
 * 5510 and 5520 exist only in the journal, exactly like depreciation (5900).
 */
const INV = {
  inventory:   () => ensureAccount('1200', 'Inventory', 'asset'),
  plant:       () => ensureAccount('1600', 'Fibre Plant', 'asset'),
  cogs:        () => ensureAccount('5500', 'Cost of Goods Sold', 'expense'),
  materials:   () => ensureAccount('5510', 'Materials & Supplies Used', 'expense'),
  repairParts: () => ensureAccount('5520', 'Vendo Repair Parts', 'expense'),
};
// Journal-only expense accounts. The P&L must add these explicitly or they vanish from it —
// the same trap depreciation (5900) already fell into.
/* Expense accounts that live ONLY in the journal — they never appear in the `expenses`
   table, so the P&L has to pull them in by code or they are silently omitted from the
   bottom line. (Codes that postExpenseJournal mirrors from the expenses table — 5000 and
   5300 — must NEVER be listed here, or they would double-count.)
     6100  the partner's share of vendo coins. Cash arrives gross and is paid away; leaving
           it out reported every peso handed to a partner as profit.
     5200  payroll. Posted by routes/payroll.js when a period is marked paid. */
const JOURNAL_ONLY_EXPENSES = [
  { code: '5500', label: 'Cost of Goods Sold' },
  { code: '5510', label: 'Materials & Supplies Used' },
  { code: '5520', label: 'Vendo Repair Parts' },
  { code: '6100', label: 'Vendo Partner Share' },
  { code: '5200', label: 'Salaries & Wages' },
];

const OPENING_REF = 'inventory-opening';
function inventoryLedgerOpened() {
  try { return !!db.prepare('SELECT 1 x FROM journal_entries WHERE reference=?').get(OPENING_REF); } catch (_) { return false; }
}
function inventoryLedgerEnabled() {
  // Posting requires BOTH an explicit switch and an opening entry. Either alone is a mistake:
  // the switch without the opening posts against an empty Inventory account; the opening
  // without the switch leaves stock on the books that nothing ever relieves.
  let on = false;
  try { on = String(require('../lib/settings').get('inventory_ledger') || 'off').toLowerCase() === 'on'; } catch (_) {}
  return on && inventoryLedgerOpened();
}

/* The one entry the operator's accountant must authorise: put existing stock on the books.
 * Debit Inventory, credit whatever they nominate (typically Owner's Equity). We do not choose
 * the counter-account and we do not default it — that choice has tax consequences. */
function postInventoryOpening({ as_of, amount, counter_code, counter_name, counter_type }) {
  if (inventoryLedgerOpened()) { const e = new Error('Inventory has already been opened. Reverse the "' + OPENING_REF + '" entry first.'); e.status = 409; throw e; }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(as_of || ''))) { const e = new Error('as_of (YYYY-MM-DD) is required'); e.status = 400; throw e; }
  if (!(+amount > 0)) { const e = new Error('amount must be positive'); e.status = 400; throw e; }
  if (!counter_code || !counter_name) { const e = new Error('counter_code and counter_name are required — the offsetting account is an accounting decision, not a default'); e.status = 400; throw e; }
  const type = ['equity', 'liability', 'income'].includes(String(counter_type)) ? String(counter_type) : 'equity';
  return postEntry(as_of, 'Opening inventory balance', OPENING_REF, [
    { account_id: INV.inventory(), debit: +amount, credit: 0, notes: 'Stock on hand at ' + as_of },
    { account_id: ensureAccount(counter_code, counter_name, type), debit: 0, credit: +amount, notes: 'Opening balance offset' },
  ]);
}

/* Cataloguing an item WITH opening stock is NOT a cash purchase — no money left the business at
 * that moment; the operator is recording stock they already hold. So it debits Inventory and
 * credits Owner Capital (a contribution of assets), not Cash. Booking it as a purchase, as the
 * item-creation path used to, would credit Cash for money that never moved and drive it wrong —
 * which is why those entries never posted cleanly and the ledger kept drifting below the shelf.
 * Idempotent per item (inv-open-item:<id>), so it cannot double-post. */
function postItemOpeningStock({ item_id, date, item_name, amount }) {
  if (!inventoryLedgerEnabled() || !(+amount > 0) || !item_id) return null;
  const ref = 'inv-open-item:' + item_id;
  if (db.prepare('SELECT 1 x FROM journal_entries WHERE reference=?').get(ref)) return null;   // already opened
  return postEntry(date, 'Opening stock — ' + item_name, ref, [
    { account_id: INV.inventory(), debit: +amount, credit: 0, notes: 'Item catalogued with stock' },
    { account_id: ensureAccount('3000', 'Owner Capital / Opening Balance Equity', 'equity'), debit: 0, credit: +amount, notes: 'Stock contributed at cataloguing' },
  ]);
}

// Buying stock: the asset moves from cash to inventory. Nothing hits the P&L.
function postInventoryPurchase({ tx_id, date, item_name, amount, paid_from_code }) {
  if (!inventoryLedgerEnabled() || !(+amount > 0)) return null;
  const ref = 'inv-purchase:' + tx_id;
  delEntriesByRef(ref);
  const cash = /^105/.test(String(paid_from_code || '')) ? ensureAccount('1050', 'Digital Wallets & Bank', 'asset') : ensureAccount('1000', 'Cash on Hand', 'asset');
  return postEntry(date, 'Inventory purchase — ' + item_name, ref, [
    { account_id: INV.inventory(), debit: +amount, credit: 0 },
    { account_id: cash, debit: 0, credit: +amount },
  ]);
}

// Receiving goods on a Purchase Order: stock rises and a payable to the supplier is created —
// Dr Inventory 1200 / Cr Accounts Payable 2000. Payment of the supplier later relieves the AP.
// Idempotent by reference (gr:<id>) so a re-post never doubles the liability.
function postGoodsReceipt({ gr_id, date, amount, po_no }) {
  if (!inventoryLedgerEnabled() || !(+amount > 0) || !gr_id) return null;
  const ref = 'gr:' + gr_id;
  delEntriesByRef(ref);
  return postEntry(date, 'Goods receipt' + (po_no ? ' — ' + po_no : ''), ref, [
    { account_id: INV.inventory(), debit: +amount, credit: 0, notes: 'Stock received' },
    { account_id: ensureAccount('2000', 'Accounts Payable', 'liability'), debit: 0, credit: +amount, notes: 'Owed to supplier' },
  ]);
}

/* Issuing stock. Where it goes decides the debit:
 *   consumable  → Materials & Supplies Used   (expense)
 *   repair_part → Vendo Repair Parts          (expense)
 *   plant       → Fibre Plant                 (asset — capitalized, not expensed)
 *   stock/capex → nothing. Stock is relieved by the SALE, not by an issue; capex never
 *                 entered inventory in the first place.
 */
function postInventoryIssue({ tx_id, date, item_name, item_type, amount }) {
  if (!inventoryLedgerEnabled() || !(+amount > 0)) return null;
  const debit = item_type === 'consumable' ? INV.materials()
              : item_type === 'repair_part' ? INV.repairParts()
              : item_type === 'plant' ? INV.plant()
              : null;
  if (!debit) return null;
  const ref = 'inv-issue:' + tx_id;
  delEntriesByRef(ref);
  return postEntry(date, 'Inventory issued (' + item_type + ') — ' + item_name, ref, [
    { account_id: debit, debit: +amount, credit: 0 },
    { account_id: INV.inventory(), debit: 0, credit: +amount },
  ]);
}

/* POS COGS (Dr 5500 / Cr 1200). Revenue posts at sale time in routes/pos.js; this is the
 * cost side, and it only exists while the bridge is armed. The P&L prefers 5500 over the
 * sale-line estimate the moment 5500 has a balance ("the ledger wins when it has anything"),
 * so arming must also catch up the sales that completed BEFORE the switch — otherwise the
 * report keeps quoting the estimate while calling the half-empty ledger the system of record.
 * Idempotent by reference; a voided sale gets a mirror entry, never a deletion. */
function posSaleCost(saleId) {
  // Only inventory-backed lines relieve 1200 — an ad-hoc service line has no stock behind it.
  try {
    return +db.prepare(`SELECT COALESCE(SUM(qty*COALESCE(unit_cost,0)),0) t
      FROM pos_sale_items WHERE sale_id=? AND item_id IS NOT NULL`).get(saleId).t || 0;
  } catch (_) { return 0; }
}
function postPosCogs(sale, reverse = false) {
  if (!inventoryLedgerEnabled()) return null;
  let saleId = sale.id;
  if (!saleId) { try { saleId = (db.prepare('SELECT id FROM pos_sales WHERE sale_no=?').get(sale.sale_no) || {}).id; } catch (_) {} }
  if (!saleId) return null;
  const cost = round2(posSaleCost(saleId));
  if (!(cost > 0)) return null;
  const ref = (reverse ? 'pos-cogs-void:' : 'pos-cogs:') + sale.sale_no;
  try { if (db.prepare('SELECT 1 x FROM journal_entries WHERE reference=?').get(ref)) return null; } catch (_) {}
  const lines = reverse
    ? [{ account_id: INV.inventory(), debit: cost, credit: 0 }, { account_id: INV.cogs(), debit: 0, credit: cost }]
    : [{ account_id: INV.cogs(), debit: cost, credit: 0 }, { account_id: INV.inventory(), debit: 0, credit: cost }];
  return postEntry(sale.date || localDateStr(), (reverse ? 'VOID POS COGS ' : 'POS COGS — ') + sale.sale_no, ref, lines);
}
function syncPosCogs() {
  if (!inventoryLedgerEnabled()) return { posted: 0 };
  let sales = [];
  try { sales = db.prepare("SELECT id, sale_no, date FROM pos_sales WHERE status='completed'").all(); } catch (_) { return { posted: 0 }; }
  let posted = 0;
  for (const s of sales) if (postPosCogs(s)) posted++;
  return { posted };
}

// ── 1) Income journalization — CLIENT PAYMENTS ONLY ────────────────────────────
// IMPORTANT: POS sales and vendo sessions already post their own journal entries
// (routes/pos.js → 4100 with ref = sale_no; routes/vendo.js → 6000 with ref =
// 'vendo-session:<id>'). This sync therefore ONLY journalizes client payments,
// which nothing else records — posting POS/vendo here would double-count them.
//
// Digital/bank-settled money lands in "Digital Wallets & Bank" (1050, the same
// account POS uses) so it can be reconciled; over-the-counter cash → "Cash on Hand".
function cashAccountForMethod(method) {
  const m = String(method || '').toLowerCase();
  if (/gcash|paymaya|maya|grab|qrph|qr|bank|online|xendit|paymongo|card|transfer|stripe|paypal|e-?wallet/.test(m))
    return ensureAccount('1050', 'Digital Wallets & Bank', 'asset');
  return ensureAccount('1000', 'Cash on Hand', 'asset');
}
function postPaymentJournal(p) {
  const ref = 'payment:' + p.id;
  delEntriesByRef(ref);
  const signed = +p.amount || 0; if (Math.abs(signed) < 0.005) return;
  const amt = Math.abs(signed);
  const cash = cashAccountForMethod(p.method);
  const revenue = ensureAccount('4000', 'Service Revenue', 'income');
  const note = (p.method || 'cash') + (p.reference ? ' ' + p.reference : '');
  postEntry(p.date, (signed < 0 ? 'Client payment reversal' : 'Client payment') + (p.client_name ? ' — ' + p.client_name : ''), ref,
    signed < 0
      ? [{ account_id: revenue, debit: amt, credit: 0, notes: 'Reversed internet service receipt' },
         { account_id: cash, debit: 0, credit: amt, notes: note }]
      : [{ account_id: cash, debit: amt, credit: 0, notes: note },
         { account_id: revenue, debit: 0, credit: amt, notes: 'Internet service' }]);
}

// Post any client payment that doesn't yet have a journal entry.
// Also retracts any legacy duplicate POS/vendo entries this sync created before
// it was corrected (refs 'possale:<id>' / 'vendo:<id>'), since pos.js/vendo.js
// own those postings. Idempotent + catch-up safe.
function syncIncomeJournal() {
  let payments = 0, removed_dupes = 0;
  db.transaction(() => {
    const newPays = db.prepare(`
      SELECT p.*, c.name AS client_name FROM payments p LEFT JOIN clients c ON p.client_id=c.id
      WHERE NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.reference='payment:'||p.id)`).all();
    for (const p of newPays) { postPaymentJournal(p); payments++; }

    // one-time cleanup of the earlier double-counting entries
    const dupes = db.prepare(
      "SELECT id FROM journal_entries WHERE reference LIKE 'possale:%' OR reference LIKE 'vendo:%'"
    ).all();
    for (const e of dupes) {
      db.prepare('DELETE FROM journal_lines WHERE entry_id=?').run(e.id);
      db.prepare('DELETE FROM journal_entries WHERE id=?').run(e.id);
      removed_dupes++;
    }
  })();
  return { payments, removed_dupes, total: payments };
}

router.post('/journal/sync-income', (req, res) => {
  try { res.json({ ok: true, ...syncIncomeJournal() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 2) Fixed assets & depreciation ─────────────────────────────────────────────
const round2 = v => Math.round((+v || 0) * 100) / 100;
function addMonths(ym, k) {                       // 'YYYY-MM' + k months
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, (m - 1) + k, 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}
function monthEnd(ym) {                            // last calendar day of 'YYYY-MM'
  const [y, m] = ym.split('-').map(Number);
  return ym + '-' + String(new Date(y, m, 0).getDate()).padStart(2, '0');
}

// Full month-by-month schedule. Straight-line spreads (cost−salvage) evenly.
// Declining balance takes rate/12 of the remaining book value each month, never
// below salvage; the final period trues up so it ends exactly at salvage value.
function depreciationSchedule(a) {
  // Land and other non-depreciable assets stay on the books at full cost — no schedule.
  if (a.method === 'none' || a.method === 'land') return [];
  const cost = +a.cost || 0, salvage = Math.min(+a.salvage_value || 0, cost);
  const life = Math.max(1, +a.life_months || 1);
  const depreciable = Math.max(0, cost - salvage);
  const startYm = (a.acquire_date || localDateStr()).slice(0, 7);
  const rows = [];
  let accumulated = 0;

  if (a.method === 'declining') {
    const annual = +a.rate > 0 ? +a.rate : (2 / (life / 12)); // default double-declining
    const monthly = annual / 12;
    for (let i = 0; i < life; i++) {
      let book = round2(cost - accumulated);
      if (book <= salvage) break;
      let dep = round2(book * monthly);
      if (round2(book - dep) < salvage || i === life - 1) dep = round2(book - salvage);
      if (dep <= 0) break;
      accumulated = round2(accumulated + dep);
      rows.push({ month: addMonths(startYm, i), amount: dep, accumulated, book_value: round2(cost - accumulated) });
    }
  } else { // straight-line
    const per = round2(depreciable / life);
    for (let i = 0; i < life; i++) {
      let dep = per;
      if (i === life - 1) dep = round2(depreciable - accumulated); // absorb rounding
      accumulated = round2(accumulated + dep);
      rows.push({ month: addMonths(startYm, i), amount: dep, accumulated, book_value: round2(cost - accumulated) });
    }
  }
  return rows;
}

function assetAccumulated(assetId) {
  // accumulated depreciation actually posted to the ledger for this asset
  return db.prepare(`
    SELECT COALESCE(SUM(jl.debit),0) t FROM journal_lines jl
    JOIN journal_entries je ON je.id=jl.entry_id
    WHERE je.reference LIKE 'depr:'||?||':%'`).get(assetId).t;
}

/* Put a fixed asset ON the books. Every other module posts to the journal; this one never
 * did — an asset was created, and depreciation then CREDITED 1590 for something that had
 * never been debited anywhere. The books carried accumulated depreciation against an asset
 * they had never heard of, and the whole cost sat outside the ledger.
 *
 *   Dr 1500 Fixed Assets    cost
 *     Cr 1200 Inventory     when it came from stock AND inventory is on the books — the
 *                           cash was already credited when that stock was bought, so this
 *                           is a move between assets, not a new outflow.
 *     Cr 1000 Cash          otherwise. With the inventory ledger closed, the purchase never
 *                           touched the ledger at all, so the cash that bought it is
 *                           recorded here rather than vanishing.
 *
 * Keyed to asset:<id> → idempotent, and removed when the asset is deleted.
 */
try { db.exec('ALTER TABLE fixed_assets ADD COLUMN funding_source TEXT'); } catch (_) {}   // 'cash'|'capital'|'inventory'
function postFixedAssetJournal(asset) {
  try {
    const a = typeof asset === 'object' ? asset : db.prepare('SELECT * FROM fixed_assets WHERE id=?').get(asset);
    if (!a) return null;
    const ref = 'asset:' + a.id;
    delEntriesByRef(ref);
    const amt = round2(+a.cost || 0);
    if (!(amt > 0)) return null;
    // Credit account = how the asset was funded, PERSISTED on the asset so a later edit re-posts
    // the same way instead of silently flipping to Cash:
    //   capital   → Owner Capital 3000 (owner-contributed / pre-existing equipment — an equity
    //               contribution, NOT a cash outflow; used by the backfill of the opening fleet)
    //   inventory → Inventory 1200 (asset built from stock)
    //   cash/unset→ Cash 1000 (a real cash purchase — the default for new assets)
    // Unset falls back to the original heuristic so existing/new cash purchases book as before.
    const src = String(a.funding_source || '').toLowerCase();
    const fromStock = src === 'inventory' || (!src && /Capitalized from inventory|Built from/i.test(String(a.notes || '')));
    let creditId, creditNote;
    if (src === 'capital') { creditId = ensureAccount('3000', 'Owner Capital / Opening Balance Equity', 'equity'); creditNote = 'Owner-contributed asset (capital)'; }
    else if (fromStock && inventoryLedgerEnabled()) { creditId = ensureAccount('1200', 'Inventory', 'asset'); creditNote = 'Capitalized from stock'; }
    else { creditId = cashAccountForMethod('cash'); creditNote = 'Asset purchase'; }
    return postEntry(String(a.acquire_date || localDateStr()).slice(0, 10),
      'Fixed asset — ' + (a.name || ('#' + a.id)), ref, [
        { account_id: ensureAccount('1500', 'Fixed Assets', 'asset'), debit: amt, credit: 0, notes: a.category || '' },
        { account_id: creditId, debit: 0, credit: amt, notes: creditNote },
      ]);
  } catch (e) { console.warn('[fixed asset journal]', e.message); return null; }
}
// (exported at the bottom — `module.exports = router` below would wipe a property set here)

/* Backfill assets created before this link existed. Idempotent (posts by reference), so it
 * can be re-run safely. dry_run reports what it would post. */
router.post('/assets/backfill-journal', (req, res) => {
  try {
    // Funding source for the backfill. These are the pre-existing / owner-contributed fleet, so
    // the default is 'capital' (Cr Owner Capital 3000) — crediting Cash would post a fictitious
    // outflow and drive Cash negative. Override with ?source=cash|inventory if ever needed.
    const source = String((req.body && req.body.source) || req.query.source || 'capital').toLowerCase();
    const creditCode = source === 'cash' ? '1000' : source === 'inventory' ? '1200' : '3000';
    const creditName = { '3000': 'Owner Capital (equity)', '1000': 'Cash', '1200': 'Inventory' }[creditCode];
    // Only assets NOT already on the books — never re-book the ones already capitalised.
    const assets = db.prepare("SELECT * FROM fixed_assets WHERE status!='disposed' ORDER BY id").all();
    const todo = assets.map(a => ({
      id: a.id, name: a.name, acquire_date: a.acquire_date, cost: round2(a.cost),
      already_posted: !!db.prepare('SELECT 1 x FROM journal_entries WHERE reference=?').get('asset:' + a.id),
    })).filter(a => a.cost > 0 && !a.already_posted);
    const total = round2(todo.reduce((s, a) => s + a.cost, 0));
    if (req.query.dry_run === '1' || (req.body && req.body.dry_run)) {
      const pp = '₱' + Number(total).toLocaleString('en-PH', { minimumFractionDigits: 2 });
      return res.json({ dry_run: true, source, credit_account: creditCode + ' ' + creditName,
        entry: 'Dr 1500 Fixed Assets ' + pp + ' / Cr ' + creditCode + ' ' + creditName + ' ' + pp,
        count: todo.length, total, assets: todo });
    }
    let posted = 0;
    for (const a of todo) { db.prepare('UPDATE fixed_assets SET funding_source=? WHERE id=?').run(source, a.id); if (postFixedAssetJournal(a.id)) posted++; }
    res.json({ message: `Posted ${posted} fixed asset(s) to the journal (Cr ${creditCode} ${creditName})`, posted, source, total, assets: todo });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Post depreciation entries for all months due up to (and including) `upto` YYYY-MM.
/* An asset can only be depreciated once it is ON the books.
 *
 * This ran against every active asset regardless, and the result was a fabricated loss:
 * 153 assets costing ₱541,089.80 sat in the register with only 3 (₱15,445) capitalised into the
 * ledger, yet ₱150,559.08 of depreciation had been charged across 3,567 entries. Reported profit
 * was −₱148,850.44; without that depreciation it was +₱1,708.64. Every peso of it was written
 * down against assets the balance sheet does not contain, and the credits piled into Accumulated
 * Depreciation with no matching cost anywhere.
 *
 * Capitalising the other 150 is a separate decision — it waits on the physical stock take — but
 * until an asset is capitalised, depreciating it is not conservative, it is wrong in both
 * directions at once: it understates profit and overstates accumulated depreciation. */
function assetIsCapitalized(id) {
  try { return !!db.prepare('SELECT 1 x FROM journal_entries WHERE reference=?').get('asset:' + id); }
  catch (_) { return false; }
}

function postDepreciationForAsset(a, upto) {
  if (!assetIsCapitalized(a.id)) return 0;
  const acc  = ensureAccount('1590', 'Accumulated Depreciation', 'asset');
  const exp  = ensureAccount('5900', 'Depreciation Expense', 'expense');
  const sched = depreciationSchedule(a);
  let posted = 0;
  for (const row of sched) {
    if (row.month > upto) break;
    const ref = 'depr:' + a.id + ':' + row.month;
    if (db.prepare('SELECT 1 FROM journal_entries WHERE reference=?').get(ref)) continue;
    postEntry(monthEnd(row.month), 'Depreciation — ' + a.name, ref, [
      { account_id: exp, debit: row.amount, credit: 0, notes: a.method },
      { account_id: acc, debit: 0, credit: row.amount, notes: a.name },
    ]);
    posted++;
  }
  return posted;
}
function runDepreciation(upto) {
  const month = upto || localMonthStr();
  const assets = db.prepare("SELECT * FROM fixed_assets WHERE status='active'").all();
  let posted = 0, assetsTouched = 0, skipped = 0;
  db.transaction(() => {
    for (const a of assets) {
      if (!assetIsCapitalized(a.id)) { skipped++; continue; }
      const p = postDepreciationForAsset(a, month);
      if (p) { posted += p; assetsTouched++; }
    }
  })();
  /* Skipped assets are reported, not silently passed over. A run that says "0 posted" while
     150 assets are waiting to be capitalised should say so — that is the number that explains
     why depreciation expense has stopped moving. */
  return { posted, assets: assetsTouched, skipped_not_capitalized: skipped, upto: month,
           note: skipped ? `${skipped} asset(s) skipped — not capitalised into the ledger yet, so there is nothing on the books to depreciate.` : null };
}

router.get('/assets', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM fixed_assets ORDER BY acquire_date DESC, id DESC').all();
    const out = rows.map(a => {
      const accumulated = round2(assetAccumulated(a.id));
      const book = round2(a.cost - accumulated);
      const sched = depreciationSchedule(a);
      const monthly = sched.length ? sched[0].amount : 0;
      return { ...a, accumulated_depreciation: accumulated, book_value: book, monthly_depreciation: monthly, periods: sched.length };
    });
    const totals = out.reduce((t, a) => ({
      cost: round2(t.cost + a.cost),
      accumulated: round2(t.accumulated + a.accumulated_depreciation),
      book: round2(t.book + a.book_value),
    }), { cost: 0, accumulated: 0, book: 0 });
    res.json({ assets: out, totals });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/assets/:id/schedule', (req, res) => {
  try {
    const a = db.prepare('SELECT * FROM fixed_assets WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Asset not found' });
    const sched = depreciationSchedule(a);
    const postedMonths = new Set(db.prepare("SELECT reference FROM journal_entries WHERE reference LIKE 'depr:'||?||':%'").all(a.id)
      .map(r => r.reference.split(':')[2]));
    res.json({ asset: a, schedule: sched.map(r => ({ ...r, posted: postedMonths.has(r.month) })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/assets', (req, res) => {
  try {
    const { name, category, acquire_date, cost, salvage_value, life_months, method, rate, notes } = req.body || {};
    const meth = (method === 'declining' || method === 'none') ? method : 'straight';
    const needsLife = meth !== 'none';
    if (!name || !acquire_date || !cost || (needsLife && !life_months))
      return res.status(400).json({ error: needsLife ? 'name, acquire_date, cost and life_months are required' : 'name, acquire_date and cost are required' });
    const r = db.prepare(`INSERT INTO fixed_assets (name,category,acquire_date,cost,salvage_value,life_months,method,rate,notes)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(
      name, category || null, acquire_date, +cost, +salvage_value || 0, needsLife ? +life_months : 0,
      meth, rate ? +rate : null, notes || null);
    const journal_entry_id = postFixedAssetJournal(r.lastInsertRowid);   // put it on the books
    res.json({ id: r.lastInsertRowid, journal_entry_id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/assets/:id', (req, res) => {
  try {
    const { name, category, acquire_date, cost, salvage_value, life_months, method, rate, notes } = req.body || {};
    const meth = (method === 'declining' || method === 'none') ? method : 'straight';
    db.prepare(`UPDATE fixed_assets SET name=?,category=?,acquire_date=?,cost=?,salvage_value=?,life_months=?,method=?,rate=?,notes=? WHERE id=?`).run(
      name, category || null, acquire_date, +cost, +salvage_value || 0, meth === 'none' ? 0 : +life_months,
      meth, rate ? +rate : null, notes || null, req.params.id);
    postFixedAssetJournal(req.params.id);   // cost/date may have changed — re-post (idempotent)
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/assets/:id', (req, res) => {
  try {
    db.transaction(() => {
      for (const e of db.prepare("SELECT id FROM journal_entries WHERE reference LIKE 'depr:'||?||':%'").all(req.params.id)) {
        db.prepare('DELETE FROM journal_lines WHERE entry_id=?').run(e.id);
        db.prepare('DELETE FROM journal_entries WHERE id=?').run(e.id);
      }
      delEntriesByRef('asset:' + req.params.id);   // the asset leaves the books with its row
      db.prepare('DELETE FROM fixed_assets WHERE id=?').run(req.params.id);
    })();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/assets/:id/dispose', (req, res) => {
  try {
    const { date, amount } = req.body || {};
    db.prepare("UPDATE fixed_assets SET status='disposed', disposed_date=?, disposal_amount=? WHERE id=?")
      .run(date || localDateStr(), amount != null ? +amount : null, req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/assets/run-depreciation', (req, res) => {
  try { res.json({ ok: true, ...runDepreciation(req.body && req.body.month) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 3) Bank reconciliation (mark-cleared) ──────────────────────────────────────
// Cash/bank accounts are debit-normal, so book balance = Σ(debit − credit).
router.get('/reconcile/accounts', (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT a.id, a.code, a.name,
        COALESCE(SUM(jl.debit - jl.credit),0) AS book_balance,
        COALESCE(SUM(CASE WHEN jl.cleared=1 THEN jl.debit - jl.credit ELSE 0 END),0) AS cleared_balance
      FROM accounts a
      LEFT JOIN journal_lines jl ON jl.account_id=a.id
      WHERE a.type='asset' AND (a.code IN ('1000','1010','1050') OR a.name LIKE '%Cash%' OR a.name LIKE '%Bank%' OR a.name LIKE '%Wallet%')
      GROUP BY a.id ORDER BY a.code`).all();
    res.json(rows.map(r => ({ ...r, book_balance: round2(r.book_balance), cleared_balance: round2(r.cleared_balance) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/reconcile/worksheet', (req, res) => {
  try {
    const { account_id, to } = req.query;
    if (!account_id) return res.status(400).json({ error: 'account_id required' });
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(account_id);
    if (!acc) return res.status(404).json({ error: 'Account not found' });
    const params = [account_id];
    let dateCond = '';
    if (to) { dateCond = ' AND je.date <= ?'; params.push(to); }
    const rows = db.prepare(`
      SELECT jl.id, je.date, je.description, je.reference, jl.debit, jl.credit, COALESCE(jl.cleared,0) AS cleared
      FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id
      WHERE jl.account_id=?${dateCond}
      ORDER BY je.date, je.id`).all(...params);
    const book    = round2(rows.reduce((s, r) => s + (r.debit - r.credit), 0));
    const cleared = round2(rows.filter(r => r.cleared).reduce((s, r) => s + (r.debit - r.credit), 0));
    res.json({ account: { id: acc.id, code: acc.code, name: acc.name }, rows, book_balance: book, cleared_balance: cleared });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/reconcile/toggle', (req, res) => {
  try {
    const { line_id, cleared } = req.body || {};
    if (!line_id) return res.status(400).json({ error: 'line_id required' });
    db.prepare('UPDATE journal_lines SET cleared=? WHERE id=?').run(cleared ? 1 : 0, line_id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/reconcile/set-all', (req, res) => {
  try {
    const { account_id, to, cleared } = req.body || {};
    if (!account_id) return res.status(400).json({ error: 'account_id required' });
    const params = [cleared ? 1 : 0, account_id];
    let dateCond = '';
    if (to) { dateCond = ' AND entry_id IN (SELECT id FROM journal_entries WHERE date <= ?)'; params.push(to); }
    db.prepare(`UPDATE journal_lines SET cleared=? WHERE account_id=?${dateCond}`).run(...params);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/reconcile/finalize', (req, res) => {
  try {
    const { account_id, statement_date, statement_balance } = req.body || {};
    if (!account_id || !statement_date || statement_balance == null)
      return res.status(400).json({ error: 'account_id, statement_date and statement_balance required' });
    const cleared = db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN jl.cleared=1 THEN jl.debit - jl.credit ELSE 0 END),0) AS bal,
             COALESCE(SUM(CASE WHEN jl.cleared=1 THEN 1 ELSE 0 END),0) AS n
      FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id
      WHERE jl.account_id=? AND je.date<=?`).get(account_id, statement_date);
    const diff = round2(statement_balance - cleared.bal);
    const r = db.prepare(`INSERT INTO bank_reconciliations
      (account_id,statement_date,statement_balance,cleared_balance,difference,line_count) VALUES (?,?,?,?,?,?)`)
      .run(account_id, statement_date, +statement_balance, round2(cleared.bal), diff, cleared.n);
    res.json({ ok: true, id: r.lastInsertRowid, cleared_balance: round2(cleared.bal), difference: diff, balanced: Math.abs(diff) < 0.01 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/reconcile/history', (req, res) => {
  try {
    res.json(db.prepare(`
      SELECT r.*, a.name AS account_name, a.code AS account_code
      FROM bank_reconciliations r LEFT JOIN accounts a ON r.account_id=a.id
      ORDER BY r.statement_date DESC, r.id DESC LIMIT 100`).all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════════
// FINANCE 4.3 — journal-based balance sheet, period close, reversing, cash forecast
// ═══════════════════════════════════════════════════════════════════════════════
db.exec(`
  CREATE TABLE IF NOT EXISTS accounting_periods (
    month TEXT PRIMARY KEY,            -- 'YYYY-MM'
    status TEXT DEFAULT 'closed',
    closed_at TEXT DEFAULT (datetime('now','localtime')),
    closed_by TEXT,
    note TEXT
  );
`);
// Hoisted declaration → usable by the journal/expense guards defined earlier.
function periodClosed(date) {
  if (!date) return false;
  const m = String(date).slice(0, 7);
  const row = db.prepare("SELECT status FROM accounting_periods WHERE month=?").get(m);
  return !!row && row.status === 'closed';
}

// ── Journal-based Balance Sheet (derives equity from the GL → ties out exactly) ──
router.get('/reports/balance-sheet-ledger', (req, res) => {
  try {
    const asOf = req.query.date || localDateStr();
    const rows = db.prepare(`
      SELECT a.id, a.code, a.name, a.type,
        COALESCE(SUM(jl.debit),0)  AS debit,
        COALESCE(SUM(jl.credit),0) AS credit
      FROM accounts a
      LEFT JOIN journal_lines jl ON jl.account_id = a.id
        AND jl.entry_id IN (SELECT id FROM journal_entries WHERE date <= ?)
      GROUP BY a.id
      HAVING debit <> 0 OR credit <> 0
      ORDER BY a.code`).all(asOf);

    const assets = [], liabilities = [], equity = [];
    let retainedEarnings = 0;   // revenue − expense, all periods to date
    for (const r of rows) {
      const t = (r.type || '').toLowerCase();
      const dr = r.debit - r.credit;                       // debit-normal net
      if (t === 'asset') assets.push({ code: r.code, name: r.name, amount: round2(dr) });
      else if (t === 'liability') liabilities.push({ code: r.code, name: r.name, amount: round2(-dr) });
      else if (t === 'equity') equity.push({ code: r.code, name: r.name, amount: round2(-dr) });
      else if (t === 'income' || t === 'revenue') retainedEarnings += (-dr); // credit-normal
      else if (t === 'expense') retainedEarnings -= dr;    // debit-normal reduces earnings
    }
    retainedEarnings = round2(retainedEarnings);
    equity.push({ code: '3900', name: 'Retained Earnings (current)', amount: retainedEarnings });

    const sum = arr => round2(arr.reduce((s, x) => s + x.amount, 0));
    const totalAssets = sum(assets), totalLiab = sum(liabilities), totalEquity = sum(equity);
    res.json({
      as_of: asOf,
      assets: { rows: assets, total: totalAssets },
      liabilities: { rows: liabilities, total: totalLiab },
      equity: { rows: equity, total: totalEquity, retained_earnings: retainedEarnings },
      total_liabilities_equity: round2(totalLiab + totalEquity),
      balanced: Math.abs(totalAssets - (totalLiab + totalEquity)) < 0.01,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Period close / reopen ──────────────────────────────────────────────────────
router.get('/periods', (req, res) => {
  try {
    // months that have any activity
    const months = db.prepare(`
      SELECT m FROM (
        SELECT DISTINCT strftime('%Y-%m',date) m FROM journal_entries
        UNION SELECT DISTINCT strftime('%Y-%m',date) FROM expenses
        UNION SELECT DISTINCT strftime('%Y-%m',date) FROM payments
      ) WHERE m IS NOT NULL ORDER BY m DESC`).all().map(r => r.m);
    const locks = Object.fromEntries(db.prepare("SELECT month,status,closed_at,note FROM accounting_periods").all().map(r => [r.month, r]));
    res.json(months.map(m => ({
      month: m,
      status: locks[m] ? locks[m].status : 'open',
      closed_at: locks[m] ? locks[m].closed_at : null,
      note: locks[m] ? locks[m].note : null,
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/periods/close', (req, res) => {
  try {
    const { month, note } = req.body || {};
    if (!validMonth(month)) return res.status(400).json({ error: 'a valid month (YYYY-MM) is required' });
    db.prepare(`INSERT INTO accounting_periods (month,status,closed_at,closed_by,note)
      VALUES (?, 'closed', datetime('now','localtime'), ?, ?)
      ON CONFLICT(month) DO UPDATE SET status='closed', closed_at=datetime('now','localtime'), note=excluded.note`)
      .run(month, (req.user && req.user.username) || 'system', note || null);
    res.json({ ok: true, month, status: 'closed' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/periods/reopen', (req, res) => {
  try {
    const { month } = req.body || {};
    if (!validMonth(month)) return res.status(400).json({ error: 'a valid month (YYYY-MM) is required' });
    const r = db.prepare("UPDATE accounting_periods SET status='open' WHERE month=?").run(month);
    if (!r.changes) return res.status(404).json({ error: 'Accounting period not found' });
    res.json({ ok: true, month, status: 'open' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Reverse a journal entry (audit-safe correction for closed periods) ──────────
router.post('/journal/:id/reverse', (req, res) => {
  try {
    const je = db.prepare('SELECT * FROM journal_entries WHERE id=?').get(req.params.id);
    if (!je) return res.status(404).json({ error: 'Entry not found' });
    const lines = db.prepare('SELECT * FROM journal_lines WHERE entry_id=?').all(je.id);
    if (!lines.length) return res.status(400).json({ error: 'Entry has no lines' });
    const date = (req.body && req.body.date) || localDateStr();     // post reversal in an open period
    if (periodClosed(date)) return res.status(423).json({ error: `Reversal date's period (${date.slice(0,7)}) is closed.` });
    postEntry(date, 'REVERSAL of #' + je.id + ' — ' + (je.description || ''), 'reversal:' + je.id,
      lines.map(l => ({ account_id: l.account_id, debit: l.credit, credit: l.debit, notes: 'reversal' })));
    res.json({ ok: true, reversed: je.id, date });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Cash-flow forecast (30/60/90) ───────────────────────────────────────────────
router.get('/reports/cash-flow-forecast', (req, res) => {
  try {
    const today = localDateStr();
    // opening cash = current ledger balance of cash/bank/wallet asset accounts
    const openingCash = round2(db.prepare(`
      SELECT COALESCE(SUM(jl.debit - jl.credit),0) t
      FROM journal_lines jl JOIN accounts a ON a.id=jl.account_id
      WHERE a.type='asset' AND (a.code IN ('1000','1010','1050') OR a.name LIKE '%Cash%' OR a.name LIKE '%Bank%' OR a.name LIKE '%Wallet%')`).get().t);

    // monthly recurring outflow (active templates) and payroll estimate
    const recurringMonthly = round2(db.prepare("SELECT COALESCE(SUM(amount),0) t FROM recurring_expenses WHERE active=1").get().t);
    let payrollMonthly = 0;
    // employees.basic_salary is the monthly basic; semi-monthly runs pay half twice → ~monthly total.
    try { payrollMonthly = round2(db.prepare("SELECT COALESCE(SUM(basic_salary),0) t FROM employees").get().t); } catch (_) {}

    const horizons = [30, 60, 90];
    const out = horizons.map(days => {
      const end = new Date(); end.setDate(end.getDate() + days);
      const endStr = localDateStr(end);
      // expected inflow = AR (unpaid/partial) with due_date within the window
      const ar = round2(db.prepare(`
        SELECT COALESCE(SUM(i.amount - (SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=i.id)),0) t
        FROM invoices i WHERE i.status IN ('unpaid','partial') AND i.due_date IS NOT NULL AND i.due_date <= ?
          AND i.amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=i.id)>0.005`).get(endStr).t);
      const months = days / 30;
      const outflow = round2((recurringMonthly + payrollMonthly) * months);
      const net = round2(ar - outflow);
      return { horizon_days: days, expected_inflow: ar, expected_outflow: outflow, net, projected_cash: round2(openingCash + net) };
    });
    res.json({ as_of: today, opening_cash: openingCash,
      assumptions: { recurring_monthly: recurringMonthly, payroll_monthly: payrollMonthly },
      horizons: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports.generateRecurring = generateRecurring;
module.exports.syncIncomeJournal = syncIncomeJournal;
module.exports.runDepreciation   = runDepreciation;
module.exports.postFixedAssetJournal = postFixedAssetJournal;   // routes/inventory.js — capitalize/build/purchase
// The inventory ↔ ledger bridge. routes/inventory.js calls these; they no-op unless the
// ledger has been opened AND switched on.
module.exports.inventoryLedgerEnabled = inventoryLedgerEnabled;
module.exports.inventoryLedgerOpened  = inventoryLedgerOpened;
module.exports.postInventoryOpening   = postInventoryOpening;
module.exports.postInventoryPurchase  = postInventoryPurchase;
module.exports.postGoodsReceipt        = postGoodsReceipt;   // routes/procurement.js — goods receipt
module.exports.postItemOpeningStock   = postItemOpeningStock;   // routes/inventory.js — item created with stock
module.exports.postInventoryIssue     = postInventoryIssue;
module.exports.postPosCogs            = postPosCogs;   // routes/pos.js — cost side of a sale/void
module.exports.syncPosCogs            = syncPosCogs;   // routes/inventory.js — catch-up on arming
module.exports.OPENING_REF            = OPENING_REF;
