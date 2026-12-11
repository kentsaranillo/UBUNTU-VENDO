'use strict';
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { localDateStr, localDateTimeStr } = require('../lib/dates');
const { protect, reveal } = require('../lib/secretbox');
const { withRestClient } = require('../lib/routeros');
const clientActivation = require('../lib/client-activation');

const n = v => (v == null || v === '') ? null : v;
function safeClient(row) {
  if (!row) return row;
  const { pppoe_password, portal_pin, ...safe } = row;
  safe.pppoe_password_set = !!pppoe_password;
  return safe;
}

// Account-number prefix is configurable (settings.acct_prefix), default 'KL'.
const crypto = require('crypto');
const ACCT_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no ambiguous O/0/I/1
function acctPrefix() { try { const r = db.prepare("SELECT value FROM settings WHERE key='acct_prefix'").get(); return (r && r.value && r.value.trim()) || 'KL'; } catch (_) { return 'KL'; } }
function genCode(len) { let s = ''; for (let i = 0; i < len; i++) s += ACCT_ALPHABET[crypto.randomInt(ACCT_ALPHABET.length)]; return s; }
// Hardened, non-guessable account number — doubles as the portal username AND password.
function makeAccountNo() {
  for (let i = 0; i < 60; i++) { const a = acctPrefix() + '-' + genCode(8); try { if (!db.prepare('SELECT 1 FROM clients WHERE account_no=?').get(a)) return a; } catch (_) { return a; } }
  return acctPrefix() + '-' + genCode(10);
}

// Portal access is on by DEFAULT for every client. Ensure the columns exist and that any
// client with an account number but no access code gets portal_pin defaulted to it — so
// clients imported outside the create flow (bulk/legacy) are portal-enabled too. Idempotent.
try { db.exec('ALTER TABLE clients ADD COLUMN account_no TEXT'); } catch (_) {}
try { db.exec('ALTER TABLE clients ADD COLUMN portal_pin TEXT'); } catch (_) {}
try { db.exec('ALTER TABLE clients ADD COLUMN merged_into_id INTEGER'); } catch (_) {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_clients_merged_into ON clients(merged_into_id)'); } catch (_) {}
try { db.exec("UPDATE clients SET portal_pin = account_no WHERE (portal_pin IS NULL OR portal_pin = '') AND account_no IS NOT NULL AND account_no != ''"); } catch (_) {}

// Compute the next due date from a due_day (day-of-month)
function computeNextDueDate(due_day) {
  if (!due_day) return null;
  const now = new Date();
  const y = now.getFullYear(), m = now.getMonth();
  const day = Math.min(due_day, 28);
  const candidate = new Date(y, m, day);
  if (candidate > now) return localDateStr(candidate);
  return localDateStr(new Date(y, m + 1, day));
}

// Change only the day portion of an existing billing date.  Bulk due-day
// changes must not move an overdue client into the current month or roll a
// paid-ahead client backwards; the existing billing month is authoritative.
function alignDueDayWithinMonth(value, dueDay) {
  if (!validLocalDate(value)) return null;
  const [year, month] = String(value).split('-');
  return `${year}-${month}-${String(Math.min(28, Math.max(1, dueDay))).padStart(2, '0')}`;
}

function validLocalDate(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3];
}
function dateInMonth(year, monthIndex, day) {
  const last = new Date(year, monthIndex + 1, 0).getDate();
  return new Date(year, monthIndex, Math.min(Math.max(1, day), last));
}
function addLocalDays(value, days) {
  if (!validLocalDate(value)) return null;
  const [year, month, day] = String(value).split('-').map(Number);
  const result = new Date(year, month - 1, day);
  result.setDate(result.getDate() + days);
  return localDateStr(result);
}
// First billing day on or after one complete calendar month of free service.
function firstDueAfterFreeMonth(installDate, requestedDueDay) {
  const m = String(installDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const base = new Date(+m[1], +m[2] - 1, +m[3]);
  const anniversary = dateInMonth(base.getFullYear(), base.getMonth() + 1, base.getDate());
  const dueDay = Math.min(31, Math.max(1, parseInt(requestedDueDay, 10) || base.getDate()));
  let firstDue = dateInMonth(anniversary.getFullYear(), anniversary.getMonth(), dueDay);
  if (firstDue < anniversary) firstDue = dateInMonth(anniversary.getFullYear(), anniversary.getMonth() + 1, dueDay);
  return { due_day: dueDay, next_due_date: localDateStr(firstDue) };
}

// GET all clients
router.get('/', (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 1000, 1), 1000);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const total = db.prepare('SELECT COUNT(*) c FROM clients WHERE merged_into_id IS NULL').get().c;
    const clients = db.prepare(`
      SELECT c.*, p.name as plan_name, p.price as plan_price, p.speed_down, p.speed_up,
        (SELECT COUNT(*) FROM invoices i WHERE i.client_id=c.id AND i.status!='void') AS invoice_count,
        (SELECT COUNT(*) FROM invoices i WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
          AND i.amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=i.id)>0.005) AS open_invoice_count,
        (SELECT ROUND(COALESCE(SUM(i.amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=i.id)),0),2)
           FROM invoices i WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
             AND i.amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=i.id)>0.005) AS outstanding_amount,
        (SELECT MAX(pm.date) FROM payments pm WHERE pm.client_id=c.id) AS last_payment_date,
        (SELECT COUNT(*) FROM tickets t WHERE (t.client_id=c.id OR (t.target_type='client' AND t.target_id=c.id))
           AND t.status NOT IN ('completed','cancelled','resolved','closed') AND t.archived_at IS NULL) AS open_ticket_count,
        (SELECT COUNT(*) FROM customer_assets ca WHERE ca.customer_id=c.id) AS asset_count
      FROM clients c LEFT JOIN plans p ON c.plan_id = p.id
      WHERE c.merged_into_id IS NULL
      ORDER BY c.name
      LIMIT ? OFFSET ?
    `).all(limit, offset);
    res.setHeader('X-Total-Count', String(total));
    res.setHeader('X-Page-Limit', String(limit));
    res.setHeader('X-Page-Offset', String(offset));
    res.json(clients.map(safeClient));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET dashboard stats — must be before /:id to avoid route conflict
router.get('/stats/summary', (req, res) => {
  try {
    const total    = db.prepare('SELECT COUNT(*) as c FROM clients WHERE merged_into_id IS NULL').get().c;
    const active   = db.prepare("SELECT COUNT(*) as c FROM clients WHERE merged_into_id IS NULL AND status='active'").get().c;
    const inactive = db.prepare("SELECT COUNT(*) as c FROM clients WHERE merged_into_id IS NULL AND status!='active'").get().c;
    const unpaidInvoices = db.prepare(`SELECT COUNT(*) as c,
      COALESCE(SUM(amount - (SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)),0) as total
      FROM invoices WHERE status IN ('unpaid','partial')
        AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005`).get();
    const monthRevenue   = db.prepare(
      "SELECT COALESCE(SUM(amount),0) as total FROM payments WHERE strftime('%Y-%m', date) = strftime('%Y-%m', 'now','localtime')"
    ).get().total;
    res.json({ total, active, inactive, unpaidInvoices, monthRevenue });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Current billing settings (grace + most common due day). MUST be before /:id.
router.get('/billing-settings', (req, res) => {
  try {
    let grace = 5; try { const g = db.prepare("SELECT value FROM settings WHERE key='billing_grace_days'").get(); if (g && g.value != null && g.value !== '') grace = parseInt(g.value, 10); } catch (_) {}
    let common = null; try { const r = db.prepare('SELECT due_day, COUNT(*) c FROM clients WHERE merged_into_id IS NULL AND due_day IS NOT NULL GROUP BY due_day ORDER BY c DESC LIMIT 1').get(); common = r ? r.due_day : null; } catch (_) {}
    res.json({ grace_days: grace, common_due_day: common, total_clients: db.prepare('SELECT COUNT(*) c FROM clients WHERE merged_into_id IS NULL').get().c });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Preview and apply a verified bulk access restore. Archived/inactive records are
// intentionally excluded: they are historical records, not current service accounts.
// Billing continues untouched—no due day, next due date, invoice, balance, grace,
// payment or free-month field is rewritten by this operation.
router.get('/enable-all-preview', (req, res) => {
  try {
    const rows = db.prepare(`SELECT status,COUNT(*) count FROM clients
      WHERE COALESCE(status,'active')!='inactive' AND pppoe_username IS NOT NULL AND TRIM(pppoe_username)!=''
      GROUP BY status`).all();
    const counts = Object.fromEntries(rows.map(r => [r.status || 'active', Number(r.count)]));
    const eligible = Object.values(counts).reduce((sum, value) => sum + value, 0);
    const archived = db.prepare("SELECT COUNT(*) count FROM clients WHERE status='inactive'").get().count;
    res.json({ eligible, active: counts.active || 0, non_payment: counts['non-payment'] || 0,
      suspended: counts.suspended || 0, other: Math.max(0, eligible - (counts.active || 0) - (counts['non-payment'] || 0) - (counts.suspended || 0)),
      archived_excluded: Number(archived), continue_billing: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

async function enableAllServiceClients(options = {}) {
  if (options.continue_billing !== true) {
    const error = new Error('Confirm Continue billing to preserve every current due date and balance.');
    error.status = 400; throw error;
  }
  const routerCfg = accessRouter();
  if (!routerCfg) {
    const error = new Error('No enabled PPPoE MikroTik router is configured. No client status was changed.');
    error.status = 503; throw error;
  }
  const clients = db.prepare(`SELECT * FROM clients
    WHERE COALESCE(status,'active')!='inactive' AND pppoe_username IS NOT NULL AND TRIM(pppoe_username)!=''
    ORDER BY id`).all();
  const result = { eligible: clients.length, verified: 0, restored: 0, already_enabled: 0, created: 0,
    archived_excluded: Number(db.prepare("SELECT COUNT(*) count FROM clients WHERE status='inactive'").get().count),
    billing_preserved: true, errors: [] };

  await withRestClient({ host: routerCfg.host, port: routerCfg.port, user: routerCfg.username, password: routerCfg.password }, async cl => {
    const before = await cl.write('/ppp/secret/print', {}, ['?service=pppoe']);
    const byName = new Map(before.map(secret => [String(secret.name || '').toLowerCase(), secret]));
    const attempted = [];
    for (const client of clients) {
      const username = String(client.pppoe_username || '').trim();
      const expectedProfile = planProfile(client);
      const current = byName.get(username.toLowerCase());
      try {
        if (current) {
          const already = String(current.disabled) !== 'true'
            && String(current.profile || '').toLowerCase() === String(expectedProfile).toLowerCase()
            && client.status === 'active';
          if (already) result.already_enabled++;
          else await cl.write('/ppp/secret/set', { '.id': current['.id'], disabled: 'false', profile: expectedProfile });
        } else {
          await cl.write('/ppp/secret/add', { name: username, password: reveal(client.pppoe_password) || '', service: 'pppoe',
            profile: expectedProfile, comment: client.name, disabled: 'false' });
          result.created++;
        }
        attempted.push({ client, username, expectedProfile });
      } catch (e) {
        result.errors.push({ client_id: client.id, name: client.name, username, error: e.message });
        logAccess(routerCfg.id, 'bulk_enable_all', username, 'error', e.message);
      }
    }

    // Verify once after all writes. Database status changes only for secrets that the
    // router confirms are enabled on the subscribed plan.
    const after = await cl.write('/ppp/secret/print', {}, ['?service=pppoe']);
    const verifiedByName = new Map(after.map(secret => [String(secret.name || '').toLowerCase(), secret]));
    for (const item of attempted) {
      const secret = verifiedByName.get(item.username.toLowerCase());
      const profileMatches = secret && String(secret.profile || '').toLowerCase() === String(item.expectedProfile).toLowerCase();
      if (!secret || String(secret.disabled) === 'true' || !profileMatches) {
        const message = !secret ? 'PPPoE secret was not found after restore'
          : String(secret.disabled) === 'true' ? 'PPPoE secret remained disabled after restore'
          : `Router profile '${secret.profile || '(none)'}' did not match '${item.expectedProfile}'`;
        result.errors.push({ client_id: item.client.id, name: item.client.name, username: item.username, error: message });
        logAccess(routerCfg.id, 'bulk_enable_all', item.username, 'error', message);
        continue;
      }
      if (item.client.status !== 'active') result.restored++;
      db.prepare("UPDATE clients SET status='active' WHERE id=?").run(item.client.id);
      logAccess(routerCfg.id, 'bulk_enable_all', item.username, 'ok', `verified; profile=${item.expectedProfile}; billing preserved`);
      result.verified++;
    }
  });
  db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(routerCfg.id);
  return { ok: result.errors.length === 0, router: routerCfg.name, ...result };
}

router.post('/enable-all', async (req, res) => {
  try {
    if (!req.body || req.body.confirm !== 'ENABLE ALL SERVICE CLIENTS')
      return res.status(400).json({ error: 'Type the required confirmation before enabling all service clients.' });
    const result = await enableAllServiceClients({ continue_billing: req.body.continue_billing === true });
    res.status(result.errors.length ? 207 : 200).json(result);
  } catch (e) { res.status(e.status || 502).json({ error: e.message }); }
});

function activeClientWhere(alias = 'c') {
  return `${alias}.merged_into_id IS NULL`;
}

function profileIssues(client) {
  const issues = [];
  if (!String(client.contact || '').trim()) issues.push('contact');
  if (!String(client.address || '').trim()) issues.push('address');
  if (!String(client.barangay || '').trim()) issues.push('barangay');
  if (client.gps_lat == null || client.gps_lng == null) issues.push('gps');
  if (!validLocalDate(client.install_date)) issues.push('install_date');
  if (!client.plan_id) issues.push('plan');
  if (!String(client.pppoe_username || '').trim()) issues.push('pppoe');
  return issues;
}

// Data-quality work queue. It deliberately returns field names rather than
// silently guessing values; operators can repair the original subscriber record.
router.get('/quality', (req, res) => {
  try {
    const rows = db.prepare(`SELECT c.id,c.account_no,c.name,c.contact,c.address,c.barangay,c.gps_lat,c.gps_lng,
      c.install_date,c.plan_id,c.pppoe_username,c.status,c.next_due_date,p.name plan_name
      FROM clients c LEFT JOIN plans p ON p.id=c.plan_id
      WHERE ${activeClientWhere('c')} ORDER BY c.name`).all();
    const clients = rows.map(row => {
      const issues = profileIssues(row);
      return { ...row, issues, completeness: Math.round(((7 - issues.length) / 7) * 100) };
    }).filter(row => row.issues.length);
    const fields = Object.fromEntries(['contact', 'address', 'barangay', 'gps', 'install_date', 'plan', 'pppoe']
      .map(field => [field, clients.filter(row => row.issues.includes(field)).length]));
    const duplicateGroups = db.prepare(`SELECT LOWER(TRIM(name)) normalized_name, COUNT(*) count
      FROM clients WHERE merged_into_id IS NULL AND TRIM(COALESCE(name,''))!=''
      GROUP BY LOWER(TRIM(name)) HAVING COUNT(*)>1 ORDER BY count DESC, normalized_name`).all().map(group => ({
        normalized_name: group.normalized_name,
        clients: db.prepare(`SELECT c.id,c.account_no,c.name,c.contact,c.address,c.barangay,c.pppoe_username,c.status,
          (SELECT COUNT(*) FROM invoices i WHERE i.client_id=c.id) invoice_count,
          (SELECT COUNT(*) FROM payments p WHERE p.client_id=c.id) payment_count
          FROM clients c WHERE c.merged_into_id IS NULL AND LOWER(TRIM(c.name))=? ORDER BY c.id`).all(group.normalized_name)
      }));
    res.json({ summary: { total: rows.length, needing_attention: clients.length, duplicate_groups: duplicateGroups.length, fields }, clients, duplicate_groups: duplicateGroups });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Billing-focused queue is intentionally separate from service and network state.
router.get('/collections-queue', (req, res) => {
  try {
    const today = localDateStr();
    const dueSoon = addLocalDays(today, 7);
    const rows = db.prepare(`SELECT c.id,c.account_no,c.name,c.contact,c.address,c.barangay,c.status,c.next_due_date,c.grace_until,
      p.name plan_name,p.price plan_price,
      (SELECT MIN(i.due_date) FROM invoices i WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
        AND i.amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=i.id)>0.005) oldest_due,
      (SELECT ROUND(COALESCE(SUM(i.amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=i.id)),0),2)
        FROM invoices i WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
          AND i.amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=i.id)>0.005) outstanding_amount,
      (SELECT MAX(pm.date) FROM payments pm WHERE pm.client_id=c.id) last_payment_date
      FROM clients c LEFT JOIN plans p ON p.id=c.plan_id
      WHERE ${activeClientWhere('c')} ORDER BY c.next_due_date,c.name`).all().map(row => {
        const due = row.oldest_due || row.next_due_date;
        let billing_state = 'current';
        if (row.status === 'non-payment') billing_state = 'non_payment';
        else if (due && due < today && row.grace_until && row.grace_until >= today) billing_state = 'grace';
        else if (due && due < today && Number(row.outstanding_amount || 0) > 0) billing_state = 'overdue';
        else if (due && due >= today && due <= dueSoon) billing_state = 'due_soon';
        return { ...row, billing_state, due_date: due };
      });
    const summary = Object.fromEntries(['current', 'due_soon', 'overdue', 'grace', 'non_payment'].map(state => [state, rows.filter(row => row.billing_state === state).length]));
    summary.outstanding_amount = Math.round(rows.reduce((sum, row) => sum + Number(row.outstanding_amount || 0), 0) * 100) / 100;
    res.json({ today, due_soon_through: dueSoon, summary, clients: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// One read model for the Client 360 screen so the browser does not issue a
// cascade of independent requests that can show mutually inconsistent states.
router.get('/:id/overview', (req, res) => {
  try {
    const client = db.prepare(`SELECT c.*,p.name plan_name,p.price plan_price,p.speed_down,p.speed_up
      FROM clients c LEFT JOIN plans p ON p.id=c.plan_id WHERE c.id=? AND c.merged_into_id IS NULL`).get(req.params.id);
    if (!client) return res.status(404).json({ error: 'Client not found' });
    const invoices = db.prepare(`SELECT i.*,(SELECT COALESCE(SUM(p.amount),0) FROM payments p WHERE p.invoice_id=i.id) paid_amount
      FROM invoices i WHERE i.client_id=? ORDER BY COALESCE(i.issue_date,i.created_at) DESC,i.id DESC LIMIT 50`).all(client.id);
    const payments = db.prepare('SELECT * FROM payments WHERE client_id=? ORDER BY date DESC,id DESC LIMIT 50').all(client.id);
    const tickets = db.prepare(`SELECT id,ticket_no,subject,status,priority,category,created_at,updated_at,completed_at
      FROM tickets WHERE archived_at IS NULL AND (client_id=? OR (target_type='client' AND target_id=?)) ORDER BY id DESC LIMIT 50`).all(client.id, client.id);
    let assets = [], messages = [];
    try { assets = db.prepare('SELECT * FROM customer_assets WHERE customer_id=? ORDER BY id DESC LIMIT 50').all(client.id); } catch (_) {}
    try { messages = db.prepare('SELECT id,number,message,type,provider,status,error,created_at FROM sms_log WHERE client_id=? ORDER BY id DESC LIMIT 30').all(client.id); } catch (_) {}
    const issues = profileIssues(client);
    res.json({ client: safeClient({ ...client, profile_issues: issues, profile_completeness: Math.round(((7 - issues.length) / 7) * 100) }), invoices, payments, tickets, assets, messages });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function validMergeSelection(body) {
  const survivorId = Number(body && body.survivor_id);
  const sourceIds = [...new Set((body && Array.isArray(body.source_ids) ? body.source_ids : []).map(Number).filter(Number.isInteger))]
    .filter(id => id !== survivorId);
  if (!Number.isInteger(survivorId) || !sourceIds.length) return null;
  const rows = db.prepare(`SELECT id,name,account_no,status FROM clients WHERE merged_into_id IS NULL AND id IN (${[survivorId, ...sourceIds].map(() => '?').join(',')})`).all(survivorId, ...sourceIds);
  if (rows.length !== sourceIds.length + 1) return null;
  return { survivorId, sourceIds, rows };
}

function clientReferenceTables() {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  return tables.filter(row => row.name !== 'clients' && row.name !== 'client_users').filter(row => {
    try { return db.prepare(`PRAGMA table_info(\"${String(row.name).replaceAll('"', '""')}\")`).all().some(col => col.name === 'client_id'); } catch (_) { return false; }
  }).map(row => row.name);
}

function mergePreview(selection) {
  const moved = {};
  for (const table of clientReferenceTables()) {
    const q = `\"${String(table).replaceAll('"', '""')}\"`;
    const count = db.prepare(`SELECT COUNT(*) count FROM ${q} WHERE client_id IN (${selection.sourceIds.map(() => '?').join(',')})`).get(...selection.sourceIds).count;
    if (Number(count)) moved[table] = Number(count);
  }
  for (const [table, column] of [['customer_assets', 'customer_id'], ['serialized_assets', 'assigned_customer_id']]) {
    try {
      const count = db.prepare(`SELECT COUNT(*) count FROM ${table} WHERE ${column} IN (${selection.sourceIds.map(() => '?').join(',')})`).get(...selection.sourceIds).count;
      if (Number(count)) moved[table] = Number(count);
    } catch (_) {}
  }
  return { survivor: selection.rows.find(row => row.id === selection.survivorId), sources: selection.rows.filter(row => selection.sourceIds.includes(row.id)), moved, portal_note: 'The survivor keeps its portal login. If it has none, one source login is retained; other duplicate logins are revoked.' };
}

router.post('/merge-preview', (req, res) => {
  try {
    const selection = validMergeSelection(req.body);
    if (!selection) return res.status(400).json({ error: 'Choose one active survivor and at least one different source client.' });
    res.json(mergePreview(selection));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/merge', (req, res) => {
  try {
    if (!req.body || req.body.confirm !== 'MERGE CLIENTS') return res.status(400).json({ error: 'Type MERGE CLIENTS to confirm.' });
    const selection = validMergeSelection(req.body);
    if (!selection) return res.status(400).json({ error: 'Choose one active survivor and at least one different source client.' });
    const preview = mergePreview(selection);
    const now = localDateTimeStr();
    const tx = db.transaction(() => {
      for (const table of clientReferenceTables()) {
        const q = `\"${String(table).replaceAll('"', '""')}\"`;
        db.prepare(`UPDATE ${q} SET client_id=? WHERE client_id IN (${selection.sourceIds.map(() => '?').join(',')})`).run(selection.survivorId, ...selection.sourceIds);
      }
      try { db.prepare(`UPDATE customer_assets SET customer_id=? WHERE customer_id IN (${selection.sourceIds.map(() => '?').join(',')})`).run(selection.survivorId, ...selection.sourceIds); } catch (_) {}
      try { db.prepare(`UPDATE serialized_assets SET assigned_customer_id=? WHERE assigned_customer_id IN (${selection.sourceIds.map(() => '?').join(',')})`).run(selection.survivorId, ...selection.sourceIds); } catch (_) {}
      try { db.prepare(`UPDATE tickets SET target_id=? WHERE target_type='client' AND target_id IN (${selection.sourceIds.map(() => '?').join(',')})`).run(selection.survivorId, ...selection.sourceIds); } catch (_) {}
      try {
        const survivorLogin = db.prepare('SELECT id FROM client_users WHERE client_id=?').get(selection.survivorId);
        const sourceLogins = db.prepare(`SELECT id FROM client_users WHERE client_id IN (${selection.sourceIds.map(() => '?').join(',')}) ORDER BY id`).all(...selection.sourceIds);
        if (!survivorLogin && sourceLogins.length) db.prepare('UPDATE client_users SET client_id=? WHERE id=?').run(selection.survivorId, sourceLogins.shift().id);
        for (const login of sourceLogins) db.prepare('DELETE FROM client_users WHERE id=?').run(login.id);
      } catch (_) {}
      for (const sourceId of selection.sourceIds) {
        const source = db.prepare('SELECT name,notes FROM clients WHERE id=?').get(sourceId);
        db.prepare(`UPDATE clients SET merged_into_id=?,status='inactive',name=?,pppoe_username=NULL,account_no=NULL,portal_pin=NULL,
          notes=? WHERE id=?`).run(selection.survivorId, `[MERGED] ${source.name}`, `${source.notes ? source.notes + '\n' : ''}[Merged into client #${selection.survivorId} on ${now}]`, sourceId);
      }
    });
    tx();
    res.json({ ok: true, survivor_id: selection.survivorId, merged_ids: selection.sourceIds, moved: preview.moved });
  } catch (e) {
    const conflict = /UNIQUE constraint|FOREIGN KEY constraint/i.test(e.message);
    res.status(conflict ? 409 : 500).json({ error: conflict ? `Merge stopped safely because related records conflict: ${e.message}` : e.message });
  }
});

router.post('/bulk', async (req, res) => {
  try {
    const ids = [...new Set((Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger))].slice(0, 500);
    const action = String(req.body && req.body.action || '');
    if (!ids.length) return res.status(400).json({ error: 'Select at least one client.' });
    const clients = db.prepare(`SELECT * FROM clients WHERE merged_into_id IS NULL AND id IN (${ids.map(() => '?').join(',')}) ORDER BY id`).all(...ids);
    if (!clients.length) return res.status(404).json({ error: 'No current clients matched the selection.' });
    const result = { action, selected: clients.length, updated: 0, sent: 0, skipped: 0, errors: [] };
    if (action === 'assign_barangay') {
      const barangay = String(req.body.value || '').trim().slice(0, 120);
      if (!barangay) return res.status(400).json({ error: 'Barangay is required.' });
      const stmt = db.prepare('UPDATE clients SET barangay=? WHERE id=? AND merged_into_id IS NULL');
      for (const client of clients) { stmt.run(barangay, client.id); result.updated++; }
    } else if (action === 'extend_grace') {
      const days = Math.min(Math.max(parseInt(req.body.days, 10) || 5, 1), 30);
      const today = localDateStr();
      const stmt = db.prepare('UPDATE clients SET grace_until=?,grace_extended_at=? WHERE id=?');
      for (const client of clients) {
        const base = validLocalDate(client.grace_until) && client.grace_until >= today ? client.grace_until : (validLocalDate(client.next_due_date) && client.next_due_date >= today ? client.next_due_date : today);
        stmt.run(addLocalDays(base, days), localDateTimeStr(), client.id); result.updated++;
      }
    } else if (action === 'archive') {
      if (req.body.confirm !== 'ARCHIVE CLIENTS') return res.status(400).json({ error: 'Type ARCHIVE CLIENTS to confirm.' });
      const stmt = db.prepare("UPDATE clients SET status='inactive',notes=COALESCE(notes||char(10),'')||? WHERE id=?");
      for (const client of clients) { stmt.run(`[Bulk archived ${localDateStr()}]`, client.id); result.updated++; }
    } else if (action === 'sms') {
      const message = String(req.body.message || '').trim();
      if (!message) return res.status(400).json({ error: 'Message is required.' });
      const sms = require('../lib/sms');
      for (const client of clients) {
        if (!String(client.contact || '').trim()) { result.skipped++; continue; }
        try {
          const out = await sms.sendSMS({ number: client.contact, message, client_id: client.id, type: 'client_bulk' });
          if (out.ok || out.duplicate) result.sent++; else result.errors.push({ client_id: client.id, name: client.name, error: out.error || 'SMS failed' });
        } catch (e) { result.errors.push({ client_id: client.id, name: client.name, error: e.message }); }
      }
    } else if (action === 'sync') {
      const routerCfg = accessRouter();
      if (!routerCfg) return res.status(503).json({ error: 'No enabled PPPoE MikroTik router is configured.' });
      await withRestClient({ host: routerCfg.host, port: routerCfg.port, user: routerCfg.username, password: routerCfg.password }, async cl => {
        const existing = await cl.write('/ppp/secret/print', {}, ['?service=pppoe']);
        const byName = new Map(existing.map(secret => [String(secret.name || '').toLowerCase(), secret]));
        for (const client of clients) {
          const username = String(client.pppoe_username || '').trim();
          if (!username) { result.skipped++; continue; }
          const secret = byName.get(username.toLowerCase());
      const profile = client.status === 'non-payment' ? (routerCfg.nonpay_profile || 'non-payment') : planProfile(client);
          const disabled = ['suspended', 'inactive'].includes(client.status) ? 'true' : 'false';
          try {
            if (secret) await cl.write('/ppp/secret/set', { '.id': secret['.id'], profile, disabled });
            else await cl.write('/ppp/secret/add', { name: username, password: reveal(client.pppoe_password) || '', service: 'pppoe', profile, disabled, comment: client.name });
            result.updated++;
          } catch (e) { result.errors.push({ client_id: client.id, name: client.name, error: e.message }); }
        }
      });
    } else return res.status(400).json({ error: 'Unsupported bulk action.' });
    res.status(result.errors.length ? 207 : 200).json(result);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

let syncHealthCache = { at: 0, value: null, pending: null };
async function inspectSyncHealth() {
  const routerCfg = accessRouter();
  if (!routerCfg) { const error = new Error('No enabled PPPoE MikroTik router is configured.'); error.status = 503; throw error; }
  const clients = db.prepare(`SELECT c.*,p.mikrotik_profile,p.name plan_name FROM clients c LEFT JOIN plans p ON p.id=c.plan_id
    WHERE c.merged_into_id IS NULL AND COALESCE(c.status,'active')!='inactive' AND TRIM(COALESCE(c.pppoe_username,''))!='' ORDER BY c.name`).all();
  let secrets = [];
  await withRestClient({ host: routerCfg.host, port: routerCfg.port, user: routerCfg.username, password: routerCfg.password }, async cl => {
    secrets = await cl.write('/ppp/secret/print', {}, ['?service=pppoe']);
  });
  const byName = new Map(secrets.map(secret => [String(secret.name || '').toLowerCase(), secret]));
  const rows = clients.map(client => {
    const secret = byName.get(String(client.pppoe_username).toLowerCase());
    const expected_profile = client.status === 'non-payment' ? (routerCfg.nonpay_profile || 'non-payment') : planProfile(client);
    const expected_disabled = client.status === 'suspended';
    let drift = 'ok', detail = '';
    if (!secret) { drift = 'missing'; detail = 'PPPoE secret is missing'; }
    else if ((String(secret.disabled) === 'true') !== expected_disabled) { drift = 'enabled_state'; detail = expected_disabled ? 'Should be disabled' : 'Should be enabled'; }
    else if (String(secret.profile || '').toLowerCase() !== String(expected_profile || '').toLowerCase()) { drift = 'profile'; detail = `Router: ${secret.profile || '(none)'}; expected: ${expected_profile}`; }
    return { client_id: client.id, name: client.name, account_no: client.account_no, pppoe_username: client.pppoe_username, service_status: client.status, expected_profile, router_profile: secret && secret.profile || null, router_disabled: secret ? String(secret.disabled) === 'true' : null, drift, detail };
  });
  const summary = Object.fromEntries(['ok', 'missing', 'enabled_state', 'profile'].map(key => [key, rows.filter(row => row.drift === key).length]));
  return { router: routerCfg.name, checked_at: localDateTimeStr(), summary, clients: rows };
}

router.get('/sync-health', async (req, res) => {
  try {
    const now = Date.now();
    if (!req.query.refresh && syncHealthCache.value && now - syncHealthCache.at < 15000) return res.json({ ...syncHealthCache.value, cached: true });
    if (!syncHealthCache.pending) syncHealthCache.pending = inspectSyncHealth().then(value => { syncHealthCache = { at: Date.now(), value, pending: null }; return value; }).catch(error => { syncHealthCache.pending = null; throw error; });
    res.json(await syncHealthCache.pending);
  } catch (e) { res.status(e.status || 502).json({ error: e.message }); }
});

// GET single client
router.get('/:id', (req, res) => {
  try {
    const client = db.prepare(`
      SELECT c.*, p.name as plan_name, p.price as plan_price
      FROM clients c LEFT JOIN plans p ON c.plan_id = p.id
      WHERE c.id = ?
    `).get(req.params.id);
    if (!client) return res.status(404).json({ error: 'Not found' });
    res.json(safeClient(client));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Queue one idempotent onboarding message after staff has created and provisioned the client.
// The account number is intentionally the portal credential in this system; never include the
// PPPoE password. Replays return the original queued event instead of texting twice.
router.post('/:id/send-onboarding', async (req, res) => {
  try {
    const client = db.prepare('SELECT id,name,contact,account_no,next_due_date,intro_free_until,is_free,status FROM clients WHERE id=?').get(req.params.id);
    if (!client) return res.status(404).json({ error: 'Client not found' });
    if (!client.contact) return res.status(400).json({ error: 'Client has no mobile number for onboarding SMS.' });
    if (!client.account_no) return res.status(409).json({ error: 'Client portal account is not ready.' });
    const sms = require('../lib/sms');
    const company = (() => { try { return db.prepare("SELECT value FROM settings WHERE key='cp_name'").get()?.value || 'KINGSLINK'; } catch (_) { return 'KINGSLINK'; } })();
    const firstName = String(client.name || '').trim().split(/\s+/)[0] || 'po';
    const billingNote = client.is_free
      ? 'Your service is complimentary.'
      : (client.intro_free_until
        ? `First month free; first bill ${client.intro_free_until}.`
        : `First bill ${client.next_due_date || 'will be confirmed by billing'}.`);
    const message = sms.renderTemplate('client_onboarding', {
      name: firstName, company, billing_note: billingNote,
      account_no: client.account_no, first_due: client.next_due_date || '',
    });
    const out = await sms.sendSMS({
      number: client.contact, message, client_id: client.id, type: 'client_onboarding',
      key: `client-onboarding:${client.id}:${client.account_no}`,
    });
    if (!out.ok && !out.duplicate) return res.status(out.error && /not configured/i.test(out.error) ? 503 : 400).json({ error: out.error });
    res.json({ ok: true, queued: !!out.ok, duplicate: !!out.duplicate, first_due: client.next_due_date, account_no: client.account_no });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST create client — saves to DB and returns immediately; frontend triggers MikroTik sync
router.post('/', (req, res) => {
  try {
    const { name, address, contact, email, pppoe_username, pppoe_password,
            plan_id, status, install_date, notes, due_day, gps_lat, gps_lng } = req.body;
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Client name is required' });
    const permanentFree = req.body.is_free ? 1 : 0;
    // Every newly installed paid subscriber receives one complete free month.
    // This is enforced here—not only by the admin checkbox—so imports, mobile
    // onboarding and direct API callers cannot accidentally start billing early.
    const freeFirstMonth = !permanentFree;
    const effectiveInstallDate = validLocalDate(install_date) ? install_date : localDateStr();
    const freeSchedule = freeFirstMonth ? firstDueAfterFreeMonth(effectiveInstallDate, due_day) : null;
    const effectiveDueDay = freeSchedule ? freeSchedule.due_day : n(due_day);
    const next_due_date = freeSchedule ? freeSchedule.next_due_date : computeNextDueDate(due_day);
    // Billing follows the subscriber's configured due day. Ordinary payment dates
    // must never move that billing anniversary.
    const autoDueFromPayment = 0;
    const result = db.prepare(`
      INSERT INTO clients (name, address, contact, email, pppoe_username, pppoe_password,
        plan_id, status, install_date, notes, due_day, next_due_date, gps_lat, gps_lng,
        auto_due_from_payment, intro_free_until)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      n(name), n(address), n(contact), n(email),
      n(pppoe_username), n(pppoe_password) ? protect(pppoe_password) : null,
      n(plan_id), n(status) || 'active',
      effectiveInstallDate, n(notes),
      effectiveDueDay, n(next_due_date),
      gps_lat != null && gps_lat !== '' ? +gps_lat : null,
      gps_lng != null && gps_lng !== '' ? +gps_lng : null,
      autoDueFromPayment, freeSchedule ? freeSchedule.next_due_date : null
    );
    // Service-area/barangay is used to match technicians when a ticket is raised.
    try { db.prepare('UPDATE clients SET barangay=? WHERE id=?').run(n(req.body.barangay), result.lastInsertRowid); } catch (_) {}
    try { if ('monthly_amount' in req.body) { const ma = req.body.monthly_amount; db.prepare('UPDATE clients SET monthly_amount=? WHERE id=?').run((ma == null || ma === '') ? null : +ma, result.lastInsertRowid); } } catch (_) {}
    try { if ('is_free' in req.body) db.prepare('UPDATE clients SET is_free=? WHERE id=?').run(permanentFree, result.lastInsertRowid); } catch (_) {}
    // Hardened account number — also the portal username & password.
    const acctNo = makeAccountNo();
    try { db.prepare('UPDATE clients SET account_no=?, portal_pin=? WHERE id=?').run(acctNo, acctNo, result.lastInsertRowid); } catch (_) {}
    // Acquisition commissions: record who referred (agent — employee OR external name) &
    // who installed, then earn on activation.
    const agent_id = n(req.body.agent_id) ? +req.body.agent_id : null;
    const agent_name = agent_id ? null : (n(req.body.agent_name) ? String(req.body.agent_name).trim() : null);
    const installer_id = n(req.body.installer_id) ? +req.body.installer_id : null;
    const installer_team_id = n(req.body.installer_team_id) ? +req.body.installer_team_id : null;
    try { db.prepare('UPDATE clients SET agent_id=?, agent_name=?, installer_id=?, installer_team_id=? WHERE id=?').run(agent_id, agent_name, installer_id, installer_team_id, result.lastInsertRowid); } catch (_) {}
    try { require('./commissions').generateClientCommissions(result.lastInsertRowid, { agent_id, agent_name, installer_id, installer_team_id }); } catch (_) {}
    // Queue the field activation handoff after the encrypted PPPoE credentials and
    // installer attribution are saved. A team assignment goes to its active leader.
    const activation = pppoe_username
      ? clientActivation.queue(result.lastInsertRowid, { installer_id, installer_team_id })
      : { queued: false, reason: 'Client has no PPPoE account.' };
    res.json({
      id: result.lastInsertRowid, account_no: acctNo, message: 'Client created', needsSync: !!pppoe_username,
      activation,
      onboarding: {
        install_date: effectiveInstallDate,
        first_month_free: !!freeSchedule,
        first_bill_date: next_due_date,
        rolling_due_date: !!autoDueFromPayment,
        portal_path: '/customer',
      },
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function accessRouter() {
  return db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 AND (role IS NULL OR role!='vendo') ORDER BY id LIMIT 1").get()
    || db.prepare('SELECT * FROM mikrotik_routers WHERE enabled=1 ORDER BY id LIMIT 1').get();
}
function planProfile(client) {
  const plan = client.plan_id ? db.prepare('SELECT mikrotik_profile,name FROM plans WHERE id=?').get(client.plan_id) : null;
  return (plan && (plan.mikrotik_profile || plan.name)) || 'default';
}
function logAccess(routerId, action, target, status, message) {
  try { db.prepare('INSERT INTO mikrotik_sync_log (router_id,action,target,status,message) VALUES (?,?,?,?,?)').run(routerId, action, target, status, message || null); } catch (_) {}
}

async function changeRealtimeAccess(req, res, action) {
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(req.params.id);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  if (!client.pppoe_username) return res.status(409).json({ error: 'This client has no PPPoE username.' });
  const routerCfg = accessRouter();
  if (!routerCfg) return res.status(503).json({ error: 'No enabled PPPoE MikroTik router is configured. Client status was not changed.' });
  const suspend = action === 'suspend';
  try {
    const result = await withRestClient({ host: routerCfg.host, port: routerCfg.port, user: routerCfg.username, password: routerCfg.password }, async cl => {
      const secrets = await cl.write('/ppp/secret/print', {}, ['?service=pppoe']);
      let secret = secrets.find(s => s.name === client.pppoe_username);
      if (!secret && suspend) throw new Error(`PPPoE secret '${client.pppoe_username}' was not found on the router`);
      if (!secret) {
        await cl.write('/ppp/secret/add', { name: client.pppoe_username, password: reveal(client.pppoe_password) || '', service: 'pppoe', profile: planProfile(client), comment: client.name, disabled: 'false' });
      } else {
        const update = { '.id': secret['.id'], disabled: suspend ? 'true' : 'false' };
        if (!suspend) update.profile = planProfile(client);
        await cl.write('/ppp/secret/set', update);
      }
      let dropped = 0;
      if (suspend) {
        const active = await cl.write('/ppp/active/print');
        for (const session of active.filter(s => s.name === client.pppoe_username)) {
          await cl.write('/ppp/active/remove', { '.id': session['.id'] });
          dropped++;
        }
      }
      const verify = await cl.write('/ppp/secret/print', {}, ['?service=pppoe']);
      secret = verify.find(s => s.name === client.pppoe_username);
      if (!secret) throw new Error('Router verification failed: PPPoE secret is missing');
      const disabled = String(secret.disabled) === 'true';
      if (disabled !== suspend) throw new Error(`Router verification failed: secret is ${disabled ? 'disabled' : 'enabled'}`);
      if (suspend) {
        const activeAfter = await cl.write('/ppp/active/print');
        if (activeAfter.some(s => s.name === client.pppoe_username)) throw new Error('Router verification failed: an active session still exists');
      }
      return { dropped, profile: secret.profile || planProfile(client), disabled };
    });
    const nextStatus = suspend ? 'suspended' : 'active';
    db.prepare('UPDATE clients SET status=? WHERE id=?').run(nextStatus, client.id);
    db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(routerCfg.id);
    logAccess(routerCfg.id, suspend ? 'realtime_suspend' : 'realtime_restore', client.pppoe_username, 'ok', `verified; sessions dropped=${result.dropped}`);
    res.json({ ok: true, status: nextStatus, username: client.pppoe_username, router: routerCfg.name, verified: true, ...result });
  } catch (e) {
    logAccess(routerCfg.id, suspend ? 'realtime_suspend' : 'realtime_restore', client.pppoe_username, 'error', e.message);
    res.status(502).json({ error: 'MikroTik did not confirm the change. Client status was not changed. ' + e.message });
  }
}

router.post('/:id/suspend', (req, res) => changeRealtimeAccess(req, res, 'suspend'));
router.post('/:id/restore', (req, res) => changeRealtimeAccess(req, res, 'restore'));

// Add one fixed five-day grace extension without rewriting invoice or billing due dates.
// Repeated clicks accumulate from the current future extension; an expired extension starts
// again from today. The standard mutating-request middleware records actor, client and reason.
router.post('/:id/extend-grace', async (req, res) => {
  try {
    const client = db.prepare('SELECT id,name,status,next_due_date,grace_until FROM clients WHERE id=?').get(req.params.id);
    if (!client) return res.status(404).json({ error: 'Client not found' });
    if (client.status === 'inactive') return res.status(409).json({ error: 'Archived clients cannot receive a grace extension.' });
    const today = localDateStr();
    const previous = validLocalDate(client.grace_until) ? client.grace_until : null;
    let globalGrace = 5;
    try {
      const setting = db.prepare("SELECT value FROM settings WHERE key='billing_grace_days'").get();
      const parsed = parseInt(setting && setting.value, 10);
      if (Number.isFinite(parsed)) globalGrace = Math.max(0, Math.min(parsed, 60));
    } catch (_) {}
    const oldestInvoiceDue = db.prepare("SELECT MIN(i.due_date) due_date FROM invoices i WHERE client_id=? AND status IN ('unpaid','partial') AND due_date IS NOT NULL AND i.amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005")
      .get(client.id).due_date;
    const dueCandidates = [client.next_due_date, oldestInvoiceDue].filter(validLocalDate).sort();
    const standardGraceEnd = dueCandidates.length ? addLocalDays(dueCandidates[0], globalGrace) : null;
    const base = [today, previous, standardGraceEnd].filter(validLocalDate).sort().pop();
    const graceUntil = addLocalDays(base, 5);
    db.prepare("UPDATE clients SET grace_until=?,grace_extended_at=datetime('now','localtime') WHERE id=?")
      .run(graceUntil, client.id);

    // A client already on the non-payment profile should regain the subscribed profile now,
    // not wait for the next three-minute payment checker. Router failure does not erase the
    // granted grace; the checker will retry automatically.
    let reconnect = null;
    if (client.status === 'non-payment') {
      reconnect = await require('../lib/payments').reconnectPaidClients({ client_id: client.id });
    }
    res.json({ ok: true, client_id: client.id, client_name: client.name, previous_grace_until: previous,
      base_grace_until: base, grace_until: graceUntil, days_added: 5, reconnect });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT update client — saves to DB and returns immediately; frontend triggers MikroTik sync
router.put('/:id', (req, res) => {
  try {
    const { name, address, contact, email, pppoe_username, pppoe_password,
            plan_id, status, install_date, notes, due_day, next_due_date, gps_lat, gps_lng } = req.body;
    const existingClient = db.prepare('SELECT status,pppoe_username FROM clients WHERE id=?').get(req.params.id);
    if (!existingClient) return res.status(404).json({ error: 'Client not found' });
    if (status && status !== existingClient.status && existingClient.pppoe_username && ['active','suspended'].includes(status))
      return res.status(409).json({ error: 'Use the real-time Suspend or Restore action so billing and MikroTik stay synchronized.' });
    const resolvedNextDue = n(next_due_date) || (due_day ? computeNextDueDate(due_day) : null);
    const autoDueFromPayment = 0;
    // Never wipe status when omitted — a NULL status removes the client from
    // active billing/enforcement lists silently.
    const prevC = db.prepare('SELECT status, pppoe_password FROM clients WHERE id=?').get(req.params.id);
    const newStatus = n(status) || (prevC && prevC.status) || 'active';
    db.prepare(`
      UPDATE clients SET name=?, address=?, contact=?, email=?, pppoe_username=?, pppoe_password=?,
        plan_id=?, status=?, install_date=?, notes=?, due_day=?, next_due_date=?, gps_lat=?, gps_lng=?,
        auto_due_from_payment=?
      WHERE id=?
    `).run(
      n(name), n(address), n(contact), n(email),
      n(pppoe_username), (pppoe_password == null || pppoe_password === '') ? (prevC && prevC.pppoe_password) : protect(pppoe_password),
      n(plan_id), newStatus,
      n(install_date), n(notes),
      n(due_day), n(resolvedNextDue),
      gps_lat != null && gps_lat !== '' ? +gps_lat : null,
      gps_lng != null && gps_lng !== '' ? +gps_lng : null,
      autoDueFromPayment,
      req.params.id
    );
    try { if ('barangay' in req.body) db.prepare('UPDATE clients SET barangay=? WHERE id=?').run(n(req.body.barangay), req.params.id); } catch (_) {}
    try { if ('monthly_amount' in req.body) { const ma = req.body.monthly_amount; db.prepare('UPDATE clients SET monthly_amount=? WHERE id=?').run((ma == null || ma === '') ? null : +ma, req.params.id); } } catch (_) {}
    try { if ('is_free' in req.body) db.prepare('UPDATE clients SET is_free=? WHERE id=?').run(req.body.is_free ? 1 : 0, req.params.id); } catch (_) {}
    // Assigning an agent/installer later persists them and earns commissions (once per role).
    if ('agent_id' in req.body || 'agent_name' in req.body || 'installer_id' in req.body || 'installer_team_id' in req.body) {
      const agent_id = n(req.body.agent_id) ? +req.body.agent_id : null;
      const agent_name = agent_id ? null : (n(req.body.agent_name) ? String(req.body.agent_name).trim() : null);
      const installer_id = n(req.body.installer_id) ? +req.body.installer_id : null;
      const installer_team_id = n(req.body.installer_team_id) ? +req.body.installer_team_id : null;
      try { db.prepare('UPDATE clients SET agent_id=COALESCE(?,agent_id), agent_name=CASE WHEN ? IS NOT NULL THEN NULL ELSE COALESCE(?,agent_name) END, installer_id=COALESCE(?,installer_id), installer_team_id=COALESCE(?,installer_team_id) WHERE id=?').run(agent_id, agent_id, agent_name, installer_id, installer_team_id, req.params.id); } catch (_) {}
      try { require('./commissions').generateClientCommissions(req.params.id, { agent_id, agent_name, installer_id, installer_team_id }); } catch (_) {}
    }
    res.json({ message: 'Updated', needsSync: !!(pppoe_username) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH only the GPS location (safe — doesn't touch other fields)
router.put('/:id/location', (req, res) => {
  try {
    const { gps_lat, gps_lng } = req.body || {};
    db.prepare('UPDATE clients SET gps_lat=?, gps_lng=? WHERE id=?').run(
      gps_lat != null && gps_lat !== '' ? +gps_lat : null,
      gps_lng != null && gps_lng !== '' ? +gps_lng : null,
      req.params.id
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Archive keeps billing, collection, and audit history intact.
router.post('/:id/archive', (req, res) => {
  try {
    const client = db.prepare('SELECT id,status FROM clients WHERE id=?').get(req.params.id);
    if (!client) return res.status(404).json({ error: 'Client not found' });
    db.prepare("UPDATE clients SET status='inactive',notes=COALESCE(notes || char(10),'') || ? WHERE id=?")
      .run(`[Archived ${localDateStr()}] ${String(req.body.reason || 'Archived by operator').trim().slice(0, 240)}`, client.id);
    res.json({ message: 'Client archived', id: client.id, status: 'inactive' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Permanent deletion is allowed only for an unused record with no financial history.
router.delete('/:id', (req, res) => {
  try {
    const client = db.prepare('SELECT * FROM clients WHERE id=?').get(req.params.id);
    if (!client) return res.status(404).json({ error: 'Client not found' });

    const financial = db.prepare(`SELECT
      (SELECT COUNT(*) FROM invoices WHERE client_id=?) invoices,
      (SELECT COUNT(*) FROM payments WHERE client_id=?) payments,
      (SELECT COUNT(*) FROM payment_batches WHERE client_id=?) batches`).get(req.params.id, req.params.id, req.params.id);
    if (financial.invoices || financial.payments || financial.batches)
      return res.status(409).json({ error: 'This client has financial history and cannot be deleted. Archive the client instead.' });
    db.prepare('UPDATE tickets SET client_id=NULL WHERE client_id=?').run(req.params.id);
    db.prepare('DELETE FROM clients WHERE id=?').run(req.params.id);

    // Fire-and-forget: remove PPPoE secret from router
    if (client.pppoe_username) {
      const defaultRouter = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 ORDER BY id LIMIT 1").get();
      if (defaultRouter) {
        const { withRestClient: withClient } = require('../lib/routeros');   // REST (reliable)
        withClient(
          { host: defaultRouter.host, port: defaultRouter.port, user: defaultRouter.username, password: defaultRouter.password },
          async cl => {
            const all = await cl.write('/ppp/secret/print', {}, ['?service=pppoe']);
            const s = all.find(x => x.name === client.pppoe_username);
            if (s) await cl.write('/ppp/secret/remove', { '.id': s['.id'] });
            const sessions = await cl.write('/ppp/active/print');
            for (const sess of sessions.filter(x => x.name === client.pppoe_username))
              await cl.write('/ppp/active/remove', { '.id': sess['.id'] });
          }
        ).catch(e => console.warn('[RT sync delete]', e.message));
      }
    }
    res.json({ message: 'Client deleted' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET client invoices
router.get('/:id/invoices', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM invoices WHERE client_id=? ORDER BY issue_date DESC').all(req.params.id);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET client payments
router.get('/:id/payments', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM payments WHERE client_id=? ORDER BY date DESC').all(req.params.id);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Bulk import (e.g. migrating from another billing system) ──────────────────
// Body: { clients:[ {name, username, password, profile, price, due, contact, address, email, status} ], dry_run? }
// Auto-creates a plan per unique (mikrotik_profile + price). Upserts by pppoe_username.
function _parsePrice(p) { const m = String(p == null ? '' : p).replace(/[^\d.]/g, ''); const v = parseFloat(m); return isNaN(v) ? 0 : v; }
function _parseDue(d) {
  if (!d) return { due_day: null, next_due_date: null };
  const dt = new Date(String(d));
  if (isNaN(dt)) { const m = String(d).match(/(\d{1,2})/); return { due_day: m ? Math.min(28, +m[1]) : null, next_due_date: null }; }
  const day = dt.getDate();
  const iso = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
  return { due_day: day, next_due_date: iso };
}
function importClients(list, dryRun) {
    const findPlan = db.prepare('SELECT id FROM plans WHERE mikrotik_profile=? AND price=? LIMIT 1');
    const insPlan = db.prepare("INSERT INTO plans (name, speed_down, speed_up, price, mikrotik_profile, description) VALUES (?,?,?,?,?,?)");
    const findClient = db.prepare('SELECT id FROM clients WHERE pppoe_username=?');
    const insClient = db.prepare(`INSERT INTO clients (name, address, contact, email, pppoe_username, pppoe_password, plan_id, status, due_day, next_due_date, notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    const updClient = db.prepare(`UPDATE clients SET name=?, address=?, contact=?, email=?, pppoe_password=?, plan_id=?, status=?, due_day=?, next_due_date=? WHERE id=?`);

    const result = { imported: 0, updated: 0, skipped: 0, plans_created: 0, errors: [] };
    const planCache = {};

    const run = db.transaction(() => {
      for (const c of list) {
        const username = String(c.username || '').trim();
        if (!username) { result.skipped++; result.errors.push('missing username for ' + (c.name || '?')); continue; }
        const price = _parsePrice(c.price);
        const profile = String(c.profile || '').trim() || 'DEFAULT';
        const { due_day, next_due_date } = _parseDue(c.due);
        // plan (per profile+price)
        const key = profile + '|' + price;
        let planId = planCache[key];
        if (!planId) {
          const ex = findPlan.get(profile, price);
          if (ex) planId = ex.id;
          else if (!dryRun) {
            const name = profile + (price ? ' (₱' + price.toLocaleString('en-PH') + ')' : '');
            planId = insPlan.run(name, 0, 0, price, profile, 'Imported').lastInsertRowid;
            result.plans_created++;
          }
          planCache[key] = planId || 0;
        }
        const status = /suspend|expired|disconnect|inactive/i.test(String(c.status || '')) ? 'suspended' : 'active';
        const vals = [String(c.name || username).trim(), n(c.address), n(c.contact), n(c.email), username,
          protect(n(c.password) || username), planId || null, status, due_day, next_due_date];
        if (dryRun) { result.imported++; continue; }
        const existing = findClient.get(username);
        if (existing) { updClient.run(vals[0], vals[1], vals[2], vals[3], vals[5], vals[6], vals[7], vals[8], vals[9], existing.id); result.updated++; }
        else { insClient.run(vals[0], vals[1], vals[2], vals[3], vals[4], vals[5], vals[6], vals[7], vals[8], vals[9], 'Imported from previous billing'); result.imported++; }
      }
    });
    run();
    return result;
}
router.post('/import', (req, res) => {
  try {
    const list = (req.body && req.body.clients) || [];
    if (!Array.isArray(list) || !list.length) return res.status(400).json({ error: 'No clients provided.' });
    res.json({ ok: true, ...importClients(list, !!(req.body && req.body.dry_run)) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// (Re)generate hardened account numbers. By default only fills clients missing one;
// pass { regenerate:true } to replace ALL (used once to harden old sequential numbers).
// The account number is also the portal username & password (portal_pin mirrors it).
router.post('/assign-account-numbers', (req, res) => {
  try {
    try { db.exec('ALTER TABLE clients ADD COLUMN account_no TEXT'); } catch (_) {}
    try { db.exec('ALTER TABLE clients ADD COLUMN portal_pin TEXT'); } catch (_) {}
    const regen = !!(req.body && req.body.regenerate);
    const rows = db.prepare('SELECT id, account_no FROM clients ORDER BY id').all();
    const upd = db.prepare('UPDATE clients SET account_no=?, portal_pin=? WHERE id=?');
    let count = 0;
    db.transaction(() => {
      for (const r of rows) {
        if (regen || !r.account_no) { const a = makeAccountNo(); upd.run(a, a, r.id); count++; }
      }
    })();
    res.json({ ok: true, assigned: count, total: rows.length, prefix: acctPrefix() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Regenerate one client's account number (its login credential), e.g. if leaked.
router.post('/:id/reset-portal-pin', (req, res) => {
  try {
    const a = makeAccountNo();
    const r = db.prepare('UPDATE clients SET account_no=?, portal_pin=? WHERE id=?').run(a, a, req.params.id);
    if (!r.changes) return res.status(404).json({ error: 'Client not found' });
    res.json({ ok: true, account_no: a });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Bulk billing settings: set every client's due day and/or the grace period.
// Body: { due_day?: 1..28, grace_days?: 0..30 }
router.post('/set-billing', (req, res) => {
  try {
    const b = req.body || {};
    let clients_updated = 0, dates_aligned = 0, dueDay = null, grace = null;
    const apply = db.transaction(() => {
      if (b.due_day != null && b.due_day !== '') {
        dueDay = Math.max(1, Math.min(28, parseInt(b.due_day, 10) || 28)); // 28 is valid in every month
        const fallback = computeNextDueDate(dueDay);
        const rows = db.prepare(`SELECT id,due_day,next_due_date,intro_free_until FROM clients
          WHERE merged_into_id IS NULL ORDER BY id`).all();
        const update = db.prepare(`UPDATE clients
          SET due_day=?, next_due_date=?, intro_free_until=? WHERE id=?`);
        for (const client of rows) {
          const nextDue = alignDueDayWithinMonth(client.next_due_date, dueDay) || fallback;
          const freeUntil = alignDueDayWithinMonth(client.intro_free_until, dueDay) || client.intro_free_until;
          if (nextDue !== client.next_due_date || freeUntil !== client.intro_free_until) dates_aligned++;
          update.run(dueDay, nextDue, freeUntil, client.id);
          clients_updated++;
        }
      }
      if (b.grace_days != null && b.grace_days !== '') {
        grace = Math.max(0, Math.min(60, parseInt(b.grace_days, 10) || 0));
        db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run('billing_grace_days', String(grace));
      }
    });
    apply();
    res.json({ ok: true, clients_updated, dates_aligned, due_day: dueDay, grace_days: grace, billing_months_preserved: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports.importClients = importClients;
module.exports.enableAllServiceClients = enableAllServiceClients;
module.exports.alignDueDayWithinMonth = alignDueDayWithinMonth;
