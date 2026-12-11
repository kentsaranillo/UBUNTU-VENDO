'use strict';
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { localDateStr } = require('../lib/dates');
const { markInvoicePaid } = require('../lib/payments');

const n = v => (v == null || v === '') ? null : v;
function validLocalDate(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3];
}

/* Preview an auto-invoice run BEFORE it fires — the exact selection jobInvoices() uses, read-only.
 *
 * The 28th sends ~59 real invoices and real SMS. Two near-misses this session (a reminder that
 * went 8 days early, an advance payer nearly billed twice) are the argument for looking first.
 * This mirrors jobInvoices() rule for rule so the preview cannot disagree with the run: the same
 * selection query, the same advance-payer and already-invoiced skips, the same credit drawdown —
 * but it writes NOTHING and consumes no credit. ?day=28 previews that billing day; default is
 * today's day. */
router.get('/preview-run', (req, res) => {
  try {
    const now = new Date();
    const day = Math.min(31, Math.max(1, parseInt(req.query.day, 10) || now.getDate()));
    const target = new Date(now.getFullYear(), now.getMonth(), Math.min(day, new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()));
    const targetStr = localDateStr(target);
    const month = targetStr.slice(0, 7);
    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const isLastDay = day === daysInMonth ? 1 : 0;

    // Exactly jobInvoices()'s selection.
    const clients = db.prepare(`
      SELECT c.id, c.name, c.balance, c.monthly_amount, c.next_due_date, p.price, p.name AS plan_name
      FROM clients c JOIN plans p ON c.plan_id=p.id
      WHERE c.status='active' AND p.billing_cycle='monthly'
        AND (c.is_free IS NULL OR c.is_free=0)
        AND (c.due_day=? OR (?=1 AND c.due_day>?))`).all(day, isLastDay, daysInMonth);

    const willBill = [], paidAhead = [], alreadyInvoiced = [];
    let gross = 0, creditApplied = 0, net = 0;
    for (const c of clients) {
      if (c.next_due_date && String(c.next_due_date) > targetStr) { paidAhead.push({ id: c.id, name: c.name, next_due: c.next_due_date }); continue; }
      const exists = db.prepare("SELECT COUNT(*) n FROM invoices WHERE client_id=? AND strftime('%Y-%m',due_date)=?").get(c.id, month).n;
      if (exists) { alreadyInvoiced.push({ id: c.id, name: c.name }); continue; }
      const amount = (c.monthly_amount != null && c.monthly_amount !== '') ? +c.monthly_amount : +c.price;
      const credit = Math.max(0, Number(c.balance) || 0);
      const applied = Math.min(credit, amount);
      const bill = +(amount - applied).toFixed(2);
      willBill.push({ id: c.id, name: c.name, plan: c.plan_name, amount: +amount.toFixed(2), credit_applied: +applied.toFixed(2), bill });
      gross += amount; creditApplied += applied; net += bill;
    }

    // Informational: who is on this billing day but NOT billed, and why they cannot be seen above.
    const freeOnDay = db.prepare(`SELECT COUNT(*) c FROM clients WHERE status='active' AND is_free=1 AND (due_day=? OR (?=1 AND due_day>?))`).get(day, isLastDay, daysInMonth).c;

    // Blockers — things that make the run go out wrong, surfaced before it does.
    const co = require('../lib/company').get();
    const blockers = [];
    if (!co.address) blockers.push('Company address is not set — invoices will print an empty company block.');
    if (!co.tin) blockers.push('Company TIN is not set — required on BIR documents.');
    let smsSealed = false;
    try { smsSealed = !db.prepare("SELECT value FROM settings WHERE key='sms_gateway_url' AND TRIM(value)<>''").get() && !process.env.SMS_GATEWAY_URL; } catch (_) {}
    const notes = [];
    if (freeOnDay) notes.push(`${freeOnDay} free client(s) fall on this day and are skipped (no charge).`);
    if (smsSealed) notes.push('SMS gateway looks unconfigured — payment reminders may not send.');

    res.json({
      target_day: day, target_date: targetStr, month,
      totals: { count: willBill.length, gross: +gross.toFixed(2), credit_applied: +creditApplied.toFixed(2), net: +net.toFixed(2) },
      will_bill: willBill.sort((a, b) => b.bill - a.bill),
      paid_ahead: paidAhead, already_invoiced: alreadyInvoiced, free_on_day: freeOnDay,
      blockers, notes,
      company: { name: co.name || null, tin: co.tin || null, address: co.address || null },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET one printable row for every client currently enforced as non-payment.
// This belongs to the invoice module so invoice-only accounting roles do not
// need separate access to the full client register.
router.get('/non-payment-clients', (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT c.id, c.account_no, c.name, c.contact, c.address,
             p.name AS plan_name, c.status AS client_status, c.next_due_date,
             COUNT(CASE WHEN i.status NOT IN ('paid','void')
                         AND MAX(i.amount-COALESCE(ip.paid_amount,0),0)>0.005 THEN 1 END) AS open_bill_count,
             ROUND(COALESCE(SUM(CASE WHEN i.status NOT IN ('paid','void')
                         THEN MAX(i.amount-COALESCE(ip.paid_amount,0),0) ELSE 0 END),0),2) AS outstanding_amount,
             MIN(CASE WHEN i.status NOT IN ('paid','void')
                       AND MAX(i.amount-COALESCE(ip.paid_amount,0),0)>0.005 THEN i.due_date END) AS oldest_due
      FROM clients c
      LEFT JOIN plans p ON p.id=c.plan_id
      LEFT JOIN invoices i ON i.client_id=c.id
      LEFT JOIN (SELECT invoice_id, SUM(amount) AS paid_amount FROM payments GROUP BY invoice_id) ip
             ON ip.invoice_id=i.id
      WHERE c.status='non-payment'
      GROUP BY c.id, c.account_no, c.name, c.contact, c.address, p.name, c.status, c.next_due_date
      ORDER BY COALESCE(oldest_due,c.next_due_date), c.name COLLATE NOCASE
      LIMIT 1000`).all();
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET all invoices
router.get('/', (req, res) => {
  try {
    const { status, client_id, month, from, to } = req.query;
    if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))) {
      return res.status(400).json({ error: 'month must be YYYY-MM' });
    }
    if (from && !validLocalDate(from)) return res.status(400).json({ error: 'from must be a valid YYYY-MM-DD date' });
    if (to && !validLocalDate(to)) return res.status(400).json({ error: 'to must be a valid YYYY-MM-DD date' });
    if (from && to && from > to) return res.status(400).json({ error: 'from cannot be after to' });
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 1000, 1), 1000);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    let q = 'SELECT i.*, (SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=i.id) AS paid_amount, c.name as client_name, c.account_no, c.contact, c.email, c.address, c.pppoe_username, c.status AS client_status, c.next_due_date, c.grace_until, c.plan_id, c.auto_due_from_payment, p.name as plan_name, p.speed_down, p.speed_up FROM invoices i JOIN clients c ON i.client_id = c.id LEFT JOIN plans p ON c.plan_id = p.id';
    const params = [], conds = [];
    if (status === 'overdue') { conds.push("i.status!='paid' AND i.due_date<?"); params.push(localDateStr()); }
    else if (status === 'due') {
      // Collection follow-up includes every outstanding invoice for a client
      // already placed on non-payment, plus ordinary invoices due as of today.
      // Exclude void records: they are audit history, not collectible debt.
      conds.push("i.status NOT IN ('paid','void') AND (c.status='non-payment' OR i.due_date<=?)");
      params.push(localDateStr());
    }
    else if (status) { conds.push('i.status=?'); params.push(status); }
    if (client_id) { conds.push('i.client_id=?'); params.push(client_id); }
    if (month) {
      const [year, mon] = String(month).split('-').map(Number);
      const next = mon === 12 ? `${year + 1}-01` : `${year}-${String(mon + 1).padStart(2, '0')}`;
      conds.push('i.issue_date>=? AND i.issue_date<?'); params.push(month + '-01', next + '-01');
    } else {
      if (from) { conds.push('i.issue_date>=?'); params.push(from); }
      if (to) { conds.push('i.issue_date<=?'); params.push(to); }
    }
    if (conds.length) q += ' WHERE ' + conds.join(' AND ');
    const sortMap = { id: 'i.id', client: 'c.name COLLATE NOCASE', amount: 'i.amount', issue_date: 'i.issue_date', due_date: 'i.due_date', status: 'i.status' };
    const sort = sortMap[req.query.sort] || sortMap.issue_date;
    const dir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    q += ` ORDER BY ${sort} ${dir}, i.id ${dir} LIMIT ? OFFSET ?`;
    params.push(limit, offset);
    res.setHeader('X-Page-Limit', String(limit)); res.setHeader('X-Page-Offset', String(offset));
    res.json(db.prepare(q).all(...params));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET billing health — is the auto-invoice loop armed, and what will the next run produce?
router.get('/billing-health', (req, res) => {
  try {
    const today = new Date();
    const todayDay = today.getDate();
    const ym = localDateStr(today).slice(0, 7);
    // Eligible clients — mirrors jobInvoices() exactly (active, monthly plan, not free).
    const eligible = db.prepare(`SELECT cl.id, cl.due_day, cl.next_due_date, COALESCE(cl.monthly_amount, p.price) AS amount
      FROM clients cl JOIN plans p ON cl.plan_id = p.id
      WHERE cl.status='active' AND p.billing_cycle='monthly' AND (cl.is_free IS NULL OR cl.is_free=0)`).all();
    // Next billing day = the nearest upcoming due_day among eligible clients.
    const days = [...new Set(eligible.map(c => c.due_day).filter(d => d >= 1 && d <= 31))].sort((a, b) => a - b);
    let nextDate = null, nextDay = null;
    for (const d of days) {
      let dt = new Date(today.getFullYear(), today.getMonth(), d);
      if (d < todayDay) dt = new Date(today.getFullYear(), today.getMonth() + 1, d);
      if (!nextDate || dt < nextDate) { nextDate = dt; nextDay = d; }
    }
    // Projection for that next run: eligible on nextDay, not already invoiced that month, and
    // not paid ahead — the same two guards jobInvoices() applies, or the forecast would promise
    // revenue the run will (correctly) not bill.
    let projCount = 0, projRevenue = 0, projMonth = ym, nextDateStr = null, projPaidAhead = 0;
    if (nextDate) {
      projMonth = `${nextDate.getFullYear()}-${String(nextDate.getMonth() + 1).padStart(2, '0')}`;
      nextDateStr = `${projMonth}-${String(nextDay).padStart(2, '0')}`;
      const has = db.prepare("SELECT COUNT(*) n FROM invoices WHERE client_id=? AND strftime('%Y-%m',due_date)=?");
      for (const c of eligible.filter(c => c.due_day === nextDay)) {
        if (c.next_due_date && String(c.next_due_date) > nextDateStr) { projPaidAhead++; continue; }
        if (!has.get(c.id, projMonth).n) { projCount++; projRevenue += +c.amount || 0; }
      }
    }
    const thisMonth = db.prepare(`SELECT COUNT(*) total,
      SUM(CASE WHEN status='paid' THEN 1 ELSE 0 END) paid,
      SUM(CASE WHEN status IN ('unpaid','partial') AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005 THEN 1 ELSE 0 END) unpaid
      FROM invoices WHERE strftime('%Y-%m',due_date)=?`).get(ym);
    const ar = db.prepare(`SELECT ROUND(COALESCE(SUM(amount - (SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)),0),2) bal
      FROM invoices WHERE status IN ('unpaid','partial')
        AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005`).get().bal || 0;
    let job = null;
    try { const st = require('../lib/scheduler').getStatus(); const j = st.find(x => x.name === 'Auto Invoice Generation'); if (j) job = { enabled: j.enabled, nextRun: j.nextRun, lastRun: j.lastRun, lastStatus: j.lastStatus, lastMessage: j.lastMessage }; } catch (_) {}
    res.json({
      job,
      eligible_clients: eligible.length,
      due_day_distribution: days.map(d => ({ due_day: d, clients: eligible.filter(c => c.due_day === d).length })),
      next_billing_date: nextDateStr, next_billing_day: nextDay,
      projected_invoices: projCount, projected_revenue: projRevenue,
      projected_paid_ahead: projPaidAhead,   // due that day but already paid in advance → not billed
      this_month: { generated: thisMonth.total || 0, paid: thisMonth.paid || 0, unpaid: thisMonth.unpaid || 0 },
      ar_outstanding: ar,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST create invoice
router.post('/', (req, res) => {
  try {
    const { client_id, amount, due_date, issue_date, notes, force, advances_due_date } = req.body;
    if (!client_id) return res.status(400).json({ error: 'client_id is required' });
    if (amount == null || amount === '' || !Number.isFinite(+amount) || +amount <= 0) return res.status(400).json({ error: 'Amount must be greater than zero' });
    if (!validLocalDate(due_date)) return res.status(400).json({ error: 'Due date must be a valid YYYY-MM-DD date' });
    if (issue_date && !validLocalDate(issue_date)) return res.status(400).json({ error: 'Issue date must be a valid YYYY-MM-DD date' });
    // Guard against accidental double-billing: same client, same amount, same month, still unpaid.
    if (!force) {
      const month = String(due_date || localDateStr()).slice(0, 7);
      const dup = db.prepare("SELECT id FROM invoices WHERE client_id=? AND status IN ('unpaid','partial') AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005 AND strftime('%Y-%m',due_date)=? AND ABS(amount-?)<0.01").get(n(client_id), month, +amount);
      if (dup) return res.status(409).json({ error: 'A similar unpaid invoice (' + (+amount).toFixed(2) + ') already exists for this client this month.', duplicate_id: dup.id });
    }
    const result = db.prepare(
      'INSERT INTO invoices (client_id, amount, due_date, issue_date, notes, advances_due_date) VALUES (?,?,?,?,?,?)'
    ).run(
      n(client_id),
      n(amount),
      n(due_date),
      n(issue_date) || localDateStr(),
      n(notes),
      advances_due_date === false || advances_due_date === 0 || advances_due_date === '0' ? 0 : 1
    );
    res.json({ id: result.lastInsertRowid });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST generate monthly invoices
router.post('/generate-monthly', (req, res) => {
  try {
    const dueDate = req.body.due_date || localDateStr();
    if (!validLocalDate(dueDate)) return res.status(400).json({ error: 'Due date must be a valid YYYY-MM-DD date' });
    const month = dueDate.slice(0, 7);   // YYYY-MM for dedup
    const clients = db.prepare(`
      SELECT c.id, c.next_due_date, c.balance, COALESCE(c.monthly_amount, p.price) AS price FROM clients c
      JOIN plans p ON c.plan_id = p.id
      WHERE c.status = 'active' AND p.billing_cycle = 'monthly'
        AND (c.is_free IS NULL OR c.is_free=0)
    `).all();
    const insert  = db.prepare('INSERT INTO invoices (client_id, amount, due_date, issue_date, notes) VALUES (?,?,?,?,?)');
    const existsQ = db.prepare("SELECT COUNT(*) AS n FROM invoices WHERE client_id=? AND strftime('%Y-%m',due_date)=?");
    const run = db.transaction((list) => {
      let created = 0, skipped = 0, ahead = 0, creditUsed = 0;
      for (const c of list) {
        if (existsQ.get(c.id, month).n) { skipped++; continue; }   // already billed this month
        if (c.next_due_date && String(c.next_due_date) > dueDate) { ahead++; continue; }
        let bill = Number(c.price) || 0;
        const credit = Math.max(0, Number(c.balance) || 0);
        const applied = Math.min(credit, bill);
        bill = +(bill - applied).toFixed(2);
        if (applied > 0) db.prepare('UPDATE clients SET balance = ROUND(COALESCE(balance,0) - ?, 2) WHERE id=?').run(applied, c.id);
        insert.run(c.id, bill, dueDate, localDateStr(),
          'Monthly subscription' + (applied ? ` (₱${applied.toFixed(2)} account credit applied)` : ''));
        creditUsed += applied;
        created++;
      }
      return { created, skipped, ahead, credit_used: creditUsed };
    });
    const r = run(clients);
    res.json({ message: `Generated ${r.created} invoice(s)`
      + (r.skipped ? `, skipped ${r.skipped} already billed this month` : '')
      + (r.ahead ? `, ${r.ahead} paid ahead` : '')
      + (r.credit_used ? `, ₱${r.credit_used.toFixed(2)} credit applied` : ''), ...r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT mark paid — shared logic in lib/payments.js (also used by gateway webhook)
router.put('/:id/pay', (req, res) => {
  try {
    const { amount, method, reference, date, notes } = req.body;
    markInvoicePaid(req.params.id, { amount, method, reference, date, notes });
    res.json({ message: 'Marked as paid' });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// PUT update invoice
router.put('/:id', (req, res) => {
  try {
    const invoice = db.prepare('SELECT * FROM invoices WHERE id=?').get(req.params.id);
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    if (Object.prototype.hasOwnProperty.call(req.body, 'status'))
      return res.status(409).json({ error: 'Invoice status cannot be edited directly. Record a payment or use an approved reversal.' });
    const hasPayments = db.prepare('SELECT COUNT(*) n FROM payments WHERE invoice_id=?').get(invoice.id).n > 0;
    if (hasPayments && (req.body.amount != null || req.body.due_date != null || req.body.advances_due_date != null))
      return res.status(409).json({ error: 'A financial invoice with payments cannot be changed. Reverse the payment first.' });
    const amount = req.body.amount == null ? invoice.amount : +req.body.amount;
    const dueDate = req.body.due_date == null ? invoice.due_date : req.body.due_date;
    if (!Number.isFinite(+amount) || +amount <= 0) return res.status(400).json({ error: 'Amount must be greater than zero' });
    if (!validLocalDate(dueDate)) return res.status(400).json({ error: 'Due date must be a valid YYYY-MM-DD date' });
    const advances = req.body.advances_due_date == null ? invoice.advances_due_date : (req.body.advances_due_date ? 1 : 0);
    db.prepare('UPDATE invoices SET amount=?, due_date=?, notes=?, advances_due_date=? WHERE id=?').run(
      amount, dueDate, req.body.notes == null ? invoice.notes : n(req.body.notes), advances, invoice.id
    );
    res.json({ message: 'Updated' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE invoice
router.delete('/:id', (req, res) => {
  try {
    const id = req.params.id;
    const invoice = db.prepare('SELECT * FROM invoices WHERE id=?').get(id);
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    const paymentCount = db.prepare('SELECT COUNT(*) n FROM payments WHERE invoice_id=?').get(id).n;
    if (paymentCount || invoice.payment_batch_id || invoice.status !== 'unpaid')
      return res.status(409).json({ error: 'Paid, partial, void, or advance invoices are financial records and cannot be deleted.' });
    db.transaction(() => {
      for (const t of ['gateway_transactions', 'payment_proofs']) {
        try { db.prepare(`DELETE FROM ${t} WHERE invoice_id=?`).run(id); } catch (_) {}
      }
      db.prepare('DELETE FROM invoices WHERE id=?').run(id);
    })();
    res.json({ message: 'Deleted' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET payment history — all payments, optionally filtered by client
router.get('/payments/history', (req, res) => {
  try {
    const { client_id, from, to } = req.query;
    if (from && !validLocalDate(from)) return res.status(400).json({ error: 'from must be a valid YYYY-MM-DD date' });
    if (to && !validLocalDate(to)) return res.status(400).json({ error: 'to must be a valid YYYY-MM-DD date' });
    if (from && to && from > to) return res.status(400).json({ error: 'from cannot be after to' });
    const clientId = client_id == null || client_id === '' ? null : Number(client_id);
    if (clientId != null && (!Number.isInteger(clientId) || clientId < 1)) return res.status(400).json({ error: 'client_id must be a positive integer' });
    if (clientId != null && !db.prepare('SELECT 1 FROM clients WHERE id=?').get(clientId)) return res.status(404).json({ error: 'Client not found' });
    let q = `SELECT p.*, c.name as client_name, c.account_no,
                    i.amount as invoice_amount, i.issue_date, i.due_date, i.status AS invoice_status,
                    b.kind AS receipt_kind, b.status AS receipt_status
             FROM payments p
             JOIN clients c ON p.client_id = c.id
             LEFT JOIN invoices i ON p.invoice_id = i.id
             LEFT JOIN payment_batches b ON b.id=p.batch_id
             WHERE 1=1`;
    const params = [];
    if (clientId != null) { q += ' AND p.client_id=?'; params.push(clientId); }
    if (from)      { q += ' AND p.date>=?';     params.push(from); }
    if (to)        { q += ' AND p.date<=?';     params.push(to); }
    q += ' ORDER BY p.date DESC, p.id DESC';
    res.json(db.prepare(q).all(...params));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET statement of account for a client
router.get('/soa/:clientId', (req, res) => {
  try {
    const clientId = req.params.clientId;
    const client = db.prepare(`
      SELECT c.*, p.name as plan_name, p.speed_down, p.speed_up, p.price as plan_price, p.billing_cycle
      FROM clients c LEFT JOIN plans p ON c.plan_id = p.id
      WHERE c.id=?`).get(clientId);
    if (!client) return res.status(404).json({ error: 'Client not found' });

    const invoices = db.prepare(`
      SELECT i.* FROM invoices i WHERE i.client_id=? ORDER BY i.issue_date ASC`).all(clientId);

    const payments = db.prepare(`
      SELECT p.* FROM payments p WHERE p.client_id=? ORDER BY p.date ASC`).all(clientId);

    const totalBilled  = invoices.filter(i => i.status !== 'void').reduce((s, i) => s + (i.amount || 0), 0);
    const totalPaid    = payments.reduce((s, p) => s + (p.amount || 0), 0);
    const balance      = totalBilled - totalPaid;
    const unpaidCount  = invoices.filter(i => i.status === 'unpaid' || i.status === 'partial').length;

    res.json({ client, invoices, payments, totalBilled, totalPaid, balance, unpaidCount });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET single invoice with full client + plan details
router.get('/:id', (req, res) => {
  try {
    const inv = db.prepare(`
      SELECT i.*,
             c.name    AS client_name,
             c.contact AS client_contact,
             c.email   AS client_email,
             c.address AS client_address,
             c.contact AS client_phone,
             p.name    AS plan_name,
             p.speed_down, p.speed_up,
             p.price   AS plan_price
      FROM invoices i
      JOIN clients c ON i.client_id = c.id
      LEFT JOIN plans p ON c.plan_id = p.id
      WHERE i.id = ?
    `).get(req.params.id);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    // Payments backing this invoice — the Temporary Receipt needs the amount actually
    // received, the method(s), and the pay date, none of which live on the invoice row.
    inv.payments = db.prepare('SELECT amount, method, reference, date, notes FROM payments WHERE invoice_id=? ORDER BY date ASC, id ASC').all(inv.id);
    inv.paid_amount = +inv.payments.reduce((s, p) => s + (+p.amount || 0), 0).toFixed(2);
    res.json(inv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
