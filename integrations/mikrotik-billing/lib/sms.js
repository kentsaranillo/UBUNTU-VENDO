'use strict';
/**
 * SMS sending — self-hosted sms-gate.app gateway: your own Android phone + SIM.
 *
 *   SMS_GATEWAY_URL   the gateway messages endpoint (…/api/3rdparty/v1/messages)
 *   SMS_GATEWAY_USER  / SMS_GATEWAY_PASS   credentials from the phone app
 *   SMS_GW_WEBHOOK_SECRET   HMAC signing key for inbound/delivery webhooks
 *
 * Uses built-in fetch. Sends are DB-queued and rate-limited (sms_rate_per_min).
 */
const db = require('../db/database');
const { localDateStr } = require('./dates');

db.exec(`
  CREATE TABLE IF NOT EXISTS sms_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER REFERENCES clients(id),
    number TEXT NOT NULL,
    message TEXT NOT NULL,
    type TEXT DEFAULT 'manual',
    provider TEXT,
    status TEXT DEFAULT 'sent',
    error TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
`);

// Dedup log for employee shift/idle reminders — one row per employee, per day, per kind.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS employee_reminder_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER,
    date TEXT,
    kind TEXT,
    sent_at TEXT DEFAULT (datetime('now','localtime'))
  );`);
} catch (_) {}

// Small settings reader: DB setting overrides env, falls back to a default.
function smsCfg(key, envName, def) {
  try { const s = db.prepare('SELECT value FROM settings WHERE key=?').get(key); if (s && s.value != null && s.value !== '') return s.value; } catch (_) {}
  const e = envName ? process.env[envName] : undefined;
  return (e != null && e !== '') ? e : def;
}
// SMS goes through the self-hosted sms-gate.app gateway (your own Android phone
// + SIM). Active when a gateway messages URL is configured. httpSMS is retired.
function activeGateway() {
  return smsCfg('sms_gateway_url', 'SMS_GATEWAY_URL') ? 'local' : null;
}
function availableProviders() { const g = activeGateway(); return g ? [g] : []; }
function provider() { return activeGateway(); }

// Send via a self-hosted Android SMS-gateway app on your own phone (e.g.
// android-sms-gateway). POSTs directly to the phone's local/tunnel URL, so it is
// NOT subject to a third-party cloud message limit — only the SIM's own cap.
async function sendViaLocalGateway(number, message) {
  const url  = smsCfg('sms_gateway_url', 'SMS_GATEWAY_URL');
  const user = smsCfg('sms_gateway_user', 'SMS_GATEWAY_USER');
  const pass = smsCfg('sms_gateway_pass', 'SMS_GATEWAY_PASS');
  const token = smsCfg('sms_gateway_token', 'SMS_GATEWAY_TOKEN');
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (user) headers.Authorization = 'Basic ' + Buffer.from(user + ':' + (pass || '')).toString('base64');
  else if (token) headers.Authorization = 'Bearer ' + token;
  // sms-gate.app v1.45+ rejects both a legacy top-level `message` AND textMessage.text
  // ("must specify exactly one of: text") — send only textMessage.text.
  const payload = { phoneNumbers: [number], textMessage: { text: message } };
  // Route through the SIM that matches the recipient's carrier, if one is configured
  // (dual-SIM Globe/Smart gateway). Otherwise the phone's default SIM is used.
  const sim = carrierSim(detectCarrier(number));
  if (sim) payload.simNumber = sim;
  const r = await gatewayFetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(gatewayResponseMessage(data, 'gateway error ' + r.status));
  return data;
}
// Dispatch a send. Only the self-hosted gateway is supported now.
async function sendViaGateway(number, message) {
  return sendViaLocalGateway(number, message);
}

// ── sms-gate.app 3rdparty API helpers (webhooks + status) ─────────────────────
// The API base ("…/api/3rdparty/v1") is derived from the configured messages URL.
function gatewayApiBase() {
  const u = String(smsCfg('sms_gateway_url', 'SMS_GATEWAY_URL') || '').trim().replace(/\/+$/, '');
  return u.replace(/\/messages$/, '');
}
function gatewayAuthHeader() {
  const user = smsCfg('sms_gateway_user', 'SMS_GATEWAY_USER');
  const pass = smsCfg('sms_gateway_pass', 'SMS_GATEWAY_PASS');
  const token = smsCfg('sms_gateway_token', 'SMS_GATEWAY_TOKEN');
  if (user) return 'Basic ' + Buffer.from(user + ':' + (pass || '')).toString('base64');
  if (token) return 'Bearer ' + token;
  return '';
}
// Events the gateway pushes to us (one webhook registration per event).
const GW_WEBHOOK_EVENTS = ['sms:received', 'sms:delivered', 'sms:failed'];
const DEFAULT_GATEWAY_TIMEOUT_MS = 10000;

function gatewayTimeoutMs() {
  const configured = Number.parseInt(smsCfg('sms_gateway_timeout_ms', 'SMS_GATEWAY_TIMEOUT_MS', DEFAULT_GATEWAY_TIMEOUT_MS), 10);
  if (!Number.isFinite(configured)) return DEFAULT_GATEWAY_TIMEOUT_MS;
  return Math.max(1000, Math.min(configured, 30000));
}

function gatewayResponseMessage(body, fallback) {
  const detail = body && (body.message || body.error);
  return typeof detail === 'string' && detail.trim() ? detail.trim().slice(0, 240) : fallback;
}

// Bound every request to the private gateway. A stopped Docker origin or a broken
// tunnel must not leave the SMS dashboard, scheduler, or outbox worker hanging.
async function gatewayFetch(url, options = {}) {
  const timeoutMs = gatewayTimeoutMs();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  try {
    return await fetch(url, { ...options, signal: options.signal || timeoutSignal });
  } catch (e) {
    if (timeoutSignal.aborted || e.name === 'AbortError' || e.name === 'TimeoutError') {
      throw new Error('SMS gateway timed out after ' + timeoutMs + 'ms');
    }
    throw new Error('SMS gateway unavailable');
  }
}

async function listWebhooks() {
  const base = gatewayApiBase(), auth = gatewayAuthHeader();
  if (!base || !auth) return [];
  const r = await gatewayFetch(base + '/webhooks', { headers: { Authorization: auth, Accept: 'application/json' } });
  const j = await r.json().catch(() => []);
  if (!r.ok) throw new Error(gatewayResponseMessage(j, 'webhooks list ' + r.status));
  return Array.isArray(j) ? j : (j.data || []);
}
// Register each event and remove only exact duplicates for this URL/event.
// Old callback URLs are retained for explicit operator review.
async function registerWebhooks(callbackUrl) {
  const base = gatewayApiBase(), auth = gatewayAuthHeader();
  if (!base || !auth) throw new Error('gateway not configured');
  if (!callbackUrl) throw new Error('no callback URL (set APP_URL)');
  const existing = await listWebhooks();
  const matching = existing.filter(w => w && w.url === callbackUrl && GW_WEBHOOK_EVENTS.includes(w.event));
  const results = [];
  for (const event of GW_WEBHOOK_EVENTS) {
    const same = matching.filter(w => w.event === event);
    if (same.length) {
      let removed = 0;
      for (const duplicate of same.slice(1)) {
        const id = duplicate.id || duplicate.webhookId || duplicate.webhook_id;
        if (!id) continue;
        const del = await gatewayFetch(base + '/webhooks/' + encodeURIComponent(id), {
          method: 'DELETE', headers: { Authorization: auth, Accept: 'application/json' },
        });
        if (!del.ok) throw new Error('duplicate webhook delete ' + del.status);
        removed++;
      }
      results.push({ event, status: 'exists', duplicates_removed: removed });
      continue;
    }
    try {
      const r = await gatewayFetch(base + '/webhooks', {
        method: 'POST',
        headers: { Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ url: callbackUrl, event }),
      });
      const j = await r.json().catch(() => ({}));
      results.push({ event, status: r.ok ? 'registered' : ('error ' + r.status), detail: r.ok ? undefined : gatewayResponseMessage(j, 'gateway error ' + r.status) });
    } catch (e) { results.push({ event, status: 'error', detail: e.message }); }
  }
  const failures = results.filter(x => String(x.status).startsWith('error'));
  if (failures.length) {
    const error = new Error(failures.length + ' of ' + GW_WEBHOOK_EVENTS.length + ' SMS webhook registrations failed');
    error.results = results;
    throw error;
  }
  return results;
}

// Shared by the UI, startup probe, and recurring repair job so every path uses
// identical success/failure semantics and clears stale operations-health alerts.
async function ensureGatewayWebhooks(callbackUrl) {
  try {
    const results = await registerWebhooks(callbackUrl);
    require('./ops-health').recordSuccess('sms_webhook_registration', JSON.stringify(results.map(x => ({ event: x.event, status: x.status }))));
    return results;
  } catch (e) {
    try { require('./ops-health').recordError('sms_webhook_registration', e); } catch (_) {}
    throw e;
  }
}

/** Normalize PH numbers to E.164 (+63…). */
function normalizeNumber(num) {
  let s = String(num || '').replace(/[^\d+]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);        // 0063… international prefix
  if (s.startsWith('09')) s = '+63' + s.slice(1);
  else if (s.startsWith('9') && s.length === 10) s = '+63' + s;
  else if (s.startsWith('63')) s = '+' + s;
  return s;
}

/**
 * A Philippine mobile number, in E.164. Every PH mobile is +639 followed by 9 digits.
 *
 * The old check was `digits.length >= 10`, which accepted anything: a landline, an account
 * number, a placeholder like '12345678901'. Six customer messages — portal credentials and
 * a ticket notice — were queued against placeholder contacts, retried three times each,
 * and buried as 'failed' where no screen showed them. The gateway said "failed to use
 * phone"; the real fault was ours, upstream, for enqueueing a number that cannot exist.
 */
function isValidPhMobile(e164) {
  return /^\+639\d{9}$/.test(String(e164 || ''));
}

/**
 * Make a message safe for PH telco SMS filters (Globe / Smart / PLDT).
 * Two problems these telcos punish:
 *   1) Clickable links  → any URL-like token is spoken out ("dot"/"slash").
 *   2) Non-GSM-7 characters (emoji, ₱, curly quotes, em-dashes, accents) force
 *      the SMS into Unicode (UCS-2), which telcos aggressively filter/mangle.
 * So the output is folded to plain GSM-7-safe ASCII: symbols mapped to words,
 * accents stripped (é→e), and any remaining non-ASCII (emoji, etc.) removed.
 * Normal text, amounts (P499.00) and dates (2026-07-15) stay intact.
 */
const _SMS_SYMBOLS = {
  '₱': 'PHP ', '€': 'EUR ', '£': 'GBP ', '¥': 'JPY ', '$': 'USD ', '¢': ' cents', '¤': '',
  '—': '-', '–': '-', '‑': '-', '−': '-',
  '“': '"', '”': '"', '‘': "'", '’': "'", '‚': ',', '„': '"', '´': "'", '`': "'",
  '…': '...', '•': '-', '·': '-', '°': ' deg', '™': '', '®': '', '©': '',
  '½': '1/2', '¼': '1/4', '¾': '3/4', '×': 'x', '÷': '/', '±': '+/-',
  ' ': ' ', '​': '', '‌': '', '‍': '', '﻿': '', '⁠': '',
};
function sanitizeForSms(msg) {
  if (msg == null) return msg;
  let s = String(msg);
  // 1) URL/domain tokens (http(s)://…, www.…, host.tld[/path]) → spoken form.
  s = s.replace(/\b(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z]{2,})+(?:\/[^\s]*)?/gi, (m) => {
    if (!/\.[a-z]{2,}/i.test(m)) return m;                       // needs a real letter TLD
    return m.replace(/https?:\/\//gi, '').replace(/:/g, ' ')
            .replace(/\./g, ' dot ').replace(/\//g, ' slash ')
            .replace(/\s+/g, ' ').trim();
  });
  s = s.replace(/https?:\/\//gi, '').replace(/@/g, ' at ');
  // 2) Map currency / smart-punctuation / control chars to plain ASCII words.
  s = s.replace(/[₱€£¥$¢¤—–‑−“”‘’‚„´`…•·°™®©½¼¾×÷± ​‌‍﻿⁠]/g,
    ch => (ch in _SMS_SYMBOLS ? _SMS_SYMBOLS[ch] : ''));
  // 3) Fold accents (é→e, ñ→n) then drop anything left outside printable ASCII (emoji, etc.).
  s = s.normalize('NFKD').replace(/[̀-ͯ]/g, '');
  s = s.replace(/[^\x20-\x7E]/g, '');
  // 4) GSM-7 EXTENSION characters ([ ] { } \ ~ | ^) are printable ASCII, so they survive the
  //    filter above — but they are NOT in the GSM-7 BASIC alphabet. PH telcos' content filters
  //    and some SMSC routes reject or mangle messages containing them (each also costs 2
  //    septets). Fold them to basic-alphabet equivalents so the SMS actually delivers.
  s = s.replace(/[\[{]/g, '(').replace(/[\]}]/g, ')')
       .replace(/[\\|]/g, '/').replace(/~/g, '-').replace(/\^/g, '');
  // 5) Neutralize a couple of leftover link-ish ASCII symbols and tidy whitespace.
  s = s.replace(/[<>]/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

// ── Outbound queue + hard rate limit ─────────────────────────────────────────
// Phone SIMs get throttled/blocked when messages go out too fast, so
// EVERY SMS is queued and drained at a hard cap of SMS_RATE_PER_MIN (default 3)
// per minute. The queue is DB-backed, so pending messages survive restarts and
// large bursts (e.g. the daily reminder run) can never trip the SIM's limit.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS sms_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER,
    number TEXT NOT NULL,
    message TEXT NOT NULL,
    type TEXT DEFAULT 'manual',
    status TEXT DEFAULT 'queued',          -- queued | sent | failed
    attempts INTEGER DEFAULT 0,
    error TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    next_attempt_at TEXT,
    sent_at TEXT
  )`);
} catch (_) {}
// raw=1 means send the message as-is, skipping the GSM-7 link/symbol sanitizer.
try { db.exec('ALTER TABLE sms_outbox ADD COLUMN raw INTEGER DEFAULT 0'); } catch (_) {}

/**
 * Idempotency at the queue, not at each call site.
 *
 * Duplicate sends have been fixed one at a time: completing an already-completed ticket
 * re-texted the customer; the rating request could be asked twice; paying an already-paid
 * period would have re-notified. Each fix was a bespoke `if (prev.status !== 'completed')`.
 * The queue itself remembered nothing, so the next caller would rediscover the bug.
 *
 * A caller now passes a stable key describing the EVENT — 'ticket:42:completed', not
 * 'ticket:42' — and the queue refuses a second row for it, forever. Partial index so rows
 * without a key (manual sends, broadcasts, replies) are unconstrained.
 */
try { db.exec('ALTER TABLE sms_outbox ADD COLUMN idempotency_key TEXT'); } catch (_) {}
try { db.exec('ALTER TABLE sms_outbox ADD COLUMN category TEXT'); } catch (_) {}
try { db.exec('ALTER TABLE sms_outbox ADD COLUMN carrier TEXT'); } catch (_) {}       // globe|smart|dito|unknown
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_sms_idem ON sms_outbox (idempotency_key) WHERE idempotency_key IS NOT NULL'); } catch (_) {}

// ── PH carrier detection (by mobile prefix) — for SIM routing on a dual-SIM gateway ──
// Route each text through the SIM of its own network (Globe→Globe SIM, Smart→Smart SIM):
// cheaper/on-net and more reliable. Prefix tables are best-effort (some ranges were
// reassigned over the years); unknown prefixes fall through to the default SIM.
const CARRIER_PREFIX = {
  globe: ['0817','0904','0905','0906','0915','0916','0917','0926','0927','0935','0936','0937','0945','0953','0954','0955','0956','0957','0958','0959','0965','0966','0967','0975','0976','0977','0978','0979','0994','0995','0996','0997'],
  smart: ['0813','0907','0908','0909','0910','0911','0912','0913','0914','0918','0919','0920','0921','0928','0929','0930','0938','0939','0940','0946','0947','0948','0949','0950','0951','0961','0963','0968','0969','0970','0971','0980','0981','0982','0985','0989','0998','0999'],
  dito:  ['0895','0896','0897','0898','0991','0992','0993'],
};
const _PREFIX_CARRIER = {};
for (const [car, list] of Object.entries(CARRIER_PREFIX)) for (const p of list) _PREFIX_CARRIER[p] = car;
function detectCarrier(number) {
  const d = String(number || '').replace(/\D/g, '');
  const ten = d.slice(-10);                          // 9XXXXXXXXX
  if (ten.length !== 10 || ten[0] !== '9') return 'unknown';
  return _PREFIX_CARRIER['0' + ten.slice(0, 3)] || 'unknown';
}
// SIM slot (1-based) configured for a carrier, or null (use the phone's default SIM).
function carrierSim(carrier) { const v = smsCfg('sms_sim_' + carrier, ''); const num = parseInt(v, 10); return num > 0 ? num : null; }
// Optional allow-list: sms_carrier_filter='globe,smart' → only those carriers are sent.
function carrierAllowed(carrier) { const f = String(smsCfg('sms_carrier_filter', '') || '').trim().toLowerCase(); if (!f || f === 'all' || f === 'any' || f === '*') return true; return f.split(/[,\s]+/).filter(Boolean).includes(carrier); }
try { db.exec('ALTER TABLE sms_outbox ADD COLUMN employee_id INTEGER'); } catch (_) {}

/**
 * Per-recipient, per-category notification preferences.
 *
 * Opt-out lives at the QUEUE, not at each call site, for the same reason idempotency does:
 * a rule enforced in one place cannot be forgotten by the next caller.
 *
 * Two categories are TRANSACTIONAL and ignore opt-out:
 *   billing_overdue  — a disconnection warning is part of the service agreement, not a
 *                      newsletter. Someone who mutes it and loses their line was not helped.
 *   portal_creds     — the customer asked for an account; this is the account.
 * Everything else is suppressible. An admin can still disable those two per-customer by
 * hand, deliberately, in the preferences table — but "STOP" will not do it by accident.
 */
const NOTIFY_CATEGORIES = [
  'billing_reminder', 'billing_overdue', 'payment_receipt', 'portal_creds',
  'ticket_assigned', 'ticket_completed', 'ticket_update',
  'payslip', 'employee_reminder', 'sla_alert',
];
const TRANSACTIONAL = new Set(['billing_overdue', 'portal_creds']);

// ── Monthly SMS budget ──────────────────────────────────────────────────────────
// sms_monthly_cap setting (0/unset = no cap). CRITICAL categories are never blocked.
// At 80% of cap the NOISY categories pause; at 100% everything except CRITICAL stops.
const BUDGET_CRITICAL = new Set(['billing_overdue', 'portal_creds', 'owner_alert', 'payment_receipt', 'payment_received']);
const BUDGET_NOISY    = new Set(['chat', 'employee_reminder', 'sla_alert', 'ticket_rating', 'vendo_online', 'announcement']);
function monthSmsCount() {
  try { return db.prepare("SELECT COUNT(*) c FROM sms_outbox WHERE status IN ('sent','queued') AND strftime('%Y-%m',created_at)=strftime('%Y-%m','now','localtime')").get().c; }
  catch (_) { return 0; }
}
function smsMonthlyCap() {
  try { const r = db.prepare("SELECT value FROM settings WHERE key='sms_monthly_cap'").get(); return r ? parseInt(r.value, 10) || 0 : 0; }
  catch (_) { return 0; }
}
function budgetStatus() {
  const cap = smsMonthlyCap(), spent = monthSmsCount();
  const now = new Date(), dom = now.getDate(), dim = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  return { cap, spent, pct: cap > 0 ? Math.round(spent / cap * 100) : null,
    projected: dom > 0 ? Math.round(spent / dom * dim) : spent, days_left: dim - dom };
}

try {
  db.exec(`CREATE TABLE IF NOT EXISTS notification_preferences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject_type TEXT NOT NULL,          -- 'client' | 'employee'
    subject_id INTEGER NOT NULL,
    category TEXT NOT NULL,              -- '*' means every suppressible category
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(subject_type, subject_id, category)
  )`);
} catch (_) {}

/** Opted out? Absent row = opted IN. A '*' row covers every suppressible category. */
function isOptedOut(subjectType, subjectId, category) {
  if (!subjectType || !subjectId || !category) return false;
  if (TRANSACTIONAL.has(category)) return false;
  try {
    const row = db.prepare(`SELECT enabled FROM notification_preferences
      WHERE subject_type=? AND subject_id=? AND category IN (?, '*')
      ORDER BY CASE WHEN category='*' THEN 1 ELSE 0 END LIMIT 1`).get(subjectType, subjectId, category);
    return !!row && row.enabled === 0;
  } catch (_) { return false; }
}
function setPreference(subjectType, subjectId, category, enabled) {
  db.prepare(`INSERT INTO notification_preferences (subject_type, subject_id, category, enabled, updated_at)
    VALUES (?,?,?,?, datetime('now','localtime'))
    ON CONFLICT(subject_type, subject_id, category)
    DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at`)
    .run(subjectType, subjectId, category, enabled ? 1 : 0);
}
function getPreferences(subjectType, subjectId) {
  const rows = db.prepare('SELECT category, enabled FROM notification_preferences WHERE subject_type=? AND subject_id=?').all(subjectType, subjectId);
  const map = {};
  for (const c of NOTIFY_CATEGORIES) map[c] = { enabled: true, transactional: TRANSACTIONAL.has(c) };
  // '*' first (the blanket STOP), then per-category rows, so an explicit choice always wins.
  for (const r of rows) if (r.category === '*') for (const c of NOTIFY_CATEGORIES) if (!TRANSACTIONAL.has(c)) map[c].enabled = !!r.enabled;
  for (const r of rows) if (map[r.category]) map[r.category].enabled = !!r.enabled;
  return map;
}

// Messages per minute. Settings (sms_rate_per_min) override env (SMS_RATE_PER_MIN), default 3.
function ratePerMin() {
  let r = 0;
  try { const s = db.prepare("SELECT value FROM settings WHERE key='sms_rate_per_min'").get(); if (s && s.value) r = parseInt(s.value, 10); } catch (_) {}
  if (!r) r = parseInt(process.env.SMS_RATE_PER_MIN, 10) || 3;
  return Math.max(1, Math.min(r, 60));
}
function sentInLastMinute() {
  try { return db.prepare("SELECT COUNT(*) AS n FROM sms_outbox WHERE status='sent' AND sent_at > datetime('now','localtime','-60 seconds')").get().n; }
  catch (_) { return 0; }
}
// Provider monthly cap (SIM plan). 0 or blank = unlimited.
function monthlyLimit() { const v = parseInt(smsCfg('sms_monthly_limit', 'SMS_MONTHLY_LIMIT', 0), 10); return v > 0 ? v : 0; }
function sentThisMonth() {
  try { return db.prepare("SELECT COUNT(*) AS n FROM sms_outbox WHERE status='sent' AND strftime('%Y-%m', sent_at) = strftime('%Y-%m','now','localtime')").get().n; }
  catch (_) { return 0; }
}
function queueStats() {
  try {
    const q = db.prepare("SELECT COUNT(*) AS n FROM sms_outbox WHERE status='queued'").get().n;
    const f = db.prepare("SELECT COUNT(*) AS n FROM sms_outbox WHERE status='failed'").get().n;
    const lim = monthlyLimit(), used = sentThisMonth();
    return { queued: q, failed: f, sent_last_min: sentInLastMinute(), rate_per_min: ratePerMin(),
      gateway: activeGateway(), monthly_limit: lim, sent_this_month: used,
      monthly_remaining: lim ? Math.max(0, lim - used) : null, capped: !!(lim && used >= lim) };
  } catch (_) { return { queued: 0, failed: 0, sent_last_min: 0, rate_per_min: ratePerMin(), gateway: activeGateway() }; }
}

/**
 * Queue one SMS. Validates provider, idempotency and number, in that order; the worker sends.
 *
 * `key` — optional stable identifier for the EVENT this message represents. Pass one and
 * the same event can never be texted twice, no matter how many times a route handler runs.
 * Omit it for manual sends, replies and broadcasts, which are legitimately repeatable.
 */
function enqueueSMS({ number, message, client_id = null, employee_id = null, type = 'manual', raw = 0, key = null, category = null }) {
  if (!provider()) {
    return { ok: false, error: 'SMS gateway not configured. Set the Local gateway URL / username / password (SMS -> Send -> SMS Gateway).' };
  }

  // Checked against the queue AND the log: a message already delivered must not be
  // re-queued because its outbox row was cleaned up.
  if (key) {
    try {
      const q = db.prepare('SELECT id, status FROM sms_outbox WHERE idempotency_key=?').get(key);
      if (q) return { ok: false, duplicate: true, of: q.id, error: `Already ${q.status} for event ${key}` };
    } catch (_) {}
  }

  // Opt-out. Logged as 'skipped' with the reason — a message nobody wanted is not a
  // failure, and it must never look like one in the failure counter.
  const cat = category || type;
  const subj = client_id ? ['client', client_id] : (employee_id ? ['employee', employee_id] : null);
  if (subj && isOptedOut(subj[0], subj[1], cat)) {
    const reason = `${subj[0]} #${subj[1]} opted out of ${cat}`;
    try { db.prepare('INSERT INTO sms_log (client_id,number,message,type,provider,status,error) VALUES (?,?,?,?,?,?,?)')
      .run(client_id, String(number || ''), message, type, activeGateway() || 'local', 'skipped', reason); } catch (_) {}
    return { ok: false, skipped: true, opted_out: true, error: reason };
  }
  // Monthly budget guard — protects the SIM's cap from automated noise. Critical
  // categories (overdue notices, owner alerts, receipts, portal creds) always send.
  const capN = smsMonthlyCap();
  if (capN > 0 && !BUDGET_CRITICAL.has(cat)) {
    const spent = monthSmsCount();
    if (spent >= capN || (BUDGET_NOISY.has(cat) && spent >= capN * 0.8)) {
      const reason = spent >= capN
        ? `monthly SMS cap reached (${spent}/${capN}) — only critical messages are sent`
        : `SMS budget at ${Math.round(spent / capN * 100)}% of ${capN} — noisy category '${cat}' paused`;
      try { db.prepare('INSERT INTO sms_log (client_id,number,message,type,provider,status,error) VALUES (?,?,?,?,?,?,?)')
        .run(client_id, String(number || ''), message, type, activeGateway() || 'local', 'skipped', reason); } catch (_) {}
      return { ok: false, skipped: true, budget: true, error: reason };
    }
  }
  const to = normalizeNumber(number);
  if (!isValidPhMobile(to)) {
    // SKIPPED, not failed. A number that cannot exist is not a delivery failure: queueing
    // it burns three gateway attempts, then sits in the outbox as 'failed' looking like a
    // network problem. The fix is always to correct the contact, never to retry.
    const reason = !String(number || '').trim() ? 'No contact number on file' : 'Not a valid PH mobile number (expected +639XXXXXXXXX)';
    try { db.prepare('INSERT INTO sms_log (client_id,number,message,type,provider,status,error) VALUES (?,?,?,?,?,?,?)')
      .run(client_id, String(number || ''), message, type, activeGateway() || 'local', 'skipped', reason); } catch (_) {}
    return { ok: false, skipped: true, error: reason + ': ' + String(number || '(blank)') };
  }
  // Carrier routing/filter: detect the network and, if an allow-list is set, drop others.
  const carrier = detectCarrier(to);
  if (!carrierAllowed(carrier)) {
    const reason = 'carrier "' + carrier + '" excluded by sms_carrier_filter';
    try { db.prepare('INSERT INTO sms_log (client_id,number,message,type,provider,status,error) VALUES (?,?,?,?,?,?,?)')
      .run(client_id, to, message, type, activeGateway() || 'local', 'skipped', reason); } catch (_) {}
    return { ok: false, skipped: true, carrier, error: reason };
  }
  try {
    const info = db.prepare("INSERT INTO sms_outbox (client_id,employee_id,number,message,type,status,raw,idempotency_key,category,carrier) VALUES (?,?,?,?,?, 'queued', ?,?,?,?)")
      .run(client_id, employee_id, to, String(message == null ? '' : message), type, raw ? 1 : 0, key || null, cat || null, carrier);
    return { ok: true, queued: true, id: info.lastInsertRowid, carrier };
  } catch (e) {
    // The unique index is the real guard — two requests racing on the same event both pass
    // the SELECT above, and exactly one of them wins here.
    if (key && /UNIQUE/i.test(e.message)) return { ok: false, duplicate: true, error: 'Already queued for event ' + key };
    throw e;
  }
}

/**
 * Send one SMS. Now enqueues (rate-limited to SMS_RATE_PER_MIN/min); the worker
 * performs the actual send. Never throws — returns { ok, queued?, error? }.
 * Backwards-compatible with all existing callers.
 */
async function sendSMS(opts) { return enqueueSMS(opts || {}); }

// Worker: send up to the remaining per-minute budget, oldest first.
let _draining = false;
/* ── Auto-requeue on gateway recovery ─────────────────────────────────────────────
 * An outage longer than the retry window (8 attempts ≈ 1h) buries messages as 'failed'.
 * When the gateway comes back — proven by any successful send — revive the ones that failed
 * for a TRANSIENT reason (5xx / connection / timeout, NOT a bad number) within a recent
 * window, so they send instead of being lost. Ephemeral alerts (e.g. vendo_offline) are
 * skipped — a late outage alert is noise. Window-bounded so a flapping gateway can't loop a
 * message forever. Tunables: sms_requeue_window_hours (default 6), sms_requeue_skip_types
 * (default 'vendo_offline'). */
function isTransientSmsError(err) {
  return /gateway error 5|\b50[234]\b|bad gateway|service unavailable|temporarily|timeout|timed out|econn|etimedout|network|fetch failed|socket|eai_again|enotfound|tunnel|aborted|econnreset/i.test(String(err || ''));
}
let _lastSmsRequeueAt = 0;
function requeueTransientFailures(force) {
  try {
    const now = Date.now();
    if (!force && now - _lastSmsRequeueAt < 5 * 60 * 1000) return 0;   // throttle: at most once / 5 min
    _lastSmsRequeueAt = now;
    const windowH = Math.max(1, parseInt(smsCfg('sms_requeue_window_hours', 'SMS_REQUEUE_WINDOW_HOURS', '6'), 10) || 6);
    const skip = String(smsCfg('sms_requeue_skip_types', 'SMS_REQUEUE_SKIP_TYPES', 'vendo_offline') || '').split(/[,\s]+/).filter(Boolean);
    const rows = db.prepare("SELECT id, type, error FROM sms_outbox WHERE status='failed' AND created_at >= datetime('now','localtime', ?)").all('-' + windowH + ' hours');
    const ids = rows.filter(r => isTransientSmsError(r.error) && !skip.includes(r.type || '')).map(r => r.id);
    if (!ids.length) return 0;
    const upd = db.prepare("UPDATE sms_outbox SET status='queued', attempts=0, next_attempt_at=NULL, error=NULL WHERE id=?");
    let n = 0; for (const id of ids) { upd.run(id); n++; }
    console.log('[sms] gateway recovered — auto-requeued ' + n + ' transient failure(s) from the last ' + windowH + 'h');
    return n;
  } catch (e) { console.error('[sms] requeueTransientFailures error:', e.message); return 0; }
}
async function drainSmsQueue() {
  if (_draining) return { sent: 0 }; _draining = true;
  let sent = 0;
  try {
    if (!provider()) return { sent: 0 };
    // Monthly provider cap (SIM plan / cloud tier): stop before we exceed it.
    const lim = monthlyLimit();
    let monthLeft = lim ? (lim - sentThisMonth()) : Infinity;
    if (monthLeft <= 0) return { sent: 0, capped: true };
    // Per-minute cap AND remaining monthly budget, whichever is smaller.
    const budget = Math.min(ratePerMin() - sentInLastMinute(), monthLeft);
    if (budget <= 0) return { sent: 0 };
    const gw = activeGateway();
    const rows = db.prepare("SELECT * FROM sms_outbox WHERE status='queued' AND (next_attempt_at IS NULL OR next_attempt_at <= datetime('now','localtime')) ORDER BY id LIMIT ?").all(budget);
    for (const row of rows) {
      const msg = row.raw ? String(row.message || '') : sanitizeForSms(row.message);   // raw=1 skips the link/symbol sanitizer
      try {
        const resp = await sendViaGateway(row.number, msg);
        const extId = (resp && (resp.id || resp.messageId)) ? String(resp.id || resp.messageId) : null;
        db.prepare("UPDATE sms_outbox SET status='sent', sent_at=datetime('now','localtime') WHERE id=?").run(row.id);
        // status starts 'sent'; the gateway's delivery webhook upgrades it to 'delivered' or 'failed' by ext_id.
        try { db.prepare('INSERT INTO sms_log (client_id,number,message,type,provider,status,ext_id) VALUES (?,?,?,?,?,?,?)').run(row.client_id, row.number, msg, row.type, gw || 'local', 'sent', extId); } catch (_) {}
        sent++;
      } catch (e) {
        const attempts = (row.attempts || 0) + 1;
        // 8 attempts with a growing backoff (2,4,6…14 min ≈ an hour of coverage), not 3×2min:
        // the queue exists precisely for gateway outages (storm, power cut at the server),
        // and those outlast 6 minutes far more often than they outlast an hour. A message
        // that still can't send after an hour is dead for a non-transient reason.
        if (attempts >= 8) {
          db.prepare("UPDATE sms_outbox SET status='failed', attempts=?, error=? WHERE id=?").run(attempts, e.message, row.id);
          try { db.prepare('INSERT INTO sms_log (client_id,number,message,type,provider,status,error) VALUES (?,?,?,?,?,?,?)').run(row.client_id, row.number, msg, row.type, gw || 'local', 'failed', e.message); } catch (_) {}
        } else {
          db.prepare("UPDATE sms_outbox SET attempts=?, error=?, next_attempt_at=datetime('now','localtime',?) WHERE id=?").run(attempts, e.message, '+' + (2 * attempts) + ' minutes', row.id);
        }
      }
    }
    // The gateway just proved it's alive (a send went through) — revive anything it buried
    // during an outage, so downtime longer than the retry window doesn't lose messages.
    if (sent > 0) requeueTransientFailures();
  } finally { _draining = false; }
  return { sent };
}
// Drain every few seconds; the per-minute cap is enforced inside drainSmsQueue,
// so a single message still goes out promptly while bursts are held to the cap.
if (!global.__smsQueueTimer) {
  global.__smsQueueTimer = setInterval(() => { drainSmsQueue().catch(() => {}); }, 5000);
  if (global.__smsQueueTimer.unref) global.__smsQueueTimer.unref();
}

// ── Site URL, spoken for SMS ─────────────────────────────────────────────────
/**
 * PH telcos filter clickable links, so sanitizeForSms() rewrites any URL into its
 * spoken form. Rather than write a real URL into a template and let the sanitizer
 * chew it up, build the spoken form once, from APP_URL. Two reasons:
 *   • the domain lives in ONE place — a template that hardcodes kingslink.uk
 *     silently sends the wrong host the day this app is deployed elsewhere;
 *   • the output contains no '.' or '/', so the sanitizer leaves it alone and
 *     can't double-mangle it.
 * smsUrl('/customer') → 'kingslink dot uk slash customer'
 */
function siteHost() {
  const raw = String(smsCfg('app_url', 'APP_URL', '') || '').trim();
  if (!raw) return '';
  return raw.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '');
}
function smsUrl(path) {
  const host = siteHost();
  if (!host) return '';
  const p = String(path || '').replace(/^\/+/, '');
  return (host + (p ? '/' + p : ''))
    .replace(/\./g, ' dot ')
    .replace(/\//g, ' slash ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ── Templates (overridable via settings table, keys sms_tpl_*) ────────────────
const DEFAULT_TEMPLATES = {
  due_reminder:
    'Hi {name}! Internet bill {amount} is due {due_date}. Grace until {grace_end}. Pay at {pay_url}. Salamat! - {company}',
  overdue:
    'Hi {name}, your internet bill of {amount} was due last {due_date}. Please pay now to avoid disconnection. — {company}',
  // Escalating collections ladder (by days overdue): gentle → firm → final.
  overdue_gentle:
    'Hi {name}, internet bill {amount} was due {due_date}. Grace ends {grace_end}; {days_left} day(s) left. Please settle. - {company}',
  overdue_firm:
    'Hi {name}, internet bill {amount} is {days} days overdue. Grace ends {grace_end}; {days_left} day(s) left. Please pay now. - {company}',
  overdue_final:
    'FINAL NOTICE: Hi {name}, bill {amount} is {days} days overdue. Grace ends {grace_end}. Pay now to avoid or restore limited service. - {company}',
  payment_received:
    'Hi {name}! Payment received: {amount} via {method}.{balance_note} Salamat po! — {company}',
  suspended:
    'Hi {name}, your internet service has been suspended due to unpaid balance of {amount}. Please settle to restore. — {company}',
  nonpayment_portal:
    'Hi {name}, your internet access is limited due to an unpaid balance of {amount}. Pay securely: {pay_url} Account: {account_no}. — {company}',
  welcome:
    'Hi {name}, welcome to {company}. Your internet account is now active. Save this number for billing updates. Salamat po.',
  client_onboarding:
    'Hi {name}! Welcome to {company}. {billing_note} Portal {portal_url}. Login: {account_no} (also password).',
  // Kept under 160 chars so it ships as ONE GSM-7 segment. The spoken URL alone eats
  // ~31 chars, so there is no room for a second sentence — 107 customers x 2 segments
  // is 107 wasted messages against the SIM's monthly cap.
  portal_credentials:
    'Hi {name}! Check your bill and pay at {portal_url}. Username and password: your Account No {account_no}. Salamat po! - {company}',
};

function getTemplate(key) {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key=?').get('sms_tpl_' + key);
    if (row && row.value) return row.value;
  } catch (_) {}
  return DEFAULT_TEMPLATES[key] || '';
}

function renderTemplate(key, vars) {
  let msg = getTemplate(key);
  // Site URLs are always available to every template, already in spoken form.
  const auto = { portal_url: smsUrl('/customer'), pay_url: smsUrl('/pay'), site_url: smsUrl('') };
  for (const [k, v] of Object.entries({ ...auto, ...(vars || {}) })) {
    msg = msg.split('{' + k + '}').join(String(v ?? ''));
  }
  return msg;
}

function companyName() {
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key='cp_name'").get();
    if (row && row.value) return row.value;
  } catch (_) {}
  return 'Your ISP';
}

const peso = v => 'P' + Number(v || 0).toFixed(2);
// Account number = ACC + last 6 digits of the mobile number (portal login username)
const acctNo = c => { const d = String(c || '').replace(/\D/g, ''); return d ? 'ACC' + d.slice(-6).padStart(6, '0') : ''; };

// Human labels for the payment methods flowing through markInvoicePaid / POS, so the
// client sees "via GCash" / "via Cash" rather than a raw code.
function paymentMethodLabel(m) {
  const map = {
    cash: 'Cash', manual: 'Cash', gcash: 'GCash', grabpay: 'GrabPay', maya: 'Maya', paymaya: 'Maya',
    card: 'Card', qrph: 'QR Ph', online: 'Online', gateway: 'Online', bank: 'Bank transfer',
    bank_transfer: 'Bank transfer', otc: 'Over-the-counter', check: 'Check', cheque: 'Cheque',
  };
  const k = String(m || '').toLowerCase().trim();
  return map[k] || (m ? String(m).charAt(0).toUpperCase() + String(m).slice(1) : 'Payment');
}

/**
 * Fire-and-forget payment confirmation to a client, across EVERY channel the
 * subscriber can be reached on. The single place every payment path calls
 * (manual/cash via markInvoicePaid, the online gateways, and POS counter sales),
 * so the wording stays identical no matter how the client paid. Never throws or
 * blocks; each channel is guarded independently.
 *
 *   1. SMS            — needs a gateway configured AND a number on file.
 *   2. Portal message — a persistent note in the subscriber's customer-portal
 *                       message center (unread badge). This is how the ~2/3 of
 *                       subscribers with NO phone number still get confirmed.
 *   3. Web push       — a phone/desktop notification for portal subscribers.
 *
 * @param {object} o { client_id, amount, method, balance?, reference?, name?, contact? }
 * @returns {boolean} true (always attempts; individual channels self-skip)
 */
function sendPaymentConfirmation(o = {}) {
  const company = companyName();
  const method = paymentMethodLabel(o.method);
  const amountTxt = peso(o.amount);
  const bal = (o.balance != null && Number(o.balance) > 0.005) ? Number(o.balance) : 0;
  const balNote = bal ? ` Remaining balance: ${peso(bal)}.` : '';

  let name = o.name, contact = o.contact;
  if ((!contact || !name) && o.client_id) {
    try {
      const row = db.prepare('SELECT name, contact FROM clients WHERE id=?').get(o.client_id);
      if (row) { name = name || row.name; contact = contact || row.contact; }
    } catch (_) {}
  }

  // 1) SMS — only if a gateway is configured and we have a number.
  try {
    if (provider() && contact) {
      const msg = renderTemplate('payment_received', {
        name: name || 'po', company, amount: amountTxt, method,
        balance_note: balNote, reference: o.reference || '',   // tokens ignored if a custom template drops them
      });
      Promise.resolve(sendSMS({ number: contact, message: msg, client_id: o.client_id || null, type: 'payment_received' })).catch(() => {});
    }
  } catch (_) {}

  // 2 & 3) In-portal confirmation for a subscriber — independent of SMS, so a client
  // with no phone number is still told their payment landed. Persistent message +
  // a web push for those who enabled portal notifications.
  if (o.client_id) {
    const portalMsg = `Payment received: ${amountTxt} via ${method}.${balNote} Salamat po!`;
    try { require('./custchat').send({ client_id: o.client_id, sender: 'staff', staff_name: company + ' Billing', body: portalMsg }); } catch (_) {}
    try {
      require('./webpush').notifyClient(o.client_id, {
        title: company + ' — Payment received',
        body: `${amountTxt} via ${method}${bal ? ' · ' + peso(bal) + ' balance left' : ''}`,
        url: '/customer', tag: 'payment',
      });
    } catch (_) {}
  }
  return true;
}

// ── Pay link helpers ──────────────────────────────────────────────────────────
// A tap-to-pay link for an invoice via the active gateway (PayMongo/Xendit).
// Returns null (never throws) if the gateway isn't configured or the call fails.
async function payLinkForInvoice(invoiceId) {
  try {
    if (!invoiceId) return null;
    const out = await require('./paylink').createCheckoutForInvoice(invoiceId);
    return (out && out.checkout_url) || null;
  } catch (_) { return null; }
}
// Fallback: the public self-service portal (client enters their number to pay).
// Needs an absolute APP_URL to be usable in an SMS.
function payPortalUrl() {
  const base = String(smsCfg('app_url', 'APP_URL', '') || '').trim().replace(/\/+$/, '');
  return base ? base + '/pay' : null;
}

/**
 * Queue one direct payment-portal notice for a non-payment episode.
 *
 * The oldest still-open invoice is the episode key. Repeated hourly enforcement,
 * restarts and RouterOS drift repairs therefore cannot text the same notice twice.
 * The account lives in the URL fragment (`#KL-...`), which browsers use locally and
 * never send in HTTP requests or access logs. `raw` keeps the HTTPS link clickable;
 * this transactional notice is intentionally exempt from marketing opt-outs/budget.
 */
function queueNonPaymentPortalNotice(clientId) {
  if (String(_cfg('nonpayment_sms_enabled', '1')) === '0') return { ok: false, skipped: true, error: 'Non-payment SMS notices disabled' };
  const client = db.prepare('SELECT id,name,contact,account_no,pppoe_username FROM clients WHERE id=?').get(clientId);
  if (!client) return { ok: false, skipped: true, error: 'Client not found' };
  const invoices = db.prepare(`
    SELECT i.id, MAX(0, i.amount - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0)) AS balance
    FROM invoices i WHERE i.client_id=? AND i.status IN ('unpaid','partial')
    ORDER BY COALESCE(i.due_date,'9999-12-31'), i.id
  `).all(client.id).filter(i => Number(i.balance) > 0.005);
  if (!invoices.length) return { ok: false, skipped: true, error: 'No payable balance' };
  const portal = payPortalUrl();
  if (!portal) return { ok: false, skipped: true, error: 'APP_URL is not configured' };
  const account = client.account_no || acctNo(client.contact) || client.pppoe_username;
  if (!account) return { ok: false, skipped: true, error: 'Client account identifier missing' };
  const amount = invoices.reduce((sum, i) => sum + Number(i.balance || 0), 0);
  const directUrl = portal + '#' + encodeURIComponent(account);
  const message = renderTemplate('nonpayment_portal', {
    name: client.name || 'po', amount: peso(amount), pay_url: directUrl,
    account_no: account, company: companyName(),
  });
  return enqueueSMS({
    number: client.contact, message, client_id: client.id, type: 'nonpayment_portal',
    category: 'billing_overdue', key: `nonpayment:${client.id}:${invoices[0].id}`, raw: 1,
  });
}

function billingGraceDays() {
  const value = parseInt(_cfg('billing_grace_days', '5'), 10);
  return Number.isFinite(value) ? Math.max(0, Math.min(value, 90)) : 5;
}

/**
 * One billing reminder row per subscriber. For rolling-billing accounts, monthly-service
 * invoices follow clients.next_due_date rather than a stale invoice date created before the
 * latest receipt. Other charges retain their own due date. Remaining balances are net of
 * partial payments and reversals, so the SMS never asks for the original invoice total.
 */
function billingReminderAccounts(daysBefore = 3) {
  const window = Math.max(0, Math.min(parseInt(daysBefore, 10) || 3, 31));
  const graceDays = billingGraceDays();
  const rows = db.prepare(`
    WITH items AS (
      SELECT c.id,c.name,c.contact,c.status,c.grace_until,
        MAX(0, i.amount - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id),0)) AS balance,
        i.due_date AS effective_due
      FROM invoices i JOIN clients c ON c.id=i.client_id
      WHERE i.status IN ('unpaid','partial')
        AND c.contact IS NOT NULL AND TRIM(c.contact)!=''
        AND COALESCE(c.is_free,0)=0 AND c.status!='inactive'
    ), accounts AS (
      SELECT id,name,contact,status,MAX(grace_until) grace_until,ROUND(SUM(balance),2) amount,MIN(effective_due) due_date
      FROM items WHERE balance>0.005 AND effective_due IS NOT NULL
      GROUP BY id,name,contact,status
    )
    SELECT accounts.*,
      CAST(julianday('now','localtime')-julianday(due_date) AS INTEGER) AS days_over,
      CASE WHEN grace_until IS NOT NULL AND grace_until > date(due_date,?)
           THEN grace_until ELSE date(due_date,?) END AS grace_end
    FROM accounts
    WHERE due_date < date('now','localtime')
       OR due_date BETWEEN date('now','localtime') AND date('now','localtime',?)
    ORDER BY due_date,id
  `).all(`+${graceDays} days`, `+${graceDays} days`, `+${window} days`);
  return rows.map(row => {
    const effectiveGraceDays = Math.max(graceDays,
      Math.round((new Date(row.grace_end + 'T00:00:00') - new Date(row.due_date + 'T00:00:00')) / 86400000));
    return {
      ...row,
      grace_days: effectiveGraceDays,
      days_left: Number(row.days_over || 0) <= 0 ? effectiveGraceDays : Math.max(0,
        Math.round((new Date(row.grace_end + 'T00:00:00') - new Date(localDateStr() + 'T00:00:00')) / 86400000)),
    };
  });
}

/**
 * Daily job: remind subscribers whose effective billing date is within `daysBefore` days,
 * and warn overdue subscribers through the configured grace window. Deduped: max one
 * reminder of each type per client per three days.
 */
async function jobSmsReminders(daysBefore = 3) {
  if (!provider()) return 'SMS not configured — skipped';
  const company = companyName();
  let sent = 0, failed = 0, skipped = 0;

  const recent = type => db.prepare(
    `SELECT DISTINCT client_id FROM sms_log
     WHERE type=? AND created_at >= datetime('now','localtime','-3 days')
       AND status IN ('sent','delivered')`
  ).all(type).map(r => r.client_id);

  const accounts = billingReminderAccounts(daysBefore);
  const dueSoon = accounts.filter(r => Number(r.days_over || 0) <= 0);
  const remindedDue = new Set(recent('due_reminder'));
  for (const r of dueSoon) {
    if (remindedDue.has(r.id)) { skipped++; continue; }
    remindedDue.add(r.id);
    const msg = renderTemplate('due_reminder', {
      name: r.name, amount: peso(r.amount), due_date: r.due_date,
      grace_days: r.grace_days, grace_end: r.grace_end, days_left: r.days_left, company,
    });
    const out = await sendSMS({ number: r.contact, message: msg, client_id: r.id, type: 'due_reminder' });
    out.ok ? sent++ : failed++;
  }

  // Overdue — escalating ladder by days past due. Thresholds are tunable via settings
  // (collections_firm_days / collections_final_days); each stage is its own SMS type so a
  // client escalates through them once each instead of getting the same message repeatedly.
  const firmDays  = parseInt(_cfg('collections_firm_days', '3'), 10) || 3;
  const finalDays = Math.min(parseInt(_cfg('collections_final_days', '7'), 10) || 7, Math.max(1, billingGraceDays()));
  const STAGES = [
    { min: finalDays, type: 'overdue_final',  tmpl: 'overdue_final' },
    { min: firmDays,  type: 'overdue_firm',   tmpl: 'overdue_firm' },
    { min: 1,         type: 'overdue_gentle', tmpl: 'overdue_gentle' },
  ];
  const overdue = accounts.filter(r => Number(r.days_over || 0) > 0);
  const remindedByType = {};
  for (const st of STAGES) remindedByType[st.type] = new Set(recent(st.type));
  for (const r of overdue) {
    const st = STAGES.find(s => r.days_over >= s.min);
    if (!st) continue;
    if (remindedByType[st.type].has(r.id)) { skipped++; continue; }
    remindedByType[st.type].add(r.id);
    const msg = renderTemplate(st.tmpl, {
      name: r.name, amount: peso(r.amount), due_date: r.due_date, days: r.days_over,
      grace_days: r.grace_days, grace_end: r.grace_end, days_left: r.days_left, company,
    });
    const out = await sendSMS({ number: r.contact, message: msg, client_id: r.id, type: st.type, category: 'billing_overdue' });
    out.ok ? sent++ : failed++;
  }

  return `${sent} sent, ${failed} failed, ${skipped} skipped (recently notified)`;
}

// ── Employee shift / attendance / idle SMS reminders ─────────────────────────
// Runs on a short interval; each employee gets at most one SMS per kind per day.
//   preshift : shortly before shift start — clock-in nudge + their open jobs
//   late     : shift started but still not clocked in
//   idle     : on duty but no location/app activity for a while during the shift
function _cfg(key, def) {
  try { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(key); return (r && r.value != null && r.value !== '') ? r.value : def; }
  catch (_) { return def; }
}
async function jobEmployeeReminders() {
  if (!provider()) return 'SMS not configured — skipped';
  if (String(_cfg('emp_reminder_enabled', '1')) === '0') return 'Employee reminders disabled';
  const company = companyName();
  const leadMin = parseInt(_cfg('emp_reminder_lead_min', '30'), 10) || 30;
  const lateMin = parseInt(_cfg('emp_reminder_late_min', '30'), 10) || 30;
  const idleMin = parseInt(_cfg('emp_reminder_idle_min', '60'), 10) || 60;

  const now = new Date();
  const dayNum = now.getDay();                       // 0=Sun … 6=Sat (matches work_days)
  const nowMin = now.getHours() * 60 + now.getMinutes();
  let today; try { today = db.prepare("SELECT date('now','localtime') AS d").get().d; } catch (_) { today = now.toISOString().slice(0, 10); }
  const toMin = t => { const m = t && String(t).match(/(\d{1,2}):(\d{2})/); return m ? (+m[1]) * 60 + (+m[2]) : null; };
  const already = (eid, kind) => db.prepare('SELECT 1 FROM employee_reminder_log WHERE employee_id=? AND date=? AND kind=?').get(eid, today, kind);
  const mark = (eid, kind) => { try { db.prepare("INSERT INTO employee_reminder_log (employee_id,date,kind) VALUES (?,?,?)").run(eid, today, kind); } catch (_) {} };

  let rows = [];
  try {
    rows = db.prepare(`SELECT e.id, e.name, e.contact, e.on_duty, e.last_location_at, e.is_technician,
        ws.time_in, ws.time_out, ws.work_days
      FROM employees e LEFT JOIN work_schedules ws ON e.schedule_id=ws.id
      WHERE COALESCE(e.status,'active')='active' AND e.contact IS NOT NULL AND e.contact != ''`).all();
  } catch (_) { return 'No employees/schedule table'; }

  let sent = 0, failed = 0;
  for (const e of rows) {
    const worksToday = e.work_days ? String(e.work_days).split(',').map(s => s.trim()).includes(String(dayNum)) : false;
    if (!worksToday) continue;                        // only on a scheduled working day
    const inM = toMin(e.time_in), outM = toMin(e.time_out);

    // Clocked in today? duty flag or an attendance time-in for today.
    let clockedIn = !!e.on_duty;
    if (!clockedIn) { try { const a = db.prepare('SELECT time_in FROM attendance WHERE employee_id=? AND date=?').get(e.id, today); clockedIn = !!(a && a.time_in); } catch (_) {} }

    // Technician's still-open jobs (for the pre-shift nudge).
    let openCount = 0, unaccepted = 0, sampleNos = [];
    if (e.is_technician) {
      try {
        const jobs = db.prepare(`SELECT ticket_no, stage FROM tickets
          WHERE (assigned_employee_id=? OR id IN (SELECT ticket_id FROM ticket_assignees WHERE employee_id=?))
            AND status NOT IN ('completed','cancelled')`).all(e.id, e.id);
        openCount = jobs.length;
        unaccepted = jobs.filter(j => !j.stage).length;
        sampleNos = jobs.slice(0, 3).map(j => j.ticket_no).filter(Boolean);
      } catch (_) {}
    }

    // 1) Pre-shift nudge (clock-in + open jobs) in the lead-up to shift start.
    if (inM != null && nowMin >= inM - leadMin && nowMin < inM && !clockedIn && !already(e.id, 'preshift')) {
      let msg = `Hi ${e.name}, your shift starts at ${e.time_in}. Please clock in.`;
      if (openCount) msg += ` You have ${openCount} open job(s)${sampleNos.length ? ': ' + sampleNos.join(', ') : ''}.${unaccepted ? ' ' + unaccepted + ' not yet accepted.' : ''}`;
      msg += ` - ${company}`;
      const out = await sendSMS({ number: e.contact, message: msg, type: 'emp_preshift' });
      out.ok ? (sent++, mark(e.id, 'preshift')) : failed++;
    }
    // 2) Attendance follow-up: shift started + grace, still not clocked in.
    else if (inM != null && nowMin >= inM + lateMin && (outM == null || nowMin <= outM) && !clockedIn && !already(e.id, 'late')) {
      const msg = `Reminder: you have not clocked in. Your shift started at ${e.time_in}. Please clock in now. - ${company}`;
      const out = await sendSMS({ number: e.contact, message: msg, type: 'emp_late' });
      out.ok ? (sent++, mark(e.id, 'late')) : failed++;
    }

    // 3) Idle: on duty, has open jobs, WAS sharing location then went quiet for idleMin.
    //    Requires openCount>0 (there's work to do) and a real-but-stale last ping — so a
    //    tech with no jobs, or one whose app was never opened, is not nagged.
    if (clockedIn && e.on_duty && openCount > 0 && inM != null && outM != null && nowMin >= inM && nowMin <= outM) {
      let staleMin = null;
      if (e.last_location_at) { const t = new Date(String(e.last_location_at).replace(' ', 'T')).getTime(); if (!isNaN(t)) staleMin = Math.round((Date.now() - t) / 60000); }
      if (staleMin != null && staleMin >= idleMin && !already(e.id, 'idle')) {
        const msg = `Hi ${e.name}, you have ${openCount} open job(s) but your location has been quiet for ${staleMin} min. Please keep the app open and GPS on while on duty. - ${company}`;
        const out = await sendSMS({ number: e.contact, message: msg, type: 'emp_idle' });
        out.ok ? (sent++, mark(e.id, 'idle')) : failed++;
      }
    }
  }
  return `${sent} sent, ${failed} failed`;
}

module.exports = { sendSMS, enqueueSMS, drainSmsQueue, queueStats, provider, activeGateway, smsCfg, gatewayApiBase, listWebhooks, registerWebhooks, ensureGatewayWebhooks, GW_WEBHOOK_EVENTS, renderTemplate, getTemplate, DEFAULT_TEMPLATES, billingReminderAccounts, jobSmsReminders, jobEmployeeReminders, queueNonPaymentPortalNotice, smsUrl, siteHost, sanitizeForSms, normalizeNumber, isValidPhMobile,
  NOTIFY_CATEGORIES, TRANSACTIONAL, isOptedOut, setPreference, getPreferences, budgetStatus,
  detectCarrier, carrierSim, carrierAllowed, sendPaymentConfirmation, paymentMethodLabel,
  requeueTransientFailures, isTransientSmsError };
