'use strict';
/**
 * Role/group access control.
 * A "group" is a named role with a set of allowed modules. Staff users reference
 * a group by name (users.role). One group can be flagged is_admin (full access).
 * A global middleware maps each /api/<segment> to a module and blocks groups that
 * don't include it. Admin groups bypass; unknown/utility segments are always open.
 */
const db = require('../db/database');

// Catalog of modules (keys match the frontend nav data-page)
const MODULES = [
  { key: 'dashboard',    label: 'Dashboard' },
  { key: 'analytics',    label: 'Analytics' },
  { key: 'clients',      label: 'Clients' },
  { key: 'plans',        label: 'Plans' },
  { key: 'invoices',     label: 'Invoices & Payments' },
  { key: 'pos',          label: 'POS' },
  // No 'expenses' key: expense endpoints live under /api/accounting, so a separate
  // toggle would be a lie — it granted nothing server-side. Gate expenses via 'accounting'.
  { key: 'accounting',   label: 'Accounting (incl. Expenses)' },
  { key: 'payroll',      label: 'Payroll' },
  { key: 'partners',     label: 'Partners' },
  { key: 'inventory',    label: 'Inventory' },
  { key: 'vendo',        label: 'Vendo' },
  { key: 'olt',          label: 'OLT Management' },
  { key: 'olt_config',   label: 'OLT Device Configuration' },
  { key: 'fiber',        label: 'Fiber Plant / Map' },
  { key: 'tickets',      label: 'Support Tickets' },
  { key: 'mikrotik',     label: 'MikroTik' },
  { key: 'scheduler',    label: 'Scheduler' },
  { key: 'sms',          label: 'SMS' },
  { key: 'integrations', label: 'Integrations' },
  { key: 'backup',       label: 'Backup' },
  { key: 'users',        label: 'Users & Access' },
  { key: 'updates',      label: 'Updates' },
];
const MODULE_KEYS = MODULES.map(m => m.key);

// Map the first /api/<segment> to a module key (for enforcement)
const SEGMENT_MODULE = {
  clients: 'clients', plans: 'plans', invoices: 'invoices',
  gateway: 'invoices', paymongo: 'invoices',
  pos: 'pos', accounting: 'accounting', payroll: 'payroll', commissions: 'payroll', partners: 'partners',
  inventory: 'inventory', vendo: 'vendo', tickets: 'tickets', mikrotik: 'mikrotik',
  'inventory-reports': 'inventory', procurement: 'inventory', warehouses: 'inventory',
  assets: 'inventory', 'customer-assets': 'inventory', repairs: 'inventory', 'inventory-hub': 'inventory',
  olt: 'olt', monitoring: 'mikrotik', improve: 'mikrotik',
  scheduler: 'scheduler', sms: 'sms', integrations: 'integrations', backup: 'backup',
  users: 'users', analytics: 'analytics', deploy: 'updates',
  collections: 'invoices', 'collection-portal': 'invoices', portal: 'invoices',
  'employee-portal': 'payroll', admin: 'users',
  network: 'fiber', topology: 'fiber', fiber: 'fiber', construction: 'fiber', osp: 'fiber',
  'ph-compliance': 'accounting', projects: 'fiber',
};
// Segments never gated (auth/session/self/health/portals)
const OPEN_SEGMENTS = new Set(['auth', 'me', 'health', 'customer', 'partner-portal', 'company', 'chat', 'cchat']);

db.exec(`CREATE TABLE IF NOT EXISTS access_groups (
  name TEXT PRIMARY KEY,
  label TEXT,
  is_admin INTEGER DEFAULT 0,
  modules TEXT DEFAULT '[]',
  created_at TEXT DEFAULT (datetime('now','localtime'))
);`);

function seed() {
  const have = db.prepare('SELECT COUNT(*) c FROM access_groups').get().c;
  const ins = db.prepare('INSERT OR IGNORE INTO access_groups (name,label,is_admin,modules) VALUES (?,?,?,?)');
  if (!have) {
    ins.run('admin', 'Administrator', 1, JSON.stringify(MODULE_KEYS));
    ins.run('accounting', 'Accounting', 0, JSON.stringify(['dashboard', 'analytics', 'clients', 'invoices', 'pos', 'accounting', 'payroll', 'partners', 'inventory', 'vendo']));
    ins.run('support', 'Support', 0, JSON.stringify(['dashboard', 'clients', 'tickets', 'fiber', 'mikrotik']));
  }
  // Dedicated survey/design accounts use the focused /fiber-plant portal. Keep
  // this group intentionally narrow: its users can operate Fiber Plant APIs but
  // cannot reach billing, payroll, customer PII, integrations, or administration.
  ins.run('fiber_team', 'Fiber Plant Team', 0, JSON.stringify({ fiber: 'write' }));
}
seed();

// Access levels per module. write implies read.
const LEVELS = { none: 0, read: 1, write: 2 };
// Normalize a stored `modules` value into a perms map { key: 'read'|'write' }.
// Legacy format is an array of keys → treated as full 'write' (old behavior).
function normPerms(raw) {
  const perms = {};
  if (Array.isArray(raw)) { for (const k of raw) if (MODULE_KEYS.includes(k)) perms[k] = 'write'; }
  else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (!MODULE_KEYS.includes(k)) continue;
      const lv = (v === 'read' || v === 'write') ? v : (v ? 'write' : 'none');
      if (lv !== 'none') perms[k] = lv;
    }
  }
  return perms;
}

function getGroup(name) {
  const g = db.prepare('SELECT * FROM access_groups WHERE name=?').get(name);
  if (!g) return null;
  let raw = [];
  try { raw = JSON.parse(g.modules || '[]'); } catch (_) {}
  const perms = normPerms(raw);
  return { ...g, is_admin: !!g.is_admin, modules: Object.keys(perms), perms };
}
function listGroups() { return db.prepare('SELECT name FROM access_groups ORDER BY is_admin DESC, name').all().map(r => getGroup(r.name)); }
function groupNames() { return db.prepare('SELECT name FROM access_groups').all().map(r => r.name); }

// Modules a user may access (+ per-module level map)
function userModules(user) {
  const g = user && getGroup(user.role);
  if (!g) return { is_admin: false, modules: [], perms: {} };
  if (g.is_admin) { const perms = {}; for (const k of MODULE_KEYS) perms[k] = 'write'; return { is_admin: true, modules: MODULE_KEYS, perms }; }
  return { is_admin: false, modules: g.modules, perms: g.perms };
}
// Does `user` have at least `required` (read|write) on moduleKey?
function canAccessModule(user, moduleKey, required = 'read') {
  const g = user && getGroup(user.role);
  if (!g) return false;
  if (g.is_admin) return true;
  const have = g.perms[moduleKey] || 'none';
  return (LEVELS[have] || 0) >= (LEVELS[required] || 1);
}

// Global enforcement middleware (mount after requireAuth).
// GET/HEAD need 'read'; POST/PUT/PATCH/DELETE need 'write'.
function enforceModuleAccess(req, res, next) {
  if (!req.user) return next();                      // auth layer handles it
  const seg = String(req.path).split('/').filter(Boolean)[0] || '';
  if (OPEN_SEGMENTS.has(seg)) return next();
  const group = getGroup(req.user.role);
  if (group && group.is_admin) return next();
  const mod = SEGMENT_MODULE[seg];
  if (!mod) return res.status(403).json({ error: 'This API module is not assigned to an access group' });
  const required = (req.method === 'GET' || req.method === 'HEAD') ? 'read' : 'write';
  if (canAccessModule(req.user, mod, required)) return next();
  const have = (getGroup(req.user.role) || { perms: {} }).perms[mod] || 'none';
  const msg = have === 'read'
    ? 'Your group has read-only access to ' + mod + ' (cannot modify)'
    : 'Your group does not have access to ' + mod;
  return res.status(403).json({ error: msg });
}

module.exports = { MODULES, MODULE_KEYS, LEVELS, normPerms, getGroup, listGroups, groupNames, userModules, canAccessModule, enforceModuleAccess };
