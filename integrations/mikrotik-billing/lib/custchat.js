'use strict';
// Customer ↔ staff live chat + broadcast announcements.
// One thread per client (customer_messages). Announcements are one row broadcast
// to every customer, with per-client read tracking (announcement_reads).
const db = require('../db/database');

let _ready = false;
function ensure() {
  if (_ready) return;
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS customer_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL,
      sender TEXT NOT NULL,            -- 'customer' | 'staff'
      staff_name TEXT,                 -- who replied (staff only)
      body TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      read_by_customer INTEGER DEFAULT 0,
      read_by_staff INTEGER DEFAULT 0
    )`);
  } catch (_) {}
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      body TEXT NOT NULL,
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )`);
  } catch (_) {}
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS announcement_reads (
      client_id INTEGER NOT NULL,
      announcement_id INTEGER NOT NULL,
      read_at TEXT DEFAULT (datetime('now','localtime')),
      PRIMARY KEY (client_id, announcement_id)
    )`);
  } catch (_) {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_custmsg_client ON customer_messages(client_id, id)'); } catch (_) {}
  _ready = true;
}

// ── Per-client thread ─────────────────────────────────────────────────────────
function thread(clientId, limit = 200) {
  ensure();
  return db.prepare(`SELECT id, sender, staff_name, body, created_at, read_by_customer, read_by_staff
    FROM customer_messages WHERE client_id=? ORDER BY id ASC LIMIT ?`).all(clientId, limit);
}

function send({ client_id, sender, staff_name, body }) {
  ensure();
  const text = String(body || '').trim();
  if (!text) throw new Error('Message is empty.');
  if (text.length > 4000) throw new Error('Message is too long.');
  const s = sender === 'staff' ? 'staff' : 'customer';
  const r = db.prepare(`INSERT INTO customer_messages (client_id, sender, staff_name, body, read_by_customer, read_by_staff)
    VALUES (?,?,?,?,?,?)`).run(
      client_id, s, s === 'staff' ? (staff_name || 'Support') : null, text,
      s === 'customer' ? 1 : 0,   // customer's own message is read by them
      s === 'staff' ? 1 : 0);     // staff's own message is read by staff
  return db.prepare('SELECT id, sender, staff_name, body, created_at FROM customer_messages WHERE id=?').get(r.lastInsertRowid);
}

// Mark a thread read from one side.
function markRead(clientId, who) {
  ensure();
  if (who === 'staff') db.prepare('UPDATE customer_messages SET read_by_staff=1 WHERE client_id=? AND sender=?').run(clientId, 'customer');
  else db.prepare('UPDATE customer_messages SET read_by_customer=1 WHERE client_id=? AND sender=?').run(clientId, 'staff');
}

// ── Admin inbox: one row per client that has a thread ─────────────────────────
function adminThreads() {
  ensure();
  const rows = db.prepare(`SELECT m.client_id,
      c.name AS client_name, c.contact,
      (SELECT body FROM customer_messages x WHERE x.client_id=m.client_id ORDER BY x.id DESC LIMIT 1) AS last_body,
      (SELECT sender FROM customer_messages x WHERE x.client_id=m.client_id ORDER BY x.id DESC LIMIT 1) AS last_sender,
      (SELECT created_at FROM customer_messages x WHERE x.client_id=m.client_id ORDER BY x.id DESC LIMIT 1) AS last_at,
      (SELECT COUNT(*) FROM customer_messages x WHERE x.client_id=m.client_id AND x.sender='customer' AND x.read_by_staff=0) AS unread
    FROM customer_messages m
    LEFT JOIN clients c ON c.id=m.client_id
    GROUP BY m.client_id
    ORDER BY last_at DESC`).all();
  return rows;
}
function staffUnreadTotal() {
  ensure();
  try { return db.prepare("SELECT COUNT(*) n FROM customer_messages WHERE sender='customer' AND read_by_staff=0").get().n; }
  catch (_) { return 0; }
}

// ── Announcements (broadcast) ─────────────────────────────────────────────────
function postAnnouncement({ title, body, created_by }) {
  ensure();
  const text = String(body || '').trim();
  if (!text) throw new Error('Announcement body is empty.');
  const r = db.prepare('INSERT INTO announcements (title, body, created_by) VALUES (?,?,?)')
    .run(String(title || '').trim() || null, text, created_by || null);
  return db.prepare('SELECT * FROM announcements WHERE id=?').get(r.lastInsertRowid);
}
function listAnnouncements(limit = 50) {
  ensure();
  return db.prepare('SELECT id, title, body, created_by, created_at FROM announcements ORDER BY id DESC LIMIT ?').all(limit);
}
function deleteAnnouncement(id) {
  ensure();
  db.prepare('DELETE FROM announcements WHERE id=?').run(id);
  try { db.prepare('DELETE FROM announcement_reads WHERE announcement_id=?').run(id); } catch (_) {}
}
// Announcements a customer sees, newest first, each flagged read/unread.
function announcementsFor(clientId, limit = 30) {
  ensure();
  return db.prepare(`SELECT a.id, a.title, a.body, a.created_at,
      (SELECT 1 FROM announcement_reads r WHERE r.client_id=? AND r.announcement_id=a.id) AS is_read
    FROM announcements a ORDER BY a.id DESC LIMIT ?`).all(clientId, limit)
    .map(a => ({ ...a, is_read: !!a.is_read }));
}
function markAnnouncementsRead(clientId) {
  ensure();
  const ids = db.prepare(`SELECT a.id FROM announcements a
    WHERE NOT EXISTS (SELECT 1 FROM announcement_reads r WHERE r.client_id=? AND r.announcement_id=a.id)`).all(clientId);
  const ins = db.prepare('INSERT OR IGNORE INTO announcement_reads (client_id, announcement_id) VALUES (?,?)');
  for (const { id } of ids) ins.run(clientId, id);
}

// Combined unread badge for a customer: unread staff replies + unread announcements.
function customerUnread(clientId) {
  ensure();
  let msgs = 0, anns = 0;
  try { msgs = db.prepare("SELECT COUNT(*) n FROM customer_messages WHERE client_id=? AND sender='staff' AND read_by_customer=0").get(clientId).n; } catch (_) {}
  try { anns = db.prepare(`SELECT COUNT(*) n FROM announcements a
    WHERE NOT EXISTS (SELECT 1 FROM announcement_reads r WHERE r.client_id=? AND r.announcement_id=a.id)`).get(clientId).n; } catch (_) {}
  return { messages: msgs, announcements: anns, total: msgs + anns };
}

module.exports = {
  ensure, thread, send, markRead, adminThreads, staffUnreadTotal,
  postAnnouncement, listAnnouncements, deleteAnnouncement,
  announcementsFor, markAnnouncementsRead, customerUnread,
};
