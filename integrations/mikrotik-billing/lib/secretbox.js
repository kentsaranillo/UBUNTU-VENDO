'use strict';
// AES-256-GCM envelope encryption for credentials stored in SQLite.
// Existing plaintext values remain readable and are migrated idempotently on boot.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PREFIX = 'enc:v1:';
const KEY_PATH = process.env.DATA_ENCRYPTION_KEY_PATH || path.join(__dirname, '..', 'config', 'data-encryption-key');
let cachedKey = null;

function encryptionKey() {
  if (cachedKey) return cachedKey;
  if (process.env.DATA_ENCRYPTION_KEY) {
    cachedKey = crypto.createHash('sha256').update(String(process.env.DATA_ENCRYPTION_KEY), 'utf8').digest();
    return cachedKey;
  }
  fs.mkdirSync(path.dirname(KEY_PATH), { recursive: true });
  if (!fs.existsSync(KEY_PATH)) fs.writeFileSync(KEY_PATH, crypto.randomBytes(32).toString('base64'), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  const raw = fs.readFileSync(KEY_PATH, 'utf8').trim();
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('Invalid data-encryption key; expected 32 base64-encoded bytes');
  cachedKey = key;
  return cachedKey;
}

function isProtected(value) { return typeof value === 'string' && value.startsWith(PREFIX); }

function protect(value) {
  if (value == null || value === '' || isProtected(value)) return value == null ? '' : String(value);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + [iv, tag, encrypted].map(b => b.toString('base64url')).join(':');
}

function reveal(value) {
  if (value == null || value === '' || !isProtected(value)) return value == null ? '' : String(value);
  try {
    const parts = String(value).slice(PREFIX.length).split(':');
    if (parts.length !== 3) throw new Error('bad envelope');
    const [iv, tag, encrypted] = parts.map(x => Buffer.from(x, 'base64url'));
    if (iv.length !== 12 || tag.length !== 16) throw new Error('bad envelope');
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch (_) {
    throw new Error('Stored credential cannot be decrypted; restore the matching config/data-encryption-key');
  }
}

function tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

function migrateStoredCredentials(db) {
  const work = [];
  if (tableExists(db, 'clients')) work.push(['clients', 'pppoe_password']);
  if (tableExists(db, 'mikrotik_routers')) work.push(['mikrotik_routers', 'password']);
  let migrated = 0;
  db.transaction(() => {
    for (const [table, column] of work) {
      const rows = db.prepare(`SELECT id, ${column} value FROM ${table} WHERE ${column} IS NOT NULL AND ${column} != ''`).all();
      const update = db.prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`);
      for (const row of rows) {
        if (isProtected(row.value)) { reveal(row.value); continue; }
        update.run(protect(row.value), row.id);
        migrated++;
      }
    }
  })();
  return migrated;
}

module.exports = { protect, reveal, isProtected, migrateStoredCredentials, KEY_PATH, PREFIX };
