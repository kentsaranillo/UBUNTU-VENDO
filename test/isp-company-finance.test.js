'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID,randomBytes}=require('node:crypto');
const company=require('../tools/isp-company-finance'),core=require('../tools/isp-erp-core');
const owner={id:1,username:'owner',role:'owner'},admin={id:2,username:'admin',role:'admin'};
test('company report filters and signed account aggregation are strict and bounded',()=>{
 const id=randomUUID();assert.deepEqual(company.options(new URLSearchParams({branches:id})).branches,[id]);
 for(const query of [{branches:id+','+id},{branches:''},{branches:'bad'},{report:'delete'},{offset:'1e2'},{limit:'101'},{from:'2026-02-29'}])assert.throws(()=>company.options(new URLSearchParams(query)));
 const groups=[{account:'bank',name:'Bank',kind:'asset',closing:300,period_debit:300,period_credit:0},{account:'equity_opening',name:'Equity',kind:'equity',closing:-100,period_debit:0,period_credit:100},{account:'service_revenue',name:'Revenue',kind:'revenue',closing:-250,period_debit:0,period_credit:250},{account:'operating_expense',name:'Expense',kind:'expense',closing:50,period_debit:50,period_credit:0}];
 const balance=company.format(groups,'balance_sheet');assert.equal(balance.totals.balanced,true);assert.equal(balance.totals.assets_centavos,300);assert.equal(balance.totals.equity_centavos,300);assert.equal(balance.totals.net_income_centavos,200);
 assert.equal(company.format(groups,'trial_balance').totals.balanced,true);assert.throws(()=>company.format([{...groups[0],closing:Number.MAX_SAFE_INTEGER+1}],'trial_balance'),e=>e.status===409);
});
test('company report route is owner-only and rejects every write without touching DB',async()=>{
 const ctx={db:new Proxy({},{get(){throw Error('Database must not be accessed');}}),json(){throw Error('Unexpected response');}};
 assert.equal(await company.handle(ctx,{}, {},'GET','other',randomUUID(),owner),false);
 await assert.rejects(company.handle(ctx,{}, {},'POST','company-finance',randomUUID(),owner),e=>e.status===405);
 for(const role of ['admin','technician','cashier','viewer'])await assert.rejects(company.handle(ctx,{}, {},'GET','company-finance',randomUUID(),{role}),e=>e.status===403);
});
test('native company consolidation reuses posted sources once, is branch-filtered and read-only',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='company_finance_'+randomBytes(5).toString('hex');
 const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase(),platform=require('../tools/isp-platform'),finance=require('../tools/isp-erp-finance'),day=core.today();let main,other;
 const params=(report='trial_balance',extra={})=>new URLSearchParams({report,from:day,to:day,...extra});
 try{
  await db.initialize();await db.query("CREATE TABLE settings(key text PRIMARY KEY,value text);CREATE TABLE admin_users(id bigint PRIMARY KEY,username text,role text,enabled int DEFAULT 1);INSERT INTO admin_users VALUES(1,'owner','owner',1),(2,'admin','admin',1)");await platform.initialize(db);await core.initialize(db);await finance.initialize(db);
  main=(await db.get("SELECT id FROM isp_branches WHERE code='MAIN'")).id;other=randomUUID();await db.query("INSERT INTO isp_branches(id,name,code) VALUES($1,'Branch two','TWO')",[other]);
  const post=(branch,amount)=>core.post(db,branch,{source_type:'manual',source_id:randomUUID(),reference:'OPEN-'+randomUUID(),description:'Consolidation fixture',date:day,actor:'owner',lines:[{account:'bank',debit_centavos:amount},{account:'equity_opening',credit_centavos:amount}]});
  await Promise.all([post(main,10000),post(other,30000)]);
  const customer=randomUUID();await db.query("INSERT INTO isp_customers(id,branch_id,name) VALUES($1,$2,'Company fixture')",[customer,main]);
  const invoice=await platform.invoice(db,main,{customer_id:customer,reference:'CO-INV-1',description:'Internet fixture',amount_centavos:10000,due_date:day},'owner');await platform.payment(db,main,{invoice_id:invoice.id,reference:'CO-PAY-1',method:'bank',amount_centavos:10000},'owner');
  await t.test('company totals reconcile to existing branch adapters; filters never silently fall back',async()=>{
   const result=await company.report(db,main,owner,params());assert.equal(result.branches.length,2);assert.equal(result.totals.balanced,true);assert.equal(result.source,'isp_erp_ledger');assert.equal(result.rows.find(r=>r.account==='bank').balance_centavos,40000);
   const a=await finance.finance(db,main,owner,params()),b=await finance.finance(db,other,owner,params());for(const r of result.rows)assert.equal(r.balance_centavos,a.rows.find(v=>v.account===r.account).balance_centavos+b.rows.find(v=>v.account===r.account).balance_centavos);
   const selected=await company.report(db,main,owner,params('balance_sheet',{branches:other}));assert.equal(selected.scope,'selected_branches');assert.equal(selected.branches.length,1);assert.equal(selected.totals.assets_centavos,30000);assert.equal(selected.totals.balanced,true);
   await assert.rejects(company.report(db,main,owner,params('ledger',{branches:randomUUID()})),e=>e.status===403);await assert.rejects(company.report(db,main,admin,params()),e=>e.status===403);
  });
  await t.test('taxed invoices appear once with their existing tax journal, never a second legacy sale',async()=>{
   const tax=require('../tools/isp-sales-tax'),cfg=await tax.settings(db,main,owner);await tax.save(db,main,{request_id:randomUUID(),expected_revision:cfg.revision,enabled:true,mode:'exclusive',rate_basis_points:1200,effective_from:day,registered_name:'Isolated test company',tin:'TEST-ONLY',registered_address:'Isolated test address',review_note:'Isolated accounting fixture',reviewed:true},owner);
   const quote=await tax.prepare(db,10000),taxed=await platform.invoice(db,other,{customer_id:(await db.get("INSERT INTO isp_customers(id,branch_id,name) VALUES($1,$2,'Tax fixture') RETURNING id",[randomUUID(),other])).id,reference:'CO-TAX-1',description:'Taxed internet fixture',amount_centavos:10000,due_date:day,expected_tax_revision:quote.snapshot.revision,expected_gross_centavos:quote.gross_centavos},'owner');
   assert.equal((await db.get('SELECT count(*) n FROM isp_journal WHERE source_id=$1',[taxed.id])).n,0);assert.equal((await db.get("SELECT count(*) n FROM isp_erp_entries WHERE source_type='customer_invoice' AND source_id=$1",[taxed.id])).n,1);
   const result=await company.report(db,main,owner,params('profit_loss'));assert.equal(result.rows.find(r=>r.account==='service_revenue').balance_centavos,20000);
   const trial=await company.report(db,main,owner,params());assert.equal(trial.rows.find(r=>r.account==='output_tax_payable').balance_centavos,-1200);assert.equal(trial.totals.balanced,true);
  });
  await t.test('global ledger paging is stable, labelled and totals cover the complete selection',async()=>{
   const first=await company.report(db,main,owner,params('ledger',{limit:'2'})),second=await company.report(db,main,owner,params('ledger',{limit:'2',offset:'2'}));assert.equal(first.rows.length,2);assert.equal(first.page.has_next,true);assert.ok(first.rows.every(r=>r.branch_id&&r.branch_name&&r.branch_code));assert.notEqual(first.rows.map(r=>r.entry_key+':'+r.ordinal).join(),second.rows.map(r=>r.entry_key+':'+r.ordinal).join());assert.deepEqual(first.totals,second.totals);
   const bank=await company.report(db,main,owner,params('ledger',{account:'bank'}));assert.equal(bank.totals.debit_centavos,40000);assert.equal(bank.totals.credit_centavos,0);assert.ok(bank.rows.every(r=>r.account==='bank'));
  });
  await t.test('report does not mutate journals, receipts, requests or close periods; edge cannot claim full company books',async()=>{
   const counts=()=>db.get('SELECT (SELECT count(*) FROM isp_erp_entries) entries,(SELECT count(*) FROM isp_journal) journals,(SELECT count(*) FROM isp_erp_requests) requests,(SELECT count(*) FROM isp_erp_periods) periods,(SELECT count(*) FROM isp_payments) payments');const before=await counts();await company.report(db,main,owner,params('balance_sheet'));assert.deepEqual(await counts(),before);
   await require('../tools/isp-connection').initialize(db);await db.query('UPDATE isp_gateway_connection SET active=$1 WHERE id=1',[JSON.stringify({mode:'edge',enabled:false})]);await assert.rejects(company.report(db,main,owner,params()),e=>e.status===403);
  });
 }finally{await db.query('DROP SCHEMA IF EXISTS "'+db.schema+'" CASCADE');await db.close();}
});
