'use strict';
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');

const n = v => (v == null || v === '') ? null : v;

// LOCAL date, never toISOString(): in UTC+8 that returns yesterday before 08:00, so an
// 06:00 purchase would be journalized into the previous day — and into the previous month
// on the 1st. lib/dates is the single source of truth for this.
const { localDateStr } = require('../lib/dates');
const { inventoryValuation } = require('../lib/inventory-valuation');
const localDate = () => localDateStr();

// Per-category capitalization defaults (idempotent): a capex purchase in a category
// with a default useful life no longer asks for life_months on every purchase.
for (const stmt of [
  "ALTER TABLE inventory_categories ADD COLUMN default_life_months INTEGER",
  "ALTER TABLE inventory_categories ADD COLUMN default_asset_category TEXT",
  // Who handed the stock out, recorded on the deployment itself — see the issue handler.
  "ALTER TABLE inventory_deployments ADD COLUMN conducted_by TEXT",
]) { try { db.prepare(stmt).run(); } catch (_) {} }

/* A category's default useful life is a number that ends up in the P&L (it sets the
 * monthly depreciation), so a garbage value must be rejected at write time, not
 * discovered at capitalize time. undefined = "not sent, leave alone"; ''/null = clear. */
function catDefaultsFromBody(body, cur) {
  const out = { default_life_months: cur ? cur.default_life_months : null,
                default_asset_category: cur ? cur.default_asset_category : null };
  if (body.default_life_months !== undefined) {
    if (body.default_life_months == null || body.default_life_months === '') out.default_life_months = null;
    else {
      const l = parseInt(body.default_life_months, 10);
      if (!Number.isInteger(l) || l <= 0 || l > 1200) { const e = new Error('default_life_months must be a positive number of months'); e.status = 400; throw e; }
      out.default_life_months = l;
    }
  }
  if (body.default_asset_category !== undefined) out.default_asset_category = n(String(body.default_asset_category || '').trim().slice(0, 60));
  return out;
}

// Categories
router.get('/categories', (req, res) => {
  try { res.json(db.prepare('SELECT * FROM inventory_categories ORDER BY name').all()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/categories', (req, res) => {
  try {
    const { name, notes } = req.body;
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Category name is required' });
    const d = catDefaultsFromBody(req.body || {}, null);
    const r = db.prepare('INSERT INTO inventory_categories (name,notes,default_life_months,default_asset_category) VALUES (?,?,?,?)')
      .run(n(name), n(notes), d.default_life_months, d.default_asset_category);
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.put('/categories/:id', (req, res) => {
  try {
    const cur = db.prepare('SELECT * FROM inventory_categories WHERE id=?').get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Category not found' });
    // Merge, do not overwrite. Renaming a category sent only { name }, and the old code wrote
    // notes=NULL alongside it — silently deleting whatever description was there.
    const name = (req.body.name != null && String(req.body.name).trim() !== '') ? String(req.body.name).trim() : cur.name;
    if (!name) return res.status(400).json({ error: 'Category name cannot be empty' });
    const notes = (req.body.notes !== undefined) ? n(req.body.notes) : cur.notes;
    const description = (req.body.description !== undefined) ? n(req.body.description) : cur.description;
    const d = catDefaultsFromBody(req.body || {}, cur);
    db.prepare('UPDATE inventory_categories SET name=?,notes=?,description=?,default_life_months=?,default_asset_category=? WHERE id=?')
      .run(name, notes, description, d.default_life_months, d.default_asset_category, req.params.id);
    res.json({ message: 'Updated', id: +req.params.id, name, notes, description, ...d });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.delete('/categories/:id', (req, res) => {
  try {
    const cur = db.prepare('SELECT id, name FROM inventory_categories WHERE id=?').get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Category not found' });
    // Check before deleting, and SAY how many items block it. The old code let the foreign key
    // throw and then reported "Category in use" for every possible failure — including ones
    // that were nothing of the sort.
    const used = db.prepare('SELECT COUNT(*) c FROM inventory WHERE category_id=?').get(req.params.id).c;
    if (used > 0) return res.status(409).json({ error: `"${cur.name}" is used by ${used} item(s). Move them to another category first.`, items: used });
    db.prepare('DELETE FROM inventory_categories WHERE id=?').run(req.params.id);
    res.json({ message: 'Deleted', id: +req.params.id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Stats
router.get('/stats/summary', (req, res) => {
  try {
    const total_items  = db.prepare('SELECT COUNT(*) as c FROM inventory').get().c;
    const total_value  = db.prepare('SELECT COALESCE(SUM(quantity*unit_cost),0) as v FROM inventory').get().v;
    const low_stock    = db.prepare('SELECT COUNT(*) as c FROM inventory WHERE quantity<=reorder_level AND reorder_level>0 AND quantity>0').get().c;
    const out_of_stock = db.prepare('SELECT COUNT(*) as c FROM inventory WHERE quantity=0').get().c;
    const deployed     = db.prepare("SELECT COALESCE(SUM(quantity),0) as c FROM inventory_deployments WHERE status='issued'").get().c;
    const returned_qty = db.prepare("SELECT COALESCE(SUM(quantity),0) as c FROM inventory_deployments WHERE status='returned'").get().c;
    const disposed_qty = db.prepare("SELECT COALESCE(SUM(quantity),0) as c FROM inventory_deployments WHERE status='disposed'").get().c;
    res.json({ total_items, total_value, low_stock, out_of_stock, deployed, returned: returned_qty, disposed: disposed_qty });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Low stock
router.get('/low-stock', (req, res) => {
  try {
    res.json(db.prepare('SELECT i.*, ic.name as category_name FROM inventory i LEFT JOIN inventory_categories ic ON i.category_id=ic.id WHERE i.quantity<=i.reorder_level AND i.reorder_level>0 ORDER BY i.quantity ASC').all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Deployments list (before /:id)
/* Issuance report — what left the warehouse, where it went, who handed it out, and to which
 * technician. Optional ?from=&to= (issue date), ?type=vendo|client|technician, ?technician_id=.
 *
 * The destination is the point of the report, and it is worth being blunt about the state of it:
 * every deployment on record is issued to a TECHNICIAN, with no vendo machine or client attached.
 * The schema has always supported both, so this is a habit of use, not a missing feature — stock
 * is booked out to whoever collects it and never closed out against the thing it was fitted to.
 *
 * So the report does not quietly show an empty vendo/client table. It splits issues into
 * "destination recorded" and "still open with a technician", and totals the value sitting in the
 * second group, because that is the number that says how much of the stock ledger cannot be
 * traced to a machine or a customer.
 */
router.get('/reports/issuance', (req, res) => {
  try {
    const D = /^\d{4}-\d{2}-\d{2}$/;
    let from = String(req.query.from || '').trim(), to = String(req.query.to || '').trim();
    if (D.test(from) && D.test(to) && from > to) { const t = from; from = to; to = t; }
    const type = String(req.query.type || '').trim();
    const techId = parseInt(req.query.technician_id, 10) || null;

    let q = `SELECT d.id, d.issued_date, d.returned_date, d.status, d.quantity, d.serial_no,
        d.issued_to_type, d.issued_to_name, d.notes, d.conducted_by,
        i.id AS item_id, i.name AS item, i.unit, i.unit_cost, i.item_type,
        ic.name AS category,
        c.id AS client_id, c.name AS client_name,
        vm.id AS vendo_id, vm.name AS vendo_name, vm.group_name AS vendo_group,
        e.id AS tech_id, e.name AS technician
      FROM inventory_deployments d
      JOIN inventory i ON i.id = d.item_id
      LEFT JOIN inventory_categories ic ON ic.id = i.category_id
      LEFT JOIN clients c ON c.id = d.client_id
      LEFT JOIN vendo_machines vm ON vm.id = d.vendo_machine_id
      LEFT JOIN employees e ON e.id = d.technician_id
      WHERE 1=1`;
    const p = [];
    if (D.test(from)) { q += ' AND date(d.issued_date) >= ?'; p.push(from); }
    if (D.test(to))   { q += ' AND date(d.issued_date) <= ?'; p.push(to); }
    if (techId)       { q += ' AND d.technician_id = ?'; p.push(techId); }
    q += ' ORDER BY d.issued_date DESC, d.id DESC';

    const rows = db.prepare(q).all(...p).map(r => {
      const value = +((r.quantity || 0) * (r.unit_cost || 0)).toFixed(2);
      // Where it ended up. A technician holding stock is a staging point, not a destination.
      const dest = r.vendo_id ? 'vendo' : (r.client_id ? 'client' : 'technician');
      return {
        ...r, value, destination: dest,
        destination_name: r.vendo_id ? r.vendo_name : (r.client_id ? r.client_name : (r.technician || r.issued_to_name || null)),
        traced: dest !== 'technician',
        // Open AND untraced is the actionable state: nobody knows where this part physically is.
        untraced_open: dest === 'technician' && r.status === 'issued',
      };
    }).filter(r => !type || r.destination === type);

    const sum = list => +list.reduce((t, r) => t + r.value, 0).toFixed(2);
    const byDest = ['vendo', 'client', 'technician'].map(k => {
      const list = rows.filter(r => r.destination === k);
      return { destination: k, issues: list.length, qty: list.reduce((t, r) => t + (r.quantity || 0), 0), value: sum(list) };
    });

    /* Per technician, split by where the stock actually went — the report the user asked for.
     * A technician is who CARRIES the part; "to subscriber / to vendo / still untraced" is what it
     * was FOR. Right now every issue is untraced (destination-on-issue is captured forward-only),
     * so this reads as one big untraced column — the honest state — and fills into subscriber and
     * vendo as the issue form records destinations. */
    const blank = () => ({ issues: 0, value: 0, qty: 0 });
    const byTech = {};
    for (const r of rows) {
      const k = r.technician || r.issued_to_name || '(unnamed)';
      if (!byTech[k]) byTech[k] = { technician: k, technician_id: r.tech_id || null, issues: 0, value: 0, open: 0, open_value: 0,
        to_subscriber: blank(), to_vendo: blank(), untraced: blank() };
      const t = byTech[k];
      t.issues++; t.value += r.value;
      if (r.status === 'issued') { t.open++; t.open_value += r.value; }
      const bucket = r.destination === 'client' ? t.to_subscriber : r.destination === 'vendo' ? t.to_vendo : t.untraced;
      bucket.issues++; bucket.value += r.value; bucket.qty += (r.quantity || 0);
    }
    const byIssuer = {};
    for (const r of rows) {
      const k = r.conducted_by || '(not recorded)';
      if (!byIssuer[k]) byIssuer[k] = { issued_by: k, issues: 0, value: 0 };
      byIssuer[k].issues++; byIssuer[k].value += r.value;
    }
    const r2 = v => +Number(v || 0).toFixed(2);
    const fix = o => Object.values(o).map(x => {
      const y = { ...x, value: r2(x.value), open_value: x.open_value != null ? r2(x.open_value) : undefined };
      for (const b of ['to_subscriber', 'to_vendo', 'untraced']) if (y[b]) y[b] = { ...y[b], value: r2(y[b].value) };
      return y;
    }).sort((a, b) => b.value - a.value);

    const untraced = rows.filter(r => r.untraced_open);
    res.json({
      from: D.test(from) ? from : null, to: D.test(to) ? to : null, type: type || null,
      rows, total_issues: rows.length, total_value: sum(rows),
      by_destination: byDest, by_technician: fix(byTech), by_issuer: fix(byIssuer),
      untraced_open: untraced.length, untraced_open_value: sum(untraced),
      note: untraced.length
        ? `${untraced.length} issue(s) worth ${sum(untraced).toFixed(2)} are still booked to a technician with no vendo machine or client recorded — the cost is expensed but cannot be traced to what it was fitted to.`
        : null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Material USAGE by destination — what parts were actually fitted to which vendo machine or
 * subscriber (as opposed to issuance = what was handed to a technician). Canonical usage is
 * ticket_materials (one row per part used on a ticket) plus direct field-use from My Stock
 * (inventory_transactions reference='FIELD-USE', which have no ticket_materials twin). The
 * 'TK#..' inventory_transactions are twins of the ticket_materials rows and are deliberately
 * excluded so a usage is never counted twice. Unresolved destinations are reported as untraced. */
router.get('/reports/material-usage', (req, res) => {
  try {
    const D = /^\d{4}-\d{2}-\d{2}$/;
    const from = req.query.from, to = req.query.to;
    const r2 = v => Math.round((+v || 0) * 100) / 100;
    const dcond = (col, arr) => { const c = []; if (D.test(from)) { c.push('date(' + col + ')>=?'); arr.push(from); } if (D.test(to)) { c.push('date(' + col + ')<=?'); arr.push(to); } return c.length ? ' AND ' + c.join(' AND ') : ''; };
    // A: ticket materials
    const aP = []; const aW = dcond('m.created_at', aP);
    const A = db.prepare(`SELECT m.item_id, COALESCE(i.name,m.item) item, m.quantity qty, COALESCE(m.unit_cost,0) cost,
        m.client_id, m.vendo_machine_id, m.technician_id FROM ticket_materials m LEFT JOIN inventory i ON i.id=m.item_id WHERE 1=1 ${aW}`).all(...aP);
    // B: direct field-use (My Stock) — not twinned by a ticket_materials row
    const bP = []; const bW = dcond('t.date', bP);
    const B = db.prepare(`SELECT t.item_id, COALESCE(i.name,'item#'||t.item_id) item, t.quantity qty, COALESCE(t.unit_cost,0) cost,
        t.client_id, t.vendo_machine_id, t.technician_id FROM inventory_transactions t LEFT JOIN inventory i ON i.id=t.item_id WHERE t.reference='FIELD-USE' ${bW}`).all(...bP);
    const lines = A.concat(B);
    const vName = id => (db.prepare('SELECT name FROM vendo_machines WHERE id=?').get(id) || {}).name || ('vendo#' + id);
    const cName = id => { const c = db.prepare('SELECT name,account_no FROM clients WHERE id=?').get(id) || {}; return (c.name || ('client#' + id)) + (c.account_no ? ' (' + c.account_no + ')' : ''); };
    const eName = id => (db.prepare('SELECT name FROM employees WHERE id=?').get(id) || {}).name || ('tech#' + id);
    // vendo/sub/untraced partition WHERE the part went; tech is orthogonal — WHO used it (a part
    // used on a sub or vendo was still handled by a technician), so a line can appear in both.
    const vendo = {}, sub = {}, tech = {}, itemAgg = {}, untraced = { lines: 0, qty: 0, value: 0 };
    const add = (bucket, key, name, l, v) => { const b = bucket[key] = bucket[key] || { id: key, name, lines: 0, qty: 0, value: 0, _items: {} }; b.lines++; b.qty += (+l.qty || 0); b.value += v; const it = b._items[l.item] = b._items[l.item] || { qty: 0, value: 0 }; it.qty += (+l.qty || 0); it.value += v; };
    for (const l of lines) {
      const v = (+l.cost || 0) * (+l.qty || 0);
      if (l.vendo_machine_id) add(vendo, l.vendo_machine_id, vName(l.vendo_machine_id), l, v);
      else if (l.client_id) add(sub, l.client_id, cName(l.client_id), l, v);
      else { untraced.lines++; untraced.qty += (+l.qty || 0); untraced.value += v; }
      if (l.technician_id) add(tech, l.technician_id, eName(l.technician_id), l, v);
      // by repair material (the part itself) + WHERE it was used
      const ik = l.item || ('item#' + l.item_id);
      const ib = itemAgg[ik] = itemAgg[ik] || { name: ik, lines: 0, qty: 0, value: 0, used_qty: 0, deployed_qty: 0, where: {} };
      ib.lines++; ib.qty += (+l.qty || 0); ib.value += v; ib.used_qty += (+l.qty || 0);
      const wlabel = l.vendo_machine_id ? ('Vendo: ' + vName(l.vendo_machine_id)) : l.client_id ? ('Sub: ' + cName(l.client_id)) : 'Untraced';
      const wk = 'used|' + wlabel; const w = ib.where[wk] = ib.where[wk] || { label: wlabel, kind: 'used', qty: 0 }; w.qty += (+l.qty || 0);
    }
    // Deployments (issued/deployed) — the other half of "where did this material go". Not usage,
    // so they add a 'deployed' destination entry (and deployed_qty) but not used qty/value.
    const dP = []; const dW = dcond('d.issued_date', dP);
    for (const dp of db.prepare(`SELECT d.item_id, d.quantity, d.status, d.issued_to_type, d.issued_to_name,
        d.technician_id, d.vendo_machine_id, d.client_id, COALESCE(inv.name,'item#'||d.item_id) item
      FROM inventory_deployments d LEFT JOIN inventory inv ON inv.id=d.item_id WHERE 1=1 ${dW}`).all(...dP)) {
      const ik = dp.item; const ib = itemAgg[ik] = itemAgg[ik] || { name: ik, lines: 0, qty: 0, value: 0, used_qty: 0, deployed_qty: 0, where: {} };
      ib.deployed_qty += (+dp.quantity || 0);
      const lbl = dp.vendo_machine_id ? ('Vendo: ' + vName(dp.vendo_machine_id)) : dp.client_id ? ('Sub: ' + cName(dp.client_id))
        : dp.technician_id ? ('Tech: ' + eName(dp.technician_id)) : (dp.issued_to_name ? ('Tech: ' + dp.issued_to_name) : 'Unassigned');
      const wk = 'deployed|' + lbl + '|' + dp.status; const w = ib.where[wk] = ib.where[wk] || { label: lbl, kind: 'deployed', status: dp.status, qty: 0 }; w.qty += (+dp.quantity || 0);
    }
    const shape = obj => Object.values(obj).map(b => ({ id: b.id, name: b.name, lines: b.lines, qty: b.qty, value: r2(b.value),
      items: Object.entries(b._items).map(([name, x]) => ({ name, qty: x.qty, value: r2(x.value) })).sort((a, b) => b.value - a.value) })).sort((a, b) => b.value - a.value);
    const by_vendo = shape(vendo), by_subscriber = shape(sub), by_technician = shape(tech);
    const by_item = Object.values(itemAgg).map(x => ({ name: x.name, lines: x.lines, qty: x.qty, value: r2(x.value),
      used_qty: x.used_qty, deployed_qty: x.deployed_qty,
      where: Object.values(x.where).sort((a, b) => (a.kind === b.kind ? b.qty - a.qty : a.kind === 'used' ? -1 : 1)) }))
      .sort((a, b) => b.value - a.value || (b.used_qty + b.deployed_qty) - (a.used_qty + a.deployed_qty));
    res.json({ from: D.test(from) ? from : null, to: D.test(to) ? to : null,
      by_vendo, by_subscriber, by_technician, by_item, untraced: { ...untraced, value: r2(untraced.value) },
      totals: { lines: lines.length, vendo_value: r2(by_vendo.reduce((s, b) => s + b.value, 0)),
        subscriber_value: r2(by_subscriber.reduce((s, b) => s + b.value, 0)),
        technician_value: r2(by_technician.reduce((s, b) => s + b.value, 0)),
        item_count: by_item.length, untraced_value: r2(untraced.value) } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Per-technician inventory suite: on-hand custody, issued (+ daily), returned, material
 * consumption, installation cost (parts fitted at a subscriber), and unaccounted (negative
 * on-hand = used more than issued — the closest signal to "lost" absent a per-tech count). */
router.get('/reports/technician', (req, res) => {
  try {
    const D = /^\d{4}-\d{2}-\d{2}$/;
    const from = req.query.from, to = req.query.to;
    const r2 = v => Math.round((+v || 0) * 100) / 100;
    const rng = col => { let c = '', p = []; if (D.test(from)) { c += ' AND date(' + col + ')>=?'; p.push(from); } if (D.test(to)) { c += ' AND date(' + col + ')<=?'; p.push(to); } return { c, p }; };
    const _n = {}, _c = {};
    const iName = id => (id in _n) ? _n[id] : (_n[id] = ((db.prepare('SELECT name FROM inventory WHERE id=?').get(id) || {}).name || ('item#' + id)));
    const iCost = id => (id in _c) ? _c[id] : (_c[id] = (+(db.prepare('SELECT unit_cost FROM inventory WHERE id=?').get(id) || {}).unit_cost || 0));
    const techs = db.prepare("SELECT id, name FROM employees WHERE COALESCE(is_technician,0)=1 OR LOWER(COALESCE(position,'')) LIKE '%tech%' ORDER BY name COLLATE NOCASE").all();

    const technicians = techs.map(t => {
      // ON-HAND (all-time custody): issued − used − field-used − lost − transfer-out + transfer-in
      const issuedAll = {}, usedAll = {}, directAll = {}, lostAll = {}, tOutAll = {}, tInAll = {};
      const load = (map, sql, ...a) => { for (const r of db.prepare(sql).all(t.id, ...a)) map[r.item_id] = r.q; };
      load(issuedAll, "SELECT item_id, COALESCE(SUM(quantity),0) q FROM inventory_deployments WHERE technician_id=? AND status='issued' GROUP BY item_id");
      load(usedAll, "SELECT item_id, COALESCE(SUM(quantity),0) q FROM ticket_materials WHERE technician_id=? GROUP BY item_id");
      load(directAll, "SELECT item_id, COALESCE(SUM(quantity),0) q FROM inventory_transactions WHERE technician_id=? AND movement_type='repair' AND reference='FIELD-USE' GROUP BY item_id");
      load(lostAll, "SELECT item_id, COALESCE(SUM(quantity),0) q FROM inventory_transactions WHERE technician_id=? AND movement_type='lost' GROUP BY item_id");
      load(tOutAll, "SELECT item_id, COALESCE(SUM(quantity),0) q FROM inventory_transactions WHERE technician_id=? AND movement_type='transfer-out' GROUP BY item_id");
      load(tInAll, "SELECT item_id, COALESCE(SUM(quantity),0) q FROM inventory_transactions WHERE technician_id=? AND movement_type='transfer-in' GROUP BY item_id");
      const ids = [...new Set([...Object.keys(issuedAll), ...Object.keys(usedAll), ...Object.keys(directAll), ...Object.keys(lostAll), ...Object.keys(tOutAll), ...Object.keys(tInAll)].map(Number))];
      const on_hand = [], unaccounted = [], lost = [];
      for (const id of ids) {
        const q = (issuedAll[id] || 0) - (usedAll[id] || 0) - (directAll[id] || 0) - (lostAll[id] || 0) - (tOutAll[id] || 0) + (tInAll[id] || 0);
        if (q > 0) on_hand.push({ item: iName(id), qty: q, value: r2(q * iCost(id)) });
        else if (q < 0) unaccounted.push({ item: iName(id), qty: q });
        if (lostAll[id] > 0) lost.push({ item: iName(id), qty: lostAll[id], value: r2(lostAll[id] * iCost(id)) });
      }
      on_hand.sort((a, b) => b.value - a.value); lost.sort((a, b) => b.value - a.value);

      // ISSUED (range) + daily breakdown
      const iq = rng('issued_date'); const dailyMap = {}; let issuedQty = 0, issuedVal = 0;
      for (const r of db.prepare(`SELECT date(issued_date) d, item_id, COALESCE(SUM(quantity),0) q FROM inventory_deployments WHERE technician_id=? AND status IN ('issued','returned')${iq.c} GROUP BY date(issued_date), item_id ORDER BY d DESC`).all(t.id, ...iq.p)) {
        issuedQty += r.q; issuedVal += r.q * iCost(r.item_id); (dailyMap[r.d] = dailyMap[r.d] || []).push({ item: iName(r.item_id), qty: r.q });
      }
      const daily = Object.entries(dailyMap).map(([date, items]) => ({ date, items })).sort((a, b) => b.date.localeCompare(a.date));

      // RETURNED (range)
      const rq = rng('returned_date');
      const returned = db.prepare(`SELECT date(returned_date) d, item_id, COALESCE(SUM(quantity),0) q FROM inventory_deployments WHERE technician_id=? AND status='returned' AND returned_date IS NOT NULL${rq.c} GROUP BY date(returned_date), item_id ORDER BY d DESC`).all(t.id, ...rq.p).map(r => ({ date: r.d, item: iName(r.item_id), qty: r.q }));

      // CONSUMPTION (range) = ticket_materials + FIELD-USE; installation = the client-fitted subset
      const cq1 = rng('m.created_at'), cq2 = rng('date'); const consMap = {}; let consQty = 0, consVal = 0, instVal = 0;
      const eat = (item_id, q, c, client_id) => { const v = q * c; const it = consMap[item_id] = consMap[item_id] || { item: iName(item_id), qty: 0, value: 0 }; it.qty += q; it.value += v; consQty += q; consVal += v; if (client_id) instVal += v; };
      for (const r of db.prepare(`SELECT m.item_id, m.quantity q, COALESCE(m.unit_cost,0) c, m.client_id FROM ticket_materials m WHERE m.technician_id=?${cq1.c}`).all(t.id, ...cq1.p)) eat(r.item_id, r.q, r.c, r.client_id);
      for (const r of db.prepare(`SELECT item_id, quantity q, COALESCE(unit_cost,0) c, client_id FROM inventory_transactions WHERE technician_id=? AND reference='FIELD-USE'${cq2.c}`).all(t.id, ...cq2.p)) eat(r.item_id, r.q, r.c, r.client_id);
      const consItems = Object.values(consMap).map(x => ({ ...x, value: r2(x.value) })).sort((a, b) => b.value - a.value);

      return { id: t.id, name: t.name,
        on_hand, on_hand_value: r2(on_hand.reduce((s, x) => s + x.value, 0)),
        issued: { qty: issuedQty, value: r2(issuedVal), daily },
        returned,
        consumption: { qty: consQty, value: r2(consVal), items: consItems },
        installation_cost: r2(instVal), unaccounted,
        lost, lost_value: r2(lost.reduce((s, x) => s + x.value, 0)) };
    });
    res.json({ from: D.test(from) ? from : null, to: D.test(to) ? to : null, technicians,
      note_lost: 'Lost = negative on-hand (used more than issued). True per-technician loss needs a per-technician physical count, which the warehouse stock-take does not capture.',
      note_install: 'Installation cost = value of materials consumed against a subscriber (client); fills as parts are logged on client tickets.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Audit trail suite: stock movement history, who issued / who received equipment, adjustment logs
 * (stock-take counts), return logs, and serial-number history. Transfers are reported empty —
 * tech-to-tech transfers aren't captured yet. Movements capped at 500 (newest first). */
router.get('/reports/audit', (req, res) => {
  try {
    const D = /^\d{4}-\d{2}-\d{2}$/; const from = req.query.from, to = req.query.to; const r2 = v => Math.round((+v || 0) * 100) / 100;
    const rng = col => { const c = [], p = []; if (D.test(from)) { c.push('date(' + col + ')>=?'); p.push(from); } if (D.test(to)) { c.push('date(' + col + ')<=?'); p.push(to); } return { c: c.length ? ' AND ' + c.join(' AND ') : '', p }; };
    const _n = {}; const iName = id => (id in _n) ? _n[id] : (_n[id] = ((db.prepare('SELECT name FROM inventory WHERE id=?').get(id) || {}).name || ('item#' + id)));
    const vName = id => (db.prepare('SELECT name FROM vendo_machines WHERE id=?').get(id) || {}).name || ('vendo#' + id);
    const cName = id => (db.prepare('SELECT name FROM clients WHERE id=?').get(id) || {}).name || ('client#' + id);
    const eName = id => (db.prepare('SELECT name FROM employees WHERE id=?').get(id) || {}).name || ('emp#' + id);
    const party = r => r.vendo_machine_id ? ('Vendo: ' + vName(r.vendo_machine_id)) : r.client_id ? ('Sub: ' + cName(r.client_id)) : r.technician_id ? ('Tech: ' + eName(r.technician_id)) : null;

    const mq = rng('t.date');
    const movements = db.prepare(`SELECT t.id, t.date, t.item_id, t.movement_type, t.type, t.quantity, COALESCE(t.unit_cost,0) cost, t.reference, t.conducted_by, t.serial_no, t.technician_id, t.client_id, t.vendo_machine_id FROM inventory_transactions t WHERE 1=1${mq.c} ORDER BY t.date DESC, t.id DESC LIMIT 500`).all(...mq.p)
      .map(m => ({ date: m.date, item: iName(m.item_id), action: m.movement_type || m.type, qty: m.quantity, value: r2(m.quantity * m.cost), reference: m.reference || null, who: m.conducted_by || null, serial: m.serial_no || null, party: party(m) }));

    const iq = rng('issued_date');
    const who_issued = db.prepare(`SELECT COALESCE(conducted_by,'(not recorded)') who, COUNT(*) actions, COALESCE(SUM(quantity),0) qty FROM inventory_deployments WHERE 1=1${iq.c} GROUP BY conducted_by ORDER BY actions DESC`).all(...iq.p);

    const iq2 = rng('issued_date'); const recAgg = {};
    for (const d of db.prepare(`SELECT quantity, technician_id, client_id, vendo_machine_id, issued_to_name FROM inventory_deployments WHERE 1=1${iq2.c}`).all(...iq2.p)) {
      const label = party(d) || (d.issued_to_name ? ('Tech: ' + d.issued_to_name) : 'Unassigned');
      const b = recAgg[label] = recAgg[label] || { recipient: label, actions: 0, qty: 0 }; b.actions++; b.qty += (+d.quantity || 0);
    }
    const who_received = Object.values(recAgg).sort((a, b) => b.qty - a.qty);

    const aq = rng('t.date');
    const adjustments = db.prepare(`SELECT t.date, t.item_id, t.quantity, t.conducted_by, t.notes, t.reference FROM inventory_transactions t WHERE t.movement_type='count'${aq.c} ORDER BY t.date DESC, t.id DESC LIMIT 300`).all(...aq.p)
      .map(a => ({ date: a.date, item: iName(a.item_id), qty: a.quantity, who: a.conducted_by || null, notes: a.notes || null, reference: a.reference || null }));

    const rq = rng('returned_date');
    const returns = db.prepare(`SELECT returned_date d, item_id, quantity, technician_id, client_id, vendo_machine_id, issued_to_name, conducted_by FROM inventory_deployments WHERE status='returned' AND returned_date IS NOT NULL${rq.c} ORDER BY returned_date DESC`).all(...rq.p)
      .map(r => ({ date: r.d, item: iName(r.item_id), qty: r.quantity, from: party(r) || (r.issued_to_name ? ('Tech: ' + r.issued_to_name) : null), who: r.conducted_by || null }));

    // Serial history — full lifecycle per serial (not date-filtered; the whole point is the trail).
    const serMap = {};
    for (const d of db.prepare("SELECT serial_no, item_id, issued_date, returned_date, technician_id, client_id, vendo_machine_id FROM inventory_deployments WHERE serial_no IS NOT NULL AND serial_no<>''").all()) {
      const s = serMap[d.serial_no] = serMap[d.serial_no] || { serial: d.serial_no, item: iName(d.item_id), events: [] };
      s.events.push({ date: d.issued_date, action: 'issued', party: party(d) });
      if (d.returned_date) s.events.push({ date: d.returned_date, action: 'returned', party: party(d) });
    }
    for (const t of db.prepare("SELECT serial_no, item_id, date, movement_type, conducted_by FROM inventory_transactions WHERE serial_no IS NOT NULL AND serial_no<>''").all()) {
      const s = serMap[t.serial_no] = serMap[t.serial_no] || { serial: t.serial_no, item: iName(t.item_id), events: [] };
      s.events.push({ date: t.date, action: t.movement_type || 'movement', party: t.conducted_by ? ('by ' + t.conducted_by) : null });
    }
    const serials = Object.values(serMap).map(s => ({ serial: s.serial, item: s.item, events: s.events.sort((a, b) => String(a.date || '').localeCompare(String(b.date || ''))) })).sort((a, b) => String(a.serial).localeCompare(String(b.serial)));

    // Transfer logs — custody moved between technicians (transfer-out is the anchor row; the
    // destination is parsed from the shared reference 'TRANSFER:<from>><to>:<ts>').
    const tq = rng('t.date');
    const transfers = db.prepare(`SELECT t.date, t.item_id, t.quantity, t.technician_id, t.reference, t.conducted_by FROM inventory_transactions t WHERE t.movement_type='transfer-out'${tq.c} ORDER BY t.date DESC, t.id DESC`).all(...tq.p)
      .map(r => { const m = String(r.reference || '').match(/TRANSFER:(\d+)>(\d+)/); return { date: r.date, item: iName(r.item_id), qty: r.quantity, from: 'Tech: ' + eName(r.technician_id), to: (m ? 'Tech: ' + eName(Number(m[2])) : '—'), who: r.conducted_by || null }; });
    res.json({ from: D.test(from) ? from : null, to: D.test(to) ? to : null,
      movements, who_issued, who_received, adjustments, returns, serials, transfers,
      transfers_note: transfers.length ? null : 'No transfers in this range yet — use the Transfer action on the Per-technician report to move stock between techs.',
      totals: { movements: movements.length, serials: serials.length } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/deployments/list', (req, res) => {
  try {
    const { status, client_id, item_id } = req.query;
    let q = `SELECT d.*, i.name as item_name, i.unit, i.unit_cost, i.barcode as item_barcode,
      ic.name as category_name,
      c.name as client_name, c.contact, c.address,
      vm.name as vendo_name,
      COALESCE(d.issued_to_name,
        CASE d.issued_to_type
          WHEN 'client' THEN c.name
          WHEN 'vendo' THEN vm.name
          ELSE d.issued_to_name
        END
      ) as display_issued_to
      FROM inventory_deployments d
      JOIN inventory i ON d.item_id=i.id
      LEFT JOIN inventory_categories ic ON i.category_id=ic.id
      LEFT JOIN clients c ON d.client_id=c.id
      LEFT JOIN vendo_machines vm ON d.vendo_machine_id=vm.id
      WHERE 1=1`;
    const p = [];
    if (status)    { q += ' AND d.status=?'; p.push(status); }
    if (client_id) { q += ' AND d.client_id=?'; p.push(client_id); }
    if (item_id)   { q += ' AND d.item_id=?'; p.push(item_id); }
    q += ' ORDER BY d.issued_date DESC';
    res.json(db.prepare(q).all(...p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Movement log (before /:id)
router.get('/movements/log', (req, res) => {
  try {
    const { from, to, item_id, movement_type } = req.query;
    let q = 'SELECT t.*, i.name as item_name, i.unit, ic.name as category_name, c.name as client_name FROM inventory_transactions t JOIN inventory i ON t.item_id=i.id LEFT JOIN inventory_categories ic ON i.category_id=ic.id LEFT JOIN clients c ON t.client_id=c.id WHERE 1=1';
    const p = [];
    if (from)          { q += ' AND date(t.created_at)>=?'; p.push(from); }
    if (to)            { q += ' AND date(t.created_at)<=?'; p.push(to); }
    if (item_id)       { q += ' AND t.item_id=?'; p.push(item_id); }
    if (movement_type) { q += ' AND t.movement_type=?'; p.push(movement_type); }
    q += ' ORDER BY t.created_at DESC LIMIT 500';
    res.json(db.prepare(q).all(...p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Valuation report (before /:id)
router.get('/report/valuation', (req, res) => {
  try {
    const items = db.prepare("SELECT i.*, ic.name as category_name, (i.quantity*i.unit_cost) as total_value, CASE WHEN i.quantity=0 THEN 'out_of_stock' WHEN i.quantity<=i.reorder_level THEN 'low_stock' ELSE 'ok' END as stock_status FROM inventory i LEFT JOIN inventory_categories ic ON i.category_id=ic.id ORDER BY ic.name, i.name").all();
    const byCategory = {};
    for (const item of items) {
      const cat = item.category_name || 'Uncategorized';
      if (!byCategory[cat]) byCategory[cat] = { items:[], subtotal_qty:0, subtotal_value:0 };
      byCategory[cat].items.push(item);
      byCategory[cat].subtotal_qty   += item.quantity;
      byCategory[cat].subtotal_value += item.total_value || 0;
    }
    res.json({ items, byCategory, totals: { total_items: items.length, total_quantity: items.reduce((s,i)=>s+i.quantity,0), total_value: items.reduce((s,i)=>s+(i.total_value||0),0), low_stock_count: items.filter(i=>i.stock_status==='low_stock').length, out_of_stock_count: items.filter(i=>i.stock_status==='out_of_stock').length }, as_of: new Date().toISOString() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Reorder advisor — turns usage velocity into "what to buy and how much".
// ?days=usage window, ?lead=supplier lead time, ?cover=target days of stock to hold.
router.get('/reorder-advisor', (req, res) => {
  try {
    const clamp = (v, d, lo, hi) => Math.min(Math.max(parseInt(v, 10) || d, lo), hi);
    const days = clamp(req.query.days, 60, 7, 365);
    const lead = clamp(req.query.lead, 7, 0, 120);
    const cover = clamp(req.query.cover, 30, 1, 180);
    const items = db.prepare('SELECT i.*, ic.name as category_name FROM inventory i LEFT JOIN inventory_categories ic ON i.category_id=ic.id').all();
    const usageRows = db.prepare("SELECT item_id, COALESCE(SUM(quantity),0) used FROM inventory_transactions WHERE type='out' AND date(created_at) >= date('now','localtime',?) GROUP BY item_id").all('-' + days + ' day');
    const usage = Object.fromEntries(usageRows.map(r => [r.item_id, r.used]));
    const addDays = n => { const d = new Date(); d.setDate(d.getDate() + Math.round(n)); return d.toISOString().slice(0, 10); };
    const out = [];
    for (const it of items) {
      const used = usage[it.id] || 0;
      const daily = used / days;
      const qty = it.quantity || 0;
      const coverDays = daily > 0 ? qty / daily : (qty > 0 ? Infinity : 0);
      const belowReorder = it.reorder_level > 0 && qty <= it.reorder_level;
      const willRunOut = daily > 0 && coverDays <= (lead + cover);
      // Suggested order = enough to cover lead + hold buffer at current usage…
      let suggest;
      if (daily > 0) suggest = Math.max(0, Math.ceil(daily * (lead + cover) - qty));
      else suggest = Math.max(0, (it.reorder_level ? it.reorder_level * 2 : 1) - qty);
      // …but never less than what's needed to get back to the manual reorder level.
      if (belowReorder) suggest = Math.max(suggest, it.reorder_level - qty);
      // Only surface items that actually need buying (out of stock or a real suggestion).
      if (!(qty === 0 || suggest > 0)) continue;
      const priority = qty === 0 ? 'out' : (daily > 0 && coverDays <= lead ? 'urgent' : (belowReorder ? 'low' : 'soon'));
      out.push({
        id: it.id, name: it.name, category: it.category_name || '—', unit: it.unit || 'pcs',
        quantity: qty, reorder_level: it.reorder_level || 0, unit_cost: it.unit_cost || 0, supplier: it.supplier || '',
        used_period: used, daily_use: +daily.toFixed(2),
        days_cover: coverDays === Infinity ? null : Math.floor(coverDays),
        stockout_date: (daily > 0 && qty > 0) ? addDays(coverDays) : (qty === 0 ? 'now' : null),
        suggested_order: suggest, order_cost: +(suggest * (it.unit_cost || 0)).toFixed(2), priority,
      });
    }
    const pr = { out: 0, urgent: 1, soon: 2, low: 3 };
    out.sort((a, b) => (pr[a.priority] - pr[b.priority]) || ((a.days_cover ?? 9999) - (b.days_cover ?? 9999)));
    res.json({
      window_days: days, lead_days: lead, target_cover_days: cover, items: out,
      summary: {
        count: out.length,
        total_order_cost: +out.reduce((s, i) => s + i.order_cost, 0).toFixed(2),
        out_of_stock: out.filter(i => i.priority === 'out').length,
        urgent: out.filter(i => i.priority === 'urgent').length,
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Items (warehouse)
router.get('/', (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 1000, 1), 1000);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    res.setHeader('X-Page-Limit', String(limit)); res.setHeader('X-Page-Offset', String(offset));
    res.json(db.prepare("SELECT i.*, ic.name as category_name, (i.quantity*i.unit_cost) as total_value, (SELECT COALESCE(SUM(d.quantity),0) FROM inventory_deployments d WHERE d.item_id=i.id AND d.status='issued') as qty_issued, (SELECT COALESCE(SUM(d.quantity),0) FROM inventory_deployments d WHERE d.item_id=i.id AND d.status='returned') as qty_returned, (SELECT COALESCE(SUM(d.quantity),0) FROM inventory_deployments d WHERE d.item_id=i.id AND d.status='disposed') as qty_disposed FROM inventory i LEFT JOIN inventory_categories ic ON i.category_id=ic.id ORDER BY i.name LIMIT ? OFFSET ?").all(limit, offset));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* What an item IS, as opposed to what shelf it sits on. The category is a label; this drives
   behaviour. An unrecognised value must be rejected rather than stored — a typo'd 'capexx'
   would silently fall through every branch below and be treated as stock forever.
 *
 * Two of these fire at PURCHASE, three at ISSUE. That distinction is the whole point:
 *   capex   — capitalized the moment it is bought. It never sits in the warehouse as stock.
 *   stock   — held for resale; cost recognised when POS sells it.
 *   consumable  — expensed when issued to a job (Operating Expenses).
 *   plant       — warehouse stock until SPLICED IN, then capitalized into the fibre plant.
 *                 A splitter on the shelf is inventory; a splitter in a NAP is a fixed asset.
 *   repair_part — expensed when issued to a vendo machine (Repairs & Maintenance, 5300).
 *
 * Only `capex` posts today. `consumable`, `plant` and `repair_part` all need to CREDIT an
 * Inventory asset account on issue, and no such account exists — see the note in /issue. Until
 * then they are honest labels with no journal entry, and the API says so on every issue. */
const ITEM_TYPES = ['consumable', 'stock', 'capex', 'plant', 'repair_part'];
function itemTypeOrError(v) {
  if (v == null || v === '') return { value: 'stock' };          // the historical default
  const t = String(v).trim().toLowerCase();
  if (!ITEM_TYPES.includes(t)) return { error: `item_type must be one of: ${ITEM_TYPES.join(', ')} (got "${v}")` };
  return { value: t };
}
router.get('/item-types', (req, res) => res.json({
  types: [
    { key: 'stock',       label: 'Stock / Resale',   posts_at: 'sale',     help: 'Held for sale. Stays an asset until sold, then becomes cost of goods sold.' },
    { key: 'consumable',  label: 'Consumable',       posts_at: 'issue',    help: 'Used up on a job (connectors, cable ties). Expensed when issued.' },
    { key: 'capex',       label: 'Capital Asset',    posts_at: 'purchase', help: 'Long-lived equipment you own (OLT, generator, biometric terminal). Capitalized on purchase and depreciated. Never expensed at once.' },
    { key: 'plant',       label: 'Fibre Plant Part', posts_at: 'issue',    help: 'Splitters, couplers, NAP hardware. Stock on the shelf; capitalized into the fibre plant once installed.' },
    { key: 'repair_part', label: 'Repair Part',      posts_at: 'issue',    help: 'Coin slots, timers, boards fitted to vendo machines. Charged to Repairs & Maintenance when issued.' },
  ],
  default: 'stock',
  // Say plainly which of these actually post. A UI that implies otherwise is lying for us.
  posting_enabled: ['capex'],
  posting_blocked_reason: 'consumable, plant and repair_part must credit an Inventory asset account on issue. No Inventory account exists in the chart of accounts, and no inventory purchase has ever been journalized. Posting now would credit an account that was never debited.',
}));

/* ── Ledger bridge ─────────────────────────────────────────────────────────────
 * Lazily required: routes/accounting.js requires nothing from here, but load order still
 * matters at module scope, and a circular require would silently yield an empty object.
 */
const acct = () => require('./accounting');

// Total value of company-owned stock at cost, including field and project custody.
function stockValueOnHand() {
  return inventoryValuation(db).total;
}

/* GET /api/inventory/ledger — is inventory on the books, and is posting live? */
router.get('/ledger', (req, res) => {
  try {
    const A = acct();
    const opened = A.inventoryLedgerOpened();
    let sw = 'off';
    try { sw = String(require('../lib/settings').get('inventory_ledger') || 'off').toLowerCase(); } catch (_) {}
    const valuation = inventoryValuation(db);
    const invAccount = db.prepare("SELECT id FROM accounts WHERE code='1200'").get();
    const ledger = invAccount
      ? +(db.prepare('SELECT ROUND(COALESCE(SUM(debit-credit),0),2) value FROM journal_lines WHERE account_id=?').get(invAccount.id).value || 0)
      : 0;
    res.json({
      opened, switch: sw, posting: A.inventoryLedgerEnabled(),
      stock_value_on_hand: valuation.total,
      valuation: { warehouse: valuation.warehouse, technician_custody: valuation.technician, project_sites: valuation.project, total: valuation.total },
      ledger_balance: ledger,
      difference: +(valuation.total - ledger).toFixed(2),
      blocked_reason: opened ? null : 'Inventory has never been put on the balance sheet. Until an opening entry exists, an issue would credit an Inventory account that was never debited.',
      next_step: opened ? (sw === 'on' ? 'Posting is live.' : 'POST /api/inventory/ledger { enabled: true }') : 'POST /api/inventory/ledger/open { as_of, counter_code, counter_name }',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST /api/inventory/ledger/open — the entry your accountant authorises.
 * Debit Inventory with the stock on hand; credit an account THEY nominate. We refuse to
 * default the counter-account: opening equity versus restating purchases is a tax decision. */
router.post('/ledger/open', (req, res) => {
  try {
    const A = acct();
    const amount = req.body.amount != null && req.body.amount !== '' ? +req.body.amount : stockValueOnHand();
    const args = { as_of: req.body.as_of, amount, counter_code: req.body.counter_code,
                   counter_name: req.body.counter_name, counter_type: req.body.counter_type };
    if (req.query.dry_run === '1' || req.body.dry_run) {
      return res.json({ dry_run: true, would_post: {
        date: args.as_of, reference: A.OPENING_REF,
        debit: { code: '1200', name: 'Inventory', amount },
        credit: { code: args.counter_code, name: args.counter_name, amount },
      }, note: 'Nothing written. Posting this does NOT switch on inventory posting; that is a separate call.' });
    }
    const id = A.postInventoryOpening(args);
    res.json({ message: 'Inventory opening entry posted', entry_id: id, amount,
      note: 'Posting is still OFF. Enable it with POST /api/inventory/ledger { enabled: true }.' });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* POST /api/inventory/ledger { enabled } — the switch. Refuses to arm before the opening. */
router.post('/ledger', (req, res) => {
  try {
    const A = acct();
    const want = !!req.body.enabled;
    if (want && !A.inventoryLedgerOpened()) {
      return res.status(409).json({ error: 'Post the opening entry first — arming now would credit Inventory for stock the ledger has never seen.' });
    }
    require('../lib/settings').set('inventory_ledger', want ? 'on' : 'off');
    // The P&L treats 5500 as the system of record the moment it has a balance, so arming
    // must catch up COGS for sales that completed before the switch — otherwise the report
    // quotes the sale-line estimate while a half-empty ledger claims authority.
    let catchup = 0;
    if (want) { try { catchup = A.syncPosCogs().posted; } catch (e) { console.warn('[inventory ledger] POS COGS catch-up:', e.message); } }
    res.json({ posting: A.inventoryLedgerEnabled(), switch: want ? 'on' : 'off',
      ...(catchup ? { pos_cogs_backfilled: catchup } : {}) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* PATCH-style bulk classify.
 *
 * PUT /:id rewrites every column from the request body, so a "just set the type" call through
 * it would blank the name, supplier, barcode and notes of every item it touched. This endpoint
 * writes ONE column. */
router.post('/classify', (req, res) => {
  try {
    const changes = Array.isArray(req.body && req.body.items) ? req.body.items : [];
    if (!changes.length) return res.status(400).json({ error: 'items: [{id, item_type}] required' });
    const rows = [], errors = [];
    for (const c of changes) {
      const it = itemTypeOrError(c.item_type);
      if (it.error) { errors.push({ id: c.id, error: it.error }); continue; }
      const cur = db.prepare('SELECT id, name, item_type FROM inventory WHERE id=?').get(c.id);
      if (!cur) { errors.push({ id: c.id, error: 'Item not found' }); continue; }
      rows.push({ id: cur.id, name: cur.name, from: cur.item_type || 'stock', to: it.value });
    }
    if (errors.length) return res.status(400).json({ error: 'Nothing was changed — fix these first', errors });
    if (req.query.dry_run === '1') return res.json({ dry_run: true, would_change: rows.filter(r => r.from !== r.to), unchanged: rows.filter(r => r.from === r.to).length });
    const upd = db.prepare('UPDATE inventory SET item_type=? WHERE id=?');
    db.transaction(() => { for (const r of rows) if (r.from !== r.to) upd.run(r.to, r.id); })();
    const changed = rows.filter(r => r.from !== r.to);
    res.json({ changed: changed.length, unchanged: rows.length - changed.length, detail: changed });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', (req, res) => {
  try {
    const { name, category_id, sku, barcode, quantity, unit, unit_cost, selling_price, reorder_level, supplier, serial_no, location, notes } = req.body;
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Item name is required' });
    const it = itemTypeOrError(req.body.item_type);
    if (it.error) return res.status(400).json({ error: it.error });
    const qty = n(quantity)??0, cost = n(unit_cost)??0, sell = n(selling_price)??0;
    const r = db.prepare('INSERT INTO inventory (name,category_id,sku,barcode,quantity,unit,unit_cost,selling_price,reorder_level,supplier,serial_no,location,notes,item_type) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(n(name),n(category_id),n(sku),n(barcode),qty,n(unit)||'pcs',cost,sell,n(reorder_level)??0,n(supplier),n(serial_no),n(location),n(notes),it.value);
    if (qty > 0) {
      const tx = db.prepare('INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,supplier,notes,conducted_by) VALUES (?,?,?,?,?,?,?,?)')
        .run(r.lastInsertRowid,'in','purchase',qty,cost,n(supplier),'Initial stock',
             (req.user && req.user.username) || 'System');
      /* Opening an item WITH stock is CATALOGUING stock already held, not a cash purchase — so it
       * posts to Owner Capital (a contribution), not Cash. This is the leak that kept reopening the
       * inventory gap: the stock landed on the shelf but never on the books, so the ledger drifted
       * below the register and needed periodic true-ups. Now it self-books at cataloguing. Real
       * cash restocks go through the Purchase endpoint, which credits Cash. Idempotent per item, and
       * a no-op until the inventory ledger is opened and enabled, so it is safe pre-adoption. */
      try {
        acct().postItemOpeningStock({ item_id: r.lastInsertRowid, date: localDate(),
          item_name: String(name).trim(), amount: +(qty * cost).toFixed(2) });
      } catch (e) {
        console.error('[inventory] item created but its opening stock did not post to the ledger: ' + e.message);
      }
    }
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/barcode/:code', (req, res) => {
  try {
    const code = req.params.code.trim();
    const item = db.prepare(`
      SELECT i.*, c.name as category_name
      FROM inventory i
      LEFT JOIN inventory_categories c ON i.category_id = c.id
      WHERE i.barcode = ? OR i.sku = ?
      LIMIT 1
    `).get(code, code);
    if (!item) return res.status(404).json({ error: 'Item not found for barcode: ' + code });
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* `/:id` is declared before the named routes below it, and Express matches in order — so a
   bare `/:id` swallows every sibling path. GET /stock-takes was matching this handler with
   id='stock-takes' and answering "Not found", which reads exactly like a missing feature
   rather than a routing collision. Constrain it to digits; an item id is always numeric. */
router.get('/:id(\\d+)', (req, res) => {
  try {
    const item = db.prepare('SELECT i.*, ic.name as category_name FROM inventory i LEFT JOIN inventory_categories ic ON i.category_id=ic.id WHERE i.id=?').get(req.params.id);
    if (!item) return res.status(404).json({ error: 'Not found' });
    const transactions = db.prepare('SELECT * FROM inventory_transactions WHERE item_id=? ORDER BY created_at DESC LIMIT 100').all(req.params.id);
    res.json({ ...item, transactions });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Digits only — see the note on GET /:id above.
router.put('/:id(\\d+)', (req, res) => {
  try {
    const { name, category_id, sku, barcode, unit, unit_cost, selling_price, reorder_level, supplier, serial_no, location, notes } = req.body;
    const cur = db.prepare('SELECT item_type FROM inventory WHERE id=?').get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Item not found' });
    // Omitting item_type must not reclassify the item. An edit that changes the name should
    // not quietly turn a capital asset into stock.
    let type = cur.item_type || 'stock';
    if (req.body.item_type != null && req.body.item_type !== '') {
      const it = itemTypeOrError(req.body.item_type);
      if (it.error) return res.status(400).json({ error: it.error });
      type = it.value;
    }
    db.prepare('UPDATE inventory SET name=?,category_id=?,sku=?,barcode=?,unit=?,unit_cost=?,selling_price=?,reorder_level=?,supplier=?,serial_no=?,location=?,notes=?,item_type=? WHERE id=?').run(n(name),n(category_id),n(sku),n(barcode),n(unit),n(unit_cost)??0,n(selling_price)??0,n(reorder_level)??0,n(supplier),n(serial_no),n(location),n(notes),type,req.params.id);
    res.json({ message: 'Updated', item_type: type });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Ensure the given items (or all) have a scannable barcode: generate 'INV<id>' for any
// missing one and persist it, so the whole catalog can be labelled + scanned without manual
// entry. Returns an id→barcode map. Only touches items that lack a barcode.
router.post('/ensure-barcodes', (req, res) => {
  try {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(Number).filter(Boolean) : null;
    const rows = (ids && ids.length)
      ? db.prepare(`SELECT id, barcode FROM inventory WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids)
      : db.prepare('SELECT id, barcode FROM inventory').all();
    const upd = db.prepare('UPDATE inventory SET barcode=? WHERE id=?');
    const map = {}; let assigned = 0;
    db.transaction(() => {
      for (const r of rows) {
        if (r.barcode && String(r.barcode).trim()) { map[r.id] = r.barcode; continue; }
        const code = 'INV' + String(r.id).padStart(5, '0');
        upd.run(code, r.id); map[r.id] = code; assigned++;
      }
    })();
    res.json({ ok: true, assigned, barcodes: map });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Digits only — see the note on GET /:id above.
router.delete('/:id(\\d+)', (req, res) => {
  try {
    // Guard integrity: keep items that are still deployed or that appear in POS sales.
    const active = db.prepare("SELECT COUNT(*) c FROM inventory_deployments WHERE item_id=? AND status='issued'").get(req.params.id).c;
    if (active > 0) return res.status(400).json({ error: `Cannot delete — ${active} unit(s) still deployed. Process a return first.` });
    let posUsed = 0;
    try { posUsed = db.prepare('SELECT COUNT(*) c FROM pos_sale_items WHERE item_id=?').get(req.params.id).c; } catch (_) {}
    if (posUsed > 0) return res.status(400).json({ error: 'Cannot delete — item has POS sales history. Use Dispose to zero its stock instead.' });
    /* Stock-count references. These FKs used to fail the delete with a raw "FOREIGN KEY
     * constraint failed" — which the UI then swallowed, so the button just did nothing.
     * An UNCOUNTED line in an OPEN count is only the opening snapshot: remove it with the
     * item. A counted line (someone stood at the shelf) or a line in a posted count is a
     * record and blocks the delete with a reason instead. */
    let stBlock = null;
    try {
      stBlock = db.prepare(`SELECT st.name, st.status FROM stock_take_lines l JOIN stock_takes st ON st.id=l.take_id
        WHERE l.item_id=? AND (l.counted_qty IS NOT NULL OR st.status<>'open') LIMIT 1`).get(req.params.id);
    } catch (_) {}
    if (stBlock) {
      return res.status(400).json({ error: stBlock.status === 'open'
        ? `Cannot delete — this item was already counted in the open stock count "${stBlock.name}". Post or cancel the count first.`
        : `Cannot delete — item appears in the posted stock count "${stBlock.name}". Use Dispose to zero its stock instead.` });
    }
    let projUsed = 0;
    try { projUsed = db.prepare('SELECT COUNT(*) c FROM project_materials WHERE item_id=?').get(req.params.id).c; } catch (_) {}
    if (projUsed > 0) return res.status(400).json({ error: `Cannot delete — item is listed as project material on ${projUsed} project line(s). Remove it from the project first.` });
    // Otherwise remove the item and its own movement history atomically (FKs would
    // otherwise block the delete and surface a confusing 500).
    db.transaction(() => {
      try { db.prepare('DELETE FROM stock_take_lines WHERE item_id=?').run(req.params.id); } catch (_) {}  // only uncounted open-take lines can remain here
      db.prepare('DELETE FROM inventory_transactions WHERE item_id=?').run(req.params.id);
      db.prepare('DELETE FROM inventory_deployments WHERE item_id=?').run(req.params.id);
      db.prepare('DELETE FROM inventory WHERE id=?').run(req.params.id);
    })();
    res.json({ message: 'Deleted' });
  } catch (e) {
    // Whatever slips through the guards must still come back readable, not as raw SQL.
    const msg = /FOREIGN KEY/i.test(e.message) ? 'Cannot delete — other records still reference this item.' : e.message;
    res.status(400).json({ error: msg });
  }
});

// PURCHASE
/* Capitalizing a purchase.
 *
 * A capital asset must never be expensed in one go; it belongs in `fixed_assets`, where the
 * nightly depreciation job spreads it over its useful life. `life_months` cannot be guessed —
 * a router and a fibre splicer do not depreciate over the same period, and inventing a number
 * would put a fabricated figure into the ledger. So we demand it and say why.
 *
 * One fixed_assets row PER UNIT: five OLTs bought together are five assets that can be
 * disposed of separately. The transaction records only the first id; the reference ties them.
 */
/* Useful life falls back to the item CATEGORY's default_life_months — a number an
 * operator reviewed and chose once, not a guess. With no explicit value and no category
 * default we still refuse: inventing a life puts a fabricated figure into the P&L. */
function categoryDefaults(categoryId) {
  if (!categoryId) return {};
  try { return db.prepare('SELECT default_life_months, default_asset_category FROM inventory_categories WHERE id=?').get(categoryId) || {}; }
  catch (_) { return {}; }
}
function resolveCapParams(item, body) {
  const cd = categoryDefaults(item.category_id);
  const explicit = body.life_months != null && body.life_months !== '';
  const life = parseInt(explicit ? body.life_months : cd.default_life_months, 10);
  if (!Number.isInteger(life) || life <= 0) {
    const e = new Error(`"${item.name}" is a capital asset and needs a useful life to depreciate. Supply life_months, or set a default useful life on its inventory category (Inventory → Category).`);
    e.status = 400; e.needs = 'life_months'; throw e;
  }
  const salvage = (body.salvage_value != null && body.salvage_value !== '') ? +body.salvage_value : 0;
  if (!(salvage >= 0)) { const e = new Error('salvage_value must be >= 0'); e.status = 400; throw e; }
  return { life, salvage, asset_category: n(body.asset_category) || cd.default_asset_category || 'Equipment',
           life_source: explicit ? 'request' : 'category_default' };
}

/* Post each newly-created asset to the ledger, and SAY SO when it fails.
 *
 * These three call sites all carried `catch (_) {}` next to a comment explaining that without
 * the journal entry "the asset exists and depreciates while its cost never appears in the
 * ledger" — i.e. the exact harm was documented and then silently permitted. A failed post left
 * the books short by the asset's cost with nothing anywhere to show it.
 *
 * Deliberately does not throw: a bulk capitalization of many assets should not abort halfway
 * and leave inventory decremented but assets half-created. Instead every failure is logged and
 * the ids are returned so the caller can surface them to the operator. */
function postAssetsToLedger(ids, context) {
  const failed = [];
  for (const id of ids) {
    try { acct().postFixedAssetJournal(id); }
    catch (e) {
      failed.push(id);
      console.error(`[inventory] fixed-asset journal FAILED for asset #${id} (${context}): ${e.message}` +
        ' — the asset is on the register but its cost is NOT in the ledger. Re-post from Accounting → Fixed Assets.');
    }
  }
  return failed;
}

function capitalizePurchase(item, qty, cost, body, txRef) {
  const { life, salvage, asset_category } = resolveCapParams(item, body);
  if (salvage >= cost) { const e = new Error('salvage_value must be >= 0 and less than the unit cost'); e.status = 400; throw e; }
  const ins = db.prepare(`INSERT INTO fixed_assets (name, category, acquire_date, cost, salvage_value, life_months, method, notes)
    VALUES (?,?,date('now','localtime'),?,?,?,'straight',?)`);
  const ids = [];
  for (let u = 0; u < Math.round(qty); u++) {
    const label = qty > 1 ? `${item.name} (${u + 1}/${Math.round(qty)})` : item.name;
    ids.push(ins.run(label, asset_category, cost, salvage, life, 'Capitalized from inventory item #' + item.id + ' · ' + txRef).lastInsertRowid);
  }
  const failedJournal = postAssetsToLedger(ids, 'capitalize item #' + item.id);
  if (failedJournal.length) ids.failedJournal = failedJournal;
  return ids;
}

/* POST /api/inventory/:id/capitalize
 *   { quantity?, acquire_date, life_months, salvage_value?, asset_category?, dry_run? }
 *
 * For equipment you ALREADY own that was mistakenly recorded as resale stock. It creates one
 * fixed_assets row per unit and removes those units from inventory, because a generator you
 * own once must not appear on the balance sheet twice — as stock and as an asset.
 *
 * The removal is written as an inventory_transactions row (movement_type 'capitalize'), not a
 * silent quantity edit: the audit trail has to show where the stock went. Everything happens
 * in one transaction, so a rejected asset can never leave the stock count already reduced.
 *
 * acquire_date and life_months are REQUIRED and never defaulted. A guessed acquisition date
 * produces guessed depreciation, and depreciation lands in the P&L.
 */
/* Row-level validation shared by the single and bulk capitalize endpoints. Returns the
 * computed row or throws a 400 with a message naming the item. acquire_date is REQUIRED
 * and never defaulted here — it is the one fact the system cannot know for equipment
 * bought before the app existed, and a guessed date produces guessed depreciation. */
function prepCapitalizeRow(item, body) {
  const fail = (m, needs) => { const e = new Error(m); e.status = 400; if (needs) e.needs = needs; throw e; };
  if ((item.item_type || 'stock') !== 'capex') fail(`"${item.name}" is classified as "${item.item_type || 'stock'}". Only a capex item can be capitalized — classify it first.`);
  const qty = body.quantity != null && body.quantity !== '' ? parseInt(body.quantity, 10) : (item.quantity || 0);
  if (!(qty > 0)) fail(`"${item.name}": quantity must be positive`);
  if (qty > (item.quantity || 0)) fail(`"${item.name}": only ${item.quantity} on hand`);
  const acq = String(body.acquire_date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(acq)) fail(`"${item.name}": acquire_date (YYYY-MM-DD) is required — depreciation starts from it and must not be guessed`, 'acquire_date');
  const cost = +item.unit_cost || 0;
  if (!(cost > 0)) fail(`"${item.name}" has no unit cost; a zero-cost asset cannot depreciate`);
  const p = resolveCapParams(item, body);   // life (with category fallback), salvage, asset_category
  if (p.salvage >= cost) fail(`"${item.name}": salvage_value must be below the unit cost`);
  return { item, qty, acq, cost, ...p };
}
// Writes ONE prepared row (assets + stock decrement + audit trail). Call inside a transaction.
function writeCapitalizeRow(r, conductedBy, noteTag) {
  const ins = db.prepare(`INSERT INTO fixed_assets (name, category, acquire_date, cost, salvage_value, life_months, method, notes)
    VALUES (?,?,?,?,?,?, 'straight', ?)`);
  const ids = [];
  for (let u = 0; u < r.qty; u++) {
    const label = r.qty > 1 ? `${r.item.name} (${u + 1}/${r.qty})` : r.item.name;
    ids.push(ins.run(label, r.asset_category, r.acq, r.cost, r.salvage, r.life,
      'Capitalized from inventory item #' + r.item.id + ' ' + noteTag).lastInsertRowid);
  }
  // Put each new asset on the books — without this the asset exists and depreciates while
  // its cost never appears in the ledger.
  const failedJournal = postAssetsToLedger(ids, 'bulk capitalize item #' + r.item.id);
  if (failedJournal.length) ids.failedJournal = failedJournal;
  db.prepare('UPDATE inventory SET quantity=? WHERE id=?').run((r.item.quantity || 0) - r.qty, r.item.id);
  const tx = db.prepare(`INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,notes,conducted_by)
    VALUES (?,?,?,?,?,?,?)`).run(r.item.id, 'out', 'capitalize', r.qty, r.cost,
      'Moved to Fixed Assets #' + ids.join(', #'), conductedBy || 'System');
  db.prepare('UPDATE inventory_transactions SET fixed_asset_id=? WHERE id=?').run(ids[0] || null, tx.lastInsertRowid);
  return ids;
}
const capRowPreview = r => ({ id: r.item.id, item: r.item.name, units: r.qty, cost_each: r.cost,
  acquire_date: r.acq, life_months: r.life, life_source: r.life_source, salvage_value: r.salvage,
  asset_category: r.asset_category,
  monthly_depreciation: +(((r.cost - r.salvage) / r.life) * r.qty).toFixed(2),
  inventory_after: (r.item.quantity || 0) - r.qty });

/* ── Bulk Review & Capitalize ─────────────────────────────────────────────────
 * GET /capitalize/candidates — every capex item still holding stock, with its
 * category's default life/asset-category attached so the review screen arrives
 * mostly filled in. The operator reviews dates, ticks, and pushes once. */
router.get('/capitalize/candidates', (req, res) => {
  try {
    /* already_capitalized: assets previously created from this item (purchase-time or an
     * earlier capitalize). Capex purchases raise the stock count for physical custody AND
     * create the asset — so units can legitimately sit in inventory while already being on
     * the balance sheet. Re-capitalizing those would put them there twice; the review
     * screen must be able to warn. The trailing space in the LIKE stops #1 matching #12. */
    const rows = db.prepare(`
      SELECT i.id, i.name, i.quantity, i.unit, i.unit_cost, i.serial_no, i.location,
             ic.name AS category_name, ic.default_life_months, ic.default_asset_category,
             (SELECT COUNT(*) FROM fixed_assets fa
               WHERE fa.notes LIKE 'Capitalized from inventory item #' || i.id || ' %'
                 AND COALESCE(fa.status,'active') != 'disposed') AS already_capitalized
      FROM inventory i LEFT JOIN inventory_categories ic ON i.category_id=ic.id
      WHERE COALESCE(i.item_type,'stock')='capex' AND i.quantity>0
      ORDER BY i.name COLLATE NOCASE`).all();
    res.json(rows.map(r => ({ ...r,
      total_cost: +((r.quantity || 0) * (r.unit_cost || 0)).toFixed(2),
      blocked: !(r.unit_cost > 0) ? 'No unit cost — a zero-cost asset cannot depreciate' : null })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST /capitalize/bulk { items: [{id, acquire_date, quantity?, life_months?, salvage_value?, asset_category?}], dry_run? }
 * Validates EVERY row before writing anything, then writes in ONE transaction:
 * the whole reviewed batch lands in fixed_assets or none of it does. A batch that
 * half-posts would leave the stock count and the balance sheet disagreeing. */
router.post('/capitalize/bulk', (req, res) => {
  try {
    const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ error: 'items: [{id, acquire_date, quantity?, life_months?, salvage_value?}] required' });
    const rows = [], errors = [];
    for (const c of items) {
      const item = db.prepare('SELECT * FROM inventory WHERE id=?').get(c.id);
      if (!item) { errors.push({ id: c.id, error: 'Item not found' }); continue; }
      try { rows.push(prepCapitalizeRow(item, c)); }
      catch (e) { errors.push({ id: item.id, name: item.name, error: e.message, needs: e.needs }); }
    }
    if (errors.length) return res.status(400).json({ error: 'Nothing was capitalized — fix these first', errors });
    const preview = rows.map(capRowPreview);
    const totals = { items: rows.length, units: rows.reduce((a, r) => a + r.qty, 0),
      total_cost: +rows.reduce((a, r) => a + r.qty * r.cost, 0).toFixed(2),
      monthly_depreciation: +preview.reduce((a, p) => a + p.monthly_depreciation, 0).toFixed(2) };
    if (req.query.dry_run === '1' || req.body.dry_run) return res.json({ dry_run: true, rows: preview, totals });

    const allIds = [];
    db.transaction(() => {
      for (const r of rows) allIds.push(...writeCapitalizeRow(r, n(req.body.conducted_by), '(bulk review)'));
    })();
    res.json({ message: `Capitalized ${totals.units} unit(s) across ${totals.items} item(s)`,
      fixed_asset_ids: allIds, rows: preview, totals,
      note: 'Removed from inventory and recorded in Accounting → Fixed Assets. They depreciate monthly; nothing was expensed.' });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* ── Build Asset: many inventory parts → ONE fixed asset ──────────────────────
 * A vendo machine (or any assembled equipment) is built from parts: board, coin
 * slot, router, enclosure. The parts leave inventory and their SUMMED real cost
 * becomes a single fixed asset that depreciates — and is disposed of — as a unit.
 * The cost is computed from the items' unit costs, never typed by hand: a typo'd
 * total would depreciate wrongly forever.
 *
 * POST /build-asset { name, parts:[{item_id, quantity}], life_months, build_date?,
 *                     salvage_value?, asset_category?, vendo_machine_id?, notes?, dry_run? }
 * All-or-nothing: any short part refuses the whole build.
 */
try { db.prepare('ALTER TABLE vendo_machines ADD COLUMN fixed_asset_id INTEGER').run(); } catch (_) {}

/* ── Build templates (the BOM for a repeating build, e.g. "Standard Vendo") ────
 * A template stores item ids + quantities + life, NEVER costs: the unit cost is a
 * moving average that changes with every purchase, so each build prices its parts
 * at build time. GET resolves the live costs so the UI can show today's total. */
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS build_asset_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    asset_category TEXT,
    life_months INTEGER NOT NULL,
    salvage_value REAL DEFAULT 0,
    parts TEXT NOT NULL,              -- JSON [{item_id, quantity}]
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`).run();
} catch (_) {}

function _tplValidate(b) {
  const name = String((b || {}).name || '').trim();
  if (!name) { const e = new Error('Template name is required'); e.status = 400; throw e; }
  const life = parseInt(b.life_months, 10);
  if (!Number.isInteger(life) || life <= 0) { const e = new Error('life_months is required'); e.status = 400; throw e; }
  const salvage = (b.salvage_value != null && b.salvage_value !== '') ? +b.salvage_value : 0;
  if (!(salvage >= 0)) { const e = new Error('salvage_value must be >= 0'); e.status = 400; throw e; }
  const parts = Array.isArray(b.parts) ? b.parts : [];
  if (!parts.length) { const e = new Error('parts: [{item_id, quantity}] required'); e.status = 400; throw e; }
  const clean = [];
  for (const p of parts) {
    const item = db.prepare('SELECT id FROM inventory WHERE id=?').get(p.item_id);
    if (!item) { const e = new Error(`Part item #${p.item_id} not found`); e.status = 400; throw e; }
    const qty = +p.quantity;
    if (!(qty > 0)) { const e = new Error(`Part item #${p.item_id}: quantity must be positive`); e.status = 400; throw e; }
    clean.push({ item_id: item.id, quantity: qty });
  }
  return { name, life, salvage, parts: clean, asset_category: n(b.asset_category), notes: n(b.notes) };
}
// Templates with parts resolved against TODAY's items: name, live cost, stock,
// and whether the whole template is currently buildable.
router.get('/build-templates', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM build_asset_templates ORDER BY name COLLATE NOCASE').all();
    res.json(rows.map(t => {
      let parts = [];
      try { parts = JSON.parse(t.parts) || []; } catch (_) {}
      const resolved = parts.map(p => {
        const it = db.prepare('SELECT id, name, quantity, unit_cost FROM inventory WHERE id=?').get(p.item_id);
        return { item_id: p.item_id, quantity: p.quantity,
          item: it ? it.name : '(deleted item #' + p.item_id + ')',
          missing: !it, on_hand: it ? it.quantity : 0, unit_cost: it ? (it.unit_cost || 0) : 0,
          short: !it || (it.quantity || 0) < p.quantity,
          cost: it ? +(p.quantity * (it.unit_cost || 0)).toFixed(2) : 0 };
      });
      return { id: t.id, name: t.name, asset_category: t.asset_category, life_months: t.life_months,
        salvage_value: t.salvage_value || 0, notes: t.notes, parts: resolved,
        total_cost: +resolved.reduce((a, p) => a + p.cost, 0).toFixed(2),
        buildable: resolved.every(p => !p.short) };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/build-templates', (req, res) => {
  try {
    const t = _tplValidate(req.body);
    const clash = db.prepare('SELECT id FROM build_asset_templates WHERE name=? COLLATE NOCASE').get(t.name);
    if (clash) return res.status(409).json({ error: `A template named "${t.name}" already exists — pick another name or delete it first.` });
    const r = db.prepare(`INSERT INTO build_asset_templates (name, asset_category, life_months, salvage_value, parts, notes)
      VALUES (?,?,?,?,?,?)`).run(t.name, t.asset_category, t.life, t.salvage, JSON.stringify(t.parts), t.notes);
    res.json({ ok: true, id: r.lastInsertRowid });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.put('/build-templates/:id(\\d+)', (req, res) => {
  try {
    const cur = db.prepare('SELECT id FROM build_asset_templates WHERE id=?').get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Template not found' });
    const t = _tplValidate(req.body);
    db.prepare(`UPDATE build_asset_templates SET name=?, asset_category=?, life_months=?, salvage_value=?, parts=?, notes=? WHERE id=?`)
      .run(t.name, t.asset_category, t.life, t.salvage, JSON.stringify(t.parts), t.notes, req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.delete('/build-templates/:id(\\d+)', (req, res) => {
  try {
    db.prepare('DELETE FROM build_asset_templates WHERE id=?').run(req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/build-asset', (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Give the asset a name (e.g. "Vendo Machine — Crossing Site")' });
    const parts = Array.isArray(b.parts) ? b.parts : [];
    if (!parts.length) return res.status(400).json({ error: 'parts: [{item_id, quantity}] required — at least one part' });
    const life = parseInt(b.life_months, 10);
    if (!Number.isInteger(life) || life <= 0) return res.status(400).json({ error: 'life_months is required — the assembled asset must depreciate', needs: 'life_months' });
    const acq = String(b.build_date || localDate()).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(acq)) return res.status(400).json({ error: 'build_date must be YYYY-MM-DD' });

    const rows = [], errors = [];
    for (const p of parts) {
      const item = db.prepare('SELECT * FROM inventory WHERE id=?').get(p.item_id);
      if (!item) { errors.push({ item_id: p.item_id, error: 'Item not found' }); continue; }
      const qty = +p.quantity;
      if (!(qty > 0)) { errors.push({ item_id: item.id, name: item.name, error: 'quantity must be positive' }); continue; }
      if (qty > (item.quantity || 0)) { errors.push({ item_id: item.id, name: item.name, error: `only ${item.quantity} on hand` }); continue; }
      rows.push({ item, qty, cost: +(qty * (item.unit_cost || 0)).toFixed(2) });
    }
    if (errors.length) return res.status(400).json({ error: 'Nothing was built — fix these first', errors });
    const total = +rows.reduce((a, r) => a + r.cost, 0).toFixed(2);
    if (!(total > 0)) return res.status(400).json({ error: 'The selected parts have no cost — a zero-cost asset cannot depreciate. Fix the unit costs first.' });
    const salvage = (b.salvage_value != null && b.salvage_value !== '') ? +b.salvage_value : 0;
    if (!(salvage >= 0) || salvage >= total) return res.status(400).json({ error: 'salvage_value must be >= 0 and below the total build cost' });

    let machine = null;
    if (b.vendo_machine_id) {
      machine = db.prepare('SELECT id, name, fixed_asset_id FROM vendo_machines WHERE id=?').get(b.vendo_machine_id);
      if (!machine) return res.status(404).json({ error: 'Vendo machine not found' });
      if (machine.fixed_asset_id) return res.status(409).json({ error: `"${machine.name}" is already linked to Fixed Asset #${machine.fixed_asset_id} — one machine, one asset. Dispose the old asset first if it was rebuilt.` });
    }

    const preview = { name, build_date: acq, life_months: life, salvage_value: salvage, total_cost: total,
      monthly_depreciation: +(((total - salvage) / life)).toFixed(2),
      parts: rows.map(r => ({ item_id: r.item.id, item: r.item.name, quantity: r.qty, unit_cost: r.item.unit_cost || 0, cost: r.cost })),
      vendo_machine: machine ? machine.name : null };
    if (req.query.dry_run === '1' || b.dry_run) return res.json({ dry_run: true, ...preview });

    let assetId = null, buildJournalFailed = false;
    db.transaction(() => {
      assetId = db.prepare(`INSERT INTO fixed_assets (name, category, acquire_date, cost, salvage_value, life_months, method, notes)
        VALUES (?,?,?,?,?,?, 'straight', ?)`).run(
        name, n(b.asset_category) || 'Vendo Machine', acq, total, salvage, life,
        `Built from ${rows.length} inventory part(s): ` + rows.map(r => `${r.qty}× #${r.item.id} ${r.item.name}`).join(', ')
        + (machine ? ` · vendo machine #${machine.id} ${machine.name}` : '') + (b.notes ? ' · ' + String(b.notes).trim() : '')).lastInsertRowid;
      const tx = db.prepare(`INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,notes,conducted_by,fixed_asset_id)
        VALUES (?,?,?,?,?,?,?,?)`);
      for (const r of rows) {
        db.prepare('UPDATE inventory SET quantity=? WHERE id=?').run((r.item.quantity || 0) - r.qty, r.item.id);
        tx.run(r.item.id, 'out', 'build', r.qty, r.item.unit_cost || 0,
          `Built into Fixed Asset #${assetId} — ${name}`, n(b.conducted_by) || 'System', assetId);
      }
      if (machine) db.prepare('UPDATE vendo_machines SET fixed_asset_id=? WHERE id=?').run(assetId, machine.id);
      buildJournalFailed = postAssetsToLedger([assetId], 'build ' + name).length > 0;   // on the books
    })();
    res.json({ message: `Built "${name}" from ${rows.length} part(s) — ${peso(total)}`, fixed_asset_id: assetId, ...preview,
      journal_posted: !buildJournalFailed,
      note: 'Parts removed from inventory; the machine now depreciates as one asset in Accounting → Fixed Assets.'
        + (buildJournalFailed ? ' ⚠ The ledger entry FAILED to post — the asset is on the register but its cost is not in the books. Re-post it from Accounting → Fixed Assets.' : '') });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
function peso(n2) { return '₱' + (+n2 || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

router.post('/:id/capitalize', (req, res) => {
  try {
    const item = db.prepare('SELECT * FROM inventory WHERE id=?').get(req.params.id);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    const r = prepCapitalizeRow(item, req.body || {});
    const preview = capRowPreview(r);
    if (req.query.dry_run === '1' || req.body.dry_run) return res.json({ dry_run: true, ...preview });
    let ids = [];
    db.transaction(() => { ids = writeCapitalizeRow(r, n(req.body.conducted_by), '(was recorded as resale stock)'); })();
    // Per-unit monthly figure (the bulk preview totals the row) — the toast quotes it.
    res.json({ message: 'Capitalized', fixed_asset_ids: ids, ...preview,
      monthly_depreciation: +(((r.cost - r.salvage) / r.life)).toFixed(2),
      note: 'Removed from inventory and recorded in Accounting → Fixed Assets. It will depreciate monthly; it is not an expense.' });
  } catch (e) { res.status(e.status || 500).json({ error: e.message, needs: e.needs }); }
});

router.post('/:id/purchase', (req, res) => {
  try {
    const { quantity, unit_cost, supplier, po_number, serial_no, notes, conducted_by } = req.body;
    const item = db.prepare('SELECT * FROM inventory WHERE id=?').get(req.params.id);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    const qty = parseFloat(quantity);
    if (!(qty > 0)) return res.status(400).json({ error: 'Quantity must be positive' });
    const cost = (unit_cost != null && unit_cost !== '') ? parseFloat(unit_cost) : item.unit_cost;
    const oldQty = item.quantity || 0, oldCost = item.unit_cost || 0;
    const newQty = oldQty + qty;
    // Moving weighted-average cost so valuation reflects blended purchase prices.
    const avgCost = newQty > 0 ? +(((oldQty * oldCost) + (qty * cost)) / newQty).toFixed(4) : cost;
    let assetIds = [], journalId = null;
    db.transaction(() => {
      db.prepare('UPDATE inventory SET quantity=?,unit_cost=? WHERE id=?').run(newQty, avgCost, req.params.id);
      const tx = db.prepare('INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,supplier,po_number,serial_no,notes,conducted_by) VALUES (?,?,?,?,?,?,?,?,?,?)').run(req.params.id,'in','purchase',qty,cost,n(supplier),n(po_number),n(serial_no),n(notes),n(conducted_by));
      // Capital assets become fixed_assets rows here, inside the same transaction: a purchase
      // that cannot be capitalized must not leave the stock count raised.
      if ((item.item_type || 'stock') === 'capex') {
        assetIds = capitalizePurchase(item, qty, cost, req.body, 'inv-tx:' + tx.lastInsertRowid);
        db.prepare('UPDATE inventory_transactions SET fixed_asset_id=? WHERE id=?').run(assetIds[0] || null, tx.lastInsertRowid);
      } else {
        // Dr Inventory / Cr Cash. No-ops unless the ledger has been opened AND armed.
        journalId = acct().postInventoryPurchase({ tx_id: tx.lastInsertRowid, date: localDate(),
          item_name: item.name, amount: +(qty * cost).toFixed(2), paid_from_code: req.body.paid_from_code });
      }
    })();
    res.json({ message: 'Purchased', new_quantity: newQty, avg_cost: avgCost, journal_entry_id: journalId,
      capitalized: assetIds.length ? { fixed_asset_ids: assetIds, note: 'Recorded in Accounting → Fixed Assets. It will depreciate; it is not an expense.' } : undefined,
      accounting_pending: (!assetIds.length && !journalId) ? 'Stock raised. No journal entry: inventory posting is not enabled. GET /api/inventory/ledger' : undefined });
  } catch (e) { res.status(e.status || 500).json({ error: e.message, needs: e.needs }); }
});

// ISSUE
router.post('/:id/issue', (req, res) => {
  try {
    const { client_id, vendo_machine_id, technician_id, issued_to_type, issued_to_name,
            quantity, serial_no, notes, conducted_by } = req.body;
    const item = db.prepare('SELECT * FROM inventory WHERE id=?').get(req.params.id);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    const qty = parseFloat(quantity)||1;
    if (!(qty > 0)) return res.status(400).json({ error: 'Quantity must be positive' });
    if (item.quantity < qty) return res.status(400).json({ error: 'Insufficient stock (' + item.quantity + ' in warehouse)' });
    const newQty = item.quantity - qty;
    const itoType = issued_to_type || 'client';
    /* Who handed the stock out. Fall back to the signed-in user rather than trusting the client
     * to send it: conducted_by was NULL on every issue ever recorded, because nothing in the UI
     * populated it. The server already knows who is logged in, so the answer should never have
     * depended on the browser volunteering it. */
    const issuedBy = n(conducted_by) || (req.user && (req.user.username || req.user.name)) || null;

    /* A consumable SHOULD be expensed the moment it is issued: debit an expense account,
       credit Inventory. We do not post that entry, and we will not pretend to.
       There is no Inventory asset account in the chart of accounts, and no purchase has ever
       been journalized — the ~PHP 57k of stock on hand exists nowhere in the ledger. Crediting
       an account that was never debited would drive it negative and overstate expenses, while
       leaving the trial balance in balance and therefore looking correct.
       The prerequisite is an opening entry that puts existing stock on the balance sheet. That
       is an accounting decision (opening equity vs restating purchases) with tax consequences,
       and it belongs to the operator and their accountant, not to this code.
       Until then the issue is recorded in the stock ledger only, and we say so out loud. */
    // What SHOULD be posted, per type. Naming the missing entry is the point: a silent
    // omission is how the ledger drifted from reality in the first place. Once posting is
    // enabled this note must disappear, or it becomes its own lie.
    const WOULD_POST = {
      consumable:  'Dr Materials & Supplies Used (5510) / Cr Inventory (1200)',
      plant:       'Dr Fibre Plant (1600) / Cr Inventory (1200)',
      repair_part: 'Dr Vendo Repair Parts (5520) / Cr Inventory (1200)',
    };
    const itype = item.item_type || 'stock';
    const willPost = acct().inventoryLedgerEnabled() && !!WOULD_POST[itype];
    const ledgerNote = (WOULD_POST[itype] && !willPost)
      ? `Stock reduced. NOT posted: "${WOULD_POST[itype]}" requires the inventory ledger to be opened and enabled. GET /api/inventory/ledger`
      : undefined;

    const dep = db.transaction(() => {
    db.prepare('UPDATE inventory SET quantity=? WHERE id=?').run(newQty, req.params.id);
    /* conducted_by is stored on the DEPLOYMENT as well as the transaction. The two rows are
     * written side by side with no key between them, so "who handed this out" could only be
     * recovered by matching on item+date+quantity — which is ambiguous the moment the same part
     * is issued twice in a day, exactly what happens with ESP8266 boards. */
    const d = db.prepare(`INSERT INTO inventory_deployments
      (item_id,client_id,vendo_machine_id,technician_id,issued_to_type,issued_to_name,serial_no,quantity,issued_date,status,notes,conducted_by)
      VALUES (?,?,?,?,?,?,?,?,date('now','localtime'),'issued',?,?)`)
      .run(req.params.id, n(client_id), n(vendo_machine_id), n(technician_id),
           itoType, n(issued_to_name), n(serial_no), qty, n(notes), issuedBy);
    const tx = db.prepare('INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,client_id,serial_no,notes,conducted_by) VALUES (?,?,?,?,?,?,?,?,?)').run(req.params.id,'out','issue',qty,item.unit_cost,n(client_id),n(serial_no),n(notes),issuedBy);
      // Expense it, or capitalize it into the plant. Inside the transaction: stock must not
      // fall without the matching entry, nor the entry post without the stock falling.
      d.journal_entry_id = acct().postInventoryIssue({ tx_id: tx.lastInsertRowid, date: localDate(),
        item_name: item.name, item_type: itype, amount: +(qty * (item.unit_cost || 0)).toFixed(2) });
      return d;
    })();
    res.json({ message: 'Issued', deployment_id: dep.lastInsertRowid, new_quantity: newQty,
      item_type: itype, journal_entry_id: dep.journal_entry_id || null,
      posted: willPost ? WOULD_POST[itype] : undefined,
      accounting_pending: ledgerNote });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// RETURN
router.post('/deployments/:depId/return', (req, res) => {
  try {
    const { notes, conducted_by, restock } = req.body;
    const dep = db.prepare('SELECT * FROM inventory_deployments WHERE id=?').get(req.params.depId);
    if (!dep) return res.status(404).json({ error: 'Deployment not found' });
    if (dep.status !== 'issued') return res.status(400).json({ error: 'Item is not currently issued' });
    db.prepare("UPDATE inventory_deployments SET status='returned',returned_date=date('now','localtime') WHERE id=?").run(dep.id);
    const unitCost = db.prepare('SELECT unit_cost FROM inventory WHERE id=?').get(dep.item_id)?.unit_cost||0;
    db.prepare('INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,client_id,notes,conducted_by) VALUES (?,?,?,?,?,?,?,?)').run(dep.item_id,'in','return',dep.quantity,unitCost,dep.client_id,n(notes),n(conducted_by));
    if (restock !== false) db.prepare('UPDATE inventory SET quantity=quantity+? WHERE id=?').run(dep.quantity, dep.item_id);
    res.json({ message: 'Returned' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DISPOSE
router.post('/:id/dispose', (req, res) => {
  try {
    const { quantity, serial_no, notes, conducted_by, deployment_id } = req.body;
    const item = db.prepare('SELECT * FROM inventory WHERE id=?').get(req.params.id);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    const qty = parseFloat(quantity)||1;
    if (!(qty > 0)) return res.status(400).json({ error: 'Quantity must be positive' });
    if (deployment_id) {
      db.prepare("UPDATE inventory_deployments SET status='disposed',disposed_date=date('now','localtime') WHERE id=?").run(deployment_id);
    } else {
      if (item.quantity < qty) return res.status(400).json({ error: 'Insufficient warehouse stock' });
      db.prepare('UPDATE inventory SET quantity=quantity-? WHERE id=?').run(qty, req.params.id);
    }
    db.prepare('INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,serial_no,notes,conducted_by) VALUES (?,?,?,?,?,?,?,?)').run(req.params.id,'out','dispose',qty,item.unit_cost,n(serial_no),n(notes),n(conducted_by));
    res.json({ message: 'Disposed' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ADJUSTMENT (legacy)
router.post('/:id/transaction', (req, res) => {
  try {
    const { type, quantity, unit_cost, reference, notes } = req.body;
    const item = db.prepare('SELECT * FROM inventory WHERE id=?').get(req.params.id);
    if (!item) return res.status(404).json({ error: 'Not found' });
    const qty = parseFloat(quantity)||1;
    if (!(qty > 0)) return res.status(400).json({ error: 'Quantity must be positive' });
    const newType = type==='in'?'in':'out';
    // An 'out' adjustment used to subtract unconditionally — you could take 50 units out of a
    // bin holding 3 and end with -47. Every other path checks stock; this one didn't.
    if (newType === 'out' && (item.quantity || 0) < qty) {
      return res.status(400).json({ error: `Insufficient stock: ${item.quantity} on hand, tried to remove ${qty}` });
    }
    if (newType==='in') db.prepare('UPDATE inventory SET quantity=quantity+? WHERE id=?').run(qty,req.params.id);
    else db.prepare('UPDATE inventory SET quantity=quantity-? WHERE id=?').run(qty,req.params.id);
    db.prepare('INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,reference,notes) VALUES (?,?,?,?,?,?,?)').run(req.params.id,newType,'adjustment',qty,parseFloat(unit_cost)||item.unit_cost,n(reference),n(notes));
    res.json({ message: 'Transaction recorded' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST /api/inventory/reprice { basis: 'last' | 'average', item_ids?: [], dry_run? }
 *
 * An item's `unit_cost` is only maintained by the moving average in /purchase. Items created
 * by a historical import took the cost of their FIRST back-filled purchase and never moved:
 * DELL SFP sits at PHP 1,657 (May 2025) though the last one cost PHP 1,800. Stock-take
 * variance is valued at unit_cost, so a stale cost quietly misprices the count.
 *
 *   basis 'last'    — the unit cost of the most recent purchase. What it costs to replace.
 *   basis 'average' — total spend / total units purchased. What the shelf actually cost.
 *
 * Neither is "correct" in general; they answer different questions. So the caller must choose,
 * and we never reprice silently.
 */
router.post('/reprice', (req, res) => {
  try {
    const basis = String(req.body.basis || '');
    if (!['last', 'average'].includes(basis)) return res.status(400).json({ error: "basis must be 'last' or 'average'", needs: 'basis' });
    const ids = Array.isArray(req.body.item_ids) ? req.body.item_ids.map(Number).filter(Boolean) : null;

    const where = ids && ids.length ? `AND i.id IN (${ids.map(() => '?').join(',')})` : '';
    const args = ids && ids.length ? ids : [];
    const rows = db.prepare(`SELECT i.id, i.name, i.unit_cost AS current_cost,
        (SELECT t.unit_cost FROM inventory_transactions t WHERE t.item_id=i.id AND t.movement_type='purchase' AND t.unit_cost > 0
           ORDER BY t.date DESC, t.id DESC LIMIT 1) AS last_cost,
        (SELECT CASE WHEN COALESCE(SUM(t.quantity),0) > 0
                     THEN ROUND(SUM(t.quantity * t.unit_cost) / SUM(t.quantity), 4) END
           FROM inventory_transactions t WHERE t.item_id=i.id AND t.movement_type='purchase' AND t.unit_cost > 0) AS avg_cost
      FROM inventory i WHERE 1=1 ${where}`).all(...args);

    const changes = rows.map(r => ({ id: r.id, name: r.name, from: r.current_cost,
        to: basis === 'last' ? r.last_cost : r.avg_cost }))
      .filter(c => c.to != null && Math.abs((c.to || 0) - (c.from || 0)) > 0.0001);
    const noHistory = rows.filter(r => (basis === 'last' ? r.last_cost : r.avg_cost) == null).length;

    if (req.query.dry_run === '1' || req.body.dry_run) {
      return res.json({ dry_run: true, basis, examined: rows.length, would_change: changes.length,
        no_purchase_history: noHistory, changes: changes.slice(0, 50) });
    }
    const upd = db.prepare('UPDATE inventory SET unit_cost=? WHERE id=?');
    db.transaction(() => { for (const c of changes) upd.run(c.to, c.id); })();
    res.json({ basis, examined: rows.length, repriced: changes.length, no_purchase_history: noHistory, changes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── Stock takes ───────────────────────────────────────────────────────────────
 * Reconcile the shelf against the system. The rules that make it mean something:
 *
 *   1. `system_qty` is snapshotted when the count OPENS. Comparing a Monday count against
 *      Wednesday's quantity would fold Tuesday's issues into the variance and call a real
 *      movement a counting error.
 *   2. Posting writes dated `count` movements referenced to the take. Never a silent UPDATE:
 *      the movement log must explain every number it shows.
 *   3. A posted take cannot be posted again. A double-posted count doubles the correction.
 *   4. Uncounted lines are LEFT ALONE. A blank is "nobody looked", not "zero on the shelf".
 */
const TAKE_REF = id => 'stock-take:' + id;

router.get('/stock-takes', (req, res) => {
  try {
    res.json(db.prepare(`SELECT t.*,
        (SELECT COUNT(*) FROM stock_take_lines l WHERE l.take_id=t.id) AS lines,
        (SELECT COUNT(*) FROM stock_take_lines l WHERE l.take_id=t.id AND l.counted_qty IS NOT NULL) AS counted,
        (SELECT COUNT(*) FROM stock_take_lines l WHERE l.take_id=t.id AND l.counted_qty IS NOT NULL AND l.counted_qty != l.system_qty) AS variances
      FROM stock_takes t ORDER BY t.id DESC`).all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST /stock-takes { name, scope: 'on_hand'|'all'|'category:<id>', started_by } */
router.post('/stock-takes', (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name is required' });
    const scope = String(req.body.scope || 'on_hand');
    let where = 'quantity > 0';
    if (scope === 'all') where = '1=1';
    else if (/^category:\d+$/.test(scope)) where = 'category_id = ' + Number(scope.split(':')[1]);
    else if (scope !== 'on_hand') return res.status(400).json({ error: "scope must be 'on_hand', 'all' or 'category:<id>'" });

    const open = db.prepare("SELECT id, name FROM stock_takes WHERE status='open'").get();
    if (open) return res.status(409).json({ error: `Stock take #${open.id} "${open.name}" is still open. Post or cancel it first — two open counts would fight over the same shelf.` });

    const items = db.prepare(`SELECT id, quantity, unit_cost FROM inventory WHERE ${where} ORDER BY name`).all();
    if (!items.length) return res.status(400).json({ error: 'No items match that scope' });

    let takeId;
    db.transaction(() => {
      takeId = db.prepare('INSERT INTO stock_takes (name,scope,started_by,notes) VALUES (?,?,?,?)')
        .run(name, scope, n(req.body.started_by) || ((req.user && req.user.username) || 'Staff'), n(req.body.notes)).lastInsertRowid;
      const ins = db.prepare('INSERT INTO stock_take_lines (take_id,item_id,system_qty,unit_cost) VALUES (?,?,?,?)');
      for (const i of items) ins.run(takeId, i.id, i.quantity || 0, i.unit_cost || 0);
    })();
    res.json({ id: takeId, lines: items.length, scope,
      note: 'System quantities are snapshotted. Movements after this moment will NOT be counted as variance.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST /stock-takes/:id/add-items { item_ids: [] }
 *
 * `scope: on_hand` only snapshots items with stock. But an item the system believes is at
 * zero is exactly the one you most need to walk to — that is how you discover stock the
 * system lost. The historical import left 17 items at zero that the owner believes are on
 * the shelf; none of them would appear in an on-hand count.
 *
 * Snapshots each added item at its CURRENT quantity, same as opening the take did.
 */
router.post('/stock-takes/:id/add-items', (req, res) => {
  try {
    const t = db.prepare('SELECT status FROM stock_takes WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Stock take not found' });
    if (t.status !== 'open') return res.status(409).json({ error: `Stock take is ${t.status}; items can only be added while it is open` });
    const ids = Array.isArray(req.body.item_ids) ? req.body.item_ids.map(Number).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ error: 'item_ids: [] required' });

    const ins = db.prepare('INSERT OR IGNORE INTO stock_take_lines (take_id,item_id,system_qty,unit_cost) VALUES (?,?,?,?)');
    const get = db.prepare('SELECT id, quantity, unit_cost FROM inventory WHERE id=?');
    let added = 0; const missing = [], already = [];
    db.transaction(() => {
      for (const id of ids) {
        const it = get.get(id);
        if (!it) { missing.push(id); continue; }
        const r = ins.run(req.params.id, it.id, it.quantity || 0, it.unit_cost || 0);
        if (r.changes) added++; else already.push(id);
      }
    })();
    const total = db.prepare('SELECT COUNT(*) c FROM stock_take_lines WHERE take_id=?').get(req.params.id).c;
    res.json({ added, already_in_take: already.length, not_found: missing, lines_now: total });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET one take with its lines and computed variance.
router.get('/stock-takes/:id(\\d+)', (req, res) => {
  try {
    const t = db.prepare('SELECT * FROM stock_takes WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Stock take not found' });
    const lines = db.prepare(`SELECT l.*, i.name, i.unit, i.quantity AS quantity_now, ic.name AS category
      FROM stock_take_lines l JOIN inventory i ON i.id=l.item_id
      LEFT JOIN inventory_categories ic ON ic.id=i.category_id
      WHERE l.take_id=? ORDER BY i.name`).all(req.params.id)
      .map(l => {
        const variance = l.counted_qty == null ? null : +(l.counted_qty - l.system_qty).toFixed(4);
        return { ...l, variance, variance_value: variance == null ? null : +(variance * (l.unit_cost || 0)).toFixed(2),
          // Stock moved between the snapshot and now. It is NOT variance, and must not be silently absorbed.
          moved_since_snapshot: +( (l.quantity_now || 0) - l.system_qty ).toFixed(4) };
      });
    const counted = lines.filter(l => l.counted_qty != null);
    const varLines = counted.filter(l => l.variance !== 0);
    res.json({ ...t, lines,
      summary: {
        total: lines.length, counted: counted.length, uncounted: lines.length - counted.length,
        variances: varLines.length,
        variance_units: +varLines.reduce((s, l) => s + l.variance, 0).toFixed(4),
        variance_value: +varLines.reduce((s, l) => s + l.variance_value, 0).toFixed(2),
        moved_since_snapshot: lines.filter(l => l.moved_since_snapshot !== 0).length,
      } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* PUT /stock-takes/:id/count { items: [{item_id, counted_qty, notes}] } */
router.put('/stock-takes/:id/count', (req, res) => {
  try {
    const t = db.prepare('SELECT * FROM stock_takes WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Stock take not found' });
    if (t.status !== 'open') return res.status(409).json({ error: `Stock take is ${t.status}; counts can only be entered while it is open` });
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ error: 'items: [{item_id, counted_qty}] required' });

    const who = n(req.body.counted_by) || ((req.user && req.user.username) || 'Staff');
    const upd = db.prepare(`UPDATE stock_take_lines SET counted_qty=?, counted_by=?, counted_at=datetime('now','localtime'), notes=COALESCE(?,notes)
                            WHERE take_id=? AND item_id=?`);
    const errors = [];
    let n_ok = 0;
    db.transaction(() => {
      for (const it of items) {
        const q = it.counted_qty === null || it.counted_qty === '' ? null : Number(it.counted_qty);
        if (q !== null && (!isFinite(q) || q < 0)) { errors.push({ item_id: it.item_id, error: 'counted_qty must be 0 or more' }); continue; }
        const r = upd.run(q, who, n(it.notes), req.params.id, it.item_id);
        if (r.changes) n_ok++; else errors.push({ item_id: it.item_id, error: 'not part of this stock take' });
      }
    })();
    res.json({ updated: n_ok, errors });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST /stock-takes/:id/post?confirm=1 — write the adjustments. */
router.post('/stock-takes/:id/post', (req, res) => {
  try {
    const t = db.prepare('SELECT * FROM stock_takes WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Stock take not found' });
    if (t.status === 'posted') return res.status(409).json({ error: 'Already posted on ' + t.posted_at + '. Posting twice would double every correction.' });
    if (t.status !== 'open') return res.status(409).json({ error: 'Stock take is ' + t.status });

    const lines = db.prepare(`SELECT l.*, i.name, i.quantity AS quantity_now FROM stock_take_lines l
      JOIN inventory i ON i.id=l.item_id WHERE l.take_id=? AND l.counted_qty IS NOT NULL`).all(req.params.id);
    const adjust = lines.map(l => ({ ...l, variance: +(l.counted_qty - l.system_qty).toFixed(4) })).filter(l => l.variance !== 0);
    const uncounted = db.prepare('SELECT COUNT(*) c FROM stock_take_lines WHERE take_id=? AND counted_qty IS NULL').get(req.params.id).c;

    // Stock that moved after the snapshot: applying the variance blindly would erase it.
    const drifted = adjust.filter(l => (l.quantity_now || 0) !== l.system_qty);

    const preview = {
      take: t.name, lines_counted: lines.length, uncounted,
      adjustments: adjust.length,
      variance_units: +adjust.reduce((s, l) => s + l.variance, 0).toFixed(4),
      variance_value: +adjust.reduce((s, l) => s + l.variance * (l.unit_cost || 0), 0).toFixed(2),
      moved_since_snapshot: drifted.map(l => ({ item: l.name, snapshot: l.system_qty, now: l.quantity_now, counted: l.counted_qty })),
      detail: adjust.map(l => ({ item: l.name, system: l.system_qty, counted: l.counted_qty, variance: l.variance,
        value: +(l.variance * (l.unit_cost || 0)).toFixed(2) })),
      note: uncounted ? `${uncounted} item(s) were never counted and will be left untouched — a blank is "nobody looked", not "zero on the shelf".` : undefined,
    };
    if (req.query.confirm !== '1' && !(req.body && req.body.confirm)) return res.json({ dry_run: true, ...preview });

    if (drifted.length && !(req.query.force === '1' || (req.body && req.body.force))) {
      return res.status(409).json({
        error: `${drifted.length} item(s) moved after the count was opened. Posting now would overwrite those movements with the counted figure. Re-count them, or resend with force=1 if the count is the truth.`,
        moved_since_snapshot: preview.moved_since_snapshot,
      });
    }

    const who = n(req.body && req.body.posted_by) || ((req.user && req.user.username) || 'Staff');
    const today = localDate();
    let written = 0;
    db.transaction(() => {
      const ins = db.prepare(`INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,reference,notes,conducted_by,date)
                              VALUES (?,?,?,?,?,?,?,?,?)`);
      for (const l of adjust) {
        const dir = l.variance > 0 ? 'in' : 'out';
        ins.run(l.item_id, dir, 'count', Math.abs(l.variance), l.unit_cost || 0, TAKE_REF(t.id),
          `Stock take "${t.name}": system ${l.system_qty}, counted ${l.counted_qty}`, who, today);
        db.prepare('UPDATE inventory SET quantity=? WHERE id=?').run(l.counted_qty, l.item_id);
        written++;
      }
      db.prepare("UPDATE stock_takes SET status='posted', posted_at=datetime('now','localtime'), posted_by=? WHERE id=?").run(who, t.id);
    })();
    res.json({ message: 'Posted', adjustments_written: written, ...preview });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* DELETE /stock-takes/:id — only a cancelled count, and only if nothing was counted.
 * A posted take is the audit trail for real adjustments and must survive. A cancelled take
 * that recorded counts is still evidence somebody walked the shelf; deleting it would erase
 * that. Only an empty, abandoned count may be removed. */
router.delete('/stock-takes/:id(\\d+)', (req, res) => {
  try {
    const t = db.prepare('SELECT * FROM stock_takes WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Stock take not found' });
    if (t.status === 'posted') return res.status(409).json({ error: 'A posted stock take is the audit trail for its adjustments and cannot be deleted.' });
    if (t.status === 'open') return res.status(409).json({ error: 'Cancel it first.' });
    const counted = db.prepare('SELECT COUNT(*) c FROM stock_take_lines WHERE take_id=? AND counted_qty IS NOT NULL').get(t.id).c;
    if (counted) return res.status(409).json({ error: `${counted} line(s) were counted. That is a record of someone walking the shelf — it stays.` });
    db.transaction(() => {
      db.prepare('DELETE FROM stock_take_lines WHERE take_id=?').run(t.id);
      db.prepare('DELETE FROM stock_takes WHERE id=?').run(t.id);
    })();
    res.json({ message: 'Deleted', id: +req.params.id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/stock-takes/:id/cancel', (req, res) => {
  try {
    const t = db.prepare('SELECT status FROM stock_takes WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Stock take not found' });
    if (t.status === 'posted') return res.status(409).json({ error: 'A posted stock take cannot be cancelled — reverse it with adjustments instead.' });
    db.prepare("UPDATE stock_takes SET status='cancelled' WHERE id=?").run(req.params.id);
    res.json({ message: 'Cancelled' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST /api/inventory/:id/backfill — record a HISTORICAL purchase and its consumption.
 *   { purchase_date, quantity, unit_cost, consumed_date?, consumed_quantity?,
 *     supplier?, reference?, notes?, conducted_by?, dry_run? }
 *
 * For materials bought and used before this system existed. Both movements carry their REAL
 * dates. Nothing else in this module accepts a date — purchase and issue both stamp today —
 * so recording history through them would write a movement log that lies about when things
 * happened. For a record-keeping exercise that is the one thing that must not happen.
 *
 * Why not reuse /issue: an issue creates a deployment that stays "issued" forever, implying
 * the material is still out on loan and could be returned. Consumed material cannot come back.
 * Why not /dispose: disposal means scrapped, not used productively. Hence 'consume'.
 *
 * unit_cost is NOT written back to the item. A purchase from March must not silently reprice
 * stock you hold today; the moving-average in /purchase is for current buys.
 */
router.post('/:id/backfill', (req, res) => {
  try {
    const item = db.prepare('SELECT * FROM inventory WHERE id=?').get(req.params.id);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    const today = localDate();
    const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
    const pDate = String(req.body.purchase_date || '');
    if (!isDate(pDate)) return res.status(400).json({ error: 'purchase_date (YYYY-MM-DD) is required', needs: 'purchase_date' });
    if (pDate > today) return res.status(400).json({ error: 'purchase_date is in the future' });

    const qty = parseFloat(req.body.quantity);
    if (!(qty > 0)) return res.status(400).json({ error: 'quantity must be positive' });
    const cost = req.body.unit_cost != null && req.body.unit_cost !== '' ? parseFloat(req.body.unit_cost) : NaN;
    if (!(cost >= 0)) return res.status(400).json({ error: 'unit_cost is required — the point of the record is what it cost', needs: 'unit_cost' });

    // Consumption is optional: some of an old purchase may still be on the shelf.
    const usedQty = req.body.consumed_quantity != null && req.body.consumed_quantity !== '' ? parseFloat(req.body.consumed_quantity) : qty;
    if (!(usedQty >= 0) || usedQty > qty) return res.status(400).json({ error: `consumed_quantity must be between 0 and ${qty}` });
    let cDate = null;
    if (usedQty > 0) {
      cDate = String(req.body.consumed_date || pDate);
      if (!isDate(cDate)) return res.status(400).json({ error: 'consumed_date (YYYY-MM-DD) is invalid' });
      if (cDate > today) return res.status(400).json({ error: 'consumed_date is in the future' });
      if (cDate < pDate) return res.status(400).json({ error: 'consumed_date cannot precede purchase_date — it cannot be used before it was bought' });
    }

    /* If the books have been opened, stock on hand at that date is already on the balance
       sheet as one lump. Posting a back-dated purchase from before it would count the same
       pesos twice. Record the movement, never the journal entry. */
    const A = acct();
    const openedAt = (() => { try { return (db.prepare('SELECT date FROM journal_entries WHERE reference=?').get(A.OPENING_REF) || {}).date || null; } catch (_) { return null; } })();
    const wouldDoubleCount = !!openedAt && pDate <= openedAt;

    const remaining = qty - usedQty;
    const preview = {
      item: item.name, purchase_date: pDate, quantity: qty, unit_cost: cost, total_cost: +(qty * cost).toFixed(2),
      consumed_date: cDate, consumed_quantity: usedQty, adds_to_stock: remaining,
      stock_after: (item.quantity || 0) + remaining,
      journal: !A.inventoryLedgerEnabled() ? 'none — inventory posting is off'
             : wouldDoubleCount ? `none — dated on or before the opening entry (${openedAt}); those pesos are already on the balance sheet`
             : 'Dr Inventory / Cr Cash, then the consumption entry for this item type',
    };
    if (req.query.dry_run === '1' || req.body.dry_run) return res.json({ dry_run: true, ...preview });

    const note = (s) => [n(req.body.notes), s].filter(Boolean).join(' · ');
    let txIn = null, txOut = null;
    db.transaction(() => {
      txIn = db.prepare(`INSERT INTO inventory_transactions
        (item_id,type,movement_type,quantity,unit_cost,supplier,reference,notes,conducted_by,date)
        VALUES (?,'in','purchase',?,?,?,?,?,?,?)`)
        .run(item.id, qty, cost, n(req.body.supplier), n(req.body.reference), note('historical purchase, back-filled'), n(req.body.conducted_by) || 'System', pDate);
      if (usedQty > 0) {
        txOut = db.prepare(`INSERT INTO inventory_transactions
          (item_id,type,movement_type,quantity,unit_cost,reference,notes,conducted_by,date)
          VALUES (?,'out','consume',?,?,?,?,?,?)`)
          .run(item.id, usedQty, cost, n(req.body.reference), note('consumed, back-filled'), n(req.body.conducted_by) || 'System', cDate);
      }
      if (remaining !== 0) db.prepare('UPDATE inventory SET quantity=quantity+? WHERE id=?').run(remaining, item.id);
      // Only price an item that has never been priced. Never reprice live stock from history.
      if (!(item.unit_cost > 0) && cost > 0) db.prepare('UPDATE inventory SET unit_cost=? WHERE id=?').run(cost, item.id);

      if (A.inventoryLedgerEnabled() && !wouldDoubleCount) {
        A.postInventoryPurchase({ tx_id: txIn.lastInsertRowid, date: pDate, item_name: item.name, amount: +(qty * cost).toFixed(2) });
        if (txOut) A.postInventoryIssue({ tx_id: txOut.lastInsertRowid, date: cDate, item_name: item.name,
          item_type: item.item_type || 'stock', amount: +(usedQty * cost).toFixed(2) });
      }
    })();
    res.json({ message: 'Backfilled', purchase_tx: txIn.lastInsertRowid, consume_tx: txOut ? txOut.lastInsertRowid : null, ...preview });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});




// ─── Inventory Activity Reports ───────────────────────────────────────────────

// Summary counts by movement type and period (daily/monthly/yearly)
router.get('/report/activity', (req, res) => {
  try {
    const { period = 'monthly', from, to, type } = req.query;
    let dateFmt;
    if (period === 'daily')   dateFmt = "%Y-%m-%d";
    else if (period === 'yearly') dateFmt = "%Y";
    else                          dateFmt = "%Y-%m";

    const p = [];
    let where = "WHERE t.movement_type IN ('issue','return','dispose','deploy')";
    if (type)  { where += " AND t.movement_type=?"; p.push(type); }
    if (from)  { where += " AND date(t.created_at)>=?"; p.push(from); }
    if (to)    { where += " AND date(t.created_at)<=?"; p.push(to); }

    const rows = db.prepare(`
      SELECT
        strftime('${dateFmt}', t.created_at) as period,
        t.movement_type,
        COUNT(*) as transactions,
        SUM(t.quantity) as total_qty,
        SUM(t.quantity * t.unit_cost) as total_value
      FROM inventory_transactions t
      ${where}
      GROUP BY period, t.movement_type
      ORDER BY period DESC, t.movement_type
    `).all(...p);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Detailed lines for a specific movement type and period
router.get('/report/activity/detail', (req, res) => {
  try {
    const { period = 'monthly', period_value, type, from, to } = req.query;
    let dateFmt;
    if (period === 'daily')   dateFmt = "%Y-%m-%d";
    else if (period === 'yearly') dateFmt = "%Y";
    else                          dateFmt = "%Y-%m";

    const p = [];
    let where = "WHERE 1=1";
    if (type)         { where += " AND t.movement_type=?"; p.push(type); }
    if (period_value) { where += ` AND strftime('${dateFmt}', t.created_at)=?`; p.push(period_value); }
    if (from)         { where += " AND date(t.created_at)>=?"; p.push(from); }
    if (to)           { where += " AND date(t.created_at)<=?"; p.push(to); }

    const rows = db.prepare(`
      SELECT t.*, i.name as item_name, i.unit, i.barcode, i.sku,
             ic.name as category_name, c.name as client_name
      FROM inventory_transactions t
      JOIN inventory i ON t.item_id=i.id
      LEFT JOIN inventory_categories ic ON i.category_id=ic.id
      LEFT JOIN clients c ON t.client_id=c.id
      ${where}
      ORDER BY t.created_at DESC
      LIMIT 1000
    `).all(...p);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Deployed items currently out (from inventory_deployments)
router.get('/report/deployed', (req, res) => {
  try {
    const { from, to, status } = req.query;
    const p = [];
    let where = "WHERE 1=1";
    if (status) { where += " AND d.status=?"; p.push(status); }
    if (from)   { where += " AND date(d.issued_date)>=?"; p.push(from); }
    if (to)     { where += " AND date(d.issued_date)<=?"; p.push(to); }

    const rows = db.prepare(`
      SELECT d.*, i.name as item_name, i.barcode, i.sku, i.unit, i.unit_cost,
             ic.name as category_name, c.name as client_name
      FROM inventory_deployments d
      JOIN inventory i ON d.item_id=i.id
      LEFT JOIN inventory_categories ic ON i.category_id=ic.id
      LEFT JOIN clients c ON d.client_id=c.id
      ${where}
      ORDER BY d.issued_date DESC
    `).all(...p);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Items at or below their reorder level — for the reorder dashboard + the daily alert job.
function lowStockItems() {
  return db.prepare(`SELECT id, name, sku, unit, quantity, reorder_level, unit_cost, supplier, location
    FROM inventory
    WHERE COALESCE(reorder_level,0) > 0 AND COALESCE(quantity,0) <= reorder_level
    ORDER BY (CAST(quantity AS REAL) / NULLIF(reorder_level,0)) ASC, name`).all();
}
router.get('/low-stock', (req, res) => {
  try { const rows = lowStockItems(); res.json({ rows, count: rows.length }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// Daily reorder alert → team chat (+ owner SMS). Registered as a scheduler job in server.js.
function jobLowStockAlert() {
  const items = lowStockItems();
  if (!items.length) return 'no low-stock items';
  const top = items.slice(0, 10).map(i => `${i.name} (${i.quantity}/${i.reorder_level} ${i.unit || 'pcs'})`).join(', ');
  const msg = `📦 Low stock: ${items.length} item(s) at/below reorder level — ${top}${items.length > 10 ? ' +more' : ''}. Reorder soon so techs don't run out.`;
  try { require('../lib/chat').addMessage({ sender_type: 'system', sender_id: 0, sender_name: 'Inventory', message: msg }); } catch (_) {}
  try {
    const S = require('../lib/settings'); const to = S.get('owner_alert_phone');
    if (to) require('../lib/sms').sendSMS({ number: to, type: 'inventory_alert', message: msg.replace(/^📦 /, '') });
  } catch (_) {}
  return `${items.length} low-stock item(s) alerted`;
}
router.lowStockItems = lowStockItems;
router.jobLowStockAlert = jobLowStockAlert;

module.exports = router;
