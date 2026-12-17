'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {applyIpoeCooldown}=require('../tools/subscriber-worker');
const now=Date.parse('2026-12-17T01:00:00Z');
const account={id:1,kind:'ipoe',enabled:true,access_mode:'full',access_reason:'external-api',expires_at:null};
test('API activation clears a preceding IPoE hold without adding another 30 seconds',()=>{
 const holds=new Map([[1,now+25000]]);applyIpoeCooldown(holds,account,{api_activation:true},now);assert.equal(holds.has(1),false);
 applyIpoeCooldown(holds,account,{api_activation:true},now+500);assert.equal(holds.has(1),false);
});
test('explicit disconnects still hold API-created IPoE accounts for 30 seconds',()=>{
 const holds=new Map();applyIpoeCooldown(holds,account,{api_activation:false},now);assert.equal(holds.get(1),now+30000);
 applyIpoeCooldown(holds,account,{api_activation:'true'},now+100);assert.equal(holds.get(1),now+30100);
});
test('an activation marker cannot unblock disabled, expired or restricted accounts',()=>{
 const restricted={...account,enabled:false,access_mode:'restricted',access_reason:'overdue',payment_access:{revision:1,portal_url:'http://10.69.0.1:3081/customer',portal_ipv4:'10.69.0.1',portal_port:3081,allowed_hosts:['billing.example.com'],valid_until:new Date(now+3600000).toISOString(),download_kbps:512,upload_kbps:512}};
 assert.equal(require('../tools/subscriber-payment-access').mode(restricted,now),'restricted');
 for(const denied of [{...account,enabled:false},{...account,expires_at:'2026-12-16T00:00:00Z'},{...account,access_mode:'blocked'},restricted]){
  const holds=new Map();applyIpoeCooldown(holds,denied,{api_activation:true},now);assert.equal(holds.get(1),now+30000);
 }
});
