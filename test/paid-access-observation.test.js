'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{parseAllowed,missing,read}=require('../tools/paid-access-observation');
test('kernel observations accept nft expiry elements and only reconcile currently desired paid MACs',()=>{
 const allowed=parseAllowed({nftables:[{set:{name:'allowed_macs',elem:['02:00:00:00:00:01',{elem:{val:'02:00:00:00:00:02',expires:3000}}]}}]});assert.equal(allowed.size,2);
 const batch='flush set inet vendo allowed_macs\nadd element inet vendo allowed_macs { 02:00:00:00:00:01 timeout 60s }\nadd element inet vendo allowed_macs { 02:00:00:00:00:03 timeout 60s }';assert.deepEqual(missing(batch,allowed),['02:00:00:00:00:03']);
 assert.throws(()=>parseAllowed({nftables:[]}),/unavailable/);assert.throws(()=>parseAllowed({nftables:[{set:{name:'allowed_macs',elem:['bad-input']}}]}),/limits/);
});
test('repair rebuilds current authorization after an entitlement expires or is suspended during shaping',async()=>{
 const {reconcile}=require('../tools/paid-access-observation');const old='flush set inet vendo allowed_macs\nadd element inet vendo allowed_macs { 02:00:00:00:00:01 timeout 30s }';let applied;
 const result=await reconcile(old,{readKernel:()=>({nftables:[{set:{name:'allowed_macs',elem:[]}}]}),buildCurrent:async()=> 'flush set inet vendo allowed_macs\n',apply:batch=>{applied=batch;}});
 assert.equal(applied,'flush set inet vendo allowed_macs\n');assert.equal(result.allowed.size,0);assert.equal(result.missing_before,1);assert.equal(result.missing_after,0);
});
test('stale or failed kernel observations never certify access',()=>{
 const now=Date.now(),payload={available:true,sampled_at:new Date(now).toISOString(),allowed:['02:00:00:00:00:01']},fs={lstatSync:()=>({isFile:()=>true,isSymbolicLink:()=>false,size:120}),readFileSync:()=>JSON.stringify(payload)};
 assert.equal(read(fs,'test',now).available,true);assert.equal(read(fs,'test',now+16000).available,false);payload.available=false;assert.equal(read(fs,'test',now).available,false);
});
