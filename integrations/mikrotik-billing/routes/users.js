'use strict';
/**
 * User management — admin only (guarded in server.js with requireRole('admin')).
 * Roles: admin | accounting | support
 */
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { hashPassword } = require('../lib/auth');
const access = require('../lib/access');

// Roles/groups are dynamic — any existing access group is a valid role
const ROLES = { get includes() { return (r) => access.groupNames().includes(r); }, join: (s) => access.groupNames().join(s) };

// GET /api/users — list
router.get('/', (req, res) => {
  try {
    res.json(db.prepare('SELECT id, username, role, created_at FROM users ORDER BY username').all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/users — create { username, password, role }
router.post('/', (req, res) => {
  try {
    const { username, password, role } = req.body || {};
    if (!username || !String(username).trim()) return res.status(400).json({ error: 'username required' });
    if (!password || String(password).length < 6) return res.status(400).json({ error: 'password must be at least 6 characters' });
    const r = role || 'support';
    if (!ROLES.includes(r)) return res.status(400).json({ error: 'role must be one of: ' + ROLES.join(', ') });
    const result = db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?,?,?)')
      .run(String(username).trim(), hashPassword(password), r);
    res.json({ id: result.lastInsertRowid, message: 'User created' });
  } catch (e) {
    if (/UNIQUE/.test(e.message)) return res.status(400).json({ error: 'Username already exists' });
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/users/:id — update { username?, password?, role? }
router.put('/:id', (req, res) => {
  try {
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const { username, password, role } = req.body || {};

    if (role && !ROLES.includes(role)) return res.status(400).json({ error: 'role must be one of: ' + ROLES.join(', ') });

    // Don't allow demoting/renaming away the last admin
    if (user.role === 'admin' && role && role !== 'admin') {
      const admins = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin'").get().c;
      if (admins <= 1) return res.status(400).json({ error: 'Cannot demote the last admin' });
    }
    if (password && String(password).length < 6) return res.status(400).json({ error: 'password must be at least 6 characters' });

    db.prepare('UPDATE users SET username=?, role=?, password_hash=?, session_version=COALESCE(session_version,1)+1 WHERE id=?').run(
      username && String(username).trim() ? String(username).trim() : user.username,
      role || user.role,
      password ? hashPassword(password) : user.password_hash,
      user.id
    );
    res.json({ message: 'Updated' });
  } catch (e) {
    if (/UNIQUE/.test(e.message)) return res.status(400).json({ error: 'Username already exists' });
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/users/:id
router.delete('/:id', (req, res) => {
  try {
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own account' });
    if (user.role === 'admin') {
      const admins = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin'").get().c;
      if (admins <= 1) return res.status(400).json({ error: 'Cannot delete the last admin' });
    }
    db.prepare('DELETE FROM users WHERE id=?').run(user.id);
    res.json({ message: 'Deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/users/audit-log?limit=100&user_id=&path=
router.get('/audit-log', (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 1000);
    const conds = [], params = [];
    if (req.query.user_id) { conds.push('a.user_id=?'); params.push(req.query.user_id); }
    if (req.query.path)    { conds.push('a.action LIKE ?'); params.push('%' + req.query.path + '%'); }
    let q = `SELECT a.*, u.username FROM audit_log a LEFT JOIN users u ON a.user_id=u.id`;
    if (conds.length) q += ' WHERE ' + conds.join(' AND ');
    q += ' ORDER BY a.id DESC LIMIT ?'; params.push(limit);
    res.json(db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
