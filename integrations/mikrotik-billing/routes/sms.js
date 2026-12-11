'use strict';
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const sms     = require('../lib/sms');
const crypto  = require('crypto');

// GET /api/sms/status
router.get('/status', (req, res) => {
  let budget = null; try { budget = sms.budgetStatus(); } catch (_) {}
  res.json({ enabled: !!sms.provider(), provider: sms.provider(), budget });
});
// GET /api/sms/carrier-config — SIM routing per carrier + optional filter + 30-day split.
router.get('/carrier-config', (req, res) => {
  try {
    const g = k => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : ''; };
    let split = [];
    try { split = db.prepare("SELECT COALESCE(carrier,'unknown') carrier, COUNT(*) c FROM sms_outbox WHERE created_at>=datetime('now','localtime','-30 day') GROUP BY carrier ORDER BY c DESC").all(); } catch (_) {}
    res.json({
      sim_globe: parseInt(g('sms_sim_globe'), 10) || 0,
      sim_smart: parseInt(g('sms_sim_smart'), 10) || 0,
      sim_dito:  parseInt(g('sms_sim_dito'), 10) || 0,
      filter:    g('sms_carrier_filter') || '',
      split,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/carrier-config', (req, res) => {
  try {
    const b = req.body || {};
    const set = (k, v) => db.prepare("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, String(v == null ? '' : v));
    if ('sim_globe' in b) set('sms_sim_globe', parseInt(b.sim_globe, 10) || 0);
    if ('sim_smart' in b) set('sms_sim_smart', parseInt(b.sim_smart, 10) || 0);
    if ('sim_dito'  in b) set('sms_sim_dito',  parseInt(b.sim_dito, 10) || 0);
    if ('filter'    in b) set('sms_carrier_filter', String(b.filter || '').trim().toLowerCase());
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// GET /api/sms/carrier/:number — which carrier a number resolves to (UI helper).
router.get('/carrier/:number', (req, res) => { res.json({ carrier: sms.detectCarrier(req.params.number) }); });

// POST /api/sms/budget — set the monthly SMS cap (0 = no cap).
router.post('/budget', (req, res) => {
  try {
    const cap = Math.max(0, parseInt((req.body || {}).cap, 10) || 0);
    db.prepare("INSERT INTO settings (key,value) VALUES ('sms_monthly_cap',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(cap));
    res.json({ ok: true, budget: sms.budgetStatus() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Self-hosted sms-gate.app webhook (PUBLIC — verified by HMAC-SHA256) ─────────
// The gateway signs each webhook:
//   X-Signature = hex HMAC-SHA256(rawBody + X-Timestamp)  using the signing key
// set in the app (Settings -> Webhooks -> Signing Key), stored here as
// sms_gw_webhook_secret. Verification is mandatory because this route is public.
function verifyGwSignature(req) {
  const secret = sms.smsCfg('sms_gw_webhook_secret', 'SMS_GW_WEBHOOK_SECRET', '');
  if (!secret) return { ok: false, status: 503, reason: 'not-configured' };
  const sig = String(req.headers['x-signature'] || '').trim().toLowerCase();
  const ts  = String(req.headers['x-timestamp'] || '');
  if (!/^[a-f0-9]{64}$/.test(sig) || !/^\d+$/.test(ts))
    return { ok: false, status: 401, reason: 'invalid-signature-headers' };
  const tsn = Number(ts);
  if (!Number.isSafeInteger(tsn) || Math.abs(Math.floor(Date.now() / 1000) - tsn) > 600)
    return { ok: false, status: 401, reason: 'stale-timestamp' };
  const raw = (req.rawBody != null) ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
  const expected = crypto.createHmac('sha256', secret).update(raw + ts).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig, 'hex')))
    return { ok: false, status: 401, reason: 'signature-mismatch' };
  return { ok: true };
}
function clientIdByContact(contact) {
  try {
    const digits = String(contact || '').replace(/\D/g, '').slice(-10);
    if (digits.length < 7) return null;
    const c = db.prepare("SELECT id FROM clients WHERE contact IS NOT NULL AND contact != ''").all()
      .find(x => String(x.contact).replace(/\D/g, '').slice(-10) === digits);
    return c ? c.id : null;
  } catch (_) { return null; }
}
// Old httpSMS webhook — quiet 200 stub so any lingering httpsms.com retries stop.
router.post('/webhook', (_req, res) => { res.json({ ok: true, note: 'httpSMS decommissioned' }); });

// POST /api/sms/gw-webhook — events pushed by the self-hosted sms-gate.app gateway.
// Public (no session); authenticated by HMAC signature (verifyGwSignature).
// Handles: sms:received (import + auto-reply), sms:delivered / sms:failed (status).
router.post('/gw-webhook', (req, res) => {
  try {
    const v = verifyGwSignature(req);
    if (!v.ok) return res.status(v.status || 401).json({
      error: v.status === 503 ? 'Webhook verification is not configured' : 'Invalid signature',
    });
    const body = req.body || {};
    const event = body.event || '';
    const p = body.payload || {};

    if (event === 'sms:received') {
      const number  = String(p.sender || '');
      const content = String(p.message || '');
      const ext     = String(p.messageId || body.id || '');
      if (!ext || !db.prepare('SELECT 1 FROM sms_log WHERE ext_id=?').get(ext)) {
        try {
          db.prepare("INSERT INTO sms_log (client_id,number,message,type,provider,status,ext_id,created_at) VALUES (?,?,?,?, 'local','received', ?, datetime('now','localtime'))")
            .run(clientIdByContact(number), number, content, 'incoming', ext || null);
        } catch (_) {}
        Promise.resolve(autoReplyToIncoming(number, content)).catch(() => {});
      }
    } else if (event === 'sms:delivered' || event === 'sms:failed') {
      const ext = String(p.messageId || '');
      const status = event === 'sms:delivered' ? 'delivered' : 'failed';
      const err = event === 'sms:failed' ? (p.reason || null) : null;
      if (ext) { try { db.prepare('UPDATE sms_log SET status=?, error=COALESCE(?,error) WHERE ext_id=?').run(status, err, ext); } catch (_) {} }
    }
    require('../lib/ops-health').recordSuccess('sms_webhook', event || 'accepted');
    res.json({ ok: true });
  } catch (e) {
    try { require('../lib/ops-health').recordError('sms_webhook', e); } catch (_) {}
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Auto-reply to incoming customer texts (runs in the background) ─────────────
async function autoReplyToIncoming(contact, content) {
  try {
    if (String(process.env.SMS_AUTOREPLY || 'on').toLowerCase() === 'off') return;
    const num = String(contact || '');
    if (!num) return;
    // Dedup: at most one auto-reply per number per 2 minutes (avoid loops/spam).
    const recent = db.prepare("SELECT 1 FROM sms_log WHERE number=? AND type='autoreply' AND created_at >= datetime('now','localtime','-2 minutes') LIMIT 1").get(num);
    if (recent) return;
    const company = ((db.prepare("SELECT value FROM settings WHERE key='cp_name'").get() || {}).value) || 'Your ISP';
    const clientId = clientIdByContact(contact);
    const text = String(content || '').toLowerCase();
    // Spoken form of the pay page, derived from APP_URL — never hardcode the domain.
    // Empty when APP_URL isn't set, so the sentence has to degrade gracefully.
    const payUrl  = sms.smsUrl('/pay');
    const payHere = payUrl ? ` Pay at ${payUrl}.` : '';
    let reply = null;

    // STOP / UNSUBSCRIBE. Honoured immediately, before anything else can reply to them.
    //
    // It does NOT mute billing_overdue or portal_creds. A disconnection warning is part of
    // the service agreement; someone who mutes it by texting STOP and then loses their line
    // has not been served. Those two stay on, and the confirmation says so plainly rather
    // than letting the customer believe they have silenced everything.
    if (clientId && /^\s*(stop|unsub|unsubscribe|opt\s*out)\s*$/i.test(String(content || ''))) {
      try {
        for (const c of sms.NOTIFY_CATEGORIES) if (!sms.TRANSACTIONAL.has(c)) sms.setPreference('client', clientId, c, false);
        sms.setPreference('client', clientId, '*', false);
      } catch (_) {}
      await sms.sendSMS({ number: num, client_id: clientId, type: 'autoreply',
        message: `You will no longer receive updates from ${company}. Important billing notices will still be sent. Reply START to resume.` });
      return;
    }
    if (clientId && /^\s*(start|resume|subscribe)\s*$/i.test(String(content || ''))) {
      try {
        for (const c of sms.NOTIFY_CATEGORIES) sms.setPreference('client', clientId, c, true);
        sms.setPreference('client', clientId, '*', true);
      } catch (_) {}
      await sms.sendSMS({ number: num, client_id: clientId, type: 'autoreply',
        message: `You will receive updates from ${company} again. Salamat po!` });
      return;
    }

    // A message whose meaningful content is a digit 1-5 is an answer to a rating request.
    // Checked first: "5" must not fall through to the balance/pay keyword rules below.
    // Broadened to accept "5", "5!", "5.", "5 stars", "rate 5", "5/5" — and we attempt
    // capture even when clientId didn't resolve (recordRatingFromSms falls back on the number).
    const ratingMatch = String(content || '').trim().match(/^\s*(?:rate\s*)?([1-5])\s*(?:stars?|star|\/\s*5|!+|\.)?\s*$/i);
    if (ratingMatch) {
      let rated = null;
      try { rated = require('./tickets').recordRatingFromSms(clientId, ratingMatch[1], num); } catch (_) {}
      if (rated) {
        const n5 = +ratingMatch[1];
        reply = n5 >= 4
          ? `Salamat po for the ${n5}-star rating! We are glad we could help. ${company}`
          : `Salamat po for the honest feedback (${n5}/5). We will review this job and do better. ${company}`;
        await sms.sendSMS({ number: num, message: reply, client_id: clientId, type: 'autoreply' });
        return;
      }
      // No ticket awaiting a rating — fall through and treat it as an ordinary message.
    }
    if (clientId) {
      const c = db.prepare('SELECT * FROM clients WHERE id=?').get(clientId);
      const dues = db.prepare("SELECT COALESCE(SUM(amount - (SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)),0) AS bal, MIN(due_date) AS due FROM invoices WHERE client_id=? AND status IN ('unpaid','partial') AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005").get(clientId);
      const bal = Math.max(0, dues.bal || 0); const due = dues.due;
      if (/balance|bill|utang|magkano|owe|due|singil/.test(text)) {
        reply = bal > 0 ? `Hi ${c.name}, your balance is P${bal.toFixed(2)}${due ? ', due ' + due : ''}.${payHere} ${company}` : `Hi ${c.name}, you have no outstanding balance. Salamat po. ${company}`;
      } else if (/paid|bayad na|nakabayad|payment sent/.test(text)) {
        reply = `Hi ${c.name}, thank you. We will confirm your payment shortly. ${company}`;
      } else if (/\bpay\b|bayad|gcash|maya|magbayad/.test(text)) {
        reply = payUrl
          ? `Hi ${c.name}, pay online at ${payUrl} or via GCash. Your balance is P${bal.toFixed(2)}. ${company}`
          : `Hi ${c.name}, you may pay via GCash. Your balance is P${bal.toFixed(2)}. ${company}`;
      } else if (/plan|speed|bilis|mbps/.test(text)) {
        const plan = c.plan_id ? ((db.prepare('SELECT name FROM plans WHERE id=?').get(c.plan_id) || {}).name) : null;
        reply = `Hi ${c.name}, your plan is ${plan || 'your subscribed plan'}. ${company}`;
      }
    }
    if (!reply) reply = `Thank you for your message. For assistance please reply here or contact ${company}.` + (payUrl ? ` You may pay at ${payUrl}.` : '');
    await sms.sendSMS({ number: num, message: reply, client_id: clientId, type: 'autoreply' });
  } catch (e) { console.error('[SMS auto-reply]', e.message); }
}

// GET /api/sms/templates — current templates (defaults + overrides)
router.get('/templates', (req, res) => {
  const out = {};
  for (const key of Object.keys(sms.DEFAULT_TEMPLATES)) out[key] = sms.getTemplate(key);
  res.json(out);
});

// GET /api/sms/templates/preview — exactly what the customer's phone receives.
// Renders every template with sample values, runs the GSM-7/link sanitizer, and
// reports segment count. Sends nothing. The point is to catch a mangled URL or a
// 3-segment message BEFORE it goes to 107 customers.
router.get('/templates/preview', (req, res) => {
  try {
    const sample = {
      name: 'Juan', company: sms.smsCfg('cp_name', null, 'Your ISP'),
      amount: 'P499.00', due_date: '2026-07-15', grace_days: 8,
      grace_end: '2026-07-23', days_left: 8, account_no: 'KL-0042',
    };
    // GSM-7: 160 chars in a single SMS, 153 each once it's concatenated.
    const segments = s => (s.length === 0 ? 0 : s.length <= 160 ? 1 : Math.ceil(s.length / 153));
    const out = {};
    for (const key of Object.keys(sms.DEFAULT_TEMPLATES)) {
      const rendered = sms.renderTemplate(key, sample);
      const asSent   = sms.sanitizeForSms(rendered);
      out[key] = {
        template: sms.getTemplate(key),
        rendered,
        as_sent: asSent,
        chars: asSent.length,
        segments: segments(asSent),
        non_gsm7: rendered !== asSent,
      };
    }
    res.json({ site: sms.siteHost() || null, portal_url: sms.smsUrl('/customer'), pay_url: sms.smsUrl('/pay'), sample, templates: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Read-only recipient preview. Uses the exact same rolling-date, remaining-balance and
// grace calculations as the scheduled/manual sender, without queueing any SMS.
router.get('/reminders/preview', (req, res) => {
  try {
    const daysBefore = Math.max(0, Math.min(parseInt(req.query.days_before, 10) || 3, 31));
    const rows = sms.billingReminderAccounts(daysBefore);
    res.json({
      days_before: daysBefore,
      due_soon: rows.filter(x => Number(x.days_over || 0) <= 0).length,
      overdue: rows.filter(x => Number(x.days_over || 0) > 0).length,
      rows,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/sms/templates — override templates (stored in settings)
router.put('/templates', (req, res) => {
  try {
    const upsert = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    for (const [key, value] of Object.entries(req.body || {})) {
      if (!(key in sms.DEFAULT_TEMPLATES)) continue;
      upsert.run('sms_tpl_' + key, String(value || ''));
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/sms/send — manual send { number | client_id, message }
router.post('/send', async (req, res) => {
  try {
    let { number, client_id, message } = req.body || {};
    if (!message) return res.status(400).json({ error: 'message required' });
    if (!number && client_id) {
      const c = db.prepare('SELECT contact FROM clients WHERE id=?').get(client_id);
      number = c && c.contact;
    }
    if (!number) return res.status(400).json({ error: 'number or client_id with a contact required' });
    const out = await sms.sendSMS({ number, message, client_id: client_id || null, type: 'manual', raw: (req.body && req.body.raw) ? 1 : 0 });
    if (!out.ok) return res.status(502).json({ error: out.error });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/sms/send-overdue — run the reminder job now
router.post('/send-overdue', async (req, res) => {
  try {
    const result = await sms.jobSmsReminders(Number(req.body && req.body.days_before) || 3);
    res.json({ ok: true, result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── SMS Inbox: two-way conversations grouped by phone number ──────────────────
try { db.exec('ALTER TABLE sms_log ADD COLUMN read_by_staff INTEGER DEFAULT 0'); } catch (_) {}
try { db.exec('ALTER TABLE sms_log ADD COLUMN ext_id TEXT'); } catch (_) {}  // httpSMS message id (inbound-sync dedup)
const _norm = n => String(n || '').replace(/\D/g, '').slice(-10);

// GET /api/sms/queue — outbound queue status (queued / failed / rate + monthly usage).
router.get('/queue', (req, res) => { try { res.json(sms.queueStats()); } catch (e) { res.status(500).json({ error: e.message }); } });

/**
 * The outbox rows themselves. queueStats() reported "failed: 21" and there was no way to
 * see WHICH 21, or why. A counter you cannot drill into is a counter nobody acts on: those
 * messages had been sitting there unread, and some of them were customers.
 */
router.get('/outbox', (req, res) => {
  try {
    const status = req.query.status;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 1000);
    // SELECT *, deliberately. Twice today a column was added to sms_outbox and forgotten
    // here — idempotency_key, then employee_id — and each time a caller silently read
    // undefined. There is nothing sensitive in this table that the admin cannot already
    // see in the SMS inbox, and an explicit list only serves to go stale.
    let q = 'SELECT * FROM sms_outbox';
    const p = [];
    if (status) { q += ' WHERE status=?'; p.push(status); }
    q += ' ORDER BY id DESC LIMIT ?'; p.push(limit);
    res.json(db.prepare(q).all(...p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/sms/categories — the notification catalog, and which ignore opt-out.
router.get('/categories', (req, res) => {
  res.json({ categories: sms.NOTIFY_CATEGORIES, transactional: [...sms.TRANSACTIONAL],
    note: 'Transactional categories ignore STOP: a disconnection warning is part of the service agreement, not a newsletter.' });
});

// GET /api/sms/preferences/:type/:id  (type = client | employee)
router.get('/preferences/:type(client|employee)/:id(\\d+)', (req, res) => {
  try { res.json({ subject_type: req.params.type, subject_id: +req.params.id, preferences: sms.getPreferences(req.params.type, +req.params.id) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/sms/preferences/:type/:id   { category: enabled, ... }  or  { '*': false }
router.put('/preferences/:type(client|employee)/:id(\\d+)', (req, res) => {
  try {
    const b = req.body || {};
    const changed = [];
    for (const [cat, on] of Object.entries(b)) {
      if (cat !== '*' && !sms.NOTIFY_CATEGORIES.includes(cat)) continue;   // unknown category ignored
      sms.setPreference(req.params.type, +req.params.id, cat, !!on);
      changed.push(cat + '=' + (on ? 'on' : 'off'));
    }
    if (!changed.length) return res.status(400).json({ error: 'No known categories in the request. See GET /api/sms/categories.' });
    res.json({ ok: true, changed, preferences: sms.getPreferences(req.params.type, +req.params.id) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/sms/opt-outs — everyone who has muted something, and what.
router.get('/opt-outs', (req, res) => {
  try {
    res.json(db.prepare(`SELECT p.subject_type, p.subject_id, p.category, p.updated_at,
        COALESCE(c.name, e.name) AS name
      FROM notification_preferences p
      LEFT JOIN clients   c ON p.subject_type='client'   AND c.id=p.subject_id
      LEFT JOIN employees e ON p.subject_type='employee' AND e.id=p.subject_id
      WHERE p.enabled=0 ORDER BY p.updated_at DESC`).all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Contacts that can never receive an SMS. Six customer messages failed against numbers
 * like '12345678901' — placeholders that normalizeNumber left untouched and the old
 * length check waved through. Retrying those forever was never going to work; the number
 * has to be fixed. This lists exactly whose.
 */
router.get('/invalid-contacts', (req, res) => {
  try {
    const bad = v => !sms.isValidPhMobile(sms.normalizeNumber(v));
    const clients = db.prepare("SELECT id, name, account_no, contact FROM clients WHERE COALESCE(contact,'')<>''").all()
      .filter(c => bad(c.contact))
      .map(c => ({ kind: 'client', id: c.id, name: c.name, account_no: c.account_no, contact: c.contact, normalized: sms.normalizeNumber(c.contact) }));
    const noContact = db.prepare("SELECT id, name, account_no FROM clients WHERE COALESCE(contact,'')=''").all()
      .map(c => ({ kind: 'client', id: c.id, name: c.name, account_no: c.account_no, contact: null, reason: 'no number on file' }));
    let employees = [];
    try {
      employees = db.prepare("SELECT id, name, contact FROM employees WHERE COALESCE(status,'active')='active' AND COALESCE(contact,'')<>''").all()
        .filter(e => bad(e.contact))
        .map(e => ({ kind: 'employee', id: e.id, name: e.name, contact: e.contact, normalized: sms.normalizeNumber(e.contact) }));
    } catch (_) {}
    res.json({
      invalid_clients: clients, clients_without_contact: noContact, invalid_employees: employees,
      total: clients.length + noContact.length + employees.length,
      note: 'A valid PH mobile normalizes to +639XXXXXXXXX. These recipients are silently skipped, never queued.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/sms/outbox/failures — the 21 grouped by WHY, which is the only useful view.
router.get('/outbox/failures', (req, res) => {
  try {
    const byError = db.prepare(`SELECT COALESCE(error,'(no error recorded)') AS error, COUNT(*) AS n,
        MIN(created_at) AS first_seen, MAX(created_at) AS last_seen
      FROM sms_outbox WHERE status='failed' GROUP BY error ORDER BY n DESC`).all();
    const byType = db.prepare("SELECT COALESCE(type,'?') AS type, COUNT(*) AS n FROM sms_outbox WHERE status='failed' GROUP BY type ORDER BY n DESC").all();
    const total = db.prepare("SELECT COUNT(*) c FROM sms_outbox WHERE status='failed'").get().c;
    res.json({ total, by_error: byError, by_type: byType });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Requeue failed messages. Retrying is a SEND — 21 rows means 21 real text messages, some
 * of them to customers about events that may be days stale. Never bulk-retry without
 * looking at /outbox/failures first, and never retry a stale ticket notification at all.
 *
 * POST /api/sms/outbox/:id/retry           one message
 * POST /api/sms/outbox/retry-failed        { ids: [..] } or { max_age_hours: 24 }
 */
router.post('/outbox/:id(\\d+)/retry', (req, res) => {
  try {
    const row = db.prepare("SELECT * FROM sms_outbox WHERE id=?").get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (row.status === 'sent') return res.status(409).json({ error: 'Already sent — retrying would send it twice.' });
    db.prepare("UPDATE sms_outbox SET status='queued', attempts=0, error=NULL, next_attempt_at=NULL WHERE id=?").run(row.id);
    res.json({ ok: true, requeued: 1 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/outbox/retry-failed', (req, res) => {
  try {
    const b = req.body || {};
    const ids = Array.isArray(b.ids) ? b.ids.filter(x => +x) : null;
    if (!ids && !b.max_age_hours && !b.all) {
      return res.status(400).json({ error: 'Refusing to requeue everything blindly. Pass ids[], max_age_hours, or all:true. Check GET /api/sms/outbox/failures first — a retry is a real send.' });
    }
    let q = "UPDATE sms_outbox SET status='queued', attempts=0, error=NULL, next_attempt_at=NULL WHERE status='failed'";
    const p = [];
    if (ids) { q += ` AND id IN (${ids.map(() => '?').join(',')})`; p.push(...ids); }
    else if (b.max_age_hours) { q += " AND created_at >= datetime('now','localtime','-' || ? || ' hours')"; p.push(+b.max_age_hours); }
    const r = db.prepare(q).run(...p);
    res.json({ ok: true, requeued: r.changes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/sms/outbox/:id — discard a message that should never be sent (stale, wrong number).
router.delete('/outbox/:id(\\d+)', (req, res) => {
  try {
    const r = db.prepare("DELETE FROM sms_outbox WHERE id=? AND status<>'sent'").run(req.params.id);
    res.json({ ok: true, deleted: r.changes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Gateway + limit settings ──────────────────────────────────────────────────
const _cfg = (k, envN) => sms.smsCfg(k, envN, '');
// GET /api/sms/gateway — current gateway config (secrets masked) + live usage.
router.get('/gateway', async (req, res) => {
  try {
    const appUrl = (process.env.APP_URL || '').replace(/\/+$/, '');
    const callbackUrl = appUrl ? appUrl + '/api/sms/gw-webhook' : '';
    let webhooks_registered = null, webhook_error = null;
    try {
      const list = await sms.listWebhooks();
      webhooks_registered = list.filter(w => w && w.url === callbackUrl).map(w => w.event);
      if (callbackUrl && sms.GW_WEBHOOK_EVENTS.every(event => webhooks_registered.includes(event))) {
        require('../lib/ops-health').recordSuccess('sms_webhook_registration', JSON.stringify({ registered: webhooks_registered }));
      }
    }
    catch (e) { webhook_error = e.message; }
    res.json({
      gateway: sms.activeGateway(),
      sms_gateway_url: _cfg('sms_gateway_url', 'SMS_GATEWAY_URL'),
      sms_gateway_user: _cfg('sms_gateway_user', 'SMS_GATEWAY_USER'),
      sms_gateway_pass_set: !!_cfg('sms_gateway_pass', 'SMS_GATEWAY_PASS'),
      sms_gw_webhook_secret_set: !!_cfg('sms_gw_webhook_secret', 'SMS_GW_WEBHOOK_SECRET'),
      callback_url: callbackUrl,
      webhook_events: sms.GW_WEBHOOK_EVENTS,
      webhooks_registered,        // array of registered events, or null if gateway unreachable
      webhook_error,
      sms_rate_per_min: parseInt(_cfg('sms_rate_per_min', 'SMS_RATE_PER_MIN'), 10) || 3,
      sms_monthly_limit: parseInt(_cfg('sms_monthly_limit', 'SMS_MONTHLY_LIMIT'), 10) || 0,
      usage: sms.queueStats(),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// PUT /api/sms/gateway — save any provided settings (blank strings clear them).
router.put('/gateway', (req, res) => {
  try {
    const b = req.body || {};
    const allowed = ['sms_gateway_url', 'sms_gateway_user', 'sms_gateway_pass', 'sms_gw_webhook_secret', 'sms_rate_per_min', 'sms_monthly_limit'];
    const up = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    for (const k of allowed) {
      if (!(k in b)) continue;
      // Don't overwrite a secret with an empty value unless explicitly clearing.
      if ((k === 'sms_gateway_pass' || k === 'sms_gw_webhook_secret') && (b[k] == null || b[k] === '')) continue;
      up.run(k, String(b[k] == null ? '' : b[k]).trim());
    }
    res.json({ ok: true, gateway: sms.activeGateway() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/sms/gateway/register-webhooks — (re)register our callback with the gateway.
router.post('/gateway/register-webhooks', async (req, res) => {
  try {
    const appUrl = (process.env.APP_URL || '').replace(/\/+$/, '');
    if (!appUrl) return res.status(400).json({ error: 'Set APP_URL (public https URL) in .env first.' });
    const results = await sms.ensureGatewayWebhooks(appUrl + '/api/sms/gw-webhook');
    res.json({ ok: true, callback_url: appUrl + '/api/sms/gw-webhook', results });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message, results: Array.isArray(e.results) ? e.results : [] });
  }
});

// GET /api/sms/inbox — one row per phone number, newest first, with unread counts.
router.get('/inbox', (req, res) => {
  try {
    const rows = db.prepare(`SELECT s.id, s.client_id, s.number, s.message, s.type, s.status, s.created_at,
        COALESCE(s.read_by_staff,0) AS read_by_staff, c.name AS client_name
      FROM sms_log s LEFT JOIN clients c ON c.id=s.client_id
      WHERE s.number IS NOT NULL AND s.number!='' ORDER BY s.id DESC LIMIT 3000`).all();
    const conv = {};
    for (const r of rows) {
      const key = _norm(r.number); if (!key) continue;
      if (!conv[key]) conv[key] = { key, number: r.number, client_id: r.client_id, client_name: r.client_name,
        last_message: r.message, last_at: r.created_at, last_dir: r.type === 'incoming' ? 'in' : 'out', unread: 0, total: 0 };
      const g = conv[key];
      g.total++;
      if (r.type === 'incoming' && !r.read_by_staff) g.unread++;
      if (!g.client_id && r.client_id) { g.client_id = r.client_id; g.client_name = r.client_name; }
    }
    // Unread conversations first, then newest activity.
    const conversations = Object.values(conv).sort((a, b) => {
      const au = a.unread > 0 ? 1 : 0, bu = b.unread > 0 ? 1 : 0;
      if (au !== bu) return bu - au;
      return a.last_at < b.last_at ? 1 : -1;
    });
    res.json({ conversations, unread: conversations.reduce((s, c) => s + c.unread, 0) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/sms/inbox/unread — badge count of unread incoming texts.
router.get('/inbox/unread', (req, res) => {
  try { res.json({ unread: db.prepare("SELECT COUNT(*) n FROM sms_log WHERE type='incoming' AND COALESCE(read_by_staff,0)=0").get().n }); }
  catch (_) { res.json({ unread: 0 }); }
});

// POST /api/sms/inbox/read-all — mark every incoming message read (clears all badges).
router.post('/inbox/read-all', (req, res) => {
  try { const info = db.prepare("UPDATE sms_log SET read_by_staff=1 WHERE type='incoming' AND COALESCE(read_by_staff,0)=0").run();
    res.json({ ok: true, marked: info.changes }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/sms/inbox — clear ALL SMS conversations (requires ?confirm=1).
router.delete('/inbox', (req, res) => {
  try {
    if (String(req.query.confirm || '') !== '1') return res.status(400).json({ error: 'Add ?confirm=1 to clear all SMS' });
    const info = db.prepare('DELETE FROM sms_log').run();
    res.json({ ok: true, deleted: info.changes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/sms/inbox/:number — clear (delete) one conversation's messages.
router.delete('/inbox/:number', (req, res) => {
  try {
    const key = _norm(req.params.number);
    if (key.length < 7) return res.status(400).json({ error: 'Invalid number' });
    const info = db.prepare("DELETE FROM sms_log WHERE number LIKE '%'||?").run(key);
    res.json({ ok: true, deleted: info.changes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/sms/thread/:number — full two-way history for a number; marks incoming read.
router.get('/thread/:number', (req, res) => {
  try {
    const key = _norm(req.params.number);
    if (key.length < 7) return res.status(400).json({ error: 'Invalid number' });
    const rows = db.prepare(`SELECT id, client_id, number, message, type, status, created_at, COALESCE(read_by_staff,0) AS read_by_staff
      FROM sms_log WHERE number LIKE '%'||? ORDER BY id ASC`).all(key);
    const clientId = rows.map(r => r.client_id).find(Boolean) || null;
    const clientName = clientId ? (db.prepare('SELECT name FROM clients WHERE id=?').get(clientId) || {}).name : null;
    const unreadIds = rows.filter(r => r.type === 'incoming' && !r.read_by_staff).map(r => r.id);
    if (unreadIds.length) { const st = db.prepare('UPDATE sms_log SET read_by_staff=1 WHERE id=?'); for (const id of unreadIds) st.run(id); }
    res.json({
      number: rows.length ? rows[rows.length - 1].number : req.params.number,
      client_id: clientId, client_name: clientName,
      messages: rows.map(r => ({ id: r.id, message: r.message, type: r.type, status: r.status, created_at: r.created_at, dir: r.type === 'incoming' ? 'in' : 'out' })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/sms/reply — reply to a number from the inbox (links client if known).
router.post('/reply', async (req, res) => {
  try {
    const { number, message } = req.body || {};
    if (!number || !String(message || '').trim()) return res.status(400).json({ error: 'Number and message required' });
    if (!sms.provider()) return res.status(400).json({ error: 'SMS is not configured (SMS → Send → SMS Gateway).' });
    const out = await sms.sendSMS({ number: String(number), message: String(message).trim(), client_id: clientIdByContact(number), type: 'reply' });
    if (!out || !out.ok) return res.status(502).json({ error: (out && out.error) || 'SMS failed to send' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/sms/log — recent sends
router.get('/log', (req, res) => {
  try {
    const { client_id, type } = req.query;
    let q = `SELECT s.*, c.name as client_name FROM sms_log s LEFT JOIN clients c ON s.client_id=c.id`;
    const conds = [], params = [];
    if (client_id) { conds.push('s.client_id=?'); params.push(client_id); }
    if (type)      { conds.push('s.type=?');      params.push(type); }
    if (conds.length) q += ' WHERE ' + conds.join(' AND ');
    q += ' ORDER BY s.id DESC LIMIT 200';
    res.json(db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Broadcast portal credentials to all customers (queued at the SMS cap) ─────
// modes: preview (count + sample, no send) | test (one message) | send (all).
router.post('/broadcast-credentials', (req, res) => {
  try {
    const b = req.body || {};
    const mode = b.mode || 'preview';
    const company = ((db.prepare("SELECT value FROM settings WHERE key='cp_name'").get() || {}).value) || 'KINGSLINK';
    // Eligible: has a mobile number + an account number, and not inactive/terminated.
    const clients = db.prepare(`SELECT id, name, contact, account_no, status FROM clients
      WHERE contact IS NOT NULL AND TRIM(contact)!='' AND account_no IS NOT NULL AND TRIM(account_no)!=''
        AND (status IS NULL OR status NOT IN ('inactive','terminated','cancelled'))`).all();
    const firstName = n => (String(n || '').trim().split(/\s+/)[0]) || String(n || '').trim();
    const render = c => sms.renderTemplate('portal_credentials', { name: firstName(c.name), account_no: c.account_no, company });
    const rate = (sms.queueStats().rate_per_min) || 3;
    const est_minutes = Math.max(1, Math.ceil(clients.length / Math.max(1, rate)));

    if (mode === 'preview') {
      const sample = clients[0] ? render(clients[0]) : render({ name: 'Juan', account_no: 'KL-XXXXXXXX' });
      // "recipients: 35" once meant "35 rows have a non-blank contact column", which is not
      // the same as 35 people receiving a text. Five of those numbers are '1234…'.
      const sendable = clients.filter(c => sms.isValidPhMobile(sms.normalizeNumber(c.contact)));
      const unreachable = clients.length - sendable.length;
      return res.json({
        recipients: sendable.length, unreachable, eligible_rows: clients.length,
        est_minutes: Math.max(1, Math.ceil(sendable.length / Math.max(1, rate))), rate, sample,
        note: unreachable ? `${unreachable} eligible customer(s) have an unusable number and will be skipped — see /api/sms/invalid-contacts.` : null,
      });
    }
    if (mode === 'test') {
      if (!b.test_number) return res.status(400).json({ error: 'Provide a test number.' });
      const norm = String(b.test_number).replace(/\D/g, '').slice(-10);
      const c = clients.find(x => String(x.contact).replace(/\D/g, '').slice(-10) === norm)
             || { name: 'Juan', account_no: (clients[0] && clients[0].account_no) || 'KL-XXXXXXXX', id: null };
      const r = sms.enqueueSMS({ number: b.test_number, message: render(c), type: 'portal_creds_test', client_id: c.id || null });
      return res.json({ ok: !!r.ok, queued: !!r.queued, error: r.error, sample: render(c) });
    }
    if (mode === 'send') {
      // Target specific customers. Without this the only option was "text all 105", which
      // makes it useless for the common case: a wrong number was corrected, send that one
      // person their credentials.
      const only = Array.isArray(b.client_ids) && b.client_ids.length ? new Set(b.client_ids.map(Number)) : null;
      const targets = only ? clients.filter(c => only.has(c.id)) : clients;
      if (only && !targets.length) return res.status(404).json({ error: 'None of those customers are eligible (need a contact number and an account number).' });

      let queued = 0, skipped = 0, duplicate = 0;
      const detail = [];
      for (const c of targets) {
        // Keyed by customer AND number. The same number is never texted twice; correcting a
        // wrong number produces a new key, so the credentials go out on the retry.
        const key = `portal_creds:${c.id}:${sms.normalizeNumber(c.contact)}`;
        const r = sms.enqueueSMS({ number: c.contact, message: render(c), type: 'portal_creds',
          client_id: c.id, category: 'portal_creds', key });
        if (r.ok) queued++;
        else if (r.duplicate) { duplicate++; detail.push({ id: c.id, name: c.name, reason: 'already sent to this number' }); }
        else { skipped++; detail.push({ id: c.id, name: c.name, reason: r.error || 'skipped' }); }
      }
      return res.json({ ok: true, targeted: !!only, recipients: targets.length, queued, skipped, duplicate, detail, est_minutes, rate });
    }
    return res.status(400).json({ error: 'Unknown mode' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Inbound receiving is now push-based via the sms-gate.app webhook (POST /gw-webhook).
// This stub remains only so any stale scheduler "run" reference resolves harmlessly.
function jobSmsInboundSync() { return 'inbound is handled by the gateway webhook (no polling)'; }
router.jobSmsInboundSync = jobSmsInboundSync;

module.exports = router;
