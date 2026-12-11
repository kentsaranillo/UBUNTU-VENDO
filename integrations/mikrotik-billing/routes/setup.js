'use strict';
// First-run setup wizard. Public until completed, then locked.
// Applies: admin credentials, company profile, optional MikroTik router,
// optional payment + SMS integration keys. Marks settings.setup_complete=1.
const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { hashPassword } = require('../lib/auth');
const settings = require('../lib/settings');
const { protect } = require('../lib/secretbox');

function flag(k) { try { return (db.prepare('SELECT value FROM settings WHERE key=?').get(k) || {}).value; } catch (_) { return null; } }
function setFlag(k, v) { db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run(k, String(v)); }
function count(sql) { try { return db.prepare(sql).get().n; } catch (_) { return 0; } }

// The wizard is a FRESH-INSTALL tool. A system is "already configured" (so the
// wizard must be hidden AND the public /complete endpoint locked — otherwise it
// could reset the admin password) when the flag is set OR any real data exists:
// a company name, any client, or any router. On error we assume configured (fail safe).
function looksConfigured() {
  try {
    if (String(flag('setup_complete') || '') === '1') return true;
    if (String(flag('cp_name') || '').trim() !== '') return true;
    if (count('SELECT COUNT(*) n FROM clients') > 0) return true;
    if (count('SELECT COUNT(*) n FROM mikrotik_routers') > 0) return true;
    return false;
  } catch (_) { return true; }
}

// GET /api/setup/status — is the first-run wizard still needed?
router.get('/status', (req, res) => {
  res.json({ needed: !looksConfigured() });
});

// POST /api/setup/complete — one-shot: apply everything, then lock the wizard.
router.post('/complete', (req, res) => {
  try {
    if (looksConfigured()) return res.status(403).json({ error: 'This system is already set up. Sign in and use System settings to make changes.' });
    const b = req.body || {};

    // 1) Admin account (required) — replaces the seeded admin/admin123.
    const a = b.admin || {};
    const username = String(a.username || '').trim();
    const password = String(a.password || '');
    if (!username || username.length < 3) return res.status(400).json({ error: 'Admin username must be at least 3 characters.' });
    if (password.length < 8) return res.status(400).json({ error: 'Admin password must be at least 8 characters.' });
    const primaryAdmin = db.prepare("SELECT id FROM users WHERE role='admin' ORDER BY id ASC LIMIT 1").get();
    if (primaryAdmin) {
      // guard against colliding with another existing username
      const clash = db.prepare('SELECT id FROM users WHERE username=? AND id<>?').get(username, primaryAdmin.id);
      if (clash) return res.status(400).json({ error: 'That username is already taken.' });
      db.prepare('UPDATE users SET username=?, password_hash=? WHERE id=?').run(username, hashPassword(password), primaryAdmin.id);
    } else {
      db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?,?, 'admin')").run(username, hashPassword(password));
    }

    // 2) Company profile (settings table, cp_* keys — used by branding, invoices, SMS).
    const c = b.company || {};
    const cp = {
      cp_name: c.name, cp_address: c.address, cp_contact: c.contact, cp_email: c.email,
    };
    const up = db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
    for (const [k, v] of Object.entries(cp)) if (v != null && String(v).trim() !== '') up.run(k, String(v).trim());
    if (c.name) settings.set('COMPANY_NAME', String(c.name).trim());   // BIR / invoices
    if (c.tin) settings.set('COMPANY_TIN', String(c.tin).trim());
    if (c.app_url) settings.set('APP_URL', String(c.app_url).trim().replace(/\/+$/, ''));

    // 3) Optional integration keys (only set the ones provided).
    const intg = b.integrations || {};
    const KEYS = ['PAYMENT_PROVIDER', 'PAYMONGO_SECRET_KEY', 'PAYMONGO_WEBHOOK_SECRET', 'XENDIT_API_KEY', 'XENDIT_CALLBACK_TOKEN',
      'SMS_GATEWAY_URL', 'SMS_GATEWAY_USER', 'SMS_GATEWAY_PASS', 'SMS_GW_WEBHOOK_SECRET'];
    for (const k of KEYS) if (intg[k] != null && String(intg[k]).trim() !== '') settings.set(k, String(intg[k]).trim());

    // 4) Optional MikroTik router (make it the single active router).
    const r = b.router || {};
    let routerAdded = false;
    if (r.host && String(r.host).trim()) {
      const info = db.prepare('INSERT INTO mikrotik_routers (name,host,port,username,password,notes,nonpay_profile,enabled) VALUES (?,?,?,?,?,?,?,1)')
        .run(String(r.name || 'Main Router').trim(), String(r.host).trim(), Number(r.port) || 8728,
             String(r.username || 'admin').trim(), protect(String(r.password || '')), '', String(r.nonpay_profile || 'non-payment').trim());
      db.prepare('UPDATE mikrotik_routers SET enabled=0 WHERE id<>?').run(info.lastInsertRowid);
      routerAdded = true;
    }

    // 5) Lock the wizard.
    setFlag('setup_complete', '1');
    setFlag('setup_completed_at', new Date().toISOString());
    res.json({ ok: true, router_added: routerAdded });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// NOTE: the one-time public /migrate-import endpoint was removed after the initial
// client migration was completed (2026-07). Client import is now staff-only via
// the authenticated /api/clients routes.

module.exports = router;
