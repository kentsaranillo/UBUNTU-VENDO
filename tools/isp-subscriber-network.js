'use strict';
const subscribers=require('./subscribers'),time=value=>value instanceof Date?value.getTime():Date.parse(value);
const fail=(message,status)=>{throw Object.assign(Error(message),{status});};
async function read(db,branch,now=Date.now()){
 const gateway=await db.get('SELECT id,name FROM isp_gateways WHERE branch_id=$1 AND local_node AND NOT revoked',[branch]);
 if(!gateway)return {branch_id:branch,available:false,scope:'remote'};
 const settings=await db.all('SELECT key,value,updated_at FROM settings WHERE key=ANY($1::text[])',[['network_customer_if',subscribers.KEY]]),values=Object.fromEntries(settings.map(r=>[r.key,r.value])),configuredAt=time(settings.find(r=>r.key===subscribers.KEY)?.updated_at);
 let config;try{const saved=values[subscribers.KEY]?JSON.parse(values[subscribers.KEY]):{};if(!saved||typeof saved!=='object'||Array.isArray(saved))throw Error();config=subscribers.validateServer({...subscribers.defaults(),parent_interface:values.network_customer_if||'',...saved});}catch{fail('Shared subscriber settings could not be read. Review the saved Vendo subscriber configuration.',503);}
 const [runtime,native,erp]=await Promise.all([
 db.get('SELECT sampled_at,payload FROM subscriber_runtime WHERE id=1'),
 db.all('SELECT kind,count(*) AS count FROM subscriber_accounts GROUP BY kind'),
 db.all('SELECT a.kind,count(*) AS count FROM isp_local_bindings b JOIN subscriber_accounts a ON a.id=b.account_id JOIN isp_services s ON s.id=b.service_id WHERE s.branch_id=$1 GROUP BY a.kind',[branch])
 ]);
 let observed={};try{observed=JSON.parse(runtime?.payload||'{}');}catch{}
 const stamp=time(runtime?.sampled_at),fresh=Number.isFinite(stamp)&&now-stamp>=-5000&&now-stamp<=20000,expected=config.parent_interface?config.parent_interface+'.'+config.vlan_id:null;
 const state=['applied','disabled','failed','applying','waiting','not_installed'].includes(observed?.state)?observed.state:'unknown';
 const matches=fresh&&Number.isFinite(configuredAt)&&stamp>=configuredAt&&(config.enabled?state==='applied'&&observed?.vlan===expected:state==='disabled');
 const counts=rows=>Object.fromEntries(['pppoe','ipoe'].map(kind=>[kind,Number(rows.find(r=>r.kind===kind)?.count||0)]));
 return {branch_id:branch,available:true,scope:'local',gateway:{id:gateway.id,name:gateway.name},configured:Object.hasOwn(values,subscribers.KEY),
 config,capacity:subscribers.capacity(config),interface:expected,observation:{state,fresh,current_config:Number.isFinite(configuredAt)&&stamp>=configuredAt,matches_desired:matches,sampled_at:Number.isFinite(stamp)?new Date(stamp).toISOString():null,has_error:Boolean(observed?.error)},
 accounts:{native:counts(native),erp_linked:counts(erp)},sampled_at:new Date(now).toISOString()};
}
async function handle({db,json},req,res,method,route,branch,user){
 if(route!=='subscriber-network')return false;
 await require('./isp-platform').allowed(db,user,branch);
 if(method!=='GET')fail('Shared subscriber status is read-only. Use the existing Vendo network controls to change server settings.',405);
 res.setHeader?.('Cache-Control','no-store');json(res,200,await read(db,branch));return true;
}
module.exports={read,handle};
