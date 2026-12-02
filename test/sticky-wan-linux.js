'use strict';
// Run ONLY inside a fresh network namespace: sudo unshare -n node test/sticky-wan-linux.js
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process');
const {createStickyWan}=require('../tools/sticky-wan');
const {setTimeout:delay}=require('node:timers/promises');
const childCode=`const d=require('dgram'),rl=require('readline').createInterface({input:process.stdin});let sockets=[],nextPort=20000;rl.on('line',async line=>{try{const c=JSON.parse(line);if(c.n){sockets.forEach(s=>s.close());sockets=[];for(let i=0;i<c.n;i++){const s=d.createSocket('udp4');await new Promise(r=>s.bind(nextPort++,r));await new Promise(r=>s.connect(c.port||9000,c.host||'203.0.113.1',r));sockets.push(s);}}const replies=await Promise.all(sockets.map(s=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('UDP response timed out')),3000);s.once('message',m=>{clearTimeout(timer);resolve(m.toString())});s.send('probe')})));console.log(JSON.stringify(replies));}catch(e){console.log(JSON.stringify({error:e.message}));}});`;
async function main(){
 if(process.getuid()!==0)throw Error('Root is required for isolated network rehearsal');
 const hostNs=fs.readlinkSync('/proc/1/ns/net'),ownNs=fs.readlinkSync('/proc/self/ns/net');
 if(hostNs===ownNs)throw Error('Refusing to modify the host network. Use unshare -n.');
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'vendo-wan-rehearsal-')),children=[];
 const run=(exe,args,ignore=false)=>{try{return execFileSync(exe,args,{encoding:'utf8',timeout:10000,stdio:['ignore','pipe','pipe']}).trim();}catch(e){if(!ignore)throw e;return '';}};
 const ip=(...args)=>run('/usr/sbin/ip',args),inside=(pid,...args)=>run('/usr/bin/nsenter',['-t',String(pid),'-n',...args]);
 const launch=(exe,args)=>{const p=spawn(exe,args,{stdio:['pipe','pipe','pipe']});children.push(p);return p;};
 try{
  const clientNs=launch('/usr/bin/unshare',['-n','sleep','180']),a=launch('/usr/bin/unshare',['-n','sleep','180']),b=launch('/usr/bin/unshare',['-n','sleep','180']);await delay(150);
  ip('link','set','lo','up');
  for(const [name,pid,router,peer]of [['lan0',clientNs.pid,'10.88.0.1/24','10.88.0.2/24'],['wanA',a.pid,'198.18.1.1/24','198.18.1.2/24'],['wanB',b.pid,'198.18.2.1/24','198.18.2.2/24']]){
   ip('link','add',name,'type','veth','peer','name',name+'p');ip('link','set',name+'p','netns',String(pid));ip('addr','add',router,'dev',name);ip('link','set',name,'up');
   inside(pid,'/usr/sbin/ip','link','set','lo','up');inside(pid,'/usr/sbin/ip','addr','add',peer,'dev',name+'p');inside(pid,'/usr/sbin/ip','link','set',name+'p','up');
   inside(pid,'/usr/sbin/ip','route','add','default','via',router.split('/')[0]);
   run('/usr/sbin/sysctl',['-qw',`net.ipv4.conf.${name}.rp_filter=0`]);
  }
  run('/usr/sbin/sysctl',['-qw','net.ipv4.ip_forward=1','net.ipv4.conf.all.rp_filter=0']);
  ip('route','add','default','via','198.18.1.2','dev','wanA');
  for(const [pid,label]of [[a.pid,'A'],[b.pid,'B']]){
   inside(pid,'/usr/sbin/ip','addr','add','203.0.113.1/32','dev','lo');
   const code=`for(const port of [9000,9001]){const s=require('dgram').createSocket('udp4');s.on('message',(m,r)=>s.send('${label}',r.port,r.address));s.bind(port,'203.0.113.1');}`;
   launch('/usr/bin/nsenter',['-t',String(pid),'-n',process.execPath,'-e',code]);
  }
  const local=launch(process.execPath,['-e',"const s=require('dgram').createSocket('udp4');s.on('message',(m,r)=>s.send('LOCAL',r.port,r.address));s.bind(9000,'10.88.0.1');"]);
  const client=launch('/usr/bin/nsenter',['-t',String(clientNs.pid),'-n',process.execPath,'-e',childCode]);
  let buffer='',waiting;
  client.stdout.on('data',data=>{buffer+=data;let n;while((n=buffer.indexOf('\n'))>=0){const text=buffer.slice(0,n);buffer=buffer.slice(n+1);const pending=waiting;waiting=null;if(pending){const result=JSON.parse(text);result.error?pending.reject(Error(result.error)):pending.resolve(result);}}});
  const send=command=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Client timeout')),6000);waiting={resolve:r=>{clearTimeout(timer);resolve(r);},reject:e=>{clearTimeout(timer);reject(e);}};client.stdin.write(JSON.stringify(command)+'\n');});
  await delay(200);
  const wans=[{interface:'wanA',gateway:'198.18.1.2',weight:1},{interface:'wanB',gateway:'198.18.2.2',weight:3}],options={run,runLong:run,fs,file:path.join(temp,'rules.nft')};
  let manager=createStickyWan(options);
  const sync=(active=wans,mode='sticky')=>manager.sync({enabled:mode!=='ecmp',active,customers:['lan0'],mode});
  sync();const first=await send({n:80});const countA=first.filter(x=>x==='A').length;assert.ok(countA>3&&countA<42,`1:3 weighted distribution: A=${countA}`);assert.deepEqual(await send({}),first);
  sync([wans[1]]);assert.ok((await send({})).every(x=>x==='B'));
  sync();assert.ok((await send({})).every(x=>x==='B'),'recovered WAN must not move healthy flows');
  manager=createStickyWan(options);sync();assert.ok((await send({})).every(x=>x==='B'),'service restart must retain healthy connection marks');
  for(const mode of ['pcc','device']){sync(wans,mode);const result=await send({n:30});assert.equal(new Set(result).size,1,mode+' affinity');assert.deepEqual(await send({}),result);}
  sync(wans,'failover');assert.ok((await send({n:20})).every(x=>x==='A'));
  sync([wans[1]],'failover');assert.ok((await send({})).every(x=>x==='B'));
  sync(wans,'failover');assert.ok((await send({})).every(x=>x==='B'));
  assert.ok((await send({n:20})).every(x=>x==='A'));
  // An explicit policy must beat default failover to A.
  ip('route','add','table','10101','default','via','198.18.2.2','dev','wanB','onlink');ip('rule','add','priority','11101','fwmark','257','table','10101');
  const policy=path.join(temp,'policy.nft');fs.writeFileSync(policy,'table inet rehearsal_policy { chain classify { type filter hook prerouting priority -155; policy accept; iifname "lan0" udp dport 9001 ct mark set 257 meta mark set ct mark; }; }');run('/usr/sbin/nft',['-f',policy]);
  assert.ok((await send({n:10,port:9001})).every(x=>x==='B'),'explicit policy takes priority');
  assert.ok((await send({n:5,host:'10.88.0.1'})).every(x=>x==='LOCAL'));
  sync(wans,'ecmp');assert.equal(run('/usr/sbin/nft',['list','table','inet','vendo_sticky_wan'],true),'');
  ip('route','replace','default','nexthop','via','198.18.1.2','dev','wanA','weight','1','nexthop','via','198.18.2.2','dev','wanB','weight','3');
  assert.ok((await send({n:20})).every(x=>x==='A'||x==='B'));
  ip('link','add','link','wanA','name','wanA.100','type','vlan','id','100');ip('addr','add','198.19.1.1/24','dev','wanA.100');ip('link','set','wanA.100','up');
  inside(a.pid,'/usr/sbin/ip','link','add','link','wanAp','name','wanAp.100','type','vlan','id','100');inside(a.pid,'/usr/sbin/ip','addr','add','198.19.1.2/24','dev','wanAp.100');inside(a.pid,'/usr/sbin/ip','link','set','wanAp.100','up');inside(a.pid,'/usr/sbin/ip','route','add','10.88.0.0/24','via','198.19.1.1','dev','wanAp.100');
  inside(a.pid,'/usr/sbin/sysctl','-qw','net.ipv4.conf.all.rp_filter=0','net/ipv4/conf/wanAp.100/rp_filter=0');
  const tagged={interface:'wanA.100',gateway:'198.19.1.2',weight:1};sync([tagged]);assert.ok((await send({n:20})).every(x=>x==='A'),'VLAN WAN carries customer traffic');
  const ptp={...wans[0],gateway:'',point_to_point:true};sync([ptp]);const route=JSON.parse(ip('-j','route','get','203.0.113.1','mark',String(require('../tools/sticky-wan').markFor('wanA'))))[0];assert.equal(route.dev,'wanA');assert.equal(route.gateway,undefined);
  console.log(JSON.stringify({vlanWan:true,pointToPointRoute:true,isolatedNetwork:true,weightedNewFlows:{A:countA,B:80-countA},sticky:true,wanRecovery:true,serviceRestart:true,pcc:true,deviceAffinity:true,failover:true,policyPriority:true,localBypass:true,ecmp:true,passed:true}));
 }finally{for(const child of children.reverse())child.kill('SIGTERM');fs.rmSync(temp,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e.stack);process.exitCode=1});
