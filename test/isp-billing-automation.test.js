'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID,randomBytes}=require('node:crypto');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const billing=require('../tools/isp-billing'),automation=require('../tools/isp-billing-automation'),work=require('../tools/isp-work-orders'),crm=require('../tools/isp-crm');

test('installation completion automatically enrolls saved terms without collecting funds',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='isp_auto_bill_'+randomBytes(5).toString('hex');
 const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'isp-auto-bill-')),isp=require('../tools/isp-platform'),store=require('../tools/subscribers').secretStore(dir);
 const owner={id:1,username:'owner',role:'owner'},tech={id:2,username:'tech',role:'technician'},viewer={id:3,username:'viewer',role:'viewer'};let branch,other,gateway,customer,n=0;
 const handle=isp.createApi({db,json:(res,status,data)=>{res.status=status;res.data=data;},readBody:async req=>req.body,dataDir:dir});
 const api=async(route,body,user=owner,b=branch)=>{const url=new URL('http://localhost/api/admin/isp/'+route+'?branch='+b),res={setHeader(k,v){this[k]=v;}};await handle({url:url.href,body},res,body?'POST':'GET',url.pathname,url,user);return res;};
 const counts=()=>db.get('SELECT (SELECT count(*) FROM isp_invoices) invoices,(SELECT count(*) FROM isp_service_policies) policies,(SELECT count(*) FROM isp_payments) payments,(SELECT count(*) FROM isp_activation_commands) commands');
 async function planned(kind='pppoe',legacy=false){
  const plan=await crm.savePlan(db,branch,{code:'AUTO-'+(++n),name:'Automatic plan '+n,access_kind:kind,monthly_centavos:85000,download_kbps:50000,upload_kbps:25000,enabled:true,expected_revision:0},owner.username);
  const service=legacy?await db.get("INSERT INTO isp_services(id,branch_id,customer_id,gateway_id,name,kind,monthly_centavos) VALUES($1,$2,$3,$4,'Legacy service',$5,85000) RETURNING *",[randomUUID(),branch,customer,gateway,kind]):(await crm.createService(db,branch,{request_id:randomUUID(),customer_id:customer,plan_id:plan.id,expected_plan_revision:plan.revision,gateway_id:gateway},owner.username)).service;
  let order=(await work.save(db,{branch_id:branch,request_id:randomUUID(),title:'Install '+n,kind:'installation',service_id:service.id,assigned_to:tech.username},owner)).order;
  order=(await work.save(db,{branch_id:branch,id:order.id,expected_revision:order.revision,state:'in_progress'},tech)).order;
  const body={id:order.id,expected_revision:order.revision,state:'completed',completion_notes:'Software fixture only; no real equipment used',checklist:Object.fromEntries(work.STEPS.map(s=>[s.key,{done:true,note:'Fixture evidence'}]))};return {plan,service,order,body};
 }
 try{
  await db.initialize();await db.query("CREATE TABLE admin_users(id bigint PRIMARY KEY,username text,role text,enabled integer DEFAULT 1);INSERT INTO admin_users VALUES(1,'owner','owner',1),(2,'tech','technician',1),(3,'viewer','viewer',1)");await isp.initialize(db);
  branch=(await db.get('SELECT id FROM isp_branches LIMIT 1')).id;gateway=(await db.get('SELECT id FROM isp_gateways LIMIT 1')).id;other=randomUUID();customer=randomUUID();
  await db.query("INSERT INTO isp_branches(id,name,code) VALUES($1,'Other','OTHER');",[other]);await db.query("INSERT INTO isp_customers(id,branch_id,name) VALUES($1,$2,'Auto-billing fixture customer')",[customer,branch]);await db.query('INSERT INTO isp_scopes VALUES(2,$1),(3,$1)',[branch]);
  await t.test('branch setting is explicit, revision protected and restricted to administrators',async()=>{
   assert.equal((await billing.status(db,branch)).automation.enabled,false);await assert.rejects(api('billing-automation',{enabled:true,expected_revision:0},tech),e=>e.status===403);
   await assert.rejects(api('billing-automation',{enabled:true,expected_revision:0,monthly_centavos:1}),e=>e.status===400);
   const {automation:a}=(await api('billing-automation',{enabled:true,expected_revision:0})).data;assert.equal(a.enabled,true);assert.equal(a.revision,1);assert.equal((await automation.status(db,other)).enabled,false);
   await assert.rejects(api('billing-automation',{enabled:false,expected_revision:0}),e=>e.status===409);
   assert.deepEqual(await counts(),{invoices:0,policies:0,payments:0,commands:0});
  });
  await t.test('actual API completion by assigned technician creates exactly one unpaid term with saved price',async()=>{
   const {plan,service,body}=await planned();await crm.savePlan(db,branch,{...plan,expected_revision:plan.revision,monthly_centavos:99000,download_kbps:70000},owner.username);
   assert.equal((await counts()).invoices,0);await assert.rejects(api('work-order-save',{...body,checklist:{}},viewer),e=>e.status===403);
   const results=await Promise.allSettled([api('work-order-save',body,tech),api('work-order-save',body,tech)]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='fulfilled').value.data.billing.state,'started');assert.equal(results.find(r=>r.status==='rejected').reason.status,409);
   const p=await db.get('SELECT *,billing_start::text FROM isp_service_policies WHERE service_id=$1',[service.id]);assert.equal(p.enabled,true);assert.equal(p.billing_start,billing.localDate(new Date()));assert.equal(p.download_kbps,50000);assert.equal(p.paid_until,null);assert.match(p.username,/^isp-[a-f0-9]{32}$/);assert.ok(store.decrypt(p.password_cipher).length>=24);
   const invoice=await db.get('SELECT i.* FROM isp_invoices i JOIN isp_billing_periods b ON b.invoice_id=i.id WHERE b.service_id=$1',[service.id]);assert.equal(invoice.amount_centavos,85000);assert.equal(invoice.paid_centavos,0);assert.equal((await counts()).payments,0);
   assert.equal((await db.get('SELECT desired FROM isp_activation_commands WHERE service_id=$1',[service.id])).desired.enabled,false);await billing.run(db,store);assert.equal((await counts()).invoices,1);
   const publicData=JSON.stringify({billing:await billing.status(db,branch),detail:await crm.customerDetail(db,branch,customer),events:await db.all('SELECT details FROM isp_work_order_events WHERE work_order_id=$1',[body.id])});assert.equal(publicData.includes(p.password_cipher),false);assert.equal(publicData.includes(store.decrypt(p.password_cipher)),false);
   const access=await api('billing-access',{service_id:service.id});assert.equal(access['Cache-Control'],'no-store');assert.equal(access.data.password,store.decrypt(p.password_cipher));await assert.rejects(api('billing-access',{service_id:service.id},tech),e=>e.status===403);await assert.rejects(api('billing-access',{service_id:service.id},owner,other),e=>e.status===404);
   assert.equal((await db.get("SELECT count(*) n FROM isp_audit WHERE action='billing.credentials_viewed'")).n,1);
  });
  await t.test('IPoE needs a real MAC; invalid MAC rolls back installation and all billing writes',async()=>{
   const {service,body}=await planned('ipoe'),before=await counts();for(const subscriber_mac of ['', 'ff:ff:ff:ff:ff:ff','not-a-mac'])await assert.rejects(api('work-order-save',{...body,subscriber_mac},tech),e=>e.status===400);
   assert.deepEqual(await counts(),before);assert.equal((await db.get('SELECT state FROM isp_work_orders WHERE id=$1',[body.id])).state,'in_progress');
   const r=await api('work-order-save',{...body,subscriber_mac:'02:11:22:33:44:55'},tech);assert.equal(r.data.billing.state,'started');const p=await db.get('SELECT username,access_kind FROM isp_service_policies WHERE service_id=$1',[service.id]);assert.deepEqual(p,{username:'02:11:22:33:44:55',access_kind:'ipoe'});
  });
  await t.test('invoice failure atomically preserves an incomplete installation for safe retry',async()=>{
   const {body}=await planned(),before=await counts();await db.query("CREATE FUNCTION auto_bill_qa_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'QA invoice failure'; END $$;CREATE TRIGGER auto_bill_qa_fail BEFORE INSERT ON isp_invoices FOR EACH ROW EXECUTE FUNCTION auto_bill_qa_fail()");
   try{await assert.rejects(api('work-order-save',body,tech),/QA invoice failure/);}finally{await db.query('DROP TRIGGER auto_bill_qa_fail ON isp_invoices;DROP FUNCTION auto_bill_qa_fail()');}
   assert.deepEqual(await counts(),before);assert.equal((await db.get('SELECT state FROM isp_work_orders WHERE id=$1',[body.id])).state,'in_progress');assert.equal((await api('work-order-save',body,tech)).data.billing.state,'started');
  });
  await t.test('existing policies are preserved, including manually disabled enrollment',async()=>{
   const {service,body}=await planned();await billing.savePolicy(db,store,branch,{service_id:service.id,enabled:false,username:'keep-existing',password:'Keep-Existing-Password',download_kbps:25000,upload_kbps:25000,billing_start:billing.localDate(new Date())},owner.username);const p=await db.get('SELECT * FROM isp_service_policies WHERE service_id=$1',[service.id]),before=await counts();assert.equal((await api('work-order-save',body,tech)).data.billing.state,'existing');assert.deepEqual(await db.get('SELECT * FROM isp_service_policies WHERE service_id=$1',[service.id]),p);assert.deepEqual(await counts(),before);
  });
  await t.test('missing sold terms cannot silently post a bill; manual mode remains available',async()=>{
   const {body}=await planned('pppoe',true);const before=await counts();await assert.rejects(api('work-order-save',body,tech),e=>e.status===409&&/saved plan/.test(e.message));assert.deepEqual(await counts(),before);
   await api('billing-automation',{enabled:false,expected_revision:1});assert.equal((await api('work-order-save',body,tech)).data.billing.state,'manual');assert.deepEqual(await counts(),before);await api('billing-automation',{enabled:true,expected_revision:2});assert.deepEqual(await counts(),before,'Enabling must not back-bill earlier completed jobs');
  });
  await t.test('edge controllers cannot configure, reveal credentials or trigger central invoice writes',async()=>{
   await db.query('UPDATE isp_gateway_connection SET active=$1 WHERE id=1',[JSON.stringify({mode:'edge',enabled:false})]);const before=await counts();await assert.rejects(api('billing-automation',{enabled:false,expected_revision:3}),e=>e.status===409);await assert.rejects(api('billing-access',{service_id:randomUUID()}),e=>e.status===409);assert.deepEqual(await counts(),before);
  });
 }finally{await db.query('DROP SCHEMA IF EXISTS "'+db.schema+'" CASCADE');await db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
