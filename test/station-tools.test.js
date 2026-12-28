'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net'),{spawn}=require('node:child_process');
const {PostgresDatabase}=require('../postgres-db'),trace=require('../tools/coin-trace');
test('trace distinguishes historical ledger timestamps from measured acknowledgements',()=>{
 const row={created_at:'2026-12-28 10:00:00',completed_at:'2026-12-28T10:00:03.000Z'};
 const d=trace.detail(row,[],[{id:1,received_at:'2026-12-28 10:00:02',value_centavos:500}]);
 assert.equal(d.stages[0].source,'ledger');assert.equal(d.stages[2].source,'unavailable');assert.equal(d.total_ms,null);assert.equal(d.report_count,1);assert.equal(d.stages[3].duration_ms,2000);
});
test('trace list reports only measured, ordered timings and preserves missing observations',()=>{
 const row={id:1,status:'completed',created_at:'2026-12-28T10:00:00Z',completed_at:'2026-12-28T10:00:02Z'};
 const events=[['opened',0],['enable_requested',20],['slot_enabled',166],['pulse_received',2230],['credited',2258],['access_allowed',2500]].map(([stage,ms])=>({stage,observed_at:new Date(Date.parse(row.created_at)+ms).toISOString()}));
 const observed=trace.listObservation(row,events,5);assert.equal(observed.acknowledgement_ms,146);assert.equal(observed.credit_delay_ms,28);assert.equal(observed.total_ms,2500);assert.equal(observed.report_count,5);
 const historical=trace.listObservation(row,[],1);assert.equal(historical.acknowledgement_ms,null);assert.equal(historical.credit_delay_ms,null);assert.equal(historical.total_ms,null);assert.equal(historical.report_count,1);
 const reversed=trace.listObservation(row,[{stage:'pulse_received',observed_at:'2026-12-28T10:00:03Z'},{stage:'credited',observed_at:'2026-12-28T10:00:02Z'}],0);assert.equal(reversed.credit_delay_ms,null);
 const summary=trace.pageSummary([observed,historical,{status:'open',acknowledgement_ms:0,credit_delay_ms:null},{status:'cancelled',acknowledgement_ms:null,credit_delay_ms:null},{status:'expired',acknowledgement_ms:null,credit_delay_ms:null}]);
 assert.deepEqual(summary,{scope:'loaded_page',loaded:5,completed:2,open:1,uncredited:2,median_acknowledgement_ms:73,median_credit_delay_ms:28});
 assert.equal(trace.pageSummary([]).median_credit_delay_ms,null);
});
test('coin trace and rate profiles preserve money and enforce atomic previewed station changes',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='station_tools_'+crypto.randomBytes(5).toString('hex');
 const db=new PostgresDatabase(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'kingsos-station-tools-')),root=path.resolve(__dirname,'..');
 const port=await new Promise(resolve=>{const s=net.createServer().listen(0,'127.0.0.1',()=>{let p=s.address().port;s.close(()=>resolve(p));});}),base='http://127.0.0.1:'+port;
 const child=spawn(process.env.NODE_BINARY||process.execPath,[path.join(root,'server.js')],{cwd:root,env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DATA_DIR:dir,BACKUP_DIR:path.join(dir,'backups'),ADMIN_PASSWORD:'Station-tools-test-admin-2026!',PROVISION_KEY:'Station-tools-qa-provision-2026',ALLOW_TEST_MAC:'1',DISABLE_SYSTEM_POWER:'1',COIN_TRACE_GATEWAY_OBSERVER:'0',NETWORK_SAFE_APPLY:'0'},stdio:['ignore','pipe','pipe']});let log='';child.stdout.on('data',d=>log+=d);child.stderr.on('data',d=>log+=d);
 async function req(url,method='GET',body,token,headers={}){const response=await fetch(base+url,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),...headers},...(body!==undefined?{body:JSON.stringify(body)}:{})});const data=await response.json();return {status:response.status,data};}
 const ok=async(...a)=>{const r=await req(...a);assert(r.status<300,JSON.stringify(r));return r.data;};
 try{
  let ready=false;for(let i=0;i<120;i++){try{if((await fetch(base+'/health')).ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,100));}assert(ready,log);
  const auth=await ok('/api/admin/login','POST',{username:'admin',password:'Station-tools-test-admin-2026!'}),token=auth.token;
  const rate1=Number((await db.get('SELECT id FROM rates ORDER BY id LIMIT 1')).id);
  await db.query("INSERT INTO rates(zone_id,name,price_centavos,duration_seconds,points,is_default) SELECT id,'Profile QA custom',500,7200,8,0 FROM zones ORDER BY id LIMIT 1");
  const rate2=Number((await db.get("SELECT id FROM rates WHERE name='Profile QA custom'")).id),devices=[];
  for(let i=0;i<3;i++){const hardware='QA-TOOLS-'+i,d=await ok('/api/device/provision','POST',{hardware_id:hardware,name:hardware},null,{'x-provision-key':'Station-tools-qa-provision-2026'});const headers={'x-vendo-device':hardware,authorization:'Bearer '+d.token};await ok('/api/device/heartbeat','POST',{coin_slot:'disabled'},null,headers);devices.push({id:Number(d.machine.id),headers});}
  await db.query("INSERT INTO access_entitlements(zone_id,client_mac,status,expires_at,remaining_seconds) SELECT id,'02:FA:00:00:FF:99','active',$1,0 FROM zones ORDER BY id LIMIT 1",[new Date(Date.now()+86400000).toISOString()]);
  await ok('/api/admin/vouchers/generate','POST',{quantity:1,duration_seconds:3600,price_centavos:500,batch_code:'QA-PRESERVE'},token);
  const protectedBefore=await db.all('SELECT * FROM access_entitlements ORDER BY id'),vouchersBefore=await db.all('SELECT * FROM vouchers ORDER BY id');assert.equal(protectedBefore.length,1);assert.equal(vouchersBefore.length,1);
  const profile=await ok('/api/admin/rates/profiles','POST',{name:'QA reusable',description:'Test only',rate_ids:[rate2]},token);assert.equal((await req('/api/admin/rates/profiles','POST',{name:'QA reusable',rate_ids:[rate1]},token)).status,409);
  assert.equal((await req('/api/admin/rates/profiles','POST',{name:'bad',rate_ids:[rate2,rate2]},token)).status,400);
  assert.equal((await db.get('SELECT count(*) n FROM machine_rates')).n,0,'Creating a profile must not assign station rates');
  let preview=await ok('/api/admin/rates/profiles/'+profile.id+'/preview','POST',{machine_ids:devices.map(d=>d.id)},token);
  const session=await ok('/api/public/sessions','POST',{machine_id:devices[1].id},null,{'x-test-client-mac':'02:FA:00:00:00:02'});
  const body={machine_ids:devices.map(d=>d.id),preview_token:preview.preview_token,request_id:crypto.randomUUID()};
  assert.equal((await req('/api/admin/rates/profiles/'+profile.id+'/apply','POST',body,token)).status,409,'Whole batch is rejected during insertion');
  assert.equal((await db.get('SELECT count(*) n FROM machine_rates')).n,0);
  await ok('/api/public/sessions/'+session.id+'/cancel','POST',{},session.token);
  const stale=await ok('/api/admin/rates/profiles/'+profile.id+'/preview','POST',{machine_ids:[devices[0].id]},token);
  await db.query('UPDATE rates SET points=9 WHERE id=$1',[rate2]);
  assert.equal((await req('/api/admin/rates/profiles/'+profile.id+'/apply','POST',{machine_ids:[devices[0].id],preview_token:stale.preview_token,request_id:crypto.randomUUID()},token)).status,409,'Rate edits invalidate preview');
  preview=await ok('/api/admin/rates/profiles/'+profile.id+'/preview','POST',{machine_ids:devices.map(d=>d.id)},token);body.preview_token=preview.preview_token;
  const applied=await Promise.all([ok('/api/admin/rates/profiles/'+profile.id+'/apply','POST',body,token),ok('/api/admin/rates/profiles/'+profile.id+'/apply','POST',body,token)]);
  assert.equal(applied.filter(a=>a.duplicate).length,1);assert.equal((await db.get('SELECT count(*) n FROM machine_rates')).n,3);
  let catalog=await ok('/api/admin/rates/profiles','GET',undefined,token);assert(catalog.assignments.every(a=>a.state==='applied'));
  await db.query('UPDATE machine_rates SET rate_id=$1 WHERE machine_id=$2',[rate1,devices[2].id]);
  catalog=await ok('/api/admin/rates/profiles','GET',undefined,token);assert.equal(catalog.assignments.find(a=>a.machine_id===devices[2].id).state,'modified');
  await db.query('UPDATE machine_rates SET rate_id=$1 WHERE machine_id=$2',[rate2,devices[2].id]);
  assert.deepEqual(await db.all('SELECT * FROM access_entitlements ORDER BY id'),protectedBefore);assert.deepEqual(await db.all('SELECT * FROM vouchers ORDER BY id'),vouchersBefore);
  const d=devices[0],mac='02:FA:00:00:00:01';const coin=await ok('/api/public/sessions','POST',{machine_id:d.id},null,{'x-test-client-mac':mac});
  await ok('/api/device/heartbeat','POST',{coin_slot:'disabled'},null,d.headers);await ok('/api/device/heartbeat','POST',{coin_slot:'enabled',active_session_id:coin.id},null,d.headers);
  const pulse={pulse_id:'qa-report-1',value_centavos:500,session_id:coin.id};await ok('/api/device/pulse','POST',pulse,null,d.headers);await ok('/api/device/pulse','POST',pulse,null,d.headers);
  const credit=await ok('/api/public/sessions/'+coin.id+'/complete','POST',{},coin.token);assert.equal(credit.session.credited_seconds,7200);
  for(let i=0;i<30;i++){const count=await db.get('SELECT count(*) n FROM coin_trace_events WHERE session_id=$1',[coin.id]);if(Number(count.n)>=5)break;await new Promise(r=>setTimeout(r,30));}
  const writer=trace.createWriter(db),observer=trace.createGatewayObserver({db,writer,readAllowed:async()=>new Set([mac.toLowerCase()])});await observer.tick();await writer.close();
  const result=await ok('/api/admin/stations/coin-trace/'+coin.id,'GET',undefined,token);assert.equal(result.pulses.length,1);assert.equal(result.stages.length,6);assert(result.stages.every(s=>s.source==='measured'),JSON.stringify(result));assert(result.total_ms>=0);assert.equal(JSON.stringify(result).includes('public_token_hash'),false);
  const filtered=await ok('/api/admin/stations/coin-trace?search='+encodeURIComponent(mac),'GET',undefined,token);assert.equal(filtered.sessions.length,1);assert.equal(filtered.sessions[0].report_count,1);assert(Number.isFinite(filtered.sessions[0].acknowledgement_ms)&&filtered.sessions[0].acknowledgement_ms>=0);assert(Number.isFinite(filtered.sessions[0].credit_delay_ms)&&filtered.sessions[0].credit_delay_ms>=0);assert(Number.isFinite(filtered.sessions[0].total_ms)&&filtered.sessions[0].total_ms>=0);assert.equal(filtered.summary.scope,'loaded_page');assert.equal(filtered.summary.completed,1);
  assert.equal((await ok('/api/admin/stations/coin-trace?status=expired','GET',undefined,token)).summary.loaded,0);
  const accounting=async()=>({sales:await db.all('SELECT * FROM sales ORDER BY id'),vouchers:await db.all('SELECT * FROM vouchers ORDER BY id'),access:await db.all('SELECT * FROM access_entitlements ORDER BY id'),reports:await db.all('SELECT * FROM coin_pulses ORDER BY id'),rates:await db.all('SELECT * FROM machine_rates ORDER BY machine_id,rate_id')});
  const beforeReadLoad=await accounting();const concurrentReports=await Promise.all(Array.from({length:25},()=>ok('/api/admin/stations/coin-trace?limit=25','GET',undefined,token)));
  assert(concurrentReports.every(r=>r.sessions.some(s=>s.id===coin.id)));assert.deepEqual(await accounting(),beforeReadLoad,'Concurrent trace reports are strictly read-only');
  assert.equal((await req('/api/admin/stations/coin-trace/'+coin.id)).status,401);
  await ok('/api/admin/users','POST',{username:'qa-viewer',password:'QA-viewer-password-2026!',role:'viewer',enabled:true},token);
  const viewAuth=await ok('/api/admin/login','POST',{username:'qa-viewer',password:'QA-viewer-password-2026!'});
  assert.equal((await req('/api/admin/rates/profiles','GET',undefined,viewAuth.token)).status,200);assert.equal((await req('/api/admin/rates/profiles','POST',{name:'Forbidden',rate_ids:[rate1]},viewAuth.token)).status,403);
  // Archived profiles never revert an existing assignment or paid balance.
  await ok('/api/admin/rates/profiles/'+profile.id,'DELETE',undefined,token);assert.equal((await db.get('SELECT count(*) n FROM machine_rates')).n,3);assert.equal((await db.get('SELECT count(*) n FROM sales WHERE session_id=$1',[coin.id])).n,1);
  console.log(JSON.stringify({profiles:'atomic, previewed, idempotent',coin_trace:'6 measured stages',duplicate_credit:false,prior_vouchers_and_balances_unchanged:true}));
 }finally{child.kill('SIGTERM');if(child.exitCode===null)await new Promise(resolve=>child.once('exit',resolve));await db.query('DROP SCHEMA IF EXISTS "'+process.env.PG_SCHEMA+'" CASCADE');await db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
