'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { PGlite } = require('@electric-sql/pglite');
const { importSnapshot } = require('../tools/postgres-import');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('entire application schema imports into PostgreSQL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'vendo-pg-schema-'));
  const socket = net.createServer();
  await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
  const port=socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  const child=spawn(process.execPath,[path.resolve(__dirname,'../server.js')],{
    env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DATA_DIR:dir,DB_FILE:path.join(dir,'test.db'),BACKUP_DIR:path.join(dir,'backups'),ADMIN_PASSWORD:'postgres-schema-test-password',PROVISION_KEY:'postgres-schema-test-provision',DISABLE_SYSTEM_POWER:'1'},stdio:'ignore'});
  let sqlite; const pg=new PGlite();
  try {
    let ready=false;
    for(let i=0;i<100;i++) {try{if((await fetch(`http://127.0.0.1:${port}/health`)).ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,100));}
    assert.ok(ready,'application schema initialized');
    sqlite=new DatabaseSync(path.join(dir,'test.db'),{readOnly:true});
    const result=await importSnapshot(sqlite,pg,'full_schema');
    assert.ok(result.tables.length>25);
  } finally {
    sqlite?.close(); child.kill();
    await new Promise(resolve=>child.exitCode!==null?resolve():child.once('exit',resolve));
    await pg.close();fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('PostgreSQL rehearsal preserves records, constraints, identity and rollback', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const pg = new PGlite();
  sqlite.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE zones(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE machines(id INTEGER PRIMARY KEY AUTOINCREMENT,zone_id INTEGER REFERENCES zones(id),enabled INTEGER CHECK(enabled IN (0,1)));
    CREATE TABLE rates(id INTEGER PRIMARY KEY AUTOINCREMENT,price INTEGER CHECK(price>0));
    CREATE TABLE access_entitlements(id INTEGER PRIMARY KEY AUTOINCREMENT,remaining_seconds INTEGER NOT NULL);
    CREATE TABLE admin_users(id INTEGER PRIMARY KEY AUTOINCREMENT,username TEXT NOT NULL UNIQUE COLLATE NOCASE,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE amounts(id INTEGER PRIMARY KEY AUTOINCREMENT,total INTEGER NOT NULL);
    CREATE INDEX enabled_machine ON machines(zone_id) WHERE enabled=1;
    INSERT INTO zones(id,name) VALUES(19,'KINGSLINK');
    INSERT INTO machines VALUES(3,19,1);
    INSERT INTO settings VALUES('example','unicode: café ₱');
    INSERT INTO access_entitlements VALUES(9,86401);
    INSERT INTO admin_users(username) VALUES('Administrator');
    INSERT INTO amounts VALUES(1,9007199254740993);`);
  try {
    const report = await importSnapshot(sqlite,pg,'rehearsal');
    assert.equal(report.tables.find(t=>t.table==='zones').rows,1);
    assert.equal((await pg.query('SELECT remaining_seconds FROM rehearsal.access_entitlements')).rows[0].remaining_seconds,86401);
    assert.equal(String((await pg.query('SELECT total FROM rehearsal.amounts')).rows[0].total),'9007199254740993');
    assert.equal((await pg.query("INSERT INTO rehearsal.zones(name) VALUES('second') RETURNING id")).rows[0].id,20);
    await assert.rejects(pg.query("INSERT INTO rehearsal.admin_users(username) VALUES('administrator')"));
    await assert.rejects(pg.query('INSERT INTO rehearsal.machines(zone_id,enabled) VALUES(999,1)'));
    await assert.rejects(pg.query('INSERT INTO rehearsal.machines(zone_id,enabled) VALUES(19,2)'));
    await assert.rejects(importSnapshot(sqlite,pg,'rehearsal'));
    assert.equal((await pg.query('SELECT count(*) AS n FROM rehearsal.zones')).rows[0].n,2);
    sqlite.exec('CREATE TABLE unsupported(value TEXT);');
    await assert.rejects(importSnapshot(sqlite,pg,'failed_import'),/primary key/);
    assert.equal((await pg.query("SELECT count(*) AS n FROM information_schema.schemata WHERE schema_name='failed_import'")).rows[0].n,0);
    await assert.rejects(importSnapshot(sqlite,pg,'public'));
  } finally {sqlite.close();await pg.close();}
});
