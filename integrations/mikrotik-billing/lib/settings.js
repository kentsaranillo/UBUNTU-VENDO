'use strict';
/**
 * Central settings / integrations store.
 * Persists engine API keys and config in the DB and mirrors them into
 * process.env so every existing engine (which reads process.env) picks them up
 * without code changes. DB values win over env on boot; saving updates env live.
 */
const db = require('../db/database');
const secretbox = require('./secretbox');

db.exec(`CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);`);

// Engine catalog — grouped, with which fields are secret
const CATALOG = [
  { id: 'xendit', name: 'Xendit / GCash', icon: 'bi-wallet2', desc: 'GCash and e-wallets (Philippines).',
    fields: [{ key: 'XENDIT_API_KEY', label: 'API key', secret: true }, { key: 'XENDIT_CALLBACK_TOKEN', label: 'Callback token', secret: true }],
    required: ['XENDIT_API_KEY', 'XENDIT_CALLBACK_TOKEN'] },
  { id: 'paymongo', name: 'PayMongo', icon: 'bi-qr-code', desc: 'GCash, GrabPay, Maya & cards (Philippines).',
    fields: [
      { key: 'PAYMONGO_SECRET_KEY', label: 'Secret key (sk_...)', secret: true },
      { key: 'PAYMONGO_WEBHOOK_SECRET', label: 'Webhook signing secret (whsk_...)', secret: true },
      { key: 'PAYMONGO_PAYMENT_METHODS', label: 'Payment methods (comma-separated)', secret: false,
        placeholder: 'card,gcash,grab_pay,paymaya,qrph' }],
    required: ['PAYMONGO_SECRET_KEY', 'PAYMONGO_WEBHOOK_SECRET'] },
  { id: 'payments', name: 'Payment Gateway Preference', icon: 'bi-sliders', desc: 'Which online gateway to use for pay links. "auto" prefers PayMongo, then Xendit.',
    fields: [{ key: 'PAYMENT_PROVIDER', label: 'Active gateway (auto / paymongo / xendit)', secret: false }],
    required: [] },
  { id: 'smsgateway', name: 'SMS Gateway (own phone)', icon: 'bi-phone', desc: 'Send/receive SMS through your own Android phone + SIM via the self-hosted sms-gate.app gateway (no cloud limit). Configure it in SMS -> Send -> SMS Gateway; delivery reports + incoming texts arrive via signed webhook.',
    fields: [{ key: 'SMS_GATEWAY_URL', label: 'Gateway messages URL (…/api/3rdparty/v1/messages)', secret: false }, { key: 'SMS_GATEWAY_USER', label: 'Gateway username (from the phone app)', secret: false }, { key: 'SMS_GATEWAY_PASS', label: 'Gateway password (from the phone app)', secret: true }, { key: 'SMS_GW_WEBHOOK_SECRET', label: 'Webhook signing key (matches phone app Signing Key)', secret: true }, { key: 'SMS_AUTOREPLY', label: 'Auto-reply on / off (default on)', secret: false }, { key: 'chat_sms', label: 'Team chat SMS nudge on / off (default on)', secret: false }],
    required: ['SMS_GATEWAY_URL', 'SMS_GATEWAY_USER', 'SMS_GW_WEBHOOK_SECRET'] },
  { id: 'bank', name: 'Bank Transfer', icon: 'bi-bank', desc: 'Manual bank transfer details shown to customers.',
    fields: [
      { key: 'BDO_ACCOUNT_NAME', label: 'BDO account name', secret: false }, { key: 'BDO_ACCOUNT_NUMBER', label: 'BDO account #', secret: false }, { key: 'BDO_BRANCH', label: 'BDO branch', secret: false },
      { key: 'BPI_ACCOUNT_NAME', label: 'BPI account name', secret: false }, { key: 'BPI_ACCOUNT_NUMBER', label: 'BPI account #', secret: false }, { key: 'BPI_BRANCH', label: 'BPI branch', secret: false }],
    required: [] },
  { id: 'company', name: 'Company / BIR', icon: 'bi-building', desc: 'Company identity used on invoices and BIR reports.',
    fields: [{ key: 'COMPANY_NAME', label: 'Company name', secret: false }, { key: 'COMPANY_TIN', label: 'TIN', secret: false }, { key: 'COMPANY_ADDRESS', label: 'Address', secret: false }, { key: 'APP_URL', label: 'Public app URL', secret: false }],
    required: [] },
  { id: 'attendance', name: 'Attendance / Clock-in', icon: 'bi-fingerprint', desc: 'Clock-in selfie (anti buddy-punch) and GPS geofence for the employee portal Start Duty. Leave office lat/lng blank to disable geofencing.',
    fields: [
      { key: 'clock_selfie', label: 'Require clock-in selfie on / off (default off)', secret: false },
      { key: 'office_lat', label: 'Office latitude (e.g. 6.1164)', secret: false },
      { key: 'office_lng', label: 'Office longitude (e.g. 125.1716)', secret: false },
      { key: 'geofence_radius_m', label: 'Geofence radius in meters (default 250)', secret: false }],
    required: [] },
];

const ALL_KEYS = CATALOG.flatMap(g => g.fields.map(f => f.key));
const SECRET_KEYS = new Set(CATALOG.flatMap(g => g.fields.filter(f => f.secret).map(f => f.key)));

function getRaw(key) {
  const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
  if (!row) return null;
  return SECRET_KEYS.has(key) ? secretbox.reveal(row.value) : row.value;
}
// Canonical read: DB value, else env, else ''
function get(key) {
  const v = getRaw(key);
  return (v != null && v !== '') ? v : (process.env[key] || '');
}
function set(key, value) {
  const plain = value == null ? '' : String(value);
  const stored = SECRET_KEYS.has(key) && plain ? secretbox.protect(plain) : plain;
  db.prepare(`INSERT INTO app_settings (key,value,updated_at) VALUES (?,?,datetime('now','localtime'))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(key, stored);
  process.env[key] = plain;   // live-apply only the decrypted value
}
// On boot: mirror stored settings into process.env (DB wins)
function loadIntoEnv() {
  try {
    const rows = db.prepare('SELECT key, value FROM app_settings').all();
    for (const r of rows) if (r.value != null && r.value !== '') process.env[r.key] = SECRET_KEYS.has(r.key) ? secretbox.reveal(r.value) : r.value;
  } catch (_) { /* table may not exist yet on first run */ }
}
function isConfigured(group) {
  if (!group.required.length) return group.fields.some(f => !!get(f.key));
  return group.required.every(k => !!get(k));
}
// Masked view for the admin UI (never leaks secret values)
function publicView() {
  return CATALOG.map(g => ({
    id: g.id, name: g.name, icon: g.icon, desc: g.desc, configured: isConfigured(g),
    fields: g.fields.map(f => {
      const val = get(f.key);
      return { key: f.key, label: f.label, secret: !!f.secret,
        value: f.secret ? '' : val, set: !!val, hint: f.secret && val ? '••••' + val.slice(-4) : '' };
    }),
  }));
}

// Encrypt legacy integration secrets in place before loadIntoEnv reads them.
try {
  const rows = db.prepare('SELECT key,value FROM app_settings WHERE value IS NOT NULL AND value != ?').all('');
  const update = db.prepare("UPDATE app_settings SET value=?,updated_at=datetime('now','localtime') WHERE key=?");
  db.transaction(() => {
    for (const row of rows) if (SECRET_KEYS.has(row.key) && !secretbox.isProtected(row.value)) update.run(secretbox.protect(row.value), row.key);
  })();
} catch (_) { /* first-run table creation or an empty store */ }

module.exports = { get, set, loadIntoEnv, publicView, CATALOG, ALL_KEYS, SECRET_KEYS };
