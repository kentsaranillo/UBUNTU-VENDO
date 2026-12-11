'use strict';
/**
 * Payment Collection Agent portal — a "bayad center" channel at /collect.
 *
 * A collection agent (a partner outlet, a field collector) logs in with their random 6-digit
 * portal ID, looks up any client, and records the cash they just took over the counter — which
 * marks the client's invoice paid through the SAME shared flow the office uses
 * (lib/payments.markInvoicePaid): the payment is recorded, the client's due date advances, and a
 * walled-garden client is restored to their plan automatically. The agent can also hand the client
 * an online pay link instead. Every collection is logged and tagged to the agent, and a per-agent
 * commission accrues (percent of the amount, or a flat fee per collection) for the office to settle.
 *
 * Money-flow note: recording a collection settles the CLIENT's obligation immediately (service comes
 * back on). The cash is then with the agent, who remits it to the office; commission is tracked
 * separately here and, like all commissions in this app, never posts to the journal. The client
 * payment itself flows to the ledger via the normal payments → Ledger Income Sync path.
 *
 * Tokens are signed with the same persisted secret as staff sessions, namespaced 'ca' so they can
 * never pass as staff, customer, partner, employee or reseller tokens. Account management lives
 * under /accounts and requires a staff session (invoices-module write) — those paths fall through
 * to staff auth.
 */
const express = require('express');
const crypto  = require('crypto');
const router  = express.Router();
const db      = require('../db/database');
const { sessionSecret } = require('../lib/auth');
const { rateLimit } = require('../lib/ratelimit');
const portalid = require('../lib/portalid');
const { markInvoicePaid } = require('../lib/payments');
const { localDateStr } = require('../lib/dates');   // dates are LOCAL time throughout this app
const { setSessionCookie, clearSessionCookie } = require('../lib/session-cookie');

const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const f2 = v => parseFloat((+v || 0).toFixed(2));

// ── schema (idempotent) ─────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS collection_agents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    contact TEXT,
    portal_id TEXT,
    commission_type TEXT DEFAULT 'percent',   -- 'percent' (of amount) | 'flat' (per collection)
    commission_rate REAL DEFAULT 0,
    enabled INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  -- Cash the agent has actually handed over. Recording a collection settles the CLIENT's bill
  -- immediately, but the money is then with the agent; this is the ledger that closes that loop.
  -- Only staff write here — the office confirms receipt, the agent cannot mark their own cash in.
  CREATE TABLE IF NOT EXISTS agent_remittances (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER,
    amount REAL NOT NULL DEFAULT 0,
    date TEXT DEFAULT (date('now','localtime')),
    method TEXT DEFAULT 'cash',
    reference TEXT,
    received_by TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS agent_collections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER,
    client_id INTEGER,
    invoice_id INTEGER,
    payment_id INTEGER,
    amount REAL NOT NULL DEFAULT 0,
    commission REAL NOT NULL DEFAULT 0,
    method TEXT,
    settled_at TEXT,                          -- NULL = commission still owed to the agent
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
`);
try { db.exec('ALTER TABLE collection_agents ADD COLUMN session_version INTEGER DEFAULT 1'); } catch (_) {}
try { portalid.backfill('collection_agents'); } catch (_) {}

// ── portal session (namespace 'ca') ─────────────────────────────────────────────
function createToken(id, version = 1) {
  const payload = 'ca' + id + '.' + (Date.now() + SESSION_MS) + '.' + Number(version || 1);
  return payload + '.' + crypto.createHmac('sha256', sessionSecret).update(payload).digest('hex');
}
function verifyToken(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [id, expiry, version, sig] = parts;
  if (!id.startsWith('ca')) return null;
  const expected = crypto.createHmac('sha256', sessionSecret).update(id + '.' + expiry + '.' + version).digest('hex');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (Date.now() > Number(expiry)) return null;
  return { id: Number(id.slice(2)), version: Number(version) };
}
function cookies(req) {
  const out = {}; const raw = req.headers.cookie;
  if (raw) for (const p of raw.split(';')) { const i = p.indexOf('='); if (i > -1) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }
  return out;
}
function requireAgent(req, res, next) {
  const session = verifyToken(cookies(req).agent_session);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });
  const a = db.prepare('SELECT * FROM collection_agents WHERE id=? AND enabled=1').get(session.id);
  if (!a || Number(a.session_version || 1) !== session.version) return res.status(401).json({ error: 'Unauthorized' });
  req.agent = a; req.agentId = session.id;
  next();
}

// ── helpers ─────────────────────────────────────────────────────────────────────
// Remaining balance on an invoice = its amount minus everything already paid against it.
function invoiceBalance(inv) {
  const paid = db.prepare('SELECT COALESCE(SUM(amount),0) s FROM payments WHERE invoice_id=?').get(inv.id).s;
  return f2((inv.amount || 0) - paid);
}
function commissionFor(agent, amount) {
  const rate = +agent.commission_rate || 0;
  if ((agent.commission_type || 'percent') === 'flat') return f2(rate);
  return f2(amount * rate / 100);
}
// Data for the (temporary/acknowledgement) thermal receipt handed to the client after a collection.
function receiptFor(agent, clientId, opts) {
  const c = db.prepare('SELECT name, account_no FROM clients WHERE id=?').get(clientId) || {};
  const now = db.prepare("SELECT datetime('now','localtime') t").get().t;
  const open = db.prepare("SELECT id, amount FROM invoices WHERE client_id=? AND status IN ('unpaid','partial')").all(clientId);
  const balance_after = f2(open.reduce((s, i) => s + invoiceBalance(i), 0));
  return {
    ref: opts.ref, datetime: now, client_name: c.name || '', account_no: c.account_no || '',
    description: opts.description, amount: opts.amount, method: opts.method,
    agent: agent.name, balance_after,
  };
}
// Per-agent rollup: lifetime + this-month collections, and commission owed vs settled.
function statsOf(agentId) {
  const g = db.prepare(`SELECT
      COUNT(*) n, COALESCE(SUM(amount),0) collected, COALESCE(SUM(commission),0) commission,
      COALESCE(SUM(CASE WHEN settled_at IS NULL THEN commission ELSE 0 END),0) commission_owed
    FROM agent_collections WHERE agent_id=?`).get(agentId);
  const m = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) collected, COALESCE(SUM(commission),0) commission
    FROM agent_collections WHERE agent_id=? AND strftime('%Y-%m', created_at)=strftime('%Y-%m','now','localtime')`).get(agentId);
  const t = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) collected
    FROM agent_collections WHERE agent_id=? AND date(created_at)=date('now','localtime')`).get(agentId);
  // Cash the agent has handed over, and therefore what they still hold. Commission is tracked
  // separately (settled_at) — an agent remits the GROSS they collected and the office pays their
  // commission out; netting it off at the counter would blur two different obligations.
  const r = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) remitted, MAX(date) last
    FROM agent_remittances WHERE agent_id=?`).get(agentId);
  const collected = f2(g.collected), remitted = f2(r.remitted);
  return {
    count: g.n || 0, collected, commission: f2(g.commission), commission_owed: f2(g.commission_owed),
    remitted, outstanding: f2(collected - remitted),
    remit_count: r.n || 0, last_remit: r.last || null,
    month: { count: m.n || 0, collected: f2(m.collected), commission: f2(m.commission) },
    today: { count: t.n || 0, collected: f2(t.collected) },
  };
}

// ── login / logout ──────────────────────────────────────────────────────────────
const loginLimiter = rateLimit({ max: 15, windowMs: 15 * 60 * 1000, key: 'calogin', message: 'Too many login attempts. Please wait a few minutes.' });
router.post('/login', loginLimiter, (req, res) => {
  const ident = String((req.body && (req.body.username || req.body.portal_id)) || '').trim();
  const pass  = String((req.body && req.body.password) || '').trim();
  if (!ident || !pass) return res.status(400).json({ error: 'Agent ID and password required' });
  // Default credentials: username = password = the random 6-digit portal ID.
  if (ident === pass && /^\d{6}$/.test(ident)) {
    const a = db.prepare('SELECT id, name, enabled, session_version FROM collection_agents WHERE portal_id=?').get(ident);
    if (a && a.enabled) {
      const token = createToken(a.id, a.session_version);
      setSessionCookie(req, res, 'agent_session', token, SESSION_MS / 1000);
      return res.json({ ok: true, name: a.name });
    }
  }
  return res.status(401).json({ error: 'Invalid agent ID or password' });
});
router.post('/logout', (req, res) => {
  const session = verifyToken(cookies(req).agent_session);
  if (session) try { db.prepare('UPDATE collection_agents SET session_version=COALESCE(session_version,1)+1 WHERE id=?').run(session.id); } catch (_) {}
  clearSessionCookie(req, res, 'agent_session');
  res.json({ ok: true });
});

// ── agent self-service ──────────────────────────────────────────────────────────
router.get('/summary', requireAgent, (req, res) => {
  try {
    const a = req.agent;
    res.json({
      agent: { name: a.name, portal_id: a.portal_id, contact: a.contact,
               commission_type: a.commission_type || 'percent', commission_rate: a.commission_rate || 0 },
      stats: statsOf(a.id),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Company header for the printed receipt (name / address / phone / TIN / paper size). The portal
// can't reach the staff-gated /api/settings/company, so expose just these read-only fields here.
router.get('/company', requireAgent, (req, res) => {
  try {
    const rows = db.prepare("SELECT key, value FROM settings WHERE key IN ('cp_name','cp_address','cp_phone','cp_tin','cp_receipt_size','cp_receipt_footer')").all();
    const out = {}; rows.forEach(r => { out[r.key] = r.value; });
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Client lookup — account number, name, PPPoE username or contact number. Returns only what an agent
// needs to identify the payer and how much is owed (no passwords, no coordinates).
router.get('/lookup', requireAgent, (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json([]);
    const like = '%' + q + '%';
    const rows = db.prepare(`
      SELECT c.id, c.name, c.account_no, c.pppoe_username, c.address, c.status,
             (SELECT COALESCE(SUM(i.amount),0) - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.client_id=c.id AND p.invoice_id IN
                (SELECT id FROM invoices WHERE client_id=c.id AND status IN ('unpaid','partial'))),0)
               FROM invoices i WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
                 AND i.amount-COALESCE((SELECT SUM(px.amount) FROM payments px WHERE px.invoice_id=i.id),0)>0.005) AS balance,
             (SELECT COUNT(*) FROM invoices i WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
               AND i.amount-COALESCE((SELECT SUM(px.amount) FROM payments px WHERE px.invoice_id=i.id),0)>0.005) AS unpaid
      FROM clients c
      WHERE c.account_no LIKE ? OR c.name LIKE ? OR c.pppoe_username LIKE ? OR c.contact LIKE ?
      ORDER BY c.name LIMIT 20`).all(like, like, like, like);
    res.json(rows.map(r => ({ ...r, balance: f2(r.balance) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// A client's status, plan/bandwidth, open invoices (each with its remaining balance) and connection.
router.get('/client/:id', requireAgent, (req, res) => {
  try {
    const c = db.prepare(`SELECT c.id, c.name, c.account_no, c.pppoe_username, c.address, c.status,
        c.monthly_amount, c.next_due_date, c.last_online,
        p.name AS plan_name, p.speed_down, p.speed_up
      FROM clients c LEFT JOIN plans p ON c.plan_id=p.id WHERE c.id=?`).get(req.params.id);
    if (!c) return res.status(404).json({ error: 'Client not found' });
    const invs = db.prepare(`SELECT id, amount, status, due_date, issue_date, notes FROM invoices
      WHERE client_id=? AND status IN ('unpaid','partial')
        AND amount-COALESCE((SELECT SUM(px.amount) FROM payments px WHERE px.invoice_id=invoices.id),0)>0.005 ORDER BY due_date`).all(c.id)
      .map(i => ({ ...i, balance: invoiceBalance(i) }));
    res.json({ client: c, invoices: invs, balance: f2(invs.reduce((s, i) => s + i.balance, 0)) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// The client's recent payment history — so the agent can answer "did my last payment post?".
router.get('/client/:id/history', requireAgent, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, amount, method, reference, date, notes, invoice_id
      FROM payments WHERE client_id=? ORDER BY id DESC LIMIT 30`).all(req.params.id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Record a cash collection against one invoice. Uses the shared markInvoicePaid so service is
// restored and the due date advances exactly as an office payment would.
const collectLimiter = rateLimit({ max: 40, windowMs: 60 * 1000, key: 'cacollect', message: 'Too many collections. Please slow down.' });
router.post('/collect', requireAgent, collectLimiter, (req, res) => {
  try {
    const a = req.agent;
    const invoiceId = parseInt(req.body && req.body.invoice_id, 10);
    if (!invoiceId) return res.status(400).json({ error: 'invoice_id is required' });
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(invoiceId);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    if (inv.status === 'paid') return res.status(409).json({ error: 'This invoice is already fully paid.' });
    const remaining = invoiceBalance(inv);
    if (remaining <= 0) return res.status(409).json({ error: 'Nothing left to collect on this invoice.' });

    // Amount: default to the full remaining balance; never allow more than is owed.
    let amount = (req.body.amount == null || req.body.amount === '') ? remaining : Number(req.body.amount);
    if (!(amount > 0)) return res.status(400).json({ error: 'Amount must be greater than zero.' });
    if (amount > remaining + 0.005) return res.status(400).json({ error: `Amount exceeds the ₱${remaining.toFixed(2)} still owed on this invoice.` });
    amount = f2(amount);

    const method = String((req.body && req.body.method) || 'cash').trim().toLowerCase();
    const reference = `Agent collection · ${a.name} (${a.portal_id})`;
    const paid = markInvoicePaid(invoiceId, { amount, method, reference, notes: reference });

    const commission = commissionFor(a, amount);
    const cr = db.prepare(`INSERT INTO agent_collections (agent_id, client_id, invoice_id, payment_id, amount, commission, method)
      VALUES (?,?,?,?,?,?,?)`).run(a.id, inv.client_id, invoiceId, paid.payment_id || null, amount, commission, method);

    res.json({ ok: true, collection_id: cr.lastInsertRowid, amount, commission,
      fully_paid: !!paid.fully_paid, invoice_status: paid.status || (paid.already_paid ? 'paid' : 'partial'),
      receipt: receiptFor(a, inv.client_id, { ref: paid.payment_id || cr.lastInsertRowid, description: 'Invoice #' + invoiceId, amount, method }) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Pay without an invoice — advance / ad-hoc payment when the client has nothing open (or wants to
// pay ahead). Creates an invoice for the amount and settles it through the SAME shared flow, so it
// advances the due date, restores service, sends the confirmation, records the payment + commission,
// and reaches the ledger exactly like an invoiced payment — no off-book cash.
router.post('/collect-adhoc', requireAgent, collectLimiter, (req, res) => {
  try {
    const a = req.agent;
    const clientId = parseInt(req.body && req.body.client_id, 10);
    const client = clientId ? db.prepare('SELECT id FROM clients WHERE id=?').get(clientId) : null;
    if (!client) return res.status(404).json({ error: 'Client not found' });
    let amount = Number(req.body && req.body.amount);
    if (!(amount > 0)) return res.status(400).json({ error: 'Amount must be greater than zero.' });
    amount = f2(amount);
    const method = String((req.body && req.body.method) || 'cash').trim().toLowerCase();
    const note = String((req.body && req.body.note) || '').trim() || 'Advance / non-invoice payment';
    const reference = `Agent collection · ${a.name} (${a.portal_id})`;

    /* Idempotency guard. Unlike /collect, which settles a specific invoice and is a no-op the
     * second time (markInvoicePaid returns already_paid), this path MINTS a new invoice on every
     * call — so a double-tap or a network retry silently books the collection twice. That is
     * exactly what happened: two ₱850 rows for one client, seven seconds apart, doubling the cash
     * and the revenue. If the same agent has already recorded the same amount for the same client
     * in the last 90 seconds, return THAT collection instead of creating another. A genuine second
     * payment a minute later still goes through; a fat-fingered or retried one does not. */
    const dupWindow = 90;
    const recent = db.prepare(`SELECT id, invoice_id, payment_id, amount, commission FROM agent_collections
        WHERE agent_id=? AND client_id=? AND ABS(amount-?) < 0.005
          AND created_at >= datetime('now','localtime','-' || ? || ' seconds')
        ORDER BY id DESC LIMIT 1`).get(a.id, clientId, amount, dupWindow);
    if (recent) {
      return res.json({ ok: true, duplicate_ignored: true, collection_id: recent.id, invoice_id: recent.invoice_id,
        amount: recent.amount, commission: recent.commission, fully_paid: true,
        message: 'This collection was just recorded moments ago — not charging it again.',
        receipt: receiptFor(a, clientId, { ref: recent.payment_id || recent.id, description: note, amount: recent.amount, method }) });
    }

    // Create the invoice (issued + due today), then settle it in the shared flow.
    const ins = db.prepare("INSERT INTO invoices (client_id, amount, due_date, issue_date, notes) VALUES (?,?, date('now','localtime'), date('now','localtime'), ?)")
      .run(clientId, amount, note);
    const invoiceId = ins.lastInsertRowid;
    const paid = markInvoicePaid(invoiceId, { amount, method, reference, notes: note + ' · ' + reference });

    const commission = commissionFor(a, amount);
    const cr = db.prepare(`INSERT INTO agent_collections (agent_id, client_id, invoice_id, payment_id, amount, commission, method)
      VALUES (?,?,?,?,?,?,?)`).run(a.id, clientId, invoiceId, paid.payment_id || null, amount, commission, method);

    res.json({ ok: true, collection_id: cr.lastInsertRowid, invoice_id: invoiceId, amount, commission, fully_paid: !!paid.fully_paid,
      receipt: receiptFor(a, clientId, { ref: paid.payment_id || cr.lastInsertRowid, description: note, amount, method }) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Hand the client an online pay link (GCash/Maya/card) instead of taking cash.
router.post('/paylink', requireAgent, async (req, res) => {
  try {
    const invoiceId = parseInt(req.body && req.body.invoice_id, 10);
    if (!invoiceId) return res.status(400).json({ error: 'invoice_id is required' });
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(invoiceId);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    if (inv.status === 'paid') return res.status(409).json({ error: 'This invoice is already fully paid.' });
    const link = await require('../lib/paylink').createCheckoutForInvoice(invoiceId);
    res.json({ ok: true, url: link.url || link.checkout_url || link });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// The agent's own recent collections.
router.get('/collections', requireAgent, (req, res) => {
  try {
    const limit = Math.min(500, parseInt(req.query.limit, 10) || 100);
    const rows = db.prepare(`SELECT ac.id, ac.amount, ac.commission, ac.method, ac.settled_at, ac.created_at,
        c.name AS client_name, c.account_no
      FROM agent_collections ac LEFT JOIN clients c ON ac.client_id=c.id
      WHERE ac.agent_id=? ORDER BY ac.id DESC LIMIT ?`).all(req.agentId, limit);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// The agent's own remittance history — read-only. An agent can see what they have handed over and
// what they still hold, but cannot record a remittance: the office confirms receipt, not the payer.
router.get('/remittances', requireAgent, (req, res) => {
  try {
    res.json(db.prepare(`SELECT id, amount, date, method, reference, received_by, notes, created_at
      FROM agent_remittances WHERE agent_id=? ORDER BY id DESC LIMIT 100`).all(req.agentId));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── staff: agent account management (staff session; falls through auth) ──────────
const caStaff = (req, res, next) => {
  try { const um = require('../lib/access').userModules(req.user); if (um.is_admin) return next();
    const perms = um.perms || {}; if (perms.invoices === 'write') return next(); } catch (_) {}
  return res.status(403).json({ error: 'Requires write access to Invoices' });
};
function validRate(type, rate) {
  const r = rate == null || rate === '' ? 0 : +rate;
  if (isNaN(r) || r < 0) return null;
  if (type === 'percent' && r > 100) return null;
  return f2(r);
}
router.get('/accounts', caStaff, (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM collection_agents ORDER BY name').all().map(a => ({ ...a, stats: statsOf(a.id) }));
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/accounts', caStaff, (req, res) => {
  try {
    const name = String((req.body && req.body.name) || '').trim();
    if (!name) return res.status(400).json({ error: 'Agent name is required' });
    const type = (req.body.commission_type === 'flat') ? 'flat' : 'percent';
    const rate = validRate(type, req.body.commission_rate);
    if (rate == null) return res.status(400).json({ error: type === 'percent' ? 'Commission % must be 0–100' : 'Flat commission must be ≥ 0' });
    const r = db.prepare('INSERT INTO collection_agents (name, contact, commission_type, commission_rate, portal_id, enabled) VALUES (?,?,?,?,?,1)')
      .run(name, (req.body.contact || '').trim() || null, type, rate, portalid.gen('collection_agents'));
    const row = db.prepare('SELECT * FROM collection_agents WHERE id=?').get(r.lastInsertRowid);
    res.json({ ok: true, id: row.id, portal_id: row.portal_id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/accounts/:id', caStaff, (req, res) => {
  try {
    const name = String((req.body && req.body.name) || '').trim();
    if (!name) return res.status(400).json({ error: 'Agent name is required' });
    const type = (req.body.commission_type === 'flat') ? 'flat' : 'percent';
    const rate = validRate(type, req.body.commission_rate);
    if (rate == null) return res.status(400).json({ error: type === 'percent' ? 'Commission % must be 0–100' : 'Flat commission must be ≥ 0' });
    const r = db.prepare('UPDATE collection_agents SET name=?, contact=?, commission_type=?, commission_rate=? WHERE id=?')
      .run(name, (req.body.contact || '').trim() || null, type, rate, req.params.id);
    if (!r.changes) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/accounts/:id/toggle', caStaff, (req, res) => {
  try {
    const a = db.prepare('SELECT enabled FROM collection_agents WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Not found' });
    db.prepare('UPDATE collection_agents SET enabled=?, session_version=COALESCE(session_version,1)+1 WHERE id=?').run(a.enabled ? 0 : 1, req.params.id);
    res.json({ ok: true, enabled: a.enabled ? 0 : 1 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/accounts/:id/new-id', caStaff, (req, res) => {
  try {
    const pid = portalid.gen('collection_agents');
    const r = db.prepare('UPDATE collection_agents SET portal_id=?, session_version=COALESCE(session_version,1)+1 WHERE id=?').run(pid, req.params.id);
    if (!r.changes) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true, portal_id: pid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// One agent's collection history (staff view).
router.get('/accounts/:id/collections', caStaff, (req, res) => {
  try {
    const rows = db.prepare(`SELECT ac.id, ac.amount, ac.commission, ac.method, ac.settled_at, ac.created_at,
        c.name AS client_name, c.account_no
      FROM agent_collections ac LEFT JOIN clients c ON ac.client_id=c.id
      WHERE ac.agent_id=? ORDER BY ac.id DESC LIMIT 500`).all(req.params.id);
    res.json({ collections: rows, stats: statsOf(+req.params.id) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Record cash received FROM an agent. This is the office confirming money actually arrived, which
// is what closes the loop opened when the agent marked a client's invoice paid at the counter.
router.post('/accounts/:id/remit', caStaff, (req, res) => {
  try {
    const a = db.prepare('SELECT * FROM collection_agents WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Agent not found' });
    const amount = f2(req.body && req.body.amount);
    if (!(amount > 0)) return res.status(400).json({ error: 'Amount must be greater than zero.' });
    const st = statsOf(a.id);
    // Guard the common slip: recording more than the agent actually owes. Allowed only if the
    // caller explicitly says so (e.g. correcting an earlier under-recorded remittance).
    if (amount > st.outstanding + 0.005 && !req.body.allow_over) {
      return res.status(400).json({
        error: `That is more than ${a.name} currently owes. Outstanding is ₱${st.outstanding.toFixed(2)} `
             + `(collected ₱${st.collected.toFixed(2)} − remitted ₱${st.remitted.toFixed(2)}). `
             + `Re-send with allow_over to record it anyway.`,
        outstanding: st.outstanding, collected: st.collected, remitted: st.remitted,
      });
    }
    const r = db.prepare(`INSERT INTO agent_remittances (agent_id, amount, date, method, reference, received_by, notes)
      VALUES (?,?,?,?,?,?,?)`).run(a.id, amount,
        (req.body.date || '').trim() || localDateStr(),
        String(req.body.method || 'cash').trim().toLowerCase(),
        (req.body.reference || '').trim() || null,
        (req.body.received_by || (req.user && req.user.username) || '').trim() || null,
        (req.body.notes || '').trim() || null);
    res.json({ ok: true, id: r.lastInsertRowid, stats: statsOf(a.id) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// One agent's remittance history (staff view).
router.get('/accounts/:id/remittances', caStaff, (req, res) => {
  try {
    res.json({
      remittances: db.prepare(`SELECT id, amount, date, method, reference, received_by, notes, created_at
        FROM agent_remittances WHERE agent_id=? ORDER BY id DESC LIMIT 200`).all(req.params.id),
      stats: statsOf(+req.params.id),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Settle (mark as paid) all commission currently owed to an agent.
router.post('/accounts/:id/settle', caStaff, (req, res) => {
  try {
    const owed = db.prepare("SELECT COALESCE(SUM(commission),0) s, COUNT(*) n FROM agent_collections WHERE agent_id=? AND settled_at IS NULL").get(req.params.id);
    if (!owed.n) return res.json({ ok: true, settled: 0, count: 0 });
    db.prepare("UPDATE agent_collections SET settled_at=datetime('now','localtime') WHERE agent_id=? AND settled_at IS NULL").run(req.params.id);
    res.json({ ok: true, settled: f2(owed.s), count: owed.n });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/accounts/:id', caStaff, (req, res) => {
  try {
    // Keep the collection AND remittance history (unlink) so ledgers/reporting stay intact.
    db.prepare('UPDATE agent_collections SET agent_id=NULL WHERE agent_id=?').run(req.params.id);
    db.prepare('UPDATE agent_remittances SET agent_id=NULL WHERE agent_id=?').run(req.params.id);
    db.prepare('DELETE FROM collection_agents WHERE id=?').run(req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports.requireAgent = requireAgent;
