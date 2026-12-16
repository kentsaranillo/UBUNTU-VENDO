'use strict';

const test=require('node:test'),assert=require('node:assert/strict');
const identity=require('../tools/subscriber-identity'),policy=require('../tools/subscriber-access-policy'),payment=require('../tools/subscriber-payment-access'),acs=require('../tools/local-acs');

function identityDb({tables=[],conflict=null}={}){
 const calls=[];
 return {calls,query:async(sql,values)=>{calls.push([sql,values]);assert.match(sql,/^SELECT pg_advisory_xact_lock/);},get:async(sql,values)=>{
  calls.push([sql,values]);
  if(sql.startsWith('SELECT to_regclass'))return {ready:tables.includes(values[0])};
  const table=sql.match(/FROM ([a-z_]+)/)?.[1];assert.ok(table);return table===conflict?{exists:1}:null;
 }};
}

test('manual identity reservation works without retired tables and keeps the shared lock',async()=>{
 const db=identityDb();await identity.assertUsername(db,'manual.customer');
 assert.deepEqual(db.calls[0][1],['subscriber-name:manual.customer']);
 assert.equal(db.calls.filter(([sql])=>sql.includes('FROM subscriber_accounts')).length,1);
 assert.equal(db.calls.filter(([sql])=>/FROM isp_/.test(sql)).length,0);
 assert.ok(db.calls.every(([sql])=>sql.startsWith('SELECT ')));
 await assert.rejects(identity.assertUsername(identityDb({conflict:'subscriber_accounts'}),'duplicate'),error=>error.status===409&&/already assigned/.test(error.message));
});

test('retained draft and policy identities remain reserved without writing project records',async()=>{
 for(const table of ['isp_service_access_drafts','isp_service_policies']){
  const db=identityDb({tables:[table],conflict:table});
  await assert.rejects(identity.assertUsername(db,'retained.customer'),error=>error.status===400);
  assert.ok(db.calls.some(([sql])=>sql.includes('FROM '+table)));
  assert.ok(db.calls.every(([sql])=>sql.startsWith('SELECT ')));
 }
 const db=identityDb({tables:['isp_service_access_drafts','isp_service_policies']});
 await identity.assertUsername(db,'new.customer');
 assert.equal(db.calls.filter(([sql])=>/FROM isp_/.test(sql)).length,2);
});

test('an unreadable retained identity registry fails closed',async()=>{
 const db=identityDb();db.get=async()=>{throw Error('retained registry unavailable');};
 await assert.rejects(identity.assertUsername(db,'new.customer'),/registry unavailable/);
});

test('retired RADIUS enable requests return 410 before reading or mutating saved network state',async t=>{
 const subscribers=require('../tools/subscribers');t.mock.method(subscribers,'secretStore',()=>({}));
 const untouched=()=>{throw Error('Retired enable request must not access saved state');};
 const handler=require('../tools/subscriber-api').createSubscriberApi({db:new Proxy({},{get:()=>untouched}),json:(res,status,body)=>Object.assign(res,{status,body}),readBody:async()=>({radius_auth:true}),settingsMap:untouched,systemSnapshot:untouched,event:untouched,dataDir:'unused-fixture'});
 const res={};assert.equal(await handler({},res,'POST','/api/admin/network/subscriber-server',{role:'owner'}),true);
 assert.equal(res.status,410);assert.match(res.body.error,/RADIUS.*retired/);assert.match(res.body.error,/local PPPoE.*IPoE/);
});

const now=Date.parse('2026-12-16T00:00:00.000Z');
const grant=()=>({revision:3,portal_url:'http://10.60.0.1:3081/customer',portal_ipv4:'10.60.0.1',portal_port:3081,allowed_hosts:['checkout.example.com'],valid_until:new Date(now+3600000).toISOString(),download_kbps:512,upload_kbps:256});
test('saved grant compatibility validates bounds without producing or renewing grants',()=>{
 const value=grant(),before=structuredClone(value);assert.deepEqual(policy.normalizeGrant(value),value);assert.deepEqual(value,before);
 assert.equal(policy.makeGrant,undefined);assert.equal(policy.grantAlive(value,now),true);assert.equal(policy.grantAlive(value,now+3600000),false);
 assert.equal(policy.grantAlive({...value,valid_until:new Date(now+4*86400000).toISOString()},now),false);
 for(const patch of [{portal_port:3080},{portal_url:'http://10.60.0.1:3081/admin'},{allowed_hosts:['*.example.com']},{allowed_hosts:['127.0.0.1']},{download_kbps:1025},{extra:true}])assert.throws(()=>policy.normalizeGrant({...value,...patch}));
 for(const address of ['127.0.0.1','10.0.0.1','192.168.1.1','100.64.0.1','169.254.1.1','198.51.100.1','203.0.113.1'])assert.equal(policy.public4(address),false,address);
 assert.equal(policy.public4('8.8.8.8'),true);
});

test('manual access and retained finite grants keep the existing full/restricted/blocked semantics',()=>{
 const full={enabled:true,expires_at:new Date(now+1000).toISOString(),access_mode:'full',payment_access:grant(),download_kbps:2048,upload_kbps:1024};
 assert.equal(payment.mode(full,now),'full');assert.equal(payment.mode(full,now+1000),'restricted');assert.equal(payment.mode(full,now+3600000),'blocked');
 assert.equal(payment.mode({...full,access_mode:'blocked'},now),'blocked');
 assert.equal(payment.mode({...full,enabled:false,access_mode:'restricted',access_reason:'manual'},now),'blocked');
 assert.equal(payment.mode({...full,enabled:false,access_mode:'restricted',access_reason:'overdue'},now),'restricted');
 assert.equal(payment.mode({...full,radius_only:true},now+1000),'blocked');
 const disabled={enabled:false,access_mode:'blocked',expires_at:null};assert.equal(payment.mode(disabled,now),'blocked');assert.deepEqual(disabled,{enabled:false,access_mode:'blocked',expires_at:null});
});

function certificateFixture({badStat={},address='10.69.0.1',certificateValid=true}={}){
 const paths=[],values={'/etc/vendo-acs-ingress/config.json':JSON.stringify({schema:1,address,port:7548}),'/etc/vendo-acs-ingress/ca.crt':'CA','/etc/vendo-acs-ingress/server.crt':'LEAF'};
 const fs={lstatSync:path=>{paths.push(path);assert.ok(Object.hasOwn(values,path));return {isFile:()=>true,uid:0,mode:0o100644,size:100,...badStat};},readFileSync:path=>values[path]};
 class X509Certificate{constructor(value){this.ca=value==='CA';this.publicKey='fixture-public-key';this.validTo='Dec 31 12:00:00 2030 GMT';}checkIP(value){return value==='10.69.0.1';}verify(key){return certificateValid&&key==='fixture-public-key';}}
 return {fs,X509Certificate,paths};
}
test('local ACS discovery reads only protected metadata and verifies the matching leaf',()=>{
 const fixture=certificateFixture(),value=acs.localAcs(fixture);
 assert.equal(value.cwmp_url,'https://10.69.0.1:7548/');assert.equal(value.ca_available,true);assert.equal(value.certificate,'CA');assert.equal(value.certificate_expires_at,'2030-12-31T12:00:00.000Z');
 assert.deepEqual(fixture.paths,['/etc/vendo-acs-ingress/config.json','/etc/vendo-acs-ingress/ca.crt','/etc/vendo-acs-ingress/server.crt']);
 assert.equal(acs.localAcs(certificateFixture({certificateValid:false})),null);assert.equal(acs.localAcs(certificateFixture({address:'10.69.0.2'})),null);
 for(const badStat of [{uid:1000},{mode:0o100666},{size:65537},{isFile:()=>false}])assert.equal(acs.localAcs(certificateFixture({badStat})),null);
});

test('cached ACS records remain a read-only migration fence and are optional on fresh core installs',async()=>{
 const absent={get:async(sql,values)=>{assert.match(sql,/^SELECT to_regclass/);assert.deepEqual(values,['isp_tr069_devices']);return {ready:false};}};
 assert.equal(await acs.hasCachedCpes(absent),false);
 for(const present of [false,true]){
  const calls=[],db={get:async(sql)=>{calls.push(sql);return sql.startsWith('SELECT to_regclass')?{ready:true}:present?{id:'retained-device'}:null;}};
  assert.equal(await acs.hasCachedCpes(db),present);assert.deepEqual(calls,['SELECT to_regclass($1) IS NOT NULL AS ready','SELECT id FROM isp_tr069_devices LIMIT 1']);
 }
 await assert.rejects(acs.hasCachedCpes({get:async()=>{throw Error('device registry unavailable');}}),/registry unavailable/);
});
