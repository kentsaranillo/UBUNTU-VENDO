'use strict';
/* ───────────────────────────────────────────────────────────────────────────────
 * Health & Improvement Engine — approval-gated operational improvement (v3).
 *
 * A closed loop: OBSERVE the system → DIAGNOSE findings with evidence → auto-REMEDY a small
 * whitelist of safe, reversible, idempotent, non-customer-facing fixes → RECOMMEND everything
 * else for a human → MEASURE its own outcomes across runs so recurring/systemic issues rise.
 *
 * HARD BOUNDARY: this never touches money, never messages customers, never edits code. It only
 * auto-acts on the three remedies below, each reversible and logged; all else is proposal-only.
 * Master kill switch: setting `improve_enabled` ('1' on / '0' off). It defaults OFF on a fresh
 * install. Per-remedy: `improve_fix_<key>`. Manual remedies require an expiring preview and an
 * explicit selection in the API; this module never edits application code or deploys itself.
 * ─────────────────────────────────────────────────────────────────────────────── */
const db = require('../db/database');
const crossModule = require('./improve-detectors');

const getS = (k, d) => { try { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return (r && r.value != null && r.value !== '') ? r.value : d; } catch (_) { return d; } };
const enabled = () => getS('improve_enabled', '0') === '1';
const fixOn = key => getS('improve_fix_' + key, '1') === '1';   // per-remedy toggle, default on
const nowStr = () => require('./dates').localDateTimeStr();
const tickets = () => require('../routes/tickets');

// ── persistence: one row per run, JSON blobs, for outcome-tracking + recurrence ─────
(function migrate() {
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS improve_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ran_at TEXT DEFAULT (datetime('now','localtime')),
      applied INTEGER DEFAULT 0,
      metrics_json TEXT, findings_json TEXT, actions_json TEXT);
      CREATE TABLE IF NOT EXISTS improve_finding_state (
        key TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','acknowledged','muted')),
        note TEXT,
        mute_until TEXT,
        updated_by TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE INDEX IF NOT EXISTS ix_improve_runs_date ON improve_runs(ran_at DESC);`);
    const cols = new Set(db.prepare('PRAGMA table_info(improve_runs)').all().map(r => r.name));
    for (const [name, type] of [
      ['trigger', 'TEXT'], ['duration_ms', 'INTEGER'], ['success', 'INTEGER DEFAULT 1'],
      ['error', 'TEXT'], ['actor', 'TEXT'], ['detector_errors_json', 'TEXT'],
    ]) if (!cols.has(name)) { try { db.exec(`ALTER TABLE improve_runs ADD COLUMN ${name} ${type}`); } catch (_) {} }
  } catch (_) {}
})();

// ── metrics: the numbers the loop watches move over time ────────────────────────────
function collectMetrics() {
  const one = (sql, ...a) => { try { return db.prepare(sql).get(...a).n; } catch (_) { return null; } };
  return {
    open:        one("SELECT COUNT(*) n FROM tickets WHERE status IN ('new','assigned','ongoing')"),
    unassigned:  one("SELECT COUNT(*) n FROM tickets WHERE assigned_employee_id IS NULL AND status IN ('new','assigned','ongoing')"),
    sla_overdue: one("SELECT COUNT(*) n FROM tickets WHERE status IN ('new','assigned','ongoing') AND sla_due IS NOT NULL AND sla_due < datetime('now','localtime')"),
    auto_open:   one("SELECT COUNT(*) n FROM tickets WHERE source IN ('auto-offline','auto-device','auto-outage') AND status IN ('new','assigned','ongoing')"),
    ghosts:      one("SELECT COUNT(*) n FROM employees WHERE COALESCE(status,'active')<>'active' AND COALESCE(on_duty,0)=1"),
    assignable:  one("SELECT COUNT(*) n FROM employees WHERE on_duty=1 AND COALESCE(status,'active')='active' AND (COALESCE(is_technician,0)=1 OR LOWER(COALESCE(position,'')) LIKE '%tech%')"),
    // billing/accounting metrics (detect-only) — tracked so outcomes are visible over time
    free_clients: one("SELECT COUNT(*) n FROM clients WHERE status='active' AND is_free=1"),
    trial_diff:  (() => { try { const t = db.prepare('SELECT ROUND(SUM(COALESCE(debit,0))-SUM(COALESCE(credit,0)),2) n FROM journal_lines').get(); return t.n; } catch (_) { return null; } })(),
    vendo_down:  one("SELECT COUNT(*) n FROM network_devices WHERE enabled=1 AND type='vendo' AND status='down'"),
    core_down:   one("SELECT COUNT(*) n FROM network_devices WHERE enabled=1 AND type IN ('olt','uplink') AND status='down'"),
    follow_up_due: one("SELECT COUNT(*) n FROM tickets WHERE status IN ('new','assigned','ongoing') AND follow_up_at IS NOT NULL AND datetime(follow_up_at)<=datetime('now','localtime')"),
    qa_pending: one("SELECT COUNT(*) n FROM tickets WHERE status='completed' AND COALESCE(NULLIF(qa_status,''),'pending')='pending' AND completed_at>=datetime('now','localtime','-30 days')"),
    missing_root_cause: one("SELECT COUNT(*) n FROM tickets WHERE status='completed' AND completed_at>=datetime('now','localtime','-30 days') AND COALESCE(NULLIF(TRIM(root_cause),''),'')=''"),
  };
}

/* ── DETECTORS ──────────────────────────────────────────────────────────────────────
 * Each returns a finding {key, severity, title, count, evidence, action, autofix} or null.
 * autofix=true means a whitelisted remedy exists; false means propose-only. */
const SUPPORT_DETECTORS = [
  function ghostOnDuty() {
    const rows = db.prepare("SELECT name FROM employees WHERE COALESCE(status,'active')<>'active' AND COALESCE(on_duty,0)=1").all();
    if (!rows.length) return null;
    return { key: 'ghost_on_duty', severity: 'high', title: 'Inactive employee(s) marked on duty', count: rows.length,
      evidence: rows.map(r => r.name).join(', '), action: 'Clear the duty flag (they cannot be assigned).', autofix: true };
  },
  function reconnectedOffline() {
    // open auto-offline tickets — candidates to auto-close if the client is back online
    const n = db.prepare("SELECT COUNT(*) n FROM tickets WHERE source='auto-offline' AND status IN ('new','assigned','ongoing')").get().n;
    if (!n) return null;
    return { key: 'reconnected_open_offline', severity: 'medium', title: 'Auto-offline tickets open', count: n,
      evidence: n + ' client-offline tickets the system opened', action: 'Auto-close any whose client has reconnected (silent, only if untouched).', autofix: true };
  },
  function recoveredDevice() {
    const n = db.prepare("SELECT COUNT(*) n FROM tickets t WHERE t.source='auto-device' AND t.status IN ('new','assigned','ongoing') AND EXISTS (SELECT 1 FROM network_devices d WHERE d.id=t.target_id AND d.status='up')").get().n;
    if (!n) return null;
    return { key: 'recovered_device_ticket', severity: 'medium', title: 'Device-down tickets whose device is back UP', count: n,
      evidence: n + ' auto-device tickets with the device already reachable again', action: 'Auto-close (silent, only if untouched).', autofix: true };
  },
  function dispatchStall() {
    const waiting = db.prepare("SELECT COUNT(*) n FROM tickets WHERE assigned_employee_id IS NULL AND status IN ('new','assigned','ongoing')").get().n;
    const techs = db.prepare("SELECT COUNT(*) n FROM employees WHERE on_duty=1 AND COALESCE(status,'active')='active' AND (COALESCE(is_technician,0)=1 OR LOWER(COALESCE(position,'')) LIKE '%tech%')").get().n;
    if (!waiting || techs) return null;
    return { key: 'dispatch_stall', severity: 'high', title: 'Dispatch stalled — no assignable technician on duty', count: waiting,
      evidence: waiting + ' unassigned job(s), 0 active techs on duty', action: 'Clock in an active technician; auto-assign will then distribute. (No safe auto-fix — needs a person.)', autofix: false };
  },
  function slaOverdue() {
    const n = db.prepare("SELECT COUNT(*) n FROM tickets WHERE status IN ('new','assigned','ongoing') AND sla_due IS NOT NULL AND sla_due < datetime('now','localtime')").get().n;
    if (!n) return null;
    return { key: 'sla_overdue', severity: 'high', title: 'Tickets past SLA', count: n,
      evidence: n + ' open ticket(s) past their SLA due time', action: 'Escalate priority / re-notify the assignee or owner.', autofix: false };
  },
  function staleOpen() {
    const n = db.prepare("SELECT COUNT(*) n FROM tickets WHERE status IN ('new','assigned','ongoing') AND created_at < datetime('now','localtime','-72 hours')").get().n;
    if (!n) return null;
    return { key: 'stale_open', severity: 'medium', title: 'Tickets open > 72h', count: n,
      evidence: n + ' ticket(s) open more than 3 days', action: 'Review — resolve, reassign, or cancel stale tickets.', autofix: false };
  },
  function csatDead() {
    const m = db.prepare("SELECT COUNT(*) done, SUM(CASE WHEN rating IS NOT NULL THEN 1 ELSE 0 END) rated FROM tickets WHERE status='completed' AND completed_at >= datetime('now','localtime','-30 days')").get();
    if (!m.done || m.done < 20 || (m.rated || 0) > 0) return null;   // only flag a real, totally-dead loop
    return { key: 'csat_dead', severity: 'low', title: 'CSAT loop producing no ratings', count: m.done,
      evidence: m.done + ' tickets resolved in 30d, 0 rated', action: 'Auto-send an SMS rating request on completion and surface the score.', autofix: false };
  },
  function followUpDue() {
    const n = db.prepare("SELECT COUNT(*) n FROM tickets WHERE status IN ('new','assigned','ongoing') AND follow_up_at IS NOT NULL AND datetime(follow_up_at)<=datetime('now','localtime')").get().n;
    if (!n) return null;
    return { key: 'follow_up_due', severity: 'medium', title: 'Customer follow-ups are due', count: n,
      evidence: n + ' open case(s) have reached their scheduled follow-up time', action: 'Open Support Action Center and contact or update each customer.', autofix: false };
  },
  function qaPending() {
    const n = db.prepare("SELECT COUNT(*) n FROM tickets WHERE status='completed' AND COALESCE(NULLIF(qa_status,''),'pending')='pending' AND completed_at>=datetime('now','localtime','-30 days')").get().n;
    if (!n) return null;
    return { key: 'qa_pending', severity: 'low', title: 'Completed cases waiting for QA', count: n,
      evidence: n + ' completion(s) in the last 30 days have not been quality-reviewed', action: 'Review resolution quality in Support QA; send deficient work back for rework.', autofix: false };
  },
  function rootCauseMissing() {
    const n = db.prepare("SELECT COUNT(*) n FROM tickets WHERE status='completed' AND completed_at>=datetime('now','localtime','-30 days') AND COALESCE(NULLIF(TRIM(root_cause),''),'')=''").get().n;
    if (!n) return null;
    return { key: 'root_cause_missing', severity: 'low', title: 'Resolved cases missing root cause', count: n,
      evidence: n + ' completion(s) in the last 30 days have no classified root cause', action: 'Classify root cause so repeat failures and preventive work can be measured.', autofix: false };
  },
];

/* ── BILLING / ACCOUNTING DETECTORS ─────────────────────────────────────────────────
 * DETECT-ONLY, always. The engine never posts to the ledger, never edits money — anything
 * touching the books is surfaced for a human (and their accountant) to decide, because a
 * journal entry has tax consequences. autofix is false for every one of these, by design. */
const money = v => '₱' + Number(v || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 });
const wd = () => require('./watchdog');

const BILLING_DETECTORS = [
  function trialBalance() {
    const t = db.prepare('SELECT ROUND(SUM(COALESCE(debit,0)),2) d, ROUND(SUM(COALESCE(credit,0)),2) c FROM journal_lines').get();
    const diff = Math.round(((t.d || 0) - (t.c || 0)) * 100) / 100;
    if (Math.abs(diff) < 0.01) return null;
    return { key: 'trial_balance', severity: 'high', title: 'Trial balance does not reconcile', count: 1,
      evidence: 'debits ' + money(t.d) + ' vs credits ' + money(t.c) + ' (off by ' + money(diff) + ')',
      action: 'Find the unbalanced entry — every journal entry must post equal debits and credits.', autofix: false };
  },
  function inventoryGap() {
    let r; try { r = wd().checkInventoryLedger(); } catch (_) { return null; }
    if (!r || r.ok) return null;
    return { key: 'inventory_ledger_gap', severity: 'medium', title: 'Inventory ledger ≠ stock register', count: 1,
      evidence: 'ledger ' + money(r.ledger) + ' vs register ' + money(r.register) + ' (gap ' + money(r.gap) + ')',
      action: 'Reconcile — run the inventory true-up, or catalogue the missing opening stock to equity.', autofix: false };
  },
  function fixedAssets() {
    let r; try { r = wd().checkFixedAssets(); } catch (_) { return null; }
    if (!r || r.ok) return null;
    return { key: r.key || 'fixed_assets', severity: 'high', title: 'Fixed assets not on the balance sheet', count: r.uncapitalized || 1,
      evidence: r.msg || 'assets carry depreciation but were never capitalised',
      action: 'Capitalise them (Dr Plant / Cr the funding source) so depreciation has a base — has tax consequences, review with your accountant.', autofix: false };
  },
  function freeClients() {
    const r = db.prepare("SELECT COUNT(*) n, ROUND(SUM(COALESCE(monthly_amount,0)),2) amt FROM clients WHERE status='active' AND is_free=1").get();
    if (!r.n) return null;
    return { key: 'free_client_bleed', severity: 'medium', title: 'Active clients billed ₱0 (free)', count: r.n,
      evidence: r.n + ' active client(s) at ₱0 — ' + money(r.amt) + '/mo of foregone revenue',
      action: 'Review the free list: convert legitimate accounts to paid, or confirm each comp is intended.', autofix: false };
  },
  function companyTaxProfile() {
    let tin = '', addr = '';
    try { const c = require('./company'); const g = c.get ? c.get() : c; tin = String(g.tin || '').trim(); addr = String(g.address || '').trim(); } catch (_) { return null; }
    const missing = []; if (!tin) missing.push('TIN'); if (!addr) missing.push('address');
    if (!missing.length) return null;
    return { key: 'company_tax_profile', severity: 'medium', title: 'Company tax profile incomplete', count: missing.length,
      evidence: 'missing: ' + missing.join(', ') + ' — blocks BIR forms (2307/2316) and compliant invoices',
      action: 'Fill in the company ' + missing.join(' & ') + ' in Company Profile.', autofix: false };
  },
];

/* ── NETWORK / VENDO DETECTORS ───────────────────────────────────────────────────────
 * Detect-only. Infra/vendo faults surface for a human; anything money-adjacent (uncollected
 * coins) is reported, never auto-acted. (Recovered-device ticket auto-close lives in the
 * SUPPORT remedies, keyed off these same signals.) */
const NETWORK_DETECTORS = [
  function coreInfraDown() {
    const rows = db.prepare("SELECT name FROM network_devices WHERE enabled=1 AND type IN ('olt','uplink') AND status='down'").all();
    if (!rows.length) return null;
    return { key: 'core_infra_down', severity: 'high', title: 'Core infrastructure down (OLT/uplink)', count: rows.length,
      evidence: rows.map(r => r.name).join(', ') + ' unreachable — this is our network, not a subscriber line',
      action: 'Dispatch to the core site now; every client behind it is offline.', autofix: false };
  },
  function kitifiSyncStale() {
    const row = db.prepare("SELECT MAX(vendo_seen_at) m, COUNT(*) c FROM network_devices WHERE type='vendo' AND vendo_seen_at IS NOT NULL").get();
    if (!row.c || !row.m) return null;                       // no heartbeats on file → nothing to judge
    let age; try { age = db.prepare("SELECT CAST((julianday('now','localtime') - julianday(?)) * 1440 AS INTEGER) a").get(row.m).a; } catch (_) { return null; }
    if (age == null || age < 60) return null;                // sync runs every 5 min; 60 min = clearly stuck
    return { key: 'kitifi_sync_stale', severity: 'high', title: 'Kitifi heartbeat stale — vendo liveness blind', count: 1,
      evidence: 'freshest machine check-in was ' + age + ' min ago (sync runs every 5 min) — vendo up/down can no longer be trusted',
      action: 'Check the "Kitifi Vendo Sync" job and that the Kitifi panel is reachable; the per-machine heartbeat is what drives vendo up/down.', autofix: false };
  },
  function vendoFleetDown() {
    const total = db.prepare("SELECT COUNT(*) n FROM network_devices WHERE enabled=1 AND type='vendo' AND status='down'").get().n;
    if (!total) return null;
    const off = db.prepare("SELECT COUNT(*) n FROM network_devices WHERE enabled=1 AND type='vendo' AND status='down' AND (mac IS NULL OR mac='')").get().n;
    return { key: 'vendo_fleet_down', severity: 'medium', title: 'Vendo machines offline', count: total,
      evidence: total + ' vendo down (' + (total - off) + ' on Kitifi, ' + off + ' off-Kitifi/EDRES router-pinged)',
      action: 'Field-check any down for days; off-Kitifi machines have no heartbeat, so confirm power/hardware on site.', autofix: false };
  },
  function collectionsUntracked() {
    let coll, earning = 0;
    try { coll = db.prepare('SELECT COUNT(*) n FROM vendo_collections').get().n; } catch (_) { return null; }
    try { earning = db.prepare('SELECT COUNT(*) n FROM vendo_machines WHERE COALESCE(kitifi_counter,0)>0').get().n; } catch (_) {}
    if (coll > 0 || !earning) return null;                   // collections ARE logged, or nothing earning
    return { key: 'collections_untracked', severity: 'medium', title: 'Vendo collections not being logged', count: earning,
      evidence: '0 collection records while ' + earning + ' machine(s) show coins — no System-vs-Actual reconciliation, field cash is unaudited',
      action: 'Log each coin pickup in the collections tracker so earnings reconcile against the counter.', autofix: false };
  },
];

/* ── REMEDIES (whitelist) — safe, reversible, idempotent, silent, non-financial ──────── */
const REMEDIES = {
  ghost_on_duty() {
    const names = db.prepare("SELECT name FROM employees WHERE COALESCE(status,'active')<>'active' AND COALESCE(on_duty,0)=1").all().map(r => r.name);
    const r = db.prepare("UPDATE employees SET on_duty=0, duty_started_at=NULL WHERE COALESCE(status,'active')<>'active' AND COALESCE(on_duty,0)=1").run();
    return { fixed: r.changes, detail: names.join(', ') };
  },
  // Auto-close client-offline tickets whose PPPoE session is active again. Uses the router's own
  // active list as the source of truth; noteReconnected() → autoCloseOnRecovery() is silent and
  // only closes system-opened, untouched tickets. Router read is best-effort.
  async reconnected_open_offline() {
    const open = db.prepare("SELECT DISTINCT t.client_id, c.pppoe_username FROM tickets t JOIN clients c ON c.id=t.client_id WHERE t.source='auto-offline' AND t.status IN ('new','assigned','ongoing') AND c.pppoe_username IS NOT NULL").all();
    if (!open.length) return { fixed: 0 };
    let onlineUsers = null;
    try {
      const { withRestClient } = require('./routeros');
      const rt = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 AND (role IS NULL OR role!='vendo') ORDER BY id LIMIT 1").get();
      if (rt) await withRestClient({ host: rt.host, port: rt.port, username: rt.username, password: rt.password }, async cl => {
        onlineUsers = new Set((await cl.write('/ppp/active/print')).map(a => a.name));
      });
    } catch (_) { onlineUsers = null; }
    if (!onlineUsers) return { fixed: 0, detail: 'router unreachable — skipped (will retry next run)' };
    let fixed = 0;
    for (const o of open) if (onlineUsers.has(o.pppoe_username)) { try { fixed += tickets().noteReconnected(o.client_id) || 0; } catch (_) {} }
    return { fixed, detail: fixed + ' reconnected client ticket(s) auto-closed' };
  },
  recovered_device_ticket() {
    const rows = db.prepare("SELECT t.id FROM tickets t WHERE t.source='auto-device' AND t.status IN ('new','assigned','ongoing') AND EXISTS (SELECT 1 FROM network_devices d WHERE d.id=t.target_id AND d.status='up')").all();
    let fixed = 0;
    for (const t of rows) { try { fixed += tickets().noteOutageRestored(t.id) || 0; } catch (_) {} }
    return { fixed, detail: fixed + ' recovered-device ticket(s) auto-closed' };
  },
};

// Human playbooks enrich recommendations without granting the engine any new write authority.
// These steps are guidance for an assigned improvement plan; the linked module remains the
// system of record and a person performs every financial, customer, or infrastructure action.
const pb = (impact, effort, metric, steps) => ({ impact, effort, success_metric: metric, steps });
const PLAYBOOKS = {
  ghost_on_duty: pb('medium', 'low', 'Ghost on-duty count = 0', ['Review the inactive employee record', 'Clear the stale duty state', 'Confirm dispatch roster coverage']),
  reconnected_open_offline: pb('medium', 'low', 'Recovered client tickets = 0', ['Confirm PPPoE session is active', 'Close only untouched system-generated tickets', 'Verify no customer follow-up remains']),
  recovered_device_ticket: pb('medium', 'low', 'Recovered device tickets = 0', ['Confirm device is stable and reachable', 'Close the system-generated outage ticket', 'Watch for recurrence during the next scan']),
  dispatch_stall: pb('high', 'low', 'Unassigned jobs fall to 0', ['Clock in an available qualified technician', 'Assign the oldest urgent work first', 'Review shift coverage for the next 7 days']),
  sla_overdue: pb('high', 'medium', 'SLA overdue count = 0', ['Triage breached cases by customer impact', 'Assign an accountable owner and next action', 'Record customer updates and prevention']),
  stale_open: pb('medium', 'medium', 'No open ticket older than 72 hours', ['Validate whether work is still active', 'Resolve, reassign, or cancel with a reason', 'Classify recurring root causes']),
  csat_dead: pb('medium', 'medium', 'At least 20% of eligible completions rated', ['Verify rating requests are configured', 'Send requests only through the approved workflow', 'Review feedback themes monthly']),
  follow_up_due: pb('medium', 'low', 'Past-due follow-ups = 0', ['Open the Support Action Center', 'Contact or update each affected customer', 'Schedule the next explicit action']),
  qa_pending: pb('medium', 'medium', 'QA pending count = 0', ['Review evidence and resolution quality', 'Approve compliant completions', 'Return deficient work for documented rework']),
  root_cause_missing: pb('medium', 'medium', 'Root-cause completeness ≥ 95%', ['Review recently completed cases', 'Classify the actual failure mode', 'Record a preventive action for repeat causes']),
  trial_balance: pb('high', 'high', 'Trial balance difference = ₱0.00', ['Locate the first unbalanced journal entry', 'Prepare a reviewed correcting entry', 'Re-run trial balance and retain evidence']),
  inventory_ledger_gap: pb('high', 'high', 'Inventory ledger gap = ₱0.00', ['Compare warehouse, technician, and project custody', 'Identify missing opening stock or movements', 'Post a reviewed true-up and recount']),
  fixed_assets: pb('high', 'high', 'Register and balance-sheet asset counts agree', ['Reconcile the asset register to journal references', 'Validate cost, funding source, and useful life', 'Post reviewed capitalisation entries']),
  depreciation_orphan: pb('high', 'high', 'Orphan depreciation = ₱0.00', ['Identify depreciation without a capitalised base', 'Review historical entries with the accountant', 'Correct balances without duplicating expense']),
  assets_uncapitalized: pb('high', 'high', 'Uncapitalised active assets = 0', ['Validate ownership and acquisition evidence', 'Assign correct asset accounts and useful lives', 'Capitalise through reviewed journal entries']),
  free_client_bleed: pb('medium', 'medium', 'Every free account has an approved reason', ['Review the active free-account list', 'Convert unintended accounts to a valid plan', 'Document approved complimentary service']),
  company_tax_profile: pb('high', 'low', 'Required company tax fields complete', ['Confirm legal name, address, and TIN', 'Update Company Profile', 'Preview BIR reports and invoice identity']),
  core_infra_down: pb('high', 'high', 'All enabled core devices are UP', ['Confirm the alarm from an independent path', 'Dispatch to the affected core site', 'Record cause, restoration, and prevention']),
  kitifi_sync_stale: pb('high', 'medium', 'Freshest heartbeat age < 15 minutes', ['Check the Kitifi sync scheduler result', 'Verify credentials and panel reachability', 'Confirm machine heartbeats resume']),
  vendo_fleet_down: pb('medium', 'medium', 'Enabled vendo-down count = 0', ['Rank machines by downtime and revenue impact', 'Check power, router, and coin hardware', 'Record field repair and recovery time']),
  collections_untracked: pb('high', 'medium', 'Every earning machine has reconciled collections', ['Log each physical coin pickup', 'Compare actual cash to machine counters', 'Investigate and approve every variance']),
};
Object.assign(PLAYBOOKS, crossModule.EXTRA_PLAYBOOKS);

const FINDING_TARGETS = {
  ghost_on_duty: 'payroll', reconnected_open_offline: 'tickets', recovered_device_ticket: 'tickets',
  dispatch_stall: 'tickets', sla_overdue: 'tickets', stale_open: 'tickets', csat_dead: 'tickets',
  follow_up_due: 'tickets', qa_pending: 'tickets', root_cause_missing: 'tickets',
  trial_balance: 'accounting', inventory_ledger_gap: 'inventory', fixed_assets: 'accounting',
  depreciation_orphan: 'accounting', assets_uncapitalized: 'accounting', free_client_bleed: 'clients',
  company_tax_profile: 'company', core_infra_down: 'monitoring', kitifi_sync_stale: 'monitoring',
  vendo_fleet_down: 'monitoring', collections_untracked: 'vendo',
};
Object.assign(FINDING_TARGETS, crossModule.EXTRA_TARGETS);
const KNOWN_FINDING_KEYS = new Set(Object.keys(FINDING_TARGETS));
const CORE_KEY_MODULE = {
  ghost_on_duty: 'payroll', reconnected_open_offline: 'support', recovered_device_ticket: 'support',
  dispatch_stall: 'support', sla_overdue: 'support', stale_open: 'support', csat_dead: 'support',
  follow_up_due: 'support', qa_pending: 'support', root_cause_missing: 'support',
  trial_balance: 'accounting', inventory_ledger_gap: 'inventory', fixed_assets: 'accounting',
  depreciation_orphan: 'accounting', assets_uncapitalized: 'accounting', free_client_bleed: 'billing',
  company_tax_profile: 'accounting', core_infra_down: 'network', kitifi_sync_stale: 'network',
  vendo_fleet_down: 'vendo', collections_untracked: 'vendo',
};
const safeJson = (raw, fallback) => { try { return JSON.parse(raw); } catch (_) { return fallback; } };

// Recurrence uses recorded operational runs only. Opening the page is a read-only scan and can
// no longer manufacture a recurrence streak merely by pressing Refresh.
function recurrence(key) {
  try {
    const rows = db.prepare('SELECT findings_json FROM improve_runs WHERE COALESCE(success,1)=1 ORDER BY id DESC LIMIT 20').all();
    let streak = 0;
    for (const r of rows) { const fs = safeJson(r.findings_json || '[]', []); if (fs.some(f => f.key === key)) streak++; else break; }
    return streak;
  } catch (_) { return 0; }
}

function stateFor(key) {
  try {
    const s = db.prepare('SELECT status,note,mute_until,updated_by,updated_at FROM improve_finding_state WHERE key=?').get(key);
    if (!s) return { status: 'open', note: null, mute_until: null };
    if (s.status === 'muted' && s.mute_until) {
      const active = db.prepare("SELECT datetime(?) > datetime('now','localtime') active").get(s.mute_until).active;
      if (!active) return { ...s, status: 'open', mute_until: null };
    }
    return s;
  } catch (_) { return { status: 'open', note: null, mute_until: null }; }
}

function activePlanFor(key) {
  try {
    return db.prepare(`SELECT id,status,priority,owner,due_at FROM improve_work_items
      WHERE finding_key=? AND archived_at IS NULL AND status NOT IN ('done','dismissed') ORDER BY id DESC LIMIT 1`).get(key) || null;
  } catch (_) { return null; }
}

function detectorRegistry() {
  return [
    ...SUPPORT_DETECTORS.map(fn => ({ domain: 'support', module: 'support', fn })),
    ...BILLING_DETECTORS.map(fn => ({ domain: 'finance', module: 'accounting', fn })),
    ...NETWORK_DETECTORS.map(fn => ({ domain: 'platform', module: 'network', fn })),
    ...crossModule.DETECTORS,
  ];
}

function detect() {
  const findings = [], detectorErrors = [];
  for (const d of detectorRegistry()) {
    try {
      const f = d.fn();
      if (!f) continue;
      f.domain = f.domain || d.domain;
      f.module = f.module || CORE_KEY_MODULE[f.key] || d.module || 'operations';
      f.recurring = recurrence(f.key);
      f.state = stateFor(f.key);
      f.target = FINDING_TARGETS[f.key] || null;
      f.playbook = PLAYBOOKS[f.key] || pb(f.severity || 'medium', 'medium', 'Finding no longer detected', [f.action || 'Review and resolve the finding']);
      f.plan = activePlanFor(f.key);
      findings.push(f);
    } catch (e) {
      detectorErrors.push({ domain: d.domain, module: d.module || 'operations', detector: d.fn.name || 'anonymous', error: String(e.message || e).slice(0, 300) });
    }
  }
  return { findings, detectorErrors };
}

function previousFindings() {
  try {
    const row = db.prepare('SELECT findings_json FROM improve_runs WHERE COALESCE(success,1)=1 ORDER BY id DESC LIMIT 1').get();
    return row ? safeJson(row.findings_json || '[]', []) : null;
  } catch (_) { return null; }
}

function riskProfile(findings) {
  const weights = { high: 14, medium: 7, low: 3 };
  const domains = {};
  let raw = 0;
  for (const f of findings || []) {
    const amount = Math.max(1, Number(f.count) || 1);
    const points = (weights[f.severity] || 3) * (1 + Math.min(2, Math.log2(amount)))
      + Math.min(8, Number(f.recurring) || 0);
    raw += points;
    domains[f.domain || 'other'] = Math.round((domains[f.domain || 'other'] || 0) + points);
  }
  const score = Math.min(100, Math.round(raw));
  const level = score >= 70 ? 'critical' : score >= 45 ? 'high' : score >= 20 ? 'watch' : score ? 'low' : 'healthy';
  const grade = score >= 70 ? 'D' : score >= 45 ? 'C' : score >= 20 ? 'B' : 'A';
  return { score, level, grade, domains };
}

function findingPoints(f) {
  const weights = { high: 14, medium: 7, low: 3 };
  const amount = Math.max(1, Number(f.count) || 1);
  return (weights[f.severity] || 3) * (1 + Math.min(2, Math.log2(amount)))
    + Math.min(8, Number(f.recurring) || 0);
}

// Module coverage distinguishes "no issue detected" from "no detector exists". The catalog is
// deliberately stable and operator-facing; adding a module requires both a detector and a catalog
// entry so the dashboard cannot silently imply coverage it does not have.
function coverageProfile(findings, detectorErrors) {
  const registry = detectorRegistry();
  const detectorCounts = new Map(), errorCounts = new Map();
  for (const d of registry) detectorCounts.set(d.module || 'operations', (detectorCounts.get(d.module || 'operations') || 0) + 1);
  for (const e of detectorErrors || []) errorCounts.set(e.module || 'operations', (errorCounts.get(e.module || 'operations') || 0) + 1);
  const modules = crossModule.MODULE_CATALOG.map(meta => {
    const active = (findings || []).filter(f => f.module === meta.key);
    const risk = Math.round(active.reduce((sum, f) => sum + findingPoints(f), 0));
    const errors = errorCounts.get(meta.key) || 0;
    const status = errors ? 'degraded' : active.some(f => f.severity === 'high') ? 'critical' : active.length ? 'watch' : 'healthy';
    return { ...meta, status, detector_count: detectorCounts.get(meta.key) || 0, detector_errors: errors,
      finding_count: active.length, high: active.filter(f => f.severity === 'high').length,
      risk_points: risk, top_finding: active.slice().sort((a, b) => findingPoints(b) - findingPoints(a))[0]?.title || null };
  });
  const summary = { total: modules.length, healthy: modules.filter(m => m.status === 'healthy').length,
    watch: modules.filter(m => m.status === 'watch').length, critical: modules.filter(m => m.status === 'critical').length,
    degraded: modules.filter(m => m.status === 'degraded').length,
    detectors: modules.reduce((sum, m) => sum + m.detector_count, 0) };
  return { summary, modules };
}

function rankedRecommendations(findings) {
  const severity = { high: 55, medium: 32, low: 16 }, impact = { high: 12, medium: 7, low: 3 }, effort = { low: 5, medium: 2, high: 0 };
  return (findings || []).map(f => {
    const count = Math.max(1, Number(f.count) || 1), playbook = f.playbook || {};
    const score = Math.min(100, Math.round((severity[f.severity] || 16) + Math.min(15, Math.log2(count + 1) * 4)
      + Math.min(10, (Number(f.recurring) || 0) * 2) + (impact[playbook.impact] || 3) + (effort[playbook.effort] || 0)));
    const priority = score >= 75 ? 'critical' : score >= 55 ? 'high' : score >= 35 ? 'medium' : 'low';
    const why = [f.severity + ' severity', count + ' affected', f.recurring ? 'recurring across ' + f.recurring + ' recorded run(s)' : 'currently active'];
    return { key: f.key, title: f.title, module: f.module, domain: f.domain, severity: f.severity,
      score, priority, count, why_now: why.join(' · '), target: f.target, impact: playbook.impact || 'medium',
      effort: playbook.effort || 'medium', success_metric: playbook.success_metric || 'Finding no longer detected', plan: f.plan || null };
  }).sort((a, b) => b.score - a.score || b.count - a.count || a.title.localeCompare(b.title))
    .map((r, index) => ({ rank: index + 1, ...r }));
}

function changeSet(current, previous) {
  if (!Array.isArray(previous)) return { baseline: true, new: [], resolved: [], worsened: [], improved: [] };
  const cur = new Map((current || []).map(f => [f.key, f]));
  const prev = new Map(previous.map(f => [f.key, f]));
  const out = { baseline: false, new: [], resolved: [], worsened: [], improved: [] };
  for (const [key, f] of cur) {
    if (!prev.has(key)) out.new.push({ key, title: f.title, count: f.count });
    else {
      const old = Number(prev.get(key).count) || 0, next = Number(f.count) || 0;
      if (next > old) out.worsened.push({ key, title: f.title, from: old, to: next });
      if (next < old) out.improved.push({ key, title: f.title, from: old, to: next });
    }
  }
  for (const [key, f] of prev) if (!cur.has(key)) out.resolved.push({ key, title: f.title, count: f.count });
  return out;
}

function previousMetrics() {
  try {
    const row = db.prepare('SELECT metrics_json FROM improve_runs WHERE COALESCE(success,1)=1 ORDER BY id DESC LIMIT 1').get();
    return row ? safeJson(row.metrics_json || 'null', null) : null;
  } catch (_) { return null; }
}

function persistRun(data) {
  try {
    const compactFindings = (data.findings || []).map(({ playbook, plan, ...finding }) => finding);
    db.prepare(`INSERT INTO improve_runs
      (ran_at,applied,metrics_json,findings_json,actions_json,trigger,duration_ms,success,error,actor,detector_errors_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      data.ran_at, data.applied ? 1 : 0, JSON.stringify(data.metrics || {}), JSON.stringify(compactFindings),
      JSON.stringify(data.actions || []), data.trigger, data.duration_ms, data.success ? 1 : 0,
      data.error || null, data.actor || null, JSON.stringify(data.detector_errors || []));
    db.prepare('DELETE FROM improve_runs WHERE id < (SELECT MAX(id)-500 FROM improve_runs)').run();
  } catch (_) { /* health tracking must never take down the app */ }
}

let running = false;
/* opts.apply executes the tiny remedy whitelist only when the master switch is enabled. For a
 * manual API call, routes/improve.js supplies keys from a one-use preview. Scheduler calls may
 * omit keys and apply all enabled whitelist entries. Only opts.persist=true creates history. */
async function run(opts = {}) {
  if (running) {
    const e = new Error('Self-Improve is already running. Try again shortly.'); e.status = 409; throw e;
  }
  running = true;
  const started = Date.now();
  const trigger = String(opts.trigger || 'scan').slice(0, 40);
  const actor = String(opts.actor || 'System').slice(0, 100);
  const shouldPersist = opts.persist === true;
  let before = {}, findings = [], detectorErrors = [], actions = [];
  try {
    const requestedApply = !!opts.apply;
    const apply = requestedApply && enabled();
    const selected = Array.isArray(opts.keys) ? new Set(opts.keys) : null;
    before = collectMetrics();
    ({ findings, detectorErrors } = detect());
    const priorFindings = previousFindings();
    const risk = riskProfile(findings);
    const priorRisk = Array.isArray(priorFindings) ? riskProfile(priorFindings) : null;
    risk.delta = priorRisk ? risk.score - priorRisk.score : null;
    const changes = changeSet(findings, priorFindings);
    const coverage = coverageProfile(findings, detectorErrors);
    const recommendations = rankedRecommendations(findings);

    // Fail closed on a partial scan: an automatic remedy never runs while any detector failed.
    if (apply && detectorErrors.length === 0) {
      for (const f of findings) {
        if (!f.autofix || !REMEDIES[f.key] || (selected && !selected.has(f.key))) continue;
        if (!fixOn(f.key)) { actions.push({ key: f.key, fixed: 0, skipped: 'remedy_disabled' }); continue; }
        try {
          const result = await REMEDIES[f.key]();
          actions.push({ key: f.key, fixed: 0, ...(result || {}) });
        } catch (e) { actions.push({ key: f.key, fixed: 0, error: String(e.message || e).slice(0, 300) }); }
      }
    }

    const after = apply ? collectMetrics() : before;
    const prev = previousMetrics();
    const delta = prev ? Object.fromEntries(Object.keys(after).map(k => [k, (after[k] ?? 0) - (prev[k] ?? 0)])) : null;
    const fixed = actions.reduce((sum, a) => sum + (Number(a.fixed) || 0), 0);
    const duration = Date.now() - started;
    const summary = 'Improve: ' + findings.length + ' finding(s) across ' + (coverage.summary.total - coverage.summary.healthy) + '/' + coverage.summary.total + ' module(s)'
      + (apply ? ', ' + fixed + ' safe fix(es) applied' : ', detect-only')
      + (detectorErrors.length ? ', ' + detectorErrors.length + ' detector error(s)' : '')
      + '; open ' + (after.open ?? '—') + ' (' + (after.unassigned ?? '—') + ' unassigned, ' + (after.sla_overdue ?? '—') + ' overdue), ' + (after.assignable ?? '—') + ' techs on duty';
    const report = { ok: true, success: true, applied: apply, enabled: enabled(), trigger, actor,
      duration_ms: duration, confidence: detectorErrors.length ? 'degraded' : 'healthy',
      detector_errors: detectorErrors, metrics: after, delta_vs_prev: delta, risk, changes, coverage, recommendations, findings, actions, summary };
    if (shouldPersist) persistRun({ ...report, ran_at: nowStr(), error: null });
    return report;
  } catch (e) {
    if (shouldPersist) persistRun({ ran_at: nowStr(), applied: !!opts.apply && enabled(), metrics: before,
      findings, actions, trigger, actor, duration_ms: Date.now() - started, success: false,
      error: String(e.message || e).slice(0, 500), detector_errors: detectorErrors });
    throw e;
  } finally { running = false; }
}

module.exports = { run, collectMetrics, detect, SUPPORT_DETECTORS, BILLING_DETECTORS, NETWORK_DETECTORS,
  REMEDIES, PLAYBOOKS, enabled, fixOn, KNOWN_FINDING_KEYS, FINDING_TARGETS, riskProfile, changeSet,
  coverageProfile, rankedRecommendations, MODULE_CATALOG: crossModule.MODULE_CATALOG };
