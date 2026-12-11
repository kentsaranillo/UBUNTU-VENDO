'use strict';
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');

const crypto  = require('crypto');
const n = v => (v == null || v === '') ? null : v;
const { localDateStr, localMonthStr, localDateTimeStr } = require('../lib/dates');
const { rateLimit } = require('../lib/ratelimit');
// Module-scope money formatter. Several handlers declare their own local `peso` (which
// simply shadows this one); the batch payout below relies on this shared definition.
function _peso(v) { return '₱' + Number(v || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
const f2 = v => parseFloat((+v || 0).toFixed(2));   // money rounding, same shape used inline below

// One definition for the fleet-wide collection warning.  "Two months" is calendar based (the
// same date two months ago), not an arbitrary 60-day approximation.  A never-collected machine
// ages from its creation date so a newly installed unit is not flagged on day one.
function collectionClock() {
  return db.prepare("SELECT date('now','localtime') today, date('now','localtime','-2 months') two_month_cutoff").get();
}
function collectionAgeFields(row, clock) {
  const last = row && row.last_collected ? String(row.last_collected).slice(0, 10) : null;
  const created = row && row.created_at ? String(row.created_at).slice(0, 10) : null;
  const anchor = last || created;
  let days = null;
  if (anchor && clock && clock.today) {
    const a = Date.parse(anchor + 'T00:00:00Z'), b = Date.parse(clock.today + 'T00:00:00Z');
    if (Number.isFinite(a) && Number.isFinite(b)) days = Math.max(0, Math.floor((b - a) / 86400000));
  }
  const active = !/^(inactive|retired|decommissioned)$/i.test(String((row && row.status) || 'active'));
  const overdue = !!(active && anchor && clock && anchor <= clock.two_month_cutoff);
  return { collection_anchor: anchor, collection_age_days: days, collection_overdue_2m: overdue,
    collection_flag: overdue ? (last ? 'not_collected_2_months' : 'never_collected_2_months') : null };
}

/* Great-circle metres between two fixes. Used to check a collector's GPS against the machine's
 * SURVEYED position (survey_lat/survey_lng) — never against gps_lat/gps_lng, which the collector's
 * own fix may have written. Returns null unless all four coordinates are real numbers, so a
 * missing fix reads as "not measured" rather than a confident 0m. */
function metresBetween(lat1, lng1, lat2, lng2) {
  const ok = v => typeof v === 'number' && isFinite(v);
  if (![lat1, lng1, lat2, lng2].every(ok)) return null;
  const R = 6371000, rad = d => d * Math.PI / 180;
  const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(a))));
}
/* Read a reporting period off a request: ?from=YYYY-MM-DD&to=YYYY-MM-DD wins, otherwise
 * ?month=YYYY-MM, otherwise the current month. Returns whatever monthlyView() accepts.
 *
 * Reversed dates are swapped rather than rejected — picking the end date first is an easy
 * slip, and silently returning an empty report would look like "no sales" instead of a
 * mis-set filter. A single ?date= is treated as that one day. */
function periodFromQuery(q) {
  const D = /^\d{4}-\d{2}-\d{2}$/;
  const one = String(q.date || '').trim();
  if (D.test(one)) return { from: one, to: one };
  let from = String(q.from || '').trim(), to = String(q.to || '').trim();
  if (D.test(from) && D.test(to)) { if (from > to) { const t = from; from = to; to = t; } return { from, to }; }
  if (D.test(from) && !to) return { from, to: from };
  if (D.test(to) && !from) return { from: to, to };
  return /^\d{4}-\d{2}$/.test(String(q.month || '')) ? String(q.month) : localMonthStr();
}

// How far from the surveyed position a collection is considered suspicious. Deliberately loose:
// a phone fix under tree cover drifts tens of metres, so a tight radius would cry wolf daily.
const GEOFENCE_M = () => {
  try { const r = db.prepare("SELECT value FROM settings WHERE key='vendo_geofence_m'").get(); if (r && r.value) return parseInt(r.value, 10) || 200; } catch (_) {}
  return 200;
};

// ── Accounting link ───────────────────────────────────────────────────────────
function ensureAccount(code, name, type) {
  let acc = db.prepare('SELECT id FROM accounts WHERE code=?').get(code);
  if (!acc) { const r = db.prepare('INSERT INTO accounts (code,name,type) VALUES (?,?,?)').run(code, name, type); acc = { id: r.lastInsertRowid }; }
  return acc.id;
}
// Vendo session income → debit Cash, credit 6000 Vendo Machine Revenue
function postVendoSessionJournal(session) {
  const ref = 'vendo-session:' + session.id;
  const old = db.prepare('SELECT id FROM journal_entries WHERE reference=?').all(ref);
  for (const e of old) { db.prepare('DELETE FROM journal_lines WHERE entry_id=?').run(e.id); db.prepare('DELETE FROM journal_entries WHERE id=?').run(e.id); }
  // Net cash actually collected = coins inserted − change dispensed by the hopper
  const amt = (+session.coins_in || 0) - (+session.coins_out || 0);
  if (amt <= 0) return;
  const cashId = ensureAccount('1000', 'Cash on Hand', 'asset');
  const revId  = ensureAccount('6000', 'Vendo Machine Revenue', 'income');
  const date = (session.start_time || localDateStr()).slice(0, 10);
  const je = db.prepare('INSERT INTO journal_entries (date,description,reference) VALUES (?,?,?)')
    .run(date, 'Vendo income — ' + (session.machine_name || ('machine #' + session.machine_id)), ref);
  const line = db.prepare('INSERT INTO journal_lines (entry_id,account_id,debit,credit,notes) VALUES (?,?,?,?,?)');
  line.run(je.lastInsertRowid, cashId, amt, 0, 'Net collection (coins in − change)');
  line.run(je.lastInsertRowid, revId, 0, amt, '');
}
function removeVendoJournal(ref) {
  const old = db.prepare('SELECT id FROM journal_entries WHERE reference=?').all(ref);
  for (const e of old) { db.prepare('DELETE FROM journal_lines WHERE entry_id=?').run(e.id); db.prepare('DELETE FROM journal_entries WHERE id=?').run(e.id); }
}
// Vendo payout (partner collection) → debit 6100 Vendo Partner Share, credit Cash
function postVendoPayoutJournal(p) {
  const ref = 'vendo-payout:' + p.id;
  removeVendoJournal(ref);
  const amt = +p.amount || 0;
  if (amt <= 0) return;
  const cashId  = ensureAccount('1000', 'Cash on Hand', 'asset');
  const shareId = ensureAccount('6100', 'Vendo Partner Share', 'expense');
  const je = db.prepare('INSERT INTO journal_entries (date,description,reference) VALUES (?,?,?)')
    .run(p.date || localDateStr(), 'Vendo partner payout' + (p.collected_by ? ' — ' + p.collected_by : ''), ref);
  const line = db.prepare('INSERT INTO journal_lines (entry_id,account_id,debit,credit,notes) VALUES (?,?,?,?,?)');
  line.run(je.lastInsertRowid, shareId, amt, 0, '');
  line.run(je.lastInsertRowid, cashId, 0, amt, '');
}

/* Contra entry for a reversed payout — the mirror of postVendoPayoutJournal.
 * The original entry is left exactly where it is. Deleting it would erase the fact that money
 * once went out, which is the thing an audit most wants to see. */
function postVendoReversalJournal(p, originalId) {
  const ref = 'vendo-payout:' + p.id;
  removeVendoJournal(ref);
  const amt = Math.abs(+p.amount || 0);
  if (amt <= 0) return;
  const cashId  = ensureAccount('1000', 'Cash on Hand', 'asset');
  const shareId = ensureAccount('6100', 'Vendo Partner Share', 'expense');
  const je = db.prepare('INSERT INTO journal_entries (date,description,reference) VALUES (?,?,?)')
    .run(p.date || localDateStr(),
         'REVERSAL of vendo payout #' + originalId + (p.collected_by ? ' — ' + p.collected_by : ''), ref);
  const line = db.prepare('INSERT INTO journal_lines (entry_id,account_id,debit,credit,notes) VALUES (?,?,?,?,?)');
  // mirrored: cash comes back, the expense is undone
  line.run(je.lastInsertRowid, cashId, amt, 0, '');
  line.run(je.lastInsertRowid, shareId, 0, amt, '');
}

// ── Pending sales (employee-submitted, await admin approval before posting) ────
try {
  db.exec(`CREATE TABLE IF NOT EXISTS vendo_sales_pending (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    machine_id INTEGER NOT NULL,
    employee_id INTEGER,
    employee_name TEXT,
    coins_in REAL DEFAULT 0,
    coins_out REAL DEFAULT 0,
    expenses REAL DEFAULT 0,
    notes TEXT,
    photo_data TEXT,
    status TEXT DEFAULT 'pending',
    submitted_at TEXT,
    reviewed_by TEXT,
    reviewed_at TEXT,
    reject_reason TEXT,
    session_id INTEGER
  )`);
} catch (_) {}
/* These columns are ALSO altered in db/database.js — but that file runs BEFORE this one, so
 * on a FRESH database the table does not exist yet, every ALTER there throws, the catch eats
 * it, and the columns are never added. The first boot then 500s on every field collection
 * ("table vendo_sales_pending has no column named gps_lat") and only heals on the next
 * restart, once the table happens to exist. Repeat them here, right after the CREATE, where
 * the table is guaranteed to be there. Idempotent: a no-op on any DB that already has them. */
for (const stmt of [
  'ALTER TABLE vendo_sales_pending ADD COLUMN gps_lat REAL',
  'ALTER TABLE vendo_sales_pending ADD COLUMN gps_lng REAL',
  'ALTER TABLE vendo_sales_pending ADD COLUMN partner_contact TEXT',
  'ALTER TABLE vendo_sales_pending ADD COLUMN electric_fee REAL',
  'ALTER TABLE vendo_sales_pending ADD COLUMN partner_comp TEXT',
  'ALTER TABLE vendo_sales_pending ADD COLUMN voucher_note TEXT',
  /* How far the collector stood from the machine's SURVEYED position. See survey_* below
   * for why this is the only version of that number worth trusting. */
  'ALTER TABLE vendo_sales_pending ADD COLUMN gps_distance_m REAL',
  'ALTER TABLE vendo_sessions ADD COLUMN gps_distance_m REAL',
  'ALTER TABLE vendo_sessions ADD COLUMN system_sales_source TEXT',
  'ALTER TABLE vendo_sessions ADD COLUMN kitifi_reset_status TEXT',
  'ALTER TABLE vendo_sessions ADD COLUMN kitifi_reset_at TEXT',
  'ALTER TABLE vendo_sessions ADD COLUMN kitifi_reset_error TEXT',
  'ALTER TABLE vendo_sessions ADD COLUMN kitifi_reset_before REAL',
  'ALTER TABLE vendo_sessions ADD COLUMN kitifi_reset_after REAL',
  /* The machine's LOCKED surveyed position. Distinct from gps_lat/gps_lng, which are a display
   * location that may begin life as a barangay centroid guess. Approving a field collection used
   * to overwrite gps_lat/gps_lng with the collector's own fix EVERY time, which made "was the
   * collector actually at the machine?" a comparison of a value against itself — it measured 0m
   * for all 44 collections on record and could never have caught anything. The first real field
   * fix now locks survey_*, and later fixes are measured against that baseline instead of
   * replacing it. */
  'ALTER TABLE vendo_machines ADD COLUMN survey_lat REAL',
  'ALTER TABLE vendo_machines ADD COLUMN survey_lng REAL',
  'ALTER TABLE vendo_machines ADD COLUMN survey_at TEXT',
  'ALTER TABLE vendo_machines ADD COLUMN survey_by TEXT',
]) { try { db.exec(stmt); } catch (_) {} }
/* Seed the baseline from positions already known to be real field fixes (gps_approx=0). Without
 * this the next collection would silently become the baseline and every surveyed position
 * captured so far would be discarded. Runs once — the WHERE makes it a no-op afterwards. */
try {
  db.exec(`UPDATE vendo_machines SET survey_lat=gps_lat, survey_lng=gps_lng,
           survey_at=COALESCE(survey_at, datetime('now','localtime')),
           survey_by=COALESCE(survey_by, 'backfill: prior field fix')
           WHERE survey_lat IS NULL AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL
             AND COALESCE(gps_approx,0)=0`);
} catch (_) {}

/* Which month's collection a payout settles. The payout DATE is when cash moved; `for_month`
 * is what it pays for — you might hand over July's share on the 2nd of August. Without this
 * "is this group settled for July?" cannot be answered, which is the whole point of the
 * monthly view. Backfilled once from the machine's collection month for rows written before
 * the column existed. */
try { db.exec('ALTER TABLE vendo_payouts ADD COLUMN for_month TEXT'); } catch (_) {}
/* Reversal trail. Money records are never deleted — a reversal is a negative contra row
 * (reverses_id → the original) plus a flag on the original so the UI can mark it without a
 * join. Keeping the reversal as an amount, not just a status, means every existing SUM()
 * nets correctly on its own. */
for (const stmt of [
  'ALTER TABLE vendo_payouts ADD COLUMN reverses_id INTEGER',
  'ALTER TABLE vendo_payouts ADD COLUMN reversal_reason TEXT',
  'ALTER TABLE vendo_payouts ADD COLUMN reversed_at TEXT',
  'ALTER TABLE vendo_payouts ADD COLUMN reversed_by TEXT',
]) { try { db.exec(stmt); } catch (_) {} }
try {
  db.exec(`UPDATE vendo_payouts SET for_month = (
    SELECT strftime('%Y-%m', COALESCE(s.end_time, s.start_time)) FROM vendo_sessions s
    WHERE s.machine_id = vendo_payouts.machine_id
    ORDER BY COALESCE(s.end_time, s.start_time) DESC LIMIT 1)
    WHERE for_month IS NULL`);
  // Nothing collected for that machine — fall back to the month the cash actually moved.
  db.exec(`UPDATE vendo_payouts SET for_month = strftime('%Y-%m', date) WHERE for_month IS NULL AND date IS NOT NULL`);
} catch (_) {}

// Shared share/revenue math so the portal, the pending queue and the sessions list all agree.
function computeVendoShare({ coins_in, coins_out, expenses, electric_fee, partner_share_pct }) {
  const net      = parseFloat((((+coins_in || 0) - (+coins_out || 0))).toFixed(2));
  const electric = parseFloat((+electric_fee || 0).toFixed(2));
  const vendo    = parseFloat((net - electric).toFixed(2));
  const exp      = parseFloat((+expenses || 0).toFixed(2));
  const partnerShare = parseFloat((vendo * (+partner_share_pct || 0) / 100).toFixed(2));
  const ownerRevenue = parseFloat((vendo - partnerShare - exp).toFixed(2));
  return { net_collection: net, electric_fee: electric, vendo, expenses: exp, reseller_share: partnerShare, total_revenue: ownerRevenue };
}
router.computeVendoShare = computeVendoShare;

// ── Groups ────────────────────────────────────────────────────────────────────

router.get('/groups', (req, res) => {
  try { res.json(db.prepare('SELECT * FROM vendo_groups ORDER BY name').all()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/groups', (req, res) => {
  try {
    const { name, notes } = req.body;
    const r = db.prepare('INSERT INTO vendo_groups (name,notes) VALUES (?,?)').run(n(name), n(notes));
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/groups/:id', (req, res) => {
  try {
    const { name, notes } = req.body;
    db.prepare('UPDATE vendo_groups SET name=?,notes=? WHERE id=?').run(n(name), n(notes), req.params.id);
    res.json({ message: 'Updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/groups/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM vendo_groups WHERE id=?').run(req.params.id);
    res.json({ message: 'Deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Machines ──────────────────────────────────────────────────────────────────

router.get('/machines', (req, res) => {
  try {
    const { group_name } = req.query;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 500);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    /* last_collected rides along so callers can tell a machine that was emptied last week from
     * one nobody has ever visited — 207 of 253 have never been collected, and on a map they
     * otherwise all look identical. */
    let q = `SELECT *, (SELECT MAX(date(COALESCE(s.end_time,s.start_time)))
               FROM vendo_sessions s WHERE s.machine_id = vendo_machines.id) AS last_collected
             FROM vendo_machines WHERE 1=1`;
    const p = [];
    if (group_name) { q += ' AND group_name=?'; p.push(group_name); }
    q += ' ORDER BY group_name, name LIMIT ? OFFSET ?'; p.push(limit, offset);
    const machines = db.prepare(q).all(...p);
    const ageClock = collectionClock();
    res.setHeader('X-Page-Limit', String(limit)); res.setHeader('X-Page-Offset', String(offset));
    const thisMonth = localMonthStr();
    for (const m of machines) {
      Object.assign(m, collectionAgeFields(m, ageClock));
      const stats = db.prepare(
        'SELECT COALESCE(SUM(coins_in),0) as total_coins_in, COALESCE(SUM(coins_out),0) as total_coins_out, COUNT(*) as session_count FROM vendo_sessions WHERE machine_id=?'
      ).get(m.id);
      const payouts = db.prepare('SELECT COALESCE(SUM(amount),0) as total FROM vendo_payouts WHERE machine_id=?').get(m.id).total;
      const monthStats = db.prepare(
        "SELECT COALESCE(SUM(coins_in),0) as month_in, COALESCE(SUM(coins_out),0) as month_out, COUNT(*) as month_sessions FROM vendo_sessions WHERE machine_id=? AND strftime('%Y-%m',start_time)=?"
      ).get(m.id, thisMonth);
      const lastLog = db.prepare('SELECT opened_by, opened_at FROM vendo_coinout_logs WHERE machine_id=? ORDER BY opened_at DESC LIMIT 1').get(m.id);
      m.stats = { ...stats, total_payouts: payouts, ...monthStats, last_coinout: lastLog };
      // Live status from the linked Network-Monitor device (same physical machine) — by MAC,
      // falling back to name for Kitifi-only machines that have no MAC.
      try {
        const liveCols = "status,last_up,latency_ms,ip,sales_total,sales_current,active_users,vendo_seen_at,checked_at,check_source";
        let nd = m.network_device_id ? db.prepare(`SELECT ${liveCols} FROM network_devices WHERE id=? AND type='vendo' LIMIT 1`).get(m.network_device_id) : null;
        if (!nd && m.mac) nd = db.prepare(`SELECT ${liveCols} FROM network_devices WHERE UPPER(REPLACE(REPLACE(REPLACE(mac,':',''),'-',''),'.',''))=? AND type='vendo' LIMIT 1`).get(registerMac(m.mac));
        if (!nd) nd = db.prepare(`SELECT ${liveCols} FROM network_devices WHERE name=? COLLATE NOCASE AND type='vendo' LIMIT 1`).get(m.name);
        if (nd) m.live = nd;
      } catch (_) {}
      // Machine electricity comes out of the month's gross before the partner %.
      const shareBase = Math.max(0, (monthStats.month_in || 0) - (m.electric_fee || 0));
      if (m.partner_share_pct > 0) {
        m.partner_share = parseFloat(((shareBase * m.partner_share_pct) / 100).toFixed(2));
        m.owner_share   = parseFloat((shareBase - m.partner_share).toFixed(2));
      }
    }
    res.json(machines);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Lightweight Kitifi live feed for the Machines tab. This is display telemetry, not the
// accounting ledger: current/total sales, connected users and heartbeat freshness come from
// Kitifi, while source state tells the UI when the poller itself is delayed or failing.
router.get('/live', (req, res) => {
  try {
    const liveById = {}, liveByMac = {}, liveByName = {};
    for (const d of db.prepare(`SELECT id,name,mac,status,latency_ms,sales_total,sales_current,
        active_users,vendo_seen_at,checked_at,check_source,
        CASE WHEN vendo_seen_at IS NULL THEN NULL ELSE
          MAX(0,CAST((julianday('now','localtime')-julianday(vendo_seen_at))*86400 AS INTEGER)) END telemetry_age_seconds
      FROM network_devices WHERE type='vendo'`).all()) {
      liveById[d.id] = d;
      if (d.mac) liveByMac[registerMac(d.mac)] = d;
      if (d.name) liveByName[d.name.trim().toLowerCase()] = d;
    }
    const items = db.prepare('SELECT id,name,mac,network_device_id FROM vendo_machines').all().map(m => {
      const d = liveById[m.network_device_id] || (m.mac && liveByMac[registerMac(m.mac)]) || liveByName[(m.name || '').trim().toLowerCase()] || null;
      return { id: m.id, status: d ? d.status : null, latency_ms: d ? d.latency_ms : null,
        sales_current: d ? d.sales_current : null, sales_total: d ? d.sales_total : null,
        active_users: d ? d.active_users : null, vendo_seen_at: d ? d.vendo_seen_at : null,
        checked_at: d ? d.checked_at : null, telemetry_source: d ? d.check_source : null,
        telemetry_age_seconds: d ? d.telemetry_age_seconds : null,
        telemetry_stale: !d || d.telemetry_age_seconds == null || d.telemetry_age_seconds > 900 };
    });
    let source = { checked_at: null, age_seconds: null, status: 'never', message: null, stale: true };
    try {
      const checked = db.prepare("SELECT value FROM settings WHERE key='monitor_kitifi_checked_at'").get();
      const status = db.prepare("SELECT value FROM settings WHERE key='monitor_kitifi_status'").get();
      const message = db.prepare("SELECT value FROM settings WHERE key='monitor_kitifi_message'").get();
      if (checked && checked.value) {
        const age = db.prepare("SELECT MAX(0,CAST((julianday('now','localtime')-julianday(?))*86400 AS INTEGER)) age").get(checked.value);
        source = { checked_at: checked.value, age_seconds: age && age.age != null ? age.age : null,
          status: status ? status.value : 'ok', message: message ? message.value : null };
        source.stale = source.status !== 'ok' || source.age_seconds == null || source.age_seconds > 30;
      }
    } catch (_) {}
    res.json({ items, source, poll_seconds: 10 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/machines/:id', (req, res) => {
  try {
    const m = db.prepare(`SELECT *, (SELECT MAX(date(COALESCE(s.end_time,s.start_time)))
      FROM vendo_sessions s WHERE s.machine_id=vendo_machines.id) AS last_collected
      FROM vendo_machines WHERE id=?`).get(req.params.id);
    if (!m) return res.status(404).json({ error: 'Not found' });
    res.json({ ...m, ...collectionAgeFields(m, collectionClock()) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/machines', async (req, res) => {
  try {
    const { name, address, gps_lat, gps_lng, group_name, coin_value, partner_name, partner_contact, partner_share_pct, electric_fee, unit_cost, voucher_enabled, status, notes,
            hotspot_enabled, router_id, hotspot_server, vlan_id, pulse_value, minutes_per_peso, data_mb_per_peso, free_intro_minutes, hotspot_profile } = req.body;
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Machine name is required' });
    // Default to the fleet standard (30%) rather than 0. A machine created at 0% is silently
    // excluded from its group's payouts, which is exactly how 21 machines ended up earning the
    // seller nothing. Pass 0 explicitly if that is really intended.
    const pct = partner_share_pct == null || partner_share_pct === '' ? 30 : +partner_share_pct;
    if (pct < 0 || pct > 100) return res.status(400).json({ error: 'Partner share % must be between 0 and 100' });
    const result = db.prepare(
      'INSERT INTO vendo_machines (name,address,gps_lat,gps_lng,group_name,coin_value,partner_name,partner_contact,partner_share_pct,electric_fee,unit_cost,voucher_enabled,status,notes,hotspot_enabled,router_id,hotspot_server,vlan_id,pulse_value,minutes_per_peso,data_mb_per_peso,free_intro_minutes,hotspot_profile,installer_id,installer_team_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(String(name).trim(), n(address), n(gps_lat), n(gps_lng), n(group_name), n(coin_value) ?? 1, n(partner_name), n(partner_contact), pct, n(electric_fee) ?? 0, n(unit_cost), voucher_enabled ? 1 : 0, n(status) || 'active', n(notes),
          hotspot_enabled ? 1 : 0, n(router_id), n(hotspot_server), n(vlan_id), n(pulse_value) ?? 1, n(minutes_per_peso) ?? 0, n(data_mb_per_peso), parseInt(free_intro_minutes, 10) || 0, n(hotspot_profile),
          n(req.body.installer_id) ? +req.body.installer_id : null, n(req.body.installer_team_id) ? +req.body.installer_team_id : null);
    const id = result.lastInsertRowid;
    // One-time installer commission for putting the machine in the field (flat, like a sub install).
    try { require('./commissions').generateVendoCommission(id, { installer_id: req.body.installer_id, installer_team_id: req.body.installer_team_id }); } catch (_) {}
    res.json({ id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/machines/:id', (req, res) => {
  try {
    const { name, address, gps_lat, gps_lng, group_name, coin_value, partner_name, partner_contact, partner_share_pct, electric_fee, unit_cost, voucher_enabled, status, notes,
            hotspot_enabled, router_id, hotspot_server, vlan_id, pulse_value, minutes_per_peso, data_mb_per_peso, free_intro_minutes, hotspot_profile } = req.body;
    const hasInstaller = Object.prototype.hasOwnProperty.call(req.body, 'installer_id') || Object.prototype.hasOwnProperty.call(req.body, 'installer_team_id');
    db.prepare(
      'UPDATE vendo_machines SET name=?,address=?,gps_lat=?,gps_lng=?,group_name=?,coin_value=?,partner_name=?,partner_contact=?,partner_share_pct=?,electric_fee=?,unit_cost=?,voucher_enabled=?,status=?,notes=?,hotspot_enabled=?,router_id=?,hotspot_server=?,vlan_id=?,pulse_value=?,minutes_per_peso=?,data_mb_per_peso=?,free_intro_minutes=?,hotspot_profile=? WHERE id=?'
    ).run(n(name), n(address), n(gps_lat), n(gps_lng), n(group_name), n(coin_value), n(partner_name), n(partner_contact), n(partner_share_pct) ?? 0, n(electric_fee) ?? 0, n(unit_cost), voucher_enabled ? 1 : 0, n(status), n(notes),
          hotspot_enabled ? 1 : 0, n(router_id), n(hotspot_server), n(vlan_id), n(pulse_value) ?? 1, n(minutes_per_peso) ?? 0, n(data_mb_per_peso), parseInt(free_intro_minutes, 10) || 0, n(hotspot_profile), req.params.id);
    // Assigning/adjusting the installer persists it and earns the one-time commission (once per
    // machine — generateVendoCommission is idempotent). Only touched when the field was submitted,
    // so ordinary edits that omit it never clear an existing assignment.
    if (hasInstaller) {
      db.prepare('UPDATE vendo_machines SET installer_id=?, installer_team_id=? WHERE id=?')
        .run(n(req.body.installer_id) ? +req.body.installer_id : null, n(req.body.installer_team_id) ? +req.body.installer_team_id : null, req.params.id);
      try { require('./commissions').generateVendoCommission(+req.params.id, { installer_id: req.body.installer_id, installer_team_id: req.body.installer_team_id }); } catch (_) {}
    }
    res.json({ message: 'Updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/machines/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM vendo_machines WHERE id=?').run(req.params.id);
    res.json({ message: 'Deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Ping a vendo machine on demand — via its linked Network-Monitor device (by MAC).
router.post('/machines/:id/ping', async (req, res) => {
  try {
    const m = db.prepare('SELECT mac,network_device_id FROM vendo_machines WHERE id=?').get(req.params.id);
    if (!m) return res.status(404).json({ error: 'Machine not found' });
    if (!m.mac && !m.network_device_id) return res.json({ ok: false, error: 'Not linked to a monitored device' });
    let nd = m.network_device_id ? db.prepare("SELECT id,ip FROM network_devices WHERE id=? AND type='vendo' LIMIT 1").get(m.network_device_id) : null;
    if (!nd && m.mac) nd = db.prepare("SELECT id,ip FROM network_devices WHERE UPPER(REPLACE(REPLACE(REPLACE(mac,':',''),'-',''),'.',''))=? AND type='vendo' LIMIT 1").get(registerMac(m.mac));
    if (!nd || !nd.ip) return res.json({ ok: false, error: 'No monitored device / IP for this machine' });
    const r = await require('./monitoring').ping(nd.ip, 2000);
    // reflect the live result on the monitored device so the passive dot updates too
    try { db.prepare("UPDATE network_devices SET status=?, latency_ms=?, last_up=CASE WHEN ? THEN datetime('now','localtime') ELSE last_up END WHERE id=?")
      .run(r.up ? 'up' : 'down', r.latency != null ? r.latency : null, r.up ? 1 : 0, nd.id); } catch (_) {}
    res.json({ ok: true, up: r.up, latency: r.latency, ip: nd.ip });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Sessions ──────────────────────────────────────────────────────────────────

router.get('/sessions', (req, res) => {
  try {
    const { machine_id, month, limit } = req.query;
    const params = [];
    // COALESCE: a session that recorded its own electric fee (or 'voucher' → 0) keeps it.
    // NULL falls back to the machine's fee, so every row logged before this existed computes
    // exactly as it did before.
    let q = `SELECT s.id, s.machine_id, s.start_time, s.coins_in, s.coins_out, s.notes,
      s.sbu, s.cashier_name, s.expenses, s.sys_expected, s.sys_variance, s.system_sales_source,
      s.kitifi_reset_status, s.kitifi_reset_at, s.kitifi_reset_error,
      s.kitifi_reset_before, s.kitifi_reset_after,
      s.partner_comp, s.voucher_note,
      m.name as machine_name, m.group_name, m.partner_share_pct, m.voucher_enabled,
      COALESCE(s.electric_fee, m.electric_fee) AS electric_fee,
      m.gps_lat, m.gps_lng
      FROM vendo_sessions s JOIN vendo_machines m ON s.machine_id=m.id WHERE 1=1`;
    if (machine_id) { q += ' AND s.machine_id=?'; params.push(parseInt(machine_id, 10)); }
    if (month) { q += " AND strftime('%Y-%m',s.start_time)=?"; params.push(month); }
    q += ' ORDER BY s.start_time DESC';
    if (limit) { q += ' LIMIT ?'; params.push(parseInt(limit, 10)); }
    const rows = db.prepare(q).all(...params).map(r => {
      // vendo   = log sales (coins in − change) − electric
      // partner = vendo × partner%
      // net rev = vendo − partner − expenses
      const netCollection = parseFloat(((r.coins_in || 0) - (r.coins_out || 0)).toFixed(2));
      const electric      = parseFloat((r.electric_fee || 0).toFixed(2));
      const vendo         = parseFloat((netCollection - electric).toFixed(2));
      const resellerShare = parseFloat((vendo * (r.partner_share_pct || 0) / 100).toFixed(2));
      const expenses      = parseFloat((r.expenses || 0).toFixed(2));
      return {
        ...r,
        control_no: `${r.id} - ${(r.start_time || '').slice(0,19)}`,
        net_collection: netCollection,
        electric_fee: electric,
        vendo,
        reseller_share: resellerShare,
        expenses,
        total_revenue: parseFloat((vendo - resellerShare - expenses).toFixed(2)),
        gps_loc: (r.gps_lat && r.gps_lng) ? `${r.gps_lat}, ${r.gps_lng}` : '',
      };
    });
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/log', async (req, res) => {
  try {
    const { machine_id, coins_in, coins_out, sbu, cashier_name, expenses, notes, partner_contact, sms } = req.body;
    if (!machine_id) return res.status(400).json({ error: 'machine_id required' });
    const machine = db.prepare('SELECT * FROM vendo_machines WHERE id=?').get(machine_id);
    if (!machine) return res.status(404).json({ error: 'Machine not found' });
    // Keep the seller's contact fresh — captured/updated right at collection.
    if (partner_contact !== undefined) db.prepare('UPDATE vendo_machines SET partner_contact=? WHERE id=?').run(n(partner_contact), machine_id);
    const now = localDateTimeStr();
    // System-vs-actual reconciliation: expected = Kitifi counter delta since the PREVIOUS
    // logged collection; variance = actual coins_in − expected (negative = shrinkage).
    // First log per machine just sets the baseline (expected/variance null).
    let sysReading = machine.kitifi_counter != null ? machine.kitifi_counter : null;
    let sysExpected = null, sysVariance = null;
    if (sysReading != null) {
      const prev = db.prepare('SELECT sys_reading FROM vendo_sessions WHERE machine_id=? AND sys_reading IS NOT NULL ORDER BY id DESC LIMIT 1').get(machine_id);
      if (prev && prev.sys_reading != null) {
        sysExpected = Math.max(+(sysReading - prev.sys_reading).toFixed(2), 0);
        sysVariance = +(((+coins_in || 0)) - sysExpected).toFixed(2);
      }
    }
    const result = db.prepare(
      'INSERT INTO vendo_sessions (machine_id,coins_in,coins_out,sbu,cashier_name,expenses,start_time,end_time,notes,sys_reading,sys_expected,sys_variance) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(n(machine_id), n(coins_in) ?? 0, n(coins_out) ?? 0, n(sbu), n(cashier_name), n(expenses) ?? 0, now, now, n(notes) || 'Manual log', sysReading, sysExpected, sysVariance);
    postVendoSessionJournal({ id: result.lastInsertRowid, machine_id, machine_name: machine.name, coins_in: n(coins_in) ?? 0, coins_out: n(coins_out) ?? 0, start_time: now });
    // Optional SMS receipt to the vendo seller with their share.
    let smsResult = null;
    const contact = (partner_contact !== undefined ? n(partner_contact) : null) || machine.partner_contact;
    if (sms && contact) {
      const net = (+coins_in || 0) - (+coins_out || 0);
      const gross = Math.max(0, net - (+machine.electric_fee || 0));   // gross after electric, per the share model
      const pct = +machine.partner_share_pct || 0;
      const share = Math.round(gross * pct) / 100;
      const company = _company();
      const peso = v => '₱' + Number(v || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const msg = `Hi ${machine.partner_name || machine.name || 'partner'}, vendo collection today: gross ${peso(gross)}. Your ${pct}% share: ${peso(share)}. Salamat po! — ${company}`;
      try { smsResult = await require('../lib/sms').sendSMS({ number: contact, message: msg, type: 'vendo_receipt', category: 'vendo_receipt' }); } catch (_) {}
    }
    res.json({ id: result.lastInsertRowid, sms: smsResult, sys_expected: sysExpected, sys_variance: sysVariance });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/sessions/:id', (req, res) => {
  try {
    removeVendoJournal('vendo-session:' + req.params.id);
    db.prepare('DELETE FROM vendo_sessions WHERE id=?').run(req.params.id);
    res.json({ message: 'Deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Pending sales approval (admin) ─────────────────────────────────────────────
// Employee portal submits sales here; nothing hits the ledger until an admin approves.
const normalizedKitifiMac = value => String(value || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
function machineKitifiTelemetry(machine) {
  if (!machine) return { mac: null, current: null, total: null, device_id: null };
  let device = null;
  if (machine.network_device_id) {
    device = db.prepare("SELECT id,mac,sales_current,sales_total FROM network_devices WHERE id=? AND type='vendo'").get(machine.network_device_id);
  }
  const wanted = normalizedKitifiMac(machine.mac || (device && device.mac));
  if (!device && wanted) {
    device = db.prepare(`SELECT id,mac,sales_current,sales_total FROM network_devices
      WHERE type='vendo' AND UPPER(REPLACE(REPLACE(REPLACE(mac,':',''),'-',''),'.',''))=? LIMIT 1`).get(wanted);
  }
  const finite = v => v != null && Number.isFinite(+v) ? +v : null;
  return {
    mac: (device && device.mac) || machine.mac || null,
    current: finite(device && device.sales_current),
    total: finite(device && device.sales_total) != null ? finite(device.sales_total) : finite(machine.kitifi_counter),
    device_id: device ? device.id : null,
  };
}
router.get('/pending', (req, res) => {
  try {
    const status = req.query.status || 'pending';
    /* `p.*` already carries p.electric_fee. Selecting m.electric_fee alongside it would give
       two columns of the same name, and the LAST one wins in the result object — so the
       machine's standing fee would silently overwrite what the collector actually recorded,
       and the reviewer would approve a number the field never entered. The COALESCE is placed
       last, deliberately, so the per-collection value is the one that survives. */
    const rows = db.prepare(`
      SELECT p.*, m.name AS machine_name, m.group_name, m.address, m.partner_name,
             m.partner_share_pct, m.mac AS machine_mac, m.network_device_id, m.kitifi_counter,
             s.sys_expected AS approved_system_sales, s.sys_variance AS approved_variance,
             s.system_sales_source, s.kitifi_reset_status, s.kitifi_reset_at,
             s.kitifi_reset_error, s.kitifi_reset_before, s.kitifi_reset_after,
             (p.photo_data IS NOT NULL AND p.photo_data != '') AS has_photo,
             COALESCE(p.electric_fee, m.electric_fee) AS electric_fee
      FROM vendo_sales_pending p LEFT JOIN vendo_machines m ON p.machine_id=m.id
      LEFT JOIN vendo_sessions s ON s.id=p.session_id
      WHERE p.status=? ORDER BY p.submitted_at DESC`).all(status);
    res.json(rows.map(r => {
      const telemetry = machineKitifiTelemetry({ ...r, mac: r.machine_mac });
      const actual = f2((+r.coins_in || 0) - (+r.coins_out || 0));
      const systemSales = r.approved_system_sales != null ? f2(r.approved_system_sales)
        : telemetry.current != null ? f2(telemetry.current) : null;
      const variance = r.approved_variance != null ? f2(r.approved_variance)
        : systemSales != null ? f2(actual - systemSales) : null;
      return { ...r, photo_data: undefined, actual_collected: actual, system_sales: systemSales,
        variance, system_sales_source: r.system_sales_source || (telemetry.current != null ? 'kitifi_current_sync' : null),
        share: computeVendoShare(r) };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/pending/count', (req, res) => {
  try { res.json({ count: db.prepare("SELECT COUNT(*) AS c FROM vendo_sales_pending WHERE status='pending'").get().c }); }
  catch (e) { res.json({ count: 0 }); }
});
router.get('/pending/:id/photo', (req, res) => {
  try {
    const row = db.prepare('SELECT photo_data FROM vendo_sales_pending WHERE id=?').get(req.params.id);
    if (!row || !row.photo_data) return res.status(404).send('No photo');
    const m = /^data:(.+?);base64,(.+)$/.exec(row.photo_data);
    if (!m) return res.status(404).send('Bad photo');
    res.set('Content-Type', m[1]); res.send(Buffer.from(m[2], 'base64'));
  } catch (e) { res.status(500).send(e.message); }
});
// Approve one pending row → post the real session + ledger. Kitifi reset is deliberately outside
// this transaction: an external-panel failure must never roll back or hide cash already approved.
const approvePendingSale = db.transaction((id, who) => {
  const p = db.prepare("SELECT * FROM vendo_sales_pending WHERE id=? AND status='pending'").get(id);
  if (!p) { const e = new Error('Pending sale not found (already reviewed?)'); e.code = 404; throw e; }
  const machine = db.prepare('SELECT id,name,mac,network_device_id,kitifi_counter FROM vendo_machines WHERE id=?').get(p.machine_id);
  if (!machine) { const e = new Error('Machine not found'); e.code = 404; throw e; }
  const when = p.submitted_at || localDateTimeStr();
  const noteTxt = (p.notes ? p.notes + ' ' : '') + '(field submit, approved by ' + who + ')';
  /* Field extras: the collector's GPS fix improves a centroid guess ONCE, then becomes a check.
   * Overwriting the machine position on every approval (what this used to do) meant the stored
   * location and the collector's location were always the same number, so the distance between
   * them was always 0m and proved nothing. Now the first real fix locks survey_*, and every
   * later fix is measured against that fixed baseline — which is what makes it evidence. */
  let gpsDistance = null;
  if (p.gps_lat != null && p.gps_lng != null) {
    const loc = db.prepare('SELECT gps_lat, gps_lng, gps_approx, survey_lat, survey_lng FROM vendo_machines WHERE id=?').get(p.machine_id);
    if (loc && loc.survey_lat == null) {
      // No baseline yet — this fix establishes it, and also becomes the display position.
      db.prepare(`UPDATE vendo_machines SET survey_lat=?, survey_lng=?, survey_at=?, survey_by=?,
                  gps_lat=?, gps_lng=?, gps_approx=0 WHERE id=?`)
        .run(p.gps_lat, p.gps_lng, when, who, p.gps_lat, p.gps_lng, p.machine_id);
    } else if (loc) {
      gpsDistance = metresBetween(loc.survey_lat, loc.survey_lng, p.gps_lat, p.gps_lng);
      // The display position may still be upgraded from an approximate guess, but the surveyed
      // baseline is never rewritten — otherwise the check silently resets itself.
      if (loc.gps_approx) {
        db.prepare('UPDATE vendo_machines SET gps_lat=?, gps_lng=?, gps_approx=0 WHERE id=?').run(p.gps_lat, p.gps_lng, p.machine_id);
      }
    }
    if (gpsDistance != null) {
      try { db.prepare('UPDATE vendo_sales_pending SET gps_distance_m=? WHERE id=?').run(gpsDistance, id); } catch (_) {}
    }
  }
  if (p.partner_contact) db.prepare('UPDATE vendo_machines SET partner_contact=? WHERE id=?').run(p.partner_contact, p.machine_id);
  // Approval reconciliation uses Kitifi Current Sales (the exact amount its Reset Sales action
  // clears), not a cumulative-counter delta.  The delta remains a compatibility fallback only
  // when this installation has not yet completed a current-sales sync.
  const telemetry = machineKitifiTelemetry(machine);
  let sysReading = telemetry.total;
  let sysExpected = telemetry.current;
  let systemSalesSource = sysExpected != null ? 'kitifi_current_sync' : null;
  const actualCollected = f2((+p.coins_in || 0) - (+p.coins_out || 0));
  if (sysExpected == null && sysReading != null) {
    const prev = db.prepare('SELECT sys_reading FROM vendo_sessions WHERE machine_id=? AND sys_reading IS NOT NULL ORDER BY id DESC LIMIT 1').get(p.machine_id);
    if (prev && prev.sys_reading != null) {
      sysExpected = Math.max(+(sysReading - prev.sys_reading).toFixed(2), 0);
      systemSalesSource = 'counter_delta_fallback';
    }
  }
  const sysVariance = sysExpected != null ? f2(actualCollected - sysExpected) : null;
  /* Carry the collector's partner-compensation entry onto the session. Reports recompute the
     share from the session row; if these were left null the field entry would be discarded
     here and every report would silently fall back to the machine's current electric_fee. */
  const noteFull = p.partner_comp === 'voucher'
    ? noteTxt + ' [partner paid in free vouchers — no electric fee' + (p.voucher_note ? ': ' + p.voucher_note : '') + ']'
    : noteTxt;
  // Post the real session — this is what writes to the ledger.
  const result = db.prepare(
    'INSERT INTO vendo_sessions (machine_id,coins_in,coins_out,sbu,cashier_name,expenses,start_time,end_time,notes,sys_reading,sys_expected,sys_variance,electric_fee,partner_comp,voucher_note,gps_distance_m,system_sales_source,kitifi_reset_status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(p.machine_id, p.coins_in || 0, p.coins_out || 0, null, p.employee_name || null, p.expenses || 0, when, when, noteFull, sysReading, sysExpected, sysVariance,
        p.electric_fee, p.partner_comp || null, p.voucher_note || null, gpsDistance, systemSalesSource,
        telemetry.mac ? 'pending' : 'not_linked');
  postVendoSessionJournal({ id: result.lastInsertRowid, machine_id: p.machine_id, machine_name: machine.name, coins_in: p.coins_in || 0, coins_out: p.coins_out || 0, start_time: when });
  db.prepare("UPDATE vendo_sales_pending SET status='approved', reviewed_by=?, reviewed_at=?, session_id=? WHERE id=?")
    .run(who, localDateTimeStr(), result.lastInsertRowid, p.id);
  return { session_id: result.lastInsertRowid, machine_id: p.machine_id, mac: telemetry.mac,
    actual_collected: actualCollected, system_sales: sysExpected, variance: sysVariance,
    system_sales_source: systemSalesSource };
});

async function resetApprovedKitifiSale(approval) {
  let reset;
  try { reset = await require('./monitoring').resetKitifiSalesByMac(approval.mac); }
  catch (e) { reset = { ok: false, status: 'failed', error: e.message }; }
  const finite = v => v != null && Number.isFinite(+v) ? f2(v) : null;
  const systemSales = finite(reset.before) != null ? finite(reset.before) : finite(approval.system_sales);
  const total = finite(reset.total);
  const variance = systemSales != null ? f2(approval.actual_collected - systemSales) : null;
  const source = finite(reset.before) != null ? 'kitifi_current_live' : approval.system_sales_source;
  const status = String(reset.status || (reset.ok ? 'reset' : 'failed')).slice(0, 30);
  const error = reset.ok ? null : String(reset.error || 'Kitifi reset failed.').slice(0, 500);
  db.prepare(`UPDATE vendo_sessions SET sys_reading=COALESCE(?,sys_reading), sys_expected=?, sys_variance=?,
      system_sales_source=?, kitifi_reset_status=?, kitifi_reset_at=?, kitifi_reset_error=?,
      kitifi_reset_before=?, kitifi_reset_after=? WHERE id=?`)
    .run(total, systemSales, variance, source, status, localDateTimeStr(), error,
      finite(reset.before), finite(reset.after), approval.session_id);
  return { ...reset, status, error, before: finite(reset.before), after: finite(reset.after),
    system_sales: systemSales, variance };
}

router.post('/pending/:id/approve', async (req, res) => {
  try {
    const who = (req.user && req.user.username) || req.body.reviewer || 'Admin';
    const approval = approvePendingSale(req.params.id, who);
    const kitifi_reset = await resetApprovedKitifiSale(approval);
    res.json({ ok: true, session_id: approval.session_id,
      reconciliation: { actual_collected: approval.actual_collected, system_sales: kitifi_reset.system_sales,
        variance: kitifi_reset.variance, source: kitifi_reset.before != null ? 'kitifi_current_live' : approval.system_sales_source },
      kitifi_reset });
  } catch (e) { res.status(e.code || 500).json({ error: e.message }); }
});
// Batch approve — approve many at once; skips any that error and reports counts.
router.post('/pending/approve-batch', async (req, res) => {
  try {
    const who = (req.user && req.user.username) || req.body.reviewer || 'Admin';
    let ids = (req.body && req.body.ids) || [];
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'No sales selected' });
    let approved = 0; const failed = [], results = [];
    for (const id of ids) {
      try {
        const approval = approvePendingSale(id, who);
        const kitifi_reset = await resetApprovedKitifiSale(approval);
        results.push({ id, session_id: approval.session_id, actual_collected: approval.actual_collected,
          system_sales: kitifi_reset.system_sales, variance: kitifi_reset.variance, kitifi_reset });
        approved++;
      }
      catch (e) { failed.push({ id, error: e.message }); }
    }
    res.json({ ok: true, approved, reset_failed: results.filter(x => !x.kitifi_reset.ok).length, results, failed });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/pending/:id/reject', (req, res) => {
  try {
    const who = (req.user && req.user.username) || req.body.reviewer || 'Admin';
    const p = db.prepare("SELECT id FROM vendo_sales_pending WHERE id=? AND status='pending'").get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Pending sale not found (already reviewed?)' });
    db.prepare("UPDATE vendo_sales_pending SET status='rejected', reviewed_by=?, reviewed_at=?, reject_reason=? WHERE id=?")
      .run(who, localDateTimeStr(), n(req.body.reason), req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Coins-Out Logs ────────────────────────────────────────────────────────────

router.get('/coinout-logs', (req, res) => {
  try {
    const { machine_id, month, limit } = req.query;
    const params = [];
    let q = "SELECT l.id, l.machine_id, l.opened_by, l.opened_at, l.coins_collected, l.notes, (l.photo_data IS NOT NULL AND l.photo_data != '') as has_photo, m.name as machine_name, m.group_name, m.address FROM vendo_coinout_logs l JOIN vendo_machines m ON l.machine_id=m.id WHERE 1=1";
    if (machine_id) { q += ' AND l.machine_id=?'; params.push(parseInt(machine_id, 10)); }
    if (month) { q += " AND strftime('%Y-%m',l.opened_at)=?"; params.push(month); }
    q += ' ORDER BY l.opened_at DESC';
    if (limit) { q += ' LIMIT ?'; params.push(parseInt(limit, 10)); }
    res.json(db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/coinout-logs/:id', (req, res) => {
  try {
    const row = db.prepare(
      'SELECT l.*, m.name as machine_name FROM vendo_coinout_logs l JOIN vendo_machines m ON l.machine_id=m.id WHERE l.id=?'
    ).get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/coinout-logs', async (req, res) => {
  try {
    const { machine_id, opened_by, opened_at, coins_collected, photo_data, notes, partner_contact, sms } = req.body;
    if (!machine_id || !opened_by) return res.status(400).json({ error: 'machine_id and opened_by required' });
    const m = db.prepare('SELECT * FROM vendo_machines WHERE id=?').get(machine_id) || {};
    // Keep the seller's contact fresh — updated right at coin-out in the field.
    if (partner_contact !== undefined) db.prepare('UPDATE vendo_machines SET partner_contact=? WHERE id=?').run(n(partner_contact), machine_id);
    const r = db.prepare(
      'INSERT INTO vendo_coinout_logs (machine_id,opened_by,opened_at,coins_collected,photo_data,notes) VALUES (?,?,?,?,?,?)'
    ).run(
      n(machine_id), n(opened_by),
      n(opened_at) || localDateTimeStr(),
      n(coins_collected) ?? 0, n(photo_data), n(notes)
    );
    // Optional SMS receipt to the vendo seller with their share.
    let smsResult = null;
    const contact = (partner_contact !== undefined ? n(partner_contact) : null) || m.partner_contact;
    if (sms && contact) {
      const coins = +coins_collected || 0;
      const pct = +m.partner_share_pct || 0;
      const share = Math.round(coins * pct) / 100;
      const company = _company();
      const peso = v => '₱' + Number(v || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const msg = `Hi ${m.partner_name || m.name || 'partner'}, coins collected from your vendo today: ${peso(coins)}. Your ${pct}% share: ${peso(share)}. Salamat po! — ${company}`;
      try { smsResult = await require('../lib/sms').sendSMS({ number: contact, message: msg, type: 'vendo_receipt', category: 'vendo_receipt' }); } catch (_) {}
    }
    res.json({ id: r.lastInsertRowid, sms: smsResult });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/coinout-logs/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM vendo_coinout_logs WHERE id=?').run(req.params.id);
    res.json({ message: 'Deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Payouts ───────────────────────────────────────────────────────────────────

router.get('/payouts', (req, res) => {
  try {
    const { machine_id, month } = req.query;
    const params = [];
    let q = 'SELECT p.*, m.name as machine_name FROM vendo_payouts p JOIN vendo_machines m ON p.machine_id=m.id WHERE 1=1';
    if (machine_id) { q += ' AND p.machine_id=?'; params.push(machine_id); }
    if (month) { q += " AND strftime('%Y-%m',p.date)=?"; params.push(month); }
    // for_month = the collection month this settles, which is what the monthly screen asks by.
    if (req.query.for_month) { q += ' AND p.for_month=?'; params.push(req.query.for_month); }
    q += ' ORDER BY p.date DESC';
    res.json(db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/payouts', async (req, res) => {
  try {
    const { machine_id, amount, collected_by, date, notes, sms } = req.body;
    if (!(+amount > 0)) return res.status(400).json({ error: 'Amount must be positive' });
    /* The payout MUST belong to a machine. GET /payouts inner-joins vendo_machines and the
     * ledger credits `paid` per machine_id, so a payout without one was journalized (money
     * off the books) yet invisible in the list and credited to nobody. Validate up front —
     * and say which id is wrong instead of leaking "FOREIGN KEY constraint failed". */
    if (!machine_id) return res.status(400).json({ error: 'Select the seller / machine this payout is for.' });
    const machine = db.prepare('SELECT id FROM vendo_machines WHERE id=?').get(machine_id);
    if (!machine) return res.status(404).json({ error: `Machine #${machine_id} not found.` });
    const payDate = n(date) || localDateStr();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(payDate)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    // Which month's collection this settles. Defaults to the payout date's month so callers
    // that never heard of for_month still record something sensible.
    const forMonth = /^\d{4}-\d{2}$/.test(req.body.for_month || '') ? req.body.for_month : payDate.slice(0, 7);
    const result = db.prepare(
      'INSERT INTO vendo_payouts (machine_id,amount,collected_by,date,notes,for_month) VALUES (?,?,?,?,?,?)'
    ).run(n(machine_id), +amount, n(collected_by), payDate, n(notes), forMonth);
    postVendoPayoutJournal({ id: result.lastInsertRowid, amount: +amount, collected_by, date: payDate });
    // Optional SMS confirmation to the seller: their share has been paid out.
    let smsResult = null;
    if (sms) {
      const m = db.prepare('SELECT name, partner_name, partner_contact FROM vendo_machines WHERE id=?').get(machine_id);
      if (m && m.partner_contact) {
        const peso = v => '₱' + Number(v || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const msg = `Hi ${m.partner_name || m.name || 'partner'}, your vendo share payout of ${peso(+amount)} has been released (${payDate}). Salamat po! — ${_company()}`;
        try { smsResult = await require('../lib/sms').sendSMS({ number: m.partner_contact, message: msg, type: 'vendo_payout', category: 'vendo_receipt' }); } catch (_) {}
      }
    }
    res.json({ id: result.lastInsertRowid, sms: smsResult });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Payout ledger — what each seller has EARNED vs what's been PAID OUT → balance owed.
 *
 * Earnings are computed PER SESSION with computeVendoShare — the same function the session
 * list, the pending review and reseller-payouts use. It previously did its own arithmetic:
 *
 *   earned = (SUM(coins_in) − electric_fee) × pct        ← per MONTH, ignoring coins_out
 *
 * which was wrong three ways. It ignored coins_out, so any change paid out of the machine
 * inflated the seller's share. It applied the electric fee once per MONTH while every other
 * view applies it per collection, so two collections in one month produced two different
 * answers for the same partner. And it read the machine's standing electric_fee, so a
 * collection where the partner took free vouchers instead would still be paid as though the
 * fee applied. One share model, one function — this is the money that leaves the business.
 */
function computePayoutLedger() {
  {
    const machines = db.prepare('SELECT id,name,group_name,partner_name,partner_contact,partner_share_pct,electric_fee FROM vendo_machines').all();
    // COALESCE: the session's own fee wins (0 on a voucher run); NULL falls back to the machine's.
    const sessions = db.prepare(`SELECT s.machine_id, s.coins_in, s.coins_out, COALESCE(s.expenses,0) AS expenses,
        COALESCE(s.electric_fee, m.electric_fee) AS electric_fee, m.partner_share_pct
      FROM vendo_sessions s JOIN vendo_machines m ON m.id = s.machine_id`).all();
    const paidBy = new Map(db.prepare('SELECT machine_id, COALESCE(SUM(amount),0) p FROM vendo_payouts GROUP BY machine_id').all().map(r => [r.machine_id, r.p]));
    const earnedBy = {};
    for (const s of sessions) {
      const share = computeVendoShare(s);
      earnedBy[s.machine_id] = (earnedBy[s.machine_id] || 0) + share.reseller_share;
    }
    const rows = machines.map(m => {
      const earned = earnedBy[m.id] || 0;
      const paid = paidBy.get(m.id) || 0;
      return { id: m.id, name: m.name, group_name: m.group_name, partner_name: m.partner_name,
        partner_contact: m.partner_contact, pct: m.partner_share_pct || 0,
        earned: +earned.toFixed(2), paid: +paid.toFixed(2), owed: +(earned - paid).toFixed(2) };
    }).filter(r => r.earned > 0 || r.paid > 0);
    rows.sort((a, b) => b.owed - a.owed);
    const by_group = {};
    for (const r of rows) { const g = r.group_name || '(none)'; const x = (by_group[g] = by_group[g] || { machines: 0, earned: 0, paid: 0, owed: 0 }); x.machines++; x.earned += r.earned; x.paid += r.paid; x.owed += r.owed; }
    // Who to actually hand money to. by_group buckets by MACHINE GROUP (an internal grouping),
    // which is not the person being paid — the partner is per machine.
    const by_partner = {};
    for (const r of rows) {
      const p = r.partner_name || '(no partner named)';
      const x = (by_partner[p] = by_partner[p] || { partner: p, machines: 0, earned: 0, paid: 0, owed: 0, contact: r.partner_contact || null });
      x.machines++; x.earned += r.earned; x.paid += r.paid; x.owed += r.owed;
    }
    for (const k in by_partner) { const x = by_partner[k]; x.earned = +x.earned.toFixed(2); x.paid = +x.paid.toFixed(2); x.owed = +x.owed.toFixed(2); }
    const totals = rows.reduce((a, r) => ({ earned: a.earned + r.earned, paid: a.paid + r.paid, owed: a.owed + r.owed }), { earned: 0, paid: 0, owed: 0 });
    totals.earned = +totals.earned.toFixed(2); totals.paid = +totals.paid.toFixed(2); totals.owed = +totals.owed.toFixed(2);
    return { rows, by_group, by_partner: Object.values(by_partner).sort((a, b) => b.owed - a.owed), totals };
  }
}
router.get('/payout-ledger', (req, res) => {
  try { res.json(computePayoutLedger()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

/* Batch payout — pay several sellers their full outstanding balance in one go.
 *
 * The client sends machine_ids ONLY, never amounts: `owed` is recomputed here from the
 * ledger at the moment of paying. A screen left open while someone else records a payout
 * would otherwise post a stale amount and overpay — this is money leaving the business,
 * so the server decides how much, not the browser.
 *
 * All-or-nothing: every row is validated first, then the payouts and their journal entries
 * are written in ONE transaction. A half-finished batch would leave some sellers paid and
 * the ledger disagreeing with the journal.
 */
router.post('/payouts/batch', async (req, res) => {
  try {
    const b = req.body || {};
    const ids = [...new Set((Array.isArray(b.machine_ids) ? b.machine_ids : []).map(Number).filter(Boolean))];
    if (!ids.length) return res.status(400).json({ error: 'Select at least one seller to pay.' });
    const payDate = n(b.date) || localDateStr();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(payDate)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    // for_month scopes the balance to ONE month's collection — the monthly view pays that way,
    // so a seller already settled for July is not paid again out of an all-time balance that
    // still counts June. Without it the ledger stays all-time, as it was before.
    const forMonth = /^\d{4}-\d{2}$/.test(b.for_month || '') ? b.for_month : null;
    if (b.for_month && !forMonth) return res.status(400).json({ error: 'for_month must be YYYY-MM' });

    const byId = forMonth
      ? new Map(monthlyView(forMonth).groups.flatMap(g => g.rows).map(r => [r.machine_id, {
          id: r.machine_id, name: r.name, partner_name: r.seller, partner_contact: r.contact,
          earned: r.due, paid: r.paid, owed: r.balance }]))
      : new Map(computePayoutLedger().rows.map(r => [r.id, r]));
    const rows = [], errors = [];
    for (const id of ids) {
      const r = byId.get(id);
      if (!r) { errors.push({ id, error: 'Seller not found, or has no vendo activity yet' }); continue; }
      if (!(r.owed > 0.005)) { errors.push({ id, name: r.name, error: `Nothing owed (balance ${r.owed.toFixed(2)})` }); continue; }
      rows.push(r);
    }
    if (errors.length) return res.status(400).json({ error: 'Nothing was paid — fix these first', errors });

    const total = +rows.reduce((a, r) => a + r.owed, 0).toFixed(2);
    const preview = rows.map(r => ({ machine_id: r.id, name: r.name, partner_name: r.partner_name, amount: +r.owed.toFixed(2) }));
    if (req.query.dry_run === '1' || b.dry_run) return res.json({ dry_run: true, rows: preview, count: rows.length, total });

    const ins = db.prepare('INSERT INTO vendo_payouts (machine_id,amount,collected_by,date,notes,for_month) VALUES (?,?,?,?,?,?)');
    const paid = [];
    db.transaction(() => {
      for (const r of rows) {
        const amt = +r.owed.toFixed(2);
        const id = ins.run(r.id, amt, n(b.collected_by), payDate, n(b.notes), forMonth || payDate.slice(0, 7)).lastInsertRowid;
        postVendoPayoutJournal({ id, amount: amt, collected_by: b.collected_by, date: payDate });
        paid.push({ payout_id: id, machine_id: r.id, name: r.name, amount: amt, contact: r.partner_contact, partner_name: r.partner_name });
      }
    })();

    // Texts go out AFTER the money is safely recorded — an SMS failure must never roll back
    // a payout, and a payout must never be reported as sent before it is written.
    let texted = 0;
    if (b.sms) {
      for (const p of paid) {
        if (!p.contact) continue;
        const msg = `Hi ${p.partner_name || p.name || 'partner'}, your vendo share payout of ${_peso(p.amount)} has been released (${payDate}). Salamat po! — ${_company()}`;
        try { await require('../lib/sms').sendSMS({ number: p.contact, message: msg, type: 'vendo_payout', category: 'vendo_receipt' }); texted++; } catch (_) {}
      }
    }
    res.json({ message: `Paid ${paid.length} seller(s) — ${_peso(total)}`, count: paid.length, total, texted, rows: preview });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Reverse a payout — money records are never deleted.
 *
 * Deleting the row erased the fact that cash ever left, which is exactly what an audit (and
 * a seller disputing what they were paid) needs to see. A reversal instead writes a NEGATIVE
 * contra row pointing at the original, and posts the mirrored journal entry.
 *
 * Storing the reversal as a negative amount rather than a status flag is deliberate: every
 * `SUM(amount)` across this file, the payout ledger, the monthly view, the reports and
 * partners.js nets to the correct figure with no change at all. A flag would have needed all
 * thirteen of those call sites updated, and the one that got missed would quietly overstate
 * what a seller had been paid.
 *
 * Still mounted on DELETE so any existing caller does the safe thing rather than erroring.
 */
router.delete('/payouts/:id', (req, res) => {
  try {
    const p = db.prepare('SELECT * FROM vendo_payouts WHERE id=?').get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Payout not found.' });
    if (p.reverses_id) return res.status(400).json({ error: 'This row is itself a reversal — it cannot be reversed again.' });
    if (p.reversed_at) return res.status(409).json({ error: `Already reversed on ${p.reversed_at}${p.reversed_by ? ' by ' + p.reversed_by : ''}.` });

    const reason = String((req.body && req.body.reason) || req.query.reason || '').trim();
    if (reason.length < 3) {
      return res.status(400).json({ error: 'A reason is required to reverse a payout (it is written to the permanent record).' });
    }
    const who = (req.user && req.user.username) || 'admin';
    const today = localDateStr();
    let contraId = null;

    db.transaction(() => {
      contraId = db.prepare(`INSERT INTO vendo_payouts
        (machine_id, amount, date, collected_by, notes, for_month, reverses_id, reversal_reason)
        VALUES (?,?,?,?,?,?,?,?)`)
        .run(p.machine_id, -Math.abs(p.amount), today, who,
             'Reversal of payout #' + p.id + ' — ' + reason, p.for_month, p.id, reason).lastInsertRowid;
      postVendoReversalJournal({ id: contraId, amount: p.amount, date: today, collected_by: who }, p.id);
      db.prepare('UPDATE vendo_payouts SET reversed_at=?, reversed_by=? WHERE id=?').run(today, who, p.id);
    })();

    res.json({
      message: `Payout of ${_peso(p.amount)} reversed — the original record is kept and the seller's balance goes back up.`,
      reversed_id: p.id, contra_id: contraId, amount: f2(p.amount), reason,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Backfill journal entries for existing vendo sessions & payouts
router.post('/backfill-journal', (req, res) => {
  try {
    let posted = 0;
    db.transaction(() => {
      const sessions = db.prepare(`
        SELECT s.id, s.machine_id, s.coins_in, s.coins_out, s.start_time, m.name as machine_name
        FROM vendo_sessions s JOIN vendo_machines m ON s.machine_id=m.id
        WHERE s.coins_in > 0 AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.reference='vendo-session:'||s.id)`).all();
      for (const s of sessions) { postVendoSessionJournal(s); posted++; }
      const payouts = db.prepare(`
        SELECT vp.id, vp.amount, vp.collected_by, vp.date FROM vendo_payouts vp
        WHERE vp.amount > 0 AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.reference='vendo-payout:'||vp.id)`).all();
      for (const p of payouts) { postVendoPayoutJournal(p); posted++; }
    })();
    res.json({ ok: true, posted });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Summary stats ─────────────────────────────────────────────────────────────

router.get('/stats', (req, res) => {
  try {
    const m = req.query.month || localMonthStr();
    const overall = db.prepare(
      "SELECT COALESCE(SUM(coins_in),0) as total_in, COALESCE(SUM(coins_out),0) as total_out, COUNT(*) as sessions FROM vendo_sessions WHERE strftime('%Y-%m',start_time)=?"
    ).get(m);

    const today = localDateStr();
    // Live status from the Network Monitor. Most machines link by MAC, but Kitifi-only
    // machines have no MAC — fall back to matching the monitored device by name (1:1).
    const liveByMac = {}, liveByName = {};
    try { for (const d of db.prepare("SELECT name,mac,status,last_up,latency_ms FROM network_devices WHERE type='vendo'").all()) { if (d.mac) liveByMac[d.mac] = d; if (d.name) liveByName[d.name.trim().toLowerCase()] = d; } } catch (_) {}
    // ROI: all-time gross per machine vs hardware cost (per-machine override, else fleet default)
    const allIn = new Map(db.prepare('SELECT machine_id, COALESCE(SUM(coins_in),0) t FROM vendo_sessions GROUP BY machine_id').all().map(r => [r.machine_id, r.t]));
    const fleetCost = parseFloat((db.prepare("SELECT value FROM settings WHERE key='vendo_unit_cost'").get() || {}).value) || 0;
    const ageClock = collectionClock();
    const byMachine = db.prepare(
      "SELECT m.id, m.name, m.address, m.gps_lat, m.gps_lng, m.gps_approx, m.group_name, m.partner_name, m.partner_share_pct, m.electric_fee, m.unit_cost, m.voucher_enabled, m.status, m.coin_value, m.mac, m.created_at, COALESCE(SUM(s.coins_in),0) as total_in, COALESCE(SUM(s.coins_out),0) as total_out, COUNT(s.id) as sessions, (SELECT MAX(date(COALESCE(all_s.end_time,all_s.start_time))) FROM vendo_sessions all_s WHERE all_s.machine_id=m.id) as last_collected, SUM(CASE WHEN date(s.start_time)=? THEN 1 ELSE 0 END) as logged_today FROM vendo_machines m LEFT JOIN vendo_sessions s ON m.id=s.machine_id AND strftime('%Y-%m',s.start_time)=? GROUP BY m.id ORDER BY m.name ASC"
    ).all(today, m).map(row => {
      // Machine electricity is a fixed monthly fee, deducted from the machine's
      // gross before the partner %. Only counts for machines that ran this month.
      const electric = (row.sessions || 0) > 0 ? (row.electric_fee || 0) : 0;
      const shareBase = Math.max(0, (row.total_in || 0) - electric);
      const partnerShare = row.partner_share_pct > 0 ? parseFloat(((shareBase * row.partner_share_pct) / 100).toFixed(2)) : 0;
      return {
        ...row,
        ...collectionAgeFields(row, ageClock),
        last_log_date: row.last_collected,
        voucher_enabled: row.voucher_enabled ? 1 : 0,
        electric_applied: electric,
        logged_today:  (row.logged_today || 0) > 0,
        partner_share: partnerShare,
        owner_share:   parseFloat((shareBase - partnerShare).toFixed(2)),
        live: (row.mac && liveByMac[row.mac]) || liveByName[(row.name || '').trim().toLowerCase()] || null,   // online/offline from monitoring (MAC, else name)
        all_in: allIn.get(row.id) || 0,
        roi_pct: (() => { const c = (row.unit_cost != null && row.unit_cost > 0) ? row.unit_cost : fleetCost; return c > 0 ? Math.round(((allIn.get(row.id) || 0) / c) * 100) : null; })(),
      };
    });

    const byGroup = {};
    for (const row of byMachine) {
      const g = row.group_name || 'Ungrouped';
      if (!byGroup[g]) byGroup[g] = { machines: 0, total_in: 0, total_out: 0, sessions: 0, partner_share: 0 };
      byGroup[g].machines++;
      byGroup[g].total_in      += row.total_in;
      byGroup[g].total_out     += row.total_out;
      byGroup[g].sessions      += row.sessions;
      byGroup[g].partner_share += row.partner_share;
    }

    const daily = db.prepare(
      "SELECT strftime('%d',start_time) as day, SUM(coins_in) as total_in, SUM(coins_out) as total_out FROM vendo_sessions WHERE strftime('%Y-%m',start_time)=? GROUP BY day ORDER BY day"
    ).all(m);

    const payouts = db.prepare(
      "SELECT COALESCE(SUM(amount),0) as total FROM vendo_payouts WHERE strftime('%Y-%m',date)=?"
    ).get(m).total;

    const totalPartner  = byMachine.reduce((s, r) => s + r.partner_share, 0);
    const totalElectric = byMachine.reduce((s, r) => s + (r.electric_applied || 0), 0);
    const voucherMachines = byMachine.filter(r => r.voucher_enabled).length;

    res.json({
      overall, byMachine, byGroup, daily, payouts,
      net: overall.total_in - overall.total_out - payouts,
      total_electric: totalElectric,
      voucher_machines: voucherMachines,
      total_partner_share: totalPartner,
      owner_net: overall.total_in - overall.total_out - totalElectric - payouts - totalPartner,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Vendo module settings (currently just the seller-alert toggle).
router.get('/settings', (req, res) => {
  try {
    const g = k => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : null; };
    res.json({ seller_alerts: g('vendo_seller_alerts') !== '0',   // default ON
      unit_cost: parseFloat(g('vendo_unit_cost')) || 0,           // fleet default ₱/machine, for ROI
      digest_sms: g('vendo_digest_sms') === '1' });               // owner SMS copy of the daily digest
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/settings', (req, res) => {
  try {
    const b = req.body || {};
    const set = (k, v) => db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);
    if (b.seller_alerts !== undefined) set('vendo_seller_alerts', b.seller_alerts ? '1' : '0');
    if (b.unit_cost !== undefined) set('vendo_unit_cost', String(parseFloat(b.unit_cost) || 0));
    if (b.digest_sms !== undefined) set('vendo_digest_sms', b.digest_sms ? '1' : '0');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ── Seller offline/recovery SMS (triggered by Network Monitor via the mac link) ──
// The monitor detects a machine down/up and calls these; the vendo module owns the
// seller lookup + messaging. Opt-out via the `vendo_seller_alerts` setting (default on).
function sellerAlertsEnabled() {
  try { const r = db.prepare("SELECT value FROM settings WHERE key='vendo_seller_alerts'").get(); return r ? r.value === '1' : true; }
  catch (_) { return true; }
}
function _sellerFor(mac) {
  if (!mac) return null;
  try { return db.prepare('SELECT name, partner_name, partner_contact FROM vendo_machines WHERE mac=? LIMIT 1').get(mac); } catch (_) { return null; }
}
function _company() { try { return require('../lib/company').name('Vendo'); } catch (_) { return 'Vendo'; } }
async function notifySellerOffline(device) {
  try {
    if (!sellerAlertsEnabled() || !device) return;
    const m = _sellerFor(device.mac);
    if (!m || !m.partner_contact) return;
    const msg = `Hi ${m.partner_name || m.name || 'partner'}, your vendo machine appears OFFLINE. Please check its power/WiFi — we're also looking into it. — ${_company()}`;
    // key = one offline text per machine per day (won't spam if it flaps)
    await require('../lib/sms').sendSMS({ number: m.partner_contact, message: msg, type: 'vendo_offline', category: 'vendo_offline', key: 'vendo-offline:' + device.mac + ':' + localDateStr() });
  } catch (_) {}
}
async function notifySellerRecovered(device) {
  try {
    if (!sellerAlertsEnabled() || !device) return;
    const m = _sellerFor(device.mac);
    if (!m || !m.partner_contact) return;
    // Only follow up if we actually TEXTED the seller about this offline episode today —
    // otherwise "back ONLINE" arrives without context (e.g. downstream outages aren't texted).
    const offlineKey = 'vendo-offline:' + device.mac + ':' + localDateStr();
    const sent = db.prepare("SELECT 1 FROM sms_outbox WHERE idempotency_key=? AND status IN ('sent','queued') LIMIT 1").get(offlineKey);
    if (!sent) return;
    const msg = `Good news! Your vendo machine is back ONLINE. Salamat po. — ${_company()}`;
    await require('../lib/sms').sendSMS({ number: m.partner_contact, message: msg, type: 'vendo_online', category: 'vendo_offline', key: 'vendo-online:' + device.mac + ':' + localDateStr() });
  } catch (_) {}
}
router.notifySellerOffline = notifySellerOffline;
router.notifySellerRecovered = notifySellerRecovered;

// ── Kitifi counter telemetry (relayed by the monitor's sync; vendo owns the storage) ──
// Keeps each machine's raw counter fresh for system-vs-actual variance at collection time.
function recordKitifiTelemetry(rows) {
  try {
    const upd = db.prepare("UPDATE vendo_machines SET kitifi_counter=?, counter_seen_at=datetime('now','localtime') WHERE mac=?");
    const snap = db.prepare("INSERT INTO vendo_daily (mac, day, sales_total) VALUES (?, date('now','localtime'), ?) ON CONFLICT(mac,day) DO UPDATE SET sales_total=excluded.sales_total, captured_at=datetime('now','localtime')");
    db.exec('BEGIN');
    for (const r of rows || []) { if (r && r.mac && r.sales_total != null) { upd.run(r.sales_total, r.mac); snap.run(r.mac, r.sales_total); } }
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} }
}
router.recordKitifiTelemetry = recordKitifiTelemetry;

// ── Daily vendo digest (scheduler job) ─────────────────────────────────────────
// Morning summary to team chat: yesterday's logged sales per group, machines DOWN
// right now, and machines overdue for a coin-out visit. Optional owner SMS copy
// behind the vendo_digest_sms setting (default off).
async function jobVendoDigest() {
  const y = db.prepare("SELECT date('now','localtime','-1 day') d").get().d;
  const byGroup = db.prepare(`SELECT COALESCE(m.group_name,'(none)') g, COALESCE(SUM(s.coins_in),0) gross
    FROM vendo_sessions s JOIN vendo_machines m ON s.machine_id=m.id
    WHERE date(s.start_time)=? GROUP BY g ORDER BY gross DESC`).all(y);
  const gross = byGroup.reduce((a, r) => a + r.gross, 0);
  let down = [];
  try { down = db.prepare("SELECT m.name FROM vendo_machines m JOIN network_devices d ON d.mac=m.mac WHERE d.type='vendo' AND d.status='down' ORDER BY m.name LIMIT 30").all().map(r => r.name); } catch (_) {}
  const overdue = db.prepare(`SELECT COUNT(*) c FROM vendo_machines m WHERE m.status='active' AND NOT EXISTS (
      SELECT 1 FROM vendo_sessions s WHERE s.machine_id=m.id AND date(s.start_time) >= date('now','localtime','-14 day'))`).get().c;
  const peso = v => '₱' + Number(v || 0).toLocaleString('en-PH', { maximumFractionDigits: 0 });
  const lines = ['🪙 Vendo digest — ' + y];
  lines.push(gross > 0 ? 'Logged sales: ' + peso(gross) + ' (' + byGroup.map(r => r.g + ' ' + peso(r.gross)).join(' · ') + ')' : 'No sales logged yesterday.');
  lines.push(down.length ? '🔴 DOWN now (' + down.length + '): ' + down.slice(0, 8).join(', ') + (down.length > 8 ? ' …' : '') : '✅ All machines online.');
  if (overdue) lines.push('⏰ ' + overdue + ' machine(s) not collected in 14+ days.');
  // ── Piso-WiFi ESP health ──
  try {
    // Enabled machines whose ESP hasn't checked in for 30+ min (or never) — coin box may be dead.
    const espDown = db.prepare(`SELECT name FROM vendo_machines WHERE hotspot_enabled=1 AND api_token IS NOT NULL
        AND (esp_last_seen IS NULL OR esp_last_seen < datetime('now','localtime','-30 minutes')) ORDER BY name LIMIT 20`).all().map(r => r.name);
    if (espDown.length) lines.push('🔌 Coin box offline (' + espDown.length + '): ' + espDown.slice(0, 8).join(', ') + (espDown.length > 8 ? ' …' : ''));
    // ESP online but no coins/vouchers in 3 days — possible stuck acceptor.
    const silent = db.prepare(`SELECT m.name FROM vendo_machines m WHERE m.hotspot_enabled=1
        AND m.esp_last_seen >= datetime('now','localtime','-30 minutes')
        AND NOT EXISTS (SELECT 1 FROM vendo_coin_events e WHERE e.machine_id=m.id AND e.created_at >= date('now','localtime','-3 day'))
        ORDER BY m.name LIMIT 20`).all().map(r => r.name);
    if (silent.length) lines.push('🪙⚠️ Online but no coins in 3d (' + silent.length + '): ' + silent.slice(0, 8).join(', ') + (silent.length > 8 ? ' …' : ''));
  } catch (_) {}
  const msg = lines.join('\n');
  try { require('../lib/chat').addMessage({ sender_type: 'system', sender_id: 0, sender_name: 'Vendo', message: msg }); } catch (_) {}
  try {
    const g = k => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : null; };
    if (g('vendo_digest_sms') === '1' && g('owner_alert_phone')) {
      const today = db.prepare("SELECT date('now','localtime') d").get().d;
      await require('../lib/sms').sendSMS({ number: g('owner_alert_phone'), message: msg.replace(/\n/g, ' | ').slice(0, 300), type: 'vendo_digest', category: 'owner_alert', key: 'vendo-digest:' + today });
    }
  } catch (_) {}
  return `${peso(gross)} gross yesterday, ${down.length} down, ${overdue} overdue-for-collection`;
}
router.jobVendoDigest = jobVendoDigest;

// Reseller payout sheet — each reseller GROUP's share (default 30%) off actual collected coins
// for a month. Sums the per-session share via computeVendoShare. ?month=YYYY-MM (default current).
router.get('/reseller-payouts', (req, res) => {
  try {
    let month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month
      : db.prepare("SELECT strftime('%Y-%m','now','localtime') m").get().m;
    // The session's own electric fee wins; NULL (pre-existing rows) falls back to the machine's.
    const sessions = db.prepare(`SELECT s.coins_in, s.coins_out, COALESCE(s.expenses,0) AS expenses,
        m.group_name, m.partner_share_pct, COALESCE(s.electric_fee, m.electric_fee) AS electric_fee, m.name AS machine
      FROM vendo_sessions s JOIN vendo_machines m ON m.id = s.machine_id
      WHERE strftime('%Y-%m', COALESCE(s.start_time, s.created_at)) = ?`).all(month);
    const groups = {};
    for (const s of sessions) {
      const share = computeVendoShare({ coins_in: s.coins_in, coins_out: s.coins_out, expenses: s.expenses, electric_fee: s.electric_fee, partner_share_pct: s.partner_share_pct });
      const g = s.group_name || '(no group)';
      groups[g] = groups[g] || { group: g, collected: 0, reseller_share: 0, sessions: 0, machines: new Set() };
      groups[g].collected += share.net_collection; groups[g].reseller_share += share.reseller_share;
      groups[g].sessions++; groups[g].machines.add(s.machine);
    }
    const rows = Object.values(groups).map(g => ({ group: g.group, collected: +g.collected.toFixed(2),
      reseller_share: +g.reseller_share.toFixed(2), sessions: g.sessions, machines: g.machines.size }))
      .sort((a, b) => b.reseller_share - a.reseller_share);
    res.json({ month, rows, total_collected: +rows.reduce((s, r) => s + r.collected, 0).toFixed(2), total_share: +rows.reduce((s, r) => s + r.reseller_share, 0).toFixed(2) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── Reports ─────────────────────────────────────────────────────────────────
 *
 * 1. Uncollected earnings — where is the money that has not been emptied yet.
 *
 * The Kitifi counter is cumulative and unreliable: it never resets on collection and it
 * DOES sometimes reset itself (device swap, firmware reflash), which would read as a huge
 * negative or a huge gain. So growth is the sum of POSITIVE day-over-day steps only, and
 * any backwards step marks the machine as unreliable rather than silently distorting it.
 *
 * This is an INDICATOR, not cash. It says "this box looks busy and nobody has emptied it",
 * which is exactly the routing question. It must never be presented as a peso balance owed.
 */
router.get('/reports/uncollected', (req, res) => {
  try {
    const machines = db.prepare(`SELECT m.id, m.name, m.mac, COALESCE(m.group_name,'(unassigned)') grp,
        m.partner_name, m.status, m.created_at,
        COALESCE(NULLIF(TRIM(m.address),''), NULLIF(TRIM(m.location),'')) barangay, m.gps_lat, m.gps_lng,
        (SELECT MAX(date(COALESCE(s.end_time,s.start_time))) FROM vendo_sessions s WHERE s.machine_id=m.id) last_collected
      FROM vendo_machines m`).all();

    // one pass over the telemetry, bucketed by mac
    const series = new Map();
    for (const r of db.prepare('SELECT mac, day, sales_total FROM vendo_daily ORDER BY mac, day').all()) {
      if (!series.has(r.mac)) series.set(r.mac, []);
      series.get(r.mac).push(r);
    }

    const today = localDateStr();
    const daysBetween = (a, b) => Math.max(0, Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000));

    const ageClock = collectionClock();
    const rows = machines.map(m => {
      const all = (m.mac && series.get(m.mac)) || [];
      // only the window since the last collection — earlier growth was already emptied
      const pts = m.last_collected ? all.filter(p => p.day >= m.last_collected) : all;

      const steps = [];
      let reset = false;
      for (let i = 1; i < pts.length; i++) {
        const step = (+pts[i].sales_total || 0) - (+pts[i - 1].sales_total || 0);
        if (step < 0) { reset = true; continue; }      // counter went backwards — a reset or swap
        steps.push(step);
      }
      /* A counter can also jump FORWARD implausibly — a device swap or a re-sync reads as one
       * enormous day. Counting it would invent earnings that were never collected, which is
       * worse than missing them, because it sends someone out to empty a box that is not full.
       * Judge each step against the machine's OWN typical day: anything past 10x its median
       * (and over a peso floor, so quiet machines are not flagged for ordinary noise) is
       * treated as an artefact — excluded from growth and surfaced. */
      const positive = steps.filter(s => s > 0).sort((a, b) => a - b);
      const median = positive.length ? positive[Math.floor(positive.length / 2)] : 0;
      const ceiling = Math.max(1000, median * 10);
      let growth = 0, jump = 0, spike = false;
      for (const s of steps) {
        if (s > ceiling) { spike = true; jump = Math.max(jump, s); continue; }
        growth += s;
      }
      const anomaly = reset || spike;
      return {
        machine_id: m.id, name: m.name, group: m.grp, seller: m.partner_name || null,
        // Group label: address/location; fall back to GPS coords when no address is on file.
        barangay: m.barangay || (m.gps_lat != null && m.gps_lng != null ? '📍 ' + (+m.gps_lat).toFixed(5) + ', ' + (+m.gps_lng).toFixed(5) : '(no location)'),
        gps_lat: m.gps_lat, gps_lng: m.gps_lng,
        status: m.status, has_telemetry: pts.length > 1,
        last_collected: m.last_collected,
        ...collectionAgeFields(m, ageClock),
        days_since: m.last_collected ? daysBetween(m.last_collected, today) : null,
        never_collected: !m.last_collected,
        days_observed: pts.length,
        growth: f2(growth),
        per_day: steps.length ? f2(growth / steps.length) : 0,
        anomaly,
        anomaly_reason: reset && spike ? 'counter reset and a jump' : reset ? 'counter went backwards'
                        : spike ? `one-day jump of ${f2(jump)} ignored` : null,
        excluded: f2(jump),
      };
    }).filter(r => r.has_telemetry || r.never_collected);

    rows.sort((a, b) => b.growth - a.growth);
    const reliable = rows.filter(r => !r.anomaly);
    const sum = (arr, f) => f2(arr.reduce((t, x) => t + f(x), 0));
    const byGroup = {};
    for (const r of rows) {
      const g = (byGroup[r.group] = byGroup[r.group] || { group: r.group, machines: 0, growth: 0, never: 0, flagged: 0 });
      g.machines++; g.growth = f2(g.growth + r.growth);
      if (r.never_collected) g.never++;
      if (r.anomaly) g.flagged++;
    }
    res.json({
      rows,
      groups: Object.values(byGroup).sort((a, b) => b.growth - a.growth),
      totals: {
        machines: rows.length,
        never_collected: rows.filter(r => r.never_collected).length,
        no_telemetry: rows.filter(r => !r.has_telemetry).length,
        flagged: rows.filter(r => r.anomaly).length,
        excluded: sum(rows, r => r.excluded),
        growth: sum(rows, r => r.growth),
        growth_reliable: sum(reliable, r => r.growth),
      },
      window: db.prepare('SELECT MIN(day) from_day, MAX(day) to_day FROM vendo_daily').get() || {},
      note: 'Counter growth is an INDICATOR of activity since the last collection, not a cash balance. '
          + 'The Kitifi counter is cumulative and can reset itself or jump on a device swap. Backwards steps and implausible one-day jumps are excluded from the figures and the machine is flagged.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Data health — the faults that quietly cost money or send someone to the wrong place.
 *
 * Everything here was found in the live data, and each item is something a person must decide;
 * none of it is safe to auto-fix:
 *
 *   - a machine with a share % but NO partner accrues 30% of its takings to nobody. It is not
 *     visible anywhere else: the payout screen lists sellers, and a machine with no seller simply
 *     never appears.
 *   - duplicate names are worse than untidy. In every duplicated set on record exactly one copy
 *     has collections, so the others inflate "never collected" and can put a stop on a run sheet
 *     for a machine that is not there. Deleting the wrong one destroys the collection history.
 *   - a machine with no coordinates cannot be routed at all.
 */
router.get('/reports/health', (req, res) => {
  try {
    const noPartner = db.prepare(`SELECT id, name, COALESCE(group_name,'(unassigned)') grp, partner_share_pct
      FROM vendo_machines
      WHERE (partner_name IS NULL OR TRIM(partner_name)='') AND COALESCE(partner_share_pct,0) > 0
      ORDER BY name`).all();

    // Duplicates, annotated with which copy actually has history — that is the one to keep.
    const dupNames = db.prepare(`SELECT UPPER(TRIM(name)) key, COUNT(*) c
      FROM vendo_machines GROUP BY 1 HAVING c > 1`).all();
    const duplicates = dupNames.map(d => {
      const copies = db.prepare(`SELECT m.id, m.name, COALESCE(m.group_name,'(unassigned)') grp,
          m.gps_lat, m.mac, m.kitifi_counter,
          (SELECT COUNT(*) FROM vendo_sessions s WHERE s.machine_id=m.id) sessions,
          (SELECT COUNT(*) FROM vendo_payouts p WHERE p.machine_id=m.id) payouts,
          (SELECT COUNT(*) FROM vendo_daily vd WHERE vd.mac = m.mac) telemetry_days,
          (SELECT MAX(vd.day) FROM vendo_daily vd WHERE vd.mac = m.mac) telemetry_last
        FROM vendo_machines m WHERE UPPER(TRIM(m.name))=? ORDER BY m.id`).all(d.key);
      const withHistory = copies.filter(c => c.sessions > 0 || c.payouts > 0);
      const macs = new Set(copies.map(c => (c.mac || '').trim().toUpperCase()).filter(Boolean));
      const live = copies.filter(c => c.telemetry_days > 0);

      /* A shared name is NOT evidence of a duplicate record, and treating it as one is how you
       * delete a working machine. Every set on this system turned out to be physically distinct
       * boxes — different MAC, own GPS, own coin counter, own monitored device, all reporting
       * telemetry the same day — that merely share an operator's label for the site.
       *
       *   distinct_machines - each copy has its own MAC and/or is independently reporting.
       *                       These are REAL separate machines. Renaming makes them tellable
       *                       apart; deleting one destroys an earning box.
       *   one_has_history   - genuinely the same record twice, one copy holding the collections.
       *   none_has_history  - same record twice, neither used yet.
       *   needs_merge       - more than one holds collections or payouts: a financial decision. */
      const distinct = macs.size === copies.length || live.length > 1;
      const kind = distinct ? 'distinct_machines'
                 : withHistory.length === 1 ? 'one_has_history'
                 : withHistory.length === 0 ? 'none_has_history' : 'needs_merge';

      const advice = {
        distinct_machines: `NOT duplicates — ${copies.length} physically separate machines sharing a name (`
          + `${macs.size} distinct MAC${macs.size === 1 ? '' : 's'}, ${live.length} reporting telemetry). `
          + 'Rename them so they can be told apart on a run sheet. Deleting one removes a working machine.',
        one_has_history: withHistory.length === 1
          ? `Keep #${withHistory[0].id} (holds the collections). The other ${copies.length - 1} ${copies.length - 1 === 1 ? 'copy is' : 'copies are'} empty.` : '',
        none_has_history: 'No copy has collections, payouts or telemetry. Keep whichever is physically installed and delete the rest.',
        needs_merge: 'More than one copy holds collections or payouts. Do NOT delete either: merging them is a financial decision.',
      }[kind];

      return {
        name: copies[0].name, count: copies.length, copies, kind,
        distinct_macs: macs.size, live_count: live.length,
        // Only ever set when a single record genuinely holds the history — never for real machines.
        keep_id: kind === 'one_has_history' ? withHistory[0].id : null,
        ambiguous: kind === 'needs_merge',
        safe_to_delete: kind === 'one_has_history' || kind === 'none_has_history',
        advice,
      };
    }).sort((a, b) => b.count - a.count);

    const noGps = db.prepare(`SELECT COUNT(*) c FROM vendo_machines WHERE gps_lat IS NULL OR gps_lng IS NULL`).get().c;
    const noBaseline = db.prepare('SELECT COUNT(*) c FROM vendo_machines WHERE survey_lat IS NULL').get().c;
    const noMac = db.prepare("SELECT COUNT(*) c FROM vendo_machines WHERE mac IS NULL OR TRIM(mac)=''").get().c;
    const macNoDevice = db.prepare(`SELECT COUNT(*) c FROM vendo_machines m
      WHERE m.mac IS NOT NULL AND TRIM(m.mac)<>'' AND NOT EXISTS (SELECT 1 FROM network_devices d WHERE d.mac=m.mac)`).get().c;
    const deviceNoMachine = db.prepare(`SELECT COUNT(*) c FROM network_devices d
      WHERE d.type='vendo' AND d.mac IS NOT NULL AND NOT EXISTS (SELECT 1 FROM vendo_machines m WHERE m.mac=d.mac)`).get().c;
    const total = db.prepare('SELECT COUNT(*) c FROM vendo_machines').get().c;
    const neverCollected = db.prepare(`SELECT COUNT(*) c FROM vendo_machines m
      WHERE NOT EXISTS (SELECT 1 FROM vendo_sessions s WHERE s.machine_id=m.id)`).get().c;

    const dupExtra = duplicates.reduce((t, d) => t + (d.count - 1), 0);
    const issues = [];
    if (noPartner.length) issues.push({ severity: 'high', key: 'share_no_partner', count: noPartner.length,
      title: `${noPartner.length} machine(s) accrue a partner share with no partner recorded`,
      detail: 'Their takings compute a share that is owed to nobody, and they never appear on a payout statement. Set a partner, or set the share to 0 if the business keeps it all.' });
    /* Split by kind. A name shared by physically separate machines is a LABELLING problem — the
     * fix is renaming. A genuinely repeated record is a data problem — the fix is deleting the
     * empty copy. Reporting them together previously produced advice to "delete the empty
     * copies", which on this system would have removed seven live, earning machines. */
    const nameClash = duplicates.filter(d => d.kind === 'distinct_machines');
    const realDupes = duplicates.filter(d => d.kind !== 'distinct_machines');
    if (nameClash.length) issues.push({ severity: 'medium', key: 'name_clash', count: nameClash.length,
      title: `${nameClash.length} name(s) shared by physically separate machines`,
      detail: 'Each has its own MAC, counter and monitored device — they are real machines, not repeated records. They cannot be told apart on a run sheet or in a report. Rename them; do NOT delete any.' });
    if (realDupes.length) issues.push({ severity: 'high', key: 'duplicate_names', count: realDupes.length,
      title: `${realDupes.length} genuinely duplicated record(s)`,
      detail: 'The same machine recorded more than once, with no separate hardware behind the extra rows. Delete the empty copy — never the one holding collections.' });
    if (noGps) issues.push({ severity: 'medium', key: 'no_gps', count: noGps,
      title: `${noGps} machine(s) have no coordinates`,
      detail: 'They cannot appear on the map or in a collection run. Each self-heals on its first field collection, which locks a surveyed position.' });
    if (macNoDevice || deviceNoMachine) issues.push({ severity: 'low', key: 'mac_link', count: macNoDevice + deviceNoMachine,
      title: `${macNoDevice} machine(s) unmonitored, ${deviceNoMachine} device(s) with no machine`,
      detail: 'A MAC on one side with nothing on the other — telemetry and collections cannot be reconciled for these.' });

    res.json({
      machines: total, never_collected: neverCollected,
      counts: { no_partner: noPartner.length, duplicate_names: duplicates.length, duplicate_extra_rows: dupExtra,
                no_gps: noGps, no_survey_baseline: noBaseline, no_mac: noMac,
                mac_without_device: macNoDevice, device_without_machine: deviceNoMachine },
      issues, share_no_partner: noPartner, duplicates,
      clean: issues.length === 0,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Which dates actually have collections, so a date picker can point at them.
 *
 * A browser's native date input cannot colour individual days, and an empty report gives no clue
 * whether the dates were wrong or the day was genuinely quiet. Collections here are bursty — they
 * happen on a handful of days a month, not daily — so without this the picker is mostly a way to
 * land on an empty result.
 *
 * Returns one row per day that has at least one collection, newest first, plus the overall span
 * so the inputs can be clamped to it.
 */
router.get('/reports/sales-dates', (req, res) => {
  try {
    const limit = Math.min(400, parseInt(req.query.limit, 10) || 180);
    const rows = db.prepare(`SELECT date(COALESCE(s.end_time, s.start_time)) d,
        COUNT(*) sessions, ROUND(SUM(COALESCE(s.coins_in,0)), 2) gross
      FROM vendo_sessions s
      GROUP BY d ORDER BY d DESC LIMIT ?`).all(limit);
    const span = db.prepare(`SELECT MIN(date(COALESCE(end_time,start_time))) first,
      MAX(date(COALESCE(end_time,start_time))) last FROM vendo_sessions`).get() || {};
    /* Days cash was actually handed to sellers. The payout statement needs these as much as the
     * collection days: over a date range its "paid" column counts payouts by the day the money
     * moved, and a payout settles a whole month, so it routinely falls outside the window the
     * collections are in. On the live data, P4,918.80 was paid on 20 July for July collections
     * made on the 15th-17th — a 15-17 window shows that as still owed. Surfacing payout days
     * lets the operator see the money sitting outside their window before printing. */
    const pay = db.prepare(`SELECT date d, COUNT(*) payouts, ROUND(SUM(COALESCE(amount,0)),2) amount
      FROM vendo_payouts WHERE date IS NOT NULL GROUP BY date ORDER BY date DESC LIMIT ?`).all(limit);
    res.json({
      dates: rows.map(r => ({ date: r.d, sessions: r.sessions, gross: r.gross })),
      payout_dates: pay.map(r => ({ date: r.d, payouts: r.payouts, amount: r.amount })),
      first: span.first || null, last: span.last || null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Collection runs — group machines that are due a visit into geographically sensible trips.
 *
 * 207 of 253 machines have never been collected and the coins are physically in the boxes, so
 * the constraint is not knowing WHICH to visit but how to visit many in one trip. Machines are
 * clustered by proximity, then each cluster is ordered nearest-neighbour from its own starting
 * point, which is what turns a list into a route.
 *
 * Only machines with real coordinates can be routed. The rest are returned separately as
 * `unroutable` rather than dropped — 90 machines have no fix at all, and silently omitting them
 * would make a run sheet that looks complete while quietly ignoring a third of the estate.
 */
router.get('/reports/collection-runs', (req, res) => {
  try {
    const perRun  = Math.max(2, Math.min(40, parseInt(req.query.per_run, 10) || 12));
    const staleDays = Math.max(0, parseInt(req.query.stale_days, 10) || 30);
    const group   = (req.query.group || '').trim();

    const all = db.prepare(`SELECT m.id, m.name, COALESCE(m.group_name,'(unassigned)') grp, m.address,
        m.gps_lat, m.gps_lng, m.gps_approx, m.status,
        (SELECT MAX(date(COALESCE(s.end_time,s.start_time))) FROM vendo_sessions s WHERE s.machine_id=m.id) last_collected
      FROM vendo_machines m
      WHERE COALESCE(m.status,'active') <> 'retired'` + (group ? ' AND COALESCE(m.group_name,\'(unassigned)\')=?' : '')).all(...(group ? [group] : []));

    const today = localDateStr();
    const daysSince = d => d ? Math.max(0, Math.round((new Date(today + 'T00:00:00') - new Date(d + 'T00:00:00')) / 86400000)) : null;

    const due = all.map(m => ({ ...m, days_since: daysSince(m.last_collected) }))
                   .filter(m => m.last_collected == null || m.days_since >= staleDays);

    const routable   = due.filter(m => typeof m.gps_lat === 'number' && typeof m.gps_lng === 'number');
    const unroutable = due.filter(m => !(typeof m.gps_lat === 'number' && typeof m.gps_lng === 'number'))
                          .map(m => ({ id: m.id, name: m.name, grp: m.grp, address: m.address, last_collected: m.last_collected }));

    // Greedy nearest-neighbour: start from the machine longest without a visit, then repeatedly
    // hop to the closest one still unassigned until the run is full. Simple and stable — the same
    // input always yields the same sheet, which matters when a collector is handed it twice.
    const pool = routable.slice().sort((a, b) => (b.days_since ?? 1e9) - (a.days_since ?? 1e9));
    const taken = new Set(); const runs = [];
    while (taken.size < pool.length) {
      const seed = pool.find(m => !taken.has(m.id));
      if (!seed) break;
      taken.add(seed.id);
      const stops = [seed];
      let cur = seed, metres = 0;
      while (stops.length < perRun) {
        let best = null, bestD = Infinity;
        for (const m of pool) {
          if (taken.has(m.id)) continue;
          const d = metresBetween(cur.gps_lat, cur.gps_lng, m.gps_lat, m.gps_lng);
          if (d != null && d < bestD) { bestD = d; best = m; }
        }
        if (!best) break;
        taken.add(best.id); stops.push(best); metres += bestD; cur = best;
      }
      runs.push({
        stops: stops.map((s, i) => ({
          seq: i + 1, id: s.id, name: s.name, grp: s.grp, address: s.address,
          lat: s.gps_lat, lng: s.gps_lng, approx: !!s.gps_approx,
          last_collected: s.last_collected, days_since: s.days_since,
        })),
        stop_count: stops.length,
        travel_km: +(metres / 1000).toFixed(2),
        groups: [...new Set(stops.map(s => s.grp))],
        never_collected: stops.filter(s => !s.last_collected).length,
      });
    }
    runs.sort((a, b) => b.never_collected - a.never_collected || b.stop_count - a.stop_count);

    res.json({
      stale_days: staleDays, per_run: perRun, group: group || null,
      machines_due: due.length, routable: routable.length, unroutable_count: unroutable.length,
      runs, unroutable,
      note: unroutable.length
        ? `${unroutable.length} machine(s) are due but have no coordinates, so they cannot be routed. They are listed separately — visit them off the map.`
        : null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Collections logged far from the machine's surveyed position.
 *
 * Only meaningful for collections approved AFTER the survey baseline existed: rows recorded
 * while approval was still overwriting the machine position have no distance and are reported
 * separately as "not measurable" rather than being silently counted as compliant. Claiming a
 * clean bill of health for data that was never actually checked would be worse than saying
 * nothing. */
router.get('/reports/geofence', (req, res) => {
  try {
    const limit = Math.min(500, parseInt(req.query.limit, 10) || 100);
    const threshold = parseInt(req.query.threshold, 10) || GEOFENCE_M();
    const rows = db.prepare(`
      SELECT s.id, s.machine_id, s.start_time, s.cashier_name, s.coins_in, s.gps_distance_m,
             m.name AS machine_name, m.group_name, m.survey_at
        FROM vendo_sessions s JOIN vendo_machines m ON m.id = s.machine_id
       WHERE s.gps_distance_m IS NOT NULL
       ORDER BY s.gps_distance_m DESC LIMIT ?`).all(limit);
    const flagged = rows.filter(r => r.gps_distance_m > threshold);
    const measured = db.prepare('SELECT COUNT(*) c FROM vendo_sessions WHERE gps_distance_m IS NOT NULL').get().c;
    const unmeasured = db.prepare(`SELECT COUNT(*) c FROM vendo_sessions s
      JOIN vendo_sales_pending p ON p.session_id = s.id
      WHERE s.gps_distance_m IS NULL AND p.gps_lat IS NOT NULL`).get().c;
    const awaiting = db.prepare('SELECT COUNT(*) c FROM vendo_machines WHERE survey_lat IS NULL').get().c;
    res.json({
      threshold_m: threshold, flagged, all: rows,
      measured, unmeasured, machines_without_baseline: awaiting,
      note: unmeasured
        ? `${unmeasured} earlier collection(s) cannot be checked — they were approved while the machine position was still being overwritten by the collector's own fix.`
        : null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* 3. Sales by group — gross, the sellers' share, and what the business keeps, per group.
 *
 * All three come from computeVendoShare on each session, the same function the payout ledger
 * and the monthly screen use, so the columns always reconcile:
 *     gross − coins out − electric − partner share − expenses = revenue
 * Deductions are returned alongside so the gap between gross and revenue is always
 * explainable on screen rather than looking like a rounding error.
 */
router.get('/reports/by-group', (req, res) => {
  try {
    const period = periodFromQuery(req.query);
    const v = monthlyView(period);
    const t = v.totals;
    const pct = (part, whole) => whole > 0 ? f2(part * 100 / whole) : 0;

    const groups = v.groups.map(g => ({
      group: g.group, machines: g.machines, collected: g.collected, sessions: g.sessions,
      gross: g.coins,
      coins_out: g.coins_out, electric: g.electric, expenses: g.expenses,
      partner_share: g.due, partner_paid: g.paid, partner_balance: g.balance,
      revenue: g.revenue,
      share_pct_of_gross: pct(g.due, g.coins),
      revenue_pct_of_gross: pct(g.revenue, g.coins),
      pct_of_total_gross: pct(g.coins, t.coins),
    })).sort((a, b) => b.gross - a.gross);

    res.json({
      month: v.month, months: monthOptions(),
      mode: v.mode, from: v.from, to: v.to, paid_basis: v.paid_basis,
      groups,
      totals: {
        machines: t.machines, collected: t.collected, sessions: t.sessions,
        gross: t.coins, coins_out: t.coins_out, electric: t.electric, expenses: t.expenses,
        partner_share: t.due, partner_paid: t.paid, partner_balance: t.balance,
        revenue: t.revenue,
        share_pct_of_gross: pct(t.due, t.coins),
        revenue_pct_of_gross: pct(t.revenue, t.coins),
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* 2. Seller payout statement — the sheet you print, hand over with the cash, and have signed.
 * Built from the same monthlyView the Monthly Collection screen uses, so the statement can
 * never disagree with what is on screen. */
router.get('/reports/payout-statement', (req, res) => {
  try {
    const period = periodFromQuery(req.query);
    const only = (req.query.group || '').trim();
    const v = monthlyView(period);
    const groups = (only ? v.groups.filter(g => g.group === only) : v.groups)
      .map(g => ({ ...g, rows: g.rows.filter(r => r.collected || r.paid > 0) }))
      .filter(g => g.rows.length);
    const sum = f => f2(groups.reduce((t, g) => t + f(g), 0));
    res.json({
      month: v.month, company: _company(), generated: localDateTimeStr(), groups,
      mode: v.mode, from: v.from, to: v.to, paid_basis: v.paid_basis,
      /* A statement covering a date range is a WORKING figure, not a settlement.
       * "Balance" in month mode means "still owed to the seller for that month". Over an
       * arbitrary window it means only "share earned on collections in these dates, less cash
       * handed over in these dates" — a payout settles a whole month, so a mid-month cutoff
       * can show a balance the seller does not actually owe or is not actually owed yet.
       * Printed statements get handed to sellers, so this has to be on the document itself,
       * not left to whoever selected the dates to remember. */
      settlement: v.mode === 'month',
      basis_note: v.mode === 'month'
        ? 'Settlement statement for the month: balance is what remains owed for ' + v.month + '.'
        : 'Working figures for the selected dates only — NOT a settlement. Share is earned on collections between '
          + v.from + ' and ' + v.to + ', less cash handed over in the same window. Payouts settle a whole month, '
          + 'so this balance is not what the seller is finally owed.',
      totals: { coins: sum(g => g.coins), due: sum(g => g.due), paid: sum(g => g.paid), balance: sum(g => g.balance) },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Sales log by period — a running ledger of what the whole vendo estate took in, bucketed by
 * day / week / month, newest period first. Where by-group slices ONE period across sellers, this
 * slices the WHOLE history across time so trends and dry spells are obvious at a glance. Money per
 * period is built from computeVendoShare on each approved session — the exact figures the operator
 * already approves in the Approvals tab — so the log can never disagree with what was signed off. */
router.get('/reports/sales-log', (req, res) => {
  try {
    const bucket = ['day', 'week', 'month'].includes(String(req.query.bucket)) ? String(req.query.bucket) : 'month';
    const D = /^\d{4}-\d{2}-\d{2}$/;
    let from = D.test(String(req.query.from || '')) ? String(req.query.from) : null;
    let to   = D.test(String(req.query.to   || '')) ? String(req.query.to)   : null;
    if (from && to && from > to) { const t = from; from = to; to = t; }

    let where = '1=1'; const params = [];
    if (from) { where += ' AND date(COALESCE(s.end_time,s.start_time)) >= ?'; params.push(from); }
    if (to)   { where += ' AND date(COALESCE(s.end_time,s.start_time)) <= ?'; params.push(to); }
    const sessions = db.prepare(`SELECT date(COALESCE(s.end_time,s.start_time)) d,
        COALESCE(s.coins_in,0) coins_in, COALESCE(s.coins_out,0) coins_out,
        COALESCE(s.expenses,0) expenses, s.electric_fee, s.machine_id,
        COALESCE(m.partner_share_pct,0) pct
      FROM vendo_sessions s LEFT JOIN vendo_machines m ON m.id = s.machine_id
      WHERE ${where}`).all(...params);

    // Key each collection date into its period bucket; week keys on the Monday of that week.
    const keyOf = (d) => {
      if (bucket === 'month') return d.slice(0, 7);
      if (bucket === 'day') return d;
      const dt = new Date(d + 'T00:00:00'); dt.setDate(dt.getDate() - ((dt.getDay() + 6) % 7));
      return dt.toISOString().slice(0, 10);
    };
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const labelOf = (k) => {
      if (bucket === 'month') { const [y, m] = k.split('-'); return MON[+m - 1] + ' ' + y; }
      const dt = new Date(k + 'T00:00:00');
      if (bucket === 'day') return MON[dt.getMonth()] + ' ' + dt.getDate() + ', ' + dt.getFullYear();
      const end = new Date(dt); end.setDate(end.getDate() + 6);
      return 'Wk of ' + MON[dt.getMonth()] + ' ' + dt.getDate();
    };

    const B = {};
    for (const s of sessions) {
      const k = keyOf(s.d);
      const b = B[k] || (B[k] = { period: k, label: labelOf(k), sessions: 0, machines: new Set(),
        gross: 0, coins_out: 0, net: 0, electric: 0, expenses: 0, reseller: 0, revenue: 0 });
      const sh = computeVendoShare({ coins_in: s.coins_in, coins_out: s.coins_out, expenses: s.expenses, electric_fee: s.electric_fee, partner_share_pct: s.pct });
      b.sessions++; b.machines.add(s.machine_id);
      b.gross += (+s.coins_in || 0); b.coins_out += sh.net_collection < 0 ? 0 : (+s.coins_out || 0);
      b.net += sh.net_collection; b.electric += sh.electric_fee; b.expenses += sh.expenses;
      b.reseller += sh.reseller_share; b.revenue += sh.total_revenue;
    }
    const periods = Object.values(B)
      .map(b => ({ period: b.period, label: b.label, sessions: b.sessions, machines: b.machines.size,
        gross: f2(b.gross), coins_out: f2(b.coins_out), net: f2(b.net), electric: f2(b.electric),
        expenses: f2(b.expenses), reseller: f2(b.reseller), revenue: f2(b.revenue) }))
      .sort((a, b) => a.period < b.period ? 1 : a.period > b.period ? -1 : 0);

    const T = periods.reduce((t, p) => {
      for (const k of ['sessions', 'machines', 'gross', 'coins_out', 'net', 'electric', 'expenses', 'reseller', 'revenue']) t[k] += p[k];
      return t;
    }, { sessions: 0, machines: 0, gross: 0, coins_out: 0, net: 0, electric: 0, expenses: 0, reseller: 0, revenue: 0 });
    for (const k of ['gross', 'coins_out', 'net', 'electric', 'expenses', 'reseller', 'revenue']) T[k] = f2(T[k]);
    const best = periods.reduce((a, p) => !a || p.gross > a.gross ? p : a, null);

    /* Field collections awaiting approval are NOT in the log — the log only counts signed-off
     * money. Surface their weight so an operator does not read the totals as "everything so far". */
    const pendRows = db.prepare(`SELECT COALESCE(p.coins_in,0) coins_in, COALESCE(p.coins_out,0) coins_out,
        COALESCE(p.expenses,0) expenses, p.electric_fee, COALESCE(m.partner_share_pct,0) pct
      FROM vendo_sales_pending p LEFT JOIN vendo_machines m ON m.id = p.machine_id
      WHERE p.status='pending'`).all();
    const pending = pendRows.reduce((a, r) => {
      const sh = computeVendoShare({ coins_in: r.coins_in, coins_out: r.coins_out, expenses: r.expenses, electric_fee: r.electric_fee, partner_share_pct: r.pct });
      a.count++; a.gross = f2(a.gross + (+r.coins_in || 0)); a.revenue = f2(a.revenue + sh.total_revenue); a.reseller = f2(a.reseller + sh.reseller_share);
      return a;
    }, { count: 0, gross: 0, revenue: 0, reseller: 0 });

    res.json({
      bucket, from, to, generated: localDateTimeStr(),
      periods,
      totals: T,
      period_count: periods.length,
      avg_gross: f2(periods.length ? T.gross / periods.length : 0),
      avg_revenue: f2(periods.length ? T.revenue / periods.length : 0),
      best_period: best ? { label: best.label, gross: best.gross } : null,
      pending,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Admin: vouchers ────────────────────────────────────────────────────────────────
/* The voucher feature and the self-service reseller portal were removed 2026-07-20.
 * Nothing had ever been issued through them (0 vouchers, 0 reseller accounts), and they
 * were the last remnants of the scrapped piso-WiFi build — the Kitifi/JuanFi boxes host
 * their own captive portal, so this app never redeemed a code. The vendo_vouchers and
 * vendo_resellers tables are left in place, empty and unused, per the additive-migration
 * convention (see the scrapped hotspot tables in db/database.js). */

// Bulk-assign a group (and share) to machines that currently have none. An unassigned machine is
// quietly excluded from partner payouts, so this closes that state in one action. With no ids it
// only touches machines that are STILL unassigned, so it can never overwrite a group someone set.
router.post('/machines/bulk-group', (req, res) => {
  try {
    const group = String((req.body && req.body.group_name) || '').trim();
    if (!group) return res.status(400).json({ error: 'group_name is required' });
    const raw = req.body.partner_share_pct;
    const pct = (raw == null || raw === '') ? 30 : +raw;
    if (!(pct >= 0 && pct <= 100)) return res.status(400).json({ error: 'Partner share % must be between 0 and 100' });
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(x => parseInt(x, 10)).filter(Boolean) : null;
    let updated = 0;
    db.transaction(() => {
      if (ids && ids.length) {
        const u = db.prepare('UPDATE vendo_machines SET group_name=?, partner_share_pct=? WHERE id=?');
        for (const id of ids) updated += u.run(group, pct, id).changes;
      } else {
        updated = db.prepare(`UPDATE vendo_machines SET group_name=?, partner_share_pct=?
          WHERE group_name IS NULL OR TRIM(group_name)=''`).run(group, pct).changes;
      }
    })();
    res.json({ ok: true, updated, group_name: group, partner_share_pct: pct });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Sales by group, per collection round ──────────────────────────────────────
// A "log" is one collection round, identified by the date the machines were emptied. This returns
// every group's take for the selected log next to the previous one, so a drop is obvious, plus the
// seller payouts released against each group. Partner share is summed per machine (each carries its
// own partner_share_pct) rather than applying one blanket rate to the group total.
router.get('/sales-by-group', (req, res) => {
  try {
    const logs = db.prepare(`SELECT date(COALESCE(end_time,start_time)) d, COUNT(*) sessions,
        COALESCE(SUM(coins_in),0) coins
      FROM vendo_sessions GROUP BY d ORDER BY d DESC`).all();
    // Selected log defaults to the newest; the one before it is the comparison.
    const sel  = /^\d{4}-\d{2}-\d{2}$/.test(req.query.log || '') ? req.query.log : (logs[0] ? logs[0].d : null);
    const idx  = logs.findIndex(l => l.d === sel);
    const prev = idx >= 0 && logs[idx + 1] ? logs[idx + 1].d : null;

    const perLog = db.prepare(`SELECT COALESCE(m.group_name,'(unassigned)') g,
        date(COALESCE(s.end_time,s.start_time)) d,
        COUNT(s.id) sessions, COALESCE(SUM(s.coins_in),0) coins,
        COALESCE(SUM(s.coins_in * COALESCE(m.partner_share_pct,0) / 100.0),0) share
      FROM vendo_sessions s JOIN vendo_machines m ON m.id=s.machine_id
      GROUP BY g, d`).all();
    const pick = (g, d) => perLog.find(r => r.g === g && r.d === d) || { sessions: 0, coins: 0, share: 0 };

    // Monthly gross alongside the per-round figures. The month is taken from the SELECTED log so the
    // whole tab reads consistently — pick an older log and you see that log, the one before it, and
    // that log's month next to the month before it.
    const month = (sel || localMonthStr()).slice(0, 7);
    const prevMonth = (ym => { const [y, m] = ym.split('-').map(Number); const d = new Date(y, m - 2, 1);
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); })(month);
    const perMonth = db.prepare(`SELECT COALESCE(m.group_name,'(unassigned)') g,
        strftime('%Y-%m', COALESCE(s.end_time,s.start_time)) ym,
        COUNT(s.id) sessions, COALESCE(SUM(s.coins_in),0) coins,
        COALESCE(SUM(s.coins_in * COALESCE(m.partner_share_pct,0) / 100.0),0) share
      FROM vendo_sessions s JOIN vendo_machines m ON m.id=s.machine_id
      GROUP BY g, ym`).all();
    const pickMonth = (g, ym) => perMonth.find(r => r.g === g && r.ym === ym) || { sessions: 0, coins: 0, share: 0 };

    const machines = db.prepare(`SELECT COALESCE(group_name,'(unassigned)') g, COUNT(*) n
      FROM vendo_machines GROUP BY g`).all();
    const totalsAll = db.prepare(`SELECT COALESCE(m.group_name,'(unassigned)') g,
        COUNT(s.id) sessions, COALESCE(SUM(s.coins_in),0) coins
      FROM vendo_sessions s JOIN vendo_machines m ON m.id=s.machine_id GROUP BY g`).all();
    const payAll = db.prepare(`SELECT COALESCE(m.group_name,'(unassigned)') g,
        COUNT(p.id) n, COALESCE(SUM(p.amount),0) amt
      FROM vendo_payouts p LEFT JOIN vendo_machines m ON m.id=p.machine_id GROUP BY g`).all();
    const payLog = db.prepare(`SELECT COALESCE(m.group_name,'(unassigned)') g,
        COUNT(p.id) n, COALESCE(SUM(p.amount),0) amt
      FROM vendo_payouts p LEFT JOIN vendo_machines m ON m.id=p.machine_id WHERE p.date=? GROUP BY g`).all(sel || '');

    const names = [...new Set([...machines.map(r => r.g), ...totalsAll.map(r => r.g), ...payAll.map(r => r.g)])].sort();
    const groups = names.map(g => {
      const cur = pick(g, sel), lst = prev ? pick(g, prev) : { sessions: 0, coins: 0, share: 0 };
      const tot = totalsAll.find(r => r.g === g) || { sessions: 0, coins: 0 };
      const pa  = payAll.find(r => r.g === g) || { n: 0, amt: 0 };
      const pl  = payLog.find(r => r.g === g) || { n: 0, amt: 0 };
      const mth = pickMonth(g, month), pmt = pickMonth(g, prevMonth);
      return {
        group: g,
        machines: (machines.find(r => r.g === g) || { n: 0 }).n,
        current: { sessions: cur.sessions, coins: f2(cur.coins), share: f2(cur.share) },
        last:    { sessions: lst.sessions, coins: f2(lst.coins), share: f2(lst.share) },
        change:  f2(cur.coins - lst.coins),
        change_pct: lst.coins ? f2(((cur.coins - lst.coins) / lst.coins) * 100) : null,
        month:      { sessions: mth.sessions, coins: f2(mth.coins), share: f2(mth.share) },
        prev_month: { sessions: pmt.sessions, coins: f2(pmt.coins), share: f2(pmt.share) },
        month_change: f2(mth.coins - pmt.coins),
        month_change_pct: pmt.coins ? f2(((mth.coins - pmt.coins) / pmt.coins) * 100) : null,
        total:   { sessions: tot.sessions, coins: f2(tot.coins) },
        payouts: { count: pa.n, amount: f2(pa.amt), this_log_count: pl.n, this_log_amount: f2(pl.amt) },
      };
    });
    const sum = (arr, f) => f2(arr.reduce((s, x) => s + f(x), 0));
    res.json({
      logs, current_log: sel, last_log: prev, month, prev_month: prevMonth, groups,
      totals: {
        machines: sum(groups, g => g.machines),
        current_coins: sum(groups, g => g.current.coins), last_coins: sum(groups, g => g.last.coins),
        current_share: sum(groups, g => g.current.share),
        change: sum(groups, g => g.change),
        month_coins: sum(groups, g => g.month.coins), prev_month_coins: sum(groups, g => g.prev_month.coins),
        month_share: sum(groups, g => g.month.share),
        month_change: sum(groups, g => g.month.coins) - sum(groups, g => g.prev_month.coins),
        payouts_amount: sum(groups, g => g.payouts.amount),
        payouts_this_log: sum(groups, g => g.payouts.this_log_amount),
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── The monthly view ────────────────────────────────────────────────────────
 * Coin-out happens once a month, so the month IS the unit of work: collect, then pay
 * each seller their 30%. Everything needed to run that cycle comes from this one call —
 * what each group took, machine by machine, what is still owed, and what is waiting for
 * approval. Share uses computeVendoShare (the same math the payout ledger uses) so
 * "due" and "paid" always reconcile; the coarser /stats calculation would not.
 */
/* Months offered in the pickers.
 *
 * Listing only months that already have collections makes the picker useless exactly when
 * you need it: with one round logged it offers a single option and looks broken. Offer every
 * month that has data, plus a rolling window around today, so you can always look back at a
 * quiet month or forward to the one you are about to collect. `has_data` lets the UI mark
 * which are real rather than pretending an empty month is the same thing.
 */
function monthOptions(back = 18, fwd = 1) {
  const withData = new Set(db.prepare(`SELECT DISTINCT strftime('%Y-%m', COALESCE(end_time,start_time)) ym
    FROM vendo_sessions WHERE ym IS NOT NULL`).all().map(r => r.ym));
  const now = localMonthStr();
  const [y, m] = now.split('-').map(Number);
  const all = new Set(withData);
  for (let i = -back; i <= fwd; i++) {
    const d = new Date(y, m - 1 + i, 1);
    all.add(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'));
  }
  return [...all].sort().reverse().map(ym => ({ ym, has_data: withData.has(ym) }));
}

/* Period view. Accepts either a month ('YYYY-MM') or an explicit date range ({from,to}).
 *
 * The two are NOT the same question, and the payout side is where they differ:
 *   month mode — payouts that SETTLE that month (for_month), whenever the cash actually moved.
 *                This is the settlement view: "is July squared away with the sellers?"
 *   range mode — payouts whose cash moved INSIDE the window (date). Asking "what settled
 *                for 12–19 July" is meaningless, because a payout settles a whole month.
 * Sales figures (gross, partner share, revenue) mean the same thing in both. The response
 * carries `mode` so a screen can label which sense of "paid" it is showing rather than
 * quietly presenting one as the other. */
function monthlyView(period) {
  {
    const isRange = !!(period && typeof period === 'object' && period.from && period.to);
    const month = isRange ? null : String(period);
    const ageClock = collectionClock();
    const machines = db.prepare(`SELECT id, name, address, group_name, partner_name, partner_contact,
        partner_share_pct, electric_fee, status, created_at,
        (SELECT MAX(date(COALESCE(prev.end_time,prev.start_time)))
           FROM vendo_sessions prev WHERE prev.machine_id=vendo_machines.id) last_collected
        FROM vendo_machines`).all();
    const SESS = `SELECT s.id, s.machine_id, s.coins_in, s.coins_out,
        COALESCE(s.expenses,0) expenses, COALESCE(s.electric_fee, m.electric_fee) electric_fee,
        m.partner_share_pct, date(COALESCE(s.end_time,s.start_time)) d, s.cashier_name,
        s.sys_expected, s.sys_variance, s.system_sales_source, s.kitifi_reset_status
      FROM vendo_sessions s JOIN vendo_machines m ON m.id=s.machine_id WHERE `;
    const sessions = isRange
      ? db.prepare(SESS + 'date(COALESCE(s.end_time,s.start_time)) BETWEEN ? AND ?').all(period.from, period.to)
      : db.prepare(SESS + "strftime('%Y-%m', COALESCE(s.end_time,s.start_time))=?").all(month);
    const paid = isRange
      ? db.prepare(`SELECT machine_id, COALESCE(SUM(amount),0) amt, COUNT(*) n, MAX(date) last
          FROM vendo_payouts WHERE date BETWEEN ? AND ? GROUP BY machine_id`).all(period.from, period.to)
      // Paid FOR this month, whenever the cash actually moved.
      : db.prepare(`SELECT machine_id, COALESCE(SUM(amount),0) amt, COUNT(*) n, MAX(date) last
          FROM vendo_payouts WHERE for_month=? GROUP BY machine_id`).all(month);

    const sessByMachine = new Map();
    for (const s of sessions) {
      const share = computeVendoShare(s);
      const cur = sessByMachine.get(s.machine_id)
        || { coins: 0, due: 0, revenue: 0, coins_out: 0, electric: 0, expenses: 0,
          actual_collected: 0, system_sales: 0, variance: 0, variance_sessions: 0,
          sessions: 0, dates: [], ids: [], cashier: null, reset_statuses: [] };
      cur.coins += (+s.coins_in || 0); cur.due += share.reseller_share;
      // Owner net for the same session, from the one shared share model — so gross, partner
      // share and revenue on any screen always come from the same arithmetic.
      cur.revenue += share.total_revenue;
      cur.coins_out += (+s.coins_out || 0);
      cur.actual_collected += (+s.coins_in || 0) - (+s.coins_out || 0);
      if (s.sys_expected != null && Number.isFinite(+s.sys_expected)) {
        const expected = +s.sys_expected;
        cur.system_sales += expected;
        cur.variance += s.sys_variance != null && Number.isFinite(+s.sys_variance)
          ? +s.sys_variance : ((+s.coins_in || 0) - (+s.coins_out || 0) - expected);
        cur.variance_sessions++;
      }
      if (s.kitifi_reset_status) cur.reset_statuses.push(s.kitifi_reset_status);
      cur.electric += share.electric_fee; cur.expenses += share.expenses;
      cur.sessions++;
      cur.dates.push(s.d); cur.ids.push(s.id); cur.cashier = cur.cashier || s.cashier_name;
      sessByMachine.set(s.machine_id, cur);
    }
    const paidByMachine = new Map(paid.map(p => [p.machine_id, p]));

    // A field submission is not an approved sales log yet, but it must not be presented to the
    // collection team as "nothing submitted". Scope it to the same period as the report and carry
    // its state onto the machine row so printouts can distinguish pending review from a true gap.
    const PENDING = `SELECT p.id, p.machine_id, m.name machine_name,
        COALESCE(m.group_name,'(unassigned)') group_name, p.employee_name, p.coins_in, p.coins_out,
        p.submitted_at FROM vendo_sales_pending p LEFT JOIN vendo_machines m ON m.id=p.machine_id
      WHERE p.status='pending' AND `;
    const pending = isRange
      ? db.prepare(PENDING + 'date(p.submitted_at) BETWEEN ? AND ? ORDER BY p.submitted_at DESC').all(period.from, period.to)
      : db.prepare(PENDING + "strftime('%Y-%m',p.submitted_at)=? ORDER BY p.submitted_at DESC").all(month);
    const pendingByMachine = new Map();
    for (const p of pending) {
      const cur = pendingByMachine.get(p.machine_id) || [];
      cur.push(p); pendingByMachine.set(p.machine_id, cur);
    }

    const rowFor = m => {
      const s = sessByMachine.get(m.id);
      const p = paidByMachine.get(m.id) || { amt: 0, n: 0, last: null };
      const waiting = pendingByMachine.get(m.id) || [];
      const due = f2(s ? s.due : 0), was = f2(p.amt);
      return {
        machine_id: m.id, name: m.name, seller: m.partner_name || null,
        group: m.group_name || '(unassigned)', address: m.address || null,
        status: m.status || 'active', last_collected: m.last_collected || null,
        ...collectionAgeFields(m, ageClock),
        contact: m.partner_contact || null, pct: m.partner_share_pct || 0,
        collected: !!s, date: s ? s.dates.sort().slice(-1)[0] : null,
        collected_by: s ? s.cashier : null, session_ids: s ? s.ids : [],
        coins: f2(s ? s.coins : 0), due, paid: was, balance: f2(due - was),
        revenue: f2(s ? s.revenue : 0), coins_out: f2(s ? s.coins_out : 0),
        actual_collected: f2(s ? s.actual_collected : 0),
        system_sales: s && s.variance_sessions ? f2(s.system_sales) : null,
        variance: s && s.variance_sessions ? f2(s.variance) : null,
        variance_sessions: s ? s.variance_sessions : 0,
        variance_unmeasured_sessions: s ? s.sessions - s.variance_sessions : 0,
        kitifi_reset_status: s && s.reset_statuses.length
          ? (s.reset_statuses.every(x => x === 'reset' || x === 'already_zero') ? 'verified' : s.reset_statuses.slice(-1)[0])
          : null,
        electric: f2(s ? s.electric : 0), expenses: f2(s ? s.expenses : 0),
        sessions: s ? s.sessions : 0,
        payout_count: p.n, paid_on: p.last,
        pending_count: waiting.length,
        pending_submitted_at: waiting[0] ? waiting[0].submitted_at : null,
        pending_by: waiting[0] ? waiting[0].employee_name : null,
      };
    };

    const names = [...new Set(machines.map(m => m.group_name || '(unassigned)'))].sort();
    const groups = names.map(g => {
      const rows = machines.filter(m => (m.group_name || '(unassigned)') === g).map(rowFor)
        .sort((a, b) => (b.coins - a.coins) || a.name.localeCompare(b.name));
      const sum = f => f2(rows.reduce((t, r) => t + f(r), 0));
      const collected = rows.filter(r => r.collected).length;
      return {
        group: g, machines: rows.length, collected, uncollected: rows.length - collected,
        overdue_2m: rows.filter(r => r.collection_overdue_2m).length,
        coins: sum(r => r.coins), due: sum(r => r.due), paid: sum(r => r.paid),
        balance: sum(r => r.balance),
        revenue: sum(r => r.revenue), coins_out: sum(r => r.coins_out),
        actual_collected: sum(r => r.actual_collected),
        system_sales: sum(r => r.system_sales == null ? 0 : r.system_sales),
        variance: sum(r => r.variance == null ? 0 : r.variance),
        variance_measured: rows.filter(r => r.variance != null).length,
        electric: sum(r => r.electric), expenses: sum(r => r.expenses),
        sessions: rows.reduce((t, r) => t + r.sessions, 0),
        unpaid_machine_ids: rows.filter(r => r.balance > 0.005).map(r => r.machine_id),
        rows,
      };
    });

    const tsum = f => f2(groups.reduce((t, g) => t + f(g), 0));
    return {
      month, groups, pending,
      mode: isRange ? 'range' : 'month',
      from: isRange ? period.from : null,
      to: isRange ? period.to : null,
      // Spelled out because the same column name means two different things — a screen showing
      // a range must not imply these payouts settle the period.
      paid_basis: isRange ? 'payouts whose cash moved inside the selected dates'
                          : 'payouts that settle this month, whenever the cash moved',
      totals: {
        machines: groups.reduce((t, g) => t + g.machines, 0),
        collected: groups.reduce((t, g) => t + g.collected, 0),
        uncollected: groups.reduce((t, g) => t + g.uncollected, 0),
        overdue_2m: groups.reduce((t, g) => t + g.overdue_2m, 0),
        coins: tsum(g => g.coins), due: tsum(g => g.due),
        paid: tsum(g => g.paid), balance: tsum(g => g.balance),
        revenue: tsum(g => g.revenue), coins_out: tsum(g => g.coins_out),
        actual_collected: tsum(g => g.actual_collected),
        system_sales: tsum(g => g.system_sales), variance: tsum(g => g.variance),
        variance_measured: groups.reduce((t, g) => t + g.variance_measured, 0),
        electric: tsum(g => g.electric), expenses: tsum(g => g.expenses),
        sessions: groups.reduce((t, g) => t + g.sessions, 0),
        pending: pending.length,
      },
    };
  }
}

router.get('/monthly', (req, res) => {
  try {
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : localMonthStr();
    const months = monthOptions();
    if (!months.some(o => o.ym === month)) months.unshift({ ym: month, has_data: false });
    res.json({ ...monthlyView(month), months });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Month x group matrix — every month that has collections, every group, in one grid.
// Rows are months (newest first), columns are groups. Payouts are joined on the payout
// date's month, not the collection's, because that is when the money actually left.
router.get('/sales-by-month', (req, res) => {
  try {
    const rows = db.prepare(`SELECT COALESCE(m.group_name,'(unassigned)') g,
        strftime('%Y-%m', COALESCE(s.end_time,s.start_time)) ym,
        COUNT(s.id) sessions, COALESCE(SUM(s.coins_in),0) coins,
        COALESCE(SUM(s.coins_in * COALESCE(m.partner_share_pct,0) / 100.0),0) share
      FROM vendo_sessions s JOIN vendo_machines m ON m.id=s.machine_id
      WHERE ym IS NOT NULL GROUP BY g, ym`).all();
    const pay = db.prepare(`SELECT COALESCE(m.group_name,'(unassigned)') g,
        strftime('%Y-%m', p.date) ym, COALESCE(SUM(p.amount),0) amt
      FROM vendo_payouts p LEFT JOIN vendo_machines m ON m.id=p.machine_id
      WHERE ym IS NOT NULL GROUP BY g, ym`).all();

    const months = [...new Set([...rows.map(r => r.ym), ...pay.map(r => r.ym)])].sort().reverse();
    const groups = [...new Set([
      ...db.prepare(`SELECT COALESCE(group_name,'(unassigned)') g FROM vendo_machines`).all().map(r => r.g),
      ...rows.map(r => r.g), ...pay.map(r => r.g),
    ])].sort();

    const machines = db.prepare(`SELECT COALESCE(group_name,'(unassigned)') g, COUNT(*) n
      FROM vendo_machines GROUP BY g`).all();
    const cell = (g, ym) => {
      const r = rows.find(x => x.g === g && x.ym === ym) || { sessions: 0, coins: 0, share: 0 };
      const p = pay.find(x => x.g === g && x.ym === ym) || { amt: 0 };
      return { sessions: r.sessions, coins: f2(r.coins), share: f2(r.share), payouts: f2(p.amt) };
    };
    const sum = (arr, f) => f2(arr.reduce((s, x) => s + f(x), 0));

    const grid = months.map(ym => {
      const cells = groups.map(g => ({ group: g, ...cell(g, ym) }));
      return {
        month: ym, cells,
        total: {
          sessions: cells.reduce((s, c) => s + c.sessions, 0),
          coins: sum(cells, c => c.coins), share: sum(cells, c => c.share),
          payouts: sum(cells, c => c.payouts),
        },
      };
    });

    res.json({
      months, grid,
      groups: groups.map(g => ({
        group: g,
        machines: (machines.find(r => r.g === g) || { n: 0 }).n,
        coins: sum(rows.filter(r => r.g === g), r => r.coins),
        share: sum(rows.filter(r => r.g === g), r => r.share),
        payouts: sum(pay.filter(r => r.g === g), r => r.amt),
      })),
      totals: {
        coins: sum(rows, r => r.coins), share: sum(rows, r => r.share),
        payouts: sum(pay, r => r.amt),
        sessions: rows.reduce((s, r) => s + r.sessions, 0),
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Seller (per-machine) payouts for one collection round — who was paid, and how much.
router.get('/payouts-by-seller', (req, res) => {
  try {
    const log = /^\d{4}-\d{2}-\d{2}$/.test(req.query.log || '') ? req.query.log : null;
    const params = []; let where = '';
    if (log) { where = 'WHERE p.date=?'; params.push(log); }
    const rows = db.prepare(`SELECT p.id, p.date, p.amount, p.collected_by, p.notes,
        m.id AS machine_id, m.name AS machine, m.location, COALESCE(m.group_name,'(unassigned)') group_name,
        m.partner_name, m.partner_share_pct
      FROM vendo_payouts p LEFT JOIN vendo_machines m ON m.id=p.machine_id
      ${where} ORDER BY p.date DESC, p.id DESC LIMIT 500`).all(...params);
    res.json(rows.map(r => ({ ...r, amount: f2(r.amount) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Admin: analytics (peak hours, ARPU, session length, coin-vs-cashless) ──────
router.get('/analytics', (req, res) => {
  try {
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : localMonthStr();
    const ev = db.prepare("SELECT machine_id, mac, php, minutes, source, created_at FROM vendo_coin_events WHERE strftime('%Y-%m',created_at)=?").all(month);
    const hourly = Array.from({ length: 24 }, (_, h) => ({ hour: h, php: 0, events: 0 }));
    const source = {};
    for (const e of ev) {
      const h = parseInt((e.created_at || '').slice(11, 13), 10) || 0;
      hourly[h].php = +(hourly[h].php + (e.php || 0)).toFixed(2); hourly[h].events++;
      const s = e.source || 'coin'; source[s] = +((source[s] || 0) + (e.php || 0)).toFixed(2);
    }
    const byMachine = db.prepare(`SELECT e.machine_id, m.name, COALESCE(SUM(e.php),0) php, COUNT(DISTINCT e.mac) users, COUNT(*) events
      FROM vendo_coin_events e JOIN vendo_machines m ON m.id=e.machine_id
      WHERE strftime('%Y-%m',e.created_at)=? GROUP BY e.machine_id ORDER BY php DESC`).all(month)
      .map(r => ({ ...r, arpu: r.users ? +(r.php / r.users).toFixed(2) : 0 }));
    const buckets = [{ label: '<15m', max: 15 }, { label: '15–30m', max: 30 }, { label: '30–60m', max: 60 }, { label: '1–3h', max: 180 }, { label: '3h+', max: Infinity }];
    const dist = buckets.map(b => ({ label: b.label, count: 0 }));
    for (const s of db.prepare("SELECT seconds_purchased FROM vendo_hotspot_sessions WHERE strftime('%Y-%m',created_at)=?").all(month)) {
      const mins = (s.seconds_purchased || 0) / 60;
      let i = buckets.findIndex(b => mins < b.max); if (i < 0) i = dist.length - 1;
      dist[i].count++;
    }
    res.json({ month, hourly, source, byMachine, dist,
      totals: { php: +ev.reduce((a, e) => a + (e.php || 0), 0).toFixed(2), events: ev.length, users: new Set(ev.map(e => e.mac)).size } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


/* ── Sync the vendo MACHINE REGISTER from Kitifi ───────────────────────────────────
 * Lifted from scripts/sync-vendo-from-kitifi.js. Matches by MAC; ADD (new) / UPDATE (fill
 * gaps) / ADOPT (Kitifi row → an existing MAC-less record, unique name) / SWAP (same name,
 * new MAC, old MAC gone = replaced controller). Never deletes; new machines get NO partner
 * and 0% share; never overwrites survey_lat/lng. Preview by default; apply=true writes. */
async function kitifiRegLogin(cfg) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 15000);
  try {
    const r = await fetch(cfg.base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: cfg.user, password: cfg.pass }), redirect: 'manual', signal: ac.signal });
    const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')].filter(Boolean);
    const cookie = sc.map(c => String(c).split(';')[0]).join('; ');
    let body = null; try { body = await r.json(); } catch (_) {}
    if (!(r.status < 400 && cookie && !(body && body.status === false))) throw new Error('Kitifi login failed (HTTP ' + r.status + ')');
    return cookie;
  } finally { clearTimeout(t); }
}
async function kitifiRegFetch(cfg, cookie) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 30000);
  try {
    const p = new URLSearchParams();
    p.set('page', cfg.context); p.set('draw', '1'); p.set('start', '0'); p.set('length', '2000');
    p.set('search[value]', ''); p.set('order[0][column]', '0'); p.set('order[0][dir]', 'asc');
    const r = await fetch(cfg.base + '/api/pages/home.php', { method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest', Cookie: cookie, Referer: cfg.base + '/?home=' + cfg.context },
      body: p, signal: ac.signal });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (_) {}
    if (!json || !Array.isArray(json.data)) throw new Error('Kitifi returned no parsable rows (HTTP ' + r.status + ')');
    const strip = s => String(s == null ? '' : s).replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();
    const num = v => { const nn = parseFloat(v); return isFinite(nn) && Math.abs(nn) > 0.0001 ? nn : null; };
    const rows = [];
    for (const row of json.data) {
      const mac = strip(row.mac); const macClean = /^[0-9A-Fa-f:]{17}$/.test(mac) ? mac.toUpperCase() : null;
      rows.push({ name: strip(row.name) || strip(row.server) || null, mac: macClean, location: strip(row.location) || null, gps_lat: num(row.latitude), gps_lng: num(row.longitude) });
    }
    return { rows, total: json.iTotalRecords || json.recordsTotal || rows.length };
  } finally { clearTimeout(t); }
}
const registerMac = value => {
  const raw = String(value || '').toUpperCase().replace(/[^0-9A-F]/g, '');
  return raw.length === 12 ? raw : '';
};
const storedRegisterMac = value => {
  const raw = registerMac(value);
  return raw ? raw.match(/.{2}/g).join(':') : null;
};
const registerName = value => String(value || '').trim().replace(/\s+/g, ' ').toUpperCase();
const pushMap = (map, key, value) => { if (!key) return; const list = map.get(key) || []; list.push(value); map.set(key, list); };

async function machineImportSource(source) {
  if (source === 'monitoring') {
    const rows = db.prepare(`SELECT id network_device_id,name,mac,ip,area location,gps_lat,gps_lng,enabled,status
      FROM network_devices WHERE type='vendo' ORDER BY id`).all();
    return { rows, total: rows.length, partial: false };
  }
  const setting = (k, d) => { try { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r && r.value != null ? r.value : d; } catch (_) { return d; } };
  const cfg = { base: String(setting('kitifi_url', '') || '').replace(/\/+$/, ''), user: setting('kitifi_user', ''), pass: setting('kitifi_pass', ''), context: setting('kitifi_context', 'vendo') };
  if (!cfg.base || !cfg.user || !cfg.pass) { const e = new Error('Kitifi is not configured (set the URL / user / password under Monitoring → Kitifi)'); e.code = 400; throw e; }
  const cookie = await kitifiRegLogin(cfg);
  const fetched = await kitifiRegFetch(cfg, cookie);
  const devices = db.prepare("SELECT id,name,mac FROM network_devices WHERE type='vendo'").all();
  const deviceByMac = new Map(), deviceByName = new Map();
  for (const d of devices) { pushMap(deviceByMac, registerMac(d.mac), d); pushMap(deviceByName, registerName(d.name), d); }
  const rows = fetched.rows.map(r => {
    const macMatches = deviceByMac.get(registerMac(r.mac)) || [], nameMatches = deviceByName.get(registerName(r.name)) || [];
    const matches = [...new Map([...macMatches, ...nameMatches].map(d => [d.id, d])).values()];
    return { ...r, network_device_id: matches.length === 1 ? matches[0].id : null };
  });
  return { rows, total: fetched.total, partial: !!(fetched.total && rows.length < fetched.total) };
}

/* Unified Monitoring/Kitifi register import. Identity order is monitoring-device ID → canonical
 * MAC → normalized name. Ambiguous names, conflicting MACs and repeated source rows are reported
 * and skipped; they never create another register row. Preview and apply run the same classifier. */
async function syncMachineRegister(opts = {}) {
  const apply = !!opts.apply, names = !!opts.names, source = String(opts.source || 'monitoring').toLowerCase();
  if (!['monitoring', 'kitifi'].includes(source)) { const e = new Error('Source must be monitoring or kitifi'); e.code = 400; throw e; }
  const fetched = await machineImportSource(source), rawRows = fetched.rows || [];
  const existing = db.prepare('SELECT * FROM vendo_machines').all();
  const byDevice = new Map(), byMac = new Map(), byName = new Map();
  for (const m of existing) {
    pushMap(byDevice, m.network_device_id == null ? '' : String(m.network_device_id), m);
    pushMap(byMac, registerMac(m.mac), m); pushMap(byName, registerName(m.name), m);
  }

  // Collapse duplicate rows from the source before matching the register. Both MAC and name are
  // checked so two monitored rows with the same display name cannot create two business machines.
  const sourceDuplicates = [], rows = [], seenDevices = new Set(), seenMacs = new Set(), seenNames = new Set();
  for (const raw of rawRows) {
    const row = { ...raw, name: String(raw.name || '').trim() || null, mac: storedRegisterMac(raw.mac) };
    const deviceKey = row.network_device_id == null ? '' : String(row.network_device_id), macKey = registerMac(row.mac), nameKey = registerName(row.name);
    const reason = (deviceKey && seenDevices.has(deviceKey)) ? 'same monitoring device'
      : (macKey && seenMacs.has(macKey)) ? 'same MAC' : (nameKey && seenNames.has(nameKey)) ? 'same name' : null;
    if (reason) { sourceDuplicates.push({ name: row.name, mac: row.mac, network_device_id: row.network_device_id || null, reason }); continue; }
    if (!deviceKey && !macKey && !nameKey) { sourceDuplicates.push({ name: null, mac: null, network_device_id: null, reason: 'no usable identity' }); continue; }
    if (deviceKey) seenDevices.add(deviceKey); if (macKey) seenMacs.add(macKey); if (nameKey) seenNames.add(nameKey);
    rows.push(row);
  }

  const toAdd = [], toUpdate = [], adoptions = [], matched = [], conflicts = [];
  for (const row of rows) {
    const deviceMatches = row.network_device_id == null ? [] : (byDevice.get(String(row.network_device_id)) || []);
    const macMatches = registerMac(row.mac) ? (byMac.get(registerMac(row.mac)) || []) : [];
    const nameMatches = registerName(row.name) ? (byName.get(registerName(row.name)) || []) : [];
    const strongMatches = [...new Map([...deviceMatches, ...macMatches].map(m => [m.id, m])).values()];
    const candidates = strongMatches.length ? strongMatches : [...new Map(nameMatches.map(m => [m.id, m])).values()];
    if (candidates.length > 1) {
      conflicts.push({ name: row.name, mac: row.mac, reason: 'matches multiple existing Vendo records', existing_ids: candidates.map(m => m.id) });
      continue;
    }
    const machine = candidates[0] || null;
    if (!machine) { toAdd.push(row); continue; }
    const oldMac = registerMac(machine.mac), newMac = registerMac(row.mac);
    if (oldMac && newMac && oldMac !== newMac && nameMatches.some(m => m.id === machine.id) && !deviceMatches.length && !macMatches.length) {
      conflicts.push({ name: row.name, mac: row.mac, reason: 'same name but different MAC', existing_ids: [machine.id] });
      continue;
    }
    const changes = {};
    if (row.network_device_id != null && machine.network_device_id == null) changes.network_device_id = row.network_device_id;
    if (newMac && !oldMac) changes.mac = storedRegisterMac(row.mac);
    if (names && row.name && row.name !== machine.name) changes.name = row.name;
    const posMissing = machine.gps_lat == null || machine.gps_lng == null;
    if (row.gps_lat != null && row.gps_lng != null && (posMissing || machine.gps_approx)) {
      changes.gps_lat = row.gps_lat; changes.gps_lng = row.gps_lng; changes.gps_approx = 0;
    }
    if (row.location && !String(machine.location || '').trim()) changes.location = row.location;
    const item = { m: machine, r: row, changes };
    if (!oldMac && newMac && nameMatches.some(m => m.id === machine.id)) adoptions.push(item);
    else if (Object.keys(changes).length) toUpdate.push(item);
    else matched.push({ id: machine.id, name: machine.name, mac: machine.mac, network_device_id: machine.network_device_id || null });
  }

  let applied = null;
  if (apply) {
    const today = localDateStr(), sourceLabel = source === 'kitifi' ? 'Kitifi' : 'Network Monitoring';
    const ins = db.prepare(`INSERT INTO vendo_machines
      (name,mac,network_device_id,location,gps_lat,gps_lng,gps_approx,group_name,partner_share_pct,status,notes)
      VALUES (?,?,?,?,?,?,?,NULL,0,?,?)`);
    let added = 0, updated = 0, adopted = 0;
    db.transaction(() => {
      for (const row of toAdd) {
        ins.run(row.name || ('Vendo ' + (row.mac || row.network_device_id || 'machine')), row.mac, row.network_device_id || null,
          row.location || null, row.gps_lat ?? null, row.gps_lng ?? null, row.gps_lat != null && row.gps_lng != null ? 0 : 1,
          row.enabled === 0 ? 'inactive' : 'active', 'created from ' + sourceLabel + ' ' + today + ' — set group, partner and share');
        added++;
      }
      for (const item of [...toUpdate, ...adoptions]) {
        const keys = Object.keys(item.changes);
        if (!keys.length) continue;
        db.prepare('UPDATE vendo_machines SET ' + keys.map(k => k + '=?').join(', ') + ' WHERE id=?')
          .run(...keys.map(k => item.changes[k]), item.m.id);
        if (adoptions.includes(item)) adopted++; else updated++;
      }
    })();
    applied = { added, updated, adopted, skipped_duplicates: sourceDuplicates.length + conflicts.length };
  }

  const sourceMacs = new Set(rows.map(r => registerMac(r.mac)).filter(Boolean));
  const absent = existing.filter(m => registerMac(m.mac) && !sourceMacs.has(registerMac(m.mac))).map(m => ({ id: m.id, name: m.name }));
  const duplicateGroups = map => [...map.entries()].filter(([, list]) => list.length > 1)
    .map(([identity, list]) => ({ identity, ids: list.map(m => m.id), names: list.map(m => m.name) }));
  return {
    apply, source, names, fetched: rawRows.length, total: fetched.total || rawRows.length, partial: !!fetched.partial,
    with_mac: rawRows.filter(r => registerMac(r.mac)).length,
    register: apply ? db.prepare('SELECT COUNT(*) c FROM vendo_machines').get().c : existing.length,
    add: toAdd.map(r => ({ mac: r.mac, name: r.name, location: r.location, network_device_id: r.network_device_id || null })),
    update: toUpdate.map(u => ({ id: u.m.id, name: u.m.name, changes: Object.keys(u.changes) })),
    adopt: adoptions.map(a => ({ id: a.m.id, name: a.m.name, mac: a.r.mac, group: a.m.group_name, partner: a.m.partner_name })),
    matched, conflicts, source_duplicates: sourceDuplicates, existing_duplicates: {
      names: duplicateGroups(byName), macs: duplicateGroups(byMac),
    },
    swap: [], absent, applied,
  };
}
const syncRegisterFromKitifi = opts => syncMachineRegister({ ...(opts || {}), source: 'kitifi' });
router.syncMachineRegister = syncMachineRegister;
router.syncRegisterFromKitifi = syncRegisterFromKitifi;
router.post('/import-machines', async (req, res) => {
  try { const b = req.body || {}; res.json({ ok: true, ...(await syncMachineRegister({ source: b.source, apply: !!b.apply, names: !!b.names })) }); }
  catch (e) { res.status(e.code || 500).json({ error: e.message }); }
});
// Backward-compatible endpoint for existing Kitifi buttons/scripts.
router.post('/sync-from-kitifi', async (req, res) => {
  try { const b = req.body || {}; res.json({ ok: true, ...(await syncRegisterFromKitifi({ apply: !!b.apply, names: !!b.names })) }); }
  catch (e) { res.status(e.code || 500).json({ error: e.message }); }
});

module.exports = router;
