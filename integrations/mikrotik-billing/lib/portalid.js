'use strict';
/**
 * Random 6-digit portal login IDs for employees and investors/partners.
 * The ID is stored on the row (column `portal_id`), unique within its table,
 * and is used as the default portal username = password.
 */
const db = require('../db/database');

// Only these fixed, internal table names are ever interpolated — never user input.
const ALLOWED = new Set(['employees', 'partners', 'collection_agents']);

function assertTable(table) { if (!ALLOWED.has(table)) throw new Error('portalid: bad table ' + table); }

/** Generate a random 6-digit string (100000–999999) not already used in `table`. */
function gen(table) {
  assertTable(table);
  for (let i = 0; i < 60; i++) {
    const n = String(Math.floor(100000 + Math.random() * 900000));
    if (!db.prepare(`SELECT 1 FROM ${table} WHERE portal_id=?`).get(n)) return n;
  }
  return String(Date.now()).slice(-6); // extremely unlikely fallback
}

/** Add the `portal_id` column if it doesn't exist (idempotent). */
function ensureColumn(table) {
  assertTable(table);
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
    if (!cols.includes('portal_id')) db.prepare(`ALTER TABLE ${table} ADD COLUMN portal_id TEXT`).run();
  } catch (_) {}
}

/** Assign a unique portal_id to every row that lacks one. */
function backfill(table) {
  ensureColumn(table);
  try {
    const rows = db.prepare(`SELECT id FROM ${table} WHERE portal_id IS NULL OR portal_id=''`).all();
    for (const r of rows) db.prepare(`UPDATE ${table} SET portal_id=? WHERE id=?`).run(gen(table), r.id);
  } catch (_) {}
}

/** Return the row's portal_id, generating+persisting one if missing. */
function ensure(table, id) {
  ensureColumn(table);
  const row = db.prepare(`SELECT portal_id FROM ${table} WHERE id=?`).get(id);
  if (row && row.portal_id) return row.portal_id;
  const n = gen(table);
  db.prepare(`UPDATE ${table} SET portal_id=? WHERE id=?`).run(n, id);
  return n;
}

module.exports = { gen, ensureColumn, backfill, ensure };
