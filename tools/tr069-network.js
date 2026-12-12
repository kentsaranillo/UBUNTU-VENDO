'use strict';
const net=require('node:net');
const KEY='network_tr069_management',BRIDGE='br-tr069',TABLE='vendo_tr069_management',DIR='/run/debian-vendoos',MARKER=DIR+'/tr069-network-owned.json',STATUS=DIR+'/tr069-network-status.json';
const ALIAS_BRIDGE='vendo:tr069:bridge',ALIAS_VLAN='vendo:tr069:vlan';
const defaults=()=>({enabled:false,parent_interface:'',vlan_id:4091,subnet:'10.69.0.0/24',gateway:'10.69.0.1',pool_start:'10.69.0.10',pool_end:'10.69.0.250',acs_port:7548,automatic_acs:false,lease_minutes:720});
function fail(s){throw Object.assign(Error(s),{status:400});}
const name=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,15}$/.test(s);
const ipnum=s=>s.split('.').reduce((n,v)=>n*256+Number(v),0);
function range(s){const m=typeof s==='string'&&s.match(/^([^/]+)\/(\d{1,2})$/);if(!m||!net.isIPv4(m[1])||Number(m[2])>32)fail('Invalid IPv4 subnet');const prefix=Number(m[2]),size=2**(32-prefix),start=Math.floor(ipnum(m[1])/size)*size;return {start,end:start+size-1,prefix,address:m[1]};}
const overlaps=(a,b)=>a.start<=b.end&&b.start<=a.end;
function interfaceName(c){return c.parent_interface+'.'+c.vlan_id;}
function parentMatches(vlan,parent){
 if(!vlan||!parent||!Number.isInteger(parent.ifindex)||typeof parent.ifname!=='string')return false;
 const indexed=Object.hasOwn(vlan,'link_index'),named=Object.hasOwn(vlan,'link');
 if(indexed&&vlan.link_index!==parent.ifindex)return false;
 if(named&&vlan.link!==parent.ifname)return false;
 return indexed||named;
}
function read(value){if(value&&typeof value==='object'&&Object.hasOwn(value,KEY))value=value[KEY];if(value===undefined||value===null||value==='')return defaults();if(typeof value==='string'){try{value=JSON.parse(value);}catch{fail('Invalid TR-069 management settings');}}return validate(value);}
function validate(body,{zones=[],interfaces=[],wans=[],subscriber={},wanConfigs={},prior}={}){
 if(!body||typeof body!=='object'||Array.isArray(body))fail('Enter management network settings');const d=defaults();for(const k of Object.keys(body))if(!Object.hasOwn(d,k))fail('Unknown management network field: '+k);const c={...d,...body};
 if(typeof c.enabled!=='boolean')fail('Enabled must be true or false');if(c.parent_interface!==''&&!name(c.parent_interface))fail('Invalid management trunk interface');if(c.enabled&&!c.parent_interface)fail('Select a management trunk interface');
 if(!Number.isInteger(c.vlan_id)||c.vlan_id<1||c.vlan_id>4094)fail('Management VLAN must be 1–4094');if(typeof c.automatic_acs!=='boolean')fail('Automatic ACS must be true or false');if(c.parent_interface&&interfaceName(c).length>15)fail('Management VLAN interface name exceeds 15 characters');if(c.parent_interface===BRIDGE)fail('Management bridge cannot be its own parent');
 const r=range(c.subnet);if(r.prefix<8||r.prefix>30||ipnum(r.address)!==r.start)fail('Enter a canonical IPv4 network with prefix /8 to /30');for(const k of ['gateway','pool_start','pool_end'])if(!net.isIPv4(c[k])||ipnum(c[k])<=r.start||ipnum(c[k])>=r.end)fail(k+' must be a usable subnet address');if(ipnum(c.pool_start)>ipnum(c.pool_end)||ipnum(c.gateway)>=ipnum(c.pool_start)&&ipnum(c.gateway)<=ipnum(c.pool_end)||ipnum(c.pool_end)-ipnum(c.pool_start)>65534)fail('Invalid DHCP pool or pool includes gateway');if(!Number.isInteger(c.acs_port)||c.acs_port<1024||c.acs_port>65535||[3080,7547,7557,27018].includes(c.acs_port))fail('Choose an unoccupied ACS HTTPS port from 1024–65535, separate from the dashboard, NBI and engine');if(!['10.0.0.0/8','172.16.0.0/12','192.168.0.0/16'].some(n=>{const p=range(n);return r.start>=p.start&&r.end<=p.end;}))fail('Use a private IPv4 management subnet');
 if(!Number.isInteger(c.lease_minutes)||c.lease_minutes<5||c.lease_minutes>10080)fail('DHCP lease must be 5–10080 minutes');
 if(!c.enabled)return c;
 const ownNames=new Set([BRIDGE,interfaceName(c),...(prior?.parent_interface?[interfaceName(prior)]:[])]),own=new Set(interfaces.filter(i=>ownNames.has(i.ifname||i.name)&&i.ifalias===((i.ifname||i.name)===BRIDGE?ALIAS_BRIDGE:ALIAS_VLAN)).map(i=>i.ifname||i.name));
 const activeWans=(Array.isArray(wans)?wans:[]).filter(w=>w.enabled!==false);if(activeWans.some(w=>[typeof w==='string'?w:w.interface,w.source_interface,w.parent_interface].includes(c.parent_interface)))fail('Management VLAN cannot use a WAN parent');
 if(interfaces.length&&!interfaces.some(i=>(i.ifname||i.name)===c.parent_interface))fail('Management parent interface is unavailable');
 const check=(subnet)=>{if(!subnet)return;let other;try{other=range(subnet);}catch{fail('Cannot validate existing network subnet');}if(overlaps(r,other))fail('Management subnet overlaps an existing network');};
 for(const z of zones.filter(z=>z.enabled!==0&&z.enabled!==false)){if(z.parent_if===c.parent_interface&&Number(z.vlan_id)===c.vlan_id)fail('Management VLAN already belongs to customers');check(z.subnet);}
 if(subscriber.enabled){if(subscriber.parent_interface===c.parent_interface&&Number(subscriber.vlan_id)===c.vlan_id)fail('Management VLAN already belongs to subscribers');check(subscriber.subnet);}
 for(const [n,w]of Object.entries(wanConfigs||{})){if(n===interfaceName(c)||w.parent_interface===c.parent_interface&&Number(w.vlan_id)===c.vlan_id||n===c.parent_interface||w.parent_interface===c.parent_interface)fail('Management trunk conflicts with a WAN source');if(w.address)check(w.address);}
 for(const i of interfaces){if(own.has(i.ifname||i.name))continue;for(const a of i.addr_info||[])if(a.family==='inet'&&a.local&&Number.isInteger(a.prefixlen))check(a.local+'/'+a.prefixlen);}
 return c;
}
function dhcpConfig(input){const c=validate(input);if(!c.enabled)return '';const r=range(c.subnet),mask=[24,16,8,0].map(b=>Math.floor((2**32-2**(32-r.prefix))/2**b)%256).join('.');return ['# Dedicated TR-069 management; no captive access',`interface=${BRIDGE}`,`dhcp-range=set:tr069,${c.pool_start},${c.pool_end},${mask},${c.lease_minutes===720?'12h':c.lease_minutes+'m'}`,`dhcp-option=tag:tr069,option:router,${c.gateway}`,'dhcp-option=tag:tr069,option:dns-server'].join('\n')+'\n';}
function firewallRules(input,extra=[]){const c=validate(input),names=[...new Set([BRIDGE,...(c.parent_interface?[interfaceName(c)]:[]),...extra])];if(names.some(n=>!name(n.replaceAll('.','_'))))fail('Invalid firewall interface');const interfaces=names.map(n=>JSON.stringify(n)).join(', ');return `add table inet ${TABLE}\ndelete table inet ${TABLE}\ntable inet ${TABLE} {\n set interfaces { type ifname; elements = { ${interfaces} }; }\n chain input { type filter hook input priority -20; policy accept;\n ip daddr ${c.gateway} tcp dport ${c.acs_port} iifname != @interfaces iifname != "lo" counter drop comment "tr069_input_drop"\n iifname @interfaces meta nfproto ipv6 counter drop comment "tr069_input_drop"\n iifname @interfaces ip saddr { 0.0.0.0, ${c.subnet} } udp sport 68 udp dport 67 accept\n iifname @interfaces ip saddr ${c.subnet} ip daddr ${c.gateway} tcp dport ${c.acs_port} accept\n iifname @interfaces ip saddr ${c.subnet} ip daddr ${c.gateway} icmp type echo-request accept\n iifname @interfaces ip saddr ${c.subnet} ct state established,related accept\n iifname @interfaces counter drop comment "tr069_input_drop"\n }\n chain forward { type filter hook forward priority -20; policy accept; iifname @interfaces counter drop comment "tr069_forward_drop"; oifname @interfaces counter drop comment "tr069_forward_drop"; }\n}\n`;}
function load(fs,file){try{const st=fs.lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.uid!==0||(st.mode&0o022)||st.size>65536)throw Error('Unsafe management network state');return JSON.parse(fs.readFileSync(file,'utf8'));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
function write(fs,file,value){const mode=file===STATUS?0o644:0o600;fs.writeFileSync(file+'.tmp',JSON.stringify(value)+'\n',{mode});fs.chmodSync(file+'.tmp',mode);fs.renameSync(file+'.tmp',file);}
function status({fs=require('node:fs')}={}){return load(fs,STATUS)||{state:'unknown',sampled_at:null};}
function updateStatus({fs=require('node:fs'),...patch}={}){const allowed=['dhcp','dhcp_checked_at','acs','acs_checked_at'];for(const k of Object.keys(patch))if(!allowed.includes(k)||typeof patch[k]!=='string'||patch[k].length>120)fail('Invalid management status field');const out={...status({fs}),...patch,sampled_at:new Date().toISOString()};write(fs,STATUS,out);return out;}
const NETWORK_DIR='/run/systemd/network',PROFILE_PREFIX='# Managed by VendoOS TR-069 network\n';
function networkProfiles(c){const base=n=>PROFILE_PREFIX+'[Match]\nName='+n+'\n\n[Link]\nRequiredForOnline=no\n\n[Network]\nDHCP=no\nIPv6AcceptRA=no\nLinkLocalAddressing=no\nKeepConfiguration=static\nConfigureWithoutCarrier=yes\n';return {'bridge':base(BRIDGE)+'Address='+c.gateway+'/'+range(c.subnet).prefix+'\n','vlan':base(interfaceName(c))+'Bridge='+BRIDGE+'\n'};}
function syncProfiles(fs,run,c,pending=false,beforeChange=()=>{}){
 let changed=false;fs.mkdirSync(NETWORK_DIR,{recursive:true});
 for(const [kind,content]of Object.entries(networkProfiles(c))){
  const file=NETWORK_DIR+'/04-vendoos-tr069-'+kind+'.network';let previous=null;
  if(fs.existsSync(file)){const st=fs.lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.uid!==0||st.mode&0o022||st.size>8192)throw Error('Unsafe management network profile');previous=fs.readFileSync(file,'utf8');if(!previous.startsWith(PROFILE_PREFIX))throw Error('Refusing unowned management network profile');}
  if(!c.enabled){if(previous!==null){fs.unlinkSync(file);changed=true;}}
  else if(previous!==content){if(!changed)beforeChange();fs.writeFileSync(file+'.tmp',content,{mode:0o644});fs.chmodSync(file+'.tmp',0o644);fs.renameSync(file+'.tmp',file);changed=true;}
 }
 if(changed||pending)run('/usr/bin/networkctl',['reload']);return changed||pending;
}
function reconcile({fs=require('node:fs'),run,config,wans=[]}){
 const c=validate(config,{wans});if(typeof run!=='function')throw Error('Management command runner required');fs.mkdirSync(DIR,{recursive:true});
 const old=load(fs,MARKER);if(old&&(old.schema!==1||old.bridge!==BRIDGE||!name(String(old.vlan||'').replaceAll('.','_'))||!old.config))throw Error('Invalid management ownership marker');
 if(old){validate(old.config);if(old.vlan!==interfaceName(old.config)||old.addresses!==undefined&&(!Array.isArray(old.addresses)||old.addresses.length>4))throw Error('Invalid management ownership marker');for(const address of old.addresses||[])range(address);}
 const links=()=>JSON.parse(run('/usr/sbin/ip',['-j','-d','link','show'])||'[]');
 const find=(n)=>links().find(i=>i.ifname===n);
 const owned=(i,alias)=>{if(i&&i.ifalias!==alias)throw Error('Refusing unowned management interface '+i.ifname);return i;};
 function rules(extras=[]){const file=DIR+'/tr069-network.nft';fs.writeFileSync(file+'.tmp',firewallRules(c,extras),{mode:0o600});run('/usr/sbin/nft',['-c','-f',file+'.tmp']);run('/usr/sbin/nft',['-f',file+'.tmp']);fs.renameSync(file+'.tmp',file);}
 function remove(n,alias){const i=owned(find(n),alias);if(i)run('/usr/sbin/ip',['link','delete',n]);}
 const current=c.parent_interface?interfaceName(c):null;
 try{
  const existingBridge=owned(find(BRIDGE),ALIAS_BRIDGE);if(current)owned(find(current),ALIAS_VLAN);if(old)owned(find(old.vlan),ALIAS_VLAN);
  const qa=[];for(const i of links())if(existingBridge&&(i.master===BRIDGE||i.master===existingBridge.ifindex)&&![current,old?.vlan].includes(i.ifname)){const raw=find(String(i.ifname).replace(/\.\d+$/,''));if(i.ifalias!=='vendo:tr069:qa'||!new RegExp('^tq[0-9a-f]{8}\\.'+c.vlan_id+'$').test(i.ifname)||i.linkinfo?.info_kind!=='vlan'||Number(i.linkinfo.info_data?.id)!==c.vlan_id||!raw||raw.linkinfo?.info_kind!=='veth'||!parentMatches(i,raw))throw Error('Unrecognized member on management bridge');qa.push(i.ifname);}
  if(!c.enabled&&qa.length)throw Error('Remove active management QA ports before disabling the network');
  if(!c.enabled&&!old&&!existingBridge&&!links().some(i=>i.ifalias===ALIAS_VLAN)&&!run('/usr/sbin/nft',['list','table','inet',TABLE],true)){const out={state:'disabled',enabled:false,interface:BRIDGE,sampled_at:new Date().toISOString()};write(fs,STATUS,out);return out;}
  // Deny old and new paths before any link/address becomes reachable.
  rules([...(old?[old.vlan]:[]),...qa]);
  if(!c.enabled){if(old)remove(old.vlan,ALIAS_VLAN);remove(BRIDGE,ALIAS_BRIDGE);syncProfiles(fs,run,c);if(old)fs.unlinkSync(MARKER);run('/usr/sbin/nft',['delete','table','inet',TABLE]);const out={state:'disabled',enabled:false,interface:BRIDGE,sampled_at:new Date().toISOString()};write(fs,STATUS,out);return out;}
  if(!find(BRIDGE)){run('/usr/sbin/ip',['link','add','name',BRIDGE,'type','bridge']);run('/usr/sbin/ip',['link','set','dev',BRIDGE,'alias',ALIAS_BRIDGE]);}
  if(old&&old.vlan!==current)remove(old.vlan,ALIAS_VLAN);
  let vlan=find(current);if(!vlan){run('/usr/sbin/ip',['link','add','link',c.parent_interface,'name',current,'type','vlan','id',String(c.vlan_id)]);run('/usr/sbin/ip',['link','set','dev',current,'alias',ALIAS_VLAN]);vlan=find(current);}
  const parent=find(c.parent_interface);if(!parent||vlan?.linkinfo?.info_kind!=='vlan'||Number(vlan.linkinfo.info_data?.id)!==c.vlan_id||!parentMatches(vlan,parent))throw Error('Management VLAN identity mismatch');
  const bridge=find(BRIDGE);if(bridge?.linkinfo?.info_kind!=='bridge')throw Error('Management bridge identity mismatch');if(vlan.master&&vlan.master!==BRIDGE&&vlan.master!==bridge.ifindex)throw Error('Management VLAN is attached to another bridge');
  // Owned marker precedes activation so interrupted applies can be reconciled.
  const desired=c.gateway+'/'+range(c.subnet).prefix,knownAddresses=[...new Set([desired,...(old?[old.config.gateway+'/'+range(old.config.subnet).prefix,...(old.addresses||[])]:[])])];
  if(knownAddresses.length>4)throw Error('Resolve the interrupted management address change before changing settings again');
  const witness={schema:1,bridge:BRIDGE,vlan:current,config:c,addresses:knownAddresses,networkd_pending:!!old?.networkd_pending};write(fs,MARKER,witness);
  run('/usr/sbin/ip',['link','set','dev',current,'master',BRIDGE]);
  if(syncProfiles(fs,run,c,witness.networkd_pending,()=>{witness.networkd_pending=true;write(fs,MARKER,witness);})){run('/usr/bin/networkctl',['reconfigure',BRIDGE]);run('/usr/bin/networkctl',['reconfigure',current]);}
  for(const n of [BRIDGE,current]){const ipv6=('/proc/sys/net/ipv6/conf/'+n+'/disable_ipv6');if(fs.existsSync(ipv6))fs.writeFileSync(ipv6,'1');}
  const addresses=JSON.parse(run('/usr/sbin/ip',['-j','-4','address','show','dev',BRIDGE])||'[]').flatMap(i=>i.addr_info||[]);
  if(addresses.some(a=>!knownAddresses.includes(a.local+'/'+a.prefixlen)))throw Error('Unrecognized address on management bridge');
  for(const a of addresses){const value=a.local+'/'+a.prefixlen;if(value!==desired)run('/usr/sbin/ip',['address','del',value,'dev',BRIDGE]);}
  run('/usr/sbin/ip',['address','replace',desired,'dev',BRIDGE]);run('/usr/sbin/ip',['link','set','dev',BRIDGE,'up']);run('/usr/sbin/ip',['link','set','dev',current,'up']);rules(qa);
  write(fs,MARKER,{schema:1,bridge:BRIDGE,vlan:current,config:c,addresses:[desired]});
  const out={state:'applied',enabled:true,interface:BRIDGE,vlan_interface:current,gateway:c.gateway,subnet:c.subnet,acs_port:c.acs_port,firewall:'isolated',dhcp:'pending_worker',sampled_at:new Date().toISOString()};write(fs,STATUS,out);return out;
 }catch(e){try{write(fs,STATUS,{state:'failed',enabled:c.enabled,interface:BRIDGE,error:String(e.message).slice(0,240),sampled_at:new Date().toISOString()});}catch{}throw e;}
}
module.exports={KEY,BRIDGE,TABLE,defaults,read,validate,interfaceName,dhcpConfig,firewallRules,reconcile,status,updateStatus};
