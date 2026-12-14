'use strict';

const net=require('node:net'),subscribers=require('./subscribers');
const fail=(message,status=409)=>{throw Object.assign(Error(message),{status});};
const private4=value=>net.isIPv4(value)&&(value.startsWith('10.')||value.startsWith('192.168.')||(/^172\.(\d+)\./.test(value)&&+value.split('.')[1]>=16&&+value.split('.')[1]<=31));
function normalizeAddress(value){
 if(value===undefined)return undefined;
 if(typeof value!=='string'||value.length>15||value!==value.trim()||value&&!net.isIPv4(value))fail('Enter a valid subscriber IPv4 address',400);
 return value;
}
function subnetContains(subnet,ip){
 const match=typeof subnet==='string'&&/^([^/]+)\/(\d{1,2})$/.exec(subnet);
 if(!match||!net.isIPv4(match[1])||Number(match[2])>32)fail('Saved network subnets need administrator review before assigning a RouterOS address');
 const size=2**(32-Number(match[2]));return Math.floor(subscribers.ipnum(match[1])/size)===Math.floor(subscribers.ipnum(ip)/size);
}
function savedSubnet(value){
 let config;try{config=JSON.parse(value);}catch{fail('Saved network settings need administrator review before assigning a RouterOS address');}
 if(!config||typeof config!=='object'||Array.isArray(config)||typeof config.subnet!=='string'||!config.subnet)fail('Saved network settings need administrator review before assigning a RouterOS address');
 return config.subnet;
}
// Called inside the signup or policy transaction. A draft/policy holds its
// address through retries and suspension; this does not allocate from a pool.
async function assertRouterAddress(db,service,value){
 const ip=normalizeAddress(value)||'';
 if(!(await db.get("SELECT to_regclass('isp_routeros_adapters') IS NOT NULL AS ready"))?.ready)return ip;
 const adapter=await db.get('SELECT id FROM isp_routeros_adapters WHERE gateway_id=$1',[service.gateway_id]);if(!adapter)return ip;
 if(!private4(ip))fail('Enter the customer’s fixed private IPv4 address for this RouterOS gateway',400);
 await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-subscriber-address:'+(db.schema||'public')]);
 const draft=await db.get('SELECT ip_address FROM isp_service_access_drafts WHERE service_id=$1',[service.id]);
 if(draft?.ip_address&&draft.ip_address!==ip)fail('Use the fixed IPv4 address prepared for this subscriber; address changes require migration review');
 const binding=await db.get('SELECT adapter_id,ip_address FROM isp_routeros_bindings WHERE service_id=$1',[service.id]);
 if(binding&&(binding.adapter_id!==adapter.id||binding.ip_address!==ip))fail('Existing RouterOS addresses require an explicit gateway or address migration');
 const conflict=await db.get(`SELECT 1 FROM isp_service_access_drafts WHERE ip_address=$1 AND service_id<>$2
 UNION ALL SELECT 1 FROM isp_service_policies WHERE ip_address=$1 AND service_id<>$2
 UNION ALL SELECT 1 FROM subscriber_accounts WHERE ip_address=$1
 UNION ALL SELECT 1 FROM isp_routeros_bindings WHERE ip_address=$1 AND service_id<>$2 LIMIT 1`,[ip,service.id]);
 if(conflict)fail('That subscriber IPv4 address is already assigned. Choose an unused address.');
 const rows=await db.all('SELECT key,value FROM settings WHERE key=ANY($1::text[])',[[subscribers.KEY,'network_tr069_management']]);
 for(const row of rows)if(row.value&&subnetContains(savedSubnet(row.value),ip))fail('RouterOS subscriber addresses must be outside the configured Vendo subscriber and management subnets');
 const zones=await db.all('SELECT subnet FROM zones');
 for(const zone of zones)if(zone.subnet&&subnetContains(zone.subnet,ip))fail('RouterOS subscriber addresses must be outside configured WiFi Vendo subnets');
 return ip;
}
module.exports={private4,normalizeAddress,subnetContains,assertRouterAddress};
