'use strict';
const {randomUUID}=require('node:crypto'),{fresh}=require('./network-freshness');
const LOCK=76192022,COIN_GATE=76192023;
const NETWORK_KEY=/^(network_|multi_wan_|pbr_|cake_|sqm_|fq_codel_|global_user_)/;
const ZONE_COLUMNS=['code','name','description','subnet','gateway','enabled','vlan_id','parent_if','dhcp_start','dhcp_end','netmask','managed','default_machine_id'];
const fail=(message,status=409)=>Object.assign(new Error(message),{status});
async function lock(db,{wait=false}={}){const client=await db.pool.connect();try{if(wait){try{await client.query('SELECT pg_advisory_lock($1)',[LOCK]);}catch(error){if(['55P03','57014'].includes(error.code)){client.release();return null;}throw error;}}else if(!(await client.query('SELECT pg_try_advisory_lock($1) locked',[LOCK])).rows[0].locked){client.release();return null;}const release=async()=>{try{await client.query('SELECT pg_advisory_unlock($1)',[LOCK]);}finally{client.release();}};release.client=client;return release;}catch(e){client.release();throw e;}}
async function withCoinStart(db,work){return db.transaction(async()=>{await db.query('SELECT pg_advisory_xact_lock_shared($1)',[COIN_GATE]);if(await current(db))throw fail('Network configuration is being applied. Try inserting coins again after it finishes.');return work();});}
async function exclusiveCoinGate(release){if(!(await release.client.query('SELECT pg_try_advisory_lock($1) locked',[COIN_GATE])).rows[0].locked)throw fail('Coin insertion is starting. Retry the network change shortly.');return async()=>release.client.query('SELECT pg_advisory_unlock($1)',[COIN_GATE]);}
async function initialize(db,{create=false}={}){
 const ready=async()=>Boolean((await db.query("SELECT to_regclass('network_changes') IS NOT NULL AND to_regclass('network_worker_state') IS NOT NULL AND to_regclass('network_telemetry') IS NOT NULL ready")).rows[0].ready);
 if(!create){for(let i=0;i<100;i++){if(await ready())return;await new Promise(r=>setTimeout(r,200));}throw Error('Controller network schema is not ready');}
 const bootstrap=await db.pool.connect();try{await bootstrap.query('SELECT pg_advisory_lock(76192020)');await bootstrap.query(`
 CREATE TABLE IF NOT EXISTS network_changes(id text PRIMARY KEY,revision text NOT NULL,actor text NOT NULL,route text NOT NULL,state text NOT NULL,before_state text NOT NULL,after_state text,created_at timestamptz NOT NULL DEFAULT now(),deadline timestamptz NOT NULL,updated_at timestamptz NOT NULL DEFAULT now(),error text,confirmation_required boolean);
 ALTER TABLE network_changes ADD COLUMN IF NOT EXISTS confirmation_required boolean;
 CREATE INDEX IF NOT EXISTS network_changes_recent ON network_changes(created_at DESC);
 CREATE TABLE IF NOT EXISTS network_worker_state(worker text PRIMARY KEY,revision text,applied_at timestamptz NOT NULL DEFAULT now(),error text);
 CREATE TABLE IF NOT EXISTS network_telemetry(id integer PRIMARY KEY CHECK(id=1),sampled_at timestamptz NOT NULL,payload text NOT NULL);
 `);}finally{try{await bootstrap.query('SELECT pg_advisory_unlock(76192020)');}finally{bootstrap.release();}}
}
async function snapshot(db,{subscriberAddresses=false}={}){const state={settings:Object.fromEntries((await db.prepare('SELECT key,value FROM settings').all()).filter(r=>NETWORK_KEY.test(r.key)).map(r=>[r.key,r.value])),zones:await db.prepare('SELECT * FROM zones ORDER BY id').all()};if(subscriberAddresses){const addresses=await require('./subscriber-pool').capture(db);if(addresses)state.subscriber_addresses=addresses;}return state;}
function redact(key,value){if(/secret|password|username/i.test(key))return '[redacted]';if(typeof value==='string'){try{return redact(key,JSON.parse(value));}catch{return value;}}if(Array.isArray(value))return value.map(v=>redact(key,v));if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,redact(k,v)]));return value;}
function difference(before,after){const result=[];for(const key of new Set([...Object.keys(before.settings),...Object.keys(after.settings)])){if(before.settings[key]!==after.settings[key])result.push({key,before:redact(key,before.settings[key]??null),after:redact(key,after.settings[key]??null)});}const old=new Map(before.zones.map(z=>[z.id,z]));for(const z of after.zones){const prior=old.get(z.id);for(const key of ZONE_COLUMNS)if((prior?.[key]??null)!==(z[key]??null))result.push({key:'VLAN '+z.id+' · '+key,before:prior?.[key]??null,after:z[key]??null});}const ids=new Set(after.zones.map(z=>z.id));for(const z of before.zones)if(!ids.has(z.id)&&z.enabled!==0)result.push({key:'VLAN '+z.id+' · enabled',before:z.enabled,after:0});result.push(...require('./subscriber-pool').difference(before,after));return result;}
function targetState(row){return JSON.parse(row.state==='rolled_back'?row.before_state:(row.after_state||row.before_state));}
function requiredWorkers(row){
 const before=JSON.parse(row.before_state),after=JSON.parse(row.after_state||row.before_state),states=[before,after];
 const needsAcs=row.route==='/api/admin/network/tr069-management'||states.some(state=>{try{return JSON.parse(state.settings.network_tr069_management||'{}').automatic_acs===true;}catch{return false;}});
 let needsSubscriber=states.some(state=>Object.hasOwn(state.settings,'network_subscriber_server'));
 if(needsSubscriber&&row.route!=='/api/admin/network/subscriber-server'&&!states.some(state=>Object.hasOwn(state,'subscriber_addresses'))){
  // Balancing weights/mode, gateways, probes and routing policy do not change the
  // subscriber service when the WAN source membership and subscriber topology stay put.
  const changes=difference(before,after),routingOnly=changes.length>0&&changes.every(change=>/^(multi_wan_(enabled|mode|config)|pbr_(enabled|config|policies))$/.test(change.key));
  const sources=state=>{const rows=JSON.parse(state.settings.multi_wan_config||'[]');if(!Array.isArray(rows)||rows.some(w=>!w||typeof w.interface!=='string'||!w.interface))throw Error('Invalid WAN sources');return rows.map(w=>[w.interface,w.source_interface||w.interface]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));};
  if(routingOnly){try{needsSubscriber=JSON.stringify(sources(before))!==JSON.stringify(sources(after));}catch{/* Keep the subscriber acknowledgement for unknown or invalid configurations. */}}
 }
 return ['wan','vlan','access',...(needsAcs?['acs']:[]),...(needsSubscriber?['subscriber']:[])];
}
function workerProgress(row,workers){return requiredWorkers(row).map(name=>{const worker=workers.find(w=>w.worker===name),matched=worker?.revision===row.revision;return {worker:name,state:matched?(worker.error?'failed':'applied'):'waiting',applied_at:worker?.applied_at||null,error:matched?worker.error||null:null};});}
async function restore(db,state){await db.transaction(async()=>{await require('./subscriber-pool').validateRestore(db,state);const now=await snapshot(db),stamp=new Date().toISOString();for(const key of Object.keys(now.settings))if(!(key in state.settings))await db.prepare('DELETE FROM settings WHERE key=?').run(key);for(const [key,value]of Object.entries(state.settings))if(now.settings[key]!==value)await db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at').run(key,value,stamp);const ids=new Set(state.zones.map(z=>z.id)),existing=new Map(now.zones.map(z=>[z.id,z]));for(const z of now.zones)if(!ids.has(z.id)&&z.enabled!==0)await db.prepare('UPDATE zones SET enabled=0,updated_at=? WHERE id=?').run(stamp,z.id);for(const z of state.zones){const prior=existing.get(z.id);if(!prior)throw fail('A saved zone no longer exists. Recreate it before restoring.');const fields=ZONE_COLUMNS.filter(k=>k in z&&(prior[k]??null)!==(z[k]??null));if(fields.length)await db.prepare('UPDATE zones SET '+fields.map(k=>k+'=?').join(',')+',updated_at=? WHERE id=?').run(...fields.map(k=>z[k]),stamp,z.id);}await require('./subscriber-pool').restoreAddresses(db,state);});}
async function current(db){return (await db.query("SELECT * FROM network_changes WHERE state IN ('saving','applying','awaiting_confirmation','rolling_back','rollback_failed') ORDER BY created_at DESC LIMIT 1")).rows[0];}
async function revision(db){return (await db.query('SELECT revision FROM network_changes ORDER BY created_at DESC LIMIT 1')).rows[0]?.revision||'baseline';}
async function report(db,worker,rev,error=null){await db.query('INSERT INTO network_worker_state(worker,revision,error) VALUES($1,$2,$3) ON CONFLICT(worker) DO UPDATE SET revision=excluded.revision,error=excluded.error,applied_at=now()',[worker,rev,error?String(error).slice(0,240):null]);}
function critical(method,path){return !['GET','HEAD'].includes(method)&&(/^\/api\/admin\/network\/(?:interfaces\/[^/]+\/config|wan-sources|multiwan|pbr|settings|maintenance|subscriber-server|tr069-management)$/.test(path)||path==='/api/admin/stations/enroll'||/^\/api\/admin\/zones(?:\/\d+)?$/.test(path));}
function createChanges(db,{safe=process.env.NETWORK_SAFE_APPLY!=='0',timeoutSeconds=120,guard=async()=>{}}={}){
 async function begin(actor,route){const release=await lock(db);if(!release)throw fail('Another network worker is applying changes. Retry shortly.');let ungate;try{ungate=await exclusiveCoinGate(release);await guard();if(await current(db))throw fail('Confirm or roll back the pending network change first.');if(safe){const t=(await db.query('SELECT sampled_at FROM network_telemetry WHERE id=1')).rows[0];if(!fresh(t?.sampled_at))throw fail('Network recovery monitor is unavailable. No settings were changed.',503);}const before=await snapshot(db,{subscriberAddresses:route==='/api/admin/network/subscriber-server'}),id=randomUUID();await db.query('INSERT INTO network_changes(id,revision,actor,route,state,before_state,deadline,confirmation_required) VALUES($1,$1,$2,$3,$4,$5,now()+($6::integer * interval \'1 second\'),$7)',[id,String(actor),route,'saving',JSON.stringify(before),route==='/api/admin/network/tr069-management'?Math.max(timeoutSeconds,300):timeoutSeconds,safe]);return {id,release,before};}catch(e){if(ungate){await ungate();ungate=null;}await release();throw e;}finally{if(ungate)await ungate();}}
 async function finish(change,success){try{const after=await snapshot(db,{subscriberAddresses:Object.hasOwn(change.before,'subscriber_addresses')});if(!success){await restore(db,change.before);await db.query("UPDATE network_changes SET state='rejected',after_state=$2,updated_at=now() WHERE id=$1",[change.id,JSON.stringify(after)]);}else{const changed=difference(change.before,after).length>0;await db.query('UPDATE network_changes SET state=$2,after_state=$3,updated_at=now() WHERE id=$1',[change.id,!changed?'unchanged':safe?'applying':'confirmed',JSON.stringify(after)]);}}finally{await change.release();}}
 async function workersReady(row){return workerProgress(row,(await db.query('SELECT * FROM network_worker_state')).rows).every(worker=>worker.state==='applied');}
 async function control(id,action,actor='history'){const release=await lock(db);if(!release)throw fail('Network apply is in progress. Retry shortly.');let ungate;try{if(action==='restore'){ungate=await exclusiveCoinGate(release);await guard();}const row=(await db.query('SELECT * FROM network_changes WHERE id=$1',[id])).rows[0];if(!row)throw fail('Network change not found.',404);if(action==='confirm'){if(row.error||!(await workersReady(row))||row.state!=='awaiting_confirmation'||new Date(row.deadline)<=new Date())throw fail('Wait for every worker to apply successfully before confirming.');await db.query("UPDATE network_changes SET state='confirmed',updated_at=now() WHERE id=$1",[id]);}else if(action==='rollback'){if(!['applying','awaiting_confirmation','saving'].includes(row.state))throw fail('This change is no longer pending.');await revert(row);}else if(action==='restore'){if(safe){const t=(await db.query('SELECT sampled_at FROM network_telemetry WHERE id=1')).rows[0];if(!fresh(t?.sampled_at))throw fail('Network recovery monitor is unavailable. No settings were changed.',503);}if(await current(db))throw fail('Resolve the pending change first.');if(!['confirmed','rolled_back'].includes(row.state))throw fail('Only completed configurations can be restored.');const target=targetState(row);await require('./subscriber-pool').validateRestore(db,target);const before=await snapshot(db,{subscriberAddresses:Object.hasOwn(target,'subscriber_addresses')});if(!difference(before,target).length)return {ok:true,state:'unchanged',id:row.id};const newId=randomUUID();await db.query("INSERT INTO network_changes(id,revision,actor,route,state,before_state,after_state,deadline,confirmation_required) VALUES($1,$1,$4,'restore','saving',$2,$3,now()+($5::integer * interval '1 second'),$6)",[newId,JSON.stringify(before),JSON.stringify(target),String(actor),timeoutSeconds,safe]);await restore(db,target);await db.query("UPDATE network_changes SET state=$2 WHERE id=$1",[newId,safe?'applying':'confirmed']);}else throw fail('Invalid network-change action.',400);return {ok:true};}finally{if(ungate)await ungate();await release();}}
 async function revert(row){
  try{
   await restore(db,JSON.parse(row.before_state));
   await db.query("UPDATE network_changes SET state='rolling_back',revision=$2,deadline=now()+($3::integer * interval '1 second'),updated_at=now(),error=NULL WHERE id=$1",[row.id,randomUUID(),timeoutSeconds]);
  }catch(error){
   const message='Saved settings restore failed: '+String(error.message||error).slice(0,400);
   await db.query("UPDATE network_changes SET state='rollback_failed',error=$2,updated_at=now() WHERE id=$1 AND (state<>'rollback_failed' OR error IS DISTINCT FROM $2)",[row.id,message]);
  }
 }
 async function reconcile(){
  // Queue behind a busy reconciler within the pool's lock_timeout. Repeated
  // try-lock polling can otherwise lose every tick to short periodic workers.
  const release=await lock(db,{wait:true});if(!release)return;
  try{
   const row=await current(db);if(!row)return;
   const restoring=['rolling_back','rollback_failed'].includes(row.state),expired=new Date(row.deadline)<=new Date();
   if(!restoring&&['saving','applying','awaiting_confirmation'].includes(row.state)&&expired){await revert(row);return;}
   if(restoring){
    const target=JSON.parse(row.before_state),actual=await snapshot(db,{subscriberAddresses:Object.hasOwn(target,'subscriber_addresses')});
    // Worker acknowledgements cannot certify a rollback until its saved desired
    // settings really are restored. A failed transaction is retried atomically.
    if(difference(actual,target).length){await revert(row);return;}
   }
   const progress=workerProgress(row,(await db.query('SELECT * FROM network_worker_state')).rows),failed=progress.filter(w=>w.state==='failed'),waiting=progress.filter(w=>w.state==='waiting');
   if(failed.length||restoring&&expired&&waiting.length){
    const message=[...failed.map(w=>w.worker+': '+w.error),...(waiting.length?['Waiting for: '+waiting.map(w=>w.worker).join(', ')]:[])].join('; '),state=restoring&&expired?'rollback_failed':row.state;
    await db.query('UPDATE network_changes SET state=$3,error=$2,updated_at=now() WHERE id=$1 AND (state<>$3 OR error IS DISTINCT FROM $2)',[row.id,message,state]);return;
   }
   if(progress.every(w=>w.state==='applied')&&['applying','awaiting_confirmation','rolling_back','rollback_failed'].includes(row.state))await db.query('UPDATE network_changes SET state=$2,error=NULL,updated_at=now() WHERE id=$1',[row.id,restoring?'rolled_back':'awaiting_confirmation']);
  }finally{await release();}
 }
 async function history(){const workers=(await db.query('SELECT * FROM network_worker_state')).rows;return (await db.query('SELECT * FROM network_changes ORDER BY created_at DESC LIMIT 40')).rows.map(r=>({id:r.id,revision:r.revision,actor:r.actor,route:r.route,state:r.state,created_at:r.created_at,deadline:r.deadline,error:r.error,confirmation_required:r.confirmation_required??null,workers:workerProgress(r,workers),changes:difference(JSON.parse(r.before_state),JSON.parse(r.after_state||r.before_state))}));}
 return {begin,finish,control,reconcile,history};
}
module.exports={requiredWorkers,workerProgress,targetState,lock,withCoinStart,initialize,snapshot,restore,redact,difference,current,revision,report,critical,createChanges,ZONE_COLUMNS};
