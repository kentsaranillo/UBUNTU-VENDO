'use strict';
/**
 * ZKTeco time-attendance client — zero-dependency implementation of the
 * ZKTeco / ZKAccess "ZK protocol" on **port 4370** (node:net + node:dgram only).
 *
 * WHY THIS EXISTS
 * ---------------
 * ZKTeco standalone terminals (K40, F18, F19, MB460, iFace, uFace, etc.) do
 * NOT expose an HTTP / REST API. Port 4370 speaks a proprietary little-endian
 * binary protocol — so a browser `fetch('http://<device>:4370/...')` can never
 * work. This module talks the real protocol from the *server* (same LAN as the
 * device), mirroring the from-scratch approach of lib/routeros.js.
 *
 * TRANSPORT: some devices only accept **TCP**, others only **UDP** on 4370.
 * `transport:'auto'` (used by the helpers) tries TCP first, then UDP — a TCP
 * timeout on a UDP-only device is the #1 cause of "connection timed out".
 *
 * Reference: the open ZK protocol as implemented by pyzk / node-zklib.
 *
 * Usage:
 *   const zk = require('./lib/zkteco');
 *   const info = await zk.test({ host:'172.16.20.11' });            // {time, transport}
 *   const logs = await zk.getAttendance({ host:'172.16.20.11' });   // [{user_id,timestamp,status,punch}]
 */
const net   = require('net');   // TCP transport
const dgram = require('dgram');  // UDP transport

// ── Command codes ───────────────────────────────────────────────────────────
const CMD = {
  CONNECT: 1000, EXIT: 1001, ENABLE: 1002, DISABLE: 1003,
  ACK_OK: 2000, ACK_ERROR: 2001, ACK_DATA: 2002, ACK_UNAUTH: 2005,
  AUTH: 1102,
  PREPARE_DATA: 1500, DATA: 1501, FREE_DATA: 1502, DATA_WRRQ: 1503, DATA_RDY: 1504,
  ATTLOG_RRQ: 13, GET_TIME: 201,
};
const START = Buffer.from([0x50, 0x50, 0x82, 0x7d]); // TCP frame magic (0x5050,0x7d82 LE)

// ── Checksum (16-bit ones-complement over 2-byte words) ─────────────────────
function checksum(buf) {
  let sum = 0, i = 0;
  while (i + 1 < buf.length) { sum += buf.readUInt16LE(i); i += 2; if (sum > 0xFFFF) sum -= 0xFFFF; }
  if (i < buf.length) sum += buf[i];
  while (sum > 0xFFFF) sum -= 0xFFFF;
  sum = ~sum;
  while (sum < 0) sum += 0xFFFF;
  return sum & 0xFFFF;
}

// ── Comm-key hashing (devices with a numeric COMM password) ─────────────────
function makeCommKey(key, sessionId, ticks = 50) {
  key = key >>> 0; sessionId = sessionId >>> 0;
  let k = 0;
  for (let i = 0; i < 32; i++) k = (key & (1 << i)) ? ((k << 1) | 1) : (k << 1);
  k = (k + sessionId) >>> 0;
  const b = Buffer.alloc(4); b.writeUInt32LE(k, 0);
  b[0] ^= 'Z'.charCodeAt(0); b[1] ^= 'K'.charCodeAt(0);
  b[2] ^= 'S'.charCodeAt(0); b[3] ^= 'O'.charCodeAt(0);
  const h0 = b.readUInt16LE(0), h1 = b.readUInt16LE(2);
  const s = Buffer.alloc(4); s.writeUInt16LE(h1, 0); s.writeUInt16LE(h0, 2);
  const B = ticks & 0xff;
  s[0] ^= B; s[1] ^= B; s[2] = B; s[3] ^= B;
  return s;
}

// ── ZK 4-byte packed time codec ─────────────────────────────────────────────
function decodeTime(t) {
  let sec = t % 60; t = Math.floor(t / 60);
  let min = t % 60; t = Math.floor(t / 60);
  let hour = t % 24; t = Math.floor(t / 24);
  let day = (t % 31) + 1; t = Math.floor(t / 31);
  let month = (t % 12) + 1; t = Math.floor(t / 12);
  let year = t + 2000;
  return new Date(year, month - 1, day, hour, min, sec);
}
function encodeTime(d) {
  return ((d.getFullYear() % 100) * 12 * 31 + d.getMonth() * 31 + (d.getDate() - 1)) * (24 * 60 * 60)
    + (d.getHours() * 60 + d.getMinutes()) * 60 + d.getSeconds();
}

// ── Client ──────────────────────────────────────────────────────────────────
class ZKClient {
  constructor({ host, port = 4370, password = 0, timeout = 6000, transport = 'tcp' }) {
    this.host = host; this.port = port; this.password = +password || 0;
    this.timeout = timeout; this.transport = transport === 'udp' ? 'udp' : 'tcp';
    // replyId starts at USHRT_MAX-1 so the first (CONNECT) packet matches the
    // ZK "reply-id off-by-one" quirk that real devices validate (see _send).
    this.sessionId = 0; this.replyId = 0xFFFE;
    this.sock = null; this._buf = Buffer.alloc(0); this._frames = []; this._waiter = null;
  }

  // Parse a bare packet (command,checksum,session,reply,data) into a frame
  _pushPacket(payload) {
    if (payload.length < 8) return;
    const frame = {
      command: payload.readUInt16LE(0),
      session: payload.readUInt16LE(4),
      reply: payload.readUInt16LE(6),
      data: payload.slice(8),
    };
    if (this._waiter) { const w = this._waiter; this._waiter = null; w.resolve(frame); }
    else this._frames.push(frame);
  }

  // TCP: reassemble START(4)+len(4)+payload(len) frames from the byte stream
  _onTcpData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    while (this._buf.length >= 8) {
      if (!(this._buf[0] === 0x50 && this._buf[1] === 0x50)) { this._buf = this._buf.slice(1); continue; }
      const len = this._buf.readUInt32LE(4);
      if (this._buf.length < 8 + len) break;
      const payload = this._buf.slice(8, 8 + len);
      this._buf = this._buf.slice(8 + len);
      this._pushPacket(payload);
    }
  }

  _readFrame() {
    if (this._frames.length) return Promise.resolve(this._frames.shift());
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this._waiter = null;
        reject(new Error('Device timed out (no reply on ' + this.transport.toUpperCase() + '). Check IP, that port ' + this.port + ' is open, and that the server shares the device network.'));
      }, this.timeout);
      this._waiter = { resolve: (f) => { clearTimeout(t); resolve(f); }, reject };
    });
  }

  _send(command, data) {
    data = data || Buffer.alloc(0);
    const pkt = Buffer.alloc(8 + data.length);
    pkt.writeUInt16LE(command, 0);
    pkt.writeUInt16LE(0, 2);              // checksum placeholder
    pkt.writeUInt16LE(this.sessionId, 4);
    pkt.writeUInt16LE(this.replyId, 6);
    data.copy(pkt, 8);
    pkt.writeUInt16LE(checksum(pkt), 2);          // checksum computed with the CURRENT replyId
    this.replyId = (this.replyId + 1) % 0xFFFF;   // ZK reply-id quirk (pyzk/node-zklib; devices validate it)
    pkt.writeUInt16LE(this.replyId, 6);           // ...but the wire carries replyId+1
    if (this.transport === 'tcp') {
      const top = Buffer.alloc(8);
      START.copy(top, 0); top.writeUInt32LE(pkt.length, 4);
      this.sock.write(Buffer.concat([top, pkt]));
    } else {
      this.sock.send(pkt, 0, pkt.length, this.port, this.host);
    }
  }

  async _command(command, data) { this._send(command, data); return this._readFrame(); }

  connect() {
    return this.transport === 'tcp' ? this._connectTcp() : this._connectUdp();
  }

  async _handshake() {
    let r = await this._command(CMD.CONNECT);
    this.sessionId = r.session;
    if (r.command === CMD.ACK_UNAUTH) {
      r = await this._command(CMD.AUTH, makeCommKey(this.password, this.sessionId));
      if (r.command !== CMD.ACK_OK) throw new Error('Device rejected COMM key (auth failed). Enter the correct Comm Key.');
    } else if (r.command !== CMD.ACK_OK) {
      throw new Error('Device refused connection (code ' + r.command + ').');
    }
    return this;
  }

  _connectTcp() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      let settled = false;
      const fail = (e) => { if (!settled) { settled = true; sock.destroy(); reject(e); } };
      sock.setTimeout(this.timeout);
      sock.on('timeout', () => fail(new Error('Connection timed out to ' + this.host + ':' + this.port + ' (TCP).')));
      sock.on('error', (e) => fail(new Error('Cannot reach device ' + this.host + ':' + this.port + ' (TCP) — ' + e.message)));
      // Guard the data handler: a parse throw here would otherwise be an uncaught
      // exception (async event callback) and crash the whole server process.
      sock.on('data', (c) => { try { this._onTcpData(c); } catch (e) { fail(new Error('TCP parse error — ' + e.message)); } });
      sock.on('connect', async () => {
        this.sock = sock;
        try { await this._handshake(); settled = true; resolve(this); }
        catch (e) { fail(e); }
      });
    });
  }

  _connectUdp() {
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      this.sock = sock;
      let settled = false;
      const fail = (e) => { if (!settled) { settled = true; try { sock.close(); } catch (_) {} reject(e); } };
      sock.on('error', (e) => fail(new Error('UDP socket error — ' + e.message)));
      // Guard against a parse throw crashing the process (async event callback).
      sock.on('message', (msg) => { try { this._pushPacket(msg); } catch (e) { fail(new Error('UDP parse error — ' + e.message)); } });   // each datagram = one packet
      // exclusive:true is load-bearing. Under a cluster worker (PM2 cluster mode) a
      // default bind routes through the primary to share the handle; Windows cannot
      // pass UDP handles, and the resulting ENOTSUP is emitted on the cluster Worker
      // object — no listener on THIS socket can catch it, so it kills the process.
      // An exclusive socket never enters that IPC path.
      sock.bind({ exclusive: true }, () => {
        this._handshake().then(() => { settled = true; resolve(this); }).catch(fail);
      });
    });
  }

  async disconnect() {
    try { this._send(CMD.EXIT); } catch (_) {}
    try { if (this.transport === 'tcp') this.sock && this.sock.destroy(); else this.sock && this.sock.close(); } catch (_) {}
  }

  async getTime() {
    const r = await this._command(CMD.GET_TIME);
    if (r.command !== CMD.ACK_OK || r.data.length < 4) throw new Error('Device did not return its clock.');
    return decodeTime(r.data.readUInt32LE(0));
  }

  // Read a large dataset (attendance). Tries buffered read (modern), then a
  // direct streamed read (older devices) as a fallback.
  async _readData(rrq) {
    const cs = Buffer.alloc(11);
    cs.writeUInt8(1, 0); cs.writeInt16LE(rrq, 1); cs.writeInt32LE(0, 3); cs.writeInt32LE(0, 7);
    let reply = null;
    try { reply = await this._command(CMD.DATA_WRRQ, cs); } catch (_) { reply = null; }
    if (reply && reply.command === CMD.DATA) return reply.data;
    if (reply && (reply.command === CMD.ACK_OK || reply.command === CMD.PREPARE_DATA) && reply.data.length >= 5) {
      const size = reply.data.readUInt32LE(1);
      const out = await this._readChunks(size);
      try { await this._command(CMD.FREE_DATA); } catch (_) {}
      return out;
    }
    // Direct fallback: ask for the log outright and read the PREPARE_DATA/DATA stream.
    const r2 = await this._command(rrq);
    if (r2.command === CMD.DATA) return r2.data;
    if (r2.command === CMD.PREPARE_DATA && r2.data.length >= 4) return this._collectStream(r2.data.readUInt32LE(0));
    if (r2.command === CMD.ACK_OK) return Buffer.alloc(0);
    throw new Error('Device did not return attendance (code ' + r2.command + ').');
  }

  async _readChunks(size) {
    const MAX = 0xFFc0;
    const parts = []; let start = 0, remaining = size;
    while (remaining > 0) {
      const want = Math.min(remaining, MAX);
      parts.push(await this._readChunk(start, want));
      start += want; remaining -= want;
    }
    return Buffer.concat(parts);
  }

  async _readChunk(start, size) {
    const cs = Buffer.alloc(8);
    cs.writeInt32LE(start, 0); cs.writeInt32LE(size, 4);
    this._send(CMD.DATA_RDY, cs);
    return this._collectStream(size);
  }

  // Collect DATA frames until `size` bytes gathered (or ACK ends the stream).
  async _collectStream(size) {
    const parts = []; let got = 0;
    while (got < size) {
      const f = await this._readFrame();
      if (f.command === CMD.PREPARE_DATA) continue;
      if (f.command === CMD.DATA) { parts.push(f.data); got += f.data.length; continue; }
      if (f.command === CMD.ACK_OK) break;
      if (f.command === CMD.ACK_ERROR || f.command === CMD.ACK_UNAUTH) throw new Error('Device error while reading log.');
      break;
    }
    return Buffer.concat(parts).slice(0, size);
  }

  async getAttendance() {
    try { await this._command(CMD.DISABLE, Buffer.from([0, 0, 0, 0])); } catch (_) {}
    let data;
    try { data = await this._readData(CMD.ATTLOG_RRQ); }
    finally { try { await this._command(CMD.ENABLE); } catch (_) {} }

    if (!data || data.length < 40) return [];
    let off = (data.length % 40 === 4) ? 4 : 0;   // most TCP devices prefix a 4-byte total size
    const out = [];
    while (off + 40 <= data.length) {
      const user_id = data.toString('latin1', off + 2, off + 26).split('\0')[0].trim();
      const ts = data.readUInt32LE(off + 27);
      const status = data[off + 31];
      const punch = data[off + 32];
      if (ts) out.push({ user_id, timestamp: decodeTime(ts), status, punch });
      off += 40;
    }
    return out;
  }
}

// ── Convenience wrappers ────────────────────────────────────────────────────
async function withDevice(opts, fn) {
  const cl = new ZKClient(opts);
  await cl.connect();
  try { return await fn(cl); } finally { await cl.disconnect(); }
}

// Try TCP first, then UDP. Returns { transport, result } or throws a combined error.
// TCP first on purpose: modern ZKTeco devices speak TCP on 4370, and the UDP path
// is fragile on Windows (ICMP "port unreachable" can surface as a hard socket fault).
async function withDeviceAuto(opts, fn) {
  const wanted = opts.transport && opts.transport !== 'auto' ? [opts.transport] : ['tcp', 'udp'];
  let lastErr;
  for (const transport of wanted) {
    try {
      const cl = new ZKClient(Object.assign({}, opts, { transport }));
      await cl.connect();
      try { return { transport, result: await fn(cl) }; }
      finally { await cl.disconnect(); }
    } catch (e) { lastErr = e; }
  }
  throw new Error((lastErr && lastErr.message) || 'Could not connect over TCP or UDP.');
}

async function test(opts) {
  const { transport, result } = await withDeviceAuto(opts, (cl) => cl.getTime());
  return { time: result, transport };
}
async function getAttendance(opts) {
  const { transport, result } = await withDeviceAuto(opts, (cl) => cl.getAttendance());
  result._transport = transport;
  return result;
}

module.exports = { ZKClient, withDevice, withDeviceAuto, test, getAttendance, checksum, makeCommKey, decodeTime, encodeTime };

// ── Self-test for the deterministic pieces (run: node lib/zkteco.js) ─────────
if (require.main === module) {
  let ok = true;
  const eq = (name, got, want) => { const p = String(got) === String(want); if (!p) ok = false; console.log((p ? 'PASS ' : 'FAIL ') + name + '  got=' + got + ' want=' + want); };

  // CONNECT uses the reply-id quirk: checksum over replyId 0xFFFE, wire carries replyId 0.
  const chkSrc = Buffer.from([0xe8, 0x03, 0x00, 0x00, 0x00, 0x00, 0xfe, 0xff]);
  const ck = checksum(chkSrc);
  eq('connect checksum (quirk)', ck, 64535);           // 0xFC17
  const wirePkt = Buffer.from([0xe8, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  wirePkt.writeUInt16LE(ck, 2);
  const wire = Buffer.concat([START, (() => { const b = Buffer.alloc(4); b.writeUInt32LE(8, 0); return b; })(), wirePkt]);
  eq('wire(CONNECT) hex', wire.toString('hex'), '5050827d08000000e80317fc00000000');

  const d = new Date(2026, 6, 5, 14, 37, 20);
  eq('time round-trip', decodeTime(encodeTime(d)).getTime(), d.getTime());
  const d2 = new Date(2024, 0, 1, 0, 0, 0);
  eq('time round-trip #2', decodeTime(encodeTime(d2)).getTime(), d2.getTime());

  eq('commkey len', makeCommKey(0, 1).length, 4);

  console.log(ok ? '\nALL PROTOCOL SELF-TESTS PASSED' : '\nSELF-TESTS FAILED');
  process.exit(ok ? 0 : 1);
}
