'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createWanProbe}=require('../tools/wan-health');
const wan={interface:'wanA',gateway:'192.168.10.1',health_target:'1.1.1.1'};
function fixture({https=()=>true,dns=()=>true,ping=true,cable=true,previous=[]}={}){
 const web=[],queries=[];
 const probe=createWanProbe({previous,run:()=>JSON.stringify([{flags:cable?['LOWER_UP']:[]}]),execAsync:async(file,args,options)=>{if(file.endsWith('/ping')){if(!ping)throw Error('ICMP timeout');return {stdout:'1 packets transmitted, 1 received\ntime=18.2 ms'};}web.push({file,args,options});if(!https(args))throw Object.assign(Error('timeout'),{stderr:'HTTPS request timed out'});return {stdout:'OK'};},dnsProbe:async(server,transport,address,interfaceName)=>{queries.push({server,transport,address,interfaceName});const ok=dns(server,transport);return {server,transport,interface:interfaceName,ok,...(!ok?{error:'DNS request timed out'}:{})};}});
 return {probe,web,queries};
}
test('HTTPS fallback and resolver fallback are bound to the intended WAN',async()=>{
 const f=fixture({https:args=>!args.some(a=>a.includes('one.one.one.one')),dns:server=>server==='1.1.1.1'}),r=await f.probe(wan);
 assert.equal(r.online,true);assert.equal(r.checks.https,true);assert.equal(r.checks.dns,true);assert.equal(r.checks.https_probes.length,2);assert.equal(r.checks.https_probes[0].ok,false);
 assert.ok(f.web.every(w=>w.args[w.args.indexOf('--interface')+1]==='wanA'&&w.args.includes('--resolve')&&w.args.includes('--fail')&&!w.args.includes('--insecure')));
 assert.ok(f.queries.every(q=>q.interfaceName==='wanA'));assert.equal(r.checks.dns_probes.find(p=>p.server==='8.8.8.8').ok,false);
});
test('blocked UDP uses TCP DNS with the same resolver and interface',async()=>{
 const f=fixture({dns:(_s,transport)=>transport==='tcp'}),r=await f.probe(wan);
 assert.equal(r.online,true);assert.equal(r.checks.dns_transport,'tcp');assert.equal(f.queries.length,4);assert.ok(r.checks.dns_probes.every(p=>p.udp_error));
});
test('all-provider HTTPS failure still withdraws an established WAN after two failed samples',async()=>{
 const f=fixture({https:()=>false,previous:[{...wan,online:true,last_checked:new Date().toISOString()}]});
 const first=await f.probe(wan);assert.equal(first.online,true);assert.equal(first.pending_failure,true);assert.equal(first.failures,1);assert.equal(first.latency_ms,18.2);assert.equal(first.checks.ping,true);assert.equal(first.checks.https,false);
 const second=await f.probe(wan);assert.equal(second.online,false);assert.equal(second.failures,2);assert.equal(second.diagnosis,'internet_unavailable');
});
test('all DNS transports failing is a real DNS failure; HTTPS alone cannot declare it healthy',async()=>{
 const f=fixture({dns:()=>false}),r=await f.probe(wan);assert.equal(r.online,false);assert.equal(r.checks.https,true);assert.equal(r.checks.dns,false);assert.equal(r.diagnosis,'dns_failed');assert.equal(f.queries.length,4);
});
test('no ICMP reply does not fabricate HTTP timing as a ping RTT',async()=>{
 const r=await fixture({ping:false}).probe(wan);assert.equal(r.online,true);assert.equal(r.checks.ping,false);assert.equal(r.latency_ms,null);
});
test('carrier loss and unresolved gateways fail closed without external probes',async()=>{
 const previous=[{...wan,online:true,last_checked:new Date().toISOString()}],f=fixture({cable:false,previous});assert.equal((await f.probe(wan)).online,false);assert.equal(f.web.length,0);assert.equal(f.queries.length,0);
 const g=fixture({previous}),r=await g.probe({...wan,unresolved:true});assert.equal(r.online,false);assert.equal(r.diagnosis,'gateway_pending');assert.equal(g.web.length,0);
});
test('stale runtime cannot make a failed WAN usable after a worker restart',async()=>{
 const previous=[{...wan,online:true,last_checked:new Date(Date.now()-60000).toISOString()}];assert.equal((await fixture({https:()=>false,previous}).probe(wan)).online,false);
});

test('independent web and ICMP probes start together and retain their full deadlines',async()=>{
 const started=[],waiting=[];const probe=createWanProbe({run:()=>JSON.stringify([{flags:['LOWER_UP']}]),execAsync:(file,args,options)=>{started.push({file,args,options});return new Promise(resolve=>waiting.push(()=>resolve({stdout:file.endsWith('/ping')?'1 received time=19.0 ms':'OK'})));},dnsProbe:async(server,transport)=>({server,transport,ok:true})});
 const pending=probe(wan);assert.equal(started.length,4,'Two web and two ICMP checks start before any completes');assert.equal(started.filter(p=>p.file.endsWith('/curl')).length,2);assert.ok(started.filter(p=>p.file.endsWith('/curl')).every(p=>p.args[p.args.indexOf('--max-time')+1]==='4'&&p.options.timeout===5000));waiting.forEach(resolve=>resolve());assert.equal((await pending).online,true);
});

test('one all-provider failure is cleared by recovery without withdrawing the WAN',async()=>{
 let down=false;const f=fixture({https:()=>!down,dns:()=>!down});assert.equal((await f.probe(wan)).online,true);down=true;const suspect=await f.probe(wan);assert.equal(suspect.pending_failure,true);assert.equal(suspect.online,true);down=false;const recovered=await f.probe(wan);assert.equal(recovered.online,true);assert.equal(recovered.pending_failure,false);assert.equal(recovered.failures,0);
});

test('the health loop confirms a suspect promptly, never overlaps ticks and stops cleanly',async()=>{
 const {createHealthLoop}=require('../tools/wan-health');let calls=0,release,second,deadline;const observed=new Promise(r=>second=r);
 const loop=createHealthLoop(async()=>{calls++;if(calls===1)return true;second();await new Promise(r=>release=r);return false;},{pollIntervalMs:10000,confirmationRetryMs:1});
 try{await loop.start();await Promise.race([observed,new Promise((_,reject)=>deadline=setTimeout(()=>reject(Error('Confirmation waited for normal polling')),1500))]);assert.equal(calls,2);const stop=loop.stop();release();await stop;assert.equal(calls,2);}finally{clearTimeout(deadline);release?.();await loop.stop();}
});

test('periodic health ticks never overlap a slower in-flight sample',async()=>{
 const {createHealthLoop}=require('../tools/wan-health');let calls=0,release,second;const observed=new Promise(r=>second=r),loop=createHealthLoop(async()=>{calls++;if(calls===1)return false;second();await new Promise(r=>release=r);return false;},{pollIntervalMs:5});
 try{await loop.start();await observed;await new Promise(r=>setTimeout(r,30));assert.equal(calls,2);const stop=loop.stop();release();await stop;}finally{release?.();await loop.stop();}
});
