'use strict';
const {fresh}=require('./network-freshness');
const HTTPS_TARGETS=[{provider:'cloudflare',host:'one.one.one.one',address:'1.1.1.1',path:'/cdn-cgi/trace'},{provider:'google',host:'dns.google',address:'8.8.8.8',path:'/'}];
const RESOLVERS=['8.8.8.8','1.1.1.1'];
const POLL_INTERVAL_MS=2000,CONFIRM_RETRY_MS=100;

function createHealthLoop(tick,{pollIntervalMs=POLL_INTERVAL_MS,confirmationRetryMs=CONFIRM_RETRY_MS,onError=e=>console.error('WAN health loop:',e.message)}={}){
 let interval,retry,busy=false,stopped=false;
 async function run(){if(busy||stopped)return;clearTimeout(retry);busy=true;let confirm=false;try{confirm=await tick()===true;}catch(e){onError(e);}finally{busy=false;if(confirm&&!stopped)retry=setTimeout(run,confirmationRetryMs);}}
 return {start:async()=>{await run();if(!stopped)interval=setInterval(run,pollIntervalMs);},stop:async()=>{stopped=true;clearInterval(interval);clearTimeout(retry);while(busy)await new Promise(r=>setTimeout(r,10));}};
}

function createWanProbe({run,execAsync,dnsProbe,previous=[]}){
 const states=new Map(previous.filter(w=>fresh(w.last_checked,30000)).map(w=>[w.interface,{online:w.online===true,failures:Number(w.failures)||0}]));
 async function https(interfaceName){
  const attempts=await Promise.all(HTTPS_TARGETS.map(async target=>{
   try{
    await execAsync('/usr/bin/curl',['--silent','--show-error','--fail','--noproxy','*','--interface',interfaceName,'--connect-timeout','2','--max-time','4','--resolve',`${target.host}:443:${target.address}`,`https://${target.host}${target.path}`],{timeout:5000,maxBuffer:65536});
    return {provider:target.provider,address:target.address,ok:true};
   }catch(error){return {provider:target.provider,address:target.address,ok:false,error:error.killed?'Probe deadline exceeded':String(error.stderr||error.message||'HTTPS probe failed').trim().slice(0,180)};}
  }));
  return {ok:attempts.some(p=>p.ok),attempts};
 }
 async function ping(interfaceName,address){try{const {stdout}=await execAsync('/usr/bin/ping',['-n','-I',interfaceName,'-c','1','-W','1',address],{timeout:1500,maxBuffer:8192});const ok=/1 received|1 packets received/.test(stdout),match=stdout.match(/time[=<]([0-9.]+)/);return {ok,rtt:ok&&match?Number(match[1]):null};}catch{return {ok:false,rtt:null};}}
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
  const ready=cable&&!item.unresolved;
  const [echo,gateway,web,resolvers]=await Promise.all([cable?ping(item.interface,item.health_target):{ok:false,rtt:null},cable&&item.point_to_point?{ok:true}:cable&&item.gateway?ping(item.interface,item.gateway):{ok:false},ready?https(item.interface):{ok:false,attempts:[]},ready?dns(item.interface):{ok:false,attempts:[]}]);
  const pingOk=echo.ok,gatewayOk=gateway.ok;
  const ok=!item.unresolved&&cable&&web.ok&&resolvers.ok,prior=states.get(item.interface)||{online:false,failures:0},failures=ok?0:prior.failures+1;
  const online=!item.unresolved&&cable&&(ok||prior.online&&failures<2);
  const diagnosis=item.unresolved?'gateway_pending':item.point_to_point&&!cable?'pppoe_disconnected':!cable?'cable_disconnected':!web.ok&&!gatewayOk?'gateway_unreachable':!web.ok?'internet_unavailable':!resolvers.ok?'dns_failed':'online';
  const errors={pppoe_disconnected:'PPPoE client disconnected; waiting for ISP connection',gateway_pending:'Waiting for an automatic gateway',cable_disconnected:'Cable disconnected',gateway_unreachable:'Gateway unreachable',internet_unavailable:'Independent Internet HTTPS checks failed',dns_failed:'Both DNS resolvers failed over UDP and TCP'};
  states.set(item.interface,{online,failures});
  return {...item,online,failures,pending_failure:online&&!ok,latency_ms:echo.rtt,diagnosis,checks:{cable,gateway:gatewayOk,ping:pingOk,https:web.ok,dns:resolvers.ok,dns_transport:resolvers.attempts.find(p=>p.ok)?.transport||null,https_probes:web.attempts,dns_probes:resolvers.attempts},last_checked:new Date().toISOString(),error:errors[diagnosis]||''};
 };
}
module.exports={createWanProbe,createHealthLoop,HTTPS_TARGETS,RESOLVERS,POLL_INTERVAL_MS,CONFIRM_RETRY_MS};
