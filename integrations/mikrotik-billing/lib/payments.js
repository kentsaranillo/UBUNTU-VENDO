'use strict';
/**
 * Shared, atomic payment settlement. All database mutations commit together;
 * RouterOS and notification side effects start only after the commit succeeds.
 */
const db = require('../db/database');
const { localDateStr } = require('./dates');

const n = v => (v == null || v === '') ? null : v;
const money = v => Math.round((Number(v) || 0) * 100) / 100;
const fail = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, ...extra });
function validLocalDate(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3];
}

function advanceDueDate(baseDate, dueDay) {
  const day = Math.min(28, Math.max(1, parseInt(dueDay, 10) || 1));
  const raw = String(baseDate || localDateStr());
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const base = m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date();
  return localDateStr(new Date(base.getFullYear(), base.getMonth() + 1, day));
}

function applyInvoicePayment(invoiceId, opts = {}) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id=?').get(invoiceId);
  if (!invoice) throw fail('Invoice not found', 404);
  if (invoice.status === 'paid') return { result: { ok: true, invoice, payment_id: null, already_paid: true }, effect: null };

  const payDate = n(opts.date) || localDateStr();
  if (!validLocalDate(payDate)) throw fail('Payment date must be a valid YYYY-MM-DD date');
  const payAmount = (opts.amount != null && opts.amount !== '') ? Number(opts.amount) : Number(invoice.amount || 0);
  if (!Number.isFinite(payAmount) || payAmount <= 0) throw fail('Payment amount must be greater than zero');

  const pr = db.prepare(`INSERT INTO payments
    (invoice_id,client_id,amount,method,reference,date,notes,batch_id)
    VALUES (?,?,?,?,?,?,?,?)`
  ).run(invoiceId, invoice.client_id, money(payAmount), n(opts.method) || 'cash', n(opts.reference), payDate, n(opts.notes), n(opts.batch_id));

  const paidSoFar = money(db.prepare('SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE invoice_id=?').get(invoiceId).s);
  const fullyPaid = paidSoFar + 0.005 >= Number(invoice.amount || 0);
  const overpaid = money(paidSoFar - Number(invoice.amount || 0));
  let credited = 0;
  if (overpaid > 0.005) {
    db.prepare('UPDATE clients SET balance = ROUND(COALESCE(balance,0) + ?, 2) WHERE id=?').run(overpaid, invoice.client_id);
    credited = overpaid;
    db.prepare("UPDATE payments SET notes = COALESCE(NULLIF(TRIM(notes),'') || ' | ','') || ? WHERE id=?")
      .run('overpayment of ' + overpaid.toFixed(2) + ' held as account credit', pr.lastInsertRowid);
  }

  db.prepare('UPDATE invoices SET status=?, paid_date=? WHERE id=?')
    .run(fullyPaid ? 'paid' : 'partial', fullyPaid ? payDate : null, invoiceId);

  let restore = null;
  if (fullyPaid) {
    const client = db.prepare('SELECT * FROM clients WHERE id=?').get(invoice.client_id);
    if (client) {
      if (client.due_day && Number(invoice.advances_due_date == null ? 1 : invoice.advances_due_date) === 1) {
        // Keep the configured billing anniversary. A receipt advances the service
        // cycle, but its payment date never becomes the next due date.
        const next = advanceDueDate(client.next_due_date || localDateStr(), client.due_day);
        db.prepare('UPDATE clients SET next_due_date=? WHERE id=?').run(next, client.id);
      }
      if (['suspended', 'non-payment'].includes(client.status) && client.pppoe_username) {
        let grace = 5;
        try {
          const g = db.prepare("SELECT value FROM settings WHERE key='billing_grace_days'").get();
          if (g && g.value != null && g.value !== '') { const v = parseInt(g.value, 10); grace = Number.isFinite(v) ? v : 5; }
        } catch (_) {}
        const stillOverdue = client.grace_until && client.grace_until >= localDateStr() ? 0 : db.prepare(
          "SELECT COUNT(*) c FROM invoices i WHERE client_id=? AND status IN ('unpaid','partial') AND due_date < date('now','localtime',?) AND amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005"
        ).get(client.id, '-' + grace + ' days').c;
        if (stillOverdue === 0) {
          db.prepare("UPDATE clients SET status='active' WHERE id=?").run(client.id);
          const router = db.prepare('SELECT * FROM mikrotik_routers WHERE enabled=1 ORDER BY id LIMIT 1').get();
          const plan = client.plan_id ? db.prepare('SELECT mikrotik_profile,name FROM plans WHERE id=?').get(client.plan_id) : null;
          if (router) restore = { router, username: client.pppoe_username, profile: (plan && (plan.mikrotik_profile || plan.name)) || 'default' };
        }
      }
      const remainingOpen = db.prepare("SELECT COUNT(*) c FROM invoices i WHERE client_id=? AND status IN ('unpaid','partial') AND amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005")
        .get(client.id).c;
      if (remainingOpen === 0) db.prepare('UPDATE clients SET grace_until=NULL WHERE id=?').run(client.id);
    }
  }

  return {
    result: { ok: true, invoice, payment_id: Number(pr.lastInsertRowid), status: fullyPaid ? 'paid' : 'partial', paid_so_far: paidSoFar, fully_paid: fullyPaid, credited },
    effect: {
      restore,
      sms: opts.suppress_sms ? null : { client_id: invoice.client_id, amount: money(payAmount), method: opts.method || 'cash', balance: Math.max(0, money(Number(invoice.amount || 0) - paidSoFar)), reference: n(opts.reference) },
    },
  };
}

function runPostCommit(effect) {
  if (!effect) return;
  if (effect.restore) {
    const { router, username, profile } = effect.restore;
    const { withRestClient } = require('./routeros');
    withRestClient({ host: router.host, port: router.port, user: router.username, password: router.password }, async cl => {
      const all = await cl.write('/ppp/secret/print', {}, ['?service=pppoe']);
      const secret = all.find(x => x.name === username);
      if (secret) await cl.write('/ppp/secret/set', { '.id': secret['.id'], profile, disabled: 'false' });
      const active = await cl.write('/ppp/active/print', {}, ['?name=' + username]);
      for (const row of active) await cl.write('/ppp/active/remove', { '.id': row['.id'] });
    }).catch(e => console.warn('[Auto restore PPPoE]', e.message));
  }
  if (effect.sms) try { require('./sms').sendPaymentConfirmation(effect.sms); } catch (_) {}
}

function billingGraceDays() {
  let grace = 5;
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key='billing_grace_days'").get();
    if (row && row.value != null && row.value !== '') {
      const parsed = parseInt(row.value, 10);
      if (Number.isFinite(parsed)) grace = parsed;
    }
  } catch (_) {}
  return Math.max(0, grace);
}

function logPaidReconnect(routerId, username, status, message) {
  try {
    db.prepare('INSERT INTO mikrotik_sync_log (router_id,action,target,status,message) VALUES (?,?,?,?,?)')
      .run(routerId, 'paid_auto_reconnect', username, status, String(message || '').slice(0, 500) || null);
  } catch (_) {}
}

/**
 * Repair billing/RouterOS drift after a verified payment.
 *
 * Settlement deliberately commits money before touching the router. If that
 * post-commit RouterOS call fails once, the gateway transaction is already paid
 * and will not be settled again. The payment checker therefore calls this pass
 * on every run so eligible clients are eventually restored without duplicating
 * any payment.
 */
async function reconnectPaidClients(options = {}) {
  const router = options.router || db.prepare(
    "SELECT * FROM mikrotik_routers WHERE enabled=1 AND (role IS NULL OR role!='vendo') ORDER BY id LIMIT 1"
  ).get() || db.prepare('SELECT * FROM mikrotik_routers WHERE enabled=1 ORDER BY id LIMIT 1').get();
  if (!router) return { eligible: 0, restored: 0, created: 0, dropped: 0, already_correct: 0, errors: 0, skipped: 'No router configured' };

  const graceModifier = '-' + billingGraceDays() + ' days';
  const onlyClientId = Number.isInteger(+options.client_id) && +options.client_id > 0 ? +options.client_id : null;
  const clients = db.prepare(`
    SELECT c.id,c.name,c.status,c.pppoe_username,c.pppoe_password,
           COALESCE(NULLIF(TRIM(p.mikrotik_profile),''),NULLIF(TRIM(p.name),''),'default') AS plan_profile
    FROM clients c LEFT JOIN plans p ON p.id=c.plan_id
    WHERE c.status IN ('active','non-payment')
      AND c.pppoe_username IS NOT NULL AND TRIM(c.pppoe_username)!=''
      AND (? IS NULL OR c.id=?)
      AND (
        (c.grace_until IS NOT NULL AND c.grace_until >= date('now','localtime'))
        OR (
          NOT EXISTS (
            SELECT 1 FROM invoices i
            WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
              AND i.amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005
              AND i.due_date IS NOT NULL AND i.due_date < date('now','localtime',?)
          )
          AND NOT (
            c.next_due_date IS NOT NULL AND c.next_due_date < date('now','localtime',?)
            AND EXISTS (SELECT 1 FROM invoices i WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
              AND i.amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005)
          )
        )
      )
    ORDER BY c.id
  `).all(onlyClientId, onlyClientId, graceModifier, graceModifier);
  if (!clients.length) return { eligible: 0, restored: 0, created: 0, dropped: 0, already_correct: 0, errors: 0 };

  const connect = options.connect || require('./routeros').withRestClient;
  const result = { eligible: clients.length, restored: 0, created: 0, dropped: 0, already_correct: 0, errors: 0 };
  if (options.dry_run) Object.assign(result, { dry_run: true, would_restore: 0, would_create: 0, would_drop: 0 });
  await connect({ host: router.host, port: router.port, user: router.username, password: router.password }, async cl => {
    const beforeSecrets = await cl.write('/ppp/secret/print', {}, ['?service=pppoe']);
    const beforeByName = Object.fromEntries(beforeSecrets.map(row => [row.name, row]));
    const sessions = await cl.write('/ppp/active/print');
    const sessionByName = Object.fromEntries(sessions.map(row => [row.name, row]));
    const pending = [];

    for (const client of clients) {
      const secret = beforeByName[client.pppoe_username];
      const routerDrift = !secret || String(secret.disabled) === 'true' || String(secret.profile || '') !== client.plan_profile;
      const dbDrift = client.status === 'non-payment';
      if (!routerDrift && !dbDrift) { result.already_correct++; continue; }
      if (options.dry_run) {
        result.would_restore++;
        if (!secret) result.would_create++;
        if (routerDrift && sessionByName[client.pppoe_username]) result.would_drop++;
        continue;
      }
      try {
        if (!secret) {
          await cl.write('/ppp/secret/add', {
            name: client.pppoe_username, password: client.pppoe_password || '', service: 'pppoe',
            profile: client.plan_profile, comment: client.name || '', disabled: 'false',
          });
          result.created++;
        } else if (routerDrift) {
          await cl.write('/ppp/secret/set', { '.id': secret['.id'], profile: client.plan_profile, disabled: 'false' });
        }
        if (routerDrift && sessionByName[client.pppoe_username]) {
          await cl.write('/ppp/active/remove', { '.id': sessionByName[client.pppoe_username]['.id'] });
          result.dropped++;
        }
        pending.push(client);
      } catch (e) {
        result.errors++;
        logPaidReconnect(router.id, client.pppoe_username, 'error', e.message);
      }
    }

    if (pending.length) {
      const verifiedSecrets = await cl.write('/ppp/secret/print', {}, ['?service=pppoe']);
      const verifiedByName = Object.fromEntries(verifiedSecrets.map(row => [row.name, row]));
      for (const client of pending) {
        const verified = verifiedByName[client.pppoe_username];
        if (!verified || String(verified.disabled) === 'true' || String(verified.profile || '') !== client.plan_profile) {
          result.errors++;
          logPaidReconnect(router.id, client.pppoe_username, 'error', 'Router verification did not confirm the enabled plan profile');
          continue;
        }
        if (client.status === 'non-payment') db.prepare("UPDATE clients SET status='active' WHERE id=?").run(client.id);
        result.restored++;
        logPaidReconnect(router.id, client.pppoe_username, 'ok',
          `verified profile=${client.plan_profile}; stale sessions dropped=${sessionByName[client.pppoe_username] ? 1 : 0}`);
      }
    }
  });
  if (!options.dry_run) db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(router.id);
  return result;
}

function markInvoicePaid(invoiceId, opts = {}) {
  let applied;
  db.transaction(() => { applied = applyInvoicePayment(invoiceId, opts); })();
  runPostCommit(applied.effect);
  return applied.result;
}

function loadAdvanceClient(clientId) {
  const client = db.prepare(`SELECT c.id,c.name,c.account_no,c.contact,c.status,c.is_free,c.due_day,
      c.next_due_date,c.monthly_amount,c.plan_id,p.name AS plan_name,p.price,p.billing_cycle,
      COALESCE(c.monthly_amount,p.price) AS monthly_rate
    FROM clients c LEFT JOIN plans p ON p.id=c.plan_id WHERE c.id=?`).get(clientId);
  if (!client) throw fail('Client not found', 404);
  client.monthly_rate = money(client.monthly_rate);
  return client;
}

function advanceClient(clientId) {
  const client = loadAdvanceClient(clientId);
  if (!client.plan_id || client.billing_cycle !== 'monthly') throw fail('Advance payment requires a monthly plan');
  if (Number(client.is_free || 0)) throw fail('Free-service accounts cannot receive an advance payment');
  if (!client.due_day) throw fail('Set the client billing due day before accepting an advance payment');
  if (!(Number(client.monthly_rate) > 0)) throw fail('The client monthly rate must be greater than zero');
  if (String(client.status || '').toLowerCase() === 'inactive') throw fail('Inactive accounts cannot receive an advance payment');
  return client;
}

function openInvoiceAllocations(clientId) {
  return db.prepare(`SELECT i.id AS invoice_id,i.amount,i.due_date,i.issue_date,i.notes,i.advances_due_date,
      ROUND(COALESCE(SUM(p.amount),0),2) AS paid,
      ROUND(i.amount-COALESCE(SUM(p.amount),0),2) AS remaining
    FROM invoices i LEFT JOIN payments p ON p.invoice_id=i.id
    WHERE i.client_id=? AND i.status IN ('unpaid','partial')
    GROUP BY i.id HAVING remaining>0.005
    ORDER BY COALESCE(i.due_date,i.issue_date,'9999-12-31'),i.id`).all(clientId)
    .map(r => ({ ...r, amount: money(r.amount), paid: money(r.paid), remaining: money(r.remaining) }));
}

// One account-level payment request for every currently open invoice. This is
// deliberately separate from the month-based advance preview: suspended,
// inactive, free-service, and non-monthly accounts may still owe legitimate
// invoice balances and must be able to settle money already billed.
function previewBalancePayment(clientId) {
  const id = parseInt(clientId, 10);
  if (!(id > 0)) throw fail('client_id is required');
  const client = loadAdvanceClient(id);
  const invoices = openInvoiceAllocations(id);
  const totalAmount = money(invoices.reduce((sum, row) => sum + row.remaining, 0));
  if (!(totalAmount > 0.005)) throw fail('This account has no open invoice balance', 409, { current_total: 0 });
  return {
    client,
    invoices,
    open_invoice_count: invoices.length,
    total_amount: totalAmount,
  };
}

function previewAdvancePayment(clientId, monthsAhead) {
  const id = parseInt(clientId, 10);
  const months = parseInt(monthsAhead, 10);
  if (!(id > 0)) throw fail('client_id is required');
  if (!(months >= 1 && months <= 12) || months !== Number(monthsAhead)) throw fail('months must be a whole number from 1 to 12');
  const client = advanceClient(id);
  const outstanding = openInvoiceAllocations(id);
  let cursor = client.next_due_date || localDateStr();
  for (const row of outstanding) {
    row.next_due_after = advanceDueDate(cursor, client.due_day);
    cursor = row.next_due_after;
  }
  const future = [];
  for (let i = 0; i < months; i++) {
    const dueDate = cursor;
    cursor = advanceDueDate(cursor, client.due_day);
    future.push({ sequence: i + 1, due_date: dueDate, amount: client.monthly_rate, next_due_after: cursor });
  }
  const outstandingTotal = money(outstanding.reduce((s, r) => s + r.remaining, 0));
  const advanceTotal = money(client.monthly_rate * months);
  return {
    client,
    months_ahead: months,
    outstanding,
    future,
    outstanding_total: outstandingTotal,
    advance_total: advanceTotal,
    total_amount: money(outstandingTotal + advanceTotal),
    previous_next_due_date: client.next_due_date,
    coverage_start: future.length ? future[0].due_date : null,
    coverage_end: future.length ? future[future.length - 1].due_date : null,
    final_next_due_date: cursor,
    due_advances: outstanding.length + future.length,
  };
}

function previewCustomAdvancePayment(clientId, amount, options = {}) {
  const id = parseInt(clientId, 10);
  const received = money(amount);
  if (!(id > 0)) throw fail('client_id is required');
  if (!Number.isFinite(Number(amount)) || received <= 0) throw fail('Custom advance amount must be greater than zero');
  // A manually initiated advance must pass the normal account eligibility rules.
  // A payment already captured by a verified gateway cannot be rejected after the
  // fact, so its safe fallback may allocate current arrears and hold the remainder
  // as account credit even if the plan/account changed while the QR was pending.
  const client = options.allow_ineligible ? loadAdvanceClient(id) : advanceClient(id);
  const outstanding = openInvoiceAllocations(id);
  let available = received;
  let cursor = client.next_due_date || localDateStr();
  let dueAdvances = 0;
  const allocations = [];
  for (const row of outstanding) {
    if (available <= 0.005) break;
    const applied = money(Math.min(row.remaining, available));
    const fullyPaid = applied + 0.005 >= row.remaining;
    let nextDueAfter = cursor;
    if (fullyPaid && client.due_day && Number(row.advances_due_date == null ? 1 : row.advances_due_date) === 1) {
      nextDueAfter = advanceDueDate(cursor, client.due_day);
      cursor = nextDueAfter;
      dueAdvances++;
    }
    allocations.push({ ...row, applied, fully_paid: fullyPaid, next_due_after: nextDueAfter });
    available = money(available - applied);
  }
  const outstandingApplied = money(allocations.reduce((sum, row) => sum + row.applied, 0));
  return {
    kind: 'custom_credit', client, amount_received: received, outstanding: allocations,
    outstanding_total: money(outstanding.reduce((sum, row) => sum + row.remaining, 0)),
    outstanding_applied: outstandingApplied, credit_amount: available,
    previous_next_due_date: client.next_due_date, final_next_due_date: dueAdvances ? cursor : client.next_due_date,
    due_advances: dueAdvances,
  };
}

function getAdvancePayment(batchId) {
  const batch = db.prepare(`SELECT b.*,c.name AS client_name,c.account_no,c.contact
    FROM payment_batches b JOIN clients c ON c.id=b.client_id WHERE b.id=?`).get(batchId);
  if (!batch) throw fail('Advance payment batch not found', 404);
  const allocations = db.prepare(`SELECT p.id AS payment_id,p.invoice_id,p.amount,p.method,p.reference,p.date,p.notes,
      p.reverses_payment_id,i.due_date,i.issue_date,i.status AS invoice_status,i.payment_batch_id,
      CASE WHEN p.invoice_id IS NULL THEN 'account_credit'
           WHEN i.payment_batch_id=? THEN 'advance_month' ELSE 'outstanding' END AS allocation_type
    FROM payments p LEFT JOIN invoices i ON i.id=p.invoice_id
    WHERE p.batch_id=? ORDER BY p.id`).all(batch.id, batch.id);
  return { ...batch, allocations };
}

// Apply a custom amount inside the caller's transaction. The public wrapper below
// supplies the transaction; gateway settlement also uses this after a verified
// payment when the original whole-month preview no longer matches current billing.
function applyCustomAdvancePayment(opts = {}) {
  const key = String(opts.idempotency_key || '').trim();
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) throw fail('A valid idempotency key is required');
  const paymentDate = String(opts.date || localDateStr());
  if (!validLocalDate(paymentDate)) throw fail('Payment date must be a valid YYYY-MM-DD date');
  const method = String(opts.method || 'cash').trim().toLowerCase();
  const methods = ['cash', 'manual', 'gcash', 'maya', 'paymaya', 'bank_transfer', 'bank', 'card', 'paymongo', 'xendit', 'qrph', 'grabpay', 'online', 'otc', 'cheque', 'other'];
  if (!methods.includes(method)) throw fail('Unsupported payment method');
  const reference = n(String(opts.reference || '').trim().slice(0, 120));
  const actor = n(String(opts.actor || '').trim().slice(0, 80));
  const batchKind = opts.kind === 'balance_payment' ? 'balance_payment' : 'custom_credit';
  const batchLabel = batchKind === 'balance_payment' ? 'Balance payment' : 'Custom advance';
  const expected = money(opts.expected_total);
  if (!Number.isFinite(Number(opts.expected_total)) || expected <= 0) throw fail('Preview the custom amount before posting');

  const prior = db.prepare('SELECT id,client_id FROM payment_batches WHERE idempotency_key=?').get(key);
  if (prior) {
    if (Number(prior.client_id) !== Number(opts.client_id)) throw fail('Idempotency key was already used for another client', 409);
    return { result: { ...getAdvancePayment(prior.id), duplicate: true }, effect: null };
  }
  const preview = previewCustomAdvancePayment(opts.client_id, opts.amount, {
    allow_ineligible: !!opts.allow_ineligible,
  });
  if (Math.abs(preview.amount_received - expected) > 0.005)
    throw fail('Payment amount changed. Review the refreshed preview before posting.', 409, { current_total: preview.amount_received });
  const br = db.prepare(`INSERT INTO payment_batches
    (idempotency_key,client_id,kind,months_ahead,total_amount,method,reference,payment_date,
     previous_next_due_date,final_next_due_date,due_advances,created_by)
    VALUES (?,?,?,0,?,?,?,?,?,?,?,?)`).run(
    key, preview.client.id, batchKind, preview.amount_received, method, reference, paymentDate,
    preview.previous_next_due_date, preview.final_next_due_date, preview.due_advances, actor
  );
  const batchId = Number(br.lastInsertRowid);
  let restore = null;
  const allocations = [];
  for (const row of preview.outstanding) {
    const applied = applyInvoicePayment(row.invoice_id, {
      amount: row.applied, method, reference, date: paymentDate, batch_id: batchId,
      notes: `${batchLabel} batch #${batchId} — open balance`, suppress_sms: true,
    });
    if (applied.effect && applied.effect.restore) restore = applied.effect.restore;
    allocations.push({ invoice_id: row.invoice_id, amount: row.applied, due_date: row.due_date, allocation_type: 'outstanding' });
  }
  if (preview.credit_amount > 0.005) {
    const pr = db.prepare(`INSERT INTO payments
      (invoice_id,client_id,amount,method,reference,date,notes,batch_id)
      VALUES (NULL,?,?,?,?,?,?,?)`).run(
      preview.client.id, preview.credit_amount, method, reference, paymentDate,
      `${batchLabel} batch #${batchId} — account credit`, batchId
    );
    db.prepare('UPDATE clients SET balance=ROUND(COALESCE(balance,0)+?,2) WHERE id=?')
      .run(preview.credit_amount, preview.client.id);
    allocations.push({ payment_id: Number(pr.lastInsertRowid), invoice_id: null, amount: preview.credit_amount, due_date: null, allocation_type: 'account_credit' });
  }
  const clientAfter = db.prepare('SELECT next_due_date FROM clients WHERE id=?').get(preview.client.id);
  if (!clientAfter || clientAfter.next_due_date !== preview.final_next_due_date)
    throw fail('Custom allocation did not reach the expected next billing date', 409);
  const allocated = money(db.prepare('SELECT COALESCE(SUM(amount),0) s FROM payments WHERE batch_id=? AND reverses_payment_id IS NULL').get(batchId).s);
  if (Math.abs(allocated - preview.amount_received) > 0.005) throw fail('Custom allocations do not match the receipt total', 409);
  const openBalance = money(db.prepare(`SELECT COALESCE(SUM(i.amount-COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0)),0) s
    FROM invoices i WHERE i.client_id=? AND i.status IN ('unpaid','partial')
      AND i.amount-COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0)>0.005`).get(preview.client.id).s);
  const effect = { restore, sms: { client_id: preview.client.id, amount: preview.amount_received, method, balance: Math.max(0, openBalance), reference } };
  const result = { ...getAdvancePayment(batchId), duplicate: false, preview, allocations };
  return { result, effect };
}

function recordCustomAdvancePayment(opts = {}) {
  let applied;
  db.transaction(() => { applied = applyCustomAdvancePayment(opts); })();
  if (!applied.result.duplicate) runPostCommit(applied.effect);
  return applied.result;
}

// Verify a portal proof and post its financial effect in the same transaction.
// Invoice-less proofs are account-level receipts: allocate oldest-first and hold
// only a genuine remainder as credit. The proof id is the durable idempotency key,
// so retries cannot duplicate either allocations or credit.
function verifyPaymentProof(proofId, opts = {}) {
  const id = parseInt(proofId, 10);
  if (!(id > 0)) throw fail('Proof id is required');
  let out;
  let effect = null;
  db.transaction(() => {
    const proof = db.prepare('SELECT * FROM payment_proofs WHERE id=?').get(id);
    if (!proof) throw fail('Proof not found', 404);
    if (proof.status === 'verified') {
      let payment = null;
      if (proof.invoice_id) {
        payment = db.prepare("SELECT * FROM payments WHERE invoice_id=? AND notes=? ORDER BY id DESC LIMIT 1")
          .get(proof.invoice_id, `Verified proof of payment #${id}`) || null;
      } else {
        const batch = db.prepare('SELECT id FROM payment_batches WHERE idempotency_key=?').get(`payment-proof:${id}`);
        payment = batch ? getAdvancePayment(batch.id) : null;
      }
      out = { ok: true, already_verified: true, invoice_id: proof.invoice_id || null, payment };
      return;
    }
    if (proof.status !== 'pending') throw fail('Proof is already ' + proof.status, 409);

    let applied;
    if (proof.invoice_id) {
      const invoice = db.prepare('SELECT id,client_id,status FROM invoices WHERE id=? AND client_id=?').get(proof.invoice_id, proof.client_id);
      if (!invoice) throw fail('The proof invoice no longer belongs to this account', 409);
      if (invoice.status === 'paid' || invoice.status === 'void')
        throw fail('The selected invoice can no longer receive this proof payment', 409);
      applied = applyInvoicePayment(invoice.id, {
        amount: proof.amount,
        method: proof.method || 'manual',
        reference: proof.reference || ('proof#' + id),
        notes: `Verified proof of payment #${id}`,
      });
    } else {
      applied = applyCustomAdvancePayment({
        client_id: proof.client_id,
        amount: proof.amount,
        expected_total: proof.amount,
        method: proof.method || 'manual',
        reference: proof.reference || ('proof#' + id),
        idempotency_key: `payment-proof:${id}`,
        actor: String(opts.actor || 'admin'),
        allow_ineligible: true,
        kind: 'balance_payment',
      });
    }
    const updated = db.prepare("UPDATE payment_proofs SET status='verified',reviewed_by=?,reviewed_at=datetime('now','localtime') WHERE id=? AND status='pending'")
      .run(String(opts.actor || 'admin').slice(0, 80), id);
    if (Number(updated.changes) !== 1) throw fail('Proof status changed while it was being verified', 409);
    effect = applied.effect;
    out = { ok: true, already_verified: false, invoice_id: proof.invoice_id || null, payment: applied.result };
  })();
  runPostCommit(effect);
  return out;
}

// Apply an advance batch inside the caller's transaction. Kept separate from the
// public wrapper so a verified gateway transaction and its allocations can commit
// atomically in settleGatewayTransaction.
function applyAdvancePayment(opts = {}) {
  const key = String(opts.idempotency_key || '').trim();
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) throw fail('A valid idempotency key is required');
  const paymentDate = String(opts.date || localDateStr());
  if (!validLocalDate(paymentDate)) throw fail('Payment date must be a valid YYYY-MM-DD date');
  const method = String(opts.method || 'cash').trim().toLowerCase();
  const methods = ['cash', 'gcash', 'maya', 'paymaya', 'bank_transfer', 'bank', 'card', 'paymongo', 'xendit', 'qrph', 'grabpay', 'online', 'cheque', 'other'];
  if (!methods.includes(method)) throw fail('Unsupported payment method');
  const reference = n(String(opts.reference || '').trim().slice(0, 120));
  const actor = n(String(opts.actor || '').trim().slice(0, 80));
  const expected = Number(opts.expected_total);
  if (!Number.isFinite(expected) || expected <= 0) throw fail('Preview the payment total before posting');

  let effect = null;
  let result;
  const prior = db.prepare('SELECT id,client_id FROM payment_batches WHERE idempotency_key=?').get(key);
  if (prior) {
    if (Number(prior.client_id) !== Number(opts.client_id)) throw fail('Idempotency key was already used for another client', 409);
    result = { ...getAdvancePayment(prior.id), duplicate: true };
    return { result, effect };
  }
  const preview = previewAdvancePayment(opts.client_id, opts.months_ahead);
  if (Math.abs(preview.total_amount - money(expected)) > 0.005) {
    throw fail('Payment total changed. Review the refreshed preview before posting.', 409, { current_total: preview.total_amount });
  }
  const br = db.prepare(`INSERT INTO payment_batches
      (idempotency_key,client_id,months_ahead,total_amount,method,reference,payment_date,
       coverage_start,coverage_end,previous_next_due_date,final_next_due_date,due_advances,created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      key, preview.client.id, preview.months_ahead, preview.total_amount, method, reference, paymentDate,
      preview.coverage_start, preview.coverage_end, preview.previous_next_due_date, preview.final_next_due_date,
      preview.due_advances, actor
    );
  const batchId = Number(br.lastInsertRowid);
  let restore = null;
  const allocations = [];
  for (const row of preview.outstanding) {
      const applied = applyInvoicePayment(row.invoice_id, {
        amount: row.remaining, method, reference, date: paymentDate, batch_id: batchId,
        notes: `Advance batch #${batchId} — outstanding balance`, suppress_sms: true,
      });
      if (applied.effect && applied.effect.restore) restore = applied.effect.restore;
      allocations.push({ invoice_id: row.invoice_id, amount: row.remaining, due_date: row.due_date, allocation_type: 'outstanding' });
  }
  for (const month of preview.future) {
      const ir = db.prepare(`INSERT INTO invoices
        (client_id,amount,status,due_date,issue_date,notes,payment_batch_id)
        VALUES (?,?,'unpaid',?,?,?,?)`).run(
        preview.client.id, preview.client.monthly_rate, month.due_date, paymentDate,
        `Prepaid monthly service — advance batch #${batchId}`, batchId
      );
      const invoiceId = Number(ir.lastInsertRowid);
      const applied = applyInvoicePayment(invoiceId, {
        amount: preview.client.monthly_rate, method, reference, date: paymentDate, batch_id: batchId,
        notes: `Advance batch #${batchId} — service due ${month.due_date}`, suppress_sms: true,
      });
      if (applied.effect && applied.effect.restore) restore = applied.effect.restore;
      allocations.push({ invoice_id: invoiceId, amount: preview.client.monthly_rate, due_date: month.due_date, allocation_type: 'advance_month' });
  }
  const clientAfter = db.prepare('SELECT next_due_date FROM clients WHERE id=?').get(preview.client.id);
  if (!clientAfter || clientAfter.next_due_date !== preview.final_next_due_date)
    throw fail('Advance allocation did not reach the expected next billing date', 409);
  const allocated = money(db.prepare('SELECT COALESCE(SUM(amount),0) s FROM payments WHERE batch_id=? AND reverses_payment_id IS NULL').get(batchId).s);
  if (Math.abs(allocated - preview.total_amount) > 0.005) throw fail('Advance allocation total does not match the receipt total', 409);
  const openBalance = money(db.prepare(`SELECT COALESCE(SUM(i.amount-COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0)),0) s
      FROM invoices i WHERE i.client_id=? AND i.status IN ('unpaid','partial')
        AND i.amount-COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0)>0.005`).get(preview.client.id).s);
  effect = { restore, sms: { client_id: preview.client.id, amount: preview.total_amount, method, balance: Math.max(0, openBalance), reference } };
  result = { ...getAdvancePayment(batchId), duplicate: false, preview, allocations };
  return { result, effect };
}

function recordAdvancePayment(opts = {}) {
  let applied;
  db.transaction(() => { applied = applyAdvancePayment(opts); })();
  if (!applied.result.duplicate) runPostCommit(applied.effect);
  return applied.result;
}

function listAdvancePayments(limit = 100) {
  const take = Math.min(250, Math.max(1, parseInt(limit, 10) || 100));
  return db.prepare(`SELECT b.*,c.name AS client_name,c.account_no,
      (SELECT COUNT(*) FROM payments p WHERE p.batch_id=b.id AND p.reverses_payment_id IS NULL) AS allocation_count
    FROM payment_batches b JOIN clients c ON c.id=b.client_id
    WHERE COALESCE(b.kind,'advance')!='balance_payment'
    ORDER BY b.id DESC LIMIT ?`).all(take);
}

function voidAdvancePayment(batchId, opts = {}) {
  const reason = String(opts.reason || '').trim();
  if (reason.length < 3) throw fail('A reversal reason of at least 3 characters is required');
  let result;
  db.transaction(() => {
    const batch = db.prepare('SELECT * FROM payment_batches WHERE id=?').get(batchId);
    if (!batch) throw fail('Advance payment batch not found', 404);
    if (batch.status === 'void') { result = { ...getAdvancePayment(batch.id), already_void: true }; return; }
    const originals = db.prepare(`SELECT * FROM payments
      WHERE batch_id=? AND reverses_payment_id IS NULL AND amount>0 ORDER BY id`).all(batch.id);
    if (!originals.length) throw fail('This batch has no posted allocations to reverse', 409);
    const creditAmount = money(originals.filter(p => p.invoice_id == null).reduce((sum, p) => sum + Number(p.amount || 0), 0));
    if (creditAmount > 0.005) {
      const client = db.prepare('SELECT COALESCE(balance,0) AS balance FROM clients WHERE id=?').get(batch.client_id);
      if (!client || Number(client.balance) + 0.005 < creditAmount)
        throw fail('Cannot reverse: some account credit has already been consumed by later billing.', 409);
    }
    const maxId = originals[originals.length - 1].id;
    const later = db.prepare(`SELECT p.id,p.date FROM payments p
      WHERE p.client_id=? AND p.id>? AND p.amount>0
        AND NOT EXISTS (SELECT 1 FROM payments rv WHERE rv.reverses_payment_id=p.id)
      ORDER BY p.id LIMIT 1`).get(batch.client_id, maxId);
    if (later) throw fail(`Cannot reverse: payment #${later.id} was posted after this batch. Reverse newer activity first.`, 409);
    const reverseDate = String(opts.date || localDateStr());
    if (!validLocalDate(reverseDate)) throw fail('Reversal date must be a valid YYYY-MM-DD date');
    const actor = n(String(opts.actor || '').trim().slice(0, 80));
    for (const p of originals) {
      db.prepare(`INSERT INTO payments
        (invoice_id,client_id,amount,method,reference,date,notes,batch_id,reverses_payment_id)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(
        p.invoice_id, p.client_id, -money(p.amount), p.method,
        n('VOID ' + (p.reference || `ADV-${batch.id}`)), reverseDate,
        `Advance batch #${batch.id} reversed — ${reason}`, batch.id, p.id
      );
      const invoice = db.prepare('SELECT * FROM invoices WHERE id=?').get(p.invoice_id);
      if (!invoice) continue;
      if (Number(invoice.payment_batch_id) === Number(batch.id)) {
        db.prepare("UPDATE invoices SET status='void',paid_date=NULL WHERE id=?").run(invoice.id);
      } else {
        const net = money(db.prepare('SELECT COALESCE(SUM(amount),0) s FROM payments WHERE invoice_id=?').get(invoice.id).s);
        const status = net + 0.005 >= Number(invoice.amount) ? 'paid' : (net > 0.005 ? 'partial' : 'unpaid');
        db.prepare('UPDATE invoices SET status=?,paid_date=? WHERE id=?').run(status, status === 'paid' ? reverseDate : null, invoice.id);
      }
    }
    if (creditAmount > 0.005)
      db.prepare('UPDATE clients SET balance=ROUND(COALESCE(balance,0)-?,2) WHERE id=?').run(creditAmount, batch.client_id);
    db.prepare('UPDATE clients SET next_due_date=? WHERE id=?').run(batch.previous_next_due_date, batch.client_id);
    db.prepare(`UPDATE payment_batches SET status='void',voided_at=datetime('now','localtime'),voided_by=?,void_reason=? WHERE id=?`)
      .run(actor, reason.slice(0, 500), batch.id);
    result = { ...getAdvancePayment(batch.id), already_void: false };
  })();
  return result;
}

/** Atomically update a gateway transaction and record its invoice payment. */
function settleGatewayTransaction(transactionId, update = {}, paymentOpts = {}) {
  let out;
  db.transaction(() => {
    const tx = db.prepare('SELECT * FROM gateway_transactions WHERE id=?').get(transactionId);
    if (!tx) throw fail('Gateway transaction not found', 404);
    const priorStatus = String(tx.status || '').toLowerCase();
    const wasSettled = ['paid', 'settled', 'paid_unapplied'].includes(priorStatus);
    let applied = { result: null, effect: null };
    const requestedStatus = String(update.status || tx.status || '').toLowerCase();
    const isPaidEvent = ['paid', 'settled'].includes(requestedStatus);
    let nextStatus = wasSettled ? priorStatus : requestedStatus;
    let nextMeta = null;
    let reconciliationError = null;
    let reconciledAsCredit = false;

    // A verified online checkout is for one fixed amount. Reject a malformed or
    // mismatched callback before touching either the gateway row or billing data.
    if (!wasSettled && isPaidEvent) {
      const rawPaidAmount = Number(paymentOpts.amount);
      const paidAmount = money(rawPaidAmount);
      if (!Number.isFinite(rawPaidAmount) || !(paidAmount > 0)
          || Math.abs(paidAmount - money(tx.amount)) > 0.005)
        throw fail('Paid amount does not match the gateway transaction total', 409);

      // Keep a captured payment from being stranded if invoices, plan, status, or
      // due date changed during the QR/checkout window. A savepoint guarantees a
      // failed allocation is fully unwound before the transaction is flagged for
      // manual review.
      db.exec('SAVEPOINT gateway_payment_allocation');
      try {
        if (tx.purpose === 'balance_payment') {
          let meta;
          try { meta = JSON.parse(tx.meta || '{}'); }
          catch (_) { throw fail('Balance gateway transaction metadata is invalid', 409); }
          if (!(Number(meta.client_id) > 0)) throw fail('Balance gateway transaction has no client', 409);
          if (meta.expected_total != null && Math.abs(money(meta.expected_total) - paidAmount) > 0.005)
            throw fail('Balance gateway transaction metadata does not match the captured amount', 409);
          applied = applyCustomAdvancePayment({
            client_id: meta.client_id,
            amount: paidAmount,
            expected_total: paidAmount,
            method: paymentOpts.method || tx.provider || 'online',
            reference: paymentOpts.reference || tx.external_id,
            date: paymentOpts.date || localDateStr(),
            idempotency_key: `gateway:${tx.provider}:${tx.external_id}`,
            actor: 'verified-' + (tx.provider || 'gateway') + '-webhook',
            allow_ineligible: true,
            kind: 'balance_payment',
          });
          const creditAmount = money(applied.result && applied.result.preview && applied.result.preview.credit_amount);
          reconciledAsCredit = creditAmount > 0.005;
          nextMeta = JSON.stringify({ ...meta, settlement_mode: creditAmount > 0.005 ? 'balance_and_credit' : 'open_balance',
            settled_batch_id: applied.result.id });
        } else if (tx.purpose === 'advance_payment') {
          let meta;
          try { meta = JSON.parse(tx.meta || '{}'); }
          catch (_) { throw fail('Advance gateway transaction metadata is invalid', 409); }
          const current = (() => { try { return previewAdvancePayment(meta.client_id, meta.months_ahead); } catch (_) { return null; } })();
          const snapshotChanged = !current
            || Math.abs(money(current.total_amount) - money(tx.amount)) > 0.005
            || (meta.outstanding_total != null && Math.abs(money(current.outstanding_total) - money(meta.outstanding_total)) > 0.005)
            || (meta.previous_next_due_date != null && current.previous_next_due_date !== meta.previous_next_due_date)
            || (meta.final_next_due_date != null && current.final_next_due_date !== meta.final_next_due_date);
          const common = {
            client_id: meta.client_id,
            method: paymentOpts.method || tx.provider || 'online',
            reference: paymentOpts.reference || tx.external_id,
            date: paymentOpts.date || localDateStr(),
            idempotency_key: `gateway:${tx.provider}:${tx.external_id}`,
            actor: 'verified-' + (tx.provider || 'gateway') + '-webhook',
          };
          if (snapshotChanged) {
            applied = applyCustomAdvancePayment({
              ...common, amount: paidAmount, expected_total: paidAmount, allow_ineligible: true,
            });
            reconciledAsCredit = true;
            nextMeta = JSON.stringify({ ...meta, settlement_mode: 'custom_credit_fallback',
              settlement_reason: 'billing_state_changed', settled_batch_id: applied.result.id });
          } else {
            applied = applyAdvancePayment({
              ...common, months_ahead: meta.months_ahead, expected_total: tx.amount,
            });
            nextMeta = JSON.stringify({ ...meta, settlement_mode: 'scheduled_advance',
              settled_batch_id: applied.result.id });
          }
        } else if (tx.purpose === 'vendo_topup') {
          throw fail('Captured payment belongs to the retired vendo top-up flow', 409);
        } else {
          if (!(Number(tx.invoice_id) > 0)) throw fail('Gateway transaction has no invoice to settle', 409);
          applied = applyInvoicePayment(tx.invoice_id, { ...paymentOpts, amount: paidAmount });
          if (applied.result && applied.result.already_paid)
            throw fail('Captured payment belongs to an invoice that was already paid', 409);
        }
        db.exec('RELEASE SAVEPOINT gateway_payment_allocation');
      } catch (e) {
        db.exec('ROLLBACK TO SAVEPOINT gateway_payment_allocation');
        db.exec('RELEASE SAVEPOINT gateway_payment_allocation');
        reconciliationError = e;
        nextStatus = 'paid_unapplied';
        let meta = {};
        try { meta = JSON.parse(tx.meta || '{}'); } catch (_) {}
        nextMeta = JSON.stringify({ ...meta, settlement_mode: 'manual_review',
          settlement_error: String(e.message || e).slice(0, 300) });
        applied = { result: null, effect: null };
      }
    }
    db.prepare(`UPDATE gateway_transactions
      SET status=?, channel=?, raw=COALESCE(?,raw), meta=COALESCE(?,meta), updated_at=datetime('now','localtime') WHERE id=?`)
      .run(nextStatus, update.channel != null ? update.channel : tx.channel,
        update.raw != null ? update.raw : null, nextMeta, tx.id);
    out = { tx, already_settled: wasSettled, payment: applied.result, effect: applied.effect,
      needs_review: nextStatus === 'paid_unapplied', reconciled_as_credit: reconciledAsCredit,
      reconciliation_error: reconciliationError ? String(reconciliationError.message || reconciliationError) : null };
  })();
  runPostCommit(out.effect);
  delete out.effect;
  if (out.needs_review && !out.already_settled) {
    const msg = `Captured ${out.tx.provider || 'gateway'} payment transaction #${out.tx.id} needs manual allocation review: ${out.reconciliation_error || 'allocation failed'}`;
    try { require('./ops-health').recordError('gateway_reconciliation', new Error(msg)); } catch (_) {}
    try { require('./chat').addMessage({ sender_type: 'system', sender_id: 0, sender_name: 'System', message: '⚠️ ' + msg }); } catch (_) {}
    console.error('[Gateway reconciliation]', msg);
  }
  return out;
}

module.exports = {
  markInvoicePaid,
  settleGatewayTransaction,
  reconnectPaidClients,
  previewAdvancePayment,
  previewBalancePayment,
  previewCustomAdvancePayment,
  recordAdvancePayment,
  recordCustomAdvancePayment,
  verifyPaymentProof,
  listAdvancePayments,
  getAdvancePayment,
  voidAdvancePayment,
  advanceDueDate,
};
