'use strict';
/**
 * Employee self-service portal (served at /employee).
 * Employees log in with a username + password (set by admin) and can view their
 * own attendance / DTR, payslips, government contributions (SSS / PhilHealth /
 * Pag-IBIG), and submit leave requests. Runs its own HMAC-cookie session — these
 * are NOT staff (mb_session) users. Mirrors routes/customer-portal.js.
 */
const express = require('express');
const crypto  = require('crypto');
const db      = require('../db/database');
const { localMonthStr, localDateTimeStr, localDateStr } = require('../lib/dates');
const chat = require('../lib/chat');
const router  = express.Router();
const { rateLimit } = require('../lib/ratelimit');
const { setSessionCookie, clearSessionCookie } = require('../lib/session-cookie');
const imageStore = require('../lib/imagestore');
const logger = require('../lib/logger');
const leavePolicy = require('../lib/leave-policy');
const gpsTracking = require('../lib/gps-tracking');
const clientActivation = require('../lib/client-activation');
const loginLimiter = rateLimit({ max: 15, windowMs: 15 * 60 * 1000, key: 'emplogin', message: 'Too many login attempts. Please wait a few minutes.' });
// Increment with every mandatory Employee App release. Protected employee routes
// reject older installed shells so stale PWAs cannot keep working around safety updates.
const EMPLOYEE_APP_VERSION = gpsTracking.APP_VERSION;

function employeeAppCurrent(req, res) {
  const supplied = String(req.get('x-employee-app-version') || '').trim();
  if (supplied === EMPLOYEE_APP_VERSION) return true;
  res.status(426).json({
    error: 'Employee App update required. Connect to the internet and reopen the Employee Portal.',
    code: 'EMPLOYEE_APP_UPDATE_REQUIRED',
    required_version: EMPLOYEE_APP_VERSION,
  });
  return false;
}

// Clock-in selfie + geofence columns (idempotent).
for (const stmt of [
  "ALTER TABLE employees ADD COLUMN photo TEXT",
  // Self-service profile fields (contact also lives in payroll.js migrations —
  // duplicated here so this file works no matter which router loads first).
  "ALTER TABLE employees ADD COLUMN contact TEXT",
  "ALTER TABLE employees ADD COLUMN email TEXT",
  "ALTER TABLE employees ADD COLUMN address TEXT",
  "ALTER TABLE employees ADD COLUMN birth_date TEXT",
  "ALTER TABLE employees ADD COLUMN emergency_contact_name TEXT",
  "ALTER TABLE employees ADD COLUMN emergency_contact_no TEXT",
  "ALTER TABLE attendance ADD COLUMN clock_in_selfie TEXT",
  "ALTER TABLE attendance ADD COLUMN clock_in_lat REAL",
  "ALTER TABLE attendance ADD COLUMN clock_in_lng REAL",
  "ALTER TABLE attendance ADD COLUMN geofence_dist_m REAL",
  "ALTER TABLE attendance ADD COLUMN geofence_ok INTEGER",
]) { try { db.prepare(stmt).run(); } catch (_) {} }
function _geofenceCfg() {
  const S = require('../lib/settings');
  const g = k => { try { return S.get(k); } catch (_) { return null; } };
  return {
    lat: parseFloat(g('office_lat')), lng: parseFloat(g('office_lng')),
    radius: Math.max(20, parseInt(g('geofence_radius_m') || '250', 10) || 250),
    selfieOn: String(g('clock_selfie') || 'off').toLowerCase() === 'on',
    enforce: String(g('geofence_enforce') || 'off').toLowerCase() === 'on',
  };
}
function _distM(la1, lo1, la2, lo2) {
  if ([la1, lo1, la2, lo2].some(v => v == null || isNaN(v))) return null;
  const R = 6371000, d = x => x * Math.PI / 180;
  const dLa = d(la2 - la1), dLo = d(lo2 - lo1);
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(d(la1)) * Math.cos(d(la2)) * Math.sin(dLo / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

// ── Password hashing (scrypt) ────────────────────────────────────────────────
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const check = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return check.length === expected.length && crypto.timingSafeEqual(check, expected);
}

// ── Session tokens (namespace 'e', shared session secret) ────────────────────
const { sessionSecret } = require('../lib/auth');
function createToken(empId, version = 1) {
  const payload = 'e' + empId + '.' + (Date.now() + 7 * 24 * 60 * 60 * 1000) + '.' + Number(version || 1);
  const sig = crypto.createHmac('sha256', sessionSecret).update(payload).digest('hex');
  return payload + '.' + sig;
}
function verifyToken(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [eid, expiry, version, sig] = parts;
  if (!eid.startsWith('e')) return null;
  const payload = eid + '.' + expiry + '.' + version;
  const expected = crypto.createHmac('sha256', sessionSecret).update(payload).digest('hex');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (Date.now() > Number(expiry)) return null;
  return { id: Number(eid.slice(1)), version: Number(version) };
}
function parseCookies(req) {
  const out = {}; const raw = req.headers.cookie;
  if (raw) for (const pair of raw.split(';')) { const i = pair.indexOf('='); if (i > -1) out[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim()); }
  return out;
}
function employeeUnauthorized(req, res) {
  // Old installed apps may still carry the pre-session-version (3-part) token. Clear any
  // rejected cookie so the browser cannot keep replaying it on every background/GPS poll.
  if (parseCookies(req).employee_session) clearSessionCookie(req, res, 'employee_session');
  return res.status(401).json({ error: 'Employee session expired', code: 'EMPLOYEE_SESSION_EXPIRED' });
}
function requireEmployee(req, res, next) {
  const session = verifyToken(parseCookies(req).employee_session);
  if (!session) return employeeUnauthorized(req, res);
  const emp = db.prepare("SELECT * FROM employees WHERE id=? AND (status IS NULL OR status='active')").get(session.id);
  if (!emp || emp.portal_access === 0 || Number(emp.portal_session_version || 1) !== session.version) return employeeUnauthorized(req, res);
  // A configured account that staff explicitly disabled must not remain reachable
  // through the default six-digit fallback.
  if (emp.portal_username && !emp.portal_enabled) return employeeUnauthorized(req, res);
  if (!employeeAppCurrent(req, res)) return;
  req.emp = emp; next();
}

// ── Schema (portal creds on employees + leave_requests) ──────────────────────
(function migrate() {
  const cols = db.prepare("PRAGMA table_info(employees)").all().map(c => c.name);
  if (!cols.includes('portal_username'))      db.prepare("ALTER TABLE employees ADD COLUMN portal_username TEXT").run();
  if (!cols.includes('portal_password_hash')) db.prepare("ALTER TABLE employees ADD COLUMN portal_password_hash TEXT").run();
  if (!cols.includes('portal_enabled'))       db.prepare("ALTER TABLE employees ADD COLUMN portal_enabled INTEGER DEFAULT 0").run();
  if (!cols.includes('portal_access'))        db.prepare("ALTER TABLE employees ADD COLUMN portal_access INTEGER DEFAULT 1").run();
  if (!cols.includes('portal_session_version')) db.prepare("ALTER TABLE employees ADD COLUMN portal_session_version INTEGER DEFAULT 1").run();
  // Duty remains an attendance/dispatch state. Authenticated portal GPS is tracked
  // continuously while the portal is open, including between jobs and off duty.
  if (!cols.includes('on_duty'))         db.prepare("ALTER TABLE employees ADD COLUMN on_duty INTEGER DEFAULT 0").run();
  if (!cols.includes('duty_started_at')) db.prepare("ALTER TABLE employees ADD COLUMN duty_started_at TEXT").run();
  try { require('../lib/portalid').backfill('employees'); } catch (_) {}  // assign random 6-digit portal IDs
  db.prepare(`CREATE TABLE IF NOT EXISTS leave_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    leave_type TEXT,
    start_date TEXT,
    end_date TEXT,
    days REAL,
    reason TEXT,
    status TEXT DEFAULT 'pending',
    reviewed_by TEXT,
    reviewed_at TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`).run();
  // Overtime / holiday-work applications — employee applies, admin approves.
  db.prepare(`CREATE TABLE IF NOT EXISTS ot_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    date TEXT,
    hours REAL,
    ot_type TEXT DEFAULT 'overtime',   -- 'overtime' | 'holiday'
    reason TEXT,
    status TEXT DEFAULT 'pending',
    reviewed_by TEXT,
    reviewed_at TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`).run();
})();

const f2 = v => Math.round((+v || 0) * 100) / 100;

/* Filing-window rules from the Employee Policy screen (attendance_policy via lib/settings,
 * same store payroll writes — NOT the `settings` table; see the note on _attGrace below).
 * All default to 0 = rule off. */
function _filingPolicy() {
  const out = { ot_filing_days: 0, vl_notice_days: 0, sl_retro_days: 0 };
  try {
    const raw = require('../lib/settings').get('attendance_policy');
    if (raw) { const p = JSON.parse(raw); for (const k of Object.keys(out)) if (isFinite(+p[k])) out[k] = Math.max(0, +p[k]); }
  } catch (_) {}
  return out;
}
// Whole days from today to `dateStr` (negative = in the past).
const _daysFromToday = dateStr => Math.round((new Date(dateStr + 'T00:00:00') - new Date(localDateStr() + 'T00:00:00')) / 86400000);

// ── Auth ─────────────────────────────────────────────────────────────────────
function issueEmployee(req, res, emp) {
  const token = createToken(emp.id, emp.portal_session_version);
  setSessionCookie(req, res, 'employee_session', token, 7 * 24 * 60 * 60);
  res.json({ ok: true, name: emp.name });
}
const _empActive = e => e && (e.status == null || e.status === 'active');

router.get('/app-version', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.json({ version: EMPLOYEE_APP_VERSION, required: true });
});

router.post('/login', loginLimiter, (req, res) => {
  if (!employeeAppCurrent(req, res)) return;
  const { username, password } = req.body || {};
  const uname = String(username || '').trim();
  const pass  = String(password || '').trim();
  if (!uname || !pass) return res.status(400).json({ error: 'Username and password required' });

  // 1) Explicit admin-set credentials (custom username + password) take precedence.
  const emp = db.prepare('SELECT * FROM employees WHERE portal_username=? AND portal_enabled=1').get(uname);
  if (emp && emp.portal_access !== 0 && verifyPassword(password, emp.portal_password_hash)) return issueEmployee(req, res, emp);

  // 2) Default credentials: username = password = the random 6-digit Portal ID.
  //    Available to any active employee (deactivate the employee to revoke).
  if (uname === pass && /^\d{6}$/.test(uname)) {
    const byId = db.prepare('SELECT * FROM employees WHERE portal_id=?').get(uname);
    if (_empActive(byId) && byId.portal_access !== 0 && (!byId.portal_username || byId.portal_enabled)) return issueEmployee(req, res, byId);
  }

  return res.status(401).json({ error: 'Invalid username or password' });
});
router.post('/logout', (req, res) => {
  const session = verifyToken(parseCookies(req).employee_session);
  if (session) try { db.prepare('UPDATE employees SET portal_session_version=COALESCE(portal_session_version,1)+1 WHERE id=?').run(session.id); } catch (_) {}
  clearSessionCookie(req, res, 'employee_session');
  res.json({ ok: true });
});

/**
 * An employee's own notification preferences. Scoped to themselves by requireEmployee —
 * the subject id is never taken from the request, so nobody can mute a colleague.
 *
 * Only the categories that are actually sent to staff are exposed. sla_alert is
 * deliberately included: a technician may want the breach warning off their personal
 * phone, and forcing it on them would just teach them to ignore it.
 */
const EMP_CATEGORIES = ['payslip', 'employee_reminder', 'ticket_assigned', 'sla_alert'];

router.get('/notifications', requireEmployee, (req, res) => {
  try {
    const sms = require('../lib/sms');
    const all = sms.getPreferences('employee', req.emp.id);
    const mine = {};
    for (const c of EMP_CATEGORIES) if (all[c]) mine[c] = all[c];
    res.json({ preferences: mine, contact: req.emp.contact || null,
      note: req.emp.contact ? null : 'No mobile number on file — nothing can be sent to you. Ask the office to add it.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/notifications', requireEmployee, (req, res) => {
  try {
    const sms = require('../lib/sms');
    const b = req.body || {};
    const changed = [];
    for (const [cat, on] of Object.entries(b)) {
      if (!EMP_CATEGORIES.includes(cat)) continue;      // an employee cannot touch billing categories
      sms.setPreference('employee', req.emp.id, cat, !!on);
      changed.push(cat);
    }
    if (!changed.length) return res.status(400).json({ error: 'Nothing to change.' });
    const all = sms.getPreferences('employee', req.emp.id);
    const mine = {};
    for (const c of EMP_CATEGORIES) if (all[c]) mine[c] = all[c];
    res.json({ ok: true, changed, preferences: mine });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Notification feed — DERIVED, not stored.
 *
 * The tempting design is a `notifications` table that every route handler inserts into.
 * That is a fifth place to remember something, and today proved what happens to those:
 * the 13th month was computed in four places and three were wrong. A handler that forgets
 * to write a notification produces silence, and silence looks exactly like "nothing
 * happened".
 *
 * So the feed is assembled from the events themselves — the assignment, the review, the
 * payroll period. If it happened, it appears. The only thing stored is a per-employee
 * watermark for "read up to here".
 */
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS employee_notification_reads (
    employee_id INTEGER PRIMARY KEY,
    last_read_at TEXT
  )`).run();
} catch (_) {}

function _feed(empId, limit) {
  const out = [];
  const push = (kind, at, title, body, ticket_id, extra) => { if (at) out.push({ kind, at: String(at), title, body, ticket_id: ticket_id || null, ...(extra || {}) }); };

  // New subscriber activation handoffs. Never place the PPPoE password in the
  // notification feed; it is revealed only by the scoped activation endpoint.
  try {
    for (const a of db.prepare(`SELECT a.id,a.created_at,c.name,c.pppoe_username
        FROM client_activation_tasks a JOIN clients c ON c.id=a.client_id
        WHERE a.employee_id=? AND a.status='pending' ORDER BY a.created_at DESC LIMIT 30`).all(empId)) {
      push('client_activation', a.created_at, `Activate new client: ${a.name}`, `PPPoE ${a.pppoe_username || 'account'} is ready in My Jobs.`, null, { activation_task_id: a.id });
    }
  } catch (_) {}

  // Jobs assigned to me.
  for (const t of db.prepare(`SELECT id, ticket_no, subject, priority, assigned_at, sla_due FROM tickets
      WHERE assigned_employee_id=? AND assigned_at IS NOT NULL ORDER BY assigned_at DESC LIMIT 30`).all(empId)) {
    push('job_assigned', t.assigned_at, `Job assigned: ${t.ticket_no}`, `${t.subject}${t.priority === 'urgent' ? ' — URGENT' : ''}`, t.id);
  }
  // Notes other people left on my jobs.
  //
  // 'Handled by X' is written by GET /api/tickets/:id — every time a staff member merely
  // OPENS the ticket on the admin board. It is bookkeeping, not news. Left in, every click
  // on the dispatcher's screen becomes a notification on the technician's phone, and the
  // feed drowns in a week. The same goes for the rating-request and alert bookkeeping.
  const NOISE = /^(Handled by |Released$|Taken over by |Rating request sent|Completion \+ rating request|SLA alert \()/;
  for (const u of db.prepare(`SELECT u.ticket_id, u.message, u.author, u.created_at, t.ticket_no
      FROM ticket_updates u JOIN tickets t ON t.id=u.ticket_id
      WHERE (t.assigned_employee_id=? OR t.id IN (SELECT ticket_id FROM ticket_assignees WHERE employee_id=?))
        AND COALESCE(u.author,'') <> (SELECT name FROM employees WHERE id=?)
      ORDER BY u.created_at DESC LIMIT 60`).all(empId, empId, empId)) {
    if (NOISE.test(String(u.message || ''))) continue;
    push('job_update', u.created_at, `${u.ticket_no}: update`, `${u.author}: ${String(u.message || '').slice(0, 90)}`, u.ticket_id);
  }
  // Leave and overtime decisions.
  for (const l of db.prepare(`SELECT leave_type, start_date, end_date, status, reviewed_at FROM leave_requests
      WHERE employee_id=? AND reviewed_at IS NOT NULL ORDER BY reviewed_at DESC LIMIT 15`).all(empId)) {
    push('leave_reviewed', l.reviewed_at, `Leave ${String(l.status).toUpperCase()}`, `${l.leave_type} ${l.start_date} to ${l.end_date}`);
  }
  try {
    for (const o of db.prepare(`SELECT date, hours, ot_type, status, reviewed_at FROM ot_requests
        WHERE employee_id=? AND reviewed_at IS NOT NULL ORDER BY reviewed_at DESC LIMIT 15`).all(empId)) {
      const label = o.ot_type === 'holiday' ? 'Holiday work' : o.ot_type === 'restday' ? 'Rest-day work' : 'Overtime';
      push('ot_reviewed', o.reviewed_at, `${label} ${String(o.status).toUpperCase()}`, `${o.date} — ${o.hours}h`);
    }
  } catch (_) {}
  // Payslips: a period I'm in, once it is approved or paid.
  try {
    for (const p of db.prepare(`SELECT pp.id, pp.name, pp.status, COALESCE(pp.paid_at, pp.approved_at) AS at
        FROM payroll_periods pp JOIN payroll_entries pe ON pe.period_id=pp.id
        WHERE pe.employee_id=? AND pp.status IN ('approved','paid') ORDER BY at DESC LIMIT 6`).all(empId)) {
      push('payslip', p.at, `Payslip ${p.status === 'paid' ? 'paid' : 'ready'}`, p.name);
    }
  } catch (_) {}

  out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return out.slice(0, limit || 40);
}

router.get('/notifications/feed', requireEmployee, (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 40, 1), 100);
    const wm = db.prepare('SELECT last_read_at FROM employee_notification_reads WHERE employee_id=?').get(req.emp.id);
    const since = wm && wm.last_read_at ? wm.last_read_at : null;
    const items = _feed(req.emp.id, limit).map(i => ({ ...i, unread: !since || i.at > since }));
    res.json({ items, unread: items.filter(i => i.unread).length, last_read_at: since });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/notifications/unread', requireEmployee, (req, res) => {
  try {
    const wm = db.prepare('SELECT last_read_at FROM employee_notification_reads WHERE employee_id=?').get(req.emp.id);
    const since = wm && wm.last_read_at ? wm.last_read_at : null;
    const items = _feed(req.emp.id, 100);
    res.json({ unread: since ? items.filter(i => i.at > since).length : items.length });
  } catch (_) { res.json({ unread: 0 }); }
});

// Mark everything up to now as read. Watermark, not per-item state: an employee marks the
// list read, they do not tick off forty rows.
router.post('/notifications/read', requireEmployee, (req, res) => {
  try {
    db.prepare(`INSERT INTO employee_notification_reads (employee_id, last_read_at) VALUES (?, datetime('now','localtime'))
      ON CONFLICT(employee_id) DO UPDATE SET last_read_at=datetime('now','localtime')`).run(req.emp.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Assigned PPPoE activation work. Credentials are decrypted only for the
// employee named on the task and are never cached by the service worker.
router.get('/activation-tasks', requireEmployee, (req, res) => {
  try { res.setHeader('Cache-Control', 'no-store'); res.json(clientActivation.listForEmployee(req.emp.id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/activation-tasks/:id/complete', requireEmployee, (req, res) => {
  try {
    const note = req.body && req.body.note ? String(req.body.note).trim().slice(0, 500) : null;
    const result = clientActivation.complete(req.emp.id, req.params.id, note);
    if (!result) return res.status(404).json({ error: 'Activation task not found or not assigned to you.' });
    res.json({ ok: true, ...result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* The rules that apply to THIS employee, readable before they run into one.
 * Same numbers the enforcement reads (payroll.attPolicy + the geofence settings) —
 * the portal must never describe a policy different from the one that rejects you. */
router.get('/policy', requireEmployee, (req, res) => {
  try {
    const p = require('./payroll').attPolicy();
    const S = require('../lib/settings');
    const g = k => { try { return S.get(k); } catch (_) { return null; } };
    res.json({
      grace_min: +p.grace_min || 0,
      pt_late: +p.pt_late || 0, pt_undertime: +p.pt_undertime || 0, pt_absent: +p.pt_absent || 0,
      warn_points: +p.warn_points || 0, action_points: +p.action_points || 0,
      ot_rate: +p.ot_rate || 1.25, nd_rate: +p.nd_rate || 0.10,
      reg_holiday_prem: +p.reg_holiday_prem || 1, special_holiday_prem: +p.special_holiday_prem || 0.30,
      rest_day_prem: +p.rest_day_prem || 0.30,
      ot_filing_days: +p.ot_filing_days || 0,
      vl_notice_days: +p.vl_notice_days || 0,
      sl_retro_days: +p.sl_retro_days || 0,
      selfie_required: String(g('clock_selfie') || 'off').toLowerCase() === 'on',
      attendance_source: String(g('attendance_source') || 'both'),
      geofence_enforce: String(g('geofence_enforce') || 'off').toLowerCase() === 'on',
      geofence_radius_m: parseInt(g('geofence_radius_m') || '250', 10) || 250,
      auto_absent: String(g('auto_absent_enabled') || '0') === '1',
      today: localDateStr(),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/me', requireEmployee, (req, res) => {
  const e = req.emp;
  const is_contractor = String(e.employment_type || '').toLowerCase() === 'contractor';
  res.json({
    id: e.id, name: e.name, position: e.position, department: e.department,
    portal_id: e.portal_id || null, photo: e.photo || null,
    employee_no: e.employee_no || e.id, date_hired: e.date_hired || null,
    employment_type: e.employment_type || 'regular', is_contractor,
    sss_no: e.sss_no || '', philhealth_no: e.philhealth_no || '', pagibig_no: e.pagibig_no || '', tin: e.tin || '',
    contact: e.contact || '', email: e.email || '', address: e.address || '', birth_date: e.birth_date || '',
    emergency_contact_name: e.emergency_contact_name || '', emergency_contact_no: e.emergency_contact_no || '',
  });
});

/**
 * Self-service profile update.
 *
 * Contact-type fields are freely editable — it is the employee's own information,
 * and every change lands in payroll_audit so HR can see what moved. Government ID
 * numbers (SSS / PhilHealth / Pag-IBIG / TIN) are FILL-ONCE: an employee may add a
 * missing number, but never overwrite one already on file — those numbers key the
 * monthly remittances and BIR filings, so correcting them stays an office job
 * (same rule as customer contact numbers added from the field).
 */
const PROFILE_FREE = ['contact', 'email', 'address', 'birth_date', 'emergency_contact_name', 'emergency_contact_no'];
const PROFILE_FILL_ONCE = { sss_no: 'SSS number', philhealth_no: 'PhilHealth number', pagibig_no: 'Pag-IBIG MID', tin: 'TIN' };
router.put('/profile', requireEmployee, (req, res) => {
  try {
    const b = req.body || {};
    const sets = [], vals = [], changes = [];
    for (const k of PROFILE_FREE) {
      if (!(k in b)) continue;
      let v = b[k] == null ? null : String(b[k]).trim().slice(0, 300) || null;
      if (k === 'contact' && v) {
        try {
          const s = require('../lib/sms');
          const nv = s.normalizeNumber(v);
          if (!s.isValidPhMobile(nv)) return res.status(400).json({ error: 'Enter a valid PH mobile number (09XXXXXXXXX).' });
          v = nv;
        } catch (_) {}
      }
      if (k === 'birth_date' && v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return res.status(400).json({ error: 'Birth date must be a valid date' });
      if ((req.emp[k] || null) === v) continue;
      sets.push(k + '=?'); vals.push(v);
      changes.push(`${k}: ${req.emp[k] || '(blank)'} → ${v || '(blank)'}`);
    }
    for (const [k, label] of Object.entries(PROFILE_FILL_ONCE)) {
      if (!(k in b)) continue;
      const v = b[k] == null ? '' : String(b[k]).trim().slice(0, 40);
      if (!v) continue;                                   // blank never clears an ID number
      const cur = String(req.emp[k] || '').trim();
      if (cur) {
        if (v !== cur) return res.status(409).json({ error: label + ' is already on file. Ask the office to correct it.' });
        continue;
      }
      sets.push(k + '=?'); vals.push(v);
      changes.push(`${k}: (blank) → ${v}`);
    }
    if (!sets.length) return res.json({ ok: true, changed: 0 });
    vals.push(req.emp.id);
    db.prepare(`UPDATE employees SET ${sets.join(', ')} WHERE id=?`).run(...vals);
    try {
      db.prepare('INSERT INTO payroll_audit (action, actor, detail) VALUES (?,?,?)')
        .run('employee_self_update', req.emp.name + ' (portal)', changes.join('; '));
    } catch (_) {}
    res.json({ ok: true, changed: changes.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// My commissions/earnings — for agents/installers (esp. contractors) paid per activation.
router.get('/my/commissions', requireEmployee, (req, res) => {
  try {
    let rows = [];
    try {
      rows = db.prepare(`SELECT co.id, co.role, co.amount, co.status, co.earned_at, co.paid_at, co.method, co.notes,
                                c.name AS client_name
        FROM commissions co LEFT JOIN clients c ON c.id = co.client_id
        WHERE co.employee_id = ? ORDER BY co.earned_at DESC, co.id DESC LIMIT 300`).all(req.emp.id);
    } catch (_) { rows = []; }   // commissions table may not exist on older DBs
    const sum = (st) => rows.filter(r => !st || r.status === st).reduce((a, r) => a + (r.amount || 0), 0);
    const f2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
    res.json({
      rows,
      totals: {
        earned: f2(sum()),
        paid:   f2(sum('paid')),
        unpaid: f2(rows.filter(r => r.status !== 'paid').reduce((a, r) => a + (r.amount || 0), 0)),
        count:  rows.length,
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Upload / change my own profile picture (base64 data URI).
router.post('/profile/photo', requireEmployee, (req, res) => {
  try {
    const data = (req.body || {}).data;
    if (!data || !String(data).startsWith('data:image')) return res.status(400).json({ error: 'Attach an image' });
    const previous = db.prepare('SELECT photo FROM employees WHERE id=?').get(req.emp.id);
    const stored = imageStore.save(data, 'profiles', { allowed: imageStore.IMAGE_MIMES, maxBytes: 3 * 1024 * 1024 });
    db.prepare('UPDATE employees SET photo=? WHERE id=?').run(stored, req.emp.id);
    if (previous && previous.photo !== stored) imageStore.remove(previous.photo);
    res.json({ ok: true });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});
// Remove my profile picture (revert to initials).
router.delete('/profile/photo', requireEmployee, (req, res) => {
  try { const previous = db.prepare('SELECT photo FROM employees WHERE id=?').get(req.emp.id); db.prepare('UPDATE employees SET photo=NULL WHERE id=?').run(req.emp.id); if (previous) imageStore.remove(previous.photo); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── My documents (HR docs marked visible_to_employee + my own uploads) ───────
router.get('/documents', requireEmployee, (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT id, title, category, file_name, mime, size, expiry_date, uploaded_by, created_at
      FROM employee_documents WHERE employee_id=? AND visible_to_employee=1
      ORDER BY category, created_at DESC
    `).all(req.emp.id);
    // 'mine' = self-uploaded via the portal → the only ones the employee may delete.
    res.json(rows.map(r => ({ ...r, mine: /\(portal\)$/.test(String(r.uploaded_by || '')) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/documents/:id', requireEmployee, (req, res) => {
  try {
    const d = db.prepare(
      'SELECT * FROM employee_documents WHERE id=? AND employee_id=? AND visible_to_employee=1'
    ).get(req.params.id, req.emp.id);
    if (!d) return res.status(404).json({ error: 'Document not found' });
    res.json(d);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Employee uploads their own document (filled SSS/PhilHealth/Pag-IBIG forms,
 * government IDs, medical certs, clearances…). It goes into the SAME 201-file
 * table HR manages under Payroll → employee → Documents, marked
 * visible_to_employee (they can see what they sent) and stamped '(portal)' so
 * HR can tell self-uploads apart from office uploads at a glance.
 */
const EMP_DOC_CATEGORIES = ['contract', 'government_id', 'clearance', 'medical', 'memo', 'certificate', 'resume', 'other'];
router.post('/documents', requireEmployee, (req, res) => {
  try {
    const { title, category, file_name, mime, data, expiry_date, notes } = req.body || {};
    if (!title || !String(title).trim()) return res.status(400).json({ error: 'Give the document a title (e.g. "SSS E-1 form")' });
    if (!data || !/^data:(image\/|application\/pdf)/.test(String(data))) return res.status(400).json({ error: 'Attach an image or PDF file' });
    const media = imageStore.validateDataUri(data, { allowed: imageStore.DOCUMENT_MIMES, maxBytes: 7 * 1024 * 1024 });
    const cat = EMP_DOC_CATEGORIES.includes(category) ? category : 'other';
    const exp = (expiry_date && /^\d{4}-\d{2}-\d{2}$/.test(String(expiry_date))) ? String(expiry_date) : null;
    const r = db.prepare(`
      INSERT INTO employee_documents (employee_id, title, category, file_name, mime, size, data, expiry_date, visible_to_employee, notes, uploaded_by)
      VALUES (?,?,?,?,?,?,?,?,1,?,?)
    `).run(req.emp.id, String(title).trim().slice(0, 120), cat,
      file_name ? String(file_name).slice(0, 180) : null, media.mime,
      media.size, data, exp, notes ? String(notes).trim().slice(0, 300) : null, req.emp.name + ' (portal)');
    res.json({ ok: true, id: r.lastInsertRowid });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});
// Remove a document I uploaded myself (a wrong file, a blurry photo). Office
// uploads are HR's records — the employee can see them but never delete them.
router.delete('/documents/:id', requireEmployee, (req, res) => {
  try {
    const d = db.prepare('SELECT id, uploaded_by FROM employee_documents WHERE id=? AND employee_id=?').get(req.params.id, req.emp.id);
    if (!d) return res.status(404).json({ error: 'Document not found' });
    if (!/\(portal\)$/.test(String(d.uploaded_by || ''))) return res.status(403).json({ error: 'Only documents you uploaded yourself can be removed. Ask the office about the rest.' });
    db.prepare('DELETE FROM employee_documents WHERE id=?').run(d.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Duty (shift) — clocks in/out for attendance and dispatch availability ────
function localToday() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0'); }
function localNow()   { const d = new Date(); return localToday() + ' ' + String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0') + ':' + String(d.getSeconds()).padStart(2,'0'); }

router.get('/duty/status', requireEmployee, (req, res) => {
  const e = db.prepare('SELECT e.on_duty, e.duty_started_at, ws.time_in, ws.time_out, ws.work_days FROM employees e LEFT JOIN work_schedules ws ON e.schedule_id=ws.id WHERE e.id=?').get(req.emp.id) || {};
  const now = new Date(), dayNum = now.getDay(), nowMin = now.getHours() * 60 + now.getMinutes();
  const toMin = t => { const m = t && String(t).match(/(\d{1,2}):(\d{2})/); return m ? (+m[1]) * 60 + (+m[2]) : null; };
  const inM = toMin(e.time_in), outM = toMin(e.time_out);
  const worksToday = e.work_days ? String(e.work_days).split(',').map(s => s.trim()).includes(String(dayNum)) : true;
  const on_shift = (inM != null && outM != null) ? (worksToday && nowMin >= inM && nowMin <= outM) : worksToday;
  res.json({ on_duty: !!e.on_duty, since: e.duty_started_at || null, on_shift });
});
/* Grace period (minutes) from the payroll attendance policy; default 10.
 *
 * There are TWO settings stores in this app: the `settings` table (server.js, tickets.js —
 * cp_name, sla_hours_*, billing_grace_days) and `app_settings` behind lib/settings, which is
 * where payroll writes. This function used to read `settings` for a key payroll saves to
 * `app_settings`: the row was never found, the catch never fired, and the grace period sat
 * silently at its default no matter what you configured. Read through lib/settings. */
function _attGrace() {
  try {
    const raw = require('../lib/settings').get('attendance_policy');
    if (raw) { const p = JSON.parse(raw); return isFinite(+p.grace_min) ? +p.grace_min : 10; }
  } catch (_) {}
  return 10;
}
const _toMin = t => { const m = String(t || '').match(/(\d{1,2}):(\d{2})/); return m ? (+m[1]) * 60 + (+m[2]) : null; };
function _empSchedule(empId) {
  return db.prepare('SELECT ws.time_in, ws.time_out FROM employees e LEFT JOIN work_schedules ws ON e.schedule_id=ws.id WHERE e.id=?').get(empId) || {};
}

/**
 * Which device may record attendance: 'both' (default), 'bio' (biometric terminal only),
 * or 'phone'. With two sources writing the same row, duty state has to be inferred from
 * punch parity, and the terminal reports no in/out flag — so a badge-in followed by a
 * phone clock-out is indistinguishable from a badge-in alone. Restricting to one source
 * removes the ambiguity rather than papering over it.
 *
 * Note what 'bio' costs you: the geofence check and the clock-in selfie live only on the
 * phone path. Admin manual attendance entry remains available and is the fallback when
 * the terminal is down.
 */
function _attendanceSource() {
  // Payroll writes this through lib/settings (table `app_settings`). Reading the `settings`
  // table instead found nothing, fell through to 'both', and quietly allowed phone clock-in
  // on a system configured for biometric-only. The setting appeared to save and did nothing.
  try { const v = require('../lib/settings').get('attendance_source'); if (v) return String(v); } catch (_) {}
  return 'both';
}
// Last time the biometric device was reachable, from any signal (newest wins):
//   • ICMP ping monitor  → bio_ping_ok_at  (every 2 min — the primary, direct check)
//   • push device contact → biometric_devices.last_seen (stamped on each /iclock hit)
//   • pull success        → bio_pull_ok_at
function _bioLastSeenMs() {
  let t = 0;
  const g = require('../lib/settings');
  try { const r = db.prepare('SELECT MAX(last_seen) m FROM biometric_devices').get(); if (r && r.m) { const d = new Date(String(r.m).replace(' ', 'T')); if (!isNaN(d)) t = Math.max(t, d.getTime()); } } catch (_) {}
  try { const v = g.get('bio_ping_ok_at'); if (v) t = Math.max(t, parseInt(v, 10) || 0); } catch (_) {}
  try { const v = g.get('bio_pull_ok_at'); if (v) t = Math.max(t, parseInt(v, 10) || 0); } catch (_) {}
  return t;
}
// Reachable if a device contacted us within the window (default 6 min; push devices ping
// every ~10s, pull runs every 3 min). Never-seen (0) reads as unreachable.
function _bioReachable() {
  const t = _bioLastSeenMs(); if (!t) return false;
  let win = 6; try { win = parseFloat(require('../lib/settings').get('bio_unreachable_minutes')) || 6; } catch (_) {}
  return (Date.now() - t) <= win * 60000;
}
// Phone attendance is allowed unless the policy is biometric-only AND the terminal is
// currently reachable. If bio is unreachable, the app becomes the fallback so staff can
// still clock in/out.
const _phoneAttendanceAllowed = () => _attendanceSource() !== 'bio' || !_bioReachable();
// True when the app is only allowed because the biometric terminal is down (for the UI note).
const _bioFallbackActive = () => _attendanceSource() === 'bio' && !_bioReachable();
function _blockIfBioOnly(res) {
  if (_phoneAttendanceAllowed()) return false;
  res.status(403).json({ error: 'Clock in and out at the biometric device. Phone attendance is turned off.', attendance_source: 'bio' });
  return true;
}

router.get('/duty/policy', requireEmployee, (req, res) => {
  const cfg = _geofenceCfg();
  res.json({
    selfie_required: cfg.selfieOn,
    geofence: (cfg.lat && cfg.lng) ? { radius_m: cfg.radius } : null,
    attendance_source: _attendanceSource(),
    phone_attendance: _phoneAttendanceAllowed(),
    bio_reachable: _bioReachable(),
    bio_fallback: _bioFallbackActive(),   // app enabled only because the terminal is down
  });
});
router.post('/duty/start', requireEmployee, (req, res) => {
  let selfieUrl = null;
  try {
    if (_blockIfBioOnly(res)) return;
    const b = req.body || {};
    const cfg = _geofenceCfg();
    // Optional anti-buddy-punch: require a selfie when the admin turned it on.
    if (cfg.selfieOn && !(b.selfie && String(b.selfie).startsWith('data:'))) {
      return res.status(400).json({ error: 'A clock-in selfie is required. Please allow the camera and try again.' });
    }
    if (b.selfie) imageStore.validateDataUri(b.selfie, { allowed: imageStore.IMAGE_MIMES, maxBytes: 3.5 * 1024 * 1024 });
    // Geofence distance vs the configured office/work location (flag, don't hard-block).
    const lat = b.lat != null ? +b.lat : null, lng = b.lng != null ? +b.lng : null;
    let dist = null, ok = null;
    if (cfg.lat && cfg.lng && lat != null && lng != null) {
      dist = _distM(cfg.lat, cfg.lng, lat, lng);
      ok = (dist != null && dist <= cfg.radius) ? 1 : 0;
    }
    // Hard enforcement (optional): block the clock-in when outside the fence.
    if (cfg.enforce && cfg.lat && cfg.lng) {
      if (lat == null || lng == null) return res.status(400).json({ error: 'Location is required to clock in. Please enable GPS/location and try again.' });
      if (ok === 0) return res.status(400).json({ error: `You are ${dist}m from the work location (limit ${cfg.radius}m). Move closer to clock in.` });
    }
    selfieUrl = b.selfie ? imageStore.save(b.selfie, 'selfies', { allowed: imageStore.IMAGE_MIMES, maxBytes: 3.5 * 1024 * 1024 }) : null;
    const now = localNow(), today = localToday();
    // If the biometric device already started their shift this morning, keep THAT time.
    // Tapping "Start shift" at 09:00 after badging in at 08:00 must not rewrite the start
    // to 09:00 — the badge punch is the earlier, and truer, evidence.
    const cur = db.prepare('SELECT on_duty, duty_started_at FROM employees WHERE id=?').get(req.emp.id) || {};
    const startedToday = cur.on_duty && cur.duty_started_at && String(cur.duty_started_at).slice(0, 10) === today;
    // Duty state and its attendance proof are one atomic write. A DTR failure must not
    // leave the employee marked on duty with no matching time-in record.
    db.transaction(() => {
      if (startedToday) db.prepare("UPDATE employees SET on_duty=1 WHERE id=? AND COALESCE(status,'active')='active'").run(req.emp.id);
      else db.prepare("UPDATE employees SET on_duty=1, duty_started_at=? WHERE id=? AND COALESCE(status,'active')='active'").run(now, req.emp.id);
      const sch = _empSchedule(req.emp.id);
      const nowMin = _toMin(now.slice(11)), sIn = _toMin(sch.time_in);
      const late = (nowMin != null && sIn != null) ? Math.max(0, nowMin - (sIn + _attGrace())) : 0;
      const a = db.prepare('SELECT id, time_in FROM attendance WHERE employee_id=? AND date=?').get(req.emp.id, today);
      if (!a) db.prepare("INSERT INTO attendance (employee_id, date, time_in, status, late_minutes, clock_in_selfie, clock_in_lat, clock_in_lng, geofence_dist_m, geofence_ok) VALUES (?,?,?, 'present', ?,?,?,?,?,?)")
        .run(req.emp.id, today, now.slice(11), late, selfieUrl, lat, lng, dist, ok);
      else if (!a.time_in) db.prepare("UPDATE attendance SET time_in=?, status='present', late_minutes=?, clock_in_selfie=COALESCE(?,clock_in_selfie), clock_in_lat=?, clock_in_lng=?, geofence_dist_m=?, geofence_ok=? WHERE id=?")
        .run(now.slice(11), late, selfieUrl, lat, lng, dist, ok, a.id);
    })();
    // Flag an out-of-fence clock-in for supervisor review.
    if (ok === 0) logger.warn('geofence_outside_clockin', { employee_id: req.emp.id, distance_m: dist, limit_m: cfg.radius });
    const since = startedToday ? cur.duty_started_at : now;
    res.json({ ok: true, on_duty: true, since, already_started: !!startedToday, geofence_ok: ok, geofence_dist_m: dist });
  } catch (e) { if (selfieUrl) imageStore.remove(selfieUrl); logger.error('employee_duty_start_failed', { employee_id: req.emp && req.emp.id, error: e }); res.status(e.statusCode || 500).json({ error: e.message }); }
});
router.post('/duty/end', requireEmployee, (req, res) => {
  try {
    if (_blockIfBioOnly(res)) return;
    const now = localNow(), today = localToday();
    db.prepare("UPDATE employees SET on_duty=0 WHERE id=?").run(req.emp.id);
    try {
      const a = db.prepare('SELECT id, time_in FROM attendance WHERE employee_id=? AND date=?').get(req.emp.id, today);
      if (a) {
        let hrs = null;
        if (a.time_in) { const t0 = new Date(today+'T'+a.time_in), t1 = new Date(now.replace(' ','T')); hrs = Math.max(0, Math.round((t1-t0)/36000)/100); }
        // Undertime: leaving before the scheduled end counts against the schedule.
        const sch = _empSchedule(req.emp.id);
        const nowMin = _toMin(now.slice(11)), sOut = _toMin(sch.time_out);
        const ut = (nowMin != null && sOut != null) ? Math.max(0, sOut - nowMin) : 0;
        db.prepare('UPDATE attendance SET time_out=?, hours_worked=COALESCE(?,hours_worked), undertime_minutes=? WHERE id=?').run(now.slice(11), hrs, ut, a.id);
      }
    } catch (_) {}
    res.json({ ok: true, on_duty: false });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Field GPS: continuous while an authenticated Employee Portal is open ──────
/* Record ONE GPS fix that the technician deliberately produced — the position captured at the
 * moment they pressed Finish on a job.
 *
 * This is not the same thing as POST /location, which maintains the live dispatch trail while
 * the authenticated portal is open. A completion fix is tied to one job at one instant and is
 * retained as explicit proof even if the continuous browser watcher temporarily has no fix.
 *
 * This function used to copy /location's off-duty rule and silently drop the fix. The result:
 * a tech with GPS on and the app open pressed Finish, the phone got a position, the server
 * threw it away, and then the completion gate told them "your location was not shared" and
 * refused the job. The check that demanded proof destroyed the proof.
 */
function _recordFieldFix(empId, lat, lng, accuracy) {
  const la = Number(lat), lo = Number(lng);
  if (!_validGps(la, lo)) return false;
  try {
    const employee = db.prepare('SELECT id,on_duty FROM employees WHERE id=?').get(empId);
    return !!gpsTracking.ingest(employee, {
      lat: la, lng: lo, accuracy: _gpsAccuracy(accuracy), source: 'field-proof',
      captured_at: new Date().toISOString(), point_uuid: crypto.randomUUID(),
    }, { source: 'field-proof', app_version: EMPLOYEE_APP_VERSION }).accepted;
  } catch (_) { return false; }
}

function _validGps(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng)
    && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}
function _gpsAccuracy(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 100000 ? n : null;
}

function _autoArrive(employee, lat, lng, accuracy) {
  const accuracyM = Number(accuracy);
  if (!Number.isFinite(accuracyM) || accuracyM < 0 || accuracyM > gpsTracking.policy().auto_arrive_accuracy_m) return null;
  let arrived = null;
  try {
    const jobs = db.prepare(`SELECT t.id, t.ticket_no, t.stage, t.gps_lat, t.gps_lng, c.gps_lat AS clat, c.gps_lng AS clng
      FROM tickets t LEFT JOIN clients c ON t.client_id=c.id
      WHERE (t.assigned_employee_id=? OR t.id IN (SELECT ticket_id FROM ticket_assignees WHERE employee_id=?))
        AND t.status IN ('assigned','ongoing') AND COALESCE(t.stage,'') IN ('','accepted','traveling')`).all(employee.id, employee.id);
    for (const job of jobs) {
      const jlat = job.gps_lat != null ? job.gps_lat : job.clat, jlng = job.gps_lng != null ? job.gps_lng : job.clng;
      const distM = gpsTracking.haversineM(lat, lng, jlat, jlng);
      if (distM != null && distM <= gpsTracking.policy().auto_arrive_radius_m) {
        try { require('./tickets').applyStage(job.id, 'arrived', employee.name + ' (auto-GPS)'); arrived = job.ticket_no || job.id; } catch (_) {}
      }
    }
  } catch (_) {}
  return arrived;
}

router.get('/gps/policy', requireEmployee, (req, res) => {
  const activeJob = !!db.prepare(`SELECT 1 ok FROM tickets t WHERE t.archived_at IS NULL
    AND t.status IN ('assigned','ongoing') AND (t.assigned_employee_id=? OR EXISTS
      (SELECT 1 FROM ticket_assignees ta WHERE ta.ticket_id=t.id AND ta.employee_id=?)) LIMIT 1`).get(req.emp.id, req.emp.id);
  const cfg = gpsTracking.policy();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ...cfg, on_duty: !!req.emp.on_duty, active_job: activeJob,
    tracking_required: cfg.track_off_duty || !!req.emp.on_duty || activeJob });
});

router.post('/location', requireEmployee, (req, res) => {
  try {
    const result = gpsTracking.ingest(req.emp, req.body || {}, {
      source: req.get('x-gps-source') || 'pwa', app_version: req.get('x-employee-app-version'),
      platform: req.get('x-device-platform') || null, device_id: req.get('x-device-id') || null,
    });
    if (result.error) return res.status(400).json(result);
    const arrived = result.accepted ? _autoArrive(req.emp, Number(req.body.lat), Number(req.body.lng), req.body.accuracy) : null;
    res.json({ ...result, trail_recorded: !!result.accepted, auto_arrived: arrived,
      on_duty: !!req.emp.on_duty, tracking_scope: 'quality-verified' });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/locations/batch', requireEmployee, (req, res) => {
  try {
    const points = Array.isArray(req.body) ? req.body : (req.body && req.body.points);
    const result = gpsTracking.ingestBatch(req.emp, points, {
      source: req.get('x-gps-source') || 'offline-batch', app_version: req.get('x-employee-app-version'),
      platform: req.get('x-device-platform') || null, device_id: req.get('x-device-id') || null,
    });
    let arrived = null;
    if (Array.isArray(points)) {
      for (let i = points.length - 1; i >= 0; i--) {
        if (result.results[i] && result.results[i].accepted) {
          arrived = _autoArrive(req.emp, Number(points[i].lat), Number(points[i].lng), points[i].accuracy); break;
        }
      }
    }
    res.json({ ...result, auto_arrived: arrived });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/gps/status', requireEmployee, (req, res) => {
  const devices = db.prepare(`SELECT device_id,platform,app_version,source,approved,first_seen_at,last_seen_at,battery_pct,battery_optimized,permission_state
    FROM employee_gps_devices WHERE employee_id=? ORDER BY last_seen_at DESC`).all(req.emp.id);
  const last = db.prepare(`SELECT lat,lng,accuracy,captured_at,received_at,source,quality,reject_reason,battery_pct
    FROM employee_locations WHERE employee_id=? ORDER BY id DESC LIMIT 1`).get(req.emp.id) || null;
  res.json({ policy: gpsTracking.policy(), devices, last });
});

function _hav(la1, lo1, la2, lo2) { if ([la1, lo1, la2, lo2].some(v => v == null)) return null; const R = 6371, d = x => x * Math.PI / 180; const dLa = d(la2 - la1), dLo = d(lo2 - lo1); const a = Math.sin(dLa/2)**2 + Math.cos(d(la1))*Math.cos(d(la2))*Math.sin(dLo/2)**2; return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10; }

// ── Available jobs the technician can TAKE (waiting assignment, unassigned) ───
router.get('/available-tickets', requireEmployee, (req, res) => {
  try {
    // Contractors only handle jobs explicitly assigned to them — no shared pool to self-claim.
    if (String(req.emp.employment_type || '').toLowerCase() === 'contractor') return res.json([]);
    const rows = db.prepare(`
      SELECT t.id, t.ticket_no, t.subject, t.description, t.category, t.priority, t.status, t.address, t.barangay,
             t.gps_lat, t.gps_lng, t.created_at, t.target_type, t.target_label,
             c.name AS client_name, c.contact AS client_contact,
             c.gps_lat AS client_lat, c.gps_lng AS client_lng
      FROM tickets t LEFT JOIN clients c ON t.client_id=c.id
      WHERE t.status NOT IN ('completed','cancelled') AND t.assigned_employee_id IS NULL
      ORDER BY CASE t.priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 WHEN 'normal' THEN 3 ELSE 4 END, t.created_at DESC`).all();
    res.json(rows.map(r => { const lat = r.gps_lat != null ? r.gps_lat : r.client_lat, lng = r.gps_lng != null ? r.gps_lng : r.client_lng; return { ...r, lat, lng, distance_km: _hav(req.emp.last_lat, req.emp.last_lng, lat, lng) }; }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Technician claims an unassigned ticket for themselves.
router.post('/my-tickets/:id/take', requireEmployee, (req, res) => {
  try {
    const t = db.prepare('SELECT id, assigned_employee_id, status FROM tickets WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    if (t.assigned_employee_id && t.assigned_employee_id !== req.emp.id)
      return res.status(409).json({ error: 'Already taken by another technician' });
    db.prepare("UPDATE tickets SET assigned_employee_id=?, assigned_to=?, status=CASE WHEN status='new' THEN 'assigned' ELSE status END, assigned_at=COALESCE(assigned_at,datetime('now','localtime')), updated_at=datetime('now','localtime') WHERE id=?")
      .run(req.emp.id, req.emp.name, req.params.id);
    try { db.prepare('INSERT OR IGNORE INTO ticket_assignees (ticket_id, employee_id) VALUES (?,?)').run(req.params.id, req.emp.id); } catch (_) {}
    try { db.prepare('UPDATE employees SET last_assigned_at=datetime(\'now\',\'localtime\') WHERE id=?').run(req.emp.id); } catch (_) {}
    logTicket(req.params.id, 'Taken by ' + req.emp.name + ' (field)', req.emp.name);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Co-workers a ticket can be forwarded to: active technicians, excluding self.
// On-duty ones are listed first (and flagged) so the sender hands off to someone working.
router.get('/coworkers', requireEmployee, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, name, position, service_area, on_duty, contact
      FROM employees
      WHERE COALESCE(status,'active')='active' AND id<>?
        AND (is_technician=1 OR LOWER(COALESCE(position,'')) LIKE '%tech%')
      ORDER BY on_duty DESC, name COLLATE NOCASE`).all(req.emp.id);
    res.json(rows.map(r => ({ id: r.id, name: r.name, position: r.position, service_area: r.service_area, on_duty: !!r.on_duty })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Forward (hand off) a ticket to another employee. The sender must own the ticket; the
// recipient becomes the new lead, the sender leaves the crew, and the recipient is notified.
router.post('/my-tickets/:id/forward', requireEmployee, ownTicket, (req, res) => {
  try {
    const b = req.body || {};
    const toId = Number(b.to_employee_id);
    if (!toId) return res.status(400).json({ error: 'Pick a co-worker to forward to' });
    if (toId === req.emp.id) return res.status(400).json({ error: "That's you — pick someone else" });
    const to = db.prepare("SELECT id, name FROM employees WHERE id=? AND COALESCE(status,'active')='active'").get(toId);
    if (!to) return res.status(404).json({ error: 'Employee not found' });
    const note = String(b.note || '').trim();
    const t = db.prepare('SELECT id, ticket_no, subject, address, status FROM tickets WHERE id=?').get(req.params.id);
    // Recipient becomes lead; keep the current stage unless still 'new'.
    db.prepare("UPDATE tickets SET assigned_employee_id=?, assigned_to=?, status=CASE WHEN status='new' THEN 'assigned' ELSE status END, assigned_at=datetime('now','localtime'), updated_at=datetime('now','localtime') WHERE id=?")
      .run(to.id, to.name, t.id);
    try { db.prepare('INSERT OR IGNORE INTO ticket_assignees (ticket_id, employee_id) VALUES (?,?)').run(t.id, to.id); } catch (_) {}
    // Sender hands it off — remove them from the active crew so it leaves their queue.
    try { db.prepare('DELETE FROM ticket_assignees WHERE ticket_id=? AND employee_id=?').run(t.id, req.emp.id); } catch (_) {}
    try { db.prepare("UPDATE employees SET last_assigned_at=datetime('now','localtime') WHERE id=?").run(to.id); } catch (_) {}
    logTicket(t.id, `Forwarded from ${req.emp.name} to ${to.name}${note ? ': ' + note : ''}`, req.emp.name);
    try {
      require('./tickets').notifyEmployee(to.id,
        `Ticket forwarded to you by ${req.emp.name}. ${t.ticket_no || ('#' + t.id)} - ${t.subject}.${t.address ? ' Address: ' + t.address + '.' : ''}${note ? ' Note: ' + note : ''} Please open the app and Accept.`);
    } catch (_) {}
    res.json({ ok: true, to: to.name });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Clients list for the "new ticket" picker (name + location so the form can prefill).
router.get('/clients-list', requireEmployee, (req, res) => {
  try {
    res.json(db.prepare("SELECT id, name, contact, address, barangay FROM clients ORDER BY name COLLATE NOCASE").all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Asset targets for the "new ticket" picker: vendo machines, network/servers, FTTH/OSP plant.
router.get('/ticket-targets/:type', requireEmployee, (req, res) => {
  try {
    const t = req.params.type;
    let rows = [];
    if (t === 'vendo') rows = db.prepare("SELECT id, name AS label, address AS sub, gps_lat, gps_lng FROM vendo_machines ORDER BY name COLLATE NOCASE").all();
    else if (t === 'network') rows = db.prepare("SELECT id, name AS label, host AS sub, NULL AS gps_lat, NULL AS gps_lng FROM mikrotik_routers ORDER BY name COLLATE NOCASE").all();
    else if (t === 'osp') { try { rows = db.prepare("SELECT id, COALESCE(NULLIF(label,''), type) AS label, location_name AS sub, gps_lat, gps_lng FROM osp_equipment ORDER BY label COLLATE NOCASE").all(); } catch (_) { rows = []; } }
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Technician raises a ticket from the field (issue found on site). Assigned to self by default.
// Target can be a customer, a vendo machine, a network/server, an FTTH/OSP asset, or general.
router.post('/my-tickets/create', requireEmployee, (req, res) => {
  try {
    const b = req.body || {};
    const subject = b.subject && String(b.subject).trim();
    if (!subject) return res.status(400).json({ error: 'Subject is required' });
    const pr = ['low', 'normal', 'high', 'urgent'].includes(b.priority) ? b.priority : 'normal';
    const now = localDateTimeStr();
    const targetType = ['client', 'vendo', 'osp', 'network', 'general'].includes(b.target_type) ? b.target_type : 'client';
    let targetId = b.target_id ? Number(b.target_id) : null;
    let clientId = null, label = null;
    let la = (b.gps_lat != null && b.gps_lat !== '') ? +b.gps_lat : null;
    let lo = (b.gps_lng != null && b.gps_lng !== '') ? +b.gps_lng : null;
    let ad = b.address ? String(b.address).trim() : null;
    let brgy = b.barangay ? String(b.barangay).trim() : null;
    if (targetType === 'client') {
      clientId = (b.client_id || targetId) ? Number(b.client_id || targetId) : null;
      targetId = clientId;
      if (clientId) {
        const c = db.prepare('SELECT name, gps_lat, gps_lng, address, barangay FROM clients WHERE id=?').get(clientId);
        if (c) { if (la == null) la = c.gps_lat; if (lo == null) lo = c.gps_lng; if (!ad) ad = c.address; if (!brgy) brgy = c.barangay; label = c.name; }
        else { clientId = null; targetId = null; }
      }
    } else if (targetId) {
      if (targetType === 'vendo') { const v = db.prepare('SELECT name, address, gps_lat, gps_lng FROM vendo_machines WHERE id=?').get(targetId); if (v) { if (la == null) la = v.gps_lat; if (lo == null) lo = v.gps_lng; if (!ad) ad = v.address; label = v.name; } }
      else if (targetType === 'osp') { try { const o = db.prepare('SELECT label, type, location_name, gps_lat, gps_lng FROM osp_equipment WHERE id=?').get(targetId); if (o) { if (la == null) la = o.gps_lat; if (lo == null) lo = o.gps_lng; if (!ad) ad = o.location_name; label = o.label || o.type; } } catch (_) {} }
      else if (targetType === 'network') { const nrt = db.prepare('SELECT name, host FROM mikrotik_routers WHERE id=?').get(targetId); if (nrt) { if (!ad) ad = nrt.host; label = nrt.name; } }
    }
    if (!label && b.target_label) label = String(b.target_label).trim();
    // Field techs usually create a ticket for something they're already handling → self-assign.
    const self = b.assign_self === false ? false : true;
    const status = self ? 'assigned' : 'new';
    // Field-raised tickets were the only create path that never set an SLA deadline, so
    // every ticket a technician opened was invisible to breach tracking and reported as
    // "met" on completion because there was nothing to miss.
    const slaDue = (() => { try { return require('./tickets').computeSlaDue(pr, now); } catch (_) { return null; } })();
    const r = db.prepare(`INSERT INTO tickets
        (client_id, subject, description, type, category, priority, status,
         assigned_employee_id, assigned_to, assigned_at, gps_lat, gps_lng, address, barangay,
         sla_due, source, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(clientId, subject, b.description ? String(b.description).trim() : null,
        b.type || 'technical', b.category || 'other', pr, status,
        self ? req.emp.id : null, self ? req.emp.name : null, self ? now : null,
        la, lo, ad, brgy, slaDue, 'field', now, now);
    const id = r.lastInsertRowid;
    const ticket_no = 'TK-' + String(id).padStart(6, '0');
    db.prepare("UPDATE tickets SET ticket_no=?, target_type=?, target_id=?, target_label=?, case_kind='helpdesk', impact='single', urgency=? WHERE id=?")
      .run(ticket_no, targetType, targetId, label, pr === 'urgent' ? 'critical' : pr, id);
    if (self) { try { db.prepare('INSERT OR IGNORE INTO ticket_assignees (ticket_id, employee_id) VALUES (?,?)').run(id, req.emp.id); } catch (_) {} }
    try { require('../lib/support-ops').ensureChecklist(id); } catch (_) {}
    logTicket(id, 'Created by ' + req.emp.name + ' (field)' + (self ? ' — self-assigned' : ''), req.emp.name);
    res.json({ ok: true, id, ticket_no });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Today's Jobs (assigned to this technician) with distance ─────────────────
router.get('/my-tickets', requireEmployee, (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT t.id, t.ticket_no, t.subject, t.description, t.category, t.priority, t.status, t.stage,
             t.address, t.barangay, t.gps_lat, t.gps_lng, t.scheduled_at, t.sla_due, t.created_at,
             t.accepted_at, t.completed_at, t.resolution, t.resolution_code, t.root_cause,
             t.preventive_action, t.repair_minutes, t.qa_status,
             t.assignment_type, t.assigned_employee_id, t.vehicle_id, t.target_type, t.target_label,
             t.client_id, c.name AS client_name, c.contact AS client_contact,
             c.gps_lat AS client_lat, c.gps_lng AS client_lng,
             v.name AS vehicle_name, v.plate AS vehicle_plate, v.type AS vehicle_type
      FROM tickets t LEFT JOIN clients c ON t.client_id=c.id
                     LEFT JOIN vehicles v ON t.vehicle_id=v.id
      WHERE (t.assigned_employee_id=? OR t.id IN (SELECT ticket_id FROM ticket_assignees WHERE employee_id=?))
        AND (t.status NOT IN ('completed','cancelled') OR date(t.completed_at)=date('now','localtime'))
      ORDER BY CASE t.status WHEN 'ongoing' THEN 1 WHEN 'assigned' THEN 2 WHEN 'new' THEN 3 ELSE 4 END,
               CASE WHEN t.status='completed' THEN COALESCE(t.completed_at,t.updated_at,t.created_at) END DESC,
               CASE t.priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 WHEN 'normal' THEN 3 ELSE 4 END,
               t.created_at DESC,t.id DESC`).all(req.emp.id, req.emp.id);
    // Attach the crew (lead + team members) and vehicle so the technician sees who/what is assigned.
    const crewStmt = db.prepare(`
      SELECT e.id, e.name, e.position, e.contact,
             CASE WHEN e.id=? THEN 1 ELSE 0 END AS is_lead
      FROM ticket_assignees ta JOIN employees e ON ta.employee_id=e.id
      WHERE ta.ticket_id=? ORDER BY is_lead DESC, e.name`);
    const materialsStmt = db.prepare(`SELECT item,quantity,unit,notes FROM ticket_materials
      WHERE ticket_id=? ORDER BY id`);
    res.json(rows.map(r => {
      const lat = r.gps_lat != null ? r.gps_lat : r.client_lat, lng = r.gps_lng != null ? r.gps_lng : r.client_lng;
      let crew = [];
      try { crew = crewStmt.all(r.assigned_employee_id, r.id); } catch (_) {}
      // Fall back to the lead alone if no assignee rows exist yet.
      if (!crew.length && r.assigned_employee_id) {
        try { const lead = db.prepare('SELECT id, name, position, contact FROM employees WHERE id=?').get(r.assigned_employee_id); if (lead) crew = [{ ...lead, is_lead: 1 }]; } catch (_) {}
      }
      const vehicle = r.vehicle_id ? { id: r.vehicle_id, name: r.vehicle_name, plate: r.vehicle_plate, type: r.vehicle_type } : null;
      let materials = [];
      if (r.status === 'completed') { try { materials = materialsStmt.all(r.id); } catch (_) {} }
      // 70 of 105 customers have no phone number, so nothing this company sends by SMS —
      // billing reminders, overdue notices, completion notices — ever reaches them. The
      // technician is standing in their house. Ask there.
      let contact_status = 'ok';
      if (!r.client_id) contact_status = 'n/a';                                    // vendo / OSP / internal job
      else if (!String(r.client_contact || '').trim()) contact_status = 'missing';
      else if (!_validMobile(r.client_contact)) contact_status = 'invalid';

      // sla_due was already being sent to the phone and never shown. The admin gets breach
      // alerts; the technician — the only person who can prevent the breach — was told
      // nothing. Same withSla() the admin board uses, so the two can never disagree.
      const withSla = (() => { try { return require('./tickets').withSla; } catch (_) { return null; } })();
      const sla = withSla ? withSla(r) : { sla_status: 'none', sla_minutes: null };

      return { ...r, lat, lng, distance_km: _hav(req.emp.last_lat, req.emp.last_lng, lat, lng), crew, vehicle, materials,
        is_lead: r.assigned_employee_id === req.emp.id, contact_status,
        sla_status: sla.sla_status, sla_minutes: sla.sla_minutes };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const _validMobile = v => { try { const s = require('../lib/sms'); return s.isValidPhMobile(s.normalizeNumber(v)); } catch (_) { return true; } };

/**
 * A technician adds the customer's phone number from the field.
 *
 * Deliberately narrow. They may only touch a customer they are currently assigned to, and
 * only when that customer has no usable number — a technician must never be able to
 * overwrite a working contact, because a typo in the field would silently cut a paying
 * customer off from every billing reminder you send. Correcting a good number stays an
 * office job.
 */
router.post('/client/:id(\\d+)/contact', requireEmployee, (req, res) => {
  try {
    const clientId = +req.params.id;
    // Must be a customer on one of THIS technician's open tickets.
    const linked = db.prepare(`SELECT 1 AS x FROM tickets t WHERE t.client_id=?
      AND (t.assigned_employee_id=? OR t.id IN (SELECT ticket_id FROM ticket_assignees WHERE employee_id=?))
      AND t.status NOT IN ('cancelled')`).get(clientId, req.emp.id, req.emp.id);
    if (!linked) return res.status(403).json({ error: 'You can only add a contact number for a customer on one of your jobs.' });

    const c = db.prepare('SELECT id, name, contact FROM clients WHERE id=?').get(clientId);
    if (!c) return res.status(404).json({ error: 'Customer not found' });
    if (String(c.contact || '').trim() && _validMobile(c.contact)) {
      return res.status(409).json({ error: 'This customer already has a valid number. Ask the office to change it.' });
    }

    const sms = require('../lib/sms');
    const raw = String((req.body && req.body.contact) || '').trim();
    const norm = sms.normalizeNumber(raw);
    if (!sms.isValidPhMobile(norm)) {
      return res.status(400).json({ error: 'Enter a valid PH mobile number (09XXXXXXXXX).' });
    }
    const dupe = db.prepare('SELECT id, name FROM clients WHERE id<>? AND REPLACE(REPLACE(contact," ",""),"-","")=?').get(clientId, norm);

    db.prepare('UPDATE clients SET contact=? WHERE id=?').run(norm, clientId);
    try {
      const before = String(c.contact || '').trim() || '(blank)';
      db.prepare('INSERT INTO ticket_updates (ticket_id, message, author) SELECT t.id, ?, ? FROM tickets t WHERE t.client_id=? AND (t.assigned_employee_id=? OR t.id IN (SELECT ticket_id FROM ticket_assignees WHERE employee_id=?)) AND t.status NOT IN (\'completed\',\'cancelled\') LIMIT 1')
        .run(`Customer contact added in the field: ${before} → ${norm}`, req.emp.name, clientId, req.emp.id, req.emp.id);
    } catch (_) {}

    res.json({ ok: true, contact: norm, was: c.contact || null,
      warning: dupe ? `That number is already on file for ${dupe.name} (#${dupe.id}) — check you have the right customer.` : null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Guard: the ticket must belong to this technician.
function ownTicket(req, res, next) {
  const t = db.prepare(`SELECT id FROM tickets WHERE id=? AND (assigned_employee_id=?
    OR id IN (SELECT ticket_id FROM ticket_assignees WHERE employee_id=?))`).get(req.params.id, req.emp.id, req.emp.id);
  if (!t) return res.status(404).json({ error: 'Not your ticket' });
  next();
}
function logTicket(id, msg, who) {
  try { db.prepare('INSERT INTO ticket_updates (ticket_id, message, author, update_text, updated_by) VALUES (?,?,?,?,?)').run(id, msg, who, msg, who); }
  catch (_) { try { db.prepare('INSERT INTO ticket_updates (ticket_id, message, author) VALUES (?,?,?)').run(id, msg, who); } catch (__) {} }
  try { require('../lib/support-ops').appendEvent(id, { type: 'field_timeline', actor: { type: 'employee', name: who || 'Technician' }, message: msg }); } catch (_) {}
}

// Support Operations data exposed to an assigned technician only. Financial and customer
// administration context remains on the staff API.
router.get('/my-tickets/:id/ops', requireEmployee, ownTicket, (req, res) => {
  try {
    const t = db.prepare(`SELECT id,ticket_no,case_kind,impact,urgency,resolution_code,root_cause,
      preventive_action,warranty_until,parent_ticket_id FROM tickets WHERE id=?`).get(req.params.id);
    const checklist = db.prepare('SELECT * FROM ticket_checklist_items WHERE ticket_id=? ORDER BY position,id').all(req.params.id);
    const required_skills = db.prepare(`SELECT s.id,s.name FROM ticket_required_skills r
      JOIN support_skills s ON s.id=r.skill_id WHERE r.ticket_id=? ORDER BY s.name`).all(req.params.id);
    res.json({ ticket: t, checklist, required_skills });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Explicitly generate the category-specific checklist for older tickets that predate the
// support-operations schema. Keeping this a POST avoids a surprising write on the GET above.
router.post('/my-tickets/:id/checklist/generate', requireEmployee, ownTicket, (req, res) => {
  try {
    const t = db.prepare('SELECT category FROM tickets WHERE id=?').get(req.params.id);
    const items = require('../lib/support-ops').ensureChecklist(req.params.id, t && t.category || 'other');
    require('../lib/support-ops').appendEvent(req.params.id, { type: 'checklist_generated', actor: { type: 'employee', id: req.emp.id, name: req.emp.name }, message: 'Field checklist generated', payload: { count: items.length } });
    res.json({ items });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.patch('/my-tickets/:id/checklist/:itemId', requireEmployee, ownTicket, (req, res) => {
  try {
    const complete = req.body && (req.body.completed === true || req.body.completed === 1);
    const out = db.prepare(`UPDATE ticket_checklist_items SET completed=?,completed_by=?,completed_at=?,notes=COALESCE(?,notes)
      WHERE id=? AND ticket_id=?`).run(complete ? 1 : 0, complete ? req.emp.name : null, complete ? localDateTimeStr() : null,
      req.body && req.body.notes || null, req.params.itemId, req.params.id);
    if (!out.changes) return res.status(404).json({ error: 'Checklist item not found' });
    require('../lib/support-ops').appendEvent(req.params.id, { type: 'checklist', actor: { type: 'employee', id: req.emp.id, name: req.emp.name }, message: complete ? 'Field checklist item completed' : 'Field checklist item reopened', payload: { item_id: +req.params.itemId, completed: complete } });
    res.json({ ok: true, completed: complete });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

router.put('/my-tickets/:id/diagnosis', requireEmployee, ownTicket, (req, res) => {
  try {
    const b = req.body || {};
    db.prepare(`UPDATE tickets SET resolution_code=COALESCE(?,resolution_code),root_cause=COALESCE(?,root_cause),
      preventive_action=COALESCE(?,preventive_action),updated_at=? WHERE id=?`)
      .run(b.resolution_code || null, b.root_cause || null, b.preventive_action || null, localDateTimeStr(), req.params.id);
    require('../lib/support-ops').appendEvent(req.params.id, { type: 'field_diagnosis', actor: { type: 'employee', id: req.emp.id, name: req.emp.name }, message: b.root_cause || b.resolution_code || 'Diagnosis updated', payload: { resolution_code: b.resolution_code || null, root_cause: b.root_cause || null, preventive_action: b.preventive_action || null } });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Stage buttons: Accept → On The Way → Arrived → Repairing → Completed
router.post('/my-tickets/:id/stage', requireEmployee, ownTicket, (req, res) => {
  try {
    const b = req.body || {};
    // Accountability gate: completing a job requires proof (photo) and, per policy, on-site GPS.
    if (b.stage === 'completed') {
      // Six of six completed tickets had no record of the repair. A photo proves someone was
      // there; it does not say what they fixed. The next technician at that address, and the
      // customer who calls back in a week, both need this sentence.
      const resolution = String(b.resolution || '').trim();
      if (resolution.length < 3) return res.status(400).json({ error: 'Describe what you did before completing (a few words is enough).' });

      // A GPS fix captured at the moment of completing counts toward the on-site check even
      // if the once-a-minute duty watch hasn't logged a nearby point yet. Recorded only while
      // on duty, same rule as POST /location.
      _recordFieldFix(req.emp.id, b.gps_lat, b.gps_lng, b.gps_accuracy);

      const gate = require('./tickets').gateTechnicianCompletion(req.params.id, req.emp.id, { override_reason: b.gps_override_reason, actor: req.emp.name });
      if (gate.error) return res.status(gate.code || 400).json({ error: gate.error, needs_gps: gate.needs_gps, too_far: gate.too_far, distance: gate.distance });

      const r = require('./tickets').applyStage(req.params.id, 'completed', req.emp.name, { resolution });
      if (r.error) return res.status(r.code || 500).json({ error: r.error });
      return res.json({ ...r, site_verified: gate.site_verified, distance_m: gate.distance, gps_overridden: gate.gps_overridden });
    }
    const r = require('./tickets').applyStage(req.params.id, b.stage, req.emp.name);
    if (r.error) return res.status(r.code || 500).json({ error: r.error });
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
/**
 * Legacy: direct status set (kept for compatibility) — maps to the 5-state model.
 *
 * This used to UPDATE the row itself, bypassing applyStatus entirely. That meant a
 * completion through this path set no repair_minutes, sent the customer no completion
 * notice, asked for no rating, and — with today's changes — skipped the idempotency key.
 * Two ways to complete a ticket, one of them silently doing less. It delegates now.
 */
router.post('/my-tickets/:id/status', requireEmployee, ownTicket, (req, res) => {
  try {
    const b = req.body || {};
    let status = b.status;
    const map = { open: 'new', 'in-progress': 'ongoing', resolved: 'completed' };
    status = map[status] || status;
    if (!['new', 'assigned', 'ongoing', 'completed', 'cancelled'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
    const done = status === 'completed';
    if (done) {
      const resolution = String(b.resolution || '').trim();
      if (resolution.length < 3) return res.status(400).json({ error: 'Describe what you did before completing (a few words is enough).' });
      _recordFieldFix(req.emp.id, b.gps_lat, b.gps_lng, b.gps_accuracy);
      const gate = require('./tickets').gateTechnicianCompletion(req.params.id, req.emp.id, { override_reason: b.gps_override_reason, actor: req.emp.name });
      if (gate.error) return res.status(gate.code || 400).json({ error: gate.error, needs_gps: gate.needs_gps, too_far: gate.too_far, distance: gate.distance });
      const r = require('./tickets').applyStage(req.params.id, 'completed', req.emp.name, { resolution });
      if (r.error) return res.status(r.code || 500).json({ error: r.error });
      return res.json({ ok: true, ...r });
    }
    db.prepare("UPDATE tickets SET status=?, updated_at=datetime('now','localtime') WHERE id=?").run(status, req.params.id);
    logTicket(req.params.id, 'Status → ' + status + ' (field)', req.emp.name);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Log materials used, from the field.
router.post('/my-tickets/:id/materials', requireEmployee, ownTicket, (req, res) => {
  try {
    const b = req.body || {};
    if (!b.item_id && !(b.item && String(b.item).trim())) return res.status(400).json({ error: 'Pick an item or enter a name' });
    // Custody model: draw from THIS technician's issued stock; stamp their id.
    const r = require('./tickets').logMaterialUsed(req.params.id, { item_id: b.item_id, item: b.item && String(b.item).trim(), quantity: b.quantity, unit: b.unit, notes: b.notes, client_id: b.client_id, logged_by: req.emp.name, technician_id: req.emp.id });
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// The technician's own on-hand issued stock (what they carry) for the field picker.
router.get('/my/stock', requireEmployee, (req, res) => {
  try { res.json(require('./tickets').technicianStock(req.emp.id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
/* Record stock the technician used in the field for a subscriber or vendo machine, straight from
 * My Stock — no ticket needed. Draws down their custody and traces where it went, so the parts a
 * technician carries stop vanishing into an untraced pile. Own stock only: technician_id is forced
 * to the signed-in employee, never taken from the body. */
router.post('/my/stock/use', requireEmployee, (req, res) => {
  try {
    const b = req.body || {};
    const r = require('./tickets').recordDirectUsage({
      technician_id: req.emp.id, item_id: b.item_id, quantity: b.quantity,
      client_id: b.client_id, vendo_machine_id: b.vendo_machine_id, notes: b.notes, logged_by: req.emp.name,
    });
    res.json({ ok: true, ...r });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// Client lookup for the My Stock "used for" picker (subscriber search).
router.get('/clients-lite', requireEmployee, (req, res) => {
  try {
    const q = '%' + String(req.query.q || '').trim() + '%';
    res.json(db.prepare(`SELECT id, name, address FROM clients WHERE status='active' AND (name LIKE ? OR address LIKE ?) ORDER BY name LIMIT 40`).all(q, q));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Network Monitor for field staff. The monitoring module owns the live-state rules and returns
// a purpose-built safe projection: no subscriber names, contacts, IP/MAC/GPS, config or actions.
router.get('/network-monitor', requireEmployee, (req, res) => {
  try { res.json(require('./monitoring').employeeSnapshot()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Collection-run list: every active machine with last-collected (approved sessions AND the
// collector's own pending submissions), days-overdue, live status, and full fields so the
// field log form can be prefilled. The client sorts by overdue + nearest using device GPS.
router.get('/my/vendo-run', requireEmployee, (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT m.id, m.name, m.group_name, m.location, m.address, m.gps_lat, m.gps_lng, m.gps_approx,
             m.network_device_id, m.mac,
             m.coin_value, m.electric_fee, m.partner_name, m.partner_contact, m.partner_share_pct,
             (SELECT MAX(t) FROM (
                SELECT MAX(start_time) t FROM vendo_sessions   WHERE machine_id=m.id
                UNION ALL
                SELECT MAX(submitted_at) t FROM vendo_sales_pending WHERE machine_id=m.id AND status IN ('pending','approved')
             )) AS last_collected
      FROM vendo_machines m
      WHERE COALESCE(m.status,'active')='active'`).all();
    // Resolve live state by the stable import link first, then canonical MAC, then a unique name.
    // The old exact-MAC join missed linked machines whenever one side used '-' and the other ':'.
    const devices = db.prepare("SELECT id,name,mac,status,last_up FROM network_devices WHERE type='vendo'").all();
    const byId = new Map(), byMac = new Map(), byName = new Map();
    const macKey = value => String(value || '').toUpperCase().replace(/[^0-9A-F]/g, '');
    const nameKey = value => String(value || '').trim().toLowerCase();
    const addUnique = (map, key, row) => { if (!key) return; map.set(key, map.has(key) ? null : row); };
    for (const d of devices) {
      byId.set(d.id, d);
      addUnique(byMac, macKey(d.mac), d);
      addUnique(byName, nameKey(d.name), d);
    }
    const today = localDateStr();
    for (const r of rows) {
      const device = byId.get(r.network_device_id) || byMac.get(macKey(r.mac)) || byName.get(nameKey(r.name)) || null;
      r.location = r.location || r.address || null;
      r.monitoring_linked = !!device;
      r.live_status = device ? device.status : null;
      r.live_last_up = device ? device.last_up : null;
      const collectedMs = r.last_collected ? new Date(String(r.last_collected).replace(' ', 'T')).getTime() : NaN;
      r.days_since = Number.isFinite(collectedMs) ? Math.max(0, Math.floor((Date.now() - collectedMs) / 86400000)) : null;
      r.collected_today = r.last_collected ? String(r.last_collected).slice(0, 10) === today : false;
      delete r.address; delete r.network_device_id; delete r.mac;
    }
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ── Vendo sales logging (employee logs collection → admin approves before posting) ──
router.get('/vendo-machines', requireEmployee, (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    let sql = `SELECT id, name, address, location, group_name, coin_value, electric_fee, mac, esp_hw_id,
                      partner_name, partner_contact, partner_share_pct
                 FROM vendo_machines
                WHERE COALESCE(status,'active')='active'`;
    const p = [];
    if (q) {
      sql += ` AND (CAST(id AS TEXT) LIKE ? OR name LIKE ? OR address LIKE ? OR location LIKE ?
                    OR group_name LIKE ? OR partner_name LIKE ? OR partner_contact LIKE ?
                    OR mac LIKE ? OR esp_hw_id LIKE ?)`;
      const l = '%' + q + '%';
      p.push(l, l, l, l, l, l, l, l, l);
    }
    // The employee portal filters this list locally while typing. Keep one bounded response,
    // but do not silently hide machines once an operator grows beyond the old 300-row cap.
    sql += ' ORDER BY name COLLATE NOCASE LIMIT 1000';
    res.json(db.prepare(sql).all(...p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Submit a sale for approval. Calculates share for display but does NOT post to the ledger.
router.post('/vendo-sales', requireEmployee, (req, res) => {
  try {
    const b = req.body || {};
    const machine_id = b.machine_id ? Number(b.machine_id) : null;
    if (!machine_id) return res.status(400).json({ error: 'Select a vendo machine' });
    const m = db.prepare('SELECT id, name, electric_fee, partner_share_pct FROM vendo_machines WHERE id=?').get(machine_id);
    if (!m) return res.status(404).json({ error: 'Machine not found' });
    const coins_in = (b.coins_in != null && b.coins_in !== '') ? +b.coins_in : 0;
    if (!(coins_in > 0)) return res.status(400).json({ error: 'Enter the collection amount (coins in)' });
    // Once-a-month guard (soft): collections are monthly, so warn — but do not block — if this
    // machine was already logged this calendar month. The collector confirms to submit anyway.
    if (!b.confirm) {
      const dup = db.prepare(`SELECT employee_name, submitted_at FROM vendo_sales_pending
          WHERE machine_id=? AND status IN ('pending','approved')
            AND strftime('%Y-%m', submitted_at)=strftime('%Y-%m','now','localtime')
          ORDER BY submitted_at DESC LIMIT 1`).get(machine_id);
      if (dup) {
        return res.json({ ok: false, needs_confirm: true,
          warning: `${m.name} was already logged this month — on ${String(dup.submitted_at).slice(0, 10)} by ${dup.employee_name || 'someone'}. Log another collection anyway?` });
      }
    }
    const coins_out = (b.coins_out != null && b.coins_out !== '') ? +b.coins_out : 0;
    const expenses = (b.expenses != null && b.expenses !== '') ? +b.expenses : 0;
    if (!Number.isFinite(coins_in) || !Number.isFinite(coins_out) || !Number.isFinite(expenses)) {
      return res.status(400).json({ error: 'Collection amounts must be valid numbers' });
    }
    if (coins_out < 0 || expenses < 0) return res.status(400).json({ error: 'Change out and expenses cannot be negative' });
    const now = localDateTimeStr();
    // Field extras: the collector's GPS fix + fresh seller contact (applied to the machine on approval).
    const lat = (b.gps_lat != null && b.gps_lat !== '' && isFinite(+b.gps_lat)) ? +b.gps_lat : null;
    const lng = (b.gps_lng != null && b.gps_lng !== '' && isFinite(+b.gps_lng)) ? +b.gps_lng : null;
    const contact = b.partner_contact ? String(b.partner_contact).trim().slice(0, 30) : null;

    /* How the partner was compensated for THIS collection — the two are mutually exclusive:
     *   'electric' → an electric fee comes off the top before the % split (cash)
     *   'voucher'  → no electric fee; the host was given free vouchers instead (in-kind)
     * Default is the machine's standing arrangement (a fee, if it has one). An unrecognised
     * value is rejected rather than stored — a typo must not silently become 'electric' and
     * quietly change what a partner is paid. */
    const compRaw = b.partner_comp == null || b.partner_comp === '' ? null : String(b.partner_comp).trim().toLowerCase();
    if (compRaw && !['electric', 'voucher'].includes(compRaw)) {
      return res.status(400).json({ error: "partner_comp must be 'electric' or 'voucher'" });
    }
    const comp = compRaw || ((+m.electric_fee || 0) > 0 ? 'electric' : 'electric');
    let electric_fee;
    if (comp === 'voucher') {
      electric_fee = 0;                                     // in-kind: nothing comes off the top
    } else if (b.electric_fee != null && b.electric_fee !== '') {
      const ef = +b.electric_fee;
      if (!isFinite(ef) || ef < 0) return res.status(400).json({ error: 'Electric fee must be 0 or more' });
      electric_fee = +ef.toFixed(2);
    } else {
      electric_fee = +(+m.electric_fee || 0).toFixed(2);    // the machine's standing fee
    }
    const voucher_note = comp === 'voucher' && b.voucher_note ? String(b.voucher_note).trim().slice(0, 200) : null;

    const r = db.prepare(`INSERT INTO vendo_sales_pending
        (machine_id, employee_id, employee_name, coins_in, coins_out, expenses, notes, photo_data, status, submitted_at, gps_lat, gps_lng, partner_contact, electric_fee, partner_comp, voucher_note)
      VALUES (?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?)`)
      .run(machine_id, req.emp.id, req.emp.name, coins_in, coins_out, expenses,
        b.notes ? String(b.notes).trim() : null, b.photo_data || null, now, lat, lng, contact,
        electric_fee, comp, voucher_note);
    const share = require('./vendo').computeVendoShare({ coins_in, coins_out, expenses, electric_fee, partner_share_pct: m.partner_share_pct });
    res.json({ ok: true, id: r.lastInsertRowid, share, partner_comp: comp, electric_fee });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// This employee's own submissions (pending / approved / rejected) with the share breakdown.
router.get('/vendo-sales', requireEmployee, (req, res) => {
  try {
    // The collector's own electric fee wins over the machine's standing one; NULL falls back.
    const rows = db.prepare(`
      SELECT p.id, p.machine_id, p.coins_in, p.coins_out, p.expenses, p.notes, p.status,
             p.submitted_at, p.reviewed_by, p.reviewed_at, p.reject_reason,
             p.partner_comp, p.voucher_note,
             m.name AS machine_name, m.group_name, m.partner_share_pct, m.partner_name,
             COALESCE(p.electric_fee, m.electric_fee) AS electric_fee
      FROM vendo_sales_pending p LEFT JOIN vendo_machines m ON p.machine_id=m.id
      WHERE p.employee_id=? ORDER BY p.submitted_at DESC LIMIT 200`).all(req.emp.id);
    const calc = require('./vendo').computeVendoShare;
    res.json(rows.map(r => ({ ...r, share: calc(r) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Fiber Plant field survey ────────────────────────────────────────────────
// The employee app writes to the same canonical asset/attachment tables used
// by Fiber Plant.  `survey_client_key` makes an offline replay idempotent: a
// phone may POST the same capture twice after a weak connection, but it can
// never create two physical poles.
for (const stmt of [
  "ALTER TABLE network_assets ADD COLUMN municipality TEXT",
  "ALTER TABLE network_assets ADD COLUMN route_group TEXT",
  "ALTER TABLE network_assets ADD COLUMN gps_accuracy_m REAL",
  "ALTER TABLE network_assets ADD COLUMN gps_source TEXT",
  "ALTER TABLE network_assets ADD COLUMN condition TEXT",
  "ALTER TABLE network_assets ADD COLUMN pole_material TEXT",
  "ALTER TABLE network_assets ADD COLUMN pole_height_m REAL",
  "ALTER TABLE network_assets ADD COLUMN surveyed_at TEXT",
  "ALTER TABLE network_assets ADD COLUMN surveyed_by TEXT",
  "ALTER TABLE network_assets ADD COLUMN photo_url TEXT",
  "ALTER TABLE network_assets ADD COLUMN survey_client_key TEXT",
  "ALTER TABLE network_assets ADD COLUMN surveyed_by_employee_id INTEGER",
  "ALTER TABLE network_assets ADD COLUMN power_line_present INTEGER",
  "ALTER TABLE network_assets ADD COLUMN power_wire_type TEXT",
  "ALTER TABLE network_assets ADD COLUMN power_wire_count INTEGER",
  "ALTER TABLE network_assets ADD COLUMN power_height_m REAL",
  "ALTER TABLE network_assets ADD COLUMN coop_pole_no TEXT",
  "ALTER TABLE network_assets ADD COLUMN voltage_class TEXT",
  "ALTER TABLE network_assets ADD COLUMN transformer_present INTEGER",
  "ALTER TABLE network_assets ADD COLUMN guy_wire_present INTEGER",
  "ALTER TABLE network_assets ADD COLUMN other_attachers TEXT",
  "ALTER TABLE network_assets ADD COLUMN road_crossing INTEGER",
  "ALTER TABLE network_assets ADD COLUMN make_ready_action TEXT",
  "ALTER TABLE network_assets ADD COLUMN engineering_status TEXT",
  "ALTER TABLE network_assets ADD COLUMN coop_review_status TEXT",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_network_assets_survey_key ON network_assets(survey_client_key) WHERE survey_client_key IS NOT NULL",
]) { try { db.exec(stmt); } catch (_) {} }

function empSurveyNumber(v) {
  return v == null || v === '' || !Number.isFinite(+v) ? null : +v;
}
function empSurveyPole(id) {
  const pole = db.prepare(`SELECT a.*,
      (SELECT label FROM network_assets up WHERE up.id=a.parent_id) upstream_label,
      (SELECT COUNT(*) FROM pole_attachments x WHERE x.pole_id=a.id) attachment_count,
      (SELECT COUNT(*) FROM network_asset_photos p WHERE p.asset_id=a.id) photo_count
    FROM network_assets a WHERE a.id=? AND a.type='pole'`).get(id);
  if (!pole) return null;
  pole.attachments = db.prepare('SELECT * FROM pole_attachments WHERE pole_id=? ORDER BY id').all(id);
  pole.photos = db.prepare('SELECT * FROM network_asset_photos WHERE asset_id=? ORDER BY id DESC').all(id);
  return pole;
}
function empSurveyRows(req) {
  return db.prepare(`SELECT a.*,
      (SELECT label FROM network_assets up WHERE up.id=a.parent_id) upstream_label,
      (SELECT COUNT(*) FROM pole_attachments x WHERE x.pole_id=a.id) attachment_count,
      (SELECT COUNT(*) FROM network_asset_photos p WHERE p.asset_id=a.id) photo_count,
      (SELECT cable_code FROM pole_attachments x WHERE x.pole_id=a.id ORDER BY x.id LIMIT 1) cable_code,
      (SELECT cable_type FROM pole_attachments x WHERE x.pole_id=a.id ORDER BY x.id LIMIT 1) survey_cable_type,
      (SELECT core_count FROM pole_attachments x WHERE x.pole_id=a.id ORDER BY x.id LIMIT 1) attachment_core_count,
      (SELECT status FROM pole_attachments x WHERE x.pole_id=a.id ORDER BY x.id LIMIT 1) attachment_status,
      (SELECT attachment_height_m FROM pole_attachments x WHERE x.pole_id=a.id ORDER BY x.id LIMIT 1) attachment_height_m,
      (SELECT ground_clearance_m FROM pole_attachments x WHERE x.pole_id=a.id ORDER BY x.id LIMIT 1) ground_clearance_m
    FROM network_assets a WHERE a.type='pole'
    ORDER BY COALESCE(a.surveyed_at,a.created_at) DESC, a.id DESC`).all();
}

router.get('/pole-surveys', requireEmployee, (req, res) => {
  try {
    const poles = empSurveyRows(req);
    res.json({ poles, summary: {
      total: poles.length,
      mapped: poles.filter(p => p.gps_lat != null && p.gps_lng != null).length,
      mine: poles.filter(p => +p.surveyed_by_employee_id === +req.emp.id).length,
      needs_attention: poles.filter(p => ['needs-repair', 'unsafe'].includes(p.condition)).length,
    }});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/pole-surveys/:id(\\d+)', requireEmployee, (req, res) => {
  try {
    const pole = empSurveyPole(req.params.id);
    if (!pole) return res.status(404).json({ error: 'Pole not found' });
    res.json(pole);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/pole-surveys-map', requireEmployee, (req, res) => {
  try {
    const poles = empSurveyRows(req).filter(p => p.gps_lat != null && p.gps_lng != null);
    const byId = new Map(poles.map(p => [+p.id, p]));
    const spans = poles.filter(p => p.parent_id && byId.has(+p.parent_id)).map(p => {
      const from = byId.get(+p.parent_id);
      const cable = db.prepare('SELECT * FROM pole_attachments WHERE pole_id=? ORDER BY id LIMIT 1').get(p.id) || null;
      return { from_id: from.id, to_id: p.id, from_label: from.label, to_label: p.label,
        length_m: _distM(from.gps_lat, from.gps_lng, p.gps_lat, p.gps_lng), cable };
    });
    res.json({ poles, spans, generated_at: localDateTimeStr() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/pole-surveys', requireEmployee, (req, res) => {
  let storedPhoto = null;
  try {
    const b = req.body || {};
    const label = String(b.label || '').trim().slice(0, 100);
    const clientKey = String(b.client_key || '').trim().slice(0, 120);
    const lat = empSurveyNumber(b.gps_lat), lng = empSurveyNumber(b.gps_lng);
    if (!label) return res.status(400).json({ error: 'Pole code / label is required' });
    if (!clientKey) return res.status(400).json({ error: 'Survey submission key is required' });
    const duplicate = db.prepare("SELECT id FROM network_assets WHERE survey_client_key=? AND type='pole'").get(clientKey);
    if (duplicate) return res.json({ ok: true, duplicate: true, pole: empSurveyPole(duplicate.id) });
    if (!String(b.municipality || '').trim() || !String(b.barangay || '').trim()) {
      return res.status(400).json({ error: 'Municipality / city and barangay are required' });
    }
    if (lat == null || lng == null || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return res.status(400).json({ error: 'A valid GPS fix is required' });
    }
    if (!b.photo_data || !String(b.photo_data).startsWith('data:image/')) {
      return res.status(400).json({ error: 'A pole photo is required' });
    }
    const parentId = b.parent_id ? +b.parent_id : null;
    if (parentId && !db.prepare("SELECT id FROM network_assets WHERE id=? AND type='pole'").get(parentId)) {
      return res.status(400).json({ error: 'Upstream pole does not exist' });
    }
    const routeGroup = String(b.route_group || '').trim().slice(0,120) || (parentId && db.prepare("SELECT route_group FROM network_assets WHERE id=? AND type='pole'").get(parentId)?.route_group) || null;
    storedPhoto = imageStore.save(b.photo_data, 'osp', { allowed: imageStore.IMAGE_MIMES, maxBytes: 8 * 1024 * 1024 });
    const capturedAt = String(b.captured_at || localDateTimeStr()).slice(0, 30);
    const condition = ['good','fair','needs-repair','unsafe'].includes(b.condition) ? b.condition : 'good';
    const save = db.transaction(() => {
      const result = db.prepare(`INSERT INTO network_assets
        (type,label,gps_lat,gps_lng,gps_accuracy_m,gps_source,status,owner,parent_id,municipality,route_group,barangay,location_name,technician,installed_date,
         condition,pole_material,pole_height_m,power_line_present,power_wire_type,power_wire_count,power_height_m,
         surveyed_at,surveyed_by,surveyed_by_employee_id,notes,photo_url,survey_client_key)
        VALUES ('pole', ?, ?, ?, ?, ?, 'installed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` ).run(
          label, lat, lng, empSurveyNumber(b.gps_accuracy_m), String(b.gps_source || 'phone-live').slice(0,40),
          String(b.owner || '').trim().slice(0,100) || null, parentId,
          String(b.municipality || '').trim().slice(0,120) || null,
          routeGroup,
          String(b.barangay || '').trim().slice(0,120) || null,
          String(b.location_name || '').trim().slice(0,180) || null, req.emp.name, localDateStr(), condition,
          String(b.pole_material || '').trim().slice(0,60) || null, empSurveyNumber(b.pole_height_m),
          b.power_line_present === false ? 0 : (b.power_line_present === true ? 1 : null),
          String(b.power_wire_type || '').trim().slice(0,80) || null, Math.max(0,Math.floor(+b.power_wire_count||0))||null,
          empSurveyNumber(b.power_height_m), capturedAt,
          req.emp.name, req.emp.id, String(b.notes || '').trim().slice(0,1000) || null, storedPhoto, clientKey);
      const poleId = Number(result.lastInsertRowid);
      db.prepare(`UPDATE network_assets SET coop_pole_no=?,voltage_class=?,transformer_present=?,guy_wire_present=?,
        other_attachers=?,road_crossing=?,make_ready_action=?,engineering_status='pending',coop_review_status='not-submitted'
        WHERE id=?`).run(
          String(b.coop_pole_no || '').trim().slice(0,80) || null,
          String(b.voltage_class || '').trim().slice(0,60) || null,
          b.transformer_present === true ? 1 : (b.transformer_present === false ? 0 : null),
          b.guy_wire_present === true ? 1 : (b.guy_wire_present === false ? 0 : null),
          String(b.other_attachers || '').trim().slice(0,300) || null,
          b.road_crossing === true ? 1 : (b.road_crossing === false ? 0 : null),
          String(b.make_ready_action || '').trim().slice(0,600) || null, poleId);
      db.prepare(`INSERT INTO network_asset_photos (asset_id,kind,caption,url,gps_lat,gps_lng,captured_at,gps_accuracy_m,gps_source,location_label,watermarked)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(poleId, 'survey', String(b.photo_caption || 'Mobile pole survey').slice(0,180), storedPhoto, lat, lng, capturedAt,
          empSurveyNumber(b.gps_accuracy_m), String(b.gps_source || 'phone-live').slice(0,40), String(b.location_name || '').trim().slice(0,180) || null, 1);
      const a = b.attachment || {};
      if (String(a.cable_code || '').trim()) db.prepare(`INSERT INTO pole_attachments
        (pole_id,cable_code,cable_type,core_count,attachment_height_m,ground_clearance_m,side,bearing_deg,status,notes)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(poleId, String(a.cable_code).trim().slice(0,100),
          String(a.cable_type || 'ADSS').slice(0,40), Math.max(0,+a.core_count||0), empSurveyNumber(a.attachment_height_m),
          empSurveyNumber(a.ground_clearance_m), String(a.side || '').slice(0,30)||null, empSurveyNumber(a.bearing_deg),
          a.status === 'installed' ? 'installed' : 'planned', String(a.notes || '').slice(0,300)||null);
      return poleId;
    });
    const poleId = save();
    res.json({ ok: true, pole: empSurveyPole(poleId) });
  } catch (e) {
    // A second replay may win the unique-key race between the initial check and
    // INSERT. Return that committed pole as success and discard this extra photo.
    const key = String((req.body && req.body.client_key) || '').trim().slice(0,120);
    const existing = key ? db.prepare("SELECT id FROM network_assets WHERE survey_client_key=? AND type='pole'").get(key) : null;
    if (storedPhoto) imageStore.remove(storedPhoto);
    if (existing) return res.json({ ok: true, duplicate: true, pole: empSurveyPole(existing.id) });
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

router.post('/my-tickets/:id/note', requireEmployee, ownTicket, (req, res) => {
  try {
    const msg = req.body && req.body.message;
    if (!msg) return res.status(400).json({ error: 'message required' });
    logTicket(req.params.id, msg, req.emp.name);
    db.prepare("UPDATE tickets SET updated_at=datetime('now','localtime') WHERE id=?").run(req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/my-tickets/:id/photo', requireEmployee, ownTicket, (req, res) => {
  try {
    const { data, caption, kind } = req.body || {};
    const m = (req.body && req.body.meta) || {};
    if (!data || !String(data).startsWith('data:')) return res.status(400).json({ error: 'Attach an image' });
    const stored = imageStore.save(data, 'tickets', { allowed: imageStore.IMAGE_MIMES, maxBytes: 7 * 1024 * 1024 });
    db.prepare('INSERT INTO ticket_photos (ticket_id, kind, caption, data, captured_at, gps_lat, gps_lng, gps_accuracy_m, gps_source, location_label, watermarked) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(req.params.id, ['before', 'after', 'photo', 'signature'].includes(kind) ? kind : 'photo', caption || null, stored,
        m.captured_at || null, m.gps_lat == null ? null : +m.gps_lat, m.gps_lng == null ? null : +m.gps_lng,
        m.gps_accuracy_m == null ? null : +m.gps_accuracy_m, m.gps_source || null, m.location_label || null, m.watermarked ? 1 : 0);
    logTicket(req.params.id, 'Field photo added' + (kind && kind !== 'photo' ? ' (' + kind + ')' : ''), req.emp.name);
    res.json({ ok: true });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

// ── Attendance / DTR ─────────────────────────────────────────────────────────
router.get('/attendance', requireEmployee, (req, res) => {
  const month = req.query.month || localMonthStr();
  const rows = db.prepare("SELECT date,status,time_in,time_out,hours_worked,overtime_hours,late_minutes,undertime_minutes,notes FROM attendance WHERE employee_id=? AND strftime('%Y-%m',date)=? ORDER BY date").all(req.emp.id, month);
  const sum = { present: 0, late: 0, absent: 0, leave: 0, halfday: 0, holiday: 0, hours: 0, ot: 0, late_min: 0 };
  for (const r of rows) {
    if (sum[r.status] != null) sum[r.status]++;
    sum.hours += r.hours_worked || 0; sum.ot += r.overtime_hours || 0; sum.late_min += r.late_minutes || 0;
  }
  sum.hours = f2(sum.hours); sum.ot = f2(sum.ot);
  res.json({ month, rows, summary: sum });
});

// ── Payslips ─────────────────────────────────────────────────────────────────
router.get('/payslips', requireEmployee, (req, res) => {
  const rows = db.prepare(`SELECT pe.*, e.employment_type, pp.name AS period_name, pp.period_start AS start_date, pp.period_end AS end_date, pp.status AS period_status, pp.pay_date
    FROM payroll_entries pe JOIN payroll_periods pp ON pp.id=pe.period_id JOIN employees e ON e.id=pe.employee_id
    WHERE pe.employee_id=? ORDER BY pp.period_start DESC, pe.id DESC`).all(req.emp.id);
  res.json(rows);
});
router.get('/payslip/:periodId', requireEmployee, (req, res) => {
  const row = db.prepare(`SELECT pe.*, e.employment_type, pp.name AS period_name, pp.period_start AS start_date, pp.period_end AS end_date, pp.status AS period_status, pp.pay_date
    FROM payroll_entries pe JOIN payroll_periods pp ON pp.id=pe.period_id JOIN employees e ON e.id=pe.employee_id
    WHERE pe.employee_id=? AND pe.period_id=?`).get(req.emp.id, req.params.periodId);
  if (!row) return res.status(404).json({ error: 'Payslip not found' });
  res.json(row);
});

// ── Government contributions (SSS / PhilHealth / Pag-IBIG) ────────────────────
router.get('/contributions', requireEmployee, (req, res) => {
  const e = req.emp;
  const rows = db.prepare(`SELECT pp.name AS period_name, pp.period_start AS start_date,
      pe.sss_employee, pe.philhealth_employee, pe.pagibig_employee, pe.withholding_tax
    FROM payroll_entries pe JOIN payroll_periods pp ON pp.id=pe.period_id
    WHERE pe.employee_id=? ORDER BY pp.period_start DESC`).all(e.id);
  const totals = rows.reduce((t, r) => ({
    sss: t.sss + (r.sss_employee || 0), philhealth: t.philhealth + (r.philhealth_employee || 0),
    pagibig: t.pagibig + (r.pagibig_employee || 0), tax: t.tax + (r.withholding_tax || 0),
  }), { sss: 0, philhealth: 0, pagibig: 0, tax: 0 });
  for (const k in totals) totals[k] = f2(totals[k]);
  res.json({
    numbers: { sss_no: e.sss_no || '', philhealth_no: e.philhealth_no || '', pagibig_no: e.pagibig_no || '', tin: e.tin || '' },
    totals, history: rows,
  });
});

// ── Leave requests ───────────────────────────────────────────────────────────
router.get('/leave', requireEmployee, (req, res) => {
  const requests = db.prepare('SELECT * FROM leave_requests WHERE employee_id=? ORDER BY created_at DESC').all(req.emp.id);
  const year = Number(localDateStr().slice(0, 4));
  const row = db.prepare('SELECT vl_balance,sl_balance,vl_used,sl_used FROM leave_balances WHERE employee_id=? AND year=?').get(req.emp.id, year) || {};
  const vl = leavePolicy.credit(db, req.emp.id, year, 'vl');
  const sl = leavePolicy.credit(db, req.emp.id, year, 'sl');
  const bal = { year, vl_balance: Number(row.vl_balance || 0), sl_balance: Number(row.sl_balance || 0),
    vl_used: Number(row.vl_used || 0), sl_used: Number(row.sl_used || 0),
    vl_pending: vl.pending, sl_pending: sl.pending,
    vl_available: vl.available, sl_available: sl.available };
  res.json({ requests, balance: bal });
});
router.post('/leave', requireEmployee, (req, res) => {
  const { leave_type, start_date, end_date, reason } = req.body || {};
  if (!leave_type || !start_date || !end_date) return res.status(400).json({ error: 'Type, start and end date are required' });
  const kind = leavePolicy.classify(leave_type);
  if (!kind) return res.status(400).json({ error: 'Leave type must be Vacation, Sick, Emergency, or Unpaid' });
  if (!leavePolicy.validDate(start_date) || !leavePolicy.validDate(end_date) || end_date < start_date)
    return res.status(400).json({ error: 'Start and end must be a valid date range' });
  const year = Number(String(start_date).slice(0, 4));
  if (String(end_date).slice(0, 4) !== String(year))
    return res.status(400).json({ error: 'A leave request cannot cross calendar years. File one request for each year.' });
  /* Filing windows (Employee Policy). Vacation is planned, so it can require notice;
   * sick leave is by nature retroactive but can be capped; Emergency and Unpaid are
   * deliberately exempt — an emergency with a notice requirement is not an emergency. */
  const pol = _filingPolicy();
  const lt = kind.normalized.toUpperCase();
  const startsIn = _daysFromToday(start_date);
  if ((lt === 'VL' || lt.includes('VACATION')) && pol.vl_notice_days > 0 && startsIn < pol.vl_notice_days) {
    return res.status(400).json({ error: `Vacation leave needs at least ${pol.vl_notice_days} day(s) advance notice. For something urgent, file it as Emergency instead.` });
  }
  if ((lt === 'SL' || lt.includes('SICK')) && pol.sl_retro_days > 0 && startsIn < -pol.sl_retro_days) {
    return res.status(400).json({ error: `Sick leave can be backdated at most ${pol.sl_retro_days} day(s). Ask the office to file older sick leave with your medical certificate.` });
  }
  const dates = leavePolicy.workdays(db, req.emp.id, start_date, end_date);
  if (!dates.length) return res.status(400).json({ error: 'That range contains no scheduled workdays. Rest days and holidays do not consume leave.' });
  const overlap = db.prepare(`SELECT id FROM leave_requests WHERE employee_id=?
    AND status IN ('pending','approved') AND start_date<=? AND end_date>=? LIMIT 1`)
    .get(req.emp.id, end_date, start_date);
  if (overlap) return res.status(409).json({ error: 'You already have a pending or approved leave request covering part of this date range.' });

  let id, availableAfter = null;
  try {
    db.transaction(() => {
      if (kind.paid) {
        const credits = leavePolicy.credit(db, req.emp.id, year, kind.column);
        if (credits.available <= 0) throw Object.assign(new Error(
          `${kind.normalized} leave credit is zero. You cannot file paid leave. Choose Unpaid leave or contact HR if your credits need correction.`),
          { status: 409, available: credits.available, requested: dates.length });
        if (dates.length > credits.available) throw Object.assign(new Error(
          `Only ${credits.available} ${kind.normalized} leave day(s) remain after pending requests; this request needs ${dates.length}. Shorten the dates, cancel a pending request, or choose Unpaid leave.`),
          { status: 409, available: credits.available, requested: dates.length });
        availableAfter = credits.available - dates.length;
      }
      const r = db.prepare('INSERT INTO leave_requests (employee_id,leave_type,start_date,end_date,days,reason) VALUES (?,?,?,?,?,?)')
        .run(req.emp.id, kind.normalized, start_date, end_date, dates.length, reason || null);
      id = r.lastInsertRowid;
    })();
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message, available: e.available, requested: e.requested });
  }
  res.json({ ok: true, id, days: dates.length, dates, paid: kind.paid, credits_remaining: availableAfter });
});

/* Withdraw my own PENDING leave request. Once approved it is already on the
 * attendance sheet and spent from the balance — undoing that is a reviewer
 * action (the office revokes it), never self-service. */
router.post('/leave/:id(\\d+)/cancel', requireEmployee, (req, res) => {
  try {
    const lr = db.prepare('SELECT id, status FROM leave_requests WHERE id=? AND employee_id=?').get(req.params.id, req.emp.id);
    if (!lr) return res.status(404).json({ error: 'Request not found' });
    if (lr.status !== 'pending') return res.status(409).json({ error: `This request is already ${lr.status}. Ask the office if it needs to be revoked.` });
    db.prepare("UPDATE leave_requests SET status='cancelled', reviewed_by=?, reviewed_at=datetime('now','localtime') WHERE id=?")
      .run(req.emp.name + ' (self)', lr.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Overtime / holiday-work applications ─────────────────────────────────────
router.get('/ot-requests', requireEmployee, (req, res) => {
  try { res.json(db.prepare('SELECT * FROM ot_requests WHERE employee_id=? ORDER BY created_at DESC LIMIT 60').all(req.emp.id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/ot-request', requireEmployee, (req, res) => {
  try {
    const b = req.body || {};
    const date = b.date && String(b.date).trim();
    const hours = +b.hours;
    if (!date) return res.status(400).json({ error: 'Date is required' });
    if (!(hours > 0)) return res.status(400).json({ error: 'Enter the number of hours' });
    if (hours > 24) return res.status(400).json({ error: 'Hours cannot exceed 24 in a day' });
    // Filing window (Employee Policy): stale OT claims are hard to verify even with bio data.
    const otWindow = _filingPolicy().ot_filing_days;
    if (otWindow > 0 && _daysFromToday(date) < -otWindow) {
      return res.status(400).json({ error: `Overtime must be filed within ${otWindow} day(s) of the date worked — ${date} is too far back. Ask the office if this is a genuine late filing.` });
    }
    // 'restday' = worked on a day they were not scheduled; paid at the rest-day premium.
    const ot_type = ['holiday', 'restday'].includes(b.ot_type) ? b.ot_type : 'overtime';
    /* The claim must not exceed what the biometric/clock recorded (payroll.otBioMax).
     * A hard block here, no override: the employee's remedy is asking the office to fix
     * the attendance row — the reviewer can force-approve genuine exceptions. */
    const bio = require('./payroll').otBioMax(req.emp.id, date, ot_type);
    if (bio.max == null) return res.status(400).json({ error: `You are ${bio.why} for ${date}. End your shift first, then apply — the hours are checked against your time record.` });
    if (bio.max <= 0) return res.status(400).json({ error: `Your time record does not support this claim: ${bio.why}. If the attendance is wrong, ask the office to correct it first.` });
    if (hours > bio.max + 0.01) return res.status(400).json({ error: `You applied for ${hours}h but ${bio.why}. Apply for at most ${bio.max}h, or ask the office to correct your attendance first.` });
    const r = db.prepare('INSERT INTO ot_requests (employee_id,date,hours,ot_type,reason) VALUES (?,?,?,?,?)')
      .run(req.emp.id, date, hours, ot_type, b.reason ? String(b.reason).trim() : null);
    res.json({ ok: true, id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Withdraw my own PENDING OT request (approved ones already pay hours — office only).
router.post('/ot-request/:id(\\d+)/cancel', requireEmployee, (req, res) => {
  try {
    const o = db.prepare('SELECT id, status FROM ot_requests WHERE id=? AND employee_id=?').get(req.params.id, req.emp.id);
    if (!o) return res.status(404).json({ error: 'Request not found' });
    if (o.status !== 'pending') return res.status(409).json({ error: `This request is already ${o.status}. Ask the office if it needs to be revoked.` });
    db.prepare("UPDATE ot_requests SET status='cancelled', reviewed_by=?, reviewed_at=datetime('now','localtime') WHERE id=?")
      .run(req.emp.name + ' (self)', o.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Staff-only account management (requireAuth already ran → req.user set) ────
// Portal credentials are an impersonation path (payslips, requests in the employee's
// name), so any staff session is not enough: managing them requires write on the
// payroll module — where employees live (admin groups bypass via canAccessModule).
function requireStaff(req, res, next) {
  try { if (require('../lib/access').canAccessModule(req.user, 'payroll', 'write')) return next(); } catch (_) {}
  return res.status(403).json({ error: 'Requires write access to Payroll' });
}

router.get('/accounts', requireStaff, (req, res) => {
  res.json(db.prepare("SELECT id, name, position, department, portal_username, portal_enabled, portal_access FROM employees WHERE status IS NULL OR status='active' ORDER BY name").all());
});
router.post('/accounts', requireStaff, (req, res) => {
  const { employee_id, username, password, enabled } = req.body || {};
  if (!employee_id) return res.status(400).json({ error: 'employee_id required' });
  const emp = db.prepare('SELECT id FROM employees WHERE id=?').get(employee_id);
  if (!emp) return res.status(404).json({ error: 'Employee not found' });
  let changed = false;
  if (username != null) {
    const clash = db.prepare('SELECT id FROM employees WHERE portal_username=? AND id<>?').get(String(username).trim(), employee_id);
    if (clash) return res.status(400).json({ error: 'Username already in use' });
    db.prepare('UPDATE employees SET portal_username=? WHERE id=?').run(String(username).trim() || null, employee_id);
    changed = true;
  }
  if (password) { db.prepare('UPDATE employees SET portal_password_hash=? WHERE id=?').run(hashPassword(password), employee_id); changed = true; }
  if (enabled != null) { db.prepare('UPDATE employees SET portal_enabled=?, portal_access=? WHERE id=?').run(enabled ? 1 : 0, enabled ? 1 : 0, employee_id); changed = true; }
  if (changed) db.prepare('UPDATE employees SET portal_session_version=COALESCE(portal_session_version,1)+1 WHERE id=?').run(employee_id);
  res.json({ ok: true });
});

/* ── Team directory ────────────────────────────────────────────────────────────
 * Active staff only — a resigned employee must not keep appearing in a call list.
 *
 * `contact` is returned because a tel: link cannot dial a number the page does not have.
 * The UI does not display the digits, but they ARE in the page source, and calling that
 * "hidden" would be a lie. It stops shoulder-surfing and casual copying; it is not a
 * security boundary. Every recipient here is a colleague who can already see the roster.
 *
 * `has_contact` exists so the client never renders a Call button that cannot dial. A dead
 * button that silently does nothing is worse than an honest "no number on file".
 */
router.get('/team', requireEmployee, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, name, position, department, contact, on_duty, duty_started_at, is_technician
      FROM employees WHERE COALESCE(status,'active')='active' ORDER BY (id=?) DESC, on_duty DESC, name ASC`).all(req.emp.id);
    const isValid = (() => { try { return require('../lib/sms').isValidPhMobile; } catch (_) { return () => false; } })();
    const norm = (() => { try { return require('../lib/sms').normalizeNumber; } catch (_) { return (x) => x; } })();
    res.json(rows.map(r => {
      const e164 = r.contact ? norm(r.contact) : '';
      const ok = !!e164 && isValid(e164);
      return {
        id: r.id, name: r.name, position: r.position || '', department: r.department || '',
        is_technician: !!r.is_technician, on_duty: !!r.on_duty, duty_started_at: r.duty_started_at || null,
        me: r.id === req.emp.id,
        has_contact: ok,
        // Only ever a dialable E.164 string, never the raw junk in the column.
        contact: ok ? e164 : null,
      };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Team chat (shared channel with office/admin) ───────────────────────────────
function _chatKey(req) { return 'employee:' + req.emp.id; }
// Each room keeps its OWN read pointer, or opening Team would mark Updates read and the badge
// would lie. 'team'/'updates' scope the key; the bare key stays the identity for message filtering.
function _chanKey(req, channel) { return _chatKey(req) + (channel === 'updates' ? ':updates' : ':team'); }
function _chan(req) { return req.query.channel === 'updates' ? 'updates' : 'team'; }
router.get('/chat/messages', requireEmployee, (req, res) => {
  try {
    const channel = _chan(req);
    const msgs = chat.listMessages(req.query.after, req.query.limit, channel);
    const top = msgs.length ? msgs[msgs.length - 1].id : null;
    chat.touchRead(_chanKey(req, channel), req.emp.name, top);
    res.json({ messages: msgs, me: _chatKey(req), channel });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/chat/unread', requireEmployee, (req, res) => {
  try {
    // Both counts, always — the segmented control shows a dot on the room you are not in, and
    // the nav badge follows TEAM (a person said something; updates are ambient).
    const team = chat.unreadCount(_chanKey(req, 'team'), 'team');
    const updates = chat.unreadCount(_chanKey(req, 'updates'), 'updates');
    res.json({ unread: team, team, updates });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/chat/send', requireEmployee, (req, res) => {
  try {
    const b = req.body || {};
    const row = chat.addMessage({ sender_type: 'employee', sender_id: req.emp.id, sender_name: req.emp.name, message: b.message, att_type: b.att_type, att_data: b.att_data, att_name: b.att_name, reply_to_id: b.reply_to_id });
    if (!row) return res.status(400).json({ error: 'Empty message' });
    res.json({ ok: true, message: row });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.get('/chat/attachment/:id', requireEmployee, (req, res) => {
  try {
    const a = chat.getAttachment(req.params.id);
    if (!a) return res.status(404).json({ error: 'No attachment' });
    res.setHeader('Content-Type', a.mime);
    res.setHeader('Content-Disposition', 'inline; filename="' + a.name.replace(/"/g, '') + '"');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(a.buffer);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Background push (Web Push / VAPID) ────────────────────────────────────────
router.get('/push/vapid', (req, res) => {
  try { res.json({ publicKey: require('../lib/webpush').publicKey() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/push/subscribe', requireEmployee, (req, res) => {
  try {
    require('../lib/webpush').saveSubscription({ audience: 'employee', subject_id: req.emp.id, subscription: (req.body || {}).subscription });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/push/unsubscribe', requireEmployee, (req, res) => {
  try { const ep = (req.body || {}).endpoint; if (ep) require('../lib/webpush').removeSubscription(ep); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

module.exports = router;
