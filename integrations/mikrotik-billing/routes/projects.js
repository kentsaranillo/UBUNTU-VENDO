'use strict';
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');

const n = v => (v == null || v === '') ? null : v;
const f2 = v => parseFloat((v || 0).toFixed(2));

// ── DB Migrations ─────────────────────────────────────────────────────────────
(function migrate() {
  db.prepare(`CREATE TABLE IF NOT EXISTS projects (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT NOT NULL,
    type         TEXT NOT NULL DEFAULT 'project',
    description  TEXT,
    location     TEXT,
    client_id    INTEGER,
    ticket_id    INTEGER,
    status       TEXT NOT NULL DEFAULT 'active',
    budget       REAL DEFAULT 0,
    start_date   TEXT,
    end_date     TEXT,
    completed_at TEXT,
    created_by   TEXT,
    notes        TEXT,
    created_at   TEXT DEFAULT (datetime('now')),
    updated_at   TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(client_id) REFERENCES clients(id)
  )`).run();

  db.prepare(`CREATE TABLE IF NOT EXISTS project_materials (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id    INTEGER NOT NULL,
    item_id       INTEGER NOT NULL,
    qty_requested REAL NOT NULL DEFAULT 0,
    qty_issued    REAL DEFAULT 0,
    qty_returned  REAL DEFAULT 0,
    qty_consumed  REAL DEFAULT 0,
    unit_cost     REAL DEFAULT 0,
    notes         TEXT,
    issued_by     TEXT,
    issued_at     TEXT,
    status        TEXT DEFAULT 'pending',
    created_at    TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
    FOREIGN KEY(item_id) REFERENCES inventory(id)
  )`).run();
})();

// ── Helpers ───────────────────────────────────────────────────────────────────
function getProject(id) {
  const p = db.prepare(`
    SELECT p.*, c.name as client_name, c.address as client_address
    FROM projects p
    LEFT JOIN clients c ON p.client_id = c.id
    WHERE p.id = ?
  `).get(id);
  if (!p) return null;

  const materials = db.prepare(`
    SELECT pm.*, i.name as item_name, i.unit, i.sku,
           (pm.qty_issued - pm.qty_returned - pm.qty_consumed) as qty_on_site,
           (pm.qty_issued * pm.unit_cost) as total_issued_value,
           (pm.qty_consumed * pm.unit_cost) as total_consumed_value
    FROM project_materials pm
    JOIN inventory i ON pm.item_id = i.id
    WHERE pm.project_id = ?
    ORDER BY pm.created_at ASC
  `).all(id);

  const totalCost     = f2(materials.reduce((s, m) => s + (m.qty_consumed  * m.unit_cost), 0));
  const totalIssued   = f2(materials.reduce((s, m) => s + (m.qty_issued    * m.unit_cost), 0));
  const totalReturned = f2(materials.reduce((s, m) => s + (m.qty_returned  * m.unit_cost), 0));
  const totalOnSite   = f2(materials.reduce((s, m) => s + ((m.qty_issued - m.qty_returned - m.qty_consumed) * m.unit_cost), 0));

  return { ...p, materials, totalCost, totalIssued, totalReturned, totalOnSite };
}

// ── GET /projects/stats ───────────────────────────────────────────────────────
router.get('/stats', (req, res) => {
  try {
    const total    = db.prepare("SELECT COUNT(*) as c FROM projects").get().c;
    const active   = db.prepare("SELECT COUNT(*) as c FROM projects WHERE status='active'").get().c;
    const completed= db.prepare("SELECT COUNT(*) as c FROM projects WHERE status='completed'").get().c;
    const totalCost= db.prepare(`
      SELECT COALESCE(SUM(pm.qty_consumed * pm.unit_cost),0) as v
      FROM project_materials pm
    `).get().v;
    const onSite   = db.prepare(`
      SELECT COALESCE(SUM((pm.qty_issued - pm.qty_returned - pm.qty_consumed) * pm.unit_cost),0) as v
      FROM project_materials pm
    `).get().v;
    res.json({ total, active, completed, totalCost: f2(totalCost), totalOnSite: f2(onSite) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── GET /projects — list all ──────────────────────────────────────────────────
router.get('/', (req, res) => {
  try {
    const { status, type, client_id } = req.query;
    let q = `
      SELECT p.*, c.name as client_name,
        (SELECT COUNT(*) FROM project_materials pm WHERE pm.project_id = p.id) as material_count,
        (SELECT COALESCE(SUM(pm.qty_consumed * pm.unit_cost),0) FROM project_materials pm WHERE pm.project_id = p.id) as total_cost,
        (SELECT COALESCE(SUM((pm.qty_issued - pm.qty_returned - pm.qty_consumed) * pm.unit_cost),0) FROM project_materials pm WHERE pm.project_id = p.id) as on_site_value
      FROM projects p
      LEFT JOIN clients c ON p.client_id = c.id
      WHERE 1=1`;
    const params = [];
    if (status)    { q += ' AND p.status=?';    params.push(status); }
    if (type)      { q += ' AND p.type=?';      params.push(type); }
    if (client_id) { q += ' AND p.client_id=?'; params.push(client_id); }
    q += ' ORDER BY p.created_at DESC';
    res.json(db.prepare(q).all(...params));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── POST /projects — create ───────────────────────────────────────────────────
router.post('/', (req, res) => {
  try {
    const { name, type, description, location, client_id, ticket_id,
            budget, start_date, end_date, created_by, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'Name is required' });
    const r = db.prepare(`
      INSERT INTO projects (name,type,description,location,client_id,ticket_id,
        budget,start_date,end_date,created_by,notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).run(name, n(type)||'project', n(description), n(location),
           n(client_id), n(ticket_id), budget||0, n(start_date), n(end_date),
           n(created_by), n(notes));
    res.json({ id: r.lastInsertRowid, ...getProject(r.lastInsertRowid) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── GET /projects/:id ─────────────────────────────────────────────────────────
router.get('/:id', (req, res) => {
  try {
    const p = getProject(req.params.id);
    if (!p) return res.status(404).json({ error: 'Not found' });
    res.json(p);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /projects/:id — update ────────────────────────────────────────────────
router.put('/:id', (req, res) => {
  try {
    const { name, type, description, location, client_id, ticket_id,
            status, budget, start_date, end_date, notes } = req.body;
    db.prepare(`
      UPDATE projects SET name=?,type=?,description=?,location=?,client_id=?,
        ticket_id=?,status=?,budget=?,start_date=?,end_date=?,notes=?,
        updated_at=datetime('now')
      WHERE id=?
    `).run(name, n(type)||'project', n(description), n(location), n(client_id),
           n(ticket_id), n(status)||'active', budget||0, n(start_date),
           n(end_date), n(notes), req.params.id);
    res.json(getProject(req.params.id));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /projects/:id ──────────────────────────────────────────────────────
router.delete('/:id', (req, res) => {
  try {
    // Block deletion if any materials have been issued and not returned
    const issued = db.prepare(`
      SELECT COALESCE(SUM(qty_issued - qty_returned - qty_consumed),0) as remaining
      FROM project_materials WHERE project_id=?
    `).get(req.params.id).remaining;
    if (issued > 0) return res.status(400).json({
      error: 'Cannot delete: materials still on site. Return or consume them first.'
    });
    db.prepare('DELETE FROM project_materials WHERE project_id=?').run(req.params.id);
    db.prepare('DELETE FROM projects WHERE id=?').run(req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── POST /projects/:id/materials — add material line ──────────────────────────
router.post('/:id/materials', (req, res) => {
  try {
    const { item_id, qty_requested, notes } = req.body;
    if (!item_id || !qty_requested) return res.status(400).json({ error: 'item_id and qty_requested required' });
    const item = db.prepare('SELECT * FROM inventory WHERE id=?').get(item_id);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    const r = db.prepare(`
      INSERT INTO project_materials (project_id, item_id, qty_requested, unit_cost, notes)
      VALUES (?,?,?,?,?)
    `).run(req.params.id, item_id, qty_requested, item.unit_cost||0, n(notes));
    res.json({ id: r.lastInsertRowid });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /projects/:id/materials/:mid/issue — issue qty from warehouse ─────────
router.put('/:id/materials/:mid/issue', (req, res) => {
  try {
    const { qty, issued_by } = req.body;
    const q = parseFloat(qty);
    if (!q || q <= 0) return res.status(400).json({ error: 'Invalid quantity' });

    const mat = db.prepare('SELECT * FROM project_materials WHERE id=? AND project_id=?')
                  .get(req.params.mid, req.params.id);
    if (!mat) return res.status(404).json({ error: 'Material line not found' });

    const item = db.prepare('SELECT * FROM inventory WHERE id=?').get(mat.item_id);
    if (!item) return res.status(404).json({ error: 'Inventory item not found' });
    if (item.quantity < q) return res.status(400).json({
      error: `Insufficient stock. Available: ${item.quantity} ${item.unit||'pcs'}`
    });

    const totalNeedToIssue = mat.qty_issued + q;
    if (totalNeedToIssue > mat.qty_requested) return res.status(400).json({
      error: `Exceeds requested quantity (${mat.qty_requested}). Already issued: ${mat.qty_issued}`
    });

    // Deduct from warehouse
    db.prepare('UPDATE inventory SET quantity=quantity-? WHERE id=?').run(q, mat.item_id);
    // Log the transaction
    db.prepare(`INSERT INTO inventory_transactions
      (item_id,type,movement_type,quantity,unit_cost,notes,conducted_by)
      VALUES (?,?,?,?,?,?,?)
    `).run(mat.item_id, 'out', 'issue', q, item.unit_cost||0,
           `Project #${req.params.id} issue`, issued_by||'System');
    // Update material line
    const newStatus = (mat.qty_issued + q) >= mat.qty_requested ? 'issued' : 'partial';
    db.prepare(`
      UPDATE project_materials SET qty_issued=qty_issued+?, unit_cost=?,
        issued_by=?, issued_at=datetime('now'), status=? WHERE id=?
    `).run(q, item.unit_cost||0, n(issued_by), newStatus, req.params.mid);

    res.json(getProject(req.params.id));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /projects/:id/materials/:mid/return — return qty to warehouse ─────────
router.put('/:id/materials/:mid/return', (req, res) => {
  try {
    const { qty, notes } = req.body;
    const q = parseFloat(qty);
    if (!q || q <= 0) return res.status(400).json({ error: 'Invalid quantity' });

    const mat = db.prepare('SELECT * FROM project_materials WHERE id=? AND project_id=?')
                  .get(req.params.mid, req.params.id);
    if (!mat) return res.status(404).json({ error: 'Material line not found' });

    const onSite = mat.qty_issued - mat.qty_returned - mat.qty_consumed;
    if (q > onSite) return res.status(400).json({
      error: `Cannot return more than on-site quantity (${onSite})`
    });

    // Return to warehouse
    db.prepare('UPDATE inventory SET quantity=quantity+? WHERE id=?').run(q, mat.item_id);
    db.prepare(`INSERT INTO inventory_transactions
      (item_id,type,movement_type,quantity,unit_cost,notes,conducted_by)
      VALUES (?,?,?,?,?,?,?)
    `).run(mat.item_id, 'in', 'return', q, mat.unit_cost||0,
           `Return from Project #${req.params.id}. ${notes||''}`, 'System');

    const newOnSite = onSite - q;
    const newStatus = newOnSite <= 0 ? 'returned' : 'partial_return';
    db.prepare(`
      UPDATE project_materials SET qty_returned=qty_returned+?, status=? WHERE id=?
    `).run(q, newStatus, req.params.mid);

    res.json(getProject(req.params.id));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /projects/:id/materials/:mid/consume — mark as permanently consumed ───
router.put('/:id/materials/:mid/consume', (req, res) => {
  try {
    const { qty, notes } = req.body;
    const q = parseFloat(qty);
    if (!q || q <= 0) return res.status(400).json({ error: 'Invalid quantity' });

    const mat = db.prepare('SELECT * FROM project_materials WHERE id=? AND project_id=?')
                  .get(req.params.mid, req.params.id);
    if (!mat) return res.status(404).json({ error: 'Material line not found' });

    const onSite = mat.qty_issued - mat.qty_returned - mat.qty_consumed;
    if (q > onSite) return res.status(400).json({
      error: `Cannot consume more than on-site quantity (${onSite})`
    });

    const newOnSite = onSite - q;
    const newStatus = newOnSite <= 0 ? 'consumed' : 'partial_return';
    db.prepare(`
      UPDATE project_materials SET qty_consumed=qty_consumed+?, status=?, notes=? WHERE id=?
    `).run(q, newStatus, n(notes) || mat.notes, req.params.mid);

    res.json(getProject(req.params.id));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /projects/:id/materials/:mid — remove a material line ──────────────
router.delete('/:id/materials/:mid', (req, res) => {
  try {
    const mat = db.prepare('SELECT * FROM project_materials WHERE id=? AND project_id=?')
                  .get(req.params.mid, req.params.id);
    if (!mat) return res.status(404).json({ error: 'Not found' });
    if (mat.qty_issued > 0) return res.status(400).json({
      error: 'Cannot remove: materials already issued. Return them first.'
    });
    db.prepare('DELETE FROM project_materials WHERE id=?').run(req.params.mid);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /projects/:id/complete — complete project ─────────────────────────────
router.put('/:id/complete', (req, res) => {
  try {
    // Auto-consume all on-site materials
    const mats = db.prepare(`
      SELECT * FROM project_materials WHERE project_id=? AND qty_issued > qty_returned + qty_consumed
    `).all(req.params.id);

    const consumeFn = db.transaction(() => {
      for (const mat of mats) {
        const onSite = mat.qty_issued - mat.qty_returned - mat.qty_consumed;
        if (onSite > 0) {
          db.prepare(`UPDATE project_materials SET qty_consumed=qty_consumed+?, status='consumed' WHERE id=?`)
            .run(onSite, mat.id);
        }
      }
      db.prepare(`UPDATE projects SET status='completed', completed_at=datetime('now'),
        updated_at=datetime('now') WHERE id=?`).run(req.params.id);
    });
    consumeFn();
    res.json(getProject(req.params.id));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /projects/:id/cancel — cancel and return all materials ────────────────
router.put('/:id/cancel', (req, res) => {
  try {
    const mats = db.prepare(`
      SELECT * FROM project_materials WHERE project_id=? AND qty_issued > qty_returned + qty_consumed
    `).all(req.params.id);

    const cancelFn = db.transaction(() => {
      for (const mat of mats) {
        const onSite = mat.qty_issued - mat.qty_returned - mat.qty_consumed;
        if (onSite > 0) {
          // Return all on-site materials to warehouse
          db.prepare('UPDATE inventory SET quantity=quantity+? WHERE id=?').run(onSite, mat.item_id);
          db.prepare(`INSERT INTO inventory_transactions
            (item_id,type,movement_type,quantity,unit_cost,notes,conducted_by)
            VALUES (?,?,?,?,?,?,?)
          `).run(mat.item_id,'in','return',onSite,mat.unit_cost||0,
                 `Project #${req.params.id} cancelled — auto return`,'System');
          db.prepare(`UPDATE project_materials SET qty_returned=qty_returned+?, status='returned' WHERE id=?`)
            .run(onSite, mat.id);
        }
      }
      db.prepare(`UPDATE projects SET status='cancelled', updated_at=datetime('now') WHERE id=?`)
        .run(req.params.id);
    });
    cancelFn();
    res.json(getProject(req.params.id));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
