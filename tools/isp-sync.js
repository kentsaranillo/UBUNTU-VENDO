'use strict';
const fs=require('node:fs');
const {destination}=require('./isp-transport');
async function telemetry(db){const row=await db.get('SELECT sampled_at,payload FROM subscriber_runtime WHERE id=1');let runtime={};try{runtime=JSON.parse(row?.payload||'{}');}catch{}let network={};try{network=JSON.parse(fs.readFileSync('/run/debian-vendoos/network-insights.json','utf8'));}catch{}const queues=await db.get('SELECT (SELECT count(*) FROM isp_outbox WHERE acknowledged_at IS NULL) AS receipts_pending,(SELECT count(*) FROM isp_radius_account_outbox WHERE acknowledged_at IS NULL) AS accounting_pending');return {sync:queues,version:require('../package.json').version,subscriber_sampled_at:row?.sampled_at||null,subscriber_state:runtime.state||'unknown',active_subscribers:(runtime.sessions||[]).length,network_sampled_at:network.sampled_at||null,wans:(network.wans||[]).map(w=>({interface:w.interface,online:w.online,stale:w.stale,rtt_ms:w.latency_ms??null,loss_percent:w.packet_loss_percent??null,condition:w.condition||''}))};}
async function synchronize(db,options){
 const url=destination(options.url),token=options.token;if(!token||token.length<32)throw Error('The gateway credential is required');
 const connection=require('./isp-connection'),base=options.connection||{mode:'edge',enabled:true,central_url:url,token,pin_sha256:options.pin_sha256||''},verified=await connection.ensureIdentity(db,base);
 const events=await db.all('SELECT sequence,event_id,payload FROM isp_outbox WHERE acknowledged_at IS NULL ORDER BY sequence LIMIT 100'),sent=await require('./isp-services').outgoing(db);
 const result=await connection.request(verified,'sync',{events,telemetry:await telemetry(db),...sent});connection.assertIdentity(result.identity,verified);
 if(!Array.isArray(result.acknowledged)||result.acknowledged.some(id=>!events.some(e=>e.event_id===id)))throw Error('Invalid central receipt acknowledgement');
 await db.transaction(async()=>{if(options.store)await require('./isp-services').consume(db,result,options.store,sent);if(result.acknowledged.length)await db.query('UPDATE isp_outbox SET acknowledged_at=now() WHERE event_id=ANY($1::uuid[])',[result.acknowledged]);});
 return {...result,sent_count:events.length};
}
module.exports={destination,telemetry,synchronize};
