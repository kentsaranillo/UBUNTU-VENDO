'use strict';
const {routeDefault}=require('./wan-sources');
// Prepare replacement routes before publishing nft rules. Matching routes and
// rules survive worker restarts; retire only this worker's obsolete slots later.
function preparePolicyRoutes(run,policies,activePolicies,wanMap){
 const rules=JSON.parse(run('/usr/sbin/ip',['-j','rule','show'])||'[]');
 const owned=r=>{const slot=Number(r.priority)-11100;return slot>=1&&slot<=32&&Number(r.table)===10100+slot&&Number(r.fwmark)===0x100+slot&&Number(r.fwmask)===0xffff;};
 const desired=activePolicies.map(item=>{const slot=policies.indexOf(item)+1;if(slot<1||slot>32)throw Error('Invalid routing policy slot');return {slot,wan:wanMap.get(item.interface),priority:11100+slot,table:10100+slot,mark:0x100+slot};});
 for(const d of desired)if(rules.some(r=>Number(r.priority)===d.priority&&!owned(r)))throw Error('Routing policy priority is owned by another rule');
 for(const d of desired){
  run('/usr/sbin/ip',['route','replace','table',String(d.table),'default',...routeDefault(d.wan)]);
  if(!rules.some(r=>owned(r)&&Number(r.priority)===d.priority))run('/usr/sbin/ip',['rule','add','priority',String(d.priority),'fwmark',`${d.mark}/0xffff`,'table',String(d.table)]);
 }
 return ()=>{for(const r of rules.filter(r=>owned(r)&&!desired.some(d=>d.priority===Number(r.priority)))){
  run('/usr/sbin/ip',['rule','del','priority',String(r.priority),'fwmark',`${Number(r.fwmark)}/0xffff`,'table',String(r.table)]);
  run('/usr/sbin/ip',['route','flush','table',String(r.table)]);
 }};
}
module.exports={preparePolicyRoutes};
