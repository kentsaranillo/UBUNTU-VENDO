'use strict';
/**
 * Authentication — zero external dependencies.
 * - Users stored in SQLite with scrypt-hashed passwords
 * - Stateless sessions: HMAC-signed cookie token  "userId.expiry.signature"
 * - Secret persists to config/session-secret so sessions survive restarts
 */
const crypto = require('crypto');
const fs     = require('fs');
const path   = require('path');
const db     = require('../db/database');
const { setSessionCookie, clearSessionCookie } = require('./session-cookie');
const { clientIp } = require('./ratelimit');

const SECRET_FILE  = path.join(__dirname, '..', 'config', 'session-secret');
const SESSION_MS   = 7 * 24 * 60 * 60 * 1000; // 7 days
const COOKIE_NAME  = 'mb_session';

// ── Secret ────────────────────────────────────────────────────────────────────
function loadSecret() {
  try {
    const s = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (s.length >= 32) return s;
  } catch (_) {}
  const s = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true });
    fs.writeFileSync(SECRET_FILE, s, { mode: 0o600 });
  } catch (e) { console.warn('[Auth] Could not persist session secret:', e.message); }
  return s;
}
const SECRET = loadSecret();

// ── Password hashing (scrypt) ─────────────────────────────────────────────────
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const check = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return check.length === expected.length && crypto.timingSafeEqual(check, expected);
}

// ── Users table + default admin ───────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT DEFAULT 'admin',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS client_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER UNIQUE REFERENCES clients(id) ON DELETE CASCADE,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT,
    enabled INTEGER DEFAULT 1,
    last_login TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id),
    action TEXT NOT NULL,
    table_name TEXT,
    record_id INTEGER,
    changes TEXT,
    ip_address TEXT,
    timestamp TEXT DEFAULT (datetime('now','localtime'))
  );
`);
try { db.exec('ALTER TABLE users ADD COLUMN session_version INTEGER DEFAULT 1'); } catch (_) {}
(function seedAdmin() {
  const count = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
  if (count === 0) {
    db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?,?,?)')
      .run('admin', hashPassword('admin123'), 'admin');
    console.warn('[Auth] Created default user  admin / admin123  — CHANGE THIS PASSWORD after first login (Settings → Change Password).');
  }
})();

// ── Token ─────────────────────────────────────────────────────────────────────
function sign(payload) {
  return crypto.createHmac('sha256', SECRET).update(payload).digest('hex');
}
function createToken(userId, version = 1) {
  const payload = userId + '.' + (Date.now() + SESSION_MS) + '.' + Number(version || 1);
  return payload + '.' + sign(payload);
}
function verifyToken(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [userId, expiry, version, sig] = parts;
  const payload = userId + '.' + expiry + '.' + version;
  const expected = sign(payload);
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (Date.now() > Number(expiry)) return null;
  return { userId: Number(userId), version: Number(version) };
}

// ── Cookie helpers ────────────────────────────────────────────────────────────
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const pair of raw.split(';')) {
    const idx = pair.indexOf('=');
    if (idx > -1) out[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
  }
  return out;
}

// ── Middleware ────────────────────────────────────────────────────────────────
const PUBLIC_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/fiber-login',
  '/api/auth/logout',
  '/api/health',
  '/api/gateway/webhook/xendit',   // verified by x-callback-token instead
  '/api/paymongo/webhook/paymongo',// verified by Paymongo-Signature HMAC instead
  '/api/deploy/webhook/github',    // verified by X-Hub-Signature-256 HMAC instead
  '/api/sms/webhook',              // legacy httpSMS stub (decommissioned)
  '/api/sms/gw-webhook',           // sms-gate.app gateway — verified by HMAC X-Signature
]);

function requireAuth(req, res, next) {
  const full = (req.baseUrl || '') + req.path;
  if (PUBLIC_PATHS.has(full)) return next();
  // Customer-portal routes enforce their own customer-session auth, EXCEPT the
  // staff-facing admin routes (/init and /accounts*), which need a staff session
  // so req.user is populated for the staff admin check inside the route.
  if (full.startsWith('/api/customer/') && full !== '/api/customer/init' && !full.startsWith('/api/customer/accounts')) return next();
  // Non-payment redirect portal — public endpoints (overdue clients reach it from
  // the walled garden with no login). Admin endpoints (/api/portal/admin/*) fall
  // through to staff auth below.
  if (full.startsWith('/api/portal/public/')) return next();
  // Partner portal routes enforce their own partner-session auth, EXCEPT the
  // staff-facing admin routes (/init and /accounts*), which need a staff session.
  if (full.startsWith('/api/partner-portal/') && full !== '/api/partner-portal/init' && !full.startsWith('/api/partner-portal/accounts')) return next();
  // Employee portal: self-service routes use their own employee-session; the
  // staff-facing /accounts routes fall through to staff auth (req.user is set).
  if (full.startsWith('/api/employee-portal/') && !full.startsWith('/api/employee-portal/accounts')) return next();
  // Vendo reseller portal: self-service uses its own reseller-session; the staff-facing
  // /accounts routes fall through to staff auth so req.user is populated.
  // Collection-agent portal: self-service uses its own agent-session; the staff-facing /accounts
  // routes fall through to staff auth so req.user is populated.
  if (full.startsWith('/api/collection-portal/') && !full.startsWith('/api/collection-portal/accounts')) return next();
  const session = verifyToken(parseCookies(req)[COOKIE_NAME]);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });
  const user = db.prepare('SELECT id, username, role, COALESCE(session_version,1) session_version FROM users WHERE id=?').get(session.userId);
  if (!user || Number(user.session_version) !== session.version) return res.status(401).json({ error: 'Unauthorized' });
  delete user.session_version;
  req.user = user;
  next();
}

// ── Role guard ────────────────────────────────────────────────────────────────
// Roles: admin (everything), accounting (billing + analytics), support (read-mostly)
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    if (!roles.includes(req.user.role)) return res.status(403).json({ error: 'Forbidden: requires role ' + roles.join(' or ') });
    next();
  };
}

// ── Audit log ─────────────────────────────────────────────────────────────────
// Uses the shared audit_log schema (action, table_name, changes, ip_address)
// also read by routes/admin-panel.js and routes/ph-compliance.js.
db.exec(`
  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id),
    action TEXT NOT NULL,
    table_name TEXT,
    record_id INTEGER,
    changes TEXT,
    ip_address TEXT,
    timestamp TEXT DEFAULT (datetime('now','localtime'))
  );
`);

const REDACT_KEYS = /password|passphrase|secret|token|apikey|api_key|authorization|cookie|signature|credential|portal_pin|pppoe_password|pin$/i;
function redact(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = Array.isArray(obj) ? [] : {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = REDACT_KEYS.test(k) ? '***' : (typeof v === 'object' && v !== null ? redact(v) : v);
  }
  return out;
}

// Log every mutating API call (POST/PUT/DELETE/PATCH). Mounted after requireAuth.
function auditLog(req, res, next) {
  if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) return next();
  try {
    let changes = '';
    try { changes = JSON.stringify(redact(req.body)).slice(0, 2000); } catch (_) {}
    const fullPath = (req.baseUrl || '') + req.path;
    // table_name ≈ first path segment after /api ; record_id ≈ trailing numeric id
    const seg = (fullPath.match(/^\/api\/([^/]+)/) || [])[1] || null;
    const rid = (fullPath.match(/\/(\d+)(?:\/[a-z-]+)?$/) || [])[1] || null;
    db.prepare('INSERT INTO audit_log (user_id, action, table_name, record_id, changes, ip_address) VALUES (?,?,?,?,?,?)')
      .run(
        req.user ? req.user.id : null,
        (req.method + ' ' + fullPath).slice(0, 300),
        seg,
        rid,
        changes,
        clientIp(req)
      );
  } catch (e) { console.warn('[Audit]', e.message); }
  next();
}

// ── Routes ────────────────────────────────────────────────────────────────────
const express = require('express');
const router  = express.Router();

// Simple in-memory rate limit on login: 10 attempts / 15 min per IP
const attempts = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const rec = attempts.get(ip) || [];
  const recent = rec.filter(t => now - t < 15 * 60 * 1000);
  attempts.set(ip, recent);
  return recent.length >= 10;
}

router.post('/login', (req, res) => {
  const ip = clientIp(req);
  if (rateLimited(ip)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const { username, password } = req.body || {};
  const user = username ? db.prepare('SELECT * FROM users WHERE username=?').get(String(username)) : null;
  if (!user || !verifyPassword(password, user.password_hash)) {
    (attempts.get(ip) || attempts.set(ip, []).get(ip)).push(Date.now());
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  const token = createToken(user.id, user.session_version);
  setSessionCookie(req, res, COOKIE_NAME, token, SESSION_MS / 1000);
  res.json({ ok: true, user: { id: user.id, username: user.username, role: user.role } });
});

// Dedicated Fiber Plant entry point. It deliberately reuses the staff account,
// password hash, signed session, session-version revocation, and shared rate
// limiter. The extra authorization check prevents this focused login from being
// used by an otherwise valid account that has no Fiber Plant assignment.
router.post('/fiber-login', (req, res) => {
  const ip = clientIp(req);
  if (rateLimited(ip)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const { username, password } = req.body || {};
  const user = username ? db.prepare('SELECT * FROM users WHERE username=?').get(String(username)) : null;
  if (!user || !verifyPassword(password, user.password_hash)) {
    (attempts.get(ip) || attempts.set(ip, []).get(ip)).push(Date.now());
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  const access = require('./access');
  if (!access.canAccessModule(user, 'fiber', 'read')) {
    (attempts.get(ip) || attempts.set(ip, []).get(ip)).push(Date.now());
    return res.status(403).json({ error: 'This account is not assigned to Fiber Plant.' });
  }
  const token = createToken(user.id, user.session_version);
  setSessionCookie(req, res, COOKIE_NAME, token, SESSION_MS / 1000);
  const level = (access.userModules(user).perms || {}).fiber || 'write';
  res.json({ ok: true, access: level, redirect: '/admin?page=fiber&fiber_portal=1' });
});

router.post('/logout', (req, res) => {
  const session = verifyToken(parseCookies(req)[COOKIE_NAME]);
  if (session) {
    try { db.prepare('UPDATE users SET session_version=COALESCE(session_version,1)+1 WHERE id=?').run(session.userId); } catch (_) {}
  }
  clearSessionCookie(req, res, COOKIE_NAME);
  res.json({ ok: true });
});

router.get('/me', requireAuth, (req, res) => res.json({ user: req.user }));

router.post('/change-password', requireAuth, (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (!new_password || String(new_password).length < 6)
    return res.status(400).json({ error: 'New password must be at least 6 characters' });
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  if (!verifyPassword(current_password, user.password_hash))
    return res.status(401).json({ error: 'Current password is incorrect' });
  db.prepare('UPDATE users SET password_hash=?, session_version=COALESCE(session_version,1)+1 WHERE id=?').run(hashPassword(new_password), user.id);
  clearSessionCookie(req, res, COOKIE_NAME);
  res.json({ ok: true, message: 'Password changed. Please sign in again.' });
});

module.exports = { router, requireAuth, requireRole, auditLog, hashPassword, verifyPassword, sessionSecret: SECRET };
