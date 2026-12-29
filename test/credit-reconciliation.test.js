'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{PGlite}=require('@electric-sql/pglite');
const {createReceipts}=require('../tools/credit-reconciliation'),{createPostgresFinance}=require('../postgres-finance');
test('stored quotes survive rate edits; failed settlements roll back and never replay paid time',async()=>{
 const pg=new PGlite(),scope={};const db={query:(s,p)=>pg.query(s,p),all:async(s,p)=>(await pg.query(s,p)).rows,get:async(s,p)=>(await pg.query(s,p)).rows[0],transaction:fn=>pg.transaction(tx=>{const prior=scope.tx;scope.tx=tx;return fn().finally(()=>{scope.tx=prior;});})};
 db.query=(s,p)=>(scope.tx||pg).query(s,p);db.all=async(s,p)=>(await db.query(s,p)).rows;db.get=async(s,p)=>(await db.query(s,p)).rows[0];
 try{await pg.exec(`CREATE TABLE machines(id BIGINT PRIMARY KEY,enabled INTEGER DEFAULT 1,cash_on_hand_centavos BIGINT DEFAULT 0,lifetime_coin_centavos BIGINT DEFAULT 0,last_coin_at TEXT,updated_at TEXT);
 CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);CREATE TABLE rates(id BIGINT PRIMARY KEY,zone_id BIGINT,enabled INTEGER DEFAULT 1,is_default INTEGER DEFAULT 1,sort_order INTEGER DEFAULT 0,price_centavos BIGINT,duration_seconds BIGINT,rate_limit TEXT,points BIGINT DEFAULT 0);
 CREATE TABLE machine_rates(machine_id BIGINT,rate_id BIGINT);CREATE TABLE coin_sessions(id BIGINT PRIMARY KEY,machine_id BIGINT,zone_id BIGINT,client_mac TEXT,client_ip TEXT,status TEXT,amount_centavos BIGINT DEFAULT 0,credited_seconds BIGINT DEFAULT 0,recovery_pending INTEGER DEFAULT 0,lease_expires_at TEXT,completed_at TEXT);
 CREATE TABLE coin_pulses(machine_id BIGINT,session_id BIGINT,pulse_id TEXT,value_centavos BIGINT,UNIQUE(machine_id,pulse_id));
 CREATE TABLE sales(machine_id BIGINT,zone_id BIGINT,client_mac TEXT,method TEXT,amount_centavos BIGINT,credited_seconds BIGINT,session_id BIGINT UNIQUE,reference TEXT);
 CREATE TABLE access_entitlements(zone_id BIGINT,client_mac TEXT,status TEXT,expires_at TEXT,remaining_seconds BIGINT DEFAULT 0,rate_limit TEXT,ip_address TEXT,last_machine_id BIGINT,first_seen_at TEXT,last_seen_at TEXT,updated_at TEXT,auto_reconnect INTEGER,UNIQUE(zone_id,client_mac));
 CREATE TABLE device_identities(id BIGINT,zone_id BIGINT,last_mac TEXT);CREATE TABLE loyalty_ledger(identity_id BIGINT,points BIGINT,reason TEXT,reference TEXT UNIQUE);CREATE TABLE events(level TEXT,type TEXT,message TEXT,details_json TEXT);
 INSERT INTO machines(id) VALUES(1);INSERT INTO rates(id,zone_id,price_centavos,duration_seconds,rate_limit) VALUES(1,1,100,600,'5M/5M');
 INSERT INTO coin_sessions(id,machine_id,zone_id,client_mac,status,lease_expires_at) VALUES(1,1,1,'02:00:00:00:00:01','open','2099-01-01T00:00:00Z');`);
 const receipts=createReceipts(db),finance=createPostgresFinance(db,{receipts});await receipts.initialize();
 await finance.recordPulse({machineId:1,sessionId:1,pulseId:'one',valueCentavos:100});await db.query('UPDATE rates SET duration_seconds=60');
 await db.query("INSERT INTO access_entitlements(zone_id,client_mac,status,remaining_seconds) VALUES(1,'02:00:00:00:00:01','blocked',0)");
 await assert.rejects(finance.completeSession(1),/blocked/);assert.equal((await db.get('SELECT state FROM coin_credit_receipts')).state,'pending');assert.equal((await db.get('SELECT count(*) n FROM sales')).n,0);
 await db.query("DELETE FROM access_entitlements");let done=await finance.completeSession(1);assert.equal(done.session.credited_seconds,600);assert.equal((await finance.completeSession(1)).duplicate,true);assert.equal((await db.get('SELECT state FROM coin_credit_receipts')).state,'applied');assert.equal((await receipts.scan()).issues.length,0);
 await db.query('UPDATE sales SET credited_seconds=60');const issues=(await receipts.scan()).issues;assert.equal(issues[0].cause,'Settlement ledger mismatch');assert.equal((await finance.state(1,'02:00:00:00:00:01')).remaining_seconds,600);
 }finally{await pg.close();}
});
