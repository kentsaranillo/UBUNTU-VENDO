'use strict';
/* ───────────────────────────────────────────────────────────────────────────────
 * Inventory detail & insight reports (rebuild). ONE canonical material-movement
 * dataset (materialLines) feeds every report, so the numbers reconcile across views.
 *
 * Every endpoint returns a SELF-DESCRIBING report:
 *   { report, title, from, to, cards:[{label,value,fmt}], note,
 *     tables:[ { id, title, columns:[{key,label,align,fmt}], rows:[…], footer:{…} } ] }
 * The frontend renders / prints / exports it generically — no per-report UI code.
 *
 * Material attribution (mirrors /api/inventory/reports/material-usage so totals agree):
 *   used     ← ticket_materials (field use)  +  inventory_transactions(movement_type='repair', reference='FIELD-USE')
 *   deployed ← inventory_deployments
 *   WHERE    = vendo (vendo_machine_id) ▸ subscriber (client_id) ▸ else technician custody
 *   WHO      = technician_id (orthogonal)
 * The TK#… transaction twin of a ticket_materials row is excluded to avoid double counting.
 *
 * Repair reports use the RMA `repairs` table: material there is a scalar repair_cost
 * (+ free-text parts_used), not per-part inventory lines — reported honestly as such.
 * ─────────────────────────────────────────────────────────────────────────────── */
const express = require('express');
const router = express.Router();
const db = require('../db/database');

(function migrate() {
  // Persistent per-series document counter (reusable), + a Delivery Receipt issuance log so
  // every allocated DR number is traceable to what it covered.
  try { db.exec('CREATE TABLE IF NOT EXISTS document_counters (key TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0)'); } catch (_) {}
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS dr_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, dr_no TEXT, direction TEXT, technician TEXT,
      item_count INTEGER, total_value REAL, created_by TEXT, created_at TEXT DEFAULT (datetime('now','localtime')))`);
  } catch (_) {}
})();

const r2 = v => Math.round((+v || 0) * 100) / 100;
function range(q) {
  let from = (q.from || '').slice(0, 10), to = (q.to || '').slice(0, 10);
  if (from && to && from > to) { const t = from; from = to; to = t; }
  return { from: from || '1970-01-01', to: to || '2999-12-31' };
}
const monthOf = d => (d || '').slice(0, 7);

/* ── Canonical unified material lines within [from,to] ─────────────────────────── */
function mk(r, kind, ref, by, status) {
  const qty = +r.qty || 0, uc = +r.unit_cost || 0;
  const dest_kind = r.vendo_machine_id ? 'vendo' : (r.client_id ? 'subscriber' : 'technician');
  const dest_name = dest_kind === 'vendo' ? (r.vendo_name || ('Vendo #' + r.vendo_machine_id))
    : dest_kind === 'subscriber' ? (r.client_name || r.issued_to_name || ('Client #' + r.client_id))
      : (r.technician || r.issued_to_name || 'Field / custody');
  return {
    kind, date: (r.date || '').slice(0, 10), item_id: r.item_id, item: r.item || '(item)', unit: r.unit || '',
    qty, unit_cost: uc, value: r2(qty * uc),
    client_id: r.client_id, client_name: r.client_name, vendo_id: r.vendo_machine_id, vendo_name: r.vendo_name,
    technician_id: r.technician_id, technician: r.technician, issued_by: by || r.conducted_by || r.logged_by || '',
    ref: ref || '', status: status || r.status || '', notes: r.notes || '', dest_kind, dest_name,
  };
}
function materialLines(from, to) {
  const lines = [];
  try {
    // Derive the subscriber/vendo from the ticket when the material row itself isn't tagged —
    // so field material logged on a client's ticket attributes to that client automatically.
    for (const r of db.prepare(`SELECT m.item_id, COALESCE(i.name, m.item) item, m.quantity qty,
        COALESCE(m.unit_cost, i.unit_cost, 0) unit_cost, i.unit,
        COALESCE(m.technician_id, tk.assigned_employee_id) technician_id,
        COALESCE(m.client_id, tk.client_id) client_id,
        COALESCE(m.vendo_machine_id, CASE WHEN tk.target_type='vendo' THEN tk.target_id END) vendo_machine_id,
        m.created_at date, m.ticket_id, m.logged_by, c.name client_name, e.name technician, vm.name vendo_name
      FROM ticket_materials m LEFT JOIN tickets tk ON tk.id=m.ticket_id
      LEFT JOIN inventory i ON i.id=m.item_id
      LEFT JOIN clients c ON c.id=COALESCE(m.client_id, tk.client_id)
      LEFT JOIN employees e ON e.id=COALESCE(m.technician_id, tk.assigned_employee_id)
      LEFT JOIN vendo_machines vm ON vm.id=COALESCE(m.vendo_machine_id, CASE WHEN tk.target_type='vendo' THEN tk.target_id END)
      WHERE date(m.created_at) BETWEEN date(?) AND date(?)`).all(from, to))
      lines.push(mk(r, 'used', r.ticket_id ? 'TK#' + r.ticket_id : 'field', r.logged_by));
  } catch (e) { console.error('[inventory-reports] materialLines source failed:', e.message); }
  try {
    for (const r of db.prepare(`SELECT t.item_id, i.name item, t.quantity qty, COALESCE(t.unit_cost, i.unit_cost, 0) unit_cost,
        i.unit, t.technician_id, t.client_id, t.vendo_machine_id, t.date, t.conducted_by, t.reference, t.notes,
        c.name client_name, e.name technician, vm.name vendo_name
      FROM inventory_transactions t LEFT JOIN inventory i ON i.id=t.item_id
      LEFT JOIN clients c ON c.id=t.client_id LEFT JOIN employees e ON e.id=t.technician_id
      LEFT JOIN vendo_machines vm ON vm.id=t.vendo_machine_id
      WHERE t.movement_type='repair' AND t.reference='FIELD-USE' AND date(t.date) BETWEEN date(?) AND date(?)`).all(from, to))
      lines.push(mk(r, 'used', 'FIELD-USE', r.conducted_by));
  } catch (e) { console.error('[inventory-reports] materialLines source failed:', e.message); }
  try {
    for (const r of db.prepare(`SELECT d.item_id, i.name item, d.quantity qty, COALESCE(i.unit_cost, 0) unit_cost, i.unit,
        d.technician_id, d.client_id, d.vendo_machine_id, d.issued_date date, d.status, d.serial_no, d.issued_to_name,
        d.notes, d.conducted_by, c.name client_name, e.name technician, vm.name vendo_name
      FROM inventory_deployments d LEFT JOIN inventory i ON i.id=d.item_id
      LEFT JOIN clients c ON c.id=d.client_id LEFT JOIN employees e ON e.id=d.technician_id
      LEFT JOIN vendo_machines vm ON vm.id=d.vendo_machine_id
      WHERE date(d.issued_date) BETWEEN date(?) AND date(?)`).all(from, to))
      lines.push(mk(r, 'deployed', r.serial_no ? 'SN ' + r.serial_no : 'deploy', r.conducted_by, r.status));
  } catch (e) { console.error('[inventory-reports] materialLines source failed:', e.message); }
  return lines;
}

const sum = (a, f) => r2(a.reduce((s, x) => s + (+f(x) || 0), 0));
const distinct = (a, f) => new Set(a.map(f).filter(v => v != null)).size;

/* ══════════════════════════════════════════════════════════════════════════════
 * DETAIL — by dimension (technician / subscriber / vendo / item / repair)
 * ════════════════════════════════════════════════════════════════════════════ */
const DETAIL_LINE_COLS = [
  { key: 'date', label: 'Date' }, { key: '_group', label: 'Group' }, { key: 'item', label: 'Item' },
  { key: 'kind', label: 'Kind' }, { key: 'qty', label: 'Qty', align: 'end', fmt: 'num' },
  { key: 'unit_cost', label: 'Unit ₱', align: 'end', fmt: 'peso' }, { key: 'value', label: 'Value', align: 'end', fmt: 'peso' },
  { key: 'dest_name', label: 'Where' }, { key: 'technician', label: 'Technician' },
  { key: 'issued_by', label: 'By' }, { key: 'ref', label: 'Ref' }, { key: 'status', label: 'Status' }, { key: 'notes', label: 'Notes' },
];
function detailByDimension(dim, from, to) {
  const lines = materialLines(from, to);
  const pick = {
    technician: { key: l => l.technician_id, name: l => l.technician || ('Tech #' + l.technician_id) },
    subscriber: { key: l => l.client_id, name: l => l.client_name || ('Client #' + l.client_id) },
    vendo: { key: l => l.vendo_id, name: l => l.vendo_name || ('Vendo #' + l.vendo_id) },
    item: { key: l => l.item_id, name: l => l.item },
  }[dim] || { key: l => l.technician_id, name: l => l.technician || ('Tech #' + l.technician_id) };
  const groups = new Map();
  const detailRows = [];
  for (const l of lines) {
    const k = pick.key(l); if (k == null) continue;
    const nm = pick.name(l);
    let g = groups.get(k); if (!g) { g = { name: nm, lines: 0, qty: 0, value: 0, used_value: 0, deployed_value: 0 }; groups.set(k, g); }
    g.lines++; g.qty = r2(g.qty + l.qty); g.value = r2(g.value + l.value);
    if (l.kind === 'used') g.used_value = r2(g.used_value + l.value); else g.deployed_value = r2(g.deployed_value + l.value);
    detailRows.push({ ...l, _group: nm });
  }
  const summary = [...groups.values()].sort((a, b) => b.value - a.value)
    .map(g => ({ name: g.name, lines: g.lines, qty: g.qty, used_value: g.used_value, deployed_value: g.deployed_value, value: g.value }));
  detailRows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const totQty = sum(summary, g => g.qty), totVal = sum(summary, g => g.value);
  const label = { technician: 'Technician', subscriber: 'Subscriber', vendo: 'Vendo machine', item: 'Item' }[dim] || 'Technician';
  return {
    report: 'detail', dimension: dim, title: 'Material detail by ' + label.toLowerCase(), from, to,
    cards: [
      { label: label + 's', value: summary.length, fmt: 'int' },
      { label: 'Lines', value: sum(summary, g => g.lines), fmt: 'int' },
      { label: 'Total qty', value: totQty, fmt: 'num' },
      { label: 'Used ₱', value: sum(summary, g => g.used_value), fmt: 'peso' },
      { label: 'Deployed ₱', value: sum(summary, g => g.deployed_value), fmt: 'peso' },
      { label: 'Total ₱', value: totVal, fmt: 'peso' },
    ],
    tables: [
      {
        id: 'summary', title: 'Summary — ' + label, selectable: true,
        columns: [{ key: 'name', label }, { key: 'lines', label: 'Lines', align: 'end', fmt: 'int' },
          { key: 'qty', label: 'Qty', align: 'end', fmt: 'num' }, { key: 'used_value', label: 'Used ₱', align: 'end', fmt: 'peso' },
          { key: 'deployed_value', label: 'Deployed ₱', align: 'end', fmt: 'peso' }, { key: 'value', label: 'Total ₱', align: 'end', fmt: 'peso' }],
        rows: summary,
        footer: { name: 'TOTAL', lines: sum(summary, g => g.lines), qty: totQty, value: totVal },
      },
      { id: 'lines', title: 'Line detail', columns: DETAIL_LINE_COLS, rows: detailRows, groupKey: '_group' },
    ],
    note: 'Used = field materials (tickets + My-Stock). Deployed = issued/installed equipment. Click a summary row to filter the line detail.',
  };
}
function detailRepairs(from, to) {
  const rows = db.prepare(`SELECT r.id, r.repair_no, r.reported_fault, r.status, r.repair_cost, r.under_warranty, r.parts_used,
      r.received_at, r.released_at, a.category, a.brand, a.model, a.serial_number, e.name technician, c.name customer
    FROM repairs r LEFT JOIN serialized_assets a ON a.id=r.asset_id
    LEFT JOIN employees e ON e.id=r.technician_id LEFT JOIN clients c ON c.id=r.customer_id
    WHERE date(COALESCE(r.received_at, r.released_at)) BETWEEN date(?) AND date(?) ORDER BY r.id DESC`).all(from, to);
  const groups = new Map(); const detail = [];
  for (const r of rows) {
    const model = [r.brand, r.model].filter(Boolean).join(' ') || r.category || '(unspecified)';
    let g = groups.get(model); if (!g) { g = { name: model, repairs: 0, in_warranty: 0, value: 0 }; groups.set(model, g); }
    g.repairs++; g.value = r2(g.value + (+r.repair_cost || 0)); if (r.under_warranty) g.in_warranty++;
    detail.push({
      date: (r.received_at || '').slice(0, 10), _group: model, item: r.repair_no || ('RMA#' + r.id), kind: 'repair',
      qty: 1, unit_cost: r2(r.repair_cost), value: r2(r.repair_cost), dest_name: r.customer || '—', technician: r.technician || '',
      issued_by: '', ref: r.under_warranty ? 'in-warranty' : 'out-of-warranty', status: r.status || '',
      notes: [r.reported_fault, r.parts_used].filter(Boolean).join(' · '),
    });
  }
  const summary = [...groups.values()].sort((a, b) => b.value - a.value);
  const totVal = sum(summary, g => g.value), totN = summary.reduce((s, g) => s + g.repairs, 0);
  return {
    report: 'detail', dimension: 'repair', title: 'Repair detail by asset model', from, to,
    cards: [
      { label: 'Models', value: summary.length, fmt: 'int' }, { label: 'Repairs', value: totN, fmt: 'int' },
      { label: 'In-warranty', value: sum(summary, g => g.in_warranty), fmt: 'int' }, { label: 'Repair ₱', value: totVal, fmt: 'peso' },
    ],
    tables: [
      {
        id: 'summary', title: 'Summary — asset model', selectable: true,
        columns: [{ key: 'name', label: 'Asset model' }, { key: 'repairs', label: 'Repairs', align: 'end', fmt: 'int' },
          { key: 'in_warranty', label: 'In-warranty', align: 'end', fmt: 'int' }, { key: 'value', label: 'Repair ₱', align: 'end', fmt: 'peso' }],
        rows: summary, footer: { name: 'TOTAL', repairs: totN, value: totVal },
      },
      { id: 'lines', title: 'Repair line detail', groupKey: '_group', columns: DETAIL_LINE_COLS, rows: detail },
    ],
    note: 'Repair material is the RMA repair_cost (scalar) — the repair module records parts as free text, not per-part inventory lines.',
  };
}
router.get('/detail', (req, res) => {
  try {
    const { from, to } = range(req.query); const dim = req.query.dimension || 'technician';
    res.json(dim === 'repair' ? detailRepairs(from, to) : detailByDimension(dim, from, to));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ══════════════════════════════════════════════════════════════════════════════
 * INSIGHTS
 * ════════════════════════════════════════════════════════════════════════════ */
function costPerInstall(from, to) {
  const subs = materialLines(from, to).filter(l => l.client_id);
  const byTech = new Map(), byMonth = new Map();
  for (const l of subs) {
    const tk = l.technician_id || 0, tn = l.technician || 'Unassigned';
    let t = byTech.get(tk); if (!t) { t = { technician: tn, clients: new Set(), value: 0 }; byTech.set(tk, t); }
    t.value = r2(t.value + l.value); t.clients.add(l.client_id);
    const m = monthOf(l.date) || '—';
    let mm = byMonth.get(m); if (!mm) { mm = { month: m, clients: new Set(), value: 0 }; byMonth.set(m, mm); }
    mm.value = r2(mm.value + l.value); mm.clients.add(l.client_id);
  }
  const techRows = [...byTech.values()].map(t => ({ technician: t.technician, installs: t.clients.size, value: t.value, per_install: t.clients.size ? r2(t.value / t.clients.size) : 0 })).sort((a, b) => b.value - a.value);
  const monthRows = [...byMonth.values()].map(m => ({ month: m.month, installs: m.clients.size, value: m.value, per_install: m.clients.size ? r2(m.value / m.clients.size) : 0 })).sort((a, b) => a.month < b.month ? 1 : -1);
  const installs = distinct(subs, l => l.client_id), value = sum(subs, l => l.value);
  return {
    report: 'cost-per-install', title: 'Cost per install', from, to,
    cards: [{ label: 'Installs (subscribers)', value: installs, fmt: 'int' }, { label: 'Install material ₱', value, fmt: 'peso' },
      { label: 'Avg ₱ / install', value: installs ? r2(value / installs) : 0, fmt: 'peso' }],
    tables: [
      { id: 'tech', title: 'By technician', columns: [{ key: 'technician', label: 'Technician' }, { key: 'installs', label: 'Installs', align: 'end', fmt: 'int' }, { key: 'value', label: 'Material ₱', align: 'end', fmt: 'peso' }, { key: 'per_install', label: '₱ / install', align: 'end', fmt: 'peso' }], rows: techRows, footer: { technician: 'TOTAL', value } },
      { id: 'month', title: 'By month', columns: [{ key: 'month', label: 'Month' }, { key: 'installs', label: 'Installs', align: 'end', fmt: 'int' }, { key: 'value', label: 'Material ₱', align: 'end', fmt: 'peso' }, { key: 'per_install', label: '₱ / install', align: 'end', fmt: 'peso' }], rows: monthRows },
    ],
    note: 'Install = a subscriber that received any material in the range. Material = every line tagged to that client (equipment + consumables).',
  };
}
function techEfficiency(from, to) {
  const lines = materialLines(from, to).filter(l => l.technician_id);
  const by = new Map();
  for (const l of lines) {
    let t = by.get(l.technician_id); if (!t) { t = { technician: l.technician || ('Tech #' + l.technician_id), consumed: 0, clients: new Set() }; by.set(l.technician_id, t); }
    t.consumed = r2(t.consumed + l.value); if (l.client_id) t.clients.add(l.client_id);
  }
  let rows = [...by.values()].map(t => ({ technician: t.technician, installs: t.clients.size, consumed: t.consumed, per_install: t.clients.size ? r2(t.consumed / t.clients.size) : 0 }));
  const withInstalls = rows.filter(r => r.installs > 0).map(r => r.per_install).sort((a, b) => a - b);
  const _n = withInstalls.length;
  const median = !_n ? 0 : (_n % 2 ? withInstalls[(_n - 1) / 2] : r2((withInstalls[_n / 2 - 1] + withInstalls[_n / 2]) / 2));
  rows = rows.map(r => ({ ...r, vs_median: median ? Math.round((r.per_install / median) * 100) : 0, flag: (r.installs > 0 && median && r.per_install > median * 1.5) ? '⚠ high' : '' })).sort((a, b) => b.per_install - a.per_install);
  return {
    report: 'tech-efficiency', title: 'Technician material efficiency', from, to,
    cards: [{ label: 'Technicians', value: rows.length, fmt: 'int' }, { label: 'Total consumed ₱', value: sum(rows, r => r.consumed), fmt: 'peso' }, { label: 'Median ₱ / install', value: median, fmt: 'peso' }],
    tables: [{ id: 'tech', title: 'Consumption vs installs (flagged where > 1.5× median ₱/install)', columns: [{ key: 'technician', label: 'Technician' }, { key: 'installs', label: 'Installs', align: 'end', fmt: 'int' }, { key: 'consumed', label: 'Consumed ₱', align: 'end', fmt: 'peso' }, { key: 'per_install', label: '₱ / install', align: 'end', fmt: 'peso' }, { key: 'vs_median', label: '% of median', align: 'end', fmt: 'pct' }, { key: 'flag', label: 'Flag' }], rows, footer: { technician: 'TOTAL', consumed: sum(rows, r => r.consumed) } }],
    note: 'A technician well above the median ₱/install is either wasting material or not attributing it — worth a spot check.',
  };
}
function recovery(from, to) {
  // Equipment custody recovery — from inventory_deployments status, grouped by technician, + lost transactions.
  const dep = db.prepare(`SELECT d.technician_id, e.name technician, d.status, d.quantity, COALESCE(i.unit_cost,0) unit_cost
    FROM inventory_deployments d LEFT JOIN employees e ON e.id=d.technician_id LEFT JOIN inventory i ON i.id=d.item_id
    WHERE date(d.issued_date) BETWEEN date(?) AND date(?)`).all(from, to);
  const lost = db.prepare(`SELECT t.technician_id, e.name technician, SUM(t.quantity) qty, SUM(t.quantity*COALESCE(t.unit_cost,0)) value
    FROM inventory_transactions t LEFT JOIN employees e ON e.id=t.technician_id
    WHERE t.movement_type='lost' AND date(t.date) BETWEEN date(?) AND date(?) GROUP BY t.technician_id`).all(from, to);
  const by = new Map();
  // key on technician_id||0 for BOTH sources so a NULL-tech lost row matches the "Unassigned" bucket,
  // and seed the bucket from lost too so a tech with lost-but-no-in-range-deployment still appears.
  const bucket = (k, name) => { let g = by.get(k); if (!g) { g = { technician: name || 'Unassigned', issued: 0, returned: 0, disposed: 0, outstanding: 0, lost: 0, lost_value: 0, value: 0 }; by.set(k, g); } return g; };
  for (const d of dep) {
    const g = bucket(d.technician_id || 0, d.technician);
    const v = r2((+d.quantity || 0) * (+d.unit_cost || 0));
    g.issued += (+d.quantity || 0); g.value = r2(g.value + v);
    if (d.status === 'returned') g.returned += (+d.quantity || 0);
    else if (d.status === 'disposed') g.disposed += (+d.quantity || 0);
    else g.outstanding += (+d.quantity || 0);
  }
  for (const l of lost) { const g = bucket(l.technician_id || 0, l.technician); g.lost = +l.qty || 0; g.lost_value = r2(l.value); }
  const rows = [...by.values()].map(g => {
    const returnable = g.returned + g.outstanding;
    return { ...g, recovery_rate: returnable ? Math.round((g.returned / returnable) * 100) : 0 };
  }).sort((a, b) => b.outstanding - a.outstanding);
  return {
    report: 'recovery', title: 'Deployed vs returned vs lost', from, to,
    cards: [{ label: 'Issued (qty)', value: sum(rows, r => r.issued), fmt: 'num' }, { label: 'Returned', value: sum(rows, r => r.returned), fmt: 'num' }, { label: 'Outstanding', value: sum(rows, r => r.outstanding), fmt: 'num' }, { label: 'Lost ₱', value: sum(rows, r => r.lost_value), fmt: 'peso' }],
    tables: [{ id: 'rec', title: 'By technician custody', columns: [{ key: 'technician', label: 'Technician' }, { key: 'issued', label: 'Issued', align: 'end', fmt: 'num' }, { key: 'returned', label: 'Returned', align: 'end', fmt: 'num' }, { key: 'outstanding', label: 'Outstanding', align: 'end', fmt: 'num' }, { key: 'lost', label: 'Lost', align: 'end', fmt: 'num' }, { key: 'recovery_rate', label: 'Recovery %', align: 'end', fmt: 'pct' }, { key: 'value', label: 'Issued ₱', align: 'end', fmt: 'peso' }], rows }],
    note: 'Recovery % = returned ÷ (returned + still-outstanding). Low % with high outstanding = equipment not coming back on disconnects.',
  };
}
function repairModel(from, to) {
  const rows = db.prepare(`SELECT a.brand, a.model, a.category, r.reported_fault, r.repair_cost, r.under_warranty
    FROM repairs r LEFT JOIN serialized_assets a ON a.id=r.asset_id
    WHERE date(COALESCE(r.received_at, r.released_at)) BETWEEN date(?) AND date(?)`).all(from, to);
  const byModel = new Map(), byFault = new Map();
  for (const r of rows) {
    const model = [r.brand, r.model].filter(Boolean).join(' ') || r.category || '(unspecified)';
    let m = byModel.get(model); if (!m) { m = { model, repairs: 0, in_warranty: 0, cost: 0 }; byModel.set(model, m); }
    m.repairs++; m.cost = r2(m.cost + (+r.repair_cost || 0)); if (r.under_warranty) m.in_warranty++;
    const f = (r.reported_fault || '(unspecified)').trim();
    let ff = byFault.get(f); if (!ff) { ff = { fault: f, repairs: 0, cost: 0 }; byFault.set(f, ff); }
    ff.repairs++; ff.cost = r2(ff.cost + (+r.repair_cost || 0));
  }
  const modelRows = [...byModel.values()].map(m => ({ ...m, avg_cost: m.repairs ? r2(m.cost / m.repairs) : 0 })).sort((a, b) => b.cost - a.cost);
  const faultRows = [...byFault.values()].sort((a, b) => b.repairs - a.repairs);
  return {
    report: 'repair-model', title: 'Repairs by asset model & fault', from, to,
    cards: [{ label: 'Repairs', value: rows.length, fmt: 'int' }, { label: 'Models', value: modelRows.length, fmt: 'int' }, { label: 'Repair ₱', value: sum(modelRows, m => m.cost), fmt: 'peso' }],
    tables: [
      { id: 'model', title: 'By asset model', columns: [{ key: 'model', label: 'Model' }, { key: 'repairs', label: 'Repairs', align: 'end', fmt: 'int' }, { key: 'in_warranty', label: 'In-warranty', align: 'end', fmt: 'int' }, { key: 'avg_cost', label: 'Avg ₱', align: 'end', fmt: 'peso' }, { key: 'cost', label: 'Total ₱', align: 'end', fmt: 'peso' }], rows: modelRows, footer: { model: 'TOTAL', repairs: rows.length, cost: sum(modelRows, m => m.cost) } },
      { id: 'fault', title: 'By reported fault', columns: [{ key: 'fault', label: 'Fault' }, { key: 'repairs', label: 'Repairs', align: 'end', fmt: 'int' }, { key: 'cost', label: 'Total ₱', align: 'end', fmt: 'peso' }], rows: faultRows },
    ],
    note: 'Cost is the RMA repair_cost. High-cost / high-count models are candidates for vendor escalation or phase-out.',
  };
}
function warrantyRecovery(from, to) {
  const rows = db.prepare(`SELECT r.id, r.repair_no, r.repair_cost, r.under_warranty, r.reported_fault, r.received_at,
      a.brand, a.model, a.category, a.serial_number, c.name customer
    FROM repairs r LEFT JOIN serialized_assets a ON a.id=r.asset_id LEFT JOIN clients c ON c.id=r.customer_id
    WHERE date(COALESCE(r.received_at, r.released_at)) BETWEEN date(?) AND date(?)`).all(from, to);
  let inN = 0, inCost = 0, outN = 0, outCost = 0; const claim = [];
  for (const r of rows) {
    if (r.under_warranty) {
      inN++; inCost = r2(inCost + (+r.repair_cost || 0));
      claim.push({ date: (r.received_at || '').slice(0, 10), repair_no: r.repair_no || ('RMA#' + r.id), model: [r.brand, r.model].filter(Boolean).join(' ') || r.category || '—', serial: r.serial_number || '—', customer: r.customer || '—', fault: r.reported_fault || '', cost: r2(r.repair_cost) });
    } else { outN++; outCost = r2(outCost + (+r.repair_cost || 0)); }
  }
  claim.sort((a, b) => b.cost - a.cost);
  return {
    report: 'warranty-recovery', title: 'Warranty recovery', from, to,
    cards: [{ label: 'In-warranty repairs', value: inN, fmt: 'int' }, { label: 'Reclaimable ₱', value: inCost, fmt: 'peso' }, { label: 'Out-of-warranty ₱', value: outCost, fmt: 'peso' }],
    tables: [
      { id: 'split', title: 'In vs out of warranty', columns: [{ key: 'bucket', label: 'Bucket' }, { key: 'repairs', label: 'Repairs', align: 'end', fmt: 'int' }, { key: 'cost', label: 'Cost ₱', align: 'end', fmt: 'peso' }], rows: [{ bucket: 'In-warranty (reclaimable)', repairs: inN, cost: inCost }, { bucket: 'Out-of-warranty', repairs: outN, cost: outCost }] },
      { id: 'claim', title: 'In-warranty repairs — potentially reclaimable from supplier', columns: [{ key: 'date', label: 'Date' }, { key: 'repair_no', label: 'RMA' }, { key: 'model', label: 'Model' }, { key: 'serial', label: 'Serial' }, { key: 'customer', label: 'Customer' }, { key: 'fault', label: 'Fault' }, { key: 'cost', label: 'Cost ₱', align: 'end', fmt: 'peso' }], rows: claim, footer: { date: 'TOTAL', cost: inCost } },
    ],
    note: 'In-warranty repair spend may be recoverable from the supplier under RMA. Verify each against the vendor warranty terms.',
  };
}
function vendoCollections(from, to) {
  const parts = new Map();
  for (const l of materialLines(from, to).filter(l => l.vendo_id)) {
    let p = parts.get(l.vendo_id); if (!p) { p = { vendo: l.vendo_name || ('Vendo #' + l.vendo_id), parts_value: 0 }; parts.set(l.vendo_id, p); }
    p.parts_value = r2(p.parts_value + l.value);
  }
  const col = db.prepare(`SELECT machine_id, SUM(COALESCE(coins_in,0)-COALESCE(coins_out,0)) net, COUNT(*) sessions
    FROM vendo_sessions WHERE date(start_time) BETWEEN date(?) AND date(?) GROUP BY machine_id`).all(from, to);
  const names = new Map(db.prepare('SELECT id,name FROM vendo_machines').all().map(m => [m.id, m.name]));
  const merged = new Map();
  for (const [id, p] of parts) merged.set(id, { vendo: p.vendo, parts_value: p.parts_value, collections: 0, sessions: 0 });
  for (const c of col) { let g = merged.get(c.machine_id); if (!g) { g = { vendo: names.get(c.machine_id) || ('Vendo #' + c.machine_id), parts_value: 0, collections: 0, sessions: 0 }; merged.set(c.machine_id, g); } g.collections = r2(c.net); g.sessions = c.sessions; }
  // Guard on collections > 0 — a net can be zero OR negative (change/corrections exceed coins);
  // a negative denominator would yield a meaningless negative %, so use the 999 sentinel there too.
  const rows = [...merged.values()].map(g => ({ ...g, ratio: g.collections > 0 ? Math.round((g.parts_value / g.collections) * 100) : (g.parts_value ? 999 : 0) })).sort((a, b) => b.parts_value - a.parts_value);
  return {
    report: 'vendo-collections', title: 'Vendo parts vs collections', from, to,
    cards: [{ label: 'Machines', value: rows.length, fmt: 'int' }, { label: 'Parts ₱', value: sum(rows, r => r.parts_value), fmt: 'peso' }, { label: 'Collections ₱', value: sum(rows, r => r.collections), fmt: 'peso' }],
    tables: [{ id: 'vendo', title: 'Per machine (parts as % of net collections)', columns: [{ key: 'vendo', label: 'Vendo machine' }, { key: 'sessions', label: 'Collections logged', align: 'end', fmt: 'int' }, { key: 'collections', label: 'Net collected ₱', align: 'end', fmt: 'peso' }, { key: 'parts_value', label: 'Parts ₱', align: 'end', fmt: 'peso' }, { key: 'ratio', label: 'Parts % of net', align: 'end', fmt: 'pct' }], rows, footer: { vendo: 'TOTAL', parts_value: sum(rows, r => r.parts_value), collections: sum(rows, r => r.collections) } }],
    note: 'Collections = coins in − change out (vendo_sessions). A high parts-% machine is eating its earnings in maintenance.',
  };
}
function unaccounted(from, to) {
  // Per technician: custody issued (deployed to tech, no client/vendo dest) vs consumed/returned → outstanding in-transit.
  const lines = materialLines(from, to).filter(l => l.technician_id);
  const by = new Map();
  for (const l of lines) {
    let t = by.get(l.technician_id); if (!t) { t = { technician: l.technician || ('Tech #' + l.technician_id), custody_out: 0, consumed: 0, returned: 0 }; by.set(l.technician_id, t); }
    if (l.kind === 'deployed' && l.dest_kind === 'technician') { if (l.status === 'returned') t.returned = r2(t.returned + l.value); else t.custody_out = r2(t.custody_out + l.value); }
    else if (l.kind === 'used') t.consumed = r2(t.consumed + l.value);
  }
  const rows = [...by.values()].map(t => ({ ...t, in_transit: r2(t.custody_out - t.consumed) })).filter(t => Math.abs(t.in_transit) > 0.01 || t.custody_out > 0).sort((a, b) => b.in_transit - a.in_transit);
  return {
    report: 'unaccounted', title: 'Unaccounted / in-transit material', from, to,
    cards: [{ label: 'Technicians', value: rows.length, fmt: 'int' }, { label: 'Custody out ₱', value: sum(rows, r => r.custody_out), fmt: 'peso' }, { label: 'In-transit ₱', value: sum(rows, r => r.in_transit), fmt: 'peso' }],
    tables: [{ id: 'un', title: 'Custody not yet tied to an install / repair / return', columns: [{ key: 'technician', label: 'Technician' }, { key: 'custody_out', label: 'Issued to custody ₱', align: 'end', fmt: 'peso' }, { key: 'consumed', label: 'Consumed ₱', align: 'end', fmt: 'peso' }, { key: 'returned', label: 'Returned ₱', align: 'end', fmt: 'peso' }, { key: 'in_transit', label: 'In-transit ₱', align: 'end', fmt: 'peso' }], rows, footer: { technician: 'TOTAL', custody_out: sum(rows, r => r.custody_out), in_transit: sum(rows, r => r.in_transit) } }],
    note: 'In-transit = material issued to a technician’s custody minus what they’ve consumed. Persistent high balances are a shrinkage signal.',
  };
}
/* Technician stock on hand — the UNUSED items a technician still carries (issued but not yet
 * used / returned / lost). Reuses the canonical custody math in routes/tickets.js so on-hand
 * matches everywhere. Current-state snapshot: the date range does not filter it. Adds aging
 * (days since the oldest still-open issue) so stale custody is visible. */
function techOnHand(from, to, q) {
  // Staleness thresholds (days held). Amber at `warn`, red at `danger`. Both tunable via query.
  const warn = Math.max(1, +((q || {}).stale_days) || 14);
  const danger = Math.max(warn + 1, +((q || {}).stale_days_danger) || Math.max(30, warn * 2));
  let tickets; try { tickets = require('./tickets'); } catch (_) { tickets = {}; }
  const techs = db.prepare("SELECT id, name FROM employees WHERE is_technician=1 OR position LIKE '%tech%' ORDER BY name").all();
  // Oldest still-open issue per tech+item → how long that stock has sat unused.
  const age = new Map();
  try {
    for (const r of db.prepare(`SELECT technician_id, item_id, MIN(issued_date) oldest,
        CAST(julianday('now','localtime') - julianday(MIN(issued_date)) AS INT) days
      FROM inventory_deployments WHERE status='issued' AND technician_id IS NOT NULL AND item_id IS NOT NULL
      GROUP BY technician_id, item_id`).all())
      age.set(r.technician_id + ':' + r.item_id, r);
  } catch (_) {}
  const summary = [], detail = [];
  let staleItems = 0, staleValue = 0;
  for (const t of techs) {
    let stock = []; try { stock = tickets.technicianStock ? tickets.technicianStock(t.id) : []; } catch (_) {}
    const held = (stock || []).filter(s => (+s.on_hand || 0) > 0);
    if (!held.length) continue;
    let qty = 0, val = 0, tStale = 0, tStaleVal = 0, worst = 0;
    for (const s of held) {
      const v = r2((+s.on_hand || 0) * (+s.unit_cost || 0)); qty += (+s.on_hand || 0); val = r2(val + v);
      const a = age.get(t.id + ':' + s.id) || {};
      const days = a.days == null ? null : +a.days;
      const cls = days == null ? '' : (days >= danger ? 'table-danger' : days >= warn ? 'table-warning' : '');
      if (cls) { tStale++; tStaleVal = r2(tStaleVal + v); staleItems++; staleValue = r2(staleValue + v); if (days > worst) worst = days; }
      detail.push({ _group: t.name, technician_id: t.id, item_id: s.id, technician: t.name, item: s.name, on_hand: +s.on_hand || 0, unit: s.unit || '',
        unit_cost: r2(s.unit_cost), value: v, held_since: a.oldest ? String(a.oldest).slice(0, 10) : '', days_held: days == null ? '' : days, _rowClass: cls });
    }
    summary.push({ name: t.name, technician_id: t.id, items: held.length, stale: tStale, qty: r2(qty), value: val, stale_value: tStaleVal,
      _rowClass: worst >= danger ? 'table-danger' : worst >= warn ? 'table-warning' : '' });
  }
  summary.sort((a, b) => b.value - a.value);
  detail.sort((a, b) => (+b.days_held || 0) - (+a.days_held || 0));   // oldest-held first
  const totVal = sum(summary, g => g.value), totItems = summary.reduce((s, g) => s + g.items, 0);
  return {
    report: 'tech-onhand', title: 'Technician stock on hand (unused)', from: (db.prepare("SELECT date('now','localtime') d").get() || {}).d || '', to: 'live',
    cards: [
      { label: 'Technicians holding stock', value: summary.length, fmt: 'int' },
      { label: 'Item lines', value: totItems, fmt: 'int' },
      { label: 'On-hand value', value: totVal, fmt: 'peso' },
      { label: 'Stale items (≥' + warn + 'd)', value: staleItems, fmt: 'int' },
      { label: 'Stale value', value: staleValue, fmt: 'peso' },
    ],
    tables: [
      {
        id: 'summary', title: 'Summary — technician', selectable: true,
        columns: [{ key: 'name', label: 'Technician' }, { key: 'items', label: 'Items', align: 'end', fmt: 'int' },
          { key: 'stale', label: 'Stale', align: 'end', fmt: 'int' }, { key: 'qty', label: 'On-hand qty', align: 'end', fmt: 'num' },
          { key: 'value', label: 'Value ₱', align: 'end', fmt: 'peso' }, { key: 'stale_value', label: 'Stale ₱', align: 'end', fmt: 'peso' },
          { key: '_act', label: '', align: 'end', fmt: 'action', action: 'invr2CollectAll', btn: 'Collect all', data: { techid: 'technician_id', tech: 'name' } }],
        rows: summary, footer: { name: 'TOTAL', items: totItems, stale: staleItems, value: totVal, stale_value: staleValue },
      },
      {
        id: 'lines', title: 'Unused items still in custody (oldest first)', groupKey: '_group',
        columns: [{ key: 'technician', label: 'Technician' }, { key: 'item', label: 'Item' },
          { key: 'on_hand', label: 'On hand', align: 'end', fmt: 'num' }, { key: 'unit', label: 'Unit' },
          { key: 'unit_cost', label: 'Unit ₱', align: 'end', fmt: 'peso' }, { key: 'value', label: 'Value ₱', align: 'end', fmt: 'peso' },
          { key: 'held_since', label: 'Held since' }, { key: 'days_held', label: 'Days', align: 'end', fmt: 'int' },
          { key: '_act', label: '', align: 'end', fmt: 'action', action: 'invr2Collect', btn: 'Collect', data: { techid: 'technician_id', itemid: 'item_id', qty: 'on_hand', tech: 'technician', item: 'item' } }],
        rows: detail,
      },
    ],
    note: 'On hand = issued − used − field-used − lost − transferred out + transferred in (live custody, so the date range does not apply). Rows tint amber at ≥' + warn + ' days held and red at ≥' + danger + ' days — that stock is sitting unused, collect or reissue. Click a technician to filter.',
  };
}

const INSIGHTS = {
  'cost-per-install': costPerInstall, 'tech-efficiency': techEfficiency, 'recovery': recovery,
  'repair-model': repairModel, 'warranty-recovery': warrantyRecovery, 'vendo-collections': vendoCollections, 'unaccounted': unaccounted,
  'tech-onhand': techOnHand,
};
router.get('/insights', (req, res) => {
  try {
    const { from, to } = range(req.query); const fn = INSIGHTS[req.query.report];
    if (!fn) return res.status(400).json({ error: 'Unknown report', available: Object.keys(INSIGHTS) });
    res.json(fn(from, to, req.query));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ══════════════════════════════════════════════════════════════════════════════
 * COLLECT BACK — return a technician's unused custody to the warehouse.
 * Net-reduces their on-hand (marks issued deployments returned, oldest first, splitting
 * one if needed) and restocks inventory.quantity, mirroring the standard deployment return
 * (an 'in'/'return' transaction per portion). item_id omitted = collect ALL their on-hand.
 * ════════════════════════════════════════════════════════════════════════════ */
function collectItem(techId, itemId, qty, who) {
  const deps = db.prepare("SELECT * FROM inventory_deployments WHERE technician_id=? AND item_id=? AND status='issued' ORDER BY issued_date ASC, id ASC").all(techId, itemId);
  const unitCost = (db.prepare('SELECT unit_cost FROM inventory WHERE id=?').get(itemId) || {}).unit_cost || 0;
  let remaining = qty, collected = 0;
  for (const dep of deps) {
    if (remaining <= 0) break;
    const depQty = +dep.quantity || 0; if (depQty <= 0) continue;
    const take = Math.min(depQty, remaining);
    if (take >= depQty) {
      db.prepare("UPDATE inventory_deployments SET status='returned', returned_date=date('now','localtime') WHERE id=?").run(dep.id);
    } else {
      // Partial: shrink the still-issued record, book a separate 'returned' record for the taken portion.
      db.prepare('UPDATE inventory_deployments SET quantity=quantity-? WHERE id=?').run(take, dep.id);
      db.prepare(`INSERT INTO inventory_deployments (item_id,client_id,serial_no,quantity,issued_date,returned_date,status,issued_to_type,vendo_machine_id,technician_id,issued_to_name,notes)
        VALUES (?,?,?,?,?,date('now','localtime'),'returned',?,?,?,?,?)`)
        .run(itemId, dep.client_id, dep.serial_no, take, dep.issued_date, dep.issued_to_type, dep.vendo_machine_id, techId, dep.issued_to_name, 'Collected back to warehouse');
    }
    db.prepare('UPDATE inventory SET quantity=quantity+? WHERE id=?').run(take, itemId);
    db.prepare('INSERT INTO inventory_transactions (item_id,type,movement_type,quantity,unit_cost,technician_id,notes,conducted_by,reference) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(itemId, 'in', 'return', take, unitCost, techId, 'Collected back from technician custody', who, 'COLLECT');
    remaining -= take; collected += take;
  }
  return collected;
}
router.post('/collect', (req, res) => {
  try {
    const b = req.body || {};
    const techId = +b.technician_id || 0, itemId = b.item_id ? +b.item_id : 0;
    if (!techId) return res.status(400).json({ error: 'technician is required' });
    const who = (req.user && req.user.username) || b.conducted_by || 'Staff';
    let tickets; try { tickets = require('./tickets'); } catch (_) { tickets = {}; }
    const stock = (tickets.technicianStock ? tickets.technicianStock(techId) : []) || [];
    // Build the work list: one item (validated against on-hand) or every on-hand item.
    let work;
    if (itemId) {
      const s = stock.find(x => x.id === itemId); const onHand = s ? (+s.on_hand || 0) : 0;
      if (onHand <= 0) return res.status(400).json({ error: 'Nothing on hand to collect for that item' });
      let qty = b.quantity == null ? onHand : +b.quantity;
      if (!(qty > 0)) return res.status(400).json({ error: 'Quantity must be positive' });
      if (qty > onHand + 0.0001) return res.status(400).json({ error: `Only ${onHand} on hand` });
      work = [{ itemId, qty }];
    } else {
      work = stock.filter(s => (+s.on_hand || 0) > 0).map(s => ({ itemId: s.id, qty: +s.on_hand || 0 }));
      if (!work.length) return res.status(400).json({ error: 'This technician holds no unused stock' });
    }
    let total = 0, items = 0;
    db.exec('BEGIN');
    try {
      for (const w of work) { const c = collectItem(techId, w.itemId, w.qty, who); total += c; if (c > 0) items++; }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    res.json({ ok: true, collected: total, items });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Allocate persistent, sequential Delivery Receipt numbers (one per receipt), atomically,
 * and log each. Returns numbers aligned to the receipts array. */
router.post('/dr-number', (req, res) => {
  try {
    const b = req.body || {};
    const dir = b.direction === 'issue' ? 'ISS' : 'RET';
    const key = 'DR-' + dir;
    const receipts = Array.isArray(b.receipts) && b.receipts.length ? b.receipts : [{}];
    const who = (req.user && req.user.username) || b.conducted_by || 'Staff';
    const numbers = [];
    db.exec('BEGIN');
    try {
      db.prepare('INSERT OR IGNORE INTO document_counters (key, seq) VALUES (?, 0)').run(key);
      const bump = db.prepare('UPDATE document_counters SET seq=seq+1 WHERE key=?');
      const cur = db.prepare('SELECT seq FROM document_counters WHERE key=?');
      const log = db.prepare('INSERT INTO dr_receipts (dr_no,direction,technician,item_count,total_value,created_by) VALUES (?,?,?,?,?,?)');
      for (const r of receipts) {
        bump.run(key);
        const seq = cur.get(key).seq;
        const no = key + '-' + String(seq).padStart(6, '0');
        log.run(no, dir, (r && r.technician) || null, (r && +r.item_count) || 0, (r && +r.total_value) || 0, who);
        numbers.push(no);
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    res.json({ ok: true, numbers });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
