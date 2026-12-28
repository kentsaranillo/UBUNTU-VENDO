'use strict';
// Explicit opt-in and a fresh, unnamed network namespace are mandatory.
// sudo env RUN_WAN_FAILOVER_NETNS=1 unshare -n node test/wan-failover-linux.cjs
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {spawn,execFileSync,execFile}=require('node:child_process'),{promisify}=require('node:util'),{setTimeout:delay}=require('node:timers/promises');
const root=path.resolve(process.env.VENDO_TEST_ROOT||path.join(__dirname,'..'));
const {createWanProbe,createHealthLoop,POLL_INTERVAL_MS}=require(path.join(root,'tools/wan-health')),{dnsProbe}=require(path.join(root,'tools/network-dns')),{createStickyWan}=require(path.join(root,'tools/sticky-wan'));
const {quality,protocolCondition}=require(path.join(root,'tools/network-insights'));
const providerCode=String.raw`
const fs=require('fs'),https=require('https'),http=require('http'),net=require('net'),dgram=require('dgram');
const [label,key,cert,ready]=process.argv.slice(1);let pending=7;const up=()=>{if(!--pending)fs.writeFileSync(ready,'ready');};
https.createServer({key:fs.readFileSync(key),cert:fs.readFileSync(cert)},(_q,r)=>r.end(label)).listen(443,'0.0.0.0',up);
http.createServer((_q,r)=>{r.setHeader('Connection','close');r.end(label);}).listen(9001,'203.0.113.1',up);
const echo=dgram.createSocket('udp4');echo.on('message',(m,r)=>echo.send(label,r.port,r.address));echo.bind(9000,'203.0.113.1',up);
function answer(q){const h=Buffer.from(q.subarray(0,12));h.writeUInt16BE(0x8180,2);h.writeUInt16BE(1,6);return Buffer.concat([h,q.subarray(12),Buffer.from('c00c000100010000003c0004cb007101','hex')]);}
for(const address of ['1.1.1.1','8.8.8.8']){
 const udp=dgram.createSocket('udp4');udp.on('message',(q,r)=>udp.send(answer(q),r.port,r.address));udp.bind(53,address,up);
 net.createServer(s=>{let b=Buffer.alloc(0);s.setTimeout(1500,()=>s.destroy());s.on('data',v=>{b=Buffer.concat([b,v]);if(b.length>=2&&b.length>=b.readUInt16BE(0)+2){const a=answer(b.subarray(2,2+b.readUInt16BE(0))),h=Buffer.alloc(2);h.writeUInt16BE(a.length);s.end(Buffer.concat([h,a]));}});}).listen(53,address,up);
}
`;
const clientCode=String.raw`
const d=require('dgram'),http=require('http'),rl=require('readline').createInterface({input:process.stdin});const groups={};let port=20000;
rl.on('line',async line=>{try{const c=JSON.parse(line);let result;
 if(c.tcp){result=await Promise.all(Array.from({length:64},(_,i)=>new Promise((resolve,reject)=>{const q=http.get({host:'203.0.113.1',port:9001,localAddress:'10.88.0.'+(i+2),agent:false},r=>{let b='';r.on('data',v=>b+=v);r.on('end',()=>r.statusCode===200?resolve(b):reject(Error('HTTP '+r.statusCode)));});q.setTimeout(2500,()=>q.destroy(Error('TCP traffic timed out')));q.on('error',reject);})));}
 else{
  if(!groups[c.group]){groups[c.group]=[];for(let i=0;i<64;i++){const s=d.createSocket('udp4');await new Promise(r=>s.bind(port++,'10.88.0.'+(i+2),r));await new Promise(r=>s.connect(9000,'203.0.113.1',r));groups[c.group].push(s);}}
  result=await Promise.all(groups[c.group].map(s=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>{s.removeAllListeners('message');reject(Error('UDP traffic timed out'));},2500);s.once('message',v=>{clearTimeout(timer);resolve(v.toString());});s.send('fixture');})));
 }
 console.log(JSON.stringify({result}));
}catch(e){console.log(JSON.stringify({error:e.message}));}});
`;
async function main(){
 if(process.env.RUN_WAN_FAILOVER_NETNS!=='1')throw Error('Set RUN_WAN_FAILOVER_NETNS=1 for the isolated failover fixture');
 if(process.platform!=='linux'||process.getuid()!==0)throw Error('Linux root is required');
 const hostNs=fs.readlinkSync('/proc/1/ns/net'),routerNs=fs.readlinkSync('/proc/self/ns/net');
 if(hostNs===routerNs)throw Error('Refusing to modify the host network. Use unshare -n.');
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'kingsos-wan-failover-'));fs.chmodSync(temp,0o700);
 const children=[],owned=new Set(),observations=[],cycles=[],resilience=[];let healthLoop,busy=false,stopping=false,controllerError,latest,result;
 const interrupt=()=>{stopping=true;};process.once('SIGTERM',interrupt);process.once('SIGINT',interrupt);
 const run=(file,args,ignore=false)=>{try{return execFileSync(file,args,{encoding:'utf8',timeout:15000,stdio:['ignore','pipe','pipe']}).trim();}catch(e){if(!ignore)throw e;return '';}};
 const ip=(...args)=>run('/usr/sbin/ip',args);
 const launch=(file,args)=>{const p=spawn(file,args,{stdio:['pipe','pipe','pipe']});children.push(p);let err='';p.stderr.on('data',v=>err=(err+v).slice(-3000));p.fixtureError=()=>err;return p;};
 const inside=(pid,...args)=>{assert.ok(owned.has(pid),'Unknown fixture namespace');return run('/usr/bin/nsenter',['-t',String(pid),'-n',...args]);};
 const waitFor=async(fn,description,limit=45000)=>{const start=Date.now();while(Date.now()-start<limit){if(controllerError)throw controllerError;if(stopping)throw Error('Fixture interrupted');if(fn())return;await delay(50);}throw Error(description+' timed out');};
 const count=values=>({A:values.filter(v=>v==='A').length,B:values.filter(v=>v==='B').length});
 const balanced=values=>{const c=count(values);assert.equal(c.A+c.B,64);assert.ok(c.A>=16&&c.B>=16,JSON.stringify(c));return c;};
 try{
  const namespaces=[];
  for(let n=0;n<3;n++){const p=launch('/usr/bin/unshare',['-n','sleep','300']);await waitFor(()=>{try{const net=fs.readlinkSync('/proc/'+p.pid+'/ns/net');return net!==routerNs&&net!==hostNs;}catch{return false;}},'Private namespace startup',3000);owned.add(p.pid);namespaces.push(p);}
  const [clientNs,a,b]=namespaces;ip('link','set','lo','up');
  for(const [name,pid,local,peer]of [['lan0',clientNs.pid,'10.88.0.1/24','10.88.0.2/24'],['wanA',a.pid,'198.18.1.1/24','198.18.1.2/24'],['wanB',b.pid,'198.18.2.1/24','198.18.2.2/24']]){
   ip('link','add',name,'type','veth','peer','name',name+'p');ip('link','set',name+'p','netns',String(pid));ip('addr','add',local,'dev',name);ip('link','set',name,'up');
   inside(pid,'/usr/sbin/ip','link','set','lo','up');inside(pid,'/usr/sbin/ip','addr','add',peer,'dev',name+'p');inside(pid,'/usr/sbin/ip','link','set',name+'p','up');inside(pid,'/usr/sbin/ip','route','add','default','via',local.split('/')[0]);
   run('/usr/sbin/sysctl',['-qw',`net.ipv4.conf.${name}.rp_filter=0`]);
  }
  run('/usr/sbin/sysctl',['-qw','net.ipv4.ip_forward=1','net.ipv4.conf.all.rp_filter=0']);
  for(let i=3;i<=65;i++)inside(clientNs.pid,'/usr/sbin/ip','addr','add','10.88.0.'+i+'/24','dev','lan0p');
  const wans=[{interface:'wanA',gateway:'198.18.1.2',weight:1,health_target:'1.1.1.1'},{interface:'wanB',gateway:'198.18.2.2',weight:1,health_target:'1.1.1.1'}];
  for(const [i,w]of wans.entries())ip('route','add','default','via',w.gateway,'dev',w.interface,'metric',String(1024+i));
  const ca=path.join(temp,'ca.crt'),key=path.join(temp,'server.key'),cert=path.join(temp,'server.crt');
  run('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-keyout',path.join(temp,'ca.key'),'-out',ca,'-subj','/CN=KingsOS-Isolated-Fixture-CA','-addext','basicConstraints=critical,CA:TRUE']);
  run('/usr/bin/openssl',['req','-new','-newkey','rsa:2048','-nodes','-keyout',key,'-out',path.join(temp,'server.csr'),'-subj','/CN=one.one.one.one']);
  fs.writeFileSync(path.join(temp,'ext'),'subjectAltName=DNS:one.one.one.one,DNS:dns.google\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n');
  run('/usr/bin/openssl',['x509','-req','-in',path.join(temp,'server.csr'),'-CA',ca,'-CAkey',path.join(temp,'ca.key'),'-CAcreateserial','-days','1','-extfile',path.join(temp,'ext'),'-out',cert]);
  for(const [p,label]of [[a,'A'],[b,'B']]){
   for(const address of ['1.1.1.1','8.8.8.8','203.0.113.1'])inside(p.pid,'/usr/sbin/ip','addr','add',address+'/32','dev','lo');
   const ready=path.join(temp,'provider-'+label),server=launch('/usr/bin/nsenter',['-t',String(p.pid),'-n',process.execPath,'-e',providerCode,label,key,cert,ready]);try{await waitFor(()=>fs.existsSync(ready),'Provider '+label+' startup',3000);}catch(e){throw Error(e.message+' '+server.fixtureError());}
  }
  const client=launch('/usr/bin/nsenter',['-t',String(clientNs.pid),'-n',process.execPath,'-e',clientCode]);let buffer='',waiting;
  client.stdout.on('data',v=>{buffer+=v;let n;while((n=buffer.indexOf('\n'))>=0){const row=JSON.parse(buffer.slice(0,n));buffer=buffer.slice(n+1);const pending=waiting;waiting=null;if(pending)row.error?pending.reject(Error(row.error)):pending.resolve(row.result);}});
  const traffic=c=>new Promise((resolve,reject)=>{const t=setTimeout(()=>reject(Error('Traffic fixture timed out')),7000);waiting={resolve:v=>{clearTimeout(t);resolve(v);},reject:e=>{clearTimeout(t);reject(e);}};client.stdin.write(JSON.stringify(c)+'\n');});
  const probe=createWanProbe({run,dnsProbe,execAsync:(file,args,options)=>promisify(execFile)(file,args,{...options,env:{...process.env,CURL_CA_BUNDLE:ca}})}),manager=createStickyWan({run,runLong:run,fs,file:path.join(temp,'sticky.nft')});
  async function tick(){if(busy||stopping)return;busy=true;try{
   const measured=await Promise.all(wans.map(probe)),active=measured.filter(w=>w.online);
   manager.sync({enabled:true,active,customers:['lan0'],mode:'pcc'});
   if(active.length){const args=['route','replace','default','proto','186','metric','20'];for(const w of active)args.push('nexthop','via',w.gateway,'dev',w.interface,'weight','1');ip(...args);}else run('/usr/sbin/ip',['route','del','default','proto','186','metric','20'],true);
   latest={at:Date.now(),wans:measured,active:active.map(w=>w.interface)};observations.push(latest);return measured.some(w=>w.pending_failure);
  }catch(e){controllerError=e;}finally{busy=false;}}
  healthLoop=createHealthLoop(tick,{onError:e=>{controllerError=e;}});await healthLoop.start();assert.equal(controllerError,undefined);
  await waitFor(()=>latest?.active.length===2,'Initial dual WAN readiness');const initial=await traffic({group:'baseline'});const baseline=balanced(initial);balanced(await traffic({tcp:true}));assert.deepEqual(await traffic({group:'baseline'}),initial);
  let group='baseline';
  for(const kind of ['carrier','upstream-blackhole'])for(const failed of wans){
   const survivor=wans.find(w=>w!==failed),survivorLabel=survivor.interface==='wanA'?'A':'B',provider=failed.interface==='wanA'?a:b,start=Date.now(),index=observations.length;
   if(kind==='carrier')ip('link','set',failed.interface,'down');
   if(kind==='upstream-blackhole'){
     const outage=path.join(temp,'outage.nft');fs.writeFileSync(outage,'table inet kingsos_fixture_outage {\n chain input {\n  type filter hook input priority -10; policy accept;\n  ip daddr { 1.1.1.1, 8.8.8.8, 203.0.113.1 } drop\n }\n}\n');inside(provider.pid,'/usr/sbin/nft','-f',outage);
   }
   await waitFor(()=>latest?.at>=start&&latest.active.length===1&&latest.active[0]===survivor.interface,failed.interface+' '+kind+' automatic failover');
   const failedSamples=observations.slice(index).map(o=>o.wans.find(w=>w.interface===failed.interface)),detectionMs=Date.now()-start;
   if(kind==='upstream-blackhole'){assert.ok(failedSamples.some(w=>w.online&&w.failures===1));assert.ok(failedSamples.some(w=>!w.online&&w.failures>=2));assert.ok(failedSamples.at(-1).checks.cable&&failedSamples.at(-1).checks.gateway);}
   if(kind==='upstream-blackhole')assert.ok(detectionMs<12000,'Upstream failover exceeded the 12-second isolated regression limit');
   const switched=await traffic({group}),newFailed=await traffic({tcp:true});assert.ok(switched.every(v=>v===survivorLabel));assert.ok(newFailed.every(v=>v===survivorLabel));
   const recoveryStart=Date.now();if(kind==='carrier')ip('link','set',failed.interface,'up');else inside(provider.pid,'/usr/sbin/nft','delete','table','inet','kingsos_fixture_outage');
   await waitFor(()=>latest?.at>=recoveryStart&&latest.active.length===2,failed.interface+' '+kind+' automatic recovery');
   assert.deepEqual(await traffic({group}),switched,'Healthy existing flows must remain pinned after recovery');group=kind+'-'+failed.interface;
   const restored=balanced(await traffic({group})),tcpRestored=balanced(await traffic({tcp:true}));
   const cycle={failed:failed.interface,kind,detection_ms:detectionMs,recovery_ms:Date.now()-recoveryStart,failed_wan:failedSamples.at(-1),traffic_after_failure:count(switched),new_tcp_after_failure:count(newFailed),recovered_udp:restored,recovered_tcp:tcpRestored,existing_flows_pinned:true};cycles.push(cycle);console.log(JSON.stringify({cycle:cycles.length,...cycle,failed_wan:undefined}));
  }
  // Provider-specific errors and a single failed protocol sample must not
  // withdraw a working WAN or create an unconfirmed protocol warning.
  for(const fault of ['provider-only','single-protocol-stall'])for(const tested of wans){
   const provider=tested.interface==='wanA'?a:b,index=observations.length,started=Date.now(),file=path.join(temp,'resilience.nft');
   const rules=fault==='provider-only'?'ip daddr 1.1.1.1 tcp dport 443 drop\n ip daddr 8.8.8.8 meta l4proto { tcp, udp } th dport 53 drop':'meta l4proto tcp tcp dport 443 drop\n meta l4proto { tcp, udp } th dport 53 drop';
   fs.writeFileSync(file,'table inet kingsos_fixture_resilience {\n chain input {\n type filter hook input priority -10; policy accept;\n '+rules+'\n }\n}\n');inside(provider.pid,'/usr/sbin/nft','-f',file);
   if(fault==='provider-only')await waitFor(()=>observations.slice(index).filter(o=>o.wans.find(w=>w.interface===tested.interface)?.checks.https_probes.some(p=>!p.ok)).length>=2,'Independent provider fallback');
   else await waitFor(()=>latest?.at>=started&&latest.wans.find(w=>w.interface===tested.interface)?.pending_failure,'Pending transient confirmation');
   const atRestore=Date.now();inside(provider.pid,'/usr/sbin/nft','delete','table','inet','kingsos_fixture_resilience');
   await waitFor(()=>latest?.at>=atRestore&&latest.wans.every(w=>w.online&&!w.pending_failure),'Protocol recovery');
   const affected=observations.slice(index);assert.ok(affected.length);assert.ok(affected.every(o=>o.active.length===2),'Resilience fault withdrew a WAN');
   for(const o of affected){for(const w of o.wans){const condition=protocolCondition(quality([{online:w.online,ping_ok:w.checks.ping,rtt_ms:w.latency_ms}]).condition,w);assert.equal(condition,'healthy','Unconfirmed protocol/provider failure created a warning');}}
   balanced(await traffic({tcp:true}));resilience.push({fault,wan:tested.interface,observations:affected.length,withdrawals:0,false_protocol_warnings:0});console.log(JSON.stringify({resilience:resilience.at(-1)}));
  }
  result={pass:true,isolated_network:true,production_modules_root:root,source_version:JSON.parse(fs.readFileSync(path.join(root,'package.json'))).version,router_namespace:routerNs,host_namespace:hostNs,baseline_udp:baseline,cycles,resilience,observations,poll_interval_ms:POLL_INTERVAL_MS,real_tls_and_udp_tcp_dns:true,traffic_clients:64,host_network_modified:false,database_used:false,fixture_pids:children.map(c=>c.pid)};
 }finally{
  stopping=true;await healthLoop?.stop();for(let n=0;busy&&n<300;n++)await delay(50);
  for(const child of children.reverse())child.kill('SIGTERM');await delay(150);
  for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await delay(150);
  assert.ok(children.every(c=>c.exitCode!==null||c.signalCode!==null),'Fixture processes must terminate');
  assert.ok(temp.startsWith(path.join(os.tmpdir(),'kingsos-wan-failover-')));fs.rmSync(temp,{recursive:true,force:true});
  process.removeListener('SIGTERM',interrupt);process.removeListener('SIGINT',interrupt);
 }
 result.cleanup_verified=true;if(process.env.VENDO_FAILOVER_REPORT)fs.writeFileSync(process.env.VENDO_FAILOVER_REPORT,JSON.stringify(result,null,2));console.log(JSON.stringify({...result,observations:undefined,cycles:cycles.map(c=>({failed:c.failed,kind:c.kind,detection_ms:c.detection_ms,recovery_ms:c.recovery_ms,traffic_after_failure:c.traffic_after_failure,recovered_udp:c.recovered_udp,recovered_tcp:c.recovered_tcp,existing_flows_pinned:c.existing_flows_pinned}))}));
}
if(require.main===module)main().catch(e=>{console.error(e.stack);process.exitCode=1;});
module.exports={providerCode};
