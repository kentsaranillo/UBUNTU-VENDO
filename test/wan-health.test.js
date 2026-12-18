'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createWanProbe}=require('../tools/wan-health');
const wan={interface:'wanA',gateway:'192.168.10.1',health_target:'1.1.1.1'};
function fixture({https=()=>true,dns=()=>true,ping=true,cable=true,previous=[]}={}){
 const web=[],queries=[];
 const probe=createWanProbe({previous,run:(file,args)=>file.endsWith('/ip')?JSON.stringify([{flags:cable?['LOWER_UP']:[]}]):ping?'1 packets transmitted, 1 received\ntime=18.2 ms':'1 packets transmitted, 0 received',execAsync:async(file,args,options)=>{web.push({file,args,options});if(!https(args))throw Object.assign(Error('timeout'),{stderr:'HTTPS request timed out'});return {stdout:'OK'};},dnsProbe:async(server,transport,address,interfaceName)=>{queries.push({server,transport,address,interfaceName});const ok=dns(server,transport);return {server,transport,interface:interfaceName,ok,...(!ok?{error:'DNS request timed out'}:{})};}});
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
 const first=await f.probe(wan);assert.equal(first.online,true);assert.equal(first.failures,1);assert.equal(first.latency_ms,18.2);assert.equal(first.checks.ping,true);assert.equal(first.checks.https,false);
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
