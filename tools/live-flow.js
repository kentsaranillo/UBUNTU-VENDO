'use strict';
// Connection metadata and counter deltas only. No packet payloads or access-rule changes.
const {isIPv4}=require('node:net'),{markFor}=require('./sticky-wan'),{range}=require('./network-insights'),{fresh}=require('./network-freshness');
const LIMIT=5000,STALE_MS=20000;
const integer=v=>/^\d+$/.test(String(v))&&Number.isSafeInteger(Number(v))?Number(v):null;
const number=v=>String(v).split('.').reduce((n,x)=>n*256+Number(x),0);
function parse(text,wans=[]){
 const marks=new Map(wans.map(w=>[markFor(w.interface),w.interface])),rows=[];
 for(const line of String(text).split('\n')){
  if(rows.length===LIMIT)break;
  const head=line.match(/^(?:ipv4\s+\d+\s+)?(tcp|udp|icmp|sctp|gre)\s+\d+\s+(\d+)/),tuples=[...line.matchAll(/\bsrc=([\d.]+) dst=([\d.]+)(?: sport=(\d+) dport=(\d+))?/g)];
  if(!head||tuples.length!==2||tuples.some(t=>!isIPv4(t[1])||!isIPv4(t[2])))continue;
  const tuple=t=>({source:t[1],destination:t[2],source_port:integer(t[3]),destination_port:integer(t[4])}),original=tuple(tuples[0]),reply=tuple(tuples[1]);
  const counters=[...line.matchAll(/\bpackets=(\d+) bytes=(\d+)/g)].map(m=>({packets:integer(m[1]),bytes:integer(m[2])}));
  const counted=counters.length===2&&counters.every(c=>c.packets!==null&&c.bytes!==null),mark=Number(line.match(/\bmark=(0x[0-9a-f]+|\d+)/i)?.[1]||0),kernelId=[...line.matchAll(/\bid=(\d+)/g)].at(-1)?.[1]||null;
  // Include both tuples so an ID or ephemeral port reused by a new flow cannot inherit a rate.
  const key=[kernelId||'',head[1],original.source,original.destination,original.source_port,original.destination_port,reply.source,reply.destination,reply.source_port,reply.destination_port].join('|');
  rows.push({id:key,kernel_id:kernelId,protocol:head[1],state:line.match(/\b(ESTABLISHED|SYN_SENT|SYN_RECV|FIN_WAIT|CLOSE_WAIT|TIME_WAIT|LAST_ACK|CLOSE|LISTEN|UNREPLIED|ASSURED)\b/)?.[1]||'TRACKED',timeout_seconds:integer(head[2]),original,reply,mark,wan:marks.get(mark)||null,route:marks.has(mark)?'marked':mark?'policy':'system',counters:counted?{original:counters[0],reply:counters[1]}:null});
 }
 return rows;
}
function accounting(fs,enable=true){
 const path='/proc/sys/net/netfilter/nf_conntrack_acct';
 try{let enabled=fs.readFileSync(path,'utf8').trim()==='1';if(enable&&!enabled){fs.writeFileSync(path,'1\n');enabled=fs.readFileSync(path,'utf8').trim()==='1';}return {enabled,error:null};}
 catch{return {enabled:false,error:'Per-flow byte accounting is unavailable. Connections and WAN totals remain visible.'};}
}
async function collect(exec){
 try{const {stdout}=await exec('/usr/sbin/conntrack',['-L','-f','ipv4','-o','extended,id'],{timeout:4000,maxBuffer:2*1024*1024});return {text:stdout,available:true,partial:String(stdout).split('\n').filter(Boolean).length>LIMIT,error:null};}
 catch(e){const text=String(e.stdout||'');return {text,available:Boolean(text),partial:Boolean(text),error:e.code==='ENOENT'?'Connection tracking is unavailable.':e.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER'?'Connection sample reached its size limit.':e.killed?'Connection sample timed out.':'Connection sample could not be completed.'};}
}
function zoneLookup(zones){const networks=zones.filter(z=>z.enabled!==0&&z.enabled!==false).map(z=>({zone:z,r:range(z.subnet)})).filter(z=>z.r).sort((a,b)=>b.r.prefix-a.r.prefix);return address=>{const n=number(address);return networks.find(({zone,r})=>n>r.start&&n<r.end&&address!==zone.gateway)?.zone;};}
function service(protocol,port){return ({'tcp:443':'HTTPS','udp:443':'QUIC / HTTPS','tcp:80':'HTTP','tcp:53':'DNS','udp:53':'DNS','udp:123':'NTP','tcp:22':'SSH','tcp:853':'DNS over TLS','udp:67':'DHCP','udp:68':'DHCP'})[protocol+':'+port]||protocol.toUpperCase();}
function createSampler(){
 let previous=new Map(),previousWans=new Map(),lastAt=null,history=[];
 function sample({text='',wans=[],zones=[],leases=[],interfaces=[],at=Date.now(),enabled=false,available=true,partial=false,error=null,kernel_count=null,kernel_max=null}){
  const elapsed=lastAt===null?null:(at-lastAt)/1000,validTime=elapsed>0&&elapsed<=30,findZone=zoneLookup(zones),identities=new Map(leases.map(l=>[l.ip,l])),next=new Map();
  const rows=parse(text,wans).map(flow=>{
   const outgoing=findZone(flow.original.source),replyCustomer=outgoing?null:findZone(flow.reply.source),incoming=outgoing?null:replyCustomer||findZone(flow.original.destination),zone=outgoing||incoming;
   const source=outgoing?flow.original.source:incoming?(findZone(flow.reply.source)?flow.reply.source:flow.original.destination):flow.original.source;
   const destination=incoming?flow.original.source:flow.original.destination,sourcePort=incoming?(replyCustomer?flow.reply.source_port:flow.original.destination_port):flow.original.source_port,destinationPort=incoming?flow.original.source_port:flow.original.destination_port;
   const lease=identities.get(source),prior=previous.get(flow.id),counts=flow.counters,old=prior?.counters;
   const measured=Boolean(validTime&&counts&&old&&['original','reply'].every(d=>counts[d].bytes>=old[d].bytes&&counts[d].packets>=old[d].packets));
   const upload=counts?(incoming?counts.reply:counts.original):null,download=counts?(incoming?counts.original:counts.reply):null,oldUpload=old?(incoming?old.reply:old.original):null,oldDownload=old?(incoming?old.original:old.reply):null;
   const firstSeen=prior?.first_seen_at||new Date(at).toISOString();next.set(flow.id,{counters:counts,first_seen_at:firstSeen});
   return {...flow,source,source_port:sourcePort,destination,destination_port:destinationPort,service:service(flow.protocol,incoming?sourcePort:destinationPort),scope:zone?'customer':'system',client_name:lease?.hostname||source,client_mac:lease?.mac||null,zone:zone?.name||null,vlan:zone?.vlan_id??null,first_seen_at:firstSeen,download_bytes:download?.bytes??null,upload_bytes:upload?.bytes??null,download_bps:measured?Math.round((download.bytes-oldDownload.bytes)*8/elapsed):null,upload_bps:measured?Math.round((upload.bytes-oldUpload.bytes)*8/elapsed):null,rate_state:!counts?'unavailable':measured?'measured':old&&validTime?'counter_reset':'warming'};
  });
  const wanRows=wans.map(w=>{
   const current=interfaces.find(i=>i.interface===w.interface),old=previousWans.get(w.interface),valid=Boolean(validTime&&current&&old&&current.ifindex===old.ifindex&&['rx_bytes','tx_bytes'].every(k=>Number.isSafeInteger(current[k])&&Number.isSafeInteger(old[k])&&current[k]>=old[k]));
   const healthFresh=fresh(w.last_checked,30000,at);
   return {interface:w.interface,online:healthFresh&&typeof w.online==='boolean'?w.online:null,stale:!healthFresh,draining:w.draining===true,flow_count:rows.filter(r=>r.wan===w.interface).length,rx_bps:valid?Math.round((current.rx_bytes-old.rx_bytes)*8/elapsed):null,tx_bps:valid?Math.round((current.tx_bytes-old.tx_bytes)*8/elapsed):null};
  });
  const point={at:new Date(at).toISOString(),download_bps:wanRows.every(w=>w.rx_bps!==null)&&wanRows.length?wanRows.reduce((n,w)=>n+w.rx_bps,0):null,upload_bps:wanRows.every(w=>w.tx_bps!==null)&&wanRows.length?wanRows.reduce((n,w)=>n+w.tx_bps,0):null};
  history=[...history.filter(h=>at-Date.parse(h.at)<300000),point].slice(-60);previous=next;previousWans=new Map(interfaces.map(i=>[i.interface,i]));lastAt=at;
  return {sampled_at:new Date(at).toISOString(),interval_ms:elapsed===null?null:Math.round(elapsed*1000),refresh_ms:5000,stale_after_ms:STALE_MS,available,partial:partial||rows.length===LIMIT,error,accounting_enabled:enabled,kernel_count,kernel_max,sample_limit:LIMIT,sampled:rows.length,wans:wanRows,history,rows};
 }
 return {sample};
}
function readWanCounters(fs,wans){return wans.map(w=>{const base='/sys/class/net/'+w.interface,read=n=>{try{return integer(fs.readFileSync(base+'/'+n,'utf8').trim());}catch{return null;}};return {interface:w.interface,ifindex:read('ifindex'),rx_bytes:read('statistics/rx_bytes'),tx_bytes:read('statistics/tx_bytes')};});}
function response(data,params=new URLSearchParams(),now=Date.now()){
 const stale=!Number.isFinite(Date.parse(data?.sampled_at))||now-Date.parse(data.sampled_at)>STALE_MS||now-Date.parse(data.sampled_at)<-5000;
 const q=String(params.get('search')||'').trim().toLowerCase().slice(0,128),protocol=params.get('protocol'),wan=params.get('wan'),scope=params.get('scope')==='all'?'all':'customer',view=params.get('view')==='clients'?'clients':'flows',status=params.get('state');
 const zone=params.get('zone'),vlan=params.get('vlan'),subnet=params.get('subnet'),network=subnet?range(subnet):null;
 const all=(data?.rows||[]).slice(0,LIMIT),filtered=all.filter(r=>(scope==='all'||r.scope==='customer')&&(!zone||String(r.zone||'')===zone)&&(!vlan||Number.isInteger(Number(vlan))&&Number(vlan)>=1&&Number(vlan)<=4094&&r.vlan!=null&&Number(r.vlan)===Number(vlan))&&(!subnet||network&&number(r.source)>network.start&&number(r.source)<network.end)&&(!protocol||r.protocol===protocol)&&(!wan||(wan==='unmarked'?!r.wan:r.wan===wan))&&(!status||r.state===status)&&(!q||[r.source,r.destination,r.client_name,r.client_mac,r.service,r.source_port,r.destination_port,r.zone,r.wan].join(' ').toLowerCase().includes(q)));
 const measured=r=>!stale&&r.rate_state==='measured',rates=r=>({...r,download_bps:measured(r)?r.download_bps:null,upload_bps:measured(r)?r.upload_bps:null});
 const clients=new Map();for(const row of filtered){let c=clients.get(row.source);if(!c){c={id:row.source,source:row.source,client_name:row.client_name,client_mac:row.client_mac,zone:row.zone,vlan:row.vlan,flows:0,measured_flows:0,download_bps:null,upload_bps:null,wans:[],download_bytes:null,upload_bytes:null};clients.set(row.source,c);}c.flows++;if(row.wan&&!c.wans.includes(row.wan))c.wans.push(row.wan);if(measured(row)){c.measured_flows++;c.download_bps=(c.download_bps||0)+row.download_bps;c.upload_bps=(c.upload_bps||0)+row.upload_bps;}if(row.download_bytes!==null){c.download_bytes=(c.download_bytes||0)+row.download_bytes;c.upload_bytes=(c.upload_bytes||0)+row.upload_bytes;}}
 let rows=view==='clients'?[...clients.values()]:filtered.map(rates);const sort=params.get('sort')||'rate';rows.sort((a,b)=>sort==='client'?a.source.localeCompare(b.source,undefined,{numeric:true}):sort==='bytes'?(b.download_bytes||0)+(b.upload_bytes||0)-(a.download_bytes||0)-(a.upload_bytes||0):(b.download_bps??-1)+(b.upload_bps??-1)-(a.download_bps??-1)-(a.upload_bps??-1)||a.source.localeCompare(b.source,undefined,{numeric:true}));
 const limit=Math.min(200,Math.max(1,Math.floor(Number(params.get('limit'))||50))),pages=Math.max(1,Math.ceil(rows.length/limit)),page=Math.min(pages,Math.max(1,Math.floor(Number(params.get('page'))||1))),wanRows=(data?.wans||[]).map(w=>({...w,flow_count:filtered.filter(r=>r.wan===w.interface).length,rx_bps:stale?null:w.rx_bps,tx_bps:stale?null:w.tx_bps}));
 // Optional topology catalogue covers the whole bounded customer sample, before
 // VLAN filtering/pagination. No extra dump, probe or database read is needed.
 const topology=params.get('topology')==='1'?(()=>{const groups=new Map();for(const r of all){if(r.scope!=='customer')continue;const key='vlan:'+r.vlan+'|zone:'+(r.zone||'Unmapped');let g=groups.get(key);if(!g){g={key,vlan:r.vlan??null,zone:r.zone||null,clients:new Set(),flows:0,measured_flows:0,download_bps:null,upload_bps:null};groups.set(key,g);}g.clients.add(r.source);g.flows++;if(measured(r)){g.measured_flows++;g.download_bps=(g.download_bps||0)+r.download_bps;g.upload_bps=(g.upload_bps||0)+r.upload_bps;}}return {networks:[...groups.values()].map(g=>({...g,clients:g.clients.size}))};})():undefined;
 return {sampled_at:data?.sampled_at||null,server_time:new Date(now).toISOString(),stale,stale_after_ms:STALE_MS,available:data?.available??false,error:data?.error||null,partial:Boolean(data?.partial),accounting_enabled:Boolean(data?.accounting_enabled),kernel_count:data?.kernel_count??null,kernel_max:data?.kernel_max??null,sample_limit:LIMIT,sampled:all.length,scope,view,page,pages,limit,total:rows.length,rows:rows.slice((page-1)*limit,page*limit),wans:wanRows,history:(data?.history||[]).slice(-60),...(topology?{topology}:{}),summary:{flows:filtered.length,clients:clients.size,measured_flows:filtered.filter(measured).length,unmeasured_flows:filtered.filter(r=>!measured(r)).length,download_bps:wanRows.length&&wanRows.every(w=>w.rx_bps!==null)?wanRows.reduce((n,w)=>n+w.rx_bps,0):null,upload_bps:wanRows.length&&wanRows.every(w=>w.tx_bps!==null)?wanRows.reduce((n,w)=>n+w.tx_bps,0):null},options:{wans:[...new Set(all.map(r=>r.wan).filter(Boolean))],protocols:[...new Set(all.map(r=>r.protocol))].sort(),states:[...new Set(all.map(r=>r.state))].sort()}};
}
function createReader(fs,path='/run/debian-vendoos/live-flow.json'){let mtime=null,cached;return params=>{try{const next=fs.statSync(path).mtimeMs;if(next!==mtime){cached=JSON.parse(fs.readFileSync(path,'utf8'));mtime=next;}return response(cached,params);}catch{return response(null,params);}};}
module.exports={LIMIT,STALE_MS,parse,accounting,collect,createSampler,readWanCounters,response,createReader};
