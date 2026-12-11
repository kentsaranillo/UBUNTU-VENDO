'use strict';
/**
 * ZKTeco ADMS / iClock "push" receiver.
 *
 * Modern ZKTeco T&A terminals (push firmware) do NOT listen on port 4370.
 * Instead the DEVICE connects out to a server over HTTP and pushes every punch
 * in real time. On the device: Menu -> Comm -> Cloud Server Setting, set the
 * Server Address to this PC's LAN IP and the Server Port to the app port.
 *
 * This router is mounted PUBLIC at top-level `/iclock` (no session) because the
 * terminal cannot authenticate with the admin cookie. It stores every raw punch
 * in `biometric_punches` and folds them into the `attendance` table used by
 * payroll (matched device PIN -> employees.biometric_id).
 *
 * Protocol (plain HTTP, text bodies):
 *   GET  /iclock/cdata?SN=..&options=all   -> handshake; returns config options
 *   POST /iclock/cdata?SN=..&table=ATTLOG  -> tab-delimited punch rows; reply "OK"
 *   GET  /iclock/getrequest?SN=..          -> poll for commands; reply "OK" (none)
 *   POST /iclock/devicecmd?SN=..           -> command ack; reply "OK"
 */
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');

// Capture the raw text body for every content-type the terminal might send.
router.use(express.text({ type: '*/*', limit: '10mb' }));

// ── Schema ──────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS biometric_devices (
    sn TEXT PRIMARY KEY,
    ip TEXT,
    first_seen TEXT DEFAULT (datetime('now','localtime')),
    last_seen  TEXT,
    last_stamp TEXT,
    punch_count INTEGER DEFAULT 0,
    info TEXT
  );
  CREATE TABLE IF NOT EXISTS biometric_punches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_sn TEXT,
    pin TEXT,
    punch_time TEXT,            -- 'YYYY-MM-DD HH:MM:SS'
    status TEXT,
    verify TEXT,
    employee_id INTEGER,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(device_sn, pin, punch_time)
  );
`);

// A punch is identified by WHO and WHEN — not by which IP the reader happened to hold.
//
// Pull-mode devices are registered as 'PULL <ip>', so a DHCP lease change renames the
// device. The UNIQUE(device_sn,…) above then treats the terminal's entire stored log as
// brand-new and re-imports every punch under the new name. That is exactly what happened
// here: .9 → .12 duplicated all 23 punches at identical timestamps. The duplicates flip
// the odd/even punch parity that drives on_duty, so a technician who clocked in reads as
// clocked out.
//
// This index makes a re-import a no-op (INSERT OR IGNORE). Two different people cannot
// share a PIN and punch in the same second, so nothing legitimate is lost.
try {
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_punch_identity ON biometric_punches (pin, punch_time)');
} catch (_) {
  // Pre-existing duplicates block the unique index. Collapse them (keep the earliest row,
  // preserving its employee_id mapping) and retry once.
  //
  // Snapshot first. This is the raw evidence behind attendance and therefore behind pay;
  // a migration that silently deletes rows from it should leave the originals recoverable.
  // The backup is taken once — a second run must not overwrite it with the deduped set.
  try {
    const already = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='biometric_punches_backup'").get();
    if (!already) {
      db.exec('CREATE TABLE biometric_punches_backup AS SELECT * FROM biometric_punches');
      const n = db.prepare('SELECT COUNT(*) c FROM biometric_punches_backup').get().c;
      console.warn('[adms] backed up ' + n + ' punch rows to biometric_punches_backup before de-duplication');
    }
    const before = db.prepare('SELECT COUNT(*) c FROM biometric_punches').get().c;
    db.exec(`DELETE FROM biometric_punches WHERE id NOT IN (
      SELECT MIN(id) FROM biometric_punches GROUP BY pin, punch_time)`);
    const after = db.prepare('SELECT COUNT(*) c FROM biometric_punches').get().c;
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_punch_identity ON biometric_punches (pin, punch_time)');
    console.warn('[adms] collapsed ' + (before - after) + ' duplicate punch(es) from a renamed device; identity index added');
  } catch (e) {
    console.warn('[adms] could not add punch identity index:', e.message);
  }
}

// Convention: biometric device PIN = employee portal ID. Keep biometric_id in sync
// with portal_id (force), so the device PIN, portal login, and punch-matching all align.
try {
  db.prepare("UPDATE employees SET biometric_id = portal_id WHERE portal_id IS NOT NULL AND portal_id<>'' AND (biometric_id IS NULL OR biometric_id <> portal_id)").run();
} catch (_) {}

// Escape hatch for the convention above. A terminal in the field has whatever PIN was
// typed into it at enrolment — which is not always the portal ID, and which the forced
// sync above would clobber if we "fixed" it on the employee record. An alias maps a
// literal device PIN to an employee, optionally scoped to one device (two terminals can
// legitimately reuse the same PIN for different people). Unmatched punches are stored
// with employee_id NULL, so they can be re-linked later without re-reading the device.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS biometric_aliases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pin TEXT NOT NULL,
    device_sn TEXT,
    employee_id INTEGER NOT NULL,
    note TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_bio_alias ON biometric_aliases (pin, COALESCE(device_sn,''));`);
} catch (_) {}

// Known-junk PINs (enrolment tests, factory defaults like 1111). They belong to no
// employee and never will. Dismissing one hides it from the readiness check WITHOUT
// mapping it to a person — the punches stay in the table, so the decision is auditable
// and reversible. Never used to suppress a PIN that might be a real worker.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS biometric_ignored_pins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pin TEXT NOT NULL,
    device_sn TEXT,
    note TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_bio_ignored ON biometric_ignored_pins (pin, COALESCE(device_sn,''));`);
} catch (_) {}

// ── Helpers ─────────────────────────────────────────────────────────────────
const reqIp = (req) => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().replace(/^::ffff:/, '');
const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

// The same grace period payroll uses (routes/payroll.js attPolicy). Read it through the SAME
// store payroll writes to — lib/settings, table `app_settings` — so the badge path and the
// phone path can never disagree about who is late.
//
// This read the `settings` table, which is a DIFFERENT table. It never found the row, never
// threw, and pinned the grace period at 10 minutes regardless of policy. The comment below
// claimed the two paths could never disagree while guaranteeing that they did.
function attGraceMin() {
  try {
    const raw = require('../lib/settings').get('attendance_policy');
    if (raw) { const p = JSON.parse(raw); if (p && p.grace_min != null) return +p.grace_min || 0; }
  } catch (_) {}
  return 10;   // DEFAULT_ATT_POLICY.grace_min
}

function touchDevice(sn, ip, stamp) {
  if (!sn) return;
  db.prepare(`INSERT INTO biometric_devices (sn, ip, last_seen, last_stamp)
              VALUES (?,?,datetime('now','localtime'),?)
              ON CONFLICT(sn) DO UPDATE SET ip=excluded.ip,
                last_seen=datetime('now','localtime'),
                last_stamp=COALESCE(excluded.last_stamp, biometric_devices.last_stamp)`)
    .run(sn, ip || null, stamp != null ? String(stamp) : null);
}

function aliasFor(pin, sn) {
  try {
    // Device-specific alias wins over a global one.
    const row = db.prepare(`SELECT employee_id FROM biometric_aliases
      WHERE pin=? AND (device_sn=? OR device_sn IS NULL OR device_sn='')
      ORDER BY CASE WHEN device_sn=? THEN 0 ELSE 1 END LIMIT 1`).get(String(pin), sn || null, sn || null);
    return row ? row.employee_id : null;
  } catch (_) { return null; }
}

function resolveEmployee(pin, employees, sn) {
  const ref = String(pin || '').trim();
  const norm = ref.replace(/^0+/, '') || ref;
  const eq = (v) => { const s = String(v || '').trim(); return s && (s === ref || s.replace(/^0+/, '') === norm); };
  // An explicit alias is an operator decision — it outranks every convention below it.
  const aliased = aliasFor(ref, sn);
  if (aliased) { const e = employees.find(x => x.id === aliased); if (e) return e; }
  // Otherwise match device PIN against: biometric_id, then the employee portal ID, then the DB id.
  return employees.find(e => eq(e.biometric_id))
      || employees.find(e => eq(e.portal_id))
      || employees.find(e => eq(e.id))
      || null;
}

// Rebuild the attendance row for one employee/day from that day's punches.
//
// DISTINCT matters. The same physical punch can be stored twice when two device serials
// report it — two terminals sharing a user database, or one terminal reachable at two IPs
// so the pull job ingests it under two SNs. biometric_punches is keyed per device, so both
// rows are kept (they're a raw audit log and we don't want to lose them).
//
// The duty state below is derived from punch PARITY: odd = clocked in, even = clocked out.
// A duplicated punch flips that parity, so an employee who has just clocked in is recorded
// as off duty. Deduplicating on the timestamp fixes the count without touching the log —
// two real punches in the same second by the same person is not a thing.
function refoldDay(employee_id, date) {
  const rows = db.prepare("SELECT DISTINCT punch_time FROM biometric_punches WHERE employee_id=? AND substr(punch_time,1,10)=? ORDER BY punch_time").all(employee_id, date);
  if (!rows.length) return;
  const times = rows.map(r => (r.punch_time || '').substr(11, 5)).filter(Boolean); // 'HH:MM'
  if (!times.length) return;
  let time_in = times[0];
  let time_out = times.length > 1 ? times[times.length - 1] : null;

  // `notes` is selected because the UPDATE below rewrites it. Reading a column you intend to
  // write is not optional: without it, ex.notes is undefined and the UPDATE erases the column.
  const ex = db.prepare("SELECT id, status, time_in, time_out, notes FROM attendance WHERE employee_id=? AND date=?").get(employee_id, date);

  // Staff may clock in on the phone and out on the badge, or the reverse. This used to
  // overwrite whatever the portal had written, so a 07:55 phone clock-in followed by an
  // 08:05 badge punch became a time_in of 08:05 — and the employee looked late for it.
  // Merge instead: earliest in, latest out, whichever source produced them.
  if (ex) {
    if (ex.time_in  && (!time_in  || toMin(ex.time_in)  < toMin(time_in)))  time_in  = ex.time_in;
    if (ex.time_out && (!time_out || toMin(ex.time_out) > toMin(time_out))) time_out = ex.time_out;
  }

  /* The merge can invent an impossible day. One punch at 08:00 yields no time_out, so the
     branch above adopts the EXISTING row's time_out — which may be 05:00 — and we end up
     with a clock-out three hours before the clock-in. `Math.max(0, ...)` below then quietly
     rounds the contradiction to zero hours: a day the employee worked, recorded as nothing,
     with no trace that anything was rejected.

     Refuse to store the inversion. Keep the punch we trust (the in), drop the out, and leave
     a note saying the day needs a human. Zero hours is the same number either way; the
     difference is that now somebody knows to look. */
  let review = null;
  if (time_in && time_out && toMin(time_out) < toMin(time_in)) {
    review = `NEEDS REVIEW: clock-out ${time_out} precedes clock-in ${time_in} — out discarded`;
    time_out = null;
  }
  const hours = time_out ? +Math.max(0, (toMin(time_out) - toMin(time_in)) / 60).toFixed(2) : 0;

  // Late/undertime were only ever computed on the phone path, so anyone who clocked in
  // purely on the biometric device was never recorded as late — no deduction, ever.
  const sch = db.prepare(`SELECT ws.time_in AS s_in, ws.time_out AS s_out FROM employees e
    LEFT JOIN work_schedules ws ON ws.id = e.schedule_id WHERE e.id=?`).get(employee_id) || {};
  const grace = attGraceMin();
  const sIn = sch.s_in ? toMin(sch.s_in) : null;
  const sOut = sch.s_out ? toMin(sch.s_out) : null;
  const late = (sIn != null && time_in) ? Math.max(0, toMin(time_in) - (sIn + grace)) : 0;
  const under = (sOut != null && time_out) ? Math.max(0, sOut - toMin(time_out)) : 0;

  if (ex) {
    // 'leave' and 'holiday' are decisions, not observations — a badge punch must not
    // silently cancel approved leave. 'absent' correctly becomes 'present': evidence arrived.
    const keep = ['leave', 'holiday'].includes(String(ex.status || '').toLowerCase());
    // The review note is appended, never substituted — an existing note is somebody's words.
    // Idempotent: refolding the same day twice must not stack the same warning twice.
    let notes = ex.notes || null;
    if (review) notes = !notes ? review : (notes.includes(review) ? notes : notes + ' | ' + review);
    db.prepare(`UPDATE attendance SET status=?, time_in=?, time_out=?, hours_worked=?,
        late_minutes=?, undertime_minutes=?, notes=?, updated_at=datetime('now','localtime') WHERE id=?`)
      .run(keep ? ex.status : 'present', time_in, time_out, hours, late, under, notes, ex.id);
  } else {
    db.prepare("INSERT INTO attendance (employee_id,date,status,time_in,time_out,hours_worked,late_minutes,undertime_minutes,notes) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(employee_id, date, 'present', time_in, time_out, hours, late, under,
           review ? 'ZKTeco push | ' + review : 'ZKTeco push');
  }
  // Biometric-driven duty: a clock-in (odd # of punches today) starts auto-tracking;
  // a clock-out (even #) ends it. Only ever affects TODAY, never past-day imports.
  try {
    const isToday = db.prepare("SELECT date('now','localtime') d").get().d === date;
    if (isToday) {
      // Only an ACTIVE employee can be put on duty — a punch from an inactive/terminated badge
      // must not resurrect a "ghost on duty" (clock-out is always allowed to turn it off).
      if ((rows.length % 2) === 1) db.prepare("UPDATE employees SET on_duty=1, duty_started_at=? WHERE id=? AND COALESCE(status,'active')='active'").run(date + ' ' + time_in + ':00', employee_id);
      else db.prepare("UPDATE employees SET on_duty=0 WHERE id=?").run(employee_id);
    }
  } catch (_) {}
}

// Store an array of punches. Shared by ATTLOG push AND scheduled pull.
// punches: [{ pin, time:'YYYY-MM-DD HH:MM:SS', status, verify }]
function ingestPunches(sn, punches) {
  if (!punches || !punches.length) return 0;
  const employees = db.prepare('SELECT id, biometric_id, portal_id FROM employees').all();
  const insert = db.prepare(`INSERT OR IGNORE INTO biometric_punches (device_sn,pin,punch_time,status,verify,employee_id)
                             VALUES (?,?,?,?,?,?)`);
  const affected = new Map(); // employee_id -> Set(date)
  let stored = 0;
  db.transaction(() => {
    for (const pch of punches) {
      const pin = String(pch.pin || '').trim();
      let ts = String(pch.time || '').trim().replace('T', ' ');  // 'YYYY-MM-DD HH:MM:SS'
      if (!pin || !ts) continue;
      const emp = resolveEmployee(pin, employees, sn);
      const info = insert.run(sn || null, pin, ts,
        pch.status != null ? String(pch.status) : null,
        pch.verify != null ? String(pch.verify) : null,
        emp ? emp.id : null);
      if (info.changes) {
        stored++;
        if (emp) {
          const date = ts.substr(0, 10);
          if (!affected.has(emp.id)) affected.set(emp.id, new Set());
          affected.get(emp.id).add(date);
        }
      }
    }
    for (const [empId, dates] of affected) for (const d of dates) refoldDay(empId, d);
  })();
  // Register / update the source device row (works for both push SN and pull IP).
  if (sn && stored) db.prepare(`INSERT INTO biometric_devices (sn,last_seen,punch_count)
      VALUES (?,datetime('now','localtime'),?)
      ON CONFLICT(sn) DO UPDATE SET last_seen=datetime('now','localtime'),
        punch_count=biometric_devices.punch_count+excluded.punch_count`).run(sn, stored);
  return stored;
}

// Parse a tab-delimited ATTLOG block into punches, then store them.
function ingestAttlog(sn, body) {
  const lines = String(body || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const punches = lines.map(line => {
    const f = line.split('\t');
    return { pin: (f[0] || '').trim(), time: (f[1] || '').trim(), status: (f[2] || '').trim(), verify: (f[3] || '').trim() };
  });
  return ingestPunches(sn, punches);
}

const ok = (res, msg) => res.type('text/plain').send(msg == null ? 'OK' : String(msg));

// ── Endpoints ───────────────────────────────────────────────────────────────

// Handshake: device asks for its options on boot / periodically.
router.get('/cdata', (req, res) => {
  const sn = req.query.SN || req.query.sn || '';
  touchDevice(sn, reqIp(req));
  const opts = [
    'GET OPTION FROM: ' + sn,
    'Stamp=' + (Date.now()),          // opaque pointer; we dedupe so resend is safe
    'OpStamp=' + (Date.now()),
    'ErrorDelay=30',
    'Delay=10',
    'TransTimes=00:00;14:05',
    'TransInterval=1',
    'TransFlag=1111000000',
    'TimeZone=8',
    'Realtime=1',
    'Encrypt=0',
  ].join('\n') + '\n';
  res.type('text/plain').send(opts);
});

// Data push: attendance logs and operation logs.
router.post('/cdata', (req, res) => {
  const sn = req.query.SN || req.query.sn || '';
  const table = (req.query.table || req.query.TABLE || '').toUpperCase();
  touchDevice(sn, reqIp(req), req.query.Stamp);
  if (table === 'ATTLOG') {
    let n = 0;
    try { n = ingestAttlog(sn, req.body); } catch (e) { /* still ack so device advances */ }
    return ok(res, 'OK: ' + n);
  }
  // OPERLOG / OPTIONS / other tables: acknowledge so the device keeps working.
  return ok(res, 'OK');
});

// Command poll: we have no queued commands.
router.get('/getrequest', (req, res) => {
  touchDevice(req.query.SN || req.query.sn || '', reqIp(req));
  return ok(res, 'OK');
});

// Command ack + misc data endpoints: just acknowledge.
router.post('/devicecmd', (req, res) => { touchDevice(req.query.SN || req.query.sn || '', reqIp(req)); return ok(res, 'OK'); });
router.all('/fdata', (req, res) => ok(res, 'OK'));
router.all('/edata', (req, res) => ok(res, 'OK'));

// Anything else under /iclock — acknowledge rather than 404 so the terminal is happy.
router.all('*', (req, res) => ok(res, 'OK'));

// Point a device PIN at an employee, then repair history: every orphan punch with
// that PIN is re-linked and its day rebuilt, so days the person actually worked stop
// looking like absences. Idempotent — remapping the same PIN twice is a no-op.
function remapPin(pin, employee_id, device_sn, note) {
  const p = String(pin || '').trim();
  const eid = +employee_id;
  if (!p || !eid) throw new Error('pin and employee_id are required');
  if (!db.prepare('SELECT 1 FROM employees WHERE id=?').get(eid)) throw new Error('Employee #' + eid + ' not found');

  let backfilled = 0;
  const days = new Set();
  db.transaction(() => {
    db.prepare(`INSERT INTO biometric_aliases (pin, device_sn, employee_id, note) VALUES (?,?,?,?)
      ON CONFLICT(pin, COALESCE(device_sn,'')) DO UPDATE SET employee_id=excluded.employee_id, note=excluded.note`)
      .run(p, device_sn || null, eid, note || null);

    const orphans = device_sn
      ? db.prepare('SELECT id, punch_time FROM biometric_punches WHERE employee_id IS NULL AND pin=? AND device_sn=?').all(p, device_sn)
      : db.prepare('SELECT id, punch_time FROM biometric_punches WHERE employee_id IS NULL AND pin=?').all(p);
    const upd = db.prepare('UPDATE biometric_punches SET employee_id=? WHERE id=?');
    for (const o of orphans) { upd.run(eid, o.id); backfilled++; days.add(String(o.punch_time || '').substr(0, 10)); }
  })();

  for (const d of days) { if (d) try { refoldDay(eid, d); } catch (_) {} }
  return { pin: p, employee_id: eid, device_sn: device_sn || null, punches_relinked: backfilled, days_rebuilt: days.size };
}

// Device PINs that matched nobody — each one is a person whose attendance is invisible,
// unless it has been explicitly dismissed as a test/factory PIN.
function orphanPins(sinceDate, includeIgnored) {
  try {
    const args = sinceDate ? [sinceDate] : [];
    const where = sinceDate ? 'AND p.punch_time >= ?' : '';
    const notIgnored = includeIgnored ? '' : `AND NOT EXISTS (
      SELECT 1 FROM biometric_ignored_pins i
      WHERE i.pin = p.pin AND (i.device_sn = p.device_sn OR i.device_sn IS NULL OR i.device_sn = ''))`;
    return db.prepare(`SELECT p.pin, p.device_sn, COUNT(*) AS punches,
        MIN(p.punch_time) AS first_punch, MAX(p.punch_time) AS last_punch
      FROM biometric_punches p WHERE p.employee_id IS NULL ${where} ${notIgnored}
      GROUP BY p.pin, p.device_sn ORDER BY punches DESC`).all(...args);
  } catch (_) { return []; }
}

/**
 * Punches reported by more than one device serial at the identical (pin, timestamp).
 * Two physical terminals cannot record the same finger in the same second, so any hit
 * means either (a) one device is reachable at two IPs and the pull job ingests it twice
 * under different SNs, or (b) two terminals share a user database and both log the punch.
 *
 * Either way the raw rows are duplicated. refoldDay() deduplicates on punch_time, so
 * attendance and duty state are correct — but punch_count per device is inflated, and
 * you cannot trust "which terminal did they use" until it's resolved.
 */
function duplicatePunches(sinceDate) {
  try {
    const args = sinceDate ? [sinceDate] : [];
    const where = sinceDate ? 'WHERE punch_time >= ?' : '';
    const dups = db.prepare(`SELECT pin, punch_time, COUNT(DISTINCT device_sn) AS devices,
        GROUP_CONCAT(DISTINCT device_sn) AS device_list
      FROM biometric_punches ${where}
      GROUP BY pin, punch_time HAVING devices > 1
      ORDER BY punch_time DESC`).all(...args);

    // Which serial pairs collide, and how completely. A pair that overlaps on ~every
    // punch is one device seen twice; a pair overlapping occasionally is two devices.
    const pairs = {};
    for (const d of dups) {
      const list = String(d.device_list || '').split(',').sort();
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        const k = list[i] + ' ⇄ ' + list[j];
        pairs[k] = (pairs[k] || 0) + 1;
      }
    }
    const totals = {};
    for (const r of db.prepare(`SELECT device_sn, COUNT(*) c FROM biometric_punches ${where} GROUP BY device_sn`).all(...args)) {
      totals[r.device_sn] = r.c;
    }
    return {
      duplicate_punches: dups.length,
      colliding_pairs: Object.entries(pairs).map(([pair, shared]) => {
        const [a, b] = pair.split(' ⇄ ');
        const minTotal = Math.min(totals[a] || 0, totals[b] || 0);
        const overlap = minTotal ? Math.round((shared / minTotal) * 100) : 0;
        return { pair, shared_punches: shared, punches_a: totals[a] || 0, punches_b: totals[b] || 0, overlap_pct: overlap,
          likely: overlap >= 90 ? 'same physical device seen under two serials' : 'two devices sharing enrolments' };
      }),
      device_totals: totals,
      sample: dups.slice(0, 10),
    };
  } catch (e) { return { error: e.message }; }
}

// Dismiss a PIN as junk. Mapping wins over ignoring: if an alias already claims this
// PIN it belongs to a person, and we refuse to hide their punches.
function ignorePin(pin, device_sn, note) {
  const p = String(pin || '').trim();
  if (!p) throw new Error('pin is required');
  const claimed = db.prepare(`SELECT employee_id FROM biometric_aliases
    WHERE pin=? AND (device_sn=? OR device_sn IS NULL OR device_sn='')`).get(p, device_sn || null);
  if (claimed) throw new Error('PIN ' + p + ' is mapped to employee #' + claimed.employee_id + '. Remove the alias before ignoring it.');
  db.prepare(`INSERT INTO biometric_ignored_pins (pin, device_sn, note) VALUES (?,?,?)
    ON CONFLICT(pin, COALESCE(device_sn,'')) DO UPDATE SET note=excluded.note`).run(p, device_sn || null, note || null);
  return { pin: p, device_sn: device_sn || null, ignored: true };
}

module.exports = router;
module.exports.ingestAttlog = ingestAttlog;     // exported for tests
module.exports.ingestPunches = ingestPunches;   // shared by scheduled pull (push + pull unified)
module.exports.remapPin = remapPin;             // admin PIN → employee mapping (see routes/payroll.js)
module.exports.orphanPins = orphanPins;
module.exports.ignorePin = ignorePin;
module.exports.refoldDay = refoldDay;
module.exports.duplicatePunches = duplicatePunches;
