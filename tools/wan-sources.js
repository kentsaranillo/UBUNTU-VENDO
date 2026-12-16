'use strict';
const {createHash}=require('node:crypto'),net=require('node:net');
const PREFIX='network_interface_config:';
function pppInterfaceName(name){return 'ppp-'+createHash('sha256').update(name).digest('hex').slice(0,8);}
function configs(values){const result={};for(const [key,value]of Object.entries(values)){if(!key.startsWith(PREFIX))continue;try{const config=JSON.parse(value);if(['dhcp','static','pppoe'].includes(config?.mode))result[key.slice(PREFIX.length)]=config;}catch{}}return result;}
function runtimeName(name,config){return config?.mode==='pppoe'?pppInterfaceName(name):name;}
function netplanYaml(items){
 const lines=['network:','  version: 2','  renderer: networkd','  ethernets:'];
 const physical=new Map(items.filter(item=>!item.vlan_id).map(item=>[item.interface,item]));
 for(const item of items.filter(item=>item.vlan_id))if(!physical.has(item.parent_interface))physical.set(item.parent_interface,{interface:item.parent_interface,mode:'transport'});
 function append(item,indent){const p=' '.repeat(indent);lines.push(`${p}optional: true`);if(item.mode==='transport')return;lines.push(`${p}dhcp4: ${item.mode==='dhcp'?'true':'false'}`,`${p}dhcp6: false`);
  if(item.mode==='dhcp')lines.push(`${p}dhcp4-overrides:`,`${p}  route-metric: ${Number(item.cost)||100}`);
  if(item.mode==='static'){lines.push(`${p}addresses:`,`${p}  - ${item.address}`);if(item.gateway)lines.push(`${p}routes:`,`${p}  - to: default`,`${p}    via: ${item.gateway}`,`${p}    metric: ${Number(item.cost)||100}`);}
  if(item.dns?.length)lines.push(`${p}nameservers:`,`${p}  addresses:`,...item.dns.map(ip=>`${p}    - ${ip}`));
 }
 for(const item of physical.values()){lines.push(`    ${item.interface}:`);append(item,6);}
 const vlans=items.filter(item=>item.vlan_id);if(vlans.length)lines.push('  vlans:');
 for(const item of vlans){lines.push(`    ${item.interface}:`,`      id: ${item.vlan_id}`,`      link: ${item.parent_interface}`);append(item,6);}
 return lines.join('\n')+'\n';
}
function resolveWans(rows,values,run){
 const definitions=configs(values);
 return rows.map(row=>{
  const config=definitions[row.interface],name=runtimeName(row.interface,config),ppp=config?.mode==='pppoe',automatic=ppp||config?.mode==='dhcp'||(!config?.gateway&&(row.gateway_auto===true||!row.gateway));
  let gateway=config?.mode==='static'&&config.gateway?config.gateway:row.gateway||'';
  if(automatic){const routes=JSON.parse(run('/usr/sbin/ip',['-j','-4','route','show','default','dev',name],true)||'[]');gateway=routes.filter(route=>route.gateway&&!['186','bgp'].includes(String(route.protocol))).sort((a,b)=>(a.protocol==='dhcp'?0:1)-(b.protocol==='dhcp'?0:1)||Number(a.metric||0)-Number(b.metric||0))[0]?.gateway||'';}
  return {...row,source_interface:row.interface,source_mode:config?.mode||'existing',interface:name,gateway,point_to_point:ppp,gateway_auto:automatic,unresolved:!ppp&&!net.isIPv4(gateway)};
 });
}
function routeDefault(wan){return [...(!wan.point_to_point&&wan.gateway?['via',wan.gateway]:[]),'dev',wan.interface,...(!wan.point_to_point&&wan.gateway?['onlink']:[])];}
function settingsSignature(values){
 // Access acknowledgements refresh independently of WAN configuration. They
 // must not discard completed probes while the network revision is unchanged.
 return JSON.stringify(Object.keys(values).filter(key=>key!=='customer_bypass_applied').sort().map(key=>[key,values[key]]));
}
module.exports={pppInterfaceName,runtimeName,configs,netplanYaml,resolveWans,routeDefault,settingsSignature};
