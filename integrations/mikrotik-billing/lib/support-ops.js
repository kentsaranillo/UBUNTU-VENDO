'use strict';

// Support Operations domain service.
//
// The original ticket router grew into a complete helpdesk, NOC, dispatch and field-service
// application.  This module gives those concerns one transactional/domain boundary without
// changing the deployment model: it is still the same dependency-light Express + SQLite
// application and the existing ticket endpoints remain compatible.

const db = require('../db/database');
const { localDateStr, localDateTimeStr } = require('./dates');

const CASE_KINDS = new Set(['helpdesk', 'noc', 'project', 'major_incident']);
const IMPACTS = new Set(['single', 'multiple', 'area', 'network']);
const URGENCIES = new Set(['low', 'normal', 'high', 'critical']);
const LINK_TYPES = new Set(['parent', 'child', 'duplicate', 'related', 'caused_by']);

function columns(table) {
  try { return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(x => x.name)); }
  catch (_) { return new Set(); }
}

function addColumn(table, name, definition) {
  if (!columns(table).has(name)) {
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`); } catch (_) {}
  }
}

function initSchema() {
  // Additive migrations only. Existing installations are upgraded in place and fresh installs
  // still start from the canonical schema in db/database.js.
  addColumn('tickets', 'case_kind', "TEXT DEFAULT 'helpdesk'");
  addColumn('tickets', 'impact', "TEXT DEFAULT 'single'");
  addColumn('tickets', 'urgency', "TEXT DEFAULT 'normal'");
  addColumn('tickets', 'first_response_at', 'TEXT');
  addColumn('tickets', 'acknowledged_at', 'TEXT');
  addColumn('tickets', 'arrived_at', 'TEXT');
  addColumn('tickets', 'restored_at', 'TEXT');
  addColumn('tickets', 'verified_at', 'TEXT');
  addColumn('tickets', 'resolution_code', 'TEXT');
  addColumn('tickets', 'root_cause', 'TEXT');
  addColumn('tickets', 'preventive_action', 'TEXT');
  addColumn('tickets', 'warranty_until', 'TEXT');
  addColumn('tickets', 'archived_at', 'TEXT');
  addColumn('tickets', 'archived_by', 'TEXT');
  addColumn('tickets', 'archive_reason', 'TEXT');
  addColumn('tickets', 'parent_ticket_id', 'INTEGER');
  // support-ops is required before routes/tickets on a fresh install; create this shared
  // lifecycle column before the QA index below references it.
  addColumn('tickets', 'completed_at', 'TEXT');
  addColumn('tickets', 'follow_up_at', 'TEXT');
  addColumn('tickets', 'follow_up_note', 'TEXT');
  addColumn('tickets', 'escalation_level', 'INTEGER DEFAULT 0');
  addColumn('tickets', 'escalated_at', 'TEXT');
  addColumn('tickets', 'escalation_reason', 'TEXT');
  addColumn('tickets', 'qa_status', 'TEXT');
  addColumn('tickets', 'qa_reviewed_at', 'TEXT');
  addColumn('tickets', 'qa_reviewed_by', 'TEXT');
  addColumn('tickets', 'qa_notes', 'TEXT');

  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      actor_type TEXT NOT NULL DEFAULT 'system',
      actor_id INTEGER,
      actor_name TEXT NOT NULL DEFAULT 'System',
      from_state TEXT,
      to_state TEXT,
      message TEXT,
      payload_json TEXT,
      request_id TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_ticket_events_request
      ON ticket_events(ticket_id, request_id) WHERE request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ix_ticket_events_ticket ON ticket_events(ticket_id, id DESC);

    CREATE TABLE IF NOT EXISTS ticket_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      related_ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      link_type TEXT NOT NULL DEFAULT 'related',
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      CHECK(ticket_id <> related_ticket_id),
      UNIQUE(ticket_id, related_ticket_id, link_type)
    );
    CREATE INDEX IF NOT EXISTS ix_ticket_links_related ON ticket_links(related_ticket_id);

    CREATE TABLE IF NOT EXISTS ticket_watchers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,
      watcher_name TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE(ticket_id, user_id),
      UNIQUE(ticket_id, employee_id)
    );

    CREATE TABLE IF NOT EXISTS support_checklist_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      items_json TEXT NOT NULL DEFAULT '[]',
      active INTEGER DEFAULT 1,
      updated_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS ticket_checklist_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      required INTEGER DEFAULT 1,
      position INTEGER DEFAULT 0,
      completed INTEGER DEFAULT 0,
      completed_by TEXT,
      completed_at TEXT,
      notes TEXT,
      UNIQUE(ticket_id, position, label)
    );
    CREATE INDEX IF NOT EXISTS ix_ticket_checklist_ticket ON ticket_checklist_items(ticket_id, position);

    CREATE TABLE IF NOT EXISTS support_skills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      active INTEGER DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS employee_support_skills (
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      skill_id INTEGER NOT NULL REFERENCES support_skills(id) ON DELETE CASCADE,
      proficiency INTEGER DEFAULT 1,
      PRIMARY KEY(employee_id, skill_id)
    );
    CREATE TABLE IF NOT EXISTS ticket_required_skills (
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      skill_id INTEGER NOT NULL REFERENCES support_skills(id) ON DELETE CASCADE,
      PRIMARY KEY(ticket_id, skill_id)
    );

    CREATE TABLE IF NOT EXISTS ticket_impacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      client_id INTEGER REFERENCES clients(id) ON DELETE CASCADE,
      device_id INTEGER,
      label TEXT,
      impact_type TEXT DEFAULT 'affected',
      status TEXT DEFAULT 'affected',
      restored_at TEXT,
      UNIQUE(ticket_id, client_id, device_id, label)
    );
    CREATE INDEX IF NOT EXISTS ix_ticket_impacts_ticket ON ticket_impacts(ticket_id, status);

    CREATE TABLE IF NOT EXISTS support_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER REFERENCES tickets(id) ON DELETE CASCADE,
      channel TEXT NOT NULL DEFAULT 'sms',
      recipient TEXT,
      recipient_name TEXT,
      category TEXT,
      message TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      outbox_id INTEGER,
      attempts INTEGER DEFAULT 0,
      last_error TEXT,
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      updated_at TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS ix_support_notifications_ticket ON support_notifications(ticket_id, id DESC);

    CREATE TABLE IF NOT EXISTS support_maintenance_windows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL,
      scope_type TEXT DEFAULT 'all',
      scope_id INTEGER,
      notes TEXT,
      status TEXT DEFAULT 'scheduled',
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS support_sla_policies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      case_kind TEXT NOT NULL,
      priority TEXT NOT NULL,
      first_response_minutes INTEGER NOT NULL,
      dispatch_minutes INTEGER NOT NULL,
      resolution_minutes INTEGER NOT NULL,
      active INTEGER DEFAULT 1,
      UNIQUE(case_kind, priority)
    );

    CREATE TABLE IF NOT EXISTS support_response_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL DEFAULT 'support',
      body TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      updated_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE INDEX IF NOT EXISTS ix_tickets_case_kind ON tickets(case_kind, status, created_at);
    CREATE INDEX IF NOT EXISTS ix_tickets_archived ON tickets(archived_at, status);
    CREATE INDEX IF NOT EXISTS ix_tickets_parent ON tickets(parent_ticket_id);
    CREATE INDEX IF NOT EXISTS ix_tickets_follow_up ON tickets(follow_up_at, status) WHERE follow_up_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ix_tickets_escalation ON tickets(escalation_level, status) WHERE escalation_level > 0;
    CREATE INDEX IF NOT EXISTS ix_tickets_qa ON tickets(qa_status, completed_at) WHERE status='completed';
  `);

  const template = db.prepare(`INSERT OR IGNORE INTO support_checklist_templates
    (category,title,items_json) VALUES (?,?,?)`);
  const templates = {
    no_connection: ['Confirm power and LOS/PON lights', 'Check ONU optical level', 'Verify drop and patch cord', 'Test PPPoE authentication', 'Run post-repair connectivity test', 'Confirm service with customer'],
    slow: ['Record baseline speed test', 'Check optical level and errors', 'Separate WiFi from wired fault', 'Inspect patch cord and connectors', 'Run post-repair speed test', 'Confirm service with customer'],
    intermittent: ['Review disconnect history', 'Check optical level trend', 'Inspect power supply and connectors', 'Test under load', 'Observe stable service', 'Confirm service with customer'],
    installation: ['Survey route and nearest network asset', 'Verify available port/core', 'Install and secure drop cable', 'Provision ONU and PPPoE', 'Record optical level and speed test', 'Customer orientation and sign-off'],
    relocation: ['Confirm old and new service addresses', 'Verify capacity at new location', 'Recover or transfer issued equipment', 'Install and provision at new site', 'Record GPS and service test', 'Customer sign-off'],
    billing: ['Verify account and invoice', 'Review payment/gateway status', 'Explain adjustment or next action', 'Record customer confirmation'],
    hardware: ['Identify serial and ownership', 'Inspect power and physical damage', 'Test or replace equipment', 'Update inventory custody', 'Record post-repair test'],
    device: ['Confirm monitoring alarm', 'Check power and upstream link', 'Inspect local cabling', 'Restore service', 'Observe stable recovery', 'Record root cause'],
    other: ['Confirm reported symptom', 'Record diagnosis', 'Perform corrective action', 'Test result', 'Customer or operator confirmation'],
  };
  for (const [category, items] of Object.entries(templates)) {
    template.run(category, category.replace(/_/g, ' ').replace(/\b\w/g, x => x.toUpperCase()), JSON.stringify(items));
  }

  const skill = db.prepare('INSERT OR IGNORE INTO support_skills (name) VALUES (?)');
  for (const name of ['Customer Support', 'MikroTik', 'Fiber Splicing', 'Fiber Diagnostics', 'Installation', 'Vendo', 'Electrical', 'Billing']) skill.run(name);

  const sla = db.prepare(`INSERT OR IGNORE INTO support_sla_policies
    (case_kind,priority,first_response_minutes,dispatch_minutes,resolution_minutes) VALUES (?,?,?,?,?)`);
  const policies = [
    ['helpdesk','urgent',15,30,240], ['helpdesk','high',30,60,480], ['helpdesk','normal',60,240,1440], ['helpdesk','low',240,480,2880],
    ['noc','urgent',5,15,120], ['noc','high',15,30,240], ['noc','normal',30,120,480], ['noc','low',120,240,1440],
    ['project','urgent',30,120,480], ['project','high',60,240,1440], ['project','normal',240,480,4320], ['project','low',480,1440,10080],
    ['major_incident','urgent',5,15,120], ['major_incident','high',10,30,240], ['major_incident','normal',30,60,480], ['major_incident','low',60,240,1440],
  ];
  for (const p of policies) sla.run(...p);

  const response = db.prepare(`INSERT OR IGNORE INTO support_response_templates
    (title,category,body,created_by) VALUES (?,?,?,'System')`);
  for (const row of [
    ['Acknowledgement', 'support', 'We received your support request and are checking it now. We will update you as soon as possible.'],
    ['Need more information', 'support', 'We need a little more information to continue. Please reply with the modem lights shown and when the issue started.'],
    ['Technician assigned', 'support', 'A technician has been assigned to your request. We will send another update when the technician is on the way.'],
    ['Visit delayed', 'support', 'Your service visit is delayed. We are still working on your request and will send the revised schedule shortly.'],
    ['Service restored', 'support', 'Service has been restored. Please test your connection and reply if the issue returns.'],
    ['Area outage', 'outage', 'We detected an area outage affecting your service. Our team is working on restoration and will send an update when service is stable.'],
  ]) response.run(...row);

  // Existing automated monitor rows are NOC incidents; everything else remains helpdesk unless
  // an operator explicitly promotes it to a project or major incident.
  try {
    db.prepare(`UPDATE tickets SET case_kind=CASE
      WHEN source IN ('auto-device','auto-offline','auto-outage') THEN 'noc'
      ELSE COALESCE(NULLIF(case_kind,''),'helpdesk') END
      WHERE case_kind IS NULL OR case_kind='' OR (source IN ('auto-device','auto-offline','auto-outage') AND case_kind='helpdesk')`).run();
  } catch (_) {}
}

function actorFromRequest(req, fallback = 'Staff') {
  if (req && req.user) return { type: 'staff', id: req.user.id || null, name: req.user.username || fallback };
  if (req && req.emp) return { type: 'employee', id: req.emp.id || null, name: req.emp.name || fallback };
  if (req && req.clientId) return { type: 'customer', id: req.clientId, name: (req.client && req.client.name) || 'Customer' };
  return { type: 'system', id: null, name: fallback || 'System' };
}

function appendEvent(ticketId, event = {}) {
  const actor = event.actor || { type: 'system', id: null, name: 'System' };
  const payload = event.payload == null ? null : JSON.stringify(event.payload);
  try {
    const out = db.prepare(`INSERT INTO ticket_events
      (ticket_id,event_type,actor_type,actor_id,actor_name,from_state,to_state,message,payload_json,request_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      ticketId, event.type || 'timeline', actor.type || 'system', actor.id || null,
      actor.name || 'System', event.from || null, event.to || null,
      event.message || null, payload, event.request_id || null
    );
    return out.lastInsertRowid;
  } catch (e) {
    if (event.request_id && /UNIQUE/i.test(e.message)) {
      return (db.prepare('SELECT id FROM ticket_events WHERE ticket_id=? AND request_id=?').get(ticketId, event.request_id) || {}).id || null;
    }
    throw e;
  }
}

function classifySource(source, requested) {
  if (CASE_KINDS.has(requested)) return requested;
  return ['auto-device', 'auto-offline', 'auto-outage'].includes(source) ? 'noc' : 'helpdesk';
}

function ensureChecklist(ticketId, category = null, force = false) {
  // Backwards compatibility for the early two-argument form: (ticketId, force).
  if (typeof category === 'boolean') { force = category; category = null; }
  const t = db.prepare('SELECT id, category, target_type FROM tickets WHERE id=?').get(ticketId);
  if (!t) throw Object.assign(new Error('Ticket not found'), { status: 404 });
  const count = db.prepare('SELECT COUNT(*) c FROM ticket_checklist_items WHERE ticket_id=?').get(ticketId).c;
  if (count && !force) return db.prepare('SELECT * FROM ticket_checklist_items WHERE ticket_id=? ORDER BY position,id').all(ticketId);
  if (force) db.prepare('DELETE FROM ticket_checklist_items WHERE ticket_id=?').run(ticketId);
  const key = t.target_type === 'network' ? 'device' : (category || t.category || 'other');
  const row = db.prepare('SELECT items_json FROM support_checklist_templates WHERE active=1 AND category=?').get(key)
    || db.prepare("SELECT items_json FROM support_checklist_templates WHERE category='other'").get();
  let items = [];
  try { items = JSON.parse(row && row.items_json || '[]'); } catch (_) {}
  const ins = db.prepare('INSERT OR IGNORE INTO ticket_checklist_items (ticket_id,label,required,position) VALUES (?,?,1,?)');
  items.forEach((label, position) => ins.run(ticketId, String(label), position));
  return db.prepare('SELECT * FROM ticket_checklist_items WHERE ticket_id=? ORDER BY position,id').all(ticketId);
}

function validateCrew(ids) {
  const unique = [...new Set((ids || []).map(Number).filter(Boolean))];
  if (!unique.length) throw Object.assign(new Error('Pick at least one technician'), { status: 400 });
  const marks = unique.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id,name,position,is_technician,status,portal_access FROM employees
    WHERE id IN (${marks})`).all(...unique);
  if (rows.length !== unique.length) throw Object.assign(new Error('One or more employees do not exist'), { status: 400 });
  const invalid = rows.find(e => String(e.status || 'active') !== 'active'
    || !(e.is_technician === 1 || /tech|installer|field/i.test(String(e.position || ''))));
  if (invalid) throw Object.assign(new Error(`${invalid.name} is not an active field technician`), { status: 400 });
  const map = new Map(rows.map(x => [x.id, x]));
  return unique.map(id => map.get(id));
}

function assignTicket(ticketId, leadId, teamIds, opts = {}) {
  const ticket = db.prepare('SELECT id,status FROM tickets WHERE id=? AND archived_at IS NULL').get(ticketId);
  if (!ticket) throw Object.assign(new Error('Ticket not found or archived'), { status: 404 });
  const ids = [...new Set([Number(leadId), ...(teamIds || []).map(Number)].filter(Boolean))];
  const crew = validateCrew(ids);
  const lead = crew.find(x => x.id === Number(leadId));
  if (!lead) throw Object.assign(new Error('Lead technician must be part of the crew'), { status: 400 });
  const now = localDateTimeStr();
  db.transaction(() => {
    db.prepare(`UPDATE tickets SET assigned_employee_id=?, assigned_to=?, assignment_type=?,
      vehicle_id=COALESCE(?,vehicle_id), scheduled_at=COALESCE(?,scheduled_at),
      status=CASE WHEN status='new' THEN 'assigned' ELSE status END,
      assigned_at=?, updated_at=? WHERE id=?`).run(
      lead.id, lead.name, crew.length > 1 ? 'team' : 'solo', opts.vehicle_id || null,
      opts.scheduled_at || null, now, now, ticketId
    );
    db.prepare('DELETE FROM ticket_assignees WHERE ticket_id=?').run(ticketId);
    const ins = db.prepare('INSERT INTO ticket_assignees (ticket_id,employee_id) VALUES (?,?)');
    const touch = db.prepare('UPDATE employees SET last_assigned_at=? WHERE id=?');
    for (const emp of crew) { ins.run(ticketId, emp.id); touch.run(now, emp.id); }
  })();
  appendEvent(ticketId, {
    type: 'dispatch', actor: opts.actor || { type: 'system', name: 'System' },
    from: ticket.status, to: ticket.status === 'new' ? 'assigned' : ticket.status,
    message: `Assigned to ${crew.map(x => x.name).join(', ')}`,
    payload: { lead_id: lead.id, crew_ids: crew.map(x => x.id), vehicle_id: opts.vehicle_id || null, scheduled_at: opts.scheduled_at || null },
    request_id: opts.request_id || null,
  });
  return { lead, crew, assignment_type: crew.length > 1 ? 'team' : 'solo' };
}

function kindWhere(kind, alias = 't') {
  if (kind === 'noc') return `${alias}.case_kind='noc'`;
  if (kind === 'helpdesk') return `${alias}.case_kind IN ('helpdesk','project')`;
  if (kind === 'project') return `${alias}.case_kind='project'`;
  if (kind === 'major_incident') return `${alias}.case_kind='major_incident'`;
  return '1=1';
}

function caseContext(ticketId) {
  const ticket = db.prepare(`SELECT t.*, c.name client_name, c.account_no, c.contact client_contact,
      c.address client_address, c.barangay client_barangay, c.status client_status,
      c.balance client_balance, c.next_due_date, c.last_online, p.name plan_name, p.price plan_price,
      e.name technician_name
    FROM tickets t LEFT JOIN clients c ON c.id=t.client_id
    LEFT JOIN plans p ON p.id=c.plan_id LEFT JOIN employees e ON e.id=t.assigned_employee_id
    WHERE t.id=?`).get(ticketId);
  if (!ticket) throw Object.assign(new Error('Ticket not found'), { status: 404 });
  const clientId = ticket.client_id;
  const result = {
    ticket,
    checklist: db.prepare('SELECT * FROM ticket_checklist_items WHERE ticket_id=? ORDER BY position,id').all(ticketId),
    events: db.prepare('SELECT * FROM ticket_events WHERE ticket_id=? ORDER BY id DESC LIMIT 200').all(ticketId).map(e => {
      try { e.payload = e.payload_json ? JSON.parse(e.payload_json) : null; } catch (_) { e.payload = null; }
      delete e.payload_json; return e;
    }),
    links: db.prepare(`SELECT l.*, r.ticket_no related_ticket_no, r.subject related_subject, r.status related_status
      FROM ticket_links l JOIN tickets r ON r.id=l.related_ticket_id WHERE l.ticket_id=? ORDER BY l.id DESC`).all(ticketId),
    watchers: db.prepare('SELECT id,user_id,employee_id,watcher_name,created_at FROM ticket_watchers WHERE ticket_id=? ORDER BY id').all(ticketId),
    impacts: db.prepare('SELECT * FROM ticket_impacts WHERE ticket_id=? ORDER BY id').all(ticketId),
    notifications: db.prepare('SELECT * FROM support_notifications WHERE ticket_id=? ORDER BY id DESC LIMIT 100').all(ticketId),
    required_skills: db.prepare(`SELECT s.id,s.name FROM ticket_required_skills r JOIN support_skills s ON s.id=r.skill_id WHERE r.ticket_id=? ORDER BY s.name`).all(ticketId),
    invoices: [], payments: [], recent_tickets: [], network: null,
  };
  if (clientId) {
    result.invoices = db.prepare('SELECT id,amount,status,due_date,paid_date FROM invoices WHERE client_id=? ORDER BY id DESC LIMIT 8').all(clientId);
    result.payments = db.prepare('SELECT id,amount,method,reference,date FROM payments WHERE client_id=? ORDER BY id DESC LIMIT 8').all(clientId);
    result.recent_tickets = db.prepare(`SELECT id,ticket_no,subject,status,priority,created_at,completed_at,root_cause
      FROM tickets WHERE client_id=? AND id<>? ORDER BY id DESC LIMIT 10`).all(clientId, ticketId);
    try {
      result.network = db.prepare(`SELECT c.pppoe_username, c.last_online, c.outage_event_id,
        r.name router_name, r.last_seen router_last_seen
        FROM clients c LEFT JOIN mikrotik_routers r ON r.enabled=1 WHERE c.id=? LIMIT 1`).get(clientId) || null;
      if (result.network) delete result.network.pppoe_password;
    } catch (_) {}
  }
  return result;
}

function dashboard(kind = 'helpdesk', from, to) {
  const start = /^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) ? from : localDateStr(new Date(Date.now() - 30 * 86400000));
  const end = /^\d{4}-\d{2}-\d{2}$/.test(String(to || '')) ? to : localDateStr();
  const kw = kindWhere(kind);
  const range = `date(COALESCE(t.completed_at,t.created_at)) BETWEEN ? AND ?`;
  const summary = db.prepare(`SELECT COUNT(*) total,
      SUM(t.status NOT IN ('completed','cancelled')) open,
      SUM(t.status='new') waiting,
      SUM(t.status IN ('assigned','ongoing')) active,
      SUM(t.status='completed') completed,
      SUM(t.status='cancelled') cancelled,
      SUM(t.status NOT IN ('completed','cancelled') AND t.assigned_employee_id IS NULL) unassigned,
      SUM(t.status NOT IN ('completed','cancelled') AND t.sla_due IS NOT NULL AND datetime(t.sla_due)<datetime('now','localtime')) breached,
      ROUND(AVG(CASE WHEN t.status='completed' THEN t.response_minutes END),1) avg_response_min,
      ROUND(AVG(CASE WHEN t.status='completed' THEN t.repair_minutes END),1) avg_repair_min,
      ROUND(AVG(t.rating),2) csat,
      SUM(t.rating IS NOT NULL) ratings,
      SUM(t.status='completed' AND t.completed_at IS NOT NULL AND t.sla_due IS NOT NULL) sla_total,
      SUM(t.status='completed' AND t.completed_at IS NOT NULL AND t.sla_due IS NOT NULL AND datetime(t.completed_at)<=datetime(t.sla_due)) sla_met
    FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND ${range}`).get(start, end);
  summary.sla_pct = summary.sla_total ? Math.round(summary.sla_met * 1000 / summary.sla_total) / 10 : null;
  const openWhere = `t.archived_at IS NULL AND ${kw} AND t.status NOT IN ('completed','cancelled')`;
  const shape = `SELECT t.id,t.ticket_no,t.subject,t.priority,t.status,t.stage,t.case_kind,t.sla_due,t.created_at,t.updated_at,t.completed_at,
      t.acknowledged_at,t.follow_up_at,t.follow_up_note,t.escalation_level,t.escalation_reason,t.escalated_at,
      t.qa_status,t.qa_reviewed_at,t.qa_reviewed_by,
      COALESCE((SELECT MAX(u.created_at) FROM ticket_updates u WHERE u.ticket_id=t.id),
        (SELECT MAX(ev.created_at) FROM ticket_events ev WHERE ev.ticket_id=t.id),t.updated_at,t.created_at) last_touch,
      t.assigned_employee_id,c.name client_name,e.name technician_name FROM tickets t
      LEFT JOIN clients c ON c.id=t.client_id LEFT JOIN employees e ON e.id=t.assigned_employee_id`;
  const queues = {
    unassigned: db.prepare(`${shape} WHERE ${openWhere} AND t.assigned_employee_id IS NULL ORDER BY CASE t.priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 ELSE 3 END,t.created_at LIMIT 12`).all(),
    breached: db.prepare(`${shape} WHERE ${openWhere} AND t.sla_due IS NOT NULL AND datetime(t.sla_due)<datetime('now','localtime') ORDER BY t.sla_due LIMIT 12`).all(),
    due_soon: db.prepare(`${shape} WHERE ${openWhere} AND t.sla_due BETWEEN datetime('now','localtime') AND datetime('now','localtime','+1 hour') ORDER BY t.sla_due LIMIT 12`).all(),
  };
  const readSetting = (key, fallback) => {
    try { const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key); return row && row.value != null ? row.value : fallback; }
    catch (_) { return fallback; }
  };
  const staleHours = Math.max(1, Math.min(168, Number(readSetting('support_stale_hours', 4)) || 4));
  const qaEnabled = String(readSetting('support_qa_enabled', '1')) !== '0';
  const qaWindowDays = Math.max(7, Math.min(180, Number(readSetting('support_qa_window_days', 30)) || 30));
  const staleExpr = `COALESCE((SELECT MAX(u.created_at) FROM ticket_updates u WHERE u.ticket_id=t.id),
      (SELECT MAX(ev.created_at) FROM ticket_events ev WHERE ev.ticket_id=t.id),t.updated_at,t.created_at)
      <=datetime('now','localtime','-' || ? || ' hours')`;
  const actionQueries = {
    unacknowledged: [`${openWhere} AND t.acknowledged_at IS NULL`, []],
    follow_up_due: [`${openWhere} AND t.follow_up_at IS NOT NULL AND datetime(t.follow_up_at)<=datetime('now','localtime')`, []],
    stale: [`${openWhere} AND t.status IN ('assigned','ongoing') AND ${staleExpr}`, [staleHours]],
    escalated: [`${openWhere} AND COALESCE(t.escalation_level,0)>0`, []],
    qa_pending: [`t.archived_at IS NULL AND ${kw} AND t.status='completed'
      AND date(t.completed_at)>=date('now','localtime','-' || ? || ' days')
      AND COALESCE(NULLIF(t.qa_status,''),'pending')='pending'`, [qaWindowDays]],
  };
  const actionCenter = { stale_hours: staleHours, qa_enabled: qaEnabled, qa_window_days: qaWindowDays, counts: {}, queues: {} };
  for (const [name, [where, params]] of Object.entries(actionQueries)) {
    if (name === 'qa_pending' && !qaEnabled) { actionCenter.counts[name] = 0; actionCenter.queues[name] = []; continue; }
    actionCenter.counts[name] = Number(db.prepare(`SELECT COUNT(*) c FROM tickets t WHERE ${where}`).get(...params).c) || 0;
    actionCenter.queues[name] = db.prepare(`${shape} WHERE ${where} ORDER BY CASE t.priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 ELSE 3 END,
      COALESCE(t.follow_up_at,t.sla_due,t.completed_at,t.updated_at,t.created_at) LIMIT 12`).all(...params);
  }
  const rootCauses = db.prepare(`SELECT COALESCE(NULLIF(TRIM(t.root_cause),''),'Unclassified') root_cause,COUNT(*) count
    FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND ${range} AND t.status='completed'
    GROUP BY root_cause ORDER BY count DESC LIMIT 10`).all(start, end);
  const repeats = db.prepare(`SELECT c.id,c.name,COUNT(*) count,MAX(t.created_at) latest
    FROM tickets t JOIN clients c ON c.id=t.client_id
    WHERE t.archived_at IS NULL AND ${kw} AND t.created_at>=datetime('now','localtime','-30 days')
    GROUP BY c.id HAVING COUNT(*)>=2 ORDER BY count DESC,latest DESC LIMIT 10`).all();
  const notifications = db.prepare(`SELECT status,COUNT(*) count FROM support_notifications
    WHERE date(created_at) BETWEEN ? AND ? GROUP BY status`).all(start, end);
  const quality = db.prepare(`SELECT COUNT(*) completed,
      SUM(COALESCE(NULLIF(TRIM(t.root_cause),''),'')='') missing_root_cause,
      SUM(COALESCE(NULLIF(TRIM(t.resolution),''),'')='') missing_resolution,
      SUM(t.site_verified=1) gps_verified,
      SUM(t.site_verified=0) gps_unverified,
      SUM(t.site_verified IS NULL) gps_unknown,
      SUM(t.rating IS NOT NULL) rated,
      SUM(t.rating IS NULL AND t.rating_requested_at IS NOT NULL) awaiting_rating,
      SUM(t.rating IS NULL AND t.rating_requested_at IS NULL) never_asked
    FROM tickets t WHERE t.archived_at IS NULL AND ${kw} AND ${range} AND t.status='completed'`).get(start, end);
  for (const key of Object.keys(quality)) quality[key] = Number(quality[key]) || 0;
  quality.root_cause_pct = quality.completed
    ? Math.round((quality.completed - quality.missing_root_cause) * 1000 / quality.completed) / 10 : null;
  quality.resolution_pct = quality.completed
    ? Math.round((quality.completed - quality.missing_resolution) * 1000 / quality.completed) / 10 : null;
  quality.gps_pct = quality.completed
    ? Math.round(quality.gps_verified * 1000 / quality.completed) / 10 : null;
  quality.rating_pct = quality.completed
    ? Math.round(quality.rated * 1000 / quality.completed) / 10 : null;
  quality.backlog = db.prepare(`SELECT t.id,t.ticket_no,t.subject,t.completed_at,t.resolution,
      c.name client_name,e.name technician_name
    FROM tickets t LEFT JOIN clients c ON c.id=t.client_id
    LEFT JOIN employees e ON e.id=t.assigned_employee_id
    WHERE t.archived_at IS NULL AND ${kw} AND ${range} AND t.status='completed'
      AND COALESCE(NULLIF(TRIM(t.root_cause),''),'')=''
    ORDER BY t.completed_at DESC,t.id DESC LIMIT 15`).all(start, end);
  quality.resolution_backlog = db.prepare(`SELECT t.id,t.ticket_no,t.subject,t.completed_at,
      c.name client_name,e.name technician_name
    FROM tickets t LEFT JOIN clients c ON c.id=t.client_id
    LEFT JOIN employees e ON e.id=t.assigned_employee_id
    WHERE t.archived_at IS NULL AND ${kw} AND ${range} AND t.status='completed'
      AND COALESCE(NULLIF(TRIM(t.resolution),''),'')=''
    ORDER BY t.completed_at DESC,t.id DESC LIMIT 15`).all(start, end);
  // SMS ratings only match replies to jobs completed in the last 14 days. Older jobs remain
  // counted as historical "never asked", but are intentionally not offered as send actions.
  quality.rating_backlog = db.prepare(`SELECT t.id,t.ticket_no,t.subject,t.completed_at,
      c.name client_name,c.contact
    FROM tickets t JOIN clients c ON c.id=t.client_id
    WHERE t.archived_at IS NULL AND ${kw} AND ${range} AND t.status='completed'
      AND t.rating IS NULL AND t.rating_requested_at IS NULL
      AND datetime(t.completed_at)>=datetime('now','localtime','-14 days')
      AND c.contact IS NOT NULL AND TRIM(c.contact)<>''
    ORDER BY t.completed_at DESC,t.id DESC LIMIT 15`).all(start, end);
  return { kind, from: start, to: end, summary, queues, action_center: actionCenter, root_causes: rootCauses,
    repeat_customers: repeats, notifications, data_quality: quality };
}

function addNotification({ ticket_id, channel = 'sms', recipient, recipient_name, category = 'support', message, created_by = 'System' }) {
  const body = String(message || '').trim();
  if (!body) throw Object.assign(new Error('Message is required'), { status: 400 });
  if (body.length > 640) throw Object.assign(new Error('Message is limited to 640 characters'), { status: 400 });
  const out = db.prepare(`INSERT INTO support_notifications
    (ticket_id,channel,recipient,recipient_name,category,message,status,created_by)
    VALUES (?,?,?,?,?,?,'queued',?)`).run(ticket_id || null, channel, recipient || null, recipient_name || null, category, body, created_by);
  return out.lastInsertRowid;
}

function deliverNotification(id) {
  const row = db.prepare('SELECT * FROM support_notifications WHERE id=?').get(id);
  if (!row) throw Object.assign(new Error('Notification not found'), { status: 404 });
  if (row.channel !== 'sms') throw Object.assign(new Error('Only SMS delivery is currently configured'), { status: 400 });
  const sms = require('./sms');
  const attempt = (row.attempts || 0) + 1;
  const result = sms.enqueueSMS({
    number: row.recipient, message: row.message, type: 'support', category: row.category,
    key: `support-notification:${id}:attempt:${attempt}`,
  });
  const accepted = result && (result.ok || result.duplicate);
  const status = accepted ? 'queued' : (result && result.skipped ? 'undeliverable' : 'failed');
  db.prepare(`UPDATE support_notifications SET status=?,outbox_id=?,attempts=?,last_error=?,updated_at=? WHERE id=?`)
    .run(status, result && (result.id || result.of) || null, attempt, result && result.error || null, localDateTimeStr(), id);
  return { ...result, notification_id: id, status };
}

initSchema();

module.exports = {
  CASE_KINDS, IMPACTS, URGENCIES, LINK_TYPES,
  initSchema, actorFromRequest, appendEvent, classifySource, ensureChecklist,
  validateCrew, assignTicket, kindWhere, caseContext, dashboard,
  addNotification, deliverNotification,
};
