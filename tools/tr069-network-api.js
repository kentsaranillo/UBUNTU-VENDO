'use strict';
const crypto=require('node:crypto'),fs=require('node:fs'),network=require('./tr069-network'),changes=require('./network-changes');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
const fingerprint=config=>crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex');
function context(values,zones,interfaces){
 const configs=require('./wan-sources').configs(values);let rows=[];try{rows=JSON.parse(values.multi_wan_config||'[]');}catch{}
 for(const [name,c]of Object.entries(configs))if([values.network_customer_if,values.network_bridge_if].includes(name)&&c.mode==='static'&&!c.gateway&&!c.vlan_id&&zones.some(z=>z.enabled&&!z.managed&&z.gateway===String(c.address).split('/')[0]))delete configs[name];
 return {zones,interfaces,wans:[...new Set([values.network_wan_if,...rows.flatMap(r=>[r.interface,r.source_interface]),...Object.keys(configs)].filter(Boolean))],wanConfigs:configs,subscriber:{...require('./subscribers').defaults(),...JSON.parse(values.network_subscriber_server||'{}')}};
}
function create({db,json,readBody,settingsMap,systemSnapshot,event=async()=>{},leases=()=>[]}){
 return async function(req,res,method,path,user){
  if(path!=='/api/admin/network/tr069-management')return false;
  const manage=['owner','admin'].includes(user.role);if(!manage)fail('Only administrators can access the ONU management network',403);
  const values=await settingsMap(),prior=network.read(values[network.KEY]);
  if(method==='GET'){
   const range=require('./network-insights').range(prior.subnet),ip=require('./network-insights').ip;
   const clients=prior.enabled?leases().filter(l=>range&&ip(l.ip)>=range.start&&ip(l.ip)<=range.end&&(!l.expires_at||Date.parse(l.expires_at)>Date.now())):[];
   json(res,200,{config:{...prior,parent_interface:prior.parent_interface||values.network_customer_if||''},fingerprint:fingerprint(prior),actual:network.status({fs}),leases:clients,permissions:{manage},pending_change:(await changes.current(db))?.id||null});return true;
  }
  if(method!=='POST')fail('Use GET or POST',405);
  if(!manage)fail('Only administrators can configure the ONU management network',403);
  if(!req.networkChange)fail('The network coordinator is required',409);
  const body=await readBody(req);if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['config','expected_fingerprint'].includes(k)))fail('Send a management network configuration');
  if(body.expected_fingerprint!==fingerprint(prior))fail('Management network settings changed. Reload before saving.',409);
  const zones=await db.all('SELECT * FROM zones'),config=network.validate(body.config,context(values,zones,systemSnapshot().interfaces));
  await db.transaction(async()=>{
   await db.query('INSERT INTO settings(key,value,updated_at) VALUES($1,$2,now()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()',[network.KEY,JSON.stringify(config)]);
   await event('warning','network.tr069_management_saved','ONU management network settings saved',{actor:user.username,vlan_id:config.vlan_id,enabled:config.enabled});
  });
  json(res,200,{saved:true,config,fingerprint:fingerprint(config),network_change_id:req.networkChange.id,message:'Management network staged. Verify DHCP, isolation and the matching ACS certificate before confirming the network change.'});return true;
 };
}
module.exports={create,context,fingerprint};
