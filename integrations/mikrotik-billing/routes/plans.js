'use strict';
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { withRestClient: withClient } = require('../lib/routeros');   // PPP-profile sync over REST (reliable)

const n = v => (v == null || v === '') ? null : v;

// ── MikroTik PPP-profile sync ─────────────────────────────────────────────────
// A plan maps to a PPPoE profile. rate-limit on a PPPoE server is rx/tx from the
// router's view: rx = client upload, tx = client download → "<up>M/<down>M".
function activeRouter() {
  return db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 ORDER BY id LIMIT 1").get();
}
function rateLimit(plan) {
  const up = +plan.speed_up || 0, down = +plan.speed_down || 0;
  if (!up && !down) return '';
  return `${up || down}M/${down || up}M`;
}
// Create or update the profile (renames when the profile name changed).
async function syncProfile(plan, oldName) {
  const rt = activeRouter();
  if (!rt) return 'no router configured';
  const name = plan.mikrotik_profile || plan.name;
  const rl = rateLimit(plan);
  try {
    await withClient({ host: rt.host, port: rt.port, user: rt.username, password: rt.password, timeout: 7000 }, async cl => {
      const profiles = await cl.write('/ppp/profile/print');
      const existing = profiles.find(p => p.name === (oldName || name)) || profiles.find(p => p.name === name);
      const params = { name };
      if (rl) params['rate-limit'] = rl;
      if (existing) await cl.write('/ppp/profile/set', { '.id': existing['.id'], ...params });
      else          await cl.write('/ppp/profile/add', params);
    });
    return 'synced to router';
  } catch (e) { return 'router not reached: ' + e.message; }
}
async function removeProfile(name) {
  const rt = activeRouter();
  if (!rt) return 'no router configured';
  try {
    await withClient({ host: rt.host, port: rt.port, user: rt.username, password: rt.password, timeout: 7000 }, async cl => {
      const profiles = await cl.write('/ppp/profile/print');
      const p = profiles.find(x => x.name === name);
      if (p) await cl.write('/ppp/profile/remove', { '.id': p['.id'] });
    });
    return 'removed from router';
  } catch (e) { return 'router not reached (profile may be in use): ' + e.message; }
}

router.get('/', (req, res) => {
  try {
    res.json(db.prepare('SELECT * FROM plans ORDER BY price').all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', async (req, res) => {
  try {
    const { name, speed_down, speed_up, price, billing_cycle, description, mikrotik_profile, code } = req.body;
    if (!name) return res.status(400).json({ error: 'Name is required' });
    const profile = n(mikrotik_profile) || n(name);
    const result = db.prepare(
      'INSERT INTO plans (name, speed_down, speed_up, price, billing_cycle, description, mikrotik_profile, code) VALUES (?,?,?,?,?,?,?,?)'
    ).run(n(name), n(speed_down) ?? 0, n(speed_up) ?? 0, n(price) ?? 0, n(billing_cycle) || 'monthly', n(description), profile, n(code));
    // Push the PPPoE profile to the router (DB save already succeeded).
    const mikrotik = await syncProfile({ name, speed_down, speed_up, mikrotik_profile: profile });
    res.json({ id: result.lastInsertRowid, mikrotik });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id', async (req, res) => {
  try {
    const { name, speed_down, speed_up, price, billing_cycle, description, mikrotik_profile, code } = req.body;
    const prev = db.prepare('SELECT mikrotik_profile, name, billing_cycle FROM plans WHERE id=?').get(req.params.id);
    const newProfile = n(mikrotik_profile) || n(name);
    // Never wipe billing_cycle when the field is omitted — an empty value here
    // would drop the plan's clients from monthly auto-invoice generation.
    const cycle = n(billing_cycle) || (prev && prev.billing_cycle) || 'monthly';
    db.prepare(
      'UPDATE plans SET name=?, speed_down=?, speed_up=?, price=?, billing_cycle=?, description=?, mikrotik_profile=?, code=? WHERE id=?'
    ).run(n(name), n(speed_down) ?? 0, n(speed_up) ?? 0, n(price) ?? 0, cycle, n(description), newProfile, n(code), req.params.id);
    const oldName = prev ? (prev.mikrotik_profile || prev.name) : null;
    const mikrotik = await syncProfile({ name, speed_down, speed_up, mikrotik_profile: newProfile }, oldName);
    res.json({ message: 'Updated', mikrotik });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', async (req, res) => {
  try {
    const plan = db.prepare('SELECT mikrotik_profile, name FROM plans WHERE id=?').get(req.params.id);
    db.prepare('DELETE FROM plans WHERE id=?').run(req.params.id);
    let mikrotik = 'skipped';
    if (plan) mikrotik = await removeProfile(plan.mikrotik_profile || plan.name);
    res.json({ message: 'Deleted', mikrotik });
  } catch (e) { res.status(400).json({ error: 'Plan in use by clients' }); }
});

// Push every plan's profile to the router in one session (after it's been offline).
router.post('/sync-all', async (req, res) => {
  try {
    const rt = activeRouter();
    if (!rt) return res.status(400).json({ error: 'No enabled router configured' });
    const plans = db.prepare('SELECT * FROM plans').all();
    const results = [];
    try {
      await withClient({ host: rt.host, port: rt.port, user: rt.username, password: rt.password, timeout: 15000 }, async cl => {
        const profiles = await cl.write('/ppp/profile/print');
        const byName = Object.fromEntries(profiles.map(p => [p.name, p]));
        for (const plan of plans) {
          const name = plan.mikrotik_profile || plan.name;
          const params = { name };
          const rl = rateLimit(plan);
          if (rl) params['rate-limit'] = rl;
          try {
            const existing = byName[name];
            if (existing) { await cl.write('/ppp/profile/set', { '.id': existing['.id'], ...params }); results.push({ plan: name, status: 'updated' }); }
            else          { await cl.write('/ppp/profile/add', params); results.push({ plan: name, status: 'created' }); }
          } catch (e) { results.push({ plan: name, status: 'error: ' + e.message }); }
        }
      });
    } catch (e) { return res.status(502).json({ error: 'Router not reached: ' + e.message }); }
    res.json({
      ok: true, total: plans.length,
      created: results.filter(r => r.status === 'created').length,
      updated: results.filter(r => r.status === 'updated').length,
      errors:  results.filter(r => r.status.startsWith('error')).length,
      results,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Lock in per-client amounts + report profile/price mismatches ──────────────
// Non-destructive: backfills clients.monthly_amount from their current plan price
// (so every client keeps their real rate), then returns a list of clients whose
// amount does NOT match their MikroTik profile's standard price — for the owner to
// reassign to the proper plan later. Does NOT change plans or plan assignments.
router.post('/lock-amounts', (req, res) => {
  try {
    try { db.exec('ALTER TABLE clients ADD COLUMN monthly_amount REAL'); } catch (_) {}
    const filled = db.prepare(`UPDATE clients SET monthly_amount = (SELECT price FROM plans WHERE plans.id = clients.plan_id)
      WHERE monthly_amount IS NULL AND plan_id IS NOT NULL`).run().changes;

    // Standard price implied by the profile name (e.g. PLAN850 -> 850). Used only to flag mismatches.
    const stdFor = prof => { const m = String(prof || '').match(/(\d{3,5})/); return m ? +m[1] : null; };
    const rows = db.prepare(`SELECT c.id, c.name, c.pppoe_username AS username, COALESCE(c.monthly_amount,0) AS amount,
        p.name AS plan_name, p.mikrotik_profile AS profile
      FROM clients c JOIN plans p ON c.plan_id = p.id ORDER BY c.name`).all();
    const mismatches = [];
    for (const r of rows) {
      const std = stdFor(r.profile);
      if (std == null) { mismatches.push({ ...r, standard: null, reason: 'non-standard profile' }); continue; }
      if (Math.abs((r.amount || 0) - std) > 0.01) mismatches.push({ ...r, standard: std, reason: 'amount ≠ profile price' });
    }
    res.json({ ok: true, amounts_backfilled: filled, total_clients: rows.length, mismatch_count: mismatches.length, mismatches });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Consolidate to ONE plan per MikroTik profile (amounts preserved) ──────────
// 1) backfill clients.monthly_amount from current plan price (no bill changes),
// 2) one canonical plan per mikrotik_profile (default price = the most common
//    amount on that profile), 3) reassign clients, 4) delete now-empty plans.
router.post('/consolidate', (req, res) => {
  try {
    try { db.exec('ALTER TABLE clients ADD COLUMN monthly_amount REAL'); } catch (_) {}
    db.prepare(`UPDATE clients SET monthly_amount = (SELECT price FROM plans WHERE plans.id = clients.plan_id)
      WHERE monthly_amount IS NULL AND plan_id IS NOT NULL`).run();

    const before = db.prepare('SELECT COUNT(*) n FROM plans').get().n;
    // snapshot each client's effective bill BEFORE, to verify nothing changes after
    const billBefore = {}; db.prepare('SELECT id, COALESCE(monthly_amount,0) AS amt FROM clients').all().forEach(r => billBefore[r.id] = r.amt);

    const rows = db.prepare(`SELECT c.id AS cid, COALESCE(c.monthly_amount,0) AS amt, p.mikrotik_profile AS prof, p.speed_down AS sd, p.speed_up AS su
      FROM clients c JOIN plans p ON c.plan_id = p.id WHERE p.mikrotik_profile IS NOT NULL AND p.mikrotik_profile != ''`).all();
    const groups = {}; for (const r of rows) (groups[r.prof] = groups[r.prof] || []).push(r);

    const summary = { plans_before: before, profiles: {}, reassigned: 0 };
    const tx = db.transaction(() => {
      for (const prof in groups) {
        const grp = groups[prof];
        const cnt = {}; grp.forEach(r => { cnt[r.amt] = (cnt[r.amt] || 0) + 1; });
        const mode = +Object.entries(cnt).sort((a, b) => b[1] - a[1])[0][0];
        const sd = grp.find(r => r.sd)?.sd || 0, su = grp.find(r => r.su)?.su || 0;
        let canon = db.prepare('SELECT id FROM plans WHERE mikrotik_profile=? ORDER BY (name=?) DESC, id ASC LIMIT 1').get(prof, prof);
        let canonId;
        if (canon) { canonId = canon.id; db.prepare("UPDATE plans SET name=?, price=?, speed_down=?, speed_up=?, mikrotik_profile=?, billing_cycle=COALESCE(billing_cycle,'monthly') WHERE id=?").run(prof, mode, sd, su, prof, canonId); }
        else { canonId = db.prepare("INSERT INTO plans (name,speed_down,speed_up,price,billing_cycle,mikrotik_profile,description) VALUES (?,?,?,?, 'monthly', ?, ?)").run(prof, sd, su, mode, prof, 'Router profile').lastInsertRowid; }
        const upd = db.prepare('UPDATE clients SET plan_id=? WHERE id=?');
        for (const r of grp) { upd.run(canonId, r.cid); summary.reassigned++; }
        summary.profiles[prof] = { plan_id: canonId, default_price: mode, clients: grp.length };
      }
      db.prepare('DELETE FROM plans WHERE id NOT IN (SELECT DISTINCT plan_id FROM clients WHERE plan_id IS NOT NULL)').run();
    });
    tx();
    // verify no client's effective bill changed
    let changed = 0; db.prepare('SELECT id, COALESCE(monthly_amount,0) AS amt FROM clients').all().forEach(r => { if (Math.abs((billBefore[r.id] ?? r.amt) - r.amt) > 0.01) changed++; });
    summary.plans_after = db.prepare('SELECT COUNT(*) n FROM plans').get().n;
    summary.bills_changed = changed;
    res.json({ ok: true, ...summary });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
