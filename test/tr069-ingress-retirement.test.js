'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const worker=require('../tools/tr069-ingress-worker'),network=require('../tools/tr069-network');
function fixture(){
 const config=network.read(JSON.stringify({enabled:true,automatic_acs:true,parent_interface:'lan0'})),files=new Map(),reports=[];let released=0;
 const db={pool:{connect:async()=>({query:async sql=>({rows:sql.includes('pg_try_advisory_lock')?[{locked:true}]:[]}),release:()=>released++})},get:async()=>({value:JSON.stringify(config)}),query:async(sql,args)=>{if(sql.includes('SELECT revision'))return {rows:[{revision:'test-revision'}]};if(sql.includes('INSERT INTO network_worker_state'))reports.push(args);return {rows:[]};}};
 const io={existsSync:name=>files.has(name),lstatSync:name=>{if(!files.has(name))throw Error('Missing');return {isFile:()=>true,isSymbolicLink:()=>false,uid:0,mode:0o100644,size:Buffer.byteLength(files.get(name))};},readFileSync:name=>files.get(name),writeFileSync:(name,value)=>files.set(name,value),chmodSync:()=>{},renameSync:(from,to)=>{files.set(to,files.get(from));files.delete(from);}};
 return {db,io,reports,config,files,released:()=>released};
}
test('retired ISP firmware cannot fail or restart an otherwise healthy ACS endpoint',async()=>{
 const f=fixture();let endpointChecks=0,firmwareChecks=0;
 const args={db:f.db,io:f.io,now:()=>new Date('2026-12-18T01:00:00Z'),execute:(_file,argv)=>{endpointChecks++;assert.match(argv[0],/sync-genieacs-ingress\.py$/);return JSON.stringify({state:'applied',address:f.config.gateway,port:f.config.acs_port,certificate_verified:true});},firmwareSync:()=>{firmwareChecks++;throw Error('Retired route returns 410');}};
 const first=await worker.once(args);assert.equal(first.state,'applied');assert.equal(first.firmware_delivery,'retired');assert.equal(first.firmware_ready,undefined);assert.equal(firmwareChecks,0);assert.equal(f.reports.at(-1)[2],null);
 const second=await worker.once({...args,now:()=>new Date('2026-12-18T01:00:05Z')});assert.equal(second.state,'applied');assert.equal(endpointChecks,1,'A fresh verified endpoint is reused');assert.equal(firmwareChecks,0);assert.equal(f.released(),2);
});
test('real ACS endpoint failures are still reported and cannot be hidden by retirement',async()=>{
 const f=fixture();const result=await worker.once({db:f.db,io:f.io,execute:()=>{throw Error('TLS endpoint unavailable');},firmwareSync:()=>{throw Error('Must not run');}});
 assert.equal(result.state,'failed');assert.match(f.reports.at(-1)[2],/Local ACS endpoint is not ready/);assert.equal(f.released(),1);
});
test('a stale successful ACS check is verified again and does not retain a firmware-ready claim',async()=>{
 const f=fixture(),config=f.config;f.files.set(worker.STATUS,JSON.stringify({state:'applied',fingerprint:worker.fingerprint(config),revision:'test-revision',checked_at:'2026-12-18T00:00:00Z',firmware_ready:true}));let checks=0;
 const result=await worker.once({db:f.db,io:f.io,now:()=>new Date('2026-12-18T01:00:00Z'),execute:()=>{checks++;return JSON.stringify({state:'applied',address:config.gateway,port:config.acs_port,certificate_verified:true});},firmwareSync:()=>{throw Error('Retired');}});
 assert.equal(checks,1);assert.equal(result.state,'applied');assert.equal(result.firmware_delivery,'retired');assert.equal(result.firmware_ready,undefined);assert.equal(f.released(),1);
});
