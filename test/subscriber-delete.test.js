'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');

test('subscriber deletion removes unreferenced accounts and archives referenced accounts without changing history',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 const saved={DATABASE_URL:process.env.DATABASE_URL,PG_SCHEMA:process.env.PG_SCHEMA};process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='subscriber_delete_'+crypto.randomBytes(6).toString('hex');
 const db=new(require('../postgres-db').PostgresDatabase)(),s=require('../tools/subscribers'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'subscriber-delete-'));let body,output,failAudit=false;const events=[];
 try{
  await db.initialize();await s.initialize(db);await require('../tools/network-changes').initialize(db,{create:true});
  await db.query(`CREATE TABLE settings(key text PRIMARY KEY,value text,updated_at timestamptz DEFAULT now());CREATE TABLE zones(id int PRIMARY KEY,enabled int,subnet text);
   CREATE TABLE isp_local_bindings(service_id uuid PRIMARY KEY,account_id bigint NOT NULL UNIQUE REFERENCES subscriber_accounts(id),revision bigint NOT NULL DEFAULT 1);
   CREATE TABLE isp_invoices(id uuid PRIMARY KEY,amount_centavos bigint);CREATE TABLE isp_payments(id uuid PRIMARY KEY,amount_centavos bigint);`);
  await db.query('INSERT INTO settings(key,value) VALUES($1,$2)',[s.KEY,JSON.stringify({...s.defaults(),enabled:true,parent_interface:'fixture0'})]);
  await db.query('INSERT INTO isp_invoices VALUES($1,50000);',[crypto.randomUUID()]);await db.query('INSERT INTO isp_payments VALUES($1,25000)',[crypto.randomUUID()]);
  const store=s.secretStore(dir),accounts=[];
  for(const [kind,linked,suffix]of [['pppoe',true,10],['ipoe',true,11],['pppoe',false,12],['ipoe',false,13],['pppoe',false,14]]){
   const mac='02:12:17:00:00:'+suffix,username=kind==='ipoe'?mac:'delete-fixture-'+suffix;
   const a=await db.get('INSERT INTO subscriber_accounts(kind,username,mac,label,password_cipher,ip_address,download_kbps,upload_kbps,bytes_in,bytes_out) VALUES($1,$2,$3,$4,$5,$6,10000,2000,100,200) RETURNING *',[kind,username,kind==='ipoe'?mac:null,'Fixture '+suffix,store.encrypt('Delete-fixture-password!'),'100.64.10.'+suffix]);
   if(linked)await db.query('INSERT INTO isp_local_bindings(service_id,account_id) VALUES($1,$2)',[crypto.randomUUID(),a.id]);
   await db.query("INSERT INTO subscriber_accounting_cursors(account_id,direction,ip_address,epoch,counter) VALUES($1,'bytes_in',$2,'fixture',100)",[a.id,a.ip_address]);accounts.push(a);
  }
  const history=async()=>JSON.stringify({bindings:await db.all('SELECT * FROM isp_local_bindings ORDER BY service_id'),invoices:await db.all('SELECT * FROM isp_invoices ORDER BY id'),payments:await db.all('SELECT * FROM isp_payments ORDER BY id')}),beforeHistory=await history(),other=accounts[4];
  const owner={id:1,username:'QA owner',role:'owner'},api=require('../tools/subscriber-api').createSubscriberApi({db,json:(_r,status,value)=>{output={status,value};},readBody:async()=>body,settingsMap:async()=>Object.fromEntries((await db.all('SELECT key,value FROM settings')).map(r=>[r.key,r.value])),systemSnapshot:()=>({interfaces:[]}),event:async(...args)=>{if(failAudit)throw Error('Injected audit failure');events.push(args);},dataDir:dir,engineInstalled:()=>true});
  const call=(method,id)=>api({}, {},method,'/api/admin/network/'+(id===undefined?'subscribers':'subscriber-accounts/'+id),owner);
  await t.test('the original hard delete reproduces the retained foreign-key failure',async()=>{
   await assert.rejects(db.transaction(()=>db.query('DELETE FROM subscriber_accounts WHERE id=$1',[accounts[0].id])),e=>e.code==='23503');
   assert.equal(await history(),beforeHistory);assert.equal((await db.get('SELECT count(*) n FROM subscriber_accounting_cursors')).n,5);
  });
  await t.test('audit failure rolls back both a hard delete and an archive, including cascaded cursors and queued commands',async()=>{
   failAudit=true;for(const a of [accounts[0],accounts[2]]){await assert.rejects(call('DELETE',a.id),/Injected audit/);assert.deepEqual(await db.get('SELECT * FROM subscriber_accounts WHERE id=$1',[a.id]),a);}
   failAudit=false;assert.equal((await db.get('SELECT count(*) n FROM subscriber_accounting_cursors')).n,5);assert.equal((await db.get('SELECT count(*) n FROM subscriber_commands')).n,0);assert.equal(await history(),beforeHistory);
  });
  await t.test('both linked protocols disappear from management and retain their referenced identity, credentials and usage',async()=>{
   for(const a of accounts.slice(0,2)){
    await call('DELETE',a.id);assert.equal(output.status,200);assert.equal(output.value.archived,true);assert.equal(output.value.account,null);
    const row=await db.get('SELECT * FROM subscriber_accounts WHERE id=$1',[a.id]);assert.equal(row.enabled,false);assert.equal(row.access_mode,'blocked');assert.equal(row.access_reason,'deleted');assert.equal(row.payment_access,null);assert.equal(s.admitted(row),false);
    for(const field of ['id','username','password_cipher','ip_address','created_at','bytes_in','bytes_out'])assert.deepEqual(row[field],a[field]);
    assert.ok(await db.get('SELECT 1 FROM subscriber_accounting_cursors WHERE account_id=$1',[a.id]));assert.equal(await history(),beforeHistory);
   }
  });
  await t.test('both unreferenced protocols are deleted with their usage cursors and one disconnect command each',async()=>{
   for(const a of accounts.slice(2,4)){await call('DELETE',a.id);assert.equal(output.status,200);assert.equal(output.value.archived,false);assert.equal(await db.get('SELECT * FROM subscriber_accounts WHERE id=$1',[a.id]),undefined);assert.equal(await db.get('SELECT 1 FROM subscriber_accounting_cursors WHERE account_id=$1',[a.id]),undefined);}
   assert.equal((await db.get('SELECT count(*) n FROM subscriber_commands')).n,4);assert.equal(events.length,4);assert.equal(await history(),beforeHistory);
  });
  await t.test('deleted accounts cannot be edited or disconnected again; unrelated customers remain untouched',async()=>{
   await call('GET');assert.equal(output.status,200);assert.deepEqual(output.value.accounts.map(a=>a.id),[other.id]);
   for(const a of accounts.slice(0,4)){body={...a,enabled:true};await call('PATCH',a.id);assert.equal(output.status,404);await call('DELETE',a.id);assert.equal(output.status,404);}
   assert.equal((await db.get('SELECT count(*) n FROM subscriber_commands')).n,4);assert.deepEqual(await db.get('SELECT * FROM subscriber_accounts WHERE id=$1',[other.id]),other);assert.equal(await history(),beforeHistory);
  });
 }finally{await db.query('DROP SCHEMA IF EXISTS "'+db.schema+'" CASCADE');await db.close();fs.rmSync(dir,{recursive:true,force:true});for(const [k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v;}
});
