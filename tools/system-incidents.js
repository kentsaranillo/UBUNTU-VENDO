'use strict';
const {fresh}=require('./network-freshness');
function observations({network,stations=[],hardware={},credits={issues:[]},pool={},now=Date.now()}){
 const rows=[],add=(key,bad,severity,cause,action,unknown=false)=>rows.push({key,bad,severity,cause,action,unknown});
 const telemetryOk=fresh(network?.sampled_at,45000,now);
 add('telemetry',!telemetryOk,'warning','Network telemetry delayed','Check the network monitor service; WAN state is unknown until fresh samples arrive.');
 const wans=network?.wans||[],allDown=telemetryOk&&wans.length>1&&wans.every(w=>!w.stale&&w.online===false);
 add('internet',allDown,'critical','All WANs unavailable','Check uplink power and ISP service. Existing paid time and records are retained.',!telemetryOk);
 for(const w of wans){const unknown=!telemetryOk||w.stale||w.online==null;
  add('wan:'+w.interface,!allDown&&w.online===false,'warning',`${w.interface}: ${w.diagnosis||'Internet check failed'}`,'Check the cable, gateway and resolver results in Network → Health.',unknown||allDown);
 }
 for(const m of stations){const age=now-Date.parse(m.last_seen_at),bad=!Number.isFinite(age)||age>120000;
  add('station:'+m.id,bad,'warning',`${m.name}: station offline`,'Check station power and its local network. Reboot only this station if required.');}
 const disk=Number(hardware.disk_percent);add('storage',Number.isFinite(disk)&&disk>=85,disk>=95?'critical':'warning',`Storage ${Number.isFinite(disk)?disk:'unknown'}%`,'Review storage; preserve records and restorable backups.',!fresh(hardware.sampled_at,30000,now));
 add('db-pool',Number(pool.waitingCount)>0,'warning','Database requests waiting','Check slow queries and database storage before increasing the connection pool.');
 for(const issue of credits.issues||[])add('credit:'+issue.session_id,true,'critical',`Coin ${issue.session_id}: ${issue.cause}`,issue.action);
 const mismatches=new Set((credits.issues||[]).map(i=>Number(i.session_id)));
 for(const review of credits.reviewed||[])if(review.decision==='diagnostic_test'&&!mismatches.has(Number(review.session_id)))add('credit:'+review.session_id,false,'info',`Coin ${review.session_id}: diagnostic test reviewed`,'No customer time was added. Original financial records are retained.');
 for(const recovery of credits.recoveries||[])if(!mismatches.has(Number(recovery.session_id)))add('credit:'+recovery.session_id,false,'info',`Coin ${recovery.session_id}: ${recovery.state==='issued'?'recovery code ready':'recovery redeemed'}`,recovery.state==='issued'?'One-use code prepared for the original device; no time added yet.':'Recovery credited once. Original financial records are retained.');
 return rows;
}
function createIncidents(db,{now=Date.now,event=async()=>{}}={}){
 async function initialize(){await db.query(`CREATE TABLE IF NOT EXISTS system_incidents(
 incident_key TEXT PRIMARY KEY,severity TEXT NOT NULL,cause TEXT NOT NULL,action TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'clear',bad_count INTEGER NOT NULL DEFAULT 0,good_count INTEGER NOT NULL DEFAULT 0,
 first_seen_at TEXT,last_seen_at TEXT,opened_at TEXT,resolved_at TEXT,occurrences INTEGER NOT NULL DEFAULT 0,
 acknowledged_by TEXT,acknowledged_at TEXT,muted_until TEXT)`);}
 async function sample(observed,{stationInventoryComplete=false,wanInventoryComplete=false,creditCheckedIds=[]}={}){
  const at=new Date(now()).toISOString(),keys=new Set(observed.map(o=>o.key));
  // Disappearing credit issues are resolved, but an unobserved WAN is unknown.
  const old=await db.all('SELECT * FROM system_incidents');
  const creditKeys=new Set(creditCheckedIds.map(n=>'credit:'+n));
  for(const row of old)if((creditKeys.has(row.incident_key)||stationInventoryComplete&&row.incident_key.startsWith('station:')||wanInventoryComplete&&row.incident_key.startsWith('wan:'))&&!keys.has(row.incident_key))observed.push({key:row.incident_key,bad:false,severity:row.severity,cause:row.cause,action:row.action});
  for(const o of observed){await db.transaction(async()=>{
   const prior=await db.get('SELECT * FROM system_incidents WHERE incident_key=$1 FOR UPDATE',[o.key]);
   const bad=o.unknown?0:o.bad?(prior?.bad_count||0)+1:0,good=o.unknown?0:!o.bad?(prior?.good_count||0)+1:0;
   const opening=bad>=2&&prior?.state!=='open',closing=good>=3&&prior?.state==='open';
   const state=opening?'open':closing?'resolved':prior?.state||'clear';
   await db.query(`INSERT INTO system_incidents(incident_key,severity,cause,action,state,bad_count,good_count,first_seen_at,last_seen_at,opened_at,occurrences)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10) ON CONFLICT(incident_key) DO UPDATE SET severity=excluded.severity,cause=excluded.cause,action=excluded.action,
    state=excluded.state,bad_count=excluded.bad_count,good_count=excluded.good_count,last_seen_at=excluded.last_seen_at,
    opened_at=CASE WHEN $11 THEN $8 ELSE system_incidents.opened_at END,resolved_at=CASE WHEN $12 THEN $8 ELSE system_incidents.resolved_at END,
    occurrences=system_incidents.occurrences+CASE WHEN $11 THEN 1 ELSE 0 END,
    acknowledged_by=CASE WHEN $11 THEN NULL ELSE system_incidents.acknowledged_by END,acknowledged_at=CASE WHEN $11 THEN NULL ELSE system_incidents.acknowledged_at END`,
    [o.key,o.severity,o.cause,o.action,state,bad,good,at,opening?at:null,opening?1:0,opening,closing]);
   if((opening||closing)&&(!prior?.muted_until||Date.parse(prior.muted_until)<=now()))await event(closing?'info':o.severity==='critical'?'error':'warning','system.incident_'+(closing?'recovered':'opened'),(closing?'Recovered: ':'')+o.cause,{key:o.key,action:o.action});
  });}
 }
 async function list(){return db.all("SELECT * FROM system_incidents WHERE state IN ('open','resolved') ORDER BY CASE state WHEN 'open' THEN 0 ELSE 1 END,last_seen_at DESC LIMIT 100");}
 async function acknowledge(key,username,muteMinutes=0){if(typeof key!=='string'||key.length>120||![0,15,60,240].includes(muteMinutes))throw Object.assign(Error('Choose an incident and a supported mute duration.'),{status:400});
  const at=new Date(now()).toISOString(),row=await db.get(`UPDATE system_incidents SET acknowledged_by=$2,acknowledged_at=$3,muted_until=$4 WHERE incident_key=$1 AND state='open' RETURNING incident_key`,[key,username,at,muteMinutes?new Date(now()+muteMinutes*60000).toISOString():null]);
  if(!row)throw Object.assign(Error('Incident is no longer active.'),{status:409});await event('info','system.incident_acknowledged','Incident acknowledged',{key,username,mute_minutes:muteMinutes});return {ok:true};}
 return {initialize,sample,list,acknowledge};
}
module.exports={observations,createIncidents};
