'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{randomBytes}=require('node:crypto');
test('ISP startup workers serialize schema changes before exposing partial module tables',{skip:!process.env.TEST_DATABASE_URL,timeout:60000},async()=>{
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='isp_migration_'+randomBytes(5).toString('hex');
 const {PostgresDatabase}=require('../postgres-db'),isp=require('../tools/isp-platform'),db=new PostgresDatabase(),other=new PostgresDatabase();let holder,pending,finished=false;
 try{await db.initialize();await db.query('CREATE TABLE admin_users(id bigint PRIMARY KEY,username text UNIQUE,role text,enabled integer DEFAULT 1)');holder=await other.pool.connect();await holder.query('BEGIN');await holder.query('SELECT pg_advisory_xact_lock($1)',[isp.SCHEMA_LOCK]);
  // Prime a snapshot before the waiter starts: activity reads inside this open
  // transaction can otherwise keep reporting the same pre-wait statistics.
  await holder.query('SELECT count(*) FROM pg_stat_activity');
  pending=isp.initialize(db).then(()=>{finished=true;});let waiting=false;for(let i=0;i<100;i++){await holder.query('SELECT pg_stat_clear_snapshot()');const r=await holder.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND application_name='isp-schema-lock.test.js' AND wait_event='advisory' AND query LIKE '%pg_advisory_xact_lock%'");if(r.rowCount){waiting=true;break;}await new Promise(resolve=>setTimeout(resolve,10));}
  assert.equal(waiting,true,'another startup must wait for the schema coordinator');assert.equal(finished,false);assert.equal((await holder.query("SELECT to_regclass('isp_branches') AS created")).rows[0].created,null,'no partial platform tables before migration ownership');await holder.query('COMMIT');holder.release();holder=null;await pending;
  await Promise.all([isp.initialize(db),isp.initialize(other)]);assert.equal((await db.get('SELECT count(*) n FROM isp_branches')).n,1);assert.equal((await db.get('SELECT count(*) n FROM isp_gateways WHERE local_node')).n,1);assert.ok((await db.get("SELECT to_regclass('isp_fiber_drums') AS drums,to_regclass('isp_work_availability') AS availability")).drums);assert.equal((await db.get("SELECT count(*) n FROM pg_trigger WHERE tgname='isp_work_schedule_guard' AND tgrelid='isp_work_orders'::regclass AND NOT tgisinternal")).n,1);
 }finally{if(holder){await holder.query('ROLLBACK');holder.release();}await pending?.catch(()=>{});await db.query('DROP SCHEMA IF EXISTS "'+db.schema+'" CASCADE');await Promise.all([db.close(),other.close()]);}
});
