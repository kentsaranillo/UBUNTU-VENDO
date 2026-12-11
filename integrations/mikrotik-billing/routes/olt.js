'use strict';
const router = require('express').Router();
const db = require('../db/database');
const access = require('../lib/access');
const net = require('node:net');
const secretbox = require('../lib/secretbox');
const snmp = require('../lib/olt-snmp');
const discovery = require('../lib/olt-discovery');
const configuration = require('../lib/olt-config');
const crypto = require('node:crypto');
const configPlans = new Map();
const probing = new Set();

db.exec(`CREATE TABLE IF NOT EXISTS olt_devices (
 id INTEGER PRIMARY KEY, name TEXT NOT NULL, vendor TEXT NOT NULL, model TEXT NOT NULL DEFAULT '',
 host TEXT NOT NULL UNIQUE, site TEXT NOT NULL DEFAULT '', technology TEXT NOT NULL DEFAULT 'GPON',
 pon_count INTEGER NOT NULL, capacity INTEGER NOT NULL, rx_low REAL NOT NULL DEFAULT -27,
 rx_high REAL NOT NULL DEFAULT -8, network_device_id INTEGER UNIQUE REFERENCES network_devices(id) ON DELETE SET NULL,
 notes TEXT NOT NULL DEFAULT '', created_at TEXT DEFAULT (datetime('now','localtime')));
 CREATE TABLE IF NOT EXISTS olt_onus (
 id INTEGER PRIMARY KEY, olt_id INTEGER NOT NULL REFERENCES olt_devices(id) ON DELETE RESTRICT,
 pon INTEGER NOT NULL, onu_no INTEGER NOT NULL, serial TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '',
 client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL, vlan INTEGER,
 status TEXT NOT NULL DEFAULT 'unknown', rx_dbm REAL, notes TEXT NOT NULL DEFAULT '',
 observed_at TEXT, updated_at TEXT DEFAULT (datetime('now','localtime')),
 UNIQUE(olt_id,pon,onu_no));
 CREATE INDEX IF NOT EXISTS idx_olt_onus_port ON olt_onus(olt_id,pon);`);
db.exec(`CREATE TABLE IF NOT EXISTS olt_connections (
 olt_id INTEGER PRIMARY KEY REFERENCES olt_devices(id) ON DELETE CASCADE,
 community_secret TEXT NOT NULL DEFAULT '', snmp_port INTEGER NOT NULL DEFAULT 161,
 checked_at TEXT, status TEXT, system_info TEXT, error TEXT);`);
try{db.exec("ALTER TABLE olt_connections ADD COLUMN response_host TEXT NOT NULL DEFAULT ''");}catch(_){}
try{db.exec("ALTER TABLE olt_connections ADD COLUMN write_community_secret TEXT NOT NULL DEFAULT ''");}catch(_){}
db.exec(`CREATE TABLE IF NOT EXISTS olt_config_history (
 id INTEGER PRIMARY KEY,olt_id INTEGER NOT NULL REFERENCES olt_devices(id) ON DELETE CASCADE,
 device_index TEXT NOT NULL,serial TEXT NOT NULL,user_id INTEGER,
 created_at TEXT NOT NULL,finished_at TEXT,status TEXT NOT NULL,changes_json TEXT NOT NULL,error TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS olt_live_snapshots (
 olt_id INTEGER PRIMARY KEY REFERENCES olt_devices(id) ON DELETE CASCADE,
 attempted_at TEXT, observed_at TEXT, status TEXT NOT NULL DEFAULT 'never', error TEXT,
 onus_json TEXT NOT NULL DEFAULT '[]');`);

function fail(message, code=400) { const e=new Error(message); e.status=code; throw e; }
function integer(v,label,min,max) { const n=Number(v); if(v==null||v===''||!Number.isInteger(n)||n<min||n>max) fail(`${label} must be ${min}–${max}`); return n; }
function text(v,max=200) { return String(v??'').trim().slice(0,max); }
function optionalNumber(v,label,min,max) { if(v==null||v==='')return null; const n=Number(v);if(!Number.isFinite(n)||n<min||n>max)fail(`${label} must be ${min}–${max}`);return n; }
function getOlt(id) { return db.prepare('SELECT * FROM olt_devices WHERE id=?').get(id)||fail('OLT not found',404); }
function wrap(fn) { return async(req,res)=>{try {await fn(req,res);}catch(e){const conflict=/UNIQUE constraint/.test(e.message); res.status(conflict?409:e.status||500).json({error:conflict?'That address, serial, linked device, or ONU position already exists.':e.status?e.message:'Unable to complete OLT operation.'});}}; }
function validateOlt(b,id) {
 const name=text(b.name),host=text(b.host); if(!name)fail('OLT name is required');
 if(!net.isIP(host))fail('Enter a valid management IPv4 or IPv6 address');
 if(!['VSOL','HSGQ','Other'].includes(b.vendor))fail('Select an OLT vendor');
 if(!['GPON','EPON','XGS-PON'].includes(b.technology))fail('Select a PON technology');
 const count=integer(b.pon_count,'PON ports',1,128),capacity=integer(b.capacity,'ONUs per port',1,256);
 const low=optionalNumber(b.rx_low,'Low RX threshold',-50,10),high=optionalNumber(b.rx_high,'High RX threshold',-50,10);
 if(low==null||high==null||low>=high)fail('Low RX threshold must be below high RX threshold');
 const link=b.network_device_id?integer(b.network_device_id,'Monitor device',1,2147483647):null;
 if(link&&!db.prepare("SELECT id FROM network_devices WHERE id=? AND type='olt'").get(link))fail('Choose an OLT from Network Monitor');
 if(id&&db.prepare('SELECT id FROM olt_onus WHERE olt_id=? AND (pon>? OR onu_no>?) LIMIT 1').get(id,count,capacity))fail('Existing ONU positions exceed the proposed port limits');
 return [name,b.vendor,text(b.model),host,text(b.site),b.technology,count,capacity,low,high,link,text(b.notes,2000)];
}
function validateOnu(b,req,old) {
 const olt=getOlt(integer(b.olt_id,'OLT',1,2147483647));
 const pon=integer(b.pon,'PON port',1,olt.pon_count),num=integer(b.onu_no,'ONU number',1,olt.capacity);
 const serial=text(b.serial,80).toUpperCase();if(!/^[A-Z0-9:._-]{4,80}$/.test(serial))fail('Serial / MAC must contain 4–80 letters, numbers, or : . _ -');
 if(!['online','offline','los','disabled','unknown'].includes(b.status))fail('Invalid ONU status');
 const client=b.client_id?integer(b.client_id,'Client',1,2147483647):null;
 if(client!==(old?.client_id??null)&&!access.canAccessModule(req.user,'clients','read'))fail('Client access is required to change subscriber links',403);
 if(client&&!db.prepare('SELECT id FROM clients WHERE id=?').get(client))fail('Client not found');
 const vlan=b.vlan==null||b.vlan===''?null:integer(b.vlan,'VLAN',1,4094);
 const rx=optionalNumber(b.rx_dbm,'RX dBm',-50,10);
 let observed=null;
 if(b.observed_at){const date=new Date(b.observed_at);if(!Number.isFinite(date.getTime())||date.getTime()>Date.now()+60000)fail('Observation time must be a valid past time');observed=date.toISOString();}
 if((b.status!=='unknown'||rx!=null)&&!observed)fail('Observation time is required for status or optical readings');
 return [olt.id,pon,num,serial,text(b.name),client,vlan,b.status,rx,text(b.notes,2000),observed];
}
router.get('/',wrap((req,res)=>{
 const olts=db.prepare(`SELECT o.*,n.status monitor_status,n.checked_at monitor_checked_at,
 CASE WHEN length(c.community_secret)>0 THEN 1 ELSE 0 END snmp_configured,
 c.snmp_port,c.status snmp_status,c.checked_at snmp_checked_at,c.error snmp_error,
 (SELECT count(*) FROM olt_onus u WHERE u.olt_id=o.id) onu_count
 FROM olt_devices o LEFT JOIN network_devices n ON n.id=o.network_device_id
 LEFT JOIN olt_connections c ON c.olt_id=o.id ORDER BY o.name`).all();
 const onus=db.prepare(`SELECT u.*,c.name client_name,o.name olt_name,o.rx_low,o.rx_high FROM olt_onus u
 JOIN olt_devices o ON o.id=u.olt_id LEFT JOIN clients c ON c.id=u.client_id ORDER BY o.name,u.pon,u.onu_no`).all();
 if(!access.canAccessModule(req.user,'clients','read'))for(const u of onus)delete u.client_name;
 const live=db.prepare('SELECT * FROM olt_live_snapshots').all().map(s=>({...s,onus:JSON.parse(s.onus_json),onus_json:undefined}));
 res.json({olts,onus,live,can_write:access.canAccessModule(req.user,'olt','write'),can_configure:access.canAccessModule(req.user,'olt_config','write'),can_view_clients:access.canAccessModule(req.user,'clients','read'),source:'Live VSOL / HSGQ EPON discovery and a separate subscriber register. Live readings are refreshed every five minutes by default.'});
}));
router.get('/options',wrap((req,res)=>res.json({
 devices:db.prepare("SELECT id,name,ip,status FROM network_devices WHERE type='olt' ORDER BY name").all(),
 clients:access.canAccessModule(req.user,'clients','read')?db.prepare('SELECT id,name FROM clients ORDER BY name').all():[]
})));
router.get('/devices/:id/connection',wrap((req,res)=>{
 getOlt(req.params.id);const c=db.prepare('SELECT * FROM olt_connections WHERE olt_id=?').get(req.params.id);
 res.json({configured:!!c?.community_secret,write_configured:!!c?.write_community_secret,snmp_port:c?.snmp_port||161,response_host:c?.response_host||'',checked_at:c?.checked_at||null,status:c?.status||'not configured',system_info:c?.system_info?JSON.parse(c.system_info):null,error:c?.error||null});
}));
router.put('/devices/:id/connection',wrap((req,res)=>{
 getOlt(req.params.id);if(probing.has(String(req.params.id)))fail('Wait for the current system check to finish',409);
 const port=integer(req.body.snmp_port,'SNMP port',1,65535),value=req.body.community_secret;
 const existing=db.prepare('SELECT community_secret,response_host,write_community_secret FROM olt_connections WHERE olt_id=?').get(req.params.id);
 const reply=req.body.response_host===undefined?existing?.response_host||'':text(req.body.response_host,100);
 if(reply&&(!net.isIP(reply)||net.isIP(reply)!==net.isIP(getOlt(req.params.id).host)))fail('Enter a valid reply IP address of the same address family');
 if(value!=null&&typeof value!=='string')fail('Invalid community');
 if(value&&Buffer.byteLength(value)>128)fail('Community must be at most 128 bytes');
 const secret=req.body.clear_secret===true?'':value?secretbox.protect(value):existing?.community_secret||'';
 const writeValue=req.body.write_community_secret;
 if((writeValue||req.body.clear_write_secret===true)&&!access.canAccessModule(req.user,'olt_config','write'))fail('OLT Device Configuration permission is required',403);
 if(writeValue!=null&&(typeof writeValue!=='string'||Buffer.byteLength(writeValue)>128))fail('Invalid write community');
 const writeSecret=req.body.clear_write_secret===true?'':writeValue?secretbox.protect(writeValue):existing?.write_community_secret||'';
 db.prepare(`INSERT INTO olt_connections(olt_id,community_secret,snmp_port,response_host,write_community_secret) VALUES (?,?,?,?,?)
 ON CONFLICT(olt_id) DO UPDATE SET community_secret=excluded.community_secret,snmp_port=excluded.snmp_port,response_host=excluded.response_host,write_community_secret=excluded.write_community_secret,checked_at=NULL,status=NULL,system_info=NULL,error=NULL`).run(req.params.id,secret,port,reply,writeSecret);
 res.json({ok:true,configured:!!secret});
}));
function configContext(id,index){
 const o=getOlt(id),c=db.prepare('SELECT * FROM olt_connections WHERE olt_id=?').get(id);
 if(!c?.community_secret)fail('Configure the read-only SNMP connection first');
 const snap=db.prepare('SELECT * FROM olt_live_snapshots WHERE olt_id=?').get(id);
 if(!snap||snap.status!=='ok'||Date.now()-new Date(snap.observed_at).getTime()>900000)fail('Poll live ONUs successfully before configuring this device',409);
 const u=JSON.parse(snap.onus_json).find(u=>u.device_index===String(index));if(!u)fail('ONU not found in the current discovery',404);
 const cfg={host:o.host,port:c.snmp_port,response_host:c.response_host,community:secretbox.reveal(c.community_secret)};
 return {o,c,u,cfg};
}
function configFingerprint(ctx){return crypto.createHash('sha256').update(JSON.stringify([ctx.o.host,ctx.o.vendor,ctx.o.model,ctx.c.snmp_port,ctx.c.response_host,ctx.c.community_secret,ctx.c.write_community_secret,ctx.u.serial])).digest('hex');}
async function readConfiguration(ctx){
 const driver=discovery.driverFor(ctx.o);if(!driver)fail('Configuration driver is not available',400);
 let system;try{system=await snmp.readSystem(ctx.cfg);}catch(e){fail(e.message,502);}
 if(system.object_id!==driver.object_id)fail('OLT identity changed',409);
 try{return await configuration.read(ctx.cfg,ctx.o,ctx.u);}catch(e){fail(e.message,502);}
}
router.get('/devices/:id/onus/:index/config',wrap(async(req,res)=>{
 const id=String(req.params.id);if(probing.has(id))fail('An OLT operation is running. Try again shortly.',409);probing.add(id);
 try{const ctx=configContext(id,req.params.index),current=await readConfiguration(ctx);
 const history=db.prepare('SELECT id,created_at,finished_at,status,changes_json,error FROM olt_config_history WHERE olt_id=? AND device_index=? ORDER BY id DESC LIMIT 10').all(id,ctx.u.device_index).map(r=>({...r,changes:JSON.parse(r.changes_json),changes_json:undefined}));
 res.json({...current,serial:ctx.u.serial,pon:ctx.u.pon,onu_no:ctx.u.onu_no,write_configured:!!ctx.c.write_community_secret,history});
 }finally{probing.delete(id);}
}));
router.post('/devices/:id/onus/:index/config/preview',wrap(async(req,res)=>{
 if(!access.canAccessModule(req.user,'olt_config','write'))fail('OLT Device Configuration permission is required',403);
 const id=String(req.params.id);if(probing.has(id))fail('An OLT operation is running. Try again shortly.',409);probing.add(id);
 try{const ctx=configContext(id,req.params.index);if(!ctx.c.write_community_secret)fail('Save the OLT read-write SNMP community in connection settings first');
 const current=await readConfiguration(ctx);let diff;try{diff=configuration.changes(current,req.body.values);}catch(e){fail(e.message);}
 for(const [key,p] of configPlans)if(p.expires<Date.now())configPlans.delete(key);if(configPlans.size>=100)fail('Too many pending changes. Try again shortly.',429);
 const token=crypto.randomBytes(24).toString('hex'),expires=Date.now()+120000;
 configPlans.set(token,{id,index:ctx.u.device_index,user:String(req.user.id??req.user.role),fingerprint:configFingerprint(ctx),diff,expires});
 res.json({token,expires_at:new Date(expires).toISOString(),changes:diff,serial:ctx.u.serial,pon:ctx.u.pon,onu_no:ctx.u.onu_no,warning:'Applies to the physical ONU. Disabling its data channel interrupts customer service. Read-back confirms running settings; saving to startup configuration may still be required in the native interface.'});
 }finally{probing.delete(id);}
}));
router.post('/devices/:id/onus/:index/config/apply',wrap(async(req,res)=>{
 if(!access.canAccessModule(req.user,'olt_config','write'))fail('OLT Device Configuration permission is required',403);
 const id=String(req.params.id),token=String(req.body.token||''),plan=configPlans.get(token);
 if(!plan||plan.expires<Date.now()||plan.id!==id||plan.index!==String(req.params.index)||plan.user!==String(req.user.id??req.user.role))fail('Preview expired or does not belong to this ONU and user. Review the change again.',409);
 if(probing.has(id))fail('An OLT operation is running. Try again shortly.',409);probing.add(id);configPlans.delete(token);
 let historyId;
 try{const ctx=configContext(id,req.params.index);if(configFingerprint(ctx)!==plan.fingerprint)fail('Connection or ONU identity changed. Review the change again.',409);
 const current=await readConfiguration(ctx);
 if(plan.diff.some(d=>!current.fields.find(f=>f.key===d.key&&f.supported&&f.value===d.before)))fail('Device settings changed since preview. Reload and review again.',409);
 historyId=db.prepare("INSERT INTO olt_config_history(olt_id,device_index,serial,user_id,created_at,status,changes_json) VALUES (?,?,?,?,?,'applying',?)").run(id,ctx.u.device_index,ctx.u.serial,req.user.id||null,new Date().toISOString(),JSON.stringify(plan.diff)).lastInsertRowid;
 let applyError=null;try{await configuration.apply({...ctx.cfg,community:secretbox.reveal(ctx.c.write_community_secret)},ctx.o,ctx.u,plan.diff);}catch(e){applyError=e.message;}
 let after=null,readError=null;try{after=await configuration.read(ctx.cfg,ctx.o,ctx.u);}catch(e){readError=e.message;}
 const verified=after&&plan.diff.every(d=>after.fields.find(f=>f.key===d.key&&f.supported&&f.value===d.after));
 const status=verified?'verified':after?'not_verified':'unknown';
 const error=verified?null:readError||applyError||'Device values did not match the requested changes. Reload settings before retrying.';
 db.prepare('UPDATE olt_config_history SET status=?,error=?,finished_at=? WHERE id=?').run(status,error,new Date().toISOString(),historyId);
 db.prepare("UPDATE olt_live_snapshots SET status='error',error='Configuration attempt completed. Poll live ONUs to refresh status.' WHERE olt_id=?").run(id);
 res.status(verified?200:502).json({ok:!!verified,status,history_id:historyId,fields:after?.fields||[],error,persistence:'Running values only; startup persistence has not been verified.'});
 }catch(e){if(historyId)db.prepare("UPDATE olt_config_history SET status='unknown',error=?,finished_at=? WHERE id=?").run(String(e.message).slice(0,240),new Date().toISOString(),historyId);throw e;}finally{probing.delete(id);}
}));
async function discoverForOlt(oltId){
 const id=String(oltId),o=getOlt(id),c=db.prepare('SELECT * FROM olt_connections WHERE olt_id=?').get(id);
 const driver=discovery.driverFor(o);if(!driver)fail('Live discovery is not verified for this model. System monitoring and the ONU register remain available.',400);
 if(!c?.community_secret)fail('Configure read-only SNMP first');
 if(probing.has(id))fail('An OLT check is already running',409);
 probing.add(id);
 try{
  const cfg={host:o.host,port:c.snmp_port,response_host:c.response_host,community:secretbox.reveal(c.community_secret)};
  const system=await snmp.readSystem(cfg);
  if(system.object_id!==driver.object_id)fail('Device identity does not match the verified EPON driver',400);
  const rows=await driver.read(cfg);
  if(rows.some(r=>r.pon>o.pon_count||r.onu_no>o.capacity))fail('Discovered ONU positions exceed configured OLT limits. Correct the device limits before polling.',400);
  const observed=new Date().toISOString();
  db.prepare(`INSERT INTO olt_live_snapshots(olt_id,attempted_at,observed_at,status,error,onus_json) VALUES (?,?,?,'ok',NULL,?) ON CONFLICT(olt_id) DO UPDATE SET attempted_at=excluded.attempted_at,observed_at=excluded.observed_at,status='ok',error=NULL,onus_json=excluded.onus_json`).run(id,observed,observed,JSON.stringify(rows));
  return {ok:true,count:rows.length,online:rows.filter(r=>r.status==='online').length,observed_at:observed};
 }catch(e){
  const message=String(e.message).slice(0,240);
  db.prepare(`INSERT INTO olt_live_snapshots(olt_id,attempted_at,status,error) VALUES (?,?,'error',?) ON CONFLICT(olt_id) DO UPDATE SET attempted_at=excluded.attempted_at,status='error',error=excluded.error`).run(id,new Date().toISOString(),message);
  fail(message,e.status||502);
 }finally{probing.delete(id);}
}
router.post('/devices/:id/discover',wrap(async(req,res)=>res.json(await discoverForOlt(req.params.id))));
async function readSystemForOlt(oltId){
 const id=String(oltId),o=getOlt(id),c=db.prepare('SELECT * FROM olt_connections WHERE olt_id=?').get(id);
 if(!c?.community_secret)fail('Save the read-only SNMP community in connection settings first');
 if(probing.has(id))fail('A system check is already running',409);
 probing.add(id);
 try {
  const data=await snmp.readSystem({host:o.host,port:c.snmp_port,response_host:c.response_host,community:secretbox.reveal(c.community_secret)});
  db.prepare("UPDATE olt_connections SET checked_at=datetime('now','localtime'),status='ok',system_info=?,error=NULL WHERE olt_id=?").run(JSON.stringify(data),id);
  return {ok:true,system_info:data};
 }catch(e){
  const message=String(e.message).slice(0,240);
  db.prepare("UPDATE olt_connections SET checked_at=datetime('now','localtime'),status='error',error=?,system_info=NULL WHERE olt_id=?").run(message,id);
  fail(message,502);
 }finally{probing.delete(id);}
}
router.post('/devices/:id/read-system',wrap(async(req,res)=>res.json(await readSystemForOlt(req.params.id))));
let polling=false;
router.pollConnections=async()=>{
 if(polling)return 'OLT polling already running';
 polling=true;let ok=0,failed=0;
 let discovered=0,discoveryFailed=0;
 try{const rows=db.prepare("SELECT c.olt_id,o.vendor,o.technology,o.model FROM olt_connections c JOIN olt_devices o ON o.id=c.olt_id WHERE c.community_secret<>''").all();for(const row of rows){if(probing.has(String(row.olt_id)))continue;try{await readSystemForOlt(row.olt_id);ok++;if(discovery.driverFor(row)){try{await discoverForOlt(row.olt_id);discovered++;}catch(_){discoveryFailed++;}}}catch(_){failed++;}}return `OLT SNMP: ${ok} connected, ${failed} failed; ONU discovery: ${discovered} updated, ${discoveryFailed} failed`;}finally{polling=false;}
};
router.post('/devices',wrap((req,res)=>{const values=validateOlt(req.body);const r=db.prepare('INSERT INTO olt_devices (name,vendor,model,host,site,technology,pon_count,capacity,rx_low,rx_high,network_device_id,notes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(...values);res.status(201).json({id:r.lastInsertRowid});}));
router.put('/devices/:id',wrap((req,res)=>{const o=getOlt(req.params.id);if(probing.has(String(o.id)))fail('Wait for the current system check to finish',409);const values=validateOlt(req.body,o.id);db.transaction(()=>{db.prepare('UPDATE olt_devices SET name=?,vendor=?,model=?,host=?,site=?,technology=?,pon_count=?,capacity=?,rx_low=?,rx_high=?,network_device_id=?,notes=? WHERE id=?').run(...values,o.id);if(o.host!==values[3])db.prepare('DELETE FROM olt_connections WHERE olt_id=?').run(o.id);if(o.host!==values[3]||o.vendor!==values[1]||o.model!==values[2]||o.technology!==values[5])db.prepare('DELETE FROM olt_live_snapshots WHERE olt_id=?').run(o.id);})();res.json({ok:true});}));
router.delete('/devices/:id',wrap((req,res)=>{getOlt(req.params.id);if(probing.has(String(req.params.id)))fail('Wait for the current system check to finish',409);if(db.prepare('SELECT id FROM olt_onus WHERE olt_id=? LIMIT 1').get(req.params.id))fail('Move or remove the ONU records before deleting this OLT',409);db.prepare('DELETE FROM olt_devices WHERE id=?').run(req.params.id);res.json({ok:true});}));
router.post('/onus',wrap((req,res)=>{const values=validateOnu(req.body,req);const r=db.prepare('INSERT INTO olt_onus (olt_id,pon,onu_no,serial,name,client_id,vlan,status,rx_dbm,notes,observed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(...values);res.status(201).json({id:r.lastInsertRowid});}));
router.put('/onus/:id',wrap((req,res)=>{const old=db.prepare('SELECT id,client_id FROM olt_onus WHERE id=?').get(req.params.id);if(!old)fail('ONU not found',404);const values=validateOnu(req.body,req,old);db.prepare("UPDATE olt_onus SET olt_id=?,pon=?,onu_no=?,serial=?,name=?,client_id=?,vlan=?,status=?,rx_dbm=?,notes=?,observed_at=?,updated_at=datetime('now','localtime') WHERE id=?").run(...values,req.params.id);res.json({ok:true});}));
router.delete('/onus/:id',wrap((req,res)=>{const r=db.prepare('DELETE FROM olt_onus WHERE id=?').run(req.params.id);if(!r.changes)fail('ONU not found',404);res.json({ok:true});}));
module.exports=router;
