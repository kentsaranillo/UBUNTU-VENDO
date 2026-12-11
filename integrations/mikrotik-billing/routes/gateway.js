'use strict';
/**
 * Payment gateway — Xendit (GCash, PayMaya, cards, OTC in the Philippines).
 *
 * Env config:
 *   XENDIT_API_KEY         secret API key (enables the gateway)
 *   XENDIT_CALLBACK_TOKEN  webhook verification token from the Xendit dashboard
 *
 * Flow:
 *   1. POST /api/gateway/checkout/:invoiceId  → creates a Xendit invoice,
 *      returns { checkout_url } to open/send to the customer
 *   2. Customer pays via GCash/PayMaya/etc.
 *   3. Xendit calls POST /api/gateway/webhook/xendit (PUBLIC route, verified
 *      by x-callback-token) → invoice is marked paid, PPPoE auto-restored
 */
const express = require('express');
const crypto  = require('crypto');
const router  = express.Router();
const db      = require('../db/database');
const { settleGatewayTransaction, previewBalancePayment } = require('../lib/payments');

// Read at call-time so admin changes in Settings apply without a restart
const XKEY   = () => process.env.XENDIT_API_KEY || '';
const XTOKEN = () => process.env.XENDIT_CALLBACK_TOKEN || '';
const XENDIT_BASE  = 'https://api.xendit.co';
const XENDIT_TIMEOUT_MS = 15000;
const balanceRequestInFlight = new Map();

// gateway_transactions: outbound checkout links + webhook results
db.exec(`
  CREATE TABLE IF NOT EXISTS gateway_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id INTEGER REFERENCES invoices(id),
    provider TEXT DEFAULT 'xendit',
    external_id TEXT UNIQUE,
    provider_ref TEXT,
    amount REAL,
    status TEXT DEFAULT 'pending',
    checkout_url TEXT,
    channel TEXT,
    raw TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT
  );
`);
// Non-invoice payments (vendo piso-WiFi top-ups) reuse this table with invoice_id NULL.
try { db.exec("ALTER TABLE gateway_transactions ADD COLUMN purpose TEXT"); } catch (_) {}   // null = invoice, 'vendo_topup'
try { db.exec("ALTER TABLE gateway_transactions ADD COLUMN meta TEXT"); } catch (_) {}       // JSON: { machine_id, mac }

function xenditAuth() {
  return 'Basic ' + Buffer.from(XKEY() + ':').toString('base64');
}

function balanceMeta(preview) {
  return {
    client_id: Number(preview.client.id),
    expected_total: Number(preview.total_amount),
    invoice_count: Number(preview.open_invoice_count || 0),
    invoices: (preview.invoices || []).map(row => ({ invoice_id: Number(row.invoice_id), remaining: Number(row.remaining) })),
  };
}

function withBalanceRequestLock(clientId, fn) {
  const key = String(clientId);
  const prior = balanceRequestInFlight.get(key) || Promise.resolve();
  const task = prior.catch(() => {}).then(fn);
  balanceRequestInFlight.set(key, task);
  return task.finally(() => {
    if (balanceRequestInFlight.get(key) === task) balanceRequestInFlight.delete(key);
  });
}

async function prepareXenditBalanceRequest(preview) {
  const wanted = balanceMeta(preview);
  const rows = db.prepare("SELECT * FROM gateway_transactions WHERE provider='xendit' AND purpose='balance_payment' AND status='pending' ORDER BY id DESC").all()
    .filter(row => {
      try { return Number(JSON.parse(row.meta || '{}').client_id) === Number(preview.client.id); }
      catch (_) { return false; }
    });
  let reusable = null;
  for (const row of rows) {
    let sameSnapshot = false;
    try { sameSnapshot = Math.abs(Number(row.amount) - Number(preview.total_amount)) <= 0.005
      && JSON.stringify(JSON.parse(row.meta || '{}')) === JSON.stringify(wanted); } catch (_) {}
    if (!reusable && sameSnapshot && row.checkout_url) { reusable = row; continue; }
    if (!row.provider_ref)
      throw Object.assign(new Error('An older Xendit balance request has no provider reference and cannot be retired safely.'), { status: 409 });
    const expired = await fetch(XENDIT_BASE + '/invoices/' + encodeURIComponent(row.provider_ref) + '/expire!', {
      method: 'POST', headers: { Authorization: xenditAuth(), 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(XENDIT_TIMEOUT_MS),
    });
    if (!expired.ok && expired.status !== 404 && expired.status !== 410) {
      const data = await expired.json().catch(() => ({}));
      throw Object.assign(new Error(data.message || `Xendit expiry error ${expired.status}`), { status: 502 });
    }
    db.prepare("UPDATE gateway_transactions SET status='expired',updated_at=datetime('now','localtime') WHERE id=? AND status='pending'").run(row.id);
  }
  return reusable;
}

// GET /api/gateway/status — is the gateway configured?
router.get('/status', (req, res) => {
  res.json({
    enabled: !!XKEY(),
    webhook_verification: !!XTOKEN(),
    provider: 'xendit',
  });
});

/**
 * Create (or reuse) a Xendit checkout link for an invoice.
 * Shared by the staff route below and the customer portal
 * (routes/customer-portal.js). Throws Error with .status on failure.
 */
async function createCheckoutForInvoice(invoiceId) {
  if (!XKEY()) throw Object.assign(new Error('Online payment is not configured. Set XENDIT_API_KEY.'), { status: 400 });
  const inv = db.prepare(`
    SELECT i.*, c.name as client_name, c.email as client_email, c.contact as client_contact
    FROM invoices i JOIN clients c ON i.client_id=c.id WHERE i.id=?
  `).get(invoiceId);
  if (!inv) throw Object.assign(new Error('Invoice not found'), { status: 404 });
  if (inv.status === 'paid') throw Object.assign(new Error('Invoice already paid'), { status: 400 });

  // Reuse a pending link if one exists
  const existing = db.prepare(
    "SELECT * FROM gateway_transactions WHERE invoice_id=? AND provider='xendit' AND status='pending' ORDER BY id DESC LIMIT 1"
  ).get(inv.id);
  if (existing && existing.checkout_url) {
    return { ok: true, checkout_url: existing.checkout_url, external_id: existing.external_id, reused: true, invoice: inv };
  }

  const externalId = `inv-${inv.id}-${Date.now()}`;
  const payload = {
    external_id: externalId,
    amount: inv.amount,
    description: `Invoice #${inv.id} — ${inv.client_name}`,
    currency: 'PHP',
    ...(inv.client_email ? { payer_email: inv.client_email } : {}),
    customer: { given_names: inv.client_name, ...(inv.client_contact ? { mobile_number: inv.client_contact } : {}) },
  };
  const r = await fetch(XENDIT_BASE + '/v2/invoices', {
    method: 'POST',
    headers: { Authorization: xenditAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await r.json();
  if (!r.ok) throw Object.assign(new Error(data.message || 'Xendit error'), { status: 502 });

  db.prepare(`
    INSERT INTO gateway_transactions (invoice_id, provider, external_id, provider_ref, amount, status, checkout_url, raw)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(inv.id, 'xendit', externalId, data.id || null, inv.amount, 'pending', data.invoice_url || null, JSON.stringify(data));

  return { ok: true, checkout_url: data.invoice_url, external_id: externalId, invoice: inv };
}

async function createCheckoutForAdvance(preview) {
  if (!XKEY()) throw Object.assign(new Error('Online payment is not configured. Set XENDIT_API_KEY.'), { status: 400 });
  if (!preview || !preview.client || !(Number(preview.total_amount) > 0))
    throw Object.assign(new Error('A valid advance-payment preview is required.'), { status: 400 });
  const meta = {
    client_id: Number(preview.client.id), months_ahead: Number(preview.months_ahead),
    expected_total: Number(preview.total_amount), outstanding_total: Number(preview.outstanding_total || 0),
    previous_next_due_date: preview.previous_next_due_date || null,
    final_next_due_date: preview.final_next_due_date || null,
  };
  const pending = db.prepare("SELECT * FROM gateway_transactions WHERE provider='xendit' AND purpose='advance_payment' AND status='pending' AND amount=? ORDER BY id DESC LIMIT 10").all(preview.total_amount)
    .find(row => { try { const m = JSON.parse(row.meta || '{}'); return JSON.stringify(m) === JSON.stringify(meta); } catch (_) { return false; } });
  if (pending && pending.checkout_url)
    return { ok: true, checkout_url: pending.checkout_url, external_id: pending.external_id, reused: true };

  const customer = db.prepare('SELECT name,email,contact FROM clients WHERE id=?').get(preview.client.id) || preview.client;
  const externalId = `adv-${preview.client.id}-${Date.now()}`;
  const payload = {
    external_id: externalId, amount: preview.total_amount,
    description: `${preview.months_ahead}-month advance internet payment — ${customer.name}`,
    currency: 'PHP',
    ...(customer.email ? { payer_email: customer.email } : {}),
    customer: { given_names: customer.name, ...(customer.contact ? { mobile_number: customer.contact } : {}) },
    success_redirect_url: String(process.env.APP_URL || '').replace(/\/+$/, '') + '/pay?payment=advance-success',
    failure_redirect_url: String(process.env.APP_URL || '').replace(/\/+$/, '') + '/pay?payment=cancelled',
  };
  if (!String(process.env.APP_URL || '').trim()) {
    delete payload.success_redirect_url;
    delete payload.failure_redirect_url;
  }
  const r = await fetch(XENDIT_BASE + '/v2/invoices', {
    method: 'POST', headers: { Authorization: xenditAuth(), 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const data = await r.json();
  if (!r.ok) throw Object.assign(new Error(data.message || 'Xendit error'), { status: 502 });
  if (!data.invoice_url) throw Object.assign(new Error('Xendit returned no checkout URL.'), { status: 502 });
  db.prepare(`INSERT INTO gateway_transactions
    (invoice_id,provider,external_id,provider_ref,amount,status,checkout_url,raw,purpose,meta)
    VALUES (NULL,'xendit',?,?,?,?,?,?, 'advance_payment',?)`)
    .run(externalId, data.id || null, preview.total_amount, 'pending', data.invoice_url, JSON.stringify(data), JSON.stringify(meta));
  return { ok: true, checkout_url: data.invoice_url, external_id: externalId };
}

/**
 * Create one Xendit checkout for the account's exact aggregate open balance.
 * The supplied preview is treated as an optimistic concurrency token: the
 * balance is recomputed again while this client's request is serialized.
 */
async function createCheckoutForBalance(preview) {
  if (!XKEY()) throw Object.assign(new Error('Online payment is not configured. Set XENDIT_API_KEY.'), { status: 400 });
  if (!preview || !preview.client || !(Number(preview.total_amount) > 0))
    throw Object.assign(new Error('A valid balance-payment preview is required.'), { status: 400 });

  return withBalanceRequestLock(preview.client.id, async () => {
    const fresh = previewBalancePayment(preview.client.id);
    if (Math.abs(Number(fresh.total_amount) - Number(preview.total_amount)) > 0.005)
      throw Object.assign(new Error('Payment total changed. Review the refreshed amount before continuing.'), {
        status: 409, current_total: fresh.total_amount,
      });

    const pending = await prepareXenditBalanceRequest(fresh);
    if (pending) {
      return { ok: true, checkout_url: pending.checkout_url, external_id: pending.external_id, reused: true };
    }

    const meta = balanceMeta(fresh);
    const customer = db.prepare('SELECT name,email,contact FROM clients WHERE id=?').get(fresh.client.id) || fresh.client;
    const externalId = `bal-${fresh.client.id}-${Date.now()}`;
    const appUrl = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
    const payload = {
      external_id: externalId,
      amount: fresh.total_amount,
      description: `Outstanding internet balance — ${customer.name}`,
      currency: 'PHP',
      ...(customer.email ? { payer_email: customer.email } : {}),
      customer: { given_names: customer.name, ...(customer.contact ? { mobile_number: customer.contact } : {}) },
      ...(appUrl ? {
        success_redirect_url: appUrl + '/pay?payment=balance-success',
        failure_redirect_url: appUrl + '/pay?payment=cancelled',
      } : {}),
    };
    const r = await fetch(XENDIT_BASE + '/v2/invoices', {
      method: 'POST',
      headers: { Authorization: xenditAuth(), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(XENDIT_TIMEOUT_MS),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.message || `Xendit error ${r.status}`), { status: 502 });
    if (!data.id || !data.invoice_url)
      throw Object.assign(new Error('Xendit returned an incomplete checkout response.'), { status: 502 });

    db.prepare(`INSERT INTO gateway_transactions
      (invoice_id,provider,external_id,provider_ref,amount,status,checkout_url,channel,raw,purpose,meta)
      VALUES (NULL,'xendit',?,?,?,?,?,'hosted',?,'balance_payment',?)`)
      .run(externalId, data.id, fresh.total_amount, 'pending', data.invoice_url, JSON.stringify(data), JSON.stringify(meta));
    return { ok: true, checkout_url: data.invoice_url, external_id: externalId, reused: false };
  });
}

// POST /api/gateway/checkout/:invoiceId — create a payment link (staff, Xendit)
router.post('/checkout/:invoiceId', async (req, res) => {
  try {
    const out = await createCheckoutForInvoice(req.params.invoiceId);
    const { invoice, ...rest } = out;
    res.json(rest);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// POST /api/gateway/pay/:invoiceId — create a payment link using the ACTIVE gateway
// (Payment Gateway Preference: auto → PayMongo, else Xendit). Used by the staff
// invoice screen's single "Create Pay Link" button.
router.post('/pay/:invoiceId', async (req, res) => {
  try {
    const paylink = require('../lib/paylink');
    const out = await paylink.createCheckoutForInvoice(req.params.invoiceId);
    res.json({ checkout_url: out.checkout_url, provider: paylink.activeProvider(), reused: !!out.reused });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// GET /api/gateway/transactions — history (optionally by invoice)
router.get('/transactions', (req, res) => {
  try {
    const { invoice_id } = req.query;
    let q = `SELECT g.*, c.name as client_name FROM gateway_transactions g
             LEFT JOIN invoices i ON g.invoice_id=i.id LEFT JOIN clients c ON i.client_id=c.id`;
    const params = [];
    if (invoice_id) { q += ' WHERE g.invoice_id=?'; params.push(invoice_id); }
    q += ' ORDER BY g.id DESC LIMIT 200';
    res.json(db.prepare(q).all(...params).map(({ raw, ...rest }) => rest));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/gateway/webhook/xendit — PUBLIC (mounted before auth in server.js)
// Verified via the x-callback-token header from the Xendit dashboard.
router.post('/webhook/xendit', (req, res) => {
  try {
    // Constant-time compare: this is a public endpoint that marks invoices paid.
    const token = XTOKEN();
    if (!token) return res.status(503).json({ error: 'Webhook verification is not configured' });
    const actual = Buffer.from(String(req.headers['x-callback-token'] || ''));
    const expected = Buffer.from(token);
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected))
      return res.status(401).json({ error: 'Invalid callback token' });

    const ev = req.body || {};
    const externalId = ev.external_id;
    if (!externalId) return res.status(400).json({ error: 'No external_id' });

    const tx = db.prepare("SELECT * FROM gateway_transactions WHERE external_id=? AND provider='xendit'").get(externalId);
    if (!tx) return res.status(404).json({ error: 'Unknown transaction' });

    const status  = String(ev.status || '').toUpperCase();
    const channel = ev.payment_channel || ev.payment_method || '';
    // Idempotency: Xendit retries webhooks. Only settle once, based on the
    // transaction's PRIOR status (not the invoice's), so partial payments and
    // duplicate PAID/SETTLED deliveries can't double-record.
    const method = /gcash/i.test(channel) ? 'gcash' : /paymaya|maya/i.test(channel) ? 'paymaya' : 'online';
    const settled = settleGatewayTransaction(tx.id, {
      status: status.toLowerCase(), channel, raw: JSON.stringify(ev),
    }, {
      // A PAID callback must carry the provider-confirmed amount. The shared
      // settlement layer verifies that it exactly matches this checkout.
      amount: ev.paid_amount,
      method,
      reference: ev.payment_id || ev.id || externalId,
      notes: `Xendit ${channel || 'online'} payment`,
    });
    if (settled.needs_review) {
      console.error(`[Gateway] Captured payment #${tx.id} requires manual allocation review`);
    } else if ((status === 'PAID' || status === 'SETTLED') && !settled.already_settled) {
      if (tx.purpose === 'vendo_topup') console.warn('[Gateway] Ignoring vendo_topup tx (piso-WiFi module removed):', tx.id);
      else if (tx.purpose === 'advance_payment') console.log(`[Gateway] Advance payment #${tx.id} settled via ${channel || 'xendit'}`);
      else if (tx.purpose === 'balance_payment') console.log(`[Gateway] Balance payment #${tx.id} settled via ${channel || 'xendit'}`);
      else console.log(`[Gateway] Invoice #${tx.invoice_id} paid via ${channel || 'xendit'}`);
    }
    require('../lib/ops-health').recordSuccess('xendit_webhook', status || 'accepted');
    res.json({ ok: true });
  } catch (e) {
    try { require('../lib/ops-health').recordError('xendit_webhook', e); } catch (_) {}
    console.error('[Gateway] webhook error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
module.exports.createCheckoutForInvoice = createCheckoutForInvoice;
module.exports.createCheckoutForAdvance = createCheckoutForAdvance;
module.exports.createCheckoutForBalance = createCheckoutForBalance;
