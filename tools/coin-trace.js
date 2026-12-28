'use strict';
const stages=['opened','enable_requested','slot_enabled','pulse_received','credited','access_allowed'];
async function initialize(db){await db.query(`CREATE TABLE IF NOT EXISTS coin_trace_events (
 session_id BIGINT NOT NULL REFERENCES coin_sessions(id) ON DELETE CASCADE,
 stage TEXT NOT NULL CHECK(stage IN ('opened','enable_requested','slot_enabled','pulse_received','credited','access_allowed')),
 observed_at TEXT NOT NULL,details_json TEXT NOT NULL DEFAULT '{}',PRIMARY KEY(session_id,stage));`);}
function createWriter(db,{log=()=>{},interval=25}={}){
 const pending=new Map(),seen=new Set();let timer,busy=false,closed=false;
 async function flush(){
  clearTimeout(timer);timer=null;if(busy||!pending.size)return;busy=true;
  const batch=[...pending.entries()].slice(0,100);for(const [key]of batch)pending.delete(key);
  try{const values=batch.map(([,r])=>r);const sql=`INSERT INTO coin_trace_events(session_id,stage,observed_at,details_json)
   SELECT * FROM unnest($1::bigint[],$2::text[],$3::text[],$4::text[]) ON CONFLICT(session_id,stage) DO NOTHING`;
   await db.pool.query(sql,[values.map(r=>r.id),values.map(r=>r.stage),values.map(r=>r.at),values.map(r=>r.details)]);
  }catch(e){log('Coin trace persistence delayed');for(const [key,r]of batch){if(r.attempts++<3)pending.set(key,r);else seen.delete(key);}}
  finally{busy=false;if(pending.size&&!closed){timer=setTimeout(flush,250);timer.unref?.();}}
 }
 return {mark(id,stage,details={},at=new Date().toISOString()){
  if(closed||!Number.isSafeInteger(Number(id))||!stages.includes(stage))return;
  const key=id+':'+stage;if(seen.has(key))return;
  if(seen.size>20000)seen.delete(seen.values().next().value);seen.add(key);
  if(pending.size>=2000){seen.delete(key);return;}
  const serialized=JSON.stringify(details);pending.set(key,{id:Number(id),stage,at,details:serialized.length<=1000?serialized:'{"truncated":true}',attempts:0});
  if(!timer){timer=setTimeout(flush,interval);timer.unref?.();}
 },flush,async close(){closed=true;clearTimeout(timer);while(busy)await new Promise(r=>setTimeout(r,10));for(let i=0;i<4&&pending.size;i++)await flush();}};
}
const stamp=v=>{if(!v)return null;const s=String(v);const n=Date.parse(/Z$|[+-]\d\d:\d\d$/.test(s)?s:s.replace(' ','T')+'Z');return Number.isFinite(n)?n:null;};
function measuredInterval(events,first,last){
 const a=stamp(events.find(e=>e.stage===first)?.observed_at),b=stamp(events.find(e=>e.stage===last)?.observed_at);
 return a!==null&&b!==null&&b>=a?b-a:null;
}
function listObservation(row,events,reportCount){
 return {...row,report_count:Number(reportCount)||0,
  acknowledgement_ms:measuredInterval(events,'enable_requested','slot_enabled'),
  credit_delay_ms:measuredInterval(events,'pulse_received','credited'),
  total_ms:measuredInterval(events,'opened','access_allowed')};
}
function pageSummary(rows){
 const median=key=>{const values=rows.map(r=>r[key]).filter(n=>typeof n==='number'&&Number.isFinite(n)&&n>=0).sort((a,b)=>a-b);const mid=Math.floor(values.length/2);return values.length?values.length%2?values[mid]:(values[mid-1]+values[mid])/2:null;};
 return {scope:'loaded_page',loaded:rows.length,completed:rows.filter(r=>r.status==='completed').length,
  open:rows.filter(r=>r.status==='open').length,uncredited:rows.filter(r=>['cancelled','expired'].includes(r.status)).length,
  median_acknowledgement_ms:median('acknowledgement_ms'),median_credit_delay_ms:median('credit_delay_ms')};
}
function detail(row,events,pulses){
 const map=new Map(events.map(e=>[e.stage,e]));
 const fallback={opened:row.created_at,pulse_received:pulses[0]?.received_at,credited:row.completed_at};
 let previous=null;const timeline=stages.map(stage=>{const e=map.get(stage),at=e?.observed_at||fallback[stage]||null,ms=stamp(at),duration=ms!==null&&previous!==null?Math.max(0,ms-previous):null;if(ms!==null)previous=ms;return {stage,at,elapsed_ms:ms!==null&&stamp(map.get('opened')?.observed_at||row.created_at)!==null?Math.max(0,ms-stamp(map.get('opened')?.observed_at||row.created_at)):null,duration_ms:duration,source:e?'measured':at?'ledger':'unavailable',details:e?JSON.parse(e.details_json):{}};});
 const first=timeline[0],last=timeline.at(-1);
 return {session:row,stages:timeline,pulses,total_ms:last.at&&first.at?Math.max(0,stamp(last.at)-stamp(first.at)):null,report_count:pulses.length,access_note:'Gateway allow-set observation confirms local access enforcement, not end-device internet browsing.'};
}
function createApi({db,json}){
 return async(req,res,method,pathname,url)=>{
  const match=pathname.match(/^\/api\/admin\/stations\/coin-trace(?:\/(\d+))?$/);if(!match)return false;
  if(match[1]&&(!Number.isSafeInteger(Number(match[1]))||Number(match[1])<1)){json(res,400,{error:'Invalid coin session ID.'});return true;}
  if(method!=='GET'){json(res,405,{error:'Coin Trace is read only.'});return true;}
  const select='SELECT s.id,s.machine_id,s.zone_id,s.client_mac,s.client_ip,s.amount_centavos,s.credited_seconds,s.status,s.recovery_pending,s.created_at,s.completed_at,m.name machine_name FROM coin_sessions s JOIN machines m ON m.id=s.machine_id';
  if(match[1]){const row=await db.get(select+' WHERE s.id=$1',[Number(match[1])]);if(!row){json(res,404,{error:'Coin session not found.'});return true;}
   const events=await db.all('SELECT stage,observed_at,details_json FROM coin_trace_events WHERE session_id=$1',[Number(row.id)]);
   const pulses=await db.all('SELECT id,value_centavos,received_at FROM coin_pulses WHERE session_id=$1 ORDER BY id LIMIT 1001',[Number(row.id)]);
   json(res,200,{...detail(row,events,pulses.slice(0,1000)),reports_truncated:pulses.length>1000});return true;
  }
  const params=[],conditions=[];const add=(sql,value)=>{params.push(value);conditions.push(sql.replace('?',`$${params.length}`));};
  const machine=Number(url.searchParams.get('machine_id'));if(machine>0&&Number.isSafeInteger(machine))add('s.machine_id=?',machine);
  const before=Number(url.searchParams.get('before'));if(before>0&&Number.isSafeInteger(before))add('s.id<?',before);
  const status=url.searchParams.get('status');if(['open','completed','cancelled','expired'].includes(status))add('s.status=?',status);
  const query=(url.searchParams.get('search')||'').trim().slice(0,80);if(query)add("(s.client_mac||' '||coalesce(s.client_ip,'')||' '||m.name||' '||s.id::text) ILIKE ?",'%'+query+'%');
  const limit=Math.floor(Math.max(1,Math.min(100,Number(url.searchParams.get('limit'))||50)));params.push(limit+1);
  const rows=await db.all(select+(conditions.length?' WHERE '+conditions.join(' AND '):'')+' ORDER BY s.id DESC LIMIT $'+params.length,params);
  const hasMore=rows.length>limit,page=rows.slice(0,limit),ids=page.map(r=>Number(r.id));
  // Bounded, set-based reads: no per-row queries and no coin/accounting writes.
  const eventRows=ids.length?await db.all('SELECT session_id,stage,observed_at FROM coin_trace_events WHERE session_id=ANY($1::bigint[])',[ids]):[];
  const reports=ids.length?await db.all('SELECT session_id,count(*) AS report_count FROM coin_pulses WHERE session_id=ANY($1::bigint[]) GROUP BY session_id',[ids]):[];
  const counts=new Map(reports.map(r=>[Number(r.session_id),Number(r.report_count)])),events=new Map();
  for(const event of eventRows){const key=Number(event.session_id);if(!events.has(key))events.set(key,[]);events.get(key).push(event);}
  const sessions=page.map(r=>listObservation(r,events.get(Number(r.id))||[],counts.get(Number(r.id))));
  json(res,200,{sessions,summary:pageSummary(sessions),next_before:hasMore?Number(rows[limit-1].id):null});return true;
 };
}
// Observation only: no nftables edits, paid-time updates or traffic disruption.
function createGatewayObserver({db,writer,readAllowed,interval=1000}){
 let busy=false,timer,stopped=false;
 async function tick(){if(busy||stopped)return;busy=true;try{
  const rows=await db.all(`SELECT s.id,s.client_mac FROM coin_sessions s JOIN coin_trace_events c ON c.session_id=s.id AND c.stage='opened'
   WHERE s.status='completed' AND s.completed_at>$1 AND NOT EXISTS(SELECT 1 FROM coin_trace_events e WHERE e.session_id=s.id AND e.stage='access_allowed')
   ORDER BY s.id LIMIT 100`,[new Date(Date.now()-10*60*1000).toISOString()]);
  if(rows.length){const allowed=await readAllowed();if(allowed instanceof Set)for(const row of rows)if(allowed.has(row.client_mac.toLowerCase()))writer.mark(row.id,'access_allowed',{observation:'gateway_allow_set',precision_ms:interval});}
 }catch{}finally{busy=false;}}
 return {tick,start(){if(!timer){timer=setInterval(tick,interval);timer.unref?.();}},stop(){stopped=true;clearInterval(timer);}};
}
module.exports={initialize,createWriter,createApi,createGatewayObserver,detail,stages,listObservation,pageSummary};
