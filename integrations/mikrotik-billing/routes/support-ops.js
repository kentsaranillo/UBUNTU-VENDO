'use strict';

const express = require('express');
const router = express.Router();
const db = require('../db/database');
const ops = require('../lib/support-ops');
const { localDateStr, localDateTimeStr } = require('../lib/dates');

const n = v => (v === undefined || v === null || v === '') ? null : v;
const actor = req => ops.actorFromRequest(req);
const isAdmin = req => {
  try { return !!require('../lib/access').getGroup(req.user && req.user.role)?.is_admin; }
  catch (_) { return !!(req.user && req.user.role === 'admin'); }
};
const fail = (res, e) => {
  const status = Number(e && e.status);
  return res.status(Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500)
    .json({ error: e && e.message || String(e) });
};
const setting = (key, fallback) => {
  try { const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key); return row && row.value != null ? row.value : fallback; }
  catch (_) { return fallback; }
};
const saveSetting = (key, value) => db.prepare(`INSERT INTO settings (key,value) VALUES (?,?)
  ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, String(value));
const boundedText = (value, label, max, required = false) => {
  const out = String(value == null ? '' : value).trim();
  if (required && !out) throw Object.assign(new Error(`${label} is required`), { status: 400 });
  if (out.length > max) throw Object.assign(new Error(`${label} is limited to ${max} characters`), { status: 400 });
  return out || null;
};

function ticket(id) {
  const row = db.prepare('SELECT * FROM tickets WHERE id=?').get(id);
  if (!row) throw Object.assign(new Error('Ticket not found'), { status: 404 });
  return row;
}

function haversineKm(a, b, c, d) {
  if ([a, b, c, d].some(v => v == null || !isFinite(+v))) return null;
  const rad = x => +x * Math.PI / 180, R = 6371;
  const dLat = rad(c - a), dLng = rad(d - b);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(dLng / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x)) * 10) / 10;
}

// ── Operations dashboard / shared catalog ────────────────────────────────────
router.get('/ops/dashboard', (req, res) => {
  try { res.json(ops.dashboard(req.query.kind || 'helpdesk', req.query.from, req.query.to)); }
  catch (e) { fail(res, e); }
});

router.get('/ops/policy', (_req, res) => {
  try {
    res.json({
      stale_hours: Math.max(1, Math.min(168, Number(setting('support_stale_hours', 4)) || 4)),
      qa_enabled: String(setting('support_qa_enabled', '1')) !== '0',
      qa_window_days: Math.max(7, Math.min(180, Number(setting('support_qa_window_days', 30)) || 30)),
      follow_up_default_hours: Math.max(1, Math.min(168, Number(setting('support_follow_up_default_hours', 24)) || 24)),
    });
  } catch (e) { fail(res, e); }
});

router.put('/ops/policy', (req, res) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Administrator access required' });
    const b = req.body || {};
    const stale = Math.max(1, Math.min(168, Number(b.stale_hours) || 4));
    const window = Math.max(7, Math.min(180, Number(b.qa_window_days) || 30));
    const follow = Math.max(1, Math.min(168, Number(b.follow_up_default_hours) || 24));
    saveSetting('support_stale_hours', stale);
    saveSetting('support_qa_enabled', b.qa_enabled === false || b.qa_enabled === 0 ? '0' : '1');
    saveSetting('support_qa_window_days', window);
    saveSetting('support_follow_up_default_hours', follow);
    res.json({ ok: true, stale_hours: stale, qa_enabled: !(b.qa_enabled === false || b.qa_enabled === 0), qa_window_days: window, follow_up_default_hours: follow });
  } catch (e) { fail(res, e); }
});

router.get('/ops/templates', (req, res) => {
  try {
    const includeInactive = req.query.all === '1' && isAdmin(req);
    res.json(db.prepare(`SELECT id,title,category,body,active,created_by,updated_at FROM support_response_templates
      ${includeInactive ? '' : 'WHERE active=1'} ORDER BY active DESC,title`).all());
  } catch (e) { fail(res, e); }
});

router.post('/ops/templates', (req, res) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Administrator access required' });
    const title = boundedText(req.body && req.body.title, 'Template title', 80, true);
    const body = boundedText(req.body && req.body.body, 'Template message', 640, true);
    const category = ['support','outage'].includes(req.body && req.body.category) ? req.body.category : 'support';
    const out = db.prepare(`INSERT INTO support_response_templates (title,category,body,created_by) VALUES (?,?,?,?)`)
      .run(title, category, body, actor(req).name);
    res.json({ id: out.lastInsertRowid, title, category, body, active: 1 });
  } catch (e) { fail(res, e); }
});

router.put('/ops/templates/:id', (req, res) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Administrator access required' });
    const prior = db.prepare('SELECT * FROM support_response_templates WHERE id=?').get(req.params.id);
    if (!prior) return res.status(404).json({ error: 'Response template not found' });
    const title = Object.prototype.hasOwnProperty.call(req.body || {}, 'title') ? boundedText(req.body.title, 'Template title', 80, true) : prior.title;
    const body = Object.prototype.hasOwnProperty.call(req.body || {}, 'body') ? boundedText(req.body.body, 'Template message', 640, true) : prior.body;
    const category = ['support','outage'].includes(req.body && req.body.category) ? req.body.category : prior.category;
    const active = Object.prototype.hasOwnProperty.call(req.body || {}, 'active') ? (req.body.active ? 1 : 0) : prior.active;
    db.prepare(`UPDATE support_response_templates SET title=?,category=?,body=?,active=?,updated_at=? WHERE id=?`)
      .run(title, category, body, active, localDateTimeStr(), prior.id);
    res.json({ ok: true, id: prior.id, title, category, body, active });
  } catch (e) { fail(res, e); }
});

router.get('/ops/skills', (req, res) => {
  try {
    const skills = db.prepare('SELECT * FROM support_skills WHERE active=1 ORDER BY name').all();
    const employees = db.prepare(`SELECT e.id,e.name,e.position,e.on_duty,
      GROUP_CONCAT(s.name, ', ') skills
      FROM employees e LEFT JOIN employee_support_skills es ON es.employee_id=e.id
      LEFT JOIN support_skills s ON s.id=es.skill_id
      WHERE COALESCE(e.status,'active')='active' AND (e.is_technician=1 OR LOWER(COALESCE(e.position,'')) LIKE '%tech%' OR LOWER(COALESCE(e.position,'')) LIKE '%installer%')
      GROUP BY e.id ORDER BY e.name`).all();
    res.json({ skills, employees });
  } catch (e) { fail(res, e); }
});

router.post('/ops/skills', (req, res) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Administrator access required' });
    const name = String(req.body && req.body.name || '').trim();
    if (name.length < 2) return res.status(400).json({ error: 'Skill name is required' });
    const out = db.prepare('INSERT INTO support_skills (name) VALUES (?)').run(name);
    res.json({ id: out.lastInsertRowid, name });
  } catch (e) { fail(res, e); }
});

router.put('/ops/employees/:id/skills', (req, res) => {
  try {
    const ids = Array.isArray(req.body && req.body.skill_ids) ? [...new Set(req.body.skill_ids.map(Number).filter(Boolean))] : [];
    const emp = db.prepare("SELECT id,name FROM employees WHERE id=? AND COALESCE(status,'active')='active'").get(req.params.id);
    if (!emp) return res.status(404).json({ error: 'Employee not found' });
    if (ids.length) {
      const marks = ids.map(() => '?').join(',');
      if (db.prepare(`SELECT COUNT(*) c FROM support_skills WHERE id IN (${marks}) AND active=1`).get(...ids).c !== ids.length) {
        return res.status(400).json({ error: 'Unknown support skill' });
      }
    }
    db.transaction(() => {
      db.prepare('DELETE FROM employee_support_skills WHERE employee_id=?').run(emp.id);
      const ins = db.prepare('INSERT INTO employee_support_skills (employee_id,skill_id,proficiency) VALUES (?,?,?)');
      for (const id of ids) ins.run(emp.id, id, Math.max(1, Math.min(5, Number(req.body.proficiency) || 1)));
    })();
    res.json({ ok: true, employee: emp.name, skill_ids: ids });
  } catch (e) { fail(res, e); }
});

// ── Maintenance windows ───────────────────────────────────────────────────────
router.get('/ops/maintenance', (req, res) => {
  try { res.json(db.prepare(`SELECT m.*, CASE
    WHEN m.status='cancelled' THEN 'cancelled'
    WHEN datetime('now','localtime')>datetime(m.ends_at) THEN 'completed'
    WHEN datetime('now','localtime')>=datetime(m.starts_at) THEN 'active'
    ELSE 'scheduled' END AS status
    FROM support_maintenance_windows m ORDER BY starts_at DESC LIMIT 200`).all()); }
  catch (e) { fail(res, e); }
});

router.post('/ops/maintenance', (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim(), starts = String(b.starts_at || '').trim(), ends = String(b.ends_at || '').trim();
    if (!name || !starts || !ends) return res.status(400).json({ error: 'Name, start and end are required' });
    const startDate = new Date(starts.replace(' ', 'T')), endDate = new Date(ends.replace(' ', 'T'));
    if (!Number.isFinite(startDate.getTime()) || !Number.isFinite(endDate.getTime())) return res.status(400).json({ error: 'Start and end must be valid local date-times' });
    if (endDate <= startDate) return res.status(400).json({ error: 'End must be after start' });
    const scope = ['all','area','network','vendo','client'].includes(b.scope_type) ? b.scope_type : null;
    if (!scope) return res.status(400).json({ error: 'Invalid maintenance scope' });
    const out = db.prepare(`INSERT INTO support_maintenance_windows
      (name,starts_at,ends_at,scope_type,scope_id,notes,created_by) VALUES (?,?,?,?,?,?,?)`)
      .run(name.slice(0, 120), starts, ends, scope, n(b.scope_id), boundedText(b.notes, 'Maintenance notes', 1000), actor(req).name);
    res.json({ id: out.lastInsertRowid });
  } catch (e) { fail(res, e); }
});

router.post('/ops/maintenance/:id/cancel', (req, res) => {
  try {
    const out = db.prepare("UPDATE support_maintenance_windows SET status='cancelled' WHERE id=? AND status='scheduled'").run(req.params.id);
    if (!out.changes) return res.status(404).json({ error: 'Scheduled maintenance window not found' });
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

// ── Major incidents / NOC correlation ────────────────────────────────────────
router.get('/ops/incidents', (req, res) => {
  try {
    res.json(db.prepare(`SELECT t.*,
      (SELECT COUNT(*) FROM ticket_impacts i WHERE i.ticket_id=t.id AND i.status='affected') affected,
      (SELECT COUNT(*) FROM ticket_links l WHERE l.ticket_id=t.id AND l.link_type='child') child_tickets
      FROM tickets t WHERE t.case_kind='major_incident' AND t.archived_at IS NULL
      ORDER BY CASE WHEN t.status NOT IN ('completed','cancelled') THEN 0 ELSE 1 END,t.id DESC LIMIT 200`).all());
  } catch (e) { fail(res, e); }
});

router.post('/ops/incidents', (req, res) => {
  try {
    const b = req.body || {}, subject = boundedText(b.subject, 'Incident title', 160, true);
    if (!subject) return res.status(400).json({ error: 'Incident title is required' });
    const priority = ['low','normal','high','urgent'].includes(b.priority) ? b.priority : 'urgent';
    const now = localDateTimeStr();
    const policy = db.prepare("SELECT resolution_minutes FROM support_sla_policies WHERE case_kind='major_incident' AND priority=? AND active=1").get(priority);
    const slaDue = policy ? db.prepare("SELECT datetime('now','localtime','+' || ? || ' minutes') due").get(policy.resolution_minutes).due : null;
    const out = db.prepare(`INSERT INTO tickets
      (subject,description,type,category,priority,status,source,case_kind,impact,urgency,sla_due,created_at,updated_at)
      VALUES (?,?, 'incident','outage',?,'new','staff','major_incident',?,?,?,?,?)`)
      .run(subject, n(b.description), priority, IMPACT(b.impact), URGENCY(b.urgency), slaDue, now, now);
    const id = out.lastInsertRowid, ticketNo = 'TK-' + String(id).padStart(6, '0');
    db.prepare('UPDATE tickets SET ticket_no=? WHERE id=?').run(ticketNo, id);
    ops.ensureChecklist(id, 'device');
    ops.appendEvent(id, { type: 'incident_created', actor: actor(req), to: 'new', message: subject, payload: { priority } });
    res.json({ id, ticket_no: ticketNo });
  } catch (e) { fail(res, e); }
});

function IMPACT(value) { return ops.IMPACTS.has(value) ? value : 'network'; }
function URGENCY(value) { return ops.URGENCIES.has(value) ? value : 'critical'; }

router.post('/ops/incidents/:id/attach', (req, res) => {
  try {
    const parent = ticket(req.params.id);
    if (parent.case_kind !== 'major_incident') return res.status(400).json({ error: 'Target is not a major incident' });
    const ids = Array.isArray(req.body && req.body.ticket_ids) ? [...new Set(req.body.ticket_ids.map(Number).filter(Boolean))] : [];
    const who = actor(req).name;
    let attached = 0;
    db.transaction(() => {
      const get = db.prepare('SELECT id FROM tickets WHERE id=? AND id<>?');
      const link = db.prepare("INSERT OR IGNORE INTO ticket_links (ticket_id,related_ticket_id,link_type,created_by) VALUES (?,?,'child',?)");
      const upd = db.prepare('UPDATE tickets SET parent_ticket_id=? WHERE id=?');
      for (const id of ids) if (get.get(id, parent.id)) { link.run(parent.id, id, who); upd.run(parent.id, id); attached++; }
    })();
    ops.appendEvent(parent.id, { type: 'incident_link', actor: actor(req), message: `${attached} ticket(s) attached`, payload: { ticket_ids: ids } });
    res.json({ ok: true, attached });
  } catch (e) { fail(res, e); }
});

router.post('/ops/incidents/:id/communicate', (req, res) => {
  try {
    const t = ticket(req.params.id), message = boundedText(req.body && req.body.message, 'Message', 640, true);
    if (t.case_kind !== 'major_incident') return res.status(400).json({ error: 'Target is not a major incident' });
    const recipients = db.prepare(`SELECT DISTINCT c.id,c.name,c.contact FROM ticket_impacts i JOIN clients c ON c.id=i.client_id
      WHERE i.ticket_id=? AND i.status='affected' AND c.contact IS NOT NULL AND TRIM(c.contact)<>''`).all(t.id);
    const who = actor(req).name, queued = [], failed = [];
    for (const c of recipients) {
      try {
        const id = ops.addNotification({ ticket_id: t.id, recipient: c.contact, recipient_name: c.name, category: 'outage', message, created_by: who });
        const sent = ops.deliverNotification(id); (sent.ok ? queued : failed).push({ client_id: c.id, notification_id: id, error: sent.error || null });
      } catch (e) { failed.push({ client_id: c.id, error: e.message }); }
    }
    ops.appendEvent(t.id, { type: 'incident_communication', actor: actor(req), message: `${queued.length} message(s) queued`, payload: { queued: queued.length, failed: failed.length } });
    res.json({ ok: true, recipients: recipients.length, queued: queued.length, failed });
  } catch (e) { fail(res, e); }
});

// ── Case context, triage and lifecycle ────────────────────────────────────────
router.get('/ops/cases/:id/context', (req, res) => {
  try { res.json(ops.caseContext(req.params.id)); } catch (e) { fail(res, e); }
});

router.post('/ops/cases/:id/acknowledge', (req, res) => {
  try {
    const t = ticket(req.params.id), now = localDateTimeStr();
    db.prepare(`UPDATE tickets SET acknowledged_at=COALESCE(acknowledged_at,?),first_response_at=COALESCE(first_response_at,?),
      taken_by=COALESCE(taken_by,?),taken_at=COALESCE(taken_at,?),updated_at=? WHERE id=?`)
      .run(now, now, actor(req).name, now, now, t.id);
    ops.appendEvent(t.id, { type: 'acknowledged', actor: actor(req), from: t.status, to: t.status, message: n(req.body && req.body.note) || 'Case acknowledged' });
    res.json({ ok: true, acknowledged_at: t.acknowledged_at || now });
  } catch (e) { fail(res, e); }
});

router.put('/ops/cases/:id/classification', (req, res) => {
  try {
    const t = ticket(req.params.id), b = req.body || {};
    const caseKind = ops.classifySource(t.source, b.case_kind || t.case_kind);
    const impact = ops.IMPACTS.has(b.impact) ? b.impact : (t.impact || 'single');
    const urgency = ops.URGENCIES.has(b.urgency) ? b.urgency : (t.urgency || 'normal');
    db.prepare('UPDATE tickets SET case_kind=?,impact=?,urgency=?,updated_at=? WHERE id=?')
      .run(caseKind, impact, urgency, localDateTimeStr(), t.id);
    ops.appendEvent(t.id, { type: 'classification', actor: actor(req), message: `Classified ${caseKind} / ${impact} / ${urgency}`, payload: { case_kind: caseKind, impact, urgency } });
    res.json({ ok: true, case_kind: caseKind, impact, urgency });
  } catch (e) { fail(res, e); }
});

router.post('/ops/cases/:id/transition', (req, res) => {
  try {
    const t = ticket(req.params.id), b = req.body || {}, who = actor(req);
    const requestId = n(req.get('Idempotency-Key'));
    if (requestId) {
      const prior = db.prepare('SELECT from_state,to_state FROM ticket_events WHERE ticket_id=? AND request_id=?').get(t.id, requestId);
      if (prior) return res.json({ ok: true, duplicate: true, from: prior.from_state, to: prior.to_state });
    }
    if (t.archived_at) return res.status(409).json({ error: 'Archived cases cannot be changed' });
    const allowed = {
      new: ['assigned','ongoing','completed','cancelled'],
      assigned: ['new','ongoing','completed','cancelled'],
      ongoing: ['assigned','completed','cancelled'],
      completed: ['ongoing','new'], cancelled: ['new'],
    };
    const status = b.status;
    if (!status || !(allowed[t.status] || []).includes(status)) return res.status(409).json({ error: `Transition ${t.status} -> ${status || '?'} is not allowed` });
    if (status === 'completed') {
      const resolution = String(b.resolution || '').trim();
      if (resolution.length < 3) return res.status(400).json({ error: 'Resolution is required before completion' });
      const remaining = db.prepare('SELECT COUNT(*) c FROM ticket_checklist_items WHERE ticket_id=? AND required=1 AND completed=0').get(t.id).c;
      if (remaining && b.override_checklist !== true) return res.status(409).json({ error: `${remaining} required checklist item(s) remain`, checklist_remaining: remaining });
    }
    const tickets = require('./tickets');
    const out = tickets.applyStatus(t.id, status, who.name, { resolution: b.resolution, reason: b.reason, notify: b.notify !== false });
    if (out && out.error) return res.status(out.code || 400).json({ error: out.error });
    const now = localDateTimeStr();
    if (status === 'completed') db.prepare(`UPDATE tickets SET restored_at=COALESCE(restored_at,?),verified_at=COALESCE(verified_at,?),
      resolution_code=COALESCE(?,resolution_code),root_cause=COALESCE(?,root_cause),preventive_action=COALESCE(?,preventive_action),
      warranty_until=COALESCE(?,warranty_until) WHERE id=?`).run(now, now, n(b.resolution_code), n(b.root_cause), n(b.preventive_action), n(b.warranty_until), t.id);
    ops.appendEvent(t.id, { type: 'lifecycle', actor: who, from: t.status, to: status, message: b.resolution || b.reason || `Status changed to ${status}`, request_id: requestId });
    res.json({ ok: true, from: t.status, to: status });
  } catch (e) { fail(res, e); }
});

router.put('/ops/cases/:id/resolution', (req, res) => {
  try {
    const t = ticket(req.params.id), b = req.body || {};
    if (t.archived_at) return res.status(409).json({ error: 'Archived cases cannot be changed' });
    const set = [], values = [];
    for (const field of ['resolution','resolution_code','root_cause','preventive_action','warranty_until']) {
      if (Object.prototype.hasOwnProperty.call(b, field)) { set.push(field + '=?'); values.push(n(b[field])); }
    }
    if (!set.length) return res.status(400).json({ error: 'Provide a diagnosis field to update' });
    set.push('updated_at=?'); values.push(localDateTimeStr(), t.id);
    db.prepare(`UPDATE tickets SET ${set.join(',')} WHERE id=?`).run(...values);
    ops.appendEvent(t.id, { type: 'diagnosis', actor: actor(req), message: b.root_cause || b.resolution_code || b.resolution || 'Diagnosis updated', payload: { resolution: n(b.resolution), resolution_code: n(b.resolution_code), root_cause: n(b.root_cause), preventive_action: n(b.preventive_action), warranty_until: n(b.warranty_until) } });
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

// Explicit, one-ticket-at-a-time CSAT follow-up for legacy completions that were never asked.
// No bulk endpoint by design: this sends an external SMS and must remain a deliberate action.
router.post('/ops/cases/:id/rating-request', (req, res) => {
  try {
    const t = db.prepare(`SELECT t.id,t.ticket_no,t.status,t.completed_at,t.rating,t.rating_requested_at,
        t.client_id,c.name client_name,c.contact
      FROM tickets t LEFT JOIN clients c ON c.id=t.client_id WHERE t.id=?`).get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    if (t.status !== 'completed') return res.status(409).json({ error: 'Only completed cases can request a rating' });
    if (t.rating != null) return res.status(409).json({ error: 'This case is already rated' });
    if (t.rating_requested_at) return res.status(409).json({ error: 'A rating request was already sent for this case' });
    const inWindow = db.prepare("SELECT datetime(?)>=datetime('now','localtime','-14 days') ok").get(t.completed_at).ok;
    if (!inWindow) return res.status(409).json({ error: 'The 14-day SMS rating window has closed' });
    if (!t.client_id || !t.contact) return res.status(422).json({ error: 'This case has no customer mobile number' });
    const sms = require('../lib/sms');
    if (!sms.provider()) return res.status(503).json({ error: 'SMS gateway is not configured' });
    if (!sms.isValidPhMobile(sms.normalizeNumber(t.contact))) return res.status(422).json({ error: 'Customer mobile number is invalid' });
    const company = (() => { try { return (db.prepare("SELECT value FROM settings WHERE key='cp_name'").get() || {}).value || 'Your ISP'; } catch (_) { return 'Your ISP'; } })();
    const first = String(t.client_name || 'Customer').trim().split(/\s+/)[0] || 'Customer';
    const message = `Hi ${first}, your ticket ${t.ticket_no || t.id} is completed. How did we do? Reply 1 to 5 (5 = excellent). Salamat po! - ${company}`;
    const out = sms.enqueueSMS({ number: t.contact, message, client_id: t.client_id, type: 'ticket_rating',
      category: 'ticket_completed', key: `ticket:${t.id}:rating-request` });
    if (!(out && (out.ok || out.duplicate))) {
      const code = out && (out.opted_out || out.skipped) ? 409 : 502;
      return res.status(code).json({ error: out && out.error || 'Rating request could not be queued' });
    }
    const now = localDateTimeStr();
    db.prepare('UPDATE tickets SET rating_requested_at=COALESCE(rating_requested_at,?) WHERE id=?').run(now, t.id);
    ops.appendEvent(t.id, { type: 'rating_requested', actor: actor(req), message: 'Customer rating requested by SMS', payload: { outbox_id: out.id || out.of || null } });
    res.json({ ok: true, duplicate: !!out.duplicate, queued: !out.duplicate, rating_requested_at: now });
  } catch (e) { fail(res, e); }
});

router.put('/ops/cases/:id/follow-up', (req, res) => {
  try {
    const t = ticket(req.params.id), b = req.body || {};
    if (t.archived_at) return res.status(409).json({ error: 'Archived cases cannot be changed' });
    if (['completed','cancelled'].includes(t.status)) return res.status(409).json({ error: 'Closed cases cannot schedule a follow-up' });
    const note = boundedText(b.note, 'Follow-up note', 500);
    if (b.follow_up_at == null || b.follow_up_at === '') {
      const reason = note || 'Follow-up cleared';
      db.prepare('UPDATE tickets SET follow_up_at=NULL,follow_up_note=NULL,updated_at=? WHERE id=?').run(localDateTimeStr(), t.id);
      ops.appendEvent(t.id, { type: 'follow_up', actor: actor(req), message: reason, payload: { follow_up_at: null } });
      return res.json({ ok: true, cleared: true });
    }
    const raw = String(b.follow_up_at).trim().replace('T', ' ');
    const when = new Date(raw.replace(' ', 'T'));
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/.test(raw) || !Number.isFinite(when.getTime())) {
      return res.status(400).json({ error: 'Follow-up must be a valid local date and time' });
    }
    if (when.getTime() > Date.now() + 366 * 86400000) return res.status(400).json({ error: 'Follow-up cannot be more than one year away' });
    db.prepare('UPDATE tickets SET follow_up_at=?,follow_up_note=?,updated_at=? WHERE id=?').run(raw, note, localDateTimeStr(), t.id);
    ops.appendEvent(t.id, { type: 'follow_up', actor: actor(req), message: note || `Follow-up scheduled ${raw}`, payload: { follow_up_at: raw } });
    res.json({ ok: true, follow_up_at: raw, note });
  } catch (e) { fail(res, e); }
});

router.put('/ops/cases/:id/escalation', (req, res) => {
  try {
    const t = ticket(req.params.id), level = Number(req.body && req.body.level);
    if (t.archived_at) return res.status(409).json({ error: 'Archived cases cannot be changed' });
    if (['completed','cancelled'].includes(t.status)) return res.status(409).json({ error: 'Closed cases cannot be escalated' });
    if (!Number.isInteger(level) || level < 0 || level > 3) return res.status(400).json({ error: 'Escalation level must be 0 to 3' });
    const reason = boundedText(req.body && req.body.reason, level ? 'Escalation reason' : 'Clear reason', 500, true);
    const now = localDateTimeStr();
    db.prepare(`UPDATE tickets SET escalation_level=?,escalated_at=?,escalation_reason=?,updated_at=? WHERE id=?`)
      .run(level, level ? now : null, level ? reason : null, now, t.id);
    ops.appendEvent(t.id, { type: 'escalation', actor: actor(req), message: level ? `Escalated to level ${level}: ${reason}` : `Escalation cleared: ${reason}`, payload: { from: Number(t.escalation_level) || 0, to: level, reason } });
    res.json({ ok: true, escalation_level: level, escalated_at: level ? now : null });
  } catch (e) { fail(res, e); }
});

router.post('/ops/cases/:id/qa-review', (req, res) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Administrator access required for QA review' });
    const t = ticket(req.params.id), status = req.body && req.body.status;
    if (t.archived_at) return res.status(409).json({ error: 'Archived cases cannot be reviewed' });
    if (t.status !== 'completed') return res.status(409).json({ error: 'Only completed cases can be QA reviewed' });
    if (!['approved','rework'].includes(status)) return res.status(400).json({ error: 'QA status must be approved or rework' });
    const notes = boundedText(req.body && req.body.notes, 'QA notes', 1000, status === 'rework');
    const who = actor(req), now = localDateTimeStr();
    if (status === 'rework') {
      const result = require('./tickets').applyStatus(t.id, 'ongoing', who.name, { notify: false });
      if (result && result.error) return res.status(result.code || 400).json({ error: result.error });
    }
    db.prepare(`UPDATE tickets SET qa_status=?,qa_reviewed_at=?,qa_reviewed_by=?,qa_notes=?,updated_at=? WHERE id=?`)
      .run(status, now, who.name, notes, now, t.id);
    ops.appendEvent(t.id, { type: 'qa_review', actor: who, from: t.qa_status || 'pending', to: status,
      message: status === 'approved' ? (notes || 'Work quality approved') : `Returned for rework: ${notes}` });
    res.json({ ok: true, qa_status: status, reopened: status === 'rework', qa_reviewed_at: now });
  } catch (e) { fail(res, e); }
});

// ── Checklist ────────────────────────────────────────────────────────────────
router.post('/ops/cases/:id/checklist/generate', (req, res) => {
  try {
    const t = ticket(req.params.id);
    const items = ops.ensureChecklist(req.params.id, t.category || 'other', !!(req.body && req.body.force));
    ops.appendEvent(req.params.id, { type: 'checklist_generated', actor: actor(req), message: `${items.length} checklist item(s)` });
    res.json({ items });
  } catch (e) { fail(res, e); }
});

router.patch('/ops/cases/:id/checklist/:itemId', (req, res) => {
  try {
    ticket(req.params.id);
    const b = req.body || {}, complete = b.completed === true || b.completed === 1;
    const out = db.prepare(`UPDATE ticket_checklist_items SET completed=?,completed_by=?,completed_at=?,notes=COALESCE(?,notes)
      WHERE id=? AND ticket_id=?`).run(complete ? 1 : 0, complete ? actor(req).name : null, complete ? localDateTimeStr() : null, n(b.notes), req.params.itemId, req.params.id);
    if (!out.changes) return res.status(404).json({ error: 'Checklist item not found' });
    ops.appendEvent(req.params.id, { type: 'checklist', actor: actor(req), message: complete ? 'Checklist item completed' : 'Checklist item reopened', payload: { item_id: +req.params.itemId, completed: complete } });
    res.json({ ok: true, completed: complete });
  } catch (e) { fail(res, e); }
});

// ── Links, watchers, skills and impact ───────────────────────────────────────
router.post('/ops/cases/:id/links', (req, res) => {
  try {
    ticket(req.params.id); ticket(req.body && req.body.related_ticket_id);
    const type = req.body && req.body.link_type || 'related';
    if (!ops.LINK_TYPES.has(type)) return res.status(400).json({ error: 'Invalid ticket relationship' });
    if (+req.params.id === +req.body.related_ticket_id) return res.status(400).json({ error: 'A ticket cannot link to itself' });
    const out = db.prepare('INSERT OR IGNORE INTO ticket_links (ticket_id,related_ticket_id,link_type,created_by) VALUES (?,?,?,?)')
      .run(req.params.id, req.body.related_ticket_id, type, actor(req).name);
    if (type === 'parent') db.prepare('UPDATE tickets SET parent_ticket_id=? WHERE id=?').run(req.body.related_ticket_id, req.params.id);
    ops.appendEvent(req.params.id, { type: 'link', actor: actor(req), message: `${type} ticket #${req.body.related_ticket_id}`, payload: { related_ticket_id: +req.body.related_ticket_id, link_type: type } });
    res.json({ ok: true, id: out.lastInsertRowid || null });
  } catch (e) { fail(res, e); }
});

router.delete('/ops/cases/:id/links/:linkId', (req, res) => {
  try {
    const row = db.prepare('SELECT * FROM ticket_links WHERE id=? AND ticket_id=?').get(req.params.linkId, req.params.id);
    if (!row) return res.status(404).json({ error: 'Link not found' });
    db.prepare('DELETE FROM ticket_links WHERE id=?').run(row.id);
    if (row.link_type === 'parent') db.prepare('UPDATE tickets SET parent_ticket_id=NULL WHERE id=? AND parent_ticket_id=?').run(req.params.id, row.related_ticket_id);
    ops.appendEvent(req.params.id, { type: 'unlink', actor: actor(req), message: `Removed ${row.link_type} link`, payload: { related_ticket_id: row.related_ticket_id } });
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

router.post('/ops/cases/:id/watchers', (req, res) => {
  try {
    ticket(req.params.id); const b = req.body || {};
    if (!b.user_id && !b.employee_id) return res.status(400).json({ error: 'Select a staff user or employee' });
    if (b.user_id && b.employee_id) return res.status(400).json({ error: 'Select either a staff user or an employee' });
    if (b.user_id && !db.prepare('SELECT 1 FROM users WHERE id=?').get(b.user_id)) return res.status(400).json({ error: 'Staff user not found' });
    if (b.employee_id && !db.prepare('SELECT 1 FROM employees WHERE id=?').get(b.employee_id)) return res.status(400).json({ error: 'Employee not found' });
    const out = db.prepare('INSERT OR IGNORE INTO ticket_watchers (ticket_id,user_id,employee_id,watcher_name) VALUES (?,?,?,?)')
      .run(req.params.id, n(b.user_id), n(b.employee_id), n(b.watcher_name) || actor(req).name);
    res.json({ ok: true, id: out.lastInsertRowid || null });
  } catch (e) { fail(res, e); }
});

router.delete('/ops/cases/:id/watchers/:watcherId', (req, res) => {
  try { db.prepare('DELETE FROM ticket_watchers WHERE id=? AND ticket_id=?').run(req.params.watcherId, req.params.id); res.json({ ok: true }); }
  catch (e) { fail(res, e); }
});

router.put('/ops/cases/:id/skills', (req, res) => {
  try {
    ticket(req.params.id);
    const ids = Array.isArray(req.body && req.body.skill_ids) ? [...new Set(req.body.skill_ids.map(Number).filter(Boolean))] : [];
    if (ids.length) {
      const marks = ids.map(() => '?').join(',');
      if (db.prepare(`SELECT COUNT(*) c FROM support_skills WHERE active=1 AND id IN (${marks})`).get(...ids).c !== ids.length) {
        return res.status(400).json({ error: 'Unknown support skill' });
      }
    }
    db.transaction(() => {
      db.prepare('DELETE FROM ticket_required_skills WHERE ticket_id=?').run(req.params.id);
      const ins = db.prepare('INSERT INTO ticket_required_skills (ticket_id,skill_id) VALUES (?,?)');
      for (const id of ids) ins.run(req.params.id, id);
    })();
    ops.appendEvent(req.params.id, { type: 'skills', actor: actor(req), message: 'Required skills updated', payload: { skill_ids: ids } });
    res.json({ ok: true, skill_ids: ids });
  } catch (e) { fail(res, e); }
});

router.post('/ops/cases/:id/impacts', (req, res) => {
  try {
    ticket(req.params.id); const b = req.body || {};
    if (!b.client_id && !b.device_id && !String(b.label || '').trim()) return res.status(400).json({ error: 'Affected client, device or label is required' });
    const out = db.prepare(`INSERT OR IGNORE INTO ticket_impacts
      (ticket_id,client_id,device_id,label,impact_type,status) VALUES (?,?,?,?,?,?)`)
      .run(req.params.id, n(b.client_id), n(b.device_id), n(b.label), b.impact_type || 'affected', b.status || 'affected');
    res.json({ ok: true, id: out.lastInsertRowid || null });
  } catch (e) { fail(res, e); }
});

router.patch('/ops/cases/:id/impacts/:impactId', (req, res) => {
  try {
    const status = ['affected','restored','verified'].includes(req.body && req.body.status) ? req.body.status : null;
    if (!status) return res.status(400).json({ error: 'Invalid impact status' });
    const out = db.prepare('UPDATE ticket_impacts SET status=?,restored_at=CASE WHEN ? IN (\'restored\',\'verified\') THEN COALESCE(restored_at,?) ELSE NULL END WHERE id=? AND ticket_id=?')
      .run(status, status, localDateTimeStr(), req.params.impactId, req.params.id);
    if (!out.changes) return res.status(404).json({ error: 'Impact record not found' });
    res.json({ ok: true, status });
  } catch (e) { fail(res, e); }
});

// ── Dispatch recommendation and atomic assignment ────────────────────────────
router.get('/ops/cases/:id/dispatch-recommendation', (req, res) => {
  try {
    const t = db.prepare(`SELECT t.*,COALESCE(t.gps_lat,c.gps_lat) lat,COALESCE(t.gps_lng,c.gps_lng) lng
      FROM tickets t LEFT JOIN clients c ON c.id=t.client_id WHERE t.id=?`).get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    const required = db.prepare('SELECT skill_id FROM ticket_required_skills WHERE ticket_id=?').all(t.id).map(x => x.skill_id);
    const techs = db.prepare(`SELECT e.id,e.name,e.position,e.on_duty,e.service_area,e.last_lat,e.last_lng,e.last_location_at,e.last_assigned_at,
      (SELECT COUNT(*) FROM tickets x WHERE x.archived_at IS NULL AND x.status NOT IN ('completed','cancelled') AND (x.assigned_employee_id=e.id OR x.id IN (SELECT ticket_id FROM ticket_assignees WHERE employee_id=e.id))) active_count,
      (SELECT COUNT(*) FROM employee_support_skills es WHERE es.employee_id=e.id AND es.skill_id IN (SELECT skill_id FROM ticket_required_skills WHERE ticket_id=?)) skill_matches
      FROM employees e WHERE COALESCE(e.status,'active')='active'
      AND (e.is_technician=1 OR LOWER(COALESCE(e.position,'')) LIKE '%tech%' OR LOWER(COALESCE(e.position,'')) LIKE '%installer%')`).all(t.id);
    const ranked = techs.map(e => {
      const distance = haversineKm(e.last_lat, e.last_lng, t.lat, t.lng);
      const area = t.barangay && String(e.service_area || '').toLowerCase().includes(String(t.barangay).toLowerCase()) ? 1 : 0;
      const skillRatio = required.length ? e.skill_matches / required.length : 1;
      const score = (e.on_duty ? 1000 : 0) + skillRatio * 300 + area * 150 - (e.active_count || 0) * 50 - (distance == null ? 100 : distance * 5);
      return { ...e, distance_km: distance, required_skills: required.length, skill_ratio: skillRatio, score: Math.round(score) };
    }).sort((a, b) => b.score - a.score || a.active_count - b.active_count || a.name.localeCompare(b.name));
    res.json({ ticket: { id: t.id, ticket_no: t.ticket_no, subject: t.subject, barangay: t.barangay }, recommended: ranked[0] || null, ranked });
  } catch (e) { fail(res, e); }
});

router.post('/ops/cases/:id/dispatch', (req, res) => {
  try {
    const b = req.body || {}, team = Array.isArray(b.team) ? b.team : [];
    const lead = Number(b.lead_id || team[0]);
    const requestId = n(req.get('Idempotency-Key'));
    if (requestId && db.prepare('SELECT 1 FROM ticket_events WHERE ticket_id=? AND request_id=?').get(req.params.id, requestId)) {
      return res.json({ ok: true, duplicate: true });
    }
    const result = ops.assignTicket(req.params.id, lead, team, {
      vehicle_id: n(b.vehicle_id), scheduled_at: n(b.scheduled_at), actor: actor(req), request_id: requestId,
    });
    try {
      const tr = require('./tickets');
      const info = ticket(req.params.id);
      for (const emp of result.crew) tr.notifyEmployee(emp.id, `New job ${info.ticket_no}: ${info.subject}. Please open the employee portal and Accept.`);
      if (b.notify_customer !== false) tr.notifyCustomer(info.id, `A technician${result.crew.length > 1 ? ' team' : ''} has been assigned to your support request.`);
    } catch (_) {}
    res.json({ ok: true, lead: result.lead, crew: result.crew, assignment_type: result.assignment_type });
  } catch (e) { fail(res, e); }
});

// ── Delivery-aware communications ────────────────────────────────────────────
router.post('/ops/cases/:id/notifications', (req, res) => {
  try {
    const t = ticket(req.params.id), b = req.body || {};
    let recipient = n(b.recipient), name = n(b.recipient_name);
    if (!recipient && t.client_id) {
      const c = db.prepare('SELECT name,contact FROM clients WHERE id=?').get(t.client_id);
      if (c) { recipient = c.contact; name = c.name; }
    }
    if (!recipient) return res.status(400).json({ error: 'Recipient has no contact number' });
    recipient = boundedText(recipient, 'Recipient', 40, true);
    name = boundedText(name, 'Recipient name', 120);
    const id = ops.addNotification({ ticket_id: t.id, recipient, recipient_name: name, category: b.category || 'support', message: b.message, created_by: actor(req).name });
    const result = b.send === false ? { ok: true, status: 'draft' } : ops.deliverNotification(id);
    if (b.send === false) db.prepare("UPDATE support_notifications SET status='draft' WHERE id=?").run(id);
    ops.appendEvent(t.id, { type: 'communication', actor: actor(req), message: `${b.send === false ? 'Drafted' : 'Queued'} SMS to ${name || recipient}`, payload: { notification_id: id, status: result.status } });
    res.json({ id, ...result });
  } catch (e) { fail(res, e); }
});

router.post('/ops/notifications/:id/retry', (req, res) => {
  try {
    const row = db.prepare('SELECT * FROM support_notifications WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Notification not found' });
    if (req.body && req.body.recipient) db.prepare('UPDATE support_notifications SET recipient=? WHERE id=?').run(req.body.recipient, row.id);
    res.json(ops.deliverNotification(row.id));
  } catch (e) { fail(res, e); }
});

// ── Safe archive / restore ────────────────────────────────────────────────────
router.post('/ops/cases/:id/archive', (req, res) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Only administrators can archive cases' });
    const t = ticket(req.params.id), reason = String(req.body && req.body.reason || '').trim();
    if (reason.length < 3) return res.status(400).json({ error: 'Archive reason is required' });
    if (t.archived_at) return res.status(409).json({ error: 'Case is already archived' });
    const now = localDateTimeStr(), who = actor(req);
    db.prepare(`UPDATE tickets SET archived_at=?,archived_by=?,archive_reason=?,status='cancelled',cancelled_at=COALESCE(cancelled_at,?),cancel_reason=COALESCE(cancel_reason,?),updated_at=? WHERE id=?`)
      .run(now, who.name, reason, now, reason, now, t.id);
    ops.appendEvent(t.id, { type: 'archived', actor: who, from: t.status, to: 'cancelled', message: reason });
    res.json({ ok: true, archived_at: now });
  } catch (e) { fail(res, e); }
});

router.post('/ops/cases/:id/restore', (req, res) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Only administrators can restore cases' });
    const t = ticket(req.params.id);
    if (!t.archived_at) return res.status(409).json({ error: 'Case is not archived' });
    db.prepare("UPDATE tickets SET archived_at=NULL,archived_by=NULL,archive_reason=NULL,status='new',cancelled_at=NULL,cancel_reason=NULL,updated_at=? WHERE id=?")
      .run(localDateTimeStr(), t.id);
    ops.appendEvent(t.id, { type: 'restored', actor: actor(req), from: 'cancelled', to: 'new', message: String(req.body && req.body.reason || 'Restored from archive') });
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

module.exports = router;
