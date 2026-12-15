'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {randomUUID,randomBytes,createHmac}=require('node:crypto');
const bridge=require('../tools/isp-erpnext-bridge');
const secret='test only secret with exact spaces 12345678901234567890';
function key(branch_id,operations=bridge.OPERATIONS){return {key_id:'qa-branch',secret,branch_id,operations};}
function signed(raw,k,nonce=randomBytes(16).toString('hex'),timestamp=String(Math.floor(Date.now()/1000))){return {'content-type':'application/json; charset=utf-8','x-isp-key-id':k.key_id,'x-isp-timestamp':timestamp,'x-isp-nonce':nonce,'x-isp-signature':createHmac('sha256',k.secret).update(bridge.signingMaterial(raw,timestamp,nonce)).digest('hex')};}
const request=(operation,payload,request_id=randomUUID())=>({request_id,operation,payload});

test('bridge HMAC signs exact bytes and rejects body, clock, signature and identifier changes',()=>{
 const k=key(randomUUID()),config={enabled:true,keys:[k]},raw=Buffer.from('{"text":"José","space": 1}'),headers=signed(raw,k);
 assert.equal(bridge.authenticate(config,headers,raw).key,k);
 assert.equal(bridge.signingMaterial(raw,headers['x-isp-timestamp'],headers['x-isp-nonce']).split('\n').length,6);
 for(const changed of [{...headers,'x-isp-key-id':' '+k.key_id},{...headers,'x-isp-nonce':'z'.repeat(32)},{...headers,'x-isp-signature':headers['x-isp-signature'].toUpperCase()},signed(raw,k,undefined,String(Math.floor(Date.now()/1000)-61)),signed(raw,{...k,secret:secret.trim()+'x'})])assert.throws(()=>bridge.authenticate(config,changed,raw),e=>e.status===401);
 assert.throws(()=>bridge.authenticate(config,headers,Buffer.from(JSON.stringify(JSON.parse(raw)))),e=>e.status===401);
 assert.throws(()=>bridge.authenticate({enabled:false,keys:[k]},headers,raw),e=>e.status===404);
});

test('private bridge configuration is opt-in, scoped, bounded and never silently accepts malformed keys',()=>{
 assert.deepEqual(bridge.configFile(''),{enabled:false,keys:[]});
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'erpnext-config-')),file=path.join(dir,'bridge.json'),k=key(randomUUID());
 try{
  const write=value=>fs.writeFileSync(file,JSON.stringify(value),{mode:0o600});write({enabled:true,keys:[k]});assert.deepEqual(bridge.configFile(file),{enabled:true,keys:[k]});
  for(const row of [{...k,secret:'short'},{...k,secret:secret+'\n'},{...k,branch_id:'all'},{...k,operations:['admin.proxy']},{...k,operations:[]},{...k,token:'extra'}]){write({enabled:true,keys:[row]});assert.throws(()=>bridge.configFile(file),e=>e.status===503&&e.bridgeCode==='CONFIG_UNAVAILABLE');}
  write({enabled:true,keys:[k,k]});assert.throws(()=>bridge.configFile(file));
  if(process.platform!=='win32'){write({enabled:true,keys:[k]});fs.chmodSync(file,0o644);assert.throws(()=>bridge.configFile(file));}
  assert.throws(()=>bridge.configFile('relative.json'));
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('entitlements require a finite future UTC civil deadline and a positive safe sequence',()=>{
 const payload={branch_id:randomUUID(),external_service_key:randomUUID(),sequence:1,enabled:true,valid_until:'2030-02-28T00:00:00Z',reason:'invoice_settled',source_document:'SINV-QA'};
 assert.equal(bridge.normalizeEntitlement(payload,Date.parse('2029-01-01Z')).valid_until,'2030-02-28T00:00:00.000Z');
 for(const patch of [{sequence:0},{sequence:1.1},{enabled:'true'},{valid_until:null},{valid_until:'infinity'},{valid_until:'2030-02-31T00:00:00Z'},{valid_until:'2030-02-28T00:00:00+00:00'},{reason:'x\n'},{admin:true}])assert.throws(()=>bridge.normalizeEntitlement({...payload,...patch},Date.parse('2029-01-01Z')));
 assert.throws(()=>bridge.normalizeEntitlement(payload,Date.parse('2031-01-01Z')),e=>e.bridgeCode==='ENTITLEMENT_EXPIRED');
 assert.equal(bridge.normalizeEntitlement({...payload,enabled:false,valid_until:null}).valid_until,null);
});

test('PostgreSQL ERPNext bridge isolates ownership, retries, entitlement and observed enforcement',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='erpnext_bridge_'+randomBytes(5).toString('hex');
 const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'erpnext-key-'));
 const store=require('../tools/subscribers').secretStore(dir),platform=require('../tools/isp-platform'),billing=require('../tools/isp-billing'),activation=require('../tools/isp-activation');
 let server;
 try{
  await db.initialize();await require('./fixtures/isp-test-identity.cjs').initialize(db);await require('../tools/network-changes').initialize(db,{create:true});await platform.initialize(db);await platform.initialize(db);
  await db.query('CREATE TABLE settings(key text PRIMARY KEY,value text,updated_at timestamptz DEFAULT now())');const subscriber=require('../tools/subscribers');await db.query('INSERT INTO settings(key,value) VALUES($1,$2)',[subscriber.KEY,JSON.stringify({...subscriber.defaults(),enabled:true,parent_interface:'test0'})]);
  const branch=(await db.get('SELECT id FROM isp_branches')).id,gateway=(await db.get('SELECT id FROM isp_gateways')).id,k=key(branch),auth={key:k},other=randomUUID();
  await db.query('INSERT INTO isp_branches(id,name,code) VALUES($1,$2,$3)',[other,'Other branch','OTHER']);
  await db.query('INSERT INTO isp_gateways(id,branch_id,name,token_hash,telemetry) VALUES($1,$2,$3,$4,$5)',[randomUUID(),other,'Foreign gateway','NEVER-RETURN-TOKEN',JSON.stringify({password:'NEVER-RETURN-TELEMETRY'})]);
  const external_customer_key=randomUUID(),external_service_key=randomUUID(),password='qa-only-pppoe-secret';
  const payload={branch_id:branch,external_customer_key,external_service_key,customer:{name:'ERPNext QA Subscriber',reference:'QA-REF',phone:'09123456789',address:'Synthetic address'},service:{name:'QA prepaid',access_kind:'pppoe',username:'erpnext-qa',password,ip_address:'',download_kbps:10000,upload_kbps:2000,gateway_id:gateway}};
  const upsert=request('subscriber.upsert',payload),run=body=>bridge.processRequest(db,store,auth,body);
  let data;
  await t.test('fresh mappings are retry-safe, encrypted, blocked and never claim paid access',async()=>{
   const result=await run(upsert);data=result.data;assert.equal(result.state,'pending');assert.equal(data.billing_owner,'erpnext');assert.equal(data.desired.enabled,false);assert.equal(data.desired.sequence,0);assert.equal(data.observed.fresh,false);assert.equal(data.observed.internet_confirmed,false);
   const policy=await db.get('SELECT * FROM isp_service_policies WHERE service_id=$1',[data.service_id]);assert.equal(policy.billing_owner,'erpnext');assert.equal(policy.enabled,true);assert.equal(policy.offline_seconds,0);assert.notEqual(policy.password_cipher,password);assert.equal(store.decrypt(policy.password_cipher),password);
   assert.equal((await db.get('SELECT state FROM isp_services WHERE id=$1',[data.service_id])).state,'planned');
   const retries=await Promise.all([run(upsert),run(upsert)]);assert.ok(retries.every(r=>r.replayed));assert.equal((await db.get('SELECT count(*) AS n FROM isp_services')).n,1);
   await assert.rejects(run({...upsert,payload:{...payload,customer:{...payload.customer,name:'Changed'}}}),e=>e.bridgeCode==='IDEMPOTENCY_CONFLICT');
   const repeat=await run(request('subscriber.upsert',payload));assert.equal(repeat.data.activation.revision,policy.revision,'unchanged credential bytes do not cause network command churn');
   const persisted=JSON.stringify(await db.all('SELECT payload_hash_cipher,result FROM isp_erpnext_requests'))+JSON.stringify(await db.all('SELECT * FROM isp_erpnext_events'))+JSON.stringify(await db.all('SELECT * FROM isp_audit'));
   for(const forbidden of [password,secret,'password_cipher','QA-REF','09123456789'])assert.equal(persisted.includes(forbidden),false,forbidden);
  });
  const future=new Date(Date.now()+3600000).toISOString();
  const term=(sequence,enabled=true,valid_until=future)=>request('subscriber.entitlement',{branch_id:branch,external_service_key,sequence,enabled,valid_until,reason:enabled?'settled_invoice':'overdue',source_document:'SINV-QA-'+sequence});
  await t.test('monotonic events serialize, logical retries do not repeat side effects, native invoices stay absent',async()=>{
   const event=term(1),results=await Promise.all([run(event),run(event)]);assert.equal(results.filter(r=>r.replayed).length,1);assert.equal(results[0].data.desired.enabled,true);
   await assert.rejects(run(term(1)),e=>e.status===409&&e.bridgeCode==='STALE_SEQUENCE');
   await assert.rejects(run(term(0)),e=>e.status===400);
   const command=await db.get('SELECT * FROM isp_activation_commands WHERE service_id=$1 ORDER BY revision DESC LIMIT 1',[data.service_id]);assert.equal(command.desired.access_mode,'full');assert.equal(command.desired.expires_at,future);assert.equal(command.desired.paid_until,null);assert.equal(command.desired.payment_access,null);assert.equal(command.desired.offline_seconds,0);
   assert.equal((await db.get('SELECT state FROM isp_services WHERE id=$1',[data.service_id])).state,'planned');
   const reconciled=await billing.reconcileService(db,store,data.service_id,{now:new Date(Date.now()+1000)});assert.equal(reconciled.created_invoices,0);assert.equal(reconciled.desired.enabled,true);
   assert.equal((await db.get('SELECT count(*) AS n FROM isp_invoices')).n,0);assert.equal((await db.get('SELECT count(*) AS n FROM isp_billing_periods')).n,0);assert.equal((await db.get('SELECT count(*) AS n FROM isp_journal')).n,0);
   await assert.rejects(platform.invoice(db,branch,{customer_id:data.customer_id,reference:'FORBIDDEN',description:'Synthetic',amount_centavos:100,due_date:'2030-01-01'},'qa'),e=>e.status===409&&e.bridgeCode==='EXTERNAL_BILLING_OWNED');
   assert.equal(billing.accessState(await db.get('SELECT *,billing_start::text FROM isp_service_policies WHERE service_id=$1',[data.service_id])).state,'external_eligible');
  });
  await t.test('local administrative holds, closed/archive and gateway revocation cannot be escaped by newer grants',async()=>{
   let seq=1;
   for(const hold of [{table:'isp_service_policies',field:'suspended',value:true,clear:false},{table:'isp_service_policies',field:'enabled',value:false,clear:true},{table:'isp_services',field:'state',value:'closed',clear:'planned'},{table:'isp_customers',field:'archived_at',value:new Date().toISOString(),clear:null},{table:'isp_gateways',field:'revoked',value:true,clear:false}]){
    const id=hold.table==='isp_service_policies'?data.service_id:hold.table==='isp_services'?data.service_id:hold.table==='isp_customers'?data.customer_id:gateway,idField=hold.table==='isp_service_policies'?'service_id':'id';
    await db.query(`UPDATE ${hold.table} SET ${hold.field}=$1 WHERE ${idField}=$2`,[hold.value,id]);const result=await run(term(++seq));assert.equal(result.data.desired.enabled,false,hold.field);const c=await db.get('SELECT desired FROM isp_activation_commands WHERE service_id=$1 ORDER BY revision DESC LIMIT 1',[data.service_id]);assert.equal(c.desired.enabled,false);assert.equal(c.desired.access_mode,'blocked');
    if(['state','archived_at'].includes(hold.field))await assert.rejects(run(request('subscriber.upsert',payload)),e=>e.bridgeCode==='LOCAL_HOLD');
    await db.query(`UPDATE ${hold.table} SET ${hold.field}=$1 WHERE ${idField}=$2`,[hold.clear,id]);
   }
   await run(term(++seq));const expired=await billing.reconcileService(db,store,data.service_id,{now:new Date(Date.parse(future)+1)});assert.equal(expired.desired.enabled,false);assert.equal(expired.desired.access_mode,'blocked');assert.equal((await db.get('SELECT count(*) AS n FROM isp_invoices')).n,0);
   const prior=await db.get('SELECT *,billing_start::text FROM isp_service_policies WHERE service_id=$1',[data.service_id]);
   await assert.rejects(billing.savePolicy(db,store,branch,{...prior,password:'',download_kbps:12345,expected_config_revision:prior.config_revision},'qa'),e=>e.status===409&&/ERPNext/.test(e.message));
   await billing.savePolicy(db,store,branch,{...prior,password:'',suspended:true,expected_config_revision:prior.config_revision},'qa');
   await run(term(++seq));assert.equal((await bridge.status(db,branch,external_service_key)).desired.enabled,false);
   await db.query('UPDATE isp_service_policies SET suspended=false WHERE service_id=$1',[data.service_id]);await run(term(++seq));
  });
  await t.test('existing activation ACK is required and observed status needs a matching fresh runtime witness',async()=>{
   const commands=await activation.exportCommands(db,{id:gateway},store);assert.equal(commands.length,1);await activation.receive(db,commands,store);await activation.apply(db,store);
   let safe=await bridge.status(db,branch,external_service_key);assert.equal(safe.activation.state,'pending');assert.equal(safe.observed.fresh,false);
   const account=await db.get('SELECT * FROM subscriber_accounts');assert.equal(account.enabled,true);assert.equal(account.expires_at.toISOString(),future);
   const witness={state:'applied',account_versions:[{id:account.id,version:require('../tools/subscribers').accountVersion(account),access_mode:'full'}]};
   await db.query("INSERT INTO subscriber_runtime(id,payload,sampled_at) VALUES(1,$1,now()) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,sampled_at=excluded.sampled_at",[JSON.stringify(witness)]);
   await activation.apply(db,store);const acks=await activation.acknowledgements(db);assert.equal(acks.length,1);await db.transaction(()=>activation.acceptAcks(db,{id:gateway},acks));
   safe=await bridge.status(db,branch,external_service_key);assert.equal(safe.activation.state,'applied');assert.equal(safe.observed.fresh,true);assert.equal(safe.observed.mode,'full');assert.equal(safe.observed.internet_confirmed,false);assert.equal((await db.get('SELECT state FROM isp_services WHERE id=$1',[data.service_id])).state,'active');
   await db.query("UPDATE subscriber_runtime SET sampled_at=now()-interval '1 minute'");assert.equal((await bridge.status(db,branch,external_service_key)).observed.fresh,false);
  });
  await t.test('IPoE and native records remain separate; mappings cannot adopt a native service or change identities',async()=>{
   const ipoe={...payload,external_service_key:randomUUID(),service:{name:'QA IPoE',access_kind:'ipoe',mac_address:'02:11:22:33:44:66',ip_address:'',download_kbps:1000,upload_kbps:1000,gateway_id:gateway}};
   const ip=await run(request('subscriber.upsert',ipoe));assert.equal(ip.data.customer_id,data.customer_id);assert.notEqual(ip.data.service_id,data.service_id);assert.equal(ip.data.desired.enabled,false);
   await assert.rejects(run(request('subscriber.upsert',{...payload,service:{...payload.service,username:'different'}})),e=>e.bridgeCode==='MAPPING_IMMUTABLE');
   await assert.rejects(run(request('subscriber.upsert',{...payload,service:{...payload.service,gateway_id:randomUUID()}})),e=>e.bridgeCode==='GATEWAY_UNAVAILABLE');
   const nativeCustomer=randomUUID(),nativeService=randomUUID();await db.query('INSERT INTO isp_customers(id,branch_id,name) VALUES($1,$2,$3)',[nativeCustomer,branch,'Legacy client']);await db.query('INSERT INTO isp_services(id,branch_id,customer_id,name,gateway_id,kind,monthly_centavos) VALUES($1,$2,$3,$4,$5,$6,$7)',[nativeService,branch,nativeCustomer,'Legacy PPP',gateway,'pppoe',10000]);
   await billing.savePolicy(db,store,branch,{service_id:nativeService,enabled:true,username:'legacy-user',password:'legacy-only-secret',download_kbps:1000,upload_kbps:1000,billing_start:billing.localDate(new Date())},'qa');await billing.reconcileService(db,store,nativeService);
   assert.equal((await db.get('SELECT count(*) AS n FROM isp_invoices WHERE customer_id=$1',[nativeCustomer])).n,1);assert.equal(await bridge.owned(db,nativeService),false);
   await assert.rejects(run(request('subscriber.upsert',{...payload,external_service_key:nativeService,service:{...payload.service,username:'legacy-user'}})),e=>e.bridgeCode==='SUBSCRIBER_CONFLICT');
   assert.equal((await db.get('SELECT billing_owner FROM isp_service_policies WHERE service_id=$1',[nativeService])).billing_owner,'native');
  });
  await t.test('catalog and every network kind are branch scoped allowlisted DTOs with strict payloads/caps',async()=>{
   const catalog=await run(request('catalog.read',{branch_id:branch}));assert.equal(catalog.data.gateways.length,1);assert.equal(catalog.data.gateways[0].id,gateway);
   for(const kind of bridge.NETWORK_KINDS){const result=await run(request('network.read',{branch_id:branch,kind}));assert.equal(result.data.kind,kind);for(const forbidden of ['NEVER-RETURN','password','token_hash','telemetry','management_ip','payload'])assert.equal(JSON.stringify(result).includes(forbidden),false,kind+':'+forbidden);}
   for(const b of [request('catalog.read',{branch_id:other}),request('catalog.read',{branch_id:branch,admin:true}),request('network.read',{branch_id:branch,kind:'shell'}),request('subscriber.status',{branch_id:branch,external_service_key:randomUUID()})])await assert.rejects(run(b),e=>[400,403,404].includes(e.status));
   await assert.rejects(bridge.processRequest(db,store,{key:key(branch,['catalog.read'])},request('subscriber.status',{branch_id:branch,external_service_key})),e=>e.bridgeCode==='SCOPE_DENIED');
  });
  await t.test('actual HTTP route preserves raw bytes, commits failed nonces and bounds errors without credentials',async()=>{
   const handler=bridge.createHandler({db,store,readConfig:()=>({enabled:true,keys:[k]}),json:(res,status,value)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));}});
   server=http.createServer((req,res)=>{const url=new URL(req.url,'http://127.0.0.1');db.context(async()=>{if(!await handler(req,res,req.method,url.pathname,url)){res.writeHead(404);res.end();}}).catch(()=>{res.writeHead(500);res.end();});});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
   const send=(raw,headers=signed(raw,k),route=bridge.ROUTE,method='POST')=>new Promise((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port:server.address().port,path:route,method,headers:{'content-length':raw.length,...headers}},res=>{const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks)),headers:res.headers}));});req.on('error',reject);req.end(raw);});
   const raw=Buffer.from(JSON.stringify(request('catalog.read',{branch_id:branch}))),headers=signed(raw,k),first=await send(raw,headers);assert.equal(first.status,200);assert.equal(first.headers['cache-control'],'no-store');assert.equal((await send(raw,headers)).body.code,'NONCE_REUSED');assert.equal((await send(raw,signed(raw,k))).body.replayed,true);
   const concurrentHeaders=signed(raw,k),concurrent=await Promise.all([send(raw,concurrentHeaders),send(raw,concurrentHeaders)]);assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,409]);
   assert.equal((await send(Buffer.from(' '+raw),headers)).status,401);
   const invalid=Buffer.from('{'),badHeaders=signed(invalid,k);assert.equal((await send(invalid,badHeaders)).status,400);assert.equal((await send(invalid,badHeaders)).body.code,'NONCE_REUSED');
   const extra=Buffer.from(JSON.stringify(request('catalog.read',{branch_id:branch,secret:password}))),extraHeaders=signed(extra,k);assert.equal((await send(extra,extraHeaders)).status,400);assert.equal((await send(extra,extraHeaders)).body.code,'NONCE_REUSED');
   assert.equal((await send(raw,signed(raw,k),bridge.ROUTE+'?admin=true')).status,400);assert.equal((await send(raw,signed(raw,k),bridge.ROUTE,'GET')).status,405);
   const large=Buffer.alloc(bridge.MAX_BODY+1,32);assert.equal((await send(large,signed(large,k))).status,413);
   const encoded={...signed(raw,k),'content-encoding':'gzip'};assert.equal((await send(raw,encoded)).status,415);
   const before=(await db.get('SELECT count(*) AS n FROM isp_erpnext_nonces')).n;assert.equal((await send(raw,{...signed(raw,k),'x-isp-signature':'0'.repeat(64)})).status,401);assert.equal((await db.get('SELECT count(*) AS n FROM isp_erpnext_nonces')).n,before);
  });
 }finally{if(server)await new Promise(resolve=>server.close(resolve));await db.query('DROP SCHEMA "'+db.schema+'" CASCADE');await db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
