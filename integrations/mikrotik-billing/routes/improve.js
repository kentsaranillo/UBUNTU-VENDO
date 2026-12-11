'use strict';
// Approval-gated Health & Improvement Engine API. Administrators only.
const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const db = require('../db/database');
const access = require('../lib/access');
const { localDateTimeStr } = require('../lib/dates');
const engine = require('../lib/improve-engine');

try {
  db.exec(`CREATE TABLE IF NOT EXISTS improve_previews (
    id TEXT PRIMARY KEY,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    findings_json TEXT NOT NULL,
    metrics_json TEXT,
    used_at TEXT
  );
  CREATE INDEX IF NOT EXISTS ix_improve_previews_expiry ON improve_previews(expires_at,used_at);`);
  db.exec(`CREATE TABLE IF NOT EXISTS improve_work_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    finding_key TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','blocked','done','dismissed')),
    priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high','critical')),
    owner TEXT,
    due_at TEXT,
    expected_outcome TEXT,
    notes TEXT,
    baseline_json TEXT,
    verification_json TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    archived_at TEXT
  );
  CREATE TABLE IF NOT EXISTS improve_work_item_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_item_id INTEGER NOT NULL REFERENCES improve_work_items(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT,
    message TEXT,
    payload_json TEXT,
    actor TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS ux_improve_active_finding ON improve_work_items(finding_key)
    WHERE archived_at IS NULL AND status NOT IN ('done','dismissed');
  CREATE INDEX IF NOT EXISTS ix_improve_work_status_due ON improve_work_items(status,due_at);
  CREATE INDEX IF NOT EXISTS ix_improve_work_events ON improve_work_item_events(work_item_id,id DESC);`);
} catch (_) {}

const adminOnly = (req, res, next) => {
  try { if (req.user && access.getGroup(req.user.role)?.is_admin) return next(); } catch (_) {}
  return res.status(403).json({ error: 'Administrators only.' });
};
const fail = (res, e) => res.status(Number(e && e.status) || 500).json({ error: String(e && e.message || e || 'Request failed') });
const json = (raw, fallback) => { try { return JSON.parse(raw); } catch (_) { return fallback; } };
const actor = req => String(req.user && req.user.username || 'Administrator').slice(0, 100);
const clean = (value, max = 1000) => value == null ? null : (String(value).trim().slice(0, max) || null);
const planView = row => row ? { ...row, overdue: !!(row.due_at && !['done', 'dismissed'].includes(row.status) && row.due_at < localDateTimeStr()),
  baseline: json(row.baseline_json || '{}', {}), verification: json(row.verification_json || 'null', null),
  baseline_json: undefined, verification_json: undefined } : null;
const validOwner = owner => {
  const value = clean(owner, 100);
  if (!value) return null;
  if (!db.prepare('SELECT 1 ok FROM users WHERE username=?').get(value)) { const e = new Error('Plan owner is not a current staff user.'); e.status = 400; throw e; }
  return value;
};
const validDue = value => {
  const due = clean(value, 19);
  if (!due) return null;
  const normalized = due.replace('T', ' ');
  if (!db.prepare('SELECT datetime(?) value').get(normalized).value) { const e = new Error('due_at must be a valid local date or date-time.'); e.status = 400; throw e; }
  return normalized;
};
const addPlanEvent = (planId, type, from, to, message, who, payload) => db.prepare(`INSERT INTO improve_work_item_events
  (work_item_id,event_type,from_status,to_status,message,payload_json,actor,created_at) VALUES (?,?,?,?,?,?,?,?)`)
  .run(planId, type, from || null, to || null, clean(message, 1000), payload ? JSON.stringify(payload) : null, who, localDateTimeStr());

function improvementTrend(limit = 30) {
  const n = Math.max(5, Math.min(90, Number(limit) || 30));
  const rows = db.prepare(`SELECT id,ran_at,findings_json,COALESCE(success,1) success,trigger
    FROM improve_runs ORDER BY id DESC LIMIT ?`).all(n).reverse();
  return rows.map(r => {
    const findings = json(r.findings_json || '[]', []), risk = engine.riskProfile(findings);
    return { id: r.id, ran_at: r.ran_at, trigger: r.trigger || 'legacy', success: !!r.success,
      risk_score: risk.score, finding_count: findings.length,
      high: findings.filter(f => f.severity === 'high').length, medium: findings.filter(f => f.severity === 'medium').length };
  });
}

// Pure scan: no remedy and no history write. Refreshing the screen cannot distort recurrence.
router.get('/report', adminOnly, async (req, res) => {
  try { res.json(await engine.run({ apply: false, persist: false, trigger: 'report', actor: actor(req) })); }
  catch (e) { fail(res, e); }
});

// Improvement-management dashboard: plans, due work, recent activity, and recorded risk trend.
router.get('/overview', adminOnly, (req, res) => {
  try {
    const summary = db.prepare(`SELECT COUNT(*) total,
      COALESCE(SUM(status NOT IN ('done','dismissed')),0) active,
      COALESCE(SUM(status='in_progress'),0) in_progress,
      COALESCE(SUM(status='blocked'),0) blocked,
      COALESCE(SUM(status='done'),0) done,
      COALESCE(SUM(status NOT IN ('done','dismissed') AND due_at IS NOT NULL AND datetime(due_at)<datetime('now','localtime')),0) overdue
      FROM improve_work_items WHERE archived_at IS NULL`).get();
    const plans = db.prepare(`SELECT * FROM improve_work_items WHERE archived_at IS NULL
      AND status NOT IN ('done','dismissed') ORDER BY
      CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
      CASE WHEN due_at IS NULL THEN 1 ELSE 0 END,due_at,id DESC LIMIT 12`).all().map(planView);
    const activity = db.prepare(`SELECT e.*,w.title,w.finding_key FROM improve_work_item_events e
      JOIN improve_work_items w ON w.id=e.work_item_id ORDER BY e.id DESC LIMIT 20`).all()
      .map(e => ({ ...e, payload: json(e.payload_json || 'null', null), payload_json: undefined }));
    const owners = db.prepare('SELECT username,role FROM users ORDER BY username COLLATE NOCASE').all();
    res.json({ summary, plans, activity, owners, trend: improvementTrend(req.query.limit) });
  } catch (e) { fail(res, e); }
});

router.get('/plans', adminOnly, (req, res) => {
  try {
    const status = clean(req.query.status, 20);
    const allowed = ['open', 'in_progress', 'blocked', 'done', 'dismissed'];
    if (status && !allowed.includes(status)) return res.status(400).json({ error: 'Unknown plan status' });
    const rows = status
      ? db.prepare('SELECT * FROM improve_work_items WHERE archived_at IS NULL AND status=? ORDER BY id DESC').all(status)
      : db.prepare('SELECT * FROM improve_work_items WHERE archived_at IS NULL ORDER BY CASE WHEN status IN (\'done\',\'dismissed\') THEN 1 ELSE 0 END, id DESC').all();
    res.json(rows.map(planView));
  } catch (e) { fail(res, e); }
});

router.post('/plans', adminOnly, async (req, res) => {
  try {
    const b = req.body || {}, key = String(b.finding_key || '');
    if (!engine.KNOWN_FINDING_KEYS.has(key)) return res.status(404).json({ error: 'Unknown improvement finding' });
    if (db.prepare("SELECT id FROM improve_work_items WHERE finding_key=? AND archived_at IS NULL AND status NOT IN ('done','dismissed')").get(key))
      return res.status(409).json({ error: 'An active improvement plan already tracks this finding.' });
    const report = await engine.run({ apply: false, persist: false, trigger: 'plan-create', actor: actor(req) });
    if (report.confidence !== 'healthy') return res.status(409).json({ error: 'The scan is degraded; create the plan after all detectors are healthy.' });
    const finding = report.findings.find(f => f.key === key);
    if (!finding) return res.status(409).json({ error: 'This finding is no longer active. Refresh the module.' });
    const priorities = ['low', 'medium', 'high', 'critical'];
    const priority = priorities.includes(b.priority) ? b.priority : (finding.severity === 'high' ? 'high' : finding.severity === 'low' ? 'low' : 'medium');
    const owner = validOwner(b.owner == null ? actor(req) : b.owner), due = validDue(b.due_at);
    const title = clean(b.title, 200) || finding.title;
    const outcome = clean(b.expected_outcome, 500) || finding.playbook?.success_metric || 'Finding no longer detected';
    const notes = clean(b.notes, 1000), now = localDateTimeStr(), who = actor(req);
    const baseline = { scanned_at: now, risk_score: report.risk.score, key, title: finding.title,
      severity: finding.severity, count: finding.count, evidence: finding.evidence };
    let id;
    db.transaction(() => {
      id = db.prepare(`INSERT INTO improve_work_items
        (finding_key,title,status,priority,owner,due_at,expected_outcome,notes,baseline_json,created_by,created_at,updated_by,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(key, title, 'open', priority, owner, due, outcome, notes,
          JSON.stringify(baseline), who, now, who, now).lastInsertRowid;
      addPlanEvent(id, 'created', null, 'open', notes || 'Improvement plan created', who, { baseline, expected_outcome: outcome });
      db.prepare(`INSERT INTO improve_finding_state (key,status,note,mute_until,updated_by,updated_at) VALUES (?,'acknowledged',?,NULL,?,?)
        ON CONFLICT(key) DO UPDATE SET status='acknowledged',note=excluded.note,mute_until=NULL,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
        .run(key, 'Tracked by improvement plan #' + id, who, now);
    })();
    res.status(201).json(planView(db.prepare('SELECT * FROM improve_work_items WHERE id=?').get(id)));
  } catch (e) {
    if (/UNIQUE constraint/i.test(String(e.message || e))) e.status = 409;
    fail(res, e);
  }
});

router.patch('/plans/:id', adminOnly, (req, res) => {
  try {
    const current = db.prepare('SELECT * FROM improve_work_items WHERE id=? AND archived_at IS NULL').get(req.params.id);
    if (!current) return res.status(404).json({ error: 'Improvement plan not found' });
    const b = req.body || {}, statuses = ['open', 'in_progress', 'blocked', 'dismissed'], priorities = ['low', 'medium', 'high', 'critical'];
    const status = b.status == null ? current.status : String(b.status);
    if (['done', 'dismissed'].includes(current.status) && status !== current.status) return res.status(409).json({ error: 'Completed or dismissed plans are immutable; create a new plan if the finding recurs.' });
    if (status === 'done' && current.status !== 'done') return res.status(409).json({ error: 'Use Verify outcome to complete a plan.' });
    if (status !== 'done' && !statuses.includes(status)) return res.status(400).json({ error: 'Invalid plan status' });
    const priority = b.priority == null ? current.priority : String(b.priority);
    if (!priorities.includes(priority)) return res.status(400).json({ error: 'Invalid plan priority' });
    const owner = b.owner === undefined ? current.owner : validOwner(b.owner);
    const due = b.due_at === undefined ? current.due_at : validDue(b.due_at);
    const outcome = b.expected_outcome === undefined ? current.expected_outcome : clean(b.expected_outcome, 500);
    const notes = b.notes === undefined ? current.notes : clean(b.notes, 1000);
    if (status === 'dismissed' && !notes) return res.status(400).json({ error: 'A dismissal reason is required in notes.' });
    const title = b.title === undefined ? current.title : clean(b.title, 200);
    if (!title) return res.status(400).json({ error: 'Plan title is required' });
    const now = localDateTimeStr(), who = actor(req), completed = status === 'dismissed' ? (current.completed_at || now) : (status === 'done' ? current.completed_at : null);
    db.transaction(() => {
      db.prepare(`UPDATE improve_work_items SET title=?,status=?,priority=?,owner=?,due_at=?,expected_outcome=?,notes=?,
        updated_by=?,updated_at=?,completed_at=? WHERE id=?`).run(title, status, priority, owner, due, outcome, notes, who, now, completed, current.id);
      const type = status !== current.status ? 'status_changed' : 'updated';
      addPlanEvent(current.id, type, current.status, status, notes || 'Plan details updated', who,
        { priority, owner, due_at: due, expected_outcome: outcome });
    })();
    res.json(planView(db.prepare('SELECT * FROM improve_work_items WHERE id=?').get(current.id)));
  } catch (e) { fail(res, e); }
});

router.post('/plans/:id/verify', adminOnly, async (req, res) => {
  try {
    if (!(req.body && req.body.confirm === true)) return res.status(400).json({ error: 'Outcome verification requires confirmation.' });
    const plan = db.prepare('SELECT * FROM improve_work_items WHERE id=? AND archived_at IS NULL').get(req.params.id);
    if (!plan) return res.status(404).json({ error: 'Improvement plan not found' });
    if (plan.status === 'dismissed') return res.status(409).json({ error: 'Dismissed plans cannot be verified.' });
    const report = await engine.run({ apply: false, persist: false, trigger: 'plan-verify', actor: actor(req) });
    if (report.confidence !== 'healthy') return res.status(409).json({ error: 'Verification is blocked because the scan is degraded.' });
    const finding = report.findings.find(f => f.key === plan.finding_key), now = localDateTimeStr(), who = actor(req);
    const verification = finding
      ? { verified: false, checked_at: now, risk_score: report.risk.score, count: finding.count, evidence: finding.evidence }
      : { verified: true, checked_at: now, risk_score: report.risk.score, message: 'Finding was absent in a healthy scan.' };
    const nextStatus = verification.verified ? 'done' : (plan.status === 'open' ? 'in_progress' : plan.status);
    db.transaction(() => {
      db.prepare(`UPDATE improve_work_items SET status=?,verification_json=?,updated_by=?,updated_at=?,completed_at=? WHERE id=?`)
        .run(nextStatus, JSON.stringify(verification), who, now, verification.verified ? now : null, plan.id);
      addPlanEvent(plan.id, verification.verified ? 'verified' : 'verification_failed', plan.status, nextStatus,
        verification.verified ? 'Outcome verified by a healthy scan' : 'Finding remains active after verification', who, verification);
    })();
    res.json({ ok: true, verified: verification.verified, finding: finding || null,
      plan: planView(db.prepare('SELECT * FROM improve_work_items WHERE id=?').get(plan.id)) });
  } catch (e) { fail(res, e); }
});

router.get('/plans/:id/events', adminOnly, (req, res) => {
  try {
    if (!db.prepare('SELECT id FROM improve_work_items WHERE id=?').get(req.params.id)) return res.status(404).json({ error: 'Improvement plan not found' });
    res.json(db.prepare('SELECT * FROM improve_work_item_events WHERE work_item_id=? ORDER BY id DESC').all(req.params.id)
      .map(e => ({ ...e, payload: json(e.payload_json || 'null', null), payload_json: undefined })));
  } catch (e) { fail(res, e); }
});

router.delete('/plans/:id', adminOnly, (req, res) => {
  try {
    const plan = db.prepare('SELECT * FROM improve_work_items WHERE id=? AND archived_at IS NULL').get(req.params.id);
    if (!plan) return res.status(404).json({ error: 'Improvement plan not found' });
    if (!['done', 'dismissed'].includes(plan.status)) return res.status(409).json({ error: 'Only completed or dismissed plans can be archived.' });
    const reason = clean(req.body && req.body.reason, 500);
    if (!reason || reason.length < 3) return res.status(400).json({ error: 'Archive reason is required.' });
    const now = localDateTimeStr(), who = actor(req);
    db.transaction(() => {
      db.prepare('UPDATE improve_work_items SET archived_at=?,updated_by=?,updated_at=? WHERE id=?').run(now, who, now, plan.id);
      addPlanEvent(plan.id, 'archived', plan.status, plan.status, reason, who);
    })();
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

router.get('/export.csv', adminOnly, async (req, res) => {
  try {
    const report = await engine.run({ apply: false, persist: false, trigger: 'export', actor: actor(req) });
    const plans = db.prepare('SELECT * FROM improve_work_items WHERE archived_at IS NULL').all();
    const planByKey = new Map(plans.map(p => [p.finding_key, p]));
    const csv = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const rankByKey = new Map((report.recommendations || []).map(r => [r.key, r]));
    const lines = [['Rank','Score','Key','Module','Domain','Severity','Finding','Count','State','Risk Score','Plan ID','Plan Status','Owner','Due','Evidence','Recommended Action','Success Measure']];
    for (const f of report.findings) {
      const p = planByKey.get(f.key) || {}, recommendation = rankByKey.get(f.key) || {};
      lines.push([recommendation.rank,recommendation.score,f.key,f.module,f.domain,f.severity,f.title,f.count,f.state?.status,
        report.risk.score,p.id,p.status,p.owner,p.due_at,f.evidence,f.action,f.playbook?.success_metric]);
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="self-improve-report.csv"');
    res.send('\uFEFF' + lines.map(row => row.map(csv).join(',')).join('\r\n'));
  } catch (e) { fail(res, e); }
});

// Freeze the current eligible remedies into an expiring, one-use approval preview.
router.post('/preview', adminOnly, async (req, res) => {
  try {
    const report = await engine.run({ apply: false, persist: false, trigger: 'preview', actor: actor(req) });
    const eligible = report.confidence === 'healthy'
      ? report.findings.filter(f => f.autofix && engine.REMEDIES[f.key] && engine.fixOn(f.key) && f.state?.status !== 'muted') : [];
    const id = crypto.randomUUID();
    const created = localDateTimeStr();
    const expires = localDateTimeStr(new Date(Date.now() + 10 * 60 * 1000));
    db.prepare('INSERT INTO improve_previews (id,created_by,created_at,expires_at,findings_json,metrics_json) VALUES (?,?,?,?,?,?)')
      .run(id, actor(req), created, expires, JSON.stringify(eligible), JSON.stringify(report.metrics || {}));
    db.prepare("DELETE FROM improve_previews WHERE datetime(expires_at)<datetime('now','localtime','-1 day')").run();
    res.json({ ok: true, preview_id: id, created_at: created, expires_at: expires, enabled: engine.enabled(),
      eligible_fixes: eligible, confidence: report.confidence, detector_errors: report.detector_errors });
  } catch (e) { fail(res, e); }
});

// Apply only explicitly selected remedies from the one-use preview.
router.post('/run', adminOnly, async (req, res) => {
  const b = req.body || {};
  try {
    if (!engine.enabled()) { const e = new Error('Automatic safe fixes are paused. Enable the master switch before applying.'); e.status = 409; throw e; }
    if (b.confirm !== 'APPLY_SAFE_FIXES') { const e = new Error('Exact confirmation is required. Review the preview before applying.'); e.status = 400; throw e; }
    const previewId = String(b.preview_id || '').trim();
    const keys = [...new Set(Array.isArray(b.keys) ? b.keys.map(v => String(v)) : [])];
    if (!previewId || !keys.length || keys.length > Object.keys(engine.REMEDIES).length) { const e = new Error('Select at least one previewed safe fix.'); e.status = 400; throw e; }
    const p = db.prepare("SELECT * FROM improve_previews WHERE id=? AND created_by=? AND used_at IS NULL AND datetime(expires_at)>=datetime('now','localtime')").get(previewId, actor(req));
    if (!p) { const e = new Error('This fix preview is expired or has already been used. Create a new preview.'); e.status = 409; throw e; }
    const allowed = new Set(json(p.findings_json || '[]', []).filter(f => f.autofix && engine.REMEDIES[f.key]).map(f => f.key));
    if (keys.some(k => !allowed.has(k) || !engine.fixOn(k))) { const e = new Error('Selection does not match the active preview. Create a new preview.'); e.status = 400; throw e; }
    const claimedAt = localDateTimeStr();
    const claim = db.prepare("UPDATE improve_previews SET used_at=? WHERE id=? AND created_by=? AND used_at IS NULL AND datetime(expires_at)>=datetime('now','localtime')").run(claimedAt, previewId, actor(req));
    if (!claim.changes) { const e = new Error('This fix preview was already used. Create a new preview.'); e.status = 409; throw e; }
    try {
      res.json(await engine.run({ apply: true, keys, persist: true, trigger: 'manual', actor: actor(req) }));
    } catch (e) {
      if (e.status === 409) db.prepare('UPDATE improve_previews SET used_at=NULL WHERE id=? AND used_at=?').run(previewId, claimedAt);
      throw e;
    }
  } catch (e) { fail(res, e); }
});

// Master + per-remedy switches. Fresh installations start detect-only.
router.get('/settings', adminOnly, (req, res) => {
  const g = (k, d) => { try { const row = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return row ? row.value : d; } catch (_) { return d; } };
  res.json({ enabled: g('improve_enabled', '0') === '1',
    fixes: Object.fromEntries(Object.keys(engine.REMEDIES).map(k => [k, g('improve_fix_' + k, '1') === '1'])) });
});
router.post('/settings', adminOnly, (req, res) => {
  try {
    const set = (k, v) => db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v ? '1' : '0');
    const b = req.body || {};
    if (b.enabled !== undefined) {
      if (typeof b.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
      set('improve_enabled', b.enabled);
    }
    if (b.fixes !== undefined) {
      if (!b.fixes || typeof b.fixes !== 'object' || Array.isArray(b.fixes)) return res.status(400).json({ error: 'fixes must be an object' });
      for (const [k, v] of Object.entries(b.fixes)) {
        if (!engine.REMEDIES[k]) return res.status(400).json({ error: 'Unknown safe fix: ' + k });
        if (typeof v !== 'boolean') return res.status(400).json({ error: 'Fix values must be true or false' });
        set('improve_fix_' + k, v);
      }
    }
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

// Acknowledge, temporarily mute, or reopen one diagnostic finding.
router.put('/findings/:key/state', adminOnly, (req, res) => {
  try {
    const key = String(req.params.key || '');
    if (!engine.KNOWN_FINDING_KEYS.has(key)) return res.status(404).json({ error: 'Unknown improvement finding' });
    const b = req.body || {};
    const status = String(b.status || '');
    if (!['open', 'acknowledged', 'muted'].includes(status)) return res.status(400).json({ error: 'status must be open, acknowledged, or muted' });
    const note = b.note == null ? null : String(b.note).trim().slice(0, 500) || null;
    let muteUntil = null;
    if (status === 'muted') {
      const hours = Math.max(1, Math.min(24 * 30, Number(b.mute_hours) || 24));
      muteUntil = localDateTimeStr(new Date(Date.now() + hours * 60 * 60 * 1000));
    }
    const now = localDateTimeStr();
    db.prepare(`INSERT INTO improve_finding_state (key,status,note,mute_until,updated_by,updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET status=excluded.status,note=excluded.note,mute_until=excluded.mute_until,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
      .run(key, status, note, muteUntil, actor(req), now);
    res.json({ ok: true, key, state: { status, note, mute_until: muteUntil, updated_by: actor(req), updated_at: now } });
  } catch (e) { fail(res, e); }
});

// Recent operational runs. Malformed legacy JSON in one row cannot break the entire page.
router.get('/history', adminOnly, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id,ran_at,applied,metrics_json,actions_json,trigger,duration_ms,
      COALESCE(success,1) success,error,actor,detector_errors_json FROM improve_runs ORDER BY id DESC LIMIT 30`).all();
    res.json(rows.map(r => ({ id: r.id, ran_at: r.ran_at, applied: !!r.applied, trigger: r.trigger || 'legacy',
      duration_ms: r.duration_ms, success: !!r.success, error: r.error || null, actor: r.actor || null,
      metrics: json(r.metrics_json || '{}', {}), actions: json(r.actions_json || '[]', []),
      detector_errors: json(r.detector_errors_json || '[]', []) })));
  } catch (e) { fail(res, e); }
});

module.exports = router;
module.exports.run = engine.run;
