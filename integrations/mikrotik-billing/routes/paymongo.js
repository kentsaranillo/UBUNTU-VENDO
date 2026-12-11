'use strict';
/**
 * Payment gateway — PayMongo (GCash, GrabPay, Maya, cards; Philippines).
 *
 * Config (System → Integrations):
 *   PAYMONGO_SECRET_KEY       secret key (sk_test_… / sk_live_…) — enables the gateway
 *   PAYMONGO_WEBHOOK_SECRET   webhook signing secret (whsk_…) — verifies callbacks
 *
 * Flow:
 *   1. createCheckoutForInvoice(invoiceId) → creates a PayMongo v2 Checkout
 *      Session, returns
 *      { checkout_url } to open/send (works for QR GCash, GrabPay, Maya, card).
 *   2. Customer pays.
 *   3. PayMongo calls POST /api/paymongo/webhook/paymongo (PUBLIC, HMAC-verified)
 *      with a `checkout_session.payment.paid` event → invoice marked paid,
 *      PPPoE auto-restored.
 *
 * Shares the gateway_transactions table (provider='paymongo') with routes/gateway.js.
 */
const express = require('express');
const crypto  = require('crypto');
const router  = express.Router();
const db      = require('../db/database');
const { settleGatewayTransaction, previewBalancePayment, reconnectPaidClients } = require('../lib/payments');

const PM_ORIGIN = String(process.env.PAYMONGO_API_ORIGIN || 'https://api.paymongo.com').replace(/\/+$/, '');
const PM_V1 = PM_ORIGIN + '/v1';
const PM_CHECKOUT = PM_ORIGIN + '/v2/checkout_sessions';
const PM_TIMEOUT_MS = 15000;
const QRPH_EXPIRY_SECONDS = 30 * 60;
const SKEY  = () => process.env.PAYMONGO_SECRET_KEY || '';
const WHSEC = () => process.env.PAYMONGO_WEBHOOK_SECRET || '';
const paymentRequestInFlight = new Map();

// gateway_transactions is created by routes/gateway.js; ensure it exists if
// PayMongo loads first.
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
try { db.exec("ALTER TABLE gateway_transactions ADD COLUMN purpose TEXT"); } catch (_) {}   // null = invoice, 'vendo_topup'
try { db.exec("ALTER TABLE gateway_transactions ADD COLUMN meta TEXT"); } catch (_) {}       // JSON: { machine_id, mac }

function pmAuth() { return 'Basic ' + Buffer.from(SKEY() + ':').toString('base64'); }

function checkoutPaymentMethods() {
  const configured = String(process.env.PAYMONGO_PAYMENT_METHODS || '')
    .split(',').map(v => v.trim().toLowerCase()).filter(Boolean);
  return configured.length ? [...new Set(configured)] : ['card', 'gcash', 'grab_pay', 'paymaya', 'qrph'];
}

function paymentDetails(attrs) {
  const payments = Array.isArray(attrs && attrs.payments) ? attrs.payments : [];
  const payment = payments.find(p => String(((p.data || p).attributes || {}).status).toLowerCase() === 'paid') || payments[0];
  const paymentAttrs = payment ? ((payment.data || payment).attributes || {}) : {};
  const source = paymentAttrs.source || attrs.source || {};
  return {
    channel: source.type || attrs.payment_method_used || '',
    amount: paymentAttrs.amount || attrs.amount || null,
    currency: paymentAttrs.currency || attrs.currency || null,
    paymentStatus: paymentAttrs.status || null,
    paymentId: (payment && (payment.data || payment).id) || null,
    paymentIntentId: paymentAttrs.payment_intent_id || attrs.payment_intent_id || null,
  };
}

function advanceMeta(preview) {
  return {
    client_id: Number(preview.client.id), months_ahead: Number(preview.months_ahead),
    expected_total: Number(preview.total_amount), outstanding_total: Number(preview.outstanding_total || 0),
    previous_next_due_date: preview.previous_next_due_date || null,
    final_next_due_date: preview.final_next_due_date || null,
  };
}

function balanceMeta(preview) {
  return {
    client_id: Number(preview.client.id),
    expected_total: Number(preview.total_amount),
    invoice_count: Number(preview.open_invoice_count || 0),
    invoices: (preview.invoices || []).map(row => ({
      invoice_id: Number(row.invoice_id),
      remaining: Number(row.remaining),
    })),
  };
}

function sameMeta(row, wanted) {
  try { return JSON.stringify(JSON.parse(row.meta || '{}')) === JSON.stringify(wanted); }
  catch (_) { return false; }
}

// Serialize every PayMongo QR/hosted creation for one subscriber. Different
// screens may request a balance, advance, or single-invoice payment at the same
// time; one shared queue prevents both requests becoming payable.
function withPaymongoClientLock(clientId, fn) {
  const key = String(clientId);
  const prior = paymentRequestInFlight.get(key) || Promise.resolve();
  const task = prior.catch(() => {}).then(fn);
  paymentRequestInFlight.set(key, task);
  return task.finally(() => {
    if (paymentRequestInFlight.get(key) === task) paymentRequestInFlight.delete(key);
  });
}

// GET /api/paymongo/status
router.get('/status', (req, res) => {
  res.json({ enabled: !!SKEY(), webhook_verification: !!WHSEC(), provider: 'paymongo',
    mode: SKEY().startsWith('sk_live') ? 'live' : SKEY() ? 'test' : null });
});

/**
 * Create (or reuse) a PayMongo v2 Checkout Session for an invoice.
 * Throws Error with .status on failure. Same shape as gateway.createCheckoutForInvoice.
 */
async function createCheckoutForInvoice(invoiceId) {
  if (!SKEY()) throw Object.assign(new Error('PayMongo is not configured. Set PAYMONGO_SECRET_KEY.'), { status: 400 });
  const inv = db.prepare(`
    SELECT i.*, c.name as client_name, c.email as client_email, c.contact as client_contact
    FROM invoices i JOIN clients c ON i.client_id=c.id WHERE i.id=?`).get(invoiceId);
  if (!inv) throw Object.assign(new Error('Invoice not found'), { status: 404 });
  if (inv.status === 'paid') throw Object.assign(new Error('Invoice already paid'), { status: 400 });

  return withPaymongoClientLock(inv.client_id, async () => {
    const existing = await preparePaymongoClientRequest(inv.client_id, {
      invoiceId: inv.id, desiredChannel: 'hosted', amount: inv.amount,
    });
    if (existing) {
      return { ok: true, checkout_url: existing.checkout_url, external_id: existing.external_id, reused: true, invoice: inv };
    }

  const centavos = Math.round(Number(inv.amount) * 100);
  if (centavos < 100) throw Object.assign(new Error('Amount must be at least ₱1.00'), { status: 400 });
  const appUrl = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
  const attributes = {
    line_items: [{
      name: `Invoice #${inv.id}`,
      description: `Internet service billing for ${inv.client_name}`,
      amount: centavos,
      currency: 'PHP',
      quantity: 1,
    }],
    payment_method_types: checkoutPaymentMethods(),
    reference_number: `INV-${inv.id}`,
    description: `Invoice #${inv.id} — ${inv.client_name}`,
    metadata: { invoice_id: String(inv.id), client_id: String(inv.client_id) },
    send_email_receipt: !!inv.client_email,
    show_description: true,
    show_line_items: true,
  };
  if (inv.client_email) attributes.billing = { name: inv.client_name, email: inv.client_email };
  if (appUrl) {
    attributes.success_url = appUrl + '/pay?payment=success';
    attributes.cancel_url = appUrl + '/pay?payment=cancelled';
  }
  const payload = { data: { attributes } };

  const r = await fetch(PM_CHECKOUT, {
    method: 'POST',
    headers: { Authorization: pmAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(PM_TIMEOUT_MS),
  });
  const data = await r.json();
  if (!r.ok) {
    const msg = (data.errors && data.errors[0] && data.errors[0].detail) || `PayMongo error ${r.status}`;
    throw Object.assign(new Error(msg), { status: 502 });
  }
  const session = data.data;
  const attrs = (session && session.attributes) || {};
  if (!session || !session.id || !attrs.checkout_url) {
    throw Object.assign(new Error('PayMongo returned an invalid Checkout Session response.'), { status: 502 });
  }

  db.prepare(`
    INSERT INTO gateway_transactions (invoice_id, provider, external_id, provider_ref, amount, status, checkout_url, raw)
    VALUES (?,?,?,?,?,?,?,?)`
  ).run(inv.id, 'paymongo', session.id, attributes.reference_number, inv.amount, 'pending', attrs.checkout_url, JSON.stringify(data));

    return { ok: true, checkout_url: attrs.checkout_url, external_id: session.id, reference: attributes.reference_number, invoice: inv };
  });
}

// Create (or reuse) a hosted checkout for one atomic advance-payment batch.
// No invoice exists yet: verified settlement creates the old-balance and future-month
// allocations together, so an abandoned checkout leaves no fake invoices behind.
async function createCheckoutForAdvance(preview) {
  if (!SKEY()) throw Object.assign(new Error('PayMongo is not configured. Set PAYMONGO_SECRET_KEY.'), { status: 400 });
  if (!preview || !preview.client || !(Number(preview.total_amount) > 0))
    throw Object.assign(new Error('A valid advance-payment preview is required.'), { status: 400 });
  return withPaymongoClientLock(preview.client.id, async () => {
    const meta = advanceMeta(preview);
    const pending = await preparePaymongoClientRequest(preview.client.id, {
      purpose: 'advance_payment', desiredChannel: 'hosted', amount: preview.total_amount, meta,
    });
    if (pending)
      return { ok: true, checkout_url: pending.checkout_url, external_id: pending.external_id, reused: true };

  const customer = db.prepare('SELECT name,email,contact FROM clients WHERE id=?').get(preview.client.id) || preview.client;
  const centavos = Math.round(Number(preview.total_amount) * 100);
  if (centavos < 100) throw Object.assign(new Error('Amount must be at least ₱1.00'), { status: 400 });
  const reference = `ADV-${preview.client.id}-${Date.now()}`;
  const appUrl = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
  const attributes = {
    line_items: [{
      name: `${preview.months_ahead}-month advance internet payment`,
      description: `Includes open balance of ₱${Number(preview.outstanding_total || 0).toFixed(2)}`,
      amount: centavos, currency: 'PHP', quantity: 1,
    }],
    payment_method_types: checkoutPaymentMethods(),
    reference_number: reference,
    description: `Advance payment — ${customer.name}`,
    metadata: { purpose: 'advance_payment', client_id: String(preview.client.id), months_ahead: String(preview.months_ahead) },
    send_email_receipt: !!customer.email,
    show_description: true,
    show_line_items: true,
  };
  if (customer.email) attributes.billing = { name: customer.name, email: customer.email };
  if (appUrl) {
    attributes.success_url = appUrl + '/pay?payment=advance-success';
    attributes.cancel_url = appUrl + '/pay?payment=cancelled';
  }
  const r = await fetch(PM_CHECKOUT, {
    method: 'POST', headers: { Authorization: pmAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: { attributes } }),
    signal: AbortSignal.timeout(PM_TIMEOUT_MS),
  });
  const data = await r.json();
  if (!r.ok) {
    const msg = (data.errors && data.errors[0] && data.errors[0].detail) || `PayMongo error ${r.status}`;
    throw Object.assign(new Error(msg), { status: 502 });
  }
  const session = data.data, attrs = (session && session.attributes) || {};
  if (!session || !session.id || !attrs.checkout_url)
    throw Object.assign(new Error('PayMongo returned an invalid Checkout Session response.'), { status: 502 });
  db.prepare(`INSERT INTO gateway_transactions
    (invoice_id,provider,external_id,provider_ref,amount,status,checkout_url,raw,purpose,meta)
    VALUES (NULL,'paymongo',?,?,?,?,?,?, 'advance_payment',?)`)
    .run(session.id, reference, preview.total_amount, 'pending', attrs.checkout_url, JSON.stringify(data), JSON.stringify(meta));
    return { ok: true, checkout_url: attrs.checkout_url, external_id: session.id, reference };
  });
}

// Create one hosted checkout for the subscriber's exact aggregate open balance.
// No invoice is singled out: verified settlement allocates oldest-first inside
// the shared atomic balance-payment path.
async function createCheckoutForBalance(preview) {
  if (!SKEY()) throw Object.assign(new Error('PayMongo is not configured. Set PAYMONGO_SECRET_KEY.'), { status: 400 });
  if (!preview || !preview.client || !(Number(preview.total_amount) > 0))
    throw Object.assign(new Error('A valid balance-payment preview is required.'), { status: 400 });
  return withPaymongoClientLock(preview.client.id, async () => {
    const fresh = previewBalancePayment(preview.client.id);
    if (Math.abs(Number(fresh.total_amount) - Number(preview.total_amount)) > 0.005)
      throw Object.assign(new Error('Account balance changed. Review the refreshed amount before continuing.'), {
        status: 409, current_total: fresh.total_amount,
      });
    const meta = balanceMeta(fresh);
    const pending = await preparePaymongoClientRequest(fresh.client.id, {
      purpose: 'balance_payment', desiredChannel: 'hosted', amount: fresh.total_amount, meta,
    });
    if (pending) return { ok: true, checkout_url: pending.checkout_url, external_id: pending.external_id, reused: true };

    const customer = db.prepare('SELECT name,email,contact FROM clients WHERE id=?').get(fresh.client.id) || fresh.client;
    const centavos = Math.round(Number(fresh.total_amount) * 100);
    if (centavos < 100) throw Object.assign(new Error('Amount must be at least ₱1.00'), { status: 400 });
    const reference = `BAL-${fresh.client.id}-${Date.now()}`;
    const appUrl = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
    const attributes = {
      line_items: [{
        name: 'Internet account balance',
        description: `${fresh.open_invoice_count} open invoice${fresh.open_invoice_count === 1 ? '' : 's'}`,
        amount: centavos, currency: 'PHP', quantity: 1,
      }],
      payment_method_types: checkoutPaymentMethods(),
      reference_number: reference,
      description: `Account balance payment — ${customer.name}`,
      metadata: { purpose: 'balance_payment', client_id: String(fresh.client.id) },
      send_email_receipt: !!customer.email,
      show_description: true,
      show_line_items: true,
    };
    if (customer.email) attributes.billing = { name: customer.name, email: customer.email };
    if (appUrl) {
      attributes.success_url = appUrl + '/pay?payment=success';
      attributes.cancel_url = appUrl + '/pay?payment=cancelled';
    }
    const attempts = db.prepare("SELECT COUNT(*) n FROM gateway_transactions WHERE provider='paymongo' AND purpose='balance_payment' AND channel='hosted'").get().n;
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ meta, attempt: Number(attempts) + 1 })).digest('hex').slice(0, 32);
    const r = await fetch(PM_CHECKOUT, {
      method: 'POST',
      headers: { Authorization: pmAuth(), 'Content-Type': 'application/json', 'Idempotency-Key': `balance-checkout-${fingerprint}` },
      body: JSON.stringify({ data: { attributes } }),
      signal: AbortSignal.timeout(PM_TIMEOUT_MS),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (data.errors && data.errors[0] && data.errors[0].detail) || `PayMongo error ${r.status}`;
      throw Object.assign(new Error(msg), { status: 502 });
    }
    const session = data.data, attrs = (session && session.attributes) || {};
    if (!session || !session.id || !attrs.checkout_url)
      throw Object.assign(new Error('PayMongo returned an invalid Checkout Session response.'), { status: 502 });
    try {
      db.prepare(`INSERT INTO gateway_transactions
        (invoice_id,provider,external_id,provider_ref,amount,status,checkout_url,channel,raw,purpose,meta)
        VALUES (NULL,'paymongo',?,?,?,?,?,'hosted',?,'balance_payment',?)`)
        .run(session.id, reference, fresh.total_amount, 'pending', attrs.checkout_url, JSON.stringify(data), JSON.stringify(meta));
    } catch (e) {
      const concurrent = db.prepare("SELECT * FROM gateway_transactions WHERE provider='paymongo' AND external_id=?").get(session.id);
      if (!concurrent) throw e;
      return { ok: true, checkout_url: concurrent.checkout_url, external_id: concurrent.external_id, reused: true };
    }
    return { ok: true, checkout_url: attrs.checkout_url, external_id: session.id, reference };
  });
}

// ── Native QR Ph (EMVCo) via the Payment Intent workflow ──────────────────────
async function pmFetch(path, body, method, options = {}) {
  const headers = { Authorization: pmAuth(), 'Content-Type': 'application/json' };
  if (options.idempotencyKey) headers['Idempotency-Key'] = String(options.idempotencyKey).slice(0, 255);
  const r = await fetch(PM_V1 + path, {
    method: method || 'POST',
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(PM_TIMEOUT_MS),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (data.errors && data.errors[0] && data.errors[0].detail) || ('PayMongo error ' + r.status);
    throw Object.assign(new Error(msg), { status: 502, provider_status: r.status });
  }
  return data;
}

// Close an obsolete hosted request at PayMongo before closing it locally. Hosted
// Checkout Sessions do not expire by themselves, and legacy Links must be archived.
async function retirePaymongoRequest(tx) {
  const id = String(tx.external_id || '');
  const path = id.startsWith('cs_')
    ? '/checkout_sessions/' + encodeURIComponent(id) + '/expire'
    : id.startsWith('link_') ? '/links/' + encodeURIComponent(id) + '/archive'
    : id.startsWith('pi_') ? '/payment_intents/' + encodeURIComponent(id) + '/cancel' : null;
  if (!path) return false;
  const r = await fetch(PM_V1 + path, {
    method: 'POST', headers: { Authorization: pmAuth(), 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(PM_TIMEOUT_MS),
  });
  if (r.ok || r.status === 404 || r.status === 410) return true;
  const data = await r.json().catch(() => ({}));
  const msg = (data.errors && data.errors[0] && data.errors[0].detail) || ('PayMongo retirement error ' + r.status);
  throw Object.assign(new Error(msg), { status: 502, provider_status: r.status });
}
// Pull the QR image/raw payload out of a payment intent's next_action (shape-tolerant).
function extractQr(attrs) {
  const next = attrs.next_action || {};
  const code = next.code || {};
  return {
    qr_image: code.image_url || code.image || next.image_url || null,
    qr_raw: code.raw_value || code.value || code.data || (typeof code === 'string' ? code : null),
  };
}

function storedQr(row) {
  try {
    const saved = JSON.parse(row.raw || '{}');
    const qr = saved.qr || {};
    const expiresAt = Date.parse(saved.expires_at || '');
    if (!(qr.qr_image || qr.qr_raw) || !Number.isFinite(expiresAt) || expiresAt <= Date.now() + 15000) return null;
    return { ...qr, expires_at: new Date(expiresAt).toISOString(), status: saved.status || 'awaiting_next_action' };
  } catch (_) { return null; }
}

function qrExpiredLocally(row) {
  try {
    const expiresAt = Date.parse(JSON.parse(row.raw || '{}').expires_at || '');
    return Number.isFinite(expiresAt) && expiresAt <= Date.now();
  } catch (_) { return false; }
}

function paymongoRequestClientId(row) {
  if (Number(row.invoice_client_id) > 0) return Number(row.invoice_client_id);
  try {
    const id = Number(JSON.parse(row.meta || '{}').client_id);
    if (id > 0) return id;
  } catch (_) {}
  const ref = String(row.provider_ref || '');
  const match = ref.match(/^(?:ADV|ADVQR|BAL|BALQR)-(\d+)(?:-|$)/i);
  return match ? Number(match[1]) : null;
}

// Keep at most one usable request for a subscriber. Every other pending
// PayMongo request (balance, advance, or invoice-backed) is first cancelled or
// expired at the provider, then retired locally. A provider failure aborts the
// new request so the portal never presents two simultaneously payable options.
async function preparePaymongoClientRequest(clientId, wanted) {
  const rows = db.prepare(`SELECT g.*,i.client_id AS invoice_client_id
    FROM gateway_transactions g LEFT JOIN invoices i ON i.id=g.invoice_id
    WHERE g.provider='paymongo' AND g.status='pending' ORDER BY g.id DESC`).all()
    .filter(row => paymongoRequestClientId(row) === Number(clientId));
  let reusable = null;
  for (const row of rows) {
    const sameIdentity = wanted.invoiceId != null
      ? Number(row.invoice_id) === Number(wanted.invoiceId) && !row.purpose
      : row.purpose === wanted.purpose && sameMeta(row, wanted.meta);
    const sameAmount = Math.abs(Number(row.amount) - Number(wanted.amount)) <= 0.005;
    const rowChannel = row.channel === 'qrph' || String(row.external_id || '').startsWith('pi_') ? 'qrph' : 'hosted';
    const usable = wanted.desiredChannel === 'qrph' ? storedQr(row) : !!row.checkout_url;
    if (!reusable && sameIdentity && sameAmount && rowChannel === wanted.desiredChannel && usable) {
      reusable = row;
      continue;
    }
    // Never expose a replacement while an older request may still accept money.
    // If provider retirement fails, propagate the error and leave the row pending.
    if (!await retirePaymongoRequest(row))
      throw Object.assign(new Error('An older PayMongo payment request could not be retired safely.'), { status: 409 });
    db.prepare("UPDATE gateway_transactions SET status='expired',updated_at=datetime('now','localtime') WHERE id=? AND status='pending'").run(row.id);
  }
  return reusable;
}

async function createNativeQrPh({ amount, description, metadata, reference, idempotencyBase }) {
  const centavos = Math.round(Number(amount) * 100);
  if (centavos < 100) throw Object.assign(new Error('Amount must be at least ₱1.00'), { status: 400 });
  const piRes = await pmFetch('/payment_intents', { data: { attributes: {
    amount: centavos, currency: 'PHP', payment_method_allowed: ['qrph'], capture_type: 'automatic',
    description, metadata,
  } } }, 'POST', { idempotencyKey: idempotencyBase + '-intent' });
  const pi = piRes.data;
  const piAttrs = (pi && pi.attributes) || {};
  if (!pi || !/^pi_[A-Za-z0-9]+$/.test(String(pi.id || '')) || !piAttrs.client_key)
    throw Object.assign(new Error('PayMongo returned an invalid Payment Intent.'), { status: 502 });

  const pmRes = await pmFetch('/payment_methods', { data: { attributes: {
    type: 'qrph', expiry_seconds: QRPH_EXPIRY_SECONDS, metadata,
  } } }, 'POST', { idempotencyKey: idempotencyBase + '-method' });
  const pm = pmRes.data;
  if (!pm || !/^pm_[A-Za-z0-9]+$/.test(String(pm.id || '')))
    throw Object.assign(new Error('PayMongo returned an invalid QR Ph Payment Method.'), { status: 502 });

  const atRes = await pmFetch('/payment_intents/' + encodeURIComponent(pi.id) + '/attach', {
    data: { attributes: { payment_method: pm.id, client_key: piAttrs.client_key } },
  }, 'POST', { idempotencyKey: idempotencyBase + '-attach' });
  const attrs = (atRes.data && atRes.data.attributes) || {};
  const qr = extractQr(attrs);
  if (!(qr.qr_image || qr.qr_raw))
    throw Object.assign(new Error('PayMongo created the payment but returned no QR image.'), { status: 502 });
  if (qr.qr_image && !/^data:image\/(?:png|jpe?g|webp|svg\+xml);base64,/i.test(qr.qr_image)
      && !/^https:\/\//i.test(qr.qr_image))
    throw Object.assign(new Error('PayMongo returned an unsupported QR image format.'), { status: 502 });

  const expiresAt = new Date(Date.now() + QRPH_EXPIRY_SECONDS * 1000).toISOString();
  return { intent_id: pi.id, payment_method_id: pm.id, amount: Number(amount), reference,
    status: attrs.status || 'awaiting_next_action', expires_at: expiresAt, ...qr };
}

// Create a native QR Ph code for an invoice → { intent_id, qr_image, qr_raw, amount, reference }.
async function createQrPhForInvoice(invoiceId) {
  if (!SKEY()) throw Object.assign(new Error('PayMongo is not configured. Set PAYMONGO_SECRET_KEY.'), { status: 400 });
  const inv = db.prepare(`SELECT i.*, c.name as client_name FROM invoices i JOIN clients c ON i.client_id=c.id WHERE i.id=?`).get(invoiceId);
  if (!inv) throw Object.assign(new Error('Invoice not found'), { status: 404 });
  if (inv.status === 'paid') throw Object.assign(new Error('Invoice already paid'), { status: 400 });

  return withPaymongoClientLock(inv.client_id, async () => {
    const existing = await preparePaymongoClientRequest(inv.client_id, {
      invoiceId: inv.id, desiredChannel: 'qrph', amount: inv.amount,
    });
    if (existing) {
      const saved = storedQr(existing);
      return { ok: true, intent_id: existing.external_id, amount: inv.amount,
        reference: existing.provider_ref, ...saved, reused: true };
    }

  const reference = `INVQR-${inv.id}`;
  const bucket = Math.floor(Date.now() / (QRPH_EXPIRY_SECONDS * 1000));
  const made = await createNativeQrPh({ amount: inv.amount, reference,
    description: `Invoice #${inv.id} — ${inv.client_name}`,
    metadata: { purpose: 'invoice', invoice_id: String(inv.id) },
    idempotencyBase: `qrph-invoice-${inv.id}-${bucket}`,
  });

  db.prepare(`INSERT INTO gateway_transactions (invoice_id, provider, external_id, provider_ref, amount, status, channel, raw) VALUES (?,?,?,?,?,?,?,?)`)
    .run(inv.id, 'paymongo', made.intent_id, reference, inv.amount, 'pending', 'qrph',
      JSON.stringify({ qr: { qr_image: made.qr_image, qr_raw: made.qr_raw }, status: made.status,
        expires_at: made.expires_at, payment_method_id: made.payment_method_id }));

  const { payment_method_id, ...out } = made;
    return { ok: true, ...out };
  });
}

// Create a native dynamic QR for one atomic advance-payment batch. This keeps the
// customer on /pay and lets the browser display the QR immediately without the
// extra payment-method click imposed by Hosted Checkout.
async function createQrPhForAdvance(preview) {
  if (!SKEY()) throw Object.assign(new Error('PayMongo is not configured. Set PAYMONGO_SECRET_KEY.'), { status: 400 });
  if (!preview || !preview.client || !(Number(preview.total_amount) > 0))
    throw Object.assign(new Error('A valid advance-payment preview is required.'), { status: 400 });
  return withPaymongoClientLock(preview.client.id, async () => {
    const meta = advanceMeta(preview);
    const lockKey = crypto.createHash('sha256').update(JSON.stringify(meta)).digest('hex');
    const existing = await preparePaymongoClientRequest(preview.client.id, {
      purpose: 'advance_payment', desiredChannel: 'qrph', amount: preview.total_amount, meta,
    });
    if (existing) {
      const saved = storedQr(existing);
      return { ok: true, intent_id: existing.external_id, amount: preview.total_amount,
        reference: existing.provider_ref, ...saved, reused: true };
    }

    const customer = db.prepare('SELECT name FROM clients WHERE id=?').get(preview.client.id) || preview.client;
    const bucket = Math.floor(Date.now() / (QRPH_EXPIRY_SECONDS * 1000));
    const reference = `ADVQR-${preview.client.id}-${bucket}`;
    const made = await createNativeQrPh({ amount: preview.total_amount, reference,
      description: `${preview.months_ahead}-month advance internet payment — ${customer.name}`,
      metadata: { purpose: 'advance_payment', client_id: String(preview.client.id), months_ahead: String(preview.months_ahead) },
      idempotencyBase: `qrph-advance-${lockKey.slice(0, 32)}-${bucket}`,
    });
    db.prepare(`INSERT INTO gateway_transactions
      (invoice_id,provider,external_id,provider_ref,amount,status,channel,raw,purpose,meta)
      VALUES (NULL,'paymongo',?,?,?,?,?,?,'advance_payment',?)`)
      .run(made.intent_id, reference, preview.total_amount, 'pending', 'qrph',
        JSON.stringify({ qr: { qr_image: made.qr_image, qr_raw: made.qr_raw }, status: made.status,
          expires_at: made.expires_at, payment_method_id: made.payment_method_id }), JSON.stringify(meta));
    const { payment_method_id, ...out } = made;
    return { ok: true, ...out };
  });
}

async function createQrPhForBalance(preview) {
  if (!SKEY()) throw Object.assign(new Error('PayMongo is not configured. Set PAYMONGO_SECRET_KEY.'), { status: 400 });
  if (!preview || !preview.client || !(Number(preview.total_amount) > 0))
    throw Object.assign(new Error('A valid balance-payment preview is required.'), { status: 400 });
  return withPaymongoClientLock(preview.client.id, async () => {
    const fresh = previewBalancePayment(preview.client.id);
    if (Math.abs(Number(fresh.total_amount) - Number(preview.total_amount)) > 0.005)
      throw Object.assign(new Error('Account balance changed. Review the refreshed amount before continuing.'), {
        status: 409, current_total: fresh.total_amount,
      });
    const meta = balanceMeta(fresh);
    const pending = await preparePaymongoClientRequest(fresh.client.id, {
      purpose: 'balance_payment', desiredChannel: 'qrph', amount: fresh.total_amount, meta,
    });
    if (pending) {
      const saved = storedQr(pending);
      return { ok: true, intent_id: pending.external_id, amount: fresh.total_amount,
        reference: pending.provider_ref, ...saved, reused: true };
    }

    const customer = db.prepare('SELECT name FROM clients WHERE id=?').get(fresh.client.id) || fresh.client;
    const attempts = db.prepare("SELECT COUNT(*) n FROM gateway_transactions WHERE provider='paymongo' AND purpose='balance_payment' AND channel='qrph'").get().n;
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ meta, attempt: Number(attempts) + 1 })).digest('hex').slice(0, 32);
    const reference = `BALQR-${fresh.client.id}-${Date.now()}`;
    const made = await createNativeQrPh({ amount: fresh.total_amount, reference,
      description: `Account balance payment — ${customer.name}`,
      metadata: { purpose: 'balance_payment', client_id: String(fresh.client.id) },
      idempotencyBase: `qrph-balance-${fingerprint}`,
    });
    try {
      db.prepare(`INSERT INTO gateway_transactions
        (invoice_id,provider,external_id,provider_ref,amount,status,channel,raw,purpose,meta)
        VALUES (NULL,'paymongo',?,?,?,?,?,?,'balance_payment',?)`)
        .run(made.intent_id, reference, fresh.total_amount, 'pending', 'qrph',
          JSON.stringify({ qr: { qr_image: made.qr_image, qr_raw: made.qr_raw }, status: made.status,
            expires_at: made.expires_at, payment_method_id: made.payment_method_id }), JSON.stringify(meta));
    } catch (e) {
      const concurrent = db.prepare("SELECT * FROM gateway_transactions WHERE provider='paymongo' AND external_id=?").get(made.intent_id);
      if (!concurrent) throw e;
      const saved = storedQr(concurrent);
      if (!saved) throw e;
      return { ok: true, intent_id: concurrent.external_id, amount: concurrent.amount,
        reference: concurrent.provider_ref, ...saved, reused: true };
    }
    const { payment_method_id, ...out } = made;
    return { ok: true, ...out };
  });
}

// Directly check a QR Ph intent and reconcile if it succeeded (snappy confirm for the pay page).
async function checkQrPhIntent(intentId) {
  if (!SKEY() || !/^pi_[A-Za-z0-9]+$/.test(String(intentId || ''))) return { paid: false, status: 'unknown' };
  const tx = db.prepare("SELECT * FROM gateway_transactions WHERE external_id=? AND provider='paymongo'").get(intentId);
  if (!tx || tx.channel !== 'qrph') return { paid: false, status: 'unknown' };
  const localStatus = String(tx.status || '').toLowerCase();
  if (localStatus === 'paid_unapplied') return { paid: true, status: localStatus, needs_review: true };
  if (['paid', 'settled'].includes(localStatus)) return { paid: true, status: 'succeeded', needs_review: false };
  if (localStatus === 'expired') return { paid: false, status: localStatus, expired: true };
  const data = await pmFetch('/payment_intents/' + encodeURIComponent(intentId), null, 'GET');
  const attrs = (data.data && data.data.attributes) || {};
  const status = String(attrs.status || '').toLowerCase();
  const paid = status === 'succeeded';
  const centavos = Number(attrs.amount);
  if (!Number.isFinite(centavos) || centavos <= 0)
    throw Object.assign(new Error('PayMongo returned no valid payment amount.'), { status: 502 });
  const amount = centavos / 100;
  if (attrs.currency && String(attrs.currency).toUpperCase() !== 'PHP')
    throw Object.assign(new Error('PayMongo returned an unexpected payment currency.'), { status: 409 });
  if (Math.abs(Number(amount) - Number(tx.amount)) > 0.005)
    throw Object.assign(new Error('PayMongo QR amount does not match the payment request.'), { status: 409 });
  let settled = null;
  if (paid) {
    settled = settleGatewayTransaction(tx.id, { status: 'paid', channel: 'qrph' }, {
      amount, method: 'qrph', reference: intentId,
      notes: tx.purpose === 'advance_payment' ? 'PayMongo QR Ph advance payment' : 'PayMongo QR Ph payment',
    });
  }
  const saved = storedQr(tx);
  // PayMongo can continue reporting awaiting_next_action after the attached QR
  // Payment Method's documented expiry. The stored expiry is authoritative for
  // display/reuse; a later verified payment.paid webhook can still settle the row.
  const expired = !paid && !saved && (qrExpiredLocally(tx)
    || ['awaiting_payment_method', 'cancelled', 'failed', 'expired'].includes(status));
  if (expired) db.prepare("UPDATE gateway_transactions SET status='expired',updated_at=datetime('now','localtime') WHERE id=? AND status='pending'").run(tx.id);
  return { paid, status, expired, needs_review: !!(settled && settled.needs_review),
    reconciled_as_credit: !!(settled && settled.reconciled_as_credit) };
}

// POST /api/paymongo/checkout/:invoiceId — create a pay link (staff)
router.post('/checkout/:invoiceId', async (req, res) => {
  try {
    const out = await createCheckoutForInvoice(req.params.invoiceId);
    const { invoice, ...rest } = out;
    res.json(rest);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ── Webhook signature ────────────────────────────────────────────────────────
// Header:  Paymongo-Signature: t=<ts>,te=<test-sig>,li=<live-sig>
// Verify:  HMAC-SHA256(secret, `${t}.${rawBody}`) === te (test) or li (live)
function verifySignature(req) {
  const secret = WHSEC();
  if (!secret) return { ok: false, status: 503, reason: 'not-configured' };
  const parts = {};
  for (const item of String(req.headers['paymongo-signature'] || '').split(',')) {
    const idx = item.indexOf('=');
    if (idx > 0) parts[item.slice(0, idx).trim()] = item.slice(idx + 1).trim();
  }
  const t = parts.t;
  const timestamp = Number(t);
  if (!Number.isInteger(timestamp) || timestamp <= 0)
    return { ok: false, status: 401, reason: 'invalid-timestamp' };
  if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 600)
    return { ok: false, status: 401, reason: 'stale-timestamp' };

  const key = SKEY();
  const signature = key.startsWith('sk_live_') ? parts.li
    : key.startsWith('sk_test_') ? parts.te : '';
  if (!signature || !/^[a-f0-9]{64}$/i.test(signature))
    return { ok: false, status: 401, reason: 'missing-mode-signature' };

  const raw = req.rawBody != null ? req.rawBody : Buffer.from(JSON.stringify(req.body || {}));
  const expected = crypto.createHmac('sha256', secret).update(t + '.' + raw.toString('utf8')).digest('hex');
  const actual = Buffer.from(signature, 'hex');
  const wanted = Buffer.from(expected, 'hex');
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted)
    ? { ok: true }
    : { ok: false, status: 401, reason: 'signature-mismatch' };
}

// POST /api/paymongo/webhook/paymongo — PUBLIC (listed in auth PUBLIC_PATHS)
router.post('/webhook/paymongo', (req, res) => {
  try {
    const sig = verifySignature(req);
    if (!sig.ok) return res.status(sig.status || 401).json({
      error: sig.status === 503 ? 'Webhook verification is not configured' : 'Invalid signature',
    });

    const event = (req.body && req.body.data) || {};
    // PayMongo's current Checkout v2 webhook puts the event type directly in
    // data.type. Keep accepting the legacy JSON:API event envelope as well.
    const legacyEvent = event.attributes || {};
    const isDirectEvent = /\./.test(String(event.type || ''));
    const type  = isDirectEvent ? event.type : (legacyEvent.type || '');
    const res_  = isDirectEvent ? (event.data || {}) : (legacyEvent.data || {});
    const rAttr = res_.attributes || {};

    if (type === 'qrph.expired') {
      const intentId = rAttr.payment_intent_id || rAttr.payment_intent || res_.id;
      const expiredTx = db.prepare("SELECT * FROM gateway_transactions WHERE external_id=? AND provider='paymongo' AND channel='qrph'").get(intentId);
      if (expiredTx) db.prepare("UPDATE gateway_transactions SET status='expired',raw=?,updated_at=datetime('now','localtime') WHERE id=? AND status='pending'")
        .run(JSON.stringify(req.body), expiredTx.id);
      require('../lib/ops-health').recordSuccess('paymongo_webhook', expiredTx ? 'qrph.expired' : 'qrph.expired unknown');
      return res.json({ ok: true, expired: !!expiredTx });
    }

    // Only settle on a supported paid event or an explicitly paid resource.
    if (!['checkout_session.payment.paid', 'link.payment.paid', 'payment.paid'].includes(type)
        && String(rAttr.status).toLowerCase() !== 'paid') {
      require('../lib/ops-health').recordSuccess('paymongo_webhook', 'ignored ' + type);
      return res.json({ ok: true, ignored: type });
    }

    // Find our transaction: resource id matches external_id, else by reference number
    let tx = db.prepare("SELECT * FROM gateway_transactions WHERE external_id=? AND provider='paymongo'").get(res_.id);
    if (!tx && rAttr.reference_number)
      tx = db.prepare("SELECT * FROM gateway_transactions WHERE provider_ref=? AND provider='paymongo'").get(rAttr.reference_number);
    // link.payment.paid: the payment resource carries the parent link under attributes
    if (!tx && rAttr.external_reference_number)
      tx = db.prepare("SELECT * FROM gateway_transactions WHERE provider_ref=? AND provider='paymongo'").get(rAttr.external_reference_number);
    // Native QR Ph payment events identify the Payment resource as `pay_...`.
    // Correlate it to the locally stored Payment Intent (`pi_...`).
    if (!tx && rAttr.payment_intent_id)
      tx = db.prepare("SELECT * FROM gateway_transactions WHERE external_id=? AND provider='paymongo'").get(rAttr.payment_intent_id);
    if (!tx) return res.status(404).json({ error: 'Unknown transaction' });

    const details = paymentDetails(rAttr);
    const channel = details.channel;
    const paidCentavos = Number(details.amount);
    if (!Number.isFinite(paidCentavos) || paidCentavos <= 0)
      throw new Error('PayMongo paid event has no valid amount');
    if (details.currency && String(details.currency).toUpperCase() !== 'PHP')
      throw new Error('PayMongo payment currency is not PHP');

    const method = /gcash/i.test(channel) ? 'gcash'
      : /grab/i.test(channel) ? 'grabpay'
      : /maya|paymaya/i.test(channel) ? 'paymaya'
      : /qrph|qr/i.test(channel) ? 'qrph'
      : /card/i.test(channel) ? 'card' : 'online';
    const settled = settleGatewayTransaction(tx.id, { status: 'paid', channel, raw: JSON.stringify(req.body) }, {
      amount: paidCentavos / 100,
      method,
      reference: details.paymentId || res_.id || tx.provider_ref || tx.external_id,
      notes: `PayMongo ${channel || 'online'} payment`,
    });
    if (settled.needs_review) {
      console.error(`[PayMongo] Captured payment #${tx.id} requires manual allocation review`);
    } else if (!settled.already_settled) {
      if (tx.purpose === 'vendo_topup') console.warn('[PayMongo] Ignoring vendo_topup tx (piso-WiFi module removed):', tx.id);
      else if (tx.purpose === 'advance_payment') console.log(`[PayMongo] Advance payment #${tx.id} settled via ${channel || 'paymongo'}`);
      else if (tx.purpose === 'balance_payment') console.log(`[PayMongo] Balance payment #${tx.id} settled via ${channel || 'paymongo'}`);
      else console.log(`[PayMongo] Invoice #${tx.invoice_id} paid via ${channel || 'paymongo'}`);
    }
    require('../lib/ops-health').recordSuccess('paymongo_webhook', type || 'accepted');
    res.json({ ok: true });
  } catch (e) {
    try { require('../lib/ops-health').recordError('paymongo_webhook', e); } catch (_) {}
    console.error('[PayMongo] webhook error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Polling safety-net ────────────────────────────────────────────────────────
// Catches payments the webhook missed (server down, tunnel blip, etc.). Asks
// PayMongo about each still-pending link; reconciles any that are now paid.
// Idempotent with the webhook: once a tx is 'paid' it's no longer polled, and
// markInvoicePaid is skipped if the invoice is already settled.
async function pollPendingPaymongo(maxAgeHours = 96) {
  if (!SKEY()) return 'PayMongo not configured';
  const rows = db.prepare(`
    SELECT g.*,i.status AS invoice_status
    FROM gateway_transactions g LEFT JOIN invoices i ON i.id=g.invoice_id
    WHERE g.provider='paymongo' AND g.status='pending'
      AND (g.channel='qrph' OR g.purpose IN ('vendo_topup','balance_payment')
        OR (g.invoice_id IS NOT NULL AND (i.id IS NULL OR i.status IN ('paid','void')))
        OR g.created_at >= datetime('now','localtime', ?))
  `).all('-' + Number(maxAgeHours) + ' hours');
  let reconciled = 0, checked = 0, errors = 0, expired = 0;
  for (const tx of rows) {
    try {
      checked++;
      const externalId = String(tx.external_id || '');
      const isIntent = tx.channel === 'qrph' || externalId.startsWith('pi_');
      const isCheckout = externalId.startsWith('cs_');
      const obsolete = tx.purpose === 'vendo_topup'
        || (Number(tx.invoice_id) > 0 && (!tx.invoice_status || ['paid', 'void'].includes(String(tx.invoice_status).toLowerCase())));
      const path = isIntent ? '/payment_intents/' : isCheckout ? '/checkout_sessions/' : '/links/';
      const r = await fetch(PM_V1 + path + encodeURIComponent(externalId), {
        headers: { Authorization: pmAuth() }, signal: AbortSignal.timeout(PM_TIMEOUT_MS),
      });
      if (!r.ok) {
        // 404 = link no longer exists (deleted, wrong mode, or long expired).
        // Mark it so it stops being polled forever.
        if (r.status === 404 || r.status === 410) {
          db.prepare(`UPDATE gateway_transactions SET status='expired', updated_at=datetime('now','localtime') WHERE id=?`).run(tx.id);
          expired++;
        } else errors++;
        continue;
      }
      const data  = await r.json();
      const attrs = (data.data && data.data.attributes) || {};
      const details = paymentDetails(attrs);
      // Checkout Sessions now retain their active/expired management status; their
      // nested Payment object is the payment outcome. Legacy Links still use paid.
      const providerStatus = String(attrs.status).toLowerCase();
      const providerPaid = isIntent ? providerStatus === 'succeeded'
        : providerStatus === 'paid' || String(details.paymentStatus).toLowerCase() === 'paid';
      if (!providerPaid) {
        if (obsolete && await retirePaymongoRequest(tx)) {
          db.prepare("UPDATE gateway_transactions SET status='expired',updated_at=datetime('now','localtime') WHERE id=? AND status='pending'").run(tx.id);
          expired++;
          continue;
        }
        if (isIntent && qrExpiredLocally(tx)) {
          db.prepare("UPDATE gateway_transactions SET status='expired',updated_at=datetime('now','localtime') WHERE id=? AND status='pending'").run(tx.id);
          expired++;
        }
        continue;
      }

      let channel = details.channel;
      if (isIntent && !channel) channel = 'qrph';
      const paidCentavos = Number(details.amount);
      if (!Number.isFinite(paidCentavos) || paidCentavos <= 0) { errors++; continue; }
      if (details.currency && String(details.currency).toUpperCase() !== 'PHP') { errors++; continue; }
      const method = /gcash/i.test(channel) ? 'gcash'
        : /grab/i.test(channel) ? 'grabpay'
        : /maya|paymaya/i.test(channel) ? 'paymaya'
        : /qrph|qr/i.test(channel) ? 'qrph'
        : /card/i.test(channel) ? 'card' : 'online';
      const settled = settleGatewayTransaction(tx.id, { status: 'paid', channel }, {
        amount: paidCentavos / 100,
        method, reference: details.paymentId || tx.external_id,
        notes: `PayMongo ${channel || 'online'} payment (polled)`,
      });
      if (settled.needs_review) {
        errors++;
        console.error(`[PayMongo] Captured payment #${tx.id} requires manual allocation review`);
      } else if (!settled.already_settled) {
        reconciled++;
        console.log(tx.purpose === 'advance_payment'
          ? `[PayMongo] Poll reconciled advance payment #${tx.id} via ${channel || 'paymongo'}`
          : tx.purpose === 'balance_payment'
            ? `[PayMongo] Poll reconciled balance payment #${tx.id} via ${channel || 'paymongo'}`
            : `[PayMongo] Poll reconciled invoice #${tx.invoice_id} via ${channel || 'paymongo'}`);
      }
    } catch (e) { errors++; }
  }
  let access;
  try {
    access = await reconnectPaidClients();
    if (access.errors) errors += access.errors;
  } catch (e) {
    errors++;
    access = { restored: 0, already_correct: 0, errors: 1, failed: e.message };
    try { require('../lib/ops-health').recordError('paid_client_access', e); } catch (_) {}
  }
  if (access && !access.failed) {
    try { require('../lib/ops-health').recordSuccess('paid_client_access',
      `${access.restored || 0} restored, ${access.errors || 0} errors`); } catch (_) {}
  }
  const accessSummary = access && access.skipped
    ? `access skipped: ${access.skipped}`
    : access && access.failed
      ? `access reconnect failed: ${access.failed}`
      : `access ${access.restored || 0} restored, ${access.already_correct || 0} already correct`;
  return `${reconciled} reconciled, ${checked} checked, ${expired} expired, ${errors} errors; ${accessSummary}`;
}

// POST /api/paymongo/sync — manual "check payments now" (staff)
router.post('/sync', async (req, res) => {
  try { res.json({ ok: true, result: await pollPendingPaymongo() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports.createCheckoutForInvoice = createCheckoutForInvoice;
module.exports.createCheckoutForAdvance = createCheckoutForAdvance;
module.exports.createCheckoutForBalance = createCheckoutForBalance;
module.exports.createQrPhForInvoice = createQrPhForInvoice;
module.exports.createQrPhForAdvance = createQrPhForAdvance;
module.exports.createQrPhForBalance = createQrPhForBalance;
module.exports.checkQrPhIntent = checkQrPhIntent;
module.exports.pollPendingPaymongo = pollPendingPaymongo;
module.exports._test = { checkoutPaymentMethods, paymentDetails, extractQr, advanceMeta, balanceMeta };
