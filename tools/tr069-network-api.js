'use strict';
const crypto=require('node:crypto'),fs=require('node:fs'),network=require('./tr069-network'),changes=require('./network-changes'),localAcsState=require('./local-acs');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
const fingerprint=config=>crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex');
function context(values,zones,interfaces){
 const configs=require('./wan-sources').configs(values);let rows=[];try{rows=JSON.parse(values.multi_wan_config||'[]');}catch{}
 for(const [name,c]of Object.entries(configs))if([values.network_customer_if,values.network_bridge_if].includes(name)&&c.mode==='static'&&!c.gateway&&!c.vlan_id&&zones.some(z=>z.enabled&&!z.managed&&z.gateway===String(c.address).split('/')[0]))delete configs[name];
 return {zones,interfaces,wans:[...new Set([values.network_wan_if,...rows.flatMap(r=>[r.interface,r.source_interface]),...Object.keys(configs)].filter(Boolean))],wanConfigs:configs,subscriber:{...require('./subscribers').defaults(),...JSON.parse(values.network_subscriber_server||'{}')}};
}
async function hasLocalCpes(){
 const response=await fetch('http://127.0.0.1:7557/devices/?projection=_id&limit=1',{redirect:'error',signal:AbortSignal.timeout(4000)});
 if(!response.ok||!response.body)fail('Local ACS could not verify enrolled devices. No management settings were changed.',409);
 const reader=response.body.getReader();let size=0,text='';try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>8192)fail('Local ACS enrollment check exceeded its limit',409);text+=Buffer.from(part.value).toString('utf8');}}finally{await reader.cancel().catch(()=>{});}
 let devices;try{devices=JSON.parse(text);}catch{fail('Local ACS returned an invalid enrollment check',409);}if(!Array.isArray(devices))fail('Local ACS returned an invalid enrollment check',409);return devices.length>0;
}
function create({db,json,readBody,settingsMap,systemSnapshot,event=async()=>{},leases=()=>[],localAcs=()=>localAcsState.localAcs(),hasDevices=hasLocalCpes}){
 return async function(req,res,method,path,user){
  if(path!=='/api/admin/network/tr069-management')return false;
  const manage=['owner','admin'].includes(user.role);if(!manage)fail('Only administrators can access the ONU management network',403);
  const values=await settingsMap(),prior=network.read(values[network.KEY]);
  if(method==='GET'){
   const range=require('./network-insights').range(prior.subnet),ip=require('./network-insights').ip;
   const clients=prior.enabled?leases().filter(l=>range&&ip(l.ip)>=range.start&&ip(l.ip)<=range.end&&(!l.expires_at||Date.parse(l.expires_at)>Date.now())):[];
   const pending=await changes.current(db),local=localAcs(),interfaces=systemSnapshot().interfaces||[],ctx=context(values,await db.all('SELECT * FROM zones'),interfaces),excluded=new Set(ctx.wans);
   const workerErrors=(await db.all("SELECT worker,error FROM network_worker_state WHERE worker IN ('vlan','acs') AND error IS NOT NULL")).filter(v=>v.worker==='vlan'||prior.automatic_acs);
   json(res,200,{worker_errors:workerErrors,interfaces:interfaces.filter(i=>/^[A-Za-z0-9_-]{1,15}$/.test(i.ifname||'')&&!['lo',network.BRIDGE].includes(i.ifname)&&!excluded.has(i.ifname)).map(i=>({name:i.ifname})),local_acs:local?{cwmp_url:local.cwmp_url,certificate_expires_at:local.certificate_expires_at}:null,ingress:require('./tr069-ingress-worker').readStatus(),change:pending?{id:pending.id,state:pending.state,error:pending.error,deadline:pending.deadline}:null,config:{...prior,parent_interface:prior.parent_interface||values.network_customer_if||''},fingerprint:fingerprint(prior),actual:network.status({fs}),leases:clients,permissions:{manage},pending_change:pending?.id||null});return true;
  }
  if(method!=='POST')fail('Use GET or POST',405);
  if(!manage)fail('Only administrators can configure the ONU management network',403);
  if(!req.networkChange)fail('The network coordinator is required',409);
  const body=await readBody(req);if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['config','expected_fingerprint'].includes(k)))fail('Send a management network configuration');
  if(body.expected_fingerprint!==fingerprint(prior))fail('Management network settings changed. Reload before saving.',409);
  const zones=await db.all('SELECT * FROM zones'),config=network.validate(body.config,{...context(values,zones,systemSnapshot().interfaces),prior});
  const transportChanged=['enabled','parent_interface','vlan_id','subnet','gateway','acs_port'].some(k=>config[k]!==prior[k]);
  if(prior.enabled&&transportChanged&&localAcs()&&!prior.automatic_acs&&!config.automatic_acs)fail('Enable automatic ACS synchronization with the current settings before changing the management endpoint.',409);
  if(config.automatic_acs&&!prior.automatic_acs){const local=localAcs();if(!local||!prior.enabled||transportChanged||local.cwmp_url!=='https://'+prior.gateway+':'+prior.acs_port+'/')fail('Enable automatic ACS first with the current, matching management network settings. Apply network changes after it reports Applied.',409);}
  if(prior.automatic_acs&&!config.automatic_acs&&transportChanged)fail('Keep automatic ACS enabled while changing the management network. Disable automation in a separate save.',409);
  if(transportChanged&&prior.enabled&&(prior.automatic_acs||config.automatic_acs)){if(await localAcsState.hasCachedCpes(db)||await hasDevices())fail('Enrolled ONUs require a separate migration plan before changing the management VLAN, address, port or enabled state.',409);}

  await db.transaction(async()=>{
   await db.query('INSERT INTO settings(key,value,updated_at) VALUES($1,$2,now()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()',[network.KEY,JSON.stringify(config)]);
   await event('warning','network.tr069_management_saved','ONU management network settings saved',{actor:user.username,vlan_id:config.vlan_id,enabled:config.enabled});
  });
  json(res,200,{saved:true,config,fingerprint:fingerprint(config),network_change_id:req.networkChange.id,message:'Management network staged. Verify DHCP, isolation and the matching ACS certificate before confirming the network change.'});return true;
 };
}
module.exports={create,context,fingerprint,hasLocalCpes};
