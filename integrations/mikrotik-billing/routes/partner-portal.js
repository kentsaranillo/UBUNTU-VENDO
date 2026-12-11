'use strict';
/**
 * Partner / Investor portal — read-only self-service.
 * Investors log in at /partner to see their own earnings, payouts, capital
 * movements, and monthly statement. Tokens are signed with the same persisted
 * secret as staff sessions, namespaced 'pt' so they can never pass as staff or
 * customer tokens.
 */
const express = require('express');
const crypto  = require('crypto');
const router  = express.Router();
const db      = require('../db/database');
const { sessionSecret } = require('../lib/auth');
const { rateLimit } = require('../lib/ratelimit');
const { setSessionCookie, clearSessionCookie } = require('../lib/session-cookie');
const loginLimiter = rateLimit({ max: 15, windowMs: 15 * 60 * 1000, key: 'ptlogin', message: 'Too many login attempts. Please wait a few minutes.' });

const f2 = v => parseFloat((+v || 0).toFixed(2));
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

db.exec(`
  CREATE TABLE IF NOT EXISTS partner_portal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    partner_id INTEGER UNIQUE NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT,
    enabled INTEGER DEFAULT 1,
    last_login TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
`);
try { db.exec('ALTER TABLE partners ADD COLUMN portal_session_version INTEGER DEFAULT 1'); } catch (_) {}
try { db.exec('ALTER TABLE partners ADD COLUMN portal_access INTEGER DEFAULT 1'); } catch (_) {}

// Assign random 6-digit portal IDs to investors/partners (default login credential).
try { require('../lib/portalid').backfill('partners'); } catch (_) {}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pw), salt, 64).toString('hex');
}
function verifyPassword(pw, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const check = crypto.scryptSync(String(pw), salt, 64);
  const exp = Buffer.from(hash, 'hex');
  return check.length === exp.length && crypto.timingSafeEqual(check, exp);
}
function createToken(partnerId, version = 1) {
  const payload = 'pt' + partnerId + '.' + (Date.now() + SESSION_MS) + '.' + Number(version || 1);
  return payload + '.' + crypto.createHmac('sha256', sessionSecret).update(payload).digest('hex');
}
function verifyToken(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [pid, expiry, version, sig] = parts;
  if (!pid.startsWith('pt')) return null;
  const expected = crypto.createHmac('sha256', sessionSecret).update(pid + '.' + expiry + '.' + version).digest('hex');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (Date.now() > Number(expiry)) return null;
  return { id: Number(pid.slice(2)), version: Number(version) };
}
function cookies(req) {
  const out = {}; const raw = req.headers.cookie;
  if (raw) for (const p of raw.split(';')) { const i = p.indexOf('='); if (i > -1) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }
  return out;
}
function requirePartner(req, res, next) {
  const session = verifyToken(cookies(req).partner_session);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });
  const pt = db.prepare('SELECT * FROM partners WHERE id=?').get(session.id);
  if (!pt || pt.portal_access === 0 || (pt.status != null && pt.status !== 'active') || Number(pt.portal_session_version || 1) !== session.version)
    return res.status(401).json({ error: 'Unauthorized' });
  const account = db.prepare('SELECT enabled FROM partner_portal WHERE partner_id=?').get(session.id);
  if (account && !account.enabled) return res.status(401).json({ error: 'Unauthorized' });
  req.partner = pt; req.partnerId = session.id;
  next();
}

function balanceOf(partnerId) {
  const earned = db.prepare('SELECT COALESCE(SUM(amount),0) t FROM partner_distributions WHERE partner_id=?').get(partnerId).t;
  const paid   = db.prepare('SELECT COALESCE(SUM(amount),0) t FROM partner_payouts WHERE partner_id=?').get(partnerId).t;
  return { earned: f2(earned), paid: f2(paid), balance: f2(earned - paid) };
}

// ── Login / logout ────────────────────────────────────────────────────────────
function issuePartner(req, res, partnerId, version, name) {
  const token = createToken(partnerId, version);
  setSessionCookie(req, res, 'partner_session', token, SESSION_MS / 1000);
  res.json({ ok: true, name });
}

router.post('/login', loginLimiter, (req, res) => {
  const { email, username, password } = req.body || {};
  const ident = String(username || email || '').trim();  // accepts Investor ID or email
  const pass  = String(password || '').trim();
  if (!ident || !pass) return res.status(400).json({ error: 'Investor ID (or email) and password required' });

  // 1) Explicit portal account (email + password set by admin) takes precedence.
  const row = db.prepare(`
    SELECT pp.*, p.name, p.portal_access, p.portal_session_version FROM partner_portal pp JOIN partners p ON p.id=pp.partner_id
    WHERE pp.email=? AND pp.enabled=1`).get(ident);
  if (row && row.portal_access !== 0 && verifyPassword(password, row.password_hash)) {
    db.prepare("UPDATE partner_portal SET last_login=datetime('now','localtime') WHERE id=?").run(row.id);
    return issuePartner(req, res, row.partner_id, row.portal_session_version, row.name);
  }

  // 2) Default credentials: username = password = the random 6-digit Portal ID.
  //    Available to any active investor (set their status to inactive to revoke).
  if (ident === pass && /^\d{6}$/.test(ident)) {
    const pt = db.prepare('SELECT id, name, status, portal_access, portal_session_version FROM partners WHERE portal_id=?').get(ident);
    const account = pt && db.prepare('SELECT enabled FROM partner_portal WHERE partner_id=?').get(pt.id);
    if (pt && pt.portal_access !== 0 && (pt.status == null || pt.status === 'active') && (!account || account.enabled)) return issuePartner(req, res, pt.id, pt.portal_session_version, pt.name);
  }

  return res.status(401).json({ error: 'Invalid investor ID or password' });
});

router.post('/logout', (req, res) => {
  const session = verifyToken(cookies(req).partner_session);
  if (session) try { db.prepare('UPDATE partners SET portal_session_version=COALESCE(portal_session_version,1)+1 WHERE id=?').run(session.id); } catch (_) {}
  clearSessionCookie(req, res, 'partner_session');
  res.json({ ok: true });
});

// ── Self-service summary ──────────────────────────────────────────────────────
router.get('/summary', requirePartner, (req, res) => {
  try {
    const pt = req.partner;
    const bal = balanceOf(pt.id);
    const distributions = db.prepare('SELECT month, share_pct, net_profit, amount FROM partner_distributions WHERE partner_id=? ORDER BY month DESC').all(pt.id);
    const payouts = db.prepare('SELECT amount, method, reference, date FROM partner_payouts WHERE partner_id=? ORDER BY date DESC, id DESC').all(pt.id);
    const capital = db.prepare('SELECT type, amount, date, notes FROM partner_capital WHERE partner_id=? ORDER BY date, id').all(pt.id);
    const roi = pt.capital > 0 ? f2(bal.earned / pt.capital * 100) : null;
    res.json({
      partner: { name: pt.name, portal_id: pt.portal_id || null, share_pct: pt.share_pct, capital: pt.capital, joined_date: pt.joined_date, status: pt.status },
      ...bal, roi_pct: roi, distributions, payouts, capital,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/change-password', requirePartner, (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (!new_password || String(new_password).length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });
  const row = db.prepare('SELECT * FROM partner_portal WHERE partner_id=?').get(req.partnerId);
  if (!row) return res.status(400).json({ error: 'Ask an administrator to create a password account first.' });
  if (!verifyPassword(current_password, row.password_hash)) return res.status(401).json({ error: 'Current password is incorrect' });
  db.prepare('UPDATE partner_portal SET password_hash=? WHERE partner_id=?').run(hashPassword(new_password), req.partnerId);
  db.prepare('UPDATE partners SET portal_session_version=COALESCE(portal_session_version,1)+1 WHERE id=?').run(req.partnerId);
  clearSessionCookie(req, res, 'partner_session');
  res.json({ ok: true, message: 'Password changed. Please sign in again.' });
});

// ── Admin: enable portal for a partner (staff session) ────────────────────────
router.post('/init', (req, res) => {
  if (!require('../lib/access').canAccessModule(req.user, 'partners', 'write'))
    return res.status(403).json({ error: 'Requires write access to Partners' });
  const { partner_id, email, password } = req.body || {};
  if (!partner_id || !email || !password) return res.status(400).json({ error: 'partner_id, email, password required' });
  if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  const pt = db.prepare('SELECT id FROM partners WHERE id=?').get(partner_id);
  if (!pt) return res.status(404).json({ error: 'Partner not found' });
  try {
    db.prepare(`
      INSERT INTO partner_portal (partner_id, email, password_hash, enabled) VALUES (?,?,?,1)
      ON CONFLICT(partner_id) DO UPDATE SET email=excluded.email, password_hash=excluded.password_hash, enabled=1`)
      .run(partner_id, email, hashPassword(password));
    db.prepare('UPDATE partners SET portal_session_version=COALESCE(portal_session_version,1)+1 WHERE id=?').run(partner_id);
    db.prepare('UPDATE partners SET portal_access=1 WHERE id=?').run(partner_id);
    res.json({ ok: true, message: 'Partner portal enabled' });
  } catch (e) {
    if (/UNIQUE/.test(e.message)) return res.status(400).json({ error: 'That email is already used by another partner' });
    res.status(400).json({ error: e.message });
  }
});

// ── Admin: manage partner portal accounts ─────────────────────────────────────
const ptStaff = (req, res, next) => {
  try { if (require('../lib/access').canAccessModule(req.user, 'partners', 'write')) return next(); } catch (_) {}
  return res.status(403).json({ error: 'Requires write access to Partners' });
};
router.get('/accounts', ptStaff, (req, res) => {
  try {
    res.json(db.prepare(`SELECT pp.partner_id AS id, pp.partner_id, pp.email, pp.enabled, p.name AS partner_name
      FROM partner_portal pp LEFT JOIN partners p ON pp.partner_id=p.id ORDER BY p.name`).all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/accounts/:pid/reset', ptStaff, (req, res) => {
  try {
    const { password } = req.body || {};
    if (!password || String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
    const r = db.prepare('UPDATE partner_portal SET password_hash=? WHERE partner_id=?').run(hashPassword(password), req.params.pid);
    if (!r.changes) return res.status(404).json({ error: 'Account not found' });
    db.prepare('UPDATE partners SET portal_session_version=COALESCE(portal_session_version,1)+1 WHERE id=?').run(req.params.pid);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/accounts/:pid/toggle', ptStaff, (req, res) => {
  try { const a = db.prepare('SELECT enabled FROM partner_portal WHERE partner_id=?').get(req.params.pid);
    if (!a) return res.status(404).json({ error: 'Account not found' });
    db.prepare('UPDATE partner_portal SET enabled=? WHERE partner_id=?').run(a.enabled ? 0 : 1, req.params.pid);
    db.prepare('UPDATE partners SET portal_access=? WHERE id=?').run(a.enabled ? 0 : 1, req.params.pid);
    db.prepare('UPDATE partners SET portal_session_version=COALESCE(portal_session_version,1)+1 WHERE id=?').run(req.params.pid);
    res.json({ ok: true, enabled: a.enabled ? 0 : 1 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/accounts/:pid', ptStaff, (req, res) => {
  try { db.prepare('DELETE FROM partner_portal WHERE partner_id=?').run(req.params.pid);
    db.prepare('UPDATE partners SET portal_access=0, portal_session_version=COALESCE(portal_session_version,1)+1 WHERE id=?').run(req.params.pid); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports.requirePartner = requirePartner;
