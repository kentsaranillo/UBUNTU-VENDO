'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),{AsyncLocalStorage}=require('node:async_hooks');
const {PGlite}=require('@electric-sql/pglite');
const {createCreditRecoveries}=require('../tools/credit-recoveries'),{createReceipts}=require('../tools/credit-reconciliation'),{createPostgresFinance}=require('../postgres-finance');
const MAC='02:11:22:33:44:55',AT='2026-12-30T01:30:00Z';
const POLICY={session_id:77,machine_id:1,zone_id:5,client_mac:MAC,client_ip:'10.20.0.21',created_at:'2001-01-02 08:00:00',legacy_before:'2001-01-03T00:00:00Z',amount_centavos:100,pulse_count:1,pulse_value_centavos:100};
const QUOTE={amount_centavos:100,seconds:600,rate_limit:'5M/5M',points:0,effective_at:'2001-01-01T00:00:00Z'};
const REFERENCES={finding:'Private fixture: payment not credited; historical tariff verified.',sources:[{name:'private-fixture.db',sha256:'a'.repeat(64)}]};
const SCHEMA=[
 'CREATE TABLE machines(id BIGINT PRIMARY KEY,cash_on_hand_centavos BIGINT,lifetime_coin_centavos BIGINT);',
 'CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);',
 'CREATE TABLE coin_sessions(id BIGINT PRIMARY KEY,machine_id BIGINT,zone_id BIGINT,client_mac TEXT,client_ip TEXT,status TEXT,amount_centavos BIGINT,credited_seconds BIGINT,created_at TEXT,completed_at TEXT,lease_expires_at TEXT,recovery_pending INTEGER,public_token_hash TEXT);',
 'CREATE TABLE coin_pulses(id BIGSERIAL PRIMARY KEY,machine_id BIGINT,session_id BIGINT,pulse_id TEXT,value_centavos BIGINT,received_at TEXT);',
 'CREATE TABLE sales(id BIGSERIAL PRIMARY KEY,machine_id BIGINT,zone_id BIGINT,client_mac TEXT,method TEXT,amount_centavos BIGINT,credited_seconds BIGINT,session_id BIGINT,reference TEXT,created_at TEXT);',
 'CREATE TABLE access_entitlements(id BIGSERIAL PRIMARY KEY,zone_id BIGINT,client_mac TEXT,status TEXT,remaining_seconds BIGINT DEFAULT 0,expires_at TEXT,rate_limit TEXT,ip_address TEXT,last_machine_id BIGINT,first_seen_at TEXT,last_seen_at TEXT,updated_at TEXT,auto_reconnect INTEGER,UNIQUE(zone_id,client_mac));',
 'CREATE TABLE device_identities(id BIGSERIAL PRIMARY KEY,zone_id BIGINT,last_mac TEXT);',
 'CREATE TABLE device_mac_history(id BIGSERIAL PRIMARY KEY,identity_id BIGINT,zone_id BIGINT,mac TEXT);',
 'CREATE TABLE loyalty_ledger(identity_id BIGINT,points BIGINT,reason TEXT,reference TEXT UNIQUE);',
 'CREATE TABLE vouchers(id BIGSERIAL PRIMARY KEY,code_hash TEXT,status TEXT,duration_seconds BIGINT,rate_limit TEXT,batch_code TEXT,price_centavos BIGINT,expires_at TEXT,used_by_mac TEXT,used_at TEXT);',
 'CREATE TABLE events(id BIGSERIAL PRIMARY KEY,level TEXT,type TEXT,message TEXT,details_json TEXT);'
].join('\n');
async function seed(db){
 await db.query('TRUNCATE coin_credit_recoveries,coin_credit_reviews,coin_credit_receipts,coin_pulses,sales,access_entitlements,device_identities,device_mac_history,loyalty_ledger,coin_sessions,machines,events,vouchers RESTART IDENTITY');
 await db.exec("INSERT INTO machines VALUES(1,100,99900),(2,1200,299900);INSERT INTO coin_sessions VALUES(77,1,5,'"+MAC+"','10.20.0.21','cancelled',100,0,'2001-01-02 08:00:00',NULL,'2001-01-02T08:00:20Z',0,'opaque-hash');INSERT INTO coin_pulses(machine_id,session_id,pulse_id,value_centavos,received_at) VALUES(1,77,'fixture-pulse',100,'2001-01-02 08:00:02');INSERT INTO access_entitlements(zone_id,client_mac,status,remaining_seconds,expires_at) VALUES(6,'aa:bb:cc:dd:ee:ff','active',0,'2099-01-01T00:00:00Z');INSERT INTO device_identities(zone_id,last_mac) VALUES(5,'"+MAC+"');");
}
async function originals(db){const result={};for(const name of ['machines','coin_sessions','coin_pulses','sales','access_entitlements','device_identities','device_mac_history','loyalty_ledger','vouchers','coin_credit_receipts'])result[name]=await db.all('SELECT * FROM '+name+' ORDER BY 1');return result;}
async function fixture(native){
 if(native){
  const url=new URL(process.env.TEST_DATABASE_URL);assert.match(decodeURIComponent(url.pathname),/^\/(?:vendo_erp_ci|(?:kingsos|vendoos|vendo)_(?:test|tests|ci))$/);
  const schema='credit_recovery_test_'+crypto.randomBytes(8).toString('hex'),{createPostgresStore}=require('../postgres-store'),admin=createPostgresStore({connectionString:process.env.TEST_DATABASE_URL});await admin.query('CREATE SCHEMA '+schema);
  const db=createPostgresStore({connectionString:process.env.TEST_DATABASE_URL,options:'-c search_path='+schema+',pg_catalog'});db.exec=s=>db.query(s);return {db,close:async()=>{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.close();}};
 }
 const pg=new PGlite(),scope=new AsyncLocalStorage(),db={exec:s=>pg.exec(s),query:(s,p)=>(scope.getStore()||pg).query(s,p),all:async(s,p)=>(await db.query(s,p)).rows,get:async(s,p)=>(await db.query(s,p)).rows[0],transaction:fn=>pg.transaction(tx=>scope.run(tx,fn))};return {db,close:()=>pg.close()};
}
async function exercise(t,native){
 const {db,close}=await fixture(native),descriptor=Object.getOwnPropertyDescriptor(process,'getuid');Object.defineProperty(process,'getuid',{value:()=>0,writable:true,configurable:true});
 try{
  await db.exec(SCHEMA);const receipts=createReceipts(db,{now:()=>AT}),recovery=receipts.recoveries,finance=createPostgresFinance(db,{clock:()=>Date.parse(AT),receipts});await receipts.initialize();
  const request=async(patch={})=>({sessionId:77,expectedFingerprint:(await recovery.inspect(77)).evidence_sha256,actor:'owner:test',approvedCase:POLICY,quote:QUOTE,references:REFERENCES,attestation:'not_refunded_or_credited',...patch});
  const redeem=code=>finance.redeemVoucher({code,zoneId:5,mac:MAC});
  await t.test('issuance preserves all original records; repeat returns same secret; health/events reveal no code',async()=>{
   await seed(db);assert.equal((await receipts.scan()).issues.length,1);const before=await originals(db),req=await request(),first=await recovery.issue(req),retry=await recovery.issue(req);
   assert.equal(first.state,'issued');assert.equal(first.seconds,600);assert.equal(retry.code,first.code);assert(retry.duplicate);assert.deepEqual(await originals(db),before);
   const health=await receipts.scan();assert.equal(health.issues.length,0);assert.deepEqual(health.recoveries,[{session_id:77,state:'issued',seconds:600}]);assert(!JSON.stringify(health).includes(first.code));assert(!JSON.stringify(await db.all('SELECT * FROM events')).includes(first.code));
   assert.equal(Number((await db.get('SELECT count(*) n FROM coin_credit_recoveries')).n),1);assert.equal(Number((await db.get('SELECT count(*) n FROM events')).n),1);
  });
  await t.test('authorization is root-only, exact-case, attested and historical',async()=>{
   await seed(db);const req=await request();process.getuid=()=>1000;try{await assert.rejects(recovery.issue(req),e=>e.status===403);}finally{process.getuid=()=>0;}
   for(const patch of [{attestation:''},{approvedCase:{...POLICY,session_id:78}},{approvedCase:{...POLICY,pulse_count:2}},{quote:{...QUOTE,effective_at:'2099-01-01T00:00:00Z'}},{quote:{...QUOTE,points:1}},{quote:{...QUOTE,amount_centavos:200}},{references:{finding:'no hashes',sources:[]}}])await assert.rejects(recovery.issue({...req,...patch}));
   assert.equal(Number((await db.get('SELECT count(*) n FROM coin_credit_recoveries')).n),0);
  });
  await t.test('stale inspection and prior settlement are refused; no compensating original writes',async()=>{
   for(const sql of ["UPDATE coin_sessions SET public_token_hash='new'","UPDATE coin_sessions SET credited_seconds=600","UPDATE coin_sessions SET status='completed',completed_at='2001-01-02T08:01:00Z'","UPDATE coin_pulses SET value_centavos=200","INSERT INTO sales(session_id,reference,method,amount_centavos,credited_seconds) VALUES(77,'COIN-77','coin',100,600)","INSERT INTO coin_credit_receipts(session_id,amount_centavos,seconds,rate_limit,state,quoted_at) VALUES(77,100,600,'5M/5M','applied','2001-01-02')"]){
    await seed(db);const req=await request();await db.query(sql);const before=await originals(db);await assert.rejects(recovery.issue(req));assert.deepEqual(await originals(db),before);
   }
  });
  await t.test('wrong MAC and zone cannot consume; original device receives exactly historical time, no cash/points',async()=>{
   await seed(db);const before=await originals(db),issued=await recovery.issue(await request());
   for(const target of [{zoneId:6,mac:MAC},{zoneId:5,mac:'02:11:22:33:44:56'}])await assert.rejects(finance.redeemVoucher({...target,code:issued.code}),e=>e.status===403);
   assert.deepEqual(await originals(db),before);await redeem(issued.code.toLowerCase());assert.equal((await finance.state(5,MAC)).remaining_seconds,600);await assert.rejects(redeem(issued.code),/already used/);
   const after=await originals(db);for(const name of Object.keys(before).filter(n=>!['sales','access_entitlements'].includes(n)))assert.deepEqual(after[name],before[name],name);
   assert.deepEqual(after.access_entitlements.filter(r=>r.client_mac!==MAC),before.access_entitlements);assert.equal(after.sales.length,1);assert.equal(Number(after.sales[0].amount_centavos),0);assert.equal(after.sales[0].method,'manual');assert.equal(after.sales[0].session_id,null);
   assert.equal((await receipts.scan()).recoveries[0].state,'redeemed');assert((await recovery.issue(await request())).duplicate);
   await db.query('DELETE FROM sales');await assert.rejects(redeem(issued.code),/already used/);assert.equal((await recovery.matching([77])).size,1);
  });
  await t.test('sales reset plus tampered lifecycle cannot replay a redeemed claim',async()=>{
   await seed(db);const issued=await recovery.issue(await request());await redeem(issued.code);await db.query('DELETE FROM sales');
   assert.equal((await recovery.matching([77])).size,1);
   await db.query("UPDATE coin_credit_recoveries SET state='issued',redeemed_at=NULL");
   await assert.rejects(redeem(issued.code),/evidence changed/);assert.equal((await finance.state(5,MAC)).remaining_seconds,600);assert.equal((await recovery.matching([77])).size,0);assert.equal((await receipts.scan()).issues.length,1);
  });
  await t.test('paused time stays paused and blocked device keeps unused claim',async()=>{
   for(const status of ['paused','blocked']){await seed(db);await db.query('INSERT INTO access_entitlements(zone_id,client_mac,status,remaining_seconds) VALUES(5,$1,$2,120)',[MAC,status]);const issued=await recovery.issue(await request());
    if(status==='blocked'){const before=await originals(db);await assert.rejects(redeem(issued.code),/blocked/);assert.deepEqual(await originals(db),before);assert.equal((await db.get('SELECT state FROM coin_credit_recoveries')).state,'issued');}
    else{await redeem(issued.code);const access=await finance.state(5,MAC);assert.equal(access.status,'paused');assert.equal(access.remaining_seconds,720);assert.equal(access.expires_at,null);}
   }
  });
  await t.test('tampering/source changes reopen warning and reject claim',async()=>{
   for(const sql of ["UPDATE coin_credit_recoveries SET seconds=1200","UPDATE coin_credit_recoveries SET recipient_mac='02:11:22:33:44:56'","UPDATE coin_credit_recoveries SET code_plain='altered'","UPDATE coin_pulses SET received_at='2001-01-02 08:00:03'","UPDATE coin_sessions SET credited_seconds=600","INSERT INTO sales(session_id,reference,method,amount_centavos,credited_seconds) VALUES(77,'COIN-77','coin',100,600)","INSERT INTO sales(reference,method,amount_centavos,credited_seconds) VALUES('RECOVERY-COIN-77','manual',0,600)"]){
    await seed(db);const issued=await recovery.issue(await request());await db.query(sql);const before=await originals(db);await assert.rejects(redeem(issued.code));assert.deepEqual(await originals(db),before);assert.equal((await receipts.scan()).recoveries.length,0);assert.equal((await receipts.scan()).issues.length,1);
   }
  });
  await t.test('issue/redemption audit failures roll back registry, grant and sale atomically',async()=>{
   for(const stage of ['coin.recovery_issued','coin.recovery_redeemed']){
    await seed(db);const req=await request(),issued=stage==='coin.recovery_redeemed'?await recovery.issue(req):null,before=await originals(db);
    const wrapped={...db,query:(s,p)=>s.includes("'"+stage+"'")?Promise.reject(Error('audit failure')):db.query(s,p)},bad=createCreditRecoveries(wrapped,{now:()=>AT});
    await assert.rejects(stage==='coin.recovery_issued'?bad.issue(req):createPostgresFinance(wrapped,{clock:()=>Date.parse(AT),recoveries:bad}).redeemVoucher({zoneId:5,mac:MAC,code:issued.code}),/audit failure/);
    assert.deepEqual(await originals(db),before);assert.equal(Number((await db.get('SELECT count(*) n FROM coin_credit_recoveries')).n),issued?1:0);if(issued)assert.equal((await db.get('SELECT state FROM coin_credit_recoveries')).state,'issued');
   }
  });
  await t.test('ordinary voucher regression and downgrade fail-closed; source deletion retains claim history',async()=>{
   await seed(db);const issued=await recovery.issue(await request());assert.equal(Number((await db.get('SELECT count(*) n FROM vouchers WHERE code_hash=$1',[crypto.createHash('sha256').update(issued.code).digest('hex')])).n),0);
   await assert.rejects(createPostgresFinance(db).redeemVoucher({zoneId:5,mac:MAC,code:issued.code}),/administrator review/);
   for(const code of ['NORMAL-CODE','RC-ABCDEFGH']){await db.query("INSERT INTO vouchers(code_hash,status,duration_seconds,rate_limit,batch_code,price_centavos) VALUES($1,'unused',60,'3M/3M','NORMAL',100)",[crypto.createHash('sha256').update(code).digest('hex')]);await redeem(code);}
   assert.equal((await finance.state(5,MAC)).remaining_seconds,120);
   await db.query('DELETE FROM coin_pulses');await db.query('DELETE FROM coin_sessions');assert.equal(Number((await db.get('SELECT count(*) n FROM coin_credit_recoveries')).n),1);await assert.rejects(redeem(issued.code),/Session not found/);
  });
  if(native)await t.test('parallel issuance, 20 simultaneous claims, and grants serialize without double credit',async()=>{
   await seed(db);const req=await request(),issued=await Promise.all(Array.from({length:8},()=>recovery.issue(req)));assert.equal(issued.filter(r=>!r.duplicate).length,1);assert.equal(new Set(issued.map(r=>r.code)).size,1);
   const outcomes=await Promise.allSettled([...Array.from({length:20},()=>redeem(issued[0].code)),...Array.from({length:10},()=>finance.grantAccess(5,MAC,10))]);assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,11);assert.equal((await finance.state(5,MAC)).remaining_seconds,700);assert.equal(Number((await db.get("SELECT count(*) n FROM events WHERE type='coin.recovery_redeemed'")).n),1);assert.equal(Number((await db.get('SELECT count(*) n FROM sales')).n),1);
  });
 }finally{await close();if(descriptor)Object.defineProperty(process,'getuid',descriptor);else delete process.getuid;}
}
test('legacy payment recovery codes preserve original records and grant once',t=>exercise(t,false));
test('native PostgreSQL recovery contention and preservation',{skip:!process.env.TEST_DATABASE_URL},t=>exercise(t,true));
