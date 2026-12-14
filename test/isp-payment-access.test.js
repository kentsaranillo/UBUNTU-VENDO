'use strict';

const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID,randomBytes}=require('node:crypto'),policy=require('../tools/isp-payment-access-policy'),access=require('../tools/isp-payment-access'),listener=require('../tools/isp-customer-listener');
const owner={id:1,username:'recovery-owner',role:'owner'},viewer={id:2,username:'recovery-viewer',role:'viewer'};
const grant=(extra={})=>({revision:1,portal_url:'http://172.20.0.1:3081/customer',portal_ipv4:'172.20.0.1',portal_port:3081,allowed_hosts:['checkout.paymongo.com'],valid_until:new Date(Date.now()+86400000).toISOString(),download_kbps:512,upload_kbps:256,...extra});

test('payment grants have bounded validity, exact destinations and a separate customer listener',()=>{
 assert.equal(policy.grantAlive(grant()),true);assert.equal(policy.grantAlive(grant({valid_until:new Date(Date.now()-1).toISOString()})),false);
 assert.equal(policy.grantAlive(grant({valid_until:new Date(Date.now()+4*86400000).toISOString()})),false);
 for(const extra of [{portal_port:3080},{portal_ipv4:'127.0.0.1'},{portal_url:'http://172.20.0.1:3081/admin'},{allowed_hosts:['*.paymongo.com']},{allowed_hosts:['https://checkout.paymongo.com']},{allowed_hosts:['localhost']},{allowed_hosts:['192.168.1.1']},{allowed_hosts:['checkout.paymongo.com','CHECKOUT.PAYMONGO.COM']},{download_kbps:5000},{revision:0},{enabled:true}])assert.throws(()=>policy.normalizeGrant(grant(extra)),JSON.stringify(extra));
 for(const ip of ['127.0.0.1','10.0.0.1','172.16.1.2','192.168.1.1','100.64.1.1','169.254.1.1','224.0.0.1','0.0.0.0','198.51.100.1'])assert.equal(policy.public4(ip),false,ip);
 assert.equal(policy.public4('93.184.216.34'),true);
 const config={revision:3,portal_ipv4:'172.20.0.1',allowed_hosts:[]};assert.deepEqual(policy.makeGrant(config,new Date('2026-12-01T01:00:00Z')),policy.makeGrant(config,new Date('2026-12-01T22:00:00Z')),'Minute reconciliation must not churn access commands');
});

test('customer-only listener rejects administrative paths, traversal, proxy and unsafe methods',async()=>{
 const calls=[],server=await listener.start({host:'127.0.0.1',port:0,handler:(req,res)=>{calls.push(req.url);res.setHeader('content-type','application/json');res.end(JSON.stringify({customer:true}));}}),base='http://127.0.0.1:'+server.port;
 try{
  assert.deepEqual(await (await fetch(base+'/api/customer/access-info')).json(),{customer_only:true,version:1});
  for(const url of ['/customer','/assets/customer.js?v=5','/api/customer/summary','/api/customer/checkout?order='+randomUUID(),'/assets/portal-lite-logo.svg','/assets/uploads/portal-logo.webp?v=123'])assert.equal((await fetch(base+url)).status,200);
  for(const url of ['/admin','/isp','/api/admin/me','/api/webhooks/paymongo','/assets/admin.js','/api/customer%2f..%2fadmin','/api/customer/%2e%2e/admin'])assert.equal((await fetch(base+url)).status,403,url);
  for(const method of ['PUT','PATCH','DELETE','OPTIONS'])assert.equal((await fetch(base+'/api/customer/summary',{method})).status,403,method);
  assert.equal((await fetch(base+'/',{redirect:'manual'})).status,303);
  assert.equal(calls.length,6,'Rejected requests never enter the main administrative handler');
  for(const value of ['http://elsewhere/customer','//elsewhere/customer','/api/customer/../admin','/api/customer/\\admin','/api/customer/%61dmin','/api/customer/summary\x00'])assert.equal(listener.classify('GET',value),'deny');
 }finally{await server.close();}
});

test('customer security trusts HTTPS forwarding only from an explicitly enabled loopback proxy',()=>{
 const req=(peer,headers={})=>({socket:{remoteAddress:peer},headers});
 const headers={'x-forwarded-proto':'https','x-forwarded-for':'203.0.113.42'};
 for(const peer of ['172.20.0.10','::ffff:172.20.0.10'])assert.deepEqual(listener.deriveSecurity(req(peer,headers),true),{secure:false,client_address:peer});
 assert.deepEqual(listener.deriveSecurity(req('127.0.0.1',headers)),{secure:false,client_address:'127.0.0.1'});
 for(const peer of ['127.0.0.1','::1','::ffff:127.0.0.1'])assert.deepEqual(listener.deriveSecurity(req(peer,headers),true),{secure:true,client_address:'203.0.113.42'});
 for(const value of ['203.0.113.42, 127.0.0.1','garbage',' 203.0.113.42'])assert.equal(listener.deriveSecurity(req('127.0.0.1',{...headers,'x-forwarded-for':value}),true).client_address,'127.0.0.1');
 assert.equal(listener.deriveSecurity(req('127.0.0.1',{'x-forwarded-proto':'https,http'}),true).secure,false);
 assert.equal(listener.requestSecurity(req('127.0.0.1',headers)),undefined,'HTTP headers cannot create the internal listener marker');
});

test('native payment recovery settings preserve holds, billing entitlement and revision boundaries',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='payment_access_'+randomBytes(5).toString('hex');
 const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase(),platform=require('../tools/isp-platform'),billing=require('../tools/isp-billing'),subscribers=require('../tools/subscribers');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'isp-payment-access-')),store=subscribers.secretStore(dir),priorPort=process.env.CUSTOMER_PORTAL_PORT;let branch,customer,service,gateway,saved;
 try{
  await db.initialize();await db.query("CREATE TABLE settings(key text PRIMARY KEY,value text);CREATE TABLE zones(id bigint PRIMARY KEY,subnet text);CREATE TABLE admin_users(id bigint PRIMARY KEY,username text,role text,enabled integer DEFAULT 1);INSERT INTO admin_users VALUES(1,'recovery-owner','owner',1),(2,'recovery-viewer','viewer',1)");await platform.initialize(db);
  branch=(await db.get("SELECT id FROM isp_branches WHERE code='MAIN'")).id;gateway=(await db.get('SELECT id FROM isp_gateways WHERE local_node')).id;
  await db.query('INSERT INTO isp_scopes(user_id,branch_id) VALUES(2,$1)',[branch]);
  await t.test('owner save is revision fenced, replay safe and disabled without a listener',async()=>{
   const input={request_id:randomUUID(),expected_revision:0,enabled:true,portal_ipv4:'172.20.0.1',allowed_hosts:['checkout.paymongo.com']};
   delete process.env.CUSTOMER_PORTAL_PORT;await assert.rejects(access.save(db,branch,input,owner),e=>e.status===409);process.env.CUSTOMER_PORTAL_PORT='3081';
   await assert.rejects(access.save(db,branch,input,viewer),e=>e.status===403);saved=await access.save(db,branch,input,owner);assert.equal(saved.profile.revision,1);assert.equal(saved.permissions.manage,true);
   const replay=await access.save(db,branch,input,owner);assert.equal(replay.replayed,true);assert.equal(replay.profile.revision,1);
   await assert.rejects(access.save(db,branch,{...input,request_id:randomUUID()},owner),e=>e.status===409);
   const other=randomUUID();await db.query("INSERT INTO isp_branches(id,name,code) VALUES($1,'Other branch','OTHER-RECOVERY')",[other]);assert.equal((await access.settings(db,other,owner)).profile.enabled,false);await assert.rejects(access.settings(db,other,viewer),e=>e.status===403);
  });
  customer=randomUUID();service=randomUUID();await db.query("INSERT INTO isp_customers(id,branch_id,name) VALUES($1,$2,'Fictional recovery customer')",[customer,branch]);await db.query("INSERT INTO isp_services(id,branch_id,customer_id,gateway_id,name,kind,monthly_centavos) VALUES($1,$2,$3,$4,'Recovery service','pppoe',10000)",[service,branch,customer,gateway]);
  await billing.savePolicy(db,store,branch,{service_id:service,expected_config_revision:0,enabled:true,access_kind:'pppoe',username:'recovery-qa',password:'FictionalRecoveryOnly!',download_kbps:10000,upload_kbps:2000,billing_start:billing.localDate(new Date()),billing_mode:'prepaid',payment_terms_days:0,grace_days:0,roaming:false,offline_seconds:300},owner.username);
  await t.test('unpaid debt receives restricted access without paid validity or active status',async()=>{
   const r=await billing.reconcileService(db,store,service);assert.equal(r.desired.enabled,false);assert.equal(r.desired.access_mode,'restricted');assert.equal(r.desired.access_reason,'awaiting_payment');assert.equal(r.desired.paid_until,null);assert.equal(r.desired.payment_access.portal_port,3081);
   const replay=await billing.reconcileService(db,store,service);assert.equal(replay.revision,r.revision);assert.equal(replay.command_id,null);
  });
  await t.test('manual hold, disabled policy, removed customer, closed service, roaming and future start stay blocked',async()=>{
   const p=await db.get('SELECT p.*,s.gateway_id,s.branch_id,s.state AS service_state FROM isp_service_policies p JOIN isp_services s ON s.id=p.service_id WHERE p.service_id=$1',[service]);
   for(const extra of [{suspended:true},{enabled:false},{customer_archived_at:new Date()},{service_state:'closed'},{actual_state:'closed'},{roaming:true}])assert.equal((await access.accessFor(db,{...p,...extra},{enabled:false},{state:'overdue'},new Date())).access_mode,'blocked');
   assert.equal((await access.accessFor(db,p,{enabled:false},{state:'scheduled'},new Date())).access_mode,'blocked');
  });
  await t.test('partial payment stays restricted and full confirmed funds queue restoration only',async()=>{
   const invoice=await db.get('SELECT i.* FROM isp_billing_periods b JOIN isp_invoices i ON i.id=b.invoice_id WHERE b.service_id=$1',[service]);
   await platform.payment(db,branch,{invoice_id:invoice.id,reference:'RECOVERY-PART',amount_centavos:4000,method:'cash'},owner.username);let r=await billing.reconcileService(db,store,service);assert.equal(r.desired.enabled,false);assert.equal(r.desired.access_mode,'restricted');
   await platform.payment(db,branch,{invoice_id:invoice.id,reference:'RECOVERY-FULL',amount_centavos:6000,method:'cash'},owner.username);r=await billing.reconcileService(db,store,service);assert.equal(r.desired.enabled,true);assert.equal(r.desired.access_mode,'full');assert.ok(r.desired.payment_access,'Full accounts carry bounded expiry fallback, not free internet');
   const command=await db.get('SELECT state FROM isp_activation_commands WHERE service_id=$1 AND revision=$2',[service,r.revision]);assert.equal(command.state,'pending');assert.notEqual((await db.get('SELECT state FROM isp_services WHERE id=$1',[service])).state,'active','Receipt cannot pretend the gateway applied access');
   await db.query('UPDATE isp_service_policies SET suspended=true WHERE service_id=$1',[service]);r=await billing.reconcileService(db,store,service);assert.equal(r.desired.enabled,false);assert.equal(r.desired.payment_access,null);assert.equal(r.desired.access_mode,'blocked');
  });
  await t.test('turning off recovery clears the next grant without changing invoices or receipts',async()=>{
   const before=await db.get('SELECT count(*) AS n,sum(amount_centavos) AS paid FROM isp_payments');await access.save(db,branch,{request_id:randomUUID(),expected_revision:1,enabled:false,portal_ipv4:'172.20.0.1',allowed_hosts:[]},owner);assert.deepEqual(await db.get('SELECT count(*) AS n,sum(amount_centavos) AS paid FROM isp_payments'),before);
  });
 }finally{
  if(priorPort===undefined)delete process.env.CUSTOMER_PORTAL_PORT;else process.env.CUSTOMER_PORTAL_PORT=priorPort;
  await db.query('DROP SCHEMA IF EXISTS "'+db.schema+'" CASCADE');await db.close();assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));assert.ok(path.basename(dir).startsWith('isp-payment-access-'));fs.rmSync(dir,{recursive:true,force:true});
 }
});
