'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {PostgresDatabase}=require('../postgres-db');
const {ACTIVE_ACCESS_SQL,LIMITED_ACCESS_SQL,TRAFFIC_ACCESS_SQL}=require('../postgres-network');
test('PostgreSQL network queries select live entitlements and valid accounting addresses',{skip:!process.env.TEST_DATABASE_URL},async()=>{
  process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;
  process.env.PG_SCHEMA='network_test_'+crypto.randomBytes(8).toString('hex');
  const db=new PostgresDatabase();
  try {
    await db.initialize();
    await db.query(`CREATE TABLE zones(id bigint PRIMARY KEY,managed bigint,parent_if text,vlan_id bigint);
      CREATE TABLE access_entitlements(id bigint PRIMARY KEY,zone_id bigint REFERENCES zones(id),client_mac text,status text,expires_at text,ip_address text,rate_limit text);
      INSERT INTO zones VALUES(1,1,'eth-test',200);`);
    const future=new Date(Date.now()+60000).toISOString(),past=new Date(Date.now()-60000).toISOString();
    for(const row of [[1,'active',future,'10.200.0.10'],[2,'paused',future,'10.200.0.11'],[3,'active',past,'10.200.0.12'],[4,'blocked',future,'10.200.0.13'],[5,'active',future,''],[6,'active',future,null],[7,'active',future,'2001:db8::1']]){
      await db.query("INSERT INTO access_entitlements VALUES($1,1,$2,$3,$4,$5,'5M/5M')",[row[0],'02:00:00:00:00:'+String(row[0]).padStart(2,'0'),...row.slice(1)]);
    }
    assert.equal((await db.all(ACTIVE_ACCESS_SQL)).length,4);
    assert.deepEqual((await db.all(TRAFFIC_ACCESS_SQL)).map(r=>r.id),[1]);
    assert.deepEqual((await db.all(LIMITED_ACCESS_SQL)).map(r=>r.id),[1,7]);
  }finally{try{await db.query('DROP SCHEMA "'+process.env.PG_SCHEMA+'" CASCADE');}finally{await db.close();}}
});
