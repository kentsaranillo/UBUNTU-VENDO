'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID,randomBytes}=require('node:crypto'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const address=require('../tools/isp-subscriber-address'),access=require('../tools/isp-access-setup');

test('prepared generated and manual credentials bind optional IPv4 without changing native signup inputs',()=>{
 assert.deepEqual(access.normalize({mode:'generate'}),{mode:'generate'});
 for(const input of [{mode:'generate'},{mode:'manual',username:'fixture-manual',password:'Fixture-Password!'}]){
  const normalized=access.normalize({...input,ip_address:'172.30.10.10'});assert.equal(normalized.ip_address,'172.30.10.10');
  assert.equal(access.publicRequest(normalized).ip_address,'172.30.10.10');assert.equal(Object.hasOwn(access.publicRequest(normalized),'password'),false);
 }
 for(const value of ['172.030.10.10','1.2.3.4/24','172.30.10.10\n','172.30.10.256',123,null])assert.throws(()=>access.normalize({mode:'generate',ip_address:value}),e=>e.status===400);
 for(const value of ['10.0.0.1','172.16.0.1','172.31.255.254','192.168.1.2'])assert.equal(address.private4(value),true);
 for(const value of ['172.15.0.1','172.32.0.1','100.64.10.10','127.0.0.1','203.0.113.1'])assert.equal(address.private4(value),false);
});

test('saved subnet guards use strict numeric IPv4 CIDR parsing and fail closed',()=>{
 assert.equal(address.subnetContains('172.20.0.0/18','172.20.63.250'),true);assert.equal(address.subnetContains('172.20.0.0/18','172.20.64.1'),false);
 assert.equal(address.subnetContains('10.200.0.0/24','10.200.0.9'),true);assert.equal(address.subnetContains('10.200.0.0/24','10.200.1.9'),false);
 for(const subnet of ['172.20.0.0/33','172.20.0.0/NaN','bad/24','10.0.0.0/-1','10.0.0.0/24\n',null])assert.throws(()=>address.subnetContains(subnet,'172.30.10.10'),e=>e.status===409);
});

test('RouterOS address guard requires no address for native gateways and rejects malformed saved ranges',async()=>{
 const native={get:async sql=>sql.includes('to_regclass')?{ready:true}:null};assert.equal(await address.assertRouterAddress(native,{id:randomUUID(),gateway_id:randomUUID()},''),'');
 const adapter=randomUUID(),service={id:randomUUID(),gateway_id:randomUUID()},db={query:async()=>{},get:async sql=>sql.includes('to_regclass')?{ready:true}:sql.startsWith('SELECT id FROM isp_routeros_adapters')?{id:adapter}:null,all:async sql=>sql.includes('FROM settings')?[{key:'network_subscriber_server',value:'{"subnet":"172.20.0.0/NaN"}'}]:[]};
 await assert.rejects(address.assertRouterAddress(db,service,''),e=>e.status===400&&/fixed private/.test(e.message));
 await assert.rejects(address.assertRouterAddress(db,service,'172.30.10.10'),e=>e.status===409&&/Saved network/.test(e.message));
});

function routerFixture(){
 const state={resource:{version:'7.20.8 (stable)','board-name':'QA-router'},identity:{name:'QA-address-router'},routerboard:{'serial-number':'FICTIONAL-ADDRESS-ROUTER'},profiles:[{name:'default'}],pppoe_servers:[{interface:'ether3','service-name':'QA','default-profile':'default',disabled:'false',invalid:'false'}],ipv6:{'disable-ipv6':'true'},firewall:[{chain:'forward',action:'drop','src-address-list':'kingslink-suspended',disabled:'false'}],secrets:[],queues:[],addresses:[],sessions:[]};let sequence=16;
 return {state,send:async(_c,action,b)=>{if(action==='read')return structuredClone(state[b.resource]);const rows=state[b.resource];if(action==='create'){const row={'.id':'*'+(++sequence).toString(16),...b.values};rows.push(row);return structuredClone(row);}const i=rows.findIndex(row=>row['.id']===b.id);assert.ok(i>=0);if(action==='remove'){rows.splice(i,1);return null;}Object.assign(rows[i],b.values);return structuredClone(rows[i]);}};
}

test('native PostgreSQL RouterOS signup carries fixed addresses through replay, billing, payment and observed activation',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='subscriber_address_'+randomBytes(6).toString('hex');
 const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'subscriber-address-')),store=require('../tools/subscribers').secretStore(dir),isp=require('../tools/isp-platform'),crm=require('../tools/isp-crm'),ops=require('../tools/isp-operations'),work=require('../tools/isp-work-orders'),billing=require('../tools/isp-billing'),router=require('../tools/isp-routeros'),owner={id:1,role:'owner',username:'owner'},f=routerFixture();let branch,gateway,local,plan;
 const signup=(ip,mode='generate',extra={})=>({request_id:randomUUID(),name:'Address software fixture',plan_id:plan.id,expected_plan_revision:plan.revision,gateway_id:gateway,assigned_to:'owner',subscriber_account:{mode,...(mode==='manual'?{username:'fixture-'+randomBytes(5).toString('hex'),password:'Fictional-Subscriber-Password!'}:{}),...(ip===undefined?{}:{ip_address:ip})},...extra});
 const counts=()=>db.get('SELECT (SELECT count(*) FROM isp_customers) customers,(SELECT count(*) FROM isp_service_access_drafts) drafts,(SELECT count(*) FROM isp_service_policies) policies,(SELECT count(*) FROM isp_invoices) invoices,(SELECT count(*) FROM isp_activation_commands) commands');
 try{
  await db.initialize();await require('./fixtures/isp-test-identity.cjs').initialize(db);await db.query("INSERT INTO admin_users VALUES(1,'owner','owner',1);CREATE TABLE settings(key text PRIMARY KEY,value text,updated_at timestamptz DEFAULT now());CREATE TABLE zones(id bigint PRIMARY KEY,subnet text)");await isp.initialize(db);
  const own=await db.get('SELECT id,branch_id FROM isp_gateways WHERE local_node');branch=own.branch_id;local=own.id;gateway=randomUUID();await db.query("INSERT INTO isp_gateways(id,branch_id,name) VALUES($1,$2,'Fictional RouterOS address fixture')",[gateway,branch]);
  const saved=await router.save(db,store,branch,{request_id:randomUUID(),gateway_id:gateway,expected_revision:0,name:'Fictional address adapter',base_url:'https://192.168.88.1',username:'fixture-api',password:'Fictional-API-Password',enabled:true,confirmed:true},owner);await router.probeSaved(db,store,branch,{request_id:randomUUID(),id:saved.adapter.id,expected_revision:1},owner,f);await router.review(db,branch,{request_id:randomUUID(),id:saved.adapter.id,expected_revision:1,approved:true,reason:'In-memory software transport only'},owner);
  const api=isp.createApi({db,json:(res,_status,data)=>{res.data=data;},readBody:async()=>({}),dataDir:dir});
  const snapshot=async()=>{const url=new URL('http://localhost/api/admin/isp/snapshot?branch='+branch),res={};await api({url:url.href},res,'GET',url.pathname,url,owner);return res.data;};
  const initial=await snapshot();assert.equal(initial.gateways.find(row=>row.id===gateway).routeros_managed,true);assert.equal(initial.gateways.find(row=>row.id===local).routeros_managed,false);
  await require('../tools/isp-billing-automation').configure(db,branch,{enabled:true,expected_revision:0},owner);plan=await crm.savePlan(db,branch,{code:'ADDRESS',name:'Address fixture plan',access_kind:'pppoe',monthly_centavos:10000,download_kbps:10000,upload_kbps:2000,expected_revision:0},owner.username);
  await db.query('INSERT INTO settings(key,value) VALUES($1,$2),($3,$4)',[require('../tools/subscribers').KEY,JSON.stringify({subnet:'172.20.0.0/18'}),'network_tr069_management',JSON.stringify({subnet:'10.69.0.0/24'})]);await db.query("INSERT INTO zones VALUES(1,'10.200.0.0/24')");
  await t.test('only RouterOS-owned gateways require fixed addresses and every failure rolls back signup',async()=>{
   for(const ip of [undefined,'','100.64.10.10','203.0.113.10','172.20.50.10','10.69.0.80','10.200.0.90']){const before=await counts();await assert.rejects(ops.onboard(db,branch,signup(ip),owner,store));assert.deepEqual(await counts(),before);}
   const native=await ops.onboard(db,branch,signup(undefined,'generate',{gateway_id:local}),owner,store);assert.equal(native.account.ip_address,'');
  });
  for(const [mode,ip]of [['generate','172.30.10.10'],['manual','172.30.10.11']])await t.test(mode+' credentials retain their prepared address through automatic billing and readback',async()=>{
   const input=signup(ip,mode),created=await ops.onboard(db,branch,input,owner,store),draft=await access.get(db,created.service.id),password=store.decrypt(draft.password_cipher);assert.equal(created.account.ip_address,ip);if(mode==='manual')assert.equal(password,input.subscriber_account.password);else assert.ok(password.length>=24);
   assert.equal((await require('../tools/isp-billing-automation').access(db,store,branch,{service_id:created.service.id},owner)).ip_address,ip);assert.equal((await snapshot()).services.find(row=>row.id===created.service.id).access_setup.ip_address,ip);
   assert.equal((await ops.onboard(db,branch,input,owner,store)).service.id,created.service.id);await assert.rejects(ops.onboard(db,branch,{...input,subscriber_account:{...input.subscriber_account,ip_address:'172.30.10.99'}},owner,store),e=>e.status===409);if(mode==='manual')await assert.rejects(ops.onboard(db,branch,{...input,subscriber_account:{...input.subscriber_account,password:'Changed-Fictional-Password!'}},owner,store),e=>e.status===409);
   const detail=await crm.customerDetail(db,branch,created.customer.id);assert.equal(detail.services[0].access_setup.ip_address,ip);assert.equal(JSON.stringify(detail).includes(password),false);
   let order=(await work.save(db,{branch_id:branch,id:created.order.id,expected_revision:created.order.revision,state:'in_progress'},owner,{store})).order;await work.save(db,{branch_id:branch,id:order.id,expected_revision:order.revision,state:'completed',completion_notes:'Software test only',checklist:Object.fromEntries(work.STEPS.map(s=>[s.key,{done:true,note:'Fixture'}]))},owner,{store});
   const policy=await db.get('SELECT *,billing_start::text FROM isp_service_policies WHERE service_id=$1',[created.service.id]);assert.equal(policy.ip_address,ip);assert.equal(store.decrypt(policy.password_cipher),password);
   assert.equal((await require('../tools/isp-billing-automation').access(db,store,branch,{service_id:created.service.id},owner)).ip_address,ip);
   const invoice=await db.get('SELECT i.* FROM isp_invoices i JOIN isp_billing_periods b ON b.invoice_id=i.id WHERE b.service_id=$1',[created.service.id]);await isp.payment(db,branch,{invoice_id:invoice.id,amount_centavos:invoice.amount_centavos,method:'cash',reference:'FICTIONAL-'+mode},owner.username);const result=await billing.reconcileService(db,store,created.service.id);assert.equal(result.desired.enabled,true);assert.equal(result.desired.ip_address,ip);
   assert.equal((await router.tick(db,store,f)).state,'observed');assert.equal((await db.get('SELECT state FROM isp_services WHERE id=$1',[created.service.id])).state,'active');assert.equal(f.state.secrets.find(row=>row.name===policy.username)['remote-address'],ip);assert.equal((await router.tick(db,store,f)).idle,true);
   await assert.rejects(billing.savePolicy(db,store,branch,{...policy,expected_config_revision:policy.config_revision,ip_address:'172.30.10.98'},owner.username),e=>e.status===409);const stable=await billing.savePolicy(db,store,branch,{...policy,expected_config_revision:policy.config_revision,enabled:false},owner.username);assert.equal(stable.ip_address,ip);
  });
  await t.test('concurrent different signups cannot reserve one address twice',async()=>{
   const before=await counts(),results=await Promise.allSettled([ops.onboard(db,branch,signup('172.30.10.20'),owner,store),ops.onboard(db,branch,signup('172.30.10.20'),owner,store)]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.status,409);const after=await counts();assert.equal(after.customers,before.customers+1);assert.equal(after.drafts,before.drafts+1);
  });
  await t.test('guided billing inherits prepared address and rejects an override without financial writes',async()=>{
   const created=await ops.onboard(db,branch,signup('172.30.10.30'),owner,store),input={request_id:randomUUID(),service_id:created.service.id,expected_plan_revision:plan.revision,expected_monthly_centavos:plan.monthly_centavos,billing_start:billing.localDate(new Date())},before=await counts();await assert.rejects(require('../tools/isp-billing-enrollment').enroll(db,store,branch,{...input,ip_address:'172.30.10.31'},owner),e=>e.status===409);assert.deepEqual(await counts(),before);const enrolled=await require('../tools/isp-billing-enrollment').enroll(db,store,branch,input,owner);assert.equal(enrolled.policy.ip_address,'172.30.10.30');assert.equal((await require('../tools/isp-billing-enrollment').enroll(db,store,branch,input,owner)).replayed,true);
  });
  await t.test('native addresses outside saved ranges remain unavailable to RouterOS',async()=>{
   await db.query("INSERT INTO subscriber_accounts(kind,username,password_cipher,ip_address,download_kbps,upload_kbps,enabled) VALUES('pppoe','native-address-fixture','fictional','172.30.10.40',1000,1000,false)");const before=await counts();await assert.rejects(ops.onboard(db,branch,signup('172.30.10.40'),owner,store),e=>e.status===409);assert.deepEqual(await counts(),before);
  });
  await t.test('existing policy-only and binding-only addresses are also retained',async()=>{
   const customer=randomUUID();await db.query("INSERT INTO isp_customers(id,branch_id,name) VALUES($1,$2,'Existing fixed address fixture')",[customer,branch]);
   for(const [kind,ip]of [['policy','172.30.10.50'],['binding','172.30.10.51']]){
    const service=randomUUID();await db.query("INSERT INTO isp_services(id,branch_id,customer_id,gateway_id,name,kind,monthly_centavos) VALUES($1,$2,$3,$4,'Existing fixed service','pppoe',10000)",[service,branch,customer,gateway]);
    if(kind==='policy')await db.query("INSERT INTO isp_service_policies(service_id,username,password_cipher,ip_address,download_kbps,upload_kbps,billing_start,billing_day,next_bill_date) VALUES($1,'policy-only-address','fictional',$2,1000,1000,current_date,1,current_date)",[service,ip]);
    else await db.query("INSERT INTO isp_routeros_bindings(service_id,adapter_id,username,ip_address,kind) VALUES($1,$2,'binding-only-address',$3,'pppoe')",[service,saved.adapter.id,ip]);
    const before=await counts();await assert.rejects(ops.onboard(db,branch,signup(ip),owner,store),e=>e.status===409);assert.deepEqual(await counts(),before);
   }
  });
 }finally{await db.query('DROP SCHEMA IF EXISTS "'+db.schema+'" CASCADE');await db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
