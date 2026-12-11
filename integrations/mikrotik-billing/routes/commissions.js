'use strict';
// Commission / incentive tracking for new-client acquisition.
// Two flat-amount roles per client (both configurable in settings):
//   • agent     — the referrer/sales agent who brought the client
//   • installer — the employee who installed/activated the client
// Earned on client activation; a separate ledger tracks earned → paid per employee.
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { localDateStr, localDateTimeStr } = require('../lib/dates');

const n = v => (v == null || v === '') ? null : v;

// ── Schema (idempotent) ─────────────────────────────────────────────────────────
try { db.exec('ALTER TABLE clients ADD COLUMN agent_id INTEGER'); } catch (_) {}
try { db.exec('ALTER TABLE clients ADD COLUMN installer_id INTEGER'); } catch (_) {}
try { db.exec('ALTER TABLE clients ADD COLUMN agent_name TEXT'); } catch (_) {}   // external (non-employee) agent
db.exec(`CREATE TABLE IF NOT EXISTS commissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER,
  employee_id INTEGER,
  role TEXT NOT NULL,                       -- 'agent' | 'installer'
  amount REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'earned',    -- 'earned' | 'paid'
  earned_at TEXT DEFAULT (datetime('now','localtime')),
  paid_at TEXT, paid_by TEXT, method TEXT, notes TEXT
)`);
// External agent payees have no employee_id — their name is stored here instead.
try { db.exec('ALTER TABLE commissions ADD COLUMN payee_name TEXT'); } catch (_) {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_commissions_emp ON commissions(employee_id, status)'); } catch (_) {}

/* ── Installer teams ──────────────────────────────────────────────────────────────
 * A team earns installation commission as ONE pool; the leader then splits it to members.
 * The chosen model (their words): "Team earns as one, split by leader."
 *
 * A team install writes a POOL commission — team_id set, employee_id NULL, payee_name = the
 * team's name — so the money is owed to the TEAM, not a person. Distribution converts that pool
 * into member rows that sum to exactly the pool amount, and flips the pool's status to
 * 'distributed' (a terminal state that is neither owed nor paid). Net owed is unchanged by a
 * split: the pool leaves the owed bucket as the member rows enter it, same total, so the books
 * — and the payout voucher — can never drift. Commissions do not post to the journal, so no
 * ledger entry is affected either way. */
db.exec(`CREATE TABLE IF NOT EXISTS installer_teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  leader_id INTEGER,                        -- employee who splits the pool
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now','localtime'))
)`);
// Which team an installer belongs to (one at a time), and which team did a client's install.
try { db.exec('ALTER TABLE employees ADD COLUMN installer_team_id INTEGER'); } catch (_) {}
try { db.exec('ALTER TABLE clients ADD COLUMN installer_team_id INTEGER'); } catch (_) {}
// A commission may belong to a team pool instead of an individual.
try { db.exec('ALTER TABLE commissions ADD COLUMN team_id INTEGER'); } catch (_) {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_commissions_team ON commissions(team_id, status)'); } catch (_) {}

/* ── Vendo install commissions ──────────────────────────────────────────────────
 * The installer who puts a coin/vendo machine in the field earns a one-time flat commission,
 * exactly like the subscriber installer — NOT the reseller's ongoing 30% revenue share (that
 * lives in the vendo module). A commission row for a vendo install has vendo_id set instead of
 * client_id; keying by the machine's own id (not its MAC) means it works before Kitifi ever
 * assigns a MAC. Installer attribution lives on the machine (vendo_machines.installer_id /
 * installer_team_id) and, like clients, a team install writes a pool the leader splits. */
try { db.exec('ALTER TABLE commissions ADD COLUMN vendo_id INTEGER'); } catch (_) {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_commissions_vendo ON commissions(vendo_id)'); } catch (_) {}
try { db.exec('ALTER TABLE vendo_machines ADD COLUMN installer_id INTEGER'); } catch (_) {}
try { db.exec('ALTER TABLE vendo_machines ADD COLUMN installer_team_id INTEGER'); } catch (_) {}

const setting = (k, d) => { try { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return (r && r.value != null && r.value !== '') ? r.value : d; } catch (_) { return d; } };
const AMT_KEY = { agent: 'commission_agent_amount', installer: 'commission_installer_amount', vendo: 'commission_vendo_amount' };
const roleAmount = which => parseFloat(setting(AMT_KEY[which] || AMT_KEY.installer, '0')) || 0;

// Create earned commissions for a client's agent/installer — once per client+role.
// Called on client create/activate. Amount = the configured flat amount at that time.
// The agent may be an EMPLOYEE (agent_id) or an EXTERNAL person (agent_name); the installer
// is always an employee. Skips a role whose amount is 0 or that already has a commission.
function generateClientCommissions(clientId, { agent_id, agent_name, installer_id, installer_team_id } = {}) {
  try {
    // The installer commission goes to a TEAM POOL when a team is set (team earns as one),
    // otherwise to the individual installer. A team install writes team_id + the team's name as
    // payee, no employee_id — the leader splits it later.
    const teamId = installer_team_id ? +installer_team_id : null;
    const team = teamId ? db.prepare('SELECT name FROM installer_teams WHERE id=?').get(teamId) : null;
    // [role, employee_id, payee_name, team_id]
    const roles = [
      ['agent', agent_id || null, agent_id ? null : (agent_name && String(agent_name).trim()) || null, null],
      team
        ? ['installer', null, team.name, teamId]
        : ['installer', installer_id || null, null, null],
    ];
    const exists = db.prepare("SELECT 1 FROM commissions WHERE client_id=? AND role=? LIMIT 1");
    const ins = db.prepare("INSERT INTO commissions (client_id, employee_id, payee_name, role, amount, status, earned_at, team_id) VALUES (?,?,?,?,?,'earned',?,?)");
    let created = 0;
    for (const [role, empId, payee, tId] of roles) {
      if (!empId && !payee) continue;            // nobody assigned for this role
      if (exists.get(clientId, role)) continue;  // already earned for this client+role
      const amt = roleAmount(role);
      if (!(amt > 0)) continue;
      ins.run(clientId, empId, payee, role, amt, localDateTimeStr(), tId);
      created++;
    }
    return created;
  } catch (_) { return 0; }
}
router.generateClientCommissions = generateClientCommissions;

// Create the one-time installer commission for a vendo machine — once per machine. Mirrors the
// client installer role: a team install writes a POOL (team_id + team name as payee, no
// employee_id) the leader splits later; a solo install pays the individual. Amount = the
// configured flat vendo amount at install time. No-op if nobody is assigned, the amount is 0, or
// this machine already earned it. Uses role 'installer' with vendo_id set (client_id NULL).
function generateVendoCommission(vendoId, { installer_id, installer_team_id } = {}) {
  try {
    if (!vendoId) return 0;
    if (db.prepare("SELECT 1 FROM commissions WHERE vendo_id=? AND role='installer' LIMIT 1").get(vendoId)) return 0;   // already earned
    const amt = roleAmount('vendo');
    if (!(amt > 0)) return 0;
    const teamId = installer_team_id ? +installer_team_id : null;
    const team = teamId ? db.prepare('SELECT name FROM installer_teams WHERE id=?').get(teamId) : null;
    const empId = team ? null : (installer_id ? +installer_id : null);
    const payee = team ? team.name : null;
    if (!empId && !payee) return 0;   // nobody assigned
    db.prepare("INSERT INTO commissions (vendo_id, employee_id, payee_name, role, amount, status, earned_at, team_id, notes) VALUES (?,?,?,?,?,'earned',?,?,?)")
      .run(vendoId, empId, payee, 'installer', amt, localDateTimeStr(), team ? teamId : null, 'Vendo machine install');
    return 1;
  } catch (_) { return 0; }
}
router.generateVendoCommission = generateVendoCommission;

// ── Settings ─────────────────────────────────────────────────────────────────────
router.get('/settings', (req, res) => {
  res.json({ agent_amount: roleAmount('agent'), installer_amount: roleAmount('installer'), vendo_amount: roleAmount('vendo') });
});
router.post('/settings', (req, res) => {
  try {
    const b = req.body || {};
    const set = (k, v) => db.prepare("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, String(parseFloat(v) || 0));
    if (b.agent_amount !== undefined) set('commission_agent_amount', b.agent_amount);
    if (b.installer_amount !== undefined) set('commission_installer_amount', b.installer_amount);
    if (b.vendo_amount !== undefined) set('commission_vendo_amount', b.vendo_amount);
    res.json({ ok: true, agent_amount: roleAmount('agent'), installer_amount: roleAmount('installer'), vendo_amount: roleAmount('vendo') });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Employees for the agent/installer pickers.
router.get('/employees', (req, res) => {
  try { res.json(db.prepare("SELECT id, name, position FROM employees WHERE COALESCE(status,'active')='active' ORDER BY name COLLATE NOCASE").all()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Ledger list + summary ─────────────────────────────────────────────────────────
router.get('/', (req, res) => {
  try {
    const { status, employee_id, month } = req.query;
    const cond = [], p = [];
    if (status) { cond.push('c.status=?'); p.push(status); }
    if (employee_id) { cond.push('c.employee_id=?'); p.push(employee_id); }
    if (month) { cond.push("strftime('%Y-%m',c.earned_at)=?"); p.push(month); }
    const where = cond.length ? ' WHERE ' + cond.join(' AND ') : '';
    res.json(db.prepare(`
      SELECT c.*, COALESCE(e.name, c.payee_name) AS employee_name,
        CASE WHEN c.employee_id IS NULL THEN 1 ELSE 0 END AS is_external,
        cl.name AS client_name, cl.account_no,
        vm.name AS vendo_name,
        CASE WHEN c.vendo_id IS NOT NULL THEN 'vendo' ELSE 'client' END AS source,
        COALESCE(cl.name, vm.name) AS source_name
      FROM commissions c
      LEFT JOIN employees e ON c.employee_id=e.id
      LEFT JOIN clients cl ON c.client_id=cl.id
      LEFT JOIN vendo_machines vm ON c.vendo_id=vm.id
      ${where} ORDER BY c.id DESC`).all(...p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/summary', (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT c.employee_id AS employee_id,
        COALESCE(e.name, c.payee_name, '—') AS employee_name,
        CASE WHEN c.employee_id IS NULL THEN 1 ELSE 0 END AS is_external,
        c.payee_name AS payee_name,
        -- 'distributed' pool rows are superseded by member shares; they are neither owed nor paid.
        COALESCE(SUM(CASE WHEN c.status IN ('earned','paid') THEN c.amount ELSE 0 END),0) AS earned,
        COALESCE(SUM(CASE WHEN c.status='paid' THEN c.amount ELSE 0 END),0) AS paid,
        COUNT(CASE WHEN c.status<>'distributed' THEN 1 END) AS jobs,
        COALESCE(SUM(CASE WHEN c.role='agent' THEN c.amount ELSE 0 END),0) AS agent_earned,
        COALESCE(SUM(CASE WHEN c.role='installer' THEN c.amount ELSE 0 END),0) AS installer_earned,
        -- how many distinct subscribers vs vendo machines this payee is credited for
        COUNT(DISTINCT CASE WHEN c.status<>'distributed' THEN c.client_id END) AS sub_jobs,
        COUNT(DISTINCT CASE WHEN c.status<>'distributed' THEN c.vendo_id END) AS vendo_jobs
      FROM commissions c LEFT JOIN employees e ON c.employee_id=e.id
      GROUP BY COALESCE('e'||c.employee_id, 'x'||c.payee_name) ORDER BY (earned - paid) DESC`).all()
      .map(r => ({ ...r, owed: +(r.earned - r.paid).toFixed(2) }));
    const totals = rows.reduce((a, r) => ({ earned: a.earned + r.earned, paid: a.paid + r.paid, owed: a.owed + r.owed }), { earned: 0, paid: 0, owed: 0 });
    res.json({ rows, totals });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Drill-down for ONE payee: the exact subscribers and vendo machines they are credited for, so an
// operator can see "what did this person actually install." Identify by employee_id OR payee_name
// (external agents / team pools have no employee_id). Distributed pool rows are excluded.
router.get('/breakdown', (req, res) => {
  try {
    const { employee_id, payee_name } = req.query;
    if (!employee_id && !payee_name) return res.status(400).json({ error: 'employee_id or payee_name required' });
    const key = employee_id ? 'c.employee_id=?' : 'c.payee_name=? AND c.employee_id IS NULL';
    const arg = employee_id ? +employee_id : payee_name;
    const subs = db.prepare(`SELECT c.id, c.role, c.amount, c.status, c.earned_at, c.paid_at,
        cl.name AS name, cl.account_no
      FROM commissions c JOIN clients cl ON c.client_id=cl.id
      WHERE ${key} AND c.client_id IS NOT NULL AND c.status<>'distributed' ORDER BY c.earned_at DESC`).all(arg);
    const vendos = db.prepare(`SELECT c.id, c.amount, c.status, c.earned_at, c.paid_at,
        vm.name AS name, vm.group_name, vm.mac
      FROM commissions c JOIN vendo_machines vm ON c.vendo_id=vm.id
      WHERE ${key} AND c.vendo_id IS NOT NULL AND c.status<>'distributed' ORDER BY c.earned_at DESC`).all(arg);
    const sum = a => +a.reduce((s, r) => s + r.amount, 0).toFixed(2);
    res.json({
      subs, vendos,
      sub_count: subs.length, vendo_count: vendos.length,
      sub_earned: sum(subs), vendo_earned: sum(vendos),
      owed: +([...subs, ...vendos].filter(r => r.status === 'earned').reduce((s, r) => s + r.amount, 0)).toFixed(2),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Manually add a commission (e.g. an ad-hoc incentive).
router.post('/', (req, res) => {
  try {
    const b = req.body || {};
    const payee = (b.payee_name && String(b.payee_name).trim()) || null;
    if (!b.employee_id && !payee) return res.status(400).json({ error: 'Pick an employee or enter an agent name' });
    if (!(+b.amount > 0)) return res.status(400).json({ error: 'Amount must be positive' });
    const r = db.prepare("INSERT INTO commissions (client_id, employee_id, payee_name, role, amount, status, earned_at, notes) VALUES (?,?,?,?,?,'earned',?,?)")
      .run(n(b.client_id), b.employee_id ? +b.employee_id : null, b.employee_id ? null : payee, b.role === 'agent' ? 'agent' : (b.role === 'installer' ? 'installer' : 'bonus'), +b.amount, localDateTimeStr(), n(b.notes));
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Pay a single commission, or all of an employee's outstanding (?employee_id=).
router.post('/pay', (req, res) => {
  try {
    const who = (req.user && req.user.username) || 'Admin';
    const b = req.body || {};
    const now = localDateTimeStr();
    if (b.employee_id) {
      const r = db.prepare("UPDATE commissions SET status='paid', paid_at=?, paid_by=?, method=? WHERE employee_id=? AND status='earned'")
        .run(now, who, n(b.method), b.employee_id);
      return res.json({ ok: true, paid: r.changes });
    }
    if (b.payee_name) {   // external agent (no employee_id)
      const r = db.prepare("UPDATE commissions SET status='paid', paid_at=?, paid_by=?, method=? WHERE payee_name=? AND employee_id IS NULL AND status='earned'")
        .run(now, who, n(b.method), b.payee_name);
      return res.json({ ok: true, paid: r.changes });
    }
    if (!b.id) return res.status(400).json({ error: 'id, employee_id or payee_name required' });
    db.prepare("UPDATE commissions SET status='paid', paid_at=?, paid_by=?, method=? WHERE id=?").run(now, who, n(b.method), b.id);
    res.json({ ok: true, paid: 1 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Pay EVERY outstanding commission in one run. Returns a per-payee breakdown for a payout voucher.
router.post('/pay-all', (req, res) => {
  try {
    const who = (req.user && req.user.username) || 'Admin';
    const method = n((req.body || {}).method);
    const now = localDateTimeStr();
    const payees = db.prepare(`SELECT COALESCE(e.name, c.payee_name, '—') AS name,
        CASE WHEN c.employee_id IS NULL THEN 1 ELSE 0 END AS is_external,
        COUNT(*) AS jobs, COALESCE(SUM(c.amount),0) AS amount
      FROM commissions c LEFT JOIN employees e ON e.id=c.employee_id WHERE c.status='earned'
      GROUP BY COALESCE('e'||c.employee_id,'x'||c.payee_name) ORDER BY amount DESC`).all();
    const info = db.prepare("UPDATE commissions SET status='paid', paid_at=?, paid_by=?, method=? WHERE status='earned'").run(now, who, method);
    res.json({ ok: true, paid: info.changes, total: +payees.reduce((s, r) => s + r.amount, 0).toFixed(2), payees, paid_at: now });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Leaderboard — agents/installers ranked by activations + earnings for a period (month|year|all).
router.get('/leaderboard', (req, res) => {
  try {
    const period = req.query.period || 'month';
    const where = period === 'month' ? "WHERE strftime('%Y-%m', c.earned_at)=strftime('%Y-%m','now','localtime')"
                : period === 'year'  ? "WHERE strftime('%Y', c.earned_at)=strftime('%Y','now','localtime')" : '';
    const rows = db.prepare(`SELECT COALESCE(e.name, c.payee_name, '—') AS name,
        CASE WHEN c.employee_id IS NULL THEN 1 ELSE 0 END AS is_external,
        COUNT(DISTINCT c.client_id) AS activations,
        COUNT(DISTINCT c.vendo_id) AS vendo_activations,
        COUNT(CASE WHEN c.status<>'distributed' THEN 1 END) AS jobs,
        COALESCE(SUM(CASE WHEN c.status IN ('earned','paid') THEN c.amount ELSE 0 END),0) AS earned,
        COALESCE(SUM(CASE WHEN c.status='paid' THEN c.amount ELSE 0 END),0) AS paid
      FROM commissions c LEFT JOIN employees e ON e.id=c.employee_id ${where}
      GROUP BY COALESCE('e'||c.employee_id,'x'||c.payee_name) ORDER BY earned DESC, activations DESC LIMIT 50`).all();
    res.json({ period, rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Un-pay (revert to earned).
router.post('/:id/unpay', (req, res) => {
  try { db.prepare("UPDATE commissions SET status='earned', paid_at=NULL, paid_by=NULL, method=NULL WHERE id=?").run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/:id', (req, res) => {
  try { db.prepare('DELETE FROM commissions WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Installer teams: CRUD ─────────────────────────────────────────────────────────
// A team with its leader, member list, and what it is currently owed as a pool.
router.get('/teams', (req, res) => {
  try {
    const teams = db.prepare(`SELECT t.*, l.name AS leader_name,
        (SELECT COUNT(*) FROM employees e WHERE e.installer_team_id=t.id) AS members,
        (SELECT COALESCE(SUM(c.amount),0) FROM commissions c WHERE c.team_id=t.id AND c.status='earned') AS pool_owed,
        (SELECT COUNT(*) FROM commissions c WHERE c.team_id=t.id AND c.status='earned') AS pool_jobs
      FROM installer_teams t LEFT JOIN employees l ON l.id=t.leader_id
      ORDER BY t.active DESC, t.name COLLATE NOCASE`).all();
    for (const t of teams) t.member_list = db.prepare("SELECT id,name,position FROM employees WHERE installer_team_id=? ORDER BY name COLLATE NOCASE").all(t.id);
    res.json(teams);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/teams', (req, res) => {
  try {
    const b = req.body || {};
    const name = (b.name && String(b.name).trim());
    if (!name) return res.status(400).json({ error: 'Team name is required' });
    const r = db.prepare('INSERT INTO installer_teams (name, leader_id) VALUES (?,?)').run(name, n(b.leader_id) ? +b.leader_id : null);
    // A leader is a member of their own team by default.
    if (b.leader_id) db.prepare('UPDATE employees SET installer_team_id=? WHERE id=?').run(r.lastInsertRowid, +b.leader_id);
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/teams/:id', (req, res) => {
  try {
    const b = req.body || {};
    const t = db.prepare('SELECT id FROM installer_teams WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Team not found' });
    if (b.name !== undefined) db.prepare('UPDATE installer_teams SET name=? WHERE id=?').run(String(b.name).trim(), t.id);
    if (b.leader_id !== undefined) {
      db.prepare('UPDATE installer_teams SET leader_id=? WHERE id=?').run(n(b.leader_id) ? +b.leader_id : null, t.id);
      if (b.leader_id) db.prepare('UPDATE employees SET installer_team_id=? WHERE id=?').run(t.id, +b.leader_id);
    }
    if (b.active !== undefined) db.prepare('UPDATE installer_teams SET active=? WHERE id=?').run(b.active ? 1 : 0, t.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Set a team's members outright (the full list of employee ids). Anyone dropped is un-teamed;
// a member's pool history stays with the team, so re-teaming never loses money owed.
router.post('/teams/:id/members', (req, res) => {
  try {
    const t = db.prepare('SELECT id FROM installer_teams WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Team not found' });
    const ids = (req.body && Array.isArray(req.body.member_ids)) ? req.body.member_ids.map(Number).filter(Boolean) : [];
    db.transaction(() => {
      db.prepare('UPDATE employees SET installer_team_id=NULL WHERE installer_team_id=?').run(t.id);   // clear current
      const add = db.prepare('UPDATE employees SET installer_team_id=? WHERE id=?');
      for (const id of ids) add.run(t.id, id);
    })();
    res.json({ ok: true, members: ids.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Distribute a team's pool to its members ───────────────────────────────────────
// splits: [{ employee_id, amount }]. They must sum to EXACTLY the team's earned pool — the
// whole point of "team earns as one, split by leader" is that the leader decides the shares but
// the total cannot change. The pool rows flip to 'distributed'; member rows are created 'earned'
// and get paid like any other commission.
router.post('/teams/:id/distribute', (req, res) => {
  try {
    const t = db.prepare('SELECT * FROM installer_teams WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Team not found' });
    const pool = db.prepare("SELECT id, amount FROM commissions WHERE team_id=? AND status='earned'").all(t.id);
    const poolTotal = +(pool.reduce((s, r) => s + r.amount, 0)).toFixed(2);
    if (poolTotal <= 0) return res.status(400).json({ error: 'This team has no undistributed pool to split.' });
    const splits = (req.body && Array.isArray(req.body.splits) ? req.body.splits : [])
      .map(s => ({ employee_id: +s.employee_id, amount: +(+s.amount).toFixed(2) }))
      .filter(s => s.employee_id && s.amount > 0);
    if (!splits.length) return res.status(400).json({ error: 'Enter at least one member share.' });
    const splitTotal = +(splits.reduce((s, x) => s + x.amount, 0)).toFixed(2);
    if (Math.abs(splitTotal - poolTotal) > 0.01) {
      return res.status(400).json({ error: `Shares must total the pool exactly: ₱${poolTotal.toFixed(2)}, you entered ₱${splitTotal.toFixed(2)}.` });
    }
    // Every share must go to a member of this team — you cannot pay a stranger from the pool.
    const memberSet = new Set(db.prepare('SELECT id FROM employees WHERE installer_team_id=?').all(t.id).map(r => r.id));
    for (const s of splits) if (!memberSet.has(s.employee_id)) return res.status(400).json({ error: 'A share is assigned to someone not on this team.' });
    const who = (req.user && req.user.username) || 'Admin';
    const now = localDateTimeStr();
    const out = db.transaction(() => {
      const mark = db.prepare("UPDATE commissions SET status='distributed', notes=COALESCE(notes,'')||' [distributed "+now+"]' WHERE id=?");
      for (const p of pool) mark.run(p.id);
      const ins = db.prepare("INSERT INTO commissions (employee_id, role, amount, status, earned_at, team_id, notes) VALUES (?,?,?,'earned',?,?,?)");
      for (const s of splits) ins.run(s.employee_id, 'installer', s.amount, now, t.id, 'Share of ' + t.name + ' pool');
      return { pool: poolTotal, members: splits.length, poolRows: pool.length };
    })();
    res.json({ ok: true, ...out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Summary rolled up BY TEAM ─────────────────────────────────────────────────────
// The team pool (undistributed) as one line, plus each member's own earned/paid. Distributed
// pool rows are excluded from both — they have been superseded by member shares.
router.get('/by-team', (req, res) => {
  try {
    const teams = db.prepare('SELECT id, name, leader_id, active FROM installer_teams ORDER BY active DESC, name COLLATE NOCASE').all();
    const rows = teams.map(t => {
      const pool = db.prepare("SELECT COALESCE(SUM(amount),0) s, COUNT(*) n FROM commissions WHERE team_id=? AND status='earned' AND employee_id IS NULL").get(t.id);
      const members = db.prepare(`SELECT e.id, e.name,
          COALESCE(SUM(CASE WHEN c.status IN ('earned','paid') THEN c.amount ELSE 0 END),0) earned,
          COALESCE(SUM(CASE WHEN c.status='paid' THEN c.amount ELSE 0 END),0) paid
        FROM employees e LEFT JOIN commissions c ON c.employee_id=e.id AND c.team_id=?
        WHERE e.installer_team_id=? GROUP BY e.id ORDER BY e.name COLLATE NOCASE`).all(t.id, t.id);
      const memberOwed = members.reduce((a, m) => a + (m.earned - m.paid), 0);
      return { ...t, pool_owed: +pool.s.toFixed(2), pool_jobs: pool.n, members, member_owed: +memberOwed.toFixed(2) };
    });
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
