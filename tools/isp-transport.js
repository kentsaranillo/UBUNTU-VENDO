'use strict';

const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const http=require('node:http'),https=require('node:https'),tls=require('node:tls'),net=require('node:net');
const {X509Certificate,createPrivateKey,createHash,randomUUID}=require('node:crypto');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const exec=promisify(execFile),MAX_BYTES=4*1024*1024,identityJobs=new Map();
const PATHS=new Set(['/api/gateway/sync','/api/gateway/identity','/api/gateway/radius/authorize','/api/gateway/radius/commit']);
function error(code,message,status){return Object.assign(Error(message),{code,...(status?{status}:{})});}
const raise=(code,message,status)=>{throw error(code,message,status);};
function normalizePin(value){const pin=String(value??'').replaceAll(':','').toLowerCase();if(!/^[a-f0-9]{64}$/.test(pin))raise('TLS_PIN_INVALID','Use a SHA-256 certificate fingerprint',400);return pin;}
function parsed(value){let u;try{u=new URL(value);}catch{raise('URL_INVALID','Enter a valid gateway URL',400);}if(u.username||u.password||u.hash||u.search)raise('URL_INVALID','Gateway URLs cannot contain credentials, query or fragment',400);if(u.protocol!=='https:'&&!(u.protocol==='http:'&&['127.0.0.1','[::1]','localhost'].includes(u.hostname)))raise('TLS_REQUIRED','Remote gateway synchronization requires HTTPS',400);return u;}
function destination(value){const u=parsed(value);if(u.pathname!=='/api/gateway/sync')raise('URL_INVALID','The gateway URL must end in /api/gateway/sync',400);return u.href;}
function certificateInfo(cert,clock=Date.now()){
 const from=Date.parse(cert.validFrom),to=Date.parse(cert.validTo);
 if(!Number.isFinite(from)||!Number.isFinite(to))raise('TLS_CERT_INVALID','The gateway certificate has invalid dates');
 if(clock<from)raise('TLS_CERT_NOT_YET_VALID','The gateway certificate is not valid yet');
 if(clock>=to)raise('TLS_CERT_EXPIRED','The gateway certificate has expired');
 return {pin_sha256:createHash('sha256').update(cert.raw).digest('hex'),certificate_expires_at:new Date(to).toISOString()};
}
function transportError(e){
 if(e?.transport_safe)return e;
 const code=String(e?.code||'');
 if(code==='ERR_TLS_CERT_ALTNAME_INVALID')return error('TLS_IDENTITY_MISMATCH','The gateway certificate does not match its address');
 if(['CERT_HAS_EXPIRED','CERT_NOT_YET_VALID'].includes(code))return error(code==='CERT_HAS_EXPIRED'?'TLS_CERT_EXPIRED':'TLS_CERT_NOT_YET_VALID','The gateway certificate is outside its validity period');
 if(/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(code))return error('TLS_UNTRUSTED','The gateway certificate is not trusted');
 if(['ETIMEDOUT','ERR_SOCKET_CONNECTION_TIMEOUT'].includes(code))return error('TRANSPORT_TIMEOUT','The gateway request timed out');
 return error('CONNECT_FAILED','The gateway connection failed');
}
function safe(e){e.transport_safe=true;return e;}
function pinnedAgent(hostname,pin,timeout){
 const agent=new https.Agent({keepAlive:false,maxSockets:1,maxCachedSessions:0});
 agent.createConnection=(options,callback)=>{
  let delivered=false;
  const socket=tls.connect({...options,rejectUnauthorized:false,minVersion:'TLSv1.2',servername:net.isIP(hostname)?undefined:hostname});
  const timer=setTimeout(()=>finish(safe(error('TRANSPORT_TIMEOUT','The gateway TLS handshake timed out'))),timeout);timer.unref();
  function finish(problem){if(delivered)return;delivered=true;clearTimeout(timer);if(problem){callback(problem);socket.destroy();}else callback(null,socket);}
  socket.once('error',e=>finish(transportError(e)));
  socket.once('secureConnect',()=>{try{const cert=socket.getPeerX509Certificate();if(!cert)throw safe(error('TLS_CERT_INVALID','The gateway did not provide a certificate'));const info=certificateInfo(cert);if(info.pin_sha256!==pin)throw safe(error('TLS_PIN_MISMATCH','The gateway certificate fingerprint does not match'));finish();}catch(e){finish(safe(e));}});
  // Returning the TLSSocket here would let https.Agent attach the queued HTTP
  // request immediately. Deliver it ONLY after secureConnect + pin validation.
  return undefined;
 };
 return agent;
}
async function requestJson(value,{token,pin_sha256,body={},timeout=8000,maxBytes=MAX_BYTES}={}){
 const url=parsed(value),pin=pin_sha256?normalizePin(pin_sha256):null;
 if(pin&&url.protocol!=='https:')raise('TLS_REQUIRED','Certificate pinning requires HTTPS',400);
 if(!Number.isInteger(timeout)||timeout<50||timeout>30000||!Number.isInteger(maxBytes)||maxBytes<1||maxBytes>MAX_BYTES)raise('REQUEST_INVALID','Invalid gateway request limits',400);
 if(token!==undefined&&(typeof token!=='string'||! /^[\x21-\x7e]{32,256}$/.test(token)))raise('TOKEN_INVALID','Invalid gateway credential',400);
 let payload;try{payload=Buffer.from(JSON.stringify(body));}catch{raise('REQUEST_INVALID','The gateway request must be JSON',400);}if(payload.length>maxBytes)raise('REQUEST_TOO_LARGE','The gateway request is too large',400);
 const hostname=url.hostname.replace(/^\[|\]$/g,''),agent=url.protocol==='https:'?(pin?pinnedAgent(hostname,pin,timeout):new https.Agent({keepAlive:false,maxSockets:1,maxCachedSessions:0,minVersion:'TLSv1.2',rejectUnauthorized:true})):new http.Agent({keepAlive:false,maxSockets:1});
 return new Promise((resolve,reject)=>{
  let done=false,req;
  const timer=setTimeout(()=>finish(safe(error('TRANSPORT_TIMEOUT','The gateway request timed out'))),timeout);timer.unref();
  function finish(problem,value){if(done)return;done=true;clearTimeout(timer);if(problem)req?.destroy();agent.destroy();problem?reject(transportError(problem)):resolve(value);}
  try{
   const options={protocol:url.protocol,hostname,port:url.port||undefined,path:url.pathname,method:'POST',agent,maxHeaderSize:16384,headers:{accept:'application/json','content-type':'application/json','content-length':payload.length,connection:'close',...(token?{authorization:'Bearer '+token}:{})}};
   // 'localhost' HTTP is explicitly loopback-only even if a host resolver is
   // misconfigured. Remote HTTP is rejected before a socket is constructed.
   if(url.protocol==='http:'&&hostname==='localhost')options.lookup=(_host,_opts,callback)=>callback(null,'127.0.0.1',4);
   req=(url.protocol==='https:'?https:http).request(options,res=>{
    if(res.statusCode<200||res.statusCode>=300){finish(safe(error('HTTP_'+res.statusCode,'Gateway transport returned HTTP '+res.statusCode,res.statusCode)));res.destroy();return;}
    const length=Number(res.headers['content-length']);if(Number.isFinite(length)&&length>maxBytes){finish(safe(error('RESPONSE_TOO_LARGE','The gateway response is too large')));res.destroy();return;}
    const chunks=[];let size=0;
    res.on('data',chunk=>{size+=chunk.length;if(size>maxBytes){finish(safe(error('RESPONSE_TOO_LARGE','The gateway response is too large')));res.destroy();}else chunks.push(chunk);});
    res.once('error',e=>finish(e));res.once('aborted',()=>finish(safe(error('RESPONSE_TRUNCATED','The gateway response was incomplete'))));
    res.once('end',()=>{if(done)return;try{const result=JSON.parse(Buffer.concat(chunks).toString('utf8'));finish(null,result);}catch{finish(safe(error('INVALID_JSON','The gateway returned invalid JSON')));}});
   });
   req.once('error',e=>finish(e));req.end(payload);
  }catch(e){finish(e);}
 });
}
async function readIdentity(dir){
 const keyFile=path.join(dir,'private-key.pem'),certFile=path.join(dir,'certificate.pem');
 const existing=await Promise.all([keyFile,certFile].map(async file=>{try{const s=await fs.promises.lstat(file);if(!s.isFile()||s.isSymbolicLink()||s.size>65536)raise('TLS_IDENTITY_INVALID','The gateway TLS identity is invalid');return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}));
 await Promise.all([keyFile,certFile].filter((_file,index)=>existing[index]).map(file=>fs.promises.chmod(file,0o600)));
 if(existing[0]!==existing[1])raise('TLS_IDENTITY_INCOMPLETE','The gateway TLS identity is incomplete; restore its key and certificate together');
 if(!existing[0])return null;
 try{const [privateKey,certificate]=await Promise.all([fs.promises.readFile(keyFile),fs.promises.readFile(certFile)]),cert=new X509Certificate(certificate);if(!cert.checkPrivateKey(createPrivateKey(privateKey)))raise('TLS_IDENTITY_INVALID','The gateway certificate and private key do not match');const info=certificateInfo(cert);return {key:privateKey,cert:certificate,...info};}
 catch(e){if(/^TLS_/.test(e.code||''))throw e;raise('TLS_IDENTITY_INVALID','The gateway TLS identity is invalid');}
}
async function identity(dataDir){
 const dir=path.join(path.resolve(dataDir),'isp-sync-tls');
 if(identityJobs.has(dir))return identityJobs.get(dir);
 const job=(async()=>{
  await fs.promises.mkdir(dir,{recursive:true,mode:0o700});const s=await fs.promises.lstat(dir);if(!s.isDirectory()||s.isSymbolicLink())raise('TLS_IDENTITY_INVALID','The gateway TLS identity directory is invalid');await fs.promises.chmod(dir,0o700);
  const old=await readIdentity(dir);if(old)return old;
  const lock=path.join(dir,'.identity.lock');let owned=false,temp;
  try{
   try{const handle=await fs.promises.open(lock,'wx',0o600);await handle.close();owned=true;}catch(e){if(e.code==='EEXIST')raise('TLS_IDENTITY_BUSY','Gateway TLS identity generation is already in progress');throw e;}
   const found=await readIdentity(dir);if(found)return found;
   temp=await fs.promises.mkdtemp(path.join(dir,'.generate-'));await fs.promises.chmod(temp,0o700);
   const privateKey=path.join(temp,'private-key.pem'),certificate=path.join(temp,'certificate.pem');
   try{await exec(process.env.OPENSSL_BINARY||'openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-sha256','-nodes','-days','3650','-subj','/CN=VendoOS-Private-Gateway-'+randomUUID(),'-addext','subjectAltName=DNS:vendoos-private-gateway.invalid','-keyout',privateKey,'-out',certificate],{timeout:10000,maxBuffer:1024*1024,windowsHide:true});}catch{raise('TLS_GENERATION_FAILED','The gateway TLS identity could not be generated; OpenSSL is required');}
   await Promise.all([privateKey,certificate].map(file=>fs.promises.chmod(file,0o600)));
   // Exclusive links prevent overwriting an identity another administrator
   // restored while generation was in progress. An interrupted partial pair
   // is deliberately an error, never an excuse to silently change the pin.
   await fs.promises.link(privateKey,path.join(dir,'private-key.pem'));await fs.promises.link(certificate,path.join(dir,'certificate.pem'));
   return await readIdentity(dir);
  }finally{
   if(temp&&path.dirname(temp)===dir&&path.basename(temp).startsWith('.generate-'))await fs.promises.rm(temp,{recursive:true,force:true});
   if(owned)await fs.promises.unlink(lock).catch(()=>{});
  }
 })();identityJobs.set(dir,job);try{return await job;}finally{identityJobs.delete(dir);}
}
function privateAddress(address){if(address==='::1')return true;if(!net.isIPv4(address))return false;const [a,b]=address.split('.').map(Number);return a===127||a===10||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127;}
async function addressCandidates(db,interfaces=os.networkInterfaces()){
 const rows=await db.all("SELECT key,value FROM settings WHERE key IN ('network_wan_if','multi_wan_config')"),values=Object.fromEntries(rows.map(r=>[r.key,r.value])),wan=new Set();
 if(values.network_wan_if)wan.add(values.network_wan_if);
 if(values.multi_wan_config){let config;try{config=JSON.parse(values.multi_wan_config);}catch{raise('NETWORK_CONFIG_INVALID','WAN settings could not be read safely');}if(!Array.isArray(config))raise('NETWORK_CONFIG_INVALID','WAN settings could not be read safely');for(const row of config)for(const key of ['interface','source_interface','parent_interface','parent_if','physical_interface'])if(typeof row?.[key]==='string'&&row[key])wan.add(row[key]);}
 const result=[];
 for(const [name,list]of Object.entries(interfaces)){
  if([...wan].some(w=>name===w||name.startsWith(w+'.')||w.startsWith(name+'.')))continue;
  for(const row of list||[])if(privateAddress(row.address))result.push({address:row.address,interface:name});
 }
 const compare=(a,b)=>a<b?-1:a>b?1:0;
 return result.sort((a,b)=>compare(a.interface,b.interface)||net.isIP(a.address)-net.isIP(b.address)||compare(a.address,b.address)).filter((row,index,all)=>all.findIndex(v=>v.address===row.address)===index);
}
async function initialize(db){await db.query(`
 CREATE TABLE IF NOT EXISTS isp_sync_listener(id integer PRIMARY KEY CHECK(id=1),enabled boolean NOT NULL DEFAULT false,listen_address text NOT NULL DEFAULT '127.0.0.1',port integer NOT NULL DEFAULT 3443,revision bigint NOT NULL DEFAULT 1,updated_at timestamptz NOT NULL DEFAULT now());
 INSERT INTO isp_sync_listener(id) VALUES(1) ON CONFLICT DO NOTHING;
 CREATE TABLE IF NOT EXISTS isp_sync_listener_runtime(id integer PRIMARY KEY CHECK(id=1),state text NOT NULL,payload jsonb NOT NULL DEFAULT '{}',sampled_at timestamptz NOT NULL DEFAULT now());
 INSERT INTO isp_sync_listener_runtime(id,state) VALUES(1,'disabled') ON CONFLICT DO NOTHING;
 CREATE TABLE IF NOT EXISTS isp_sync_identity(id integer PRIMARY KEY CHECK(id=1),pin_sha256 text NOT NULL CHECK(pin_sha256 ~ '^[a-f0-9]{64}$'),created_at timestamptz NOT NULL DEFAULT now());
 INSERT INTO isp_sync_identity(id,pin_sha256) SELECT 1,lower(replace(payload->>'pin_sha256',':','')) FROM isp_sync_listener_runtime WHERE id=1 AND lower(replace(payload->>'pin_sha256',':','')) ~ '^[a-f0-9]{64}$' ON CONFLICT(id) DO NOTHING;
`);}
async function rememberIdentity(db,pin){
 const normalized=normalizePin(pin);
 return db.transaction(async()=>{
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-sync-identity:'+(db.schema||'public')]);
  await db.query('INSERT INTO isp_sync_identity(id,pin_sha256) VALUES(1,$1) ON CONFLICT(id) DO NOTHING',[normalized]);
  const known=await db.get('SELECT * FROM isp_sync_identity WHERE id=1 FOR UPDATE');
  if(known.pin_sha256!==normalized)raise('TLS_IDENTITY_MISMATCH','The gateway TLS files do not match the saved central identity; restore the original key and certificate');
  return known;
 });
}
async function status(db){const [config,runtime,addresses,identity]=await Promise.all([db.get('SELECT * FROM isp_sync_listener WHERE id=1'),db.get('SELECT * FROM isp_sync_listener_runtime WHERE id=1'),addressCandidates(db),db.get('SELECT pin_sha256,created_at FROM isp_sync_identity WHERE id=1')]);return {config,runtime,addresses,identity:identity||null};}
async function handle({db,json,readBody},req,res,method,routeName,_branch,user){
 if(!['transport','transport-config'].includes(routeName))return false;
 if(!['owner','admin'].includes(user.role))raise('FORBIDDEN','Only administrators can manage gateway transport',403);
 if(method==='GET'&&routeName==='transport'){json(res,200,await status(db));return true;}
 if(method!=='POST'||routeName!=='transport-config')raise('METHOD_NOT_ALLOWED','Use the gateway transport settings operation',405);
 const b=await readBody(req);if(!b||typeof b!=='object'||Array.isArray(b)||typeof b.enabled!=='boolean'||!privateAddress(b.listen_address)||!Number.isInteger(b.port)||b.port<1024||b.port>65535||b.port===Number(process.env.PORT||3080))raise('CONFIG_INVALID','Use an assigned private address and a dedicated port 1024–65535',400);
 if(!Number.isSafeInteger(b.expected_revision)||b.expected_revision<1)raise('CONFIG_CHANGED','Reload the current gateway transport settings before saving',409);
 if(b.enabled&&!(await addressCandidates(db)).some(a=>a.address===b.listen_address))raise('ADDRESS_UNAVAILABLE','Choose an assigned private LAN, VPN or loopback address; WAN interfaces cannot host gateway transport',400);
 const config=await db.transaction(async()=>{const row=await db.get('UPDATE isp_sync_listener SET enabled=$1,listen_address=$2,port=$3,revision=revision+1,updated_at=now() WHERE id=1 AND revision=$4::bigint RETURNING *',[b.enabled,b.listen_address,b.port,b.expected_revision]);if(!row)raise('CONFIG_CHANGED','Gateway transport settings changed. Reload before saving.',409);await db.query("UPDATE isp_sync_listener_runtime SET state='desired',payload=payload||jsonb_build_object('desired_revision',$1::bigint),sampled_at=now() WHERE id=1",[row.revision]);if(_branch&&user.username)await db.query("INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,'transport.config_saved','1')",[_branch,user.username]);return row;});json(res,200,{saved:true,state:'desired',config});return true;
}
function centralUrl(address,port){return `https://${address.includes(':')?'['+address+']':address}:${port}/api/gateway/sync`;}
async function enrollment(db,gateway,token){
 if(await require('./isp-connection').isEdge(db))raise('NOT_CENTRAL','Only the central server can issue gateway enrollment bundles',409);
 if(!gateway?.id||typeof token!=='string'||! /^[\x21-\x7e]{32,256}$/.test(token))raise('BUNDLE_INVALID','A gateway credential is required',400);
 const config=await db.get('SELECT * FROM isp_sync_listener WHERE id=1'),runtime=await db.get('SELECT * FROM isp_sync_listener_runtime WHERE id=1'),canonical=await db.get('SELECT pin_sha256 FROM isp_sync_identity WHERE id=1'),p=runtime?.payload;
 if(!config?.enabled||runtime?.state!=='applied'||p?.applied_revision!==config.revision||p.actual_address!==config.listen_address||p.actual_port!==config.port||Date.now()-Date.parse(runtime.sampled_at)>15000||!p.pin_sha256||canonical?.pin_sha256!==p.pin_sha256)raise('TRANSPORT_NOT_READY','Apply the private HTTPS listener with its saved central identity before creating an enrollment bundle',409);
 const local=await db.get('SELECT id FROM isp_gateways WHERE local_node'),node=await db.get('SELECT id FROM isp_gateways WHERE id=$1 AND NOT revoked',[gateway.id]);if(!local||!node)raise('GATEWAY_UNAVAILABLE','The gateway enrollment is not available',404);
 return {schema:1,central_id:local.id,gateway_id:node.id,central_url:centralUrl(p.actual_address,p.actual_port),pin_sha256:normalizePin(p.pin_sha256),token};
}
function start({db,dataDir,route,httpPort=Number(process.env.PORT||3080),intervalMs=5000}){
 let current=null,busy=null,stopped=false;
 const snapshot=()=>current?{applied_revision:current.revision,actual_address:current.address,actual_port:current.port,pin_sha256:current.pin,certificate_expires_at:current.expiry,central_url:centralUrl(current.address,current.port)}:{applied_revision:0,actual_address:null,actual_port:null,pin_sha256:null,central_url:null};
 const runtime=(state,payload={})=>db.query('INSERT INTO isp_sync_listener_runtime(id,state,payload,sampled_at) VALUES(1,$1,$2,now()) ON CONFLICT(id) DO UPDATE SET state=excluded.state,payload=excluded.payload,sampled_at=now()',[state,JSON.stringify({...snapshot(),...payload})]);
 async function close(listener){if(!listener)return;await new Promise(resolve=>{const timer=setTimeout(()=>{for(const socket of listener.sockets)socket.destroy();resolve();},2000);timer.unref();listener.server.close(()=>{clearTimeout(timer);resolve();});listener.server.closeIdleConnections?.();});}
 async function listen(config,identity){
  const sockets=new Set(),server=https.createServer({key:identity.key,cert:identity.cert,minVersion:'TLSv1.2',handshakeTimeout:8000,maxHeaderSize:16384},(req,res)=>{
   res.setHeader('cache-control','no-store');res.setHeader('x-content-type-options','nosniff');
   const reply=(code,message)=>{if(!res.headersSent){res.writeHead(code,{'content-type':'application/json'});res.end(JSON.stringify({error:message}));}else res.destroy();};
   if(req.method!=='POST'||!PATHS.has(req.url))return reply(404,'Not found');
   if(Number(req.headers['content-length'])>MAX_BYTES)return reply(413,'Request too large');
   const originalEmit=req.emit;let received=0,oversized=false;
   req.emit=function(event,...args){
    if(event==='data'){if(oversized)return false;received+=args[0]?.length||0;if(received>MAX_BYTES){oversized=true;req.pause();res.once('finish',()=>req.destroy(error('REQUEST_TOO_LARGE','Request too large',413)));reply(413,'Request too large');return false;}}
    return originalEmit.call(this,event,...args);
   };
   const rejected=e=>reply(Number.isInteger(e?.status)&&e.status>=400&&e.status<500?e.status:500,Number.isInteger(e?.status)&&e.status>=400&&e.status<500?e.message:'Gateway request failed');
   // Do not attach a data listener here: that would start flowing the body
   // while the shared route is still awaiting database authentication. The
   // shared bounded JSON reader owns stream consumption and chunk limits.
   try{Promise.resolve(route(req,res)).catch(rejected);}catch(e){rejected(e);}
  });
  server.maxConnections=256;server.requestTimeout=12000;server.headersTimeout=8000;server.keepAliveTimeout=1000;server.maxRequestsPerSocket=10;
  server.on('connection',socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket));});
  server.on('tlsClientError',()=>{});server.on('clientError',(_error,socket)=>socket.destroy());
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(config.port,config.listen_address,()=>{server.off('error',reject);resolve();});});
  server.on('error',()=>{});
  return {server,sockets,address:config.listen_address,port:config.port,revision:config.revision,pin:identity.pin_sha256,expiry:identity.certificate_expires_at};
 }
 async function apply(){
  const config=await db.get('SELECT * FROM isp_sync_listener WHERE id=1');if(!config||stopped)return;
  if(!config.enabled){const old=current;current=null;await close(old);await runtime('disabled',{desired_revision:config.revision});return;}
  const addresses=await addressCandidates(db);
  if(current&&!addresses.some(a=>a.address===current.address)){const old=current;current=null;await close(old);}
  if(!privateAddress(config.listen_address)||!addresses.some(a=>a.address===config.listen_address)||!Number.isInteger(config.port)||config.port<1024||config.port>65535||config.port===httpPort)raise('ADDRESS_UNAVAILABLE','The desired listener is not an assigned private non-WAN address with a dedicated port');
  if(current&&Date.parse(current.expiry)<=Date.now())raise('TLS_CERT_EXPIRED','The gateway certificate has expired');
  if(current&&current.revision===config.revision){await runtime('applied',{desired_revision:config.revision});return;}
  await runtime('applying',{desired_revision:config.revision});const material=await identity(dataDir);await rememberIdentity(db,material.pin_sha256);if(stopped)return;
  if(current&&current.address===config.listen_address&&current.port===config.port){
   if(current.pin!==material.pin_sha256)current.server.setSecureContext({key:material.key,cert:material.cert,minVersion:'TLSv1.2'});
   current={...current,revision:config.revision,pin:material.pin_sha256,expiry:material.certificate_expires_at};
  }else {const candidate=await listen(config,material),old=current;current=candidate;await close(old);}
  await runtime('applied',{desired_revision:config.revision});
 }
 const tick=()=>{if(busy||stopped)return busy;busy=apply().catch(async e=>{const code=/^TLS_|^ADDRESS_|^NETWORK_/.test(e.code||'')?e.code:e.code==='EADDRINUSE'?'LISTENER_IN_USE':'LISTENER_FAILED';try{await runtime('failed',{error:code==='LISTENER_IN_USE'?'The desired HTTPS address and port are already in use':/^TLS_/.test(code)?e.message:'The private HTTPS listener could not apply its saved configuration',error_code:code});}catch{}}).finally(()=>{busy=null;});return busy;};
 const timer=setInterval(tick,intervalMs);timer.unref();tick();
 return async()=>{stopped=true;clearInterval(timer);if(busy)await busy;const old=current;current=null;await close(old);};
}

module.exports={initialize,destination,requestJson,identity,rememberIdentity,certificateInfo,normalizePin,addressCandidates,privateAddress,status,enrollment,handle,start};
