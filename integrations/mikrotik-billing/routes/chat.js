'use strict';
// Team chat — office/admin side. Mounted at /api/chat behind staff auth.
// Field employees use the mirror endpoints in routes/employee-portal.js.
const express = require('express');
const router = express.Router();
const db = require('../db/database');
const chat = require('../lib/chat');

function me(req) {
  const u = req.user || {};
  return { key: 'user:' + u.id, name: u.name || u.full_name || u.username || 'Staff', id: u.id };
}
function isAdmin(req) {
  const role = (req.user || {}).role;
  if (role === 'admin') return true;
  try { const g = db.prepare('SELECT is_admin FROM access_groups WHERE name=?').get(role); return !!(g && g.is_admin); } catch (_) { return false; }
}

// GET /api/chat/messages?after=<id>&limit=60  — poll for new messages
router.get('/messages', (req, res) => {
  try {
    const msgs = chat.listMessages(req.query.after, req.query.limit);
    const { key, name } = me(req);
    // Advance this viewer's read pointer to whatever we're returning.
    const top = msgs.length ? msgs[msgs.length - 1].id : null;
    chat.touchRead(key, name, top);
    res.json({ messages: msgs, me: key });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/chat/unread — badge count (excludes own messages)
router.get('/unread', (req, res) => {
  try {
    const { key, name } = me(req);
    // touch presence lightly so "away" SMS logic knows the office is active,
    // WITHOUT advancing the read pointer (that would zero the badge).
    res.json({ unread: chat.unreadCount(key) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/chat/send { message, att_type, att_data, att_name, reply_to_id }
router.post('/send', (req, res) => {
  try {
    const b = req.body || {};
    const { name, id } = me(req);
    const row = chat.addMessage({ sender_type: 'user', sender_id: id, sender_name: name, message: b.message, att_type: b.att_type, att_data: b.att_data, att_name: b.att_name, reply_to_id: b.reply_to_id });
    if (!row) return res.status(400).json({ error: 'Empty message' });
    res.json({ ok: true, message: row });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// POST /api/chat/broadcast { title, body, sms } — announce to every employee.
// Posts one message into team chat (office and field portals both render it),
// web-pushes every employee with a push subscription, and optionally QUEUES an
// SMS per active employee with a mobile on file. Queued, not fired: the queue
// retries while the gateway phone is down and respects the rate/monthly caps.
router.post('/broadcast', (req, res) => {
  try {
    const { title, body, sms: smsBlast } = req.body || {};
    const text = (String(title || '').trim() ? String(title).trim() + ': ' : '') + String(body || '').trim();
    if (!String(body || '').trim()) return res.status(400).json({ error: 'Message body is required' });
    const { name, id } = me(req);
    const row = chat.addMessage({ sender_type: 'user', sender_id: id, sender_name: name, message: '📢 ' + text });
    let push_count = 0;
    try {
      const wp = require('../lib/webpush'); wp.ensureTable();
      const ids = db.prepare("SELECT DISTINCT subject_id FROM push_subscriptions WHERE audience='employee'").all();
      for (const { subject_id } of ids) { wp.notifyEmployee(subject_id, { title: 'Announcement', body: text.slice(0, 140), url: '/employee', tag: 'announcement' }); push_count++; }
    } catch (_) {}
    let sms_queued = 0, sms_skipped = 0;
    if (smsBlast) {
      const smsLib = require('../lib/sms');
      const emps = db.prepare("SELECT id, contact FROM employees WHERE COALESCE(status,'active')='active' AND contact IS NOT NULL AND contact != ''").all();
      for (const e of emps) {
        if (String(e.contact).replace(/\D/g, '').length < 7) { sms_skipped++; continue; }
        // key = once per (broadcast message, employee) — a double click cannot double-text.
        const out = smsLib.enqueueSMS({ number: e.contact, message: text.slice(0, 320), employee_id: e.id, type: 'announcement', key: 'emp-broadcast:' + row.id + ':' + e.id });
        if (out && out.ok) sms_queued++; else sms_skipped++;
      }
    }
    res.json({ ok: true, message: row, push_count, sms_queued, sms_skipped });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// GET /api/chat/attachment/:id — serve a message's photo/voice/file
router.get('/attachment/:id', (req, res) => {
  try {
    const a = chat.getAttachment(req.params.id);
    if (!a) return res.status(404).json({ error: 'No attachment' });
    res.setHeader('Content-Type', a.mime);
    res.setHeader('Content-Disposition', 'inline; filename="' + a.name.replace(/"/g, '') + '"');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(a.buffer);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/chat/:id — remove a message (admin only)
router.delete('/:id', (req, res) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Admin only' });
    const m = chat.getMessage(req.params.id);
    if (!m) return res.status(404).json({ error: 'Message not found' });
    chat.deleteMessage(req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/chat/clear — wipe the whole channel (admin only)
router.post('/clear', (req, res) => {
  try {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Admin only' });
    const removed = chat.clearAll();
    res.json({ ok: true, removed });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
