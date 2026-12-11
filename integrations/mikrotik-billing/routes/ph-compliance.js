'use strict';
/**
 * Philippine BIR (Bureau of Internal Revenue) Tax Compliance
 * - Monthly/Annual tax reports
 * - Sales summary for BIR forms
 * - Expense tracking for deductions
 * - Audit-ready transaction logs
 */

const express = require('express');
const db = require('../db/database');
const { localDateStr } = require('../lib/dates');
const router = express.Router();

// ── Access Control ────────────────────────────────────────────────────────────
function requireAccounting(req, res, next) {
  if (req.user.role !== 'admin' && req.user.role !== 'accounting') {
    return res.status(403).json({ error: 'Accounting role required' });
  }
  next();
}

// ── Monthly Sales Report (for BIR Form 1701) ──────────────────────────────────
router.get('/tax-report/monthly', requireAccounting, (req, res) => {
  // Accept either a combined month=YYYY-MM or separate year + month params.
  let monthStr;
  if (req.query.month && /^\d{4}-\d{1,2}$/.test(String(req.query.month))) {
    const [y, m] = String(req.query.month).split('-');
    monthStr = `${y}-${String(m).padStart(2, '0')}`;
  } else {
    const year = req.query.year || new Date().getFullYear();
    const month = req.query.month || (new Date().getMonth() + 1);
    monthStr = `${year}-${String(month).padStart(2, '0')}`;
  }

  const data = db.prepare(`
    SELECT
      strftime('%Y-%m', date) as month,
      COUNT(DISTINCT client_id) as clients,
      COUNT(*) as transactions,
      SUM(amount) as gross_revenue,
      SUM(amount) as paid_revenue,
      0 as outstanding
    FROM payments
    WHERE strftime('%Y-%m', date) = ?
    GROUP BY month
  `).get(monthStr);

  if (!data) {
    return res.json({
      month: monthStr,
      clients: 0,
      transactions: 0,
      gross_revenue: 0,
      paid_revenue: 0,
      outstanding: 0
    });
  }

  // Calculate VAT (12% standard rate in Philippines)
  const vat_rate = 0.12;
  data.vat = data.gross_revenue * vat_rate;
  data.net_revenue = data.gross_revenue - data.vat;

  res.json(data);
});

// ── Annual Tax Report (Summary) ────────────────────────────────────────────────
router.get('/tax-report/annual', requireAccounting, (req, res) => {
  const year = req.query.year || new Date().getFullYear();

  const monthlyData = [];
  for (let m = 1; m <= 12; m++) {
    const monthStr = `${year}-${String(m).padStart(2, '0')}`;
    const data = db.prepare(`
      SELECT
        SUM(amount) as gross_revenue
      FROM payments
      WHERE strftime('%Y-%m', date) = ?
    `).get(monthStr);

    monthlyData.push({
      month: monthStr,
      revenue: data.gross_revenue || 0
    });
  }

  const totalRevenue = monthlyData.reduce((sum, m) => sum + m.revenue, 0);
  const vat = totalRevenue * 0.12;

  // Get expenses
  const expenses = db.prepare(`
    SELECT SUM(amount) as total FROM expenses
    WHERE strftime('%Y', date) = ?
  `).get(String(year));

  const taxableIncome = totalRevenue - (expenses.total || 0);

  res.json({
    year,
    monthly: monthlyData,
    summary: {
      gross_revenue: totalRevenue,
      vat: vat,
      net_revenue: totalRevenue - vat,
      total_expenses: expenses.total || 0,
      taxable_income: taxableIncome,
      estimated_corporate_tax: taxableIncome * 0.30 // 30% corporate tax
    }
  });
});

// ── BIR Form 1701 Export (CSV format for submission) ────────────────────────────
router.get('/tax-report/bir-1701-export', requireAccounting, (req, res) => {
  const year = req.query.year || new Date().getFullYear();

  const rows = ['BIR Form 1701 - Annual Corporate Income Tax Return'];
  rows.push(`Tax Year: ${year}`);
  rows.push(`Generated: ${new Date().toLocaleDateString('en-PH')}`);
  rows.push('');

  rows.push('Month,Gross Revenue (PHP),VAT (12%),Net Revenue,Clients,Transactions');

  let totalGross = 0, totalVat = 0;

  for (let m = 1; m <= 12; m++) {
    const monthStr = `${year}-${String(m).padStart(2, '0')}`;
    const data = db.prepare(`
      SELECT
        COUNT(DISTINCT client_id) as clients,
        COUNT(*) as transactions,
        SUM(amount) as revenue
      FROM payments
      WHERE strftime('%Y-%m', date) = ?
    `).get(monthStr);

    const revenue = data.revenue || 0;
    const vat = revenue * 0.12;
    const net = revenue - vat;

    rows.push(`${monthStr},${revenue.toFixed(2)},${vat.toFixed(2)},${net.toFixed(2)},${data.clients},${data.transactions}`);

    totalGross += revenue;
    totalVat += vat;
  }

  rows.push('');
  rows.push(`TOTAL,${totalGross.toFixed(2)},${totalVat.toFixed(2)},${(totalGross - totalVat).toFixed(2)}`);

  // Expenses
  const expenses = db.prepare(`
    SELECT SUM(amount) as total FROM expenses
    WHERE strftime('%Y', date) = ?
  `).get(String(year));

  rows.push('');
  rows.push('EXPENSES');
  rows.push('Category,Amount (PHP)');

  const expensesByCategory = db.prepare(`
    SELECT category, SUM(amount) as total FROM expenses
    WHERE strftime('%Y', date) = ?
    GROUP BY category
  `).all(String(year));

  for (const exp of expensesByCategory) {
    rows.push(`${exp.category},${exp.total.toFixed(2)}`);
  }

  rows.push(`TOTAL EXPENSES,${(expenses.total || 0).toFixed(2)}`);

  rows.push('');
  rows.push('NET TAXABLE INCOME');
  rows.push(`Amount (PHP),${(totalGross - (expenses.total || 0)).toFixed(2)}`);

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="BIR-1701-${year}.csv"`);
  res.send(rows.join('\n'));
});

// ── Withholding Tax Report (BIR expanded withholding on contractor/professional payments) ──
router.get('/tax-report/withholding-tax', requireAccounting, (req, res) => {
 try {
  const year = req.query.year || new Date().getFullYear();
  // The expenses table has no dedicated contractor field; identify EWT-relevant
  // payments by category keyword and use the description (payee) as the name.
  const rate = Math.min(Math.max(Number(req.query.rate) || 0.10, 0), 1);
  const contractors = db.prepare(`
    SELECT
      COALESCE(NULLIF(TRIM(description),''), category) AS name,
      SUM(amount) as total_paid,
      COUNT(*) as transaction_count
    FROM expenses
    WHERE strftime('%Y', date) = ?
      AND (
        LOWER(COALESCE(category,'')) LIKE '%contractor%' OR
        LOWER(COALESCE(category,'')) LIKE '%subcon%'     OR
        LOWER(COALESCE(category,'')) LIKE '%professional%' OR
        LOWER(COALESCE(category,'')) LIKE '%labor%'      OR
        LOWER(COALESCE(category,'')) LIKE '%service%'
      )
    GROUP BY name
    ORDER BY total_paid DESC
  `).all(String(year));

  const withholdings = contractors.map(c => ({
    contractor: c.name || '(unnamed)',
    transaction_count: c.transaction_count,
    gross_amount: c.total_paid || 0,
    withholding_rate: rate,
    withholding_tax: (c.total_paid || 0) * rate,
    net_payment: (c.total_paid || 0) * (1 - rate)
  }));

  res.json({
    year,
    note: 'Expanded withholding tax on payments whose expense category mentions contractor/subcon/professional/labor/service. Adjust ?rate= (default 0.10).',
    withholdings,
    total_gross: withholdings.reduce((s, w) => s + w.gross_amount, 0),
    total_withheld: withholdings.reduce((s, w) => s + w.withholding_tax, 0),
    total_net: withholdings.reduce((s, w) => s + w.net_payment, 0)
  });
 } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Audit Log Export (for regulatory compliance) ─────────────────────────────
router.get('/audit-log/export', requireAccounting, (req, res) => {
  const startDate = req.query.start_date || '2000-01-01';
  const endDate = req.query.end_date || localDateStr();

  // audit_log has user_id (not user_email) — join users for the username.
  // timestamp is 'YYYY-MM-DD HH:MM:SS' — use < endDate+1day so the whole
  // end date is included (`<= 'YYYY-MM-DD'` would exclude every row that day).
  const logs = db.prepare(`
    SELECT
      a.timestamp,
      a.action,
      a.table_name,
      a.record_id,
      a.changes,
      u.username
    FROM audit_log a
    LEFT JOIN users u ON a.user_id = u.id
    WHERE a.timestamp >= ? AND a.timestamp < date(?, '+1 day')
    ORDER BY a.timestamp DESC
  `).all(startDate, endDate);

  const rows = ['Timestamp,Action,Table,Record ID,User,Changes'];
  for (const log of logs) {
    rows.push(`"${log.timestamp}","${log.action}","${log.table_name || ''}",${log.record_id ?? ''},"${log.username || ''}","${(log.changes || '').replace(/"/g, '""')}"`);
  }

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="audit-log-${startDate}-to-${endDate}.csv"`);
  res.send(rows.join('\n'));
});

// ── Client Tax Certificates (for B2B clients) ─────────────────────────────────
router.get('/tax-certificate/:clientId', requireAccounting, (req, res) => {
  const year = req.query.year || new Date().getFullYear();

  const client = db.prepare('SELECT name, address, contact FROM clients WHERE id = ?').get(req.params.clientId);
  if (!client) return res.status(404).json({ error: 'Client not found' });

  const payments = db.prepare(`
    SELECT
      SUM(p.amount) as total_paid,
      COUNT(*) as invoice_count
    FROM payments p
    WHERE p.client_id = ? AND strftime('%Y', p.date) = ?
  `).get(req.params.clientId, String(year));

  res.json({
    certificate_type: 'BILLING_STATEMENT',
    client: {
      name: client.name,
      address: client.address,
      contact: client.contact
    },
    period: `${year}`,
    summary: {
      total_invoices: payments.invoice_count || 0,
      total_paid: payments.total_paid || 0,
      certificate_date: new Date().toLocaleDateString('en-PH')
    }
  });
});

module.exports = router;
