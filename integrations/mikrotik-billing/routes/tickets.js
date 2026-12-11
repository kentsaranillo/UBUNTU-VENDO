'use strict';
/**
 * Support / Helpdesk — rule-based ISP dispatch (no AI).
 * Status flow: new → assigned → ongoing → completed  (+ cancelled at any point).
 * Auto-assignment ranks available technicians by fixed rules:
 *   same barangay/service area → fewest active tickets → nearest GPS → earliest last-assigned.
 */
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { localDateTimeStr } = require('../lib/dates');
const supportOps = require('../lib/support-ops');
const imageStore = require('../lib/imagestore');
const gpsTracking = require('../lib/gps-tracking');
const liveEvents = require('../lib/live-events');

const n = v => (v == null || v === '') ? null : v;
const STATUSES = ['new', 'assigned', 'ongoing', 'completed', 'cancelled'];
const OPEN_STATUSES = ['new', 'assigned', 'ongoing'];   // "active" (not closed)

// ── Schema (idempotent) ───────────────────────────────────────────────────────
(function migrate() {
  const cols = db.prepare("PRAGMA table_info(tickets)").all().map(c => c.name);
  const add = (c, def) => { if (!cols.includes(c)) { try { db.exec(`ALTER TABLE tickets ADD COLUMN ${c} ${def}`); } catch (_) {} } };
  add('ticket_no', 'TEXT'); add('category', "TEXT DEFAULT 'other'"); add('assigned_employee_id', 'INTEGER');
  add('gps_lat', 'REAL'); add('gps_lng', 'REAL'); add('address', 'TEXT'); add('barangay', 'TEXT');
  add('scheduled_at', 'TEXT'); add('sla_due', 'TEXT'); add('resolution', 'TEXT');
  add('rating', 'INTEGER'); add('feedback', 'TEXT'); add('source', "TEXT DEFAULT 'staff'");
  add('reopened_count', 'INTEGER DEFAULT 0'); add('assignment_type', "TEXT DEFAULT 'solo'"); add('vehicle_id', 'INTEGER');
  add('taken_by', 'TEXT'); add('taken_at', 'TEXT');
  add('assigned_at', 'TEXT'); add('accepted_at', 'TEXT'); add('completed_at', 'TEXT'); add('cancelled_at', 'TEXT');
  add('response_minutes', 'REAL'); add('repair_minutes', 'REAL'); add('cancel_reason', 'TEXT');
  add('stage', 'TEXT');   // technician micro-stage: accepted|traveling|arrived|repairing|completed
  add('target_type', "TEXT DEFAULT 'client'");   // client|vendo|osp|network|general
  add('target_id', 'INTEGER'); add('target_label', 'TEXT');
  add('site_verified', 'INTEGER'); add('completion_distance_m', 'REAL');   // on-site GPS proof at completion
  // Customer satisfaction: when we asked, and when they answered. rating_requested_at also
  // guards against asking twice, and scopes which ticket an inbound "1".."5" belongs to.
  add('rating_requested_at', 'TEXT'); add('rated_at', 'TEXT');


  db.prepare(`CREATE TABLE IF NOT EXISTS ticket_photos (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE, kind TEXT DEFAULT 'photo', caption TEXT, data TEXT, created_at TEXT DEFAULT (datetime('now','localtime')))`).run();
  // Field evidence remains queryable even though the same facts are also burned into the pixels.
  // Guard every ADD so existing installations migrate safely on ordinary startup.
  try { const pc = db.prepare("PRAGMA table_info(ticket_photos)").all().map(c => c.name);
    if (!pc.includes('captured_at'))    db.exec("ALTER TABLE ticket_photos ADD COLUMN captured_at TEXT");
    if (!pc.includes('gps_lat'))        db.exec("ALTER TABLE ticket_photos ADD COLUMN gps_lat REAL");
    if (!pc.includes('gps_lng'))        db.exec("ALTER TABLE ticket_photos ADD COLUMN gps_lng REAL");
    if (!pc.includes('gps_accuracy_m')) db.exec("ALTER TABLE ticket_photos ADD COLUMN gps_accuracy_m REAL");
    if (!pc.includes('gps_source'))     db.exec("ALTER TABLE ticket_photos ADD COLUMN gps_source TEXT");
    if (!pc.includes('location_label')) db.exec("ALTER TABLE ticket_photos ADD COLUMN location_label TEXT");
    if (!pc.includes('watermarked'))    db.exec("ALTER TABLE ticket_photos ADD COLUMN watermarked INTEGER DEFAULT 0");
  } catch (_) {}
  db.prepare(`CREATE TABLE IF NOT EXISTS ticket_assignees (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, UNIQUE(ticket_id, employee_id))`).run();
  db.prepare(`CREATE TABLE IF NOT EXISTS vehicles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, plate TEXT, type TEXT DEFAULT 'motorcycle', status TEXT DEFAULT 'available', notes TEXT, created_at TEXT DEFAULT (datetime('now','localtime')))`).run();
  db.prepare(`CREATE TABLE IF NOT EXISTS ticket_materials (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE, item TEXT NOT NULL, quantity REAL DEFAULT 1, unit TEXT, notes TEXT, logged_by TEXT, created_at TEXT DEFAULT (datetime('now','localtime')))`).run();
  // Link materials to inventory + the custody chain (which tech drew it, for which client).
  try { const mc = db.prepare("PRAGMA table_info(ticket_materials)").all().map(c => c.name);
    if (!mc.includes('item_id'))       db.exec("ALTER TABLE ticket_materials ADD COLUMN item_id INTEGER");
    if (!mc.includes('unit_cost'))      db.exec("ALTER TABLE ticket_materials ADD COLUMN unit_cost REAL");
    if (!mc.includes('technician_id'))  db.exec("ALTER TABLE ticket_materials ADD COLUMN technician_id INTEGER");
    if (!mc.includes('client_id'))      db.exec("ALTER TABLE ticket_materials ADD COLUMN client_id INTEGER");
    // A part used servicing a vendo machine belongs to THAT machine, not to nobody. The consumption
    // could only ever record a client, so vendo repairs were traced to neither — the ESP8266/coin-
    // slot spend that later could not be pinned to a machine.
    if (!mc.includes('vendo_machine_id')) db.exec("ALTER TABLE ticket_materials ADD COLUMN vendo_machine_id INTEGER");
  } catch (_) {}
  try { const tc = db.prepare("PRAGMA table_info(inventory_transactions)").all().map(c => c.name);
    if (!tc.includes('technician_id'))  db.exec("ALTER TABLE inventory_transactions ADD COLUMN technician_id INTEGER");
    if (!tc.includes('vendo_machine_id')) db.exec("ALTER TABLE inventory_transactions ADD COLUMN vendo_machine_id INTEGER");
  } catch (_) {}

  // Migrate legacy statuses to the new 5-state model.
  try {
    db.prepare("UPDATE tickets SET status='new' WHERE status='open'").run();
    db.prepare("UPDATE tickets SET status='ongoing' WHERE status='in-progress'").run();
    db.prepare("UPDATE tickets SET status='completed' WHERE status='resolved'").run();
    // Backfill close timestamps so the board's "today only" rule is accurate for legacy rows.
    db.prepare("UPDATE tickets SET completed_at=COALESCE(updated_at,created_at) WHERE status='completed' AND completed_at IS NULL").run();
    db.prepare("UPDATE tickets SET cancelled_at=COALESCE(updated_at,created_at) WHERE status='cancelled' AND cancelled_at IS NULL").run();
  } catch (_) {}
  // Technician attributes for auto-assignment (service area + fairness rotation).
  try {
    const ec = db.prepare("PRAGMA table_info(employees)").all().map(c => c.name);
    if (!ec.includes('service_area'))     db.exec("ALTER TABLE employees ADD COLUMN service_area TEXT");
    if (!ec.includes('last_assigned_at')) db.exec("ALTER TABLE employees ADD COLUMN last_assigned_at TEXT");
    if (!ec.includes('is_technician'))    db.exec("ALTER TABLE employees ADD COLUMN is_technician INTEGER DEFAULT 0");
  } catch (_) {}
  // Clients carry a service area/barangay used to match technicians on create.
  try {
    const cc = db.prepare("PRAGMA table_info(clients)").all().map(c => c.name);
    if (!cc.includes('barangay')) db.exec("ALTER TABLE clients ADD COLUMN barangay TEXT");
    /* Where a client's coordinates came from. A position captured from a technician's phone at
     * job completion is good enough to plot and to group an outage by, but it is the tech's
     * position, not a surveyed one — recording that distinction stops a convenience fix from
     * later being mistaken for a measured location. */
    if (!cc.includes('gps_source')) db.exec("ALTER TABLE clients ADD COLUMN gps_source TEXT");
  } catch (_) {}
  // Ticket numbers as TK-000123 (backfill blanks and convert legacy TKT-#####).
  try { const m = db.prepare("SELECT id FROM tickets WHERE ticket_no IS NULL OR ticket_no='' OR ticket_no LIKE 'TKT-%'").all(); const u = db.prepare("UPDATE tickets SET ticket_no=? WHERE id=?"); for (const r of m) u.run('TK-' + String(r.id).padStart(6, '0'), r.id); } catch (_) {}
})();

// ── SLA ───────────────────────────────────────────────────────────────────────
const SLA_DEFAULT = { urgent: 4, high: 8, normal: 24, low: 72 };
function slaHours(p) { try { const r = db.prepare("SELECT value FROM settings WHERE key=?").get('sla_hours_' + p); if (r && r.value && !isNaN(+r.value)) return +r.value; } catch (_) {} return SLA_DEFAULT[p] != null ? SLA_DEFAULT[p] : 24; }
function computeSlaDue(p, f) { const b = f ? new Date(f.replace(' ', 'T')) : new Date(); return localDateTimeStr(new Date(b.getTime() + slaHours(p) * 3600 * 1000)); }
router.computeSlaDue = computeSlaDue;   // employee portal creates field tickets and needs the same deadline
const _ts = v => (v ? new Date(String(v).replace(' ', 'T')).getTime() : null);
/**
 * SLA state for a ticket.
 *
 * A completed ticket used to report 'met' unconditionally — so a job finished three days
 * past its deadline counted as on-time, and SLA compliance could never look anything but
 * perfect. Completion is now judged against the deadline it was actually due by.
 *
 * sla_minutes: for open tickets, minutes REMAINING (negative = overdue).
 *              for completed tickets, minutes EARLY (negative = finished late).
 */
function withSla(t) {
  if (!t) return t;
  let s = 'none', m = null;
  const due = _ts(t.sla_due);
  if (t.status === 'completed') {
    const done = _ts(t.completed_at);
    if (due && done) { m = Math.round((due - done) / 60000); s = m < 0 ? 'missed' : 'met'; }
    // No deadline on file. Calling that 'met' is the same flattering lie as before, one
    // level down: it wasn't met, it was never measured. Field-raised tickets used to land
    // here because that create path set no sla_due.
    else s = 'unmeasured';
  } else if (t.status === 'cancelled') {
    s = 'none';
  } else if (due) {
    m = Math.round((due - Date.now()) / 60000);
    s = m < 0 ? 'breached' : (m <= 60 ? 'due_soon' : 'ok');
  }
  return { ...t, sla_status: s, sla_minutes: m };
}
router.withSla = withSla;   // the employee portal shows the same deadline the admin sees

const SELECT = "SELECT t.*, c.name AS client_name, c.contact AS client_contact, c.gps_lat AS client_lat, c.gps_lng AS client_lng, c.address AS client_address, e.name AS technician_name, e.position AS technician_position, (SELECT COUNT(*) FROM ticket_photos p WHERE p.ticket_id=t.id) AS photo_count, (SELECT COUNT(*) FROM ticket_updates u WHERE u.ticket_id=t.id) AS update_count, (SELECT COUNT(*) FROM tickets t2 WHERE t2.client_id=t.client_id AND t.client_id IS NOT NULL AND t2.created_at >= datetime('now','localtime','-30 days')) AS client_recent_tickets FROM tickets t LEFT JOIN clients c ON t.client_id=c.id LEFT JOIN employees e ON t.assigned_employee_id=e.id";
const OPEN_ORDER = " ORDER BY CASE t.priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 WHEN 'normal' THEN 3 ELSE 4 END, t.created_at DESC, t.id DESC";
const COMPLETED_ORDER = " ORDER BY COALESCE(t.completed_at,t.updated_at,t.created_at) DESC, t.id DESC";
const CANCELLED_ORDER = " ORDER BY COALESCE(t.cancelled_at,t.updated_at,t.created_at) DESC, t.id DESC";
function ticketListOrder(query) {
  if (query && query.status === 'completed') return COMPLETED_ORDER;
  if (query && query.status === 'cancelled') return CANCELLED_ORDER;
  return OPEN_ORDER;
}
// The board groups rows by status after this query. Keep open work priority-first,
// while completed/cancelled lanes read as a chronological activity history.
const BOARD_ORDER = ` ORDER BY
  CASE WHEN t.status='completed' THEN COALESCE(t.completed_at,t.updated_at,t.created_at) END DESC,
  CASE WHEN t.status='cancelled' THEN COALESCE(t.cancelled_at,t.updated_at,t.created_at) END DESC,
  CASE WHEN t.status NOT IN ('completed','cancelled') THEN CASE t.priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 WHEN 'normal' THEN 3 ELSE 4 END END,
  t.created_at DESC, t.id DESC`;

/**
 * Ask the customer to rate the job. 6 tickets were completed and 0 rated, because nothing
 * ever asked.
 *
 * SMS, reply-based. PH carriers filter clickable links, so a rating URL would be mangled
 * into "kingslink dot uk slash rate" and nobody would type it. Asking for a digit costs
 * the customer one keystroke, and routes/sms.js turns the reply into a rating.
 *
 * Guards: opt-out setting, no contact, already rated, and one request per ticket ever.
 */
function notifyCompletion(ticketId) {
  try {
    const t = db.prepare('SELECT id, ticket_no, client_id, rating, rating_requested_at FROM tickets WHERE id=?').get(ticketId);
    if (!t) return;
    const ask = _setting('ticket_rating_request', '1') === '1' && !t.rating && !t.rating_requested_at && t.client_id;
    if (!ask) {
      notifyCustomer(ticketId, 'Good news! Your support ticket has been completed. Thank you for your patience.');
      return;
    }
    const c = db.prepare('SELECT name, contact FROM clients WHERE id=?').get(t.client_id);
    if (!c || !c.contact) return;
    const company = (() => { try { return db.prepare("SELECT value FROM settings WHERE key='cp_name'").get().value; } catch (_) { return 'Your ISP'; } })();
    const first = String(c.name || '').trim().split(/\s+/)[0] || c.name;
    // One message, not two. GSM-7 safe: no emoji, no peso sign, no link — a link would be
    // spoken as "kingslink dot uk slash rate" and nobody would type that.
    const msg = `Hi ${first}, your ticket ${t.ticket_no || t.id} is completed. How did we do? Reply 1 to 5 (5 = excellent). Salamat po! - ${company}`;
    const sms = require('../lib/sms');
    if (!(sms.provider && sms.provider())) return;
    // The queue now enforces once-per-event. The rating_requested_at check above still
    // guards the ticket's own state; this guards the SEND, which is the thing that costs
    // money and annoys a customer when it repeats.
    const out = sms.enqueueSMS({ number: c.contact, message: msg, client_id: t.client_id, type: 'ticket_rating',
      category: 'ticket_completed', key: `ticket:${ticketId}:completed` });
    if (out && out.duplicate) return;                       // already told them; say nothing
    db.prepare('UPDATE tickets SET rating_requested_at=? WHERE id=?').run(localDateTimeStr(), ticketId);
    logUpdate(ticketId, 'Completion + rating request sent to customer', 'System');
  } catch (_) { /* never block a completion over a survey */ }
}

/**
 * Turn an inbound "1".."5" from a customer into a rating on their most recent completed,
 * unrated ticket. Called by routes/sms.js when an incoming message is just a digit.
 * Returns the ticket it rated, or null.
 */
function recordRatingFromSms(clientId, value, rawNumber) {
  const n5 = parseInt(value, 10);
  if (!(n5 >= 1 && n5 <= 5)) return null;
  // Fallback: if the sender's number didn't resolve to a client (contact-format mismatch),
  // match it against clients by last-10-digits so a "5" reply is never silently dropped.
  if (!clientId && rawNumber) {
    try {
      const digits = String(rawNumber).replace(/\D/g, '').slice(-10);
      if (digits.length >= 9) {
        const matches = db.prepare("SELECT id,contact FROM clients WHERE contact IS NOT NULL AND contact!=''").all()
          .filter(x => String(x.contact).replace(/\D/g, '').slice(-10) === digits);
        // Never guess when one mobile appears on multiple subscriber records. The customer can
        // still rate through the account-bound portal; an ambiguous SMS must not rate the wrong job.
        if (matches.length === 1) clientId = matches[0].id;
      }
    } catch (_) {}
  }
  if (!clientId) return null;
  // Only a ticket we actually asked about, completed recently, still unrated.
  const t = db.prepare(`SELECT id, ticket_no FROM tickets
    WHERE client_id=? AND status='completed' AND rating IS NULL AND rating_requested_at IS NOT NULL
      AND completed_at >= datetime('now','localtime','-14 days')
    ORDER BY completed_at DESC LIMIT 1`).get(clientId);
  if (!t) return null;
  db.prepare('UPDATE tickets SET rating=?, rated_at=? WHERE id=?').run(n5, localDateTimeStr(), t.id);
  logUpdate(t.id, `Customer rated ${n5}/5 by SMS`, 'Customer');
  return t;
}
router.notifyCompletion = notifyCompletion;
router.recordRatingFromSms = recordRatingFromSms;

/**
 * SLA watch — alert, never auto-assign.
 *
 * Auto-assignment was the obvious fix and it is the wrong one. pickTechnician() falls back
 * all the way to 'off-duty technician', so an unattended run at 2am would hand an urgent
 * job to someone asleep, set status='assigned', and remove it from urgent_unassigned. The
 * breach would look solved while nobody had seen the ticket. An unassigned ticket that is
 * visibly unassigned is strictly better than one that is falsely assigned.
 *
 * Alerts are deduplicated per (ticket, kind) forever: nobody gets the same warning twice.
 * A ticket that breaches after a due_soon warning still gets the breach alert — different
 * kind, different fact.
 */
try {
  db.exec(`CREATE TABLE IF NOT EXISTS ticket_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    recipient TEXT,
    sent_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(ticket_id, kind)
  )`);
} catch (_) {}
for (const [col, def] of [
  ['delivery_status', "TEXT DEFAULT 'queued'"], ['outbox_id', 'INTEGER'],
  ['last_error', 'TEXT'], ['message', 'TEXT'], ['retry_count', 'INTEGER DEFAULT 0'],
  ['updated_at', 'TEXT'],
]) { try { db.exec(`ALTER TABLE ticket_alerts ADD COLUMN ${col} ${def}`); } catch (_) {} }

function adminAlertNumber() {
  return _setting('sla_alert_number', '') || _setting('cp_contact', '') || null;
}

/**
 * @param {boolean} dryRun  build the alert list and send nothing.
 * Returns { alerts: [{ticket, kind, to, who, message}], sent, suppressed }
 */
function slaWatch(dryRun) {
  const enabled = _setting('sla_alerts_enabled', '0') === '1';
  const company = _setting('cp_name', 'Your ISP');
  const admin = adminAlertNumber();
  const already = db.prepare('SELECT id,delivery_status FROM ticket_alerts WHERE ticket_id=? AND kind=?');
  const mark = db.prepare(`INSERT OR IGNORE INTO ticket_alerts
    (ticket_id,kind,recipient,delivery_status,outbox_id,last_error,message,updated_at)
    VALUES (?,?,?,?,?,?,?,datetime('now','localtime'))`);

  // Auto-generated NOC tickets (offline/device/outage) are monitoring artifacts, not customer
  // helpdesk jobs — the Network Monitor already alerts on outages. Exclude them from SLA SMS so
  // a pool of unassigned offline tickets can't spam the owner with breach texts.
  const open = db.prepare(`SELECT t.*, e.name AS technician_name, e.contact AS technician_contact
    FROM tickets t LEFT JOIN employees e ON t.assigned_employee_id=e.id
    WHERE t.status NOT IN ('completed','cancelled') AND t.sla_due IS NOT NULL
      AND (t.source IS NULL OR t.source NOT IN ('auto-device','auto-offline','auto-outage'))`).all().map(withSla);

  // Alerts with no recipient are DROPPED, not sent. Without this the preview would report
  // "2 alerts" while two urgent unassigned tickets had nowhere to go, and you'd never know.
  const undeliverable = [];
  const alerts = [];
  for (const t of open) {
    const ref = t.ticket_no || ('#' + t.id);
    const hoursLate = t.sla_minutes != null ? Math.round(Math.abs(t.sla_minutes) / 60) : null;

    // 1. Urgent and nobody assigned — the state that becomes a breach.
    if (t.priority === 'urgent' && !t.assigned_employee_id && !already.get(t.id, 'urgent_unassigned')) {
      const msg = `URGENT ticket ${ref} has no technician assigned. ${t.sla_status === 'breached' ? hoursLate + 'h past due' : 'Due in ' + (t.sla_minutes || 0) + ' min'}. - ${company}`;
      if (admin) alerts.push({ ticket: t.id, ref, kind: 'urgent_unassigned', to: admin, who: 'admin', message: msg });
      else undeliverable.push({ ticket: t.id, ref, kind: 'urgent_unassigned', reason: 'no admin alert number configured (set sla_alert_number or the company contact)' });
    }
    // 2. Last hour before the deadline — tell the person who can still act.
    if (t.sla_status === 'due_soon' && !already.get(t.id, 'due_soon')) {
      if (t.technician_contact) alerts.push({ ticket: t.id, ref, kind: 'due_soon', to: t.technician_contact, who: t.technician_name,
        message: `Reminder: ticket ${ref} is due in ${t.sla_minutes} min. ${String(t.subject || '').slice(0, 40)}. - ${company}` });
      else if (admin) alerts.push({ ticket: t.id, ref, kind: 'due_soon', to: admin, who: 'admin',
        message: `Ticket ${ref} is due in ${t.sla_minutes} min and has no technician. - ${company}` });
      else undeliverable.push({ ticket: t.id, ref, kind: 'due_soon', reason: t.assigned_employee_id ? 'technician has no contact number' : 'unassigned and no admin alert number' });
    }
    // 3. Breached. Admin always; technician too, if there is one.
    if (t.sla_status === 'breached' && !already.get(t.id, 'breached')) {
      if (admin) alerts.push({ ticket: t.id, ref, kind: 'breached', to: admin, who: 'admin',
        message: `SLA BREACHED: ticket ${ref} is ${hoursLate}h past due${t.technician_name ? ' (' + t.technician_name + ')' : ' and unassigned'}. - ${company}` });
      else undeliverable.push({ ticket: t.id, ref, kind: 'breached', reason: 'no admin alert number configured' });
      if (t.technician_contact) alerts.push({ ticket: t.id, ref, kind: 'breached_tech', to: t.technician_contact, who: t.technician_name,
        message: `Ticket ${ref} is now ${hoursLate}h past its deadline. Please update or complete it. - ${company}` });
      else if (t.assigned_employee_id) undeliverable.push({ ticket: t.id, ref, kind: 'breached_tech', reason: `${t.technician_name || 'technician'} has no contact number on file` });
    }
  }

  const base = { alerts, undeliverable, admin_number: admin, enabled };
  if (dryRun || !enabled) return { ...base, sent: 0, suppressed: alerts.length, dry_run: !!dryRun };

  const sms = require('../lib/sms');
  if (!(sms.provider && sms.provider())) return { ...base, sent: 0, suppressed: alerts.length, no_gateway: true };
  // Per-recipient daily limit — an outage that spawns dozens of urgent tickets must not
  // machine-gun one tech's phone. Unsent alerts are NOT marked, so they retry when the
  // limit resets tomorrow (or after other alerts age out today).
  const dailyLimit = parseInt(_setting('sla_daily_limit', '10'), 10) || 10;
  const sentToday = to => { try { return db.prepare("SELECT COUNT(*) c FROM sms_outbox WHERE type='sla_alert' AND number=? AND date(created_at)=date('now','localtime')").get(sms.normalizeNumber(to)).c; } catch (_) { return 0; } };
  let sent = 0, limited = 0;
  for (const a of alerts) {
    try {
      if (sentToday(a.to) >= dailyLimit) { limited++; continue; }
      const out = sms.enqueueSMS({ number: a.to, message: a.message, type: 'sla_alert', category: 'sla_alert', key: `sla:${a.ticket}:${a.kind}` });
      const queued = !!(out && (out.ok || out.duplicate));
      const status = queued ? 'queued' : 'undeliverable';
      mark.run(a.ticket, a.kind, a.to, status, out && (out.id || out.of) || null, out && out.error || null, a.message);
      if (queued) {
        logUpdate(a.ticket, `SLA alert (${a.kind}) queued to ${a.who}`, 'System');
        sent++;
      } else {
        undeliverable.push({ ticket: a.ticket, ref: a.ref, kind: a.kind, reason: out && out.error || 'SMS could not be queued' });
        logUpdate(a.ticket, `SLA alert (${a.kind}) was not deliverable: ${out && out.error || 'queue rejected it'}`, 'System');
      }
    } catch (e) { undeliverable.push({ ticket: a.ticket, ref: a.ref, kind: a.kind, reason: e.message }); }
  }
  return { ...base, sent, suppressed: limited };
}
function jobSlaWatch() {
  const r = slaWatch(false);
  const undeliv = r.undeliverable && r.undeliverable.length ? ` — ${r.undeliverable.length} alert(s) had NO RECIPIENT (${r.undeliverable[0].reason})` : '';
  if (!r.enabled) return `DISABLED — ${r.alerts.length} alert(s) would have been sent${undeliv}. Enable sla_alerts_enabled once you are happy with the preview.`;
  if (r.no_gateway) return 'No SMS gateway configured — ' + r.alerts.length + ' alert(s) skipped.';
  return (r.sent ? `${r.sent} SLA alert(s) sent` : 'No new SLA alerts') + undeliv;
}
router.slaWatch = slaWatch;
router.jobSlaWatch = jobSlaWatch;

/**
 * Backfill sla_due on tickets created without one — every ticket raised from the field
 * portal, because that create path never set a deadline.
 *
 * The deadline is RECONSTRUCTED as created_at + slaHours(priority): the deadline the
 * policy would have given them. Not invented data — the policy existed, the writer didn't.
 * Only ever fills NULLs; never rewrites a deadline recorded at the time.
 *
 * This lived in the schema migration, wrapped in `catch (_) {}`. It threw, the error was
 * swallowed, and the migration silently did nothing while reporting success. Now it is an
 * explicit call that returns its own failures.
 */
router.post('/sla/backfill', (req, res) => {
  try {
    const dry = req.query.dry_run === '1' || (req.body && req.body.dry_run);
    const missing = db.prepare("SELECT id, ticket_no, priority, created_at, status FROM tickets WHERE sla_due IS NULL AND created_at IS NOT NULL ORDER BY id").all();
    const upd = db.prepare('UPDATE tickets SET sla_due=? WHERE id=? AND sla_due IS NULL');
    const done = [], failed = [];
    for (const t of missing) {
      try {
        const due = computeSlaDue(t.priority || 'normal', t.created_at);
        if (!due) throw new Error('computeSlaDue returned nothing');
        if (!dry) upd.run(due, t.id);
        done.push({ id: t.id, ticket_no: t.ticket_no, priority: t.priority, created_at: t.created_at, sla_due: due });
      } catch (e) { failed.push({ id: t.id, ticket_no: t.ticket_no, error: e.message }); }
    }
    res.json({ dry_run: !!dry, candidates: missing.length, backfilled: dry ? 0 : done.length, preview: done, failed,
      note: 'sla_due reconstructed from created_at + the SLA hours for that priority. Existing deadlines are never overwritten.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * POST /api/tickets/sla-alerts/silence-backlog?confirm=1
 *
 * Arming the alerts on a system that has been quietly accumulating breaches means the
 * first tick delivers the whole history at once — one technician can receive five texts
 * about jobs he already knows are open. That is not an alert; it is a pile-on, and the
 * cure for it is not to leave the alerts switched off.
 *
 * This writes the `ticket_alerts` dedupe rows for everything currently alertable WITHOUT
 * sending anything. The watch then treats the backlog as already-notified, and only
 * genuinely NEW breaches produce a message.
 *
 * Undeliverable alerts are silenced too. They have no recipient, so they were never going
 * to arrive; recording them keeps the dedupe log honest about what was decided rather than
 * leaving them to re-surface the moment a phone number is filled in.
 *
 * Writes only with ?confirm=1. Without it, this is a preview — because a silenced alert is
 * an alert nobody will ever get, and that deserves to be looked at before it is chosen.
 */
router.post('/sla-alerts/silence-backlog', (req, res) => {
  try {
    const confirm = req.query.confirm === '1' || (req.body && req.body.confirm === true);
    const r = slaWatch(true);   // dry run: builds the list, sends nothing
    const items = [
      ...r.alerts.map(a => ({ ticket: a.ticket, ref: a.ref, kind: a.kind, recipient: a.to, who: a.who })),
      ...(r.undeliverable || []).map(u => ({ ticket: u.ticket, ref: u.ref, kind: u.kind, recipient: null, who: null, reason: u.reason })),
    ];
    const note = 'These alerts will never be sent. Any NEW breach, or a new urgent unassigned ticket, still alerts normally.';
    if (!confirm) return res.json({ dry_run: true, would_silence: items.length, admin_number: r.admin_number, items, note });

    const mark = db.prepare('INSERT OR IGNORE INTO ticket_alerts (ticket_id, kind, recipient) VALUES (?,?,?)');
    const actor = (req.user && req.user.username) || 'Staff';
    let silenced = 0;
    const skipped = [];
    // db.transaction(fn) RETURNS the wrapped function — it does not run it. Calling it is
    // the whole point; without the trailing () this loop never executes and the endpoint
    // cheerfully reports success having written nothing.
    db.transaction(() => {
      for (const i of items) {
        // Marked distinctly from a real send. `GET /sla-alerts` shows the log; a row that
        // reads "SILENCED" must never be mistaken later for evidence somebody was told.
        const tag = i.recipient ? 'SILENCED (would have gone to ' + i.recipient + ')' : 'SILENCED (no recipient)';
        const out = mark.run(i.ticket, i.kind, tag);
        if (out.changes) { silenced++; logUpdate(i.ticket, `SLA alert (${i.kind}) silenced as backlog by ${actor} — not sent`, 'System'); }
        else skipped.push({ ...i, reason: 'already in the alert log' });
      }
    })();
    if (!silenced && items.length && !skipped.length) {
      // Nothing was written and nothing was skipped: the loop did not run. Say so rather
      // than return a success that means nothing.
      return res.status(500).json({ error: 'silence-backlog wrote no rows for ' + items.length + ' items — refusing to report success' });
    }
    res.json({ dry_run: false, silenced, of: items.length, skipped, admin_number: r.admin_number, note });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/tickets/sla-alerts/preview — exactly who would be texted, and what. Sends nothing.
router.get('/sla-alerts/preview', (req, res) => {
  try { res.json(slaWatch(true)); } catch (e) { res.status(500).json({ error: e.message }); }
});
// POST /api/tickets/sla-alerts/run — send now (respects sla_alerts_enabled).
router.post('/sla-alerts/run', (req, res) => {
  try { res.json(slaWatch(false)); } catch (e) { res.status(500).json({ error: e.message }); }
});
/**
 * GET/POST /api/tickets/sla-alerts/config — the alert number and the arming switch.
 *
 * NOT stored through /api/integrations: that endpoint silently drops any key outside its
 * allowlist ("unknown keys ignored"), so saving there would report success and change
 * nothing. Written straight to settings, where slaWatch() reads them.
 */
router.get('/sla-alerts/config', (req, res) => {
  res.json({ number: _setting('sla_alert_number', '') || null, enabled: _setting('sla_alerts_enabled', '0') === '1', company_contact: _setting('cp_contact', '') || null });
});
router.post('/sla-alerts/config', (req, res) => {
  try {
    const b = req.body || {};
    const upsert = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)');
    if (b.number !== undefined) {
      const raw = String(b.number || '').trim();
      if (raw) {
        const sms = require('../lib/sms');
        const norm = sms.normalizeNumber(raw);
        // An alert number that cannot receive SMS is worse than none: the job would report
        // "sent" while the messages died in the queue.
        if (!sms.isValidPhMobile(norm)) return res.status(400).json({ error: 'Enter a valid PH mobile number (09XXXXXXXXX).' });
        upsert.run('sla_alert_number', norm);
      } else upsert.run('sla_alert_number', '');
    }
    if (b.enabled !== undefined) {
      const on = b.enabled === true || b.enabled === '1' || b.enabled === 1;
      // Arming with nowhere to send is the silent failure this whole screen exists to expose.
      if (on && !(_setting('sla_alert_number', '') || _setting('cp_contact', ''))) {
        return res.status(400).json({ error: 'Set an alert number before turning alerts on — otherwise every alert is computed and discarded.' });
      }
      upsert.run('sla_alerts_enabled', on ? '1' : '0');
    }
    res.json({ ok: true, number: _setting('sla_alert_number', '') || null, enabled: _setting('sla_alerts_enabled', '0') === '1' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/tickets/sla-alerts — what has already been sent (the dedup log).
router.get('/sla-alerts', (req, res) => {
  try { res.json(db.prepare(`SELECT a.*, t.ticket_no, t.subject,
      COALESCE(o.status,a.delivery_status) AS delivery_status,
      COALESCE(o.error,a.last_error) AS delivery_error,
      o.sent_at AS outbox_sent_at
    FROM ticket_alerts a LEFT JOIN tickets t ON t.id=a.ticket_id
    LEFT JOIN sms_outbox o ON o.id=a.outbox_id ORDER BY a.sent_at DESC LIMIT 200`).all()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/sla-alerts/:id/retry', (req, res) => {
  try {
    const a = db.prepare('SELECT * FROM ticket_alerts WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'SLA alert not found' });
    if (!a.message) return res.status(409).json({ error: 'This legacy alert has no stored message; use a manual support notification.' });
    const sms = require('../lib/sms');
    const recipient = String(req.body && req.body.recipient || a.recipient || '').trim();
    const attempt = (a.retry_count || 0) + 1;
    const out = sms.enqueueSMS({ number: recipient, message: a.message, type: 'sla_alert', category: 'sla_alert', key: `sla-retry:${a.id}:${attempt}` });
    const status = out && (out.ok || out.duplicate) ? 'queued' : 'undeliverable';
    db.prepare(`UPDATE ticket_alerts SET recipient=?,delivery_status=?,outbox_id=?,last_error=?,retry_count=?,updated_at=datetime('now','localtime') WHERE id=?`)
      .run(recipient, status, out && (out.id || out.of) || null, out && out.error || null, attempt, a.id);
    logUpdate(a.ticket_id, `SLA alert (${a.kind}) retry ${status}${out && out.error ? ': ' + out.error : ''}`, (req.user && req.user.username) || 'Staff');
    res.json({ ok: !!(out && (out.ok || out.duplicate)), status, outbox_id: out && (out.id || out.of) || null, error: out && out.error || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── SMS helpers (never block/throw) ──────────────────────────────────────────
function notifyCustomer(id, msg) { try { const t = db.prepare('SELECT client_id FROM tickets WHERE id=?').get(id); if (!t || !t.client_id) return; const c = db.prepare('SELECT name, contact FROM clients WHERE id=?').get(t.client_id); if (!c || !c.contact) return; const sms = require('../lib/sms'); if (sms.provider && sms.provider()) Promise.resolve(sms.sendSMS({ number: c.contact, message: msg, client_id: t.client_id, type: 'ticket' })).catch(() => {}); } catch (_) {} }
function notifyEmployee(eid, msg) { try { if (!eid) return; try { require('../lib/webpush').notifyEmployee(eid, { title: 'New Job Assigned', body: String(msg).slice(0, 140), url: '/employee', tag: 'jobs' }); } catch (_) {} const e = db.prepare('SELECT name, contact FROM employees WHERE id=?').get(eid); if (!e || !e.contact) return; const sms = require('../lib/sms'); if (sms.provider && sms.provider()) Promise.resolve(sms.sendSMS({ number: e.contact, message: msg, type: 'ticket_tech' })).catch(() => {}); } catch (_) {} }
function logUpdate(id, msg, who) {
  const name = who || 'System';
  try { db.prepare('INSERT INTO ticket_updates (ticket_id, message, author, update_text, updated_by) VALUES (?,?,?,?,?)').run(id, msg, name, msg, name); }
  catch (_) { try { db.prepare('INSERT INTO ticket_updates (ticket_id, message, author) VALUES (?,?,?)').run(id, msg, name); } catch (__) {} }
  // Keep the legacy human-readable timeline while also building a structured, append-only
  // event stream for audit, incident correlation and future reporting.
  try {
    supportOps.appendEvent(id, { type: 'timeline', actor: { type: name === 'System' ? 'system' : 'staff', id: null, name }, message: msg });
  } catch (_) {}
}
function minutesBetween(a, b) { try { const t0 = new Date(String(a).replace(' ', 'T')), t1 = new Date(String(b).replace(' ', 'T')); return Math.max(0, Math.round((t1 - t0) / 60000)); } catch (_) { return null; } }

// ── Repair materials — custody chain (issue → technician → client) ───────────
// A technician's on-hand quantity of an item = issued to them (open) − used on tickets.
/* Stock a technician used directly from My Stock (not against a ticket). ticket_materials cannot
 * hold it — its ticket_id is NOT NULL — so it lives in inventory_transactions under a fixed
 * reference, and every on-hand calculation subtracts it alongside ticket usage. Kept in one place
 * so the field picker, the My Stock screen and the guards can never disagree on what is on hand. */
const FIELD_USE_REF = 'FIELD-USE';
const LOST_REF = 'LOST';
function technicianDirectUsed(techId, itemId) {
  if (!techId || !itemId) return 0;
  return db.prepare(`SELECT COALESCE(SUM(quantity),0) q FROM inventory_transactions
    WHERE technician_id=? AND item_id=? AND movement_type='repair' AND reference=?`).get(techId, itemId, FIELD_USE_REF).q;
}
// Custody adjustments beyond field-use: written off as lost, or moved to/from another technician.
function technicianMoved(techId, itemId, movement) {
  if (!techId || !itemId) return 0;
  return db.prepare("SELECT COALESCE(SUM(quantity),0) q FROM inventory_transactions WHERE technician_id=? AND item_id=? AND movement_type=?").get(techId, itemId, movement).q;
}
/* On-hand custody = issued − used − field-used − lost − transferred-out + transferred-in.
 * Lost and transfers are custody-only movements (the warehouse was already reduced at issue), so
 * they never touch stock quantity — they just move or write off what a technician carries. */
function technicianOnHand(techId, itemId) {
  if (!techId || !itemId) return 0;
  const issued = db.prepare("SELECT COALESCE(SUM(quantity),0) q FROM inventory_deployments WHERE technician_id=? AND item_id=? AND status='issued'").get(techId, itemId).q;
  const used = db.prepare("SELECT COALESCE(SUM(quantity),0) q FROM ticket_materials WHERE technician_id=? AND item_id=?").get(techId, itemId).q;
  return issued - used - technicianDirectUsed(techId, itemId)
    - technicianMoved(techId, itemId, 'lost')
    - technicianMoved(techId, itemId, 'transfer-out')
    + technicianMoved(techId, itemId, 'transfer-in');
}

/* Record stock a technician used in the field for a subscriber or a vendo machine, straight from
 * My Stock. Traces it (client_id or vendo_machine_id) and draws down their custody. Refuses to
 * take more than they carry — the whole point is an accurate on-hand. */
function recordDirectUsage({ technician_id, item_id, quantity, client_id, vendo_machine_id, notes, logged_by }) {
  const techId = Number(technician_id) || null, itemId = Number(item_id) || null;
  const qty = Number(quantity) || 0;
  if (!techId || !itemId) { const e = new Error('technician and item are required'); e.status = 400; throw e; }
  if (!(qty > 0)) { const e = new Error('Quantity must be greater than zero'); e.status = 400; throw e; }
  const clientId = client_id ? Number(client_id) : null;
  const vendoId = vendo_machine_id ? Number(vendo_machine_id) : null;
  if (!clientId && !vendoId) { const e = new Error('Pick a subscriber or a vendo machine'); e.status = 400; throw e; }
  if (clientId && !db.prepare('SELECT 1 x FROM clients WHERE id=?').get(clientId)) { const e = new Error('Subscriber not found'); e.status = 404; throw e; }
  if (vendoId && !db.prepare('SELECT 1 x FROM vendo_machines WHERE id=?').get(vendoId)) { const e = new Error('Vendo machine not found'); e.status = 404; throw e; }
  const onHand = technicianOnHand(techId, itemId);
  if (qty > onHand + 0.0001) { const e = new Error(`You only carry ${onHand} of this — cannot record ${qty} used`); e.status = 400; throw e; }
  const item = db.prepare('SELECT name, unit_cost FROM inventory WHERE id=?').get(itemId);
  const dest = vendoId ? ('vendo #' + vendoId) : ('client #' + clientId);
  db.prepare(`INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,client_id,vendo_machine_id,technician_id,notes,conducted_by,reference)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(itemId, 'out', 'repair', qty, item ? item.unit_cost : null, clientId, vendoId, techId,
         'Field use from My Stock — ' + dest + (notes ? ': ' + String(notes).slice(0, 120) : ''), logged_by || 'System', FIELD_USE_REF);
  return { item: item ? item.name : null, quantity: qty, on_hand: onHand - qty,
           destination: vendoId ? 'vendo' : 'client', destination_id: vendoId || clientId };
}
// A technician's whole stock (for the picker + reconciliation): issued, used, on-hand per item.
function technicianStock(techId) {
  if (!techId) return [];
  return db.prepare(`
    SELECT i.id, i.name, i.unit, i.unit_cost,
      (SELECT COALESCE(SUM(d.quantity),0) FROM inventory_deployments d WHERE d.technician_id=? AND d.item_id=i.id AND d.status='issued') AS issued,
      (SELECT COALESCE(SUM(m.quantity),0) FROM ticket_materials m WHERE m.technician_id=? AND m.item_id=i.id) AS used
    FROM inventory i
    WHERE i.id IN (SELECT item_id FROM inventory_deployments WHERE technician_id=? AND status='issued')
       OR i.id IN (SELECT item_id FROM inventory_transactions WHERE technician_id=? AND movement_type='transfer-in')
    ORDER BY i.name`).all(techId, techId, techId, techId)
    .map(r => ({ ...r, direct_used: technicianDirectUsed(techId, r.id),
      lost: technicianMoved(techId, r.id, 'lost'), transfer_in: technicianMoved(techId, r.id, 'transfer-in'), transfer_out: technicianMoved(techId, r.id, 'transfer-out'),
      on_hand: technicianOnHand(techId, r.id) }))
    .filter(r => r.on_hand !== 0 || r.issued > 0);
}
/* Write off custody as LOST — the technician no longer has it and it wasn't fitted anywhere.
 * Custody-only (warehouse already reduced at issue); refuses to lose more than carried. */
function recordLoss({ technician_id, item_id, quantity, notes, logged_by }) {
  const techId = Number(technician_id) || null, itemId = Number(item_id) || null; const qty = Number(quantity) || 0;
  if (!techId || !itemId) { const e = new Error('technician and item are required'); e.status = 400; throw e; }
  if (!(qty > 0)) { const e = new Error('Quantity must be greater than zero'); e.status = 400; throw e; }
  const onHand = technicianOnHand(techId, itemId);
  if (qty > onHand + 0.0001) { const e = new Error(`Only ${onHand} on hand — cannot write off ${qty} as lost`); e.status = 400; throw e; }
  const item = db.prepare('SELECT name, unit_cost FROM inventory WHERE id=?').get(itemId);
  db.prepare(`INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,technician_id,notes,conducted_by,reference) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(itemId, 'out', 'lost', qty, item ? item.unit_cost : null, techId, 'Marked LOST' + (notes ? ': ' + String(notes).slice(0, 140) : ''), logged_by || 'System', LOST_REF);
  return { item: item ? item.name : null, quantity: qty, on_hand: onHand - qty };
}
/* Move custody of an item from one technician to another. Two linked movements (out of source,
 * into destination) so both on-hand balances stay correct; custody-only, warehouse untouched. */
function recordTransfer({ from_technician_id, to_technician_id, item_id, quantity, notes, logged_by }) {
  const fromId = Number(from_technician_id) || null, toId = Number(to_technician_id) || null, itemId = Number(item_id) || null; const qty = Number(quantity) || 0;
  if (!fromId || !toId || !itemId) { const e = new Error('from technician, to technician and item are required'); e.status = 400; throw e; }
  if (fromId === toId) { const e = new Error('Pick two different technicians'); e.status = 400; throw e; }
  if (!(qty > 0)) { const e = new Error('Quantity must be greater than zero'); e.status = 400; throw e; }
  for (const id of [fromId, toId]) if (!db.prepare('SELECT 1 x FROM employees WHERE id=?').get(id)) { const e = new Error('Technician #' + id + ' not found'); e.status = 404; throw e; }
  const onHand = technicianOnHand(fromId, itemId);
  if (qty > onHand + 0.0001) { const e = new Error(`Source technician only carries ${onHand} — cannot transfer ${qty}`); e.status = 400; throw e; }
  const item = db.prepare('SELECT name, unit_cost FROM inventory WHERE id=?').get(itemId);
  const ref = 'TRANSFER:' + fromId + '>' + toId + ':' + localDateTimeStr();
  const fromName = (db.prepare('SELECT name FROM employees WHERE id=?').get(fromId) || {}).name || ('#' + fromId);
  const toName = (db.prepare('SELECT name FROM employees WHERE id=?').get(toId) || {}).name || ('#' + toId);
  const ins = db.prepare(`INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,technician_id,notes,conducted_by,reference) VALUES (?,?,?,?,?,?,?,?,?)`);
  db.exec('BEGIN');
  try {
    ins.run(itemId, 'out', 'transfer-out', qty, item ? item.unit_cost : null, fromId, 'Transfer to ' + toName + (notes ? ': ' + String(notes).slice(0, 120) : ''), logged_by || 'System', ref);
    ins.run(itemId, 'in', 'transfer-in', qty, item ? item.unit_cost : null, toId, 'Transfer from ' + fromName + (notes ? ': ' + String(notes).slice(0, 120) : ''), logged_by || 'System', ref);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { item: item ? item.name : null, quantity: qty, from: fromName, to: toName, from_on_hand: onHand - qty, to_on_hand: technicianOnHand(toId, itemId) };
}
// Log a material used on a ticket. Custody model: draw from the technician's ISSUED
// stock (warehouse was already deducted at issue). Records who used it for which client.
/* Resolve a ticket's target to a vendo_machines.id (or null) — the link hides three ways in the data:
 *  • target_type='vendo' pointing at a real vendo_machines.id (direct);
 *  • target_type='vendo' whose target_id is actually a network_devices.id (target_id is inconsistent
 *    across tickets) — matched to the machine by MAC;
 *  • target_type='device' where the monitored device IS a vendo box (network_devices.type='vendo') —
 *    also matched by MAC. This is how a device-ticket's parts used to record against nobody.
 * Verified existence + MAC only, never a guess; an unresolvable target stays honestly untraced. */
function resolveVendoTarget(targetType, targetId) {
  if (!targetId) return null;
  const id = Number(targetId); const tt = String(targetType || '');
  try {
    if (tt === 'vendo') { const vm = db.prepare('SELECT id FROM vendo_machines WHERE id=?').get(id); if (vm) return vm.id; }
    if (tt === 'vendo' || tt === 'device') {
      const nd = db.prepare('SELECT type, mac FROM network_devices WHERE id=?').get(id);
      if (nd && nd.mac && (tt === 'vendo' || String(nd.type) === 'vendo')) {
        const bm = db.prepare('SELECT id FROM vendo_machines WHERE mac=?').get(nd.mac);
        if (bm) return bm.id;
      }
    }
  } catch (_) {}
  return null;
}

function logMaterialUsed(ticketId, m) {
  const qty = Number(m.quantity) || 1;
  const tk = db.prepare('SELECT client_id, assigned_employee_id, target_type, target_id FROM tickets WHERE id=?').get(ticketId) || {};
  let clientId = tk.client_id || null;
  // Where the part actually went: a subscriber job traces to the client, a vendo/device job to the
  // MACHINE (resolved verified, by MAC where needed — see resolveVendoTarget).
  const vendoId = resolveVendoTarget(tk.target_type, tk.target_id);
  // Attribution override: when the ticket has neither a subscriber NOR a resolved vendo/device
  // target, honour an explicit client_id supplied at logging time (the "attribute to subscriber"
  // picker) so field material still traces. Gated on !vendoId so a row can never carry both a
  // client and a machine (which would double-count across the subscriber and vendo reports).
  if (!clientId && !vendoId && m.client_id) {
    const cid = Number(m.client_id) || null;
    if (cid && db.prepare('SELECT 1 x FROM clients WHERE id=?').get(cid)) clientId = cid;
  }
  const techId = m.technician_id ? Number(m.technician_id) : (tk.assigned_employee_id || null);
  let itemName = m.item, unit = m.unit || null, itemId = m.item_id ? Number(m.item_id) : null, cost = null;
  let onHand = null, insufficient = false;
  if (itemId) {
    const inv = db.prepare('SELECT id, name, unit, unit_cost FROM inventory WHERE id=?').get(itemId);
    if (inv) {
      itemName = inv.name; unit = inv.unit || unit; cost = inv.unit_cost;
      if (techId) { const before = technicianOnHand(techId, itemId); onHand = before - qty; insufficient = before < qty; }
      // Movement from the tech's custody to the client or vendo machine — does NOT change warehouse qty.
      try { db.prepare('INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,client_id,vendo_machine_id,technician_id,notes,conducted_by,reference) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(itemId, 'out', 'repair', qty, cost, clientId, vendoId, techId, 'Used on ticket #' + ticketId, m.logged_by || 'System', 'TK#' + ticketId); } catch (_) {}
      if (insufficient) logUpdate(ticketId, `⚠ ${itemName}: used ${qty} but technician only carried ${Math.max(0, onHand + qty)} — check issuance`, 'System');
    } else itemId = null;
  }
  db.prepare('INSERT INTO ticket_materials (ticket_id, item, quantity, unit, notes, logged_by, item_id, unit_cost, technician_id, client_id, vendo_machine_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(ticketId, itemName, qty, unit, m.notes || null, m.logged_by || 'System', itemId, cost, techId, clientId, vendoId);
  const techName = techId ? (db.prepare('SELECT name FROM employees WHERE id=?').get(techId) || {}).name : null;
  logUpdate(ticketId, `Material used: ${qty}${unit ? ' ' + unit : ''} ${itemName}${cost != null ? ' (₱' + (cost * qty).toFixed(2) + ')' : ''}${techName ? " — from " + techName + "'s stock" : ''}`, m.logged_by || 'System');
  return { item: itemName, quantity: qty, unit, unit_cost: cost, line_total: cost != null ? cost * qty : null, on_hand: onHand, insufficient, technician_id: techId };
}
// Remove a logged material — returns it to the technician's custody (no warehouse change).
function removeMaterial(ticketId, mid) {
  const m = db.prepare('SELECT * FROM ticket_materials WHERE id=? AND ticket_id=?').get(mid, ticketId);
  if (!m) return false;
  if (m.item_id) {
    try { db.prepare('INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,technician_id,notes,conducted_by) VALUES (?,?,?,?,?,?,?,?)')
      .run(m.item_id, 'in', 'repair_return', m.quantity || 0, m.unit_cost, m.technician_id, 'Reverted from ticket #' + ticketId, 'System'); } catch (_) {}
  }
  db.prepare('DELETE FROM ticket_materials WHERE id=?').run(mid);
  return true;
}

// ── Completion accountability (was the tech actually on-site?) ────────────────
function _setting(key, def) { try { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(key); return (r && r.value != null && r.value !== '') ? r.value : def; } catch (_) { return def; } }
function completionPolicy() {
  return {
    require_photo: _setting('ticket_complete_require_photo', '1') === '1',
    // off  — never checked
    // flag — completion allowed, a missing/far fix is only logged for review
    // block — a live GPS position is REQUIRED to complete; a dead-zone tech may override
    //         with a typed reason (logged), so no one is ever trapped.
    // Default is 'block': a field job closed with no proof of location is the thing this exists
    // to prevent. Dial it back per-site with the ticket_complete_gps_mode setting.
    gps_mode: _setting('ticket_complete_gps_mode', 'block'),
    radius_m: parseInt(_setting('ticket_complete_radius_m', '200'), 10) || 200,
  };
}
/* Did the technician's GPS get near the ticket's site?
 *
 * hasSiteGps and hasTechGps are INDEPENDENT facts and must be reported independently. This
 * used to return `hasTechGps:false` whenever the ticket had no coordinates — bailing out
 * before it even queried the technician's positions. So on every job with no site GPS (vendo
 * runs, internal work, any customer without a pin — most of the board) a technician with a
 * perfect fix was reported as having no location at all, and the completion gate refused them
 * with "your location was not shared". The tech's GPS was never the problem; the question was
 * never asked.
 *
 * Now: report what is actually true of each. No site pin means we cannot measure a distance —
 * it does not mean the technician has no position.
 */
function onSiteCheck(ticketId, techId, radiusM) {
  const t = db.prepare("SELECT t.id, t.gps_lat, t.gps_lng, t.created_at, c.gps_lat AS clat, c.gps_lng AS clng FROM tickets t LEFT JOIN clients c ON t.client_id=c.id WHERE t.id=?").get(ticketId);
  if (!t) return { hasSiteGps: false, hasTechGps: false, verified: false, distance: null };
  const slat = t.gps_lat != null ? t.gps_lat : t.clat, slng = t.gps_lng != null ? t.gps_lng : t.clng;
  const hasSiteGps = slat != null && slng != null;
  const pts = techId ? db.prepare("SELECT lat, lng FROM employee_locations WHERE employee_id=? AND accepted=1 AND created_at>=?").all(techId, t.created_at || '2000-01-01') : [];
  const hasTechGps = pts.length > 0;
  // Nothing to compare against, or nothing to compare with → no distance, but the flags stand.
  if (!hasSiteGps || !hasTechGps) return { hasSiteGps, hasTechGps, verified: false, distance: null };
  let min = Infinity; for (const p of pts) { const d = haversineKm(p.lat, p.lng, slat, slng); if (d != null && d < min) min = d; }
  const distance = min === Infinity ? null : Math.round(min * 1000);
  return { hasSiteGps, hasTechGps, verified: distance != null && distance <= (radiusM || 200), distance };
}
/* Gate a technician-initiated completion. Returns {ok, ...} or {error, code}.
 *
 * opts.override_reason — when GPS cannot be produced (dead-zone, no fix, or a wrong site
 *   coordinate on file), the technician may type a reason. Completion then proceeds, flagged,
 *   with the reason on the timeline. This is the escape hatch that keeps "block" from ever
 *   trapping someone at a real job — but it is never silent.
 */
function gateTechnicianCompletion(ticketId, techId, opts = {}) {
  const pol = completionPolicy();
  const who = opts.actor || 'System';
  if (pol.require_photo) {
    const photos = db.prepare('SELECT COUNT(*) c FROM ticket_photos WHERE ticket_id=?').get(ticketId).c;
    if (!photos) return { error: 'Attach an after-photo of the finished job before completing.', code: 400 };
  }
  const chk = onSiteCheck(ticketId, techId, pol.radius_m);
  const override = String(opts.override_reason || '').trim();

  if (pol.gps_mode === 'block') {
    // Every field completion needs a live position. No fix at all → block, unless overridden.
    if (!chk.hasTechGps) {
      if (override.length >= 3) {
        try { db.prepare('UPDATE tickets SET site_verified=0, completion_distance_m=NULL WHERE id=?').run(ticketId); } catch (_) {}
        logUpdate(ticketId, `⚠ Completed with NO GPS position — override: "${override.slice(0, 140)}" — flagged for review`, who);
        return { ok: true, site_verified: 0, distance: null, gps_overridden: true };
      }
      return { error: 'Your location was not shared, so this job cannot be closed normally. Turn on GPS and duty, or tap "GPS unavailable" and give a reason.', code: 400, needs_gps: true };
    }
    // A live fix exists but sits outside the radius of a KNOWN site → block, unless overridden.
    // (A site coordinate on file can be wrong; the override protects a tech who really is there.)
    if (chk.hasSiteGps && !chk.verified) {
      if (override.length >= 3) {
        try { db.prepare('UPDATE tickets SET site_verified=0, completion_distance_m=? WHERE id=?').run(chk.distance, ticketId); } catch (_) {}
        logUpdate(ticketId, `⚠ Completed ${chk.distance != null ? chk.distance + 'm from site' : 'off-site'} — override: "${override.slice(0, 140)}" — flagged for review`, who);
        return { ok: true, site_verified: 0, distance: chk.distance, gps_overridden: true };
      }
      return { error: `You are ${chk.distance != null ? chk.distance + 'm' : 'too far'} from the job location (limit ${pol.radius_m}m). Move on-site to complete, or tap "GPS unavailable" if the pin is wrong.`, code: 400, too_far: true, distance: chk.distance };
    }
  }

  const verified = chk.verified ? 1 : 0;
  try { db.prepare('UPDATE tickets SET site_verified=?, completion_distance_m=? WHERE id=?').run(verified, chk.distance, ticketId); } catch (_) {}
  if (!verified && pol.gps_mode !== 'off') logUpdate(ticketId, `⚠ Completed without on-site GPS confirmation${chk.distance != null ? ' (nearest ' + chk.distance + 'm)' : chk.hasSiteGps ? ' (no GPS trail)' : ' (no site GPS on file)'} — flagged for review`, who);
  return { ok: true, site_verified: verified, distance: chk.distance };
}

// A technician's service_area may list several barangays ("Poblacion, San Roque"),
// or a wildcard ("*" / "all" / "any") meaning they cover every barangay.
// Returns true if `barangay` (already lowercased) is covered.
function areaCovers(serviceArea, barangay) {
  if (!serviceArea || !barangay) return false;
  const list = String(serviceArea).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (list.some(s => s === '*' || s === 'all' || s === 'any')) return true;   // covers everywhere
  return list.includes(barangay);
}
function haversineKm(la1, lo1, la2, lo2) { if ([la1, lo1, la2, lo2].some(v => v == null)) return null; const R = 6371, d = x => x * Math.PI / 180; const dLa = d(la2 - la1), dLo = d(lo2 - lo1); const a = Math.sin(dLa/2)**2 + Math.cos(d(la1))*Math.cos(d(la2))*Math.sin(dLo/2)**2; return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)); }

// ── Rule-based auto-assignment ────────────────────────────────────────────────
// Rules, in strict order:
//   1. Technician must be AVAILABLE (active + on duty).
//   2. Technician must BELONG TO the customer's service area (hard filter when the
//      ticket has a barangay; if the ticket has none, area isn't required).
//   3. Fewest active tickets.
//   4. Tie → oldest last-assignment time.
//      (nearest GPS kept only as a final tiebreak.)
function rankTechnicians(ticket) {
  // Every configured technician (active + flagged/positioned as technician).
  const techs = db.prepare(`SELECT id, name, contact, service_area, on_duty, last_lat, last_lng, last_assigned_at,
      (SELECT COUNT(*) FROM tickets t WHERE (t.assigned_employee_id=e.id OR t.id IN (SELECT ticket_id FROM ticket_assignees WHERE employee_id=e.id))
         AND t.status IN ('new','assigned','ongoing')) AS active_count
    FROM employees e
    WHERE COALESCE(e.status,'active')='active'
      AND (e.is_technician=1 OR LOWER(COALESCE(e.position,'')) LIKE '%tech%')`).all();
  const tLat = ticket.gps_lat != null ? ticket.gps_lat : ticket.client_lat;
  const tLng = ticket.gps_lng != null ? ticket.gps_lng : ticket.client_lng;
  const area = String(ticket.barangay || '').trim().toLowerCase();
  const cand = techs.map(t => ({
    ...t,
    distance_km: haversineKm(tLat, tLng, t.last_lat, t.last_lng),
    _duty: !!t.on_duty,
    // A technician may cover several barangays (comma-separated); match if any equals the ticket's.
    _area: area ? areaCovers(t.service_area, area) : true,
  }));
  const sorter = (a, b) =>
    (a.active_count - b.active_count) ||                                              // fewest active tickets
    (String(a.last_assigned_at || '').localeCompare(String(b.last_assigned_at || ''))) || // oldest last-assignment
    ((a.distance_km == null ? 1e9 : a.distance_km) - (b.distance_km == null ? 1e9 : b.distance_km));
  return { candidates: cand.sort(sorter), area: !!area };
}
// Pick the best technician with a graded fallback; report which rule (if any) was relaxed.
// HARD RULE: auto-assign never picks an OFF-DUTY technician. A ticket that no on-duty tech
// can take is left UNASSIGNED (it surfaces in the field "available tickets" pool for pickup),
// rather than dumped on someone who isn't working. `reason` explains a null pick.
function pickTechnician(ticket) {
  const { candidates, area } = rankTechnicians(ticket);
  if (!candidates.length) return { pick: null, relaxed: 'none', ranked: [], reason: 'none-configured' };
  const tiers = [
    { reason: null,                     list: candidates.filter(t => t._duty && t._area) },      // ideal: on-duty, in area
    { reason: 'on-duty tech outside the service area', list: candidates.filter(t => t._duty) },  // on-duty, any area
  ];
  for (const tier of tiers) { if (tier.list.length) return { pick: tier.list[0], relaxed: tier.reason, ranked: tier.list }; }
  // Technicians exist but none are on duty — do NOT fall back to off-duty. Leave it unassigned.
  return { pick: null, relaxed: 'none', ranked: [], reason: 'none-on-duty' };
}
// Rough ETA in minutes from a distance (urban ~25 km/h). Null if distance unknown.
function etaMinutes(km) { return km == null ? null : Math.max(5, Math.round(km / 25 * 60)); }

/* ── Orphaned jobs: retry the assignment that never happened ───────────────────
 * autoAssignTicket() runs exactly once, at creation, and pickTechnician() rightly refuses to
 * hand a job to an off-duty technician. Nothing ever tries again. So a client line that drops
 * at 21:40 logs "no technician on duty — left unassigned for field pickup" and is STILL
 * orphaned at 06:00 when the whole team is standing in the office: it belongs to nobody and
 * appears on nobody's Home.
 *
 * NOT every unassigned job is one of these, and the difference matters. Three kinds sit in that
 * lane and only the first is ours:
 *   1. auto-assign TRIED and found nobody on duty  -> a genuine orphan; retry it.
 *   2. createDeviceTicket() never called auto-assign at all, because ticket_auto_assign_infra
 *      defaults off ON PURPOSE: a power cut spawns a burst of infra tickets and dispatching
 *      each would SMS-blast whoever is on duty. Those belong in the pool by design, and the
 *      Home pool card is what surfaces them. Leave them.
 *   3. a dispatcher deliberately took the job off someone. Theirs, not ours.
 *
 * The marker query separates all three by construction: only (1) carries the "no technician on
 * duty" log, so (2) is untouched and the ticket_auto_assign_infra setting keeps meaning what it
 * says — and if an operator ever turns that setting ON, its tickets start carrying the marker
 * and this sweep picks them up too, which is the behaviour they asked for.
 *
 * assigned_at IS NULL is NOT enough to identify "never assigned", and an adversarial review
 * caught it: autoReassignStale() — the existing 'Auto-Reassign Unaccepted' job, on this very
 * same 5-minute cadence — returns unaccepted jobs to the pool with
 *     UPDATE tickets SET assigned_employee_id=NULL, assigned_to=NULL, status='new', assigned_at=NULL
 * It CLEARS the field this guard trusts. So: sweep assigns an orphan to Jovanni and texts him;
 * Jovanni is up a pole and does not accept within ticket_accept_timeout_min; the stale job is
 * returned to the pool with assigned_at wiped; the sweep sees a "never assigned" orphan again
 * and re-dispatches it, with another SMS — every ten minutes, for ever. Two schedulers fighting
 * over one ticket, and a technician's phone paying for it.
 * The permanent record is the LOG, not the column. A ticket that has ever been assigned carries
 * "Auto-assigned to …" or "Assigned to …"/"Team assigned: …", and one that dispatch handed back
 * carries "returned to the dispatch pool" — none of which any UPDATE erases. Excluding those
 * kills the loop and leaves autoReassignStale's decisions standing, which is its job, not ours.
 *
 * Most urgent first, so the best-placed technician gets the worst job rather than whichever row
 * SQLite happened to return.
 */
function assignableTechsOnDuty() {
  // The SAME predicate rankTechnicians() uses. If it disagrees, we would sweep, fail on every
  // ticket, and do it again in five minutes.
  return db.prepare(`SELECT COUNT(*) n FROM employees e
    WHERE COALESCE(e.status,'active')='active'
      AND (e.is_technician=1 OR LOWER(COALESCE(e.position,'')) LIKE '%tech%')
      AND e.on_duty=1`).get().n;
}
// Each assignment pushes and texts the technician. A night of bad weather can leave a long
// backlog, and placing all of it the instant someone clocks in would hand one man a wall of
// notifications and a queue he cannot read — the same blast ticket_auto_assign_infra exists to
// avoid. A few per pass, most urgent first, every 5 minutes: the backlog still drains, at a
// pace a person can absorb, and the rest stay visible in the pool meanwhile.
const ORPHAN_BATCH = 4;
function assignOrphans() {
  if (_setting('ticket_orphan_retry', '1') !== '1') return 'disabled (ticket_orphan_retry=0)';
  // Respect the operator's own auto-assign switch. If they have turned dispatch off, a
  // background sweep quietly dispatching anyway would be the system overruling them.
  if (_setting('ticket_auto_assign', '1') !== '1') return 'auto-assign is off (ticket_auto_assign=0)';
  if (!assignableTechsOnDuty()) return 'nobody on duty — nothing attempted';
  // The marker is NOT proof a ticket came from the creation path, and the review proved it:
  // POST /auto-assign-pool calls autoAssignTicket() non-quiet over EVERY unassigned open ticket
  // with no source filter, so one admin tapping "Dispatch pool" while nobody is clocked in
  // stamps "no technician on duty" onto infra tickets too. Before this sweep that was an inert
  // log line; with it, it would have become a permanent, unattended subscription to exactly the
  // power-cut SMS burst that ticket_auto_assign_infra='0' exists to prevent. Source-scope it, so
  // the setting governs this job as well — turn it on and infra joins in, which is what it says.
  const infraOptIn = _setting('ticket_auto_assign_infra', '0') === '1';
  const orphans = db.prepare(`
    SELECT t.id, t.ticket_no FROM tickets t
    WHERE t.assigned_employee_id IS NULL
      AND t.assigned_at IS NULL
      AND t.status NOT IN ('completed','cancelled')
      AND (? = 1 OR COALESCE(t.source,'') NOT IN ('auto-device','auto-outage'))
      AND EXISTS (SELECT 1 FROM ticket_updates u WHERE u.ticket_id=t.id
                    AND u.message LIKE 'Auto-assign: no technician on duty%')
      -- Never been assigned to anyone, and never handed back by dispatch. The log is the only
      -- durable record of that: autoReassignStale() nulls assigned_at (see the note above).
      AND NOT EXISTS (SELECT 1 FROM ticket_updates u2 WHERE u2.ticket_id=t.id
                    AND (u2.message LIKE 'Auto-assigned to %'
                      OR u2.message LIKE 'Assigned to %'
                      OR u2.message LIKE 'Team assigned:%'
                      OR u2.message LIKE '%returned to the dispatch pool%'))
    ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
             COALESCE(t.sla_due, t.created_at)`).all(infraOptIn ? 1 : 0);
  if (!orphans.length) return 'no orphaned jobs waiting';
  const batch = orphans.slice(0, ORPHAN_BATCH);
  const placed = [];
  let stuck = 0;
  for (const t of batch) {
    try {
      // quiet: no repeat failure logs, and no "your technician is on the way" to the customer.
      const r = autoAssignTicket(t.id, 'Auto-assign', { quiet: true });
      if (r && !r.none) placed.push(t.ticket_no || ('#' + t.id)); else stuck++;
    } catch (_) { stuck++; }
  }
  const rest = orphans.length - batch.length;
  if (!placed.length) return `${orphans.length} orphaned job(s) still unplaced`;
  return `${placed.length} orphaned job(s) assigned (${placed.join(', ')})`
       + (stuck ? `, ${stuck} unplaced` : '')
       + (rest ? `, ${rest} queued for the next pass` : '');
}
// Assign a technician to a ticket (used by manual and auto paths).
function doAssign(ticketId, empId, opts = {}) {
  const team = opts.team && opts.team.length ? opts.team : [empId];
  const result = supportOps.assignTicket(ticketId, empId, team, {
    vehicle_id: n(opts.vehicle_id), scheduled_at: n(opts.scheduled_at),
    actor: opts.actor || { type: 'system', id: null, name: 'System' },
    request_id: opts.request_id || null,
  });
  return result.lead;
}

// ── List / stats / board / map ────────────────────────────────────────────────
// Shared filter builder for the list AND the board (so the filter bar works on both).
function ticketFilterConds(query) {
  const { status, priority, category, assigned_employee_id, overdue, unassigned, q, date, barangay } = query || {};
  const cd = ['t.archived_at IS NULL'], p = [];
  if (status) { cd.push('t.status=?'); p.push(status); }
  if (priority) { cd.push('t.priority=?'); p.push(priority); }
  if (category) { cd.push('t.category=?'); p.push(category); }
  if (assigned_employee_id) { cd.push('t.assigned_employee_id=?'); p.push(assigned_employee_id); }
  if (barangay) { cd.push('t.barangay=?'); p.push(barangay); }
  if (unassigned === '1') cd.push('t.assigned_employee_id IS NULL');
  // NOC (auto-generated infra/outage) vs Helpdesk (customer/staff-raised) split.
  if (query.kind === 'noc') cd.push("t.source IN ('auto-device','auto-offline','auto-outage')");
  else if (query.kind === 'helpdesk') cd.push("(t.source IS NULL OR t.source NOT IN ('auto-device','auto-offline','auto-outage'))");
  if (overdue === '1') cd.push("t.sla_due IS NOT NULL AND t.sla_due < datetime('now','localtime') AND t.status NOT IN ('completed','cancelled')");
  // Named date windows keyed on the ticket creation date (local time).
  if (date === 'today') cd.push("date(t.created_at)=date('now','localtime')");
  else if (date === 'yesterday') cd.push("date(t.created_at)=date('now','localtime','-1 day')");
  else if (date === 'week') cd.push("date(t.created_at)>=date('now','localtime','weekday 0','-6 days')");
  else if (date === 'month') cd.push("strftime('%Y-%m',t.created_at)=strftime('%Y-%m','now','localtime')");
  if (q) { cd.push('(t.subject LIKE ? OR t.description LIKE ? OR t.ticket_no LIKE ? OR c.name LIKE ? OR c.contact LIKE ? OR e.name LIKE ?)'); const l = '%' + q + '%'; p.push(l, l, l, l, l, l); }
  return { cd, p };
}
router.get('/', (req, res) => {
  try {
    const { cd, p } = ticketFilterConds(req.query);
    const w = cd.length ? ' WHERE ' + cd.join(' AND ') : '';
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 1000);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    res.setHeader('X-Page-Limit', String(limit)); res.setHeader('X-Page-Offset', String(offset));
    res.json(db.prepare(SELECT + w + ticketListOrder(req.query) + ' LIMIT ? OFFSET ?').all(...p, limit, offset).map(withSla));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/stats', (req, res) => {
  try {
    const kw = supportOps.kindWhere(req.query.kind || 'helpdesk', 't');
    const one = s => db.prepare(s).get().c;
    const st = {}; for (const s of STATUSES) st[s] = one(`SELECT COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.status='${s}'`);
    res.json({
      ...st,
      urgent: one(`SELECT COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.priority='urgent' AND t.status NOT IN ('completed','cancelled')`),
      unassigned: one(`SELECT COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.assigned_employee_id IS NULL AND t.status NOT IN ('completed','cancelled')`),
      sla_breached: one(`SELECT COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.sla_due IS NOT NULL AND t.sla_due < datetime('now','localtime') AND t.status NOT IN ('completed','cancelled')`),
      // The number that lets you PREVENT a breach instead of counting one afterwards.
      sla_due_soon: one(`SELECT COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.sla_due IS NOT NULL AND t.status NOT IN ('completed','cancelled') AND t.sla_due >= datetime('now','localtime') AND t.sla_due <= datetime('now','localtime','+1 hour')`),
      // Urgent AND nobody assigned — the tickets that turn into breaches.
      urgent_unassigned: one(`SELECT COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.priority='urgent' AND t.assigned_employee_id IS NULL AND t.status NOT IN ('completed','cancelled')`),
      // Already breached AND still nobody on it — the dispatcher's must-act-now lane.
      unassigned_breaching: one(`SELECT COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.assigned_employee_id IS NULL AND t.status NOT IN ('completed','cancelled') AND t.sla_due IS NOT NULL AND t.sla_due < datetime('now','localtime')`),
      // Completion quality, judged against the deadline the ticket actually had.
      sla_met: one(`SELECT COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.status='completed' AND t.sla_due IS NOT NULL AND t.completed_at IS NOT NULL AND t.completed_at <= t.sla_due`),
      sla_missed: one(`SELECT COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.status='completed' AND t.sla_due IS NOT NULL AND t.completed_at IS NOT NULL AND t.completed_at > t.sla_due`),
      // Completed but not judgeable — no deadline or no completion timestamp on file.
      // Reported separately so compliance is never inflated by tickets nobody measured.
      sla_unmeasured: one(`SELECT COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.status='completed' AND (t.sla_due IS NULL OR t.completed_at IS NULL)`),
      // Feedback loop health.
      rating_avg: (db.prepare(`SELECT ROUND(AVG(t.rating),2) a FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.rating IS NOT NULL`).get() || {}).a,
      rating_count: one(`SELECT COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.rating IS NOT NULL`),
      awaiting_rating: one(`SELECT COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.status='completed' AND t.rating IS NULL AND t.rating_requested_at IS NOT NULL`),
      never_asked: one(`SELECT COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.status='completed' AND t.rating IS NULL AND t.rating_requested_at IS NULL`),
      by_category: db.prepare(`SELECT COALESCE(t.category,'other') category, COUNT(*) c FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND t.status NOT IN ('completed','cancelled') GROUP BY t.category ORDER BY c DESC`).all(),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/tickets/sla-watch — what is about to breach, and what already has.
// The dispatch view: urgent and unassigned first, then due within the hour.
router.get('/sla-watch', (req, res) => {
  try {
    const kw = supportOps.kindWhere(req.query.kind || 'helpdesk', 't');
    const rows = db.prepare(`${SELECT}
      WHERE t.archived_at IS NULL AND ${kw} AND t.status NOT IN ('completed','cancelled') AND t.sla_due IS NOT NULL
      ORDER BY t.sla_due ASC`).all().map(withSla);
    const breached = rows.filter(r => r.sla_status === 'breached');
    const dueSoon  = rows.filter(r => r.sla_status === 'due_soon');
    const unassignedUrgent = rows.filter(r => !r.assigned_employee_id && r.priority === 'urgent');
    const shape = r => ({ id: r.id, ticket_no: r.ticket_no, subject: r.subject, priority: r.priority,
      client: r.client_name, technician: r.technician_name, status: r.status,
      sla_due: r.sla_due, minutes: r.sla_minutes, assigned: !!r.assigned_employee_id });
    res.json({
      breached: breached.map(shape),
      due_soon: dueSoon.map(shape),
      urgent_unassigned: unassignedUrgent.map(shape),
      counts: { breached: breached.length, due_soon: dueSoon.length, urgent_unassigned: unassignedUrgent.length },
      note: 'due_soon = within 60 minutes of the deadline. Assign these before they become breaches.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/board', (req, res) => {
  try {
    // Active tickets always show; completed/cancelled only on the day they closed
    // (so the board stays a live worklist). EXCEPT when the filter bar explicitly asks
    // for a closed status — that is the user requesting history, and hiding all but
    // today's made completed work unreviewable (the list view is hidden in the UI).
    const wantsClosed = req.query.status === 'completed' || req.query.status === 'cancelled';
    const base = wantsClosed ? '1=1' :
      "((t.status NOT IN ('completed','cancelled'))" +
      " OR (t.status='completed' AND date(COALESCE(t.completed_at,t.updated_at,t.created_at))=date('now','localtime'))" +
      " OR (t.status='cancelled' AND date(COALESCE(t.cancelled_at,t.updated_at,t.created_at))=date('now','localtime')))";
    // Apply the same filter bar (status/date/area/category/tech/overdue/search) as the list.
    const { cd, p } = ticketFilterConds(req.query);
    const w = ' WHERE ' + [base].concat(cd).join(' AND ');
    const rows = db.prepare(SELECT + w + BOARD_ORDER).all(...p).map(withSla);
    const board = {}; for (const s of STATUSES) board[s] = [];
    for (const r of rows) (board[r.status] || (board[r.status] = [])).push(r);
    res.json(board);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/map', (req, res) => {
  try {
    const kw = supportOps.kindWhere(req.query.kind || 'helpdesk', 't');
    const rows = db.prepare(SELECT + ` WHERE t.archived_at IS NULL AND ${kw} AND (t.gps_lat IS NOT NULL OR c.gps_lat IS NOT NULL) AND t.status NOT IN ('completed','cancelled')` + OPEN_ORDER).all();
    res.json(rows.map(r => withSla({ ...r, lat: r.gps_lat != null ? r.gps_lat : r.client_lat, lng: r.gps_lng != null ? r.gps_lng : r.client_lng })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Minimal location-only context for the dispatch map. This stays under the tickets
// module so support staff can orient a field job without being granted the complete
// Clients or Vendo modules (and without exposing PPPoE or portal credentials).
router.get('/map-assets', (req, res) => {
  try {
    const subscribers = db.prepare(`SELECT c.id, c.name, c.contact, c.address, c.status,
        c.next_due_date, c.gps_lat AS lat, c.gps_lng AS lng, p.name AS plan_name
      FROM clients c LEFT JOIN plans p ON p.id=c.plan_id
      WHERE c.gps_lat IS NOT NULL AND c.gps_lng IS NOT NULL
      ORDER BY c.name`).all();
    const vendos = db.prepare(`SELECT m.id, m.name, m.group_name, m.address, m.status,
        m.partner_name, m.gps_lat AS lat, m.gps_lng AS lng,
        (SELECT MAX(date(COALESCE(s.end_time,s.start_time)))
          FROM vendo_sessions s WHERE s.machine_id=m.id) AS last_collected
      FROM vendo_machines m
      WHERE m.gps_lat IS NOT NULL AND m.gps_lng IS NOT NULL
      ORDER BY m.group_name, m.name`).all();
    res.json({ subscribers, vendos });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/technicians', (req, res) => {
  try { res.json(db.prepare("SELECT id, name, position, department, service_area, on_duty, is_technician FROM employees WHERE COALESCE(status,'active')='active' ORDER BY name").all()); } catch (e) { res.status(500).json({ error: e.message }); }
});
// Inventory items for the repair-materials picker (kept under the tickets module so
// support staff/technicians can pick parts without full inventory access).
router.get('/inventory-items', (req, res) => {
  try { res.json(db.prepare("SELECT id, name, unit, quantity, unit_cost, selling_price FROM inventory ORDER BY name").all()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// Lightweight customer picker for the New Ticket form — lets support staff (who lack the
// full clients module) choose a customer without exposing billing/management.
router.get('/clients-list', (req, res) => {
  try { res.json(db.prepare("SELECT id, name, contact, address, barangay, gps_lat, gps_lng FROM clients ORDER BY name").all()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// Completion accountability policy (owner-configurable, case-to-case) + dispatch toggles.
function dispatchConfig() {
  // Live eligibility so the UI can show WHO would actually receive an auto-assigned ticket
  // right now — auto-assign only ever picks an on-duty active technician.
  let on_duty_techs = 0, total_techs = 0, pooled = 0;
  const isTech = "(is_technician=1 OR LOWER(COALESCE(position,'')) LIKE '%tech%')";
  try {
    total_techs = db.prepare(`SELECT COUNT(*) c FROM employees WHERE COALESCE(status,'active')='active' AND ${isTech}`).get().c;
    on_duty_techs = db.prepare(`SELECT COUNT(*) c FROM employees WHERE COALESCE(status,'active')='active' AND on_duty=1 AND ${isTech}`).get().c;
    pooled = db.prepare("SELECT COUNT(*) c FROM tickets WHERE assigned_employee_id IS NULL AND status NOT IN ('completed','cancelled')").get().c;
  } catch (_) {}
  return {
    auto_assign: _setting('ticket_auto_assign', '1') === '1',            // customer/staff tickets
    auto_assign_infra: _setting('ticket_auto_assign_infra', '0') === '1', // device-down / outage tickets
    accept_timeout_min: parseInt(_setting('ticket_accept_timeout_min', '10'), 10) || 10,
    on_duty_techs, total_techs, pooled,
  };
}
router.get('/complete-policy', (req, res) => { try { res.json({ ...completionPolicy(), ...dispatchConfig() }); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/complete-policy', (req, res) => {
  try {
    if (!req.user || (req.user.role && req.user.role !== 'admin')) return res.status(403).json({ error: 'Only administrators can change the completion policy.' });
    const b = req.body || {};
    const set = (k, v) => { const e = db.prepare('SELECT 1 FROM settings WHERE key=?').get(k); if (e) db.prepare('UPDATE settings SET value=? WHERE key=?').run(String(v), k); else db.prepare('INSERT INTO settings (key,value) VALUES (?,?)').run(k, String(v)); };
    if ('require_photo' in b) set('ticket_complete_require_photo', b.require_photo ? '1' : '0');
    if ('gps_mode' in b) set('ticket_complete_gps_mode', ['off', 'flag', 'block'].includes(b.gps_mode) ? b.gps_mode : 'flag');
    if ('radius_m' in b) set('ticket_complete_radius_m', String(parseInt(b.radius_m, 10) || 200));
    if ('auto_assign' in b) set('ticket_auto_assign', b.auto_assign ? '1' : '0');
    if ('auto_assign_infra' in b) set('ticket_auto_assign_infra', b.auto_assign_infra ? '1' : '0');
    if ('accept_timeout_min' in b) set('ticket_accept_timeout_min', String(Math.max(2, parseInt(b.accept_timeout_min, 10) || 10)));
    res.json({ ...completionPolicy(), ...dispatchConfig() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Non-customer ticket targets (vendo machine / FTTH plant / network-server) for the picker.
router.get('/targets/:type', (req, res) => {
  try {
    const t = req.params.type; let rows = [];
    if (t === 'vendo') rows = db.prepare("SELECT id, name AS label, location AS sub, gps_lat, gps_lng FROM vendo_machines ORDER BY name").all();
    else if (t === 'network') rows = db.prepare("SELECT id, name AS label, host AS sub, NULL AS gps_lat, NULL AS gps_lng FROM mikrotik_routers ORDER BY name").all();
    else if (t === 'osp') rows = db.prepare("SELECT id, COALESCE(NULLIF(label,''), type) AS label, location_name AS sub, gps_lat, gps_lng FROM osp_equipment ORDER BY label").all();
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// A technician's on-hand issued stock (for the materials picker + reconciliation).
router.get('/technician-stock/:techId', (req, res) => {
  try { res.json(technicianStock(req.params.techId)); } catch (e) { res.status(500).json({ error: e.message }); }
});
// Write off a technician's custody as LOST (admin).
router.post('/stock/loss', (req, res) => {
  try {
    if (!req.user || (req.user.role && req.user.role !== 'admin')) return res.status(403).json({ error: 'Administrators only.' });
    const b = req.body || {};
    res.json({ ok: true, ...recordLoss({ technician_id: b.technician_id, item_id: b.item_id, quantity: b.quantity, notes: b.notes, logged_by: (req.user && req.user.username) || 'Admin' }) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// Transfer custody of an item from one technician to another (admin).
router.post('/stock/transfer', (req, res) => {
  try {
    if (!req.user || (req.user.role && req.user.role !== 'admin')) return res.status(403).json({ error: 'Administrators only.' });
    const b = req.body || {};
    res.json({ ok: true, ...recordTransfer({ from_technician_id: b.from_technician_id, to_technician_id: b.to_technician_id, item_id: b.item_id, quantity: b.quantity, notes: b.notes, logged_by: (req.user && req.user.username) || 'Admin' }) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.get('/technician-locations', (req, res) => {
  try {
    const rows = db.prepare(`SELECT e.id, e.name,
        CASE WHEN e.photo LIKE 'data:image/%' THEN 1 ELSE 0 END AS has_photo,
        e.position, e.contact, e.service_area, e.on_duty,
        e.duty_started_at, e.last_lat AS lat, e.last_lng AS lng, e.last_location_at,
        (SELECT COUNT(*) FROM employee_locations el WHERE el.employee_id=e.id AND el.accepted=1 AND date(el.created_at)=date('now','localtime')) AS trail_points_today,
        lp.accuracy AS gps_accuracy_m, lp.speed_mps, lp.heading_deg, lp.battery_pct, lp.battery_optimized,
        lp.source AS gps_source, lp.quality AS gps_quality, lp.device_id,
        gd.device_id AS gps_registered_device_id, gd.app_version AS gps_app_version, gd.platform AS gps_platform, gd.permission_state AS gps_permission_state,
        gd.approved AS gps_device_approved, gd.last_seen_at AS gps_device_seen_at, gd.battery_optimized AS gps_battery_optimized,
        la.reject_reason AS gps_last_reject_reason, la.quality AS gps_last_attempt_quality,
        (SELECT message FROM employee_gps_alerts ga WHERE ga.employee_id=e.id AND ga.status='open' ORDER BY ga.id DESC LIMIT 1) AS gps_alert,
        at.id AS current_ticket_id, at.ticket_no AS current_ticket_no,
        at.subject AS current_ticket_subject, at.status AS current_ticket_status,
        at.stage AS current_ticket_stage
      FROM employees e
      LEFT JOIN employee_locations lp ON lp.id=(SELECT z.id FROM employee_locations z WHERE z.employee_id=e.id AND z.accepted=1 ORDER BY z.id DESC LIMIT 1)
      LEFT JOIN employee_locations la ON la.id=(SELECT z.id FROM employee_locations z WHERE z.employee_id=e.id ORDER BY z.id DESC LIMIT 1)
      LEFT JOIN employee_gps_devices gd ON gd.id=(SELECT d.id FROM employee_gps_devices d WHERE d.employee_id=e.id ORDER BY d.last_seen_at DESC,d.id DESC LIMIT 1)
      LEFT JOIN tickets at ON at.id=(
        SELECT x.id FROM tickets x
        WHERE x.archived_at IS NULL AND x.status IN ('assigned','ongoing')
          AND (x.assigned_employee_id=e.id OR EXISTS (
            SELECT 1 FROM ticket_assignees ta WHERE ta.ticket_id=x.id AND ta.employee_id=e.id))
        ORDER BY CASE x.status WHEN 'ongoing' THEN 0 ELSE 1 END,
          CASE x.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, x.created_at
        LIMIT 1)
      WHERE COALESCE(e.status,'active')='active'
        AND (e.is_technician=1 OR LOWER(COALESCE(e.position,'')) LIKE '%tech%'
          OR LOWER(COALESCE(e.position,'')) LIKE '%installer%')
      ORDER BY e.on_duty DESC, e.name`).all();
    res.json(rows.map(row => {
      const mins = gpsTracking.minutesSince(row.last_location_at), cfg = gpsTracking.policy();
      let code = mins == null ? 'never' : (mins >= cfg.alert_minutes ? 'stale' : (row.battery_pct != null && row.battery_pct <= 15 ? 'low_battery' : 'live'));
      if (row.gps_last_reject_reason === 'mock_location') code = 'mock_location';
      else if (row.gps_last_reject_reason === 'accuracy_too_low') code = 'low_accuracy';
      else if (row.gps_registered_device_id && Number(row.gps_device_approved) === 0) code = 'device_unapproved';
      else if (row.gps_permission_state && row.gps_permission_state !== 'granted') code = 'location_denied';
      else if (row.gps_app_version && String(row.gps_app_version) !== gpsTracking.APP_VERSION) code = 'app_outdated';
      else if (row.gps_battery_optimized === 1) code = 'battery_optimization';
      return { ...row, mins_since_seen: mins, gps_health_code: code };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// EventSource keeps the Support map current without rebuilding every marker every 15 seconds.
// A heartbeat protects the connection through reverse proxies; the existing poll remains a fallback.
router.get('/gps-stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  if (res.flushHeaders) res.flushHeaders();
  res.write('retry: 3000\n');
  res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, at: localDateTimeStr() })}\n\n`);
  const sendPoint = point => res.write(`event: point\ndata: ${JSON.stringify(point)}\n\n`);
  const sendHealth = health => res.write(`event: health\ndata: ${JSON.stringify(health)}\n\n`);
  gpsTracking.events.on('point', sendPoint);
  gpsTracking.events.on('health', sendHealth);
  const keepalive = setInterval(() => { try { res.write(`: ping ${Date.now()}\n\n`); } catch (_) {} }, 25000);
  req.on('close', () => {
    clearInterval(keepalive);
    gpsTracking.events.off('point', sendPoint);
    gpsTracking.events.off('health', sendHealth);
  });
});

// Authenticated change-only stream for the Support board. Employee, customer, monitoring,
// and staff writes all publish to the same process-local bus in server.js. No ticket content is
// sent here; the browser refetches the normal filtered endpoints after each event.
router.get('/stream', (req, res) => {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (res.flushHeaders) res.flushHeaders();
  res.write('retry: 3000\n');
  res.write(`event: ready\ndata: ${JSON.stringify({ at: localDateTimeStr() })}\n\n`);
  const send = payload => { try { res.write(`event: ticket\ndata: ${JSON.stringify(payload)}\n\n`); } catch (_) {} };
  liveEvents.bus.on('tickets', send);
  const keepalive = setInterval(() => { try { res.write(': keepalive\n\n'); } catch (_) {} }, 20000);
  req.on('close', () => {
    clearInterval(keepalive);
    liveEvents.bus.off('tickets', send);
  });
});

router.get('/gps-alerts', (req, res) => {
  try {
    res.json(db.prepare(`SELECT a.*,e.name,e.position,e.contact,e.last_location_at
      FROM employee_gps_alerts a JOIN employees e ON e.id=a.employee_id
      WHERE a.status=COALESCE(?,a.status) ORDER BY CASE a.status WHEN 'open' THEN 0 ELSE 1 END,a.opened_at DESC LIMIT 500`)
      .all(req.query.status || null));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/gps-devices', (req, res) => {
  try {
    res.json(db.prepare(`SELECT d.*,e.name,e.position FROM employee_gps_devices d
      JOIN employees e ON e.id=d.employee_id ORDER BY d.approved,d.last_seen_at DESC`).all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/gps-devices/:id', (req, res) => {
  try {
    const approved = req.body && req.body.approved ? 1 : 0;
    const r = db.prepare('UPDATE employee_gps_devices SET approved=? WHERE id=?').run(approved, req.params.id);
    if (!r.changes) return res.status(404).json({ error: 'GPS device not found' });
    res.json({ ok: true, approved: !!approved });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/gps-alerts/:id/resolve', (req, res) => {
  try {
    const r = db.prepare("UPDATE employee_gps_alerts SET status='resolved',resolved_at=datetime('now','localtime') WHERE id=?").run(req.params.id);
    res.json({ ok: true, changed: r.changes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Keep large base64 profile photos out of the frequently-polled GPS JSON. Browsers cache
// this small authenticated image route while the technician marker uses it as an avatar.
router.get('/technician-avatar/:id', (req, res) => {
  try {
    const row = db.prepare('SELECT photo FROM employees WHERE id=?').get(req.params.id);
    const match = row && String(row.photo || '').match(/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) return res.status(404).end();
    res.set('Cache-Control', 'private, max-age=300');
    res.type(match[1]).send(Buffer.from(match[2].replace(/\s/g, ''), 'base64'));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ── Live team status (continuous portal GPS + independent duty state) ────────
router.get('/team-status', (req, res) => {
  try {
    const rows = db.prepare(`SELECT e.id, e.name, e.position, e.department, e.is_technician, e.contact, e.service_area,
        e.on_duty, e.duty_started_at, e.last_lat, e.last_lng, e.last_location_at,
        ws.name AS schedule_name, ws.time_in, ws.time_out, ws.work_days,
        at.id AS current_ticket_id, at.ticket_no AS current_ticket_no,
        at.subject AS current_ticket_subject, at.status AS current_ticket_status,
        at.stage AS current_ticket_stage
      FROM employees e LEFT JOIN work_schedules ws ON e.schedule_id=ws.id
      LEFT JOIN tickets at ON at.id=(
        SELECT x.id FROM tickets x
        WHERE x.archived_at IS NULL AND x.status IN ('assigned','ongoing')
          AND (x.assigned_employee_id=e.id OR EXISTS (
            SELECT 1 FROM ticket_assignees ta WHERE ta.ticket_id=x.id AND ta.employee_id=e.id))
        ORDER BY CASE x.status WHEN 'ongoing' THEN 0 ELSE 1 END,
          CASE x.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, x.created_at
        LIMIT 1)
      WHERE COALESCE(e.status,'active')='active' ORDER BY e.on_duty DESC, e.name`).all();
    const now = new Date();
    const dayNum = now.getDay();   // 0=Sun … 6=Sat, matches the stored work_days numbering
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const toMin = t => { const m = t && String(t).match(/(\d{1,2}):(\d{2})/); return m ? (+m[1]) * 60 + (+m[2]) : null; };
    const STALE = gpsTracking.policy().stale_minutes;
    const out = rows.map(e => {
      const inM = toMin(e.time_in), outM = toMin(e.time_out);
      const worksToday = e.work_days ? String(e.work_days).split(',').map(s => s.trim()).includes(String(dayNum)) : true;
      const onShift = (inM != null && outM != null) ? (worksToday && nowMin >= inM && nowMin <= outM) : worksToday;
      let mins = null;
      if (e.last_location_at) { const t = new Date(String(e.last_location_at).replace(' ', 'T')).getTime(); if (!isNaN(t)) mins = Math.round((Date.now() - t) / 60000); }
      const sharing = mins != null && mins <= STALE;
      let label, color;
      if (e.on_duty && sharing) { label = 'On duty · GPS live'; color = 'success'; }
      else if (e.on_duty) { label = 'On duty · no signal' + (mins != null ? ' (' + mins + 'm)' : ''); color = 'warning'; }
      else if (sharing) { label = 'Off duty · GPS live'; color = 'success'; }
      else if (onShift) { label = 'On shift · no GPS signal'; color = 'danger'; }
      else { label = 'Off duty · no GPS signal'; color = 'secondary'; }
      return { id: e.id, name: e.name, position: e.position, is_technician: e.is_technician, contact: e.contact,
        service_area: e.service_area, on_duty: !!e.on_duty, duty_started_at: e.duty_started_at,
        lat: e.last_lat, lng: e.last_lng, last_location_at: e.last_location_at,
        current_job: e.current_ticket_id ? { id: e.current_ticket_id, ticket_no: e.current_ticket_no,
          subject: e.current_ticket_subject, status: e.current_ticket_status, stage: e.current_ticket_stage } : null,
        schedule_name: e.schedule_name, time_in: e.time_in, time_out: e.time_out, work_days: e.work_days,
        on_shift: onShift, works_today: worksToday, mins_since_seen: mins, sharing, status_label: label, status_color: color };
    });
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Breadcrumb trail for one employee on a given day (for route replay).
router.get('/employee-track/:id', (req, res) => {
  try {
    const date = req.query.date || localDateTimeStr().slice(0, 10);
    res.json(db.prepare(`SELECT lat,lng,accuracy,COALESCE(captured_at,created_at) AS created_at,received_at,
      speed_mps,heading_deg,altitude_m,battery_pct,source,quality,duty_state,ticket_id
      FROM employee_locations WHERE employee_id=? AND accepted=1
        AND date(COALESCE(captured_at,created_at))=? ORDER BY COALESCE(captured_at,created_at),id`).all(req.params.id, date));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/employee-track/:id/summary', (req, res) => {
  try {
    const date = req.query.date || localDateTimeStr().slice(0, 10);
    const employee = db.prepare('SELECT id,name,position FROM employees WHERE id=?').get(req.params.id);
    if (!employee) return res.status(404).json({ error: 'Employee not found' });
    const points = db.prepare(`SELECT lat,lng,accuracy,COALESCE(captured_at,created_at) at,battery_pct,quality,ticket_id
      FROM employee_locations WHERE employee_id=? AND accepted=1
        AND date(COALESCE(captured_at,created_at))=? ORDER BY COALESCE(captured_at,created_at),id`).all(req.params.id, date);
    let distanceM = 0, movingMinutes = 0; const stops = []; let stopStart = null;
    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1], point = points[i];
      const dist = gpsTracking.haversineM(prev.lat, prev.lng, point.lat, point.lng) || 0;
      const a = new Date(String(prev.at).replace(' ', 'T')).getTime(), b = new Date(String(point.at).replace(' ', 'T')).getTime();
      const minutes = Math.max(0, (b - a) / 60000);
      if (dist >= 20) { distanceM += dist; movingMinutes += Math.min(minutes, 15); if (stopStart != null) { const duration = (a - stopStart) / 60000; if (duration >= 5) stops.push({ lat: prev.lat, lng: prev.lng, started_at: localDateTimeStr(new Date(stopStart)), ended_at: prev.at, minutes: Math.round(duration) }); stopStart = null; } }
      else if (stopStart == null) stopStart = a;
    }
    if (stopStart != null && points.length) { const end = new Date(String(points[points.length - 1].at).replace(' ', 'T')).getTime(); const duration = (end - stopStart) / 60000; if (duration >= 5) stops.push({ lat: points[points.length - 1].lat, lng: points[points.length - 1].lng, started_at: localDateTimeStr(new Date(stopStart)), ended_at: points[points.length - 1].at, minutes: Math.round(duration) }); }
    const poor = db.prepare(`SELECT COUNT(*) n FROM employee_locations WHERE employee_id=? AND date(COALESCE(captured_at,created_at))=? AND accepted=0`).get(req.params.id, date).n;
    res.json({ employee, date, points: points.length, rejected_points: poor,
      distance_km: Math.round(distanceM / 100) / 10, moving_minutes: Math.round(movingMinutes), stops,
      started_at: points[0]?.at || null, ended_at: points[points.length - 1]?.at || null,
      start: points.length ? { lat: points[0].lat, lng: points[0].lng } : null,
      end: points.length ? { lat: points[points.length - 1].lat, lng: points[points.length - 1].lng } : null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Daily field summary per technician: hours (biometric), jobs done, distance (GPS), materials.
router.get('/field-summary', (req, res) => {
  try {
    const date = req.query.date || localDateTimeStr().slice(0, 10);
    const techs = db.prepare("SELECT id, name, position FROM employees WHERE COALESCE(status,'active')='active' AND (is_technician=1 OR LOWER(COALESCE(position,'')) LIKE '%tech%') ORDER BY name").all();
    const rows = techs.map(t => {
      const att = db.prepare("SELECT time_in, time_out, hours_worked FROM attendance WHERE employee_id=? AND date=?").get(t.id, date) || {};
      const jobs = db.prepare("SELECT COUNT(*) c FROM tickets WHERE status='completed' AND date(completed_at)=? AND (assigned_employee_id=? OR id IN (SELECT ticket_id FROM ticket_assignees WHERE employee_id=?))").get(date, t.id, t.id).c;
      const mat = db.prepare("SELECT COUNT(*) lines, COALESCE(SUM(quantity*COALESCE(unit_cost,0)),0) cost FROM ticket_materials WHERE technician_id=? AND date(created_at)=?").get(t.id, date);
      const pts = db.prepare("SELECT lat, lng FROM employee_locations WHERE employee_id=? AND accepted=1 AND date(COALESCE(captured_at,created_at))=? ORDER BY COALESCE(captured_at,created_at),id").all(t.id, date);
      let dist = 0; for (let i = 1; i < pts.length; i++) { const d = haversineKm(pts[i - 1].lat, pts[i - 1].lng, pts[i].lat, pts[i].lng); if (d != null) dist += d; }
      return { id: t.id, name: t.name, position: t.position, time_in: att.time_in || null, time_out: att.time_out || null,
        hours: att.hours_worked || 0, jobs_completed: jobs, materials_lines: mat.lines, materials_cost: mat.cost,
        distance_km: Math.round(dist * 10) / 10, gps_points: pts.length };
    });
    res.json({ date, rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Reports ───────────────────────────────────────────────────────────────────
router.get('/reports', (req, res) => {
  try {
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    const from = req.query.from || localDateTimeStr().slice(0, 10);
    const to = req.query.to || from;
    if (!datePattern.test(from) || !datePattern.test(to)) return res.status(400).json({ error: 'from and to must use YYYY-MM-DD' });
    const span = db.prepare('SELECT CAST(julianday(?) - julianday(?) AS INTEGER) days').get(to, from).days;
    if (span == null || span < 0) return res.status(400).json({ error: 'Report end date must be on or after the start date' });
    if (span > 366) return res.status(400).json({ error: 'Report range is limited to 367 days' });
    const kw = supportOps.kindWhere(req.query.kind || 'helpdesk', 't');
    const range = ` AND t.archived_at IS NULL AND ${kw} AND date(COALESCE(t.completed_at, t.created_at)) BETWEEN ? AND ?`;
    const completedWhere = `t.archived_at IS NULL AND ${kw} AND t.status='completed' AND date(t.completed_at) BETWEEN ? AND ?`;
    const overall = db.prepare(`SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END) AS cancelled,
        ROUND(AVG(response_minutes),1) AS avg_response_min,
        ROUND(AVG(repair_minutes),1) AS avg_repair_min,
        ROUND(AVG(rating),2) AS avg_rating,
        SUM(CASE WHEN status='completed' AND completed_at IS NOT NULL AND sla_due IS NOT NULL AND completed_at<=sla_due THEN 1 ELSE 0 END) AS sla_met,
        SUM(CASE WHEN status='completed' AND completed_at IS NOT NULL AND sla_due IS NOT NULL THEN 1 ELSE 0 END) AS sla_total
      FROM tickets t WHERE 1=1 ${range}`).get(from, to);
    const sla_compliance = overall.sla_total ? Math.round(overall.sla_met * 1000 / overall.sla_total) / 10 : null;
    const byCategory = db.prepare(`SELECT COALESCE(t.category,'other') category, COUNT(*) c FROM tickets t WHERE 1=1 ${range} GROUP BY t.category ORDER BY c DESC`).all(from, to);

    // The old leaderboard credited only assigned_employee_id, so crew members who actually
    // helped close a job disappeared from the accomplishment report. Build one distinct
    // contribution row per completed ticket and technician, preserving lead/team roles.
    const contributions = db.prepare(`WITH completed AS (
        SELECT t.* FROM tickets t WHERE ${completedWhere}
      ), contributors AS (
        SELECT c.id ticket_id,c.assigned_employee_id technician_id,'lead' contribution
          FROM completed c WHERE c.assigned_employee_id IS NOT NULL
        UNION
        SELECT c.id,ta.employee_id,CASE WHEN ta.employee_id=c.assigned_employee_id THEN 'lead' ELSE 'team' END
          FROM completed c JOIN ticket_assignees ta ON ta.ticket_id=c.id
      )
      SELECT x.ticket_id,x.technician_id,x.contribution,e.name,e.position,
        c.ticket_no,c.subject,c.response_minutes,c.repair_minutes,c.rating,c.sla_due,c.completed_at
      FROM contributors x JOIN completed c ON c.id=x.ticket_id JOIN employees e ON e.id=x.technician_id
      ORDER BY e.name,c.completed_at,c.id`).all(from, to);

    const closedAll = db.prepare(`SELECT t.id,t.ticket_no,t.subject,t.description,t.category,t.priority,t.case_kind,
        t.completed_at,t.resolution,t.resolution_code,t.root_cause,t.preventive_action,t.response_minutes,t.repair_minutes,
        t.rating,t.sla_due,t.qa_status,t.site_verified,t.completion_distance_m,
        COALESCE(c.name,t.target_label,t.address,'General support') client_name,
        COALESCE((SELECT SUM(m.quantity*COALESCE(m.unit_cost,0)) FROM ticket_materials m WHERE m.ticket_id=t.id),0) materials_cost,
        (SELECT COUNT(*) FROM ticket_materials m WHERE m.ticket_id=t.id) materials_lines
      FROM tickets t LEFT JOIN clients c ON c.id=t.client_id
      WHERE ${completedWhere} ORDER BY t.completed_at DESC,t.id DESC LIMIT 2001`).all(from, to);
    const truncated = closedAll.length > 2000;
    const closedTickets = closedAll.slice(0, 2000);
    const ticketMap = new Map(closedTickets.map(t => [t.id, t]));
    const ticketTechs = new Map();
    const ticketMaterials = new Map();
    const materialDetails = db.prepare(`SELECT m.ticket_id,m.item,m.quantity,m.unit,m.notes,
        COALESCE(e.name,m.logged_by,'Technician') technician_name
      FROM ticket_materials m JOIN tickets t ON t.id=m.ticket_id
      LEFT JOIN employees e ON e.id=m.technician_id
      WHERE ${completedWhere} ORDER BY m.ticket_id,m.id`).all(from, to);
    for (const material of materialDetails) {
      if (!ticketMap.has(material.ticket_id)) continue;
      if (!ticketMaterials.has(material.ticket_id)) ticketMaterials.set(material.ticket_id, []);
      ticketMaterials.get(material.ticket_id).push(material);
    }

    const accomplishmentMap = new Map();
    const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
    for (const row of contributions) {
      if (!ticketTechs.has(row.ticket_id)) ticketTechs.set(row.ticket_id, []);
      ticketTechs.get(row.ticket_id).push({ id: row.technician_id, name: row.name, contribution: row.contribution });
      if (!accomplishmentMap.has(row.technician_id)) accomplishmentMap.set(row.technician_id, {
        id: row.technician_id, name: row.name, position: row.position, completed: 0, lead_jobs: 0, team_jobs: 0,
        sla_met: 0, sla_total: 0, _tickets: new Set(), _response: [], _repair: [], _rating: [], tickets: [],
      });
      const stat = accomplishmentMap.get(row.technician_id);
      if (stat._tickets.has(row.ticket_id)) continue;
      stat._tickets.add(row.ticket_id); stat.completed++;
      if (row.contribution === 'lead') stat.lead_jobs++; else stat.team_jobs++;
      if (row.sla_due && row.completed_at) { stat.sla_total++; if (row.completed_at <= row.sla_due) stat.sla_met++; }
      if (row.response_minutes != null) stat._response.push(Number(row.response_minutes));
      if (row.repair_minutes != null) stat._repair.push(Number(row.repair_minutes));
      if (row.rating != null) stat._rating.push(Number(row.rating));
      const detail = ticketMap.get(row.ticket_id);
      stat.tickets.push({ id: row.ticket_id, ticket_no: row.ticket_no, subject: row.subject,
        completed_at: row.completed_at, contribution: row.contribution,
        client_name: detail && detail.client_name, description: detail && detail.description,
        category: detail && detail.category, resolution: detail && detail.resolution,
        resolution_code: detail && detail.resolution_code, root_cause: detail && detail.root_cause,
        preventive_action: detail && detail.preventive_action,
        materials: ticketMaterials.get(row.ticket_id) || [] });
    }

    // ── Materials used in the period (cost, most-used parts, cost per technician) ──
    const matRange = ` AND t.archived_at IS NULL AND ${kw} AND date(COALESCE(t.completed_at, t.created_at)) BETWEEN ? AND ?`;
    const matTotals = db.prepare(`SELECT COALESCE(SUM(m.quantity*COALESCE(m.unit_cost,0)),0) AS cost, COUNT(*) AS lines, COALESCE(SUM(m.quantity),0) AS units
      FROM ticket_materials m JOIN tickets t ON m.ticket_id=t.id WHERE 1=1 ${matRange}`).get(from, to);
    const topParts = db.prepare(`SELECT m.item, SUM(m.quantity) AS qty, MAX(m.unit) AS unit, COALESCE(SUM(m.quantity*COALESCE(m.unit_cost,0)),0) AS cost
      FROM ticket_materials m JOIN tickets t ON m.ticket_id=t.id WHERE 1=1 ${matRange}
      GROUP BY LOWER(m.item) ORDER BY cost DESC, qty DESC LIMIT 10`).all(from, to);
    const matByTech = db.prepare(`SELECT COALESCE(m.technician_id,t.assigned_employee_id) AS id,
        COALESCE(SUM(m.quantity*COALESCE(m.unit_cost,0)),0) materials_cost,COUNT(*) materials_lines
      FROM ticket_materials m JOIN tickets t ON m.ticket_id=t.id
      WHERE COALESCE(m.technician_id,t.assigned_employee_id) IS NOT NULL ${matRange}
      GROUP BY COALESCE(m.technician_id,t.assigned_employee_id)`).all(from, to);
    const matMap = new Map(matByTech.map(r => [r.id, r]));
    const attendance = db.prepare(`SELECT employee_id,ROUND(SUM(COALESCE(hours_worked,0)),2) hours_worked,
        MIN(CASE WHEN date=? THEN time_in END) time_in,MAX(CASE WHEN date=? THEN time_out END) time_out,
        SUM(CASE WHEN status='present' THEN 1 ELSE 0 END) days_present
      FROM attendance WHERE date BETWEEN ? AND ? GROUP BY employee_id`).all(from, to, from, to);
    const attendanceMap = new Map(attendance.map(a => [a.employee_id, a]));
    const accomplishments = [...accomplishmentMap.values()].map(stat => {
      const mat = matMap.get(stat.id) || {}, att = attendanceMap.get(stat.id) || {};
      const out = { id: stat.id, name: stat.name, position: stat.position, completed: stat.completed,
        lead_jobs: stat.lead_jobs, team_jobs: stat.team_jobs, active: 0,
        avg_response_min: stat._response.length ? Math.round(mean(stat._response) * 10) / 10 : null,
        avg_repair_min: stat._repair.length ? Math.round(mean(stat._repair) * 10) / 10 : null,
        avg_rating: stat._rating.length ? Math.round(mean(stat._rating) * 100) / 100 : null,
        sla_met: stat.sla_met, sla_total: stat.sla_total,
        sla_compliance: stat.sla_total ? Math.round(stat.sla_met * 1000 / stat.sla_total) / 10 : null,
        materials_cost: Number(mat.materials_cost) || 0, materials_lines: Number(mat.materials_lines) || 0,
        hours_worked: Number(att.hours_worked) || 0, days_present: Number(att.days_present) || 0,
        time_in: from === to ? att.time_in || null : null, time_out: from === to ? att.time_out || null : null,
        tickets: stat.tickets.sort((a, b) => String(b.completed_at || '').localeCompare(String(a.completed_at || ''))),
      };
      return out;
    }).sort((a, b) => b.completed - a.completed || (b.sla_compliance || 0) - (a.sla_compliance || 0) || a.name.localeCompare(b.name));

    for (const ticket of closedTickets) {
      ticket.technicians = ticketTechs.get(ticket.id) || [];
      ticket.materials = ticketMaterials.get(ticket.id) || [];
      ticket.sla_status = !ticket.sla_due || !ticket.completed_at ? 'unmeasured' : (ticket.completed_at <= ticket.sla_due ? 'met' : 'missed');
    }
    res.json({ from, to, generated_at: localDateTimeStr(), truncated,
      overall: { ...overall, sla_compliance }, top_technicians: accomplishments,
      technician_accomplishments: accomplishments, closed_tickets: closedTickets, by_category: byCategory,
      materials: { total_cost: matTotals.cost, lines: matTotals.lines, units: matTotals.units, top_parts: topParts } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Vehicles ──────────────────────────────────────────────────────────────────
router.get('/vehicles/list', (req, res) => { try { res.json(db.prepare('SELECT * FROM vehicles ORDER BY status, name').all()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/vehicles', (req, res) => { try { const b = req.body || {}; if (!b.name || !String(b.name).trim()) return res.status(400).json({ error: 'Vehicle name is required' }); const r = db.prepare('INSERT INTO vehicles (name, plate, type, status, notes) VALUES (?,?,?,?,?)').run(String(b.name).trim(), n(b.plate), b.type || 'motorcycle', b.status || 'available', n(b.notes)); res.json({ id: r.lastInsertRowid }); } catch (e) { res.status(500).json({ error: e.message }); } });
router.put('/vehicles/:id', (req, res) => { try { const b = req.body || {}; db.prepare('UPDATE vehicles SET name=COALESCE(?,name), plate=?, type=COALESCE(?,type), status=COALESCE(?,status), notes=? WHERE id=?').run(n(b.name), n(b.plate), n(b.type), n(b.status), n(b.notes), req.params.id); res.json({ message: 'Updated' }); } catch (e) { res.status(500).json({ error: e.message }); } });
router.delete('/vehicles/:id', (req, res) => { try { db.prepare('DELETE FROM vehicles WHERE id=?').run(req.params.id); res.json({ message: 'Deleted' }); } catch (e) { res.status(500).json({ error: e.message }); } });

// ── Duplicate-ticket cleanup / merge ─────────────────────────────────────────
// A duplicate group = 2+ OPEN tickets pointing at the SAME target (device or
// client). The auto paths already dedup, so this catches races, and manual
// doubles. Merging preserves all history: updates/photos/materials from the
// extras move to the survivor, then the extras are cancelled with a cross-note.
const DUP_OPEN = "status NOT IN ('completed','cancelled','resolved','closed')";
function dupKey(t) {
  if (t.target_type === 'device' && t.target_id != null) return 'device:' + t.target_id;
  if (t.client_id != null) return 'client:' + t.client_id;   // auto-offline + client tickets
  return null;   // general / infra / unkeyed — never auto-merged
}
function findDuplicateGroups() {
  const open = db.prepare(`SELECT id, ticket_no, subject, source, target_type, target_id, target_label, client_id, assigned_employee_id, created_at FROM tickets WHERE ${DUP_OPEN} ORDER BY id ASC`).all();
  const groups = new Map();
  for (const t of open) { const k = dupKey(t); if (!k) continue; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
  const out = [];
  for (const [key, arr] of groups) {
    if (arr.length < 2) continue;
    // survivor = one with an assignee if any, else the oldest (lowest id)
    const sorted = arr.slice().sort((a, b) => (b.assigned_employee_id ? 1 : 0) - (a.assigned_employee_id ? 1 : 0) || a.id - b.id);
    out.push({ key, survivor: sorted[0], duplicates: sorted.slice(1) });
  }
  return out;
}
function mergeDuplicateGroups(groups, who) {
  const move = (tbl, from, to) => { try { db.prepare(`UPDATE ${tbl} SET ticket_id=? WHERE ticket_id=?`).run(to, from); } catch (_) {} };
  let merged = 0, closed = 0;
  db.transaction(() => {
    for (const g of groups) {
      const survNo = g.survivor.ticket_no || ('#' + g.survivor.id);
      for (const d of g.duplicates) {
        const dNo = d.ticket_no || ('#' + d.id);
        move('ticket_updates', d.id, g.survivor.id);     // keep field history
        move('ticket_photos', d.id, g.survivor.id);
        move('ticket_materials', d.id, g.survivor.id);
        logUpdate(g.survivor.id, `Merged in duplicate ${dNo} (same ${g.key.split(':')[0]}).`, who);
        db.prepare("UPDATE tickets SET status='cancelled' WHERE id=?").run(d.id);
        logUpdate(d.id, `Cancelled — merged into ${survNo} (duplicate).`, who);
        closed++;
      }
      merged++;
    }
  })();
  return { groups: merged, closed };
}
// Preview: list duplicate groups without changing anything.
router.get('/duplicates', (req, res) => {
  try {
    const g = findDuplicateGroups();
    res.json({ group_count: g.length, duplicate_count: g.reduce((s, x) => s + x.duplicates.length, 0),
      groups: g.map(x => ({ key: x.key,
        survivor: { id: x.survivor.id, ticket_no: x.survivor.ticket_no, subject: x.survivor.subject, label: x.survivor.target_label },
        duplicates: x.duplicates.map(d => ({ id: d.id, ticket_no: d.ticket_no, subject: d.subject })) })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Execute the merge.
router.post('/dedupe', (req, res) => {
  try {
    const g = findDuplicateGroups();
    if (!g.length) return res.json({ ok: true, groups: 0, closed: 0 });
    const r = mergeDuplicateGroups(g, (req.user && req.user.username) || 'Staff');
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Bulk-close every OPEN ticket in one action (admin housekeeping — clearing a stale backlog).
// Marks them CANCELLED, not completed: "completed" would claim work was done and each would text
// the customer their issue is resolved. This is deliberately SILENT — it stamps + logs every
// ticket but sends NO customer SMS, because closing 20+ tickets at once is a records cleanup, not
// 20 individual resolutions. Real per-ticket closes still go through /:id/status (which notifies).
// A preflight (no confirm flag) returns the count so the UI can show it before the operator commits.
router.post('/close-all', (req, res) => {
  try {
    if (!req.user || (req.user.role && req.user.role !== 'admin')) return res.status(403).json({ error: 'Only administrators can bulk-close tickets.' });
    const open = db.prepare(`SELECT id FROM tickets WHERE status IN (${OPEN_STATUSES.map(() => '?').join(',')})`).all(...OPEN_STATUSES);
    if (!(req.body && req.body.confirm === true)) return res.json({ ok: true, open: open.length, closed: 0, preview: true });
    if (!open.length) return res.json({ ok: true, open: 0, closed: 0 });
    const who = (req.user && req.user.username) || 'Staff';
    const reason = (req.body && String(req.body.reason || '').trim()) || 'Bulk closed (backlog cleared)';
    const now = localDateTimeStr();
    let closed = 0;
    db.exec('BEGIN');
    try {
      const upd = db.prepare("UPDATE tickets SET status='cancelled', cancelled_at=?, cancel_reason=?, updated_at=? WHERE id=?");
      for (const t of open) { upd.run(now, reason, now, t.id); logUpdate(t.id, 'Bulk-cancelled: ' + reason + ' (no customer SMS)', who); closed++; }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    res.json({ ok: true, open: open.length, closed });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Preview/commit batch close for record-only grid-power incidents. Unlike close-all, this
// never cancels ordinary support work: eligibility is established server-side from the
// system source, exact subject prefix, open ticket, and an open linked mass-outage event.
router.post('/close-power-outages', (req, res) => {
  try {
    const eligible = db.prepare(`SELECT t.id, t.ticket_no, t.subject, MAX(ne.id) AS outage_id
      FROM tickets t JOIN network_events ne ON ne.ticket_id=t.id
      WHERE t.source='auto-outage' AND t.subject LIKE 'GRID POWER OUTAGE%'
        AND t.status NOT IN ('completed','cancelled','resolved','closed')
        AND ne.kind='mass_outage' AND ne.status='open'
      GROUP BY t.id, t.ticket_no, t.subject ORDER BY t.id`).all();
    if (!req.body || req.body.confirmed !== true) {
      return res.json({ preview: true, confirm_required: true, eligible: eligible.length,
        tickets: eligible.map(x => ({ id: x.id, ticket_no: x.ticket_no, subject: x.subject })) });
    }
    const reason = String(req.body.reason || '').trim().slice(0, 500);
    if (reason.length < 3) return res.status(400).json({ error: 'Enter one restoration note for this batch' });
    const actor = (req.user && req.user.username) || 'Staff';
    let released = 0;
    db.transaction(() => {
      for (const row of eligible) {
        const result = closePowerOutageTicket(row.id, actor, reason);
        if (result.error) throw Object.assign(new Error(result.error), { status: result.code || 409 });
        db.prepare("UPDATE network_events SET status='resolved', resolved_at=datetime('now','localtime') WHERE id=? AND status='open'").run(row.outage_id);
        released += db.prepare('UPDATE clients SET outage_event_id=NULL WHERE outage_event_id=?').run(row.outage_id).changes;
      }
    })();
    res.json({ ok: true, closed: eligible.length, affected_released: released,
      ticket_ids: eligible.map(x => x.id), outage_ids: eligible.map(x => x.outage_id) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ── Single ticket (read-only; claiming is an explicit POST action) ───────────
router.get('/:id', (req, res) => {
  try {
    const t = db.prepare(SELECT + ' WHERE t.id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Not found' });
    const ticket = withSla(t);
    try { ticket.updates = db.prepare("SELECT *, COALESCE(message, update_text) AS message, COALESCE(author, updated_by, 'Staff') AS author FROM ticket_updates WHERE ticket_id=? ORDER BY created_at DESC").all(req.params.id); }
    catch (_) { ticket.updates = db.prepare("SELECT *, COALESCE(author,'Staff') AS author FROM ticket_updates WHERE ticket_id=? ORDER BY created_at DESC").all(req.params.id); }
    ticket.photos = db.prepare("SELECT id, kind, caption, data, created_at, captured_at, gps_lat, gps_lng, gps_accuracy_m, gps_source, location_label, watermarked FROM ticket_photos WHERE ticket_id=? ORDER BY created_at").all(req.params.id);
    ticket.team = db.prepare("SELECT e.id, e.name, e.position FROM ticket_assignees ta JOIN employees e ON ta.employee_id=e.id WHERE ta.ticket_id=? ORDER BY e.name").all(req.params.id);
    ticket.materials = db.prepare("SELECT m.id, m.item, m.quantity, m.unit, m.notes, m.logged_by, m.item_id, m.unit_cost, m.technician_id, m.client_id, m.created_at, (COALESCE(m.unit_cost,0)*m.quantity) AS line_total, e.name AS technician_name FROM ticket_materials m LEFT JOIN employees e ON m.technician_id=e.id WHERE m.ticket_id=? ORDER BY m.id").all(req.params.id);
    ticket.materials_cost = ticket.materials.reduce((s, m) => s + (m.line_total || 0), 0);
    ticket.vehicle = ticket.vehicle_id ? db.prepare('SELECT id, name, plate, type FROM vehicles WHERE id=?').get(ticket.vehicle_id) : null;
    res.json(ticket);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Create (status=new) with optional auto-assign ────────────────────────────
router.post('/', (req, res) => {
  try {
    const b = req.body || {};
    if (!b.subject || !String(b.subject).trim()) return res.status(400).json({ error: 'Subject is required' });
    const pr = ['low', 'normal', 'high', 'urgent'].includes(b.priority) ? b.priority : 'normal';
    const now = localDateTimeStr();
    const actorName = (req.user && req.user.username) || 'Staff';
    let la = b.gps_lat, lo = b.gps_lng, ad = b.address, brgy = b.barangay;
    // Resolve the ticket target: customer (default) or an asset (vendo / FTTH plant / network).
    const targetType = ['client', 'vendo', 'osp', 'network', 'general'].includes(b.target_type) ? b.target_type : 'client';
    let targetId = b.target_id ? Number(b.target_id) : null, targetLabel = n(b.target_label);
    let clientId = b.client_id;
    if (targetType === 'client') {
      if (clientId && (la == null || lo == null || !ad)) { const c = db.prepare('SELECT name, gps_lat, gps_lng, address, barangay FROM clients WHERE id=?').get(clientId); if (c) { if (la == null) la = c.gps_lat; if (lo == null) lo = c.gps_lng; if (!ad) ad = c.address; if (!brgy) brgy = c.barangay; if (!targetLabel) targetLabel = c.name; } }
      targetId = clientId ? Number(clientId) : null;
    } else {
      clientId = null;   // asset tickets aren't tied to a customer
      if (targetId) {
        if (targetType === 'vendo') { const v = db.prepare('SELECT name, location, gps_lat, gps_lng FROM vendo_machines WHERE id=?').get(targetId); if (v) { if (la == null) la = v.gps_lat; if (lo == null) lo = v.gps_lng; if (!ad) ad = v.location; if (!targetLabel) targetLabel = v.name; } }
        else if (targetType === 'osp') { const o = db.prepare('SELECT label, type, location_name, gps_lat, gps_lng FROM osp_equipment WHERE id=?').get(targetId); if (o) { if (la == null) la = o.gps_lat; if (lo == null) lo = o.gps_lng; if (!ad) ad = o.location_name; if (!targetLabel) targetLabel = o.label || o.type; } }
        else if (targetType === 'network') { const nrt = db.prepare('SELECT name, host FROM mikrotik_routers WHERE id=?').get(targetId); if (nrt) { if (!ad) ad = nrt.host; if (!targetLabel) targetLabel = nrt.name; } }
      }
    }
    const r = db.prepare("INSERT INTO tickets (client_id, subject, description, type, category, priority, status, assigned_to, gps_lat, gps_lng, address, barangay, scheduled_at, sla_due, source, notes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(n(clientId), String(b.subject).trim(), n(b.description), b.type || 'technical', b.category || 'other', pr, 'new', n(b.assigned_to), la != null && la !== '' ? +la : null, lo != null && lo !== '' ? +lo : null, n(ad), n(brgy), n(b.scheduled_at), computeSlaDue(pr, now), 'staff', n(b.notes));
    const id = r.lastInsertRowid;
    const ticket_no = 'TK-' + String(id).padStart(6, '0');
    const caseKind = supportOps.classifySource('staff', b.case_kind);
    const impact = supportOps.IMPACTS.has(b.impact) ? b.impact : 'single';
    const urgency = supportOps.URGENCIES.has(b.urgency) ? b.urgency : (pr === 'urgent' ? 'critical' : pr);
    db.prepare("UPDATE tickets SET ticket_no=?, target_type=?, target_id=?, target_label=?, case_kind=?, impact=?, urgency=? WHERE id=?")
      .run(ticket_no, targetType, targetId, targetLabel, caseKind, impact, urgency, id);
    logUpdate(id, 'Created', actorName);
    try { supportOps.ensureChecklist(id); } catch (_) {}
    notifyCustomer(id, `Your support ticket has been received. Ticket Number: ${ticket_no}. We will assign a technician shortly.`);
    // Auto-assign when explicitly requested, OR when the global default is on (setting
    // ticket_auto_assign, default '1') — so customer/manual tickets don't sit unassigned.
    let auto = null;
    const autoDefault = _setting('ticket_auto_assign', '1') === '1';
    if (b.auto_assign || (autoDefault && b.auto_assign !== false)) { try { auto = autoAssignTicket(id, actorName); } catch (_) {} }
    res.json({ id, ticket_no, auto_assigned: auto });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Core auto-assign used by create + endpoint. Returns {employee_id,name} or null.
// No eligible technician → ticket stays 'new' ("Waiting Assignment").
function autoAssignTicket(ticketId, author, opts = {}) {
  const t = db.prepare(SELECT + ' WHERE t.id=?').get(ticketId);
  if (!t) return null;
  const teamSize = Math.max(1, Math.min(6, Number(opts.team) || 1));   // 1 = solo
  const { pick: best, relaxed, ranked, reason } = pickTechnician(t);
  if (!best) {
    // opts.quiet: a RETRY that still finds nobody must not re-log. The orphan sweep runs on a
    // timer; without this, 15 orphans on a 5-minute cadence would bury each ticket's history
    // under thousands of identical "no technician on duty" lines — and that history is the
    // audit trail. The first failure is logged; the retries are silent until one succeeds.
    if (!opts.quiet) {
      const msg = reason === 'none-on-duty'
        ? 'Auto-assign: no technician on duty — left unassigned for field pickup'
        : 'Auto-assign: no technician configured — waiting assignment';
      logUpdate(ticketId, msg, 'System');
    }
    return { none: true, reason };
  }
  // Crew = the lead plus the next-best available technicians from the same tier.
  const crew = (ranked || [best]).slice(0, teamSize);
  const crewIds = crew.map(x => x.id);
  const type = crewIds.length > 1 ? 'team' : 'solo';
  doAssign(ticketId, best.id, { type, team: crewIds });
  const note = relaxed ? ` [relaxed: ${relaxed}]` : '';
  logUpdate(ticketId, `Auto-assigned to ${crew.map(x => x.name).join(', ')} (${type})${note}`, author || 'System');
  const info = db.prepare('SELECT t.ticket_no, t.subject, t.priority, t.address, c.name AS client_name, c.contact AS client_contact FROM tickets t LEFT JOIN clients c ON t.client_id=c.id WHERE t.id=?').get(ticketId);
  const eta = etaMinutes(best.distance_km);
  // Notify every crew member; tell teammates who the lead is.
  for (const m of crew) notifyEmployee(m.id, `New Job Assigned. ${info.ticket_no} - Customer: ${info.client_name || 'N/A'}. Address: ${info.address || 'N/A'}. Issue: ${info.subject}.${m.id === best.id ? ' You are the LEAD.' : ' Lead: ' + best.name + '.'} Please open the app and Accept.`);
  // The customer is told "they are on the way" — true when a dispatcher assigns a live job, a
  // LIE when the orphan sweep places a two-day-old ticket at 06:00 because someone finally
  // clocked in. Nobody is on the way; a row changed. Sending it would have texted four real
  // customers a promise no one was keeping. A background retry tells the technician (that is
  // the point) and tells the customer nothing.
  if (!opts.quiet) {
    notifyCustomer(ticketId, `Your technician${type === 'team' ? ' team is led by ' + best.name : ' is ' + best.name}.${eta ? ' ETA: ' + eta + ' Minutes.' : ''} They are on the way.`);
  }
  return { employee_id: best.id, name: best.name, active_count: best.active_count, distance_km: best.distance_km, eta_minutes: eta, relaxed: relaxed || null, type, crew: crew.map(x => x.name), team_size: crewIds.length };
}
router.post('/:id/auto-assign', (req, res) => {
  try {
    const a = autoAssignTicket(req.params.id, (req.user && req.user.username) || 'Auto-assign', { team: (req.body && req.body.team) || 1 });
    if (!a || a.none) return res.status(409).json({ error: 'No technician is set up. Mark at least one employee as a Field Technician in Payroll.' });
    res.json({ ok: true, ...a });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Bulk-dispatch every pooled (unassigned, open) ticket to on-duty technicians. Respects the
// on-duty-only rule — tickets with no eligible tech are simply left in the pool.
router.post('/auto-assign-pool', (req, res) => {
  try {
    if (!req.user || (req.user.role && req.user.role !== 'admin')) return res.status(403).json({ error: 'Only administrators can dispatch the pool.' });
    const ids = db.prepare("SELECT id FROM tickets WHERE assigned_employee_id IS NULL AND status NOT IN ('completed','cancelled') ORDER BY CASE priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 WHEN 'normal' THEN 3 ELSE 4 END, id").all();
    let assigned = 0, skipped = 0;
    for (const r of ids) {
      const a = autoAssignTicket(r.id, (req.user && req.user.username) || 'Dispatch (pool)');
      if (a && a.employee_id) assigned++; else skipped++;
    }
    res.json({ ok: true, assigned, skipped, total: ids.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Edit ──────────────────────────────────────────────────────────────────────
router.put('/:id', (req, res) => {
  try {
    const b = req.body || {};
    const prev = db.prepare('SELECT * FROM tickets WHERE id=?').get(req.params.id);
    if (!prev) return res.status(404).json({ error: 'Not found' });
    const now = localDateTimeStr();
    const pr = b.priority || prev.priority;

    // Merge, don't overwrite. These columns were written as `n(b.x)` — null when the field
    // was simply absent from the payload — so editing a ticket's subject through a partial
    // form silently erased its description, GPS, address, resolution and notes.
    // `undefined` means "not sent, keep it"; an explicit null or '' means "clear it".
    const keep = (k) => (b[k] === undefined ? prev[k] : n(b[k]));
    const num  = (k) => (b[k] === undefined ? prev[k] : (b[k] === null || b[k] === '' ? null : +b[k]));

    // The SLA clock runs from when the customer reported the fault, not from when someone
    // changed the priority. Recomputing from `now` let a 20-hour-overdue ticket become
    // "4 hours remaining" the moment it was escalated to urgent.
    const sd = (b.priority && b.priority !== prev.priority)
      ? computeSlaDue(pr, prev.created_at)
      : prev.sla_due;

    db.prepare(`UPDATE tickets SET client_id=COALESCE(?,client_id), subject=COALESCE(?,subject),
        description=?, type=COALESCE(?,type), category=COALESCE(?,category), priority=?,
        gps_lat=?, gps_lng=?, address=?, barangay=COALESCE(?,barangay),
        scheduled_at=?, resolution=?, notes=?, sla_due=?, updated_at=? WHERE id=?`)
      .run(n(b.client_id), n(b.subject), keep('description'), n(b.type), n(b.category), pr,
        num('gps_lat'), num('gps_lng'), keep('address'), n(b.barangay),
        keep('scheduled_at'), keep('resolution'), keep('notes'), sd, now, req.params.id);

    if (b.priority && b.priority !== prev.priority) {
      logUpdate(req.params.id, `Priority ${prev.priority} → ${pr} (SLA now due ${sd})`, (req.user && req.user.username) || 'Staff');
    }
    res.json({ message: 'Updated', sla_due: sd });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Manual assign (solo/team + vehicle) → status 'assigned' ──────────────────
router.post('/:id/assign', (req, res) => {
  try {
    const b = req.body || {};
    let team = Array.isArray(b.team) ? b.team.map(Number).filter(Boolean) : [];
    let lead = b.assigned_employee_id ? Number(b.assigned_employee_id) : (team[0] || null);
    if (lead && !team.includes(lead)) team.unshift(lead);
    if (!lead) return res.status(400).json({ error: 'Pick at least one technician' });
    const type = (b.assignment_type === 'team' || team.length > 1) ? 'team' : 'solo';
    const actorName = (req.user && req.user.username) || 'Staff';
    const emp = doAssign(req.params.id, lead, {
      type, team, vehicle_id: b.vehicle_id, scheduled_at: b.scheduled_at,
      actor: { type: 'staff', id: req.user && req.user.id || null, name: actorName },
      request_id: req.get('Idempotency-Key') || null,
    });
    if (b.vehicle_id) { try { db.prepare("UPDATE vehicles SET status='in-use' WHERE id=?").run(b.vehicle_id); } catch (_) {} }
    const names = team.map(e => (db.prepare('SELECT name FROM employees WHERE id=?').get(e) || {}).name).filter(Boolean);
    const veh = b.vehicle_id ? db.prepare('SELECT name FROM vehicles WHERE id=?').get(b.vehicle_id) : null;
    logUpdate(req.params.id, (type === 'team' ? 'Team assigned: ' + names.join(', ') : 'Assigned to ' + names[0]) + (veh ? ' - vehicle ' + veh.name : '') + (b.scheduled_at ? ' - visit ' + b.scheduled_at : ''), actorName);
    const info = db.prepare('SELECT ticket_no, subject, priority, address FROM tickets WHERE id=?').get(req.params.id);
    const msg = `New job ${info.ticket_no}: ${info.subject} (${info.priority})${info.address ? ' at ' + info.address : ''}. Please accept in the app.`;
    for (const e of team) notifyEmployee(e, msg);
    if (b.notify !== false) notifyCustomer(req.params.id, `Technician ${names.length > 1 ? 'team (' + names.join(', ') + ')' : names[0]} has been assigned to your request${b.scheduled_at ? ', scheduled ' + b.scheduled_at : ''}.`);
    res.json({ message: 'Assigned', assignment_type: type, crew: names });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Status transition (new|assigned|ongoing|completed|cancelled) ─────────────
function applyStatus(id, status, who, extra = {}) {
  const prev = db.prepare('SELECT status, created_at, assigned_at, accepted_at, archived_at FROM tickets WHERE id=?').get(id);
  if (!prev) return { error: 'Not found', code: 404 };
  if (prev.archived_at) return { error: 'Archived tickets are read-only', code: 409 };
  const now = localDateTimeStr();
  const set = ['status=?', 'updated_at=?']; const vals = [status, now];
  if (status === 'ongoing' && !prev.accepted_at) { set.push('accepted_at=?', 'acknowledged_at=COALESCE(acknowledged_at,?)', 'first_response_at=COALESCE(first_response_at,?)'); vals.push(now, now, now); const base = prev.assigned_at || prev.created_at; set.push('response_minutes=COALESCE(response_minutes,?)'); vals.push(minutesBetween(base, now)); }
  if (status === 'completed') {
    set.push('completed_at=?', 'restored_at=COALESCE(restored_at,?)', 'follow_up_at=NULL', 'follow_up_note=NULL'); vals.push(now, now);
    const base = prev.accepted_at || prev.assigned_at || prev.created_at;
    set.push('repair_minutes=COALESCE(?,repair_minutes)'); vals.push(minutesBetween(base, now));
    if (extra.resolution) { set.push('resolution=?'); vals.push(extra.resolution); }
    if (prev.status !== 'completed') set.push("qa_status='pending'", 'qa_reviewed_at=NULL', 'qa_reviewed_by=NULL', 'qa_notes=NULL');
  }
  if (status === 'cancelled') { set.push('cancelled_at=?', 'follow_up_at=NULL', 'follow_up_note=NULL'); vals.push(now); if (extra.reason) { set.push('cancel_reason=?'); vals.push(extra.reason); } }
  if (prev.status === 'completed' && status !== 'completed') {
    set.push('completed_at=NULL', 'reopened_count=reopened_count+1', "qa_status='pending'", 'qa_reviewed_at=NULL', 'qa_reviewed_by=NULL', 'qa_notes=NULL');
  }
  vals.push(id);
  db.prepare(`UPDATE tickets SET ${set.join(', ')} WHERE id=?`).run(...vals);
  const label = { new: 'Reopened (new)', assigned: 'Marked assigned', ongoing: 'Accepted / ongoing', completed: 'Completed' + (extra.resolution ? ': ' + extra.resolution : ''), cancelled: 'Cancelled' + (extra.reason ? ': ' + extra.reason : '') };
  logUpdate(id, label[status] || ('Status → ' + status), who || 'Staff');
  // Only notify on a real transition. Re-applying 'completed' to an already-completed
  // ticket (a double click, a re-sync, a reopen→complete cycle) used to text the customer
  // again each time.
  if (status === 'completed' && prev.status !== 'completed' && extra.notify !== false) notifyCompletion(id);
  if (status === 'cancelled' && prev.status !== 'cancelled') {
    notifyCustomer(id, 'Your support ticket has been cancelled.' + (extra.reason ? ' Reason: ' + extra.reason : ''));
  }
  return { ok: true };
}
router.post('/:id/status', (req, res) => {
  const { status, resolution, reason, notify } = req.body || {};
  if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const r = applyStatus(req.params.id, status, (req.user && req.user.username) || 'Staff', { resolution, reason, notify: notify !== false });
  if (r.error) return res.status(r.code || 500).json({ error: r.error });
  res.json({ message: 'Updated' });
});

// Support-side close action for the Network Monitor's record-only GRID POWER ticket.
// This mirrors the monitoring screen action but starts from the ticket staff are viewing:
// ticket + outage attribution are closed atomically, so affected clients are never left
// stuck in outage mode after Support records that mains and service have returned.
router.post('/:id(\\d+)/close-power-outage', (req, res) => {
  try {
    if (!req.body || req.body.confirmed !== true)
      return res.status(400).json({ error: 'Confirm that grid power and affected internet service have been restored' });
    const event = db.prepare("SELECT * FROM network_events WHERE ticket_id=? AND kind='mass_outage' ORDER BY id DESC LIMIT 1").get(req.params.id);
    if (!event) return res.status(409).json({ error: 'This ticket has no linked network outage to close' });

    const actor = (req.user && req.user.username) || 'Staff';
    const reason = String(req.body.reason || 'Grid power restored and affected internet service returned.').trim().slice(0, 500);
    if (reason.length < 3) return res.status(400).json({ error: 'Enter a restoration note' });
    let closeResult, released = 0;
    db.transaction(() => {
      closeResult = closePowerOutageTicket(req.params.id, actor, reason);
      if (closeResult.error) throw Object.assign(new Error(closeResult.error), { status: closeResult.code || 409 });
      if (event.status === 'open') {
        db.prepare("UPDATE network_events SET status='resolved', resolved_at=datetime('now','localtime') WHERE id=?").run(event.id);
        released = db.prepare('UPDATE clients SET outage_event_id=NULL WHERE outage_event_id=?').run(event.id).changes;
      }
    })();
    res.json({ ok: true, ticket_id: Number(req.params.id), outage_id: event.id,
      ticket_status: 'completed', outage_status: 'resolved', already_closed: !!closeResult.already_closed,
      affected_released: released });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.post('/:id/cancel', (req, res) => { const r = applyStatus(req.params.id, 'cancelled', (req.user && req.user.username) || 'Staff', { reason: req.body && req.body.reason }); if (r.error) return res.status(r.code || 500).json({ error: r.error }); res.json({ ok: true }); });

// ── Technician stage flow (mobile buttons) → timestamped timeline events ──────
const STAGE_LABEL = { accepted: 'Accepted the job', traveling: 'On the way', arrived: 'Arrived on site', repairing: 'Repair started', completed: 'Completed the job' };
/* Learn a client's coordinates from the technician who just finished a job there.
 *
 * Deliberately conservative, because a wrong pin is worse than no pin — it would put a
 * subscriber on the map in a place nobody ever visits:
 *   - only when the client has NO coordinates (an existing position is never overwritten),
 *   - only from a location fresh enough to still be the customer's address rather than
 *     wherever the phone last reported hours ago, and
 *   - the source is recorded, so a technician's pin is never mistaken for a surveyed one.
 * The freshness window is generous: field staff lose signal indoors and the phone may only
 * report again on the way out. */
const CLIENT_FIX_FRESH_MIN = 20;
function captureClientLocation(ticketId, who) {
  const t = db.prepare('SELECT client_id, assigned_employee_id FROM tickets WHERE id=?').get(ticketId);
  if (!t || !t.client_id || !t.assigned_employee_id) return;
  const c = db.prepare('SELECT gps_lat FROM clients WHERE id=?').get(t.client_id);
  if (!c || c.gps_lat != null) return;                       // already known — leave it alone
  const e = db.prepare('SELECT last_lat, last_lng, last_location_at FROM employees WHERE id=?').get(t.assigned_employee_id);
  if (!e || e.last_lat == null || e.last_lng == null || !e.last_location_at) return;
  const ageMin = minutesBetween(e.last_location_at, localDateTimeStr());
  if (ageMin == null || ageMin > CLIENT_FIX_FRESH_MIN) return;   // stale fix could be anywhere
  const src = `technician GPS at completion of ticket #${ticketId}` + (who ? ` (${who})` : '');
  const r = db.prepare('UPDATE clients SET gps_lat=?, gps_lng=?, gps_source=? WHERE id=? AND gps_lat IS NULL')
    .run(e.last_lat, e.last_lng, src, t.client_id);
  if (r.changes) logUpdate(ticketId, 'Recorded the customer location from the technician\'s GPS (none was on file).', who || 'System');
}

function applyStage(id, stage, who, extra = {}) {
  if (!STAGE_LABEL[stage]) return { error: 'Invalid stage', code: 400 };
  const prev = db.prepare('SELECT status, created_at, assigned_at, accepted_at, archived_at FROM tickets WHERE id=?').get(id);
  if (!prev) return { error: 'Not found', code: 404 };
  if (prev.archived_at) return { error: 'Archived tickets are read-only', code: 409 };
  const now = localDateTimeStr();
  const set = ['stage=?', 'updated_at=?']; const vals = [stage, now];
  if (stage === 'accepted') { set.push("status='ongoing'", 'accepted_at=COALESCE(accepted_at,?)', 'acknowledged_at=COALESCE(acknowledged_at,?)', 'first_response_at=COALESCE(first_response_at,?)'); vals.push(now, now, now); set.push('response_minutes=COALESCE(response_minutes,?)'); vals.push(minutesBetween(prev.assigned_at || prev.created_at, now)); }
  else if (stage === 'completed') {
    set.push("status='completed'", 'completed_at=?', 'restored_at=COALESCE(restored_at,?)', 'verified_at=COALESCE(verified_at,?)', 'follow_up_at=NULL', 'follow_up_note=NULL'); vals.push(now, now, now);
    // A technician can finish a job without stepping through Accept → Travelling → Arrived.
    // Without this, response_minutes stays NULL for every job done that way and the metric
    // silently measures only the people who tap all five buttons.
    set.push('accepted_at=COALESCE(accepted_at,?)'); vals.push(now);
    set.push('response_minutes=COALESCE(response_minutes,?)'); vals.push(minutesBetween(prev.assigned_at || prev.created_at, now));
    set.push('repair_minutes=COALESCE(?,repair_minutes)'); vals.push(minutesBetween(prev.accepted_at || prev.assigned_at || prev.created_at, now));
    // What was actually done. `resolution` existed on the ticket and applyStatus accepted it,
    // but the stage path — the one the phone uses — never did. Every ticket a technician
    // completed had a photo, a GPS point, and no record of the repair.
    if (extra.resolution) { set.push('resolution=?'); vals.push(String(extra.resolution).slice(0, 500)); }
    if (prev.status !== 'completed') set.push("qa_status='pending'", 'qa_reviewed_at=NULL', 'qa_reviewed_by=NULL', 'qa_notes=NULL');
  }
  else {
    set.push("status=CASE WHEN status IN ('new','assigned') THEN 'ongoing' ELSE status END");
    if (stage === 'arrived') { set.push('arrived_at=COALESCE(arrived_at,?)'); vals.push(now); }
  }
  vals.push(id);
  db.prepare('UPDATE tickets SET ' + set.join(', ') + ' WHERE id=?').run(...vals);
  logUpdate(id, STAGE_LABEL[stage] + (stage === 'completed' && extra.resolution ? ': ' + String(extra.resolution).slice(0, 120) : ''), who || 'Technician');
  if (stage === 'completed' && prev.status !== 'completed') notifyCompletion(id);
  // Completing a job means the technician was standing at the customer's premises — the only
  // moment the business reliably learns where a subscriber actually is. 107 of 109 clients have
  // no coordinates, which is why every outage alert reads "(no area)".
  if (stage === 'completed') { try { captureClientLocation(id, who); } catch (_) {} }
  // "On the way" → text the customer, with a live map pin of the technician's current location.
  if (stage === 'traveling') {
    try {
      const t = db.prepare('SELECT client_id, assigned_employee_id FROM tickets WHERE id=?').get(id);
      if (t && t.client_id) {
        const emp = t.assigned_employee_id ? db.prepare('SELECT name, last_lat, last_lng FROM employees WHERE id=?').get(t.assigned_employee_id) : null;
        const link = (emp && emp.last_lat != null && emp.last_lng != null) ? ' Track: https://maps.google.com/?q=' + emp.last_lat + ',' + emp.last_lng : '';
        notifyCustomer(id, 'Your technician' + (emp ? ' ' + emp.name : '') + ' is on the way to your location.' + link);
      }
    } catch (_) {}
  }
  return { ok: true, stage };
}
router.post('/:id/stage', (req, res) => {
  const b = req.body || {};
  const r = applyStage(req.params.id, b.stage, (req.user && req.user.username) || b.by || 'Technician', { resolution: b.resolution });
  if (r.error) return res.status(r.code || 500).json({ error: r.error });
  res.json(r);
});
// exported so the employee (mobile) portal can drive the same flow
router.applyStage = applyStage;

// Auto-reassign: a dispatched job the technician never ACCEPTED within `mins` bounces back to
// the pool so it doesn't sit dead on someone who isn't responding. Alert-only to team chat.
function autoReassignStale(mins) {
  if (mins == null) { try { mins = parseInt(_setting('ticket_accept_timeout_min', '10'), 10); } catch (_) { mins = 10; } }
  const m = Math.max(2, parseInt(mins, 10) || 10);
  const stale = db.prepare(`SELECT id, ticket_no, assigned_to FROM tickets
    WHERE status='assigned' AND accepted_at IS NULL AND assigned_at IS NOT NULL
      AND assigned_at <= datetime('now','localtime','-'||?||' minutes')`).all(m);
  let n = 0;
  for (const t of stale) {
    db.prepare("UPDATE tickets SET assigned_employee_id=NULL, assigned_to=NULL, status='new', assigned_at=NULL, updated_at=datetime('now','localtime') WHERE id=?").run(t.id);
    try { db.prepare('DELETE FROM ticket_assignees WHERE ticket_id=?').run(t.id); } catch (_) {}
    logUpdate(t.id, `Not accepted by ${t.assigned_to || 'the assigned tech'} within ${m} min — returned to the dispatch pool.`, 'System');
    n++;
  }
  if (n) { try { require('../lib/chat').addMessage({ sender_type: 'system', sender_id: 0, sender_name: 'Dispatch', message: `⏱️ ${n} ticket(s) not accepted within ${m} min — returned to the pool for re-dispatch.` }); } catch (_) {} }
  return n ? `${n} stale assignment(s) returned to pool` : 'no stale assignments';
}
router.autoReassignStale = autoReassignStale;

// ── Timeline note ─────────────────────────────────────────────────────────────
router.post('/:id/update', (req, res) => {
  try { const { message, update_text } = req.body || {}; const msg = message || update_text; if (!msg) return res.status(400).json({ error: 'message required' }); logUpdate(req.params.id, msg, (req.user && req.user.username) || 'Staff'); db.prepare('UPDATE tickets SET updated_at=? WHERE id=?').run(localDateTimeStr(), req.params.id); res.json({ message: 'Update added' }); } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Materials (inventory-linked: deducts stock + tracks cost) ─────────────────
router.get('/:id/materials', (req, res) => { try { res.json(db.prepare('SELECT m.id, m.item, m.quantity, m.unit, m.notes, m.logged_by, m.item_id, m.unit_cost, m.technician_id, m.client_id, m.created_at, (COALESCE(m.unit_cost,0)*m.quantity) AS line_total, e.name AS technician_name FROM ticket_materials m LEFT JOIN employees e ON m.technician_id=e.id WHERE m.ticket_id=? ORDER BY m.id').all(req.params.id)); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/:id/materials', (req, res) => {
  try {
    const b = req.body || {};
    if (!b.item_id && !(b.item && String(b.item).trim())) return res.status(400).json({ error: 'Pick an inventory item or type a name' });
    const who = (req.user && req.user.username) || b.logged_by || 'Staff';
    const r = logMaterialUsed(req.params.id, { item_id: b.item_id, item: b.item && String(b.item).trim(), quantity: b.quantity, unit: b.unit, notes: b.notes, client_id: b.client_id, logged_by: who });
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/:id/materials/:mid', (req, res) => { try { const ok = removeMaterial(req.params.id, req.params.mid); res.json({ ok }); } catch (e) { res.status(500).json({ error: e.message }); } });
// exported so the employee (mobile) portal uses the same custody logic
router.logMaterialUsed = logMaterialUsed;
router.technicianStock = technicianStock;
router.recordDirectUsage = recordDirectUsage;
router.recordLoss = recordLoss;
router.recordTransfer = recordTransfer;
router.gateTechnicianCompletion = gateTechnicianCompletion;

// ── Photos ────────────────────────────────────────────────────────────────────
router.post('/:id/photo', (req, res) => { try { const { data, caption, kind } = req.body || {}; const m = (req.body && req.body.meta) || {}; if (!data || !String(data).startsWith('data:')) return res.status(400).json({ error: 'Attach an image' }); const stored = imageStore.save(data, 'tickets', { allowed: imageStore.IMAGE_MIMES, maxBytes: 7 * 1024 * 1024 }); const r = db.prepare('INSERT INTO ticket_photos (ticket_id, kind, caption, data, captured_at, gps_lat, gps_lng, gps_accuracy_m, gps_source, location_label, watermarked) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(req.params.id, ['before', 'after', 'photo'].includes(kind) ? kind : 'photo', n(caption), stored, n(m.captured_at), n(m.gps_lat), n(m.gps_lng), n(m.gps_accuracy_m), n(m.gps_source), n(m.location_label), m.watermarked ? 1 : 0); logUpdate(req.params.id, 'Photo added' + (kind && kind !== 'photo' ? ' (' + kind + ')' : ''), (req.user && req.user.username) || 'Staff'); res.json({ id: r.lastInsertRowid }); } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); } });
router.delete('/:id/photo/:pid', (req, res) => { try { const p = db.prepare('SELECT data FROM ticket_photos WHERE id=? AND ticket_id=?').get(req.params.pid, req.params.id); if (!p) return res.status(404).json({ error: 'Photo not found' }); db.prepare('DELETE FROM ticket_photos WHERE id=? AND ticket_id=?').run(req.params.pid, req.params.id); require('../lib/imagestore').remove(p.data); logUpdate(req.params.id, 'Photo removed', (req.user && req.user.username) || 'Staff'); res.json({ message: 'Deleted' }); } catch (e) { res.status(500).json({ error: e.message }); } });

// ── Staff handler (taker) ─────────────────────────────────────────────────────
router.post('/:id/take-staff', (req, res) => { try { const who = (req.user && req.user.username) || (req.body && req.body.author) || 'Staff'; db.prepare('UPDATE tickets SET taken_by=?, taken_at=? WHERE id=?').run(who, localDateTimeStr(), req.params.id); logUpdate(req.params.id, 'Taken over by ' + who, who); res.json({ ok: true, taken_by: who }); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/:id/release-staff', (req, res) => { try { db.prepare('UPDATE tickets SET taken_by=NULL, taken_at=NULL WHERE id=?').run(req.params.id); logUpdate(req.params.id, 'Released', (req.user && req.user.username) || 'Staff'); res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); } });

// Customer feedback belongs to the authenticated customer portal. Keeping a staff-side
// endpoint that writes "Customer" made CSAT forgeable, so legacy callers get an explicit error.
router.post('/:id/feedback', (_req, res) => res.status(410).json({ error: 'Customer feedback must be submitted through the customer portal.' }));

// DELETE is retained for API compatibility but now means administrator-only soft archive.
// The service record, materials, photos and audit trail remain recoverable.
router.delete('/:id', (req, res) => {
  try {
    const group = require('../lib/access').getGroup(req.user && req.user.role);
    if (!(group && group.is_admin)) return res.status(403).json({ error: 'Only administrators can archive tickets' });
    const reason = String(req.body && req.body.reason || '').trim();
    if (reason.length < 3) return res.status(400).json({ error: 'Archive reason is required' });
    const t = db.prepare('SELECT status,archived_at FROM tickets WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    if (t.archived_at) return res.status(409).json({ error: 'Ticket is already archived' });
    const now = localDateTimeStr(), who = req.user.username;
    db.prepare("UPDATE tickets SET archived_at=?,archived_by=?,archive_reason=?,status='cancelled',cancelled_at=COALESCE(cancelled_at,?),cancel_reason=COALESCE(cancel_reason,?),updated_at=? WHERE id=?")
      .run(now, who, reason, now, reason, now, req.params.id);
    logUpdate(req.params.id, 'Archived: ' + reason, who);
    res.json({ message: 'Archived', archived_at: now });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Reusable creator for the CUSTOMER portal (customers raise their own tickets).
// Reuses SLA, logging, customer SMS, and rule-based auto-assignment.
function createCustomerTicket({ client_id, subject, description, category }) {
  const now = localDateTimeStr();
  const c = db.prepare('SELECT name, gps_lat, gps_lng, address, barangay FROM clients WHERE id=?').get(client_id) || {};
  const pr = 'normal';
  const cat = ['no_connection', 'slow', 'intermittent', 'billing', 'relocation', 'other'].includes(category) ? category : 'other';
  const r = db.prepare("INSERT INTO tickets (client_id, subject, description, type, category, priority, status, gps_lat, gps_lng, address, barangay, sla_due, source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(client_id, String(subject).trim().slice(0, 140), description ? String(description).trim() : null, 'technical', cat, pr, 'new',
      c.gps_lat ?? null, c.gps_lng ?? null, c.address || null, c.barangay || null, computeSlaDue(pr, now), 'customer');
  const id = r.lastInsertRowid;
  const ticket_no = 'TK-' + String(id).padStart(6, '0');
  db.prepare("UPDATE tickets SET ticket_no=?, target_type='client', target_id=?, target_label=?, case_kind='helpdesk', impact='single', urgency='normal' WHERE id=?").run(ticket_no, client_id, c.name || null, id);
  logUpdate(id, 'Created via customer portal', c.name || 'Customer');
  try { supportOps.ensureChecklist(id); } catch (_) {}
  try { notifyCustomer(id, `Your report has been received. Ticket ${ticket_no}. We'll assign a technician shortly.`); } catch (_) {}
  try { autoAssignTicket(id, 'Auto-assign'); } catch (_) {}
  return { id, ticket_no };
}
router.createCustomerTicket = createCustomerTicket;

// Auto-create a "connection offline" repair ticket for a client. De-duplicates:
// returns null if an open auto-offline ticket already exists for this client.
function createOfflineTicket(client_id, hrs) {
  const openT = db.prepare("SELECT id FROM tickets WHERE client_id=? AND source='auto-offline' AND status NOT IN ('completed','cancelled','resolved','closed')").get(client_id);
  if (openT) return null;
  const c = db.prepare('SELECT name, pppoe_username, gps_lat, gps_lng, address, barangay FROM clients WHERE id=?').get(client_id) || {};
  const now = localDateTimeStr();
  const pr = 'high';
  // Lead with the client name + PPPoE user so multi-line customers (e.g. a school
  // with 5 accounts) are distinguishable instead of reading as duplicates.
  const who = c.name ? (c.name + (c.pppoe_username ? ' (' + c.pppoe_username + ')' : '')) : null;
  const subject = (who ? who + ' — ' : '') + 'connection offline ' + hrs + 'h+';
  const desc = 'Automatically detected: ' + (c.name ? c.name + '\'s' : 'this client\'s') + ' PPPoE has been offline for more than ' + hrs + ' hours' + (c.barangay ? ' (' + c.barangay + ')' : '') + '. Please check the line / ONU / drop cable and dispatch a technician if needed.';
  const r = db.prepare("INSERT INTO tickets (client_id, subject, description, type, category, priority, status, gps_lat, gps_lng, address, barangay, sla_due, source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(client_id, subject, desc, 'technical', 'no_connection', pr, 'new', c.gps_lat ?? null, c.gps_lng ?? null, c.address || null, c.barangay || null, computeSlaDue(pr, now), 'auto-offline');
  const id = r.lastInsertRowid;
  const ticket_no = 'TK-' + String(id).padStart(6, '0');
  db.prepare("UPDATE tickets SET ticket_no=?, target_type='client', target_id=?, target_label=?, case_kind='noc', impact='single', urgency='high' WHERE id=?").run(ticket_no, client_id, c.name || null, id);
  logUpdate(id, 'Auto-created: PPPoE offline > ' + hrs + 'h', 'System');
  try { supportOps.ensureChecklist(id); } catch (_) {}
  try { autoAssignTicket(id, 'Auto-assign'); } catch (_) {}
  return id;
}
/* ── Auto-close on self-recovery (the "it was the power" rule) ─────────────────
 * A power outage is the one fault that fixes itself. A fibre cut, a dead OLT port, a
 * failed ONU or a chewed drop cable all need a truck roll — none of them can come back
 * on their own. So when a ticket THIS SYSTEM opened recovers while NO human ever touched
 * it, nothing but time fixed it: the power (or the upstream link) came back. That ticket
 * carries no information a technician needs, and leaving it open buries the ones that do.
 *
 * Inferred recovery keeps the human-touch guard: once somebody starts work, the monitor cannot
 * assume what fixed it. Exact live recovery is different — RouterOS can prove this PPPoE account
 * is active and Kitifi can prove this device is checking in — so the matching system-generated
 * outage closes even after acknowledgement. Manual/customer tickets are never eligible.
 *
 * Off switch: settings key `auto_close_on_recovery` = '0'.
 */
function humanTouched(id) {
  const t = db.prepare(`SELECT status, assigned_to, assigned_employee_id, taken_by, accepted_at, stage
                        FROM tickets WHERE id=?`).get(id);
  if (!t) return true;                                        // unknown → never touch it
  if (t.status && t.status !== 'new') return true;            // someone moved it along
  if (t.stage && !['new', ''].includes(String(t.stage))) return true;
  if (t.taken_by || t.accepted_at) return true;               // a tech picked it up
  // A comment from anyone who is not the machine.
  const said = db.prepare(`SELECT 1 FROM ticket_updates WHERE ticket_id=?
                           AND COALESCE(author,'System') NOT IN ('System','Auto-assign') LIMIT 1`).get(id);
  if (said) return true;
  // Assignment is ambiguous on its own: autoAssignTicket() stamps the very same fields a
  // dispatcher does. It only means a person engaged if no Auto-assign entry explains it.
  if (t.assigned_to || t.assigned_employee_id) {
    const byMachine = db.prepare("SELECT 1 FROM ticket_updates WHERE ticket_id=? AND author='Auto-assign' LIMIT 1").get(id);
    if (!byMachine) return true;
  }
  return false;
}
function autoCloseOnRecovery(id, reason, confirmedOnline = false) {
  if (_setting('auto_close_on_recovery', '1') !== '1') return 0;
  const t = db.prepare(`SELECT id, source, created_at FROM tickets
                        WHERE id=? AND status NOT IN ('completed','cancelled','resolved','closed')`).get(id);
  if (!t) return 0;
  if (!['auto-offline', 'auto-outage', 'auto-device'].includes(String(t.source || ''))) return 0;  // never a human's ticket
  // A live source can positively prove that the exact client/device is back online. In that
  // case the system-generated outage ticket is no longer actionable even if dispatch already
  // acknowledged it. Manual/customer tickets never reach this helper because source is gated
  // above. The human-touch guard remains for inferred recoveries (for example an area event).
  if (!confirmedOnline && humanTouched(id)) return 0;
  const now = localDateTimeStr();
  db.prepare(`UPDATE tickets SET status='completed', resolved_at=?, completed_at=?, restored_at=?, verified_at=?, updated_at=?,
              resolution=?, resolution_code='self_recovered', root_cause=COALESCE(root_cause,'Power or upstream interruption') WHERE id=?`).run(now, now, now, now, now, reason, id);
  logUpdate(id, 'Auto-closed: ' + reason + ' No technician action was taken and service returned by itself, '
    + 'which points to power/upstream rather than a line fault. Reopen if the customer reports otherwise.', 'System');
  return 1;
}
// When RouterOS confirms a client has an active PPPoE session, close every matching system
// auto-offline ticket. Returns number of tickets noted/closed.
function noteReconnected(client_id) {
  const rows = db.prepare("SELECT id FROM tickets WHERE client_id=? AND source='auto-offline' AND status NOT IN ('completed','cancelled','resolved','closed') ORDER BY id").all(client_id);
  let changed = 0;
  for (const t of rows) {
    if (autoCloseOnRecovery(t.id, 'PPPoE active session confirmed by RouterOS.', true)) { changed++; continue; }
    const has = db.prepare("SELECT 1 FROM ticket_updates WHERE ticket_id=? AND message LIKE 'Client reconnected%'").get(t.id);
    if (!has) { logUpdate(t.id, 'Client reconnected (auto-detected) — automatic close is disabled; please verify and close.', 'System'); changed++; }
  }
  return changed;
}

// Close every open system-created device outage for this exact monitored device. Looking up by
// target_id (rather than only network_devices.ticket_id) also repairs older/orphaned links.
// Human-created device/helpdesk tickets are deliberately excluded by source='auto-device'.
function autoCloseRecoveredDevice(device_id, evidence) {
  const rows = db.prepare(`SELECT id FROM tickets
    WHERE source='auto-device' AND target_type='device' AND target_id=?
      AND status NOT IN ('completed','cancelled','resolved','closed') ORDER BY id`).all(device_id);
  let closed = 0;
  for (const row of rows) {
    if (autoCloseOnRecovery(row.id, evidence || 'Monitored device is online again.', true)) closed++;
  }
  if (closed) db.prepare('UPDATE network_devices SET ticket_id=NULL WHERE id=?').run(device_id);
  return closed;
}
// One infrastructure ticket for a mass outage (many clients down together) — NOT per client.
/* `power` comes from the monitor's outage classifier: the core OLTs/uplinks were all reachable
 * while subscribers dropped, so the mains failed downstream of us. Those tickets are a record,
 * not a callout — priority and wording say so, otherwise a queue full of urgent brownouts
 * buries the one fault that actually needs a truck. */
function createOutageTicket({ area, count, event_id, detail, power }) {
  const now = localDateTimeStr();
  const pr = power ? 'normal' : 'urgent';
  const subject = (power ? 'GRID POWER OUTAGE — ' : 'MASS OUTAGE — ') + count + ' clients offline'
    + (area && area !== 'network-wide' ? ' (' + area + ')' : '');
  const desc = (detail ? detail + '\n\n' : 'Automatically detected: ' + count + ' clients dropped offline together' + (area ? ' in ' + area : '') + '. ') +
    (power
      ? 'Our OLTs and uplinks stayed reachable throughout, so this is mains power failing on the subscriber side, not our network. Logged for the record — service returns when power does. Raise it only if clients stay offline well after the area recovers.'
      : 'This is almost certainly an infrastructure fault (OLT / feeder / uplink / power), not individual lines. Check the upstream equipment. Individual client tickets are suppressed while this is open.');
  const r = db.prepare("INSERT INTO tickets (subject, description, type, category, priority, status, sla_due, source, target_type, target_label) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(subject, desc, 'technical', 'no_connection', pr, 'new', computeSlaDue(pr, now), 'auto-outage', 'infra', area || 'network-wide');
  const id = r.lastInsertRowid;
  db.prepare("UPDATE tickets SET ticket_no=?, case_kind='noc', impact='area', urgency=? WHERE id=?")
    .run('TK-' + String(id).padStart(6, '0'), power ? 'normal' : 'critical', id);
  logUpdate(id, 'Auto-created: mass outage of ' + count + ' clients (event #' + event_id + ')', 'System');
  try { supportOps.ensureChecklist(id); } catch (_) {}
  return id;
}
// A ticket for a monitored infra device that went unreachable.
function createDeviceTicket(d, opts = {}) {
  const openT = db.prepare("SELECT id FROM tickets WHERE source='auto-device' AND target_type='device' AND target_id=? AND status NOT IN ('completed','cancelled','resolved','closed')").get(d.id);
  if (openT) return null;
  const now = localDateTimeStr();
  const pr = 'urgent';
  const subject = 'Device DOWN — ' + d.name + ' (' + (d.type || 'device') + ')';
  const evidence = String(opts.evidence || '').trim();
  const detected = evidence || ((d.type || 'device') + ' "' + d.name + '" at ' + d.ip + ' stopped responding to ping');
  const desc = 'Automatically detected: ' + detected + (d.area ? ' (' + d.area + ')' : '') + '. Check power/uplink to this device — clients behind it are likely offline.';
  const r = db.prepare("INSERT INTO tickets (subject, description, type, category, priority, status, address, barangay, sla_due, source, target_type, target_id, target_label) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(subject, desc, 'technical', 'no_connection', pr, 'new', d.ip, d.area || null, computeSlaDue(pr, now), 'auto-device', 'device', d.id, d.name);
  const id = r.lastInsertRowid;
  db.prepare("UPDATE tickets SET ticket_no=?, case_kind='noc', impact='multiple', urgency='critical' WHERE id=?")
    .run('TK-' + String(id).padStart(6, '0'), id);
  logUpdate(id, 'Auto-created: ' + d.name + ' (' + d.ip + ') unreachable' + (opts.source ? ' via ' + opts.source : ''), 'System');
  try { supportOps.ensureChecklist(id); } catch (_) {}
  // Infra tickets auto-dispatch ONLY when opted in (ticket_auto_assign_infra, default off):
  // during a power outage the monitor can spawn many at once, and auto-assigning each would
  // SMS-blast the on-duty tech. Off by default → they surface in the "unassigned" lane instead.
  if (_setting('ticket_auto_assign_infra', '0') === '1') { try { autoAssignTicket(id, 'Auto-assign'); } catch (_) {} }
  return id;
}
// Note that a device/outage recovered so the tech can verify and close.
// Called on BOTH paths: a mass outage whose clients came back, and a monitored infra
// device that started answering again. Either way the fault cleared with nobody on site —
// the signature of power/upstream returning — so close our own ticket if untouched.
function noteOutageRestored(ticketId) {
  const t = db.prepare("SELECT id, source, subject FROM tickets WHERE id=? AND status NOT IN ('completed','cancelled','resolved','closed')").get(ticketId);
  if (!t) return 0;
  const what = t.source === 'auto-device' ? 'Device started responding again.' : 'Clients came back online together.';
  // A GRID POWER ticket is a monitoring record, not a repair job. Once the linked outage
  // detector confirms recovery, close it even if somebody acknowledged or commented on it.
  // The system source + exact subject prefix keep infrastructure/customer tickets excluded.
  if (_setting('auto_close_on_recovery', '1') === '1' && t.source === 'auto-outage' && /^GRID POWER OUTAGE\b/i.test(String(t.subject || ''))) {
    const closed = closePowerOutageTicket(t.id, 'System', 'Monitoring confirmed grid power and affected internet service have recovered.');
    if (closed.ok) { logUpdate(t.id, 'Automatically closed after the linked outage recovery was confirmed.', 'System'); return 1; }
  }
  if (autoCloseOnRecovery(t.id, what, t.source === 'auto-device')) return 1;
  const has = db.prepare("SELECT 1 FROM ticket_updates WHERE ticket_id=? AND message LIKE 'Auto-detected recovery%'").get(t.id);
  if (has) return 0;
  logUpdate(t.id, 'Auto-detected recovery — service is back. Please verify and close.', 'System');
  return 1;
}

/* Manual close for the Network Monitor's one power-outage record. This is intentionally
 * narrower than the ordinary ticket status endpoint: it can only close a system-created
 * GRID POWER OUTAGE ticket, never a fibre/uplink incident or a customer ticket. */
function closePowerOutageTicket(ticketId, who, reason) {
  const t = db.prepare('SELECT id, source, subject, status FROM tickets WHERE id=?').get(ticketId);
  if (!t) return { error: 'Linked outage ticket not found', code: 404 };
  if (t.source !== 'auto-outage' || !/^GRID POWER OUTAGE\b/i.test(String(t.subject || '')))
    return { error: 'Only a system-generated grid power outage ticket can use this action', code: 409 };
  if (['completed', 'cancelled', 'resolved', 'closed'].includes(String(t.status || '').toLowerCase()))
    return { ok: true, already_closed: true };

  const resolution = String(reason || 'Power restored and affected service returned.').trim().slice(0, 500);
  const result = applyStatus(t.id, 'completed', who || 'Staff', { resolution, notify: false });
  if (result.error) return result;
  const now = localDateTimeStr();
  db.prepare(`UPDATE tickets SET resolution_code='power_restored',
      root_cause=COALESCE(NULLIF(root_cause,''),'Area power interruption'),
      restored_at=COALESCE(restored_at,?), verified_at=COALESCE(verified_at,?) WHERE id=?`)
    .run(now, now, t.id);
  return { ok: true, already_closed: false };
}

// Five-minute safety sweep for historical Grid tickets whose network event is already
// resolved. This repairs the backlog created when monitoring failed to select ticket_id.
function autoCloseRecoveredGridPowerTickets() {
  if (_setting('auto_close_on_recovery', '1') !== '1') return { closed: 0, disabled: true };
  const rows = db.prepare(`SELECT DISTINCT t.id FROM tickets t
    JOIN network_events ne ON ne.ticket_id=t.id
    WHERE t.source='auto-outage' AND t.subject LIKE 'GRID POWER OUTAGE%'
      AND t.status NOT IN ('completed','cancelled','resolved','closed')
      AND ne.kind='mass_outage' AND ne.status='resolved' ORDER BY t.id`).all();
  let closed = 0;
  db.transaction(() => {
    for (const row of rows) {
      const result = closePowerOutageTicket(row.id, 'System', 'Automatically closed: linked grid-power outage is resolved and affected service has recovered.');
      if (result.error) throw Object.assign(new Error(result.error), { status: result.code || 409 });
      if (!result.already_closed) { closed++; logUpdate(row.id, 'Automatically closed by the recovered Grid Power cleanup job.', 'System'); }
    }
  })();
  return { closed, checked: rows.length, message: `${closed} recovered Grid Power ticket(s) auto-closed` };
}
router.createOfflineTicket = createOfflineTicket;
router.createOutageTicket = createOutageTicket;
router.createDeviceTicket = createDeviceTicket;
router.noteOutageRestored = noteOutageRestored;
router.noteReconnected = noteReconnected;
router.autoCloseRecoveredDevice = autoCloseRecoveredDevice;
router.closePowerOutageTicket = closePowerOutageTicket;
router.autoCloseRecoveredGridPowerTickets = autoCloseRecoveredGridPowerTickets;
router.assignOrphans = assignOrphans;
router.applyStatus = applyStatus;
router.notifyCustomer = notifyCustomer;
router.notifyEmployee = notifyEmployee;

module.exports = router;
