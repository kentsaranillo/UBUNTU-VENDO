'use strict';
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');

/* ONE definition of what a subscriber is billed each month.
 *
 * There were three, and they disagreed by up to ₱46,052 on the same screen set:
 *   /dashboard  SUM(plan.price) over all active            ₱101,800  (free lines at full price)
 *   /kpis       SUM(monthly_amount) over all active        ₱ 94,749  (free lines, no price fallback)
 *   /cash-flow  SUM(monthly_amount) again                  same overstatement, as projected income
 *
 * The authority is jobInvoices(): it bills monthly_amount when set, otherwise the plan price, and
 * it skips free clients entirely. Anything reporting "recurring revenue" that does not match the
 * job actually raising the invoices is quoting a number the business will never see.
 *
 * BILLABLE_SUM is that expression. ARPU is deliberately NOT folded in here — the two endpoints
 * mean different things by it (collections per paying client vs contracted value per client) and
 * both are legitimate; they are just now labelled so nobody reads one as the other. */
const BILLABLE_SUM = `COALESCE(SUM(
  CASE WHEN c.monthly_amount IS NOT NULL AND c.monthly_amount <> '' THEN c.monthly_amount ELSE p.price END
),0)`;
const billableMrr = () => db.prepare(
  `SELECT ${BILLABLE_SUM} t, COUNT(*) n FROM clients c JOIN plans p ON p.id=c.plan_id
   WHERE c.status='active' AND COALESCE(c.is_free,0)=0`).get();

// GET /api/analytics/dashboard — headline KPIs
router.get('/dashboard', (req, res) => {
  try {
    const activeClients = db.prepare("SELECT COUNT(*) c FROM clients WHERE status='active'").get().c;
    const suspended     = db.prepare("SELECT COUNT(*) c FROM clients WHERE status='suspended'").get().c;
    const monthRevenue  = db.prepare(
      "SELECT COALESCE(SUM(amount),0) t FROM payments WHERE strftime('%Y-%m',date)=strftime('%Y-%m','now','localtime')"
    ).get().t;
    const prevRevenue   = db.prepare(
      "SELECT COALESCE(SUM(amount),0) t FROM payments WHERE strftime('%Y-%m',date)=strftime('%Y-%m','now','localtime','-1 month')"
    ).get().t;
    const overdue = db.prepare(
      "SELECT COUNT(*) c, COALESCE(SUM(amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)),0) t FROM invoices WHERE status IN ('unpaid','partial') AND due_date < date('now','localtime') AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005"
    ).get();
    const billedThisMonth = db.prepare(
      "SELECT COALESCE(SUM(amount),0) t, COUNT(*) c FROM invoices WHERE strftime('%Y-%m',issue_date)=strftime('%Y-%m','now','localtime')"
    ).get();
    const paidThisMonth = db.prepare(
      `SELECT COUNT(*) c FROM invoices WHERE strftime('%Y-%m',issue_date)=strftime('%Y-%m','now','localtime') AND status='paid'`
    ).get().c;
    const collectionRate = billedThisMonth.c ? Math.round(paidThisMonth / billedThisMonth.c * 100) : null;
    // ARPU over PAYING subscribers. Dividing by everyone counted 48 free lines as if they earned
    // nothing per customer rather than not being customers in the revenue sense, which dragged the
    // figure from ₱117.50 down to ₱65.28 and made the plan mix look worse than it is.
    const payingCount = db.prepare("SELECT COUNT(*) c FROM clients WHERE status='active' AND COALESCE(is_free,0)=0").get().c;
    const arpu = payingCount ? +(monthRevenue / payingCount).toFixed(2) : 0;
    let posMonth = { t: 0, c: 0 };
    try {
      posMonth = db.prepare(
        "SELECT COALESCE(SUM(total),0) t, COUNT(*) c FROM pos_sales WHERE status='completed' AND strftime('%Y-%m',date)=strftime('%Y-%m','now','localtime')"
      ).get();
    } catch (_) {}

    /* MRR = what will actually be invoiced next month.
     *
     * This previously summed plan price across every active client and was overstated by 45%
     * (₱101,800 reported against ₱55,748 billable) for two reasons, both of which made the
     * headline disagree with the invoice run:
     *   - 48 active clients are FREE. Their plan has a price; they are never charged it.
     *   - 107 clients carry a monthly_amount override, and the invoice generator bills THAT.
     *     Reading p.price meant the dashboard quoted a number the billing job never uses.
     * The expression below is deliberately the same one jobInvoices() bills on. */
    const mrr = db.prepare(`SELECT COALESCE(SUM(
        CASE WHEN c.monthly_amount IS NOT NULL AND c.monthly_amount <> '' THEN c.monthly_amount ELSE p.price END
      ),0) t FROM clients c JOIN plans p ON c.plan_id=p.id
      WHERE c.status='active' AND COALESCE(c.is_free,0)=0`).get().t;

    /* Free service is a real cost and nothing surfaced it. Nearly half the active base pays
     * nothing, which is a deliberate business choice — but one worth seeing next to MRR rather
     * than buried inside it. */
    const freeClients = db.prepare("SELECT COUNT(*) c FROM clients WHERE status='active' AND COALESCE(is_free,0)=1").get().c;
    const payingClients = db.prepare("SELECT COUNT(*) c FROM clients WHERE status='active' AND COALESCE(is_free,0)=0").get().c;
    const freeValue = db.prepare(`SELECT COALESCE(SUM(
        CASE WHEN c.monthly_amount IS NOT NULL AND c.monthly_amount <> '' THEN c.monthly_amount ELSE p.price END
      ),0) t FROM clients c JOIN plans p ON c.plan_id=p.id
      WHERE c.status='active' AND COALESCE(c.is_free,0)=1`).get().t;
    const totalClients = db.prepare('SELECT COUNT(*) c FROM clients').get().c;
    const inactive = db.prepare("SELECT COUNT(*) c FROM clients WHERE status NOT IN ('active','suspended')").get().c;
    const newThisMonth = db.prepare("SELECT COUNT(*) c FROM clients WHERE strftime('%Y-%m',install_date)=strftime('%Y-%m','now','localtime')").get().c;
    const churnRate = totalClients ? +(((suspended + inactive) / totalClients) * 100).toFixed(1) : 0;

    res.json({
      pos_month_revenue: posMonth.t,
      pos_month_sales: posMonth.c,
      active_clients: activeClients,
      suspended_clients: suspended,
      inactive_clients: inactive,
      total_clients: totalClients,
      new_clients_month: newThisMonth,
      churn_rate_pct: churnRate,
      mrr,
      paying_clients: payingClients,
      free_clients: freeClients,
      free_monthly_value: freeValue,
      month_revenue: monthRevenue,
      prev_month_revenue: prevRevenue,
      revenue_change_pct: prevRevenue ? +((monthRevenue - prevRevenue) / prevRevenue * 100).toFixed(1) : null,
      overdue_invoices: overdue.c,
      overdue_amount: overdue.t,
      billed_this_month: billedThisMonth.t,
      collection_rate_pct: collectionRate,
      arpu,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/analytics/revenue-monthly?months=12 — payment totals per month
router.get('/revenue-monthly', (req, res) => {
  try {
    const months = Math.min(Number(req.query.months) || 12, 60);
    const rows = db.prepare(`
      SELECT strftime('%Y-%m', date) as month,
             COALESCE(SUM(amount),0) as revenue,
             COUNT(*) as payments
      FROM payments
      WHERE date >= date('now','localtime','start of month', ?)
      GROUP BY month ORDER BY month
    `).all(`-${months - 1} months`);
    const billed = db.prepare(`
      SELECT strftime('%Y-%m', issue_date) as month, COALESCE(SUM(amount),0) as billed
      FROM invoices
      WHERE issue_date >= date('now','localtime','start of month', ?)
      GROUP BY month
    `).all(`-${months - 1} months`);
    const billedMap = Object.fromEntries(billed.map(r => [r.month, r.billed]));
    res.json(rows.map(r => ({ ...r, billed: billedMap[r.month] || 0 })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/analytics/plan-distribution — clients + monthly value per plan
router.get('/plan-distribution', (req, res) => {
  try {
    res.json(db.prepare(`
      SELECT p.id, p.name, p.price,
             COUNT(c.id) as clients,
             SUM(CASE WHEN c.status='active' THEN 1 ELSE 0 END) as active_clients,
             COALESCE(SUM(CASE WHEN c.status='active' THEN p.price ELSE 0 END),0) as monthly_value
      FROM plans p LEFT JOIN clients c ON c.plan_id=p.id
      GROUP BY p.id ORDER BY monthly_value DESC
    `).all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/analytics/payment-methods?months=3
router.get('/payment-methods', (req, res) => {
  try {
    const months = Math.min(Number(req.query.months) || 3, 24);
    res.json(db.prepare(`
      SELECT COALESCE(method,'unknown') as method, COUNT(*) as count, COALESCE(SUM(amount),0) as total
      FROM payments WHERE date >= date('now','localtime','start of month', ?)
      GROUP BY method ORDER BY total DESC
    `).all(`-${months - 1} months`));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/analytics/payments-by-method?from=YYYY-MM-DD&to=YYYY-MM-DD
// Who paid and how (online/cash/gcash/qrph/…): grouped totals + payer detail.
router.get('/payments-by-method', (req, res) => {
  try {
    const today = require('../lib/dates').localDateStr();
    const to   = req.query.to || today;
    const from = req.query.from || (to.slice(0, 8) + '01');   // default: start of that month
    const by_method = db.prepare(`
      SELECT COALESCE(NULLIF(TRIM(method),''),'unknown') AS method, COUNT(*) AS count, COALESCE(SUM(amount),0) AS total
      FROM payments WHERE date BETWEEN ? AND ?
      GROUP BY method ORDER BY total DESC`).all(from, to);
    const payers = db.prepare(`
      SELECT p.date, p.amount, COALESCE(NULLIF(TRIM(p.method),''),'unknown') AS method,
             p.reference, p.notes, c.name AS client_name, p.client_id
      FROM payments p LEFT JOIN clients c ON p.client_id=c.id
      WHERE p.date BETWEEN ? AND ?
      ORDER BY p.date DESC, p.id DESC LIMIT 2000`).all(from, to);
    const total = by_method.reduce((s, m) => s + (+m.total || 0), 0);
    const count = by_method.reduce((s, m) => s + (+m.count || 0), 0);
    res.json({ from, to, total, count, by_method, payers });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/analytics/invoice-aging — unpaid buckets: current / 1-30 / 31-60 / 61-90 / 90+
router.get('/invoice-aging', (req, res) => {
  try {
    const buckets = db.prepare(`
      SELECT
        CASE
          WHEN due_date >= date('now','localtime') THEN 'current'
          WHEN julianday('now','localtime') - julianday(due_date) <= 30 THEN '1-30'
          WHEN julianday('now','localtime') - julianday(due_date) <= 60 THEN '31-60'
          WHEN julianday('now','localtime') - julianday(due_date) <= 90 THEN '61-90'
          ELSE '90+'
        END as bucket,
        COUNT(*) as invoices,
        COALESCE(SUM(amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)),0) as amount
      FROM invoices WHERE status IN ('unpaid','partial') AND due_date IS NOT NULL
        AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005
      GROUP BY bucket
    `).all();
    const order = ['current', '1-30', '31-60', '61-90', '90+'];
    const map = Object.fromEntries(buckets.map(b => [b.bucket, b]));
    res.json(order.map(b => map[b] || { bucket: b, invoices: 0, amount: 0 }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/analytics/top-debtors?limit=10
router.get('/top-debtors', (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 10, 100);
    res.json(db.prepare(`
      SELECT c.id, c.name, c.contact, c.status,
              COUNT(i.id) as unpaid_invoices, COALESCE(SUM(i.amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=i.id)),0) as unpaid_amount,
             MIN(i.due_date) as oldest_due
       FROM clients c JOIN invoices i ON i.client_id=c.id AND i.status IN ('unpaid','partial')
         AND i.amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=i.id)>0.005
      GROUP BY c.id ORDER BY unpaid_amount DESC LIMIT ?
    `).all(limit));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/analytics/export/revenue.csv?months=12
router.get('/export/revenue.csv', (req, res) => {
  try {
    const months = Math.min(Number(req.query.months) || 12, 60);
    const rows = db.prepare(`
      SELECT p.date, c.name as client, p.amount, p.method, p.reference, p.notes
      FROM payments p LEFT JOIN clients c ON p.client_id=c.id
      WHERE p.date >= date('now','localtime','start of month', ?)
      ORDER BY p.date
    `).all(`-${months - 1} months`);
    const escCsv = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const lines = ['Date,Client,Amount,Method,Reference,Notes'];
    for (const r of rows)
      lines.push([r.date, escCsv(r.client), r.amount, r.method, escCsv(r.reference), escCsv(r.notes)].join(','));
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="revenue-report.csv"');
    res.send(lines.join('\n'));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/analytics/revenue-mix?months=6 — combined revenue streams per month
router.get('/revenue-mix', (req, res) => {
  try {
    const months = Math.min(Number(req.query.months) || 6, 36);
    const since = `-${months - 1} months`;
    const monthList = [];
    for (let i = months - 1; i >= 0; i--) {
      monthList.push(db.prepare("SELECT strftime('%Y-%m', date('now','localtime','start of month', ?)) m").get(`-${i} months`).m);
    }
    const isp = Object.fromEntries(db.prepare(
      "SELECT strftime('%Y-%m',date) m, COALESCE(SUM(amount),0) t FROM payments WHERE date >= date('now','localtime','start of month', ?) GROUP BY m"
    ).all(since).map(r => [r.m, r.t]));
    let pos = {}, vendo = {};
    try { pos = Object.fromEntries(db.prepare("SELECT strftime('%Y-%m',date) m, COALESCE(SUM(total),0) t FROM pos_sales WHERE status='completed' AND date >= date('now','localtime','start of month', ?) GROUP BY m").all(since).map(r => [r.m, r.t])); } catch (_) {}
    try { vendo = Object.fromEntries(db.prepare("SELECT strftime('%Y-%m',start_time) m, COALESCE(SUM(coins_in - COALESCE(coins_out,0)),0) t FROM vendo_sessions WHERE start_time >= date('now','localtime','start of month', ?) GROUP BY m").all(since).map(r => [r.m, r.t])); } catch (_) {}
    res.json(monthList.map(m => {
      const i = +(isp[m] || 0), p = +(pos[m] || 0), v = +(vendo[m] || 0);
      return { month: m, isp: i, pos: p, vendo: v, total: +(i + p + v).toFixed(2) };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/analytics/growth?months=12 — new subscribers per month + cumulative active
router.get('/growth', (req, res) => {
  try {
    const months = Math.min(Number(req.query.months) || 12, 36);
    const since = `-${months - 1} months`;
    const monthList = [];
    for (let i = months - 1; i >= 0; i--) monthList.push(db.prepare("SELECT strftime('%Y-%m', date('now','localtime','start of month', ?)) m").get(`-${i} months`).m);
    const added = Object.fromEntries(db.prepare(
      "SELECT strftime('%Y-%m',install_date) m, COUNT(*) c FROM clients WHERE install_date IS NOT NULL AND install_date >= date('now','localtime','start of month', ?) GROUP BY m"
    ).all(since).map(r => [r.m, r.c]));
    // cumulative active = clients installed on/before each month end and currently active
    let running = db.prepare("SELECT COUNT(*) c FROM clients WHERE status='active' AND (install_date IS NULL OR install_date < date('now','localtime','start of month', ?))").get(since).c;
    res.json(monthList.map(m => {
      const add = added[m] || 0; running += add;
      return { month: m, new_clients: add, cumulative_active: running };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/analytics/network-capacity — FTTH fiber cores, splitter ports, NAP capacity
router.get('/network-capacity', (req, res) => {
  try {
    const out = { cores: { total: 0, lit: 0, dark: 0, faulty: 0, utilization: 0 },
                  ports: { total: 0, used: 0, available: 0 }, nap: { capacity: 0, used: 0, free: 0 }, feeders: 0 };
    try {
      const c = db.prepare(`SELECT
        COUNT(*) total,
        SUM(CASE WHEN status IN ('LIT','SPLITTER_INPUT','SPLITTER_OUTPUT','RESERVED') THEN 1 ELSE 0 END) lit,
        SUM(CASE WHEN status='DARK' THEN 1 ELSE 0 END) dark,
        SUM(CASE WHEN status='FAULTY' THEN 1 ELSE 0 END) faulty FROM fiber_cores`).get();
      out.cores = { total: c.total || 0, lit: c.lit || 0, dark: c.dark || 0, faulty: c.faulty || 0,
        utilization: c.total ? +(((c.lit || 0) / c.total) * 100).toFixed(1) : 0 };
      out.feeders = db.prepare('SELECT COUNT(*) c FROM fiber_feeders').get().c;
    } catch (_) {}
    try {
      const p = db.prepare("SELECT COUNT(*) total, SUM(CASE WHEN status='used' THEN 1 ELSE 0 END) used, SUM(CASE WHEN status='available' THEN 1 ELSE 0 END) available FROM fiber_ports").get();
      out.ports = { total: p.total || 0, used: p.used || 0, available: p.available || 0 };
    } catch (_) {}
    try {
      const nap = db.prepare("SELECT COALESCE(SUM(capacity),0) cap, COALESCE(SUM(used),0) used FROM network_assets WHERE type='nap'").get();
      out.nap = { capacity: nap.cap, used: nap.used, free: nap.cap - nap.used };
    } catch (_) {}
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/analytics/owner-brief — a one-glance daily operational snapshot.
router.get('/owner-brief', (req, res) => {
  try {
    const one = (sql) => { try { return db.prepare(sql).get(); } catch (_) { return {}; } };
    const num = (sql, k = 't') => { const r = one(sql); return (r && r[k]) || 0; };

    // Money
    const cashToday = num("SELECT COALESCE(SUM(amount),0) t FROM payments WHERE date(date)=date('now','localtime')");
    const cashMonth = num("SELECT COALESCE(SUM(amount),0) t FROM payments WHERE strftime('%Y-%m',date)=strftime('%Y-%m','now','localtime')");
    const overdue   = one("SELECT COUNT(*) c, COALESCE(SUM(amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)),0) t FROM invoices WHERE status IN ('unpaid','partial') AND due_date < date('now','localtime') AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005");
    const unpaidAll = one("SELECT COUNT(*) c, COALESCE(SUM(amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)),0) t FROM invoices WHERE status IN ('unpaid','partial') AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005");

    // Clients
    const active    = num("SELECT COUNT(*) c FROM clients WHERE status='active'", 'c');
    const suspended = num("SELECT COUNT(*) c FROM clients WHERE status='suspended'", 'c');
    const newToday  = num("SELECT COUNT(*) c FROM clients WHERE date(install_date)=date('now','localtime')", 'c');
    // Due within the next 3 days (still active) — collections foresight
    const dueSoon   = one("SELECT COUNT(*) c FROM clients WHERE status='active' AND next_due_date IS NOT NULL AND date(next_due_date) BETWEEN date('now','localtime') AND date('now','localtime','+3 day')");

    // Support
    const ticketsOpen = num("SELECT COUNT(*) c FROM tickets WHERE status NOT IN ('completed','cancelled')", 'c');
    const ticketsNew  = num("SELECT COUNT(*) c FROM tickets WHERE date(created_at)=date('now','localtime')", 'c');
    let ticketsBreached = 0;
    try { ticketsBreached = db.prepare("SELECT COUNT(*) c FROM tickets WHERE sla_due IS NOT NULL AND sla_due < datetime('now','localtime') AND status NOT IN ('completed','cancelled')").get().c; } catch (_) {}

    // Field
    let onDuty = 0, techsTotal = 0;
    try { onDuty = db.prepare("SELECT COUNT(*) c FROM employees WHERE on_duty=1").get().c; } catch (_) {}
    try { techsTotal = db.prepare("SELECT COUNT(*) c FROM employees WHERE status='active'").get().c; } catch (_) {}

    // The single most important thing to look at today.
    let focus = 'All clear — nothing urgent.';
    if (ticketsBreached > 0) focus = `${ticketsBreached} ticket${ticketsBreached>1?'s have':' has'} breached SLA — assign or resolve now.`;
    else if (overdue.t > 0) focus = `₱${Number(overdue.t).toLocaleString()} overdue across ${overdue.c} invoice${overdue.c>1?'s':''} — chase payments.`;
    else if (dueSoon.c > 0) focus = `${dueSoon.c} client${dueSoon.c>1?'s':''} due within 3 days — send reminders.`;
    else if (ticketsOpen > 0) focus = `${ticketsOpen} open ticket${ticketsOpen>1?'s':''} in the queue.`;

    res.json({
      date: new Date().toLocaleDateString('en-PH', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
      cash_today: cashToday, cash_month: cashMonth,
      overdue_amount: overdue.t || 0, overdue_count: overdue.c || 0,
      receivables_amount: unpaidAll.t || 0, receivables_count: unpaidAll.c || 0,
      active_clients: active, suspended_clients: suspended, new_clients_today: newToday, due_soon: dueSoon.c || 0,
      tickets_open: ticketsOpen, tickets_new_today: ticketsNew, tickets_breached: ticketsBreached,
      techs_on_duty: onDuty, techs_total: techsTotal,
      focus,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/analytics/kpis — recurring-revenue health: MRR, ARPU, active/suspended, this
// month's collection rate, and the receivables total.
router.get('/kpis', (req, res) => {
  try {
    // Same definition as /dashboard and the invoice job — see BILLABLE_SUM at the top of this file.
    const mrrRow  = billableMrr();
    const active  = db.prepare("SELECT COUNT(*) c FROM clients WHERE status='active'").get().c || 0;
    const paying  = mrrRow.n || 0;
    const mrr     = mrrRow.t || 0;
    const suspended = db.prepare("SELECT COUNT(*) c FROM clients WHERE status='suspended'").get().c || 0;
    // This month's billing vs collections (by invoice issue month).
    const billed  = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM invoices WHERE strftime('%Y-%m', COALESCE(issue_date,created_at))=strftime('%Y-%m','now','localtime')").get().t || 0;
    const collected = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM invoices WHERE status='paid' AND strftime('%Y-%m', COALESCE(paid_date,issue_date,created_at))=strftime('%Y-%m','now','localtime')").get().t || 0;
    const recv    = db.prepare("SELECT COALESCE(SUM(amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)),0) t, COUNT(*) c FROM invoices WHERE status IN ('unpaid','partial') AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005").get();
    res.json({
      mrr, arr: +(mrr * 12).toFixed(2), active_clients: active, paying_clients: paying,
      suspended_clients: suspended,
      /* Contracted value per PAYING subscriber. Distinct from /dashboard's `arpu`, which is cash
       * collected this month per paying subscriber — named apart so the two are not read as the
       * same measure disagreeing. Previously this divided MRR by ALL active clients, so 48 free
       * lines dragged it to a figure that described nobody. */
      arpu_contracted: paying ? +(mrr / paying).toFixed(2) : 0,
      billed_this_month: billed, collected_this_month: collected,
      collection_rate_pct: billed ? Math.round(collected / billed * 100) : null,
      receivables_amount: recv.t || 0, receivables_count: recv.c || 0,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/analytics/cash-flow — expected inflow over the next 30/60/90 days from each active
// client's next due date, less known recurring expenses in each window. A quick runway view.
router.get('/cash-flow', (req, res) => {
  try {
    /* Expected inflow must count only money that will actually be invoiced. This summed
     * monthly_amount across every active client, so 48 free lines were projected as incoming
     * cash — the one place an inflated figure does real harm, because it is used to judge
     * whether payroll can be met. Same expression as MRR and the invoice job. */
    const win = n => db.prepare(`SELECT ${BILLABLE_SUM} t, COUNT(*) c
        FROM clients c JOIN plans p ON p.id=c.plan_id
        WHERE c.status='active' AND COALESCE(c.is_free,0)=0 AND c.next_due_date IS NOT NULL
          AND c.next_due_date >= date('now','localtime')
          AND c.next_due_date < date('now','localtime','+'||?||' days')`).get(n);
    let recur = () => ({ t: 0 });
    try { recur = n => db.prepare(`SELECT COALESCE(SUM(amount),0) t FROM recurring_expenses WHERE COALESCE(active,1)=1`).get(); } catch (_) {}
    const overdueNow = db.prepare("SELECT COALESCE(SUM(amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)),0) t FROM invoices WHERE status IN ('unpaid','partial') AND due_date < date('now','localtime') AND amount-(SELECT COALESCE(SUM(pm.amount),0) FROM payments pm WHERE pm.invoice_id=invoices.id)>0.005").get().t || 0;
    const mk = days => {
      const inflow = win(days); const months = days / 30;
      let outflow = 0; try { outflow = (recur(days).t || 0) * months; } catch (_) {}
      return { days, expected_inflow: inflow.t || 0, clients_due: inflow.c || 0, est_recurring_expense: +outflow.toFixed(2), net: +((inflow.t || 0) - outflow).toFixed(2) };
    };
    res.json({ overdue_now: overdueNow, windows: [mk(30), mk(60), mk(90)] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
