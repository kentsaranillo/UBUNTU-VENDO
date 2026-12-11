'use strict';
/**
 * FTTH topology designer — persisted network designs.
 * Stores each design as a JSON blob (nodes + edges + canvas meta). The visual
 * editor and the optical/BOM/capacity auto-calculation live in the frontend
 * (public/topology.html); this route just persists and lists designs, and can
 * optionally seed nodes from existing network_assets (poles / NAP boxes).
 */
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');

db.exec(`
  CREATE TABLE IF NOT EXISTS network_topologies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    notes TEXT,
    data TEXT NOT NULL DEFAULT '{"nodes":[],"edges":[]}',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  );
`);

function parse(row) {
  if (!row) return row;
  let d;
  try { d = JSON.parse(row.data || '{}'); } catch { d = { nodes: [], edges: [] }; }
  return { ...row, data: d };
}

// List (metadata only — keeps payload small)
router.get('/', (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, name, notes, created_at, updated_at,
      LENGTH(data) AS bytes, json_extract(data, '$.meta.kind') AS kind FROM network_topologies ORDER BY updated_at DESC`).all();
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Full design
router.get('/:id(\\d+)', (req, res) => {
  try {
    const row = db.prepare('SELECT * FROM network_topologies WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json(parse(row));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function normData(data) {
  const d = (data && typeof data === 'object') ? data : {};
  return JSON.stringify({ nodes: Array.isArray(d.nodes) ? d.nodes : [],
                          edges: Array.isArray(d.edges) ? d.edges : [],
                          meta: d.meta || {} });
}

router.post('/', (req, res) => {
  try {
    const { name, notes, data } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Name required' });
    const r = db.prepare('INSERT INTO network_topologies (name, notes, data) VALUES (?,?,?)')
      .run(String(name).trim(), notes || null, normData(data));
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id(\\d+)', (req, res) => {
  try {
    const { name, notes, data } = req.body || {};
    const cur = db.prepare('SELECT * FROM network_topologies WHERE id=?').get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Not found' });
    db.prepare(`UPDATE network_topologies SET name=?, notes=?, data=?,
      updated_at=datetime('now','localtime') WHERE id=?`).run(
      name != null ? String(name).trim() : cur.name,
      notes != null ? notes : cur.notes,
      data != null ? normData(data) : cur.data,
      req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id(\\d+)', (req, res) => {
  try { db.prepare('DELETE FROM network_topologies WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Seed helper: existing NAP/pole assets as candidate nodes (for "import from map")
router.get('/assets/seed', (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, type, label, gps_lat, gps_lng, capacity, used
      FROM network_assets WHERE type IN ('nap','splitter','cabinet','odf','pole') ORDER BY type, label`).all();
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── FTTH logical SCHEMATIC designs (free-form editor) ──────────────────────────
// Distinct from network_topologies (map-based). Stores a JSON diagram of nodes +
// links drawn on a blank canvas.
db.exec(`
  CREATE TABLE IF NOT EXISTS topology_schematics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    notes TEXT,
    data TEXT NOT NULL DEFAULT '{"nodes":[],"links":[]}',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  );
`);
function normSchematic(data) {
  const d = (data && typeof data === 'object') ? data : {};
  return JSON.stringify({ nodes: Array.isArray(d.nodes) ? d.nodes : [],
                          links: Array.isArray(d.links) ? d.links : [],
                          meta: d.meta || {} });
}
router.get('/schematics', (req, res) => {
  try {
    res.json(db.prepare(`SELECT id, name, notes, created_at, updated_at, LENGTH(data) AS bytes
      FROM topology_schematics ORDER BY updated_at DESC`).all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/schematics/:id(\\d+)', (req, res) => {
  try {
    const row = db.prepare('SELECT * FROM topology_schematics WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json(parse(row));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/schematics', (req, res) => {
  try {
    const { name, notes, data } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Name required' });
    const r = db.prepare('INSERT INTO topology_schematics (name, notes, data) VALUES (?,?,?)')
      .run(String(name).trim(), notes || null, normSchematic(data));
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/schematics/:id(\\d+)', (req, res) => {
  try {
    const { name, notes, data } = req.body || {};
    const cur = db.prepare('SELECT * FROM topology_schematics WHERE id=?').get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Not found' });
    db.prepare(`UPDATE topology_schematics SET name=?, notes=?, data=?,
      updated_at=datetime('now','localtime') WHERE id=?`).run(
      name != null ? String(name).trim() : cur.name,
      notes != null ? notes : cur.notes,
      data != null ? normSchematic(data) : cur.data,
      req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/schematics/:id(\\d+)', (req, res) => {
  try { db.prepare('DELETE FROM topology_schematics WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
