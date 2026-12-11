'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID,randomBytes}=require('node:crypto'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),choice=require('../tools/isp-client-billing'),actions=require('../tools/isp-customer-actions');
test('client billing choice preserves price and selects monthly terms without changing the catalog',()=>{
 const plan={billing_mode:'prepaid',payment_terms_days:0,grace_days:2,monthly_centavos:85000};assert.deepEqual(choice.resolve(plan),{billing_mode:'prepaid',payment_terms_days:0,grace_days:2});
 assert.equal(choice.resolve(plan,{billing_mode:'postpaid',policy:'plan',cadence:'monthly'}).payment_terms_days,7);assert.equal(plan.billing_mode,'prepaid');assert.equal(choice.resolve(plan,{billing_mode:'postpaid',policy:'custom',cadence:'monthly',payment_terms_days:10,grace_days:3}).billing_automation,true);
 for(const value of [{billing_mode:'postpaid',policy:'plan',cadence:'daily'},{billing_mode:'prepaid',policy:'custom',cadence:'monthly',payment_terms_days:1,grace_days:0},{billing_mode:'postpaid',policy:'plan',cadence:'monthly',monthly_centavos:1}])assert.throws(()=>choice.normalize(value));
});
test('connection status requires actual fresh evidence and preserves billing holds',()=>{
 const now=Date.now(),p={policy_id:randomUUID(),kind:'pppoe',policy_enabled:true,service_state:'active',username:'fixture',billing_start:'2020-01-01',paid_until:new Date(now+86400000).toISOString(),grace_days:0,local_node:true},r={state:'applied',sampled_at:new Date(now).toISOString(),sessions:[{username:'fixture',state:'active'}]};
 assert.equal(actions.connection(p,r,now).state,'online');assert.equal(actions.connection(p,{...r,sessions:[]},now).state,'offline');assert.equal(actions.connection(p,{...r,sampled_at:new Date(now-21000).toISOString()},now).state,'unknown');assert.equal(actions.connection(p,{...r,sampled_at:new Date(now+6000).toISOString()},now).state,'unknown');assert.equal(actions.connection({...p,suspended:true},r,now).state,'suspending');assert.equal(actions.connection({...p,suspended:true},{...r,sessions:[]},now).state,'suspended');assert.equal(actions.connection({...p,policy_id:null},r,now).state,'offline');
});
test('directory status filters validate values and reject ambiguous parameters',()=>{
 assert.deepEqual(actions.queryOptions(new URLSearchParams('connection=online&billing=non_payment')).connection,'online');
 for(const q of ['connection=bogus','billing=paid','connection=online&connection=offline','billing=due&billing=overdue',"connection=online%27%20OR%201%3D1"])assert.throws(()=>actions.queryOptions(new URLSearchParams(q)),e=>e.status===400);
});
test('PostgreSQL client workflow, complete directory, statement balances and removal safeguards',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='isp_clients_'+randomBytes(6).toString('hex');const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase(),isp=require('../tools/isp-platform'),crm=require('../tools/isp-crm'),ops=require('../tools/isp-operations'),work=require('../tools/isp-work-orders'),bill=require('../tools/isp-billing'),automation=require('../tools/isp-billing-automation'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'isp-client-actions-')),store=require('../tools/subscribers').secretStore(dir),owner={id:1,role:'owner',username:'owner'};let branch,gateway,record,plan;
 const options=q=>actions.queryOptions(new URLSearchParams(q)),getDirectory=q=>actions.directory(db,branch,options(q)),config=async()=>db.get('SELECT *,billing_start::text FROM isp_service_policies WHERE service_id=$1',[record.service.id]);
 try{
 await db.initialize();await db.query("CREATE TABLE admin_users(id bigint PRIMARY KEY,username text,role text,enabled integer DEFAULT 1);INSERT INTO admin_users VALUES(1,'owner','owner',1),(2,'reader','viewer',1)");await isp.initialize(db);branch=(await db.get("SELECT id FROM isp_branches WHERE code='MAIN'")).id;gateway=(await db.get('SELECT id FROM isp_gateways WHERE local_node')).id;
 await t.test('signup selects postpaid on a prepaid plan and starts monthly billing automatically after installation',async()=>{
 plan=await crm.savePlan(db,branch,{code:'CLIENT-850',name:'Client plan',access_kind:'pppoe',monthly_centavos:85000,download_kbps:50000,upload_kbps:50000,expected_revision:0},'owner');const input={request_id:randomUUID(),name:'Directory fixture',address:'Isolated software test',plan_id:plan.id,expected_plan_revision:plan.revision,gateway_id:gateway,assigned_to:'owner',subscriber_account:{mode:'generate'},client_billing:{billing_mode:'postpaid',policy:'custom',cadence:'monthly',payment_terms_days:10,grace_days:3}};
 record=await ops.onboard(db,branch,input,owner,store);assert.equal((await ops.onboard(db,branch,input,owner,store)).customer.id,record.customer.id);await assert.rejects(ops.onboard(db,branch,{...input,client_billing:{...input.client_billing,grace_days:4}},owner,store),e=>e.status===409);assert.equal((await db.get('SELECT billing_mode FROM isp_plans WHERE id=$1',[plan.id])).billing_mode,'prepaid');assert.equal((await db.get('SELECT count(*) n FROM isp_service_policies WHERE service_id=$1',[record.service.id])).n,0);assert.equal((await automation.status(db,branch)).enabled,false);
 let o=(await work.save(db,{branch_id:branch,id:record.order.id,expected_revision:record.order.revision,state:'in_progress'},owner)).order;await work.save(db,{branch_id:branch,id:o.id,expected_revision:o.revision,state:'completed',completion_notes:'Isolated software fixture, not physical evidence',checklist:Object.fromEntries(work.STEPS.map(s=>[s.key,{done:true,note:'Software fixture'}]))},owner,{store});const p=await config();assert.equal(p.billing_mode,'postpaid');assert.equal(p.payment_terms_days,10);assert.equal(p.grace_days,3);assert.equal((await db.get('SELECT count(*) n FROM isp_invoices WHERE customer_id=$1',[record.customer.id])).n,0);
 });
 await t.test('directory separates live connection evidence from due, overdue and non-payment',async()=>{
 const p=await config();await db.query("INSERT INTO subscriber_runtime(id,sampled_at,payload) VALUES(1,now(),$1) ON CONFLICT(id) DO UPDATE SET sampled_at=now(),payload=excluded.payload",[JSON.stringify({state:'applied',sessions:[{username:p.username,state:'active'}]})]);let d=await getDirectory('q=Directory');assert.equal(d.clients[0].connection_status,'online');assert.equal(d.clients[0].billing_status,'current');assert.equal(JSON.stringify(d).includes(p.password_cipher),false);
 await isp.invoice(db,branch,{customer_id:record.customer.id,reference:'MANUAL-OVERDUE',description:'Manual invoice, not subscription entitlement',amount_centavos:100,due_date:'2020-01-01'},'owner');d=await getDirectory('q=Directory');assert.equal(d.clients[0].billing_status,'overdue');assert.equal(d.clients[0].connection_status,'online');assert.equal(d.clients[0].can_pay,true);
 await db.query("UPDATE subscriber_runtime SET sampled_at=now()-interval '30 seconds' WHERE id=1");assert.equal((await getDirectory('q=Directory')).clients[0].connection_status,'unknown');await db.query("UPDATE subscriber_runtime SET sampled_at=now(),payload=$1 WHERE id=1",[JSON.stringify({state:'applied',sessions:[]})]);assert.equal((await getDirectory('q=Directory')).clients[0].connection_status,'offline');
 const q=await actions.payable(db,branch,record.customer.id);assert.equal(q.reference,'MANUAL-OVERDUE');assert.equal(q.customer_name,'Directory fixture');
 const reconnect=await actions.reconnect(db,store,branch,{customer_id:record.customer.id},owner);assert.equal(reconnect.results[0].eligible,true);await db.query('UPDATE isp_service_policies SET suspended=true WHERE service_id=$1',[record.service.id]);await assert.rejects(actions.reconnect(db,store,branch,{customer_id:record.customer.id},owner),e=>e.status===409);await db.query('UPDATE isp_service_policies SET suspended=false WHERE service_id=$1',[record.service.id]);
 });
 await t.test('non-payment requires overdue subscription debt and exhausted access, not an unrelated invoice',async()=>{
 const abort=Error('Rollback status fixture');
 await assert.rejects(db.transaction(async()=>{
 const inv=await isp.invoice(db,branch,{customer_id:record.customer.id,reference:'RECURRING-OVERDUE',description:'Expired subscription fixture',amount_centavos:85000,due_date:'2020-02-01'},'owner');
 await db.query("INSERT INTO isp_billing_periods(service_id,period_start,period_end,invoice_id,amount_centavos) VALUES($1,'2020-01-01','2020-02-01',$2,85000)",[record.service.id,inv.id]);
 await db.query("UPDATE isp_service_policies SET postpaid_until='2020-02-02',grace_days=0 WHERE service_id=$1",[record.service.id]);
 let c=(await getDirectory('q=Directory')).clients[0];assert.equal(c.billing_status,'non_payment');assert.equal(c.connection_status,'suspended');assert.equal(c.can_reconnect,false);
 await isp.payment(db,branch,{invoice_id:inv.id,amount_centavos:85000,reference:'STATUS-PAY',method:'cash'},'owner');
 c=(await getDirectory('q=Directory')).clients[0];assert.equal(c.billing_status,'overdue','Only unrelated manual debt remains overdue; paid subscription is not labelled non-payment');
 throw abort;
 }),e=>e===abort);
 });
 await t.test('branch and role boundaries protect every client action',async()=>{
 const other=randomUUID(),reader={id:2,username:'reader',role:'viewer'};await db.query("INSERT INTO isp_branches(id,code,name) VALUES($1,'OTHER-DIRECTORY','Other branch')",[other]);await db.query('INSERT INTO isp_scopes(user_id,branch_id) VALUES(2,$1)',[branch]);
 const ctx={db,store,json:(_r,status,result)=>{assert.equal(status,200);return result;},readBody:async()=>({customer_id:record.customer.id,expected_revision:1})},res={setHeader(){}},req={url:'http://localhost/api/admin/isp/customer-directory'};
 assert.equal(await actions.handle(ctx,req,res,'GET','customer-directory',branch,reader),true);
 for(const route of ['customer-directory','customer-payable','customer-statement','customer-reconnect','customer-archive','customer-restore'])await assert.rejects(actions.handle(ctx,req,res,route.includes('directory')?'GET':'POST',route,other,reader),e=>e.status===403);
 for(const route of ['customer-reconnect','customer-archive','customer-restore'])await assert.rejects(actions.handle(ctx,req,res,'POST',route,branch,reader),e=>e.status===403);
 await assert.rejects(actions.payable(db,other,record.customer.id),e=>e.status===404);await assert.rejects(actions.statement(db,other,record.customer.id),e=>e.status===404);assert.equal((await actions.directory(db,other,options(''))).total,0);
 });
 await t.test('SOA derives opening and closing balances from full posted transactions',async()=>{
 const c=randomUUID(),a=randomUUID(),b=randomUUID(),pa=randomUUID(),pb=randomUUID();await db.query("INSERT INTO isp_customers(id,branch_id,name) VALUES($1,$2,'Statement fixture')",[c,branch]);await db.query("INSERT INTO isp_invoices(id,branch_id,customer_id,reference,description,amount_centavos,paid_centavos,due_date,created_at) VALUES($1,$2,$3,'SOA-OLD','Opening period',5000,1000,'2026-01-01','2026-01-01T00:00:00Z'),($4,$2,$3,'SOA-NEW','Current period',1500,500,'2026-02-01','2026-02-01T00:00:00Z')",[a,branch,c,b]);await db.query("INSERT INTO isp_payments(id,branch_id,invoice_id,amount_centavos,reference,method,actor,created_at) VALUES($1,$2,$3,1000,'SOA-OLD-PAY','cash','owner','2026-01-02T00:00:00Z'),($4,$2,$5,500,'SOA-NEW-PAY','cash','owner','2026-02-02T00:00:00Z')",[pa,branch,a,pb,b]);const soa=await actions.statement(db,branch,c,'2026-02-01','2026-02-28');assert.equal(soa.opening_centavos,4000);assert.equal(soa.closing_centavos,5000);assert.equal(soa.totals.outstanding_centavos,5000);assert.equal(soa.lines.length,2);assert.equal(soa.lines[1].balance_centavos,5000);await assert.rejects(actions.statement(db,branch,c,'2026-03-01','2026-02-01'),e=>e.status===400);
 });
 await t.test('all clients remain accessible beyond the old 1,000 record limit with scoped pagination',async()=>{
 await db.query("INSERT INTO isp_customers(id,branch_id,name) SELECT gen_random_uuid(),$1,'Paged client '||n FROM generate_series(1,1005) n",[branch]);const end=await getDirectory('q=Paged&page=40');assert.equal(end.total,1005);assert.equal(end.clients.length,5);assert.equal((await getDirectory('q=%25')).total,0);assert.throws(()=>options('page=-1'));assert.throws(()=>options('size=5000'));
 });
 await t.test('status filters match displayed classifications and keep full-directory counts before pagination',async()=>{
 const baseline=await getDirectory('q=Directory');
 for(const connection of ['','online','offline','suspended'])for(const billing of ['','due','overdue','non_payment']){
  const expected=baseline.clients.filter(c=>(!connection||c.connection_status===connection)&&(!billing||c.billing_status===billing));
  const found=await getDirectory('q=Directory&connection='+connection+'&billing='+billing);assert.equal(found.total,expected.length,connection+'/'+billing);assert.deepEqual(found.clients.map(c=>c.id),expected.map(c=>c.id));
 }
 const abort=Error('Rollback filter fixtures');await assert.rejects(db.transaction(async()=>{
 const today=bill.localDate(new Date()),p=await config();
 for(const scenario of [
  {suspended:false,until:new Date(Date.now()+86400000),sessions:[{username:p.username,state:'active'}],stale:false,state:'online'},
  {suspended:false,until:new Date(Date.now()+86400000),sessions:[],stale:false,state:'offline'},
  {suspended:false,until:new Date(Date.now()+86400000),sessions:[],stale:true,state:'unknown'},
  {suspended:true,until:new Date(Date.now()+86400000),sessions:[{username:p.username,state:'active'}],stale:false,state:'suspending'},
  {suspended:true,until:new Date(Date.now()+86400000),sessions:[],stale:false,state:'suspended'}
 ]){
 await db.query("UPDATE isp_services SET state='active' WHERE id=$1",[record.service.id]);await db.query('UPDATE isp_service_policies SET enabled=true,suspended=$1,postpaid_until=$2 WHERE service_id=$3',[scenario.suspended,scenario.until.toISOString(),record.service.id]);
 await db.query("UPDATE subscriber_runtime SET sampled_at=now()-($1::int*interval '1 second'),payload=$2 WHERE id=1",[scenario.stale?30:0,JSON.stringify({state:'applied',sessions:scenario.sessions})]);
 const actual=(await getDirectory('q=Directory')).clients[0];assert.equal(actual.connection_status,scenario.state);
 for(const con of ['online','offline','suspended']){const list=await getDirectory('q=Directory&connection='+con);assert.equal(list.total,con===scenario.state?1:0);if(list.total)assert.equal(list.clients[0].connection_status,actual.connection_status);}
 const overdue=await getDirectory('q=Directory&billing=overdue');assert.equal(overdue.total,1);assert.equal(overdue.clients[0].connection_status,actual.connection_status);
 }
 const inv=await isp.invoice(db,branch,{customer_id:record.customer.id,reference:'FILTER-NONPAY',description:'Filter subscription fixture',amount_centavos:85000,due_date:'2020-02-01'},'owner');
 await db.query("INSERT INTO isp_billing_periods(service_id,period_start,period_end,invoice_id,amount_centavos) VALUES($1,'2020-01-01','2020-02-01',$2,85000)",[record.service.id,inv.id]);await db.query("UPDATE isp_service_policies SET suspended=false,postpaid_until='2020-02-02',grace_days=0 WHERE service_id=$1",[record.service.id]);
 assert.equal((await getDirectory('q=Directory&billing=non_payment&connection=suspended')).total,1);assert.equal((await getDirectory('q=Directory&billing=overdue')).total,0);
 await db.query("INSERT INTO isp_invoices(id,branch_id,customer_id,reference,description,amount_centavos,due_date) SELECT gen_random_uuid(),branch_id,id,'FILTER-'||id::text,'Due filter fixture',1000,$2 FROM isp_customers WHERE branch_id=$1 AND name LIKE 'Paged client %' AND substring(name from '([0-9]+)$')::int>945",[branch,today]);
 const due=await getDirectory('q=Paged&billing=due&connection=offline&page=2');assert.equal(due.total,60);assert.equal(due.clients.length,10);assert.ok(due.clients.every(c=>c.billing_status==='due'&&c.connection_status==='offline'));assert.equal((await getDirectory('q=Paged%20client%201004&billing=due')).total,1);assert.equal((await getDirectory('q=%25&billing=due')).total,0);assert.equal((await getDirectory('q=Paged&billing=due&page=40')).total,60);
 throw abort;
 }),e=>e===abort);
 });
 await t.test('removal stops billing and access while keeping money records; restoration does not bypass service review',async()=>{
 const original=await db.get('SELECT count(*) n,sum(amount_centavos) amount FROM isp_invoices WHERE customer_id=$1',[record.customer.id]),c=await actions.archive(db,store,branch,{customer_id:record.customer.id,expected_revision:1},owner);assert.ok(c.customer.archived_at);assert.equal((await config()).enabled,false);assert.equal((await getDirectory('q=Directory')).total,0);assert.equal((await getDirectory('q=Directory&archived=1')).total,1);assert.deepEqual(await db.get('SELECT count(*) n,sum(amount_centavos) amount FROM isp_invoices WHERE customer_id=$1',[record.customer.id]),original);assert.equal((await db.get('SELECT desired FROM isp_activation_commands WHERE service_id=$1 ORDER BY revision DESC LIMIT 1',[record.service.id])).desired.enabled,false);await assert.rejects(actions.reconnect(db,store,branch,{customer_id:record.customer.id},owner),e=>e.status===409);await assert.rejects(crm.createService(db,branch,{request_id:randomUUID(),customer_id:record.customer.id,plan_id:plan.id,expected_plan_revision:plan.revision,gateway_id:gateway},'owner'),e=>e.status===404);const restored=await actions.archive(db,store,branch,{customer_id:record.customer.id,expected_revision:c.customer.revision},owner,true);assert.equal(restored.customer.archived_at,null);assert.equal((await config()).enabled,false);assert.equal((await getDirectory('q=Directory')).total,1);
 });
 }finally{await db.query('DROP SCHEMA IF EXISTS "'+db.schema+'" CASCADE');await db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
