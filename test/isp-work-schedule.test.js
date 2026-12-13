'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID,randomBytes}=require('node:crypto');
const schedule=require('../tools/isp-work-schedule'),work=require('../tools/isp-work-orders'),core=require('../tools/isp-erp-core');
const owner={id:1,username:'owner',role:'owner'},tech={id:8,username:'tech',role:'technician'},viewer={id:9,username:'viewer',role:'viewer'};
test('schedule requires explicit timezone, bounded duration and a bounded date range',()=>{for(const v of [0,14,1441,1.5,'60'])assert.throws(()=>schedule.duration(v));assert.equal(schedule.duration(null),null);assert.equal(schedule.duration(60),60);for(const v of ['2026-12-15T08:00','2026-02-31T08:00:00Z','2026-12-15T24:00:00Z'])assert.throws(()=>schedule.timestamp(v));assert.equal(schedule.timestamp('2026-12-15T08:00:00+08:00'),'2026-12-15T00:00:00.000Z');assert.throws(()=>schedule.dates(new URLSearchParams({from:'2026-12-01',to:'2027-02-01'})));});
test('native dispatch serializes every writer by global staff identity and preserves historical work',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='work_schedule_'+randomBytes(5).toString('hex');const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase();let main,other;
 const stamp=(h,day='2026-12-15')=>day+'T'+String(h).padStart(2,'0')+':00:00+08:00';
 const job=(branch,start,extra={})=>work.save(db,{branch_id:branch,request_id:randomUUID(),title:'Dispatch fixture',kind:'repair',assigned_to:'tech',scheduled_at:start,duration_minutes:60,...extra},owner);
 const avail=(branch,start,end,extra={})=>schedule.availabilitySave(db,branch,{request_id:randomUUID(),expected_revision:0,user_id:8,starts_at:start,ends_at:end,kind:'available',enabled:true,reason:'Reviewed isolated staff shift',...extra},owner);
 try{
  await db.initialize();await db.query("CREATE TABLE admin_users(id bigint PRIMARY KEY,username text,role text,enabled integer DEFAULT 1);INSERT INTO admin_users VALUES(1,'owner','owner',1),(8,'tech','technician',1),(9,'viewer','viewer',1)");await require('../tools/isp-platform').initialize(db);main=(await db.get('SELECT id FROM isp_branches')).id;other=randomUUID();await db.query("INSERT INTO isp_branches(id,name,code) VALUES($1,'Other branch','OTHER-SCHEDULE')",[other]);await db.query('INSERT INTO isp_scopes(user_id,branch_id) VALUES(8,$1),(8,$2),(9,$1)',[main,other]);
  await t.test('new schedules require duration and configured availability; a reviewed admin exception is narrow',async()=>{
   await assert.rejects(job(main,stamp(8),{duration_minutes:null}),e=>e.status===409);await assert.rejects(job(main,stamp(8)),/available shift/);
   const j=(await job(main,stamp(8),{availability_exception_reason:'Reviewed one-off overtime booking'})).order;assert.equal(j.assigned_user_id,8);assert.equal(new Date(j.scheduled_end).getTime()-new Date(j.scheduled_at).getTime(),3600000);
   await assert.rejects(work.save(db,{branch_id:main,request_id:randomUUID(),title:'Tech exception',assigned_to:'tech',scheduled_at:stamp(10),duration_minutes:60,availability_exception_reason:'Self approved'},tech),e=>e.status===403);
   await assert.rejects(job(other,stamp(8),{availability_exception_reason:'Cannot override actual overlap'}),/already booked/);
   await assert.rejects(avail(main,stamp(8),stamp(9),{kind:'blocked'}),/absence conflicts/);
  });
  await t.test('availability is revisioned/idempotent and booked shifts cannot be disabled or shortened',async()=>{
   const body={request_id:randomUUID(),expected_revision:0,user_id:8,starts_at:stamp(9),ends_at:stamp(18),kind:'available',enabled:true,reason:'Normal shift'},r=await Promise.all([schedule.availabilitySave(db,main,body,owner),schedule.availabilitySave(db,main,body,owner)]);assert.equal(r[0].availability.id,r[1].availability.id);assert.equal(r.filter(v=>v.replayed).length,1);
   const shift=r[0].availability;await job(main,stamp(9));await assert.rejects(schedule.availabilitySave(db,main,{...body,request_id:randomUUID(),id:shift.id,expected_revision:shift.revision,enabled:false},owner),/remove availability/);
   await assert.rejects(schedule.availabilitySave(db,main,{...body,request_id:randomUUID(),id:shift.id,expected_revision:shift.revision+1},owner),e=>e.status===409);
   await assert.rejects(schedule.availabilitySave(db,main,{...body,request_id:randomUUID(),user_id:9},owner),e=>e.status===409);
  });
  await t.test('concurrent cross-branch bookings admit only one overlapping job, adjacent jobs are legal',async()=>{
   await avail(other,stamp(9),stamp(18));const outcomes=await Promise.allSettled([job(main,stamp(11)),job(other,stamp(11))]);assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,1);assert.equal(outcomes.filter(r=>r.status==='rejected'&&r.reason.status===409).length,1);await job(other,stamp(12));
   const block=(await avail(other,stamp(14),stamp(15),{kind:'blocked'})).availability;await assert.rejects(job(main,stamp(14),{availability_exception_reason:'Not allowed to override absence'}),/blocked absence/);await assert.rejects(db.query('DELETE FROM isp_work_availability WHERE id=$1',[(await db.get("SELECT id FROM isp_work_availability WHERE branch_id=$1 AND kind='available'",[other])).id]),/foreign key|remove availability/);assert.equal(block.kind,'blocked');
  });
  await t.test('direct SQL and legacy route cannot bypass the schedule guard or forge exception evidence',async()=>{
   await assert.rejects(db.query("INSERT INTO isp_work_orders(id,branch_id,title,state,assigned_to,scheduled_at,duration_minutes) VALUES($1,$2,'Direct conflict','open','tech',$3,60)",[randomUUID(),main,stamp(12)]),/already booked/);
   await assert.rejects(db.query("INSERT INTO isp_work_orders(id,branch_id,title,state,assigned_to,scheduled_at,duration_minutes,availability_exception_reason) VALUES($1,$2,'Forged exception','open','tech',$3,60,'Forged')",[randomUUID(),main,stamp(20)]),/administrator/);
   await assert.rejects(work.save(db,{branch_id:main,title:'Legacy missing duration',assigned_to:'tech',scheduled_at:stamp(16)},owner,{legacy:true}),e=>e.status===409);
  });
  await t.test('cancelled history frees capacity; rescheduling keeps job identity and auditable before/after evidence',async()=>{
   let j=(await job(main,stamp(16))).order;const original=j.id;await assert.rejects(work.save(db,{id:j.id,branch_id:main,expected_revision:j.revision+1,scheduled_at:stamp(17)},owner),e=>e.status===409);
   j=(await work.save(db,{id:j.id,branch_id:main,expected_revision:j.revision,scheduled_at:stamp(17)},owner)).order;assert.equal(j.id,original);assert.equal(j.assigned_user_id,8);assert.equal(j.availability_exception_reason,'');
   j=(await work.save(db,{id:j.id,branch_id:main,expected_revision:j.revision,state:'cancelled',reason:'Customer cancelled'},owner)).order;await job(main,stamp(17));const events=await db.all('SELECT * FROM isp_work_schedule_events WHERE work_order_id=$1',[j.id]);assert.ok(events.some(e=>e.before_state?.scheduled_at!==e.after_state.scheduled_at));assert.ok(events.some(e=>e.after_state.state==='cancelled'));await assert.rejects(db.query('UPDATE isp_work_schedule_events SET actor=$1 WHERE id=$2',['forged',events[0].id]),/immutable/);
  });
  await t.test('legacy unknown-duration bookings remain unchanged and block future booking until explicit review',async()=>{
   // Seed the exact pre-migration shape in this isolated schema, then re-enable the production guard.
   const legacy=randomUUID();await db.query('ALTER TABLE isp_work_orders DISABLE TRIGGER isp_work_schedule_guard');await db.query("INSERT INTO isp_work_orders(id,branch_id,title,state,assigned_to,scheduled_at) VALUES($1,$2,'Historical duration unknown','open','tech',$3)",[legacy,other,stamp(8,'2026-12-16')]);await db.query('ALTER TABLE isp_work_orders ENABLE TRIGGER isp_work_schedule_guard');
   let old=await db.get('SELECT * FROM isp_work_orders WHERE id=$1',[legacy]);assert.equal(old.duration_minutes,null);old=(await work.save(db,{id:legacy,branch_id:other,expected_revision:old.revision,notes:'Retain historical uncertainty'},owner)).order;assert.equal(old.scheduled_end,null);
   await assert.rejects(job(main,stamp(10,'2026-12-17'),{availability_exception_reason:'Cannot override unknown prior duration'}),/unreviewed legacy/);
   old=(await work.save(db,{id:legacy,branch_id:other,expected_revision:old.revision,scheduled_at:null},owner)).order;assert.equal(old.id,legacy);await job(main,stamp(10,'2026-12-17'),{availability_exception_reason:'Reviewed overtime after legacy cleared'});
  });
  await t.test('cross-branch busy rows redact foreign work, branch/role and edge permissions remain enforced',async()=>{
   const current=await schedule.list(db,main,tech,new URLSearchParams({from:'2026-12-15',to:'2026-12-17'}));assert.ok(current.foreign_busy.length);for(const r of current.foreign_busy)assert.deepEqual(Object.keys(r).sort(),['duration_unknown','ends_at','kind','starts_at','user_id']);assert.equal(current.permissions.availability,false);assert.ok(current.jobs.every(j=>j.branch_id===main));await assert.rejects(schedule.availabilitySave(db,main,{request_id:randomUUID(),expected_revision:0,user_id:8,starts_at:stamp(9),ends_at:stamp(18),kind:'available',enabled:true,reason:'No authority'},tech),e=>e.status===403);await assert.rejects(schedule.list(db,other,viewer),e=>e.status===403);
   await db.query('UPDATE isp_gateway_connection SET active=$1 WHERE id=1',[JSON.stringify({mode:'edge',enabled:false})]);assert.equal((await schedule.list(db,main,owner)).permissions.book,false);await assert.rejects(avail(main,stamp(9),stamp(18)),e=>e.status===409);
  });
 }finally{await db.query('DROP SCHEMA IF EXISTS "'+db.schema+'" CASCADE');await db.close();}
});
