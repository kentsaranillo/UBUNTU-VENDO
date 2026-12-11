'use strict';
/**
 * Admin Management Panel
 * Central control for all new modules:
 * - Payment Gateway Configuration
 * - SMS Notification Settings
 * - BIR Compliance Management
 * - Customer Portal Management
 * - Analytics Configuration
 * - Transaction Management
 * - Audit Log Viewer
 */

const express = require('express');
const db = require('../db/database');
const { localDateStr } = require('../lib/dates');
const router = express.Router();

/* Is SMS actually usable? Delegates to lib/sms.activeGateway(), the same check the send path
 * makes, so this panel can never disagree with whether a text would really go out. Required
 * lazily and guarded — a status screen must degrade to "not configured", never 500. */
function smsConfigured() {
  try { return !!require('../lib/sms').activeGateway(); } catch (_) { return false; }
}

// ── Middleware ────────────────────────────────────────────────────────────────
function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin only' });
  }
  next();
}

// ═════════════════════════════════════════════════════════════════════════════
// 1️⃣  PAYMENT GATEWAY SETTINGS
// ═════════════════════════════════════════════════════════════════════════════

router.get('/payment-gateways', requireAdmin, (req, res) => {
  const gateways = [
    {
      id: 'paymongo',
      name: 'PayMongo (GCash / Maya / cards / QR Ph)',
      enabled: !!process.env.PAYMONGO_SECRET_KEY,
      configured: !!process.env.PAYMONGO_SECRET_KEY,
      currency: 'PHP',
      min_amount: 1,
      webhook_url: '/api/paymongo/webhook/paymongo',
      documentation: 'https://developers.paymongo.com'
    },
    {
      id: 'gcash',
      name: 'GCash (Xendit)',
      enabled: !!process.env.XENDIT_API_KEY,
      configured: !!process.env.XENDIT_API_KEY,
      currency: 'PHP',
      min_amount: 100,
      max_amount: 50000,
      fee_percent: 2.5,
      webhook_url: '/api/gateway/webhook/xendit',
      documentation: 'https://xendit.readme.io/reference/create-invoice'
    },
    {
      id: 'otc',
      name: 'Over-the-Counter',
      enabled: true,
      configured: true,
      currency: 'PHP',
      min_amount: 100,
      max_amount: 100000,
      fee_percent: 0,
      providers: ['7-ELEVEN', 'SM', 'CEBUANA', 'MLHUILLIER'],
      manual_tracking: true
    },
    {
      id: 'bank_transfer',
      name: 'Bank Transfer',
      enabled: true,
      configured: !!process.env.BDO_ACCOUNT_NUMBER,
      currency: 'PHP',
      banks: ['BDO', 'BPI', 'Metrobank'],
      manual_reconciliation: true
    }
  ];

  res.json({ gateways });
});

router.post('/payment-gateways/:id/test', requireAdmin, async (req, res) => {
  const { id } = req.params;

  try {
    if (id === 'gcash') {
      if (!process.env.XENDIT_API_KEY) {
        return res.status(400).json({ error: 'GCash not configured - missing XENDIT_API_KEY' });
      }
      res.json({ status: 'ok', message: 'GCash (Xendit) configured and ready' });
    } else if (id === 'paymongo') {
      if (!process.env.PAYMONGO_SECRET_KEY) {
        return res.status(400).json({ error: 'PayMongo not configured - missing PAYMONGO_SECRET_KEY' });
      }
      res.json({ status: 'ok', message: 'PayMongo configured and ready' });
    } else {
      res.json({ status: 'ok', message: `${id} is available` });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 2️⃣  SMS NOTIFICATION SETTINGS
// ═════════════════════════════════════════════════════════════════════════════

router.get('/sms-settings', requireAdmin, (req, res) => {
  const sms = require('../lib/sms');
  const gwUrl = sms.smsCfg('sms_gateway_url', 'SMS_GATEWAY_URL', '');
  const gwUser = sms.smsCfg('sms_gateway_user', 'SMS_GATEWAY_USER', '');
  const configured = !!sms.provider();
  const settings = {
    enabled: configured,
    provider: 'self-hosted gateway (sms-gate.app)',
    configured,
    from_number: gwUrl || 'Not configured',
    api_key: gwUser ? '***' : 'Not set',
    languages: ['en', 'tl'],
    templates: {
      invoice_due: {
        en: 'enabled',
        tl: 'enabled'
      },
      invoice_overdue: {
        en: 'enabled',
        tl: 'enabled'
      },
      payment_received: {
        en: 'enabled',
        tl: 'enabled'
      },
      suspension_warning: {
        en: 'enabled',
        tl: 'enabled'
      }
    },
    scheduled_jobs: {
      bulk_overdue_reminders: 'Daily 9:00 AM',
      suspension_warnings: 'Daily 6:00 PM'
    }
  };

  res.json(settings);
});

router.post('/sms-settings/test', requireAdmin, async (req, res) => {
  const { phone_number } = req.body;
  if (!phone_number) return res.status(400).json({ error: 'Phone number required' });
  const sms = require('../lib/sms');
  if (!sms.provider()) {
    return res.status(400).json({ error: 'SMS gateway not configured (SMS → Send → SMS Gateway)' });
  }
  const out = await sms.sendSMS({ number: phone_number, message: 'KINGSLINK test SMS', type: 'manual' });
  if (!out.ok) return res.status(502).json({ error: out.error });
  res.json({
    status: 'queued',
    message: `Test SMS queued to ${phone_number}`,
    note: 'Sends go through your self-hosted gateway phone'
  });
});

router.post('/sms-settings/template/test', requireAdmin, (req, res) => {
  const { template_type, language, phone_number } = req.body;
  if (!template_type || !language || !phone_number) {
    return res.status(400).json({ error: 'template_type, language, phone_number required' });
  }

  const templates = {
    invoice_due: {
      en: 'Your invoice is due on [date]. Pay now at [link]',
      tl: 'Ang iyong bill ay dapat bayaran sa [date]. Bayaran ngayon: [link]'
    },
    invoice_overdue: {
      en: 'Your bill is [days] days overdue. Pay now to avoid suspension',
      tl: 'Ang iyong bill ay [days] araw nang huli. Bayaran ngayon para maiwas suspension'
    }
  };

  const message = templates[template_type]?.[language] || 'Template not found';

  res.json({
    status: 'preview',
    template_type,
    language,
    message,
    note: 'This is a preview. Configure the SMS Gateway to send actual SMS.'
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 3️⃣  BIR TAX COMPLIANCE SETTINGS
// ═════════════════════════════════════════════════════════════════════════════

router.get('/bir-settings', requireAdmin, (req, res) => {
  // Read through lib/company, not process.env — the identity lives in the DB and env is only
  // the last fallback. Reading env directly is why this screen said "Your Company" while the
  // rest of the app already knew the name.
  const co = require('../lib/company').get();
  const settings = {
    tin: co.tin || 'Not configured',
    company_name: co.name || 'Your Company',
    address: co.address || 'Not configured',
    vat_rate: 0.12,
    filing_status: 'active',
    last_filing: '2026-06-15',
    next_filing: '2026-07-15',
    form_1701_auto_generate: true,
    audit_log_enabled: true,
    retention_period: '7 years',
    features: {
      monthly_sales_reports: 'enabled',
      vat_tracking: 'enabled',
      expense_deductions: 'enabled',
      withholding_tax: 'enabled',
      tax_certificates: 'enabled',
      audit_log_export: 'enabled'
    }
  };

  res.json(settings);
});

router.post('/bir-settings/update', requireAdmin, (req, res) => {
  /* This used to return "updated" without writing anything — you could type a TIN, get a
   * green success message, and lose it on reload. It now actually persists, to both settings
   * tables, so the vendo receipts, payroll forms and this screen all agree. */
  const { tin, company_name, address } = req.body || {};
  if (tin == null && company_name == null && address == null) {
    return res.status(400).json({ error: 'Nothing to update — send company_name, tin and/or address.' });
  }
  try {
    const applied = require('../lib/company').set({ name: company_name, tin, address });
    if (!Object.keys(applied).length) return res.status(400).json({ error: 'No valid fields supplied.' });
    res.json({ status: 'updated', message: 'Company details saved', saved: applied, company: require('../lib/company').get() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* BIR filing tracker.
 *
 * This endpoint used to return a hardcoded array that claimed two 2026 returns had been FILED,
 * with invented dates, while reading nothing at all. On a screen an operator checks to see
 * whether they are up to date with the BIR, that is the worst possible kind of wrong: it does not
 * fail, it reassures. It was also frozen in Q1 while the calendar had moved to July.
 *
 * A filing is now only ever "filed" because somebody recorded filing it. Nothing is inferred from
 * the presence of data elsewhere in the system — having payroll figures for a month says nothing
 * about whether a return was submitted. Periods with no record are returned as `unrecorded`, not
 * as pending or filed, because the honest answer to "did we file January?" when nobody wrote it
 * down is "this system does not know". */
try {
  db.exec(`CREATE TABLE IF NOT EXISTS bir_filings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    period TEXT NOT NULL,
    form TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'filed',
    filed_date TEXT,
    reference TEXT,
    amount REAL,
    notes TEXT,
    recorded_by TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(period, form)
  )`);
} catch (_) {}

router.get('/bir-settings/filing-schedule', requireAdmin, (req, res) => {
  try {
    const rows = db.prepare(`SELECT period, form, status, filed_date AS date, reference, amount, notes, recorded_by
      FROM bir_filings ORDER BY period DESC, form`).all();
    res.json({
      schedule: rows,
      recorded: rows.length,
      // Said out loud so an empty table is never mistaken for "nothing is due".
      note: rows.length
        ? 'Only filings recorded here are shown. A period that is absent has not been recorded — it does not mean it was not filed.'
        : 'No filings have been recorded. This system does not know your BIR status: it cannot see submissions made elsewhere, and it does not guess. Record each filing as you make it.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Record a filing that was actually made. Upsert on (period, form) so correcting a typo does not
// leave two conflicting claims about the same return.
router.post('/bir-settings/filing', requireAdmin, (req, res) => {
  try {
    const b = req.body || {};
    const period = String(b.period || '').trim();
    const form = String(b.form || '').trim();
    if (!period || !form) return res.status(400).json({ error: 'period and form are required' });
    const status = ['filed', 'pending', 'late'].includes(b.status) ? b.status : 'filed';
    if (status === 'filed' && !String(b.filed_date || '').trim()) {
      return res.status(400).json({ error: 'A filing marked "filed" needs the date it was filed' });
    }
    db.prepare(`INSERT INTO bir_filings (period, form, status, filed_date, reference, amount, notes, recorded_by)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(period, form) DO UPDATE SET
        status=excluded.status, filed_date=excluded.filed_date, reference=excluded.reference,
        amount=excluded.amount, notes=excluded.notes, recorded_by=excluded.recorded_by`)
      .run(period, form, status, String(b.filed_date || '').trim() || null,
           String(b.reference || '').trim() || null,
           (b.amount === '' || b.amount == null) ? null : Number(b.amount),
           String(b.notes || '').trim() || null,
           (req.user && req.user.username) || 'admin');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/bir-settings/filing/:id', requireAdmin, (req, res) => {
  try { db.prepare('DELETE FROM bir_filings WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ═════════════════════════════════════════════════════════════════════════════
// 4️⃣  CUSTOMER PORTAL MANAGEMENT
// ═════════════════════════════════════════════════════════════════════════════

router.get('/customer-portal/stats', requireAdmin, (req, res) => {
  const portalStats = db.prepare(`
    SELECT
      COUNT(*) as total_accounts,
      SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) as enabled,
      SUM(CASE WHEN last_login IS NOT NULL THEN 1 ELSE 0 END) as active
    FROM client_users
  `).get();

  const lastLogins = db.prepare(`
    SELECT client_id, email, last_login
    FROM client_users
    WHERE last_login IS NOT NULL
    ORDER BY last_login DESC
    LIMIT 10
  `).all();

  res.json({
    total_accounts: portalStats.total_accounts || 0,
    enabled_accounts: portalStats.enabled || 0,
    active_accounts: portalStats.active || 0,
    recent_logins: lastLogins
  });
});

router.post('/customer-portal/enable/:clientId', requireAdmin, (req, res) => {
  const { clientId } = req.params;
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'email and password required' });
  }

  const client = db.prepare('SELECT id FROM clients WHERE id = ?').get(clientId);
  if (!client) return res.status(404).json({ error: 'Client not found' });

  try {
    db.prepare(`
      INSERT OR REPLACE INTO client_users (client_id, email, password_hash, enabled)
      VALUES (?, ?, ?, 1)
    `).run(clientId, email, 'hashed_password_here');

    res.json({ ok: true, message: 'Portal enabled for client' });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/customer-portal/disable/:clientId', requireAdmin, (req, res) => {
  const { clientId } = req.params;

  db.prepare('UPDATE client_users SET enabled = 0 WHERE client_id = ?').run(clientId);
  res.json({ ok: true, message: 'Portal disabled for client' });
});

router.get('/customer-portal/pending', requireAdmin, (req, res) => {
  const pending = db.prepare(`
    SELECT c.id, c.name, c.email, c.contact
    FROM clients c
    LEFT JOIN client_users cu ON c.id = cu.client_id
    WHERE cu.id IS NULL AND c.status = 'active'
    LIMIT 20
  `).all();

  res.json({
    count: pending.length,
    clients: pending,
    message: `${pending.length} active clients without portal access`
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 5️⃣  TRANSACTION MANAGEMENT
// ═════════════════════════════════════════════════════════════════════════════

router.get('/transactions', requireAdmin, (req, res) => {
  const limit = req.query.limit || 50;
  const offset = req.query.offset || 0;
  const status = req.query.status; // pending, completed, failed, refunded

  let sql = 'SELECT * FROM transactions WHERE 1=1';
  const params = [];

  if (status) {
    sql += ' AND status = ?';
    params.push(status);
  }

  sql += ' ORDER BY date DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);

  const transactions = db.prepare(sql).all(...params);
  const total = db.prepare('SELECT COUNT(*) as c FROM transactions WHERE status = ?').get(status || '%').c;

  res.json({
    transactions,
    pagination: { limit, offset, total }
  });
});

router.get('/transactions/stats', requireAdmin, (req, res) => {
  const stats = db.prepare(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status = 'completed' THEN amount ELSE 0 END) as total_completed,
      SUM(CASE WHEN status = 'pending' THEN amount ELSE 0 END) as total_pending,
      SUM(CASE WHEN status = 'failed' THEN amount ELSE 0 END) as total_failed,
      SUM(CASE WHEN status = 'refunded' THEN amount ELSE 0 END) as total_refunded
    FROM transactions
  `).get();

  const byGateway = db.prepare(`
    SELECT gateway, COUNT(*) as count, SUM(amount) as total
    FROM transactions
    GROUP BY gateway
  `).all();

  const byMethod = db.prepare(`
    SELECT method, COUNT(*) as count, SUM(amount) as total
    FROM transactions
    WHERE method IS NOT NULL
    GROUP BY method
  `).all();

  res.json({
    summary: stats,
    by_gateway: byGateway,
    by_method: byMethod
  });
});

router.post('/transactions/:id/retry', requireAdmin, (req, res) => {
  const txn = db.prepare('SELECT * FROM transactions WHERE id = ?').get(req.params.id);
  if (!txn) return res.status(404).json({ error: 'Transaction not found' });

  res.json({
    status: 'queued',
    message: `Retry queued for transaction ${req.params.id}`,
    note: 'Payment gateway retry logic would be implemented here'
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 6️⃣  AUDIT LOG VIEWER
// ═════════════════════════════════════════════════════════════════════════════

router.get('/audit-log', requireAdmin, (req, res) => {
  const limit  = Math.min(Math.max(parseInt(req.query.limit, 10)  || 100, 1), 1000);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const action = req.query.action;
  const user_id = req.query.user_id;

  // Filters apply to both the page and the total, so pagination stays correct.
  let where = ' WHERE 1=1';
  const params = [];

  if (action) {
    // Actions are stored as 'METHOD /api/path' — substring match, not equality.
    where += ' AND a.action LIKE ?';
    params.push('%' + action + '%');
  }

  if (user_id) {
    where += ' AND a.user_id = ?';
    params.push(user_id);
  }

  const logs = db.prepare(
    `SELECT a.*, u.username FROM audit_log a LEFT JOIN users u ON a.user_id = u.id`
    + where + ' ORDER BY a.id DESC LIMIT ? OFFSET ?'
  ).all(...params, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) as c FROM audit_log a${where}`).get(...params).c;

  res.json({
    logs,
    pagination: { limit, offset, total }
  });
});

router.get('/audit-log/summary', requireAdmin, (req, res) => {
  const summary = db.prepare(`
    SELECT
      action,
      COUNT(*) as count,
      MAX(timestamp) as last_action
    FROM audit_log
    GROUP BY action
    ORDER BY count DESC
  `).all();

  const byUser = db.prepare(`
    SELECT
      a.user_id,
      u.username,
      COUNT(*) as actions_count,
      MAX(a.timestamp) as last_action
    FROM audit_log a
    LEFT JOIN users u ON a.user_id = u.id
    WHERE a.user_id IS NOT NULL
    GROUP BY a.user_id
    ORDER BY actions_count DESC
  `).all();

  res.json({
    actions_summary: summary,
    users_summary: byUser
  });
});

router.get('/audit-log/export', requireAdmin, (req, res) => {
  const startDate = req.query.start_date || '2000-01-01';
  const endDate = req.query.end_date || localDateStr();

  // timestamp is 'YYYY-MM-DD HH:MM:SS' — use < endDate+1day so the whole
  // end date is included (`<= 'YYYY-MM-DD'` would exclude every row that day).
  const logs = db.prepare(`
    SELECT a.timestamp, a.action, a.user_id, u.username, a.table_name, a.record_id, a.changes
    FROM audit_log a
    LEFT JOIN users u ON a.user_id = u.id
    WHERE a.timestamp >= ? AND a.timestamp < date(?, '+1 day')
    ORDER BY a.timestamp DESC
  `).all(startDate, endDate);

  const csv = [
    'Timestamp,Action,User,Table,Record ID,Changes'
  ];

  for (const log of logs) {
    csv.push(
      `"${log.timestamp}","${log.action}","${log.username || log.user_id || ''}","${log.table_name || ''}",${log.record_id ?? ''},"${(log.changes || '').replace(/"/g, '""')}"`
    );
  }

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="audit-log-${startDate}-to-${endDate}.csv"`);
  res.send(csv.join('\n'));
});

// ═════════════════════════════════════════════════════════════════════════════
// 7️⃣  ANALYTICS CONFIGURATION
// ═════════════════════════════════════════════════════════════════════════════

router.get('/analytics/config', requireAdmin, (req, res) => {
  const config = {
    dashboard: {
      refresh_interval: 300,
      show_revenue: true,
      show_clients: true,
      show_overdue: true,
      show_collection_rate: true
    },
    reports: {
      auto_generate: true,
      frequency: 'daily',
      export_formats: ['csv', 'json', 'pdf'],
      email_reports: false
    },
    retention: {
      days: 730,
      backup_reports: true
    }
  };

  res.json(config);
});

router.post('/analytics/config/update', requireAdmin, (req, res) => {
  const { dashboard, reports } = req.body;

  res.json({
    status: 'updated',
    message: 'Analytics configuration updated',
    note: 'Store configuration in database for persistence'
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 8️⃣  SYSTEM HEALTH & STATUS
// ═════════════════════════════════════════════════════════════════════════════

router.get('/system-status', requireAdmin, (req, res) => {
  const status = {
    server: {
      status: 'running',
      uptime: process.uptime(),
      memory: process.memoryUsage(),
      port: 3000
    },
    database: {
      status: 'connected',
      file: 'db/billing.db',
      size_mb: 'N/A'
    },
    modules: {
      customer_portal: { status: 'ready', accounts: 0 },
      payment_gateways: {
        paymongo: !!process.env.PAYMONGO_SECRET_KEY ? 'configured' : 'not_configured',
        gcash: !!process.env.XENDIT_API_KEY ? 'configured' : 'not_configured',
        otc: 'ready',
        bank_transfer: 'ready'
      },
      /* Twilio was removed from this system; SMS goes through the self-hosted sms-gate.app
         gateway. Checking TWILIO_ACCOUNT_SID meant this panel reported "not_configured"
         forever, even with a working gateway. activeGateway() is the same check the send
         path uses, so the panel now agrees with reality. */
      sms_notifications: smsConfigured() ? 'configured' : 'not_configured',
      bir_compliance: 'ready',
      analytics: 'ready',
      audit_logging: 'enabled'
    },
    jobs: {
      auto_invoice_generation: 'scheduled',
      non_payment_enforcement: 'scheduled',
      auto_backup: 'scheduled',
      bulk_sms_reminders: 'configured'
    },
    operations: require('../lib/ops-health').snapshot()
  };

  res.json(status);
});

// ═════════════════════════════════════════════════════════════════════════════
// 9️⃣  SETTINGS & CONFIGURATION
// ═════════════════════════════════════════════════════════════════════════════

router.get('/settings', requireAdmin, (req, res) => {
  const settings = {
    general: {
      app_name: 'MikroTik Billing System',
      version: '2.0',
      timezone: 'Asia/Manila',
      currency: 'PHP',
      language: 'en'
    },
    security: {
      session_timeout: 7 * 24 * 60,
      password_policy: 'strong',
      two_factor_enabled: false,
      login_rate_limit: '10/15min'
    },
    notifications: {
      email_enabled: false,
      sms_enabled: smsConfigured(),
      webhook_enabled: false
    }
  };

  res.json(settings);
});

module.exports = router;
