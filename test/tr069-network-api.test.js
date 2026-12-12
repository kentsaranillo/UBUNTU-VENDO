'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{randomBytes}=require('node:crypto');
const management=require('../tools/tr069-network'),apiModule=require('../tools/tr069-network-api'),changes=require('../tools/network-changes'),{plan}=require('../tools/network-plan');
const ROUTE='/api/admin/network/tr069-management';
const config=()=>({...management.defaults(),enabled:true,parent_interface:'lan0'});
const interfaces=[{ifname:'wan0',addr_info:[{family:'inet',local:'192.0.2.2',prefixlen:24}]},{ifname:'lan0',addr_info:[]},{ifname:'guest0',addr_info:[]}];
const zone=()=>({id:1,code:'customer20',name:'Customer 20',subnet:'10.20.0.0/24',gateway:'10.20.0.1',enabled:1,vlan_id:20,parent_if:'lan0',dhcp_start:'10.20.0.20',dhcp_end:'10.20.0.200',managed:1,updated_at:'unchanged'});
const baseline=()=>({settings:{network_wan_if:'wan0',network_customer_if:'lan0',network_bridge_if:'br-vendo'},zones:[zone()]});
const assertManagementConflict=result=>{assert.equal(result.valid,false);assert.ok(result.introduced.some(v=>v.code==='tr069_management_conflict'&&v.severity==='error'),JSON.stringify(result));};

test('management API is critical and dry-run detects reciprocal WAN/customer/subscriber conflicts',()=>{
 assert.equal(changes.critical('POST',ROUTE),true);assert.equal(changes.critical('GET',ROUTE),false);
 const enabled=baseline();enabled.settings[management.KEY]=JSON.stringify(config());
 assert.equal(plan(enabled,ROUTE,{config:config()},'POST',interfaces).valid,true);
 const overlaps=[
  ['/api/admin/network/wan-sources',{parent_interface:'guest0',mode:'static',address:'10.69.0.2/24',gateway:'10.69.0.254',dns:[]}],
  ['/api/admin/zones/1',{subnet:'10.69.0.0/24',gateway:'10.69.0.1',dhcp_start:'10.69.0.20',dhcp_end:'10.69.0.200',enabled:true}],
  ['/api/admin/network/subscriber-server',{...require('../tools/subscribers').defaults(),enabled:true,parent_interface:'lan0',subnet:'10.69.0.0/24',gateway:'10.69.0.1',pool_start:'10.69.0.10',pool_end:'10.69.0.200'}]
 ];
 for(const [route,body]of overlaps){const before=structuredClone(enabled);assertManagementConflict(plan(enabled,route,body,route.includes('/zones/')?'PATCH':'POST',interfaces));assert.deepEqual(enabled,before,'preflight cannot mutate saved inputs');}
 assertManagementConflict(plan(enabled,'/api/admin/network/wan-sources',{parent_interface:'lan0',mode:'dhcp'},'POST',interfaces));
 for(const kind of ['wan','customer','subscriber']){
  const before=baseline();
  if(kind==='wan')before.settings['network_interface_config:guest0']=JSON.stringify({mode:'static',address:'10.69.0.2/24',gateway:'10.69.0.254'});
  if(kind==='customer')Object.assign(before.zones[0],{subnet:'10.69.0.0/24',gateway:'10.69.0.1',dhcp_start:'10.69.0.20',dhcp_end:'10.69.0.200'});
  if(kind==='subscriber')before.settings.network_subscriber_server=JSON.stringify({...require('../tools/subscribers').defaults(),enabled:true,parent_interface:'lan0',subnet:'10.69.0.0/24'});
  assertManagementConflict(plan(before,ROUTE,{config:config()},'POST',interfaces));
 }
 assert.throws(()=>require('../tools/subscribers').validateServer({...require('../tools/subscribers').defaults(),enabled:true,parent_interface:'lan0',subnet:'10.69.0.0/24',gateway:'10.69.0.1',pool_start:'10.69.0.10',pool_end:'10.69.0.200'},{settings:enabled.settings,zones:enabled.zones,interfaces}),/TR-069 management/);
});

test('management fingerprint covers all desired settings and rejects unknown or unsafe config',()=>{
 const prior=management.defaults();assert.equal(apiModule.fingerprint(prior),apiModule.fingerprint(structuredClone(prior)));
 for(const patch of [{enabled:true,parent_interface:'lan0'},{acs_port:7550},{pool_end:'10.69.0.240'}])assert.notEqual(apiModule.fingerprint({...prior,...patch}),apiModule.fingerprint(prior));
 for(const patch of [{vlan_id:4095},{parent_interface:'lan0;reboot'},{gateway:'10.69.0.10'},{subnet:'10.69.0.1/24'},{unknown:true}])assert.throws(()=>management.validate({...config(),...patch},{interfaces}));
});

test('real PostgreSQL management route gates writes, audits atomically and participates in coordinator rollback',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='tr069_api_'+randomBytes(6).toString('hex');
 const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase();
 try{
  await db.initialize();
  await db.query(`CREATE TABLE settings(key text PRIMARY KEY,value text,updated_at text);
   CREATE TABLE zones(id integer PRIMARY KEY,code text,name text,description text,subnet text,gateway text,enabled integer,vlan_id integer,parent_if text,dhcp_start text,dhcp_end text,netmask text,managed integer,default_machine_id integer,updated_at text);
   CREATE TABLE events(id bigserial PRIMARY KEY,level text,type text,message text,details_json text);
   CREATE TABLE access_entitlements(id integer PRIMARY KEY,client_mac text,expires_at text);`);
  await changes.initialize(db,{create:true});
  for(const [key,value]of Object.entries(baseline().settings))await db.query('INSERT INTO settings VALUES($1,$2,$3)',[key,value,'original']);
  const z=zone();await db.query('INSERT INTO zones(id,code,name,subnet,gateway,enabled,vlan_id,parent_if,dhcp_start,dhcp_end,managed,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',[z.id,z.code,z.name,z.subnet,z.gateway,z.enabled,z.vlan_id,z.parent_if,z.dhcp_start,z.dhcp_end,z.managed,z.updated_at]);
  await db.query("INSERT INTO network_telemetry VALUES(1,now(),'{}');INSERT INTO access_entitlements VALUES(1,'02:00:00:00:69:01','2030-01-01T00:00:00Z')");
  let settingsReads=0;const settingsMap=async()=>{settingsReads++;return Object.fromEntries((await db.all('SELECT key,value FROM settings')).map(r=>[r.key,r.value]));};
  const event=async(level,type,message,details)=>db.query('INSERT INTO events(level,type,message,details_json) VALUES($1,$2,$3,$4)',[level,type,message,JSON.stringify(details)]);
  const deps={db,json:(res,status,body)=>Object.assign(res,{status,body}),readBody:async req=>req.body,settingsMap,systemSnapshot:()=>({interfaces}),event,leases:()=>[{ip:'10.69.0.22',expires_at:'2030-01-01T00:00:00Z'},{ip:'10.69.0.23',expires_at:'2000-01-01T00:00:00Z'},{ip:'10.20.0.22',expires_at:'2030-01-01T00:00:00Z'}]};
  const handler=apiModule.create(deps),owner={role:'owner',username:'network.owner'},viewer={role:'viewer',username:'network.viewer'},tech={role:'technician',username:'network.tech'};
  const invoke=async(method,body,user=owner,change,route=ROUTE,api=handler)=>{const res={};const handled=await api({body,...(change?{networkChange:change}:{})},res,method,route,user);return {...res,handled};};
  const before=await changes.snapshot(db),paid=await db.get('SELECT * FROM access_entitlements WHERE id=1');
  let initial;
  await t.test('only owner/admin reads global management config; role rejection precedes settings reads',async()=>{
   const reads=settingsReads;for(const user of [viewer,tech,{role:'seller',username:'seller'}])await assert.rejects(invoke('GET',undefined,user),e=>e.status===403);assert.equal(settingsReads,reads,'denied reads do not load global settings');initial=await invoke('GET',undefined,owner);assert.equal(initial.status,200);assert.equal(initial.body.permissions.manage,true);assert.deepEqual(initial.body.leases,[]);assert.equal(initial.body.pending_change,null);assert.equal((await invoke('GET',undefined,{role:'admin',username:'admin'})).body.permissions.manage,true);
   assert.equal((await invoke('GET',undefined,owner,undefined,'/not-a-management-route')).handled,false);
   for(const user of [viewer,tech,{role:'seller',username:'seller'}])await assert.rejects(invoke('POST',{config:config(),expected_fingerprint:initial.body.fingerprint},user,{id:'not-a-write'}),e=>e.status===403);
   await assert.rejects(invoke('DELETE',{},owner),e=>e.status===405);assert.deepEqual(await changes.snapshot(db),before);
  });
  await t.test('missing coordinator, stale fingerprints and invalid bodies leave settings, zones and audit unchanged',async()=>{
   const body={config:config(),expected_fingerprint:initial.body.fingerprint};
   await assert.rejects(invoke('POST',body),e=>e.status===409&&/coordinator/.test(e.message));
   await assert.rejects(invoke('POST',{...body,expected_fingerprint:'stale'},owner,{id:'validation-only'}),e=>e.status===409&&/Reload/.test(e.message));
   for(const candidate of [[],null,{...body,unknown:true},{...body,config:{...config(),vlan_id:4095}},{...body,config:{...config(),parent_interface:'missing0'}}])await assert.rejects(invoke('POST',candidate,owner,{id:'validation-only'}),e=>e.status===400);
   assert.deepEqual(await changes.snapshot(db),before);assert.equal((await db.get('SELECT count(*) n FROM events')).n,0);
  });
  const coordinator=changes.createChanges(db,{safe:true,timeoutSeconds:120});let change;
  await t.test('safe apply persists management settings plus audit, never adds customer zones, and allows five minutes',async()=>{
   change=await coordinator.begin(owner.username,ROUTE);
   const result=await invoke('POST',{config:config(),expected_fingerprint:initial.body.fingerprint},owner,change);
   assert.equal(result.status,200);assert.equal(result.body.network_change_id,change.id);assert.equal(result.body.fingerprint,apiModule.fingerprint(config()));
   await coordinator.finish(change,true);
   const row=await db.get('SELECT * FROM network_changes WHERE id=$1',[change.id]);assert.equal(row.state,'applying');assert.ok(new Date(row.deadline)-new Date(row.created_at)>=299000,'management apply must allow at least 300 seconds');
   assert.deepEqual(await db.all('SELECT * FROM zones ORDER BY id'),before.zones);
   const audit=await db.get("SELECT * FROM events WHERE type='network.tr069_management_saved'");assert.equal(JSON.parse(audit.details_json).actor,owner.username);assert.equal(JSON.parse(audit.details_json).vlan_id,4091);
   const status=await invoke('GET',undefined,owner);assert.equal(status.body.pending_change,change.id);assert.deepEqual(status.body.leases.map(l=>l.ip),['10.69.0.22']);
   await assert.rejects(invoke('POST',{config:{...config(),enabled:false},expected_fingerprint:initial.body.fingerprint},owner,{id:'validation-only'}),e=>e.status===409);
  });
  await t.test('preflight reads the real saved snapshot and reciprocally blocks new overlapping customer networks',async()=>{
   const ops=require('../tools/network-api').createNetworkApi({...deps,leases:()=>[],sessions:()=>[],coordinator});
   const preview=await ops.preflight('/api/admin/zones/1',{subnet:'10.69.0.0/24',gateway:'10.69.0.1',dhcp_start:'10.69.0.20',dhcp_end:'10.69.0.200'},'PATCH');assertManagementConflict(preview);
   assert.equal((await settingsMap())[management.KEY],JSON.stringify(config()));assert.equal((await db.get('SELECT count(*) n FROM zones')).n,1);
  });
  await t.test('rollback restores the exact network snapshot while retaining paid access and the audit trail',async()=>{
   await coordinator.control(change.id,'rollback',owner.username);
   assert.deepEqual(await changes.snapshot(db),before);assert.deepEqual(await db.get('SELECT * FROM access_entitlements WHERE id=1'),paid);
   const pending=await changes.current(db);for(const worker of ['wan','vlan','access','acs'])await changes.report(db,worker,pending.revision);await coordinator.reconcile();assert.equal(await changes.current(db),undefined);
   assert.equal((await db.get("SELECT count(*) n FROM events WHERE type='network.tr069_management_saved'")).n,1);
  });
  await t.test('failed audit rolls back the configuration transaction and coordinator rejects the partial change',async()=>{
   const failed=apiModule.create({...deps,event:async()=>{throw Error('injected audit failure');}}),attempt=await coordinator.begin(owner.username,ROUTE);
   try{await assert.rejects(invoke('POST',{config:config(),expected_fingerprint:initial.body.fingerprint},owner,attempt,ROUTE,failed),/injected audit failure/);}finally{await coordinator.finish(attempt,false);}
   assert.deepEqual(await changes.snapshot(db),before);assert.equal((await db.get('SELECT state FROM network_changes WHERE id=$1',[attempt.id])).state,'rejected');assert.deepEqual(await db.get('SELECT * FROM access_entitlements WHERE id=1'),paid);
  });
 }finally{await db.query('DROP SCHEMA IF EXISTS "'+db.schema+'" CASCADE');await db.close();}
});

// Exercise the controller snapshot rather than weakening the overlap validator.
test('controller snapshots keep owned management aliases so their own gateway is not a conflict',()=>{
 const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),source=fs.readFileSync(require.resolve('../server.js'),'utf8');
 const start=source.indexOf('function systemSnapshot(force = false)'),end=source.indexOf('async function vlanHealth',start);assert.ok(start>0&&end>start);
 const links=[{ifname:'lan0',ifindex:2,addr_info:[]},{ifname:'br-tr069',ifindex:3,ifalias:'vendo:tr069:bridge',addr_info:[{family:'inet',local:'10.69.0.1',prefixlen:24}]}];
 const context={systemSnapshotCache:null,systemSnapshotCachedAt:0,os:require('node:os'),process:{version:'test'},path,fs:{readFileSync:()=>{throw Error('No sysfs fixture');}},readDhcpLeases:()=>[],require:()=>({PRESETS:[]}),execFileSync:(file,args)=>{if(file.endsWith('/ip')&&args.includes('address'))return JSON.stringify(links.map(i=>args.includes('-d')?i:(({ifalias,...rest})=>rest)(i)));if(file.endsWith('/ip'))return '[]';if(file.endsWith('/systemctl'))return 'active';throw Error('No disk fixture');}};
 vm.createContext(context);vm.runInContext(source.slice(start,end)+';result=systemSnapshot(true);',context);
 const interfaces=JSON.parse(JSON.stringify(context.result.interfaces)),settings={network_customer_if:'lan0',network_tr069_management:JSON.stringify(config())};assert.equal(interfaces[1].ifalias,'vendo:tr069:bridge');assert.deepEqual(require('../tools/network-insights').conflicts({settings,interfaces}),[]);
 const unowned=structuredClone(interfaces);delete unowned[1].ifalias;assert.ok(require('../tools/network-insights').conflicts({settings,interfaces:unowned}).some(v=>v.code==='tr069_management_conflict'));
});
