'use strict';
// Staff side of customer chat + announcements. Mounted at /api/cchat (staff auth).
const express = require('express');
const router = express.Router();
const cc = require('../lib/custchat');
const db = require('../db/database');
const sms = require('../lib/sms');

// ── Broadcast templates (operator-managed, persistent) ──────────────────────────
db.exec(`CREATE TABLE IF NOT EXISTS broadcast_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  title TEXT,
  body TEXT NOT NULL,
  builtin INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now','localtime'))
)`);
// Seed the built-in set once (only if the table is empty).
try {
  if (db.prepare('SELECT COUNT(*) c FROM broadcast_templates').get().c === 0) {
    const ins = db.prepare('INSERT INTO broadcast_templates (name,title,body,builtin) VALUES (?,?,?,1)');
    ins.run('⛈ Weather / outage advisory', 'Service Advisory', 'Due to severe weather, some areas are experiencing internet interruption. Our team is monitoring and will restore service as soon as conditions allow. Billing will not be affected by outage hours. Stay safe!');
    ins.run('🔧 Scheduled maintenance', 'Scheduled Maintenance', 'Our network will undergo scheduled maintenance on [DATE] from [START] to [END]. You may experience brief interruption during this window. We apologize for the inconvenience.');
    ins.run('✅ Service restored', 'Service Restored', 'Internet service has been fully restored in all areas. If you are still offline, please restart your router. If the problem continues, message us here and we will send a technician.');
    ins.run('🏢 Office closure / holiday hours', 'Office Advisory', 'Our office will be closed on [DATE]. Payments can still be made online through your customer portal. Regular hours resume [RESUME DATE]. Thank you!');
  }
} catch (_) {}

function staffName(req) {
  return (req.user && (req.user.full_name || req.user.name || req.user.username)) || 'Support';
}
function companyName() {
  try { return (db.prepare("SELECT value FROM settings WHERE key='cp_name'").get() || {}).value || 'Your ISP'; }
  catch (_) { return 'Your ISP'; }
}

// Inbox: threads with unread counts + total badge.
router.get('/threads', (req, res) => {
  try { res.json({ threads: cc.adminThreads(), unread: cc.staffUnreadTotal() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// A single client's conversation (marks customer messages read by staff).
router.get('/thread/:clientId', (req, res) => {
  try {
    const id = Number(req.params.clientId);
    const client = db.prepare('SELECT id, name, contact, email FROM clients WHERE id=?').get(id);
    if (!client) return res.status(404).json({ error: 'Client not found' });
    const messages = cc.thread(id);
    cc.markRead(id, 'staff');
    res.json({ client, messages });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Staff replies to a client; optionally SMS the customer.
router.post('/thread/:clientId', async (req, res) => {
  try {
    const id = Number(req.params.clientId);
    const client = db.prepare('SELECT id, name, contact FROM clients WHERE id=?').get(id);
    if (!client) return res.status(404).json({ error: 'Client not found' });
    const { body, notify } = req.body || {};
    const msg = cc.send({ client_id: id, sender: 'staff', staff_name: staffName(req), body });
    try { require('../lib/webpush').notifyClient(id, { title: companyName() + ' Support', body: String(body).slice(0, 120), url: '/customer', tag: 'support' }); } catch (_) {}
    let sms_sent = false;
    if (notify && client.contact && String(client.contact).replace(/\D/g, '').length >= 7) {
      try {
        const first = String(client.name || 'there').split(' ')[0];
        const out = await sms.sendSMS({
          number: client.contact,
          message: `Hi ${first}, you have a new message from ${companyName()} support. Open your customer portal to view and reply.`,
          client_id: id, type: 'support',
        });
        sms_sent = !!(out && out.ok);
      } catch (_) {}
    }
    res.json({ ok: true, message: msg, sms_sent });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Broadcast template CRUD.
router.get('/broadcast-templates', (req, res) => {
  try { res.json(db.prepare('SELECT id, name, title, body, builtin FROM broadcast_templates ORDER BY builtin DESC, name COLLATE NOCASE').all()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/broadcast-templates', (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    const body = String(b.body || '').trim();
    if (!name) return res.status(400).json({ error: 'Template name is required' });
    if (!body) return res.status(400).json({ error: 'Message body is required' });
    const title = b.title != null ? String(b.title).trim() : null;
    if (b.id) { db.prepare('UPDATE broadcast_templates SET name=?, title=?, body=? WHERE id=?').run(name, title, body, b.id); return res.json({ ok: true, id: b.id }); }
    const r = db.prepare('INSERT INTO broadcast_templates (name,title,body,builtin) VALUES (?,?,?,0)').run(name, title, body);
    res.json({ ok: true, id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/broadcast-templates/:id', (req, res) => {
  try { db.prepare('DELETE FROM broadcast_templates WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ══════════════════════════════════════════════════════════════════════════════
// UNIFIED INBOX — one conversation per customer, interleaving portal chat
// (customer_messages) and SMS (sms_log matched by contact number). Reply goes out
// on the channel the staff picks, so a thread is never split across two screens.
// ══════════════════════════════════════════════════════════════════════════════
const _norm = s => String(s || '').replace(/\D/g, '').slice(-10);

function unifiedThreads() {
  const map = new Map();
  // 1) Portal-chat threads (client-based).
  for (const p of db.prepare(`SELECT m.client_id, c.name, c.contact,
      (SELECT body FROM customer_messages x WHERE x.client_id=m.client_id ORDER BY x.id DESC LIMIT 1) last_body,
      (SELECT created_at FROM customer_messages x WHERE x.client_id=m.client_id ORDER BY x.id DESC LIMIT 1) last_at,
      (SELECT sender FROM customer_messages x WHERE x.client_id=m.client_id ORDER BY x.id DESC LIMIT 1) last_sender,
      SUM(CASE WHEN m.sender='customer' AND m.read_by_staff=0 THEN 1 ELSE 0 END) unread
      FROM customer_messages m JOIN clients c ON c.id=m.client_id GROUP BY m.client_id`).all()) {
    map.set('c' + p.client_id, { client_id: p.client_id, name: p.name, number: p.contact,
      last_message: p.last_body, last_at: p.last_at || '', last_dir: p.last_sender === 'customer' ? 'in' : 'out',
      last_channel: 'portal', unread: p.unread || 0, channels: new Set(['portal']) });
  }
  // 2) SMS conversations (number-based), matched to a client by last-10 digits.
  const clientsByNum = new Map();
  for (const c of db.prepare("SELECT id,name,contact FROM clients WHERE contact IS NOT NULL AND contact!=''").all()) clientsByNum.set(_norm(c.contact), c);
  const smsAgg = {};
  for (const s of db.prepare("SELECT number, message, type, created_at, COALESCE(read_by_staff,0) rb FROM sms_log WHERE number IS NOT NULL AND number!='' ORDER BY id DESC").all()) {
    const k = _norm(s.number); if (!k) continue;
    if (!smsAgg[k]) smsAgg[k] = { number: s.number, last_message: s.message, last_at: s.created_at || '', last_dir: s.type === 'incoming' ? 'in' : 'out', unread: 0 };
    if (s.type === 'incoming' && !s.rb) smsAgg[k].unread++;
  }
  for (const [k, sg] of Object.entries(smsAgg)) {
    const cli = clientsByNum.get(k);
    const key = cli ? 'c' + cli.id : 'n' + k;
    if (map.has(key)) {
      const t = map.get(key); t.channels.add('sms'); t.unread += sg.unread;
      if ((sg.last_at || '') > (t.last_at || '')) { t.last_message = sg.last_message; t.last_at = sg.last_at; t.last_dir = sg.last_dir; t.last_channel = 'sms'; }
    } else {
      map.set(key, { client_id: cli ? cli.id : null, name: cli ? cli.name : null, number: sg.number,
        last_message: sg.last_message, last_at: sg.last_at || '', last_dir: sg.last_dir, last_channel: 'sms', unread: sg.unread, channels: new Set(['sms']) });
    }
  }
  const arr = [...map.values()].map(t => ({ ...t, channels: [...t.channels] }));
  arr.sort((a, b) => { const au = a.unread > 0 ? 1 : 0, bu = b.unread > 0 ? 1 : 0; if (au !== bu) return bu - au; return (a.last_at < b.last_at) ? 1 : -1; });
  return arr;
}

// Interleaved messages for one customer (by client_id) or one number (SMS-only).
function unifiedThread({ client_id, number }) {
  let client = null, num = number;
  if (client_id) { client = db.prepare('SELECT id,name,contact FROM clients WHERE id=?').get(client_id); if (client) num = client.contact; }
  const out = [];
  if (client) {
    for (const m of db.prepare('SELECT sender, staff_name, body, created_at FROM customer_messages WHERE client_id=? ORDER BY id').all(client.id))
      out.push({ channel: 'portal', dir: m.sender === 'customer' ? 'in' : 'out', body: m.body, at: m.created_at, who: m.sender === 'staff' ? (m.staff_name || 'Staff') : null });
  }
  if (num) {
    const k = _norm(num);
    for (const s of db.prepare("SELECT message, type, created_at, number FROM sms_log WHERE number IS NOT NULL AND number!='' ORDER BY id").all()) {
      if (_norm(s.number) !== k) continue;
      out.push({ channel: 'sms', dir: s.type === 'incoming' ? 'in' : 'out', body: s.message, at: s.created_at, who: null });
    }
  }
  out.sort((a, b) => (a.at || '') < (b.at || '') ? -1 : (a.at || '') > (b.at || '') ? 1 : 0);
  // Mark read on both channels.
  if (client) { try { cc.markRead(client.id, 'staff'); } catch (_) {} }
  if (num) {
    const k = _norm(num);
    const ids = db.prepare("SELECT id, number FROM sms_log WHERE type='incoming' AND COALESCE(read_by_staff,0)=0").all().filter(r => _norm(r.number) === k).map(r => r.id);
    if (ids.length) db.prepare(`UPDATE sms_log SET read_by_staff=1 WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  }
  return { client: client || (num ? { name: null, contact: num } : null), messages: out };
}

router.get('/unified/threads', (req, res) => {
  try { const threads = unifiedThreads(); res.json({ threads, unread: threads.reduce((s, t) => s + t.unread, 0) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/unified/thread', (req, res) => {
  try { res.json(unifiedThread({ client_id: req.query.client_id ? Number(req.query.client_id) : null, number: req.query.number || null })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// Channel-aware reply: channel='sms' texts them; channel='portal' posts to the portal chat.
router.post('/unified/reply', async (req, res) => {
  try {
    const b = req.body || {};
    const body = String(b.body || '').trim();
    if (!body) return res.status(400).json({ error: 'Message is empty' });
    const client = b.client_id ? db.prepare('SELECT id,name,contact FROM clients WHERE id=?').get(b.client_id) : null;
    const number = (client && client.contact) || b.number;
    const channel = b.channel === 'portal' ? 'portal' : 'sms';
    if (channel === 'portal') {
      if (!client) return res.status(400).json({ error: 'Portal reply needs a registered client' });
      const msg = cc.send({ client_id: client.id, sender: 'staff', staff_name: staffName(req), body });
      try { require('../lib/webpush').notifyClient(client.id, { title: companyName() + ' Support', body: body.slice(0, 120), url: '/customer', tag: 'support' }); } catch (_) {}
      return res.json({ ok: true, channel, message: msg });
    }
    if (!number) return res.status(400).json({ error: 'No mobile number to text' });
    const out = await sms.sendSMS({ number, message: body, client_id: client ? client.id : null, type: 'support' });
    if (!out || out.ok === false) return res.status(400).json({ error: (out && out.error) || 'SMS failed', sms: out });
    res.json({ ok: true, channel, sms: out });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Broadcast an announcement to all customers; optional SMS blast.
router.post('/broadcast', async (req, res) => {
  try {
    const { title, body, sms: smsBlast } = req.body || {};
    const ann = cc.postAnnouncement({ title, body, created_by: staffName(req) });
    // Background push the announcement to every subscribed customer.
    try {
      const wp = require('../lib/webpush'); wp.ensureTable();
      const ids = db.prepare("SELECT DISTINCT subject_id FROM push_subscriptions WHERE audience='customer'").all();
      const ptext = (String(title || '').trim() ? String(title).trim() + ': ' : '') + String(body).trim();
      for (const { subject_id } of ids) wp.notifyClient(subject_id, { title: companyName() + ' Announcement', body: ptext.slice(0, 140), url: '/customer', tag: 'announcement' });
    } catch (_) {}
    let sms_count = 0, sms_skipped = 0;
    if (smsBlast) {
      const clients = db.prepare("SELECT id, name, contact FROM clients WHERE contact IS NOT NULL AND contact != '' AND status != 'inactive'").all();
      const text = (String(title || '').trim() ? String(title).trim() + ': ' : '') + String(body).trim();
      for (const c of clients) {
        if (String(c.contact).replace(/\D/g, '').length < 7) { sms_skipped++; continue; }
        // QUEUED, not fired directly: the old sendSMS loop lost every text sent while the
        // gateway phone was offline — a storm advisory is exactly when that phone is most
        // likely to be down. The queue retries, respects rate/monthly caps and opt-outs,
        // and the key makes a double click send once per (announcement, client).
        try { const out = sms.enqueueSMS({ number: c.contact, message: text.slice(0, 320), client_id: c.id, type: 'announcement', key: 'announcement:' + ann.id + ':' + c.id }); if (out && out.ok) sms_count++; else sms_skipped++; } catch (_) { sms_skipped++; }
      }
    }
    res.json({ ok: true, announcement: ann, sms_count, sms_queued: sms_count, sms_skipped });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// GET /api/cchat/broadcast-info — everything the Broadcast modal needs to render:
// audience sizes, push-subscription coverage, and live gateway/phone status so the
// sender knows BEFORE sending whether the SMS leg will actually deliver.
router.get('/broadcast-info', async (req, res) => {
  try {
    const one = (s) => { try { return db.prepare(s).get().c; } catch (_) { return 0; } };
    const info = {
      clients_with_mobile: one("SELECT COUNT(*) c FROM clients WHERE contact IS NOT NULL AND contact != '' AND status != 'inactive'"),
      employees_with_mobile: one("SELECT COUNT(*) c FROM employees WHERE COALESCE(status,'active')='active' AND contact IS NOT NULL AND contact != ''"),
      push_customers: 0, push_employees: 0,
      gateway: { configured: !!sms.provider(), phone_online: null, phone_last_seen: null },
    };
    try {
      require('../lib/webpush').ensureTable();
      info.push_customers = one("SELECT COUNT(DISTINCT subject_id) c FROM push_subscriptions WHERE audience='customer'");
      info.push_employees = one("SELECT COUNT(DISTINCT subject_id) c FROM push_subscriptions WHERE audience='employee'");
    } catch (_) {}
    if (info.gateway.configured) {
      // Ask the gateway which phone is registered and when it was last seen. Fail-soft:
      // an unreachable gateway just reports phone_online:false, never a 500 here.
      try {
        const base = sms.gatewayApiBase();
        const user = sms.smsCfg('sms_gateway_user', 'SMS_GATEWAY_USER'), pass = sms.smsCfg('sms_gateway_pass', 'SMS_GATEWAY_PASS');
        const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 4000);
        const r = await fetch(base + '/devices', { headers: { Authorization: 'Basic ' + Buffer.from(user + ':' + pass).toString('base64') }, signal: ac.signal });
        clearTimeout(t);
        const d = await r.json();
        const seen = Array.isArray(d) && d[0] ? (d[0].lastSeen || d[0].last_seen) : null;
        info.gateway.phone_last_seen = seen || null;
        info.gateway.phone_online = seen ? (Date.now() - new Date(seen).getTime() < 10 * 60 * 1000) : false;
      } catch (_) { info.gateway.phone_online = false; }
    }
    res.json(info);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Insight: inbox KPI stats ──────────────────────────────────────────────────
router.get('/stats', (req, res) => {
  try {
    cc.ensure();
    let today; try { today = require('../lib/dates').localDateStr(); } catch (_) { today = new Date().toISOString().slice(0, 10); }
    const threads = db.prepare('SELECT DISTINCT client_id FROM customer_messages').all().length;
    // "awaiting" = threads whose latest message is from the customer
    const awaiting = db.prepare(`SELECT COUNT(*) n FROM (
        SELECT client_id, (SELECT sender FROM customer_messages x WHERE x.client_id=m.client_id ORDER BY x.id DESC LIMIT 1) AS last_sender
        FROM customer_messages m GROUP BY client_id) WHERE last_sender='customer'`).get().n;
    const unread = cc.staffUnreadTotal();
    const repliedToday = db.prepare("SELECT COUNT(DISTINCT client_id) n FROM customer_messages WHERE sender='staff' AND substr(created_at,1,10)=?").get(today).n;
    const annMonth = db.prepare("SELECT COUNT(*) n FROM announcements WHERE substr(created_at,1,7)=?").get(today.slice(0, 7)).n;
    // avg first-response minutes: for each thread, gap between first customer msg and first staff reply after it
    const rows = db.prepare("SELECT client_id, sender, created_at FROM customer_messages ORDER BY client_id, id").all();
    const firstCust = {}, firstStaffAfter = {};
    for (const r of rows) {
      if (r.sender === 'customer' && firstCust[r.client_id] == null) firstCust[r.client_id] = r.created_at;
      if (r.sender === 'staff' && firstCust[r.client_id] != null && firstStaffAfter[r.client_id] == null && r.created_at >= firstCust[r.client_id]) firstStaffAfter[r.client_id] = r.created_at;
    }
    let sum = 0, cnt = 0;
    for (const cid in firstStaffAfter) {
      const a = new Date(firstCust[cid].replace(' ', 'T')), b = new Date(firstStaffAfter[cid].replace(' ', 'T'));
      const mins = (b - a) / 60000; if (mins >= 0 && mins < 60 * 24 * 14) { sum += mins; cnt++; }
    }
    const avgFirstResp = cnt ? Math.round(sum / cnt) : null;
    res.json({ threads, awaiting, unread, replied_today: repliedToday, announcements_month: annMonth, avg_first_response_min: avgFirstResp });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Insight: per-customer context panel ───────────────────────────────────────
router.get('/context/:clientId', (req, res) => {
  try {
    const id = Number(req.params.clientId);
    const c = db.prepare(`SELECT c.id, c.name, c.contact, c.email, c.address, c.status, c.next_due_date, c.balance,
        p.name AS plan_name, p.price AS plan_price, p.speed_down, p.speed_up
      FROM clients c LEFT JOIN plans p ON p.id=c.plan_id WHERE c.id=?`).get(id);
    if (!c) return res.status(404).json({ error: 'Client not found' });
    const unpaid = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount-(SELECT COALESCE(SUM(p.amount),0) FROM payments p WHERE p.invoice_id=invoices.id)),0) amt FROM invoices
      WHERE client_id=? AND status IN ('unpaid','partial')
        AND amount-(SELECT COALESCE(SUM(p.amount),0) FROM payments p WHERE p.invoice_id=invoices.id)>0.005`).get(id);
    let oldestDue = null;
    try { oldestDue = (db.prepare("SELECT MIN(i.due_date) d FROM invoices i WHERE client_id=? AND status IN ('unpaid','partial') AND i.amount-COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0)>0.005").get(id) || {}).d; } catch (_) {}
    const tickets = db.prepare(`SELECT id, ticket_no, subject, status, created_at FROM tickets
      WHERE client_id=? ORDER BY id DESC LIMIT 5`).all(id);
    const openTickets = db.prepare("SELECT COUNT(*) n FROM tickets WHERE client_id=? AND status NOT IN ('completed','cancelled')").get(id).n;
    res.json({
      client: { id: c.id, name: c.name, contact: c.contact, email: c.email, address: c.address, status: c.status, next_due_date: c.next_due_date, balance: c.balance },
      plan: c.plan_name ? { name: c.plan_name, price: c.plan_price, speed_down: c.speed_down, speed_up: c.speed_up } : null,
      unpaid: { count: unpaid.n, amount: unpaid.amt, oldest_due: oldestDue },
      tickets, open_tickets: openTickets,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Insight: theme summary from recent customer messages (keyword-based) ───────
const THEME_RULES = [
  { key: 'no_connection', label: 'No connection / down', rx: /(no (internet|connection|signal)|walang (net|internet|signal)|down|disconnect|offline|red light|los|no service|hindi.*(net|internet)|no wifi|dead)/i },
  { key: 'slow', label: 'Slow / intermittent', rx: /(slow|mabagal|lag|buffer|intermit|drop|nawawala|unstable|bagal|latency|ping)/i },
  { key: 'billing', label: 'Billing / payment', rx: /(bill|invoice|bayad|payment|pay|due|balance|overdue|gcash|receipt|singil|magkano|amount)/i },
  { key: 'reconnect', label: 'Reconnection / suspended', rx: /(reconnect|reconnection|suspend|cut|putol|balik|restore|activate|open.*line)/i },
  { key: 'relocation', label: 'Transfer / relocation', rx: /(transfer|relocat|move|lipat|new address|balik.*bahay)/i },
  { key: 'install', label: 'Installation / new line', rx: /(install|application|apply|new line|avail|subscribe|pa.*install|magkano.*install)/i },
  { key: 'speed_upgrade', label: 'Plan / upgrade', rx: /(upgrade|downgrade|plan|mbps|speed.*plan|change plan|higher)/i },
];
router.get('/themes', (req, res) => {
  try {
    cc.ensure();
    const msgs = db.prepare("SELECT client_id, body, created_at FROM customer_messages WHERE sender='customer' ORDER BY id DESC LIMIT 300").all();
    const buckets = {}; let other = 0;
    for (const m of msgs) {
      const hit = THEME_RULES.find(t => t.rx.test(m.body || ''));
      if (hit) { (buckets[hit.key] = buckets[hit.key] || { key: hit.key, label: hit.label, count: 0, sample: '' }); buckets[hit.key].count++; if (!buckets[hit.key].sample) buckets[hit.key].sample = String(m.body).slice(0, 80); }
      else other++;
    }
    const themes = Object.values(buckets).sort((a, b) => b.count - a.count);
    res.json({ total: msgs.length, themes, other });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Quick action: create a support ticket from a conversation ──────────────────
router.post('/thread/:clientId/ticket', (req, res) => {
  try {
    const id = Number(req.params.clientId);
    const c = db.prepare('SELECT id FROM clients WHERE id=?').get(id);
    if (!c) return res.status(404).json({ error: 'Client not found' });
    const { subject, description, category } = req.body || {};
    if (!subject || !String(subject).trim()) return res.status(400).json({ error: 'Subject is required.' });
    const out = require('./tickets').createCustomerTicket({ client_id: id, subject: String(subject).trim(), description: description || '', category: category || 'other' });
    // Log a note into the chat so both sides see it was raised
    try { cc.send({ client_id: id, sender: 'staff', staff_name: staffName(req), body: `📋 Support ticket ${out.ticket_no || ''} created for this request.` }); } catch (_) {}
    res.json({ ok: true, ...out });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ── Quick action: generate a payment link for the oldest unpaid invoice ────────
router.post('/thread/:clientId/paylink', async (req, res) => {
  try {
    const id = Number(req.params.clientId);
    const inv = db.prepare(`SELECT i.id FROM invoices i WHERE client_id=? AND status IN ('unpaid','partial')
      AND i.amount-COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0)>0.005 ORDER BY due_date ASC LIMIT 1`).get(id);
    if (!inv) return res.status(400).json({ error: 'This client has no unpaid invoice.' });
    const { createCheckoutForInvoice } = require('../lib/paylink');
    const out = await createCheckoutForInvoice(inv.id);
    if (!out || !out.checkout_url) return res.status(502).json({ error: 'Could not create a payment link (check gateway settings).' });
    // Post the link into the conversation so the customer can tap it.
    try { cc.send({ client_id: id, sender: 'staff', staff_name: staffName(req), body: `💳 You can settle your bill here: ${out.checkout_url}` }); } catch (_) {}
    res.json({ ok: true, checkout_url: out.checkout_url, invoice_id: inv.id });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/announcements', (req, res) => {
  try { res.json({ announcements: cc.listAnnouncements() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/announcements/:id', (req, res) => {
  try { cc.deleteAnnouncement(Number(req.params.id)); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// Clear ALL customer (portal) chat messages — admin housekeeping. ?confirm=1 required.
router.delete('/clear', (req, res) => {
  try {
    if (String(req.query.confirm || '') !== '1') return res.status(400).json({ error: 'Add ?confirm=1 to clear all customer messages' });
    const info = db.prepare('DELETE FROM customer_messages').run();
    res.json({ ok: true, deleted: info.changes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Clear one customer's portal messages (?client_id=N).
router.delete('/thread', (req, res) => {
  try {
    const id = Number(req.query.client_id);
    if (!id) return res.status(400).json({ error: 'client_id required' });
    const info = db.prepare('DELETE FROM customer_messages WHERE client_id=?').run(id);
    res.json({ ok: true, deleted: info.changes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
