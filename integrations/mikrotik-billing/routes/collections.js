'use strict';
// Collections chase board — rank overdue subscribers and send escalation reminders.
const express = require('express');
const router = express.Router();
const db = require('../db/database');
const sms = require('../lib/sms');
const {
  previewAdvancePayment, recordAdvancePayment, listAdvancePayments,
  previewCustomAdvancePayment, recordCustomAdvancePayment,
  getAdvancePayment, voidAdvancePayment,
} = require('../lib/payments');

function setting(k) { try { return (db.prepare('SELECT value FROM settings WHERE key=?').get(k) || {}).value; } catch (_) { return null; } }
function appSetting(k) { try { return require('../lib/settings').get(k); } catch (_) { return ''; } }

// Escalation tier from how many days a client is overdue.
function tier(days) {
  if (days >= 30) return { level: 'final', label: 'Final notice', color: 'danger' };
  if (days >= 15) return { level: 'urgent', label: 'Urgent', color: 'danger' };
  if (days >= 7) return { level: 'firm', label: 'Firm', color: 'warning' };
  return { level: 'gentle', label: 'Gentle', color: 'info' };
}
function payUrl() {
  const u = (appSetting('APP_URL') || '').replace(/\/+$/, '');
  return u ? u + '/pay' : 'our payment page';
}
function reminderText(level, { name, amount, days, company, pay }) {
  const amt = '₱' + Number(amount || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 });
  const first = String(name || 'there').split(' ')[0];
  switch (level) {
    case 'final': return `Hi ${first}, FINAL NOTICE: your balance of ${amt} is ${days} days overdue. Service may be disconnected soon. Please settle now at ${pay}. ${company}`;
    case 'urgent': return `Hi ${first}, your balance of ${amt} is ${days} days overdue. Kindly settle immediately to keep your internet active. Pay at ${pay}. ${company}`;
    case 'firm': return `Hi ${first}, your account has an overdue balance of ${amt} (${days} days). Please settle to avoid interruption. Pay at ${pay}. ${company}`;
    default: return `Hi ${first}, a friendly reminder: your bill of ${amt} is now due. You may pay online at ${pay}. Salamat po! ${company}`;
  }
}

// GET /api/collections — overdue subscribers ranked, with escalation + last reminder.
router.get('/', (req, res) => {
  try {
    // Fetch overdue open invoices, then aggregate per client in JS (robust across SQLite quirks).
    const inv = db.prepare(`
      SELECT i.id, i.client_id, i.amount, i.due_date,
             COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0) AS paid,
             c.name, c.contact, c.status
      FROM invoices i JOIN clients c ON c.id=i.client_id
       WHERE i.status IN ('unpaid','partial') AND i.due_date < date('now','localtime')
         AND i.amount-COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0)>0.005`).all();
    const byClient = {};
    for (const r of inv) {
      const bal = (r.amount || 0) - (r.paid || 0);
      if (bal <= 0) continue;
      const k = r.client_id;
      if (!byClient[k]) byClient[k] = { id: r.client_id, name: r.name, contact: r.contact, status: r.status, invoices: 0, balance: 0, oldest_due: r.due_date };
      const g = byClient[k];
      g.invoices += 1; g.balance += bal;
      if (r.due_date < g.oldest_due) g.oldest_due = r.due_date;
    }
    const rows = Object.values(byClient).sort((a, b) => b.balance - a.balance);
    const out = rows.map(r => {
      const days = Math.max(0, Math.floor((Date.now() - new Date(r.oldest_due + 'T00:00:00').getTime()) / 86400000));
      const t = tier(days);
      let last = null;
      try { last = db.prepare("SELECT created_at, status FROM sms_log WHERE client_id=? AND type IN ('reminder','collections') ORDER BY id DESC LIMIT 1").get(r.id); } catch (_) {}
      return { ...r, balance: +Number(r.balance).toFixed(2), days_overdue: days, tier: t.level, tier_label: t.label, tier_color: t.color,
        has_contact: !!(r.contact && String(r.contact).replace(/\D/g, '').length >= 7),
        last_reminder: last ? last.created_at : null };
    });
    const summary = {
      count: out.length,
      total: +out.reduce((s, r) => s + r.balance, 0).toFixed(2),
      final: out.filter(r => r.tier === 'final').length,
      urgent: out.filter(r => r.tier === 'urgent').length,
      advance_this_month: +(db.prepare("SELECT COALESCE(SUM(total_amount),0) s FROM payment_batches WHERE status='posted' AND COALESCE(kind,'advance')!='balance_payment' AND strftime('%Y-%m',payment_date)=strftime('%Y-%m','now','localtime')").get().s || 0).toFixed(2),
      paid_ahead: db.prepare("SELECT COUNT(DISTINCT client_id) c FROM payment_batches WHERE status='posted' AND COALESCE(kind,'advance')!='balance_payment'").get().c,
    };
    res.json({ items: out, summary });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Search valid monthly subscribers for the cashier's advance-payment picker.
router.get('/advance/clients', (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const like = '%' + q + '%';
    const rows = db.prepare(`SELECT c.id,c.name,c.account_no,c.contact,c.status,c.next_due_date,c.due_day,
        COALESCE(c.monthly_amount,p.price) AS monthly_rate,p.name AS plan_name,
        ROUND(COALESCE((SELECT SUM(i.amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0))
          FROM invoices i WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
            AND i.amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005),0),2) AS open_balance
      FROM clients c JOIN plans p ON p.id=c.plan_id
      WHERE p.billing_cycle='monthly' AND (c.is_free IS NULL OR c.is_free=0) AND c.status!='inactive'
        AND (?='' OR c.name LIKE ? OR COALESCE(c.account_no,'') LIKE ? OR COALESCE(c.contact,'') LIKE ?)
      ORDER BY CASE WHEN ?='' THEN c.name ELSE CASE WHEN c.account_no=? THEN 0 WHEN c.name LIKE ? THEN 1 ELSE 2 END END,c.name
      LIMIT 50`).all(q, like, like, like, q, q, q + '%');
    res.json({ items: rows });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/advance/preview', (req, res) => {
  try { res.json(previewAdvancePayment(req.query.client_id, req.query.months)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message, current_total: e.current_total }); }
});

router.get('/advance/custom-preview', (req, res) => {
  try { res.json(previewCustomAdvancePayment(req.query.client_id, req.query.amount)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message, current_total: e.current_total }); }
});

router.get('/advance/history', (req, res) => {
  try { res.json({ items: listAdvancePayments(req.query.limit) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/advance/:id', (req, res) => {
  try { res.json(getAdvancePayment(req.params.id)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/advance', (req, res) => {
  try {
    const out = recordAdvancePayment({ ...(req.body || {}), actor: req.user && req.user.username });
    res.status(out.duplicate ? 200 : 201).json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message, current_total: e.current_total }); }
});

router.post('/advance/custom', (req, res) => {
  try {
    const out = recordCustomAdvancePayment({ ...(req.body || {}), actor: req.user && req.user.username });
    res.status(out.duplicate ? 200 : 201).json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message, current_total: e.current_total }); }
});

router.post('/advance/:id/void', (req, res) => {
  try {
    const out = voidAdvancePayment(req.params.id, {
      reason: req.body && req.body.reason,
      date: req.body && req.body.date,
      actor: req.user && req.user.username,
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// POST /api/collections/remind/:clientId  { message? }  — send a reminder SMS.
router.post('/remind/:clientId', async (req, res) => {
  try {
    if (!sms.provider || !sms.provider()) return res.status(400).json({ error: 'SMS gateway not configured (SMS → Send → SMS Gateway).' });
    const c = db.prepare('SELECT id, name, contact FROM clients WHERE id=?').get(req.params.clientId);
    if (!c) return res.status(404).json({ error: 'Client not found' });
    if (!(c.contact && String(c.contact).replace(/\D/g, '').length >= 7)) return res.status(400).json({ error: 'No valid mobile number on file for this client.' });
    const ovd = db.prepare(`SELECT i.amount, i.due_date,
        COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0) AS paid
      FROM invoices i WHERE i.client_id=? AND i.status IN ('unpaid','partial') AND i.due_date < date('now','localtime')
        AND i.amount-COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0)>0.005`).all(c.id);
    let balance = 0, oldest = null;
    for (const r of ovd) { const b = (r.amount || 0) - (r.paid || 0); if (b > 0) { balance += b; if (!oldest || r.due_date < oldest) oldest = r.due_date; } }
    balance = +balance.toFixed(2);
    const agg = { oldest_due: oldest };
    if (!(balance > 0)) return res.status(400).json({ error: 'This client has no overdue balance.' });
    const days = agg.oldest_due ? Math.max(0, Math.floor((Date.now() - new Date(agg.oldest_due + 'T00:00:00').getTime()) / 86400000)) : 0;
    const level = tier(days).level;
    const company = setting('cp_name') || 'Your ISP';
    const message = (req.body && req.body.message && String(req.body.message).trim())
      || reminderText(level, { name: c.name, amount: balance, days, company, pay: payUrl() });
    const out = await sms.sendSMS({ number: c.contact, message, client_id: c.id, type: 'reminder' });
    if (!out.ok) return res.status(502).json({ error: out.error || 'SMS failed to send' });
    res.json({ ok: true, level, sent_to: c.contact });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
