'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID,randomBytes}=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const s=require('../tools/subscribers'),payment=require('../tools/subscriber-payment-access'),policy=require('../tools/subscriber-access-policy'),dns=require('../tools/subscriber-payment-dns'),worker=require('../tools/subscriber-worker');
const grant=(time=Date.now())=>policy.normalizeGrant({revision:1,portal_url:'http://172.20.0.1:3081/customer',portal_ipv4:'172.20.0.1',portal_port:3081,allowed_hosts:['checkout.paymongo.com','return.example.com'],valid_until:new Date(Math.floor(time/86400000)*86400000+3*86400000).toISOString(),download_kbps:512,upload_kbps:256});
const account=(mode='restricted',time=Date.now())=>({id:1,kind:'pppoe',username:'fixture-payment',password_cipher:'Fixture-Password!',ip_address:'172.20.0.10',enabled:mode==='full',access_mode:mode,access_reason:mode==='restricted'?'overdue':'paid',expires_at:new Date(time+60000).toISOString(),payment_access:grant(time),download_kbps:10000,upload_kbps:2000});
function query(host,type=1){const labels=host.split('.').map(label=>Buffer.concat([Buffer.from([label.length]),Buffer.from(label)])),header=Buffer.alloc(12);header.writeUInt16BE(0x1234);header.writeUInt16BE(0x0100,2);header.writeUInt16BE(1,4);const tail=Buffer.alloc(5);tail.writeUInt16BE(type,1);tail.writeUInt16BE(1,3);return Buffer.concat([header,...labels,tail]);}

test('nft batches use private regular files and clean up after success, command failure and rejected input',()=>{
 const {runNftBatch,MAX_NFT_BYTES}=require('../tools/subscriber-payment-firewall'),directory=fs.mkdtempSync(path.join(os.tmpdir(),'payment-nft-test-'));let captured;
 try{
  const content='flush set inet vendo_subscribers payment_destinations\n';
  assert.equal(runNftBatch(content,{directory,args:['-c','-f','-'],execute:(binary,args,options)=>{
   assert.equal(binary,'/usr/sbin/nft');assert.deepEqual(args.slice(0,-1),['-c','-f']);assert.equal(args.includes('-'),false);captured=args.at(-1);assert.equal(fs.lstatSync(captured).isFile(),true);assert.equal(fs.readFileSync(captured,'utf8'),content);assert.equal(options.input,undefined);assert.equal(options.stdio[0],'ignore');assert.ok(options.timeout>0);assert.equal(path.dirname(path.dirname(captured)),directory);
   if(process.platform!=='win32'){assert.equal(fs.statSync(captured).mode&0o777,0o600);assert.equal(fs.statSync(path.dirname(captured)).mode&0o777,0o700);}return 'checked';
  }}),'checked');assert.equal(fs.existsSync(captured),false);assert.deepEqual(fs.readdirSync(directory),[]);
  const failure=Error('Fixture nft parser error');assert.throws(()=>runNftBatch(content,{directory,execute:(_binary,args)=>{captured=args.at(-1);assert.equal(fs.statSync(captured).isFile(),true);throw failure;}}),error=>error===failure);assert.equal(fs.existsSync(captured),false);assert.deepEqual(fs.readdirSync(directory),[]);
  assert.throws(()=>runNftBatch(Buffer.alloc(MAX_NFT_BYTES+1),{directory,execute:()=>assert.fail('Oversized batch must not execute')}),/bounded input/);assert.throws(()=>runNftBatch(content,{directory,args:['list','ruleset']}),/Unsupported/);assert.deepEqual(fs.readdirSync(directory),[]);
 }finally{fs.rmdirSync(directory);}
});

test('payment-only transport never becomes full entitlement and expiry falls back only with a live explicit grant',()=>{
 const now=Date.now(),a=account('restricted',now);assert.equal(s.active(a,now),false);assert.equal(s.admitted(a,now),true);assert.equal(payment.mode(a,now),'restricted');assert.deepEqual(s.effectiveRates(a,now),{download_kbps:512,upload_kbps:256});
 const full=account('full',now);assert.equal(payment.mode(full,now),'full');assert.equal(payment.mode({...full,expires_at:new Date(now-1).toISOString()},now),'restricted');
 for(const change of [{payment_access:null},{access_mode:'blocked'},{access_reason:'manual_hold'},{radius_only:true},{payment_access:{...a.payment_access,valid_until:new Date(now-1).toISOString()}}])assert.equal(s.admitted({...a,...change},now),false,JSON.stringify(change));
 assert.equal(s.accountVersion(a)===s.accountVersion({...a,payment_access:null}),false);
 assert.throws(()=>payment.transition({enabled:false,access_mode:'restricted',access_reason:'manual_hold',payment_access:a.payment_access}));
});

test('native credentials and DHCP retain registered recovery transport without admitting blocked accounts',()=>{
 const a=account(),blocked={...a,id:2,username:'fixture-held',access_mode:'blocked',access_reason:'manual_hold'},c={...s.defaults(),enabled:true,parent_interface:'eth1'},render=s.render(c,[a,blocked],{dir:'/tmp/payment-fixture',cliPassword:'a'.repeat(64),decrypt:v=>v});assert.match(render.secrets,/fixture-payment/);assert.match(render.secrets,/512\/256/);assert.doesNotMatch(render.secrets,/fixture-held/);
 const ipoe={...a,kind:'ipoe',mac:'02:00:00:00:00:10',username:'02:00:00:00:00:10'};assert.match(s.dhcpConfig(c,[ipoe]),/02:00:00:00:00:10,172\.20\.0\.10/);assert.doesNotMatch(s.dhcpConfig(c,[{...ipoe,access_mode:'blocked'}]),/dhcp-host=/);
});

test('restricted nft permissions stay source-bound, port-bound and outside full authorization sets',()=>{
 const a=account(),c={...s.defaults(),enabled:true,parent_interface:'eth1'},session={interface:'vppp1',ip:a.ip_address,access_mode:'restricted',payment_access:a.payment_access},rules=worker.firewall(c,[]),batch=worker.authBatch(c,[session],[a],{ready:true,pins:[{source:a.ip_address,ip:'8.8.4.4',expires_at:Date.now()+30000}]});
 assert.match(batch,/payment_ppp \{ "vppp1" \. 172\.20\.0\.10/);assert.doesNotMatch(batch,/add element inet vendo_subscribers authorized \{/);assert.match(batch,/172\.20\.0\.10 \. 172\.20\.0\.1 \. 3081/);assert.match(batch,/172\.20\.0\.10 \. 8\.8\.4\.4 \. 443/);
 assert.match(rules,/original proto-dst 53 th dport 5355 accept/);assert.match(rules,/priority dstnat - 20/);assert.match(rules,/ip daddr \. ip saddr \. tcp sport @payment_destinations ct state established ip daddr @accounting_download return/);assert.match(rules,/iifname != "lo" tcp dport 3081 drop/);assert.doesNotMatch(rules,/dport 3080 accept|dport 443 accept/);
 const unavailable=worker.authBatch(c,[session],[a],{ready:false});assert.doesNotMatch(unavailable,/add element inet vendo_subscribers payment_/);
});

test('payment DNS answers only exact allowed A names, flattens public IPs and never forwards arbitrary queries',async()=>{
 const a=account(),lookups=[],pins=[],resolver=dns.createPaymentDns({resolve4:async host=>{lookups.push(host);return [{address:'8.8.4.4',ttl:30}];},onPins:(_all,added)=>pins.push(...added)});resolver.update([a]);
 for(const host of ['unrelated.example.com','x.checkout.paymongo.com','checkout.paymongo.com.attacker.com'])assert.equal((await resolver.answer(query(host),a.ip_address)).readUInt16BE(2)&15,3);
 assert.equal((await resolver.answer(query('checkout.paymongo.com',16),a.ip_address)).readUInt16BE(2)&15,3);assert.equal((await resolver.answer(query('checkout.paymongo.com',28),a.ip_address)).readUInt16BE(6),0);assert.deepEqual(lookups,[]);
 const first=await resolver.answer(query('checkout.paymongo.com'),a.ip_address);assert.equal(first.readUInt16BE(6),1);assert.deepEqual([...first.subarray(-4)],[8,8,4,4]);assert.equal(pins[0].source,a.ip_address);assert.equal(pins[0].ip,'8.8.4.4');await resolver.answer(query('checkout.paymongo.com'),a.ip_address);assert.equal(lookups.length,1);assert.equal(pins.length,1);
 assert.equal((await resolver.answer(query('checkout.paymongo.com'),'172.20.0.99')).readUInt16BE(2)&15,3);resolver.update([{...a,access_mode:'blocked',payment_access:null}]);assert.deepEqual(resolver.snapshot(),[]);assert.equal((await resolver.answer(query('checkout.paymongo.com'),a.ip_address)).readUInt16BE(2)&15,3);
 for(const ip of ['10.0.0.1','127.0.0.1','169.254.169.254','100.64.10.1','172.20.0.1']){const denied=dns.createPaymentDns({resolve4:async()=>[{address:ip,ttl:30}],onPins:()=>assert.fail('Private DNS must not create a pin')});denied.update([a]);assert.equal((await denied.answer(query('checkout.paymongo.com'),a.ip_address)).readUInt16BE(2)&15,2);}
});

test('in-flight DNS replies and stale cached pins cannot survive grant revocation or deadline',async()=>{
 let clock=Date.now(),release,called;const began=new Promise(r=>called=r),a=account('restricted',clock),resolver=dns.createPaymentDns({now:()=>clock,resolve4:()=>{called();return new Promise(r=>release=r);},onPins:()=>assert.fail('Revoked result must not install a pin')});resolver.update([a]);const pending=resolver.answer(query('checkout.paymongo.com'),a.ip_address);await began;resolver.update([]);release([{address:'8.8.4.4',ttl:30}]);assert.equal((await pending).readUInt16BE(2)&15,3);
 const live=dns.createPaymentDns({now:()=>clock,resolve4:async()=>[{address:'8.8.4.4',ttl:1}]});live.update([a]);await live.answer(query('checkout.paymongo.com'),a.ip_address);clock+=1001;assert.deepEqual(live.snapshot(),[]);clock=Date.parse(a.payment_access.valid_until)+1;assert.equal((await live.answer(query('checkout.paymongo.com'),a.ip_address)).readUInt16BE(2)&15,3);
});

test('local HTTPS origins and failed kernel pin installation stay unavailable with precise diagnostics',async()=>{
 const a=account(),local=dns.createPaymentDns({resolve4:async()=>[{address:'8.8.4.4',ttl:30}],localIPv4:()=>['8.8.4.4']});local.update([a]);assert.equal((await local.answer(query('checkout.paymongo.com'),a.ip_address)).readUInt16BE(2)&15,2);assert.equal(local.diagnostics[0].code,'LOCAL_HTTPS_NOT_SUPPORTED');assert.deepEqual(local.snapshot(),[]);
 let installed=false;const retry=dns.createPaymentDns({resolve4:async()=>[{address:'8.8.4.4',ttl:30}],localIPv4:()=>[],onPins:()=>{if(!installed)throw Error('Fixture kernel failure');}});retry.update([a]);assert.equal((await retry.answer(query('checkout.paymongo.com'),a.ip_address)).readUInt16BE(2)&15,2);assert.deepEqual(retry.snapshot(),[]);installed=true;assert.equal((await retry.answer(query('checkout.paymongo.com'),a.ip_address)).readUInt16BE(6),1);
});

test('native manual subscriber edits preserve retained records and control access explicitly',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='payment_native_'+randomBytes(6).toString('hex');
 const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'native-payment-')),store=s.secretStore(dir),owner={id:1,username:'owner',role:'owner'},service=randomUUID(),password='Fictional-Payment-Password!';let output,body;
 const records=async()=>JSON.stringify({invoices:await db.all('SELECT * FROM isp_invoices ORDER BY id'),payments:await db.all('SELECT * FROM isp_payments ORDER BY id'),policies:await db.all('SELECT * FROM isp_service_policies ORDER BY service_id'),bindings:await db.all('SELECT * FROM isp_local_bindings ORDER BY service_id')});
 try{
  await db.initialize();await s.initialize(db);await db.query(`CREATE TABLE settings(key text PRIMARY KEY,value text,updated_at timestamptz DEFAULT now());CREATE TABLE zones(id int PRIMARY KEY,enabled int,subnet text);
   CREATE TABLE isp_invoices(id uuid PRIMARY KEY,reference text,amount_centavos bigint);
   CREATE TABLE isp_payments(id uuid PRIMARY KEY,invoice_id uuid,amount_centavos bigint);
   CREATE TABLE isp_service_policies(service_id uuid PRIMARY KEY,username text UNIQUE,ip_address text NOT NULL DEFAULT '');
   CREATE TABLE isp_service_access_drafts(service_id uuid PRIMARY KEY,username text UNIQUE);
   CREATE TABLE isp_local_bindings(service_id uuid PRIMARY KEY,account_id bigint UNIQUE REFERENCES subscriber_accounts(id));`);
  await require('../tools/network-changes').initialize(db,{create:true});await db.query('INSERT INTO settings(key,value) VALUES($1,$2)',[s.KEY,JSON.stringify({...s.defaults(),enabled:true,parent_interface:'fixture0'})]);
  const invoice=randomUUID();await db.query("INSERT INTO isp_invoices VALUES($1,'Retained invoice',10000)",[invoice]);await db.query('INSERT INTO isp_payments VALUES($1,$2,2500)',[randomUUID(),invoice]);
  const restricted=await db.get("INSERT INTO subscriber_accounts(kind,username,label,password_cipher,ip_address,download_kbps,upload_kbps,enabled,expires_at,access_mode,access_reason,payment_access) VALUES('pppoe','retained-account','Retained manual fixture',$1,'100.64.10.10',10000,2000,false,$2,'restricted','overdue',$3) RETURNING *",[store.encrypt(password),new Date(Date.now()-1000).toISOString(),JSON.stringify(grant())]);
  const other=await db.get("INSERT INTO subscriber_accounts(kind,username,password_cipher,ip_address,download_kbps,upload_kbps,enabled,expires_at) VALUES('pppoe','other-manual',$1,'100.64.10.11',10000,2000,true,$2) RETURNING *",[store.encrypt('Other-Fixture-Password!'),new Date(Date.now()+3600000).toISOString()]);
  await db.query("INSERT INTO isp_service_policies VALUES($1,'retained-account','100.64.10.10')",[service]);await db.query('INSERT INTO isp_local_bindings VALUES($1,$2)',[service,restricted.id]);
  await db.query("INSERT INTO isp_service_access_drafts VALUES($1,'reserved-draft')",[randomUUID()]);await db.query("INSERT INTO isp_service_policies VALUES($1,'reserved-policy','')",[randomUUID()]);
  const retained=await records(),original=await db.all('SELECT * FROM subscriber_accounts ORDER BY id'),keyBefore=fs.readFileSync(path.join(dir,'subscriber-encryption.key'));
  const api=require('../tools/subscriber-api').createSubscriberApi({db,json:(_r,status,value)=>{output={status,value};},readBody:async()=>body,settingsMap:async()=>Object.fromEntries((await db.all('SELECT key,value FROM settings')).map(r=>[r.key,r.value])),systemSnapshot:()=>({interfaces:[]}),event:async()=>{},dataDir:dir,engineInstalled:()=>true});
  await t.test('reading native accounts preserves finite saved transport and retained financial records',async()=>{
   await api({}, {},'GET','/api/admin/network/subscribers',owner);assert.equal(output.status,200);assert.equal(output.value.accounts.length,2);assert.equal(s.active(restricted),false);assert.equal(s.admitted(restricted),true);assert.equal(store.decrypt(restricted.password_cipher),password);
   assert.deepEqual(await db.all('SELECT * FROM subscriber_accounts ORDER BY id'),original);assert.equal(await records(),retained);assert.equal((await db.get('SELECT count(*) n FROM subscriber_commands')).n,0);
  });
  await t.test('retained policy and draft identities cannot be silently reused by manual enrollment',async()=>{
   for(const username of ['reserved-policy','reserved-draft']){body={kind:'pppoe',username,password:'New-Fixture-Password!',enabled:true,label:'Conflicting identity',download_kbps:10000,upload_kbps:2000};await assert.rejects(api({}, {},'POST','/api/admin/network/subscriber-accounts',owner),error=>error.status===400&&/already assigned/.test(error.message));}
   assert.deepEqual(await db.all('SELECT * FROM subscriber_accounts ORDER BY id'),original);assert.equal(await records(),retained);
  });
  await t.test('an explicit manual block clears saved recovery permission while preserving identity and encrypted credentials',async()=>{
   body={kind:'pppoe',username:restricted.username,label:'Manual blocked fixture',enabled:false,download_kbps:10000,upload_kbps:2000,expires_at:restricted.expires_at};await api({}, {},'PATCH','/api/admin/network/subscriber-accounts/'+restricted.id,owner);
   const saved=await db.get('SELECT * FROM subscriber_accounts WHERE id=$1',[restricted.id]);assert.equal(output.status,200);assert.equal(saved.payment_access,null);assert.equal(saved.access_mode,'blocked');assert.equal(saved.access_reason,'manual');assert.equal(s.admitted(saved),false);assert.equal(saved.password_cipher,restricted.password_cipher);assert.equal(saved.ip_address,restricted.ip_address);assert.equal((await db.get('SELECT count(*) n FROM subscriber_commands')).n,1);assert.equal(await records(),retained);
  });
  await t.test('only an explicit manual enable restores full access without creating or paying an invoice',async()=>{
   body={...body,enabled:true,expires_at:new Date(Date.now()+60000).toISOString()};await api({}, {},'PATCH','/api/admin/network/subscriber-accounts/'+restricted.id,owner);
   const saved=await db.get('SELECT * FROM subscriber_accounts WHERE id=$1',[restricted.id]);assert.equal(output.status,200);assert.equal(saved.access_mode,'full');assert.equal(saved.enabled,true);assert.equal(saved.payment_access,null);assert.equal(s.active(saved),true);assert.equal(saved.password_cipher,restricted.password_cipher);assert.equal(await records(),retained);assert.deepEqual(await db.get('SELECT * FROM subscriber_accounts WHERE id=$1',[other.id]),other);assert.deepEqual(fs.readFileSync(path.join(dir,'subscriber-encryption.key')),keyBefore);
  });
  await t.test('finite expiry evaluates access without rewriting accounts or retained records',async()=>{
   const saved=await db.get('SELECT * FROM subscriber_accounts WHERE id=$1',[restricted.id]);assert.equal(s.active(saved,Date.parse(saved.expires_at)+1),false);assert.equal(payment.mode(saved,Date.parse(saved.expires_at)+1),'blocked');assert.equal(payment.mode(restricted,Date.parse(restricted.payment_access.valid_until)+1),'blocked');assert.deepEqual(await db.get('SELECT * FROM subscriber_accounts WHERE id=$1',[restricted.id]),saved);assert.equal(await records(),retained);
  });
 }finally{await db.query('DROP SCHEMA IF EXISTS "'+db.schema+'" CASCADE');await db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
