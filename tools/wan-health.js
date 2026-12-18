'use strict';
const {fresh}=require('./network-freshness');
const HTTPS_TARGETS=[{provider:'cloudflare',host:'one.one.one.one',address:'1.1.1.1',path:'/cdn-cgi/trace'},{provider:'google',host:'dns.google',address:'8.8.8.8',path:'/'}];
const RESOLVERS=['8.8.8.8','1.1.1.1'];

function createWanProbe({run,execAsync,dnsProbe,previous=[]}){
 const states=new Map(previous.filter(w=>fresh(w.last_checked,30000)).map(w=>[w.interface,{online:w.online===true,failures:Number(w.failures)||0}]));
 async function https(interfaceName){
  const attempts=[];
  for(const target of HTTPS_TARGETS){
   try{
    await execAsync('/usr/bin/curl',['--silent','--show-error','--fail','--noproxy','*','--interface',interfaceName,'--connect-timeout','2','--max-time','4','--resolve',`${target.host}:443:${target.address}`,`https://${target.host}${target.path}`],{timeout:5000,maxBuffer:65536});
    attempts.push({provider:target.provider,address:target.address,ok:true});return {ok:true,attempts};
   }catch(error){attempts.push({provider:target.provider,address:target.address,ok:false,error:error.killed?'Probe deadline exceeded':String(error.stderr||error.message||'HTTPS probe failed').trim().slice(0,180)});}
  }
  return {ok:false,attempts};
 }
 async function dns(interfaceName){
  const attempts=await Promise.all(RESOLVERS.map(async server=>{
   const udp=await dnsProbe(server,'udp',null,interfaceName);
   if(udp.ok)return udp;
   return {...await dnsProbe(server,'tcp',null,interfaceName),udp_error:udp.error||'No usable UDP answer'};
  }));
  return {ok:attempts.some(p=>p.ok),attempts};
 }
 return async function probe(item){
  const link=JSON.parse(run('/usr/sbin/ip',['-j','link','show','dev',item.interface],true)||'[]')[0],cable=Boolean(link?.flags?.includes('LOWER_UP'));
  const output=cable?run('/usr/bin/ping',['-n','-I',item.interface,'-c','1','-W','1',item.health_target],true):'';
  const pingOk=/1 received|1 packets received/.test(output),match=output.match(/time[=<]([0-9.]+)/);
  const gatewayOk=Boolean(cable&&(item.point_to_point||(item.gateway&&/1 received|1 packets received/.test(run('/usr/bin/ping',['-n','-I',item.interface,'-c','1','-W','1',item.gateway],true)))));
  const [web,resolvers]=cable&&!item.unresolved?await Promise.all([https(item.interface),dns(item.interface)]):[{ok:false,attempts:[]},{ok:false,attempts:[]}];
  const ok=!item.unresolved&&cable&&web.ok&&resolvers.ok,prior=states.get(item.interface)||{online:false,failures:0},failures=ok?0:prior.failures+1;
  const online=!item.unresolved&&cable&&(ok||prior.online&&failures<2);
  const diagnosis=item.unresolved?'gateway_pending':item.point_to_point&&!cable?'pppoe_disconnected':!cable?'cable_disconnected':!web.ok&&!gatewayOk?'gateway_unreachable':!web.ok?'internet_unavailable':!resolvers.ok?'dns_failed':'online';
  const errors={pppoe_disconnected:'PPPoE client disconnected; waiting for ISP connection',gateway_pending:'Waiting for an automatic gateway',cable_disconnected:'Cable disconnected',gateway_unreachable:'Gateway unreachable',internet_unavailable:'Independent Internet HTTPS checks failed',dns_failed:'Both DNS resolvers failed over UDP and TCP'};
  states.set(item.interface,{online,failures});
  return {...item,online,failures,latency_ms:pingOk&&match?Number(match[1]):null,diagnosis,checks:{cable,gateway:gatewayOk,ping:pingOk,https:web.ok,dns:resolvers.ok,dns_transport:resolvers.attempts.find(p=>p.ok)?.transport||null,https_probes:web.attempts,dns_probes:resolvers.attempts},last_checked:new Date().toISOString(),error:errors[diagnosis]||''};
 };
}
module.exports={createWanProbe,HTTPS_TARGETS,RESOLVERS};
