'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID,randomBytes}=require('node:crypto');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const billing=require('../tools/isp-billing');

test('monthly billing dates preserve the original day through short and leap months',()=>{
 assert.equal(billing.nextMonth('2028-01-31',31),'2028-02-29');
 assert.equal(billing.nextMonth('2028-02-29',31),'2028-03-31');
 assert.equal(billing.nextMonth('2027-01-31',31),'2027-02-28');
 assert.equal(billing.nextMonth('2027-12-31',31),'2028-01-31');
 assert.equal(billing.localDate('2028-01-30T16:00:00Z'),'2028-01-31');
 assert.equal(billing.boundary('2028-02-29').toISOString(),'2028-02-28T16:00:00.000Z');
 assert.throws(()=>billing.nextMonth('2027-02-30',31),/valid/);
});
test('grace requires a previously paid term, respects manual suspension and remains finite',()=>{
 const now='2028-02-29T10:00:00Z',p={enabled:true,paid_until:'2028-02-28T16:00:00Z',grace_days:2,billing_start:'2028-01-31'};
 assert.equal(billing.entitlementUntil(p,now),'2028-03-01T16:00:00.000Z');
 for(const change of [{paid_until:null},{enabled:false},{suspended:true},{service_state:'closed'},{grace_days:0},{billing_start:'2028-03-31'}])assert.equal(billing.entitlementUntil({...p,...change},now),null);
 assert.equal(billing.entitlementUntil(p,'2028-03-01T16:00:00Z'),null);
});
test('policy validation preserves credential privacy and rejects invalid access settings',()=>{
 const s={kind:'ftth',monthly_centavos:10000,gateway_id:randomUUID()},p={enabled:true,username:'customer-1',password:'valid-password',download_kbps:10000,upload_kbps:2000,billing_start:'2028-01-31',billing_day:31};
 assert.equal(billing.validatePolicy(p,null,s).access_kind,'pppoe');
 for(const changed of [{password:'bad'},{download_kbps:0},{offline_seconds:86401},{billing_day:0},{grace_days:32},{enabled:'yes'},{username:'user\npassword'}])assert.throws(()=>billing.validatePolicy({...p,...changed},null,s));
 assert.throws(()=>billing.validatePolicy({...p,access_kind:'ipoe',mac:'02:11:22:33:44:55',roaming:true},null,s),/gateway-bound/);
 assert.throws(()=>billing.validatePolicy(p,null,{...s,monthly_centavos:0}),/positive/);
 const publicRow=billing.publicPolicy({service_id:'x',config_revision:3,password_cipher:'secret',desired_fingerprint:'secret2',enabled:true});
 assert.equal(publicRow.config_revision,3);assert.equal(publicRow.password_set,true);assert.equal(Object.hasOwn(publicRow,'password_cipher'),false);assert.equal(Object.hasOwn(publicRow,'desired_fingerprint'),false);
});
test('PostgreSQL monthly invoices, partial receipts and activation revisions are retry safe',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 const {PostgresDatabase}=require('../postgres-db');process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='isp_bill_'+randomBytes(5).toString('hex');
 const db=new PostgresDatabase(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'isp-billing-key-')),store=require('../tools/subscribers').secretStore(dir),isp=require('../tools/isp-platform');
 try{
  await db.initialize();await require('./fixtures/isp-test-identity.cjs').initialize(db);await isp.initialize(db);await billing.initialize(db);await billing.initialize(db);
  const branch=(await db.get('SELECT id FROM isp_branches')).id,gateway=(await db.get('SELECT id FROM isp_gateways')).id,customer=randomUUID(),service=randomUUID(),other=randomUUID();
  await db.query('INSERT INTO isp_branches(id,name,code) VALUES($1,$2,$3)',[other,'Other','OTHER']);
  await db.query('INSERT INTO isp_customers(id,branch_id,name) VALUES($1,$2,$3)',[customer,branch,'Monthly subscriber']);
  await db.query('INSERT INTO isp_services(id,branch_id,customer_id,name,gateway_id,kind,monthly_centavos) VALUES($1,$2,$3,$4,$5,$6,$7)',[service,branch,customer,'FTTH 100 Mbps',gateway,'ftth',150000]);
  const policy={service_id:service,enabled:true,username:'test-fiber-1',password:'not-public-password',download_kbps:100000,upload_kbps:20000,billing_start:'2028-01-31',billing_day:31,grace_days:2,roaming:true,offline_seconds:1800};
  await t.test('explicit policy enrollment encrypts secrets, freezes anchor and obeys branch ownership',async()=>{
   await assert.rejects(billing.savePolicy(db,store,branch,{...policy,expected_config_revision:1},'owner'),e=>e.status===409);
   const p=await billing.savePolicy(db,store,branch,{...policy,expected_config_revision:0},'owner');assert.equal(p.config_revision,1);assert.equal(p.password_set,true);assert.equal(Object.hasOwn(p,'password_cipher'),false);
   const saved=await db.get('SELECT * FROM isp_service_policies WHERE service_id=$1',[service]);assert.notEqual(saved.password_cipher,policy.password);assert.equal(store.decrypt(saved.password_cipher),policy.password);
   await assert.rejects(billing.savePolicy(db,store,other,policy,'owner'),e=>e.status===404);
   await assert.rejects(billing.savePolicy(db,store,branch,{...policy,billing_day:15,expected_config_revision:1},'owner'),/cannot change/);
  });
  const jan='2028-01-31T04:00:00Z';
  await t.test('concurrent worker runs generate one invoice and one disabled command for the unpaid first term',async()=>{
   await Promise.all([billing.run(db,store,{now:jan}),billing.run(db,store,{now:jan})]);
   assert.equal((await db.get('SELECT count(*) n FROM isp_invoices')).n,1);assert.equal((await db.get('SELECT count(*) n FROM isp_journal')).n,1);assert.equal((await db.get('SELECT count(*) n FROM isp_activation_commands')).n,1);
   const c=await db.get('SELECT * FROM isp_activation_commands');assert.equal(c.desired.enabled,false);assert.equal(c.desired.expires_at,null);assert.equal(Object.hasOwn(c.desired,'password'),false);assert.equal(Object.hasOwn(c.desired,'password_cipher'),false);
   assert.equal((await db.get('SELECT state FROM isp_services')).state,'planned');
  });
  const invoice=(await db.get('SELECT id FROM isp_invoices')).id;
  await t.test('a partial payment cannot activate and a fully paid term queues activation without claiming it applied',async()=>{
   const payment={invoice_id:invoice,reference:'RECEIPT-A',amount_centavos:75000,method:'cash'};
   await isp.payment(db,branch,payment,'owner');await billing.reconcilePayment(db,store,invoice,{now:jan});assert.equal((await db.get('SELECT paid_until FROM isp_service_policies')).paid_until,null);assert.equal((await db.get('SELECT count(*) n FROM isp_activation_commands')).n,1);
   await Promise.all([isp.payment(db,branch,{...payment,reference:'RECEIPT-B'},'owner'),isp.payment(db,branch,{...payment,reference:'RECEIPT-B'},'owner')]);
   const r=await billing.reconcilePayment(db,store,invoice,{now:jan});assert.equal(r.paid_until,'2028-02-28T16:00:00.000Z');assert.equal(r.desired.enabled,true);assert.equal(r.desired.expires_at,'2028-03-01T16:00:00.000Z');
   await billing.reconcilePayment(db,store,invoice,{now:jan});assert.equal((await db.get('SELECT count(*) n FROM isp_activation_commands')).n,2);assert.equal((await db.get('SELECT state FROM isp_services')).state,'planned');
   const commands=await db.all('SELECT * FROM isp_activation_commands ORDER BY revision');assert.equal(commands[0].state,'superseded');assert.equal(commands[1].state,'pending');
  });
  await t.test('future fee edits do not change posted invoices; grace expiration queues suspension',async()=>{
   await db.query('UPDATE isp_services SET monthly_centavos=160000 WHERE id=$1',[service]);
   const r=await billing.reconcileService(db,store,service,{now:'2028-03-02T00:00:00Z'});assert.equal(r.desired.enabled,false);
   const rows=await db.all('SELECT b.period_start::text,b.period_end::text,i.amount_centavos FROM isp_billing_periods b JOIN isp_invoices i ON i.id=b.invoice_id ORDER BY b.period_start');assert.equal(rows.length,2);assert.equal(rows[0].amount_centavos,150000);assert.equal(rows[1].amount_centavos,160000);assert.equal(rows[1].period_start,'2028-02-29');assert.equal(rows[1].period_end,'2028-03-31');
  });
  await t.test('configuration revisions reject lost updates while worker revisions remain independent',async()=>{
   const before=await db.get('SELECT * FROM isp_service_policies WHERE service_id=$1',[service]),auditBefore=(await db.get("SELECT count(*) n FROM isp_audit WHERE action='billing.policy_saved'")).n;
   for(const expected of [undefined,0,before.config_revision-1,before.config_revision+1,'1',null]){
    const input={...policy,password:'',download_kbps:123456,...(expected===undefined?{}:{expected_config_revision:expected})};
    await assert.rejects(billing.savePolicy(db,store,branch,input,'stale-editor'),e=>e.status===409&&/Reload/.test(e.message));
   }
   assert.deepEqual(await db.get('SELECT * FROM isp_service_policies WHERE service_id=$1',[service]),before);assert.equal((await db.get("SELECT count(*) n FROM isp_audit WHERE action='billing.policy_saved'")).n,auditBefore);
   const results=await Promise.allSettled([111000,112000].map(download_kbps=>billing.savePolicy(db,store,branch,{...policy,password:'',download_kbps,expected_config_revision:before.config_revision},'owner')));
   assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.status,409);
   const winner=results.find(r=>r.status==='fulfilled').value,saved=await db.get('SELECT * FROM isp_service_policies WHERE service_id=$1',[service]);assert.equal(saved.download_kbps,winner.download_kbps);assert.equal(saved.config_revision,before.config_revision+1);assert.equal(saved.revision,before.revision);assert.equal(saved.last_reconciled_at,null);assert.equal((await db.get("SELECT count(*) n FROM isp_audit WHERE action='billing.policy_saved'")).n,auditBefore+1);
   const editorRevision=saved.config_revision;await billing.reconcileService(db,store,service,{now:jan});const worked=await db.get('SELECT * FROM isp_service_policies WHERE service_id=$1',[service]);assert.equal(worked.config_revision,editorRevision);assert.ok(worked.revision>saved.revision);
   const edited=await billing.savePolicy(db,store,branch,{...policy,password:'',download_kbps:113000,expected_config_revision:editorRevision},'owner');assert.equal(edited.config_revision,editorRevision+1);assert.equal(edited.revision,worked.revision);assert.equal(edited.download_kbps,113000);
  });
  await t.test('disabling and manual suspension are explicit; branch status never includes another branch',async()=>{
   await billing.savePolicy(db,store,branch,{...policy,password:'',suspended:true,expected_config_revision:(await db.get('SELECT config_revision FROM isp_service_policies WHERE service_id=$1',[service])).config_revision},'owner');const r=await billing.reconcileService(db,store,service,{now:jan});assert.equal(r.desired.enabled,false);
   await billing.savePolicy(db,store,branch,{...policy,password:'',enabled:false,expected_config_revision:(await db.get('SELECT config_revision FROM isp_service_policies WHERE service_id=$1',[service])).config_revision},'owner');const before=(await db.get('SELECT count(*) n FROM isp_invoices')).n;await billing.reconcileService(db,store,service,{now:'2028-12-31T00:00:00Z'});assert.equal((await db.get('SELECT count(*) n FROM isp_invoices')).n,before);
   assert.equal((await billing.status(db,other)).policies.length,0);const status=await billing.status(db,branch);assert.equal(status.policies.length,1);assert.equal(Object.hasOwn(status.policies[0],'password_cipher'),false);
  });
  await t.test('catchup batches are bounded and clocks do not move invoice anchors',async()=>{
   await billing.savePolicy(db,store,branch,{...policy,password:'',enabled:true,suspended:false,expected_config_revision:(await db.get('SELECT config_revision FROM isp_service_policies WHERE service_id=$1',[service])).config_revision},'owner');const r=await billing.reconcileService(db,store,service,{now:'2035-12-31T00:00:00Z',maxPeriods:3});assert.equal(r.created_invoices,3);assert.equal((await db.get('SELECT billing_day FROM isp_service_policies')).billing_day,31);
  });
 }finally{await db.query('DROP SCHEMA "'+db.schema+'" CASCADE');await db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
