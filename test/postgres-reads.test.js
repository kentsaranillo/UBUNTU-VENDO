'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {accessView,ratesForMachines}=require('../postgres-reads');
test('latest purchases isolate customers and zones and count actual accepted pulse records',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 const {PostgresDatabase}=require('../postgres-db'),{LATEST_PURCHASE_JOIN_SQL}=require('../postgres-reads');process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='purchase_reads_'+require('node:crypto').randomBytes(6).toString('hex');const db=new PostgresDatabase();
 try{await db.initialize();await db.query(`CREATE TABLE access_entitlements(id bigint,zone_id bigint,client_mac text);CREATE TABLE sales(id bigint,zone_id bigint,client_mac text,method text,amount_centavos bigint,credited_seconds bigint,created_at text,session_id bigint);CREATE TABLE coin_pulses(id bigint,session_id bigint);CREATE INDEX purchase_lookup ON sales(zone_id,client_mac,id DESC) WHERE method IN ('coin','voucher') AND credited_seconds>0;INSERT INTO access_entitlements VALUES(1,1,'A'),(2,2,'A'),(3,1,'B'),(4,1,'C');INSERT INTO sales VALUES(1,1,'A','coin',500,3600,'2026-12-06T01:00:00Z',10),(2,1,'A','coin',1000,7200,'2026-12-06T02:00:00Z',20),(3,2,'A','coin',100,600,'2026-12-06T03:00:00Z',30),(4,1,'B','voucher',500,3600,'2026-12-06T04:00:00Z',null),(5,1,'A','manual',0,900,'2026-12-06T05:00:00Z',null);INSERT INTO coin_pulses VALUES(1,10),(2,20),(3,20),(4,30),(5,99);`);
 const read=()=>db.all(`SELECT a.id,purchase.method,purchase.amount_centavos,purchase.credited_seconds,purchase.created_at,purchase_pulses.total FROM access_entitlements a ${LATEST_PURCHASE_JOIN_SQL} ORDER BY a.id`);let rows=await read();assert.deepEqual(rows.map(r=>[r.id,r.method,r.credited_seconds,r.total]),[[1,'coin',7200,2],[2,'coin',600,1],[3,'voucher',3600,0],[4,null,null,0]]);assert.equal(rows[0].amount_centavos,1000);assert.equal(rows[0].created_at,'2026-12-06T02:00:00Z');await db.query("INSERT INTO sales VALUES(6,1,'A','voucher',200,1200,'2026-12-06T06:00:00Z',null)");rows=await read();assert.equal(rows[0].method,'voucher');assert.equal(rows[0].total,0);
 }finally{await db.query('DROP SCHEMA "'+process.env.PG_SCHEMA+'" CASCADE');await db.close();}
});
test('access rendering preserves active, paused, blocked and expired balances without querying',()=>{
  const now=Date.now();
  assert.equal(accessView(null,now).status,'none');
  assert.equal(accessView({status:'active',expires_at:new Date(now+1500).toISOString()},now).remaining_seconds,2);
  assert.equal(accessView({status:'active',expires_at:new Date(now-1).toISOString()},now).status,'expired');
  assert.equal(accessView({status:'paused',remaining_seconds:90,auto_reconnect:1},now).auto_reconnect,true);
  assert.equal(accessView({status:'blocked',remaining_seconds:900},now).remaining_seconds,0);
});
test('bulk rates retain explicit disabled-only assignments and zone/global fallback',async()=>{
  let calls=0;
  const db={all:async(sql)=>{calls++;return sql.includes('machine_rates')?[
    {machine_id:1,id:11,enabled:1,is_default:0},{machine_id:2,id:12,enabled:0,is_default:1}
  ]:[{zone_id:null,id:20,enabled:1,is_default:1},{zone_id:7,id:21,enabled:1,is_default:0},{zone_id:8,id:22,enabled:1,is_default:1}];}};
  const result=await ratesForMachines(db,[{id:1,zone_id:7},{id:2,zone_id:7},{id:3,zone_id:7},{id:4,zone_id:8}]);
  assert.equal(calls,2);assert.deepEqual(result[1].map(r=>r.id),[11]);assert.deepEqual(result[2],[]);
  assert.deepEqual(result[3].map(r=>r.id),[20]);assert.deepEqual(result[4].map(r=>r.id),[20,22]);
  assert.equal(Object.hasOwn(result[3][0],'zone_id'),false);
});
