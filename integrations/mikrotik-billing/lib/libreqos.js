'use strict';
/* ───────────────────────────────────────────────────────────────────────────────
 * LibreQoS integration — generate ShapedDevices.csv from the billing DB + live router.
 *
 * LibreQoS (inline CAKE shaper) is driven by ShapedDevices.csv: one circuit per subscriber,
 * mapping their IP(s) to a Min (CIR, guaranteed) and Max (ceiling) rate. We build it from what
 * the network ALREADY provisions, so the shaper mirrors today's behaviour exactly — a safe
 * migration, not a re-rating:
 *   • rate  ← the MikroTik PPP profile's rate-limit (plans.speed_down is unpopulated here; the
 *             real limits live on the profiles, keyed by plans.mikrotik_profile).
 *   • IP    ← the client's CURRENT PPPoE session address (/ppp/active) — PPPoE hands out pool IPs,
 *             so this is refreshed each run.
 *   • who   ← active, non-suspended clients only; the non-payment / walled-garden profile is skipped.
 *
 * RouterOS rate-limit format (PPP): "rx/tx  rxBurst/txBurst  rxThr/txThr  rxTime/txTime  prio  rxMin/txMin"
 * where rx = client UPLOAD, tx = client DOWNLOAD. base (field 0) is the sustained cap; burst is a
 * temporary RouterOS mechanism CAKE doesn't need — so Max = base by default (setting the burst as
 * Max would silently upgrade everyone's sustained rate). Min = the profile's own rate-min when set,
 * else a fraction of Max.
 *
 * PLACEMENT CAVEAT: sessions get CGNAT 172.16.x addresses, so LibreQoS must sit where it sees those
 * (between PPPoE termination and NAT/upstream). Placed after NAT it would only see public IPs and
 * this CSV wouldn't match. See the deployment notes with the route.
 * ─────────────────────────────────────────────────────────────────────────────── */
const db = require('../db/database');
const { withRestClient } = require('./routeros');

const NONPAY_PROFILES = new Set(['non-payment', 'walled-garden', 'walledgarden', 'blocked']);

// "8M", "75000K", "1G", "512" → Mbps (number). Bare number is treated as bits/s.
function toMbps(tok) {
  if (!tok) return 0;
  const m = String(tok).trim().match(/^([\d.]+)\s*([kmg]?)$/i);
  if (!m) return 0;
  const v = parseFloat(m[1]); const u = (m[2] || '').toLowerCase();
  if (u === 'g') return v * 1000;
  if (u === 'm') return v;
  if (u === 'k') return v / 1000;
  return v / 1e6;                       // bare = bits per second
}
// A "rx/tx" pair → { up, down } in Mbps (rx = upload, tx = download; tx defaults to rx if omitted).
function pair(field) {
  if (!field || !field.includes('/')) { const v = toMbps(field); return { up: v, down: v }; }
  const [rx, tx] = field.split('/');
  return { up: toMbps(rx), down: toMbps(tx) };
}
/* Parse a full RouterOS rate-limit string into Max (base) + Min (rate-min) up/down in Mbps.
 * Fields: 0=base 1=burst 2=threshold 3=burst-time 4=priority 5=rate-min. Only 0 (and sometimes 5)
 * are used here. opts.useBurst → take field 1 (burst) as Max instead of base. */
function parseRateLimit(s, opts = {}) {
  const fields = String(s || '').trim().split(/\s+/).filter(Boolean);
  if (!fields.length) return null;
  const base = pair(fields[0]);
  const burst = fields[1] && fields[1].includes('/') ? pair(fields[1]) : null;
  const min = fields[5] && fields[5].includes('/') ? pair(fields[5]) : null;
  const max = (opts.useBurst && burst) ? burst : base;
  return { max, min, base, burst };
}

// Read the live router: profile name → rate-limit string, and username → current session IP.
async function readRouterState(router) {
  const out = { profileRate: {}, active: {} };
  await withRestClient({ host: router.host, port: router.port, user: router.username, password: router.password }, async cl => {
    for (const p of await cl.write('/ppp/profile/print')) out.profileRate[p.name] = p['rate-limit'] || '';
    for (const a of await cl.write('/ppp/active/print')) if (a.name && a.address) out.active[a.name] = a.address;
  });
  return out;
}

/* Build the ShapedDevices rows. opts:
 *   useBurst  – Max = burst rate instead of base (default false: faithful, base = sustained cap)
 *   minRatio  – when a profile has no rate-min, Min = Max*minRatio (default 0.1), floored at floorMbps
 *   floorMbps – smallest Min (default 1)
 *   includeFree – include is_free clients (default true; they still get service)
 * Returns { rows, skipped, stats }. Pure read of DB + provided router state — no writes, no I/O. */
function buildRows(state, opts = {}) {
  const minRatio = opts.minRatio != null ? +opts.minRatio : 0.1;
  const floor = opts.floorMbps != null ? +opts.floorMbps : 1;
  const includeFree = opts.includeFree !== false;

  const clients = db.prepare(`
    SELECT c.id, c.account_no, c.name, c.pppoe_username, c.is_free, c.barangay,
           p.name AS plan_name, p.mikrotik_profile, p.speed_down, p.speed_up
    FROM clients c LEFT JOIN plans p ON c.plan_id = p.id
    WHERE c.status='active' AND c.pppoe_username IS NOT NULL AND c.pppoe_username <> ''`).all();

  const rows = [], skipped = [];
  const stats = { active_clients: clients.length, no_session: 0, no_rate: 0, nonpay: 0, free: 0 };

  for (const c of clients) {
    const ip = state.active[c.pppoe_username];
    if (!ip) { stats.no_session++; skipped.push({ acct: c.account_no, why: 'no active PPPoE session' }); continue; }
    const profile = c.mikrotik_profile || c.plan_name;
    if (profile && NONPAY_PROFILES.has(String(profile).toLowerCase())) { stats.nonpay++; skipped.push({ acct: c.account_no, why: 'non-payment profile' }); continue; }
    if (c.is_free) stats.free++;
    if (c.is_free && !includeFree) { skipped.push({ acct: c.account_no, why: 'free client excluded' }); continue; }

    // Rate: prefer the live profile's rate-limit; fall back to plans.speed_* if the profile is missing.
    let max, min;
    const rl = profile && state.profileRate[profile];
    const parsed = rl ? parseRateLimit(rl, { useBurst: !!opts.useBurst }) : null;
    if (parsed) { max = parsed.max; min = parsed.min; }
    else if (c.speed_down > 0 || c.speed_up > 0) { max = { down: c.speed_down, up: c.speed_up }; min = null; }
    else { stats.no_rate++; skipped.push({ acct: c.account_no, why: 'no rate on profile "' + profile + '" and plan has no speed' }); continue; }

    const dnMax = Math.max(max.down || 0, 0.1), upMax = Math.max(max.up || 0, 0.1);
    const dnMin = min && min.down ? min.down : Math.max(floor, +(dnMax * minRatio).toFixed(2));
    const upMin = min && min.up ? min.up : Math.max(floor, +(upMax * minRatio).toFixed(2));

    rows.push({
      circuitId: c.account_no || ('client-' + c.id),
      circuitName: c.name || c.account_no || ('client-' + c.id),
      deviceId: c.pppoe_username,
      deviceName: c.pppoe_username,
      parentNode: c.barangay || '',                 // topology: barangay for now; OLT/PON later
      mac: '',
      ipv4: ip,
      ipv6: '',
      downMin: dnMin, upMin: upMin, downMax: dnMax, upMax: upMax,
      comment: (c.plan_name || '') + (c.is_free ? ' (free)' : ''),
    });
  }
  return { rows, skipped, stats };
}

const CSV_HEADER = 'Circuit ID,Circuit Name,Device ID,Device Name,Parent Node,MAC,IPv4,IPv6,Download Min Mbps,Upload Min Mbps,Download Max Mbps,Upload Max Mbps,Comment';
const q = v => { const s = String(v == null ? '' : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
function toCsv(rows) {
  return [CSV_HEADER].concat(rows.map(r => [
    r.circuitId, r.circuitName, r.deviceId, r.deviceName, r.parentNode, r.mac, r.ipv4, r.ipv6,
    r.downMin, r.upMin, r.downMax, r.upMax, r.comment,
  ].map(q).join(','))).join('\n') + '\n';
}

// Convenience: read the live router and build everything in one call.
async function generate(router, opts = {}) {
  const state = await readRouterState(router);
  const built = buildRows(state, opts);
  return { ...built, csv: toCsv(built.rows), session_count: Object.keys(state.active).length };
}

module.exports = { parseRateLimit, buildRows, toCsv, readRouterState, generate, toMbps };
