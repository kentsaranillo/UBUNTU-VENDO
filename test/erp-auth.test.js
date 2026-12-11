'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),vm=require('node:vm'),{spawn}=require('node:child_process'),{randomBytes}=require('node:crypto');
const root=path.resolve(__dirname,'..'),source=fs.readFileSync(path.join(root,'public/admin.js'),'utf8');

test('admin ERP return accepts one fixed destination and preserves valid denied sessions',()=>{
 const requested=source.split('\n').find(line=>line.startsWith('function requestedErpReturn('));
 const complete=source.split('\n').find(line=>line.startsWith('function completeErpReturn('));
 assert.ok(requested&&complete);const redirects=[],messages=[],history=[];
 const context=vm.createContext({URLSearchParams,admin:{token:'existing-valid-session',currentUser:{modules:['isp']}},erpReturnPending:true,erpReturnDenied:'',location:{hash:'#overview',replace:value=>redirects.push(value)},history:{replaceState:(_a,_b,value)=>history.push(value)},notice:message=>messages.push(message)});
 vm.runInContext(requested+'\n'+complete,context);
 for(const query of ['?return=isp','?return=erp','?x=1&return=erp'])assert.equal(context.requestedErpReturn(query),true);
 for(const query of ['','?return=/erp','?return=//external.test','?return=https://external.test','?return=ERP','?return=erp&return=erp','?return=erp&return=other','?return=isp&return=erp','?return=isp&return=isp'])assert.equal(context.requestedErpReturn(query),false,query);
 assert.equal(context.completeErpReturn(),true);assert.deepEqual(redirects,['/isp']);
 context.erpReturnPending=true;context.admin.currentUser={modules:['overview'],role:'seller'};assert.equal(context.completeErpReturn(),false);assert.equal(context.admin.token,'existing-valid-session');assert.deepEqual(redirects,['/isp']);assert.equal(history.at(-1),'/admin#overview');assert.match(messages.at(-1),/does not have access to ISP workspace/);
});

test('cross-tab token changes hide old admin data before validation and never delete the new login token',async()=>{
 const code=source.split('\n').find(line=>line.startsWith("window.addEventListener('storage'"));assert.ok(code);
 let listener,release,shown=0;const storage=new Map([['vendo_admin_token','new-user-token']]);
 const admin={token:'old-user-token',currentUser:{username:'old'},data:{private:'old'},sessions:[{id:1}]};
 const localStorage={getItem:key=>storage.get(key)||null};
 const context=vm.createContext({admin,localStorage,window:{addEventListener:(_event,fn)=>listener=fn},showLogin:clear=>{assert.equal(clear,false);admin.token='';admin.currentUser=null;},showApp:()=>shown++,refresh:async()=>{await new Promise(resolve=>release=resolve);admin.currentUser={username:'new',modules:['isp']};return true;}});
 vm.runInContext(code,context);listener({storageArea:localStorage,key:'vendo_admin_token'});
 assert.equal(shown,0);assert.equal(admin.data,null);assert.equal(admin.sessions.length,0);assert.equal(admin.token,'new-user-token');assert.equal(storage.get('vendo_admin_token'),'new-user-token');release();await new Promise(resolve=>setImmediate(resolve));assert.equal(shown,1);
 storage.delete('vendo_admin_token');listener({storageArea:localStorage,key:'vendo_admin_token'});assert.equal(admin.token,'');assert.equal(admin.currentUser,null);assert.equal(shown,1);
});

test('ERP public shell shares the existing HTTP bearer session, module and branch enforcement',{skip:!process.env.TEST_DATABASE_URL,timeout:90000},async()=>{
 const schema='erp_auth_'+randomBytes(5).toString('hex');process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA=schema;
 const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'erp-auth-'));
 const reservation=http.createServer();const port=await new Promise(resolve=>reservation.listen(0,'127.0.0.1',()=>resolve(reservation.address().port)));await new Promise(resolve=>reservation.close(resolve));
 const base='http://127.0.0.1:'+port,password='ERP-QA-Admin-2026!';let child,token,log='';
 const call=async(route,{body,auth=token,status=200,referer='/erp'}={})=>{const response=await fetch(base+route,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',origin:base,referer:base+referer,...(auth?{authorization:'Bearer '+auth}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});const data=await response.json();assert.equal(response.status,status,route+': '+JSON.stringify(data));return data;};
 const raw=route=>new Promise((resolve,reject)=>{const request=http.get({host:'127.0.0.1',port,path:route},response=>{const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>resolve({status:response.statusCode,body:Buffer.concat(chunks).toString(),headers:response.headers}));});request.on('error',reject);});
 try{
  child=spawn(process.env.NODE_BINARY||process.execPath,[path.join(root,'server.js')],{cwd:root,env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DATA_DIR:dir,BACKUP_DIR:path.join(dir,'backups'),ADMIN_PASSWORD:password,PROVISION_KEY:'ERP-QA-Provision-2026!',NETWORK_SAFE_APPLY:'0',NETWORK_TELEMETRY_FILE:'-',DISABLE_SYSTEM_POWER:'1'},stdio:['ignore','pipe','pipe']});child.stdout.on('data',data=>log+=data);child.stderr.on('data',data=>log+=data);
  let ready=false;for(let i=0;i<200;i++){if(child.exitCode!==null)throw Error('Fixture server exited: '+log);try{if((await fetch(base+'/health')).ok){ready=true;break;}}catch{}await new Promise(resolve=>setTimeout(resolve,50));}assert.equal(ready,true,'Isolated ERP HTTP fixture starts');await db.initialize();
  for(const url of ['/isp','/isp/','/erp','/erp/']){const response=await raw(url);assert.equal(response.status,200);assert.match(response.headers['content-type'],/text\/html/);assert.equal(response.body,fs.readFileSync(path.join(root,'erp/index.html'),'utf8'));}
  for(const [url,file,type]of [['/isp/assets/app.js','app.js','javascript'],['/isp/assets/style.css','style.css','text/css'],['/erp/assets/app.js','app.js','javascript'],['/erp/assets/style.css','style.css','text/css'],['/isp/assets/tools.js','../public/isp-platform.js','javascript'],['/isp/assets/tools-base.css','../public/isp-platform.css','text/css'],['/isp/assets/tools.css','tools.css','text/css']]){const response=await raw(url);assert.equal(response.status,200);assert.ok(response.headers['content-type'].includes(type));assert.equal(response.body,fs.readFileSync(path.join(root,'erp',file),'utf8'));}
  for(const url of ['/isp/server.js','/isp/assets/../server.js','/isp/%2e%2e/server.js','/%69sp/assets/%2e%2e/server.js','/isp/assets/%00app.js','/isp/assets/app.js/extra','/erp/server.js','/erp/assets/server.js','/erp/assets/../server.js','/erp/assets/%2e%2e/%2e%2e/server.js','/erp/assets/%2e%2e%2f%2e%2e%2fserver.js','/erp/assets/app.js/extra','/erp/assets/%5c..%5cserver.js','/erp/assets/%00app.js','/erp/assets/%252e%252e/server.js','/erp/%2e%2e/server.js','/erp/assets/%2E%2E/%2E%2E/server.js','/%65rp/assets/%2e%2e/%2e%2e/server.js','/erp/api/admin/me']){const response=await raw(url);assert.equal(response.status,404,url);assert.doesNotMatch(response.body,/passwordRecord|DATABASE_URL|PROVISION_KEY/);}
  const login=await call('/api/admin/login',{body:{username:'admin',password},auth:''});token=login.token;assert.ok(token);assert.ok(login.user.modules.includes('isp'));
  const count=(await db.get('SELECT count(*) n FROM admin_sessions')).n;
  const adminMe=await call('/api/admin/me',{referer:'/admin'}),erpMe=await call('/api/admin/me',{referer:'/erp/'});assert.equal(adminMe.user.id,erpMe.user.id);assert.equal(adminMe.user.username,erpMe.user.username);assert.equal((await db.get('SELECT count(*) n FROM admin_sessions')).n,count,'ERP validation creates no second auth/session');
  const branch=(await call('/api/admin/isp/branches')).branches[0].id;
  const second=(await call('/api/admin/isp/branches',{body:{code:'ERP-OTHER',name:'Other ERP branch',area:'QA'},status:201})).id;
  const users={};for(const role of ['technician','viewer','seller']){const username='erp.'+role,userPassword='ERP-QA-'+role+'-2026!';const created=await call('/api/admin/users',{body:{username,password:userPassword,role},status:201});const signed=await call('/api/admin/login',{body:{username,password:userPassword},auth:''});users[role]={...created,token:signed.token,user:signed.user};}
  for(const role of ['technician','viewer']){const user=users[role];assert.ok(user.user.modules.includes('isp'));assert.deepEqual((await call('/api/admin/isp/branches',{auth:user.token})).branches,[]);await call('/api/admin/isp/scopes?branch='+branch,{body:{user_id:user.id,allowed:true},status:201});const scoped=await call('/api/admin/isp/branches',{auth:user.token});assert.deepEqual(scoped.branches.map(b=>b.id),[branch]);await call('/api/admin/isp/snapshot?branch='+branch,{auth:user.token});await call('/api/admin/isp/snapshot?branch='+second,{auth:user.token,status:403});await call('/api/admin/isp/plan-save?branch='+branch,{body:{name:'Forbidden ERP plan'},auth:user.token,status:403});}
  assert.equal(users.viewer.user.read_only,true);assert.equal(users.seller.user.modules.includes('isp'),false);await call('/api/admin/me',{auth:users.seller.token});await call('/api/admin/isp/branches',{auth:users.seller.token,status:403});
  await call('/api/admin/logout',{body:{},referer:'/erp/'});await call('/api/admin/me',{auth:token,status:401,referer:'/admin'});await call('/api/admin/isp/branches',{auth:token,status:401});await call('/api/admin/me',{auth:users.technician.token});
  await call('/api/admin/me',{auth:'',status:401});
 }finally{
  if(child&&child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>{child.once('exit',resolve);setTimeout(()=>{if(child.exitCode===null)child.kill('SIGKILL');resolve();},6500).unref();});}
  await db.query('DROP SCHEMA IF EXISTS "'+schema+'" CASCADE');await db.close();fs.rmSync(dir,{recursive:true,force:true});
 }
});
