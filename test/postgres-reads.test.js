'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {accessView,ratesForMachines}=require('../postgres-reads');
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
