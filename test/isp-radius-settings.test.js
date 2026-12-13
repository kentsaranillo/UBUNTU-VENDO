'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID,randomBytes}=require('node:crypto'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const settings=require('../tools/isp-radius-settings');
const owner={id:1,username:'QA-owner',role:'owner'},admin={id:2,username:'QA-admin',role:'admin'};
const create=()=>({request_id:randomUUID(),gateway_id:randomUUID(),name:'QA NAS client',address:'10.45.0.2',expected_revision:0});
test('NAS credential contracts require UUID, integer revision, supported fields and private source identity',()=>{
 const b=create();assert.deepEqual(settings.normalize('radius-client',b),b);
 for(const body of [{...b,request_id:undefined},{...b,expected_revision:1},{...b,expected_revision:'0'},{...b,address:'8.8.8.8'},{...b,address:'169.254.169.254'},{...b,secret:'not-accepted'},{...b,name:''}])assert.throws(()=>settings.normalize('radius-client',body),e=>e.status===400);
 for(const route of ['radius-rotate','radius-revoke']){const input={request_id:randomUUID(),id:randomUUID(),expected_revision:3};assert.deepEqual(settings.normalize(route,input),input);assert.throws(()=>settings.normalize(route,{...input,expected_revision:0}));assert.throws(()=>settings.normalize(route,{...input,secret:'not-accepted'}));}
 assert.throws(()=>settings.normalize('radius-install',b),e=>e.status===404);
});
test('NAS fingerprints are canonical and actor identity cannot fall back to a reused display name',()=>{
 const b=create(),reordered=Object.fromEntries(Object.entries(b).reverse());assert.equal(settings.fingerprint('radius-client',settings.normalize('radius-client',b)),settings.fingerprint('radius-client',settings.normalize('radius-client',reordered)));
 assert.notEqual(settings.fingerprint('radius-client',b),settings.fingerprint('radius-rotate',b));
 assert.deepEqual(settings.actor(owner),{id:'1',username:'QA-owner'});assert.deepEqual(settings.actor({user_id:'2',username:'QA-admin',role:'admin'}),{id:'2',username:'QA-admin'});
 for(const user of [{username:'QA-owner',role:'owner'},{id:1,username:'QA-owner',role:'technician'},{id:0,username:'invalid',role:'owner'}])assert.throws(()=>settings.actor(user),e=>e.status===403);
});
test('NAS handler leaves other routes untouched and rejects method/role before any setting mutation',async()=>{
 const context={readBody:()=>{throw Error('No settings read expected');}};
 assert.equal(await settings.handle(context,null,null,'GET','radius',randomUUID(),owner),false);
 await assert.rejects(settings.handle(context,null,null,'GET','radius-client',randomUUID(),owner),e=>e.status===405);
 await assert.rejects(settings.handle(context,null,null,'POST','radius-client',randomUUID(),{...owner,role:'viewer'}),e=>e.status===403);
});
test('native PostgreSQL NAS creation/rotation/revocation are transactional, revision fenced and encrypted replay cannot return stale credentials',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 const {PostgresDatabase}=require('../postgres-db'),isp=require('../tools/isp-platform'),subs=require('../tools/subscribers');process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='nas_settings_'+randomBytes(5).toString('hex');
 const db=new PostgresDatabase(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'nas-settings-')),store=subs.secretStore(dir);
 try{
  await db.initialize();await isp.initialize(db);await settings.initialize(db);const own=await db.get('SELECT * FROM isp_gateways WHERE local_node'),branch=own.branch_id,gateway=randomUUID();await db.query('INSERT INTO isp_gateways(id,branch_id,name) VALUES($1,$2,$3)',[gateway,branch,'Fictional NAS gateway']);
  const body={...create(),gateway_id:gateway},[first,again]=await Promise.all([settings.mutate(db,store,branch,'radius-client',body,owner),settings.mutate(db,store,branch,'radius-client',{...body},owner)]);
  assert.equal(first.id,again.id);assert.equal(first.secret,again.secret);assert.match(first.secret,/^[a-f0-9]{64}$/);assert.equal([first.replayed,again.replayed].filter(Boolean).length,1);assert.equal(first.revision,1);assert.equal((await db.get('SELECT count(*) n FROM isp_radius_clients WHERE id=$1',[first.id])).n,1);
  const stored=await db.get('SELECT * FROM isp_radius_setting_requests WHERE branch_id=$1 AND request_id=$2',[branch,body.request_id]);assert.equal(JSON.stringify(stored).includes(first.secret),false);assert.equal(JSON.parse(store.decrypt(stored.result_cipher)).secret,first.secret);assert.equal((await db.get("SELECT count(*) n FROM isp_audit WHERE record_id=$1 AND action='radius.client'",[first.id])).n,1);
  await assert.rejects(settings.mutate(db,store,branch,'radius-client',{...body,name:'Different'},owner),e=>e.status===409);await assert.rejects(settings.mutate(db,store,branch,'radius-client',body,{...owner,id:22}),e=>e.status===409);
  await assert.rejects(settings.mutate(db,store,branch,'radius-client',{...body,request_id:randomUUID()},owner),e=>e.status===409&&/source address/.test(e.message));
  const rotateA={request_id:randomUUID(),id:first.id,expected_revision:1},rotateB={...rotateA,request_id:randomUUID()},rotated=await Promise.allSettled([settings.mutate(db,store,branch,'radius-rotate',rotateA,owner),settings.mutate(db,store,branch,'radius-rotate',rotateB,admin)]);
  assert.equal(rotated.filter(r=>r.status==='fulfilled').length,1);assert.equal(rotated.filter(r=>r.status==='rejected'&&r.reason.status===409).length,1);const winner=rotated.find(r=>r.status==='fulfilled').value,index=rotated.findIndex(r=>r.status==='fulfilled'),winningBody=index===0?rotateA:rotateB,winningActor=index===0?owner:admin;
  assert.equal(winner.revision,2);assert.notEqual(winner.secret,first.secret);assert.equal((await settings.mutate(db,store,branch,'radius-rotate',winningBody,winningActor)).secret,winner.secret);await assert.rejects(settings.mutate(db,store,branch,'radius-client',body,owner),e=>e.status===409&&/no longer current/.test(e.message));
  const revoke={request_id:randomUUID(),id:first.id,expected_revision:2},revoked=await settings.mutate(db,store,branch,'radius-revoke',revoke,owner);assert.equal(revoked.enabled,false);assert.equal(revoked.revision,3);assert.equal(Object.hasOwn(revoked,'secret'),false);assert.equal((await settings.mutate(db,store,branch,'radius-revoke',revoke,owner)).replayed,true);await assert.rejects(settings.mutate(db,store,branch,'radius-rotate',winningBody,winningActor),e=>e.status===409);await assert.rejects(settings.mutate(db,store,branch,'radius-revoke',{...revoke,request_id:randomUUID(),expected_revision:2},owner),e=>e.status===409);
  const branch2=randomUUID(),gateway2=randomUUID();await db.query('INSERT INTO isp_branches(id,name,code) VALUES($1,$2,$3)',[branch2,'Fictional branch2','QA-NAS2']);await db.query('INSERT INTO isp_gateways(id,branch_id,name) VALUES($1,$2,$3)',[gateway2,branch2,'Fictional other NAS']);await assert.rejects(settings.mutate(db,store,branch,'radius-client',{...create(),gateway_id:gateway2},owner),e=>e.status===404);const foreign=await settings.mutate(db,store,branch2,'radius-client',{...create(),gateway_id:gateway2,address:'10.45.0.3'},owner);await assert.rejects(settings.mutate(db,store,branch,'radius-rotate',{request_id:randomUUID(),id:foreign.id,expected_revision:1},owner),e=>e.status===404);
  await assert.rejects(settings.mutate(db,store,branch,'radius-client',{...create(),gateway_id:gateway},{...owner,role:'technician'}),e=>e.status===403);await assert.rejects(settings.mutate(db,store,branch,'radius-revoke',{request_id:randomUUID(),id:randomUUID(),expected_revision:1},owner),e=>e.status===404);
  const revokedGatewayBody={...create(),gateway_id:gateway,address:'10.45.0.4'},beforeRevoke=await settings.mutate(db,store,branch,'radius-client',revokedGatewayBody,owner);await db.query('UPDATE isp_gateways SET revoked=true WHERE id=$1',[gateway]);await assert.rejects(settings.mutate(db,store,branch,'radius-client',revokedGatewayBody,owner),e=>e.status===409);await assert.rejects(settings.mutate(db,store,branch,'radius-rotate',{request_id:randomUUID(),id:beforeRevoke.id,expected_revision:1},owner),e=>e.status===409);
  const count=(await db.get('SELECT count(*) n FROM isp_radius_setting_requests')).n;await assert.rejects(db.query('UPDATE isp_radius_setting_requests SET actor=$1 WHERE client_id=$2',['tamper',first.id]));assert.equal((await db.get('SELECT count(*) n FROM isp_radius_setting_requests')).n,count);
 }finally{await db.query('DROP SCHEMA IF EXISTS "'+db.schema+'" CASCADE');await db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
