'use strict';

const FRESH_MS=45000;
function syncSample(value){
 if(value==null)return null;
 if(!value||typeof value!=='object'||Array.isArray(value)||!['receipts_pending','accounting_pending'].every(k=>Number.isSafeInteger(value[k])&&value[k]>=0&&value[k]<=1000000000))throw Object.assign(Error('Invalid gateway queue telemetry'),{status:400});
 return {receipts_pending:value.receipts_pending,accounting_pending:value.accounting_pending};
}
function acknowledged(sample,receipts,accounting){
 if(!sample||sample.receipts_pending<receipts||sample.accounting_pending<accounting)return null;
 return {receipts_pending:sample.receipts_pending-receipts,accounting_pending:sample.accounting_pending-accounting};
}
function summary(gateways,now=Date.now()){
 const rows=gateways.filter(g=>!g.revoked).map(g=>{
  const seen=Date.parse(g.last_seen_at),age=Number.isFinite(seen)?now-seen:null;
  const connection=age===null?'never':age<0||age>FRESH_MS?'stale':'reporting';
  let queues=null;try{queues=syncSample(g.telemetry?.sync);}catch{}
  return {id:g.id,name:g.name,local_node:Boolean(g.local_node),last_seen_at:g.last_seen_at||null,connection,queues,state:connection!=='reporting'?connection:!queues?'unknown':queues.receipts_pending||queues.accounting_pending?'queued':'current'};
 });
 const count=state=>rows.filter(r=>r.state===state).length;
 return {sampled_at:new Date(now).toISOString(),state:!rows.length?'unknown':rows.every(r=>r.state==='current')?'current':'incomplete',expected_gateways:rows.length,current_gateways:count('current'),stale_gateways:count('stale'),never_connected:count('never'),unknown_queues:rows.filter(r=>!r.queues).length,queued_gateways:count('queued'),reported_receipts_pending:rows.reduce((n,r)=>n+(r.queues?.receipts_pending||0),0),reported_accounting_pending:rows.reduce((n,r)=>n+(r.queues?.accounting_pending||0),0),gateways:rows};
}
module.exports={syncSample,acknowledged,summary};
