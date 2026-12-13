'use strict';
// Native Linux QA only. Run from the staged app checkout with TEST_DATABASE_URL.
// Owns one random schema, one temporary directory and one application child only.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net');
const {spawn}=require('node:child_process'),{randomBytes}=require('node:crypto');
const app=path.resolve(process.env.VENDO_QA_APP_DIR||process.cwd());
const schema='erp_browser_'+randomBytes(8).toString('hex');
const port=3089,serverBase='http://127.0.0.1:'+port;
let child,db,dir,stopping=false,logFd,onuFixture,businessFixture,localProxy;
const localProxyPeers=new Set();
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function cleanup(){
 if(stopping)return;stopping=true;process.stdin.pause();let failed=false;
 if(localProxy){for(const peer of localProxyPeers)peer.destroy();localProxyPeers.clear();if(localProxy.listening)await new Promise(resolve=>localProxy.close(resolve));localProxy=null;}
 if(child&&child.exitCode===null){
  const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');
  const timer=setTimeout(()=>{if(child.exitCode===null)child.kill('SIGKILL');},6500);await exited;clearTimeout(timer);
 }
 if(onuFixture){await onuFixture.close().catch(()=>{failed=true;});onuFixture=null;}
 if(logFd!==undefined){try{fs.closeSync(logFd);}catch{}logFd=undefined;}
 if(db){try{if(!/^erp_browser_[a-f0-9]{16}$/.test(schema))throw Error('Schema scope');await db.query('DROP SCHEMA IF EXISTS "'+schema+'" CASCADE');}catch{failed=true;}finally{await db.close().catch(()=>{failed=true;});}}
 if(dir){const exact=path.resolve(dir);if(path.dirname(exact)!==path.resolve(os.tmpdir())||!path.basename(exact).startsWith('vendo-erp-browser-'))failed=true;else fs.rmSync(exact,{recursive:true,force:true});}
 process.stdout.write(JSON.stringify({stopped:true,cleanup:!failed})+'\n');
 process.exitCode=failed?1:0;
}
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{cleanup().catch(()=>{process.exitCode=1;});});
async function main(){
 const localNative=process.platform==='win32'&&process.env.VENDO_QA_LOCAL_POSTGRES==='1';
 if((process.platform!=='linux'&&!localNative)||!process.env.TEST_DATABASE_URL)throw Error('NATIVE_TEST_DATABASE_REQUIRED');
 if(localNative){const u=new URL(process.env.TEST_DATABASE_URL);if(u.hostname!=='127.0.0.1'||u.port!=='55432'||u.pathname!=='/vendo_erp_local_test')throw Error('ISOLATED_LOCAL_POSTGRES_REQUIRED');}
 if(!fs.existsSync(path.join(app,'server.js'))||!fs.existsSync(path.join(app,'postgres-db.js')))throw Error('STAGED_APP_REQUIRED');
 await new Promise((resolve,reject)=>{const probe=net.createServer();probe.once('error',()=>reject(Error('FIXTURE_PORT_IN_USE')));probe.listen(port,'127.0.0.1',()=>probe.close(resolve));});
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA=schema;
 const {PostgresDatabase}=require(path.join(app,'postgres-db.js'));db=new PostgresDatabase();
 dir=fs.mkdtempSync(path.join(os.tmpdir(),'vendo-erp-browser-'));fs.chmodSync(dir,0o700);
 logFd=fs.openSync(path.join(dir,'server.log'),'wx',0o600);
 const adminPassword='ERP-QA-'+randomBytes(24).toString('base64url');
 child=spawn(process.env.NODE_BINARY||process.execPath,[path.join(app,'server.js')],{
  cwd:app,env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DATA_DIR:dir,BACKUP_DIR:path.join(dir,'backups'),
   ADMIN_PASSWORD:adminPassword,PROVISION_KEY:'ERP-Isolated-Browser-Provision-2026!',
   DATABASE_URL:process.env.TEST_DATABASE_URL,PG_SCHEMA:schema,NETWORK_TELEMETRY_FILE:'-',NETWORK_SAFE_APPLY:'0',DISABLE_SYSTEM_POWER:'1',
   PAYMONGO_SECRET_KEY:'',PAYMONGO_WEBHOOK_SECRET:'',PAYMONGO_RETURN_BASE_URL:'',
   PAYMONGO_PUBLIC_KEY:'',PAYMONGO_ENABLED:'0',ISP_CENTRAL_URL:'',ISP_GATEWAY_TOKEN:'',ISP_GATEWAY_ID:'',ISP_CENTRAL_ID:'',ISP_GATEWAY_PIN:''},stdio:['ignore',logFd,logFd]
 });
 child.on('error',()=>{cleanup().catch(()=>{});});
 let healthy=false;
 for(let i=0;i<240&&!stopping;i++){
  if(child.exitCode!==null)throw Error('FIXTURE_APP_START_FAILED');
  try{const r=await fetch(serverBase+'/health',{signal:AbortSignal.timeout(1500)});if(r.ok){healthy=true;break;}}catch{}
  await sleep(100);
 }
 if(stopping)return;if(!healthy)throw Error('FIXTURE_APP_HEALTH_TIMEOUT');
 async function api(route,body,token,status=200){
  const r=await fetch(serverBase+route,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',origin:serverBase,...token?{authorization:'Bearer '+token}:{}},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(20000)});
  if(r.status!==status)throw Error('FIXTURE_API_STATUS_'+r.status);return r.json();
 }
 const token=(await api('/api/admin/login',{username:'admin',password:adminPassword})).token;
 const branch=(await api('/api/admin/isp/branches',undefined,token)).branches.find(b=>b.code==='MAIN')?.id;if(!branch)throw Error('MAIN_BRANCH_MISSING');
 const plan=(await api('/api/admin/isp/plan-save?branch='+branch,{code:'ERP-QA100',name:'ERP QA Fiber 100',access_kind:'pppoe',monthly_centavos:129900,download_kbps:100000,upload_kbps:20000,enabled:true,expected_revision:0},token)).plan;
 const gateway=await api('/api/admin/isp/gateways?branch='+branch,{name:'ERP QA simulated remote gateway'},token,201);
 if(process.env.VENDO_QA_ONU==='1')onuFixture=await require(path.join(app,'test/fixtures/onu-nbi.cjs')).start({db,api,token,branch,plan,gateway});
 if(process.env.VENDO_QA_BUSINESS==='1')businessFixture=await require(path.join(app,'test/fixtures/erp-business.cjs')).start({api,token,branch,schema,serverBase});
 if(localNative){localProxy=net.createServer(socket=>{const peer=net.connect({host:'127.0.0.1',port});localProxyPeers.add(socket);localProxyPeers.add(peer);socket.on('close',()=>localProxyPeers.delete(socket));peer.on('close',()=>localProxyPeers.delete(peer));socket.on('error',()=>peer.destroy());peer.on('error',()=>socket.destroy());socket.pipe(peer);peer.pipe(socket);});await new Promise((resolve,reject)=>{localProxy.once('error',reject);localProxy.listen(13089,'127.0.0.1',resolve);});}
 const metadata=path.join(dir,'connection.json');
 fs.writeFileSync(metadata,JSON.stringify({base:'http://127.0.0.1:13089',server_base:serverBase,token,branch,plan_id:plan.id,gateway_id:gateway.id,gateway_token:gateway.token,assignee:'admin',...(onuFixture?onuFixture.metadata:{}),...(businessFixture?businessFixture.metadata:{})},null,2),{flag:'wx',mode:0o600});
 process.stdout.write(JSON.stringify({metadata,pid:process.pid,schema})+'\n');
 child.once('exit',()=>{if(!stopping)cleanup().catch(()=>{});});
 process.stdin.setEncoding('utf8');process.stdin.on('data',value=>{if(value.trim()==='stop')cleanup().catch(()=>{process.exitCode=1;});});
 // The live child and this timer keep the fixture available until an explicit signal.
 const keep=setInterval(()=>{},30000);keep.unref();
}
main().catch(async error=>{process.stderr.write(JSON.stringify({error:/^[A-Z0-9_]+$/.test(error.message)?error.message:'FIXTURE_FAILED'})+'\n');await cleanup();process.exitCode=1;});
