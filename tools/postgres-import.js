'use strict';
// Rehearsal importer. Creates a NEW schema; never replaces the live database.
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const { Client } = require('pg');
const fs = require('node:fs');
const quote = name => '"' + String(name).replaceAll('"', '""') + '"';
const identifier = name => {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(name) || name.startsWith('pg_') || name === 'public') throw new Error('Use a new, non-public schema name');
  return quote(name);
};
const {postgresDDL}=require('../postgres-schema');
function canonical(value) {
  if (typeof value === 'bigint') return value.toString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString('hex');
  return value === null ? null : String(value);
}
function digestRow(hash, row, columns) {
  hash.update(JSON.stringify(columns.map(c => canonical(row[c]))));
  hash.update('\n');
}
async function importSnapshot(source, target, schema) {
  const ns = identifier(schema);
  source.exec('BEGIN');
  let begun = false;
  try {
    if (source.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('Source integrity check failed');
    if (source.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Source contains broken foreign keys');
    const tables = source.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    for (const required of ['settings','zones','machines','rates','access_entitlements']) {
      if (!tables.some(t => t.name === required)) throw new Error(`Missing required source table: ${required}`);
    }
    if (source.prepare("SELECT name FROM sqlite_master WHERE type IN ('trigger','view')").all().length) throw new Error('Views/triggers require manual conversion');
    const ordered = [], pending = new Map(tables.map(t => [t.name,t]));
    while (pending.size) {
      let progress = false;
      for (const [name, table] of pending) {
        const refs = source.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all();
        if (refs.some(r => r.table !== name && pending.has(r.table))) continue;
        ordered.push(table); pending.delete(name); progress = true;
      }
      if (!progress) throw new Error('Cyclic table references need a manual schema migration');
    }
    await target.query('BEGIN'); begun = true;
    await target.query("SET LOCAL lock_timeout = '3s'");
    await target.query('CREATE SCHEMA ' + ns); // existing schema is an error
    await target.query('SET LOCAL search_path TO ' + ns + ', pg_catalog');
    const report = [];
    for (const table of ordered) {
      await target.query(postgresDDL(table.sql));
      const columns = source.prepare(`PRAGMA table_info(${quote(table.name)})`).all();
      const names = columns.map(c => c.name);
      let pk = columns.filter(c => c.pk).sort((a,b) => a.pk-b.pk).map(c => c.name);
      if (!pk.length) {
        const unique=source.prepare(`PRAGMA index_list(${quote(table.name)})`).all().find(i=>i.unique&&!i.partial);
        if(unique) pk=source.prepare(`PRAGMA index_info(${quote(unique.name)})`).all().map(c=>c.name);
      }
      if (!pk.length) throw new Error(`Table ${table.name} needs a primary key for verification`);
      if (source.prepare(`SELECT count(*) AS n FROM ${quote(table.name)} WHERE ${pk.map(n=>quote(n)+' IS NULL').join(' OR ')}`).get().n) throw new Error(`Nullable verification key: ${table.name}`);
      const ordering = pk.map(quote).join(',');
      const sql = `SELECT * FROM ${quote(table.name)} ORDER BY ${ordering}`;
      const expected = createHash('sha256'); let count = 0;
      const stmt = source.prepare(sql); stmt.setReadBigInts(true);
      // Bounded batches keep memory and PostgreSQL parameter counts bounded.
      let batch = [];
      async function flush() {
        if (!batch.length) return;
        const params = [];
        const values = batch.map(row => '(' + names.map(n => {
          params.push(typeof row[n] === 'bigint' ? row[n].toString() : row[n]);
          return '$' + params.length;
        }).join(',') + ')');
        await target.query(`INSERT INTO ${quote(table.name)} (${names.map(quote).join(',')}) VALUES ${values.join(',')}`, params);
        batch = [];
      }
      for (const row of stmt.iterate()) {
        digestRow(expected, row, names); count++; batch.push(row);
        if (batch.length >= Math.max(1, Math.min(100, Math.floor(60000/names.length)))) await flush();
      }
      await flush();
      const actual = createHash('sha256');
      // Use a server-side cursor so verification does not load large tables.
      await target.query('DECLARE verify_rows NO SCROLL CURSOR FOR ' + sql);
      let imported = 0;
      while (true) {
        const { rows } = await target.query('FETCH FORWARD 500 FROM verify_rows');
        if (!rows.length) break;
        for (const row of rows) { digestRow(actual,row,names); imported++; }
      }
      await target.query('CLOSE verify_rows');
      const checksum = expected.digest('hex');
      if (count !== imported || checksum !== actual.digest('hex')) throw new Error(`Data verification failed: ${table.name}`);
      // IDs explicitly imported into identity columns must advance sequences.
      if (/AUTOINCREMENT/i.test(table.sql)) {
        const col = columns.find(c => c.pk === 1);
        const sequence = await target.query('SELECT pg_get_serial_sequence($1,$2) AS name', [`${schema}.${quote(table.name)}`,col.name]);
        await target.query(`SELECT setval($1, GREATEST(COALESCE(MAX(${quote(col.name)}),0),1), COUNT(*)>0) FROM ${quote(table.name)}`, [sequence.rows[0].name]);
      }
      // SQLite NOCASE is used by admin usernames. Preserve ASCII case-folded
      // uniqueness; importer refuses other collations above.
      if (/\busername\b[^,]*COLLATE NOCASE/i.test(table.sql)) {
        await target.query(`CREATE UNIQUE INDEX ${quote(table.name+'_username_nocase')} ON ${quote(table.name)} (lower(username COLLATE "C"))`);
      }
      report.push({table:table.name,rows:count,sha256:checksum});
    }
    for (const index of source.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name").all()) {
      await target.query(postgresDDL(index.sql));
    }
    await target.query('COMMIT'); begun = false;
    return {schema, tables:report};
  } catch (error) {
    if (begun) await target.query('ROLLBACK');
    throw error;
  } finally { source.exec('ROLLBACK'); }
}
async function main() {
  const [file,schema] = process.argv.slice(2);
  if (!file || !schema || process.argv.length !== 4 || !process.env.DATABASE_URL) throw new Error('Usage: DATABASE_URL=... node tools/postgres-import.js SNAPSHOT.db NEW_SCHEMA');
  identifier(schema);
  if (!fs.statSync(file).isFile()) throw new Error('Source must be a SQLite snapshot file');
  const source = new DatabaseSync(file,{readOnly:true});
  const client = new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:5000});
  try {
    await client.connect();
    const role=process.env.POSTGRES_IMPORT_ROLE;
    if(role){identifier(role);await client.query('SET ROLE '+quote(role));}
    console.log(JSON.stringify(await importSnapshot(source,client,schema),null,2));
  }
  finally { source.close(); await client.end(); }
}
if (require.main === module) main().catch(() => {
  // Driver errors can embed SQL values or credentials. Keep command-line
  // failures generic; investigate privately with the database administrator.
  console.error('PostgreSQL import failed. No live database was switched. Check source integrity, target permissions and schema compatibility.'); process.exitCode=1;
});
module.exports = { importSnapshot, postgresDDL };
