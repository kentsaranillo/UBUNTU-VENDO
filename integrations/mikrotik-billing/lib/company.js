'use strict';
/* Company identity — one place to ask "who are we?".
 *
 * This existed in three shapes at once, which is why the BIR 2316 form printed with a blank
 * company block while the vendo payout SMS knew the name perfectly well:
 *
 *   settings.company_name        vendo receipts/payouts, monitoring alerts, payroll header
 *   settings.cp_name/cp_address  customer-portal branding (the only place the address lived)
 *   app_settings.COMPANY_*       BIR/admin panel, mirrored into process.env on boot
 *
 * Two different TABLES with two different naming conventions, and lib/settings only reads
 * app_settings — so `settings.get('cp_name')` returned '' even though the value was sitting
 * in the other table.
 *
 * Rather than rewrite every call site (and risk breaking the ones that work), this reads all
 * of them in a defined order and, on write, updates BOTH tables so every existing reader —
 * including anything going through process.env — sees the same answer.
 */
const db = require('../db/database');

function rawSetting(key) {
  try { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(key); return r && r.value ? r.value : ''; }
  catch (_) { return ''; }
}
function rawApp(key) {
  try { const r = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key); return r && r.value ? r.value : ''; }
  catch (_) { return ''; }
}
const first = (...vals) => vals.find(v => v != null && String(v).trim() !== '') || '';

function get() {
  return {
    name:    first(rawSetting('company_name'), rawApp('COMPANY_NAME'), rawSetting('cp_name'), process.env.COMPANY_NAME),
    tin:     first(rawSetting('company_tin'), rawApp('COMPANY_TIN'), process.env.COMPANY_TIN),
    address: first(rawSetting('company_address'), rawApp('COMPANY_ADDRESS'), rawSetting('cp_address'), process.env.COMPANY_ADDRESS),
    phone:   first(rawSetting('company_phone'), rawSetting('cp_phone')),
    email:   first(rawSetting('company_email'), rawSetting('cp_email')),
  };
}

// Convenience for the many callers that only want the name and have their own fallback.
function name(fallback) { return get().name || (fallback || ''); }

const SETTING_KEY = { name: 'company_name', tin: 'company_tin', address: 'company_address', phone: 'company_phone', email: 'company_email' };
const APP_KEY     = { name: 'COMPANY_NAME', tin: 'COMPANY_TIN', address: 'COMPANY_ADDRESS' };

/* Write a field to both tables (and process.env) so no reader is left on a stale value.
 * Only the fields actually supplied are touched — passing {tin} must not blank the name. */
function set(patch) {
  const applied = {};
  for (const [field, value] of Object.entries(patch || {})) {
    if (!SETTING_KEY[field] || value == null) continue;
    const v = String(value).trim();
    try {
      db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(SETTING_KEY[field], v);
    } catch (_) {}
    if (APP_KEY[field]) {
      try {
        db.prepare(`INSERT INTO app_settings (key,value,updated_at) VALUES (?,?,datetime('now','localtime'))
          ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(APP_KEY[field], v);
      } catch (_) {}
      process.env[APP_KEY[field]] = v;   // live-apply, same contract as lib/settings.set
    }
    applied[field] = v;
  }
  return applied;
}

module.exports = { get, set, name };
