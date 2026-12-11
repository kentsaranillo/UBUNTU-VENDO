'use strict';

/*
 * Canonical inventory subledger valuation.
 *
 * `inventory.quantity` is the quantity still held across warehouses. Stock issued to a
 * technician or project is deducted from that column, but it remains company-owned until it
 * is used, lost, returned, or consumed. Comparing account 1200 to `inventory` alone therefore
 * reports custody transfers as accounting discrepancies.
 *
 * Keep this calculation in one place: the watchdog, ledger API, and true-up utility must all
 * reconcile the same population.
 */
const defaultDb = require('../db/database');

const round2 = value => Math.round((Number(value) || 0) * 100) / 100;

function technicianCustody(db) {
  try {
    return db.prepare(`
      WITH custody_moves AS (
        SELECT technician_id, item_id, SUM(quantity) qty
          FROM inventory_deployments
         WHERE technician_id IS NOT NULL AND status='issued'
         GROUP BY technician_id, item_id
        UNION ALL
        SELECT technician_id, item_id, -SUM(quantity) qty
          FROM ticket_materials
         WHERE technician_id IS NOT NULL AND item_id IS NOT NULL
         GROUP BY technician_id, item_id
        UNION ALL
        SELECT technician_id, item_id, -SUM(quantity) qty
          FROM inventory_transactions
         WHERE technician_id IS NOT NULL AND movement_type='repair' AND reference='FIELD-USE'
         GROUP BY technician_id, item_id
        UNION ALL
        SELECT technician_id, item_id, -SUM(quantity) qty
          FROM inventory_transactions
         WHERE technician_id IS NOT NULL AND movement_type IN ('lost','transfer-out')
         GROUP BY technician_id, item_id
        UNION ALL
        SELECT technician_id, item_id, SUM(quantity) qty
          FROM inventory_transactions
         WHERE technician_id IS NOT NULL AND movement_type='transfer-in'
         GROUP BY technician_id, item_id
      ), balances AS (
        SELECT technician_id, item_id, SUM(qty) quantity
          FROM custody_moves GROUP BY technician_id, item_id HAVING SUM(qty) > 0
      )
      SELECT b.technician_id, COALESCE(e.name,'Employee #'||b.technician_id) technician,
             b.item_id, i.name item, b.quantity, COALESCE(i.unit_cost,0) unit_cost,
             ROUND(b.quantity * COALESCE(i.unit_cost,0),2) value
        FROM balances b JOIN inventory i ON i.id=b.item_id
        LEFT JOIN employees e ON e.id=b.technician_id
       ORDER BY technician, item`).all();
  } catch (_) { return []; }
}

function projectCustody(db) {
  try {
    return db.prepare(`
      SELECT pm.project_id, COALESCE(p.name,'Project #'||pm.project_id) project,
             pm.item_id, i.name item,
             (COALESCE(pm.qty_issued,0)-COALESCE(pm.qty_returned,0)-COALESCE(pm.qty_consumed,0)) quantity,
             COALESCE(pm.unit_cost,i.unit_cost,0) unit_cost,
             ROUND((COALESCE(pm.qty_issued,0)-COALESCE(pm.qty_returned,0)-COALESCE(pm.qty_consumed,0))
                   * COALESCE(pm.unit_cost,i.unit_cost,0),2) value
        FROM project_materials pm JOIN inventory i ON i.id=pm.item_id
        LEFT JOIN projects p ON p.id=pm.project_id
       WHERE COALESCE(pm.qty_issued,0) > COALESCE(pm.qty_returned,0)+COALESCE(pm.qty_consumed,0)
       ORDER BY project, item`).all();
  } catch (_) { return []; }
}

function inventoryValuation(db = defaultDb) {
  const warehouse = round2((db.prepare(`SELECT COALESCE(SUM(quantity*COALESCE(unit_cost,0)),0) value
    FROM inventory WHERE COALESCE(quantity,0)>0`).get() || {}).value);
  const technicians = technicianCustody(db);
  const projects = projectCustody(db);
  const technician = round2(technicians.reduce((sum, row) => sum + Number(row.value || 0), 0));
  const project = round2(projects.reduce((sum, row) => sum + Number(row.value || 0), 0));
  return {
    warehouse,
    technician,
    project,
    total: round2(warehouse + technician + project),
    technicians,
    projects,
  };
}

module.exports = { inventoryValuation, technicianCustody, projectCustody };
