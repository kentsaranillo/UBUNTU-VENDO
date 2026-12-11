'use strict';
/**
 * Initialize a fresh, CLEAN database for a new deployment.
 * - Creates the full schema (all CREATE TABLE IF NOT EXISTS run on require).
 * - Seeds only what a blank system needs: the default admin user and the
 *   default access groups. NO sample clients/invoices/payments/etc.
 * - Verifies the result is clean and prints a summary.
 *
 * Usage:
 *   node scripts/init-db.js           # create schema only if the DB is missing/empty (safe)
 *   node scripts/init-db.js --fresh   # DELETE the existing DB first, then create a clean one
 */
const fs   = require('fs');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'db', 'billing.db');
const FRESH   = process.argv.includes('--fresh');

// Load .env if present (so DB_PATH etc. are honoured)
try { require('../lib/env').loadEnv(); } catch (_) {}

if (FRESH) {
  for (const ext of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(DB_PATH + ext); } catch (_) {}
  }
  console.log('[init-db] Removed any existing database (--fresh).');
}

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

// Requiring these builds the schema and seeds the admin user + access groups.
const db = require('../db/database');
require('../lib/auth');            // seeds default admin (admin / admin123)
try { require('../lib/access'); } catch (_) {}   // seeds admin/accounting/support groups

const count = t => { try { return db.prepare('SELECT COUNT(*) c FROM ' + t).get().c; } catch (_) { return 'n/a'; } };

// These MUST be empty on a clean install
const sampleTables = ['clients', 'invoices', 'payments', 'pos_sales', 'vendo_sessions', 'tickets', 'inventory'];
const dirty = sampleTables.filter(t => { const c = count(t); return typeof c === 'number' && c > 0; });

console.log('');
console.log('  Database ready:', DB_PATH);
console.log('  ---------------------------------------------');
console.log('  users          :', count('users'), '(default: admin / admin123)');
console.log('  access_groups  :', count('access_groups'));
console.log('  clients        :', count('clients'));
console.log('  invoices       :', count('invoices'));
console.log('  payments       :', count('payments'));
console.log('  inventory      :', count('inventory'));
console.log('  ---------------------------------------------');

if (dirty.length) {
  console.warn('  ⚠  These tables already contain data:', dirty.join(', '));
  console.warn('     This is NOT a clean database. Run  node scripts/init-db.js --fresh  to wipe it.');
} else {
  console.log('  ✅ Clean database — no sample data.');
}
console.log('  🔐 Log in as  admin / admin123  and change the password immediately.');
console.log('');
process.exit(0);
