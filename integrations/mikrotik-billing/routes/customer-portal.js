'use strict';
const express = require('express');
const crypto = require('crypto');
const db = require('../db/database');
const { rateLimit } = require('../lib/ratelimit');
const { setSessionCookie, clearSessionCookie } = require('../lib/session-cookie');
const { localDateTimeStr } = require('../lib/dates');

const router = express.Router();
const loginLimiter = rateLimit({ max: 15, windowMs: 15 * 60 * 1000, key: 'clogin', message: 'Too many login attempts. Please wait a few minutes.' });

// ── Utilities ─────────────────────────────────────────────────────────────────
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return salt + ':' + hash;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const check = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return check.length === expected.length && crypto.timingSafeEqual(check, expected);
}

// Sign customer tokens with the same persisted secret as staff sessions
// (config/session-secret) — never a hardcoded fallback.
const { sessionSecret } = require('../lib/auth');

function createCustomerToken(clientId) {
  const payload = 'c' + clientId + '.' + (Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
  const sig = crypto.createHmac('sha256', sessionSecret).update(payload).digest('hex');
  return payload + '.' + sig;
}

function verifyCustomerToken(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [cid, expiry, sig] = parts;
  if (!cid.startsWith('c')) return null; // namespace: customer tokens can't be staff tokens
  const payload = cid + '.' + expiry;
  const expected = crypto.createHmac('sha256', sessionSecret).update(payload).digest('hex');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (Date.now() > Number(expiry)) return null;
  return Number(cid.slice(1));
}

// ── Middleware ─────────────────────────────────────────────────────────────────
function requireCustomerAuth(req, res, next) {
  const cookies = {};
  const raw = req.headers.cookie;
  if (raw) {
    for (const pair of raw.split(';')) {
      const idx = pair.indexOf('=');
      if (idx > -1) cookies[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
    }
  }
  const clientId = verifyCustomerToken(cookies.customer_session);
  if (!clientId) return res.status(401).json({ error: 'Unauthorized' });
  const client = db.prepare('SELECT id, name, email, pppoe_username, balance FROM clients WHERE id=?').get(clientId);
  if (!client) return res.status(401).json({ error: 'Unauthorized' });
  req.client = client;
  req.clientId = clientId;
  next();
}

// ── Customer Login ─────────────────────────────────────────────────────────────
function issueCustomerSession(req, res, client) {
  const token = createCustomerToken(client.id);
  setSessionCookie(req, res, 'customer_session', token, 7 * 24 * 60 * 60);
  res.json({ ok: true, client: { id: client.id, name: client.name, email: client.email, balance: client.balance } });
}

/* Single-credential login: the customer types EITHER their account number OR the mobile
 * number on file — nothing else. Access is on by default for every client, no admin setup.
 *
 * This is a deliberate low-friction / low-secrecy design: the account number is printed on
 * every bill, so it was never a real password. What this must NOT do is log someone into the
 * WRONG account — so a mobile number that matches more than one client is refused, and the
 * customer is told to use their (unique) account number instead. Junk/blank numbers can't
 * collide because they're excluded, and an account-number match is always tried first. */
router.post('/login', loginLimiter, (req, res) => {
  const raw = String((req.body && (req.body.username || req.body.email || req.body.account)) || '').trim();
  const pass = String((req.body && req.body.password) || '').trim();
  if (!raw) return res.status(400).json({ error: 'Enter your account number or mobile number' });

  // A client whose portal_access was switched off is denied by every path below.
  const accessDenied = c => c && c.portal_access === 0;
  const DENIED = { error: 'Portal access for this account is turned off. Please contact your provider.', code: 403 };

  // 1. Account number — unique, matched punctuation-insensitively. A customer who types
  //    "KL7F3A9K2M" or "kl-7f3a9k2m" must reach the account stored as "KL-7F3A9K2M";
  //    requiring the exact hyphen was a guaranteed stream of support calls.
  const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const token = norm(raw);
  if (token) {
    const byAcct = db.prepare("SELECT id, name, email, balance, account_no, contact, portal_access FROM clients WHERE account_no IS NOT NULL AND account_no != ''").all()
      .find(c => norm(c.account_no) === token);
    if (byAcct) { if (accessDenied(byAcct)) return res.status(403).json({ error: DENIED.error }); return issueCustomerSession(req, res, byAcct); }
  }

  // 2. Mobile number — must resolve to EXACTLY ONE ENABLED client, or we refuse rather than guess.
  const digits = raw.replace(/\D/g, '');
  if (digits.length >= 10) {
    const tail = digits.slice(-10);
    const matches = db.prepare("SELECT id, name, email, balance, contact, portal_access FROM clients WHERE contact IS NOT NULL AND TRIM(contact) != ''").all()
      .filter(c => { const cd = String(c.contact).replace(/\D/g, ''); return cd.length >= 10 && cd.slice(-10) === tail; });
    const enabled = matches.filter(c => !accessDenied(c));
    if (enabled.length === 1) return issueCustomerSession(req, res, enabled[0]);
    if (enabled.length > 1) return res.status(409).json({ error: 'That mobile number is on more than one account. Please sign in with your account number.' });
    if (matches.length && !enabled.length) return res.status(403).json({ error: DENIED.error });
  }

  // 3. Legacy email + password (kept working for any client_users set up the old way).
  if (pass) {
    const clientUser = db.prepare(`SELECT cu.id, cu.client_id, cu.password_hash, c.name, c.email, c.balance
      FROM client_users cu JOIN clients c ON c.id = cu.client_id WHERE cu.email = ? AND cu.enabled = 1`).get(raw);
    if (clientUser && verifyPassword(pass, clientUser.password_hash || '')) {
      db.prepare("UPDATE client_users SET last_login = datetime('now', 'localtime') WHERE id = ?").run(clientUser.id);
      return issueCustomerSession(req, res, { id: clientUser.client_id, name: clientUser.name, email: clientUser.email, balance: clientUser.balance });
    }
  }

  return res.status(401).json({ error: 'No account found for that account number or mobile number.' });
});

// ── Customer Logout ────────────────────────────────────────────────────────────
router.post('/logout', (req, res) => {
  clearSessionCookie(req, res, 'customer_session');
  res.json({ ok: true });
});

// ── Customer Profile ──────────────────────────────────────────────────────────
router.get('/profile', requireCustomerAuth, (req, res) => {
  const c = db.prepare(`SELECT c.id, c.name, c.email, c.contact, c.address, c.status, c.pppoe_username, c.next_due_date,
      p.name AS plan_name, p.speed_down, p.speed_up, p.price
    FROM clients c LEFT JOIN plans p ON c.plan_id=p.id WHERE c.id=?`).get(req.clientId) || {};
  res.json({
    id: c.id, name: c.name, email: c.email, contact: c.contact, address: c.address, status: c.status,
    username: c.pppoe_username, balance: req.client.balance, next_due_date: c.next_due_date,
    plan: c.plan_name ? { name: c.plan_name, speed_down: c.speed_down, speed_up: c.speed_up, price: c.price } : null,
  });
});
// Connection status for the customer — derived from last_online (stamped every
// ~5 min by the Network Monitor). Lets clients self-check "am I down?" without a ticket.
router.get('/status', requireCustomerAuth, (req, res) => {
  try {
    const c = db.prepare(`SELECT status, last_online,
        (julianday('now','localtime') - julianday(last_online)) * 1440.0 AS mins_ago
      FROM clients WHERE id=?`).get(req.clientId) || {};
    let state = 'unknown';
    if (c.status === 'suspended') state = 'suspended';
    else if (c.last_online && c.mins_ago != null && c.mins_ago <= 15) state = 'online';   // 3 scan intervals — tolerant of a missed scan/restart
    else if (c.last_online) state = 'offline';
    res.json({ state, last_online: c.last_online || null, mins_ago: c.mins_ago != null ? Math.round(c.mins_ago) : null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Customer self-updates their own contact details.
router.post('/profile', requireCustomerAuth, (req, res) => {
  try {
    const { contact, email, address } = req.body || {};
    const sets = [], vals = [];
    if (contact != null) {
      if (String(contact).replace(/\D/g, '').length < 7) return res.status(400).json({ error: 'Enter a valid mobile number.' });
      sets.push('contact=?'); vals.push(String(contact).trim());
    }
    if (email != null) { sets.push('email=?'); vals.push(String(email).trim() || null); }
    if (address != null) { sets.push('address=?'); vals.push(String(address).trim() || null); }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update.' });
    vals.push(req.clientId);
    db.prepare('UPDATE clients SET ' + sets.join(', ') + ' WHERE id=?').run(...vals);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Invoices (customer view) ──────────────────────────────────────────────────
router.get('/invoices', requireCustomerAuth, (req, res) => {
  const invoices = db.prepare(`
    SELECT id, amount, status, due_date, issue_date, paid_date
    FROM invoices
    WHERE client_id = ?
    ORDER BY due_date DESC
  `).all(req.clientId);

  res.json({ invoices });
});

// ── Invoice Detail ─────────────────────────────────────────────────────────────
router.get('/invoices/:id', requireCustomerAuth, (req, res) => {
  const invoice = db.prepare(`
    SELECT i.id, i.amount, i.status, i.due_date, i.issue_date, i.paid_date, i.notes, p.name, p.price
    FROM invoices i
    LEFT JOIN clients c ON c.id = i.client_id
    LEFT JOIN plans p ON p.id = c.plan_id
    WHERE i.id = ? AND i.client_id = ?
  `).get(req.params.id, req.clientId);

  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  res.json(invoice);
});

// ── Payment History ──────────────────────────────────────────────────────────────
router.get('/payments', requireCustomerAuth, (req, res) => {
  const payments = db.prepare(`
    SELECT id, amount, method, reference, date
    FROM payments
    WHERE client_id = ?
    ORDER BY date DESC
    LIMIT 50
  `).all(req.clientId);

  res.json({ payments });
});

// ── Support tickets (customer raises + tracks their own) ──────────────────────
router.get('/tickets', requireCustomerAuth, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, ticket_no, subject, category, priority, status, stage, created_at, updated_at, completed_at,
        resolution, resolution_code, warranty_until, rating, feedback,
        (SELECT name FROM employees e WHERE e.id=t.assigned_employee_id) AS technician
      FROM tickets t WHERE client_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 50`).all(req.clientId);
    res.json({ tickets: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/tickets', requireCustomerAuth, (req, res) => {
  try {
    const { subject, description, category } = req.body || {};
    if (!subject || !String(subject).trim()) return res.status(400).json({ error: 'Please describe the problem.' });
    // Guard against spamming: max 5 open tickets per customer.
    const open = db.prepare("SELECT COUNT(*) c FROM tickets WHERE client_id=? AND status NOT IN ('completed','cancelled')").get(req.clientId).c;
    if (open >= 5) return res.status(429).json({ error: 'You already have several open reports. Please wait for those to be resolved.' });
    const out = require('./tickets').createCustomerTicket({ client_id: req.clientId, subject, description, category });
    res.json({ ok: true, ...out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/tickets/:id', requireCustomerAuth, (req, res) => {
  try {
    const t = db.prepare(`SELECT id,ticket_no,subject,description,category,priority,status,stage,created_at,updated_at,
      completed_at,resolution,resolution_code,warranty_until,rating,feedback,
      (SELECT name FROM employees e WHERE e.id=t.assigned_employee_id) technician
      FROM tickets t WHERE id=? AND client_id=? AND archived_at IS NULL`).get(req.params.id, req.clientId);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    // Legacy ticket_updates has no visibility column. Expose only customer-authored rows here;
    // staff/technician notes remain internal until a dedicated public-note action is used.
    t.updates = db.prepare(`SELECT message,author,created_at FROM ticket_updates WHERE ticket_id=?
      AND author='Customer' ORDER BY id`).all(t.id);
    res.json(t);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Customer-authenticated CSAT. Ownership is part of the UPDATE predicate, so a portal account
// can never rate another subscriber's service record.
router.post('/tickets/:id/feedback', requireCustomerAuth, (req, res) => {
  try {
    const rating = Number(req.body && req.body.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: 'Rating must be from 1 to 5' });
    const feedback = String(req.body && req.body.feedback || '').trim().slice(0, 500) || null;
    const t = db.prepare("SELECT id,ticket_no,status FROM tickets WHERE id=? AND client_id=? AND archived_at IS NULL").get(req.params.id, req.clientId);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    if (t.status !== 'completed') return res.status(409).json({ error: 'Feedback is available after the ticket is completed' });
    const now = localDateTimeStr();
    db.prepare('UPDATE tickets SET rating=?,feedback=?,rated_at=?,updated_at=? WHERE id=? AND client_id=?')
      .run(rating, feedback, now, now, t.id, req.clientId);
    try {
      require('../lib/support-ops').appendEvent(t.id, { type: 'customer_feedback', actor: { type: 'customer', id: req.clientId, name: 'Customer' }, message: `Customer rated ${rating}/5`, payload: { rating, feedback } });
      db.prepare('INSERT INTO ticket_updates (ticket_id,message,author) VALUES (?,?,?)').run(t.id, `Customer rated ${rating}/5${feedback ? ': ' + feedback : ''}`, 'Customer');
    } catch (_) {}
    res.json({ ok: true, rating, message: 'Thank you for your feedback' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// A completed case can be reopened by its owner during the configured warranty window. When no
// explicit warranty exists, allow seven days after completion.
router.post('/tickets/:id/reopen', requireCustomerAuth, (req, res) => {
  try {
    const t = db.prepare("SELECT id,status,completed_at,warranty_until FROM tickets WHERE id=? AND client_id=? AND archived_at IS NULL").get(req.params.id, req.clientId);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    if (t.status !== 'completed') return res.status(409).json({ error: 'Only a completed ticket can be reopened' });
    const eligible = t.warranty_until
      ? db.prepare("SELECT date(?)>=date('now','localtime') ok").get(t.warranty_until).ok
      : db.prepare("SELECT datetime(?)>=datetime('now','localtime','-7 days') ok").get(t.completed_at).ok;
    if (!eligible) return res.status(409).json({ error: 'The service warranty period has ended. Please create a new report.' });
    const reason = String(req.body && req.body.reason || '').trim();
    if (reason.length < 3) return res.status(400).json({ error: 'Tell us what problem returned' });
    const now = localDateTimeStr();
    db.prepare("UPDATE tickets SET status='ongoing',completed_at=NULL,reopened_count=COALESCE(reopened_count,0)+1,updated_at=? WHERE id=?")
      .run(now, t.id);
    db.prepare('INSERT INTO ticket_updates (ticket_id,message,author) VALUES (?,?,?)').run(t.id, 'Customer reopened: ' + reason, 'Customer');
    try { require('../lib/support-ops').appendEvent(t.id, { type: 'customer_reopen', actor: { type: 'customer', id: req.clientId, name: 'Customer' }, from: 'completed', to: 'ongoing', message: reason }); } catch (_) {}
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Customer live chat + announcements ────────────────────────────────────────
const cchat = require('../lib/custchat');
// Full view: my conversation + broadcast announcements. Marks staff replies read.
router.get('/chat', requireCustomerAuth, (req, res) => {
  try {
    const messages = cchat.thread(req.clientId);
    const announcements = cchat.announcementsFor(req.clientId);
    cchat.markRead(req.clientId, 'customer');
    res.json({ messages, announcements });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Customer sends a message to support.
router.post('/chat', requireCustomerAuth, (req, res) => {
  try {
    const msg = cchat.send({ client_id: req.clientId, sender: 'customer', body: (req.body || {}).body });
    res.json({ ok: true, message: msg });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// Mark staff replies + announcements as read (clears the badge).
router.post('/chat/read', requireCustomerAuth, (req, res) => {
  try { cchat.markRead(req.clientId, 'customer'); cchat.markAnnouncementsRead(req.clientId); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// Lightweight unread badge poll.
router.get('/chat/unread', requireCustomerAuth, (req, res) => {
  try { res.json(cchat.customerUnread(req.clientId)); }
  catch (e) { res.json({ messages: 0, announcements: 0, total: 0 }); }
});

// ── Background push (Web Push / VAPID) ────────────────────────────────────────
router.get('/push/vapid', (req, res) => {
  try { res.json({ publicKey: require('../lib/webpush').publicKey() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/push/subscribe', requireCustomerAuth, (req, res) => {
  try { require('../lib/webpush').saveSubscription({ audience: 'customer', subject_id: req.clientId, subscription: (req.body || {}).subscription }); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/push/unsubscribe', requireCustomerAuth, (req, res) => {
  try { const ep = (req.body || {}).endpoint; if (ep) require('../lib/webpush').removeSubscription(ep); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// ── Init Customer Account ────────────────────────────────────────────────────────
// Called by admin to enable customer portal for a client
router.post('/init', (req, res) => {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin only' });
  }

  const { client_id, email, password } = req.body || {};
  if (!client_id || !email || !password) {
    return res.status(400).json({ error: 'client_id, email, password required' });
  }

  const client = db.prepare('SELECT id FROM clients WHERE id = ?').get(client_id);
  if (!client) return res.status(404).json({ error: 'Client not found' });

  try {
    db.prepare(`
      INSERT INTO client_users (client_id, email, password_hash, enabled)
      VALUES (?, ?, ?, 1)
      ON CONFLICT(email) DO UPDATE SET password_hash = excluded.password_hash
    `).run(client_id, email, hashPassword(password));

    res.json({ ok: true, message: 'Customer portal enabled' });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ── Admin: manage customer portal accounts ───────────────────────────────────
const staffAdmin = (req, res, next) => {
  try { if (require('../lib/access').userModules(req.user).is_admin) return next(); } catch (_) {}
  return res.status(403).json({ error: 'Admin only' });
};
/* Every client can use the portal by default, so the account list is now CLIENT-centric —
 * not a list of the legacy client_users rows, which the new login never creates (that screen
 * showed almost nothing while all 104 customers could sign in).
 *
 * Each row is a client: their login (account number), whether phone-login is available, the
 * on/off flag, and last login if a legacy row recorded one. `id` here is the CLIENT id, which
 * the toggle below expects.
 */
router.get('/accounts', staffAdmin, (req, res) => {
  try {
    const rows = db.prepare(`SELECT c.id, c.name AS client_name, c.account_no, c.contact, c.email,
        COALESCE(c.portal_access,1) AS enabled,
        (SELECT MAX(cu.last_login) FROM client_users cu WHERE cu.client_id=c.id) AS last_login
      FROM clients c ORDER BY c.name COLLATE NOCASE`).all();
    // Which mobiles resolve to exactly one client → phone-login works for those.
    const tally = {};
    rows.forEach(r => { const d = String(r.contact || '').replace(/\D/g, ''); if (d.length >= 10) { const t = d.slice(-10); tally[t] = (tally[t] || 0) + 1; } });
    res.json(rows.map(r => {
      const d = String(r.contact || '').replace(/\D/g, '');
      const t = d.length >= 10 ? d.slice(-10) : null;
      return {
        id: r.id, client_id: r.id, client_name: r.client_name, account_no: r.account_no,
        email: r.email, contact: r.contact || null, enabled: r.enabled ? 1 : 0, last_login: r.last_login || null,
        phone_login: t ? (tally[t] === 1) : false,
        phone_shared: t ? (tally[t] > 1) : false,
      };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/accounts/:id/reset', staffAdmin, (req, res) => {
  try {
    const { password } = req.body || {};
    if (!password || String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
    const r = db.prepare('UPDATE client_users SET password_hash=? WHERE id=?').run(hashPassword(password), req.params.id);
    if (!r.changes) return res.status(404).json({ error: 'Account not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Toggle a CLIENT's portal access (the id is a client id now, not a client_users id).
router.post('/accounts/:id/toggle', staffAdmin, (req, res) => {
  try {
    const c = db.prepare('SELECT COALESCE(portal_access,1) AS enabled FROM clients WHERE id=?').get(req.params.id);
    if (!c) return res.status(404).json({ error: 'Client not found' });
    const next = c.enabled ? 0 : 1;
    db.prepare('UPDATE clients SET portal_access=? WHERE id=?').run(next, req.params.id);
    res.json({ ok: true, enabled: next });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/accounts/:id', staffAdmin, (req, res) => {
  try { db.prepare('DELETE FROM client_users WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Change Password ──────────────────────────────────────────────────────────────
router.post('/change-password', requireCustomerAuth, (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (!new_password || String(new_password).length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters' });
  }

  const user = db.prepare('SELECT password_hash FROM client_users WHERE client_id = ?').get(req.clientId);
  if (!verifyPassword(current_password, user.password_hash || '')) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }

  db.prepare('UPDATE client_users SET password_hash = ? WHERE client_id = ?')
    .run(hashPassword(new_password), req.clientId);

  res.json({ ok: true, message: 'Password changed' });
});

// ── Pay Own Invoice Online (via the active gateway: PayMongo/Xendit) ───────────
router.post('/pay/:invoiceId', requireCustomerAuth, async (req, res) => {
  try {
    const inv = db.prepare('SELECT id, client_id, status FROM invoices WHERE id=?').get(req.params.invoiceId);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    if (inv.client_id !== req.clientId) return res.status(403).json({ error: 'Not your invoice' });
    // Use the gateway dispatcher (honors PAYMENT_PROVIDER: PayMongo, then Xendit)
    const { createCheckoutForInvoice } = require('../lib/paylink');
    const out = await createCheckoutForInvoice(inv.id);
    res.json({ ok: true, checkout_url: out.checkout_url });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;
module.exports.requireCustomerAuth = requireCustomerAuth;
