'use strict';
/**
 * Investor / Partner profit sharing.
 *
 * Basis: NET PROFIT per month =
 *   client payments (billing collections)
 * + POS sales (completed)
 * − operating expenses (expenses module)
 * − payroll net pay (periods starting in that month)
 *
 * Flow: register partners with share % → each month "Compute Distribution"
 * snapshots the profit and splits it → record payouts (posted to the
 * accounting journal: debit 3100 Partner Distributions, credit cash/wallet).
 */
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { localDateStr, localMonthStr } = require('../lib/dates');

const f2 = v => parseFloat((+v || 0).toFixed(2));

db.exec(`
  CREATE TABLE IF NOT EXISTS partners (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    contact TEXT,
    email TEXT,
    share_pct REAL NOT NULL DEFAULT 0,
    capital REAL DEFAULT 0,
    joined_date TEXT,
    status TEXT DEFAULT 'active',
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS partner_distributions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    month TEXT NOT NULL,
    partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
    share_pct REAL NOT NULL,
    net_profit REAL NOT NULL,
    amount REAL NOT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(month, partner_id)
  );
  CREATE TABLE IF NOT EXISTS partner_payouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
    amount REAL NOT NULL,
    method TEXT DEFAULT 'cash',
    reference TEXT,
    date TEXT DEFAULT (date('now','localtime')),
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  -- Non-partner allocation buckets per month (retained fund, operator share, tax set-aside)
  CREATE TABLE IF NOT EXISTS distribution_buckets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    month TEXT NOT NULL,
    kind TEXT NOT NULL,
    amount REAL NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(month, kind)
  );
  -- Capital contributions & withdrawals per partner (ledger)
  CREATE TABLE IF NOT EXISTS partner_capital (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
    type TEXT NOT NULL DEFAULT 'contribution',   -- contribution | withdrawal
    amount REAL NOT NULL,
    date TEXT DEFAULT (date('now','localtime')),
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  -- A locked month cannot be recomputed (amounts final after partners informed)
  CREATE TABLE IF NOT EXISTS distribution_locks (
    month TEXT PRIMARY KEY,
    locked_at TEXT DEFAULT (datetime('now','localtime')),
    locked_by TEXT
  );
`);

// Link a partner to a vendo reseller group. The vendo module pays its own 30%-of-coins share per
// machine through vendo_payouts; this column does NOT merge that into partner_distributions — doing
// so would count the same money twice. It gives those free-text group names a real partner record,
// so the vendo take shows up on the partner's page and portal as a clearly separate line.
try { db.exec("ALTER TABLE partners ADD COLUMN vendo_group TEXT"); } catch (_) {}

// ── Sharing configuration (persisted in settings table) ───────────────────────
const SHARE_KEYS = [
  'share_method',                                  // 'deduct' | 'flat'
  'share_retained_type', 'share_retained_value',   // type: 'pct'|'amt'
  'share_operator_type', 'share_operator_value',
  'share_tax_type', 'share_tax_value',
  'share_operator_partner_id',                     // operator share is credited to this partner
];
const SHARE_DEFAULTS = {
  share_method: 'deduct',
  share_retained_type: 'pct', share_retained_value: '10',
  share_operator_type: 'pct', share_operator_value: '20',
  share_tax_type: 'pct',      share_tax_value: '0',
  share_operator_partner_id: '',
};
function getSharingConfig() {
  const out = { ...SHARE_DEFAULTS };
  try {
    const rows = db.prepare(`SELECT key,value FROM settings WHERE key IN (${SHARE_KEYS.map(()=>'?').join(',')})`).all(...SHARE_KEYS);
    rows.forEach(r => { out[r.key] = r.value; });
  } catch (_) {}
  return out;
}
// bucket amount from a {type,value} against a base
function bucketAmount(type, value, base) {
  const v = +value || 0;
  return type === 'amt' ? f2(Math.min(v, base)) : f2(base * v / 100);
}

// ── Net profit for a month (with breakdown) ───────────────────────────────────
function monthProfit(month) {
  const q1 = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM payments WHERE strftime('%Y-%m',date)=?").get(month).t;
  let pos = 0;
  try { pos = db.prepare("SELECT COALESCE(SUM(total),0) t FROM pos_sales WHERE status='completed' AND strftime('%Y-%m',date)=?").get(month).t; } catch (_) {}
  const exp = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM expenses WHERE strftime('%Y-%m',date)=?").get(month).t;
  let payroll = 0;
  try {
    payroll = db.prepare(`
      SELECT COALESCE(SUM(pe.net_pay),0) t FROM payroll_entries pe
      JOIN payroll_periods pp ON pe.period_id=pp.id
      WHERE strftime('%Y-%m', pp.period_start)=?`).get(month).t;
  } catch (_) {}
  const revenue = f2(q1 + pos);
  const costs   = f2(exp + payroll);
  return {
    month,
    billing_collections: f2(q1),
    pos_sales: f2(pos),
    revenue,
    expenses: f2(exp),
    payroll: f2(payroll),
    costs,
    net_profit: f2(revenue - costs),
  };
}

// Validate a vendo-group link. Returns the trimmed name, null to clear it, or false if another
// partner already owns that group — one group must map to exactly one partner or the vendo take
// would be reported against two people.
function vendoGroupOrNull(v, selfId) {
  const g = String(v == null ? '' : v).trim();
  if (!g) return null;
  const taken = db.prepare('SELECT id FROM partners WHERE vendo_group=? AND id!=?').get(g, selfId || 0);
  return taken ? false : g;
}

// One partner's vendo activity, derived from the machines carrying their group. Reported ALONGSIDE
// profit distributions, never merged into them: the vendo 30% is paid through vendo_payouts and the
// profit share through partner_payouts, and adding them together would double-count the same pesos.
function vendoSummaryFor(group) {
  const empty = { group, machines: 0, sessions: 0, coins: 0, share: 0, payouts: 0, payout_count: 0, unpaid_share: 0, months: [] };
  if (!group) return empty;
  let m, s, p, months;
  try {
    m = db.prepare("SELECT COUNT(*) n FROM vendo_machines WHERE group_name=?").get(group);
    s = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(vs.coins_in),0) coins,
        COALESCE(SUM(vs.coins_in * COALESCE(vm.partner_share_pct,0)/100.0),0) share
      FROM vendo_sessions vs JOIN vendo_machines vm ON vm.id=vs.machine_id WHERE vm.group_name=?`).get(group);
    p = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(vp.amount),0) amt
      FROM vendo_payouts vp JOIN vendo_machines vm ON vm.id=vp.machine_id WHERE vm.group_name=?`).get(group);
    months = db.prepare(`SELECT strftime('%Y-%m', COALESCE(vs.end_time,vs.start_time)) ym,
        COUNT(*) sessions, COALESCE(SUM(vs.coins_in),0) coins,
        COALESCE(SUM(vs.coins_in * COALESCE(vm.partner_share_pct,0)/100.0),0) share
      FROM vendo_sessions vs JOIN vendo_machines vm ON vm.id=vs.machine_id
      WHERE vm.group_name=? GROUP BY ym ORDER BY ym DESC LIMIT 12`).all(group);
  } catch (_) { return empty; }   // vendo tables absent
  return {
    group, machines: m.n || 0, sessions: s.n || 0, coins: f2(s.coins), share: f2(s.share),
    payouts: f2(p.amt), payout_count: p.n || 0, unpaid_share: f2(s.share - p.amt),
    months: months.map(x => ({ ...x, coins: f2(x.coins), share: f2(x.share) })),
  };
}

function partnerBalances() {
  const dist = db.prepare('SELECT partner_id, COALESCE(SUM(amount),0) t FROM partner_distributions GROUP BY partner_id').all();
  const paid = db.prepare('SELECT partner_id, COALESCE(SUM(amount),0) t FROM partner_payouts GROUP BY partner_id').all();
  const d = Object.fromEntries(dist.map(r => [r.partner_id, r.t]));
  const p = Object.fromEntries(paid.map(r => [r.partner_id, r.t]));
  return id => ({ earned: f2(d[id] || 0), paid: f2(p[id] || 0), balance: f2((d[id] || 0) - (p[id] || 0)) });
}

// ── Partner registry ──────────────────────────────────────────────────────────
router.get('/', (req, res) => {
  try {
    const bal = partnerBalances();
    const rows = db.prepare('SELECT * FROM partners ORDER BY name').all()
      .map(pt => ({ ...pt, ...bal(pt.id) }));
    const totalPct = rows.filter(r => r.status === 'active').reduce((s, r) => s + (r.share_pct || 0), 0);
    res.json({ partners: rows, total_active_share_pct: f2(totalPct) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', (req, res) => {
  try {
    const { name, contact, email, share_pct, capital, joined_date, notes, vendo_group } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Name required' });
    const pct = f2(share_pct);
    if (pct < 0 || pct > 100) return res.status(400).json({ error: 'Share % must be between 0 and 100' });
    const cur = db.prepare("SELECT COALESCE(SUM(share_pct),0) t FROM partners WHERE status='active'").get().t;
    if (cur + pct > 100) return res.status(400).json({ error: `Total active shares would exceed 100% (currently ${f2(cur)}%)` });
    const vg = vendoGroupOrNull(vendo_group);
    if (vg === false) return res.status(400).json({ error: 'That vendo group is already linked to another partner' });
    const r = db.prepare('INSERT INTO partners (name, contact, email, share_pct, capital, joined_date, notes, vendo_group) VALUES (?,?,?,?,?,?,?,?)')
      .run(String(name).trim(), contact || null, email || null, pct, f2(capital), joined_date || localDateStr(), notes || null, vg);
    let portal_id = null;
    try { portal_id = require('../lib/portalid').ensure('partners', r.lastInsertRowid); } catch (_) {}
    res.json({ id: r.lastInsertRowid, portal_id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id(\\d+)', (req, res) => {
  try {
    const pt = db.prepare('SELECT * FROM partners WHERE id=?').get(req.params.id);
    if (!pt) return res.status(404).json({ error: 'Partner not found' });
    const { name, contact, email, share_pct, capital, joined_date, status, notes, vendo_group } = req.body || {};
    const pct = share_pct != null ? f2(share_pct) : pt.share_pct;
    if (pct < 0 || pct > 100) return res.status(400).json({ error: 'Share % must be between 0 and 100' });
    const st = status || pt.status;
    if (st === 'active') {
      const others = db.prepare("SELECT COALESCE(SUM(share_pct),0) t FROM partners WHERE status='active' AND id!=?").get(pt.id).t;
      if (others + pct > 100) return res.status(400).json({ error: `Total active shares would exceed 100% (others: ${f2(others)}%)` });
    }
    const vg = vendo_group === undefined ? pt.vendo_group : vendoGroupOrNull(vendo_group, pt.id);
    if (vg === false) return res.status(400).json({ error: 'That vendo group is already linked to another partner' });
    db.prepare('UPDATE partners SET name=?, contact=?, email=?, share_pct=?, capital=?, joined_date=?, status=?, notes=?, vendo_group=? WHERE id=?')
      .run(name || pt.name, contact ?? pt.contact, email ?? pt.email, pct,
           capital != null ? f2(capital) : pt.capital, joined_date || pt.joined_date, st, notes ?? pt.notes, vg, pt.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id(\\d+)', (req, res) => {
  try {
    const has = db.prepare('SELECT COUNT(*) c FROM partner_distributions WHERE partner_id=?').get(req.params.id).c;
    if (has) return res.status(400).json({ error: 'Partner has distribution history — set status to inactive instead of deleting' });
    db.prepare('DELETE FROM partners WHERE id=?').run(req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Vendo reseller groups available to link, with whether one is already claimed.
router.get('/vendo-groups', (req, res) => {
  try {
    let groups = [];
    try {
      groups = db.prepare(`SELECT group_name g, COUNT(*) machines FROM vendo_machines
        WHERE group_name IS NOT NULL AND TRIM(group_name)<>'' GROUP BY group_name ORDER BY g`).all();
    } catch (_) {}
    const claimed = Object.fromEntries(db.prepare("SELECT vendo_group, name FROM partners WHERE vendo_group IS NOT NULL").all()
      .map(r => [r.vendo_group, r.name]));
    res.json(groups.map(x => ({ group: x.g, machines: x.machines, linked_to: claimed[x.g] || null })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// A partner's vendo activity. Kept as its own block — the vendo 30% is settled through
// vendo_payouts, separately from any profit distribution, and the response says so.
router.get('/:id(\\d+)/vendo', (req, res) => {
  try {
    const pt = db.prepare('SELECT id,name,vendo_group FROM partners WHERE id=?').get(req.params.id);
    if (!pt) return res.status(404).json({ error: 'Partner not found' });
    res.json({
      partner: { id: pt.id, name: pt.name, vendo_group: pt.vendo_group },
      vendo: vendoSummaryFor(pt.vendo_group),
      note: 'Vendo share is paid through the Vendo module (vendo_payouts) and is separate from profit distributions — the two are not added together.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Sharing config ────────────────────────────────────────────────────────────
router.get('/config', (req, res) => res.json(getSharingConfig()));

router.put('/config', (req, res) => {
  try {
    const upsert = db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
    for (const k of SHARE_KEYS) {
      if (!(k in req.body)) continue;
      upsert.run(k, String(req.body[k] ?? ''));
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Compute the full allocation for a month.
 * Returns { net_profit, buckets:{retained,operator,tax}, partner_pool, splits:[{partner_id,share_pct,amount}] }
 * Two methods:
 *  - 'deduct': buckets come off net profit first (pct-of-net or fixed amount);
 *              the remaining pool is split among partners proportional to their share%.
 *  - 'flat':   buckets and every partner are each a straight % of net profit.
 */
function computeAllocation(month, partners, netProfit, cfg) {
  const buckets = {
    retained: bucketAmount(cfg.share_retained_type, cfg.share_retained_value, netProfit),
    operator: bucketAmount(cfg.share_operator_type, cfg.share_operator_value, netProfit),
    tax:      bucketAmount(cfg.share_tax_type,      cfg.share_tax_value,      netProfit),
  };
  let pool, splits;
  if (cfg.share_method === 'flat') {
    // Everyone is a % of net profit; partner share% used directly
    splits = partners.map(p => ({ partner_id: p.id, share_pct: p.share_pct, amount: f2(netProfit * p.share_pct / 100) }));
    pool = f2(splits.reduce((s, x) => s + x.amount, 0));
  } else {
    // Deduct buckets, split remaining pool proportionally to partner shares
    pool = f2(Math.max(0, netProfit - buckets.retained - buckets.operator - buckets.tax));
    const totalShare = partners.reduce((s, p) => s + p.share_pct, 0) || 1;
    splits = partners.map(p => ({ partner_id: p.id, share_pct: p.share_pct, amount: f2(pool * p.share_pct / totalShare) }));
  }
  // Credit the operator bucket to the chosen partner (their account/statement)
  const opId = +cfg.share_operator_partner_id || 0;
  let operatorAssigned = false;
  if (opId && buckets.operator > 0) {
    operatorAssigned = true;
    let row = splits.find(s => s.partner_id === opId);
    if (!row) { row = { partner_id: opId, share_pct: 0, amount: 0 }; splits.push(row); }
    row.operator_credit = buckets.operator;
    row.amount = f2(row.amount + buckets.operator);
  }
  // Guard against handing out more than the month actually earned. Partner shares are capped at
  // 100% between themselves, and the buckets are capped individually — but nothing compared the
  // two, so two configurations could over-allocate:
  //   * 'flat': partners take their absolute % AND the buckets take theirs (100% + 30% = 130%).
  //   * fixed 'amt' buckets: each is clamped to net profit on its own, so three of them can claim
  //     three times the profit.
  // Both are reported here; the caller decides (preview warns, compute refuses to write).
  // When the operator bucket is credited to a partner it already sits inside their split, so it is
  // counted once — mirroring how the bucket is persisted as 0 in that case.
  const bucketTotal = f2(buckets.retained + buckets.tax + (operatorAssigned ? 0 : buckets.operator));
  const splitTotal  = f2(splits.reduce((s, x) => s + x.amount, 0));
  const allocated   = f2(splitTotal + bucketTotal);
  const diff        = f2(allocated - netProfit);
  return { buckets, partner_pool: pool, splits, operator_partner_id: opId || null, operator_assigned: operatorAssigned,
           partner_total: splitTotal, bucket_total: bucketTotal, allocated,
           over_allocated: diff > 0.01 ? diff : 0 };
}

// ── Monthly profit + allocation preview ───────────────────────────────────────
router.get('/profit', (req, res) => {
  try {
    const month = req.query.month || localMonthStr();
    const profit = monthProfit(month);
    const cfg = getSharingConfig();
    const partners = db.prepare("SELECT * FROM partners WHERE status='active' AND share_pct > 0").all();
    const alloc = computeAllocation(month, partners, profit.net_profit, cfg);
    // Resolve names (operator partner may have 0% and not be in the list above)
    const nameOf = id => { const p = db.prepare('SELECT name FROM partners WHERE id=?').get(id); return p ? p.name : null; };
    const named = alloc.splits.map(s => ({ ...s, partner_name: (partners.find(p => p.id === s.partner_id) || {}).name || nameOf(s.partner_id) }));
    const operatorName = cfg.share_operator_partner_id ? nameOf(+cfg.share_operator_partner_id) : null;
    res.json({ ...profit, config: { ...cfg, operator_name: operatorName }, allocation: { ...alloc, splits: named } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Distributions ─────────────────────────────────────────────────────────────
// Compute (or recompute) the split for a month
router.post('/distributions/compute', (req, res) => {
  try {
    const month = (req.body && req.body.month) || localMonthStr();
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM' });
    const locked = db.prepare('SELECT month FROM distribution_locks WHERE month=?').get(month);
    if (locked) return res.status(400).json({ error: `${month} is locked — unlock it first to recompute` });
    const partners = db.prepare("SELECT * FROM partners WHERE status='active' AND share_pct > 0").all();
    if (!partners.length) return res.status(400).json({ error: 'No active partners with a share %' });
    const profit = monthProfit(month);
    if (profit.net_profit <= 0) {
      // Net profit is now zero/negative (e.g. expenses or payroll were added
      // after an earlier compute). There's nothing to distribute — clear any
      // stale distribution/buckets so the records reconcile with the real loss.
      db.transaction(() => {
        db.prepare('DELETE FROM partner_distributions WHERE month=?').run(month);
        db.prepare('DELETE FROM distribution_buckets WHERE month=?').run(month);
      })();
      return res.json({ ok: true, month, profit, cleared: true, distributions: [], buckets: { retained: 0, operator: 0, tax: 0 }, partner_pool: 0,
        message: `Net profit for ${month} is ${profit.net_profit.toFixed(2)} — nothing to distribute. Any prior distribution for this month has been cleared.` });
    }

    const cfg = getSharingConfig();
    const alloc = computeAllocation(month, partners, profit.net_profit, cfg);

    // Refuse to record a split that pays out more than the month earned — otherwise the inflated
    // amounts land in partner_distributions, become "earned" balances, and /payouts (and pay-all)
    // will happily disburse them.
    if (alloc.over_allocated > 0) {
      return res.status(400).json({
        error: `Allocation exceeds net profit by PHP ${alloc.over_allocated.toFixed(2)}. `
             + `Net profit is PHP ${profit.net_profit.toFixed(2)}, but partners would receive PHP ${alloc.partner_total.toFixed(2)} `
             + `and the retained/operator/tax buckets PHP ${alloc.bucket_total.toFixed(2)}. `
             + (cfg.share_method === 'flat'
                 ? `In the "flat" method every partner AND every bucket is a straight % of net profit, so they must total 100% or less — lower the partner shares or the bucket percentages.`
                 : `Reduce the fixed retained/operator/tax amounts so together they do not exceed net profit.`),
        month, profit, over_allocated: alloc.over_allocated,
        partner_total: alloc.partner_total, bucket_total: alloc.bucket_total, buckets: alloc.buckets,
      });
    }

    const out = db.transaction(() => {
      const up = db.prepare(`
        INSERT INTO partner_distributions (month, partner_id, share_pct, net_profit, amount)
        VALUES (?,?,?,?,?)
        ON CONFLICT(month, partner_id) DO UPDATE SET share_pct=excluded.share_pct, net_profit=excluded.net_profit, amount=excluded.amount`);
      for (const s of alloc.splits) up.run(month, s.partner_id, s.share_pct, profit.net_profit, s.amount);
      // Persist non-partner buckets for the month (overwrite).
      // When the operator share is assigned to a partner it's already in their
      // distribution, so record its bucket as 0 to avoid double-counting.
      const upb = db.prepare(`
        INSERT INTO distribution_buckets (month, kind, amount) VALUES (?,?,?)
        ON CONFLICT(month, kind) DO UPDATE SET amount=excluded.amount`);
      upb.run(month, 'retained', alloc.buckets.retained);
      upb.run(month, 'operator', alloc.operator_assigned ? 0 : alloc.buckets.operator);
      upb.run(month, 'tax',      alloc.buckets.tax);
      const rows = db.prepare(`
        SELECT d.*, p.name as partner_name FROM partner_distributions d
        JOIN partners p ON d.partner_id=p.id WHERE d.month=? ORDER BY p.name`).all(month);
      return rows;
    })();
    res.json({ ok: true, month, profit, method: cfg.share_method, buckets: alloc.buckets, partner_pool: alloc.partner_pool, distributions: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/distributions', (req, res) => {
  try {
    const { month } = req.query;
    let q = `SELECT d.*, p.name as partner_name FROM partner_distributions d JOIN partners p ON d.partner_id=p.id`;
    const params = [];
    if (month) { q += ' WHERE d.month=?'; params.push(month); }
    q += ' ORDER BY d.month DESC, p.name LIMIT 200';
    res.json(db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Bucket allocations (retained/operator/tax) for a month
router.get('/buckets', (req, res) => {
  try {
    const month = req.query.month || localMonthStr();
    const rows = db.prepare('SELECT kind, amount FROM distribution_buckets WHERE month=?').all(month);
    const out = { retained: 0, operator: 0, tax: 0 };
    rows.forEach(r => { out[r.kind] = r.amount; });
    res.json({ month, ...out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Payouts ───────────────────────────────────────────────────────────────────
function ensureAccount(code, name, type) {
  let acc = db.prepare('SELECT id FROM accounts WHERE code=?').get(code);
  if (!acc) {
    const r = db.prepare('INSERT INTO accounts (code, name, type) VALUES (?,?,?)').run(code, name, type);
    acc = { id: r.lastInsertRowid };
  }
  return acc.id;
}

router.post('/payouts', (req, res) => {
  try {
    const { partner_id, amount, method, reference, date, notes } = req.body || {};
    const pt = db.prepare('SELECT * FROM partners WHERE id=?').get(partner_id);
    if (!pt) return res.status(404).json({ error: 'Partner not found' });
    const amt = f2(amount);
    if (amt <= 0) return res.status(400).json({ error: 'Amount must be positive' });
    const bal = partnerBalances()(pt.id);
    if (amt > bal.balance + 0.005)
      return res.status(400).json({ error: `Amount exceeds ${pt.name}'s unpaid balance of ${bal.balance.toFixed(2)}` });

    const m = (method || 'cash').toLowerCase();
    db.transaction(() => {
      db.prepare('INSERT INTO partner_payouts (partner_id, amount, method, reference, date, notes) VALUES (?,?,?,?,?,?)')
        .run(pt.id, amt, m, reference || null, date || localDateStr(), notes || null);
      // Journal: debit 3100 Partner Distributions (equity), credit cash/wallet
      const debitId  = ensureAccount('3100', 'Partner Distributions', 'equity');
      const creditId = m === 'cash'
        ? ensureAccount('1000', 'Cash on Hand', 'asset')
        : ensureAccount('1050', 'Digital Wallets & Bank', 'asset');
      const je = db.prepare('INSERT INTO journal_entries (date, description, reference) VALUES (?,?,?)')
        .run(date || localDateStr(), 'Partner payout — ' + pt.name, reference || null);
      const line = db.prepare('INSERT INTO journal_lines (entry_id, account_id, debit, credit) VALUES (?,?,?,?)');
      line.run(je.lastInsertRowid, debitId, amt, 0);
      line.run(je.lastInsertRowid, creditId, 0, amt);
    })();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/payouts', (req, res) => {
  try {
    const { partner_id } = req.query;
    let q = `SELECT po.*, p.name as partner_name FROM partner_payouts po JOIN partners p ON po.partner_id=p.id`;
    const params = [];
    if (partner_id) { q += ' WHERE po.partner_id=?'; params.push(partner_id); }
    q += ' ORDER BY po.id DESC LIMIT 200';
    res.json(db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Detailed investor report (per partner, per year) ─────────────────────────
router.get('/:id/report', (req, res) => {
  try {
    const pt = db.prepare('SELECT * FROM partners WHERE id=?').get(req.params.id);
    if (!pt) return res.status(404).json({ error: 'Partner not found' });
    const year = String(req.query.year || new Date().getFullYear());
    const curMonth = localMonthStr();

    const months = [];
    for (let m = 1; m <= 12; m++) {
      const month = `${year}-${String(m).padStart(2, '0')}`;
      if (month > curMonth) break;                       // don't report the future
      const profit = monthProfit(month);
      const dist = db.prepare('SELECT * FROM partner_distributions WHERE partner_id=? AND month=?').get(pt.id, month);
      const paidInMonth = db.prepare(
        "SELECT COALESCE(SUM(amount),0) t FROM partner_payouts WHERE partner_id=? AND strftime('%Y-%m',date)=?"
      ).get(pt.id, month).t;
      months.push({
        month,
        ...profit,
        distributed: dist ? dist.amount : null,          // null = not yet computed
        dist_share_pct: dist ? dist.share_pct : null,
        paid_out: f2(paidInMonth),
      });
    }

    const bal = partnerBalances()(pt.id);
    const yearEarned = f2(months.reduce((s, m) => s + (m.distributed || 0), 0));
    const yearPaid   = f2(months.reduce((s, m) => s + m.paid_out, 0));
    const roiPct     = pt.capital > 0 ? f2(bal.earned / pt.capital * 100) : null;

    res.json({
      partner: pt,
      year,
      months,
      year_earned: yearEarned,
      year_paid: yearPaid,
      total_earned: bal.earned,
      total_paid: bal.paid,
      balance: bal.balance,
      roi_pct: roiPct,
      business_year_totals: {
        revenue:    f2(months.reduce((s, m) => s + m.revenue, 0)),
        billing:    f2(months.reduce((s, m) => s + m.billing_collections, 0)),
        pos:        f2(months.reduce((s, m) => s + m.pos_sales, 0)),
        expenses:   f2(months.reduce((s, m) => s + m.expenses, 0)),
        payroll:    f2(months.reduce((s, m) => s + m.payroll, 0)),
        net_profit: f2(months.reduce((s, m) => s + m.net_profit, 0)),
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Statement (per partner) ───────────────────────────────────────────────────
router.get('/:id/statement', (req, res) => {
  try {
    const pt = db.prepare('SELECT * FROM partners WHERE id=?').get(req.params.id);
    if (!pt) return res.status(404).json({ error: 'Partner not found' });
    const distributions = db.prepare('SELECT * FROM partner_distributions WHERE partner_id=? ORDER BY month').all(pt.id);
    const payouts = db.prepare('SELECT * FROM partner_payouts WHERE partner_id=? ORDER BY date, id').all(pt.id);
    const bal = partnerBalances()(pt.id);
    res.json({ partner: pt, distributions, payouts, ...bal });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Partner dashboard (overview) ──────────────────────────────────────────────
router.get('/dashboard', (req, res) => {
  try {
    const bal = partnerBalances();
    const partners = db.prepare("SELECT * FROM partners").all().map(p => ({ ...p, ...bal(p.id) }));
    const active = partners.filter(p => p.status === 'active');
    const totalCapital = f2(partners.reduce((s, p) => s + (p.capital || 0), 0));
    const totalEarned  = f2(partners.reduce((s, p) => s + p.earned, 0));
    const totalPaid    = f2(partners.reduce((s, p) => s + p.paid, 0));
    const totalDue     = f2(partners.reduce((s, p) => s + p.balance, 0));
    const month = localMonthStr();
    const profit = monthProfit(month);
    const recent = db.prepare(`
      SELECT d.month, COUNT(*) partners, COALESCE(SUM(d.amount),0) total, MAX(d.net_profit) net_profit,
        (SELECT COUNT(*) FROM distribution_locks l WHERE l.month=d.month) locked
      FROM partner_distributions d GROUP BY d.month ORDER BY d.month DESC LIMIT 12`).all();
    res.json({
      partner_count: partners.length, active_count: active.length,
      total_capital: totalCapital, total_earned: totalEarned, total_paid: totalPaid, total_due: totalDue,
      this_month: { month, net_profit: profit.net_profit },
      recent_distributions: recent,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Capital ledger ────────────────────────────────────────────────────────────
router.get('/:id(\\d+)/capital', (req, res) => {
  try {
    const pt = db.prepare('SELECT * FROM partners WHERE id=?').get(req.params.id);
    if (!pt) return res.status(404).json({ error: 'Partner not found' });
    const rows = db.prepare('SELECT * FROM partner_capital WHERE partner_id=? ORDER BY date, id').all(pt.id);
    let running = 0;
    const ledger = rows.map(r => { running = f2(running + (r.type === 'withdrawal' ? -r.amount : r.amount)); return { ...r, running }; });
    res.json({ partner: pt, ledger, current_capital: pt.capital });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/:id(\\d+)/capital', (req, res) => {
  try {
    const pt = db.prepare('SELECT * FROM partners WHERE id=?').get(req.params.id);
    if (!pt) return res.status(404).json({ error: 'Partner not found' });
    const { type, amount, date, notes } = req.body || {};
    const t = type === 'withdrawal' ? 'withdrawal' : 'contribution';
    const amt = f2(amount);
    if (amt <= 0) return res.status(400).json({ error: 'Amount must be positive' });
    if (t === 'withdrawal' && amt > (pt.capital || 0) + 0.005)
      return res.status(400).json({ error: `Withdrawal exceeds ${pt.name}'s capital of ${f2(pt.capital)}` });
    const d = date || localDateStr();
    db.transaction(() => {
      db.prepare('INSERT INTO partner_capital (partner_id, type, amount, date, notes) VALUES (?,?,?,?,?)')
        .run(pt.id, t, amt, d, notes || null);
      const delta = t === 'withdrawal' ? -amt : amt;
      db.prepare('UPDATE partners SET capital = COALESCE(capital,0) + ? WHERE id=?').run(delta, pt.id);
      // Journal: contribution → debit Cash, credit Partner Capital (equity)
      //          withdrawal   → debit Partner Capital, credit Cash
      const cashId    = ensureAccount('1000', 'Cash on Hand', 'asset');
      const capitalId = ensureAccount('3000', 'Partner Capital', 'equity');
      const je = db.prepare('INSERT INTO journal_entries (date, description, reference) VALUES (?,?,?)')
        .run(d, `Partner capital ${t} — ${pt.name}`, 'capital');
      const line = db.prepare('INSERT INTO journal_lines (entry_id, account_id, debit, credit) VALUES (?,?,?,?)');
      if (t === 'withdrawal') { line.run(je.lastInsertRowid, capitalId, amt, 0); line.run(je.lastInsertRowid, cashId, 0, amt); }
      else                    { line.run(je.lastInsertRowid, cashId, amt, 0); line.run(je.lastInsertRowid, capitalId, 0, amt); }
    })();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Distribution lock / unlock ────────────────────────────────────────────────
router.post('/distributions/:month/lock', (req, res) => {
  try {
    const month = req.params.month;
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'Bad month' });
    const has = db.prepare('SELECT COUNT(*) c FROM partner_distributions WHERE month=?').get(month).c;
    if (!has) return res.status(400).json({ error: 'Nothing computed for ' + month + ' to lock' });
    db.prepare(`INSERT INTO distribution_locks (month, locked_by) VALUES (?,?)
      ON CONFLICT(month) DO UPDATE SET locked_at=datetime('now','localtime'), locked_by=excluded.locked_by`)
      .run(month, req.user ? req.user.username : null);
    res.json({ ok: true, locked: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/distributions/:month/unlock', (req, res) => {
  try {
    db.prepare('DELETE FROM distribution_locks WHERE month=?').run(req.params.month);
    res.json({ ok: true, locked: false });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/locks', (req, res) => {
  try { res.json(db.prepare('SELECT * FROM distribution_locks ORDER BY month DESC').all()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Bulk payout: pay every partner their outstanding balance ──────────────────
router.post('/payouts/pay-all', (req, res) => {
  try {
    const method = (req.body && req.body.method || 'cash').toLowerCase();
    const bal = partnerBalances();
    const partners = db.prepare('SELECT * FROM partners').all().map(p => ({ ...p, ...bal(p.id) })).filter(p => p.balance > 0.005);
    if (!partners.length) return res.status(400).json({ error: 'No outstanding balances to pay' });
    const debitId  = ensureAccount('3100', 'Partner Distributions', 'equity');
    const creditId = method === 'cash'
      ? ensureAccount('1000', 'Cash on Hand', 'asset')
      : ensureAccount('1050', 'Digital Wallets & Bank', 'asset');
    let total = 0, count = 0;
    db.transaction(() => {
      const insPay = db.prepare('INSERT INTO partner_payouts (partner_id, amount, method, date, notes) VALUES (?,?,?,?,?)');
      const insJe  = db.prepare('INSERT INTO journal_entries (date, description, reference) VALUES (?,?,?)');
      const insLn  = db.prepare('INSERT INTO journal_lines (entry_id, account_id, debit, credit) VALUES (?,?,?,?)');
      for (const p of partners) {
        insPay.run(p.id, p.balance, method, localDateStr(), 'Bulk pay-all');
        const je = insJe.run(localDateStr(), 'Partner payout — ' + p.name, 'pay-all');
        insLn.run(je.lastInsertRowid, debitId, p.balance, 0);
        insLn.run(je.lastInsertRowid, creditId, 0, p.balance);
        total = f2(total + p.balance); count++;
      }
    })();
    res.json({ ok: true, paid: count, total });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── SMS a partner their statement summary ─────────────────────────────────────
router.post('/:id(\\d+)/sms-statement', async (req, res) => {
  try {
    const pt = db.prepare('SELECT * FROM partners WHERE id=?').get(req.params.id);
    if (!pt) return res.status(404).json({ error: 'Partner not found' });
    if (!pt.contact) return res.status(400).json({ error: pt.name + ' has no contact number' });
    const bal = partnerBalances()(pt.id);
    const company = (() => { try { const r = db.prepare("SELECT value FROM settings WHERE key='cp_name'").get(); return r && r.value ? r.value : 'Your business'; } catch (_) { return 'Your business'; } })();
    const msg = `${company} — Partner statement for ${pt.name}: Total earned P${bal.earned.toFixed(2)}, paid P${bal.paid.toFixed(2)}, unpaid balance P${bal.balance.toFixed(2)}. Salamat!`;
    const sms = require('../lib/sms');
    if (!sms.provider()) return res.status(400).json({ error: 'SMS gateway not configured (SMS → Send → SMS Gateway)' });
    const out = await sms.sendSMS({ number: pt.contact, message: msg, type: 'partner_statement' });
    if (!out.ok) return res.status(502).json({ error: out.error });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
