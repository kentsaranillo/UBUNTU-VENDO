/**
 * RouterOS API Client — pure Node.js, zero external dependencies
 * Supports RouterOS API protocol (port 8728) and both login schemes:
 *   - v6.43+  plain-text password
 *   - <v6.43  MD5-challenge response
 */
'use strict';

const net    = require('net');
const crypto = require('crypto');
const { reveal } = require('./secretbox');

// ── Length encoding ───────────────────────────────────────────────────────────

function encodeLen(len) {
  if (len < 0x80)
    return Buffer.from([len]);
  if (len < 0x4000)
    return Buffer.from([(len >> 8) | 0x80, len & 0xff]);
  if (len < 0x200000)
    return Buffer.from([(len >> 16) | 0xc0, (len >> 8) & 0xff, len & 0xff]);
  if (len < 0x10000000)
    return Buffer.from([(len >> 24) | 0xe0, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]);
  return Buffer.from([0xf0, (len >> 24) & 0xff, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]);
}

/**
 * Decode a RouterOS length from buf at offset.
 * Returns { len, bytesRead } or null if not enough data yet.
 */
function decodeLen(buf, offset) {
  if (offset >= buf.length) return null;
  const b = buf[offset];
  if ((b & 0x80) === 0x00) return { len: b, bytesRead: 1 };
  if ((b & 0xC0) === 0x80) {
    if (offset + 1 >= buf.length) return null;
    return { len: ((b & 0x3f) << 8) | buf[offset + 1], bytesRead: 2 };
  }
  if ((b & 0xE0) === 0xC0) {
    if (offset + 2 >= buf.length) return null;
    return { len: ((b & 0x1f) << 16) | (buf[offset+1] << 8) | buf[offset+2], bytesRead: 3 };
  }
  if ((b & 0xF0) === 0xE0) {
    if (offset + 3 >= buf.length) return null;
    return { len: ((b & 0x0f) << 24) | (buf[offset+1] << 16) | (buf[offset+2] << 8) | buf[offset+3], bytesRead: 4 };
  }
  // 0xF0 prefix — 4 data bytes follow
  if (offset + 4 >= buf.length) return null;
  return { len: (buf[offset+1] << 24) | (buf[offset+2] << 16) | (buf[offset+3] << 8) | buf[offset+4], bytesRead: 5 };
}

// ── Word encoding ─────────────────────────────────────────────────────────────

function encodeWord(word) {
  const data = Buffer.from(word, 'utf8');
  return Buffer.concat([encodeLen(data.length), data]);
}

function encodeSentence(words) {
  return Buffer.concat([...words.map(encodeWord), Buffer.from([0])]);
}

// ── Parse reply words into key/value ─────────────────────────────────────────

function parseWords(words) {
  const obj = {};
  for (const w of words) {
    if (w.startsWith('=')) {
      const eq = w.indexOf('=', 1);
      if (eq !== -1) obj[w.slice(1, eq)] = w.slice(eq + 1);
    } else if (w.startsWith('.id=')) {
      obj['.id'] = w.slice(4);
    }
  }
  return obj;
}

// ── RouterOSClient ────────────────────────────────────────────────────────────

class RouterOSClient {
  constructor({ host, port = 8728, user = 'admin', password = '', timeout = 10000 }) {
    this.host     = host;
    this.port     = port;
    this.user     = user;
    this.password = reveal(password);
    this.timeout  = timeout;

    this._socket    = null;
    this._rxbuf     = Buffer.alloc(0);
    this._sentence  = [];   // words of the sentence being assembled
    this._replies   = [];   // !re rows collected for current command
    this._queue     = [];   // pending { resolve, reject }
    this._connected = false;
  }

  // ── connect + login ──────────────────────────────────────────────────────

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => { if (!settled) { settled = true; clearTimeout(hardTimer); fn(val); } };

      // Hard wall-clock timer — fires even if TCP SYN is still in flight
      const hardTimer = setTimeout(() => {
        sock.destroy();
        done(reject, new Error('Connection timed out'));
      }, this.timeout);

      const sock = net.createConnection({ host: this.host, port: this.port });
      sock.setTimeout(this.timeout); // idle timeout (belt-and-suspenders)

      sock.on('connect', async () => {
        this._socket    = sock;
        this._connected = true;
        try {
          await this._login();
          done(resolve, this);
        } catch (e) {
          sock.destroy();
          done(reject, e);
        }
      });

      sock.on('data', buf => {
        this._rxbuf = Buffer.concat([this._rxbuf, buf]);
        this._process();
      });

      sock.on('timeout', () => { sock.destroy(); done(reject, new Error('Connection timed out')); });
      sock.on('error',   e  => { if (!this._connected) done(reject, e); });
      sock.on('close',   ()  => {
        this._connected = false;
        // Reject any pending commands
        for (const p of this._queue) p.reject(new Error('Connection closed'));
        this._queue = [];
      });
    });
  }

  async _login() {
    // Try v6.43+ plain password first
    try {
      await this.write('/login', { name: this.user, password: this.password });
      return;
    } catch (e) {
      // May be old API — will throw "cannot log in" or similar
      // Fall through to MD5 challenge
    }

    // Old-style MD5 challenge
    const res = await this.write('/login');
    const challenge = res[0] && res[0].ret;
    if (!challenge) throw new Error('Login failed: no challenge received');

    const md5 = crypto.createHash('md5');
    md5.update('\x00');
    md5.update(this.password);
    md5.update(Buffer.from(challenge, 'hex'));
    const response = '00' + md5.digest('hex');

    await this.write('/login', { name: this.user, response });
  }

  // ── write a command ──────────────────────────────────────────────────────

  /**
   * @param {string} command  e.g. '/ppp/secret/print'
   * @param {object} params   key/value pairs → '=key=value' words
   * @param {string[]} extra  extra raw words (e.g. '?disabled=false')
   * @returns {Promise<object[]>} array of !re rows as plain objects
   */
  write(command, params = {}, extra = []) {
    return new Promise((resolve, reject) => {
      const words = [command];
      for (const [k, v] of Object.entries(params)) words.push(`=${k}=${k === 'password' ? reveal(v) : v}`);
      for (const w of extra) words.push(w);

      this._queue.push({ resolve, reject });
      this._socket.write(encodeSentence(words));
    });
  }

  // ── streaming parser ─────────────────────────────────────────────────────

  _process() {
    let pos = 0;
    while (pos < this._rxbuf.length) {
      const info = decodeLen(this._rxbuf, pos);
      if (!info) break;

      const { len, bytesRead } = info;
      pos += bytesRead;

      if (len === 0) {
        // End of sentence
        this._onSentence(this._sentence);
        this._sentence = [];
        continue;
      }

      if (pos + len > this._rxbuf.length) {
        // Not enough data yet — backtrack
        pos -= bytesRead;
        break;
      }

      this._sentence.push(this._rxbuf.slice(pos, pos + len).toString('utf8'));
      pos += len;
    }
    this._rxbuf = this._rxbuf.slice(pos);
  }

  _onSentence(words) {
    if (!words.length) return;
    const type = words[0];
    const data = parseWords(words.slice(1));

    if (type === '!re') {
      this._replies.push(data);
      return;
    }

    const pending = this._queue.shift();
    if (!pending) return;

    if (type === '!done') {
      pending.resolve(this._replies);
    } else if (type === '!trap' || type === '!fatal') {
      pending.reject(new Error(data.message || data.msg || type));
    }
    this._replies = [];
  }

  // ── close ────────────────────────────────────────────────────────────────

  close() {
    if (this._socket) {
      this._socket.destroy();
      this._socket    = null;
      this._connected = false;
    }
  }

}

// ── High-level helpers ────────────────────────────

/**
 * Run a block with a connected client, auto-close when done.
 * Uses a simple timer approach — no Promise.race, no orphaned rejections.
 * When the timer fires it destroys the socket, which causes any pending
 * cl.write() to reject via the 'close' event, naturally propagating the
 * error up through fn() without creating unhandled promise rejections.
 */
async function withClient(settings, fn) {
  const timeoutMs = settings.timeout || 10000;
  const client = new RouterOSClient(settings);
  // connect() has its own hardTimer for the TCP SYN phase
  await client.connect();
  // After connect, set an operation-level timer
  let opTimer = null;
  try {
    opTimer = setTimeout(() => client.close(), timeoutMs);
    return await fn(client);
  } finally {
    clearTimeout(opTimer);
    client.close();
  }
}

// ── REST API (RouterOS v7+) ───────────────────────────────────────────────────
// A separate HTTP service from the binary API above, and dramatically more reliable
// on a busy router: the binary API contends with the router's main workload and can
// stall for many seconds under load (PPPoE churn, large firewall tables), while REST
// answers promptly. Plain HTTP by default — SAME trust model as the binary API, which
// also sends credentials over an unencrypted TCP socket, so run both only on a trusted
// LAN / VPN. Pass rest_scheme:'https' only when the router has a valid (non-self-signed)
// certificate, since Node's fetch rejects self-signed certs.
//
// settings: { host, user|username, password, timeout?, rest_scheme? }
async function restCall(settings, method, path, body) {
  const user = settings.user || settings.username || '';
  const auth = 'Basic ' + Buffer.from(user + ':' + reveal(settings.password)).toString('base64');
  const safeBody = body && typeof body === 'object' && !Array.isArray(body)
    ? Object.fromEntries(Object.entries(body).map(([k, v]) => [k, k === 'password' ? reveal(v) : v]))
    : body;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), settings.timeout || 8000);
  try {
    const r = await fetch((settings.rest_scheme || 'http') + '://' + settings.host + path, {
      method,
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: safeBody != null ? JSON.stringify(safeBody) : undefined,
      signal: ac.signal,
    });
    const text = await r.text();
    let data; try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (r.status >= 400) {
      const e = new Error((data && data.detail) || ('HTTP ' + r.status + (typeof data === 'string' ? ' ' + data.slice(0, 120) : '')));
      e.status = r.status; e.data = data; throw e;
    }
    return data;
  } catch (e) {
    if (e.name === 'AbortError') { const t = new Error('REST timed out after ' + (settings.timeout || 8000) + 'ms'); t.status = 504; throw t; }
    throw e;
  } finally { clearTimeout(timer); }
}
// Convenience wrappers. RouterOS REST identifies rows by their '.id' (e.g. "*1A").
const restGet    = (s, path)           => restCall(s, 'GET', path);
const restAdd    = (s, path, body)     => restCall(s, 'PUT', path, body);                                     // create a row
const restSet    = (s, path, id, body) => restCall(s, 'PATCH', path + '/' + encodeURIComponent(id), body);    // update by .id
const restDelete = (s, path, id)       => restCall(s, 'DELETE', path + '/' + encodeURIComponent(id));         // remove by .id

// ── REST-backed drop-in for withClient ───────────────────────────────────────
// Same call shape as the binary client — `cl.write(command, params, extra)` — but every
// call goes over the REST API instead of the flaky binary protocol. This lets existing
// call sites move to REST with a one-word swap (withClient → withRestClient) and no other
// change. Supported actions: print/getall (with client-side ?key=value filtering), add,
// set, remove, enable, disable — which covers everything enforcement/sync/mikrotik.js do.
function _restWrite(rs) {
  return async function write(command, params = {}, extra = []) {
    const parts = String(command).split('/').filter(Boolean);   // ['ppp','secret','print']
    const action = parts[parts.length - 1];
    const menu = '/rest/' + parts.slice(0, -1).join('/');        // '/rest/ppp/secret'
    if (action === 'print' || action === 'getall') {
      let rows = await restCall(rs, 'GET', menu);
      // Single-value menus (/system/resource, /ip/dns, /ip/proxy) return one object, not a
      // list — wrap it so callers still get an array, matching the binary client's shape.
      rows = Array.isArray(rows) ? rows : (rows && typeof rows === 'object' ? [rows] : []);
      // Client-side equality filter for the simple ?key=value query words the callers use
      // (e.g. ['?service=pppoe'], ['?name=foo']). Reliable regardless of REST query quirks.
      for (const e of extra) {
        const m = /^\?([a-zA-Z0-9._-]+)=([\s\S]*)$/.exec(String(e));
        if (m) rows = rows.filter(r => String(r[m[1]] == null ? '' : r[m[1]]) === m[2]);
      }
      return rows;
    }
    if (action === 'add')    { const r = await restCall(rs, 'PUT', menu, params); return r ? [r] : []; }
    if (action === 'set')    { const b = { ...params }; const id = b['.id']; delete b['.id']; await restCall(rs, 'PATCH', menu + '/' + encodeURIComponent(id), b); return []; }
    if (action === 'remove') { await restCall(rs, 'DELETE', menu + '/' + encodeURIComponent(params['.id'])); return []; }
    if (action === 'enable') { await restCall(rs, 'PATCH', menu + '/' + encodeURIComponent(params['.id']), { disabled: 'false' }); return []; }
    if (action === 'disable'){ await restCall(rs, 'PATCH', menu + '/' + encodeURIComponent(params['.id']), { disabled: 'true' }); return []; }
    throw new Error('withRestClient: unsupported command action "' + action + '" in ' + command);
  };
}
async function withRestClient(settings, fn) {
  const rs = {
    host: settings.host, user: settings.user || settings.username, password: reveal(settings.password),
    timeout: settings.timeout || 10000, rest_scheme: settings.rest_scheme,
  };
  const cl = { write: _restWrite(rs) };
  return fn(cl);
}

module.exports = { RouterOSClient, withClient, withRestClient, restCall, restGet, restAdd, restSet, restDelete };
