'use strict';

// Durable handoff from subscriber onboarding to the field employee who activates
// the PPPoE account. Credentials remain encrypted on clients; this table stores
// only assignment and workflow state so there is never a second password copy.
const db = require('../db/database');
const { localDateTimeStr } = require('./dates');
const { reveal } = require('./secretbox');

function ensureSchema() {
  db.exec(`CREATE TABLE IF NOT EXISTS client_activation_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL UNIQUE REFERENCES clients(id) ON DELETE CASCADE,
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    assigned_via TEXT NOT NULL DEFAULT 'installer',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    viewed_at TEXT,
    completed_at TEXT,
    completion_note TEXT
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_client_activation_employee
             ON client_activation_tasks(employee_id,status,created_at DESC)`);
}

ensureSchema();

function activeEmployee(id) {
  if (!id) return null;
  return db.prepare("SELECT id,name FROM employees WHERE id=? AND COALESCE(status,'active')='active'").get(+id) || null;
}

function resolveAssignee({ installer_id, installer_team_id } = {}) {
  if (installer_team_id) {
    const team = db.prepare(`SELECT t.id AS team_id,t.name AS team_name,e.id,e.name
      FROM installer_teams t LEFT JOIN employees e ON e.id=t.leader_id
      WHERE t.id=? AND t.active=1 AND COALESCE(e.status,'active')='active'`).get(+installer_team_id);
    if (team && team.id) return { employee_id: team.id, employee_name: team.name, assigned_via: 'team_leader', team_id: team.team_id, team_name: team.team_name };
    return null;
  }
  const employee = activeEmployee(installer_id);
  return employee ? { employee_id: employee.id, employee_name: employee.name, assigned_via: 'installer' } : null;
}

function queue(clientId, assignment) {
  const assignee = resolveAssignee(assignment);
  if (!assignee) return { queued: false, reason: assignment && assignment.installer_team_id ? 'Installer team has no active leader.' : 'No active activation employee selected.' };
  const now = localDateTimeStr();
  db.prepare(`INSERT INTO client_activation_tasks (client_id,employee_id,assigned_via,status,created_at)
    VALUES (?,?,?,'pending',?)
    ON CONFLICT(client_id) DO UPDATE SET
      employee_id=excluded.employee_id,
      assigned_via=excluded.assigned_via,
      status=CASE WHEN client_activation_tasks.status='completed' THEN client_activation_tasks.status ELSE 'pending' END`).run(
    +clientId, assignee.employee_id, assignee.assigned_via, now
  );
  const task = db.prepare('SELECT id,status,created_at FROM client_activation_tasks WHERE client_id=?').get(+clientId);
  // Wake an installed Employee App without putting credentials in the OS-level
  // notification. The durable in-app task remains the source of truth if push is unavailable.
  try {
    const client = db.prepare('SELECT name FROM clients WHERE id=?').get(+clientId);
    require('./webpush').notifyEmployee(assignee.employee_id, {
      title: 'New PPPoE activation',
      body: `${client && client.name ? client.name : 'New client'} is ready. Open My Jobs for the account details.`,
      url: '/employee',
      tag: `client-activation-${task.id}`,
    });
  } catch (_) {}
  return { queued: true, task_id: task.id, status: task.status, employee_id: assignee.employee_id, employee_name: assignee.employee_name, assigned_via: assignee.assigned_via, created_at: task.created_at };
}

function listForEmployee(employeeId) {
  const rows = db.prepare(`SELECT a.id,a.client_id,a.status,a.assigned_via,a.created_at,a.viewed_at,
      c.name AS client_name,c.account_no,c.contact,c.address,c.barangay,c.install_date,
      c.pppoe_username,c.pppoe_password,p.name AS plan_name
    FROM client_activation_tasks a
    JOIN clients c ON c.id=a.client_id
    LEFT JOIN plans p ON p.id=c.plan_id
    WHERE a.employee_id=? AND a.status='pending'
    ORDER BY a.created_at ASC,a.id ASC`).all(+employeeId);
  if (rows.length) {
    const now = localDateTimeStr();
    db.prepare("UPDATE client_activation_tasks SET viewed_at=COALESCE(viewed_at,?) WHERE employee_id=? AND status='pending'").run(now, +employeeId);
  }
  return rows.map(row => ({
    ...row,
    pppoe_password: reveal(row.pppoe_password || ''),
  }));
}

function complete(employeeId, taskId, note) {
  const task = db.prepare('SELECT id,status FROM client_activation_tasks WHERE id=? AND employee_id=?').get(+taskId, +employeeId);
  if (!task) return null;
  if (task.status === 'completed') return { id: task.id, status: task.status, already_completed: true };
  const completedAt = localDateTimeStr();
  db.prepare(`UPDATE client_activation_tasks SET status='completed',completed_at=?,completion_note=?
    WHERE id=? AND employee_id=? AND status='pending'`).run(completedAt, note || null, +taskId, +employeeId);
  return { id: task.id, status: 'completed', completed_at: completedAt, already_completed: false };
}

module.exports = { ensureSchema, resolveAssignee, queue, listForEmployee, complete };
