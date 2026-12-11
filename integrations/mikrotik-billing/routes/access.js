'use strict';
/**
 * Access-control admin API: manage groups (roles) and their per-module access,
 * plus a /me endpoint the frontend uses to hide nav items.
 */
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const access  = require('../lib/access');

// GET /api/access/modules — catalog
router.get('/modules', (req, res) => res.json({ modules: access.MODULES }));

// GET /api/access/me — the logged-in user's allowed modules
router.get('/me', (req, res) => {
  const um = access.userModules(req.user);
  res.json({ role: req.user ? req.user.role : null, is_admin: um.is_admin, modules: um.modules, perms: um.perms });
});

// Group management is admin-only (in addition to any route guard)
function adminOnly(req, res, next) {
  if (access.userModules(req.user).is_admin) return next();
  return res.status(403).json({ error: 'Admin group required' });
}
router.use('/groups', adminOnly);

// GET /api/access/groups — all groups
router.get('/groups', (req, res) => {
  try { res.json({ groups: access.listGroups(), modules: access.MODULES }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/groups', (req, res) => {
  try {
    const { name, label, modules, perms } = req.body || {};
    const key = String(name || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (!key) return res.status(400).json({ error: 'Group name required (letters/numbers)' });
    if (access.getGroup(key)) return res.status(409).json({ error: 'A group with that name already exists' });
    const store = access.normPerms(perms || modules || {});   // { key: 'read'|'write' }
    db.prepare('INSERT INTO access_groups (name,label,is_admin,modules) VALUES (?,?,0,?)')
      .run(key, label || key, JSON.stringify(store));
    res.json({ ok: true, name: key });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/groups/:name', (req, res) => {
  try {
    const g = access.getGroup(req.params.name);
    if (!g) return res.status(404).json({ error: 'Group not found' });
    if (g.is_admin) return res.status(400).json({ error: 'The admin group always has full access and cannot be limited' });
    const { label, modules, perms } = req.body || {};
    const store = (perms || modules) ? access.normPerms(perms || modules) : g.perms;
    db.prepare('UPDATE access_groups SET label=?, modules=? WHERE name=?')
      .run(label != null ? label : g.label, JSON.stringify(store), g.name);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/groups/:name', (req, res) => {
  try {
    const g = access.getGroup(req.params.name);
    if (!g) return res.status(404).json({ error: 'Group not found' });
    if (g.is_admin) return res.status(400).json({ error: 'Cannot delete the admin group' });
    const inUse = db.prepare('SELECT COUNT(*) c FROM users WHERE role=?').get(g.name).c;
    if (inUse) return res.status(409).json({ error: `${inUse} user(s) are still in this group. Reassign them first.` });
    db.prepare('DELETE FROM access_groups WHERE name=?').run(g.name);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
