'use strict';
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');

const n = v => (v == null || v === '') ? null : v;
const f2 = v => parseFloat((v||0).toFixed(2));
const { localDateStr, localMonthStr } = require('../lib/dates');
const zk = require('../lib/zkteco');
const settings = require('../lib/settings');
const imageStore = require('../lib/imagestore');
const leavePolicy = require('../lib/leave-policy');

// Idempotent migrations (see db/database.js convention — append, never rewrite).
// Rest-day work is paid at its own DOLE premium (130%), so it needs its own columns:
// folding it into overtime_hours would pay it at the ordinary OT rate and make the
// remittance and payslip reports lie about what the money was for.
for (const sql of [
  'ALTER TABLE attendance ADD COLUMN rest_day_hours REAL DEFAULT 0',
  'ALTER TABLE payroll_entries ADD COLUMN rest_day_hours REAL DEFAULT 0',
  'ALTER TABLE payroll_entries ADD COLUMN rest_day_pay REAL DEFAULT 0',
]) { try { db.exec(sql); } catch (_) {} }

/**
 * Loan amortisation ledger.
 *
 * Nothing in the payroll lifecycle ever reduced employee_loans.balance — only the manual
 * PUT /loans/:id did. So a ₱10,000 loan at ₱1,000/period was deducted from every payroll
 * forever, and final-pay then subtracted the full original balance again on separation.
 *
 * The balance is now derived from what was actually collected: one row per (loan, period),
 * written when the period is marked PAID and removed if that period is reopened. The
 * UNIQUE constraint is what makes paying twice a no-op instead of a double collection.
 */
try {
  db.exec(`CREATE TABLE IF NOT EXISTS loan_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    loan_id INTEGER NOT NULL,
    period_id INTEGER NOT NULL,
    employee_id INTEGER,
    amount REAL NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(loan_id, period_id)
  )`);
} catch (_) {}

// One-time cleanup: rows left behind by periods deleted before DELETE /periods/:id
// cascaded them. They reference a payroll that no longer exists, so no report can reach
// them and no total includes them — they are unrecoverable context, not records.
try {
  const a = db.prepare('DELETE FROM payslip_archive WHERE period_id NOT IN (SELECT id FROM payroll_periods)').run().changes || 0;
  const l = db.prepare('DELETE FROM loan_payments  WHERE period_id NOT IN (SELECT id FROM payroll_periods)').run().changes || 0;
  if (a || l) console.warn(`[payroll] purged ${a} orphaned payslip archive row(s) and ${l} orphaned loan ledger row(s) from deleted periods`);
} catch (_) {}

// Parse "172.16.20.11" or "172.16.20.11:4370" (also tolerates a pasted http:// URL)
function parseDevice(raw) {
  let s = String(raw || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const [host, port] = s.split(':');
  return { host: (host || '').trim(), port: port ? parseInt(port, 10) : 4370 };
}
// Resolve host + port from a request body: a port embedded in the IP string wins,
// otherwise use the separate "port" field the UI sends (parseDevice ignored it — bug).
function deviceHostPort(body) {
  const raw = (body && body.ip) || '';
  const parsed = parseDevice(raw);
  const embedded = /:\d+\s*$/.test(String(raw));
  const port = embedded ? parsed.port : (parseInt(body && body.port, 10) || parsed.port || 4370);
  return { host: parsed.host, port };
}

// Notify an employee by SMS (late/absent, OT & leave decisions). Best-effort, never throws.
// Gated by settings key emp_event_sms (default on) so it can be disabled.
/* ── Accounting link ───────────────────────────────────────────────────────────
 * Payroll never reached the books: 5200 Salaries Expense had no journal lines at all, so
 * the P&L omitted what is usually the largest cost in the business and overstated profit
 * by the whole payroll. Posting happens when a period is marked PAID (cash basis, matching
 * how this app books revenue), keyed to `payroll:<id>` so it is idempotent — re-posting a
 * period replaces its entry instead of stacking a second one.
 *
 *   Dr 5200 Salaries Expense   gross pay
 *     Cr 1000 Cash             net pay actually released
 *     Cr 2100 Statutory Payables   deductions withheld, still owed to SSS/PhilHealth/BIR
 *
 * The withheld portion is a LIABILITY, not an expense reduction — the company is holding
 * the employee's money until it is remitted. Debits equal credits by construction, since
 * gross = net + withheld.
 */
function ensureAccount(code, name, type) {
  let acc = db.prepare('SELECT id FROM accounts WHERE code=?').get(code);
  if (!acc) { const r = db.prepare('INSERT INTO accounts (code,name,type) VALUES (?,?,?)').run(code, name, type); acc = { id: r.lastInsertRowid }; }
  return acc.id;
}
function postPayrollJournal(periodId) {
  try {
    const ref = 'payroll:' + periodId;
    for (const e of db.prepare('SELECT id FROM journal_entries WHERE reference=?').all(ref)) {
      db.prepare('DELETE FROM journal_lines WHERE entry_id=?').run(e.id);
      db.prepare('DELETE FROM journal_entries WHERE id=?').run(e.id);
    }
    const p = db.prepare('SELECT * FROM payroll_periods WHERE id=?').get(periodId);
    if (!p) return null;
    const t = db.prepare('SELECT COALESCE(SUM(gross_pay),0) g, COALESCE(SUM(net_pay),0) n FROM payroll_entries WHERE period_id=?').get(periodId);
    const gross = f2(t.g), net = f2(t.n);
    if (!(gross > 0)) return null;
    const withheld = f2(gross - net);
    const date = String(p.pay_date || p.period_end || localDateStr()).slice(0, 10);
    const je = db.prepare('INSERT INTO journal_entries (date,description,reference) VALUES (?,?,?)')
      .run(date, 'Payroll — ' + (p.name || ('period #' + periodId)), ref).lastInsertRowid;
    const line = db.prepare('INSERT INTO journal_lines (entry_id,account_id,debit,credit,notes) VALUES (?,?,?,?,?)');
    line.run(je, ensureAccount('5200', 'Salaries Expense', 'expense'), gross, 0, 'Gross pay');
    line.run(je, ensureAccount('1000', 'Cash on Hand', 'asset'), 0, net, 'Net pay released');
    if (withheld > 0.005) {
      line.run(je, ensureAccount('2100', 'Statutory Payables', 'liability'), 0, withheld, 'Employee deductions withheld, pending remittance');
    }
    return je;
  } catch (e) { console.warn('[payroll journal]', e.message); return null; }
}
router.postPayrollJournal = postPayrollJournal;

function smsEmployee(employee_id, message) {
  try {
    if (String(settings.get('emp_event_sms') ?? '1') === '0') return;
    const e = db.prepare('SELECT name, contact FROM employees WHERE id=?').get(employee_id);
    if (!e || !e.contact) return;
    const sms = require('../lib/sms');
    if (sms.provider && sms.provider()) {
      Promise.resolve(sms.sendSMS({ number: e.contact, message, type: 'employee_notify' })).catch(() => {});
    }
  } catch (_) {}
}

// ── DB Migrations ─────────────────────────────────────────────────────────────
(function migrate() {
  // Employees: add bank details, daily_rate, night_diff_rate
  const empCols = db.prepare("PRAGMA table_info(employees)").all().map(c=>c.name);
  if (!empCols.includes('bank_name'))        db.prepare("ALTER TABLE employees ADD COLUMN bank_name TEXT").run();
  if (!empCols.includes('bank_account'))     db.prepare("ALTER TABLE employees ADD COLUMN bank_account TEXT").run();
  if (!empCols.includes('daily_rate'))       db.prepare("ALTER TABLE employees ADD COLUMN daily_rate REAL DEFAULT 0").run();
  if (!empCols.includes('hourly_rate'))      db.prepare("ALTER TABLE employees ADD COLUMN hourly_rate REAL DEFAULT 0").run();
  if (!empCols.includes('night_diff_rate'))  db.prepare("ALTER TABLE employees ADD COLUMN night_diff_rate REAL DEFAULT 0.10").run();
  if (!empCols.includes('tax_status'))       db.prepare("ALTER TABLE employees ADD COLUMN tax_status TEXT DEFAULT 'S'").run();
  if (!empCols.includes('dependents'))       db.prepare("ALTER TABLE employees ADD COLUMN dependents INTEGER DEFAULT 0").run();
  if (!empCols.includes('biometric_id'))     db.prepare("ALTER TABLE employees ADD COLUMN biometric_id TEXT").run();

  // Payroll entries: add late/undertime/night diff/holiday/leave pay fields
  const peCols = db.prepare("PRAGMA table_info(payroll_entries)").all().map(c=>c.name);
  if (!peCols.includes('late_minutes'))       db.prepare("ALTER TABLE payroll_entries ADD COLUMN late_minutes REAL DEFAULT 0").run();
  if (!peCols.includes('undertime_minutes'))  db.prepare("ALTER TABLE payroll_entries ADD COLUMN undertime_minutes REAL DEFAULT 0").run();
  if (!peCols.includes('late_deduction'))     db.prepare("ALTER TABLE payroll_entries ADD COLUMN late_deduction REAL DEFAULT 0").run();
  if (!peCols.includes('undertime_deduction'))db.prepare("ALTER TABLE payroll_entries ADD COLUMN undertime_deduction REAL DEFAULT 0").run();
  if (!peCols.includes('night_diff_hours'))   db.prepare("ALTER TABLE payroll_entries ADD COLUMN night_diff_hours REAL DEFAULT 0").run();
  if (!peCols.includes('night_diff_pay'))     db.prepare("ALTER TABLE payroll_entries ADD COLUMN night_diff_pay REAL DEFAULT 0").run();
  if (!peCols.includes('holiday_pay'))        db.prepare("ALTER TABLE payroll_entries ADD COLUMN holiday_pay REAL DEFAULT 0").run();
  if (!peCols.includes('regular_holiday_days'))db.prepare("ALTER TABLE payroll_entries ADD COLUMN regular_holiday_days REAL DEFAULT 0").run();
  if (!peCols.includes('special_holiday_days'))db.prepare("ALTER TABLE payroll_entries ADD COLUMN special_holiday_days REAL DEFAULT 0").run();
  if (!peCols.includes('leave_pay'))          db.prepare("ALTER TABLE payroll_entries ADD COLUMN leave_pay REAL DEFAULT 0").run();
  if (!peCols.includes('leave_days'))         db.prepare("ALTER TABLE payroll_entries ADD COLUMN leave_days REAL DEFAULT 0").run();
  if (!peCols.includes('company_loan'))       db.prepare("ALTER TABLE payroll_entries ADD COLUMN company_loan REAL DEFAULT 0").run();

  // Attendance: add late/undertime/night diff
  const attCols = db.prepare("PRAGMA table_info(attendance)").all().map(c=>c.name);
  if (!attCols.includes('late_minutes'))      db.prepare("ALTER TABLE attendance ADD COLUMN late_minutes REAL DEFAULT 0").run();
  if (!attCols.includes('undertime_minutes')) db.prepare("ALTER TABLE attendance ADD COLUMN undertime_minutes REAL DEFAULT 0").run();
  if (!attCols.includes('night_diff_hours'))  db.prepare("ALTER TABLE attendance ADD COLUMN night_diff_hours REAL DEFAULT 0").run();
  if (!attCols.includes('holiday_type'))      db.prepare("ALTER TABLE attendance ADD COLUMN holiday_type TEXT").run();
  if (!attCols.includes('updated_at'))        db.prepare("ALTER TABLE attendance ADD COLUMN updated_at TEXT").run();
  if (!attCols.includes('leave_type'))        db.prepare("ALTER TABLE attendance ADD COLUMN leave_type TEXT").run();

  // Periods: add status
  const ppCols = db.prepare("PRAGMA table_info(payroll_periods)").all().map(c=>c.name);
  if (!ppCols.includes('status')) db.prepare("ALTER TABLE payroll_periods ADD COLUMN status TEXT DEFAULT 'draft'").run();
  if (!ppCols.includes('frequency')) db.prepare("ALTER TABLE payroll_periods ADD COLUMN frequency TEXT DEFAULT 'semi-monthly'").run();

  // Employees: benefit flags & default allowances
  const empColsNow = db.prepare("PRAGMA table_info(employees)").all().map(c=>c.name);
  if (!empColsNow.includes('benefit_sss'))        db.prepare("ALTER TABLE employees ADD COLUMN benefit_sss INTEGER DEFAULT 1").run();
  if (!empColsNow.includes('benefit_philhealth'))  db.prepare("ALTER TABLE employees ADD COLUMN benefit_philhealth INTEGER DEFAULT 1").run();
  if (!empColsNow.includes('benefit_pagibig'))     db.prepare("ALTER TABLE employees ADD COLUMN benefit_pagibig INTEGER DEFAULT 1").run();
  if (!empColsNow.includes('benefit_bir'))         db.prepare("ALTER TABLE employees ADD COLUMN benefit_bir INTEGER DEFAULT 1").run();
  if (!empColsNow.includes('transport_allowance')) db.prepare("ALTER TABLE employees ADD COLUMN transport_allowance REAL DEFAULT 0").run();
  if (!empColsNow.includes('meal_allowance'))      db.prepare("ALTER TABLE employees ADD COLUMN meal_allowance REAL DEFAULT 0").run();
  if (!empColsNow.includes('other_allowance'))     db.prepare("ALTER TABLE employees ADD COLUMN other_allowance REAL DEFAULT 0").run();
  /* A standing MONTHLY deduction (cash advance, uniform, canteen…). Stored as the monthly
     figure, exactly like the allowances above, and split across the periods of the month by
     the same divisor — so ₱1,000/month comes off as ₱500 in each half. Entering it per period
     instead would double it over a month. */
  if (!empColsNow.includes('monthly_deduction'))   db.prepare("ALTER TABLE employees ADD COLUMN monthly_deduction REAL DEFAULT 0").run();
  // Contact number (for technician SMS) + live phone-GPS location (field tracking).
  if (!empColsNow.includes('contact'))          db.prepare("ALTER TABLE employees ADD COLUMN contact TEXT").run();
  if (!empColsNow.includes('last_lat'))         db.prepare("ALTER TABLE employees ADD COLUMN last_lat REAL").run();
  if (!empColsNow.includes('last_lng'))         db.prepare("ALTER TABLE employees ADD COLUMN last_lng REAL").run();
  if (!empColsNow.includes('last_location_at')) db.prepare("ALTER TABLE employees ADD COLUMN last_location_at TEXT").run();

  // Optional location breadcrumb history (kept lightweight; pruned to recent).
  db.prepare(`CREATE TABLE IF NOT EXISTS employee_locations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    lat REAL, lng REAL, accuracy REAL,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`).run();

  // Loans table
  db.prepare(`CREATE TABLE IF NOT EXISTS employee_loans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    loan_type TEXT NOT NULL DEFAULT 'company',
    description TEXT,
    principal REAL DEFAULT 0,
    balance REAL DEFAULT 0,
    monthly_amort REAL DEFAULT 0,
    start_date TEXT,
    end_date TEXT,
    status TEXT DEFAULT 'active',
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(employee_id) REFERENCES employees(id)
  )`).run();

  // Leave balances table
  db.prepare(`CREATE TABLE IF NOT EXISTS leave_balances (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    year INTEGER NOT NULL,
    leave_type TEXT NOT NULL DEFAULT 'VL',
    total_days REAL DEFAULT 15,
    used_days REAL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(employee_id, year, leave_type),
    FOREIGN KEY(employee_id) REFERENCES employees(id)
  )`).run();

  // Holidays table
  db.prepare(`CREATE TABLE IF NOT EXISTS holidays (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'regular',
    description TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  )`).run();
  // Add description column if missing (for existing installs)
  const holCols = db.prepare("PRAGMA table_info(holidays)").all().map(c=>c.name);
  if (!holCols.includes('description')) db.prepare("ALTER TABLE holidays ADD COLUMN description TEXT").run();

  // Also fix leave_balances — add vl/sl columns if old schema
  const lbCols = db.prepare("PRAGMA table_info(leave_balances)").all().map(c=>c.name);
  if (!lbCols.includes('vl_balance')) db.prepare("ALTER TABLE leave_balances ADD COLUMN vl_balance REAL DEFAULT 5").run();
  if (!lbCols.includes('sl_balance')) db.prepare("ALTER TABLE leave_balances ADD COLUMN sl_balance REAL DEFAULT 5").run();
  if (!lbCols.includes('vl_used'))    db.prepare("ALTER TABLE leave_balances ADD COLUMN vl_used REAL DEFAULT 0").run();
  if (!lbCols.includes('sl_used'))    db.prepare("ALTER TABLE leave_balances ADD COLUMN sl_used REAL DEFAULT 0").run();
  // updated_at was referenced by PUT /leaves/:id but never existed → every balance edit
  // threw "no such column: updated_at" (a 500). Add it so edits succeed and are stamped.
  if (!lbCols.includes('updated_at')) db.prepare("ALTER TABLE leave_balances ADD COLUMN updated_at TEXT").run();

  // ── Double-pay guard ────────────────────────────────────────────────────────
  // payroll_entries had no unique key, so `INSERT OR REPLACE` never conflicted and
  // re-running "Generate" duplicated every employee's row (doubling gross/net in the
  // register, remittance, 13th-month and BIR reports). De-dupe (keep the newest row
  // per employee/period), then add the unique key so regenerate becomes a true upsert.
  try {
    db.prepare(`DELETE FROM payroll_entries WHERE id NOT IN (
      SELECT MAX(id) FROM payroll_entries GROUP BY period_id, employee_id)`).run();
    db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS ux_payroll_entry_period_emp ON payroll_entries(period_id, employee_id)').run();
  } catch (_) {}

  // Also add loan_amount column if missing from employee_loans
  const loanCols = db.prepare("PRAGMA table_info(employee_loans)").all().map(c=>c.name);
  if (!loanCols.includes('loan_amount')) db.prepare("ALTER TABLE employee_loans ADD COLUMN loan_amount REAL DEFAULT 0").run();
  if (!loanCols.includes('updated_at'))  db.prepare("ALTER TABLE employee_loans ADD COLUMN updated_at TEXT").run();
  if (!loanCols.includes('notes'))       db.prepare("ALTER TABLE employee_loans ADD COLUMN notes TEXT").run();

  // Employee documents — the 201 file (contracts, government IDs, clearances,
  // medical certs, memos…). Files are stored inline as base64 data URLs, the
  // same pattern as payment_proofs.image and vendo_coinout_logs.photo_data.
  db.prepare(`CREATE TABLE IF NOT EXISTS employee_documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    category TEXT DEFAULT 'other',
    file_name TEXT,
    mime TEXT,
    size INTEGER DEFAULT 0,
    data TEXT,
    expiry_date TEXT,
    visible_to_employee INTEGER DEFAULT 0,
    notes TEXT,
    uploaded_by TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`).run();

  // Record-keeping: per-period audit trail (who did what, when) + reason for reopens.
  db.prepare(`CREATE TABLE IF NOT EXISTS payroll_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    period_id INTEGER,
    action TEXT NOT NULL,
    actor TEXT,
    detail TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`).run();

  // Record-keeping: immutable payslip snapshots taken at approval, so historical
  // payslips never change even if rates/rules are later edited.
  db.prepare(`CREATE TABLE IF NOT EXISTS payslip_archive (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    period_id INTEGER NOT NULL,
    employee_id INTEGER NOT NULL,
    employee_name TEXT,
    net_pay REAL DEFAULT 0,
    gross_pay REAL DEFAULT 0,
    data TEXT,
    archived_by TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`).run();
  // Approval bookkeeping columns on the period.
  const ppCols2 = db.prepare("PRAGMA table_info(payroll_periods)").all().map(c=>c.name);
  if (!ppCols2.includes('approved_by')) db.prepare("ALTER TABLE payroll_periods ADD COLUMN approved_by TEXT").run();
  if (!ppCols2.includes('approved_at')) db.prepare("ALTER TABLE payroll_periods ADD COLUMN approved_at TEXT").run();
  if (!ppCols2.includes('paid_by'))     db.prepare("ALTER TABLE payroll_periods ADD COLUMN paid_by TEXT").run();
  if (!ppCols2.includes('paid_at'))     db.prepare("ALTER TABLE payroll_periods ADD COLUMN paid_at TEXT").run();
})();

// ── Record-keeping helpers ────────────────────────────────────────────────────
// A period is "locked" once approved or paid — its entries are frozen.
const LOCKED_STATUSES = ['approved', 'paid', 'locked'];
function isLockedStatus(s) { return LOCKED_STATUSES.includes(String(s || '').toLowerCase()); }
function periodStatus(periodId) {
  const p = db.prepare('SELECT status FROM payroll_periods WHERE id=?').get(periodId);
  return p ? p.status : null;
}
function actorOf(req) { return (req.user && req.user.username) || 'system'; }
function logPayroll(periodId, action, actor, detail) {
  try { db.prepare('INSERT INTO payroll_audit (period_id, action, actor, detail) VALUES (?,?,?,?)').run(periodId || null, action, actor || null, detail || null); }
  catch (_) {}
}
// Express guard for entry-level edits: 423 Locked if the entry's period is frozen.
function ensureEntryUnlocked(req, res, next) {
  try {
    const row = db.prepare('SELECT pp.status FROM payroll_entries pe JOIN payroll_periods pp ON pe.period_id=pp.id WHERE pe.id=?').get(req.params.id);
    if (row && isLockedStatus(row.status)) return res.status(423).json({ error: 'This payroll period is locked (' + row.status + '). Reopen it before editing.' });
  } catch (_) {}
  next();
}

// ── PH Government Contribution Calculators ─────────────────────────────────

// Editable government-contribution rates. Defaults are the 2025 figures; the
// admin can override them in Payroll → Gov't Rates (stored in app_settings) so
// future rate hikes need no code change.
const DEFAULT_GOV_RATES = {
  sss:        { ee: 0.05, er: 0.10, msc_min: 5000, msc_max: 35000, step: 500, ec_threshold: 14750, ec_low: 10, ec_high: 30 },
  philhealth: { rate: 0.05, floor: 10000, ceiling: 100000 },
  pagibig:    { rate_low: 0.01, rate_high: 0.02, threshold: 1500, cap: 10000, max_ee: 200, max_er: 200 },
};
function govRates() {
  try {
    const raw = settings.get('payroll_gov_rates');
    if (raw) {
      const o = JSON.parse(raw);
      return {
        sss:        Object.assign({}, DEFAULT_GOV_RATES.sss, o.sss),
        philhealth: Object.assign({}, DEFAULT_GOV_RATES.philhealth, o.philhealth),
        pagibig:    Object.assign({}, DEFAULT_GOV_RATES.pagibig, o.pagibig),
      };
    }
  } catch (_) {}
  return DEFAULT_GOV_RATES;
}

function calcSSS(monthly) {
  const r = govRates().sss;
  // SSS brackets round to the NEAREST step: the boundary sits at the midpoint, so
  // 11,750–12,249.99 → MSC 12,000 and 12,250–12,749.99 → MSC 12,500. Math.ceil
  // pushed ₱12,100 up to MSC 12,500 (SSS says 12,000), over-deducting the employee
  // ₱25/month. Math.round puts the boundary exactly where the SSS table puts it.
  // Harmless while every salary is an exact ₱500 multiple; wrong the day one isn't.
  const msc = Math.min(Math.max(Math.round((monthly || 0) / r.step) * r.step, r.msc_min), r.msc_max);
  return {
    employee: f2(msc * r.ee),
    employer: f2(msc * r.er),
    ec:       msc <= r.ec_threshold ? r.ec_low : r.ec_high,   // Employer Compensation (employer-paid)
    msc
  };
}

function calcPhilHealth(monthly) {
  // 2025: 5% of basic, floor ₱10,000, ceiling ₱100,000; split equally
  const r     = govRates().philhealth;
  const base  = Math.min(Math.max(monthly || 0, r.floor), r.ceiling);
  const total = f2(base * r.rate);
  const share = f2(total / 2);
  return { employee: share, employer: share, total };
}

function calcPagIBIG(monthly) {
  // 2025: 1%/2% on fund salary (cap ₱10,000) → max ₱200 EE and ₱200 ER
  const r    = govRates().pagibig;
  const base = Math.min(monthly || 0, r.cap);
  const rate = (monthly || 0) <= r.threshold ? r.rate_low : r.rate_high;
  return {
    employee: f2(Math.min(base * rate, r.max_ee)),
    employer: f2(Math.min(base * r.rate_high, r.max_er))
  };
}

// TRAIN Law — Monthly brackets (editable in Payroll → Gov't Rates). max=null = no ceiling.
const DEFAULT_TAX_BRACKETS = [
  { min:0,      max:20833,  base:0,      rate:0    },
  { min:20833,  max:33332,  base:0,      rate:0.20 },
  { min:33333,  max:66666,  base:2500,   rate:0.25 },
  { min:66667,  max:166666, base:10833,  rate:0.30 },
  { min:166667, max:666666, base:40833,  rate:0.32 },
  { min:666667, max:null,   base:200833, rate:0.35 },
];
function taxBrackets() {
  try {
    const raw = settings.get('payroll_tax_brackets');
    if (raw) { const a = JSON.parse(raw); if (Array.isArray(a) && a.length) return a; }
  } catch (_) {}
  return DEFAULT_TAX_BRACKETS;
}
function calcWithholdingTax(taxableMonthly) {
  if (taxableMonthly <= 0) return 0;
  for (const b of taxBrackets()) {
    const max = (b.max == null) ? Infinity : b.max;
    if (taxableMonthly <= max) return f2((b.base || 0) + (taxableMonthly - (b.min || 0)) * (b.rate || 0));
  }
  return 0;
}

function calcTax(grossPay, sssEmp, phEmp, piEmp, frequency) {
  const mult         = frequency === 'monthly' ? 1 : 2;
  const monthlyGross = grossPay * mult;
  const monthlyDed   = (sssEmp + phEmp + piEmp) * mult;
  const taxable      = Math.max(monthlyGross - monthlyDed, 0);
  return f2(calcWithholdingTax(taxable) / mult);
}

// Daily rate from monthly salary
// basic_salary is the MONTHLY rate, so the daily rate is always
// monthly ÷ working-days-per-MONTH (6-day week ≈ 26; 5-day week ≈ 21.75).
// Previously this divided by 13 for semi-monthly staff — treating the monthly
// salary as a half-month figure — which doubled every daily-rate-derived amount
// (absence/late/undertime deductions and OT, night-diff, holiday & leave pay).
function getDailyRate(emp) {
  if (emp.daily_rate && emp.daily_rate > 0) return emp.daily_rate;
  const divisor = (attPolicy().monthly_workdays) || 26;
  return f2((emp.basic_salary || 0) / divisor);
}

// Base-pay multiplication must use the exact quotient and round only the result.
// Rounding 12,000 / 26 to 461.54 first makes a 13-day base 6,000.02.
function getExactDailyRate(emp) {
  if (emp.daily_rate && emp.daily_rate > 0) return emp.daily_rate;
  const divisor = (attPolicy().monthly_workdays) || 26;
  return (emp.basic_salary || 0) / divisor;
}

function getHourlyRate(emp) {
  if (emp.hourly_rate && emp.hourly_rate > 0) return emp.hourly_rate;
  return f2(getDailyRate(emp) / 8);
}

/**
 * PD 851 13th-month base: the basic salary EARNED in [from,to].
 *
 * Sec. 2(b), Rules Implementing PD 851 defines basic salary as "all remunerations or
 * earnings paid by an employer to an employee FOR SERVICES RENDERED". Time not worked
 * and not paid was never earned, so it leaves the base. DOLE's own worked example does
 * this for absences (24 workdays, 1 absence → 23 days' pay). The same test applies to
 * tardiness and undertime: the rule doesn't distinguish a missing day from a missing
 * hour, and the Supreme Court has accepted that legitimate wage deductions for absence
 * and tardiness reduce the annual total the 13th month is computed from.
 *
 * PAID LEAVE is included, following the 2023 DOLE-BWC Handbook (the monthly salary is
 * not reduced for leave with pay — it is treated as if service were rendered). The
 * jurisprudence line (San Miguel v. Inciong, G.R. L-49774; Central Azucarera de Tarlac,
 * G.R. 188949) would exclude it as not "for services rendered". We follow the Handbook:
 * it is what a DOLE inspector applies, and it is the reading favourable to the employee.
 *
 * This has to be added explicitly because the two pay types record leave differently.
 * A monthly-paid employee's leave never leaves basic_pay, so it is already in the base.
 * A daily-paid employee's leave is booked to leave_pay instead — so without this term
 * the same leave counted for one employee and not the other, purely because of how they
 * are paid. That inconsistency was nobody's decision; it fell out of the schema.
 *
 * Not included: overtime, holiday premium, night differential, rest-day pay and
 * allowances — none of them ever enter basic_pay or leave_pay.
 *
 * Four endpoints (13th-month report, BIR 2316, Alphalist, final pay) each computed this
 * independently and three forgot the absences entirely, paying a 13th month on days the
 * employee was never paid for. They all call this now.
 */
function thirteenthMonthPay(employee_id, from, to) {
  const r = db.prepare(`SELECT
      COALESCE(SUM(pe.basic_pay),0)            AS b,
      COALESCE(SUM(pe.leave_pay),0)            AS lv,
      COALESCE(SUM(pe.absent_deduction),0)     AS a,
      COALESCE(SUM(pe.late_deduction),0)       AS l,
      COALESCE(SUM(pe.undertime_deduction),0)  AS u
    FROM payroll_entries pe JOIN payroll_periods pp ON pe.period_id = pp.id
    WHERE pe.employee_id=? AND pp.period_start>=? AND pp.period_end<=?`).get(employee_id, from, to) || { b: 0, lv: 0, a: 0, l: 0, u: 0 };
  const earnedGross = (r.b || 0) + (r.lv || 0);
  const unearned = (r.a || 0) + (r.l || 0) + (r.u || 0);
  const base = Math.max(0, earnedGross - unearned);
  return {
    base: f2(base), pay: f2(base / 12),
    basic_pay_gross: f2(r.b || 0),
    leave_pay: f2(r.lv || 0),
    absent_deduction: f2(r.a || 0),
    late_deduction: f2(r.l || 0),
    undertime_deduction: f2(r.u || 0),
    unearned: f2(unearned),
  };
}

/**
 * Single source of truth for statutory deductions. Both the period generator and the
 * per-entry recompute call this. They used to be separate implementations and drifted:
 * recompute exempted daily-paid staff from SSS/PhilHealth/Pag-IBIG entirely, ignored the
 * per-employee benefit_* flags (so it would re-add contributions you had switched off),
 * and taxed the de-minimis transport/meal allowances that generate correctly excludes.
 * Two implementations of one legal rule is itself the bug.
 *
 * Statutory coverage applies to EVERY employee regardless of pay type. Use the
 * benefit_* flags to exempt someone. Daily-rated hires with no monthly figure get a
 * monthly basis derived from their daily rate.
 */
function computeStatutory(emp, opts) {
  const o = opts || {};
  const freq    = o.freq || 'semi-monthly';
  const divisor = freq === 'monthly' ? 1 : 2;
  const gross   = +o.grossPay || 0;
  const trans   = +o.transAllow || 0;
  const meal    = +o.mealAllow  || 0;
  const pol     = attPolicy();
  const monthlyBasis = emp.basic_salary || f2((o.dailyRate || getDailyRate(emp)) * ((pol.monthly_workdays) || 26));

  const out = {
    sss_employee: 0, philhealth_employee: 0, pagibig_employee: 0, withholding_tax: 0,
    sss_employer: 0, philhealth_employer: 0, pagibig_employer: 0, sss_ec: 0,
  };
  if (emp.benefit_sss == null || emp.benefit_sss == 1) {
    const s = calcSSS(monthlyBasis);
    out.sss_employee = f2(s.employee / divisor); out.sss_employer = f2(s.employer / divisor); out.sss_ec = f2(s.ec / divisor);
  }
  if (emp.benefit_philhealth == null || emp.benefit_philhealth == 1) {
    const p = calcPhilHealth(monthlyBasis);
    out.philhealth_employee = f2(p.employee / divisor); out.philhealth_employer = f2(p.employer / divisor);
  }
  if (emp.benefit_pagibig == null || emp.benefit_pagibig == 1) {
    const g = calcPagIBIG(monthlyBasis);
    out.pagibig_employee = f2(g.employee / divisor); out.pagibig_employer = f2(g.employer / divisor);
  }
  if (emp.benefit_bir == null || emp.benefit_bir == 1) {
    // Taxable compensation excludes de-minimis transport and meal allowances.
    const taxable = f2(Math.max(0, gross - trans - meal));
    out.withholding_tax = calcTax(taxable, out.sss_employee, out.philhealth_employee, out.pagibig_employee, freq);
  }
  return out;
}

// Next available biometric/device ID = highest numeric one + 1 (starts at 1).
function nextBiometricId() {
  const row = db.prepare("SELECT COALESCE(MAX(CAST(biometric_id AS INTEGER)),0)+1 AS nxt FROM employees WHERE biometric_id GLOB '[0-9]*'").get();
  return String(row && row.nxt ? row.nxt : 1);
}

function employeeForResponse(req, row) {
  if (!row) return row;
  const { portal_password_hash, portal_session_version, ...safe } = row;
  if (!require('../lib/access').canAccessModule(req.user, 'payroll', 'write')) delete safe.portal_id;
  return safe;
}

// ── Employees ─────────────────────────────────────────────────────────────────

router.get('/employees/next-biometric-id', (req, res) => {
  try { res.json({ next: nextBiometricId() }); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/employees', (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 1000);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    res.setHeader('X-Page-Limit', String(limit)); res.setHeader('X-Page-Offset', String(offset));
    res.json(db.prepare(`SELECT e.*, ws.name as schedule_name, ws.time_in as sched_time_in, ws.time_out as sched_time_out, ws.work_days as sched_work_days, ws.break_minutes as sched_break, ws.hours_per_day as sched_hours FROM employees e LEFT JOIN work_schedules ws ON e.schedule_id=ws.id ORDER BY e.name LIMIT ? OFFSET ?`).all(limit, offset).map(e => employeeForResponse(req, e)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Single employee (with schedule) — used by the document generator
router.get('/employees/:id(\\d+)', (req, res) => {
  try {
    const e = db.prepare(`SELECT e.*, ws.name as schedule_name, ws.time_in as sched_time_in, ws.time_out as sched_time_out, ws.work_days as sched_work_days, ws.hours_per_day as sched_hours FROM employees e LEFT JOIN work_schedules ws ON e.schedule_id=ws.id WHERE e.id=?`).get(req.params.id);
    if (!e) return res.status(404).json({ error: 'Employee not found' });
    res.json(employeeForResponse(req, e));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/employees', (req, res) => {
  try {
    // `schedule_id` was accepted by the caller, ignored by the destructure, and absent from
    // the INSERT — so an employee created through this endpoint had no work schedule, could
    // never be judged late or absent, and showed up forever in readiness's
    // `employees_without_schedule` blocker until somebody happened to edit them.
    const { name, position, department, employment_type, pay_frequency, basic_salary,
            daily_rate, hourly_rate, sss_no, philhealth_no, pagibig_no, tin,
            bank_name, bank_account, tax_status, dependents, hire_date, notes, contact,
            benefit_sss, benefit_philhealth, benefit_pagibig, benefit_bir,
            transport_allowance, meal_allowance, other_allowance, biometric_id,
            schedule_id, status, monthly_deduction } = req.body;
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Employee name is required' });
    // A schedule that does not exist would be a dangling reference: accept only a real one.
    if (schedule_id != null && String(schedule_id) !== '') {
      const s = db.prepare('SELECT id FROM work_schedules WHERE id=?').get(Number(schedule_id));
      if (!s) return res.status(400).json({ error: 'schedule_id ' + schedule_id + ' does not exist' });
    }
    // Auto-generate the biometric/device ID when the admin leaves it blank.
    const bioId = (biometric_id != null && String(biometric_id).trim() !== '') ? String(biometric_id).trim() : nextBiometricId();
    const r = db.prepare(`
      INSERT INTO employees
        (name, position, department, employment_type, pay_frequency, basic_salary,
         daily_rate, hourly_rate, sss_no, philhealth_no, pagibig_no, tin,
         bank_name, bank_account, tax_status, dependents, hire_date, notes, contact,
         benefit_sss, benefit_philhealth, benefit_pagibig, benefit_bir,
         transport_allowance, meal_allowance, other_allowance, biometric_id,
         schedule_id, status, monthly_deduction)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      n(name), n(position), n(department),
      n(employment_type) || 'regular',
      n(pay_frequency)   || 'semi-monthly',
      n(basic_salary)||0, n(daily_rate)||0, n(hourly_rate)||0,
      n(sss_no), n(philhealth_no), n(pagibig_no), n(tin),
      n(bank_name), n(bank_account),
      n(tax_status)||'S', n(dependents)||0,
      n(hire_date), n(notes), n(contact),
      benefit_sss==null?1:Number(benefit_sss),
      benefit_philhealth==null?1:Number(benefit_philhealth),
      benefit_pagibig==null?1:Number(benefit_pagibig),
      benefit_bir==null?1:Number(benefit_bir),
      n(transport_allowance)||0, n(meal_allowance)||0, n(other_allowance)||0,
      bioId,
      (schedule_id != null && String(schedule_id) !== '') ? Number(schedule_id) : null,
      n(status) || 'active',
      n(monthly_deduction)||0
    );
    // Technician dispatch attributes (service area + technician flag).
    try { db.prepare('UPDATE employees SET service_area=?, is_technician=? WHERE id=?').run(n(req.body.service_area), req.body.is_technician ? 1 : 0, r.lastInsertRowid); } catch (_) {}
    let portal_id = null;
    try { portal_id = require('../lib/portalid').ensure('employees', r.lastInsertRowid); } catch (_) {}
    res.json({ id: r.lastInsertRowid, biometric_id: bioId, portal_id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/employees/:id', (req, res) => {
  try {
    const { name, position, department, employment_type, pay_frequency, basic_salary,
            daily_rate, hourly_rate, sss_no, philhealth_no, pagibig_no, tin,
            bank_name, bank_account, tax_status, dependents, hire_date, status, notes, contact,
            benefit_sss, benefit_philhealth, benefit_pagibig, benefit_bir,
            transport_allowance, meal_allowance, other_allowance, schedule_id, biometric_id,
            monthly_deduction } = req.body;
    db.prepare(`
      UPDATE employees SET
        name=?, position=?, department=?, employment_type=?, pay_frequency=?,
        basic_salary=?, daily_rate=?, hourly_rate=?,
        sss_no=?, philhealth_no=?, pagibig_no=?, tin=?,
        bank_name=?, bank_account=?, tax_status=?, dependents=?,
        hire_date=?, status=?, notes=?, contact=COALESCE(?, contact),
        benefit_sss=?, benefit_philhealth=?, benefit_pagibig=?, benefit_bir=?,
        transport_allowance=?, meal_allowance=?, other_allowance=?,
        monthly_deduction=COALESCE(?, monthly_deduction),
        schedule_id=?, biometric_id=?
      WHERE id=?
    `).run(
      n(name), n(position), n(department), n(employment_type), n(pay_frequency),
      n(basic_salary)||0, n(daily_rate)||0, n(hourly_rate)||0,
      n(sss_no), n(philhealth_no), n(pagibig_no), n(tin),
      n(bank_name), n(bank_account), n(tax_status)||'S', n(dependents)||0,
      n(hire_date), n(status)||'active', n(notes), n(contact),
      benefit_sss??1, benefit_philhealth??1, benefit_pagibig??1, benefit_bir??1,
      n(transport_allowance)||0, n(meal_allowance)||0, n(other_allowance)||0,
      // COALESCE: omitting the field must not silently zero a standing deduction.
      monthly_deduction == null || monthly_deduction === '' ? null : (+monthly_deduction || 0),
      n(schedule_id)||null, n(biometric_id),
      req.params.id
    );
    try { db.prepare('UPDATE employees SET service_area=COALESCE(?,service_area), is_technician=COALESCE(?,is_technician) WHERE id=?').run(n(req.body.service_area), req.body.is_technician == null ? null : (req.body.is_technician ? 1 : 0), req.params.id); } catch (_) {}
    // A non-active employee can't be on shift — clear any duty flag so the roster never shows a
    // "ghost on duty" that dispatch can't actually assign. This is the source fix for the stall
    // where one on-duty-but-inactive person made the roster look covered while 0 techs were
    // assignable and tickets piled up unassigned.
    if ((n(status) || 'active') !== 'active') {
      try { db.prepare("UPDATE employees SET on_duty=0, duty_started_at=NULL WHERE id=? AND COALESCE(on_duty,0)=1").run(req.params.id); } catch (_) {}
    }
    res.json({ message: 'Updated' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/employees/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM employees WHERE id=?').run(req.params.id);
    res.json({ message: 'Deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Set one employee's biometric ID (quick inline save)
router.put('/employees/:id/biometric-id', (req, res) => {
  try {
    const val = (req.body && req.body.biometric_id != null) ? String(req.body.biometric_id).trim() : '';
    if (val) {
      const clash = db.prepare('SELECT id, name FROM employees WHERE biometric_id=? AND id!=?').get(val, req.params.id);
      if (clash) return res.status(400).json({ error: `Biometric ID "${val}" is already used by ${clash.name}` });
    }
    db.prepare('UPDATE employees SET biometric_id=? WHERE id=?').run(val || null, req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Payroll Periods ───────────────────────────────────────────────────────────

router.get('/periods', (req, res) => {
  try {
    res.json(db.prepare('SELECT * FROM payroll_periods ORDER BY period_start DESC').all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/periods', (req, res) => {
  try {
    const { name, period_start, period_end, pay_date, frequency, notes } = req.body;
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Period name is required' });
    if (!period_start || !period_end) return res.status(400).json({ error: 'Period start and end dates are required' });
    if (String(period_end) < String(period_start)) return res.status(400).json({ error: 'Period end cannot be before period start' });
    // Overlap guard: prevents a "double payroll period" for the same dates.
    const clash = db.prepare(`SELECT id, name, period_start, period_end FROM payroll_periods
      WHERE date(?) <= date(period_end) AND date(?) >= date(period_start) LIMIT 1`).get(period_start, period_end);
    if (clash && !(req.body && req.body.allow_overlap)) {
      return res.status(409).json({ error: `Overlaps existing period "${clash.name}" (${clash.period_start} to ${clash.period_end}). Use a different date range — paying both would double-pay staff.` });
    }
    const r = db.prepare(
      'INSERT INTO payroll_periods (name, period_start, period_end, pay_date, status, frequency, notes) VALUES (?,?,?,?,?,?,?)'
    ).run(n(name), n(period_start), n(period_end), n(pay_date), 'draft', frequency || 'semi-monthly', n(notes));
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/periods/:id', (req, res) => {
  try {
    const cur = db.prepare('SELECT status FROM payroll_periods WHERE id=?').get(req.params.id);
    if (cur && isLockedStatus(cur.status)) return res.status(423).json({ error: 'Period is ' + cur.status + ' (locked). Reopen it before editing.' });
    const { name, period_start, period_end, pay_date, status, frequency, notes } = req.body;
    if (period_start && period_end) {
      if (String(period_end) < String(period_start)) return res.status(400).json({ error: 'Period end cannot be before period start' });
      const clash = db.prepare(`SELECT id, name, period_start, period_end FROM payroll_periods
        WHERE id<>? AND date(?) <= date(period_end) AND date(?) >= date(period_start) LIMIT 1`).get(req.params.id, period_start, period_end);
      if (clash && !(req.body && req.body.allow_overlap)) {
        return res.status(409).json({ error: `Overlaps existing period "${clash.name}" (${clash.period_start} to ${clash.period_end}).` });
      }
    }
    db.prepare(
      'UPDATE payroll_periods SET name=?, period_start=?, period_end=?, pay_date=?, status=?, frequency=COALESCE(?,frequency), notes=? WHERE id=?'
    ).run(n(name), n(period_start), n(period_end), n(pay_date), n(status), n(frequency), n(notes), req.params.id);
    res.json({ message: 'Updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/periods/:id', (req, res) => {
  try {
    const cur = db.prepare('SELECT status FROM payroll_periods WHERE id=?').get(req.params.id);
    if (cur && isLockedStatus(cur.status)) return res.status(423).json({ error: 'Cannot delete a locked (' + cur.status + ') payroll period. Reopen it first.' });
    // payslip_archive and loan_payments have no foreign key onto the period, so deleting
    // the period used to leave archived payslips pointing at a payroll that no longer
    // exists — unreachable, and invisible to every report. Reopening already reverses the
    // loan ledger; this covers the case where rows survive anyway.
    let archived = 0, ledger = 0;
    db.transaction(() => {
      try { archived = db.prepare('DELETE FROM payslip_archive WHERE period_id=?').run(req.params.id).changes || 0; } catch (_) {}
      try { ledger = db.prepare('DELETE FROM loan_payments WHERE period_id=?').run(req.params.id).changes || 0; } catch (_) {}
      db.prepare('DELETE FROM payroll_entries WHERE period_id=?').run(req.params.id);
      db.prepare('DELETE FROM payroll_periods WHERE id=?').run(req.params.id);
    })();
    logPayroll(null, 'period_deleted', actorOf(req), `Period #${req.params.id}` + (archived ? ` (+${archived} archived payslip(s))` : '') + (ledger ? ` (+${ledger} loan ledger row(s))` : ''));
    res.json({ message: 'Deleted', archived_removed: archived, loan_ledger_removed: ledger });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Editable government contribution rates ────────────────────────────────────
router.get('/gov-rates', (req, res) => {
  res.json({ rates: govRates(), defaults: DEFAULT_GOV_RATES, tax: taxBrackets(), tax_defaults: DEFAULT_TAX_BRACKETS });
});
router.post('/gov-rates', (req, res) => {
  try {
    const b = req.body || {};
    // Merge onto defaults so a partial save can't blank out a section.
    const merged = {
      sss:        Object.assign({}, DEFAULT_GOV_RATES.sss, b.sss),
      philhealth: Object.assign({}, DEFAULT_GOV_RATES.philhealth, b.philhealth),
      pagibig:    Object.assign({}, DEFAULT_GOV_RATES.pagibig, b.pagibig),
    };
    settings.set('payroll_gov_rates', JSON.stringify(merged));
    if (Array.isArray(b.tax) && b.tax.length) {
      // Normalise + sort; derive each bracket's max from the next bracket's floor.
      const rows = b.tax.map(r => ({ min: +r.min || 0, base: +r.base || 0, rate: +r.rate || 0 }))
                        .sort((x, y) => x.min - y.min);
      for (let i = 0; i < rows.length; i++) rows[i].max = (i < rows.length - 1) ? rows[i + 1].min - 1 : null;
      settings.set('payroll_tax_brackets', JSON.stringify(rows));
    }
    res.json({ ok: true, rates: govRates(), tax: taxBrackets() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/gov-rates/reset', (req, res) => {
  try { settings.set('payroll_gov_rates', ''); settings.set('payroll_tax_brackets', ''); res.json({ ok: true, rates: govRates(), tax: taxBrackets() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Auto-Generate Payroll Entries ─────────────────────────────────────────────

router.post('/periods/:id/generate', (req, res) => {
  try {
    const period = db.prepare('SELECT * FROM payroll_periods WHERE id=?').get(req.params.id);
    if (!period) return res.status(404).json({ error: 'Period not found' });
    if (isLockedStatus(period.status)) return res.status(423).json({ error: 'Period is ' + period.status + ' (locked) — reopen it before recomputing.' });

    const force = !!(req.body && req.body.force);
    const existingCount = db.prepare('SELECT COUNT(*) AS c FROM payroll_entries WHERE period_id=?').get(period.id).c;

    // Never report a successful compute when every employee was actually skipped. Existing
    // entries can contain manual adjustments, so replacing them must be an explicit action.
    // The UI confirms that consequence and sends force=true for a real recomputation.
    if (existingCount && !force) {
      return res.status(409).json({
        error: `This period already has ${existingCount} payroll entr${existingCount === 1 ? 'y' : 'ies'}. Use Recompute to refresh them from attendance; manual adjustments will be replaced.`,
        code: 'PAYROLL_RECOMPUTE_REQUIRED',
        existing_entries: existingCount,
      });
    }

    // force=true wipes existing entries and recomputes everything from attendance
    if (force) {
      db.prepare('DELETE FROM payroll_entries WHERE period_id=?').run(period.id);
    }

    /* Self-heal OT before reading it. Overtime reaches payroll through attendance.overtime_hours,
     * which approval normally writes via syncOtForDay. But a request approved before that sync
     * existed (or by any future path that forgets to call it) leaves the hours stranded on the
     * ot_requests row and silently unpaid. Reconciling every approved OT day in this period here
     * makes Compute Payroll authoritative: approved OT is always in the numbers it computes. */
    try {
      const otDays = db.prepare(`SELECT DISTINCT employee_id, date FROM ot_requests
        WHERE status='approved' AND date BETWEEN ? AND ?`).all(period.period_start, period.period_end);
      for (const d of otDays) syncOtForDay(d.employee_id, d.date);
    } catch (_) {}

    const employees = db.prepare(`SELECT e.*, ws.work_days FROM employees e
      LEFT JOIN work_schedules ws ON ws.id = e.schedule_id
      WHERE e.status='active' AND COALESCE(e.employment_type,'') <> 'contractor'`).all();
    const freq      = period.frequency || 'semi-monthly';
    const start     = new Date(period.period_start);
    const end       = new Date(period.period_end);
    /* A payroll period may be computed before it ends. Never report or PAY future scheduled
     * dates: on Aug 29, an Aug 16-31 period previously counted Aug 31 as though every employee
     * had already worked it. Cap the attendance horizon at today; completed periods still use
     * their real end date. Monthly salaries use the standard 26-duty-day divisor below. */
    const countedThrough = period.period_end < localDateStr() ? period.period_end : localDateStr();
    const countEnd = new Date(countedThrough);
    const elapsedDays = countEnd >= start ? Math.round((countEnd - start) / 86400000) + 1 : 0;
    const fallbackWorkDays = Math.min(elapsedDays, freq === 'monthly' ? 26 : 13);

    // Fetch holidays in this period
    const holidays  = db.prepare(
      "SELECT * FROM holidays WHERE date BETWEEN ? AND ?"
    ).all(period.period_start, period.period_end);
    const regHols   = holidays.filter(h => h.type === 'regular').length;
    const specHols  = holidays.filter(h => h.type === 'special').length;

    // Scheduled workdays actually falling inside this period, per employee. A flat 13
    // overpays a 12-duty-day cutoff and underpays a 14-duty-day cutoff. Every employee's
    // base entitlement therefore follows their actual schedule and the 26-day monthly rate.
    function scheduledWorkDays(workDaysCsv) {
      if (!workDaysCsv) return fallbackWorkDays;
      const dows = new Set(String(workDaysCsv).split(',').map(s => s.trim()).filter(Boolean));
      if (!dows.size) return fallbackWorkDays;
      let n = 0;
      for (let d = new Date(start); d <= countEnd; d.setDate(d.getDate() + 1)) {
        if (dows.has(String(d.getDay()))) n++;
      }
      return n;
    }

    const ins = db.prepare(`
      INSERT OR REPLACE INTO payroll_entries
        (period_id, employee_id, basic_pay, days_worked, days_absent,
         ot_hours, ot_amount, transport_allowance, meal_allowance, other_allowance,
         gross_pay, sss_employee, philhealth_employee, pagibig_employee, withholding_tax,
         sss_employer, philhealth_employer, pagibig_employer, sss_ec,
         regular_holiday_days, special_holiday_days, holiday_pay,
         late_minutes, late_deduction, undertime_minutes, undertime_deduction,
         night_diff_hours, night_diff_pay, leave_days, leave_pay,
         rest_day_hours, rest_day_pay,
         sss_loan, pagibig_loan, company_loan, other_deductions,
         absent_deduction, total_deductions, net_pay)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);

    // Safety net: record elapsed scheduled workdays that have no time-in as 'absent',
    // so the absent_deduction below reflects reality. Never touches today/future days.
    // Gated OFF by default — see autoAbsentEnabled().
    try { if (autoAbsentEnabled()) markAbsences(period.period_start, period.period_end); } catch (_) {}

    // "No record on a scheduled workday = absent", derived not written. Off by default.
    const useNoRecord = absentNoRecordEnabled();
    const ictx = useNoRecord ? impliedAbsentContext(period.period_start, period.period_end) : null;
    const impliedLog = [];

    let count = 0;
    for (const emp of employees) {
      const divisor  = freq === 'monthly' ? 1 : 2;
      const isDaily  = (emp.employment_type || '').toLowerCase() === 'daily';
      const dailyR   = getDailyRate(emp);
      const baseDailyR = getExactDailyRate(emp);
      const hourlyR  = getHourlyRate(emp);
      const workDays = scheduledWorkDays(emp.work_days);
      // basicPay is computed AFTER the attendance summary below: a daily-paid worker must be
      // paid for the days actually worked, not a flat 13.

      // Get active loans for auto-deduct. The instalment is capped at what is still owed,
      // net of anything already collected for THIS period (so a re-generate doesn't
      // double-count) — otherwise the final instalment collects a full amort against a
      // smaller remaining balance and over-charges the employee.
      const loans = db.prepare(
        "SELECT * FROM employee_loans WHERE employee_id=? AND status='active'"
      ).all(emp.id);
      // `balance` is kept net of every collected instalment (see applyLoanPayments), so it
      // IS the amount still owed. Do not also subtract loan_payments — that would deduct
      // each past instalment twice.
      const instalment = l => f2(Math.min(f2((l.monthly_amort || 0) / divisor), f2(Math.max(0, l.balance || 0))));
      const byType = t => f2(loans.filter(l => l.loan_type === t).reduce((s, l) => s + instalment(l), 0));
      const sssLoan  = byType('sss');
      const piLoan   = byType('pagibig');
      const coLoan   = byType('company');

      // Attendance summary for this period
      const attSummary = db.prepare(`
        SELECT
          SUM(CASE WHEN status='absent' THEN 1 ELSE 0 END) as absent_days,
          SUM(CASE WHEN status='late' THEN 1 ELSE 0 END) as late_days,
          SUM(COALESCE(late_minutes,0)) as late_minutes,
          SUM(COALESCE(undertime_minutes,0)) as undertime_minutes,
          SUM(COALESCE(overtime_hours,0)) as ot_hours,
          SUM(COALESCE(rest_day_hours,0)) as rest_day_hours,
          SUM(COALESCE(night_diff_hours,0)) as night_diff_hours,
          SUM(CASE WHEN status='leave' THEN 1 ELSE 0 END) as leave_days,
          SUM(CASE WHEN holiday_type='regular' THEN 1 ELSE 0 END) as reg_hol_days,
          SUM(CASE WHEN holiday_type='special' THEN 1 ELSE 0 END) as spec_hol_days
        FROM attendance WHERE employee_id=? AND date BETWEEN ? AND ?
      `).get(emp.id, period.period_start, period.period_end);

      // Explicitly-recorded absences, plus (when enabled) scheduled workdays with no
      // attendance row at all. A day can't be in both — implied days are precisely the
      // days with no row.
      const implied     = ictx ? impliedAbsentDates(emp, ictx) : [];
      if (implied.length) impliedLog.push({ employee_id: emp.id, name: emp.name, dates: implied });
      const absentDays  = (attSummary?.absent_days || 0) + implied.length;
      const lateMin     = attSummary?.late_minutes || 0;
      const utMin       = attSummary?.undertime_minutes || 0;
      const otHrs       = attSummary?.ot_hours || 0;
      const rdHrs       = attSummary?.rest_day_hours || 0;
      const ndHrs       = attSummary?.night_diff_hours || 0;
      const leaveDays   = attSummary?.leave_days || 0;
      const regHolDays  = attSummary?.reg_hol_days || regHols;
      const specHolDays = attSummary?.spec_hol_days || specHols;

      // Compute deductions / pays (premium rates come from the editable policy).
      const pol      = attPolicy();

      // Daily-paid staff earn only for the days they actually WORKED. Monthly-paid staff use
      // the operator's 26-duty-day basis: scheduled duty days x (monthly salary / 26), with
      // unpaid absences shown and deducted separately below. This keeps the payslip auditable:
      // a 12-duty-day cutoff starts at 12 days of salary, never a fixed 13-day half-month.
      //
      // Leave days must come out of daysPaid. A leave day is a scheduled workday and it
      // isn't 'absent', so it used to stay inside daysPaid — basicPay paid for it, and
      // then leavePay below paid for it a second time. Approved leave silently earned a
      // daily-paid worker 200% of their rate.
      const daysPaid = isDaily ? Math.max(0, workDays - absentDays - leaveDays) : workDays;
      const basicPay = f2(baseDailyR * (isDaily ? daysPaid : workDays));

      const lateDed  = f2(lateMin  * (hourlyR / 60));
      const utDed    = f2(utMin    * (hourlyR / 60));
      // Daily-paid: unworked days are simply not paid (excluded above) — deducting again
      // would double-charge them. Monthly-paid: deduct absences from the flat salary.
      const absDed   = isDaily ? 0 : f2(absentDays * dailyR);
      const otPay    = f2(otHrs * hourlyR * pol.ot_rate);
      const ndPay    = f2(ndHrs * hourlyR * pol.nd_rate);
      // Rest-day work: the salary doesn't cover this day at all, so the FULL 130% is owed
      // (not a premium on top of something already paid, as with a holiday).
      const rdPay    = f2(rdHrs * hourlyR * (1 + (pol.rest_day_prem || 0)));
      // A monthly salary already covers approved paid leave; daily-paid must be paid for it.
      const leavePay = f2(isDaily ? leaveDays * dailyR : 0);

      // Holiday pay — DOLE rules, distinguishing worked vs unworked:
      //  • Regular holiday, worked   → +100% premium (basic already has 100% → 200% total)
      //  • Regular holiday, unworked → 100% for daily-paid; monthly salary already includes it
      //  • Special day, worked       → +30% premium (→ 130% total)
      //  • Special day, unworked     → no pay (monthly salary already includes it)
      let holPay = 0;
      for (const h of holidays) {
        const hr = db.prepare("SELECT status FROM attendance WHERE employee_id=? AND date=?").get(emp.id, h.date);
        const worked = !!hr && (hr.status === 'present' || hr.status === 'late');
        if (h.type === 'regular') {
          if (worked) holPay += dailyR * pol.reg_holiday_prem;   // extra premium on top of basic
          else if (isDaily) holPay += dailyR;                    // daily-paid still get 100% holiday pay
        } else if (h.type === 'special') {
          if (worked) holPay += dailyR * pol.special_holiday_prem; // special-day premium
        }
      }
      holPay = f2(holPay);

      // Employee-specific allowances (needed before tax — they form part of taxable comp)
      const transAllow = f2((emp.transport_allowance||0) / divisor);
      const mealAllow  = f2((emp.meal_allowance||0) / divisor);
      const otherAllow = f2((emp.other_allowance||0) / divisor);
      /* Standing monthly deduction, split across the month's periods by the same divisor as
         the allowances above — ₱1,000/month is ₱500 in each half, not ₱1,000 twice. It is
         deducted AFTER tax (it is not a statutory or de-minimis item, it is money the
         employee owes the company), so it plays no part in computeStatutory. */
      const otherDed   = f2((emp.monthly_deduction||0) / divisor);

      const workedDays = Math.max(0, workDays - absentDays);
      // Earnings can never be negative: a fully-absent employee earns 0, they don't owe the company.
      const grossPay   = f2(Math.max(0, basicPay + otPay + ndPay + rdPay + holPay + leavePay - absDed + transAllow + mealAllow + otherAllow));

      const st = computeStatutory(emp, { grossPay, transAllow, mealAllow, freq, dailyRate: dailyR });
      const sssEmp = st.sss_employee, phEmp = st.philhealth_employee, piEmp = st.pagibig_employee;
      const sssEr  = st.sss_employer, phEr  = st.philhealth_employer, piEr = st.pagibig_employer;
      const ec     = st.sss_ec,       tax   = st.withholding_tax;

      const totalDed   = f2(sssEmp + phEmp + piEmp + tax + lateDed + utDed + sssLoan + piLoan + coLoan + otherDed);
      const netPay     = f2(Math.max(0, grossPay - totalDed));

      ins.run(
        period.id, emp.id, basicPay, workedDays, absentDays,
        otHrs, otPay, transAllow, mealAllow, otherAllow,
        grossPay, sssEmp, phEmp, piEmp, tax,
        sssEr, phEr, piEr, ec,
        regHolDays, specHolDays, holPay,
        lateMin, lateDed, utMin, utDed,
        ndHrs, ndPay, leaveDays, leavePay,
        rdHrs, rdPay,
        sssLoan, piLoan, coLoan, otherDed,
        absDed, totalDed, netPay
      );
      count++;
    }

    // Mark period as computed
    db.prepare("UPDATE payroll_periods SET status='computed' WHERE id=?").run(period.id);
    const impliedTotal = impliedLog.reduce((s, r) => s + r.dates.length, 0);
    logPayroll(period.id, 'generated', actorOf(req),
      `${count} entries computed` + (impliedTotal ? ` — ${impliedTotal} absence(s) inferred from missing attendance` : ''));
    res.json({
      message: `${count} entries generated`,
      count,
      // Never dock someone silently: name every inferred absence in the response.
      no_record_absences: useNoRecord ? impliedLog : null,
      no_record_absences_total: useNoRecord ? impliedTotal : null,
      judged_through: ictx ? ictx.upTo : null,
      duty_days_counted_through: countedThrough,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/payroll/periods/:id/absence-preview
// Who would be docked, and why — WITHOUT generating. Shows explicit absences and, when
// "no record = absent" is on, the inferred ones with the exact peso cost of each.
router.get('/periods/:id/absence-preview', (req, res) => {
  try {
    const period = db.prepare('SELECT * FROM payroll_periods WHERE id=?').get(req.params.id);
    if (!period) return res.status(404).json({ error: 'Period not found' });
    const employees = db.prepare(`SELECT e.*, ws.work_days FROM employees e
      LEFT JOIN work_schedules ws ON ws.id = e.schedule_id WHERE e.status='active' AND COALESCE(e.employment_type,'') <> 'contractor'`).all();
    const ctx = impliedAbsentContext(period.period_start, period.period_end);
    const enabled = absentNoRecordEnabled();

    const rows = employees.map(emp => {
      const dailyR = getDailyRate(emp);
      const isDaily = (emp.employment_type || '').toLowerCase() === 'daily';
      const explicit = db.prepare("SELECT date FROM attendance WHERE employee_id=? AND status='absent' AND date BETWEEN ? AND ? ORDER BY date")
        .all(emp.id, period.period_start, period.period_end).map(r => r.date);
      const inferred = impliedAbsentDates(emp, ctx);
      const total = explicit.length + (enabled ? inferred.length : 0);
      return {
        employee_id: emp.id, name: emp.name, daily_rate: dailyR,
        explicit_absences: explicit,
        inferred_absences: inferred,           // shown even when disabled, so you can see what it WOULD do
        counted_absences: total,
        // daily-paid simply aren't paid for the day; monthly-paid have it deducted
        cost: f2(total * dailyR),
        basis: isDaily ? 'unpaid day (daily-rate)' : 'deducted from monthly salary',
      };
    }).filter(r => r.explicit_absences.length || r.inferred_absences.length);

    res.json({
      period: { id: period.id, name: period.name, start: period.period_start, end: period.period_end, status: period.status },
      no_record_absent_enabled: enabled,
      judged_through: ctx.upTo,
      skipped_blackout_days: ctx.dates.filter(d => (ctx.cov[d] || 0) === 0 && !ctx.hol.has(d)),
      rows,
      total_cost: f2(rows.reduce((s, r) => s + r.cost, 0)),
      note: enabled
        ? 'Inferred absences WILL be deducted when you generate this period.'
        : 'Inferred absences are shown for review only — "no record = absent" is currently OFF.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/payroll/attendance/off-schedule?start=&end=
// Duty recorded on a day the employee was NOT scheduled (rest day / holiday). This is
// never paid automatically — it has to be approved as overtime or holiday work. The
// endpoint exists because the alternative is that nobody ever finds out they worked.
router.get('/attendance/off-schedule', (req, res) => {
  try {
    const end   = req.query.end   || _todayStr();
    const start = req.query.start || _shiftDay(end, -30);
    const rows = db.prepare(`SELECT a.id, a.employee_id, a.date, a.status, a.time_in, a.time_out,
        a.hours_worked, a.overtime_hours, e.name, ws.work_days
      FROM attendance a JOIN employees e ON e.id=a.employee_id
      LEFT JOIN work_schedules ws ON ws.id=e.schedule_id
      WHERE a.date BETWEEN ? AND ? AND COALESCE(e.status,'active')='active'
        AND a.status IN ('present','late') ORDER BY a.date DESC, e.name`).all(start, end);

    const isHol = db.prepare('SELECT type FROM holidays WHERE date=?');
    const approved = db.prepare(`SELECT ot_type, hours FROM ot_requests
      WHERE employee_id=? AND date=? AND status='approved'`);

    const out = [];
    for (const r of rows) {
      const dows = new Set(String(r.work_days || '').split(',').map(s => s.trim()).filter(Boolean));
      const dow  = String(new Date(r.date + 'T00:00:00').getDay());
      const hol  = isHol.get(r.date);
      const scheduled = dows.has(dow);
      if (scheduled && !hol) continue;                        // ordinary scheduled workday
      const ap = approved.all(r.employee_id, r.date);
      out.push({
        attendance_id: r.id, employee_id: r.employee_id, name: r.name, date: r.date,
        reason: hol ? `${hol.type} holiday` : 'rest day (not scheduled)',
        time_in: r.time_in, time_out: r.time_out, hours_worked: r.hours_worked,
        approved: ap.length > 0,
        approved_as: ap.map(a => `${a.ot_type} ${a.hours}h`).join(', ') || null,
      });
    }
    const pending = out.filter(r => !r.approved);
    res.json({
      start, end, rows: out, pending_count: pending.length,
      note: 'Work outside the schedule is not paid unless it is approved (Requests → Overtime / Holiday work).',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Payroll Entries ───────────────────────────────────────────────────────────

router.get('/periods/:id/entries', (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT pe.*, e.name as employee_name, e.position, e.department,
             e.sss_no, e.philhealth_no, e.pagibig_no, e.tin, e.pay_frequency,
             e.basic_salary, e.employment_type, e.bank_name, e.bank_account
      FROM payroll_entries pe JOIN employees e ON pe.employee_id = e.id
      WHERE pe.period_id = ? ORDER BY e.name
    `).all(req.params.id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/entries/:id', ensureEntryUnlocked, (req, res) => {
  try {
    const e = req.body;
    // The entry-edit form doesn't render every column. A field the client never sends
    // must keep its stored value — otherwise editing an entry silently zeroes rest-day
    // pay (and any earnings column added later that the form doesn't know about).
    const cur = db.prepare('SELECT * FROM payroll_entries WHERE id=?').get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Entry not found' });
    for (const k of ['rest_day_hours', 'rest_day_pay']) {
      if (e[k] === undefined) e[k] = cur[k] || 0;
    }

    const grossPay = f2(Math.max(0,
      (e.basic_pay||0) + (e.ot_amount||0) + (e.night_diff_pay||0) + (e.rest_day_pay||0) + (e.holiday_pay||0) +
      (e.leave_pay||0) + (e.transport_allowance||0) + (e.meal_allowance||0) + (e.other_allowance||0) -
      (e.absent_deduction||0)
    ));
    const totalDed = f2(
      (e.sss_employee||0) + (e.philhealth_employee||0) + (e.pagibig_employee||0) +
      (e.withholding_tax||0) + (e.late_deduction||0) + (e.undertime_deduction||0) +
      (e.sss_loan||0) + (e.pagibig_loan||0) + (e.company_loan||0) + (e.other_deductions||0)
    );
    const netPay = f2(Math.max(0, grossPay - totalDed));

    db.prepare(`
      UPDATE payroll_entries SET
        basic_pay=?, days_worked=?, days_absent=?,
        ot_hours=?, ot_amount=?,
        late_minutes=?, late_deduction=?, undertime_minutes=?, undertime_deduction=?,
        night_diff_hours=?, night_diff_pay=?,
        regular_holiday_days=?, special_holiday_days=?, holiday_pay=?,
        leave_days=?, leave_pay=?,
        rest_day_hours=?, rest_day_pay=?,
        transport_allowance=?, meal_allowance=?, other_allowance=?,
        gross_pay=?,
        sss_employee=?, philhealth_employee=?, pagibig_employee=?, withholding_tax=?,
        sss_employer=?, philhealth_employer=?, pagibig_employer=?, sss_ec=?,
        sss_loan=?, pagibig_loan=?, company_loan=?, other_deductions=?,
        absent_deduction=?, total_deductions=?, net_pay=?, notes=?
      WHERE id=?
    `).run(
      n(e.basic_pay), n(e.days_worked), n(e.days_absent),
      n(e.ot_hours), n(e.ot_amount),
      n(e.late_minutes)||0, n(e.late_deduction)||0, n(e.undertime_minutes)||0, n(e.undertime_deduction)||0,
      n(e.night_diff_hours)||0, n(e.night_diff_pay)||0,
      n(e.regular_holiday_days)||0, n(e.special_holiday_days)||0, n(e.holiday_pay)||0,
      n(e.leave_days)||0, n(e.leave_pay)||0,
      n(e.rest_day_hours)||0, n(e.rest_day_pay)||0,
      n(e.transport_allowance)||0, n(e.meal_allowance)||0, n(e.other_allowance)||0,
      grossPay,
      n(e.sss_employee)||0, n(e.philhealth_employee)||0, n(e.pagibig_employee)||0, n(e.withholding_tax)||0,
      n(e.sss_employer)||0, n(e.philhealth_employer)||0, n(e.pagibig_employer)||0, n(e.sss_ec)||0,
      n(e.sss_loan)||0, n(e.pagibig_loan)||0, n(e.company_loan)||0, n(e.other_deductions)||0,
      n(e.absent_deduction)||0, totalDed, netPay, n(e.notes),
      req.params.id
    );
    try { const pe = db.prepare('SELECT pe.period_id, emp.name FROM payroll_entries pe JOIN employees emp ON pe.employee_id=emp.id WHERE pe.id=?').get(req.params.id);
      if (pe) logPayroll(pe.period_id, 'entry_edited', actorOf(req), `${pe.name}: net ${netPay}`); } catch (_) {}
    res.json({ message: 'Updated', gross_pay: grossPay, total_deductions: totalDed, net_pay: netPay });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Recompute contributions for one entry
router.post('/entries/:id/recompute', (req, res) => {
  try {
    const entry = db.prepare(`
      SELECT pe.*, e.basic_salary, e.daily_rate, e.hourly_rate, e.pay_frequency, e.employment_type,
             e.benefit_sss, e.benefit_philhealth, e.benefit_pagibig, e.benefit_bir
      FROM payroll_entries pe JOIN employees e ON pe.employee_id = e.id WHERE pe.id=?
    `).get(req.params.id);
    if (!entry) return res.status(404).json({ error: 'Not found' });

    const period = db.prepare('SELECT frequency FROM payroll_periods WHERE id=?').get(entry.period_id);
    const freq   = (period && period.frequency) || entry.pay_frequency || 'semi-monthly';

    // Same rule the generator applies — including the benefit_* exemptions, the
    // de-minimis-free tax base, and statutory coverage for daily-paid staff.
    res.json(computeStatutory(entry, {
      grossPay:   entry.gross_pay || entry.basic_pay || 0,
      transAllow: entry.transport_allowance || 0,
      mealAllow:  entry.meal_allowance || 0,
      freq,
      dailyRate:  getDailyRate(entry),
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Approval lifecycle + audit (record-keeping) ───────────────────────────────
// Snapshot every entry's payslip so the archive is immutable after approval.
function archivePayslips(periodId, actor) {
  const rows = db.prepare(`SELECT pe.*, e.name AS employee_name, e.position, e.department, e.employment_type,
      e.sss_no, e.philhealth_no, e.pagibig_no, e.tin, e.bank_name, e.bank_account
    FROM payroll_entries pe JOIN employees e ON pe.employee_id=e.id WHERE pe.period_id=?`).all(periodId);
  db.prepare('DELETE FROM payslip_archive WHERE period_id=?').run(periodId);
  const ins = db.prepare(`INSERT INTO payslip_archive (period_id, employee_id, employee_name, net_pay, gross_pay, data, archived_by)
    VALUES (?,?,?,?,?,?,?)`);
  for (const r of rows) ins.run(periodId, r.employee_id, r.employee_name, r.net_pay || 0, r.gross_pay || 0, JSON.stringify(r), actor || null);
  return rows.length;
}

// Approve & lock a period: freeze entries, archive payslips.
router.post('/periods/:id/approve', (req, res) => {
  try {
    const period = db.prepare('SELECT * FROM payroll_periods WHERE id=?').get(req.params.id);
    if (!period) return res.status(404).json({ error: 'Period not found' });
    if (isLockedStatus(period.status)) return res.status(400).json({ error: 'Period is already ' + period.status + '.' });
    const cnt = db.prepare('SELECT COUNT(*) AS c FROM payroll_entries WHERE period_id=?').get(req.params.id).c;
    if (!cnt) return res.status(400).json({ error: 'No entries to approve — generate payroll first.' });
    const actor = actorOf(req);
    const n = archivePayslips(req.params.id, actor);
    db.prepare("UPDATE payroll_periods SET status='approved', approved_by=?, approved_at=datetime('now','localtime') WHERE id=?").run(actor, req.params.id);
    logPayroll(req.params.id, 'approved', actor, `Locked & archived ${n} payslip(s)`);
    res.json({ ok: true, archived: n });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Reopen a locked period (requires a reason, fully logged).
router.post('/periods/:id/reopen', (req, res) => {
  try {
    const period = db.prepare('SELECT * FROM payroll_periods WHERE id=?').get(req.params.id);
    if (!period) return res.status(404).json({ error: 'Period not found' });
    if (!isLockedStatus(period.status)) return res.status(400).json({ error: 'Period is not locked.' });
    const reason = (req.body && String(req.body.reason || '').trim());
    if (!reason) return res.status(400).json({ error: 'A reason is required to reopen a locked payroll.' });

    // Reopening a PAID period un-pays it. Any loan instalments it collected have to go back
    // onto the balance, or the employee keeps a debt reduction for a payroll that no longer
    // exists — and the next generate would collect the same instalment again.
    let reversed = 0, reversedTotal = 0;
    db.transaction(() => {
      const paid = db.prepare('SELECT * FROM loan_payments WHERE period_id=?').all(req.params.id);
      for (const p of paid) {
        const l = db.prepare('SELECT * FROM employee_loans WHERE id=?').get(p.loan_id);
        if (l) db.prepare("UPDATE employee_loans SET balance=?, status='active', updated_at=CURRENT_TIMESTAMP WHERE id=?")
          .run(f2((l.balance || 0) + (p.amount || 0)), l.id);
        reversed++; reversedTotal = f2(reversedTotal + (p.amount || 0));
      }
      db.prepare('DELETE FROM loan_payments WHERE period_id=?').run(req.params.id);
      db.prepare("UPDATE payroll_periods SET status='computed', approved_by=NULL, approved_at=NULL, paid_by=NULL, paid_at=NULL WHERE id=?").run(req.params.id);
      // The period is no longer paid, so the salaries entry must come off the books too —
      // otherwise the P&L keeps expensing a payroll that was rolled back. Marking it paid
      // again re-posts it (postPayrollJournal is idempotent).
      try {
        for (const e of db.prepare('SELECT id FROM journal_entries WHERE reference=?').all('payroll:' + req.params.id)) {
          db.prepare('DELETE FROM journal_lines WHERE entry_id=?').run(e.id);
          db.prepare('DELETE FROM journal_entries WHERE id=?').run(e.id);
        }
      } catch (_) {}
    })();

    logPayroll(req.params.id, 'reopened', actorOf(req),
      reason + (reversed ? ` — reversed ${reversed} loan instalment(s), ${reversedTotal} returned to balances` : ''));
    res.json({ ok: true, loans_reversed: reversed, loans_reversed_total: reversedTotal });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Apply this period's loan deductions to the loan balances. Called when a period is PAID —
 * the money has actually left, so the debt has actually shrunk.
 *
 * Idempotent by UNIQUE(loan_id, period_id): marking an already-paid period paid again
 * inserts nothing and collects nothing. Allocation mirrors the generator exactly (amort ÷
 * divisor, capped at what's still owed), so the sum of per-loan collections equals the
 * deduction that appeared on the payslip.
 */
function applyLoanPayments(periodId, actor) {
  const period = db.prepare('SELECT * FROM payroll_periods WHERE id=?').get(periodId);
  if (!period) return { applied: 0, total: 0 };
  const divisor = (period.frequency === 'monthly') ? 1 : 2;
  const entries = db.prepare('SELECT employee_id FROM payroll_entries WHERE period_id=?').all(periodId);

  const existing = db.prepare('SELECT 1 AS x FROM loan_payments WHERE loan_id=? AND period_id=?');
  const ins = db.prepare('INSERT OR IGNORE INTO loan_payments (loan_id, period_id, employee_id, amount) VALUES (?,?,?,?)');
  const upd = db.prepare("UPDATE employee_loans SET balance=?, status=?, updated_at=CURRENT_TIMESTAMP WHERE id=?");

  let applied = 0, total = 0;
  db.transaction(() => {
    for (const e of entries) {
      const loans = db.prepare("SELECT * FROM employee_loans WHERE employee_id=? AND status='active'").all(e.employee_id);
      for (const l of loans) {
        if (existing.get(l.id, periodId)) continue;             // already collected for this period
        // `balance` is already net of every prior collection — it is what's still owed.
        const owed = f2(Math.max(0, l.balance || 0));
        const amt = f2(Math.min(f2((l.monthly_amort || 0) / divisor), owed));
        if (amt <= 0) continue;
        ins.run(l.id, periodId, e.employee_id, amt);
        const remaining = f2(owed - amt);
        upd.run(remaining, remaining <= 0 ? 'paid' : 'active', l.id);
        applied++; total = f2(total + amt);
      }
    }
  })();
  if (applied) logPayroll(periodId, 'loans_applied', actor, `${applied} loan instalment(s) collected, total ${total}`);
  return { applied, total };
}

// Mark a period paid (must be approved first).
router.post('/periods/:id/pay', (req, res) => {
  try {
    const period = db.prepare('SELECT * FROM payroll_periods WHERE id=?').get(req.params.id);
    if (!period) return res.status(404).json({ error: 'Period not found' });
    if (period.status !== 'approved' && period.status !== 'paid') return res.status(400).json({ error: 'Approve the period before marking it paid.' });
    const actor = actorOf(req);
    db.prepare("UPDATE payroll_periods SET status='paid', paid_by=?, paid_at=datetime('now','localtime') WHERE id=?").run(actor, req.params.id);
    // The deduction appeared on the payslip; now it must reduce the debt.
    const loans = applyLoanPayments(req.params.id, actor);
    // Salaries hit the books here — the money has left.
    const journal_entry_id = postPayrollJournal(req.params.id);
    logPayroll(req.params.id, 'paid', actor, req.body && req.body.note ? String(req.body.note).slice(0, 200) : null);
    res.json({ ok: true, loans, journal_entry_id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST /periods/backfill-journal — put ALREADY-PAID periods onto the books.
 * Payroll posting only started existing now, so periods paid before it are missing from the
 * P&L. Idempotent (postPayrollJournal replaces by reference), so running it twice is safe
 * and can never double-count. dry_run reports what it would post. */
router.post('/periods/backfill-journal', (req, res) => {
  try {
    const periods = db.prepare("SELECT id, name, pay_date FROM payroll_periods WHERE status='paid' ORDER BY id").all();
    const todo = [];
    for (const p of periods) {
      const t = db.prepare('SELECT COALESCE(SUM(gross_pay),0) g FROM payroll_entries WHERE period_id=?').get(p.id);
      if (!(f2(t.g) > 0)) continue;
      const has = db.prepare('SELECT 1 x FROM journal_entries WHERE reference=?').get('payroll:' + p.id);
      todo.push({ id: p.id, name: p.name, pay_date: p.pay_date, gross: f2(t.g), already_posted: !!has });
    }
    if (req.query.dry_run === '1' || (req.body && req.body.dry_run)) return res.json({ dry_run: true, periods: todo });
    let posted = 0;
    for (const p of todo) if (postPayrollJournal(p.id)) posted++;
    res.json({ message: `Posted ${posted} paid payroll period(s) to the journal`, posted, periods: todo });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Loan collections recorded against a period (what the payslip deduction actually paid off).
router.get('/periods/:id/loan-payments', (req, res) => {
  try {
    res.json(db.prepare(`SELECT lp.*, e.name AS employee_name, l.loan_type, l.balance AS balance_now
      FROM loan_payments lp JOIN employee_loans l ON l.id=lp.loan_id
      LEFT JOIN employees e ON e.id=lp.employee_id
      WHERE lp.period_id=? ORDER BY e.name`).all(req.params.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Per-period audit trail.
router.get('/periods/:id/audit', (req, res) => {
  try { res.json(db.prepare('SELECT * FROM payroll_audit WHERE period_id=? ORDER BY id DESC').all(req.params.id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Archived (immutable) payslips for a period.
router.get('/periods/:id/archive', (req, res) => {
  try { res.json(db.prepare('SELECT id, employee_id, employee_name, net_pay, gross_pay, archived_by, created_at FROM payslip_archive WHERE period_id=? ORDER BY employee_name').all(req.params.id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── CSV exports: register + statutory remittance forms ────────────────────────
function csvCell(v) { if (v == null) return ''; const s = String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
function toCsv(headers, rows) { return [headers.map(csvCell).join(',')].concat(rows.map(r => r.map(csvCell).join(','))).join('\r\n'); }
function sendCsv(res, filename, csv) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');   // never edge-cache payroll exports
  res.send('﻿' + csv);   // BOM so Excel reads UTF-8
}
function periodEntries(periodId) {
  return db.prepare(`SELECT pe.*, e.name AS employee_name, e.position, e.department, e.employment_type,
      e.basic_salary, e.sss_no, e.philhealth_no, e.pagibig_no, e.tin, e.bank_name, e.bank_account
    FROM payroll_entries pe JOIN employees e ON pe.employee_id=e.id
    WHERE pe.period_id=? ORDER BY e.department, e.name`).all(periodId);
}
function periodMeta(periodId) { return db.prepare('SELECT * FROM payroll_periods WHERE id=?').get(periodId); }
function slug(s) { return String(s || '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'period'; }

// Full payroll register (all components) as CSV.
router.get('/periods/:id/register.csv', (req, res) => {
  try {
    const period = periodMeta(req.params.id); if (!period) return res.status(404).json({ error: 'Period not found' });
    const rows = periodEntries(req.params.id);
    // Every component of gross must appear, or the register can't be reconciled. Rest-day
    // pay was missing because it's new; ABSENCES were missing from the start — they are
    // netted out of gross_pay, not counted in total_deductions, so a row could read
    // "Basic 6,000 … Gross 4,153.84" with nothing on it explaining the difference.
    const headers = ['Employee', 'Position', 'Department', 'Basic Pay', 'OT', 'Night Diff', 'Rest Day', 'Holiday', 'Leave',
      'Allowances', 'Absences (-)', 'Gross Pay', 'SSS', 'PhilHealth', 'Pag-IBIG', 'Withholding Tax',
      'Late/UT', 'Loans', 'Other Ded.', 'Total Deductions', 'Net Pay'];
    const body = rows.map(r => [r.employee_name, r.position, r.department,
      r.basic_pay || 0, r.ot_amount || 0, r.night_diff_pay || 0, r.rest_day_pay || 0, r.holiday_pay || 0, r.leave_pay || 0,
      (r.transport_allowance || 0) + (r.meal_allowance || 0) + (r.other_allowance || 0),
      r.absent_deduction || 0, r.gross_pay || 0,
      r.sss_employee || 0, r.philhealth_employee || 0, r.pagibig_employee || 0, r.withholding_tax || 0,
      (r.late_deduction || 0) + (r.undertime_deduction || 0), (r.sss_loan || 0) + (r.pagibig_loan || 0) + (r.company_loan || 0),
      r.other_deductions || 0, r.total_deductions || 0, r.net_pay || 0]);
    sendCsv(res, `payroll-register-${slug(period.name)}.csv`, toCsv(headers, body));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// SSS R3 contribution list.
router.get('/periods/:id/export/sss.csv', (req, res) => {
  try {
    const period = periodMeta(req.params.id); if (!period) return res.status(404).json({ error: 'Period not found' });
    const rows = periodEntries(req.params.id).filter(r => (r.sss_employee || r.sss_employer));
    const headers = ['SSS No', 'Employee Name', 'SS Salary Credit (Basic)', 'EE Share', 'ER Share', 'EC', 'Total'];
    const body = rows.map(r => [r.sss_no || '', r.employee_name, r.basic_salary || 0,
      r.sss_employee || 0, r.sss_employer || 0, r.sss_ec || 0,
      f2((r.sss_employee || 0) + (r.sss_employer || 0) + (r.sss_ec || 0))]);
    sendCsv(res, `SSS-R3-${slug(period.name)}.csv`, toCsv(headers, body));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PhilHealth RF1 contribution list.
router.get('/periods/:id/export/philhealth.csv', (req, res) => {
  try {
    const period = periodMeta(req.params.id); if (!period) return res.status(404).json({ error: 'Period not found' });
    const rows = periodEntries(req.params.id).filter(r => (r.philhealth_employee || r.philhealth_employer));
    const headers = ['PhilHealth No', 'Employee Name', 'Monthly Basic Salary', 'EE Share', 'ER Share', 'Total'];
    const body = rows.map(r => [r.philhealth_no || '', r.employee_name, r.basic_salary || 0,
      r.philhealth_employee || 0, r.philhealth_employer || 0,
      f2((r.philhealth_employee || 0) + (r.philhealth_employer || 0))]);
    sendCsv(res, `PhilHealth-RF1-${slug(period.name)}.csv`, toCsv(headers, body));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Pag-IBIG (HDMF) contribution list.
router.get('/periods/:id/export/pagibig.csv', (req, res) => {
  try {
    const period = periodMeta(req.params.id); if (!period) return res.status(404).json({ error: 'Period not found' });
    const rows = periodEntries(req.params.id).filter(r => (r.pagibig_employee || r.pagibig_employer));
    const headers = ['Pag-IBIG MID No', 'Employee Name', 'EE Share', 'ER Share', 'Total'];
    const body = rows.map(r => [r.pagibig_no || '', r.employee_name,
      r.pagibig_employee || 0, r.pagibig_employer || 0,
      f2((r.pagibig_employee || 0) + (r.pagibig_employer || 0))]);
    sendCsv(res, `PagIBIG-${slug(period.name)}.csv`, toCsv(headers, body));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// BIR alphalist-style withholding tax list.
router.get('/periods/:id/export/bir.csv', (req, res) => {
  try {
    const period = periodMeta(req.params.id); if (!period) return res.status(404).json({ error: 'Period not found' });
    const rows = periodEntries(req.params.id);
    const headers = ['TIN', 'Employee Name', 'Gross Compensation', 'Non-Taxable (SSS+PH+HDMF)', 'Taxable Compensation', 'Tax Withheld'];
    const body = rows.map(r => {
      const nonTax = f2((r.sss_employee || 0) + (r.philhealth_employee || 0) + (r.pagibig_employee || 0));
      const taxable = f2((r.gross_pay || 0) - nonTax);
      return [r.tin || '', r.employee_name, r.gross_pay || 0, nonTax, taxable, r.withholding_tax || 0];
    });
    sendCsv(res, `BIR-alphalist-${slug(period.name)}.csv`, toCsv(headers, body));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Payroll Register ──────────────────────────────────────────────────────────

router.get('/periods/:id/register', (req, res) => {
  try {
    const period = db.prepare('SELECT * FROM payroll_periods WHERE id=?').get(req.params.id);
    if (!period) return res.status(404).json({ error: 'Period not found' });
    const entries = db.prepare(`
      SELECT pe.*, e.name as employee_name, e.position, e.department, e.employment_type,
             e.pay_frequency, e.basic_salary, e.sss_no, e.philhealth_no, e.pagibig_no, e.tin,
             e.bank_name, e.bank_account
      FROM payroll_entries pe JOIN employees e ON pe.employee_id = e.id
      WHERE pe.period_id = ? ORDER BY e.department, e.name
    `).all(req.params.id);

    // Whatever is listed here is what gets totalled. A component omitted from `zero` is
    // silently dropped from the totals, so this list must track every money column.
    const zero = {
      basic_pay:0, ot_amount:0, night_diff_pay:0, rest_day_pay:0, holiday_pay:0, leave_pay:0,
      transport_allowance:0, meal_allowance:0, other_allowance:0, gross_pay:0,
      sss_employee:0, philhealth_employee:0, pagibig_employee:0, withholding_tax:0,
      late_deduction:0, undertime_deduction:0, absent_deduction:0,
      sss_loan:0, pagibig_loan:0, company_loan:0, other_deductions:0,
      total_deductions:0, net_pay:0,
      sss_employer:0, philhealth_employer:0, pagibig_employer:0, sss_ec:0,
    };
    const totals = entries.reduce((a, e) => {
      Object.keys(zero).forEach(k => { a[k] = f2(a[k] + (e[k]||0)); });
      return a;
    }, {...zero});

    // Prove the register adds up rather than assuming it. If a future earnings column is
    // added and forgotten here, this catches it instead of a payslip that doesn't foot.
    const earnings = f2(totals.basic_pay + totals.ot_amount + totals.night_diff_pay + totals.rest_day_pay +
      totals.holiday_pay + totals.leave_pay + totals.transport_allowance + totals.meal_allowance + totals.other_allowance);
    // Both floors mirror the engine (Math.max(0, …)): earnings can't go negative, and a
    // fully-absent employee nets zero rather than owing the company money.
    const grossCheck = f2(Math.max(0, earnings - totals.absent_deduction));
    const netCheck   = f2(Math.max(0, totals.gross_pay - totals.total_deductions));
    // Tolerance scales with headcount — each row is rounded to 2dp independently.
    const tol = 0.005 * Math.max(1, entries.length) + 0.005;
    const reconciles = Math.abs(grossCheck - totals.gross_pay) <= tol && Math.abs(netCheck - totals.net_pay) <= tol;

    res.json({ period, entries, totals,
      reconciliation: {
        earnings, less_absences: totals.absent_deduction, computed_gross: grossCheck, reported_gross: totals.gross_pay,
        computed_net: netCheck, reported_net: totals.net_pay, reconciles,
      } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Government Remittance Summary ─────────────────────────────────────────────

router.get('/periods/:id/remittance', (req, res) => {
  try {
    const entries = db.prepare(`
      SELECT pe.*, e.name, e.sss_no, e.philhealth_no, e.pagibig_no, e.tin
      FROM payroll_entries pe JOIN employees e ON pe.employee_id = e.id
      WHERE pe.period_id = ?
    `).all(req.params.id);
    const zero = {
      sss_employee:0, sss_employer:0, sss_ec:0,
      philhealth_employee:0, philhealth_employer:0,
      pagibig_employee:0, pagibig_employer:0,
      withholding_tax:0, gross_pay:0, net_pay:0
    };
    const totals = entries.reduce((a, e) => {
      Object.keys(zero).forEach(k => { a[k] = f2(a[k] + (e[k]||0)); });
      return a;
    }, {...zero});
    res.json({ entries, totals });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Monthly roll-up: SSS/PhilHealth/Pag-IBIG/BIR file MONTHLY, but payroll here is semi-monthly.
// This sums every period whose period_end falls in the month, grouped per employee — same
// { entries, totals } shape as /periods/:id/remittance so the UI reuses one renderer.
// Accepts ?month=YYYY-MM, or ?period_id=N to resolve the month from that period.
router.get('/remittance-monthly', (req, res) => {
  try {
    let month = String(req.query.month || '');
    if (!month && req.query.period_id) {
      const p = db.prepare("SELECT strftime('%Y-%m', period_end) m FROM payroll_periods WHERE id=?").get(req.query.period_id);
      month = p && p.m || '';
    }
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'month=YYYY-MM (or period_id) required' });
    const entries = db.prepare(`
      SELECT e.id AS employee_id, e.name, e.sss_no, e.philhealth_no, e.pagibig_no, e.tin,
        COALESCE(SUM(pe.sss_employee),0)       AS sss_employee,
        COALESCE(SUM(pe.sss_employer),0)       AS sss_employer,
        COALESCE(SUM(pe.sss_ec),0)             AS sss_ec,
        COALESCE(SUM(pe.philhealth_employee),0) AS philhealth_employee,
        COALESCE(SUM(pe.philhealth_employer),0) AS philhealth_employer,
        COALESCE(SUM(pe.pagibig_employee),0)   AS pagibig_employee,
        COALESCE(SUM(pe.pagibig_employer),0)   AS pagibig_employer,
        COALESCE(SUM(pe.withholding_tax),0)    AS withholding_tax,
        COALESCE(SUM(pe.gross_pay),0)          AS gross_pay,
        COALESCE(SUM(pe.net_pay),0)            AS net_pay
      FROM payroll_entries pe
      JOIN payroll_periods pp ON pp.id = pe.period_id
      JOIN employees e ON e.id = pe.employee_id
      WHERE strftime('%Y-%m', pp.period_end) = ?
      GROUP BY e.id ORDER BY e.name`).all(month);
    const zero = { sss_employee:0, sss_employer:0, sss_ec:0, philhealth_employee:0, philhealth_employer:0,
      pagibig_employee:0, pagibig_employer:0, withholding_tax:0, gross_pay:0, net_pay:0 };
    const totals = entries.reduce((a, e) => { Object.keys(zero).forEach(k => { a[k] = f2(a[k] + (e[k]||0)); }); return a; }, {...zero});
    const periods = db.prepare("SELECT id, name FROM payroll_periods WHERE strftime('%Y-%m', period_end)=? ORDER BY period_start").all(month).map(r => r.name);
    res.json({ month, periods, entries, totals });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Contribution coverage by cutoff — proves the monthly SSS/PhilHealth/Pag-IBIG obligation was
 * actually split across the month's semi-monthly periods. For each employee it shows the FULL
 * monthly employee-share obligation (from computeStatutory, respecting the benefit_* flags) next
 * to what each cutoff withheld, and flags any shortfall — e.g. a first-half cutoff that was paid
 * before contributions were configured shows the whole half as under-collected. Read-only. */
router.get('/contribution-coverage', (req, res) => {
  try {
    let month = String(req.query.month || '');
    if (!month && req.query.period_id) {
      const p = db.prepare("SELECT strftime('%Y-%m', period_end) m FROM payroll_periods WHERE id=?").get(req.query.period_id);
      month = (p && p.m) || '';
    }
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'month=YYYY-MM (or period_id) required' });

    const periods = db.prepare("SELECT id, name, status FROM payroll_periods WHERE strftime('%Y-%m', period_end)=? ORDER BY period_start, id").all(month);
    const pIndex = {}; periods.forEach((p, i) => pIndex[p.id] = i);

    // Per-employee, per-cutoff withheld employee-share amounts.
    const withheldRows = db.prepare(`SELECT pe.employee_id, pe.period_id,
        COALESCE(pe.sss_employee,0) sss, COALESCE(pe.philhealth_employee,0) ph, COALESCE(pe.pagibig_employee,0) pi
      FROM payroll_entries pe JOIN payroll_periods pp ON pp.id=pe.period_id
      WHERE strftime('%Y-%m', pp.period_end)=?`).all(month);
    const wByEmp = {};
    for (const r of withheldRows) { (wByEmp[r.employee_id] = wByEmp[r.employee_id] || {})[r.period_id] = r; }

    const employees = db.prepare(`SELECT e.* FROM employees e
      WHERE e.status='active' AND COALESCE(e.employment_type,'') <> 'contractor' ORDER BY e.name`).all();

    const entries = employees.map(emp => {
      // Full monthly obligation (divisor 1) — the employee's own share only.
      const full = computeStatutory(emp, { grossPay: emp.basic_salary || 0, freq: 'monthly' });
      const expected = { sss: f2(full.sss_employee), philhealth: f2(full.philhealth_employee), pagibig: f2(full.pagibig_employee) };
      expected.total = f2(expected.sss + expected.philhealth + expected.pagibig);
      const cutoffs = periods.map(p => {
        const w = (wByEmp[emp.id] || {})[p.id] || { sss: 0, ph: 0, pi: 0 };
        return { period_id: p.id, name: p.name, status: p.status, sss: f2(w.sss), philhealth: f2(w.ph), pagibig: f2(w.pi), total: f2((+w.sss||0)+(+w.ph||0)+(+w.pi||0)) };
      });
      const withheld = cutoffs.reduce((a, c) => ({ sss: f2(a.sss+c.sss), philhealth: f2(a.philhealth+c.philhealth), pagibig: f2(a.pagibig+c.pagibig), total: f2(a.total+c.total) }), { sss:0, philhealth:0, pagibig:0, total:0 });
      const shortfall = { sss: f2(expected.sss-withheld.sss), philhealth: f2(expected.philhealth-withheld.philhealth), pagibig: f2(expected.pagibig-withheld.pagibig), total: f2(expected.total-withheld.total) };
      return { employee_id: emp.id, name: emp.name, expected, cutoffs, withheld, shortfall };
    });

    const sumF = (sel) => f2(entries.reduce((s, e) => s + sel(e), 0));
    const totals = {
      expected: { sss: sumF(e=>e.expected.sss), philhealth: sumF(e=>e.expected.philhealth), pagibig: sumF(e=>e.expected.pagibig), total: sumF(e=>e.expected.total) },
      withheld: { sss: sumF(e=>e.withheld.sss), philhealth: sumF(e=>e.withheld.philhealth), pagibig: sumF(e=>e.withheld.pagibig), total: sumF(e=>e.withheld.total) },
      shortfall:{ sss: sumF(e=>e.shortfall.sss), philhealth: sumF(e=>e.shortfall.philhealth), pagibig: sumF(e=>e.shortfall.pagibig), total: sumF(e=>e.shortfall.total) },
    };

    /* Surface any catch-up applied to this month (from the audit trail) so an earlier zero-withholding
     * cutoff reads as "caught up in <the absorbing cutoff>" rather than an unexplained gap. */
    let catch_up = null;
    try {
      const ids = periods.map(p => p.id);
      if (ids.length) {
        const row = db.prepare(`SELECT period_id, detail, created_at FROM payroll_audit
          WHERE action='contribution-catch-up' AND period_id IN (${ids.map(() => '?').join(',')})
          ORDER BY id DESC LIMIT 1`).get(...ids);
        if (row) {
          const m = /\+([0-9.]+)\s+employee-share/.exec(row.detail || '');
          const tp = periods.find(p => p.id === row.period_id);
          catch_up = { applied: true, into_period_id: row.period_id, into_period_name: tp ? tp.name : ('#' + row.period_id),
            amount: m ? f2(+m[1]) : null, at: row.created_at };
        }
      }
    } catch (_) {}

    res.json({ month, periods, entries, totals, catch_up });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Catch up a prior cutoff's missing government contribution into the month's latest UNPAID cutoff.
 * When an earlier cutoff was paid before contributions were configured, its share never got
 * withheld. This folds that shortfall into the still-editable (unpaid) cutoff so the FULL month's
 * SSS/PhilHealth/Pag-IBIG is collected once: employee-share increases raise the employee's
 * deductions (lowering net pay); employer-share/EC are corrected too so the remittance is right.
 * Refuses to touch a locked/paid cutoff. dry_run=true previews without writing. Idempotent —
 * once the month is fully covered it changes nothing. Tax is left untouched: the catch-up belongs
 * to the prior period, so it must not alter this cutoff's tax base. */
router.post('/contribution-coverage/catch-up', (req, res) => {
  try {
    const b = req.body || {};
    let month = String(b.month || '');
    if (!month && b.period_id) {
      const p = db.prepare("SELECT strftime('%Y-%m', period_end) m FROM payroll_periods WHERE id=?").get(b.period_id);
      month = (p && p.m) || '';
    }
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'month=YYYY-MM (or period_id) required' });
    const dryRun = !!b.dry_run;

    const periods = db.prepare("SELECT id, name, status FROM payroll_periods WHERE strftime('%Y-%m', period_end)=? ORDER BY period_start, id").all(month);
    if (!periods.length) return res.status(400).json({ error: 'No payroll periods in ' + month });
    const target = [...periods].reverse().find(p => !isLockedStatus(p.status));
    if (!target) return res.status(423).json({ error: 'Every cutoff in ' + month + ' is locked/paid — no unpaid cutoff can absorb the catch-up.' });

    const wRows = db.prepare(`SELECT pe.employee_id, pe.period_id,
        COALESCE(pe.sss_employee,0) se, COALESCE(pe.philhealth_employee,0) pe2, COALESCE(pe.pagibig_employee,0) pi,
        COALESCE(pe.sss_employer,0) ser, COALESCE(pe.philhealth_employer,0) per, COALESCE(pe.pagibig_employer,0) pir, COALESCE(pe.sss_ec,0) ec
      FROM payroll_entries pe JOIN payroll_periods pp ON pp.id=pe.period_id
      WHERE strftime('%Y-%m', pp.period_end)=?`).all(month);
    const byEmp = {};
    for (const r of wRows) (byEmp[r.employee_id] = byEmp[r.employee_id] || {})[r.period_id] = r;
    const targetEntries = {};
    for (const e of db.prepare('SELECT * FROM payroll_entries WHERE period_id=?').all(target.id)) targetEntries[e.employee_id] = e;

    const employees = db.prepare(`SELECT * FROM employees WHERE status='active' AND COALESCE(employment_type,'') <> 'contractor'`).all();
    const KEYS = ['se','pe','pi','ser','per','pir','ec'];
    const changes = [];
    for (const emp of employees) {
      const te = targetEntries[emp.id];
      if (!te) continue;                                    // no entry in the target cutoff to absorb into
      const full = computeStatutory(emp, { grossPay: emp.basic_salary || 0, freq: 'monthly' });
      const expMonth = { se:f2(full.sss_employee), pe:f2(full.philhealth_employee), pi:f2(full.pagibig_employee),
                         ser:f2(full.sss_employer), per:f2(full.philhealth_employer), pir:f2(full.pagibig_employer), ec:f2(full.sss_ec) };
      const emps = byEmp[emp.id] || {};
      const monthSum = {}; for (const k of KEYS) monthSum[k] = f2(Object.values(emps).reduce((a, r) => a + (+r[k === 'pe' ? 'pe2' : k] || 0), 0));
      const cur = { se:+te.sss_employee||0, pe:+te.philhealth_employee||0, pi:+te.pagibig_employee||0,
                    ser:+te.sss_employer||0, per:+te.philhealth_employer||0, pir:+te.pagibig_employer||0, ec:+te.sss_ec||0 };
      const desired = {}; let increaseEE = 0, changed = false;
      for (const k of KEYS) {
        const others = f2(monthSum[k] - cur[k]);
        let d = f2(expMonth[k] - others);
        if (d < cur[k]) d = cur[k];                          // catch-up only ADDS, never reduces
        desired[k] = d;
        if (d > cur[k] + 0.001) { changed = true; if (k === 'se' || k === 'pe' || k === 'pi') increaseEE = f2(increaseEE + (d - cur[k])); }
      }
      if (!changed) continue;
      const newTd = f2((+te.total_deductions||0) + increaseEE);
      const wouldFloor = (+te.net_pay||0) - increaseEE < 0;
      const newNp = f2(Math.max(0, (+te.net_pay||0) - increaseEE));
      changes.push({ employee_id: emp.id, name: emp.name, cur, desired, increase_ee: increaseEE,
        old_total_deductions: f2(te.total_deductions), new_total_deductions: newTd,
        old_net_pay: f2(te.net_pay), new_net_pay: newNp, floored: wouldFloor });
    }

    const totalCatch = f2(changes.reduce((a, c) => a + c.increase_ee, 0));
    const payload = { month, target: { id: target.id, name: target.name, status: target.status },
      employees_affected: changes.length, total_employee_catch_up: totalCatch, changes };
    if (dryRun || !changes.length) return res.json({ ...payload, dry_run: true, applied: false });

    const upd = db.prepare(`UPDATE payroll_entries SET sss_employee=?, philhealth_employee=?, pagibig_employee=?,
        sss_employer=?, philhealth_employer=?, pagibig_employer=?, sss_ec=?, total_deductions=?, net_pay=?
      WHERE period_id=? AND employee_id=?`);
    db.exec('BEGIN');
    try {
      for (const c of changes) upd.run(c.desired.se, c.desired.pe, c.desired.pi, c.desired.ser, c.desired.per, c.desired.pir, c.desired.ec,
        c.new_total_deductions, c.new_net_pay, target.id, c.employee_id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    logPayroll(target.id, 'contribution-catch-up', actorOf(req),
      `Caught up prior-cutoff government contribution for ${changes.length} employee(s) into ${target.name}: +${totalCatch} employee-share withheld (month ${month}).`);
    res.json({ ...payload, dry_run: false, applied: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Year-to-date roll-up — every period in the calendar year summed per employee. Same shape as
// the period/monthly reports. Use for annualization / year-end BIR alphalist prep.
// Accepts ?year=YYYY, or ?period_id=N to resolve the year from that period.
router.get('/remittance-yearly', (req, res) => {
  try {
    let year = String(req.query.year || '');
    if (!year && req.query.period_id) {
      const p = db.prepare("SELECT strftime('%Y', period_end) y FROM payroll_periods WHERE id=?").get(req.query.period_id);
      year = p && p.y || '';
    }
    if (!/^\d{4}$/.test(year)) return res.status(400).json({ error: 'year=YYYY (or period_id) required' });
    const entries = db.prepare(`
      SELECT e.id AS employee_id, e.name, e.sss_no, e.philhealth_no, e.pagibig_no, e.tin,
        COALESCE(SUM(pe.sss_employee),0)       AS sss_employee,
        COALESCE(SUM(pe.sss_employer),0)       AS sss_employer,
        COALESCE(SUM(pe.sss_ec),0)             AS sss_ec,
        COALESCE(SUM(pe.philhealth_employee),0) AS philhealth_employee,
        COALESCE(SUM(pe.philhealth_employer),0) AS philhealth_employer,
        COALESCE(SUM(pe.pagibig_employee),0)   AS pagibig_employee,
        COALESCE(SUM(pe.pagibig_employer),0)   AS pagibig_employer,
        COALESCE(SUM(pe.withholding_tax),0)    AS withholding_tax,
        COALESCE(SUM(pe.gross_pay),0)          AS gross_pay,
        COALESCE(SUM(pe.net_pay),0)            AS net_pay
      FROM payroll_entries pe
      JOIN payroll_periods pp ON pp.id = pe.period_id
      JOIN employees e ON e.id = pe.employee_id
      WHERE strftime('%Y', pp.period_end) = ?
      GROUP BY e.id ORDER BY e.name`).all(year);
    const zero = { sss_employee:0, sss_employer:0, sss_ec:0, philhealth_employee:0, philhealth_employer:0,
      pagibig_employee:0, pagibig_employer:0, withholding_tax:0, gross_pay:0, net_pay:0 };
    const totals = entries.reduce((a, e) => { Object.keys(zero).forEach(k => { a[k] = f2(a[k] + (e[k]||0)); }); return a; }, {...zero});
    const periodCount = db.prepare("SELECT COUNT(*) c FROM payroll_periods WHERE strftime('%Y', period_end)=?").get(year).c;
    res.json({ year, period_count: periodCount, entries, totals });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Bank Credit Advice ────────────────────────────────────────────────────────

router.get('/periods/:id/bank-credit', (req, res) => {
  try {
    const period = db.prepare('SELECT * FROM payroll_periods WHERE id=?').get(req.params.id);
    const entries = db.prepare(`
      SELECT e.name as employee_name, e.position, e.department,
             e.bank_name, e.bank_account, pe.net_pay
      FROM payroll_entries pe JOIN employees e ON pe.employee_id = e.id
      WHERE pe.period_id = ? ORDER BY e.name
    `).all(req.params.id);
    const total = entries.reduce((s,e)=>+(s+(e.net_pay||0)).toFixed(2),0);
    res.json({ period, entries, total });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Disbursement payout sheet (method-aware: Bank vs GCash) ───────────────────
// Uses the employee's bank details when present, else falls back to GCash on the
// mobile number (contact). CSV via ?format=csv.
router.get('/periods/:id/payout', (req, res) => {
  try {
    const period = periodMeta(req.params.id); if (!period) return res.status(404).json({ error: 'Period not found' });
    const rows = db.prepare(`SELECT e.name, e.bank_name, e.bank_account, e.contact, pe.net_pay
      FROM payroll_entries pe JOIN employees e ON e.id=pe.employee_id WHERE pe.period_id=? ORDER BY e.name`).all(req.params.id);
    const list = rows.map(r => {
      const bank = !!(r.bank_name && r.bank_account);
      return { name: r.name, method: bank ? 'Bank' : 'GCash', channel: bank ? (r.bank_name + ' ' + r.bank_account) : (r.contact || ''), net_pay: f2(r.net_pay) };
    });
    if (req.query.format === 'csv') {
      const headers = ['Employee', 'Method', 'Account / Number', 'Net Pay'];
      return sendCsv(res, `payout-${slug(period.name)}.csv`, toCsv(headers, list.map(r => [r.name, r.method, r.channel, r.net_pay])));
    }
    res.json({ period, rows: list, total: f2(list.reduce((s, r) => s + r.net_pay, 0)) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Payslip delivery: SMS "payslip ready" to each employee (portal shows detail) ─
router.post('/periods/:id/notify-payslips', async (req, res) => {
  try {
    const sms = require('../lib/sms');
    const period = periodMeta(req.params.id); if (!period) return res.status(404).json({ error: 'Period not found' });
    const rows = db.prepare(`SELECT pe.employee_id, pe.net_pay, e.name, e.contact FROM payroll_entries pe JOIN employees e ON e.id=pe.employee_id WHERE pe.period_id=?`).all(req.params.id);
    let sent = 0, skipped = 0, duplicate = 0;
    const skippedDetail = [];
    for (const r of rows) {
      const first = (String(r.name || '').trim().split(/\s+/)[0]) || r.name;
      if (!r.contact) { skipped++; skippedDetail.push({ name: r.name, reason: 'no contact number' }); continue; }
      // The net pay used to be in this message. An SMS is plaintext on the wire, sits in
      // sms_log forever, and lands on a phone anyone can pick up. Whoever reads the notice
      // learns what that person earns. The amount belongs in the portal, behind a login.
      const msg = `Hi ${first}, your payslip for ${period.name} is ready. Open the employee portal to view it. Please do not share your login.`;
      // Keyed per (period, employee): clicking Notify twice cannot text anyone twice.
      const out = sms.enqueueSMS({ number: r.contact, message: msg, type: 'payslip',
        employee_id: r.employee_id, category: 'payslip', key: `payslip:${period.id}:${r.employee_id}` });
      if (out && out.ok) sent++;
      else if (out && out.duplicate) { duplicate++; skippedDetail.push({ name: r.name, reason: 'already notified for this period' }); }
      else { skipped++; skippedDetail.push({ name: r.name, reason: (out && out.error) || 'send failed' }); }
    }
    res.json({ ok: true, sent, skipped, duplicate, skipped_detail: skippedDetail });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── BIR Form 2316 (per employee, annual) ──────────────────────────────────────
router.get('/bir/2316', (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const jan1 = year + '-01-01', dec31 = year + '-12-31';
    const args = [jan1, dec31];
    let filter = '';
    if (req.query.employee_id) { filter = ' AND e.id=?'; args.push(req.query.employee_id); }
    const rows = db.prepare(`SELECT e.id, e.name, e.tin, e.sss_no, e.philhealth_no, e.pagibig_no, e.position,
        SUM(pe.gross_pay) AS gross, SUM(pe.sss_employee) AS sss, SUM(pe.philhealth_employee) AS ph,
        SUM(pe.pagibig_employee) AS pagibig, SUM(pe.withholding_tax) AS tax,
        SUM(pe.transport_allowance) AS trans, SUM(pe.meal_allowance) AS meal
      FROM payroll_entries pe JOIN payroll_periods pp ON pe.period_id=pp.id JOIN employees e ON e.id=pe.employee_id
      WHERE pp.period_start>=? AND pp.period_end<=?${filter} GROUP BY e.id ORDER BY e.name`).all(...args);
    const g = k => { try { return settings.get(k) || ''; } catch (_) { return ''; } };
    // lib/settings only reads app_settings, but cp_name/cp_address live in the settings table,
    // so this printed a blank company block on the 2316. lib/company reads both.
    const co = require('../lib/company').get();
    const company = { name: co.name, tin: co.tin, address: co.address };
    const out = rows.map(r => {
      const stat = f2((r.sss || 0) + (r.ph || 0) + (r.pagibig || 0));
      // De-minimis transport/meal allowances ARE in gross_pay but were excluded from the
      // withholding base by computeStatutory(). If 2316 doesn't exclude them too, the form
      // reports a taxable figure the payslips never withheld against.
      const deMinimis = f2((r.trans || 0) + (r.meal || 0));
      const nonTax = f2(stat + deMinimis);
      const thirteenth = thirteenthMonthPay(r.id, jan1, dec31).pay;
      return {
        employee_id: r.id, name: r.name, tin: r.tin || '', sss_no: r.sss_no || '', philhealth_no: r.philhealth_no || '', pagibig_no: r.pagibig_no || '', position: r.position || '',
        gross: f2(r.gross), non_taxable_stat: stat, non_taxable_de_minimis: deMinimis, non_taxable_total: nonTax,
        // Not subtracted from `taxable`: the 13th month is not recorded in payroll_entries,
        // so it was never inside `gross` to begin with. Reported for the form's own line.
        thirteenth_month: thirteenth, thirteenth_exempt: f2(Math.min(thirteenth, 90000)),
        taxable: f2(Math.max(0, (r.gross || 0) - nonTax)), tax_withheld: f2(r.tax),
        sss: f2(r.sss), philhealth: f2(r.ph), pagibig: f2(r.pagibig),
      };
    });
    res.json({ year, company, employees: out,
      note: 'De-minimis caps (rice ₱2,000/mo, meal 25% of basic, etc.) are NOT enforced — the full transport and meal allowance is treated as non-taxable. Verify against BIR RR 11-2018 if either allowance is large.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── BIR Alphalist (annual, all employees) ─────────────────────────────────────
router.get('/bir/alphalist', (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const jan1 = year + '-01-01', dec31 = year + '-12-31';
    // Same non-taxable definition as /bir/2316 — statutory contributions PLUS the
    // de-minimis transport/meal allowances that were excluded from the withholding base.
    // The Alphalist and the 2316s are filed together; if they disagree, BIR notices.
    const rows = db.prepare(`SELECT e.name, e.tin, SUM(pe.gross_pay) gross,
        SUM(pe.sss_employee + pe.philhealth_employee + pe.pagibig_employee) stat,
        SUM(pe.transport_allowance + pe.meal_allowance) deminimis,
        SUM(pe.withholding_tax) tax
      FROM payroll_entries pe JOIN payroll_periods pp ON pe.period_id=pp.id JOIN employees e ON e.id=pe.employee_id
      WHERE pp.period_start>=? AND pp.period_end<=? GROUP BY e.id ORDER BY e.name`).all(jan1, dec31);

    const shape = r => {
      const nontax  = f2((r.stat || 0) + (r.deminimis || 0));
      const taxable = f2(Math.max(0, (r.gross || 0) - nontax));
      return { name: r.name, tin: r.tin || '', gross: f2(r.gross), non_taxable_stat: f2(r.stat),
               non_taxable_de_minimis: f2(r.deminimis), non_taxable: nontax, taxable, tax_withheld: f2(r.tax) };
    };
    const out = rows.map(shape);

    if (req.query.format === 'csv') {
      const headers = ['TIN', 'Employee Name', 'Gross Compensation', 'Non-Taxable (SSS+PH+HDMF)', 'Non-Taxable (De Minimis)', 'Total Non-Taxable', 'Taxable Compensation', 'Tax Withheld'];
      const body = out.map(r => [r.tin, r.name, r.gross, r.non_taxable_stat, r.non_taxable_de_minimis, r.non_taxable, r.taxable, r.tax_withheld]);
      return sendCsv(res, `BIR-alphalist-${year}.csv`, toCsv(headers, body));
    }
    res.json({
      year,
      employees: out,
      total: {
        gross:   f2(out.reduce((s, r) => s + r.gross, 0)),
        taxable: f2(out.reduce((s, r) => s + r.taxable, 0)),
        tax:     f2(out.reduce((s, r) => s + r.tax_withheld, 0)),
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Service Incentive Leave (SIL): accrue 5 days/yr for employees with >=1yr service ─
router.post('/leaves/accrue-sil', (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const days = parseFloat(req.query.days) || 5;
    const emps = db.prepare("SELECT id, hire_date FROM employees WHERE status='active'").all();
    // Uses the app's real leave model (vl_balance), so leave-request approvals decrement it.
    const ins = db.prepare("INSERT OR IGNORE INTO leave_balances (employee_id,year,vl_balance,sl_balance,vl_used,sl_used) VALUES (?,?,?,5,0,0)");
    const upd = db.prepare("UPDATE leave_balances SET vl_balance=? WHERE employee_id=? AND year=? AND COALESCE(vl_balance,0) < ?");
    let created = 0, ineligible = 0;
    for (const e of emps) {
      let eligible = true;
      if (e.hire_date) { const d = new Date(e.hire_date); if (!isNaN(d)) { const oneYr = new Date(d); oneYr.setFullYear(oneYr.getFullYear() + 1); if (oneYr > new Date(year + '-12-31')) eligible = false; } }
      if (!eligible) { ineligible++; continue; }
      const r = ins.run(e.id, year, days);
      if (r.changes) created++; else upd.run(days, e.id, year, days);
    }
    res.json({ ok: true, year, days, created, ineligible });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Final pay / back-pay worksheet for a (resigned) employee ──────────────────
router.get('/final-pay/:employee_id', (req, res) => {
  try {
    const id = req.params.employee_id;
    const e = db.prepare('SELECT * FROM employees WHERE id=?').get(id);
    if (!e) return res.status(404).json({ error: 'Employee not found' });
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const jan1 = year + '-01-01', dec31 = year + '-12-31';
    const th = thirteenthMonthPay(id, jan1, dec31);
    const thirteenth = th.pay;
    const daily = getDailyRate(e);   // honours daily_rate, else basic ÷ policy workdays (not a hardcoded 26)
    // Unused SIL = remaining VL balance (the app's SIL bucket), convertible to cash.
    const sil = db.prepare("SELECT COALESCE(vl_balance,0) AS remaining FROM leave_balances WHERE employee_id=? AND year=?").get(id, year) || { remaining: 0 };
    const silDays = Math.max(0, sil.remaining || 0);
    const silPay = f2(silDays * daily);
    // `balance` is maintained by applyLoanPayments as each period is paid, so it is the
    // true outstanding amount. Before that ledger existed it never decreased, and this
    // line charged the employee the full original loan again on separation — however much
    // of it they had already repaid through payroll.
    const loans = db.prepare("SELECT COALESCE(SUM(balance),0) b FROM employee_loans WHERE employee_id=? AND status='active'").get(id);
    const loanBal = f2(loans.b || 0);

    // The last payroll entry is only owed if it hasn't been disbursed yet. Adding an
    // already-PAID period to the final pay hands the employee the same money twice.
    const lastEntry = db.prepare(`SELECT pe.net_pay, pp.status, pp.name, pp.period_end
      FROM payroll_entries pe JOIN payroll_periods pp ON pe.period_id=pp.id
      WHERE pe.employee_id=? ORDER BY pp.period_end DESC LIMIT 1`).get(id);
    const lastPaid = lastEntry && String(lastEntry.status || '').toLowerCase() === 'paid';
    const lastNet  = (lastEntry && !lastPaid) ? f2(lastEntry.net_pay) : 0;

    const gross = f2(thirteenth + silPay + lastNet);
    const net = f2(gross - loanBal);
    res.json({
      employee: { id: e.id, name: e.name, position: e.position, hire_date: e.hire_date, status: e.status, daily_rate: daily },
      components: { last_pay_net: lastNet, prorated_13th_month: thirteenth, unused_sil_days: silDays, unused_sil_pay: silPay },
      thirteenth_month_basis: th,
      last_period: lastEntry ? { name: lastEntry.name, period_end: lastEntry.period_end, status: lastEntry.status, net_pay: f2(lastEntry.net_pay), included: !lastPaid } : null,
      deductions: { outstanding_loans: loanBal },
      gross_final_pay: gross, net_final_pay: net, year,
      note: lastPaid
        ? `Last period "${lastEntry.name}" is already PAID, so its net was excluded — including it would pay the same money twice.`
        : 'This worksheet does not include separation pay, which depends on the reason for separation. Confirm with your accountant.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Auto-mark absences ────────────────────────────────────────────────────────
// A scheduled workday with no attendance row is invisible to payroll, so nobody
// is ever deducted. This writes status='absent' for elapsed scheduled workdays
// that have no record, no approved leave (leave writes its own row) and are not
// holidays. Never marks today or the future — the employee may still clock in.
function _shiftDay(ds, n) {
  const d = new Date(String(ds) + 'T00:00:00');
  d.setDate(d.getDate() + n);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function _todayStr() { try { return require('../lib/dates').localDateStr(); } catch (_) { const d = new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); } }
// OFF by default. Auto-marking absences deducts real pay, so it must only run once
// attendance capture (biometric / portal clock-in) is proven reliable.
function autoAbsentEnabled() {
  try { return String(settings.get('auto_absent_enabled') || '0') === '1'; } catch (_) { return false; }
}

// "No record on a scheduled workday = absent", applied at COMPUTE time.
// Distinct from autoAbsentEnabled(), which WRITES absent rows nightly. This one writes
// nothing: the generator derives the absence, so re-running is idempotent and a mistaken
// deduction is fixed by entering the attendance row, not by deleting a row we invented.
function absentNoRecordEnabled() {
  try { return String(settings.get('absent_no_record') || '0') === '1'; } catch (_) { return false; }
}

// Per-period facts needed to judge a missing attendance row, gathered once.
function impliedAbsentContext(periodStart, periodEnd) {
  const lastJudged = _shiftDay(_todayStr(), -1);          // never today or the future
  const upTo = (String(periodEnd) > lastJudged) ? lastJudged : String(periodEnd);
  const dates = [];
  for (let d = String(periodStart); d && d <= upTo; d = _shiftDay(d, 1)) dates.push(d);

  const hol = new Set();
  const cov = {};
  let firstEver = null;
  if (dates.length) {
    for (const r of db.prepare('SELECT date FROM holidays WHERE date BETWEEN ? AND ?').all(dates[0], upTo)) hol.add(r.date);
    // "Covered" means somebody recorded something MEANINGFUL that day — a time-in, or a
    // deliberate absent/leave/holiday. A hollow present row (no times) proves nothing, so
    // a day of nothing but hollow rows still counts as a blackout and docks no one.
    for (const r of db.prepare(`SELECT a.date, COUNT(DISTINCT a.employee_id) AS c FROM attendance a
        JOIN employees e ON e.id = a.employee_id
        WHERE a.date BETWEEN ? AND ? AND COALESCE(e.status,'active')='active'
          AND (a.time_in IS NOT NULL OR LOWER(a.status) IN ('absent','leave','holiday'))
        GROUP BY a.date`).all(dates[0], upTo)) cov[r.date] = r.c;
  }
  try { firstEver = (db.prepare('SELECT MIN(date) AS d FROM attendance').get() || {}).d || null; } catch (_) {}
  return { dates, hol, cov, firstEver, upTo };
}

/**
 * Scheduled workdays in the period with no evidence the employee actually worked:
 * either no attendance row at all, or a hollow row with neither a time-in nor a
 * time-out. A row by itself proves nothing — somebody may have opened the day and
 * never filled it in.
 *
 * Three kinds of row are evidence even without a time-in, and must NOT be treated as
 * absences:
 *   • status 'leave' / 'holiday'  — paid, by definition not an absence
 *   • status 'absent'             — already counted explicitly; counting it here doubles it
 *   • an approved-OT row          — created by ot-requests/approve with no time_in;
 *                                   docking a day you just paid overtime for would be absurd
 *
 * Every other skip below is a refusal to deduct pay on evidence we don't have.
 */
function impliedAbsentDays(emp, ctx, stats) {
  const bump = k => { if (stats) stats[k] = (stats[k] || 0) + 1; };
  if (!emp.work_days) { bump('skipped_no_schedule'); return []; }  // no schedule → can't judge
  const dows = new Set(String(emp.work_days).split(',').map(s => s.trim()).filter(Boolean));
  if (!dows.size) { bump('skipped_no_schedule'); return []; }
  const getRow  = db.prepare('SELECT id, status, time_in, time_out, overtime_hours FROM attendance WHERE employee_id=? AND date=?');
  const onLeave = db.prepare(`SELECT 1 AS l FROM leave_requests
    WHERE employee_id=? AND LOWER(COALESCE(status,''))='approved'
      AND date(?) BETWEEN date(start_date) AND date(end_date)`);
  const out = [];
  for (const d of ctx.dates) {
    if (!dows.has(String(new Date(d + 'T00:00:00').getDay()))) continue;  // rest day
    if (ctx.hol.has(d)) continue;                                          // holidays are paid
    if (!ctx.firstEver || d < ctx.firstEver) continue;                     // predates the system
    if ((ctx.cov[d] || 0) === 0) continue;                                 // nobody recorded → outage, not a no-show
    if (emp.hire_date && d < String(emp.hire_date)) { bump('skipped_not_hired'); continue; }
    if (onLeave.get(emp.id, d)) { bump('skipped_on_leave'); continue; }    // approved leave

    const row = getRow.get(emp.id, d);
    if (row) {
      const st = String(row.status || '').toLowerCase();
      if (st === 'leave' || st === 'holiday' || st === 'absent') continue; // paid, or already counted
      if ((+row.overtime_hours || 0) > 0) continue;                        // approved OT posted here
      if (row.time_in || row.time_out) continue;                           // real evidence of duty
      // else: hollow row — no time in, no time out. Falls through to absent.
    }
    // `existing_id` lets the writer UPDATE the hollow row instead of inserting a duplicate.
    out.push(row ? { date: d, existing_id: row.id } : { date: d, existing_id: null });
  }
  return out;
}
// Callers that only want the dates.
const impliedAbsentDates = (emp, ctx, stats) => impliedAbsentDays(emp, ctx, stats).map(x => x.date);

// Scheduled workdays in the window where NOBODY recorded anything meaningful — an
// attendance-feed outage. Never marked; always reported.
function blackoutDays(ctx, emps) {
  const dows = new Set();
  for (const e of emps) String(e.work_days || '').split(',').forEach(x => { if (x.trim()) dows.add(x.trim()); });
  return ctx.dates.filter(d =>
    dows.has(String(new Date(d + 'T00:00:00').getDay())) &&
    !ctx.hol.has(d) &&
    ctx.firstEver && d >= ctx.firstEver &&
    (ctx.cov[d] || 0) === 0);
}

// Safety rails, in order. An absence deducts real pay, so every one of these is a
// refusal to write rather than a best guess:
//   • never today or the future (attendance is still being captured)
//   • never before an employee's hire_date
//   • never on a holiday, a non-scheduled weekday, or when a row already exists
//   • never on an approved-leave day
//   • never on a BLACKOUT day — one where not a single active employee has any
//     attendance row. Six people do not all fail to show up on the same day; the
//     device was offline or the tunnel was down. Marking everyone absent there
//     would silently dock the whole company's pay for an outage that wasn't theirs.
/**
 * The WRITER. It owns no opinion about what counts as an absence — impliedAbsentDays()
 * decides, and this only persists the result. Previously the two disagreed: this function
 * skipped any date that had an attendance row, while impliedAbsentDays treats a hollow row
 * (no time-in, no time-out) as an absence. Same question, two answers, and whichever ran
 * decided somebody's pay. That is exactly how the 13th month ended up computed four
 * different ways.
 */
function markAbsences(startDate, endDate, dryRun) {
  const lastAllowed = _shiftDay(_todayStr(), -1);          // yesterday, never today/future
  const start = String(startDate || '');
  let end = String(endDate || '');
  if (end > lastAllowed) end = lastAllowed;
  const r = {
    marked: 0, skipped_no_schedule: 0, skipped_not_hired: 0, skipped_on_leave: 0,
    blackout_days: [], low_coverage_days: [], detail: [],
    through: end || null, dry_run: !!dryRun
  };
  if (!start || !end || end < start) return r;

  const emps = db.prepare(`SELECT e.id, e.name, e.hire_date, ws.work_days FROM employees e
    LEFT JOIN work_schedules ws ON e.schedule_id = ws.id
    WHERE COALESCE(e.status,'active')='active'`).all();

  const ctx = impliedAbsentContext(start, end);
  r.blackout_days = blackoutDays(ctx, emps);                     // feed outages — reported, never marked

  // A hollow row already occupies (employee, date). Insert a second one and the period's
  // attendance summary counts the day twice.
  const ins = db.prepare("INSERT INTO attendance (employee_id,date,status,notes) VALUES (?,?, 'absent', 'Auto-marked absent (no time-in)')");
  const upd = db.prepare("UPDATE attendance SET status='absent', notes=COALESCE(NULLIF(notes,''),'Auto-marked absent (no time-in)'), updated_at=datetime('now','localtime') WHERE id=?");

  const stats = {};
  for (const e of emps) {
    for (const hit of impliedAbsentDays(e, ctx, stats)) {
      if (!dryRun) {
        try { hit.existing_id ? upd.run(hit.existing_id) : ins.run(e.id, hit.date); }
        catch (_) { continue; }
      }
      r.detail.push({ employee_id: e.id, name: e.name, date: hit.date, replaced_empty_row: !!hit.existing_id });
      r.marked++;
    }
  }

  // Low coverage: a scheduled day where fewer than half the scheduled staff recorded
  // anything. Not an outage, but worth a look before payroll is approved.
  const dows = new Set();
  for (const e of emps) String(e.work_days || '').split(',').forEach(x => { if (x.trim()) dows.add(x.trim()); });
  for (const d of ctx.dates) {
    if (ctx.hol.has(d) || !dows.has(String(new Date(d + 'T00:00:00').getDay()))) continue;
    const scheduled = emps.filter(e => String(e.work_days || '').split(',').map(s => s.trim()).includes(String(new Date(d + 'T00:00:00').getDay()))).length;
    const cov = ctx.cov[d] || 0;
    if (cov > 0 && scheduled && cov < Math.ceil(scheduled / 2)) r.low_coverage_days.push({ date: d, covered: cov, scheduled });
  }

  r.skipped_no_schedule = stats.skipped_no_schedule || 0;
  r.skipped_not_hired   = stats.skipped_not_hired || 0;
  r.skipped_on_leave    = stats.skipped_on_leave || 0;
  return r;
}
router.markAbsences = markAbsences;

// Nightly job: mark yesterday's no-shows so they're visible before payroll runs.
// Gated OFF by default (auto_absent_enabled) — a broken biometric feed would
// otherwise mark everyone absent and deduct their pay.
function jobMarkAbsences() {
  const y = _shiftDay(_todayStr(), -1);
  const preview = markAbsences(y, y, true);

  // Blackout beats everything, enabled or not: nobody clocked in at all, so the
  // feed is what failed, not the staff. Say so loudly instead of docking six people.
  if (preview.blackout_days.length) {
    return 'SKIPPED ' + y + ' — no attendance recorded for ANYONE (feed outage?). Nobody marked absent. Check the biometric device / clock-in portal.';
  }
  if (!autoAbsentEnabled()) {
    return 'DISABLED — would have marked ' + preview.marked + ' absence(s) for ' + y
      + '. Turn on Auto-mark absences in Payroll → Attendance once capture is reliable.';
  }

  const r = markAbsences(y, y);
  const notes = [];
  if (r.skipped_on_leave)      notes.push(r.skipped_on_leave + ' on approved leave');
  if (r.skipped_not_hired)     notes.push(r.skipped_not_hired + ' not yet hired');
  if (r.skipped_no_schedule)   notes.push(r.skipped_no_schedule + ' with no work schedule');
  if (r.low_coverage_days.length) notes.push('LOW COVERAGE — only ' + r.low_coverage_days[0].covered + '/' + r.low_coverage_days[0].scheduled + ' clocked in; verify before approving payroll');
  return r.marked + ' absence(s) marked for ' + y + (notes.length ? ' — ' + notes.join('; ') : '');
}
router.jobMarkAbsences = jobMarkAbsences;

// POST /api/payroll/attendance/mark-absences  { start, end } — run it manually.
router.post('/attendance/mark-absences', (req, res) => {
  try {
    const b = req.body || {};
    const start = b.start || req.query.start;
    const end   = b.end   || req.query.end;
    const dry   = !!(b.dry_run || req.query.dry_run);
    if (!start || !end) return res.status(400).json({ error: 'start and end dates are required' });
    res.json({ ok: true, ...markAbsences(start, end, dry) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/payroll/attendance/absence-readiness?days=14
// Pre-flight for auto-marking absences. Auto-absence is only as trustworthy as the
// attendance feed underneath it, so this reports the feed's health rather than the
// switch's position: unmatched device PINs, employees who can never be judged
// (no schedule / no hire date), and per-day capture coverage.
router.get('/attendance/absence-readiness', (req, res) => {
  try {
    const days  = Math.min(Math.max(+req.query.days || 14, 1), 90);
    const today = _todayStr();
    const from  = _shiftDay(today, -days);

    // Device PINs that matched no employee — these punches are silently discarded,
    // so that person looks absent every single day they actually came to work.
    let unmapped = [];
    try { unmapped = require('./adms').orphanPins(from) || []; } catch (_) {}

    // Nearest employee ID for each orphan PIN — an enrolment typo is usually 1 digit off.
    const emps = db.prepare("SELECT id, name, biometric_id, portal_id, hire_date, schedule_id, status FROM employees WHERE COALESCE(status,'active')='active'").all();
    const dist = (a, b) => { a = String(a); b = String(b); if (a.length !== b.length) return 99; let d = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++; return d; };
    for (const u of unmapped) {
      const near = emps.map(e => ({ name: e.name, id: e.id, bio: e.biometric_id, d: dist(u.pin, e.biometric_id) }))
                       .filter(x => x.d <= 2).sort((a, b) => a.d - b.d)[0];
      u.likely_employee = near ? { id: near.id, name: near.name, biometric_id: near.bio, digits_differ: near.d } : null;
    }

    const noSchedule = emps.filter(e => !e.schedule_id).map(e => ({ id: e.id, name: e.name }));
    const noHireDate = emps.filter(e => !e.hire_date).map(e => ({ id: e.id, name: e.name }));

    // Per-day capture coverage over the window (yesterday backwards). Active staff only.
    const cov = db.prepare(`SELECT a.date, COUNT(DISTINCT a.employee_id) AS covered FROM attendance a
      JOIN employees e ON e.id=a.employee_id
      WHERE a.date BETWEEN ? AND ? AND COALESCE(e.status,'active')='active'
      GROUP BY a.date ORDER BY a.date DESC`).all(from, _shiftDay(today, -1));
    const covMap = Object.fromEntries(cov.map(c => [c.date, c.covered]));

    // How many of those rows actually came from the biometric feed, as opposed to being
    // hand-entered or seeded? A day can look fully "covered" by manual rows while the
    // terminal is dead — which is precisely the state auto-absence must not trust.
    const bio = db.prepare(`SELECT substr(p.punch_time,1,10) AS d, COUNT(DISTINCT p.employee_id) AS c
      FROM biometric_punches p JOIN employees e ON e.id=p.employee_id
      WHERE p.employee_id IS NOT NULL AND COALESCE(e.status,'active')='active'
        AND substr(p.punch_time,1,10) BETWEEN ? AND ? GROUP BY d`).all(from, _shiftDay(today, -1));
    const bioMap = Object.fromEntries(bio.map(b => [b.d, b.c]));

    // The first day any attendance exists. Earlier days aren't outages — there was no
    // system yet. Calling them "feed failures" would be a lie in both directions: it
    // blocks readiness now, and it silently clears once the window scrolls past them.
    const firstEver = (db.prepare('SELECT MIN(date) AS d FROM attendance').get() || {}).d || null;

    // Only scheduled, non-holiday days can be "blackouts". A Sunday with zero rows is a
    // rest day, not an outage — counting it would make readiness permanently unreachable.
    const scheds = db.prepare(`SELECT DISTINCT ws.work_days FROM employees e
      JOIN work_schedules ws ON ws.id=e.schedule_id WHERE COALESCE(e.status,'active')='active'`).all();
    const workDows = new Set();
    for (const s of scheds) String(s.work_days || '').split(',').forEach(x => { if (x.trim()) workDows.add(x.trim()); });
    const isHol = db.prepare('SELECT 1 AS h FROM holidays WHERE date=?');

    const coverage = [];
    for (let d = _shiftDay(today, -1); d >= from; d = _shiftDay(d, -1)) {
      const dow = String(new Date(d + 'T00:00:00').getDay());
      const workday  = workDows.has(dow) && !isHol.get(d);
      const noData   = !firstEver || d < firstEver;          // predates the system entirely
      const c = covMap[d] || 0;
      coverage.push({
        date: d, covered: c, biometric_covered: bioMap[d] || 0, active_employees: emps.length,
        workday, no_data: noData, blackout: workday && !noData && c === 0
      });
    }
    const inEra     = coverage.filter(c => c.workday && !c.no_data);
    const blackouts = inEra.filter(c => c.blackout).length;
    const bioDays   = inEra.filter(c => c.biometric_covered > 0).length;

    // Which SOURCE is allowed to record attendance at all. Under 'bio' the terminal is the
    // only lawful way to be marked present — so an employee the terminal has never seen
    // cannot be present, ever. Auto-absence would dock every one of their days.
    // Read through lib/settings — the same store POST /geofence writes to. Querying the
    // `settings` table for this key finds nothing and silently answers 'both', which would
    // switch off every capture blocker below on exactly the system that needs them.
    let attSource = 'both';
    try { const v = settings.get('attendance_source'); if (v) attSource = String(v); } catch (_) {}

    /* Who has actually produced a punch, and how deep does device coverage go?
     *
     * COVERAGE stops at yesterday: today is half-finished and a partial day is not an outage.
     * But "has this person ever punched" must include TODAY. A technician who badged in this
     * morning was being reported as never having touched the device — and under bio-only
     * attendance that is a hard blocker, refusing auto-absence on the grounds that he cannot
     * punch, while his punch sits in the table. The window that answers "is the feed healthy"
     * is not the window that answers "can this person be recorded present". */
    const punched = db.prepare(`SELECT DISTINCT p.employee_id AS id FROM biometric_punches p
      WHERE p.employee_id IS NOT NULL AND substr(p.punch_time,1,10) BETWEEN ? AND ?`).all(from, today);
    const punchedIds  = new Set(punched.map(p => p.id));
    const neverPunched = emps.filter(e => !punchedIds.has(e.id)).map(e => ({ id: e.id, name: e.name }));

    // Employee-days: what the terminal captured vs what a full window would look like.
    const bioEmpDays = inEra.reduce((s, c) => s + c.biometric_covered, 0);
    const expected   = inEra.length * emps.length;
    const devicePct  = expected ? Math.round((bioEmpDays / expected) * 100) : 0;
    const capture = { attendance_source: attSource, device_employee_days: bioEmpDays, expected_employee_days: expected,
                      device_coverage_pct: devicePct, employees_never_punched: neverPunched,
                      biometric_workdays: bioDays, workdays_in_window: inEra.length };

    // Blockers make auto-absence WRONG. Warnings make it unproven — the runtime blackout
    // guard already refuses to write on a dead day, so a past outage doesn't corrupt pay.
    const blockers = [], warnings = [];
    if (unmapped.length)   blockers.push(unmapped.length + ' device PIN(s) match no employee — their punches are discarded, so they would be marked absent on days they worked.');
    if (noSchedule.length) blockers.push(noSchedule.length + ' active employee(s) have no work schedule — they can never be auto-marked.');
    if (noHireDate.length) blockers.push(noHireDate.length + ' active employee(s) have no hire date — absences could be back-dated before they joined.');
    if (blackouts)         blockers.push(blackouts + ' workday(s) since ' + firstEver + ' recorded zero attendance for anyone — the feed dropped. Fix capture before trusting it to dock pay.');

    /* A hand-typed attendance row is not evidence that attendance is being captured. It is
       evidence that somebody typed. `covered` counts rows; only `biometric_covered` counts
       the terminal. Reporting a green readiness off manual rows is how auto-absence gets
       switched on over a dead feed — the job then docks everyone the typist forgets.

       These are BLOCKERS, not warnings, only when the terminal is the sole lawful source.
       Under 'phone' or 'both' a manual/app row is legitimate, so the same numbers are just
       warnings. */
    if (attSource === 'bio') {
      if (neverPunched.length) {
        blockers.push(neverPunched.length + ' of ' + emps.length + ' active employee(s) have not produced a single biometric punch in the last ' +
          days + ' day(s): ' + neverPunched.map(e => e.name).join(', ') +
          '. Attendance is set to biometric-only, so they have no way to be recorded present — auto-absence would dock every scheduled day. Enrol them on the terminal first.');
      }
      if (inEra.length && devicePct < 50) {
        blockers.push('The terminal captured only ' + bioEmpDays + ' of ' + expected + ' expected employee-days (' + devicePct +
          '%) across ' + inEra.length + ' workday(s). Attendance is biometric-only, so the rest of the rows were entered by hand. Auto-absence would be judging data the terminal never produced.');
      }
    }

    if (!inEra.length)     warnings.push('No workdays with data in this window — nothing to judge the feed on yet.');
    else if (!bioDays)     warnings.push('No workday in this window has a single biometric punch. Attendance is being entered by hand or seeded, so auto-absence would be judging data the terminal never produced.');
    else if (bioDays < inEra.length) warnings.push('Only ' + bioDays + ' of ' + inEra.length + ' workday(s) have biometric punches; the rest are manual or seeded rows.');
    if (attSource !== 'bio' && inEra.length && devicePct < 50) {
      warnings.push('Only ' + devicePct + '% of expected employee-days came from the terminal (' + bioEmpDays + ' of ' + expected + '); the rest are manual or app rows.');
    }

    res.json({
      enabled: autoAbsentEnabled(),
      ready: blockers.length === 0,
      blockers,
      warnings,
      data_starts: firstEver,
      unmapped_pins: unmapped,
      employees_without_schedule: noSchedule,
      employees_without_hire_date: noHireDate,
      capture,
      coverage,
      note: 'Auto-absence deducts pay. Clear every blocker, read the warnings, then enable it in Payroll → Attendance. "covered" counts attendance rows however they were created; "biometric_covered" counts only what the terminal produced.'
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/payroll/biometric/duplicates — the same punch reported by two device serials.
router.get('/biometric/duplicates', (req, res) => {
  try { res.json(require('./adms').duplicatePunches(req.query.since || null)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/payroll/biometric/unmapped — orphan device PINs, all time.
router.get('/biometric/unmapped', (req, res) => {
  try { res.json({ unmapped: require('./adms').orphanPins(req.query.since || null) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/payroll/biometric/map-pin { pin, employee_id, device_sn?, note? }
// Links a device PIN to an employee and repairs that PIN's punch history.
router.post('/biometric/map-pin', (req, res) => {
  try {
    const b = req.body || {};
    const r = require('./adms').remapPin(b.pin, b.employee_id, b.device_sn || null, b.note || ('Mapped by ' + actorOf(req)));
    logPayroll(null, 'biometric_pin_mapped', actorOf(req),
      `PIN ${r.pin}${r.device_sn ? ' @ ' + r.device_sn : ''} → employee #${r.employee_id} (${r.punches_relinked} punches, ${r.days_rebuilt} days rebuilt)`);
    res.json({ ok: true, ...r });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// GET /api/payroll/biometric/aliases — current PIN overrides.
router.get('/biometric/aliases', (req, res) => {
  try {
    res.json(db.prepare(`SELECT a.*, e.name AS employee_name FROM biometric_aliases a
      LEFT JOIN employees e ON e.id=a.employee_id ORDER BY a.created_at DESC`).all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/payroll/biometric/aliases/:id
router.delete('/biometric/aliases/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM biometric_aliases WHERE id=?').run(req.params.id);
    logPayroll(null, 'biometric_alias_removed', actorOf(req), 'Alias #' + req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/payroll/biometric/ignore-pin { pin, device_sn?, note? }
// Dismiss a test/factory PIN so it stops blocking readiness. Punches are kept.
router.post('/biometric/ignore-pin', (req, res) => {
  try {
    const b = req.body || {};
    const r = require('./adms').ignorePin(b.pin, b.device_sn || null, b.note || ('Dismissed by ' + actorOf(req)));
    logPayroll(null, 'biometric_pin_ignored', actorOf(req), `PIN ${r.pin}${r.device_sn ? ' @ ' + r.device_sn : ''} dismissed as non-employee`);
    res.json({ ok: true, ...r });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// GET /api/payroll/biometric/ignored — dismissed PINs (auditable, reversible).
router.get('/biometric/ignored', (req, res) => {
  try { res.json(db.prepare('SELECT * FROM biometric_ignored_pins ORDER BY created_at DESC').all()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/payroll/biometric/ignored/:id — un-dismiss; the PIN reappears as a blocker.
router.delete('/biometric/ignored/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM biometric_ignored_pins WHERE id=?').run(req.params.id);
    logPayroll(null, 'biometric_pin_unignored', actorOf(req), 'Ignored PIN #' + req.params.id + ' restored');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Attendance auto-compute (READ-ONLY review) ────────────────────────────────
// Turns each day's time-in/out into worked/regular hours, late, undertime, and
// OT + night-differential CANDIDATES. This does NOT change pay — OT and ND must
// still be approved (OT Requests) before they are paid.
router.get('/attendance/auto-compute', (req, res) => {
  try {
    let date = req.query.date;
    if (!date) { try { date = require('../lib/dates').localDateStr(); } catch (_) { date = new Date().toISOString().slice(0, 10); } }
    const rows = db.prepare(`SELECT a.employee_id, e.name, a.time_in, a.time_out, ws.time_in AS sched_in, ws.time_out AS sched_out
      FROM attendance a JOIN employees e ON e.id=a.employee_id LEFT JOIN work_schedules ws ON e.schedule_id=ws.id
      WHERE a.date=? AND a.time_in IS NOT NULL ORDER BY e.name`).all(date);
    const toMin = t => { const m = String(t || '').match(/(\d{1,2}):(\d{2})/); return m ? (+m[1]) * 60 + (+m[2]) : null; };
    const grace = (attPolicy().grace_min) || 0;
    const out = rows.map(r => {
      const inM = toMin(r.time_in), outM = toMin(r.time_out), sIn = toMin(r.sched_in), sOut = toMin(r.sched_out);
      let worked = (inM != null && outM != null) ? Math.max(0, outM - inM) : 0;
      if (worked > 5 * 60) worked -= 60;                 // assume 1h unpaid lunch on long days
      const late = (inM != null && sIn != null) ? Math.max(0, inM - (sIn + grace)) : 0;
      const undertime = (outM != null && sOut != null) ? Math.max(0, sOut - outM) : 0;
      const schedMin = (sIn != null && sOut != null) ? Math.max(0, (sOut - sIn) - 60) : 8 * 60;
      const otMin = (outM != null && sOut != null) ? Math.max(0, outM - sOut) : 0;
      let ndMin = 0;
      if (inM != null && outM != null) for (let m = inM; m < outM; m++) { const h = ((m % 1440) + 1440) % 1440; if (h >= 1320 || h < 360) ndMin++; }
      return {
        employee_id: r.employee_id, name: r.name, time_in: r.time_in, time_out: r.time_out,
        worked_hours: +(worked / 60).toFixed(2), regular_hours: +(Math.min(worked, schedMin) / 60).toFixed(2),
        late_min: late, undertime_min: undertime,
        ot_candidate_hours: +(otMin / 60).toFixed(2), nd_candidate_hours: +(ndMin / 60).toFixed(2),
      };
    });
    res.json({ date, rows: out, note: 'OT and night-differential are candidates only — approve them (OT Requests) before they are paid.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── LOANS ─────────────────────────────────────────────────────────────────────

router.get('/loans', (req, res) => {
  try {
    const { employee_id, status } = req.query;
    let sql = `SELECT l.*, e.name as employee_name FROM employee_loans l
               JOIN employees e ON l.employee_id = e.id WHERE 1=1`;
    const p = [];
    if (employee_id) { sql += ' AND l.employee_id=?'; p.push(employee_id); }
    if (status)      { sql += ' AND l.status=?';      p.push(status); }
    sql += ' ORDER BY l.id DESC';
    res.json(db.prepare(sql).all(...p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const LOAN_TYPES = ['sss', 'pagibig', 'company'];
router.post('/loans', (req, res) => {
  try {
    const { employee_id, loan_type, loan_amount, balance, monthly_amort, start_date, notes } = req.body;
    if (!employee_id || !loan_type) return res.status(400).json({ error: 'employee_id and loan_type required' });
    // Only these three types are deducted by the generator. A typo ('company_loan', 'HDMF')
    // creates a loan that is displayed, never collected, and never repaid.
    if (!LOAN_TYPES.includes(String(loan_type))) return res.status(400).json({ error: `loan_type must be one of: ${LOAN_TYPES.join(', ')}` });
    if (!db.prepare('SELECT 1 FROM employees WHERE id=?').get(employee_id)) return res.status(404).json({ error: 'Employee not found' });

    const amount = +loan_amount || 0;
    const bal = (balance == null || balance === '') ? amount : (+balance || 0);
    const amort = +monthly_amort || 0;
    if (amount <= 0) return res.status(400).json({ error: 'loan_amount must be greater than zero' });
    if (amort <= 0) return res.status(400).json({ error: 'monthly_amort must be greater than zero, or the loan is never repaid' });
    if (bal > amount) return res.status(400).json({ error: `balance (${bal}) cannot exceed the loan amount (${amount})` });

    const r = db.prepare(`INSERT INTO employee_loans
      (employee_id, loan_type, loan_amount, balance, monthly_amort, start_date, notes, status)
      VALUES (?,?,?,?,?,?,?,'active')`)
      .run(employee_id, loan_type, amount, bal, amort, start_date || null, notes || null);
    logPayroll(null, 'loan_created', actorOf(req), `Employee #${employee_id} ${loan_type} ${amount} @ ${amort}/month`);
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/loans/:id', (req, res) => {
  try {
    const cur = db.prepare('SELECT * FROM employee_loans WHERE id=?').get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Loan not found' });
    const b = req.body || {};

    // The ledger and the balance are two views of one fact, and the balance is derived:
    // applyLoanPayments decrements it as each period is PAID, and reopen adds it back.
    // Editing the balance by hand while collections exist desynchronises them — reopening
    // that period then credits an instalment onto a number it was never subtracted from.
    const collected = db.prepare('SELECT COALESCE(SUM(amount),0) AS a, COUNT(*) AS n FROM loan_payments WHERE loan_id=?').get(cur.id);
    const wantsBalanceChange = b.balance != null && f2(+b.balance) !== f2(cur.balance || 0);
    if (wantsBalanceChange && collected.n > 0 && !b.allow_balance_override) {
      return res.status(409).json({
        error: `This loan has ${collected.n} collected instalment(s) totalling ${collected.a}. Editing the balance directly would desynchronise it from the payroll ledger — reopen the affected period(s) instead, or re-send with allow_balance_override if you are correcting a data error.`,
        collected: collected.a, instalments: collected.n, current_balance: cur.balance,
      });
    }

    // Merge, don't overwrite. Omitting a field used to set it to 0 — sending {status:'paid'}
    // silently wiped the principal, the balance and the amortisation.
    const num = (v, d) => (v == null || v === '') ? d : (+v || 0);
    const next = {
      loan_amount:   num(b.loan_amount, cur.loan_amount),
      balance:       num(b.balance, cur.balance),
      monthly_amort: num(b.monthly_amort, cur.monthly_amort),
      start_date:    b.start_date !== undefined ? (b.start_date || null) : cur.start_date,
      status:        b.status || cur.status || 'active',
      notes:         b.notes !== undefined ? (b.notes || null) : cur.notes,
    };
    db.prepare(`UPDATE employee_loans SET loan_amount=?, balance=?, monthly_amort=?, start_date=?, status=?, notes=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
      .run(next.loan_amount, next.balance, next.monthly_amort, next.start_date, next.status, next.notes, req.params.id);
    if (wantsBalanceChange) logPayroll(null, 'loan_balance_override', actorOf(req), `Loan #${cur.id}: ${cur.balance} → ${next.balance}`);
    res.json({ ok: true, loan: next });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/loans/:id', (req, res) => {
  try {
    const cur = db.prepare('SELECT * FROM employee_loans WHERE id=?').get(req.params.id);
    if (!cur) return res.json({ ok: true });   // already gone
    // Deleting a loan that payroll has already collected against destroys the only record
    // of why money left the employee's pay. The payslips still show the deduction.
    const collected = db.prepare('SELECT COALESCE(SUM(amount),0) AS a, COUNT(*) AS n FROM loan_payments WHERE loan_id=?').get(cur.id);
    if (collected.n > 0 && !(req.query.force === '1' || (req.body && req.body.force))) {
      return res.status(409).json({
        error: `This loan has ${collected.n} instalment(s) totalling ${collected.a} already deducted from payroll. Deleting it would leave those deductions unexplained. Mark it 'paid' or 'cancelled' instead, or re-send with force=1.`,
        collected: collected.a, instalments: collected.n,
      });
    }
    db.transaction(() => {
      db.prepare('DELETE FROM loan_payments WHERE loan_id=?').run(cur.id);
      db.prepare('DELETE FROM employee_loans WHERE id=?').run(cur.id);
    })();
    if (collected.n) logPayroll(null, 'loan_force_deleted', actorOf(req), `Loan #${cur.id} deleted with ${collected.n} collected instalment(s) (${collected.a})`);
    res.json({ ok: true, ledger_removed: collected.n });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// LEAVE BALANCES

router.get('/leaves', (req, res) => {
  try {
    const yr = req.query.year || new Date().getFullYear();
    res.json(db.prepare(`SELECT lb.*, e.name as employee_name, e.department
      FROM leave_balances lb JOIN employees e ON lb.employee_id = e.id
      WHERE lb.year=? ORDER BY e.name`).all(yr));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/leaves/init', (req, res) => {
  try {
    const year = req.body.year || new Date().getFullYear();
    const emps = db.prepare("SELECT id FROM employees WHERE status='active'").all();
    const ins = db.prepare(`INSERT OR IGNORE INTO leave_balances
      (employee_id, year, vl_balance, sl_balance, vl_used, sl_used) VALUES (?,?,5,5,0,0)`);
    for (const emp of emps) ins.run(emp.id, year);
    res.json({ ok: true, initialized: emps.length, year });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/leaves/:id', (req, res) => {
  try {
    const cur = db.prepare('SELECT * FROM leave_balances WHERE id=?').get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Leave balance not found' });
    // Merge, don't blank: only overwrite fields the caller actually sent, so a partial
    // edit can't zero the others. Clamp to >= 0 — a negative grant or negative used is
    // never valid and would make "remaining" nonsense.
    const b = req.body || {};
    const pick = (key) => (b[key] === undefined || b[key] === null || b[key] === '')
      ? (cur[key] || 0) : Math.max(0, +b[key] || 0);
    const row = { vl_balance: pick('vl_balance'), sl_balance: pick('sl_balance'),
                  vl_used: pick('vl_used'), sl_used: pick('sl_used') };
    db.prepare(`UPDATE leave_balances SET vl_balance=?, sl_balance=?, vl_used=?, sl_used=?, updated_at=datetime('now','localtime') WHERE id=?`)
      .run(row.vl_balance, row.sl_balance, row.vl_used, row.sl_used, req.params.id);
    res.json({ ok: true, ...row,
      vl_remaining: +(row.vl_balance - row.vl_used).toFixed(2),
      sl_remaining: +(row.sl_balance - row.sl_used).toFixed(2) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// HOLIDAYS

router.get('/holidays', (req, res) => {
  try {
    const { year } = req.query;
    if (year) res.json(db.prepare("SELECT * FROM holidays WHERE strftime('%Y',date)=? ORDER BY date").all(String(year)));
    else      res.json(db.prepare('SELECT * FROM holidays ORDER BY date DESC').all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/holidays', (req, res) => {
  try {
    const { date, name, type, description } = req.body;
    if (!date || !name) return res.status(400).json({ error: 'date and name required' });
    const r = db.prepare('INSERT OR IGNORE INTO holidays (date, name, type, description) VALUES (?,?,?,?)')
      .run(date, name, type||'regular', description||null);
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/holidays/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM holidays WHERE id=?').run(req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Payslip

router.get('/entries/:id/payslip', (req, res) => {
  try {
    const entry = db.prepare(`
      SELECT pe.*, e.name as employee_name, e.position, e.department,
             e.employment_type, e.pay_frequency, e.basic_salary,
             e.sss_no, e.philhealth_no, e.pagibig_no, e.tin,
             e.bank_name, e.bank_account,
             pp.name as period_name, pp.period_start, pp.period_end, pp.pay_date
      FROM payroll_entries pe
      JOIN employees e ON pe.employee_id = e.id
      JOIN payroll_periods pp ON pe.period_id = pp.id
      WHERE pe.id = ?
    `).get(req.params.id);
    if (!entry) return res.status(404).json({ error: 'Not found' });
    res.json(entry);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── ATTENDANCE ────────────────────────────────────────────────────────────────

// GET /api/payroll/attendance?month=|date=|start=&end=|employee_id=|status=
// start/end were previously accepted by callers but never implemented — an unknown query
// param is silently dropped, so asking for one fortnight returned the whole table and the
// caller had no way to tell. Filters are applied server-side now; `applied` echoes back
// exactly which ones the server honoured.
router.get('/attendance', (req, res) => {
  try {
    const { month, employee_id, date, start, end, status } = req.query;
    if (start && end && String(end) < String(start)) {
      return res.status(400).json({ error: 'end date cannot be before start date' });
    }
    let q = `SELECT a.*, e.name as employee_name, e.position, e.department
             FROM attendance a JOIN employees e ON a.employee_id = e.id WHERE 1=1`;
    const p = [];
    const applied = {};
    if (month)       { q += " AND strftime('%Y-%m',a.date)=?"; p.push(month); applied.month = month; }
    if (date)        { q += ' AND a.date=?';   p.push(date);   applied.date = date; }
    if (start)       { q += ' AND a.date>=?';  p.push(start);  applied.start = start; }
    if (end)         { q += ' AND a.date<=?';  p.push(end);    applied.end = end; }
    if (status)      { q += ' AND LOWER(a.status)=?'; p.push(String(status).toLowerCase()); applied.status = status; }
    if (employee_id) { q += ' AND a.employee_id=?'; p.push(employee_id); applied.employee_id = employee_id; }
    q += ' ORDER BY a.date DESC, e.name';

    // An unfiltered call would stream the entire attendance history. Cap it, and say so.
    const limit = Math.min(Math.max(+req.query.limit || 5000, 1), 20000);
    q += ' LIMIT ' + (limit + 1);
    const rows = db.prepare(q).all(...p);
    const truncated = rows.length > limit;
    if (truncated) rows.length = limit;

    // Callers pass ?format=array when they want the bare list (back-compat default).
    if (req.query.format === 'object') return res.json({ rows, applied, truncated, limit });
    if (truncated) res.setHeader('X-Truncated', 'true');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/attendance/today', (req, res) => {
  try {
    const today     = localDateStr();
    const employees = db.prepare("SELECT * FROM employees WHERE status='active' ORDER BY name").all();
    const records   = db.prepare('SELECT * FROM attendance WHERE date=?').all(today);
    // Strip the heavy selfie blob from the list; expose a flag + fetch it on demand.
    const map = Object.fromEntries(records.map(r => {
      const { clock_in_selfie, ...rest } = r;
      return [r.employee_id, { ...rest, has_selfie: !!clock_in_selfie }];
    }));
    res.json(employees.map(e => ({ ...e, attendance: map[e.id] || null })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Clock-in selfie image for one attendance row (admin review).
router.get('/attendance/:id/selfie', (req, res) => {
  try {
    const r = db.prepare('SELECT clock_in_selfie FROM attendance WHERE id=?').get(req.params.id);
    if (!r || !r.clock_in_selfie) return res.status(404).json({ error: 'No selfie on this record' });
    res.json({ data: r.clock_in_selfie });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/attendance/summary', (req, res) => {
  try {
    const month = req.query.month || localMonthStr();
    const rows = db.prepare(`
      SELECT a.employee_id, e.name as employee_name, e.position, e.department,
        COUNT(*) as total_days,
        SUM(CASE WHEN a.status='present'  THEN 1 ELSE 0 END) as days_present,
        SUM(CASE WHEN a.status='absent'   THEN 1 ELSE 0 END) as days_absent,
        SUM(CASE WHEN a.status='late'     THEN 1 ELSE 0 END) as days_late,
        SUM(CASE WHEN a.status='halfday'  THEN 1 ELSE 0 END) as days_halfday,
        SUM(CASE WHEN a.status='leave'    THEN 1 ELSE 0 END) as days_leave,
        SUM(CASE WHEN a.status='holiday'  THEN 1 ELSE 0 END) as days_holiday,
        SUM(COALESCE(a.hours_worked,0))      as total_hours,
        SUM(COALESCE(a.overtime_hours,0))    as total_ot_hours,
        SUM(COALESCE(a.late_minutes,0))      as total_late_min,
        SUM(COALESCE(a.undertime_minutes,0)) as total_ut_min,
        SUM(COALESCE(a.night_diff_hours,0))  as total_nd_hours
      FROM attendance a JOIN employees e ON a.employee_id=e.id
      WHERE strftime('%Y-%m',a.date)=?
      GROUP BY a.employee_id ORDER BY e.name
    `).all(month);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Biometric device (ZKTeco, TCP port 4370) ────────────────────────────────
// NOTE: ZKTeco terminals have no HTTP API — the SERVER connects to the device
// over the native ZK protocol (lib/zkteco.js). The browser only calls these.

// Test that the device is reachable and speaks the protocol (returns its clock)
router.post('/attendance/device/test', async (req, res) => {
  const { host, port } = deviceHostPort(req.body);
  if (!host) return res.status(400).json({ error: 'Device IP required' });
  const password = req.body && req.body.password;
  try {
    const info = await zk.test({ host, port, password, transport: 'auto' });
    res.json({ ok: true, host, port, transport: info.transport, device_time: info.time });
  } catch (e) { res.status(400).json({ error: e.message }); }   // 400 (not 502): Cloudflare masks 5xx with its own page, hiding the real device error
});

// Pull attendance logs and fold raw punches into per-day time_in/time_out.
// Returns records shaped for the existing importer: {employee_id,date,time_in,time_out}.
router.post('/attendance/device/pull', async (req, res) => {
  const { host, port } = deviceHostPort(req.body);
  if (!host) return res.status(400).json({ error: 'Device IP required' });
  const password = req.body && req.body.password;
  try {
    const logs = await zk.getAttendance({ host, port, password, transport: 'auto' });
    const transport = logs._transport;
    const pad = x => String(x).padStart(2, '0');
    const byKey = {};
    for (const l of logs) {
      const d = l.timestamp;
      const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      const key = l.user_id + '|' + date;
      (byKey[key] || (byKey[key] = { user_id: l.user_id, date, times: [] })).times.push(time);
    }
    const records = Object.values(byKey).map(r => {
      r.times.sort();
      return {
        employee_id: r.user_id, date: r.date,
        time_in: r.times[0],
        time_out: r.times.length > 1 ? r.times[r.times.length - 1] : '',
        punches: r.times.length,
      };
    }).sort((a, b) => a.date.localeCompare(b.date) || String(a.employee_id).localeCompare(String(b.employee_id)));
    res.json({ ok: true, transport, punches: logs.length, days: records.length, records });
  } catch (e) { res.status(400).json({ error: e.message }); }   // 400 (not 502): Cloudflare masks 5xx with its own page, hiding the real device error
});

// ADMS "push" status: what to type on the device + what it has sent us so far.
router.get('/biometric/adms/status', (req, res) => {
  try {
    const os = require('os');
    const ips = [];
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      for (const ni of ifaces[name] || []) {
        if (ni.family === 'IPv4' && !ni.internal) ips.push(ni.address);
      }
    }
    // Virtual adapters (Docker/WSL/Hyper-V switch) are usually gateway .1 addresses —
    // push them last so the real DHCP-assigned LAN IP is suggested first.
    ips.sort((a, b) => (a.endsWith('.1') ? 1 : 0) - (b.endsWith('.1') ? 1 : 0));
    const port = parseInt(process.env.PORT, 10) || 3000;
    let devices = [], recent = [], unmatched = [];
    try { devices = db.prepare('SELECT * FROM biometric_devices ORDER BY last_seen DESC').all(); } catch (_) {}
    try {
      recent = db.prepare(`SELECT p.id, p.device_sn, p.pin, p.punch_time, p.status, p.verify, p.employee_id, e.name AS employee_name
                           FROM biometric_punches p LEFT JOIN employees e ON e.id=p.employee_id
                           ORDER BY p.punch_time DESC LIMIT 50`).all();
    } catch (_) {}
    try {
      unmatched = db.prepare(`SELECT pin, COUNT(*) AS punches, MAX(punch_time) AS last_seen
                              FROM biometric_punches WHERE employee_id IS NULL
                              GROUP BY pin ORDER BY last_seen DESC`).all();
    } catch (_) {}
    res.json({
      server: { ips, port, path: '/iclock', hint: ips.map(ip => `${ip}:${port}`) },
      devices, recent, unmatched,
      total_punches: (db.prepare('SELECT COUNT(*) c FROM biometric_punches').get() || {}).c || 0,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Scheduled auto-pull (server connects to the device over 4370) ────────────
function _fmtPunchTime(d) {
  const p = x => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
async function pullFromDevice(cfg) {
  const logs = await zk.getAttendance({ host: cfg.ip, port: cfg.port || 4370, password: cfg.key || 0, transport: 'auto' });
  const punches = logs.map(l => ({ pin: l.user_id, time: _fmtPunchTime(l.timestamp), status: l.status, verify: l.punch }));
  const saved = require('./adms').ingestPunches('PULL ' + cfg.ip, punches);
  return { punches: logs.length, saved };
}
// Scheduler entry point (returns a status string).
async function biometricPull() {
  const ip = settings.get('BIO_PULL_IP');
  if (settings.get('BIO_PULL_ENABLED') !== '1' || !ip) return 'auto-pull off';
  try {
    const r = await pullFromDevice({ ip, port: +settings.get('BIO_PULL_PORT') || 4370, key: +settings.get('BIO_PULL_KEY') || 0 });
    try { settings.set('bio_pull_ok_at', String(Date.now())); } catch (_) {}   // reachability signal for app-attendance fallback
    return `${ip}: ${r.punches} punches read, ${r.saved} new saved`;
  } catch (e) { return 'pull failed: ' + e.message; }
}
router.biometricPull = biometricPull;

// ICMP-ping the biometric terminal(s) as a light, direct reachability check — more reliable
// and faster than waiting on the 3-min pull. Stamps bio_ping_ok_at on any reply; that feeds
// the app-attendance fallback (employee portal enables phone clock-in when the terminal is
// unreachable). Pings the pull target + any known push devices.
async function biometricPing() {
  const ips = new Set();
  const pullIp = settings.get('BIO_PULL_IP'); if (pullIp) ips.add(String(pullIp).trim());
  // Push devices store an ip; pull devices encode it in the SN ("PULL 172.16.20.9").
  try { for (const r of db.prepare('SELECT ip, sn FROM biometric_devices').all()) {
    if (r.ip && String(r.ip).trim()) ips.add(String(r.ip).trim());
    const m = String(r.sn || '').match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/); if (m) ips.add(m[1]);
  } } catch (_) {}
  const list = [...ips].filter(Boolean);
  if (!list.length) return 'no biometric IP configured';
  const ping = require('./monitoring').ping;
  for (const ip of list) {
    let r = { up: false };
    for (let i = 0; i < 2 && !r.up; i++) r = await ping(ip, 1200);   // 2 quick tries per IP
    if (r.up) { try { settings.set('bio_ping_ok_at', String(Date.now())); } catch (_) {} return `biometric UP (${ip}${r.latency != null ? ' ' + r.latency + 'ms' : ''})`; }
  }
  return `biometric unreachable — no ping reply (${list.join(', ')})`;
}
router.biometricPing = biometricPing;

router.get('/attendance/device/pull-config', (req, res) => {
  res.json({
    ip: settings.get('BIO_PULL_IP'),
    port: settings.get('BIO_PULL_PORT') || '4370',
    key: settings.get('BIO_PULL_KEY') || '0',
    enabled: settings.get('BIO_PULL_ENABLED') === '1',
  });
});
router.post('/attendance/device/pull-config', (req, res) => {
  try {
    const b = req.body || {};
    const { host, port } = parseDevice(b.ip);
    settings.set('BIO_PULL_IP', host);
    settings.set('BIO_PULL_PORT', b.port || port || 4370);
    settings.set('BIO_PULL_KEY', b.key != null ? b.key : (b.password != null ? b.password : '0'));
    settings.set('BIO_PULL_ENABLED', b.enabled ? '1' : '0');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/attendance/device/pull-now', async (req, res) => {
  const ip = settings.get('BIO_PULL_IP');
  if (!ip) return res.status(400).json({ error: 'No saved device — save auto-pull settings first' });
  try {
    const r = await pullFromDevice({ ip, port: +settings.get('BIO_PULL_PORT') || 4370, key: +settings.get('BIO_PULL_KEY') || 0 });
    res.json({ ok: true, ...r });
  } catch (e) { res.status(400).json({ error: e.message }); }   // 400 (not 502): Cloudflare masks 5xx with its own page, hiding the real device error
});

// ── Daily attendance summary (scheduler job + on-demand) ─────────────────────
function attendanceSummary(date) {
  const pad = x => String(x).padStart(2, '0');
  let day = date;
  if (!day) { const d = new Date(); d.setDate(d.getDate() - 1); day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
  const emps = db.prepare("SELECT id,name FROM employees WHERE status='active'").all();
  const recs = db.prepare("SELECT employee_id,status,hours_worked FROM attendance WHERE date=?").all(day);
  const byEmp = {}; for (const r of recs) byEmp[r.employee_id] = r;
  const b = { present: 0, late: 0, halfday: 0, leave: 0, holiday: 0, absent: 0 };
  let hours = 0; const absentees = [];
  for (const e of emps) {
    const r = byEmp[e.id]; const s = r ? r.status : 'absent';
    if (r && r.hours_worked) hours += r.hours_worked;
    if (b[s] != null) b[s]++; else b.absent++;
    if (s === 'absent') absentees.push(e.name);
  }
  return { date: day, active: emps.length, ...b, total_hours: +hours.toFixed(2), absentees };
}
function dailyAttendanceSummary(date) {
  try {
    const s = attendanceSummary(date);
    return `${s.date} — present ${s.present}, late ${s.late}, leave ${s.leave}, absent ${s.absent} of ${s.active} staff; ${s.total_hours}h logged`;
  } catch (e) { return 'summary failed: ' + e.message; }
}
router.get('/attendance/daily-summary', (req, res) => {
  try { res.json(attendanceSummary(req.query.date)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.dailyAttendanceSummary = dailyAttendanceSummary;

// ── Leave request approvals (staff) ──────────────────────────────────────────
try { db.prepare(`CREATE TABLE IF NOT EXISTS leave_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL, leave_type TEXT,
  start_date TEXT, end_date TEXT, days REAL, reason TEXT, status TEXT DEFAULT 'pending',
  reviewed_by TEXT, reviewed_at TEXT, created_at TEXT DEFAULT (datetime('now','localtime'))
)`).run(); } catch (_) {}

router.get('/leave-requests', (req, res) => {
  try {
    const status = req.query.status;
    let q = `SELECT lr.*, e.name AS employee_name, e.department FROM leave_requests lr JOIN employees e ON e.id=lr.employee_id`;
    const p = [];
    if (status) { q += ' WHERE lr.status=?'; p.push(status); }
    q += " ORDER BY CASE lr.status WHEN 'pending' THEN 0 ELSE 1 END, lr.created_at DESC";
    res.json(db.prepare(q).all(...p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * The days a leave request actually consumes: the employee's SCHEDULED workdays in the
 * range, excluding holidays.
 *
 * Marking every calendar day as 'leave' paid a daily-rate worker for the Sundays inside
 * their leave, and on a holiday it paid twice — the day reads as not-worked, so holiday
 * pay applies, and leave pay applies on top of it.
 */
function leaveWorkdays(employee_id, start, end) {
  return leavePolicy.workdays(db, employee_id, start, end);
}
const leaveKind = t => leavePolicy.classify(t) || { normalized: String(t || 'VL'), column: /sl|sick/i.test(t || '') ? 'sl' : 'vl', paid: true };

router.post('/leave-requests/:id/review', (req, res) => {
  try {
    const { status } = req.body || {};
    if (!['approved', 'rejected'].includes(status)) return res.status(400).json({ error: 'status must be approved or rejected' });
    const lr = db.prepare('SELECT * FROM leave_requests WHERE id=?').get(req.params.id);
    if (!lr) return res.status(404).json({ error: 'Request not found' });
    const reviewer = (req.user && req.user.username) || 'admin';
    const wasApproved = lr.status === 'approved';
    const kind = leaveKind(lr.leave_type);
    const col = kind.column;
    const yr = Number(String(lr.start_date).slice(0, 4));

    const dates = leaveWorkdays(lr.employee_id, lr.start_date, lr.end_date);
    let consumed = dates.length;

    if (status === 'approved' && !wasApproved) {
      if (!consumed) return res.status(400).json({ error: 'That range contains no scheduled workdays (rest days and holidays are already paid).' });
      // Every 'leave' day is PAID. Approving beyond the balance grants unlimited paid
      // leave silently. Refuse, and say what's left — the admin can still force it.
      // Remaining = grant (balance) - used. Reading raw balance here (as the old code did)
      // ignored days already taken, so the gate under-counted usage and disagreed with the
      // apply-range path, which checks balance - used.
      const credits = kind.paid ? leavePolicy.credit(db, lr.employee_id, yr, col, lr.id) : null;
      const avail = credits ? credits.available : null;
      if (kind.paid && consumed > avail && !(req.body && req.body.allow_negative)) {
        return res.status(409).json({
          error: `${lr.leave_type || col.toUpperCase()} available credit is ${avail} day(s) after other pending requests; this request consumes ${consumed} scheduled workday(s). Approving it would grant paid leave the employee has not earned. Re-send with allow_negative to override, or record it as Unpaid leave.`,
          available: avail, consumed, dates,
        });
      }
    }

    db.transaction(() => {
      db.prepare("UPDATE leave_requests SET status=?, reviewed_by=?, reviewed_at=datetime('now','localtime'), days=? WHERE id=?")
        .run(status, reviewer, status === 'approved' ? consumed : lr.days, lr.id);

      if (status === 'approved' && !wasApproved) {
        for (const ds of dates) {
          const ex = db.prepare('SELECT id FROM attendance WHERE employee_id=? AND date=?').get(lr.employee_id, ds);
          const attStatus = kind.paid ? 'leave' : 'absent';
          const attNote = kind.paid ? 'Approved leave' : 'Approved unpaid leave';
          if (ex) db.prepare('UPDATE attendance SET status=?, leave_type=?, notes=? WHERE id=?').run(attStatus, kind.normalized, attNote, ex.id);
          else db.prepare('INSERT INTO attendance (employee_id,date,status,leave_type,notes) VALUES (?,?,?,?,?)').run(lr.employee_id, ds, attStatus, kind.normalized, attNote);
        }
        if (kind.paid) try {
          // Entitlement model: the yearly grant (balance) is fixed; taking leave only raises
          // `used`, and Remaining = balance - used. The old code ALSO decremented balance, so
          // the admin's "balance - used" column subtracted the same days twice and drifted
          // negative — the reported edit-leave bug. apply-range already does it this way.
          const bal = db.prepare('SELECT id FROM leave_balances WHERE employee_id=? AND year=?').get(lr.employee_id, yr);
          if (bal) db.prepare(`UPDATE leave_balances SET ${col}_used=COALESCE(${col}_used,0)+? WHERE id=?`).run(consumed, bal.id);
          else db.prepare(`INSERT INTO leave_balances (employee_id, year, leave_type, ${col}_used) VALUES (?,?,?,?)`).run(lr.employee_id, yr, col.toUpperCase(), consumed);
        } catch (_) { /* balance is a convenience; never fail the approval over it */ }
      }

      // Un-approving must undo what approving did, or the employee keeps paid leave days
      // in attendance and a balance that was already spent.
      if (status === 'rejected' && wasApproved) {
        const undo = leaveWorkdays(lr.employee_id, lr.start_date, lr.end_date);
        for (const ds of undo) {
          const ex = db.prepare("SELECT id, time_in, notes FROM attendance WHERE employee_id=? AND date=? AND ((status='leave' AND notes='Approved leave') OR (status='absent' AND notes='Approved unpaid leave'))").get(lr.employee_id, ds);
          if (!ex) continue;
          // A row we created for the leave and nothing else → remove it. A real attendance
          // row that we overwrote → restore it to what the times say.
          if (!ex.time_in && /^Approved (unpaid )?leave$/.test(String(ex.notes || ''))) db.prepare('DELETE FROM attendance WHERE id=?').run(ex.id);
          else db.prepare("UPDATE attendance SET status='present', leave_type=NULL WHERE id=?").run(ex.id);
        }
        const back = lr.days || undo.length;
        if (kind.paid) try {
          // Only return the `used` days — the grant was never reduced (mirrors the approve fix).
          const bal = db.prepare('SELECT id FROM leave_balances WHERE employee_id=? AND year=?').get(lr.employee_id, yr);
          if (bal) db.prepare(`UPDATE leave_balances SET ${col}_used=MAX(0, COALESCE(${col}_used,0)-?) WHERE id=?`).run(back, bal.id);
        } catch (_) {}
        consumed = -back;
      }
    })();

    logPayroll(null, 'leave_' + status, reviewer, `Employee #${lr.employee_id} ${lr.start_date}..${lr.end_date} (${Math.abs(consumed)} workday(s))`);
    const company = (() => { try { return require('../lib/company').name('HR'); } catch (_) { return 'HR'; } })();
    smsEmployee(lr.employee_id, `Your ${lr.leave_type} leave (${lr.start_date} to ${lr.end_date}) has been ${status.toUpperCase()}. - ${company}`);
    res.json({ ok: true, workdays: dates.length, dates });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Attendance policy: grace period + tardiness points ───────────────────────
const DEFAULT_ATT_POLICY = {
  monthly_workdays: 26,     // working days per month: 6-day week ≈ 26, 5-day week ≈ 21.75
  grace_min: 10,            // minutes after shift start before "late" counts
  pt_late: 1,              // points per late day
  pt_absent: 3,            // points per absent day
  pt_undertime: 1,         // points per undertime day (left early)
  warn_points: 3,          // >= this = "Warning"
  action_points: 6,        // >= this = "Action needed"
  // Pay-rule multipliers (DOLE defaults). Editable so payroll follows your policy.
  ot_rate: 1.25,           // overtime hourly multiplier (ordinary day, +25%)
  nd_rate: 0.10,           // night-differential premium (10PM–6AM, +10%)
  reg_holiday_prem: 1.00,  // regular holiday worked: extra ×daily rate (→200% total)
  special_holiday_prem: 0.30, // special non-working day worked: +30% (→130% total)
  // Rest-day (unscheduled day) worked: 130% of the hourly rate for the first 8 hours.
  // Unlike a holiday, the monthly salary does NOT already cover this day, so the full
  // 130% is owed — not just a premium on top of something already paid.
  rest_day_prem: 0.30,
  // Filing-window rules enforced on the employee portal. 0 = rule off, so adding
  // these defaults changes nothing until an admin sets them in Employee Policy.
  ot_filing_days: 0,       // OT must be filed within N days of the date worked
  vl_notice_days: 0,       // vacation leave needs N days advance notice
  sl_retro_days: 0,        // sick leave may be backdated at most N days
};
function attPolicy() {
  try { const raw = settings.get('attendance_policy'); if (raw) return Object.assign({}, DEFAULT_ATT_POLICY, JSON.parse(raw)); } catch (_) {}
  return { ...DEFAULT_ATT_POLICY };
}
router.attPolicy = attPolicy;   // single source of truth — the employee portal reads the same merge
const _hhmm = t => { const m = String(t || '').match(/(\d{1,2}):(\d{2})/); return m ? (+m[1]) * 60 + (+m[2]) : null; };
// Late minutes for an arrival, honoring the grace period and the employee's schedule.
function computeLateMinutes(employee_id, time_in) {
  const t = _hhmm(time_in); if (t == null) return 0;
  const row = db.prepare('SELECT ws.time_in AS sched FROM employees e LEFT JOIN work_schedules ws ON e.schedule_id=ws.id WHERE e.id=?').get(employee_id);
  const s = row && _hhmm(row.sched); if (s == null) return 0;
  return Math.max(0, t - (s + (attPolicy().grace_min || 0)));
}
router.get('/attendance-policy', (req, res) => res.json({ policy: attPolicy(), defaults: DEFAULT_ATT_POLICY }));
router.post('/attendance-policy', (req, res) => {
  try {
    const b = req.body || {};
    const merged = Object.assign({}, DEFAULT_ATT_POLICY, attPolicy());
    for (const k of Object.keys(DEFAULT_ATT_POLICY)) if (b[k] != null && b[k] !== '') merged[k] = Math.max(0, +b[k] || 0);
    settings.set('attendance_policy', JSON.stringify(merged));
    res.json({ ok: true, policy: merged });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Geofence / clock-in policy (office location, radius, enforce, selfie) ─────
router.get('/geofence', (req, res) => {
  try {
    const g = k => { try { return settings.get(k); } catch (_) { return null; } };
    res.json({
      office_lat: g('office_lat') || '',
      office_lng: g('office_lng') || '',
      radius_m: parseInt(g('geofence_radius_m') || '250', 10) || 250,
      enforce: String(g('geofence_enforce') || 'off').toLowerCase() === 'on',
      selfie: String(g('clock_selfie') || 'off').toLowerCase() === 'on',
      auto_absent: String(g('auto_absent_enabled') || '0') === '1',
      absent_no_record: String(g('absent_no_record') || '0') === '1',
      // 'both' | 'bio' | 'phone' — which device may record attendance.
      attendance_source: String(g('attendance_source') || 'both'),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/geofence', (req, res) => {
  try {
    const b = req.body || {};
    if (b.office_lat != null) settings.set('office_lat', String(b.office_lat).trim());
    if (b.office_lng != null) settings.set('office_lng', String(b.office_lng).trim());
    if (b.radius_m != null && b.radius_m !== '') settings.set('geofence_radius_m', String(Math.max(20, parseInt(b.radius_m, 10) || 250)));
    if (b.enforce != null) settings.set('geofence_enforce', b.enforce ? 'on' : 'off');
    if (b.selfie != null) settings.set('clock_selfie', b.selfie ? 'on' : 'off');
    if (b.auto_absent != null) settings.set('auto_absent_enabled', b.auto_absent ? '1' : '0');
    if (b.absent_no_record != null) settings.set('absent_no_record', b.absent_no_record ? '1' : '0');
    if (b.attendance_source != null) {
      const src = String(b.attendance_source);
      if (!['both', 'bio', 'phone'].includes(src)) return res.status(400).json({ error: 'attendance_source must be both, bio or phone' });
      settings.set('attendance_source', src);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Out-of-fence clock-ins for supervisor review (light payload; selfie via daily sheet).
router.get('/geofence-flags', (req, res) => {
  try {
    const params = [];
    let q = `SELECT a.id, a.date, a.time_in, a.geofence_dist_m AS dist_m, a.clock_in_lat AS lat, a.clock_in_lng AS lng,
        (a.clock_in_selfie IS NOT NULL) AS has_selfie, e.name AS employee, e.id AS employee_id
      FROM attendance a JOIN employees e ON e.id=a.employee_id WHERE a.geofence_ok=0`;
    if (req.query.since) { q += ' AND a.date >= ?'; params.push(req.query.since); }
    q += ' ORDER BY a.date DESC, a.time_in DESC LIMIT 200';
    res.json(db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Tardiness points per employee for a month (late/absent/undertime × weights → status).
router.get('/attendance-points', (req, res) => {
  try {
    const month = req.query.month || localMonthStr();
    const p = attPolicy();
    const emps = db.prepare("SELECT id, name, position, department FROM employees WHERE status='active' OR status IS NULL ORDER BY name").all();
    const stmt = db.prepare("SELECT status, late_minutes, undertime_minutes FROM attendance WHERE employee_id=? AND strftime('%Y-%m',date)=?");
    const out = emps.map(e => {
      const rows = stmt.all(e.id, month);
      let lateDays = 0, absentDays = 0, utDays = 0;
      for (const r of rows) {
        if ((r.status || '') === 'absent') absentDays++;
        if ((r.late_minutes || 0) > 0) lateDays++;
        if ((r.undertime_minutes || 0) > 0) utDays++;
      }
      const points = f2(lateDays * p.pt_late + absentDays * p.pt_absent + utDays * p.pt_undertime);
      const level = points >= p.action_points ? 'action' : points >= p.warn_points ? 'warning' : 'ok';
      return { employee_id: e.id, name: e.name, position: e.position, department: e.department,
        late_days: lateDays, absent_days: absentDays, undertime_days: utDays, points, level };
    }).sort((a, b) => b.points - a.points);
    res.json({ month, policy: p, employees: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── OT / holiday-work approvals (admin) ──────────────────────────────────────
router.get('/ot-requests', (req, res) => {
  try {
    const status = req.query.status || 'pending';
    let q = `SELECT o.*, e.name AS employee_name, e.position FROM ot_requests o JOIN employees e ON o.employee_id=e.id`;
    const p = [];
    if (status && status !== 'all') { q += ' WHERE o.status=?'; p.push(status); }
    q += " ORDER BY (o.status='pending') DESC, o.date DESC, o.created_at DESC";
    res.json(db.prepare(q).all(...p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/ot-requests/count', (req, res) => {
  try { res.json({ count: db.prepare("SELECT COUNT(*) c FROM ot_requests WHERE status='pending'").get().c }); }
  catch (e) { res.json({ count: 0 }); }
});
// Rebuild one attendance day's overtime from ALL approved requests for that employee+date.
// Approval is authoritative and idempotent: approve → cancel → re-approve must land on the
// same numbers, and two requests on the same day must ADD rather than overwrite.
//
// The holiday case is the subtle one. The pay engine already pays a worked holiday via
// holPay (regular: +100% on top of basic → 200%; special: +30% → 130%), keyed off the
// holidays table and a present/late attendance status. Booking those same hours into
// overtime_hours as well would pay for them a SECOND time at ot_rate. So only the hours
// beyond the 8-hour holiday shift are real overtime.
const OT_TYPES = ['overtime', 'holiday', 'restday'];
function otTypeLabel(t) {
  return t === 'holiday' ? 'holiday-work' : t === 'restday' ? 'rest-day work' : 'overtime';
}

function syncOtForDay(employee_id, date) {
  const reqs = db.prepare("SELECT ot_type, hours FROM ot_requests WHERE employee_id=? AND date=? AND status='approved'").all(employee_id, date);
  const sum  = t => reqs.filter(r => String(r.ot_type || 'overtime') === t).reduce((s, r) => s + (+r.hours || 0), 0);
  const otH  = sum('overtime');
  const holH = sum('holiday');
  const restH = sum('restday');

  // First 8 hours of holiday work are paid by holPay; first 8 of rest-day work are paid
  // at the rest-day premium. Only the excess beyond 8 is ordinary overtime.
  const totalOt   = f2(otH + Math.max(0, holH - 8) + Math.max(0, restH - 8));
  const totalRest = f2(Math.min(restH, 8));
  const worked    = holH > 0 || restH > 0;   // these days need a present/late status to pay

  const att = db.prepare('SELECT id, time_in, notes FROM attendance WHERE employee_id=? AND date=?').get(employee_id, date);
  if (!reqs.length) {
    // Nothing approved any more. Drop a row that existed only to carry the OT.
    if (att && String(att.notes || '') === 'OT approved' && !att.time_in) db.prepare('DELETE FROM attendance WHERE id=?').run(att.id);
    else if (att) db.prepare("UPDATE attendance SET overtime_hours=0, rest_day_hours=0, updated_at=datetime('now','localtime') WHERE id=?").run(att.id);
    return { overtime_hours: 0, holiday_hours: 0, rest_day_hours: 0 };
  }
  if (att) {
    if (worked) {
      db.prepare(`UPDATE attendance SET overtime_hours=?, rest_day_hours=?,
        status = CASE WHEN status IN ('present','late') THEN status ELSE 'present' END,
        updated_at=datetime('now','localtime') WHERE id=?`).run(totalOt, totalRest, att.id);
    } else {
      db.prepare("UPDATE attendance SET overtime_hours=?, rest_day_hours=?, updated_at=datetime('now','localtime') WHERE id=?").run(totalOt, totalRest, att.id);
    }
  } else {
    db.prepare("INSERT INTO attendance (employee_id,date,status,overtime_hours,rest_day_hours,notes) VALUES (?,?, 'present', ?, ?, 'OT approved')")
      .run(employee_id, date, totalOt, totalRest);
  }
  return { overtime_hours: totalOt, holiday_hours: holH, rest_day_hours: totalRest };
}
router.syncOtForDay = syncOtForDay;

/* The bio-backed ceiling for an OT claim: what the clock actually recorded.
 *
 * An OT application is a claim about hours worked, and the attendance row (fed by the
 * biometric terminal or the phone clock-in) is the evidence. The claim must never
 * exceed the evidence:
 *   overtime          — only time past the scheduled shift end counts. With no schedule
 *                       on file, anything past 8 worked hours is the honest ceiling.
 *   holiday / restday — the whole worked stretch counts (the premium applies to all of it).
 *
 * max=null means "cannot verify yet" (clocked in but not out) — distinct from max=0,
 * which means "the record shows no basis for this claim at all".
 * NOTE: same-day pairs only; an overnight shift's clock-out lands on the next date and
 * reads as 0 here — the office fixes those via manual attendance + force-approve. */
function otBioMax(employee_id, date, ot_type) {
  const att = db.prepare('SELECT time_in, time_out, hours_worked FROM attendance WHERE employee_id=? AND date=?').get(employee_id, date);
  if (!att || !att.time_in) return { max: 0, why: `no clock-in recorded on ${date}` };
  if (!att.time_out) return { max: null, why: `clocked in at ${String(att.time_in).slice(0, 5)} but not clocked out yet` };
  const toMin = t => { const m = String(t || '').match(/(\d{1,2}):(\d{2})/); return m ? (+m[1]) * 60 + (+m[2]) : null; };
  const inM = toMin(att.time_in), outM = toMin(att.time_out);
  let worked = +att.hours_worked || 0;
  if (!(worked > 0) && inM != null && outM != null) worked = Math.max(0, (outM - inM) / 60);
  worked = f2(worked);
  const span = `${String(att.time_in).slice(0, 5)}–${String(att.time_out).slice(0, 5)}`;
  if (ot_type === 'holiday' || ot_type === 'restday') {
    return { max: worked, why: `the time record shows ${span} = ${worked}h worked` };
  }
  const sch = db.prepare('SELECT ws.time_out FROM employees e LEFT JOIN work_schedules ws ON ws.id=e.schedule_id WHERE e.id=?').get(employee_id) || {};
  const schedOut = toMin(sch.time_out);
  if (schedOut != null && outM != null) {
    const max = f2(Math.max(0, outM - schedOut) / 60);
    return { max, why: `clock-out ${String(att.time_out).slice(0, 5)} vs shift end ${String(sch.time_out).slice(0, 5)} = ${max}h beyond the shift` };
  }
  const max = f2(Math.max(0, worked - 8));
  return { max, why: `no shift schedule on file; the time record shows ${span} = ${worked}h, so at most ${max}h beyond 8h` };
}
router.otBioMax = otBioMax;

router.post('/ot-requests/:id/approve', (req, res) => {
  try {
    const who = (req.user && req.user.username) || 'admin';
    const o = db.prepare("SELECT * FROM ot_requests WHERE id=? AND status='pending'").get(req.params.id);
    if (!o) return res.status(404).json({ error: 'Request not found (already reviewed?)' });

    // Each request type is only payable on the right kind of day. Approving the wrong
    // one doesn't error later — it silently pays the wrong rate. Refuse and say which.
    const force = !!(req.body && req.body.force);
    const hol = db.prepare('SELECT type FROM holidays WHERE date=?').get(o.date);
    const sch = db.prepare(`SELECT ws.work_days FROM employees e
      LEFT JOIN work_schedules ws ON ws.id=e.schedule_id WHERE e.id=?`).get(o.employee_id);
    const dows = new Set(String((sch && sch.work_days) || '').split(',').map(s => s.trim()).filter(Boolean));
    const scheduled = dows.size ? dows.has(String(new Date(o.date + 'T00:00:00').getDay())) : null;

    if (o.ot_type === 'holiday' && !hol && !force) {
      return res.status(409).json({
        error: `${o.date} is not in your holiday calendar, so no holiday premium would be paid — they would get ordinary overtime instead. Add the holiday first, or have them re-file this as overtime.`
      });
    }
    if (o.ot_type === 'restday' && !force) {
      if (hol) return res.status(409).json({ error: `${o.date} is a ${hol.type} holiday, not a rest day. Approve it as holiday work so the holiday premium applies.` });
      if (scheduled === true) return res.status(409).json({ error: `${o.date} is a scheduled workday for this employee, not a rest day. Approve it as overtime instead.` });
      if (scheduled === null) return res.status(409).json({ error: `This employee has no work schedule, so a rest day cannot be identified. Assign a schedule first.` });
    }
    // The claim must not exceed what the clock recorded. The normal remedy is
    // adjust_to_bio: approve at the hours the time record supports, stamping the
    // correction into the request. force remains for when there IS no usable clock
    // data (biometric down, overnight shift, off-site work) — a deliberate call.
    let adjusted = null;
    if (req.body && req.body.adjust_to_bio) {
      const bio = otBioMax(o.employee_id, o.date, o.ot_type);
      if (bio.max == null) return res.status(409).json({ error: `Cannot auto-correct — ${bio.why}. Fix the attendance row first, or approve with override.` });
      const capped = Math.min(+o.hours, +bio.max);
      if (!(capped > 0)) return res.status(409).json({ error: `The time record supports 0 hours (${bio.why}) — there is nothing to approve. Reject it, or correct the attendance first.` });
      if (capped < +o.hours) {
        db.prepare("UPDATE ot_requests SET hours=?, reason=COALESCE(reason,'') || ? WHERE id=?")
          .run(capped, ` [auto-corrected from ${o.hours}h to ${capped}h — ${bio.why}]`, o.id);
        adjusted = { from: +o.hours, to: capped, why: bio.why };
        o.hours = capped;
      }
    } else if (!force) {
      const bio = otBioMax(o.employee_id, o.date, o.ot_type);
      if (bio.max == null) return res.status(409).json({ error: `Cannot verify against the time record — ${bio.why}. Wait for the clock-out, fix the attendance row, or approve anyway to override.` });
      if (+o.hours > bio.max + 0.01) return res.status(409).json({
        error: `Requested ${o.hours}h but ${bio.why}.`,
        bio_max: +bio.max,   // lets the UI offer "approve at the corrected hours"
      });
    }

    db.prepare("UPDATE ot_requests SET status='approved', reviewed_by=?, reviewed_at=datetime('now','localtime') WHERE id=?").run(who, o.id);
    const r = syncOtForDay(o.employee_id, o.date);
    logPayroll(null, 'ot_approved', who, `Employee #${o.employee_id} ${o.date}: ${o.ot_type} ${o.hours}h → overtime_hours=${r.overtime_hours}`
      + (adjusted ? ` (auto-corrected from ${adjusted.from}h to match the time record)` : ''));
    smsEmployee(o.employee_id, `Your ${otTypeLabel(o.ot_type)} request for ${o.date} has been APPROVED at ${o.hours}h`
      + (adjusted ? ` (corrected from ${adjusted.from}h to match your clock-out)` : '') + '.');
    res.json({ ok: true, ...r, adjusted });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/ot-requests/:id/reject', (req, res) => {
  try {
    const who = (req.user && req.user.username) || 'admin';
    const o = db.prepare("SELECT * FROM ot_requests WHERE id=? AND status='pending'").get(req.params.id);
    if (!o) return res.status(404).json({ error: 'Request not found (already reviewed?)' });
    db.prepare("UPDATE ot_requests SET status='rejected', reviewed_by=?, reviewed_at=datetime('now','localtime') WHERE id=?").run(who, req.params.id);
    smsEmployee(o.employee_id, `Your ${otTypeLabel(o.ot_type)} request for ${o.date} (${o.hours}h) was REJECTED.`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/ot-requests/:id', (req, res) => {
  try {
    const o = db.prepare('SELECT employee_id, date, status FROM ot_requests WHERE id=?').get(req.params.id);
    db.prepare('DELETE FROM ot_requests WHERE id=?').run(req.params.id);
    // Deleting an APPROVED request must also unwind the hours it posted to attendance,
    // or payroll keeps paying overtime for a request that no longer exists.
    if (o && String(o.status) === 'approved') syncOtForDay(o.employee_id, o.date);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Cancel an approval → revert to pending and strip the OT hours it posted to attendance.
// Admin can then re-approve or reject.
router.post('/ot-requests/:id/cancel', (req, res) => {
  try {
    const o = db.prepare("SELECT * FROM ot_requests WHERE id=? AND status='approved'").get(req.params.id);
    if (!o) return res.status(404).json({ error: 'Only an approved request can be cancelled.' });
    db.prepare("UPDATE ot_requests SET status='pending', reviewed_by=NULL, reviewed_at=NULL WHERE id=?").run(o.id);
    // Recompute from what remains approved — zeroing would also wipe a SECOND approved
    // request on the same day.
    const r = syncOtForDay(o.employee_id, o.date);
    logPayroll(null, 'ot_cancelled', actorOf(req), `Employee #${o.employee_id} ${o.date}: back to pending → overtime_hours=${r.overtime_hours}`);
    smsEmployee(o.employee_id, `Your ${otTypeLabel(o.ot_type)} request for ${o.date} (${o.hours}h) approval was CANCELLED — it's back to pending review.`);
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * A clock-out before the clock-in is not a shift. It was silently accepted and resolved to
 * hours_worked = 0 — a day somebody worked, scored as zero, with nothing to show it had been
 * rejected. Refuse it, and say which two values disagree.
 *
 * A genuine overnight shift is the one legitimate way for out < in, so it stays reachable —
 * but only by asking for it explicitly, never by accident.
 */
function _timeOrderError(time_in, time_out, allowOvernight) {
  const toMin = t => { const m = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); return m ? (+m[1]) * 60 + (+m[2]) : null; };
  const a = toMin(time_in), b = toMin(time_out);
  if (a == null || b == null || allowOvernight) return null;
  if (b < a) return `time_out (${time_out}) is earlier than time_in (${time_in}). If this is an overnight shift, resend with overnight: true; otherwise one of the two times is wrong.`;
  return null;
}

router.post('/attendance', (req, res) => {
  try {
    const { employee_id, date, status, time_in, time_out, hours_worked,
            overtime_hours, ot_hours, late_minutes, undertime_minutes,
            night_diff_hours, notes, leave_type } = req.body;
    if (!employee_id || !date) return res.status(400).json({ error: 'employee_id and date required' });
    const terr = _timeOrderError(time_in, time_out, req.body.overnight);
    if (terr) return res.status(400).json({ error: terr });
    const otH = overtime_hours ?? ot_hours ?? 0;
    // Auto-compute late (with grace) when the caller didn't specify it — e.g. biometric pulls.
    let lateM = late_minutes;
    if (lateM == null && time_in && !['leave', 'absent', 'holiday'].includes(status || 'present')) {
      lateM = computeLateMinutes(employee_id, time_in);
    }
    lateM = lateM || 0;
    const existing = db.prepare('SELECT id FROM attendance WHERE employee_id=? AND date=?').get(employee_id, date);
    if (existing) {
      db.prepare(`UPDATE attendance SET status=?,time_in=?,time_out=?,hours_worked=?,
        overtime_hours=?,late_minutes=?,undertime_minutes=?,night_diff_hours=?,
        leave_type=?,notes=?,updated_at=datetime('now','localtime') WHERE id=?`)
        .run(status||'present', n(time_in), n(time_out), hours_worked||0,
             otH, lateM, undertime_minutes||0, night_diff_hours||0,
             n(leave_type), n(notes), existing.id);
      res.json({ id: existing.id, updated: true });
    } else {
      const r = db.prepare(`INSERT INTO attendance
        (employee_id, date, status, time_in, time_out, hours_worked,
         overtime_hours, late_minutes, undertime_minutes, night_diff_hours, leave_type, notes)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(employee_id, date, status||'present', n(time_in), n(time_out), hours_worked||0,
             otH, lateM, undertime_minutes||0, night_diff_hours||0,
             n(leave_type), n(notes));
      // Notify on a fresh late/absent record (biometric pulls create these).
      if ((status || 'present') === 'absent') smsEmployee(employee_id, `You were marked ABSENT for ${date}. If this is an error, please contact HR.`);
      else if (lateM > 0) smsEmployee(employee_id, `You were marked LATE on ${date} by ${lateM} minute(s) (after the grace period).`);
      res.json({ id: r.lastInsertRowid });
    }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/attendance/:id', (req, res) => {
  try {
    const { status, time_in, time_out, hours_worked, overtime_hours, ot_hours,
            late_minutes, undertime_minutes, night_diff_hours, notes, leave_type } = req.body;
    const terr = _timeOrderError(time_in, time_out, req.body.overnight);
    if (terr) return res.status(400).json({ error: terr });
    const otH = overtime_hours ?? ot_hours ?? 0;
    db.prepare(`UPDATE attendance SET status=?,time_in=?,time_out=?,hours_worked=?,
      overtime_hours=?,late_minutes=?,undertime_minutes=?,night_diff_hours=?,
      leave_type=?,notes=?,updated_at=datetime('now','localtime') WHERE id=?`)
      .run(status||'present', n(time_in), n(time_out), hours_worked||0,
           otH, late_minutes||0, undertime_minutes||0, night_diff_hours||0,
           n(leave_type), n(notes), req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/attendance/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM attendance WHERE id=?').run(req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/attendance/clock-in', (req, res) => {
  try {
    const { employee_id } = req.body;
    if (!employee_id) return res.status(400).json({ error: 'employee_id required' });
    const now   = new Date();
    const date  = localDateStr(now);
    const time  = now.toTimeString().slice(0,5);
    // Use employee schedule if assigned, else default 08:00
    const emp = db.prepare('SELECT e.*, ws.time_in as sched_time_in, ws.time_out as sched_time_out, ws.work_days as sched_work_days FROM employees e LEFT JOIN work_schedules ws ON e.schedule_id=ws.id WHERE e.id=?').get(employee_id);
    const shiftStart = emp?.sched_time_in || '08:00';
    const lateMin = time > shiftStart
      ? Math.round((now - new Date(date + 'T' + shiftStart + ':00')) / 60000) : 0;
    const status = lateMin >= 30 ? 'late' : 'present';
    const existing = db.prepare('SELECT id FROM attendance WHERE employee_id=? AND date=?').get(employee_id, date);
    if (existing) return res.status(409).json({ error: 'Already clocked in today' });
    const r = db.prepare(`INSERT INTO attendance (employee_id,date,status,time_in,late_minutes)
      VALUES (?,?,?,?,?)`).run(employee_id, date, status, time, lateMin);
    res.json({ id: r.lastInsertRowid, time, status, late_minutes: lateMin });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/attendance/clock-out', (req, res) => {
  try {
    const { employee_id } = req.body;
    if (!employee_id) return res.status(400).json({ error: 'employee_id required' });
    const now  = new Date();
    const date = localDateStr(now);
    const time = now.toTimeString().slice(0,5);
    const rec  = db.prepare('SELECT * FROM attendance WHERE employee_id=? AND date=?').get(employee_id, date);
    if (!rec) return res.status(404).json({ error: 'No clock-in record found' });
    // Use employee schedule for shift end / break time
    const emp2 = db.prepare('SELECT e.*, ws.time_out as sched_time_out, ws.time_in as sched_time_in, ws.break_minutes as sched_break FROM employees e LEFT JOIN work_schedules ws ON e.schedule_id=ws.id WHERE e.id=?').get(employee_id);
    const shiftEnd    = emp2?.sched_time_out   || '17:00';
    const breakMins   = emp2?.sched_break      ?? 60;
    const clockIn     = new Date(date + 'T' + (rec.time_in || emp2?.sched_time_in || '08:00') + ':00');
    const clockOut    = new Date(date + 'T' + time + ':00');
    const hoursWorked = Math.max(0, (clockOut - clockIn) / 3600000 - (breakMins / 60));
    const otHours     = time > shiftEnd ? Math.round((clockOut - new Date(date+'T'+shiftEnd+':00'))/360000)/10 : 0;
    const utMin     = time < shiftEnd ? Math.round((new Date(date+'T'+shiftEnd+':00') - clockOut)/60000) : 0;
    // Night diff: hours between 22:00–06:00
    const ndHours   = (time >= '22:00' || time < '06:00') ? Math.min(otHours, 8) : 0;
    db.prepare(`UPDATE attendance SET time_out=?,hours_worked=?,overtime_hours=?,
      undertime_minutes=?,night_diff_hours=?,updated_at=datetime('now','localtime') WHERE id=?`)
      .run(time, +hoursWorked.toFixed(2), +otHours.toFixed(2), utMin, ndHours, rec.id);
    res.json({ time, hours_worked: +hoursWorked.toFixed(2), overtime_hours: +otHours.toFixed(2), undertime_minutes: utMin });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 13TH MONTH PAY ──────────────────────────────────────────────

// ── Leave Range Apply ────────────────────────────────────────────────────────
router.post('/leaves/apply-range', (req, res) => {
  try {
    const { employee_id, leave_type, start_date, end_date, skip_weekends, notes } = req.body;
    if (!employee_id || !leave_type || !start_date || !end_date)
      return res.status(400).json({ error: 'employee_id, leave_type, start_date, end_date required' });

    const emp = db.prepare('SELECT * FROM employees WHERE id=?').get(employee_id);
    if (!emp) return res.status(404).json({ error: 'Employee not found' });

    // Generate all dates in range
    const dates = [];
    let cur = new Date(start_date + 'T00:00:00');
    const last = new Date(end_date + 'T00:00:00');
    while (cur <= last) {
      const dow = cur.getDay(); // 0=Sun, 6=Sat
      if (!skip_weekends || (dow !== 0 && dow !== 6)) {
        dates.push(localDateStr(cur));
      }
      cur.setDate(cur.getDate() + 1);
    }

    if (!dates.length) return res.status(400).json({ error: 'No working days in range' });

    // Check leave balance
    const year = new Date(start_date).getFullYear();
    const lbCol = leave_type === 'VL' ? 'vl_balance' : 'sl_balance';
    const usedCol = leave_type === 'VL' ? 'vl_used' : 'sl_used';
    let lb = db.prepare('SELECT * FROM leave_balances WHERE employee_id=? AND year=?').get(employee_id, year);
    const available = lb ? (lb[lbCol] - lb[usedCol]) : 0;
    if (available < dates.length)
      return res.status(400).json({ error: `Not enough ${leave_type} balance. Available: ${available}, Requested: ${dates.length}` });

    // Insert attendance records for each day
    const insAtt = db.prepare(`
      INSERT OR REPLACE INTO attendance (employee_id, date, status, leave_type, hours_worked, notes)
      VALUES (?, ?, 'leave', ?, 8, ?)
    `);

    db.transaction(() => {
      for (const d of dates) {
        insAtt.run(employee_id, d, leave_type, notes || null);
      }
      // Deduct from leave balance
      if (lb) {
        db.prepare(`UPDATE leave_balances SET ${usedCol}=${usedCol}+? WHERE id=?`).run(dates.length, lb.id);
      } else {
        // Auto-init leave balance then deduct
        db.prepare(`INSERT INTO leave_balances (employee_id, year, vl_balance, sl_balance, vl_used, sl_used) VALUES (?,?,5,5,?,?)`)
          .run(employee_id, year, leave_type==='VL'?dates.length:0, leave_type==='SL'?dates.length:0);
      }
    })();

    res.json({ applied: dates.length, dates, remaining: available - dates.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/thirteenth-month', (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const jan1 = year + '-01-01';
    const dec31 = year + '-12-31';
    const employees = db.prepare("SELECT * FROM employees WHERE status='active' ORDER BY name").all();
    const result = employees.map(emp => {
      const entries = db.prepare(`
        SELECT pe.basic_pay, pe.absent_deduction, pp.period_start, pp.period_end
        FROM payroll_entries pe JOIN payroll_periods pp ON pe.period_id = pp.id
        WHERE pe.employee_id=? AND pp.period_start>=? AND pp.period_end<=?
      `).all(emp.id, jan1, dec31);

      // PD 851: 1/12 of the basic salary EARNED. Unpaid absences reduce what was earned.
      // (Overtime, holiday premium, night-diff, allowances and leave pay never enter
      // basic_pay, so they're already excluded.)
      const th = thirteenthMonthPay(emp.id, jan1, dec31);
      const months = entries.length > 0
        ? [...new Set(entries.map(e => (e.period_start || '').slice(0, 7)))].length : 0;
      return {
        employee_id:      emp.id,
        employee_name:    emp.name,
        position:         emp.position,
        department:       emp.department,
        basic_salary:     emp.basic_salary || 0,
        months_worked:    months,
        basic_pay_gross:  th.basic_pay_gross,
        leave_pay:        th.leave_pay,
        absent_deduction: th.absent_deduction,
        late_deduction:   th.late_deduction,
        undertime_deduction: th.undertime_deduction,
        unearned:         th.unearned,
        total_basic_pay:  th.base,
        thirteenth_month: th.pay
      };
    });
    res.json({
      year, employees: result, total: f2(result.reduce((s, r) => s + r.thirteenth_month, 0)),
      basis: 'PD 851 — 1/12 of basic salary EARNED: basic pay PLUS paid leave, less unpaid absences, tardiness and undertime (Sec. 2(b), Rules Implementing PD 851 — "for services rendered"). Overtime, holiday premium, night differential, rest-day pay and allowances are excluded — they never enter basic pay.',
      paid_leave: 'Included, per the 2023 DOLE-BWC Handbook (leave with pay is treated as service rendered). The San Miguel v. Inciong line of cases would exclude it; the Handbook is what a DOLE inspector applies and is the reading favourable to the employee. Applied identically to monthly- and daily-paid staff.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// DTR grid: returns attendance indexed by employee_id → date for a given month
router.get('/attendance/dtr', (req, res) => {
  try {
    const { month } = req.query;  // format: YYYY-MM
    if (!month) return res.status(400).json({ error: 'month required' });

    const emps = db.prepare(`SELECT e.*, ws.time_in as sched_time_in, ws.time_out as sched_time_out, ws.break_minutes as sched_break, ws.hours_per_day as sched_hours FROM employees e LEFT JOIN work_schedules ws ON e.schedule_id=ws.id WHERE e.status='active' ORDER BY e.name`).all();

    const recs = db.prepare(`SELECT a.* FROM attendance a WHERE strftime('%Y-%m',a.date)=? ORDER BY a.date`).all(month);

    // Index records by employee_id → date
    const idx = {};
    for (const r of recs) {
      if (!idx[r.employee_id]) idx[r.employee_id] = {};
      idx[r.employee_id][r.date] = r;
    }

    res.json({ employees: emps, records: idx, month });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Payroll Dashboard Summary (for Overview page) ────────────────────────────
router.get('/dashboard', (req, res) => {
  try {
    const today = require('../lib/dates').localDateStr();
    const month = today.slice(0, 7);
    const staff = db.prepare("SELECT COUNT(*) c FROM employees WHERE status='active' OR status IS NULL").get().c;
    const periods = db.prepare('SELECT * FROM payroll_periods ORDER BY period_start DESC LIMIT 6').all();
    const current = periods.find(p => p.status !== 'paid') || periods[0] || null;
    let currentTotals = null;
    if (current) {
      currentTotals = db.prepare(`
        SELECT COUNT(*) entries, COALESCE(SUM(gross_pay),0) gross, COALESCE(SUM(total_deductions),0) deductions, COALESCE(SUM(net_pay),0) net
        FROM payroll_entries WHERE period_id=?`).get(current.id);
    }
    const loans = db.prepare("SELECT COUNT(*) c, COALESCE(SUM(balance),0) total FROM employee_loans WHERE status='active'").get();
    const todayAtt = db.prepare('SELECT COUNT(*) c FROM attendance WHERE date=?').get(today).c;
    const monthCost = db.prepare(`
      SELECT COALESCE(SUM(pe.net_pay),0) net FROM payroll_entries pe
      JOIN payroll_periods pp ON pe.period_id=pp.id
      WHERE strftime('%Y-%m', pp.period_start)=?`).get(month).net;
    // Setup warnings
    const noRate = db.prepare(`
      SELECT COUNT(*) c FROM employees
      WHERE (status='active' OR status IS NULL)
        AND COALESCE(basic_salary,0)=0 AND COALESCE(daily_rate,0)=0 AND COALESCE(hourly_rate,0)=0`).get().c;
    res.json({
      active_staff: staff,
      periods,
      current_period: current,
      current_totals: currentTotals,
      active_loans: loans.c,
      loan_balance_total: loans.total,
      today_attendance: todayAtt,
      month_net_cost: monthCost,
      employees_without_rate: noRate,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Work Schedules ────────────────────────────────────────────────────────────
(function migrateSchedules() {
  try { db.exec(`CREATE TABLE IF NOT EXISTS work_schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    time_in TEXT DEFAULT '08:00',
    time_out TEXT DEFAULT '17:00',
    break_minutes INTEGER DEFAULT 60,
    work_days TEXT DEFAULT '1,2,3,4,5',
    hours_per_day REAL DEFAULT 8,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`); } catch(_) {}
  const empCols = db.prepare("PRAGMA table_info(employees)").all().map(c=>c.name);
  if (!empCols.includes('schedule_id')) db.prepare("ALTER TABLE employees ADD COLUMN schedule_id INTEGER REFERENCES work_schedules(id)").run();
})();

router.get('/schedules', (req, res) => {
  try {
    res.json(db.prepare(`SELECT ws.*, COUNT(e.id) as employee_count
      FROM work_schedules ws LEFT JOIN employees e ON e.schedule_id=ws.id
      GROUP BY ws.id ORDER BY ws.name`).all());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/schedules', (req, res) => {
  try {
    const { name, time_in, time_out, break_minutes, work_days, hours_per_day, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'Name required' });
    const r = db.prepare(`INSERT INTO work_schedules (name,time_in,time_out,break_minutes,work_days,hours_per_day,notes)
      VALUES (?,?,?,?,?,?,?)`).run(name, time_in||'08:00', time_out||'17:00',
      break_minutes||60, work_days||'1,2,3,4,5', hours_per_day||8, n(notes));
    res.json({ id: r.lastInsertRowid });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.put('/schedules/:id', (req, res) => {
  try {
    const { name, time_in, time_out, break_minutes, work_days, hours_per_day, notes } = req.body;
    db.prepare(`UPDATE work_schedules SET name=?,time_in=?,time_out=?,break_minutes=?,work_days=?,hours_per_day=?,notes=? WHERE id=?`)
      .run(name, time_in||'08:00', time_out||'17:00', break_minutes||60,
        work_days||'1,2,3,4,5', hours_per_day||8, n(notes), req.params.id);
    res.json({ message: 'Updated' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/schedules/:id', (req, res) => {
  try {
    db.prepare('UPDATE employees SET schedule_id=NULL WHERE schedule_id=?').run(req.params.id);
    db.prepare('DELETE FROM work_schedules WHERE id=?').run(req.params.id);
    res.json({ message: 'Deleted' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/schedules/:id', (req, res) => {
  try {
    const s = db.prepare('SELECT * FROM work_schedules WHERE id=?').get(req.params.id);
    if (!s) return res.status(404).json({ error: 'Not found' });
    res.json(s);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── EMPLOYEE DOCUMENTS (201 file) ─────────────────────────────────────────────
// Contracts, government IDs, clearances, medical certs, memos. Files stored as
// base64 data URLs (same pattern as payment proofs). Global JSON limit is 10mb,
// so individual files up to ~7MB are accepted.
const DOC_CATEGORIES = ['contract','government_id','clearance','medical','memo','certificate','resume','other'];

// List one employee's documents (metadata only — no file data)
router.get('/employees/:id/documents', (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT id, employee_id, title, category, file_name, mime, size, expiry_date,
             visible_to_employee, notes, uploaded_by, created_at
      FROM employee_documents WHERE employee_id=? ORDER BY category, created_at DESC
    `).all(req.params.id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Documents expiring within N days (IDs, clearances, contracts) — for the HR dashboard
router.get('/documents/expiring', (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 45, 1), 365);
    const rows = db.prepare(`
      SELECT d.id, d.employee_id, e.name AS employee_name, d.title, d.category, d.expiry_date
      FROM employee_documents d JOIN employees e ON d.employee_id=e.id
      WHERE d.expiry_date IS NOT NULL AND d.expiry_date != ''
        AND d.expiry_date <= date('now','localtime', ?)
      ORDER BY d.expiry_date
    `).all('+' + days + ' days');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Fetch one document WITH file data (for view/download)
router.get('/documents/:id', (req, res) => {
  try {
    const d = db.prepare('SELECT * FROM employee_documents WHERE id=?').get(req.params.id);
    if (!d) return res.status(404).json({ error: 'Document not found' });
    res.json(d);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Upload a document for an employee
router.post('/employees/:id/documents', (req, res) => {
  try {
    const emp = db.prepare('SELECT id FROM employees WHERE id=?').get(req.params.id);
    if (!emp) return res.status(404).json({ error: 'Employee not found' });
    const { title, category, file_name, mime, data, expiry_date, visible_to_employee, notes } = req.body || {};
    if (!title || !String(title).trim()) return res.status(400).json({ error: 'Document title is required' });
    if (!data || !String(data).startsWith('data:')) return res.status(400).json({ error: 'Attach a file (image or PDF)' });
    const media = imageStore.validateDataUri(data, { allowed: imageStore.DOCUMENT_MIMES, maxBytes: 7 * 1024 * 1024 });
    const cat = DOC_CATEGORIES.includes(category) ? category : 'other';
    const r = db.prepare(`
      INSERT INTO employee_documents (employee_id, title, category, file_name, mime, size, data, expiry_date, visible_to_employee, notes, uploaded_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      emp.id, String(title).trim(), cat, n(file_name), media.mime, media.size, data,
      n(expiry_date), visible_to_employee ? 1 : 0, n(notes),
      req.user ? req.user.username : null
    );
    res.json({ id: r.lastInsertRowid, message: 'Document saved' });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

// Update document metadata (title / category / expiry / visibility / notes)
router.put('/documents/:id', (req, res) => {
  try {
    const d = db.prepare('SELECT id FROM employee_documents WHERE id=?').get(req.params.id);
    if (!d) return res.status(404).json({ error: 'Document not found' });
    const { title, category, expiry_date, visible_to_employee, notes } = req.body || {};
    db.prepare(`
      UPDATE employee_documents SET
        title=COALESCE(?, title),
        category=COALESCE(?, category),
        expiry_date=?,
        visible_to_employee=?,
        notes=?
      WHERE id=?
    `).run(
      n(title), DOC_CATEGORIES.includes(category) ? category : null,
      n(expiry_date), visible_to_employee ? 1 : 0, n(notes), req.params.id
    );
    res.json({ message: 'Updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Delete a document
router.delete('/documents/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM employee_documents WHERE id=?').run(req.params.id);
    res.json({ message: 'Deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
