'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {spawn}=require('node:child_process');
const {allowedNetworks,ipAllowed,canonical}=require('../tools/integration-api');
test('API allowlists validate CIDRs, ignore forwarded identity and normalize JSON fingerprints',()=>{
 assert.deepEqual(allowedNetworks(['172.16.20.4','10.20.0.0/16']),['172.16.20.4','10.20.0.0/16']);
 assert.equal(ipAllowed('::ffff:10.20.8.9',['10.20.0.0/16']),true);
 assert.equal(ipAllowed('10.21.8.9',['10.20.0.0/16']),false);
 assert.equal(ipAllowed('::1',['127.0.0.1']),false);
 assert.equal(ipAllowed('::1',[]),true);
 for(const value of [['10.0.0.1/33'],['1.2.3.4/1/2'],['localhost'],['1.2.3.999'],['10.0.0.0/x']])assert.throws(()=>allowedNetworks(value));
 assert.equal(canonical({b:{z:1,a:2},a:3}),canonical({a:3,b:{a:2,z:1}}));
});

test('external billing API runs against the real gateway with isolated PostgreSQL',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 const root=path.resolve(__dirname,'..'),schema='integration_'+crypto.randomBytes(8).toString('hex'),data=fs.mkdtempSync(path.join(os.tmpdir(),'vendo-integration-'));
 const server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));
 const base='http://127.0.0.1:'+port,password='Integration-test-admin-2026!',provision='integration-test-provision-2026';
 const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL,PG_SCHEMA:schema,DATA_DIR:data,BACKUP_DIR:path.join(data,'backups'),HOST:'127.0.0.1',PORT:String(port),ADMIN_PASSWORD:password,PROVISION_KEY:provision,DISABLE_SYSTEM_POWER:'1',ALLOW_TEST_MAC:'1',NETWORK_SAFE_APPLY:'0'};
 const child=spawn(process.env.NODE_BINARY||process.execPath,[path.join(root,'server.js')],{cwd:root,env,stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
 const saved={DATABASE_URL:process.env.DATABASE_URL,PG_SCHEMA:process.env.PG_SCHEMA};process.env.DATABASE_URL=env.DATABASE_URL;process.env.PG_SCHEMA=schema;
 const db=new(require('../postgres-db').PostgresDatabase)();let owner,writer,readOnly,account,rate;
 async function request(route,{method='GET',body,token,idempotency,headers={}}={}){
  const response=await fetch(base+route,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),...(idempotency?{'Idempotency-Key':idempotency}:{}),...headers},...(body!==undefined?{body:JSON.stringify(body)}:{})});
  const data=await response.json();return {status:response.status,data,replay:response.headers.get('idempotency-replayed')};
 }
 const api=(route,options={})=>request('/api/integration/v1'+route,{token:writer?.token,...options});
 async function createKey(scopes,extra={}){const r=await request('/api/admin/integrations/keys',{method:'POST',token:owner,body:{name:'Test billing',scopes,...extra}});assert.equal(r.status,201,JSON.stringify(r.data));return r.data;}
 try{
  let healthy=false;for(let i=0;i<100;i++){try{if((await request('/health')).status===200){healthy=true;break;}}catch{}await new Promise(r=>setTimeout(r,100));}assert.equal(healthy,true,output);
  const login=await request('/api/admin/login',{method:'POST',body:{username:'admin',password}});assert.equal(login.status,200);owner=login.data.token;
  await t.test('owner creates a one-time hashed key; default permissions are read-only',async()=>{
   readOnly=await request('/api/admin/integrations/keys',{method:'POST',token:owner,body:{name:'Read only'}});assert.equal(readOnly.status,201);readOnly=readOnly.data;
   assert.equal(readOnly.key.scopes.some(s=>s.endsWith(':write')),false);assert.match(readOnly.token,/^vdo_[a-f0-9]{12}_[a-f0-9]{64}$/);
   const stored=await db.get('SELECT token_hash FROM integration_api_keys WHERE id=$1',[readOnly.key.id]);assert.equal(stored.token_hash,crypto.createHash('sha256').update(readOnly.token).digest('hex'));
   const list=await request('/api/admin/integrations/keys',{token:owner});assert.equal(list.status,200);assert.equal(JSON.stringify(list.data).includes(readOnly.token),false);assert.equal(JSON.stringify(list.data).includes(stored.token_hash),false);
   writer=await createKey(Object.keys(require('../tools/integration-api').SCOPES));
  });
  await t.test('invalid tokens, admin tokens and read-only writes are rejected; viewer cannot manage keys',async()=>{
   assert.equal((await api('/status',{token:'invalid'})).status,401);assert.equal((await api('/status',{token:owner})).status,401);
   assert.equal((await api('/vouchers',{method:'POST',token:readOnly.token,body:{rate_id:1},idempotency:'readonly-write'})).status,403);
   const user=await request('/api/admin/users',{method:'POST',token:owner,body:{username:'integration-viewer',password,role:'viewer'}});assert.equal(user.status,201,JSON.stringify(user.data));
   const login=await request('/api/admin/login',{method:'POST',body:{username:'integration-viewer',password}});assert.equal(login.status,200);
   assert.equal((await request('/api/admin/integrations/keys',{token:login.data.token})).status,403);
   assert.equal((await request('/api/admin/integrations/keys',{method:'POST',token:login.data.token,body:{name:'Denied'}})).status,403);
   assert.equal((await request('/api/admin/integrations/openapi',{token:login.data.token})).status,403);
  });
  await t.test('source allowlist checks the TCP peer; expired and revoked keys reject requests',async()=>{
   const ip=await createKey(['status:read'],{allowed_ips:['10.200.0.0/24']});assert.equal((await api('/status',{token:ip.token,headers:{'x-forwarded-for':'10.200.0.2'}})).status,403);
   const permitted=await createKey(['status:read'],{allowed_ips:['127.0.0.1/32']});assert.equal((await api('/status',{token:permitted.token})).status,200);
   await db.query("UPDATE integration_api_keys SET expires_at=now()-interval '1 second' WHERE id=$1",[permitted.key.id]);assert.equal((await api('/status',{token:permitted.token})).status,401);
   const revoked=await request('/api/admin/integrations/keys/'+ip.key.id,{method:'DELETE',token:owner});assert.equal(revoked.status,200);assert.equal((await api('/status',{token:ip.token})).status,401);
  });
  await t.test('read endpoints are paginated, sanitized and described by a versioned OpenAPI contract',async()=>{
   for(const route of ['/status','/whoami','/stations','/rates','/sales','/vouchers','/subscribers'])assert.equal((await api(route)).status,200,route);
   assert.equal((await api('/rates?limit=201')).status,400);assert.equal((await api('/rates?after_id=-1')).status,400);
   const spec=await api('/openapi.json');assert.equal(spec.data.openapi,'3.1.0');assert.ok(spec.data.paths['/subscribers/{id}/activate']);assert.ok(spec.data.security[0].ApiKey);
   assert.equal((await request('/isp')).status,410);assert.equal((await request('/api/admin/isp/billing-enroll',{token:owner})).status,410);
  });
  await t.test('concurrent voucher retries issue one batch; different payload cannot reuse the key',async()=>{
   const rates=await request('/api/admin/rates',{method:'POST',token:owner,body:{name:'Integration 5 pesos',price_centavos:500,duration_seconds:1800}});assert.equal(rates.status,200);rate=rates.data.find(r=>r.name==='Integration 5 pesos');assert.ok(rate);
   assert.equal((await api('/vouchers',{method:'POST',body:{rate_id:rate.id}})).status,400);
   assert.equal((await api('/vouchers',{method:'POST',body:{rate_id:rate.id,count:101},idempotency:'too-many'})).status,400);
   const body={rate_id:rate.id,count:2,valid_days:2,external_reference:'INVOICE-TEST-1'};
   const results=await Promise.all(Array.from({length:6},()=>api('/vouchers',{method:'POST',body,idempotency:'paid-invoice-1'})));
   assert.ok(results.every(r=>r.status===201),JSON.stringify(results));assert.ok(results.some(r=>r.replay==='true'));assert.ok(results.every(r=>canonical(r.data)===canonical(results[0].data)));
   const batch=results[0].data;assert.equal((await db.get('SELECT count(*) total FROM vouchers WHERE batch_code=$1',[batch.batch_code])).total,2);
   assert.equal((await api('/vouchers',{method:'POST',body:{...body,count:3},idempotency:'paid-invoice-1'})).status,409);
   const list=await api('/vouchers?limit=1');assert.equal(list.data.data.length,1);assert.ok(list.data.next_after_id);assert.equal(JSON.stringify(list.data).includes(batch.vouchers[0].code),false);
   const redeemed=await request('/api/public/vouchers/redeem',{method:'POST',body:{code:batch.vouchers[0].code},headers:{'x-test-client-mac':'02:17:16:20:00:01'}});assert.equal(redeemed.status,200,JSON.stringify(redeemed.data));
   assert.equal((await request('/api/public/vouchers/redeem',{method:'POST',body:{code:batch.vouchers[0].code},headers:{'x-test-client-mac':'02:17:16:20:00:01'}})).status,400);
  });
  await t.test('create PPPoE and IPoE accounts with encrypted credentials and collision-free allocation',async()=>{
   const config={...require('../tools/subscribers').defaults(),parent_interface:'audit0',subnet:'172.29.240.0/24',gateway:'172.29.240.1',pool_start:'172.29.240.10',pool_end:'172.29.240.200'};
   await db.query("INSERT INTO settings(key,value) VALUES('network_subscriber_server',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[JSON.stringify(config)]);
   const body={kind:'pppoe',username:'external-test-1',password:'Subscriber-password-2026!',label:'API test',download_kbps:10000,upload_kbps:5000,enabled:true};
   const results=await Promise.all(Array.from({length:3},()=>api('/subscribers',{method:'POST',body,idempotency:'new-customer-1'})));
   assert.ok(results.every(r=>r.status===201),JSON.stringify(results));account=results[0].data.account;assert.equal(account.ip_address,'172.29.240.10');
   assert.equal((await db.get('SELECT count(*) total FROM subscriber_accounts')).total,1);assert.equal(JSON.stringify(results).includes(body.password),false);
   const stored=await db.get('SELECT password_cipher FROM subscriber_accounts WHERE id=$1',[account.id]);assert.notEqual(stored.password_cipher,body.password);assert.equal(require('../tools/subscribers').secretStore(data).decrypt(stored.password_cipher),body.password);
   const ipoe=await api('/subscribers',{method:'POST',body:{kind:'ipoe',mac:'02:17:16:20:00:02',enabled:true,download_kbps:5000,upload_kbps:5000},idempotency:'new-customer-2'});assert.equal(ipoe.status,201,JSON.stringify(ipoe.data));assert.notEqual(ipoe.data.account.ip_address,account.ip_address);
   const listing=await api('/subscribers');assert.equal(JSON.stringify(listing.data).includes(stored.password_cipher),false);assert.ok(listing.data.runtime.stale);
  });
  await t.test('suspension and activation are atomic, replay-safe and preserve protocol and billing isolation',async()=>{
   const suspended=await api('/subscribers/'+account.id+'/suspend',{method:'POST',body:{external_reference:'OVERDUE-1'},idempotency:'suspend-1'});assert.equal(suspended.status,202);assert.equal(suspended.data.account.enabled,false);
   const commands=(await db.get('SELECT count(*) total FROM subscriber_commands')).total;
   assert.equal((await api('/subscribers/'+account.id+'/suspend',{method:'POST',body:{external_reference:'OVERDUE-1'},idempotency:'suspend-1'})).replay,'true');assert.equal((await db.get('SELECT count(*) total FROM subscriber_commands')).total,commands);
   await db.query("UPDATE subscriber_accounts SET expires_at=now()-interval '1 day' WHERE id=$1",[account.id]);
   assert.equal((await api('/subscribers/'+account.id+'/activate',{method:'POST',body:{},idempotency:'activate-expired'})).status,409);
   for(const expires_at of ['',false,0])assert.equal((await api('/subscribers/'+account.id+'/activate',{method:'POST',body:{expires_at},idempotency:'invalid-expiry'})).status,400);
   const activated=await api('/subscribers/'+account.id+'/activate',{method:'POST',body:{expires_at:new Date(Date.now()+86400000).toISOString(),external_reference:'PAYMENT-1'},idempotency:'activate-paid-1'});assert.equal(activated.status,202);assert.equal(activated.data.account.enabled,true);assert.equal(activated.data.account.access_mode,'full');
   assert.equal((await api('/subscribers/'+account.id,{method:'PATCH',body:{kind:'ipoe',mac:'02:00:00:00:00:20'},idempotency:'bad-protocol'})).status,400);
   const edit=await api('/subscribers/'+account.id,{method:'PATCH',body:{download_kbps:20000},idempotency:'plan-change-1'});assert.equal(edit.status,202);assert.equal(edit.data.account.download_kbps,20000);
   assert.equal((await db.get("SELECT count(*) total FROM integration_api_requests WHERE response_body::text LIKE '%Subscriber-password-2026!%'")).total,0);
   const grants=await db.get('SELECT payment_access FROM subscriber_accounts WHERE id=$1',[account.id]);assert.equal(grants.payment_access,null);
  });
  await t.test('rate limiting and revocation also protect already-successful idempotent requests',async()=>{
   await db.query('UPDATE integration_api_limits SET requests=120,window_start=now() WHERE key_id=$1',[writer.key.id]);assert.equal((await api('/status')).status,429);
   await request('/api/admin/integrations/keys/'+writer.key.id,{method:'DELETE',token:owner});
   assert.equal((await api('/subscribers/'+account.id+'/suspend',{method:'POST',body:{external_reference:'OVERDUE-1'},idempotency:'suspend-1'})).status,401);
  });
 }finally{
  if(child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));}
  try{await db.query('DROP SCHEMA "'+schema+'" CASCADE');}finally{await db.close();fs.rmSync(data,{recursive:true,force:true});for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
 }
});
