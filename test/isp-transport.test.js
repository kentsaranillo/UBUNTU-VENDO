'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),https=require('node:https'),net=require('node:net');
const {randomUUID,randomBytes,createHash,X509Certificate}=require('node:crypto');
const {execFile,spawnSync}=require('node:child_process'),{promisify}=require('node:util');
const transport=require('../tools/isp-transport'),exec=promisify(execFile),TOKEN='a'.repeat(64);
const candidates=[process.env.OPENSSL_BINARY,'openssl','C:/Program Files/Git/usr/bin/openssl.exe'].filter(Boolean);
const OPENSSL=candidates.find(p=>{try{return spawnSync(p,['version'],{stdio:'ignore',windowsHide:true}).status===0;}catch{return false;}});
if(OPENSSL)process.env.OPENSSL_BINARY=OPENSSL;
async function temporary(){return fs.promises.mkdtemp(path.join(os.tmpdir(),'vendo-transport-'));}
async function cleanup(dir){const resolved=path.resolve(dir),root=path.resolve(os.tmpdir());assert.equal(path.dirname(resolved),root);assert.match(path.basename(resolved),/^vendo-transport-/);await fs.promises.rm(resolved,{recursive:true,force:true});}
async function listen(server){await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});return server.address().port;}
async function close(server){await new Promise(resolve=>{server.close(resolve);server.closeAllConnections?.();});}
async function waitFor(work,timeout=5000){const start=Date.now();while(Date.now()-start<timeout){const result=await work();if(result)return result;await new Promise(r=>setTimeout(r,30));}throw Error('Timed out waiting for transport state');}
async function expiredCertificate(dir){
 const base=path.join(dir,'isp-sync-tls'),key=path.join(base,'private-key.pem'),cert=path.join(base,'certificate.pem'),csr=path.join(dir,'expired.csr'),out=path.join(dir,'expired.pem'),config=path.join(dir,'ca.cnf'),quote=p=>'"'+p.replaceAll('\\','/')+'"';
 await fs.promises.mkdir(path.join(dir,'issued'));await fs.promises.writeFile(path.join(dir,'index'),'');await fs.promises.writeFile(path.join(dir,'serial'),'01\n');
 await fs.promises.writeFile(config,`[ca]\ndefault_ca = test\n[test]\ndatabase = ${quote(path.join(dir,'index'))}\nnew_certs_dir = ${quote(path.join(dir,'issued'))}\nserial = ${quote(path.join(dir,'serial'))}\nprivate_key = ${quote(key)}\ncertificate = ${quote(cert)}\ndefault_md = sha256\npolicy = any_name\n[any_name]\ncommonName = supplied\n`);
 await exec(OPENSSL,['req','-new','-key',key,'-subj','/CN=Expired-Transport-Test','-out',csr],{windowsHide:true});
 await exec(OPENSSL,['ca','-selfsign','-batch','-config',config,'-in',csr,'-startdate','20200101000000Z','-enddate','20200102000000Z','-out',out,'-notext'],{windowsHide:true});return fs.promises.readFile(out);
}

test('gateway destinations and private interface candidates exclude WANs and credentials',async()=>{
 assert.equal(transport.destination('https://172.30.250.1:3443/api/gateway/sync'),'https://172.30.250.1:3443/api/gateway/sync');
 assert.equal(transport.destination('http://127.0.0.1/api/gateway/sync'),'http://127.0.0.1/api/gateway/sync');
 for(const value of ['http://172.30.250.1/api/gateway/sync','https://user:password@172.30.250.1/api/gateway/sync','https://172.30.250.1/api/gateway/sync?token=x','https://172.30.250.1/api/gateway/sync#x','https://172.30.250.1/api/admin/login'])assert.throws(()=>transport.destination(value));
 const db={all:async()=>[{key:'network_wan_if',value:'wan0'},{key:'multi_wan_config',value:'[{"interface":"wan1.30","source_interface":"wan1"}]'}]},interfaces={wan0:[{address:'192.168.1.2'}],wan1:[{address:'172.16.20.11'}],'wan1.30':[{address:'10.20.1.2'}],lo:[{address:'127.0.0.1'},{address:'::1'}],lan0:[{address:'10.0.0.1'},{address:'8.8.8.8'}],zt99:[{address:'172.30.250.1'}]};
 assert.deepEqual(await transport.addressCandidates(db,interfaces),[{address:'10.0.0.1',interface:'lan0'},{address:'127.0.0.1',interface:'lo'},{address:'::1',interface:'lo'},{address:'172.30.250.1',interface:'zt99'}]);
 await assert.rejects(transport.addressCandidates({all:async()=>[{key:'multi_wan_config',value:'not-json'}]},interfaces),e=>e.code==='NETWORK_CONFIG_INVALID');
});
test('transport settings are administrator-only and saving config does not generate identity or bind a socket',async()=>{
 const dir=await temporary();let config={id:1,enabled:false,listen_address:'127.0.0.1',port:3443,revision:1},runtime={state:'disabled',payload:{actual_address:null}},res={};
 const db={all:async()=>[],get:async(sql,args)=>{if(sql.startsWith('UPDATE isp_sync_listener SET')){if(args[3]!==config.revision)return null;config={...config,enabled:args[0],listen_address:args[1],port:args[2],revision:config.revision+1};return config;}if(sql.includes('isp_sync_listener_runtime'))return runtime;if(sql.includes('isp_sync_listener'))return config;},query:async(sql,args)=>{if(sql.includes("state='desired'"))runtime={state:'desired',payload:{...runtime.payload,desired_revision:args[0]}};},transaction:async work=>work()};
 const deps={db,dataDir:dir,json:(r,status,value)=>Object.assign(r,{status,value}),readBody:async()=>({enabled:true,listen_address:'127.0.0.1',port:3443,expected_revision:1})};
 try{await assert.rejects(transport.handle(deps,{},res,'GET','transport',null,{role:'viewer'}),e=>e.status===403);await transport.handle(deps,{},res,'POST','transport-config',null,{role:'owner'});assert.equal(res.status,200);assert.equal(runtime.state,'desired');assert.equal(config.revision,2);await assert.rejects(transport.handle(deps,{},res,'POST','transport-config',null,{role:'owner'}),e=>e.status===409);assert.equal(config.revision,2);assert.equal(fs.existsSync(path.join(dir,'isp-sync-tls')),false);assert.equal(runtime.payload.actual_address,null);}finally{await cleanup(dir);}
});
test('canonical TLS identity is write-once and cannot be replaced by another valid fingerprint',async()=>{
 let row=null;
 const db={schema:'transport_identity_test',transaction:async work=>work(),query:async(sql,args)=>{if(sql.startsWith('INSERT INTO isp_sync_identity')&&!row)row={id:1,pin_sha256:args[0],created_at:new Date()};},get:async()=>row};
 await transport.rememberIdentity(db,'a'.repeat(64));await transport.rememberIdentity(db,'a'.repeat(64));assert.equal(row.pin_sha256,'a'.repeat(64));
 await assert.rejects(transport.rememberIdentity(db,'b'.repeat(64)),e=>e.code==='TLS_IDENTITY_MISMATCH');assert.equal(row.pin_sha256,'a'.repeat(64));
});
test('TLS identity is stable, private and never silently recreated from partial or mismatched files',{skip:!OPENSSL},async()=>{
 const dir=await temporary(),other=await temporary(),partial=await temporary();
 try{
  const [first,concurrent]=await Promise.all([transport.identity(dir),transport.identity(dir)]);assert.equal(first.pin_sha256,concurrent.pin_sha256);assert.equal((await transport.identity(dir)).pin_sha256,first.pin_sha256);assert.equal(first.key.includes(Buffer.from('PRIVATE KEY')),true);
  const cert=new X509Certificate(first.cert);assert.throws(()=>transport.certificateInfo(cert,Date.parse(cert.validTo)+1),e=>e.code==='TLS_CERT_EXPIRED');
  if(process.platform!=='win32'){assert.equal(fs.statSync(path.join(dir,'isp-sync-tls')).mode&0o777,0o700);for(const name of ['private-key.pem','certificate.pem'])assert.equal(fs.statSync(path.join(dir,'isp-sync-tls',name)).mode&0o777,0o600);}
  await fs.promises.mkdir(path.join(partial,'isp-sync-tls'));await fs.promises.writeFile(path.join(partial,'isp-sync-tls','certificate.pem'),first.cert);await assert.rejects(transport.identity(partial),e=>e.code==='TLS_IDENTITY_INCOMPLETE');assert.equal(fs.existsSync(path.join(partial,'isp-sync-tls','private-key.pem')),false);
  const second=await transport.identity(other);await fs.promises.writeFile(path.join(dir,'isp-sync-tls','private-key.pem'),second.key);await assert.rejects(transport.identity(dir),e=>e.code==='TLS_IDENTITY_INVALID');assert.deepEqual(await fs.promises.readFile(path.join(dir,'isp-sync-tls','private-key.pem')),second.key);
 }finally{await Promise.all([cleanup(dir),cleanup(other),cleanup(partial)]);}
});
test('certificate pin and validity are checked before any HTTP request, headers or token reach a TLS server',{skip:!OPENSSL},async()=>{
 const dir=await temporary();let server;
 try{
  const material=await transport.identity(dir);let requests=0,authorization=[],bodies=[];
  server=https.createServer({key:material.key,cert:material.cert},(req,res)=>{requests++;authorization.push(req.headers.authorization);let body='';req.on('data',chunk=>body+=chunk);req.on('end',()=>{bodies.push(body);res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');});});server.on('tlsClientError',()=>{});
  const port=await listen(server),url=`https://127.0.0.1:${port}/api/gateway/sync`;
  await assert.rejects(transport.requestJson(url,{token:TOKEN,pin_sha256:'b'.repeat(64),body:{secret:'must-not-leak'}}),e=>e.code==='TLS_PIN_MISMATCH');
  assert.equal(requests,0);assert.deepEqual(authorization,[]);assert.deepEqual(bodies,[]);
  await assert.rejects(transport.requestJson(url,{token:TOKEN,body:{secret:'must-not-leak'}}),e=>e.code==='TLS_UNTRUSTED');assert.equal(requests,0);
  assert.deepEqual(await transport.requestJson(url,{token:TOKEN,pin_sha256:material.pin_sha256,body:{hello:'world'}}),{ok:true});assert.equal(requests,1);assert.deepEqual(authorization,['Bearer '+TOKEN]);assert.equal(bodies[0],'{"hello":"world"}');
 }finally{if(server)await close(server);await cleanup(dir);}
});
test('expired pinned certificates fail before HTTP and handshake stalls time out without credentials',{skip:!OPENSSL},async()=>{
 const dir=await temporary();let server,raw;
 try{
  const material=await transport.identity(dir),cert=await expiredCertificate(dir),pin=createHash('sha256').update(new X509Certificate(cert).raw).digest('hex');let requests=0;
  server=https.createServer({key:material.key,cert},(_req,res)=>{requests++;res.end('{}');});server.on('tlsClientError',()=>{});const port=await listen(server);
  await assert.rejects(transport.requestJson(`https://127.0.0.1:${port}/api/gateway/sync`,{token:TOKEN,pin_sha256:pin}),e=>e.code==='TLS_CERT_EXPIRED');assert.equal(requests,0);
  const chunks=[],sockets=new Set();raw=net.createServer(socket=>{sockets.add(socket);socket.on('data',b=>chunks.push(b));socket.once('close',()=>sockets.delete(socket));});const stalled=await listen(raw);
  await assert.rejects(transport.requestJson(`https://127.0.0.1:${stalled}/api/gateway/sync`,{token:TOKEN,pin_sha256:material.pin_sha256,timeout:150}),e=>e.code==='TRANSPORT_TIMEOUT');assert.equal(Buffer.concat(chunks).includes(Buffer.from(TOKEN)),false);for(const socket of sockets)socket.destroy();
 }finally{if(server)await close(server);if(raw)await close(raw);await cleanup(dir);}
});
test('an unpinned request uses normal CA and hostname verification',{skip:!OPENSSL},async()=>{
 const dir=await temporary();let server;
 try{
  const material=await transport.identity(dir),certFile=path.join(dir,'trusted.pem');
  await exec(OPENSSL,['req','-new','-x509','-key',path.join(dir,'isp-sync-tls','private-key.pem'),'-out',certFile,'-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1','-addext','basicConstraints=critical,CA:TRUE'],{windowsHide:true});
  let requests=0;server=https.createServer({key:material.key,cert:await fs.promises.readFile(certFile)},(_req,res)=>{requests++;res.setHeader('content-type','application/json');res.end('{"trusted":true}');});const port=await listen(server);
  const script="require(process.argv[1]).requestJson(process.argv[2],{token:process.env.TEST_TRANSPORT_TOKEN,body:{ca:true}}).then(d=>process.stdout.write(JSON.stringify(d))).catch(e=>{process.stderr.write(e.code);process.exitCode=1})";
  const result=await exec(process.execPath,['-e',script,path.resolve(__dirname,'../tools/isp-transport.js'),`https://127.0.0.1:${port}/api/gateway/sync`],{env:{...process.env,NODE_EXTRA_CA_CERTS:certFile,TEST_TRANSPORT_TOKEN:TOKEN},windowsHide:true,timeout:10000});assert.deepEqual(JSON.parse(result.stdout),{trusted:true});assert.equal(requests,1);
 }finally{if(server)await close(server);await cleanup(dir);}
});
test('transport never follows redirects and bounds/sanitizes responses',{skip:!OPENSSL},async()=>{
 const dir=await temporary();let server;
 try{const material=await transport.identity(dir);let requests=0,mode='redirect';server=https.createServer({key:material.key,cert:material.cert},(_req,res)=>{requests++;if(mode==='redirect'){res.writeHead(302,{location:'/stolen'});res.end();}else if(mode==='large'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({blob:'x'.repeat(1024)}));}else{res.writeHead(200,{'content-type':'application/json'});res.end('not-json-'+TOKEN);}});const port=await listen(server),url=`https://127.0.0.1:${port}/api/gateway/sync`,options={token:TOKEN,pin_sha256:material.pin_sha256};
  await assert.rejects(transport.requestJson(url,options),e=>e.code==='HTTP_302'&&e.status===302);assert.equal(requests,1);mode='large';await assert.rejects(transport.requestJson(url,{...options,maxBytes:128}),e=>e.code==='RESPONSE_TOO_LARGE');mode='invalid';await assert.rejects(transport.requestJson(url,options),e=>e.code==='INVALID_JSON'&&!e.message.includes(TOKEN));
 }finally{if(server)await close(server);await cleanup(dir);}
});
test('PostgreSQL HTTPS listener exposes only gateway routes, preserves a working listener after failed rebind, and gates enrollment on applied state',{skip:!OPENSSL||!process.env.TEST_DATABASE_URL},async()=>{
 const {PostgresDatabase}=require('../postgres-db');process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='isp_tls_'+randomBytes(5).toString('hex');const db=new PostgresDatabase(),dir=await temporary();let stop,busy;
 try{
  await db.initialize();await db.query('CREATE TABLE settings(key text PRIMARY KEY,value text);CREATE TABLE isp_gateways(id uuid PRIMARY KEY,local_node boolean NOT NULL DEFAULT false,revoked boolean NOT NULL DEFAULT false)');await transport.initialize(db);await require('../tools/isp-connection').initialize(db);const central=randomUUID(),gateway=randomUUID();await db.query('INSERT INTO isp_gateways(id,local_node) VALUES($1,true),($2,false)',[central,gateway]);
  const initialIdentity=await transport.identity(dir);await db.query('UPDATE isp_sync_listener_runtime SET payload=$1 WHERE id=1',[JSON.stringify({pin_sha256:initialIdentity.pin_sha256})]);await transport.initialize(db);assert.equal((await db.get('SELECT pin_sha256 FROM isp_sync_identity WHERE id=1')).pin_sha256,initialIdentity.pin_sha256);
  await db.query('UPDATE isp_sync_listener_runtime SET payload=$1 WHERE id=1',[JSON.stringify({pin_sha256:'b'.repeat(64)})]);await transport.initialize(db);assert.equal((await db.get('SELECT pin_sha256 FROM isp_sync_identity WHERE id=1')).pin_sha256,initialIdentity.pin_sha256);
  const probe=net.createServer(),port=await listen(probe);await close(probe);await db.query('UPDATE isp_sync_listener SET enabled=true,port=$1,revision=2 WHERE id=1',[port]);let calls=0;
  stop=transport.start({db,dataDir:dir,httpPort:3080,intervalMs:100,route:async(req,res)=>{calls++;await new Promise(r=>setTimeout(r,30));const chunks=[];for await(const chunk of req)chunks.push(chunk);res.setHeader('content-type','application/json');res.end(JSON.stringify({path:req.url,body:JSON.parse(Buffer.concat(chunks).toString())}));}});
  let runtime=await waitFor(async()=>{const r=await db.get('SELECT * FROM isp_sync_listener_runtime WHERE id=1');return r?.state==='applied'&&r.payload.applied_revision===2?r:null;});
  const bundle=await transport.enrollment(db,{id:gateway},TOKEN);assert.equal(bundle.central_id,central);assert.equal(bundle.gateway_id,gateway);assert.equal(bundle.central_url,`https://127.0.0.1:${port}/api/gateway/sync`);assert.equal(bundle.pin_sha256,runtime.payload.pin_sha256);
  const options={token:TOKEN,pin_sha256:bundle.pin_sha256,body:{preserved:'after async authentication'}};const result=await transport.requestJson(bundle.central_url,options);assert.equal(result.body.preserved,'after async authentication');const before=calls;
  for(const endpoint of ['/admin','/api/admin/me','/api/internal/radius/authorize','/api/gateway/sync%3Fadmin=1'])await assert.rejects(transport.requestJson(`https://127.0.0.1:${port}${endpoint}`,options),e=>e.code==='HTTP_404');assert.equal(calls,before);
  busy=net.createServer();const blockedPort=await listen(busy);await db.query('UPDATE isp_sync_listener SET port=$1,revision=3 WHERE id=1',[blockedPort]);runtime=await waitFor(async()=>{const r=await db.get('SELECT * FROM isp_sync_listener_runtime WHERE id=1');return r?.state==='failed'?r:null;});assert.equal(runtime.payload.actual_port,port);assert.equal(runtime.payload.applied_revision,2);await assert.rejects(transport.enrollment(db,{id:gateway},TOKEN),e=>e.code==='TRANSPORT_NOT_READY');assert.equal((await transport.requestJson(bundle.central_url,options)).path,'/api/gateway/sync');
  await close(busy);busy=null;runtime=await waitFor(async()=>{const r=await db.get('SELECT * FROM isp_sync_listener_runtime WHERE id=1');return r?.state==='applied'&&r.payload.applied_revision===3?r:null;});assert.equal(runtime.payload.actual_port,blockedPort);assert.equal((await transport.enrollment(db,{id:gateway},TOKEN)).central_url,`https://127.0.0.1:${blockedPort}/api/gateway/sync`);
  const loopback=(await transport.addressCandidates(db)).find(a=>a.address==='127.0.0.1');await db.query('INSERT INTO settings(key,value) VALUES($1,$2)',['network_wan_if',loopback.interface]);runtime=await waitFor(async()=>{const r=await db.get('SELECT * FROM isp_sync_listener_runtime WHERE id=1');return r?.state==='failed'&&r.payload.actual_address===null?r:null;});assert.equal(runtime.payload.actual_address,null);
  await db.query('UPDATE isp_sync_listener SET enabled=false,revision=4 WHERE id=1');await waitFor(async()=>{const r=await db.get('SELECT * FROM isp_sync_listener_runtime WHERE id=1');return r?.state==='disabled';});
  assert.equal((await db.get('SELECT pin_sha256 FROM isp_sync_identity WHERE id=1')).pin_sha256,bundle.pin_sha256);await stop();stop=null;
  stop=transport.start({db,dataDir:dir,httpPort:3080,intervalMs:100,route:async()=>{}});await new Promise(r=>setTimeout(r,150));assert.equal((await db.get('SELECT pin_sha256 FROM isp_sync_identity WHERE id=1')).pin_sha256,bundle.pin_sha256);assert.equal((await transport.status(db)).identity.pin_sha256,bundle.pin_sha256);
  const foreignDir=await temporary();try{const foreign=await transport.identity(foreignDir),base=path.join(dir,'isp-sync-tls');await fs.promises.copyFile(path.join(foreignDir,'isp-sync-tls','private-key.pem'),path.join(base,'private-key.pem'));await fs.promises.copyFile(path.join(foreignDir,'isp-sync-tls','certificate.pem'),path.join(base,'certificate.pem'));await db.query("DELETE FROM settings WHERE key='network_wan_if'");await db.query('UPDATE isp_sync_listener SET enabled=true,revision=5 WHERE id=1');runtime=await waitFor(async()=>{const r=await db.get('SELECT * FROM isp_sync_listener_runtime WHERE id=1');return r?.state==='failed'&&r.payload.error_code==='TLS_IDENTITY_MISMATCH'?r:null;});assert.equal(runtime.payload.actual_address,null);assert.equal((await db.get('SELECT pin_sha256 FROM isp_sync_identity WHERE id=1')).pin_sha256,bundle.pin_sha256);assert.equal((await transport.identity(dir)).pin_sha256,foreign.pin_sha256);await fs.promises.writeFile(path.join(base,'private-key.pem'),'corrupt key');await waitFor(async()=>{const r=await db.get('SELECT * FROM isp_sync_listener_runtime WHERE id=1');return r?.payload.error_code==='TLS_IDENTITY_INVALID';});assert.equal((await db.get('SELECT pin_sha256 FROM isp_sync_identity WHERE id=1')).pin_sha256,bundle.pin_sha256);assert.equal(await fs.promises.readFile(path.join(base,'private-key.pem'),'utf8'),'corrupt key');}finally{await cleanup(foreignDir);}
 }finally{if(stop)await stop();if(busy)await close(busy);await db.query('DROP SCHEMA "'+db.schema+'" CASCADE');await db.close();await cleanup(dir);}
});
