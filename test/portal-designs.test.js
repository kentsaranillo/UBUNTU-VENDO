'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{createHash}=require('node:crypto'),{AsyncLocalStorage}=require('node:async_hooks'),{PGlite}=require('@electric-sql/pglite');
const designs=require('../tools/portal-designs');
const OWNER={role:'owner',username:'fixture-owner',modules:['system'],write_scopes:['*']};
const ADMIN={role:'admin',username:'fixture-developer',modules:['system'],write_scopes:['settings']};
const VIEWER={role:'viewer',username:'fixture-viewer',modules:['system'],write_scopes:[],read_only:true};
const HTML='<main><h2 data-kingsos="status">Ready</h2><output data-kingsos="remaining"></output><button data-kingsos-action="insert-coin">Coin</button><button data-kingsos-action="pause">Pause</button><button data-kingsos-action="rates">Rates</button><form data-kingsos-form="voucher"><input name="code"><button>Redeem</button></form></main>';
const draft=(patch={})=>({name:'Fixture developer portal',html:HTML,css:'body{color:#123456}',js:'globalThis.__designMustNotExecute=true;throw Error("source is inert on the server");',...patch});
async function fixture(){
 const pg=new PGlite(),scope=new AsyncLocalStorage(),db={query:(sql,params)=>(scope.getStore()||pg).query(sql,params),all:async(sql,params)=>(await db.query(sql,params)).rows,get:async(sql,params)=>(await db.query(sql,params)).rows[0],transaction:fn=>pg.transaction(tx=>scope.run(tx,fn))};
 await pg.exec(`CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
  CREATE TABLE events(id BIGSERIAL PRIMARY KEY,level TEXT,type TEXT,message TEXT,details_json TEXT);
  CREATE TABLE machines(id INT PRIMARY KEY,data TEXT);CREATE TABLE access_entitlements(id INT PRIMARY KEY,data TEXT);
  CREATE TABLE coin_sessions(id INT PRIMARY KEY,data TEXT);CREATE TABLE coin_pulses(id INT PRIMARY KEY,data TEXT);
  CREATE TABLE sales(id INT PRIMARY KEY,data TEXT);CREATE TABLE vouchers(id INT PRIMARY KEY,data TEXT);CREATE TABLE collections(id INT PRIMARY KEY,data TEXT);
  INSERT INTO settings VALUES('portal_theme','neon','original'),('brand_name','Existing business','original');
  INSERT INTO machines VALUES(1,'existing live station');INSERT INTO access_entitlements VALUES(1,'paid active customer');
  INSERT INTO coin_sessions VALUES(1,'open purchase');INSERT INTO coin_pulses VALUES(1,'credited evidence');
  INSERT INTO sales VALUES(1,'original financial receipt');INSERT INTO vouchers VALUES(1,'unused issued voucher');INSERT INTO collections VALUES(1,'cash balance');`);
 let failAudit=false;
 const api=designs.create({db,json:(res,status,body)=>Object.assign(res,{status,body}),readBody:async req=>req.body,event:async(level,type,message,details)=>{await db.query('INSERT INTO events(level,type,message,details_json) VALUES($1,$2,$3,$4)',[level,type,message,JSON.stringify(details)]);if(failAudit)throw Error('Fixture audit failure');},builtinThemes:new Set(['lite','neon','battle-royale','ad-showcase','custom-code']),templates:require('../tools/portal-templates').create()});
 const request=async(method,path='',body,actor=OWNER)=>{const res={};res.handled=await api.handle({body},res,method,'/api/admin/portal-designs'+path,actor);return res;};
 const rows=async()=>{const result={};for(const table of ['machines','access_entitlements','coin_sessions','coin_pulses','sales','vouchers','collections'])result[table]=await db.all('SELECT * FROM '+table+' ORDER BY id');return result;};
 const settings=()=>db.all('SELECT * FROM settings ORDER BY key');
 const reset=async()=>{failAudit=false;await pg.exec("TRUNCATE portal_design_versions,portal_designs,events RESTART IDENTITY;DELETE FROM settings WHERE key LIKE 'portal_custom_%';UPDATE settings SET value='neon',updated_at='original' WHERE key='portal_theme'");};
 const create=async(patch={},actor=OWNER)=>(await request('POST','',draft(patch),actor)).body;
 const publish=async record=>(await request('POST','/'+record.design.id+'/publish',{draft_revision:record.design.draft_revision})).body;
 const active=async()=>(await request('GET')).body.active;
 const activeBody=async revision_id=>({revision_id,expected_active_token:(await active()).state_token});
 const deactivateBody=async()=>({expected_active_token:(await active()).state_token});
 return {db,api,request,rows,settings,reset,create,publish,active,activeBody,deactivateBody,failAudit:value=>{failAudit=value;},close:()=>pg.close()};
}
const rejects=(promise,status)=>assert.rejects(promise,error=>error.status===status);

test('isolated developer portal drafts, immutable publication and explicit activation',async t=>{
 const f=await fixture();t.after(f.close);const before=await f.rows(),beforeSettings=await f.settings();
 await t.test('initialization creates only its two tables and never seeds or changes settings',async()=>{
  const originalTables=await f.db.all("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  await designs.initialize(f.db);await designs.initialize(f.db);
  const now=await f.db.all("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  assert.deepEqual(now.filter(row=>!originalTables.some(old=>old.tablename===row.tablename)).map(row=>row.tablename),['portal_design_versions','portal_designs']);
  assert.deepEqual(await f.rows(),before);assert.deepEqual(await f.settings(),beforeSettings);assert.equal(await f.api.activeSnapshot(),null);
  assert.equal(await f.api.handle({}, {},'GET','/api/admin/unrelated',null),false);
 });
 await t.test('drafts accept source without executing or activating it and expose access flags',async()=>{
  await f.reset();delete globalThis.__designMustNotExecute;const record=await f.create();assert.equal(record.design.draft_revision,1);assert.equal(record.design.published_version,0);assert.deepEqual(record.versions,[]);assert.equal(record.active.theme,'neon');assert.equal(record.design.html,HTML);assert.equal(record.design.is_active,false);assert.equal(globalThis.__designMustNotExecute,undefined);
  const list=(await f.request('GET','',undefined,VIEWER)).body;assert.equal(list.designs.length,1);assert.equal(list.designs[0].html,undefined);assert.equal(list.permissions.read,true);assert.equal(list.permissions.write,false);assert.equal(list.permissions.publish,false);assert.equal((await f.request('GET','/'+record.design.id)).body.design.js,record.design.js);assert.deepEqual(await f.settings(),beforeSettings);
  const events=await f.db.all('SELECT * FROM events');assert.equal(events.length,1);assert(!JSON.stringify(events).includes(record.design.js),'Audit contains metadata, not executable source');
 });
 await t.test('template reads are side-effect free and saving a copy creates an independent design',async()=>{
  await f.reset();const original=await f.create({name:'Original custom source'}),originalDetail=(await f.request('GET','/'+original.design.id)).body,oldSettings=await f.settings(),oldRecords=await f.rows(),oldEvents=await f.db.all('SELECT * FROM events');
  const catalog=(await f.request('GET','',undefined,VIEWER)).body;assert.equal(catalog.templates.length,10);
  for(const {id}of catalog.templates){const result=(await f.request('GET','/templates/'+id,undefined,VIEWER)).body;assert.equal(result.template.id,id);assert.equal(result.permissions.write,false);}
  assert.deepEqual(await f.db.all('SELECT * FROM events'),oldEvents);assert.deepEqual(await f.settings(),oldSettings);assert.deepEqual(await f.rows(),oldRecords);assert.equal((await f.request('GET')).body.designs.length,1);
  await rejects(f.request('POST','/templates/lite',{},OWNER),405);await rejects(f.request('GET','/templates/not-a-theme'),404);await rejects(f.request('GET','/templates/lite',undefined,null),403);
  const source=(await f.request('GET','/templates/neon')).body.template,copy=await f.create(Object.fromEntries(['name','html','css','js'].map(k=>[k,k==='name'?source.name+' copy':source[k]])));
  assert.notEqual(copy.design.id,original.design.id);assert.equal(copy.design.published_version,0);assert.deepEqual((await f.request('GET','/'+original.design.id)).body,originalDetail);assert.deepEqual(await f.settings(),oldSettings);assert.deepEqual(await f.rows(),oldRecords);
 });
 await t.test('source limits count UTF-8 bytes, strict JSON types and valid IDs',async()=>{
  await f.reset();
  for(const body of [null,[],{},draft({name:3}),draft({name:'x'.repeat(81)}),draft({name:'bad\nname'}),draft({html:[]}),draft({css:{}}),draft({js:null}),draft({html:'\0'}),{...draft(),activate:true}])await rejects(f.request('POST','',body),400);
  for(const field of ['html','css','js'])await rejects(f.request('POST','',draft({[field]:'x'.repeat(designs.LIMITS[field]+1)})),413);
  await rejects(f.request('POST','',draft({html:'é'.repeat(65537)})),413);
  await rejects(f.request('POST','',draft({html:'h'.repeat(designs.LIMITS.html),css:'c'.repeat(designs.LIMITS.css),js:'j'.repeat(32769)})),413);
  const exact=await f.create({html:'é'.repeat(65536),css:'c'.repeat(designs.LIMITS.total-designs.LIMITS.html-32768),js:'j'.repeat(32768)});assert.equal(exact.design.draft_revision,1);
  for(const id of ['0','-1','01','1.2','9007199254740992','not-an-id'])await rejects(f.request('GET','/'+id),400);
  await rejects(f.request('GET','/999999'),404);await rejects(f.request('PATCH','/'+exact.design.id),405);
 });
 await t.test('actual HTML bindings are required for publishing, never inferred from scripts or comments',async()=>{
  await f.reset();for(const html of ['',`<!-- ${HTML} -->`,`<script type="text/template">${HTML}</script>`,`<style>/* ${HTML} */</style>`,`<template>${HTML}</template>`,HTML.replace('<input name="code">','')+'<input name="code">',HTML.replace('data-kingsos-action="pause"','data-fake-action="pause"')]){
   const record=await f.create({html});await rejects(f.request('POST','/'+record.design.id+'/publish',{draft_revision:1}),400);
  }
  assert.equal(Number((await f.db.get('SELECT count(*) n FROM portal_design_versions')).n),0);
  assert.equal(designs.validateBindings(HTML.replace('<main>','<main title="quoted > character">')),true);
  assert.equal(designs.validateBindings(HTML.replaceAll('="status"',"='status'").replaceAll('="pause"','=pause')),true);
 });
 await t.test('optimistic concurrent edits reject the stale draft and preserve source',async()=>{
  await f.reset();const record=await f.create(),id=record.design.id;
  for(const rev of ['1',0,-1,null])await rejects(f.request('PUT','/'+id,{...draft(),draft_revision:rev}),400);
  const results=await Promise.allSettled([f.request('PUT','/'+id,{...draft({name:'First edit'}),draft_revision:1}),f.request('PUT','/'+id,{...draft({name:'Second edit'}),draft_revision:1})]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.status,409);
  const latest=(await f.request('GET','/'+id)).body;assert.equal(latest.design.draft_revision,2);assert.equal(Number((await f.db.get("SELECT count(*) n FROM events WHERE type='portal.design_saved'")).n),1);assert.deepEqual(await f.settings(),beforeSettings);
 });
 await t.test('concurrent publication is unique, immutable and never activates',async()=>{
  await f.reset();const initial=await f.create(),id=initial.design.id;
  const results=await Promise.all(Array.from({length:5},()=>f.publish(initial)));assert(results.every(r=>r.versions.length===1));assert.equal(Number((await f.db.get("SELECT count(*) n FROM events WHERE type='portal.design_published'")).n),1);
  const first=(await f.request('GET','/'+id+'/versions/'+results[0].versions[0].id)).body.revision;assert.equal(first.version,1);assert.match(first.hash,/^[a-f0-9]{64}$/);
  const edited=(await f.request('PUT','/'+id,{...draft({name:'Second version',html:HTML+'<p>New draft</p>'}),draft_revision:1})).body;await rejects(f.request('POST','/'+id+'/publish',{draft_revision:1}),409);
  const second=await f.publish(edited);assert.equal(second.design.published_version,2);assert.equal(second.versions[0].version,2);assert.deepEqual((await f.request('GET','/'+id+'/versions/'+first.id)).body.revision,first);assert.equal(await f.api.activeSnapshot(),null);assert.equal(globalThis.__designMustNotExecute,undefined);assert.deepEqual(await f.settings(),beforeSettings);
 });
 await t.test('owner checks are enforced by the API independently of server authorization',async()=>{
  await f.reset();const record=await f.create({},ADMIN);assert.equal(record.permissions.write,true);assert.equal(record.permissions.publish,false);
  for(const actor of [ADMIN,VIEWER,{...OWNER,read_only:true},{role:'seller',username:'seller'}])for(const [operation,body]of [['publish',{draft_revision:1}],['activate',{revision_id:1}]])await rejects(f.request('POST','/'+record.design.id+'/'+operation,body,actor),403);
  for(const actor of [ADMIN,VIEWER])await rejects(f.request('POST','/deactivate',{},actor),403);
  for(const actor of [VIEWER,{...ADMIN,write_scopes:['network']},{...ADMIN,modules:['rates']}])await rejects(f.request('POST','',draft(),actor),403);
  await rejects(f.request('GET','',undefined,{role:'seller'}),403);await rejects(f.request('GET','',undefined,null),403);
  const count=Number((await f.db.get('SELECT count(*) n FROM portal_design_versions')).n);assert.equal(count,0);
 });
 await t.test('explicit activation pins an immutable version, retains fallback and refuses active archival',async()=>{
  await f.reset();const a=await f.publish(await f.create({name:'A'})),id=a.design.id,first=a.versions[0].id;
  const edited=(await f.request('PUT','/'+id,{...draft({name:'A2'}),draft_revision:1})).body;await f.publish(edited);
  const active=(await f.request('POST','/'+id+'/activate',await f.activeBody(first))).body;assert.equal(active.active.theme,'custom-code');assert.equal(active.active.fallback_theme,'neon');assert.equal(active.active.revision_id,first);assert.equal(active.design.is_active,true);
  assert.equal((await f.api.activeSnapshot()).version,1);await rejects(f.request('DELETE','/'+id),409);
  const pinned=await f.settings(),nextDraft=(await f.request('PUT','/'+id,{...draft({name:'A3'}),draft_revision:2})).body;await f.publish(nextDraft);assert.equal((await f.api.activeSnapshot()).version,1);assert.deepEqual(await f.settings(),pinned,'Saving and publishing never replace the pinned active version');
  const another=await f.publish(await f.create({name:'B'}));await rejects(f.request('POST','/'+another.design.id+'/activate',await f.activeBody(first)),404);await rejects(f.request('POST','/'+id+'/activate',await f.activeBody(String(first))),400);
  await f.request('POST','/'+another.design.id+'/activate',await f.activeBody(another.versions[0].id));assert.equal((await f.api.activeSnapshot()).fallback_theme,'neon');assert.equal((await f.api.activeSnapshot()).design_id,another.design.id);
  const stopped=(await f.request('POST','/deactivate',await f.deactivateBody())).body;assert.equal(stopped.active.theme,'neon');assert.equal(await f.api.activeSnapshot(),null);assert.equal((await f.api.activeSnapshot({enabledOnly:false})).design_id,another.design.id);
  await f.request('DELETE','/'+another.design.id);assert.equal(await f.api.activeSnapshot({enabledOnly:false}),null);await rejects(f.request('GET','/'+another.design.id),404);
  assert.equal((await f.request('GET','/'+another.design.id+'/versions/'+another.versions[0].id)).body.revision.name,'B');assert.equal(Number((await f.db.get('SELECT count(*) n FROM portal_design_versions')).n),4);
 });
 await t.test('invalid pointers, archived designs and altered publication hashes fall back safely',async()=>{
  await f.reset();const record=await f.publish(await f.create()),id=record.design.id,revision=record.versions[0].id;
  await f.request('POST','/'+id+'/activate',await f.activeBody(revision));
  for(const bad of ['missing','0','1 OR 1=1','9007199254740992']){await f.db.query("UPDATE settings SET value=$1 WHERE key='portal_custom_revision_id'",[bad]);assert.equal(await f.api.activeSnapshot(),null);assert.equal((await f.request('GET','/'+id)).body.design.is_active,false);}
  await f.db.query("UPDATE settings SET value=$1 WHERE key='portal_custom_revision_id'",[String(revision)]);await f.db.query('UPDATE portal_design_versions SET css=$2 WHERE id=$1',[revision,'altered']);assert.equal(await f.api.activeSnapshot(),null);await rejects(f.request('POST','/'+id+'/activate',await f.activeBody(revision)),409);
  await f.db.query("UPDATE settings SET value='not-a-built-in' WHERE key='portal_custom_fallback_theme'");assert.equal((await f.request('POST','/deactivate',await f.deactivateBody())).body.active.theme,'lite');
 });
 await t.test('every active DTO reports the canonical token and switching requires a valid token',async()=>{
  await f.reset();const record=await f.publish(await f.create()),id=record.design.id;
  const canonical=async()=>{const values=Object.fromEntries((await f.settings()).map(row=>[row.key,row.value]));return createHash('sha256').update(JSON.stringify(['portal_theme','portal_custom_design_id','portal_custom_revision_id','portal_custom_fallback_theme'].map(key=>values[key]??null))).digest('hex');};
  assert.equal(record.active.state_token,await canonical());assert.equal((await f.active()).state_token,await canonical());assert.equal((await f.request('GET','/'+id)).body.active.state_token,await canonical());
  const count=Number((await f.db.get('SELECT count(*) n FROM events')).n);
  for(const expected_active_token of [undefined,null,1,'','g'.repeat(64),'a'.repeat(63)]){
   await rejects(f.request('POST','/'+id+'/activate',{revision_id:record.versions[0].id,expected_active_token}),400);
   await rejects(f.request('POST','/deactivate',{expected_active_token}),400);
  }
  assert.equal(Number((await f.db.get('SELECT count(*) n FROM events')).n),count);
  const activated=(await f.request('POST','/'+id+'/activate',{revision_id:record.versions[0].id,expected_active_token:record.active.state_token.toUpperCase()})).body;assert.equal(activated.active.state_token,await canonical());assert.notEqual(activated.active.state_token,record.active.state_token);
  const stopped=(await f.request('POST','/deactivate',await f.deactivateBody())).body;assert.equal(stopped.active.state_token,await canonical());assert.equal((await f.request('DELETE','/'+id)).body.active.state_token,await canonical());
 });
 await t.test('competing owner intents use CAS and stale requests do not write or audit',async()=>{
  await f.reset();const a=await f.publish(await f.create({name:'Owner A'})),b=await f.publish(await f.create({name:'Owner B'})),token=(await f.active()).state_token;
  const outcomes=await Promise.allSettled([f.request('POST','/'+a.design.id+'/activate',{revision_id:a.versions[0].id,expected_active_token:token}),f.request('POST','/'+b.design.id+'/activate',{revision_id:b.versions[0].id,expected_active_token:token})]);
  assert.equal(outcomes.filter(result=>result.status==='fulfilled').length,1);assert.equal(outcomes.find(result=>result.status==='rejected').reason.status,409);
  const current=await f.api.activeSnapshot(),loser=current.design_id===a.design.id?b:a,settings=await f.settings(),eventCount=Number((await f.db.get('SELECT count(*) n FROM events')).n);
  await rejects(f.request('POST','/'+loser.design.id+'/activate',{revision_id:loser.versions[0].id,expected_active_token:token}),409);
  await rejects(f.request('POST','/deactivate',{expected_active_token:token}),409);
  assert.deepEqual(await f.settings(),settings);assert.equal(Number((await f.db.get('SELECT count(*) n FROM events')).n),eventCount);assert.equal(Number((await f.db.get("SELECT count(*) n FROM events WHERE type='portal.design_activated'")).n),1);
 });
 await t.test('lost activation replies retry only the same pinned intent and never override a newer selection',async()=>{
  await f.reset();const a=await f.publish(await f.create({name:'A'})),b=await f.publish(await f.create({name:'B'})),oldBody=await f.activeBody(a.versions[0].id);
  await f.request('POST','/'+a.design.id+'/activate',oldBody);const firstSettings=await f.settings(),firstEvents=Number((await f.db.get('SELECT count(*) n FROM events')).n);
  const retry=(await f.request('POST','/'+a.design.id+'/activate',oldBody)).body;assert.equal(retry.active.design_id,a.design.id);assert.deepEqual(await f.settings(),firstSettings);assert.equal(Number((await f.db.get('SELECT count(*) n FROM events')).n),firstEvents);
  await f.request('POST','/'+b.design.id+'/activate',await f.activeBody(b.versions[0].id));const newer=await f.settings(),newerEvents=Number((await f.db.get('SELECT count(*) n FROM events')).n);
  await rejects(f.request('POST','/'+a.design.id+'/activate',oldBody),409);assert.deepEqual(await f.settings(),newer);assert.equal(Number((await f.db.get('SELECT count(*) n FROM events')).n),newerEvents);
  const stopBody=await f.deactivateBody();await f.request('POST','/deactivate',stopBody);const stopped=await f.settings(),stoppedEvents=Number((await f.db.get('SELECT count(*) n FROM events')).n);
  await f.request('POST','/deactivate',stopBody);assert.deepEqual(await f.settings(),stopped);assert.equal(Number((await f.db.get('SELECT count(*) n FROM events')).n),stoppedEvents);
  // A newer built-in choice must survive a late deactivate retry as well.
  await f.db.query("UPDATE settings SET value='lite',updated_at='newer-built-in-intent' WHERE key='portal_theme'");const builtIn=await f.settings();const noOp=(await f.request('POST','/deactivate',stopBody)).body;assert.equal(noOp.active.theme,'lite');assert.deepEqual(await f.settings(),builtIn);assert.equal(Number((await f.db.get('SELECT count(*) n FROM events')).n),stoppedEvents);
  await rejects(f.request('POST','/'+a.design.id+'/activate',oldBody),409);
  await f.request('POST','/'+a.design.id+'/activate',await f.activeBody(a.versions[0].id));const reactivated=await f.settings();await rejects(f.request('POST','/deactivate',stopBody),409);assert.deepEqual(await f.settings(),reactivated);
 });
 await t.test('audit failure rolls back draft, publication, pointer, fallback and archive changes',async()=>{
  await f.reset();f.failAudit(true);await assert.rejects(f.create(),/audit failure/);f.failAudit(false);assert.equal(Number((await f.db.get('SELECT count(*) n FROM portal_designs')).n),0);assert.equal(Number((await f.db.get('SELECT count(*) n FROM events')).n),0);
  const record=await f.create(),id=record.design.id;f.failAudit(true);await assert.rejects(f.request('PUT','/'+id,{...draft({name:'Must roll back'}),draft_revision:1}),/audit failure/);await assert.rejects(f.publish(record),/audit failure/);f.failAudit(false);assert.equal((await f.request('GET','/'+id)).body.design.draft_revision,1);assert.equal(Number((await f.db.get('SELECT count(*) n FROM portal_design_versions')).n),0);
  const published=await f.publish(record),revision=published.versions[0].id;f.failAudit(true);await assert.rejects(f.request('POST','/'+id+'/activate',await f.activeBody(revision)),/audit failure/);f.failAudit(false);assert.deepEqual(await f.settings(),beforeSettings);
  await f.request('POST','/'+id+'/activate',await f.activeBody(revision));const activeSettings=await f.settings();f.failAudit(true);await assert.rejects(f.request('POST','/deactivate',await f.deactivateBody()),/audit failure/);f.failAudit(false);assert.deepEqual(await f.settings(),activeSettings);
  await f.request('POST','/deactivate',await f.deactivateBody());f.failAudit(true);await assert.rejects(f.request('DELETE','/'+id),/audit failure/);f.failAudit(false);assert.equal((await f.request('GET','/'+id)).body.design.archived_at,null);
 });
 await t.test('concurrent activation and archival never leave an active archived design',async()=>{
  await f.reset();const record=await f.publish(await f.create()),id=record.design.id;
  const outcomes=await Promise.allSettled([f.request('POST','/'+id+'/activate',await f.activeBody(record.versions[0].id)),f.request('DELETE','/'+id)]);assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,1);const active=await f.api.activeSnapshot();if(active)assert.equal((await f.db.get('SELECT archived_at FROM portal_designs WHERE id=$1',[id])).archived_at,null);
 });
 assert.deepEqual(await f.rows(),before,'All existing customer, station, coin, voucher and financial rows are preserved');
});
