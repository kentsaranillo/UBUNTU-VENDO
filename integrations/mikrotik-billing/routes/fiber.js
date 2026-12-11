'use strict';
/**
 * Advanced Dynamic FTTH Fiber Allocation Engine.
 * A live, stateful, error-safe fiber-core ledger for feeder cables, splitters,
 * NAPs, closures and subscriber allocations. Follows the TIA/EIA-598 color code.
 *
 * A "feeder" is one managed network (OLT/POP → feeder cable → nodes). Cores are
 * generated on init; every allocation mutates core status and writes a change log.
 */
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');

// TIA/EIA-598 standard 12-fiber color sequence
const TIA = ['Blue', 'Orange', 'Green', 'Brown', 'Slate', 'White', 'Red', 'Black', 'Yellow', 'Violet', 'Rose', 'Aqua'];
const NODE_TYPES = ['OLT', 'POP', 'FDH', 'FDT', 'Closure', 'NAP', 'Splitter', 'Customer'];
const CORE_STATUS = ['DARK', 'LIT', 'SPLITTER_INPUT', 'SPLITTER_OUTPUT', 'RESERVED', 'FAULTY'];
const RATIOS = { '1:2': 2, '1:4': 4, '1:8': 8, '1:16': 16, '1:32': 32, '1:64': 64 };

db.exec(`
  CREATE TABLE IF NOT EXISTS fiber_feeders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    olt_location TEXT,
    capacity INTEGER NOT NULL,
    route TEXT,
    architecture TEXT DEFAULT 'centralized',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS fiber_cores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feeder_id INTEGER NOT NULL REFERENCES fiber_feeders(id),
    global_core INTEGER NOT NULL,
    tube_no INTEGER NOT NULL,
    tube_color TEXT NOT NULL,
    core_color TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'DARK',
    connected_node TEXT,
    splitter_id INTEGER,
    splitter_port INTEGER,
    splice_tray TEXT,
    remarks TEXT
  );
  CREATE TABLE IF NOT EXISTS fiber_nodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feeder_id INTEGER NOT NULL REFERENCES fiber_feeders(id),
    label TEXT NOT NULL,
    type TEXT NOT NULL,
    location TEXT,
    parent TEXT,
    status TEXT DEFAULT 'active',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS fiber_splitters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feeder_id INTEGER NOT NULL REFERENCES fiber_feeders(id),
    label TEXT NOT NULL,
    location TEXT,
    ratio TEXT NOT NULL,
    input_core INTEGER,
    total_ports INTEGER NOT NULL,
    node TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS fiber_ports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    splitter_id INTEGER NOT NULL REFERENCES fiber_splitters(id),
    port_no INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'available',
    connected_node TEXT
  );
  CREATE TABLE IF NOT EXISTS fiber_changelog (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feeder_id INTEGER NOT NULL,
    ts TEXT DEFAULT (datetime('now','localtime')),
    action TEXT,
    cores TEXT,
    node TEXT,
    result TEXT
  );
`);

const logChange = (feeder_id, action, cores, node, result) =>
  db.prepare('INSERT INTO fiber_changelog (feeder_id,action,cores,node,result) VALUES (?,?,?,?,?)')
    .run(feeder_id, action, cores == null ? null : String(cores), node || null, result || null);

function label(feeder, core) {
  const t2 = String(core.tube_no).padStart(2, '0');
  const c2 = String(core.global_core).padStart(2, '0');
  return `${feeder.name}-T${t2}-${core.tube_color}-C${c2}-${core.core_color}-${core.connected_node || 'SPARE'}`;
}

// Build the status summary + warnings for a feeder
function statusOf(feeder) {
  const cores = db.prepare('SELECT status FROM fiber_cores WHERE feeder_id=?').all(feeder.id);
  const cap = feeder.capacity;
  const by = s => cores.filter(c => c.status === s).length;
  const lit = by('LIT'), splIn = by('SPLITTER_INPUT'), splOut = by('SPLITTER_OUTPUT'),
        reserved = by('RESERVED'), faulty = by('FAULTY'), dark = by('DARK');
  const used = lit + splIn + splOut + reserved + faulty;
  const utilization = cap ? +(used / cap * 100).toFixed(1) : 0;
  const spare = cap ? +(dark / cap * 100).toFixed(1) : 0;
  const warnings = [];
  if (spare < 20) warnings.push(`Dark fiber spare margin is ${spare}% (below 20%). Plan cable expansion.`);
  const fullSplitters = db.prepare(`SELECT s.label FROM fiber_splitters s
    WHERE s.feeder_id=? AND (SELECT COUNT(*) FROM fiber_ports p WHERE p.splitter_id=s.id AND p.status='available')=0`).all(feeder.id);
  fullSplitters.forEach(s => warnings.push(`Splitter ${s.label} has no available ports.`));
  let health = 'Good';
  if (warnings.length) health = spare < 10 ? 'Critical' : 'Warning';
  return { lit, splitter_input: splIn, splitter_output: splOut, reserved, faulty, dark,
    utilization, spare_margin: spare, health, warnings };
}

const getFeeder = id => db.prepare('SELECT * FROM fiber_feeders WHERE id=?').get(id);

// ── List / init feeders ───────────────────────────────────────────────────────
router.get('/feeders', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM fiber_feeders ORDER BY created_at DESC').all();
    res.json(rows.map(f => ({ ...f, ...statusOf(f) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// INIT NETWORK / ADD FEEDER CABLE — generate cores by TIA-598
router.post('/feeders', (req, res) => {
  try {
    const { name, olt_location, capacity, route, architecture } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Feeder name required' });
    const cap = parseInt(capacity, 10);
    if (!cap || cap < 1 || cap > 1728) return res.status(400).json({ error: 'Capacity must be 1–1728 cores' });
    const r = db.prepare('INSERT INTO fiber_feeders (name,olt_location,capacity,route,architecture) VALUES (?,?,?,?,?)')
      .run(String(name).trim(), olt_location || null, cap, route || null, architecture || 'centralized');
    const fid = r.lastInsertRowid;
    const ins = db.prepare('INSERT INTO fiber_cores (feeder_id,global_core,tube_no,tube_color,core_color,status) VALUES (?,?,?,?,?,?)');
    db.transaction(() => {
      for (let g = 1; g <= cap; g++) {
        const tube = Math.ceil(g / 12);
        const tubeColor = TIA[(tube - 1) % 12];
        const coreColor = TIA[(g - 1) % 12];
        ins.run(fid, g, tube, tubeColor, coreColor, 'DARK');
      }
    })();
    logChange(fid, 'INIT NETWORK', `1-${cap}`, olt_location || name, `Feeder created with ${cap} dark cores`);
    res.json({ id: fid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// MODIFY FEEDER CABLE (metadata; capacity change adds/removes trailing dark cores only)
router.put('/feeders/:id(\\d+)', (req, res) => {
  try {
    const f = getFeeder(req.params.id); if (!f) return res.status(404).json({ error: 'Feeder not found' });
    const { name, olt_location, route, architecture, capacity } = req.body || {};
    db.prepare('UPDATE fiber_feeders SET name=?, olt_location=?, route=?, architecture=? WHERE id=?')
      .run(name != null ? name : f.name, olt_location != null ? olt_location : f.olt_location,
           route != null ? route : f.route, architecture != null ? architecture : f.architecture, f.id);
    if (capacity != null) {
      const cap = parseInt(capacity, 10);
      const cur = db.prepare('SELECT COUNT(*) c, MAX(global_core) m FROM fiber_cores WHERE feeder_id=?').get(f.id);
      if (cap > cur.c) {
        const ins = db.prepare('INSERT INTO fiber_cores (feeder_id,global_core,tube_no,tube_color,core_color,status) VALUES (?,?,?,?,?,?)');
        db.transaction(() => { for (let g = cur.c + 1; g <= cap; g++) ins.run(f.id, g, Math.ceil(g / 12), TIA[(Math.ceil(g / 12) - 1) % 12], TIA[(g - 1) % 12], 'DARK'); })();
      } else if (cap < cur.c) {
        const busy = db.prepare("SELECT COUNT(*) c FROM fiber_cores WHERE feeder_id=? AND global_core>? AND status!='DARK'").get(f.id, cap).c;
        if (busy) return res.status(409).json({ error: `Cannot shrink: ${busy} core(s) above ${cap} are in use` });
        db.prepare('DELETE FROM fiber_cores WHERE feeder_id=? AND global_core>?').run(f.id, cap);
      }
      db.prepare('UPDATE fiber_feeders SET capacity=? WHERE id=?').run(cap, f.id);
    }
    logChange(f.id, 'MODIFY FEEDER', null, null, 'Feeder updated');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// RESET NETWORK — delete one feeder and all its data
router.delete('/feeders/:id(\\d+)', (req, res) => {
  try {
    const id = req.params.id;
    db.transaction(() => {
      db.prepare('DELETE FROM fiber_ports WHERE splitter_id IN (SELECT id FROM fiber_splitters WHERE feeder_id=?)').run(id);
      db.prepare('DELETE FROM fiber_splitters WHERE feeder_id=?').run(id);
      db.prepare('DELETE FROM fiber_cores WHERE feeder_id=?').run(id);
      db.prepare('DELETE FROM fiber_nodes WHERE feeder_id=?').run(id);
      db.prepare('DELETE FROM fiber_changelog WHERE feeder_id=?').run(id);
      db.prepare('DELETE FROM fiber_feeders WHERE id=?').run(id);
    })();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// SHOW LEDGER — full state
router.get('/feeders/:id(\\d+)/ledger', (req, res) => {
  try {
    const f = getFeeder(req.params.id); if (!f) return res.status(404).json({ error: 'Feeder not found' });
    const cores = db.prepare('SELECT * FROM fiber_cores WHERE feeder_id=? ORDER BY global_core').all(f.id);
    const nodes = db.prepare('SELECT * FROM fiber_nodes WHERE feeder_id=? ORDER BY id').all(f.id);
    const splitters = db.prepare('SELECT * FROM fiber_splitters WHERE feeder_id=? ORDER BY id').all(f.id).map(s => {
      const ports = db.prepare('SELECT status, COUNT(*) c FROM fiber_ports WHERE splitter_id=? GROUP BY status').all(s.id);
      const g = k => (ports.find(p => p.status === k) || {}).c || 0;
      return { ...s, used: g('used'), available: g('available'), reserved: g('reserved'), faulty: g('faulty') };
    });
    const changelog = db.prepare('SELECT * FROM fiber_changelog WHERE feeder_id=? ORDER BY id DESC LIMIT 100').all(f.id);
    const withLabel = cores.map(c => ({ ...c, cable_label: label(f, c) }));
    res.json({ feeder: f, status: statusOf(f), cores: withLabel, nodes, splitters, changelog, tia: TIA });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// SHOW DARK FIBER
router.get('/feeders/:id(\\d+)/dark', (req, res) => {
  try {
    const rows = db.prepare("SELECT global_core, tube_no, tube_color, core_color FROM fiber_cores WHERE feeder_id=? AND status='DARK' ORDER BY global_core").all(req.params.id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Nodes ─────────────────────────────────────────────────────────────────────
router.post('/feeders/:id(\\d+)/nodes', (req, res) => {
  try {
    const f = getFeeder(req.params.id); if (!f) return res.status(404).json({ error: 'Feeder not found' });
    const { label: lbl, type, location, parent } = req.body || {};
    if (!lbl || !NODE_TYPES.includes(type)) return res.status(400).json({ error: 'Valid label and type required (' + NODE_TYPES.join('/') + ')' });
    const r = db.prepare('INSERT INTO fiber_nodes (feeder_id,label,type,location,parent) VALUES (?,?,?,?,?)')
      .run(f.id, lbl, type, location || null, parent || null);
    logChange(f.id, 'ADD ' + type.toUpperCase(), null, lbl, 'Node added');
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/nodes/:id(\\d+)', (req, res) => {
  try { const nd = db.prepare('SELECT * FROM fiber_nodes WHERE id=?').get(req.params.id);
    db.prepare('DELETE FROM fiber_nodes WHERE id=?').run(req.params.id);
    if (nd) logChange(nd.feeder_id, 'REMOVE NODE', null, nd.label, 'Node removed');
    res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Splitters ─────────────────────────────────────────────────────────────────
// ADD SPLITTER — consumes one core as SPLITTER_INPUT, creates its ports
router.post('/feeders/:id(\\d+)/splitters', (req, res) => {
  try {
    const f = getFeeder(req.params.id); if (!f) return res.status(404).json({ error: 'Feeder not found' });
    const { label: lbl, location, ratio, input_core, node } = req.body || {};
    if (!lbl) return res.status(400).json({ error: 'Splitter label required' });
    if (!RATIOS[ratio]) return res.status(400).json({ error: 'Ratio must be one of ' + Object.keys(RATIOS).join(', ') });
    const ports = RATIOS[ratio];
    let core = null;
    if (input_core != null && input_core !== '') {
      core = db.prepare('SELECT * FROM fiber_cores WHERE feeder_id=? AND global_core=?').get(f.id, +input_core);
      if (!core) return res.status(404).json({ error: 'Core #' + input_core + ' not found' });
      if (core.status !== 'DARK') return res.status(409).json({ error: `Core #${input_core} is ${core.status} — cannot use as splitter input (splice conflict)` });
    }
    const r = db.prepare('INSERT INTO fiber_splitters (feeder_id,label,location,ratio,input_core,total_ports,node) VALUES (?,?,?,?,?,?,?)')
      .run(f.id, lbl, location || null, ratio, core ? +input_core : null, ports, node || null);
    const sid = r.lastInsertRowid;
    const pins = db.prepare('INSERT INTO fiber_ports (splitter_id,port_no,status) VALUES (?,?,?)');
    db.transaction(() => { for (let p = 1; p <= ports; p++) pins.run(sid, p, 'available'); })();
    if (core) db.prepare("UPDATE fiber_cores SET status='SPLITTER_INPUT', connected_node=?, splitter_id=?, remarks=? WHERE id=?")
      .run(lbl, sid, ratio + ' splitter input', core.id);
    logChange(f.id, 'ADD SPLITTER', core ? '' + input_core : null, lbl, `${ratio} splitter, ${ports} ports`);
    res.json({ id: sid, ports });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// REMOVE SPLITTER — frees its input core and deletes ports
router.delete('/splitters/:id(\\d+)', (req, res) => {
  try {
    const s = db.prepare('SELECT * FROM fiber_splitters WHERE id=?').get(req.params.id);
    if (!s) return res.status(404).json({ error: 'Splitter not found' });
    const used = db.prepare("SELECT COUNT(*) c FROM fiber_ports WHERE splitter_id=? AND status='used'").get(s.id).c;
    if (used) return res.status(409).json({ error: `Splitter has ${used} live customer(s). Disconnect them first.` });
    db.transaction(() => {
      db.prepare('DELETE FROM fiber_ports WHERE splitter_id=?').run(s.id);
      db.prepare("UPDATE fiber_cores SET status='DARK', connected_node=NULL, splitter_id=NULL, remarks=NULL WHERE splitter_id=?").run(s.id);
      db.prepare('DELETE FROM fiber_splitters WHERE id=?').run(s.id);
    })();
    logChange(s.feeder_id, 'REMOVE SPLITTER', s.input_core, s.label, 'Splitter removed, input core freed');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Customers ─────────────────────────────────────────────────────────────────
// CONNECT CUSTOMER — take a splitter output port, or a direct dark core
router.post('/feeders/:id(\\d+)/connect', (req, res) => {
  try {
    const f = getFeeder(req.params.id); if (!f) return res.status(404).json({ error: 'Feeder not found' });
    const { customer_name, splitter_id, core, nap } = req.body || {};
    if (!customer_name) return res.status(400).json({ error: 'customer_name required' });
    // create the customer node
    const cn = db.prepare('INSERT INTO fiber_nodes (feeder_id,label,type,location,parent) VALUES (?,?,?,?,?)')
      .run(f.id, customer_name, 'Customer', null, nap || null);
    if (splitter_id) {
      const port = db.prepare("SELECT * FROM fiber_ports WHERE splitter_id=? AND status='available' ORDER BY port_no LIMIT 1").get(splitter_id);
      if (!port) return res.status(409).json({ error: 'No available ports on that splitter' });
      db.prepare("UPDATE fiber_ports SET status='used', connected_node=? WHERE id=?").run(customer_name, port.id);
      const s = db.prepare('SELECT label FROM fiber_splitters WHERE id=?').get(splitter_id);
      logChange(f.id, 'CONNECT CUSTOMER', null, customer_name, `Port ${port.port_no} on splitter ${s ? s.label : splitter_id}`);
      return res.json({ node_id: cn.lastInsertRowid, splitter_port: port.port_no });
    }
    // direct core allocation
    let target;
    if (core != null && core !== '') {
      target = db.prepare('SELECT * FROM fiber_cores WHERE feeder_id=? AND global_core=?').get(f.id, +core);
      if (!target) return res.status(404).json({ error: 'Core #' + core + ' not found' });
      if (target.status !== 'DARK') return res.status(409).json({ error: `Core #${core} is ${target.status} — conflict` });
    } else {
      target = db.prepare("SELECT * FROM fiber_cores WHERE feeder_id=? AND status='DARK' ORDER BY global_core LIMIT 1").get(f.id);
      if (!target) return res.status(409).json({ error: 'No dark cores available' });
    }
    db.prepare("UPDATE fiber_cores SET status='LIT', connected_node=?, remarks=? WHERE id=?").run(customer_name, 'Direct customer', target.id);
    logChange(f.id, 'CONNECT CUSTOMER', '' + target.global_core, customer_name, `Direct on core #${target.global_core}`);
    res.json({ node_id: cn.lastInsertRowid, core: target.global_core });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DISCONNECT CUSTOMER — free port or core
router.post('/feeders/:id(\\d+)/disconnect', (req, res) => {
  try {
    const f = getFeeder(req.params.id); if (!f) return res.status(404).json({ error: 'Feeder not found' });
    const { customer_name } = req.body || {};
    if (!customer_name) return res.status(400).json({ error: 'customer_name required' });
    const port = db.prepare("SELECT * FROM fiber_ports WHERE connected_node=? AND status='used'").get(customer_name);
    if (port) db.prepare("UPDATE fiber_ports SET status='available', connected_node=NULL WHERE id=?").run(port.id);
    db.prepare("UPDATE fiber_cores SET status='DARK', connected_node=NULL, remarks=NULL WHERE feeder_id=? AND connected_node=? AND status='LIT'").run(f.id, customer_name);
    db.prepare("DELETE FROM fiber_nodes WHERE feeder_id=? AND type='Customer' AND label=?").run(f.id, customer_name);
    logChange(f.id, 'DISCONNECT CUSTOMER', null, customer_name, 'Freed port/core');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Core status: reserve / faulty / restore ───────────────────────────────────
function setCore(feederId, coreNo, newStatus, remark, res, allowFrom) {
  const f = getFeeder(feederId); if (!f) return res.status(404).json({ error: 'Feeder not found' });
  const c = db.prepare('SELECT * FROM fiber_cores WHERE feeder_id=? AND global_core=?').get(feederId, coreNo);
  if (!c) return res.status(404).json({ error: 'Core not found' });
  if (allowFrom && !allowFrom.includes(c.status)) return res.status(409).json({ error: `Core #${coreNo} is ${c.status}; expected ${allowFrom.join('/')}` });
  db.prepare('UPDATE fiber_cores SET status=?, remarks=? WHERE id=?').run(newStatus, remark || c.remarks, c.id);
  logChange(feederId, newStatus === 'DARK' ? 'RESTORE CORE' : newStatus === 'FAULTY' ? 'MARK CORE FAULTY' : 'RESERVE CORE', '' + coreNo, null, `Core #${coreNo} → ${newStatus}`);
  res.json({ ok: true });
}
router.post('/feeders/:id(\\d+)/cores/:core(\\d+)/reserve', (req, res) => setCore(req.params.id, +req.params.core, 'RESERVED', 'Reserved', res, ['DARK']));
router.post('/feeders/:id(\\d+)/cores/:core(\\d+)/faulty',  (req, res) => setCore(req.params.id, +req.params.core, 'FAULTY', (req.body && req.body.remark) || 'Faulty', res, null));
router.post('/feeders/:id(\\d+)/cores/:core(\\d+)/restore', (req, res) => setCore(req.params.id, +req.params.core, 'DARK', null, res, ['RESERVED', 'FAULTY']));

// EDIT CORES (single or bulk) — set connected_node / splice_tray / remarks / status
// on one or many cores at once. Only the fields present in the body are changed.
router.post('/feeders/:id(\\d+)/cores/edit', (req, res) => {
  try {
    const f = getFeeder(req.params.id); if (!f) return res.status(404).json({ error: 'Feeder not found' });
    const b = req.body || {};
    const cores = Array.isArray(b.cores) ? b.cores.map(Number).filter(n => n > 0) : [];
    if (!cores.length) return res.status(400).json({ error: 'No cores selected' });
    const sets = [], base = [];
    if ('connected_node' in b) { sets.push('connected_node=?'); base.push(b.connected_node === '' ? null : b.connected_node); }
    if ('splitter_port' in b)  { sets.push('splitter_port=?');  base.push(b.splitter_port === '' ? null : b.splitter_port); }
    if ('splice_tray' in b)    { sets.push('splice_tray=?');    base.push(b.splice_tray === '' ? null : b.splice_tray); }
    if ('remarks' in b)        { sets.push('remarks=?');        base.push(b.remarks === '' ? null : b.remarks); }
    if (b.status)              { sets.push('status=?');         base.push(b.status); }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    let updated = 0;
    db.transaction(() => {
      const stmt = db.prepare(`UPDATE fiber_cores SET ${sets.join(', ')} WHERE feeder_id=? AND global_core=?`);
      for (const gc of cores) updated += stmt.run(...base, f.id, gc).changes;
    })();
    logChange(f.id, 'EDIT CORES', cores.join(','), b.connected_node || null, `Updated ${updated} core(s)`);
    res.json({ ok: true, updated });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// EXPORT REPORT — CSV of the core ledger
router.get('/feeders/:id(\\d+)/export.csv', (req, res) => {
  try {
    const f = getFeeder(req.params.id); if (!f) return res.status(404).send('Feeder not found');
    const cores = db.prepare('SELECT * FROM fiber_cores WHERE feeder_id=? ORDER BY global_core').all(f.id);
    const head = ['Tube#', 'Tube Color', 'Core Color', 'Global Core#', 'Status', 'Connected Node', 'Splitter Port', 'Splice Tray', 'Cable Label', 'Remarks'];
    const rows = cores.map(c => [c.tube_no, c.tube_color, c.core_color, c.global_core, c.status,
      c.connected_node || '', c.splitter_port || '', c.splice_tray || '', label(f, c), c.remarks || '']);
    const csv = [head, ...rows].map(r => r.map(v => '"' + String(v).replace(/"/g, '""') + '"').join(',')).join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${f.name}-fiber-ledger.csv"`);
    res.send(csv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
