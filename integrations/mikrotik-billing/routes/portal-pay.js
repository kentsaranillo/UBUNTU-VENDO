'use strict';
/**
 * Non-Payment Redirect Portal.
 *
 * Overdue clients are switched (by jobEnforce) to a walled-garden PPPoE profile
 * that redirects their web traffic to this portal. Here they can pay by QR
 * (Xendit gateway) or upload proof of a manual payment. When a payment is
 * verified, lib/payments.markInvoicePaid restores the client to their plan.
 *
 * Public endpoints  → /api/portal/public/*   (no login; reached from the walled garden)
 * Admin endpoints   → /api/portal/admin/*     (staff/admin only)
 */
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { previewAdvancePayment, previewBalancePayment, verifyPaymentProof } = require('../lib/payments');
const { rateLimit } = require('../lib/ratelimit');

// ── Schema ─────────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS portal_config (
    id INTEGER PRIMARY KEY CHECK (id=1),
    portal_ip TEXT, portal_port INTEGER DEFAULT 3000,
    nonpay_profile TEXT DEFAULT 'non-payment',
    nonpay_rate TEXT DEFAULT '5M/5M',
    address_list TEXT DEFAULT 'nonpay',
    allowed_domains TEXT,
    message TEXT DEFAULT 'Your internet is limited because your account is overdue. Please settle your balance to restore full service.',
    updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS payment_proofs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER REFERENCES clients(id),
    invoice_id INTEGER REFERENCES invoices(id),
    amount REAL,
    method TEXT,
    reference TEXT,
    note TEXT,
    image TEXT,                       -- base64 data URL of the uploaded receipt
    status TEXT DEFAULT 'pending',    -- pending | verified | rejected
    created_at TEXT DEFAULT (datetime('now','localtime')),
    reviewed_by TEXT,
    reviewed_at TEXT
  );
`);
// The non-payment profile name lives on the router record (used by enforcement).
try { db.exec("ALTER TABLE mikrotik_routers ADD COLUMN nonpay_profile TEXT"); } catch (_) {}
// Opt-in: when enabled, a scheduled job maintains per-client web-proxy redirect
// rules on the router so overdue clients auto-pop the payment portal (HTTP).
try { db.exec("ALTER TABLE portal_config ADD COLUMN webproxy_enabled INTEGER DEFAULT 0"); } catch (_) {}
// Optional IP pool the non-payment PPP profile hands out (remote-address), so
// overdue clients land in a dedicated subnet. Empty = keep the profile's current pool.
try { db.exec("ALTER TABLE portal_config ADD COLUMN nonpay_pool TEXT"); } catch (_) {}
// Optional address range(s) for that pool (e.g. 10.10.0.2-10.10.0.254). When set,
// Apply creates/updates the pool on the router before wiring it to the profile.
try { db.exec("ALTER TABLE portal_config ADD COLUMN nonpay_pool_ranges TEXT"); } catch (_) {}

// Gateway hostnames the walled client must reach to LOAD the checkout page. This is a
// best-effort safety net only — it is NOT how a client completes payment. Enumerating
// every GCash/Maya/bank app + CDN + 3DS host is impossible (they rotate, and GCash now
// requires its own app), so the real coverage is the temporary `pay-window` full-access
// grant (see grantPayWindow) that opens when a client starts a payment. Keep these to
// bare hostnames only: MikroTik address-lists resolve an FQDN to its IPs and keep them
// updated, but CANNOT store wildcards (`*.foo.com`) — those just fail to add.
const PAYMONGO_DOMAINS = [
  'paymongo.com', 'api.paymongo.com', 'checkout.paymongo.com', 'pm.link',
];
const DEFAULT_DOMAINS = [
  // PayMongo (GCash/Maya/GrabPay/cards)
  ...PAYMONGO_DOMAINS,
  // Xendit
  'checkout.xendit.co', 'api.xendit.co',
  // e-wallet redirect targets used by both gateways
  'gcash.com', 'mynt.xyz', 'maya.ph', 'paymaya.com',
];

function getConfig() {
  let c = db.prepare('SELECT * FROM portal_config WHERE id=1').get();
  if (!c) {
    db.prepare('INSERT INTO portal_config (id, allowed_domains) VALUES (1, ?)').run(DEFAULT_DOMAINS.join('\n'));
    c = db.prepare('SELECT * FROM portal_config WHERE id=1').get();
  } else if (!/paymongo/i.test(c.allowed_domains || '')) {
    // Self-heal older configs that predate PayMongo support: append the domains.
    const merged = ((c.allowed_domains || '').trim() + '\n' + PAYMONGO_DOMAINS.join('\n')).replace(/^\n+/, '').trim();
    db.prepare('UPDATE portal_config SET allowed_domains=? WHERE id=1').run(merged);
    c.allowed_domains = merged;
  }
  // Strip wildcard entries (`*.foo.com`) that older configs saved — MikroTik can't store
  // them, so they only produced repeated "skipped" warnings on every Apply. The pay-window
  // grant is what actually lets clients pay, so nothing of value is lost by dropping them.
  if (c.allowed_domains && /(^|[\s,])\*/.test(c.allowed_domains)) {
    const cleaned = c.allowed_domains.split(/[\s,]+/).map(s => s.trim()).filter(d => d && !d.includes('*'));
    const joined = [...new Set(cleaned)].join('\n');
    db.prepare('UPDATE portal_config SET allowed_domains=? WHERE id=1').run(joined);
    c.allowed_domains = joined;
  }
  return c;
}
function clientDues(clientId) {
  const invs = db.prepare(`
    SELECT id, amount, due_date, status,
      (amount - (SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)) AS balance
    FROM invoices WHERE client_id=? AND status IN ('unpaid','partial')
      AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005 ORDER BY due_date`).all(clientId);
  const total = invs.reduce((s, i) => s + (i.balance || 0), 0);
  return { invoices: invs, total_due: +total.toFixed(2) };
}
// Account number shown to clients = "ACC" + last 6 digits of their mobile.
const acctNo = contact => { const d = String(contact || '').replace(/\D/g, ''); return d ? 'ACC' + d.slice(-6).padStart(6, '0') : null; };
function publicClient(c) {
  return { name: c.name, account: c.pppoe_username, account_no: c.account_no || acctNo(c.contact), status: c.status,
           plan: c.plan_id ? (db.prepare('SELECT name FROM plans WHERE id=?').get(c.plan_id) || {}).name : null };
}
// Recent payments for the client (for the pay-page history + status refresh).
function clientPayments(clientId) {
  try { return db.prepare(`SELECT amount,method,reference,date FROM (
      SELECT total_amount AS amount,method,reference,payment_date AS date,created_at AS sort_at,id AS sort_id
        FROM payment_batches WHERE client_id=? AND status='posted'
      UNION ALL
      SELECT amount,method,reference,date,COALESCE(date,'') AS sort_at,id AS sort_id
        FROM payments WHERE client_id=? AND batch_id IS NULL AND amount>0
    ) ORDER BY sort_at DESC,sort_id DESC LIMIT 8`).all(clientId, clientId); }
  catch (_) { return []; }
}
function latestAdvance(clientId) {
  try { return db.prepare(`SELECT total_amount,months_ahead,payment_date,coverage_start,coverage_end,final_next_due_date
    FROM payment_batches WHERE client_id=? AND status='posted' AND COALESCE(kind,'advance')!='balance_payment' ORDER BY id DESC LIMIT 1`).get(clientId) || null; }
  catch (_) { return null; }
}
function publicAdvance(p) {
  return {
    months_ahead: p.months_ahead,
    monthly_rate: p.client.monthly_rate,
    outstanding_total: p.outstanding_total,
    advance_total: p.advance_total,
    total_amount: p.total_amount,
    coverage_start: p.coverage_start,
    coverage_end: p.coverage_end,
    previous_next_due_date: p.previous_next_due_date,
    final_next_due_date: p.final_next_due_date,
  };
}
function publicBalance(p) {
  return {
    total_amount: p.total_amount,
    open_invoice_count: p.open_invoice_count,
    invoices: (p.invoices || []).map(row => ({
      invoice_id: row.invoice_id,
      due_date: row.due_date,
      remaining: row.remaining,
    })),
  };
}
// Resolve a client from a real customer-facing credential. Internal sequential
// client ids and short phone fragments are deliberately not accepted here: this
// is a public portal that exposes billing and payment history after lookup.
function findClientByAccount(q) {
  q = String(q || '').trim();
  if (!q) return null;
  const exact = db.prepare(`SELECT * FROM clients
    WHERE LOWER(COALESCE(pppoe_username,''))=LOWER(?) OR contact=? OR LOWER(COALESCE(account_no,''))=LOWER(?)`).all(q, q, q);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const digits = q.replace(/\D/g, '');
  const cands = db.prepare("SELECT * FROM clients WHERE contact IS NOT NULL AND contact != ''").all();
  let matches = [];
  if (/^ACC\d{6}$/i.test(q)) {
    matches = cands.filter(x => String(x.contact).replace(/\D/g, '').slice(-6).padStart(6, '0') === digits);
  } else if (/^[+()\d\s-]+$/.test(q) && digits.length >= 10) {
    matches = cands.filter(x => {
      const cd = String(x.contact).replace(/\D/g, '');
      return cd === digits || cd.slice(-10) === digits.slice(-10);
    });
  }
  return matches.length === 1 ? matches[0] : null;
}

function invoiceForClient(clientId, invoiceId) {
  const id = Number(invoiceId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return db.prepare('SELECT id,client_id,status FROM invoices WHERE id=? AND client_id=?').get(id, clientId) || null;
}
// Public company branding for the captive page (name / logo / support contact).
function publicBranding() {
  const get = k => { try { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r && r.value ? r.value : null; } catch (_) { return null; } };
  return { name: get('cp_name') || 'Your ISP', logo: get('logo') || null,
           support_phone: get('cp_phone') || get('cp_contact') || null, support_email: get('cp_email') || null };
}

// ═══ PUBLIC (overdue client, no login) ═══════════════════════════════════════════
// Look up the account by PPPoE username, contact number, or account id.
router.get('/public/lookup', rateLimit({ max: 30, windowMs: 10*60*1000, key: 'portal-lookup' }), (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.status(400).json({ error: 'Enter your account number, username or mobile number.' });
    const c = findClientByAccount(q);
    if (!c) return res.status(404).json({ error: 'Account not found. Check your account number, username or mobile.' });
    const cfg = getConfig();
    res.json({ client: publicClient(c), ...clientDues(c.id), payments: clientPayments(c.id), latest_advance: latestAdvance(c.id), message: cfg.message });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Best-effort: identify the caller by their source IP → active PPPoE session → client.
router.get('/public/whoami', async (req, res) => {
  try {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim().replace('::ffff:', '');
    const router_ = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 ORDER BY id LIMIT 1").get();
    if (!router_ || !ip) return res.json({ matched: false });
    // REST, not the binary API: this runs on every portal page load, and the binary API's
    // multi-second stalls on a busy router would leave the portal's auto-identify hanging.
    let name = null;
    try {
      const { restGet } = require('../lib/routeros');
      const active = await restGet({ host: router_.host, user: router_.username, password: router_.password, timeout: 5000 }, '/rest/ppp/active');
      const s = (Array.isArray(active) ? active : []).find(a => a.address === ip);
      if (s) name = s.name;
    } catch (_) {}
    if (!name) return res.json({ matched: false });
    const c = db.prepare('SELECT * FROM clients WHERE pppoe_username=?').get(name);
    if (!c) return res.json({ matched: false });
    const cfg = getConfig();
    res.json({ matched: true, client: publicClient(c), ...clientDues(c.id), payments: clientPayments(c.id), latest_advance: latestAdvance(c.id), message: cfg.message });
  } catch (e) { res.json({ matched: false }); }
});
// Grant the caller's PPPoE IP a temporary full-internet "payment window" so they can
// finish paying in the GCash/Maya/bank app (impossible to allow-list host-by-host).
// The address-list entry auto-expires after `timeout`, re-walling them. No-op if the
// caller isn't actually a walled client (their IP won't be in the non-payment list, but
// we grant regardless since this endpoint is only reachable from the portal they were
// redirected to). Best-effort: never blocks or fails the payment response.
async function grantPayWindow(req, minutes = 20) {
  try {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim().replace('::ffff:', '');
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return;
    const rt = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 ORDER BY id LIMIT 1").get();
    if (!rt) return;
    const { restGet, restAdd, restDelete } = require('../lib/routeros');
    const rs = { host: rt.host, user: rt.username, password: rt.password, timeout: 6000 };
    // Refresh: drop any existing entry for this IP, then add with a fresh timeout.
    const cur = (await restGet(rs, '/rest/ip/firewall/address-list')).filter(x => x.list === 'pay-window' && x.address === ip);
    for (const e of cur) { try { await restDelete(rs, '/rest/ip/firewall/address-list', e['.id']); } catch (_) {} }
    await restAdd(rs, '/rest/ip/firewall/address-list', { list: 'pay-window', address: ip, timeout: minutes + 'm', comment: 'temp full access to complete payment' });
  } catch (_) { /* best-effort */ }
}
// Generate a Xendit QR / checkout link for a specific unpaid invoice.
router.post('/public/paylink', rateLimit({ max: 20, windowMs: 10*60*1000, key: 'paylink' }), async (req, res) => {
  try {
    const { invoice_id, account } = req.body || {};
    const c = findClientByAccount(account);
    if (!c) return res.status(404).json({ error: 'Account not found' });
    const inv = invoiceForClient(c.id, invoice_id);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    if (inv.status === 'paid') return res.status(400).json({ error: 'This invoice is already paid.' });
    const { createCheckoutForInvoice } = require('../lib/paylink');
    const out = await createCheckoutForInvoice(invoice_id);
    await grantPayWindow(req);   // open a 20-min window so the payment app can reach its servers
    res.json({ checkout_url: out.checkout_url });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Preview and start an online advance payment. The typed account credential is
// resolved again on every call; the browser cannot choose a raw client id.
router.get('/public/advance-preview', rateLimit({ max: 40, windowMs: 10*60*1000, key: 'advance-preview' }), (req, res) => {
  try {
    const c = findClientByAccount(req.query.q || req.query.account);
    if (!c) return res.status(404).json({ error: 'Account not found' });
    res.json(publicAdvance(previewAdvancePayment(c.id, req.query.months)));
  } catch (e) { res.status(e.status || 500).json({ error: e.message, current_total: e.current_total }); }
});
// Generate a dynamic QR Ph Payment Intent and return its image for immediate
// rendering on /pay. No billing rows are posted until PayMongo confirms payment.
router.post('/public/advance-qrph', rateLimit({ max: 20, windowMs: 10*60*1000, key: 'advance-qrph' }), async (req, res) => {
  try {
    const body = req.body || {};
    if (body.client_id != null) return res.status(400).json({ error: 'Use the subscriber account credential, not a client id.' });
    const account = String(body.account || body.q || '').trim();
    const c = findClientByAccount(account);
    if (!c) return res.status(404).json({ error: 'Account not found' });
    const preview = previewAdvancePayment(c.id, body.months);
    const expected = Number(body.expected_total);
    if (!Number.isFinite(expected) || Math.abs(preview.total_amount - expected) > 0.005)
      return res.status(409).json({ error: 'Payment total changed. Review the refreshed amount before continuing.', current_total: preview.total_amount });
    const out = await require('../routes/paymongo').createQrPhForAdvance(preview);
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message, current_total: e.current_total }); }
});
router.post('/public/advance-paylink', rateLimit({ max: 20, windowMs: 10*60*1000, key: 'advance-paylink' }), async (req, res) => {
  try {
    const body = req.body || {};
    const c = findClientByAccount(body.account || body.q);
    if (!c) return res.status(404).json({ error: 'Account not found' });
    const preview = previewAdvancePayment(c.id, body.months);
    const expected = Number(body.expected_total);
    if (!Number.isFinite(expected) || Math.abs(preview.total_amount - expected) > 0.005)
      return res.status(409).json({ error: 'Payment total changed. Review the refreshed amount before continuing.', current_total: preview.total_amount });
    const out = await require('../lib/paylink').createCheckoutForAdvance(preview);
    await grantPayWindow(req);
    res.json({ checkout_url: out.checkout_url, reused: !!out.reused, preview: publicAdvance(preview) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message, current_total: e.current_total }); }
});

// Pay the account's exact aggregate open-invoice balance. These endpoints never
// accept a raw client id and require the browser's displayed total, preventing a
// stale page from silently creating a checkout for a changed amount.
router.post('/public/balance-qrph', rateLimit({ max: 20, windowMs: 10*60*1000, key: 'balance-qrph' }), async (req, res) => {
  try {
    const body = req.body || {};
    if (body.client_id != null) return res.status(400).json({ error: 'Use the subscriber account credential, not a client id.' });
    const c = findClientByAccount(body.account || body.q);
    if (!c) return res.status(404).json({ error: 'Account not found' });
    const preview = previewBalancePayment(c.id);
    const expected = Number(body.expected_total);
    if (!Number.isFinite(expected) || Math.abs(preview.total_amount - expected) > 0.005)
      return res.status(409).json({ error: 'Payment total changed. Review the refreshed amount before continuing.', current_total: preview.total_amount });
    const out = await require('../routes/paymongo').createQrPhForBalance(preview);
    // Deliberately no pay-window grant: this endpoint is called automatically to
    // render an inline QR and must not grant full internet before user intent.
    res.json({ ...out, preview: publicBalance(preview) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message, current_total: e.current_total }); }
});

router.post('/public/balance-paylink', rateLimit({ max: 20, windowMs: 10*60*1000, key: 'balance-paylink' }), async (req, res) => {
  try {
    const body = req.body || {};
    if (body.client_id != null) return res.status(400).json({ error: 'Use the subscriber account credential, not a client id.' });
    const c = findClientByAccount(body.account || body.q);
    if (!c) return res.status(404).json({ error: 'Account not found' });
    const preview = previewBalancePayment(c.id);
    const expected = Number(body.expected_total);
    if (!Number.isFinite(expected) || Math.abs(preview.total_amount - expected) > 0.005)
      return res.status(409).json({ error: 'Payment total changed. Review the refreshed amount before continuing.', current_total: preview.total_amount });
    const out = await require('../lib/paylink').createCheckoutForBalance(preview);
    await grantPayWindow(req);
    res.json({ checkout_url: out.checkout_url, reused: !!out.reused, preview: publicBalance(preview) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message, current_total: e.current_total }); }
});

// Native QR Ph — returns an EMV QR (image and/or raw) to render inline.
router.post('/public/qrph', rateLimit({ max: 20, windowMs: 10*60*1000, key: 'qrph' }), async (req, res) => {
  try {
    const { invoice_id, account } = req.body || {};
    const c = findClientByAccount(account);
    if (!c) return res.status(404).json({ error: 'Account not found' });
    const inv = invoiceForClient(c.id, invoice_id);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    if (inv.status === 'paid') return res.status(400).json({ error: 'This invoice is already paid.' });
    const out = await require('../routes/paymongo').createQrPhForInvoice(invoice_id);
    await grantPayWindow(req);   // QR Ph is scanned by a wallet/bank app that needs internet — open the window
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// Poll a QR Ph intent for instant confirmation (reconciles on success).
router.get('/public/qrph-status', rateLimit({ max: 180, windowMs: 10*60*1000, key: 'qrph-status' }), async (req, res) => {
  try { res.json(await require('../routes/paymongo').checkQrPhIntent(req.query.intent)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// Create a support ticket from the payment portal (links to the client if known).
router.post('/public/support-ticket', rateLimit({ max: 5, windowMs: 10*60*1000, key: 'ticket', message: 'Too many support requests. Please wait a few minutes.' }), (req, res) => {
  try {
    const { account, subject, message } = req.body || {};
    const desc = String(message || '').trim().slice(0, 2000);
    if (!desc) return res.status(400).json({ error: 'Please describe your concern.' });
    const c = findClientByAccount(account);
    const subj = (String(subject || '').trim() || ('Support request' + (c ? ' — ' + c.name : ''))).slice(0, 200);
    const r = db.prepare("INSERT INTO tickets (client_id, subject, description, type, priority, status) VALUES (?,?,?,?,?,?)")
      .run(c ? c.id : null, subj, desc, 'support', 'normal', 'open');
    res.json({ ok: true, id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Upload proof of a manual payment (image as base64 data URL).
// Body is already parsed by the global express.json (10mb) in server.js.
router.post('/public/proof', rateLimit({ max: 10, windowMs: 10*60*1000, key: 'payment-proof' }), (req, res) => {
  try {
    const { account, invoice_id, amount, method, reference, note, image } = req.body || {};
    const c = findClientByAccount(account);
    if (!c) return res.status(404).json({ error: 'Account not found' });
    const paidAmount = Number(amount);
    if (!Number.isFinite(paidAmount) || paidAmount <= 0) return res.status(400).json({ error: 'Enter the amount you paid.' });
    if (invoice_id && !invoiceForClient(c.id, invoice_id))
      return res.status(400).json({ error: 'The selected invoice does not belong to this account.' });
    if (!image) return res.status(400).json({ error: 'Attach a photo/screenshot of your payment.' });
    const r = db.prepare(`INSERT INTO payment_proofs (client_id,invoice_id,amount,method,reference,note,image,status)
      VALUES (?,?,?,?,?,?,?, 'pending')`).run(c.id, invoice_id || null, paidAmount, method || 'manual', reference || null, note || null, image);
    res.json({ ok: true, id: r.lastInsertRowid, message: 'Thank you! Your payment is being verified. Service is restored once confirmed.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Company branding for the captive page (public, no login).
router.get('/public/branding', (req, res) => {
  try { res.json(publicBranding()); } catch (_) { res.json({ name: 'Your ISP' }); }
});
// Public, deliberately narrow plan catalogue for the marketing landing page.
// Never return router profile names, internal IDs, client counts, or operational data.
router.get('/public/plans', rateLimit({ max: 120, windowMs: 10*60*1000, key: 'public-plans' }), (_req, res) => {
  try {
    const plans = db.prepare(`SELECT name, speed_down, speed_up, price, billing_cycle, description
      FROM plans WHERE price > 0 ORDER BY price, speed_down, name LIMIT 12`).all();
    res.json(plans.map(p => ({
      name: p.name,
      speed_down: Number(p.speed_down) || 0,
      speed_up: Number(p.speed_up) || 0,
      price: Number(p.price) || 0,
      billing_cycle: p.billing_cycle || 'monthly',
      description: /^imported$/i.test(String(p.description || '').trim()) ? null : (p.description || null),
    })));
  } catch (e) { res.status(500).json({ error: 'Plans are temporarily unavailable.' }); }
});
// Restore status — the client polls this after paying to see if service is back.
router.get('/public/status', rateLimit({ max: 120, windowMs: 10*60*1000, key: 'portal-status' }), (req, res) => {
  try {
    const c = findClientByAccount(req.query.q || req.query.account);
    if (!c) return res.status(404).json({ error: 'Account not found' });
    const dues = clientDues(c.id);
    // Once the balance is cleared the client is considered settled/restored — the
    // status field may lag behind the payment, so don't gate on it here.
    const restored = dues.total_due <= 0.005;
    res.json({ client: publicClient(c), ...dues, payments: clientPayments(c.id), latest_advance: latestAdvance(c.id), restored });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══ ADMIN ═══════════════════════════════════════════════════════════════════════
function admin(req, res, next) {
  if (!req.user || (req.user.role !== 'admin' && req.user.role !== 'accounting')) return res.status(403).json({ error: 'Admin only' });
  next();
}
router.get('/admin/config', admin, (req, res) => res.json(getConfig()));
router.put('/admin/config', admin, (req, res) => {
  try {
    const b = req.body || {};
    getConfig();
    db.prepare(`UPDATE portal_config SET portal_ip=?, portal_port=?, nonpay_profile=?, nonpay_rate=?, address_list=?, allowed_domains=?, message=?, webproxy_enabled=?, nonpay_pool=?, nonpay_pool_ranges=?, updated_at=datetime('now','localtime') WHERE id=1`)
      .run(b.portal_ip || null, +b.portal_port || 3000, b.nonpay_profile || 'non-payment', b.nonpay_rate || '5M/5M',
           b.address_list || 'nonpay', b.allowed_domains || DEFAULT_DOMAINS.join('\n'), b.message || null,
           b.webproxy_enabled ? 1 : 0, (b.nonpay_pool && String(b.nonpay_pool).trim()) || null,
           (b.nonpay_pool_ranges && String(b.nonpay_pool_ranges).trim()) || null);
    global.__captiveCacheBust = Date.now();   // invalidate server.js captive redirect cache
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Build the RouterOS walled-garden commands from the config.
function buildRouterConfig(c) {
  const ip = c.portal_ip || '<PORTAL-SERVER-IP>';
  const port = c.portal_port || 3000;
  const prof = c.nonpay_profile || 'non-payment';
  const list = c.address_list || 'nonpay';
  const rate = c.nonpay_rate || '5M/5M';
  const pool = (c.nonpay_pool && String(c.nonpay_pool).trim()) || '';
  const ranges = (c.nonpay_pool_ranges && String(c.nonpay_pool_ranges).trim()) || '';
  const poolPart = pool ? ` remote-address=${pool}` : '';
  const domains = String(c.allowed_domains || '').split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
  const lines = [
    '# ── MikroTik walled-garden for overdue (non-payment) PPPoE clients ──',
    ...(pool && ranges ? [
      '# 0) IP pool that the non-payment profile hands out',
      `/ip pool add name=${pool} ranges=${ranges}`,
      '',
    ] : []),
    '# 1) Non-payment PPP profile: limited speed' + (pool ? ', hands out IPs from pool "' + pool + '"' : '') + ', tags the client IP into address-list "' + list + '"',
    `/ppp profile add name="${prof}" rate-limit=${rate} address-list=${list}${poolPart} comment="overdue redirect (billing)"`,
    '',
    '# 2) Redirect their web (HTTP :80) to the payment portal',
    `/ip firewall nat add chain=dstnat src-address-list=${list} protocol=tcp dst-port=80 action=dst-nat to-addresses=${ip} to-ports=${port} comment="nonpay portal redirect"`,
    '',
    '# 3) Force DNS through the router so names always resolve (needed for the portal to load',
    "#    and for the OS captive-portal popup to fire — even on devices that use DNS-over-HTTPS).",
    `/ip firewall nat add chain=dstnat src-address-list=${list} protocol=udp dst-port=53 action=redirect to-ports=53 comment="nonpay DNS redirect"`,
    `/ip firewall nat add chain=dstnat src-address-list=${list} protocol=tcp dst-port=53 action=redirect to-ports=53 comment="nonpay DNS redirect tcp"`,
    '#    (requires: /ip dns set allow-remote-requests=yes)',
    '',
    '# 4) Walled garden: allow portal + DNS + gateways, REJECT https fast, then drop the rest.',
    "#    ORDER MATTERS (first match wins) — allows first, the drop LAST.",
    ...domains.map(d => `/ip firewall address-list add list=pay-gw address=${d} comment="payment gateway"`),
    `/ip firewall filter add chain=forward src-address-list=${list} dst-address=${ip} action=accept comment="nonpay allow portal"`,
    `/ip firewall filter add chain=forward src-address-list=${list} protocol=udp dst-port=53 action=accept comment="nonpay allow DNS"`,
    `/ip firewall filter add chain=forward src-address-list=${list} protocol=tcp dst-port=53 action=accept comment="nonpay allow DNS tcp"`,
    `/ip firewall filter add chain=forward src-address-list=${list} dst-address-list=pay-gw action=accept comment="nonpay allow gateways"`,
    '# Temporary full-access window: the portal drops a paying client IP into "pay-window"',
    '# (with a 20-min auto-timeout) so they can finish paying in the GCash/Maya/bank app, which',
    '# hits far too many rotating hosts to allow-list. It expires by itself and re-walls them.',
    `/ip firewall filter add chain=forward src-address-list=pay-window action=accept comment="nonpay pay window"`,
    '# Reject https with a TCP reset (NOT drop) so the phone stops waiting on it and runs its',
    "# HTTP captive-check instead — that's what makes the 'Sign in to network' popup appear.",
    `/ip firewall filter add chain=forward src-address-list=${list} protocol=tcp dst-port=443 action=reject reject-with=tcp-reset comment="nonpay reject https"`,
    `/ip firewall filter add chain=forward src-address-list=${list} action=drop comment="nonpay block the rest"`,
  ];
  return lines.join('\n');
}
router.post('/admin/generate', admin, (req, res) => res.json({ config: buildRouterConfig(getConfig()) }));
// Apply the profile + firewall rules to the live router.
router.post('/admin/apply', admin, async (req, res) => {
  try {
    const c = getConfig();
    if (!c.portal_ip) return res.status(400).json({ error: 'Set the portal server IP first.' });
    const rt = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 ORDER BY id LIMIT 1").get();
    if (!rt) return res.status(400).json({ error: 'No enabled router configured' });
    // REST, not the binary API: the binary API on this busy router stalled and silently
    // failed every earlier Apply. REST is reliable. RouterOS identifies rows by '.id';
    // create = PUT, update = PATCH .id, delete = DELETE .id.
    const { restGet, restAdd, restSet, restDelete } = require('../lib/routeros');
    const rs = { host: rt.host, user: rt.username, password: rt.password, timeout: 10000 };
    const list = c.address_list || 'nonpay', prof = c.nonpay_profile || 'non-payment';
    const ip = c.portal_ip, port = c.portal_port || 3000, rate = c.nonpay_rate || '5M/5M';
    const pool = (c.nonpay_pool && String(c.nonpay_pool).trim()) || '';
    const ranges = (c.nonpay_pool_ranges && String(c.nonpay_pool_ranges).trim()) || '';
    const domains = String(c.allowed_domains || '').split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
    const done = [], warn = [];
    // IP pool (create or update its ranges) — only when both name + ranges are set
    if (pool && ranges) {
      const pools = await restGet(rs, '/rest/ip/pool');
      const exPool = (pools || []).find(p => p.name === pool);
      if (exPool) { await restSet(rs, '/rest/ip/pool', exPool['.id'], { ranges }); done.push('pool "' + pool + '" ranges updated'); }
      else { await restAdd(rs, '/rest/ip/pool', { name: pool, ranges }); done.push('pool "' + pool + '" created (' + ranges + ')'); }
    }
    // profile (add or update)
    const profs = await restGet(rs, '/rest/ppp/profile');
    const matchingProfiles = (profs || []).filter(p => String(p.name || '').toLowerCase() === prof.toLowerCase());
    const existing = matchingProfiles.find(p => p.name === prof);
    const pParams = { name: prof, 'rate-limit': rate, 'address-list': list };
    if (pool) pParams['remote-address'] = pool;
    if (existing) { await restSet(rs, '/rest/ppp/profile', existing['.id'], pParams); done.push('profile updated'); }
    else { await restAdd(rs, '/rest/ppp/profile', pParams); done.push('profile created'); }
    // RouterOS profile names are case-sensitive. Older installations can therefore
    // contain both `NON-PAYMENT` and `non-payment`; leaving a legacy alias without
    // the address-list makes any client assigned to it bypass every captive rule.
    // Keep aliases aligned without renaming them (renaming would collide with the
    // configured profile and fail the entire Apply operation).
    for (const alias of matchingProfiles) {
      if (alias === existing) continue;
      const aliasParams = { 'rate-limit': rate, 'address-list': list };
      if (pool) aliasParams['remote-address'] = pool;
      await restSet(rs, '/rest/ppp/profile', alias['.id'], aliasParams);
      done.push('legacy profile "' + alias.name + '" aligned');
    }
    // NAT rules (idempotent by comment):
    //  · port 80  → dst-nat to the portal (the captive-portal HTTP probe hits this → the
    //               phone's "Sign in to network" popup fires).
    //  · port 53  → redirect to the router's own DNS. Walled clients must be able to resolve
    //               names or the portal never loads and the OS just says "no internet".
    //               Redirecting to the router (allow-remote-requests is on; input chain is
    //               default-accept) guarantees resolution even when a device's DNS-over-HTTPS
    //               is blocked by the drop rule and it falls back to plain port-53 DNS.
    const nats = await restGet(rs, '/rest/ip/firewall/nat');
    const natComments = new Set((nats || []).map(n => n.comment || ''));
    const ensureNat = async (rule, cm) => { if (!natComments.has(cm)) { await restAdd(rs, '/rest/ip/firewall/nat', { ...rule, comment: cm }); done.push(cm + ' added'); } else done.push(cm + ' exists'); };
    await ensureNat({ chain: 'dstnat', 'src-address-list': list, protocol: 'tcp', 'dst-port': '80', action: 'dst-nat', 'to-addresses': ip, 'to-ports': String(port) }, 'nonpay portal redirect');
    await ensureNat({ chain: 'dstnat', 'src-address-list': list, protocol: 'udp', 'dst-port': '53', action: 'redirect', 'to-ports': '53' }, 'nonpay DNS redirect');
    await ensureNat({ chain: 'dstnat', 'src-address-list': list, protocol: 'tcp', 'dst-port': '53', action: 'redirect', 'to-ports': '53' }, 'nonpay DNS redirect tcp');
    // gateway allow-list (idempotent). MikroTik address-lists cannot hold wildcard DNS
    // names (*.foo.com) — those are skipped and reported; use the specific hostnames.
    const gwExisting = new Set(((await restGet(rs, '/rest/ip/firewall/address-list')) || []).filter(x => x.list === 'pay-gw').map(x => x.address));
    for (const d of domains) {
      if (gwExisting.has(d)) continue;
      try { await restAdd(rs, '/rest/ip/firewall/address-list', { list: 'pay-gw', address: d, comment: 'payment gateway' }); }
      catch (e) { if (d.includes('*')) warn.push('skipped wildcard ' + d + " — MikroTik can't match wildcards; use the specific hostname. (You don't need a complete list: a client who starts a payment gets 20 min of full access via the pay-window.)"); else warn.push('gw ' + d + ': ' + e.message); }
    }
    // Filter rules — REBUILD, never append. Order is decisive (first match wins): a
    // 'nonpay block the rest' drop sitting ABOVE the allow rules black-holes the portal,
    // DNS and gateways too, so the client gets "no internet" and the page never loads.
    // Remove every nonpay rule, then re-add allow-first / drop-last as one ordered block.
    const NONPAY_RULES = ['nonpay allow portal', 'nonpay allow DNS', 'nonpay allow DNS tcp', 'nonpay allow gateways', 'nonpay pay window', 'nonpay reject https', 'nonpay block the rest'];
    const fwd = ((await restGet(rs, '/rest/ip/firewall/filter')) || []).filter(f => f.chain === 'forward');
    let removed = 0;
    for (const f of fwd) if (NONPAY_RULES.includes(f.comment || '')) { try { await restDelete(rs, '/rest/ip/firewall/filter', f['.id']); removed++; } catch (_) {} }
    if (removed) done.push('cleared ' + removed + ' old filter rule(s)');
    const addF = async (params, cm) => { await restAdd(rs, '/rest/ip/firewall/filter', { ...params, comment: cm }); done.push(cm); };
    await addF({ chain: 'forward', 'src-address-list': list, 'dst-address': ip, action: 'accept' }, 'nonpay allow portal');
    await addF({ chain: 'forward', 'src-address-list': list, protocol: 'udp', 'dst-port': '53', action: 'accept' }, 'nonpay allow DNS');
    await addF({ chain: 'forward', 'src-address-list': list, protocol: 'tcp', 'dst-port': '53', action: 'accept' }, 'nonpay allow DNS tcp');
    await addF({ chain: 'forward', 'src-address-list': list, 'dst-address-list': 'pay-gw', action: 'accept' }, 'nonpay allow gateways');
    // Temporary full-access window for a client actively completing payment. Enumerating
    // every GCash/Maya/bank app + CDN host is impossible (they rotate and GCash now requires
    // its own app), so instead: when a walled client starts a payment the portal drops their
    // IP into the `pay-window` list with a 20-min auto-timeout, and this rule gives that list
    // full internet just long enough to finish paying in any app. It expires by itself.
    await addF({ chain: 'forward', 'src-address-list': 'pay-window', action: 'accept' }, 'nonpay pay window');
    // Reject HTTPS with a TCP reset, BEFORE the catch-all drop. A dropped 443 connection
    // hangs, so the device's HTTPS connectivity probe stalls and the OS often gives up
    // before it ever runs the HTTP probe that triggers the captive-portal popup. An instant
    // reset makes HTTPS fail fast → the device falls straight through to the HTTP probe,
    // which we redirect to /pay → the "Sign in to network" popup fires.
    await addF({ chain: 'forward', 'src-address-list': list, protocol: 'tcp', 'dst-port': '443', action: 'reject', 'reject-with': 'tcp-reset' }, 'nonpay reject https');
    await addF({ chain: 'forward', 'src-address-list': list, action: 'drop' }, 'nonpay block the rest');
    // save the profile name onto the router record so enforcement uses it
    try { db.prepare('UPDATE mikrotik_routers SET nonpay_profile=? WHERE id=?').run(prof, rt.id); } catch (_) {}
    res.json({ ok: true, applied: done, warnings: warn });
  } catch (e) { res.status(502).json({ error: 'Router: ' + e.message }); }
});

// Walled-garden health check: verifies the router is reachable, the non-payment
// profile exists, the redirect NAT rule is present, and the portal answers —
// plus how many clients are currently walled. Powers the status banner + Test.
router.get('/admin/walled-status', admin, async (req, res) => {
  const c = getConfig();
  const walled_now = (() => { try { return db.prepare("SELECT COUNT(*) n FROM clients WHERE status='non-payment'").get().n; } catch (_) { return 0; } })();
  const rt = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 ORDER BY id LIMIT 1").get();
  const ip = c.portal_ip, port = c.portal_port || 3000;
  const checks = [];
  // Portal self-check (does the app answer on its own port?)
  const appPort = parseInt(process.env.PORT, 10) || 3000;
  let portalOk = false;
  try {
    portalOk = await new Promise(resolve => {
      const http = require('http');
      const rq = http.get({ host: '127.0.0.1', port: appPort, path: '/api/portal/public/branding', timeout: 3000 }, r => { r.resume(); resolve(r.statusCode > 0 && r.statusCode < 500); });
      rq.on('error', () => resolve(false)); rq.on('timeout', () => { rq.destroy(); resolve(false); });
    });
  } catch (_) { portalOk = false; }

  if (!rt) {
    checks.push({ key: 'router', label: 'Router configured', ok: false, detail: 'No enabled router' });
    checks.push({ key: 'portal', label: 'Portal reachable', ok: portalOk, detail: portalOk ? 'app responding on :' + appPort : 'no response' });
    return res.json({ configured: !!ip, active: false, checks, walled_now });
  }
  const npProf = rt.nonpay_profile || c.nonpay_profile || 'non-payment';
  const list = c.address_list || 'nonpay';
  let reachable = false, profileOk = false, natOk = false, natDetail = 'not found', rerr = null;
  let dropOk = false, dropDetail = 'not found';   // the rule that actually walls clients in
  try {
    // REST, not the binary API: on a busy router the binary API stalls for many seconds
    // (that was the "Checking router & portal…" hang). REST answers promptly. Each GET
    // fetches a small menu and we match in JS — REST handles full-table reads fine here.
    const { restGet } = require('../lib/routeros');
    const rs = { host: rt.host, user: rt.username, password: rt.password, timeout: 8000 };
    const profs = await restGet(rs, '/rest/ppp/profile');
    reachable = true;   // first successful REST call proves reachability
    profileOk = Array.isArray(profs) && profs.some(p => p.name === npProf);
    const nats = await restGet(rs, '/rest/ip/firewall/nat');
    const nat = (Array.isArray(nats) ? nats : []).find(n => (n.comment || '') === 'nonpay portal redirect' ||
      (n.action === 'dst-nat' && n['to-addresses'] === ip && String(n['to-ports']) === String(port)));
    natOk = !!nat;
    if (nat) natDetail = (nat.action || '') + ' → ' + (nat['to-addresses'] || '') + ':' + (nat['to-ports'] || '') + ' · ' + (nat.bytes || '0') + ' bytes';
    // The DROP is what makes it a walled garden. Without it, overdue clients keep full
    // HTTPS internet and the port-80 redirect almost never fires — the portal never
    // appears. This check exists because that exact gap silently passed every other
    // check (profile+NAT+portal all green) while clients browsed normally.
    const fwd = (await restGet(rs, '/rest/ip/firewall/filter')).filter(f => f.chain === 'forward');
    const drop = fwd.find(f => (f.comment || '') === 'nonpay block the rest' ||
      (f.action === 'drop' && (f['src-address-list'] || '') === list && !f['dst-port'] && !f['dst-address']));
    dropOk = !!(drop && drop.disabled !== 'true');
    if (drop) {
      // Also confirm the DROP is not sitting ABOVE the portal allow (which would black-hole
      // the portal too). Both must be present and the portal-allow must come first.
      const allowIdx = fwd.findIndex(f => (f.comment || '') === 'nonpay allow portal');
      const dropIdx = fwd.findIndex(f => f === drop);
      const misordered = allowIdx === -1 || allowIdx > dropIdx;
      dropOk = dropOk && !misordered;
      dropDetail = drop.disabled === 'true' ? 'present but DISABLED'
        : misordered ? 'DROP is above the allow rules — run Apply to reorder'
        : ('drop ' + list + ' · ' + (drop.bytes || '0') + ' bytes');
    }
  } catch (e) { rerr = e.message; }
  try { if (reachable) db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(rt.id); } catch (_) {}

  checks.push({ key: 'router', label: 'Router reachable', ok: reachable, detail: reachable ? rt.host : ('cannot connect' + (rerr ? ' — ' + rerr : '')) });
  checks.push({ key: 'profile', label: 'Non-payment profile "' + npProf + '" exists', ok: profileOk, detail: reachable ? (profileOk ? 'found on router' : 'missing — run Apply/Sync') : 'router offline' });
  checks.push({ key: 'natrule', label: 'Redirect rule → ' + (ip || '?') + ':' + port, ok: natOk, detail: reachable ? natDetail : 'router offline' });
  checks.push({ key: 'blockrule', label: 'Walled-garden block rule (drops non-payment traffic)', ok: dropOk, detail: reachable ? (dropOk ? dropDetail : 'MISSING — clients keep full internet; run Apply') : 'router offline' });
  checks.push({ key: 'portal', label: 'Portal reachable', ok: portalOk, detail: portalOk ? 'app responding on :' + appPort : 'no response on :' + appPort });

  const active = reachable && profileOk && natOk && dropOk && portalOk;
  res.json({ configured: !!ip, active, router: { name: rt.name, host: rt.host }, nonpay_profile: npProf, address_list: c.address_list, walled_now, checks });
});

// NOTE: the MikroTik web-proxy captive-redirect path was removed (RouterOS v7
// dropped `redirect-to` on /ip proxy access). The portal now relies on firewall
// dst-nat + the app's captive middleware (see server.js). Kept below only the
// unrelated proofs endpoints.
/* removed: buildWebProxyConfig + /admin/generate-webproxy + /admin/apply-webproxy + /admin/webproxy-status
// Read-only diagnostic: is the web-proxy captive redirect actually in place, and
// is a given client (?user=) tagged into the non-payment address-list right now?
router.get('/admin/webproxy-status', admin, async (req, res) => {
  try {
    const c = getConfig();
    const rt = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 ORDER BY id LIMIT 1").get();
    if (!rt) return res.status(400).json({ error: 'No enabled router configured' });
    const { withClient } = require('../lib/routeros');
    const list = c.address_list || 'nonpay';
    const user = String(req.query.user || '').trim();
    let proxy = null, access = [], nat = [], addrs = [], session = null;
    await withClient({ host: rt.host, port: rt.port, user: rt.username, password: rt.password, timeout: 12000 }, async cl => {
      proxy = (await cl.write('/ip/proxy/print'))[0] || null;
      access = await cl.write('/ip/proxy/access/print');
      nat = (await cl.write('/ip/firewall/nat/print')).filter(n => /nonpay/i.test(n.comment || ''));
      addrs = await cl.write('/ip/firewall/address-list/print', {}, ['?list=' + list]);
      if (user) { const a = await cl.write('/ppp/active/print', {}, ['?name=' + user]); session = a[0] || null; }
    });
    const tagged = session ? addrs.some(a => a.address === session.address) : null;
    res.json({
      proxy_enabled: proxy ? proxy.enabled : null, proxy_port: proxy ? proxy.port : null,
      access, nonpay_nat: nat, nonpay_list: list, nonpay_addresses: addrs.map(a => a.address),
      session: session ? { name: session.name, address: session.address } : null,
      client_ip_in_nonpay_list: tagged
    });
  } catch (e) { res.status(502).json({ error: 'Router: ' + e.message }); }
});
*/

// Pending proofs review
router.get('/admin/proofs', admin, (req, res) => {
  try {
    const status = req.query.status || 'pending';
    res.json(db.prepare(`
      SELECT p.*, c.name AS client_name, c.pppoe_username, c.contact AS client_contact, c.status AS client_status
      FROM payment_proofs p LEFT JOIN clients c ON p.client_id=c.id
      WHERE p.status=? ORDER BY p.created_at DESC LIMIT 200`).all(status));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/admin/proofs/:id/verify', admin, (req, res) => {
  try {
    res.json(verifyPaymentProof(req.params.id, { actor: (req.user && req.user.username) || 'admin' }));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.post('/admin/proofs/:id/reject', admin, (req, res) => {
  try {
    const reason = (req.body && req.body.reason) ? String(req.body.reason).trim() : null;
    db.prepare("UPDATE payment_proofs SET status='rejected', note=COALESCE(?,note), reviewed_by=?, reviewed_at=datetime('now','localtime') WHERE id=?")
      .run(reason ? ('Rejected: ' + reason) : null, (req.user && req.user.username) || 'admin', req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
