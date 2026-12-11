'use strict';
/* ─────────────────────────────────────────────────────────────────────────────
 * Watchdog — checks the things that fail SILENTLY.
 *
 * Every existing monitor watches the network. Nothing watched the machinery that carries the
 * warnings, and it showed:
 *
 *   - The SMS gateway returned 502 for SEVEN DAYS (14–20 July). 115 messages died after 8
 *     retries each: ticket dispatches, SLA alerts, pre-shift notices. In the same window the
 *     system logged 217 network events and not one of them was about SMS. A message that fails
 *     and gives up is invisible: nothing reads the outbox looking for a pattern.
 *
 *   - Seven jobs sat waiting for a technician while the only person clocked in was an employee
 *     marked inactive, so dispatch correctly refused to use them. The sweep says so every five
 *     minutes — into a scheduler log nobody reads.
 *
 * Each check answers a question an operator would want asked on their behalf, and returns a
 * plain sentence. Anything alarming is raised through the same alert path the jobs already use,
 * so it lands in team chat rather than a log file.
 * ────────────────────────────────────────────────────────────────────────────── */
const db = require('../db/database');
const { inventoryValuation } = require('./inventory-valuation');

const setting = (k, d) => {
  try { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r && r.value != null && r.value !== '' ? r.value : d; }
  catch (_) { return d; }
};
const num = (k, d) => { const v = parseFloat(setting(k, d)); return isFinite(v) ? v : d; };

/* SMS gateway health. Rate over a window, not a single failure: one bad send is a bad number,
 * a sustained rate is a broken gateway. Needs a floor on volume too — 1 failure out of 2
 * messages is 50% and means nothing. */
function checkSms() {
  const hours = num('watchdog_sms_hours', 6);
  const minSent = num('watchdog_sms_min', 5);
  const pct = num('watchdog_sms_pct', 25);
  let r;
  try {
    r = db.prepare(`SELECT
        SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) failed,
        COUNT(*) total
      FROM sms_outbox WHERE datetime(created_at) >= datetime('now','localtime','-' || ? || ' hours')`).get(hours);
  } catch (e) { return { ok: true, msg: 'SMS: outbox unavailable (' + e.message + ')' }; }
  const total = r.total || 0, failed = r.failed || 0;
  if (total < minSent) return { ok: true, msg: `SMS: only ${total} message(s) in ${hours}h — too few to judge` };
  const rate = Math.round(failed * 100 / total);
  if (rate >= pct) {
    return { ok: false, key: 'sms_gateway',
      msg: `SMS gateway looks broken: ${failed} of ${total} messages failed in the last ${hours}h (${rate}%). Customers and staff are not receiving notifications.` };
  }
  return { ok: true, msg: `SMS: ${failed}/${total} failed in ${hours}h (${rate}%)` };
}

/* Dispatch health. Jobs waiting is normal; jobs waiting with NOBODY assignable is a stall that
 * resolves only when a person happens to clock in. Uses the same predicate as the assigner, so
 * it can never disagree with the thing it is reporting on. */
function checkDispatch() {
  let techs, waiting;
  try {
    techs = db.prepare(`SELECT COUNT(*) n FROM employees e
      WHERE COALESCE(e.status,'active')='active'
        AND (e.is_technician=1 OR LOWER(COALESCE(e.position,'')) LIKE '%tech%')
        AND e.on_duty=1`).get().n;
    waiting = db.prepare(`SELECT COUNT(*) n FROM tickets t
      WHERE t.assigned_employee_id IS NULL AND t.status NOT IN ('completed','cancelled')`).get().n;
  } catch (e) { return { ok: true, msg: 'dispatch: unavailable (' + e.message + ')' }; }
  if (waiting && !techs) {
    return { ok: false, key: 'dispatch_stall',
      msg: `${waiting} job(s) are waiting and no assignable technician is on duty. Nothing will be dispatched until someone active clocks in.` };
  }
  return { ok: true, msg: `dispatch: ${waiting} unassigned, ${techs} technician(s) on duty` };
}

/* An inactive employee who is clocked in. Contradictory rather than merely untidy: they hold a
 * duty flag that the roster says should not exist, they are excluded from dispatch, and their
 * presence makes it look like someone is covering when nobody is. */
function checkRoster() {
  let rows;
  try {
    rows = db.prepare(`SELECT name FROM employees
      WHERE COALESCE(on_duty,0)=1 AND COALESCE(status,'active')<>'active'`).all();
  } catch (e) { return { ok: true, msg: 'roster: unavailable (' + e.message + ')' }; }
  if (rows.length) {
    return { ok: false, key: 'roster_conflict',
      msg: `${rows.length} inactive employee(s) are marked on duty (${rows.map(r => r.name).join(', ')}). They cannot be assigned work, so the roster looks covered when it is not.` };
  }
  return { ok: true, msg: 'roster: no inactive staff on duty' };
}

/* Stock on the books vs the complete inventory subledger. `inventory.quantity` covers warehouse
 * stock; technician custody and unconsumed project-site materials remain company-owned after
 * leaving the warehouse and must be included too. Any remaining gap is reported, never silently
 * posted, because the offsetting account is an accounting decision. */
function checkInventoryLedger() {
  let led = 0, reg = 0, valuation;
  try {
    const a = db.prepare("SELECT id FROM accounts WHERE code='1200'").get();
    if (!a) return { ok: true, msg: 'inventory ledger: no Inventory account (1200) in the chart' };
    led = db.prepare('SELECT ROUND(SUM(COALESCE(debit,0))-SUM(COALESCE(credit,0)),2) b FROM journal_lines WHERE account_id=?').get(a.id).b || 0;
    valuation = inventoryValuation(db);
    reg = valuation.total;
  } catch (e) { return { ok: true, msg: 'inventory ledger: unavailable (' + e.message + ')' }; }
  const gap = +(reg - led).toFixed(2);
  const tol = num('watchdog_inventory_gap', 10000);
  const peso = v => '₱' + Number(v).toLocaleString('en-PH', { minimumFractionDigits: 2 });
  if (Math.abs(gap) >= tol) {
    return { ok: false, key: 'inventory_gap', gap, ledger: led, register: reg,
      valuation,
      msg: `Inventory on the books (${peso(led)}) does not match company-owned stock (${peso(reg)}) — a gap of ${peso(gap)}. `
        + (gap > 0 ? 'The balance sheet understates inventory by that much.' : 'The balance sheet overstates inventory by that much.') };
  }
  return { ok: true, gap, ledger: led, register: reg, valuation,
    msg: `inventory ledger: within ${peso(tol)} (gap ${peso(gap)}; warehouse ${peso(valuation.warehouse)}, technician custody ${peso(valuation.technician)}, project sites ${peso(valuation.project)})` };
}

/* Fixed assets on the register vs on the balance sheet, and depreciation charged against
 * assets that were never capitalised. The second is the dangerous one: depreciating an asset the
 * books do not contain manufactures a loss out of nothing, and it had already produced
 * ₱150,559.08 of expense against 3 capitalised assets out of 153. */
function checkFixedAssets() {
  const peso = v => '₱' + Number(v || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 });
  try {
    const reg = db.prepare("SELECT COUNT(*) n, ROUND(SUM(COALESCE(cost,0)),2) v FROM fixed_assets WHERE COALESCE(status,'active')='active'").get();
    const cap = db.prepare(`SELECT COUNT(*) n FROM fixed_assets f
      WHERE COALESCE(f.status,'active')='active'
        AND EXISTS (SELECT 1 FROM journal_entries e WHERE e.reference = 'asset:' || f.id)`).get().n;
    const uncap = (reg.n || 0) - cap;
    // Depreciation standing against assets that are not on the books.
    const orphanDep = db.prepare(`SELECT ROUND(SUM(COALESCE(l.debit,0)),2) v FROM journal_lines l
      JOIN journal_entries e ON e.id = l.entry_id
      JOIN accounts a ON a.id = l.account_id
      WHERE a.code='5900' AND e.reference LIKE 'depr:%'
        AND NOT EXISTS (SELECT 1 FROM journal_entries c
                        WHERE c.reference = 'asset:' || CAST(substr(e.reference, 6, instr(substr(e.reference,6),':')-1) AS TEXT))`).get().v || 0;
    if (orphanDep > 1) {
      return { ok: false, key: 'depreciation_orphan', uncapitalized: uncap,
        msg: `${peso(orphanDep)} of depreciation has been charged against assets that were never capitalised (${uncap} of ${reg.n} assets are not on the balance sheet). That understates profit and overstates accumulated depreciation.` };
    }
    if (uncap > 0) {
      return { ok: false, key: 'assets_uncapitalized', uncapitalized: uncap,
        msg: `${uncap} of ${reg.n} fixed assets are not on the balance sheet. They are not being depreciated (correctly), but the assets are missing from your accounts.` };
    }
    return { ok: true, msg: `fixed assets: all ${reg.n} capitalised (${peso(reg.v)})` };
  } catch (e) { return { ok: true, msg: 'fixed assets: unavailable (' + e.message + ')' }; }
}

function checkOperations() {
  try {
    const failing = db.prepare(`SELECT component, message, consecutive_failures FROM ops_health
      WHERE consecutive_failures >= 3 ORDER BY consecutive_failures DESC`).all();
    if (failing.length) return { ok: false, key: 'operations_failure',
      msg: failing.map(r => `${r.component} failed ${r.consecutive_failures} times (${r.message || 'no detail'})`).join('; ') };
    const backup = db.prepare("SELECT last_success_at FROM ops_health WHERE component='backup'").get();
    if (backup && backup.last_success_at) {
      const age = db.prepare("SELECT (julianday('now','localtime')-julianday(?))*24 hours").get(backup.last_success_at).hours;
      if (age > 30) return { ok: false, key: 'backup_stale', msg: `Automatic backup has not succeeded for ${Math.round(age)} hours.` };
    }
    const watched = db.prepare('SELECT COUNT(*) n FROM ops_health').get().n;
    return { ok: true, msg: `operations: ${watched} component(s) tracked, no repeated failures` };
  } catch (e) { return { ok: true, msg: 'operations: health data unavailable (' + e.message + ')' }; }
}

const CHECKS = [
  ['sms', checkSms], ['dispatch', checkDispatch], ['roster', checkRoster],
  ['inventory', checkInventoryLedger], ['fixed_assets', checkFixedAssets], ['operations', checkOperations],
];

/* Run everything. `alert` is injected rather than imported so this stays testable and does not
 * reach back into server.js. Returns a one-line summary for the scheduler UI. */
function run(alert) {
  const results = {};
  const problems = [];
  for (const [name, fn] of CHECKS) {
    let r;
    try { r = fn(); } catch (e) { r = { ok: true, msg: name + ': check failed (' + e.message + ')' }; }
    results[name] = r;
    if (!r.ok) {
      problems.push(r.msg);
      if (typeof alert === 'function') { try { alert(r.key || name, r.msg); } catch (_) {} }
    }
  }
  const summary = problems.length
    ? `${problems.length} problem(s): ` + problems.map(p => p.split(/[.:—]/)[0]).join(' · ')
    : 'all clear — ' + CHECKS.map(([n]) => results[n].msg).join(' · ');
  return { ok: !problems.length, problems, results, summary };
}

module.exports = { run, checkSms, checkDispatch, checkRoster, checkInventoryLedger, checkFixedAssets, checkOperations };
