'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {spawn}=require('node:child_process'),{randomUUID,randomBytes}=require('node:crypto');

test('real HTTP device management uses cached OLT reads and a scoped durable GenieACS task',{skip:!process.env.TEST_DATABASE_URL,timeout:90000},async()=>{
 const schema='device_http_'+randomBytes(5).toString('hex');
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA=schema;
 const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase();
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'isp-device-http-')),root=path.resolve(__dirname,'..');
 const adminPassword='Devices-QA-Admin-2026!',providerSecret='Devices-QA-Provider-Secret';
 const acsId='001122-QA-QA000001',providerId='0123456789abcdef01234567';
 const raw={_id:acsId,_lastInform:new Date().toISOString(),Device:{DeviceInfo:{Manufacturer:{_value:'QA'},ModelName:{_value:'QA CPE'},SerialNumber:{_value:'QA000001'},UpTime:{_value:600}},WiFi:{SSID:{1:{SSID:{_value:'QA network',_writable:true,_timestamp:new Date().toISOString()}}},AccessPoint:{1:{SSIDReference:{_value:'Device.WiFi.SSID.1'},Security:{KeyPassphrase:{_value:providerSecret,_writable:true}}}}}}};
 const posts=[],reads=[];
 const provider=http.createServer(async(req,res)=>{const u=new URL(req.url,'http://localhost');reads.push(u.pathname);res.setHeader('content-type','application/json');if(u.pathname==='/devices/'){assert.deepEqual(JSON.parse(u.searchParams.get('sort')),{_id:1});assert.equal(u.searchParams.get('limit'),'201');res.end(JSON.stringify([raw]));}else if(u.pathname==='/devices/'+encodeURIComponent(acsId)+'/tasks'&&req.method==='POST'){let body='';for await(const chunk of req)body+=chunk;posts.push(JSON.parse(body));res.writeHead(202);res.end(JSON.stringify({_id:providerId}));}else if(u.pathname==='/tasks/'){res.end(JSON.stringify(posts.length?[{_id:providerId,device:acsId}]:[]));}else if(u.pathname==='/faults/'){res.end('[]');}else{res.writeHead(404);res.end('{}');}});
 let child,token,branch,log='';
 const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(server.address().port)));
 const providerPort=await listen(provider),reservation=http.createServer(),appPort=await listen(reservation);await new Promise(resolve=>reservation.close(resolve));
 const base='http://127.0.0.1:'+appPort;
 async function call(route,body,{status=200,public:falsePublic=false}={}){const r=await fetch(base+route,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',origin:base,...(falsePublic?{}:{authorization:'Bearer '+token})},...(body===undefined?{}:{body:JSON.stringify(body)})});const data=await r.json();assert.equal(r.status,status,route+': '+JSON.stringify(data));return data;}
 const api=(route,body,options)=>call('/api/admin/isp/'+route+'?branch='+branch,body,options);
 async function until(check){for(let n=0;n<160;n++){const value=await check();if(value)return value;await new Promise(resolve=>setTimeout(resolve,100));}throw Error('Timed out waiting for background device worker');}
 try{
  child=spawn(process.env.NODE_BINARY||process.execPath,[path.join(root,'server.js')],{cwd:root,env:{...process.env,HOST:'127.0.0.1',PORT:String(appPort),DATA_DIR:dir,BACKUP_DIR:path.join(dir,'backups'),ADMIN_PASSWORD:adminPassword,PROVISION_KEY:'Devices-QA-Provision-2026!',NETWORK_SAFE_APPLY:'0',DISABLE_SYSTEM_POWER:'1'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',d=>log+=d);child.stderr.on('data',d=>log+=d);
  await until(async()=>{if(child.exitCode!==null)throw Error(log);try{return(await fetch(base+'/health')).ok;}catch{return false;}});
  await db.initialize();token=(await call('/api/admin/login',{username:'admin',password:adminPassword},{public:true})).token;
  branch=(await call('/api/admin/isp/branches')).branches.find(b=>b.code==='MAIN').id;
  await api('tr069-ca',undefined,{public:true,status:401});
  for(const route of ['olt','tr069']){await api(route,undefined,{public:true,status:401});const before=reads.length;const d=await api(route);assert.ok(Array.isArray(d.devices));assert.equal(reads.length,before,'Navigation must read the cache');}
  const oltBody={request_id:randomUUID(),expected_revision:0,name:'HTTP QA OLT',vendor:'CUSTOM',model:'QA model',management_ip:'127.0.0.99'};
  const created=await api('olt-save',oltBody),oltId=created.device.id;
  assert.equal((await api('olt-save',oltBody)).device.id,oltId);
  const detail=await call('/api/admin/isp/olt-detail?branch='+branch+'&id='+oltId);assert.equal(detail.device.id,oltId);assert.equal(JSON.stringify(detail).includes('secret_cipher'),false);
  const listed=await api('olt');assert.ok(listed.devices.some(d=>d.id===oltId));
  const settings={enabled:true,base_url:'http://127.0.0.1:'+providerPort,username:'qa',password:providerSecret,interval_seconds:30,expected_revision:1};
  await api('tr069-config',settings);await api('tr069-config',settings,{status:409});await api('tr069-sync',{}, {status:202});
  const unassigned=await until(async()=>{const d=await api('tr069');assert.equal(JSON.stringify(d).includes(providerSecret),false);return d.devices.find(v=>v.acs_id===acsId);});
  assert.equal(unassigned.branch_id,null);
  await api('tr069-task',{request_id:randomUUID(),device_id:unassigned.id,operation:'refresh',expected_revision:unassigned.revision},{status:404});
  const linked=await api('tr069-link',{device_id:unassigned.id,service_id:null,expected_revision:unassigned.revision});
  const task={request_id:randomUUID(),device_id:unassigned.id,operation:'refresh',expected_revision:linked.device.revision};
  const queued=await api('tr069-task',task,{status:202});assert.equal((await api('tr069-task',task,{status:202})).job.id,queued.job.id);
  await api('tr069-task',{...task,request_id:randomUUID(),operation:'factoryReset'},{status:400});
  const pending=await until(async()=>{const d=await api('tr069');return d.jobs.find(j=>j.id===queued.job.id&&j.state==='pending');});
  assert.equal(pending.provider_task_id,providerId);assert.deepEqual(posts,[{name:'refreshObject',objectName:'Device.'}]);
  assert.equal((await db.get('SELECT count(*) n FROM isp_tr069_jobs')).n,1);
  const c=(await api('tr069')).config;await api('tr069-config',{...settings,enabled:false,password:'',expected_revision:c.revision});
  assert.equal((await db.get('SELECT count(*) n FROM isp_payments')).n,0);assert.equal((await db.get('SELECT count(*) n FROM isp_invoices')).n,0);
  await call('/api/admin/logout',{});
 }finally{
  if(child&&child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>{child.once('exit',resolve);setTimeout(()=>{if(child.exitCode===null)child.kill('SIGKILL');resolve();},6500).unref();});}
  provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));
  await db.query('DROP SCHEMA IF EXISTS "'+schema+'" CASCADE');await db.close();fs.rmSync(dir,{recursive:true,force:true});
 }
});
