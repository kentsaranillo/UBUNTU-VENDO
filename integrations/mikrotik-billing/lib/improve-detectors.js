'use strict';
/* Cross-module, detect-only signals for Self-Improve.
 *
 * These detectors may read operational and financial records, but they never mutate them. A
 * finding becomes an improvement plan and must be resolved in the owning module through its
 * normal approval flow. Keep this file dependency-light so the engine remains a modular-monolith
 * feature rather than a second application hidden inside the application.
 */
const db = require('../db/database');

const money = value => '₱' + Number(value || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const finding = (key, severity, title, count, evidence, action) => ({
  key, severity, title, count: Number(count) || 1, evidence, action, autofix: false,
});
const signal = (domain, module, fn) => ({ domain, module, fn });
const pb = (impact, effort, metric, steps) => ({ impact, effort, success_metric: metric, steps });

let defaultAdminHash = null;
let defaultAdminResult = false;

const DETECTORS = [
  // Billing and payment assurance
  signal('revenue', 'billing', function overdueInvoices() {
    const r = db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(amount),0) amount FROM invoices
      WHERE LOWER(COALESCE(status,'')) IN ('unpaid','partial','pending','overdue')
        AND due_date IS NOT NULL AND date(due_date)<date('now','localtime')`).get();
    if (!r.n) return null;
    return finding('overdue_invoices', r.n >= 10 || r.amount >= 10000 ? 'high' : 'medium',
      'Past-due invoices need collection action', r.n,
      r.n + ' invoice(s), ' + money(r.amount) + ' past due',
      'Prioritize by age and value, contact the customer, and record the next collection action.');
  }),
  signal('revenue', 'payments', function staleGatewayPending() {
    const r = db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(amount),0) amount FROM gateway_transactions
      WHERE LOWER(COALESCE(status,'')) IN ('pending','awaiting_payment','processing')
        AND datetime(created_at)<datetime('now','localtime','-2 hours')`).get();
    if (!r.n) return null;
    return finding('stale_gateway_pending', 'medium', 'Online payments remain pending', r.n,
      r.n + ' transaction(s), ' + money(r.amount) + ', pending for more than 2 hours',
      'Poll the provider status, verify webhook delivery, and reconcile before collecting again.');
  }),
  signal('revenue', 'payments', function stalePaymentProofs() {
    const r = db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(amount),0) amount FROM payment_proofs
      WHERE LOWER(COALESCE(status,''))='pending' AND datetime(created_at)<datetime('now','localtime','-24 hours')`).get();
    if (!r.n) return null;
    return finding('stale_payment_proofs', 'medium', 'Manual payment proofs await review', r.n,
      r.n + ' proof(s), ' + money(r.amount) + ', waiting more than 24 hours',
      'Validate the bank reference and amount, then approve or reject with a documented reason.');
  }),

  // Accounting, collections, commissions and partner controls
  signal('finance', 'accounting', function bankReconciliationGap() {
    const r = db.prepare(`SELECT statement_date,difference FROM bank_reconciliations
      ORDER BY date(statement_date) DESC,id DESC LIMIT 1`).get();
    if (!r || Math.abs(Number(r.difference) || 0) < 0.01) return null;
    const gap = Math.abs(Number(r.difference) || 0);
    return finding('bank_reconciliation_gap', gap >= 1000 ? 'high' : 'medium', 'Latest bank reconciliation has a difference', 1,
      (r.statement_date || 'latest statement') + ' is off by ' + money(gap),
      'Match deposits, fees, transfers, and timing items; retain evidence for every reconciling item.');
  }),
  signal('finance', 'accounting', function priorPeriodOpen() {
    const month = db.prepare("SELECT strftime('%Y-%m',date('now','localtime','start of month','-1 month')) m").get().m;
    const activity = db.prepare("SELECT COUNT(*) n FROM journal_entries WHERE substr(date,1,7)=?").get(month).n;
    if (!activity) return null;
    const closed = db.prepare("SELECT 1 ok FROM accounting_periods WHERE month=? AND LOWER(COALESCE(status,''))='closed'").get(month);
    if (closed) return null;
    return finding('accounting_period_open', 'medium', 'Prior accounting month is not closed', 1,
      month + ' has ' + activity + ' journal entry/entries but no closed-period record',
      'Complete reconciliation and review, close the period, and document any approved late adjustment.');
  }),
  signal('finance', 'collections', function agentUnremittedCash() {
    const r = db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(balance),0) amount FROM (
      SELECT a.id,
        COALESCE((SELECT SUM(c.amount) FROM agent_collections c WHERE c.agent_id=a.id),0)
        - COALESCE((SELECT SUM(m.amount) FROM agent_remittances m WHERE m.agent_id=a.id),0) balance
      FROM collection_agents a
    ) x WHERE balance>0.009`).get();
    if (!r.n) return null;
    return finding('agent_unremitted_cash', r.amount >= 10000 ? 'high' : 'medium', 'Collection-agent cash is not fully remitted', r.n,
      r.n + ' agent balance(s), ' + money(r.amount) + ' collected but not recorded as remitted',
      'Count and receive the cash, post the remittance, and investigate any disputed variance.');
  }),
  signal('finance', 'commissions', function agedCommissions() {
    const r = db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(amount),0) amount FROM commissions
      WHERE LOWER(COALESCE(status,''))='earned' AND datetime(earned_at)<datetime('now','localtime','-30 days')`).get();
    if (!r.n) return null;
    return finding('aged_commissions', 'medium', 'Earned commissions are aging unpaid', r.n,
      r.n + ' commission(s), ' + money(r.amount) + ', older than 30 days',
      'Validate the payee and earning evidence, include approved amounts in the next payout cycle.');
  }),
  signal('finance', 'partners', function partnerPayoutBalance() {
    const r = db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(balance),0) amount FROM (
      SELECT p.id,
        COALESCE((SELECT SUM(d.amount) FROM partner_distributions d WHERE d.partner_id=p.id),0)
        - COALESCE((SELECT SUM(x.amount) FROM partner_payouts x WHERE x.partner_id=p.id),0) balance
      FROM partners p WHERE LOWER(COALESCE(p.status,'active'))='active'
    ) x WHERE balance>0.009`).get();
    if (!r.n) return null;
    return finding('partner_payout_balance', 'low', 'Partner distribution balances need review', r.n,
      r.n + ' partner balance(s), ' + money(r.amount) + ' distributed less recorded payouts',
      'Confirm locked distributions, prior advances, and payout evidence before recording settlement.');
  }),

  // Stock, procurement, custody and repair lifecycle
  signal('operations', 'inventory', function reorderNeeded() {
    const r = db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(CASE WHEN quantity<=0 THEN 1 ELSE 0 END),0) zeroed
      FROM inventory WHERE COALESCE(reorder_level,0)>0 AND COALESCE(quantity,0)<=reorder_level`).get();
    if (!r.n) return null;
    return finding('reorder_needed', r.zeroed ? 'high' : 'medium', 'Inventory reached reorder level', r.n,
      r.n + ' item(s) need replenishment; ' + r.zeroed + ' are at zero or below',
      'Validate demand and available stock, consolidate approved requests, and create purchase orders.');
  }),
  signal('operations', 'procurement', function stalePurchaseRequests() {
    const r = db.prepare(`SELECT COUNT(*) n FROM purchase_requests WHERE LOWER(COALESCE(status,''))='pending'
      AND datetime(created_at)<datetime('now','localtime','-7 days')`).get();
    if (!r.n) return null;
    return finding('stale_purchase_requests', 'medium', 'Purchase requests await approval', r.n,
      r.n + ' pending request(s) older than 7 days',
      'Approve, reject with a reason, or return incomplete requests to the requester.');
  }),
  signal('operations', 'procurement', function overduePurchaseOrders() {
    const r = db.prepare(`SELECT COUNT(*) n FROM purchase_orders WHERE expected_date IS NOT NULL
      AND date(expected_date)<date('now','localtime')
      AND LOWER(COALESCE(status,'')) NOT IN ('received','closed','cancelled')`).get();
    if (!r.n) return null;
    return finding('overdue_purchase_orders', 'medium', 'Purchase orders missed expected delivery', r.n,
      r.n + ' open order(s) past expected date',
      'Confirm supplier status, update the expected date, and escalate materials blocking field work.');
  }),
  signal('operations', 'assets', function staleRepairs() {
    const r = db.prepare(`SELECT COUNT(*) n FROM repairs WHERE LOWER(COALESCE(status,'')) NOT IN ('released','scrapped')
      AND datetime(received_at)<datetime('now','localtime','-14 days')`).get();
    if (!r.n) return null;
    return finding('stale_repairs', 'medium', 'Repairs remain open beyond 14 days', r.n,
      r.n + ' repair(s) still in the workshop',
      'Assign a technician and next action, obtain missing parts, or communicate an evidenced disposition.');
  }),
  signal('operations', 'assets', function staleWarrantyClaims() {
    const r = db.prepare(`SELECT COUNT(*) n FROM warranty_claims WHERE LOWER(COALESCE(status,'')) NOT IN ('closed','approved','rejected','resolved')
      AND datetime(created_at)<datetime('now','localtime','-30 days')`).get();
    if (!r.n) return null;
    return finding('stale_warranty_claims', 'low', 'Warranty claims are aging', r.n,
      r.n + ' claim(s) open more than 30 days',
      'Request supplier status and evidence, then close, escalate, or record replacement resolution.');
  }),
  signal('operations', 'inventory', function staleStockTake() {
    const r = db.prepare(`SELECT COUNT(*) n FROM stock_takes WHERE LOWER(COALESCE(status,''))='open'
      AND datetime(started_at)<datetime('now','localtime','-2 days')`).get();
    if (!r.n) return null;
    return finding('stale_stock_take', 'medium', 'Stock takes remain open', r.n,
      r.n + ' stock take(s) open more than 2 days; movements may weaken the count baseline',
      'Finish counting and review variances, or cancel and restart with a controlled movement window.');
  }),

  // Workforce and payroll controls
  signal('workforce', 'payroll', function pendingLeaveReview() {
    const r = db.prepare(`SELECT COUNT(*) n FROM leave_requests WHERE LOWER(COALESCE(status,''))='pending'
      AND datetime(created_at)<datetime('now','localtime','-2 days')`).get();
    if (!r.n) return null;
    return finding('pending_leave_review', 'medium', 'Leave applications await review', r.n,
      r.n + ' request(s) pending more than 2 days',
      'Approve or reject before scheduling and payroll cut-off; record the reviewer and reason.');
  }),
  signal('workforce', 'payroll', function pendingOtReview() {
    const r = db.prepare(`SELECT COUNT(*) n FROM ot_requests WHERE LOWER(COALESCE(status,''))='pending'
      AND date(date)<=date('now','localtime')`).get();
    if (!r.n) return null;
    return finding('pending_ot_review', 'medium', 'Overtime applications need payroll review', r.n,
      r.n + ' pending request(s) whose work date has arrived or passed',
      'Validate attendance and approval, then decide before the payroll period is approved.');
  }),
  signal('workforce', 'payroll', function payrollPastDue() {
    const r = db.prepare(`SELECT COUNT(*) n FROM payroll_periods WHERE pay_date IS NOT NULL
      AND date(pay_date)<date('now','localtime') AND LOWER(COALESCE(status,'')) NOT IN ('paid','locked')`).get();
    if (!r.n) return null;
    return finding('payroll_past_due', 'high', 'Payroll periods passed their pay date', r.n,
      r.n + ' payroll period(s) are not marked paid or locked',
      'Confirm approval, funding, and payout evidence; complete or correct the payroll workflow promptly.');
  }),
  signal('workforce', 'payroll', function attendanceMissingCheckout() {
    const r = db.prepare(`SELECT COUNT(*) n FROM attendance WHERE date(date)<date('now','localtime')
      AND date(date)>=date('now','localtime','-30 days') AND time_in IS NOT NULL AND TRIM(time_in)<>''
      AND (time_out IS NULL OR TRIM(time_out)='')`).get();
    if (!r.n) return null;
    return finding('attendance_missing_checkout', 'medium', 'Attendance records miss clock-out', r.n,
      r.n + ' record(s) in the last 30 days have time-in but no time-out',
      'Validate biometric evidence and approved corrections before payroll calculation.');
  }),

  // Project delivery and outside plant
  signal('delivery', 'projects', function overdueProjects() {
    const r = db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(COALESCE(budget,0)),0) budget FROM projects
      WHERE end_date IS NOT NULL AND date(end_date)<date('now','localtime')
      AND LOWER(COALESCE(status,'')) NOT IN ('completed','closed','cancelled')`).get();
    if (!r.n) return null;
    return finding('overdue_projects', 'medium', 'Projects are past target completion', r.n,
      r.n + ' project(s), ' + money(r.budget) + ' recorded budget, remain open past end date',
      'Reforecast the finish date, assign blockers, and update customer and material dependencies.');
  }),
  signal('delivery', 'fiber', function overdueConstruction() {
    const r = db.prepare(`SELECT COUNT(*) n FROM construction_projects WHERE target_date IS NOT NULL
      AND date(target_date)<date('now','localtime')
      AND LOWER(COALESCE(status,'')) NOT IN ('as_built','closed','cancelled')`).get();
    if (!r.n) return null;
    return finding('overdue_construction', 'high', 'Fiber construction is past target date', r.n,
      r.n + ' build project(s) are overdue',
      'Resolve permits, crew, materials, and as-built blockers; publish a realistic recovery date.');
  }),
  signal('delivery', 'fiber', function overdueConstructionTasks() {
    const r = db.prepare(`SELECT COUNT(*) n FROM construction_tasks WHERE due_date IS NOT NULL
      AND date(due_date)<date('now','localtime') AND LOWER(COALESCE(status,'')) NOT IN ('done','cancelled')`).get();
    if (!r.n) return null;
    return finding('overdue_construction_tasks', 'medium', 'Fiber construction tasks are overdue', r.n,
      r.n + ' task(s) missed due date',
      'Assign an owner, resolve the blocker, and update the parent project recovery plan.');
  }),
  signal('delivery', 'fiber', function failedOspReadings() {
    const r = db.prepare(`SELECT COUNT(*) n,MAX(measured_db-budget_db) worst FROM osp_readings
      WHERE measured_db IS NOT NULL AND budget_db IS NOT NULL AND measured_db>budget_db
        AND COALESCE(tested_at,created_at)>=datetime('now','localtime','-90 days')`).get();
    if (!r.n) return null;
    return finding('failed_osp_readings', 'high', 'Recent fiber tests exceed loss budget', r.n,
      r.n + ' reading(s) failed; worst over-budget loss is ' + Number(r.worst || 0).toFixed(2) + ' dB',
      'Inspect connectors, splices, bends, and splitters; repair and retain a passing retest.');
  }),
  signal('delivery', 'fiber', function fiberCapacityHotspots() {
    const r = db.prepare(`SELECT COUNT(*) n FROM osp_equipment WHERE COALESCE(capacity,0)>0
      AND (1.0*COALESCE(used,0)/capacity)>=0.9 AND LOWER(COALESCE(status,'installed'))<>'faulty'`).get();
    if (!r.n) return null;
    return finding('fiber_capacity_hotspots', 'medium', 'Fiber equipment is at least 90% utilized', r.n,
      r.n + ' OSP equipment point(s) have little or no spare capacity',
      'Forecast near-term activations and approve relief capacity before ports are exhausted.');
  }),

  // Point of sale and vendo field operations
  signal('operations', 'pos', function stalePosShift() {
    const r = db.prepare(`SELECT COUNT(*) n FROM pos_shifts WHERE LOWER(COALESCE(status,''))='open'
      AND datetime(opened_at)<datetime('now','localtime','-16 hours')`).get();
    if (!r.n) return null;
    return finding('stale_pos_shift', 'high', 'POS shifts remain open too long', r.n,
      r.n + ' shift(s) open more than 16 hours',
      'Count the drawer, close the shift under the correct cashier, and review any interrupted handover.');
  }),
  signal('finance', 'pos', function posCashVariance() {
    const r = db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(ABS(over_short)),0) amount FROM pos_shifts
      WHERE LOWER(COALESCE(status,''))='closed' AND closed_at>=datetime('now','localtime','-30 days')
        AND ABS(COALESCE(over_short,0))>=100`).get();
    if (!r.n) return null;
    return finding('pos_cash_variance', r.amount >= 1000 ? 'high' : 'medium', 'POS shifts have material cash variance', r.n,
      r.n + ' shift(s), ' + money(r.amount) + ' total absolute over/short in 30 days',
      'Recount, compare voids and payment methods, obtain cashier explanation, and approve the disposition.');
  }),
  signal('operations', 'vendo', function pendingVendoReviews() {
    const r = db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(COALESCE(coins_in,0)-COALESCE(coins_out,0)-COALESCE(expenses,0)),0) amount
      FROM vendo_sales_pending WHERE LOWER(COALESCE(status,''))='pending'
        AND datetime(COALESCE(submitted_at,datetime('now','localtime')))<datetime('now','localtime','-24 hours')`).get();
    if (!r.n) return null;
    return finding('pending_vendo_reviews', 'medium', 'Vendo collection reports await review', r.n,
      r.n + ' report(s), approximately ' + money(r.amount) + ', pending more than 24 hours',
      'Validate photo, GPS, counters, cash and partner split before approving or rejecting.');
  }),

  // Security, integrations and platform operations
  signal('governance', 'security', function defaultAdminPassword() {
    const row = db.prepare("SELECT password_hash FROM users WHERE LOWER(username)='admin' ORDER BY id LIMIT 1").get();
    if (!row) return null;
    if (row.password_hash !== defaultAdminHash) {
      defaultAdminHash = row.password_hash;
      defaultAdminResult = require('./auth').verifyPassword('admin123', row.password_hash);
    }
    if (!defaultAdminResult) return null;
    return finding('default_admin_password', 'high', 'Default administrator password is still active', 1,
      'The seeded admin account still accepts the documented installation password',
      'Change it immediately, review administrator accounts, and revoke existing sessions.');
  }),
  signal('governance', 'integrations', function missingWebhookVerification() {
    const settings = require('./settings');
    const missing = [];
    if (settings.get('PAYMONGO_SECRET_KEY') && !settings.get('PAYMONGO_WEBHOOK_SECRET')) missing.push('PayMongo signing secret');
    if (settings.get('XENDIT_API_KEY') && !settings.get('XENDIT_CALLBACK_TOKEN')) missing.push('Xendit callback token');
    if (settings.get('SMS_GATEWAY_URL') && !settings.get('SMS_GW_WEBHOOK_SECRET')) missing.push('SMS webhook signing key');
    if (!missing.length) return null;
    return finding('missing_webhook_verification', 'high', 'Configured integrations lack webhook verification', missing.length,
      'Missing: ' + missing.join(', '),
      'Add the provider-issued secret, send a signed test event, and confirm invalid signatures are rejected.');
  }),
  signal('platform', 'operations', function repeatedOpsFailure() {
    const rows = db.prepare(`SELECT component,consecutive_failures FROM ops_health
      WHERE COALESCE(consecutive_failures,0)>=3 ORDER BY consecutive_failures DESC,component LIMIT 8`).all();
    if (!rows.length) return null;
    return finding('ops_repeated_failure', 'high', 'Operational components are repeatedly failing', rows.length,
      rows.map(r => r.component + ' (' + r.consecutive_failures + ')').join(', '),
      'Open the component error, restore the dependency, run a controlled retry, and confirm the failure streak resets.');
  }),
  signal('platform', 'operations', function backupStale() {
    const row = db.prepare("SELECT last_success_at,status FROM ops_health WHERE component='backup'").get();
    if (!row || !row.last_success_at) return null;
    const r = db.prepare("SELECT (julianday('now','localtime')-julianday(?))*24 age").get(row.last_success_at);
    if (Number(r.age) <= 36) return null;
    return finding('backup_stale', 'high', 'Last successful backup is stale', 1,
      'No successful tracked backup for ' + Math.floor(Number(r.age)) + ' hours',
      'Run a backup, verify both SQLite and JSON artifacts, and test that the files can be inspected.');
  }),
  signal('platform', 'operations', function latestDeployFailed() {
    const row = db.prepare('SELECT status,error,started_at FROM deploy_log ORDER BY id DESC LIMIT 1').get();
    if (!row || !['failed','error'].includes(String(row.status || '').toLowerCase())) return null;
    return finding('latest_deploy_failed', 'high', 'Latest application update failed', 1,
      (row.started_at || 'latest update') + ': ' + String(row.error || 'deployment failed').slice(0, 180),
      'Review the failed step, protect database/config, correct the cause, and retry through the update workflow.');
  }),
  signal('platform', 'integrations', function smsDeliveryStuck() {
    const r = db.prepare(`SELECT COUNT(*) n FROM sms_outbox WHERE LOWER(COALESCE(status,'')) IN ('queued','failed')
      AND COALESCE(attempts,0)>=3 AND datetime(COALESCE(next_attempt_at,created_at))<=datetime('now','localtime')`).get();
    if (!r.n) return null;
    return finding('sms_delivery_stuck', 'medium', 'SMS messages exhausted repeated delivery attempts', r.n,
      r.n + ' queued/failed message(s) have at least 3 attempts',
      'Check phone gateway connectivity and credentials, then retry only after fixing the delivery cause.');
  }),
  signal('platform', 'network', function routerSyncErrors() {
    const r = db.prepare(`SELECT COUNT(*) n FROM mikrotik_sync_log WHERE created_at>=datetime('now','localtime','-24 hours')
      AND LOWER(COALESCE(status,'')) NOT IN ('ok','success','skipped')`).get();
    if (!r.n) return null;
    return finding('router_sync_errors', 'medium', 'MikroTik synchronization reported errors', r.n,
      r.n + ' unsuccessful sync event(s) in the last 24 hours',
      'Check router reachability and credentials, resolve the first error, then run a full sync and compare results.');
  }),
];

const EXTRA_TARGETS = {
  overdue_invoices: 'invoices', stale_gateway_pending: 'invoices', stale_payment_proofs: 'nonpay',
  bank_reconciliation_gap: 'accounting', accounting_period_open: 'accounting', agent_unremitted_cash: 'agents',
  aged_commissions: 'commissions', partner_payout_balance: 'partners', reorder_needed: 'inventory',
  stale_purchase_requests: 'inventory', overdue_purchase_orders: 'inventory', stale_repairs: 'inventory',
  stale_warranty_claims: 'inventory', stale_stock_take: 'inventory', pending_leave_review: 'payroll',
  pending_ot_review: 'payroll', payroll_past_due: 'payroll', attendance_missing_checkout: 'payroll',
  overdue_projects: 'fiber', overdue_construction: 'fiber', overdue_construction_tasks: 'fiber',
  failed_osp_readings: 'fiber', fiber_capacity_hotspots: 'fiber', stale_pos_shift: 'pos',
  pos_cash_variance: 'pos', pending_vendo_reviews: 'vendo', default_admin_password: 'users',
  missing_webhook_verification: 'integrations', ops_repeated_failure: 'scheduler', backup_stale: 'backup',
  latest_deploy_failed: 'updates', sms_delivery_stuck: 'messages', router_sync_errors: 'mikrotik',
};

const EXTRA_PLAYBOOKS = {
  overdue_invoices: pb('high','medium','Past-due invoice count and value trend down',['Rank debt by age and value','Record contact and next action','Escalate exceptions through approved collection policy']),
  stale_gateway_pending: pb('high','medium','No gateway transaction pending over 2 hours',['Check provider status by external reference','Verify signed webhook and polling health','Reconcile before creating a replacement charge']),
  stale_payment_proofs: pb('medium','low','No proof waits longer than 24 hours',['Validate bank reference and amount','Approve or reject with evidence','Check staffing and notification causes']),
  bank_reconciliation_gap: pb('high','high','Latest bank reconciliation difference = ₱0.00',['Match statement lines to system receipts','Classify timing and bank-fee items','Approve and retain reconciliation evidence']),
  accounting_period_open: pb('high','medium','Prior active month is closed',['Finish subledger and bank reconciliation','Review exceptions and trial balance','Close the period with accountable sign-off']),
  agent_unremitted_cash: pb('high','medium','Agent collection balance = ₱0.00',['Count cash with the agent','Record confirmed remittance','Investigate and approve every variance']),
  aged_commissions: pb('medium','medium','No earned commission remains unpaid over 30 days',['Validate payee and source transaction','Approve the payout batch','Record payment evidence and status']),
  partner_payout_balance: pb('medium','medium','All reviewed distributions are settled or explained',['Reconcile locked distributions to payouts','Confirm advances or offsets','Record approved payout or explanation']),
  reorder_needed: pb('high','medium','Critical items remain above reorder level',['Validate physical and reserved quantities','Prioritize service-impacting shortages','Raise approved consolidated purchase orders']),
  stale_purchase_requests: pb('medium','low','No purchase request waits over 7 days',['Check completeness and budget owner','Approve or reject with reason','Convert approved demand into an order']),
  overdue_purchase_orders: pb('high','medium','All open orders have current expected dates',['Contact the supplier','Update delivery and blocker status','Escalate materials affecting service or projects']),
  stale_repairs: pb('medium','medium','No active repair ages beyond 14 days',['Confirm diagnosis and technician','Resolve parts or approval blockers','Communicate and record final disposition']),
  stale_warranty_claims: pb('medium','medium','No open warranty claim ages beyond 30 days',['Collect serial and failure evidence','Escalate with supplier reference','Record replacement, rejection, or closure']),
  stale_stock_take: pb('high','medium','Every stock take closes within 2 days',['Freeze or control movements','Complete counts and recount variances','Post or cancel with accountable review']),
  pending_leave_review: pb('medium','low','Leave decisions complete before scheduling cutoff',['Check entitlement and team coverage','Approve or reject with reason','Confirm payroll and schedule reflect the decision']),
  pending_ot_review: pb('medium','low','No worked overtime remains pending at payroll cutoff',['Match request to attendance','Validate supervisor approval','Approve or reject before payroll lock']),
  payroll_past_due: pb('high','high','Every past pay date has paid and locked payroll',['Confirm approved payroll totals','Verify funding and payout evidence','Complete and lock the period']),
  attendance_missing_checkout: pb('medium','medium','No unresolved historical missing clock-out',['Review biometric and shift evidence','Apply an approved correction','Analyze repeat device or behavior causes']),
  overdue_projects: pb('high','medium','Every active project has a current achievable date',['Review scope, progress and budget','Assign owners to blockers','Publish recovery milestone and customer update']),
  overdue_construction: pb('high','high','No fiber build remains beyond target without recovery plan',['Resolve permits, crew and materials','Reforecast build and as-built dates','Track daily recovery milestones']),
  overdue_construction_tasks: pb('medium','low','No construction task is past due',['Assign a named owner','Remove or escalate blocker','Update parent project forecast']),
  failed_osp_readings: pb('high','high','All commissioned links pass loss budget',['Localize loss by segment','Repair connectors, splices or bends','Retest and retain passing measurements']),
  fiber_capacity_hotspots: pb('high','high','All service points retain approved spare capacity',['Forecast activations by area','Design splitter/port relief','Approve and schedule expansion before exhaustion']),
  stale_pos_shift: pb('high','low','No POS shift remains open over 16 hours',['Count and secure the drawer','Close under the correct cashier','Review interrupted handover and access']),
  pos_cash_variance: pb('high','medium','Material POS over/short variance = ₱0.00',['Recount and reconcile payment methods','Review voids, discounts and handover','Document approved disposition and prevention']),
  pending_vendo_reviews: pb('high','medium','Every vendo report reviewed within 24 hours',['Validate photo, GPS and counters','Reconcile cash, expenses and split','Approve or reject with evidence']),
  default_admin_password: pb('high','low','No account accepts a documented default password',['Set a unique administrator password','Review privileged accounts','Revoke active sessions and confirm fresh login']),
  missing_webhook_verification: pb('high','medium','Every enabled webhook rejects invalid signatures',['Store the provider signing secret','Send valid and invalid test events','Confirm audit and health records show expected results']),
  ops_repeated_failure: pb('high','medium','Operational failure streaks return to zero',['Inspect the first root-cause error','Restore the failed dependency','Run one controlled retry and monitor recurrence']),
  backup_stale: pb('high','medium','Last successful verified backup age < 36 hours',['Run both backup formats','Check artifact size and integrity','Periodically test restore in an isolated database']),
  latest_deploy_failed: pb('high','medium','Latest controlled update succeeds',['Identify the failed pipeline step','Protect database, config and backups','Correct, retry, and verify health after restart']),
  sms_delivery_stuck: pb('medium','medium','No message remains failed after retry limit',['Check phone gateway and credentials','Review the first delivery error','Retry only after correcting the cause']),
  router_sync_errors: pb('high','medium','No router sync error in the last 24 hours',['Verify router reachability and credentials','Resolve the first failed command','Run full sync and compare clients/profiles']),
};

const MODULE_CATALOG = [
  ['support','Support','Service','tickets'], ['billing','Billing & Clients','Revenue','invoices'],
  ['payments','Payments','Revenue','invoices'], ['accounting','Accounting','Finance','accounting'],
  ['collections','Collections','Finance','agents'], ['commissions','Commissions','Finance','commissions'],
  ['partners','Partners','Finance','partners'], ['inventory','Inventory','Operations','inventory'],
  ['procurement','Procurement','Operations','inventory'], ['assets','Assets & Repairs','Operations','inventory'],
  ['payroll','Payroll & Attendance','Workforce','payroll'], ['projects','Projects','Delivery','fiber'],
  ['fiber','Fiber & OSP','Delivery','fiber'], ['pos','Point of Sale','Operations','pos'],
  ['vendo','Vendo','Operations','vendo'], ['network','Network & Router','Platform','monitoring'],
  ['integrations','Integrations','Platform','integrations'], ['operations','Backups & Updates','Platform','scheduler'],
  ['security','Security & Access','Governance','users'],
].map(([key,label,group,target]) => ({ key,label,group,target }));

module.exports = { DETECTORS, EXTRA_TARGETS, EXTRA_PLAYBOOKS, MODULE_CATALOG };
