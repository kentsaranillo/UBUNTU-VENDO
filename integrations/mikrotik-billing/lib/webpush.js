'use strict';
// Zero-dependency Web Push (VAPID + aes128gcm) on Node's crypto.
//   RFC 8291 (message encryption), RFC 8188 (aes128gcm coding), RFC 8292 (VAPID).
// No web-push npm package — same from-scratch philosophy as lib/routeros.js.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../db/database');

const CFG = path.join(__dirname, '..', 'config', 'vapid.json');
let _vapid = null, _tableReady = false;

const b64url = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function unb64url(s) { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Buffer.from(s, 'base64'); }

function ensureTable() {
  if (_tableReady) return;
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      audience TEXT,            -- 'employee' | 'customer'
      subject_id INTEGER,       -- employees.id or clients.id
      endpoint TEXT UNIQUE,
      p256dh TEXT,
      auth TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )`);
  } catch (_) {}
  _tableReady = true;
}

// ── VAPID keypair (generated once, persisted to config/vapid.json) ────────────
function getVapid() {
  if (_vapid) return _vapid;
  try { const j = JSON.parse(fs.readFileSync(CFG, 'utf8')); if (j.publicKey && j.privatePem) { _vapid = j; return _vapid; } } catch (_) {}
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });        // raw EC point = last 65 bytes
  const point = spki.subarray(spki.length - 65);
  _vapid = { publicKey: b64url(point), privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  try { fs.mkdirSync(path.dirname(CFG), { recursive: true }); fs.writeFileSync(CFG, JSON.stringify(_vapid)); } catch (_) {}
  return _vapid;
}
const publicKey = () => getVapid().publicKey;

// ── VAPID Authorization header (ES256 JWT) for one push endpoint ───────────────
function vapidHeaders(endpoint) {
  const v = getVapid();
  const aud = new URL(endpoint).origin;
  const sub = process.env.VAPID_SUBJECT || 'mailto:support@kingslink.uk';
  const head = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64url(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub }));
  const signingInput = head + '.' + body;
  const sig = crypto.sign('sha256', Buffer.from(signingInput), { key: crypto.createPrivateKey(v.privatePem), dsaEncoding: 'ieee-p1363' });
  return { Authorization: 'vapid t=' + signingInput + '.' + b64url(sig) + ', k=' + v.publicKey };
}

// ── Payload encryption (aes128gcm, RFC 8291 §3.4 + RFC 8188 §2) ────────────────
function encrypt(plaintext, p256dhB64, authB64, _testEcdhPriv, _testSalt) {
  const clientPub = unb64url(p256dhB64);   // 65-byte uncompressed point
  const authSecret = unb64url(authB64);    // 16-byte auth secret
  const ecdh = crypto.createECDH('prime256v1');
  if (_testEcdhPriv) ecdh.setPrivateKey(_testEcdhPriv); else ecdh.generateKeys();  // deterministic path for RFC test vectors only
  const asPublic = ecdh.getPublicKey();                 // server public key (65)
  const shared = ecdh.computeSecret(clientPub);         // ECDH shared secret (32)
  const salt = _testSalt || crypto.randomBytes(16);

  // IKM = HKDF(salt=auth_secret, ikm=shared, info="WebPush: info"\0 || ua_pub || as_pub, 32)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), clientPub, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  // CEK / NONCE = HKDF(salt=random salt, ikm=IKM, info, len)
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));

  const record = Buffer.concat([Buffer.from(plaintext), Buffer.from([0x02])]); // last-record delimiter, no padding
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([cipher.update(record), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic]); // salt|rs|idlen|keyid
  return Buffer.concat([header, ct]);
}

// ── Send one push; prune the subscription if the service says it's gone ───────
async function sendOne(sub, payloadObj) {
  const body = encrypt(JSON.stringify(payloadObj), sub.p256dh, sub.auth);
  const headers = Object.assign({
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    'TTL': '2419200',
  }, vapidHeaders(sub.endpoint));
  let status = 0;
  try {
    const res = await fetch(sub.endpoint, { method: 'POST', headers, body });
    status = res.status;
  } catch (_) { status = 0; }
  if (status === 404 || status === 410) { try { db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(sub.endpoint); } catch (_) {} }
  return status;
}

// ── Public API ────────────────────────────────────────────────────────────────
function saveSubscription({ audience, subject_id, subscription }) {
  ensureTable();
  const { endpoint, keys } = subscription || {};
  if (!endpoint || !keys || !keys.p256dh || !keys.auth) throw new Error('Invalid subscription');
  db.prepare(`INSERT INTO push_subscriptions (audience, subject_id, endpoint, p256dh, auth) VALUES (?,?,?,?,?)
    ON CONFLICT(endpoint) DO UPDATE SET audience=excluded.audience, subject_id=excluded.subject_id, p256dh=excluded.p256dh, auth=excluded.auth`)
    .run(audience || null, subject_id || null, endpoint, keys.p256dh, keys.auth);
}
function removeSubscription(endpoint) { ensureTable(); try { db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(endpoint); } catch (_) {} }

async function sendTo(audience, subjectId, payload) {
  ensureTable();
  let subs = [];
  try { subs = db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE audience=? AND subject_id=?').all(audience, subjectId); } catch (_) {}
  let ok = 0;
  for (const s of subs) { const st = await sendOne(s, payload); if (st >= 200 && st < 300) ok++; }
  return ok;
}
const sendToEmployee = (empId, payload) => sendTo('employee', empId, payload);
const sendToClient = (clientId, payload) => sendTo('customer', clientId, payload);
// Fire-and-forget helpers so route handlers never block or throw on push.
const notifyEmployee = (empId, payload) => { Promise.resolve(sendToEmployee(empId, payload)).catch(() => {}); };
const notifyClient = (clientId, payload) => { Promise.resolve(sendToClient(clientId, payload)).catch(() => {}); };

module.exports = {
  publicKey, getVapid, ensureTable, encrypt, vapidHeaders, sendOne,
  saveSubscription, removeSubscription, sendTo, sendToEmployee, sendToClient, notifyEmployee, notifyClient,
};
