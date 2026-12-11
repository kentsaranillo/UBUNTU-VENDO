'use strict';

const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const CORE_TABLES = ['users', 'access_groups', 'clients', 'invoices', 'payments', 'settings'];
const ID = /^[A-Za-z_][A-Za-z0-9_]*$/;

function quoteIdentifier(name) {
  if (!ID.test(String(name || ''))) throw new Error('Invalid database identifier: ' + name);
  return '"' + name + '"';
}

function schema(db) {
  const out = new Map();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  for (const { name } of tables) {
    if (!ID.test(name)) throw new Error('Unsupported table name in current database: ' + name);
    out.set(name, new Set(db.prepare('PRAGMA table_info(' + quoteIdentifier(name) + ')').all().map(c => c.name)));
  }
  return out;
}

function validateBackupData(db, backup) {
  if (!backup || typeof backup !== 'object' || Array.isArray(backup)) throw new Error('Backup must be a JSON object');
  if (backup.app !== 'MikroTik Billing') throw new Error('Backup belongs to a different application');
  if (!/^1\./.test(String(backup.version || ''))) throw new Error('Unsupported backup version');
  if (!backup.tables || typeof backup.tables !== 'object' || Array.isArray(backup.tables)) throw new Error('Backup tables are missing');

  const current = schema(db);
  const names = Object.keys(backup.tables);
  for (const required of CORE_TABLES) if (current.has(required) && !names.includes(required)) throw new Error('Backup is incomplete: missing ' + required);
  for (const name of names) {
    const allowed = current.get(name);
    if (!allowed) throw new Error('Backup contains unknown table: ' + name);
    const rows = backup.tables[name];
    if (!Array.isArray(rows)) throw new Error('Table ' + name + ' is not an array');
    let expected = null;
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Table ' + name + ' contains an invalid row');
      const cols = Object.keys(row).sort();
      for (const col of cols) if (!allowed.has(col)) throw new Error('Unknown column ' + name + '.' + col);
      const signature = cols.join('\u0000');
      if (expected == null) expected = signature;
      else if (signature !== expected) throw new Error('Table ' + name + ' has inconsistent row columns');
    }
  }
  return { names, current };
}

function restoreBackupData(db, backup) {
  const { names, current } = validateBackupData(db, backup);
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      // Restore is a complete snapshot: newer tables absent from an older backup
      // are emptied instead of retaining post-backup data.
      for (const name of [...current.keys()].reverse()) db.prepare('DELETE FROM ' + quoteIdentifier(name)).run();
      for (const name of names) {
        const rows = backup.tables[name];
        if (!rows.length) continue;
        const cols = Object.keys(rows[0]);
        const sql = 'INSERT INTO ' + quoteIdentifier(name) + ' (' + cols.map(quoteIdentifier).join(',') + ') VALUES (' + cols.map(() => '?').join(',') + ')';
        const stmt = db.prepare(sql);
        for (const row of rows) stmt.run(...cols.map(c => row[c]));
      }
      const violations = db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length) throw new Error('Foreign-key validation failed (' + violations.length + ' violation(s))');
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  return { tables: names.length, records: names.reduce((sum, name) => sum + backup.tables[name].length, 0) };
}

function validateSqliteFile(filename) {
  const fd = fs.openSync(filename, 'r');
  const header = Buffer.alloc(16);
  try { fs.readSync(fd, header, 0, header.length, 0); } finally { fs.closeSync(fd); }
  const magic = header.toString('utf8');
  if (!magic.startsWith('SQLite format 3')) throw new Error('Not a valid SQLite file');
  const candidate = new DatabaseSync(filename, { readOnly: true });
  try {
    const quick = candidate.prepare('PRAGMA quick_check').all();
    if (!quick.length || quick.some(r => String(r.quick_check || Object.values(r)[0]).toLowerCase() !== 'ok'))
      throw new Error('SQLite integrity check failed');
    const tables = new Set(candidate.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    for (const required of CORE_TABLES) if (!tables.has(required)) throw new Error('Database is incomplete: missing ' + required);
    const fk = candidate.prepare('PRAGMA foreign_key_check').all();
    if (fk.length) throw new Error('Database has ' + fk.length + ' foreign-key violation(s)');
  } finally { candidate.close(); }
  return true;
}

module.exports = { quoteIdentifier, validateBackupData, restoreBackupData, validateSqliteFile, CORE_TABLES };
