'use strict';
/**
 * Team chat — a single shared channel for all staff (office users + field
 * employees). Two auth schemes read/write the same table:
 *   - admin SPA users  → sender_type 'user'      (routes/chat.js)
 *   - portal employees → sender_type 'employee'  (routes/employee-portal.js)
 *
 * Delivery: in-app polling (clients pass ?after=<id>) + an unread badge, plus
 * an SMS nudge to field employees who are "away" (haven't opened chat recently),
 * throttled so nobody gets spammed.
 */
const db = require('../db/database');
const { localDateTimeStr } = require('./dates');

let _ready = false;
function ensureTables() {
  if (_ready) return;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS team_chat (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sender_type TEXT NOT NULL,      -- 'user' | 'employee'
        sender_id   INTEGER,
        sender_name TEXT,
        message     TEXT NOT NULL,
        created_at  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS team_chat_reads (
        viewer_key   TEXT PRIMARY KEY,  -- 'user:12' | 'employee:3'
        viewer_name  TEXT,
        last_read_id INTEGER DEFAULT 0,
        last_seen_at TEXT,
        last_notified_at TEXT
      );
    `);
    // Attachment columns (photo / file / voice) — idempotent.
    for (const s of [
      "ALTER TABLE team_chat ADD COLUMN att_type TEXT",   // 'image' | 'audio' | 'file'
      "ALTER TABLE team_chat ADD COLUMN att_data TEXT",   // data: URI (base64)
      "ALTER TABLE team_chat ADD COLUMN att_name TEXT",
      // Reply-to. Deliberately NOT a foreign key: deleting a message must not cascade away
      // the replies to it, and a reply whose parent is gone still reads sensibly ("message
      // deleted"). The join below tolerates a dangling id.
      "ALTER TABLE team_chat ADD COLUMN reply_to_id INTEGER",
    ]) { try { db.prepare(s).run(); } catch (_) {} }
    _ready = true;
  } catch (e) { console.error('[chat] ensureTables:', e.message); }
}

/* Columns to return in lists — never the heavy att_data blob (fetched on demand).
 *
 * The quoted parent is LEFT JOINed and truncated here rather than fetched per-bubble by the
 * client: a thread of 60 replies would otherwise be 60 extra round-trips over mobile data.
 * `reply_missing` distinguishes "no reply" from "replying to a deleted message" — the client
 * must be able to render the second case rather than silently drop the quote. */
const LIST_COLS = `m.id, m.sender_type, m.sender_id, m.sender_name, m.message, m.created_at,
  m.att_type, m.att_name, (m.att_data IS NOT NULL) AS has_att, m.reply_to_id,
  p.sender_name AS reply_sender, substr(p.message,1,120) AS reply_text, p.att_type AS reply_att_type,
  (m.reply_to_id IS NOT NULL AND p.id IS NULL) AS reply_missing`;
const LIST_FROM = 'FROM team_chat m LEFT JOIN team_chat p ON p.id = m.reply_to_id';

// Most recent messages (ascending), optionally only those after a given id.
/* Two rooms out of one table. The team room is people talking; the updates room is the
   machine — Network Monitor, Dispatch, Vendo, Inventory — narrating. They were one thread, and
   the machine was 91% of it, so the people's conversation was pushed off the bottom by a device
   log. sender_type already separates them, so this is a filter, not a migration, and the shared
   office/admin chat (no channel passed) still sees the whole thread unchanged.
   The map lives in ONE place so a listing and its unread count can never disagree about what
   "team" means. */
function channelCond(channel) {
  if (channel === 'team')    return "m.sender_type<>'system'";
  if (channel === 'updates') return "m.sender_type='system'";
  return '';   // no channel → everything (admin/office view)
}
function listMessages(afterId, limit, channel) {
  ensureTables();
  const lim = Math.min(Math.max(Number(limit) || 60, 1), 200);
  const cond = channelCond(channel);
  const and = cond ? ' AND ' + cond : '';
  if (afterId) {
    return db.prepare(`SELECT ${LIST_COLS} ${LIST_FROM} WHERE m.id>?${and} ORDER BY m.id ASC LIMIT ?`).all(Number(afterId), lim);
  }
  const where = cond ? ' WHERE ' + cond : '';
  const rows = db.prepare(`SELECT ${LIST_COLS} ${LIST_FROM}${where} ORDER BY m.id DESC LIMIT ?`).all(lim);
  return rows.reverse();
}
// Raw attachment for one message → { mime, buffer } for serving.
function getAttachment(id) {
  ensureTables();
  const r = db.prepare('SELECT att_data, att_name FROM team_chat WHERE id=?').get(Number(id));
  if (!r || !r.att_data) return null;
  const m = String(r.att_data).match(/^data:([^;]+);base64,(.*)$/s);
  if (!m) return null;
  return { mime: m[1], buffer: Buffer.from(m[2], 'base64'), name: r.att_name || 'file' };
}

function addMessage({ sender_type, sender_id, sender_name, message, att_type, att_data, att_name, reply_to_id }) {
  ensureTables();
  const msg = String(message || '').trim().slice(0, 2000);
  // Refuse to store a reply pointing at a message that never existed. A dangling parent from
  // a LATER deletion is fine and renders as "message deleted"; a dangling parent at write
  // time means the client sent us a bad id, and swallowing that would hide the bug.
  let replyTo = null;
  if (reply_to_id != null && reply_to_id !== '') {
    replyTo = Number(reply_to_id);
    if (!Number.isInteger(replyTo) || replyTo <= 0) throw new Error('reply_to_id must be a message id');
    const parent = db.prepare('SELECT id FROM team_chat WHERE id=?').get(replyTo);
    if (!parent) throw new Error('Cannot reply to message ' + replyTo + ': it does not exist');
  }
  // Validate attachment (if any): a data: URI within size cap (~6MB base64).
  let at = null, ad = null, an = null;
  if (att_data && String(att_data).startsWith('data:')) {
    if (String(att_data).length > 8 * 1024 * 1024) throw new Error('Attachment too large (max ~6MB)');
    at = ['image', 'audio', 'file'].includes(att_type) ? att_type : 'file';
    ad = att_data;
    an = att_name ? String(att_name).slice(0, 120) : null;
  }
  if (!msg && !ad) return null;   // need text or an attachment
  const now = localDateTimeStr();
  const info = db.prepare('INSERT INTO team_chat (sender_type,sender_id,sender_name,message,created_at,att_type,att_data,att_name,reply_to_id) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(sender_type, sender_id || null, sender_name || 'Staff', msg, now, at, ad, an, replyTo);
  const row = db.prepare(`SELECT ${LIST_COLS} ${LIST_FROM} WHERE m.id=?`).get(info.lastInsertRowid);
  touchRead(sender_type + ':' + sender_id, sender_name, row.id);
  Promise.resolve(notifyAway(row)).catch(() => {});
  return row;
}

// Record that a viewer has seen up to a given message id (advance-only).
function touchRead(viewerKey, viewerName, lastReadId) {
  ensureTables();
  if (!viewerKey) return;
  const now = localDateTimeStr();
  const cur = db.prepare('SELECT last_read_id FROM team_chat_reads WHERE viewer_key=?').get(viewerKey);
  const top = lastReadId != null ? Number(lastReadId)
    : (db.prepare('SELECT MAX(id) m FROM team_chat').get() || {}).m || 0;
  if (cur) {
    const keep = Math.max(cur.last_read_id || 0, top);
    db.prepare('UPDATE team_chat_reads SET viewer_name=COALESCE(?,viewer_name), last_read_id=?, last_seen_at=? WHERE viewer_key=?')
      .run(viewerName || null, keep, now, viewerKey);
  } else {
    db.prepare('INSERT INTO team_chat_reads (viewer_key,viewer_name,last_read_id,last_seen_at) VALUES (?,?,?,?)')
      .run(viewerKey, viewerName || null, top, now);
  }
}

function getMessage(id) {
  ensureTables();
  return db.prepare('SELECT * FROM team_chat WHERE id=?').get(Number(id));
}
function deleteMessage(id) {
  ensureTables();
  return db.prepare('DELETE FROM team_chat WHERE id=?').run(Number(id)).changes;
}
function clearAll() {
  ensureTables();
  const n = (db.prepare('SELECT COUNT(*) c FROM team_chat').get() || {}).c || 0;
  db.exec('DELETE FROM team_chat');
  db.exec('UPDATE team_chat_reads SET last_read_id=0');
  return n;
}
function unreadCount(viewerKey, channel) {
  ensureTables();
  if (!viewerKey) return 0;
  const r = db.prepare('SELECT last_read_id FROM team_chat_reads WHERE viewer_key=?').get(viewerKey);
  const lastRead = r ? (r.last_read_id || 0) : 0;
  // exclude the viewer's own messages from their unread count. viewerKey may be channel-scoped
  // (employee:4:team) — take the first two segments for the sender identity.
  const [stype, sid] = String(viewerKey).split(':');
  // channelCond is aliased to m.; here there is no alias, so strip it.
  const cond = channelCond(channel).replace(/\bm\./g, '');
  const and = cond ? ' AND ' + cond : '';
  const row = db.prepare(`SELECT COUNT(*) c FROM team_chat WHERE id>? AND NOT (sender_type=? AND sender_id=?)${and}`)
    .get(lastRead, stype, Number(sid) || -1);
  return row.c || 0;
}

// SMS an "away" employee about a new message. Away = last opened chat > IDLE
// minutes ago (or never). Throttle = at most one SMS per THROTTLE minutes.
const IDLE_MIN = 3;
const THROTTLE_MIN = 15;
async function notifyAway(row) {
  try {
    ensureTables();
    // cp_name lives in the app-level `settings` table (created by server.js).
    const setting = (k) => { try { return (db.prepare('SELECT value FROM settings WHERE key=?').get(k) || {}).value; } catch (_) { return null; } };
    const company = setting('cp_name') || 'Team';
    let preview = String(row.message || '').replace(/\s+/g, ' ').slice(0, 90);
    if (!preview && row.att_type) preview = row.att_type === 'image' ? '📷 sent a photo' : row.att_type === 'audio' ? '🎤 sent a voice note' : '📎 sent a file';

    // Background push to every subscribed employee (free, no throttle — the SW dedups by tag).
    try {
      const wp = require('./webpush'); wp.ensureTable();
      const ids = db.prepare("SELECT DISTINCT subject_id FROM push_subscriptions WHERE audience='employee'").all();
      for (const { subject_id } of ids) {
        if (row.sender_type === 'employee' && Number(row.sender_id) === subject_id) continue;
        wp.notifyEmployee(subject_id, { title: company + ' — Team Chat', body: row.sender_name + ': ' + preview, url: '/employee', tag: 'chat' });
      }
    } catch (_) {}

    // Dedicated chat-SMS switch (lives in app_settings via lib/settings).
    // Defaults ON when a provider is configured; set chat_sms='off' to disable.
    const chatSms = String((() => { try { return require('./settings').get('chat_sms'); } catch (_) { return ''; } })() || 'on').toLowerCase();
    if (chatSms === 'off' || chatSms === '0' || chatSms === 'false') return;
    // System-generated messages (monitor up/down chatter, digests) never SMS staff —
    // they still push (free) and critical events already have their own owner alerts.
    // Without this, a flapping device during a power outage burns the SIM cap on noise.
    if (row.sender_type === 'system') return;
    const sms = require('./sms');
    if (!sms.provider || !sms.provider()) return;
    // Candidate recipients: active employees with a contact number, excluding the sender.
    const emps = db.prepare("SELECT id, name, contact FROM employees WHERE contact IS NOT NULL AND TRIM(contact)!=''").all();
    for (const e of emps) {
      if (row.sender_type === 'employee' && Number(row.sender_id) === e.id) continue;
      const key = 'employee:' + e.id;
      const r = db.prepare('SELECT last_seen_at, last_notified_at FROM team_chat_reads WHERE viewer_key=?').get(key);
      const idleOk = !r || !r.last_seen_at || _minsAgo(r.last_seen_at) >= IDLE_MIN;
      const throttleOk = !r || !r.last_notified_at || _minsAgo(r.last_notified_at) >= THROTTLE_MIN;
      if (!idleOk || !throttleOk) continue;
      const text = `[${company} chat] ${row.sender_name}: ${preview}`;
      try {
        await sms.sendSMS({ number: e.contact, message: text, client_id: null, type: 'chat' });
        // record the nudge (create the read row if missing so throttle sticks)
        if (r) db.prepare('UPDATE team_chat_reads SET last_notified_at=? WHERE viewer_key=?').run(localDateTimeStr(), key);
        else db.prepare('INSERT INTO team_chat_reads (viewer_key,viewer_name,last_read_id,last_notified_at) VALUES (?,?,?,?)')
          .run(key, e.name, 0, localDateTimeStr());
      } catch (_) {}
    }
  } catch (e) { console.error('[chat notifyAway]', e.message); }
}

function _minsAgo(ts) {
  const m = String(ts || '').replace('T', ' ').match(/(\d{4})-(\d{2})-(\d{2})[ ]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return Infinity;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  return (Date.now() - d.getTime()) / 60000;
}

module.exports = { ensureTables, listMessages, addMessage, touchRead, unreadCount, notifyAway, getMessage, deleteMessage, clearAll, getAttachment };
