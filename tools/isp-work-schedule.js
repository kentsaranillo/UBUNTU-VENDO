'use strict';
const {randomUUID}=require('node:crypto'),c=require('./isp-erp-core');
const MANAGERS=['owner','admin'];
function timestamp(v){if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(v)||!Number.isFinite(Date.parse(v)))c.fail('Scheduling requires a timestamp with timezone');c.date(v.slice(0,10));return new Date(v).toISOString();}
function duration(v){if(v==null)return null;if(!Number.isSafeInteger(v)||v<15||v>1440)c.fail('Choose an explicit duration from 15 to 1,440 minutes');return v;}
function dates(params=new URLSearchParams()) {const from=c.date(params.get('from')||c.today()),to=c.date(params.get('to')||from);if(to<from||Date.parse(to)-Date.parse(from)>30*86400000)c.fail('Choose a schedule range of at most 31 days');return {from,to,start:from+'T00:00:00+08:00',end:new Date(Date.parse(to+'T00:00:00+08:00')+86400000).toISOString()};}
async function initialize(db){await db.query(`
 ALTER TABLE isp_work_orders ADD COLUMN IF NOT EXISTS duration_minutes integer CHECK(duration_minutes BETWEEN 15 AND 1440);
 ALTER TABLE isp_work_orders ADD COLUMN IF NOT EXISTS scheduled_end timestamptz;
 ALTER TABLE isp_work_orders ADD COLUMN IF NOT EXISTS assigned_user_id bigint;
 ALTER TABLE isp_work_orders ADD COLUMN IF NOT EXISTS availability_exception_reason text NOT NULL DEFAULT '';
 CREATE INDEX IF NOT EXISTS isp_work_person_schedule ON isp_work_orders(assigned_user_id,scheduled_at) WHERE state IN ('open','in_progress');
 CREATE TABLE IF NOT EXISTS isp_work_availability(id uuid PRIMARY KEY,branch_id uuid NOT NULL REFERENCES isp_branches(id),user_id bigint NOT NULL,starts_at timestamptz NOT NULL,ends_at timestamptz NOT NULL,kind text NOT NULL CHECK(kind IN ('available','blocked')),enabled boolean NOT NULL DEFAULT true,reason text NOT NULL,revision bigint NOT NULL DEFAULT 1,actor text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),CHECK(ends_at>starts_at AND ends_at<=starts_at+interval '31 days'));
 CREATE INDEX IF NOT EXISTS isp_work_availability_person ON isp_work_availability(user_id,starts_at) WHERE enabled;
 CREATE TABLE IF NOT EXISTS isp_work_schedule_events(id uuid PRIMARY KEY,branch_id uuid NOT NULL REFERENCES isp_branches(id),work_order_id uuid REFERENCES isp_work_orders(id),availability_id uuid REFERENCES isp_work_availability(id),actor text NOT NULL,action text NOT NULL,before_state jsonb,after_state jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
 DROP TRIGGER IF EXISTS isp_work_schedule_events_immutable ON isp_work_schedule_events;
 CREATE TRIGGER isp_work_schedule_events_immutable BEFORE UPDATE OR DELETE ON isp_work_schedule_events FOR EACH ROW EXECUTE FUNCTION isp_immutable();
 CREATE OR REPLACE FUNCTION isp_work_schedule_guard() RETURNS trigger LANGUAGE plpgsql AS $$
 DECLARE person bigint; old_person bigint; candidate record; changed boolean; active_booking boolean; exception_ok boolean; BEGIN
 IF TG_OP='UPDATE' AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.branch_id IS DISTINCT FROM OLD.branch_id) THEN RAISE EXCEPTION 'Work order identity and branch are immutable'; END IF;
 IF TG_OP='INSERT' OR NEW.assigned_to IS DISTINCT FROM OLD.assigned_to THEN
  IF coalesce(NEW.assigned_to,'')='' THEN NEW.assigned_user_id:=NULL;
  ELSE SELECT u.id,u.role,u.enabled INTO candidate FROM admin_users u WHERE u.username=NEW.assigned_to;
   IF candidate.id IS NULL OR candidate.enabled=0 OR candidate.role NOT IN ('owner','admin','technician') OR candidate.role='technician' AND NOT EXISTS(SELECT 1 FROM isp_scopes WHERE user_id=candidate.id AND branch_id=NEW.branch_id) THEN RAISE EXCEPTION 'Choose an active technician assigned to this branch'; END IF; NEW.assigned_user_id:=candidate.id;
  END IF;
 ELSIF NEW.assigned_user_id IS DISTINCT FROM OLD.assigned_user_id THEN RAISE EXCEPTION 'Technician identity is derived from the selected staff account'; END IF;
 changed:=TG_OP='INSERT';
 IF TG_OP='UPDATE' THEN changed:=(NEW.scheduled_at,NEW.duration_minutes,NEW.assigned_to,NEW.availability_exception_reason) IS DISTINCT FROM (OLD.scheduled_at,OLD.duration_minutes,OLD.assigned_to,OLD.availability_exception_reason) OR NEW.state IN ('open','in_progress') AND OLD.state NOT IN ('open','in_progress'); END IF;
 active_booking:=NEW.state IN ('open','in_progress') AND NEW.scheduled_at IS NOT NULL;
 IF (TG_OP='INSERT' OR NEW.availability_exception_reason IS DISTINCT FROM OLD.availability_exception_reason) AND length(trim(NEW.availability_exception_reason))>0 AND NOT coalesce(coalesce(current_setting('vendo.work_role',true),'') IN ('owner','admin') AND current_setting('vendo.work_exception',true)=NEW.availability_exception_reason,false) THEN RAISE EXCEPTION 'Only an administrator may record a reviewed availability exception';END IF;
 IF changed AND active_booking AND NEW.assigned_user_id IS NULL AND coalesce(NEW.assigned_to,'')<>'' THEN
  SELECT u.id,u.role,u.enabled INTO candidate FROM admin_users u WHERE u.username=NEW.assigned_to;
  IF candidate.id IS NOT NULL AND candidate.enabled<>0 AND (candidate.role IN ('owner','admin') OR candidate.role='technician' AND EXISTS(SELECT 1 FROM isp_scopes WHERE user_id=candidate.id AND branch_id=NEW.branch_id)) THEN NEW.assigned_user_id:=candidate.id; END IF;
 END IF;
 person:=NEW.assigned_user_id;old_person:=CASE WHEN TG_OP='UPDATE' THEN OLD.assigned_user_id ELSE NULL END;
 -- Global staff identity, ordered locks: simultaneous branch assignments cannot double-book.
 PERFORM pg_advisory_xact_lock(hashtextextended('isp-work-person:'||v::text,0)) FROM (SELECT DISTINCT unnest(ARRAY[person,old_person]) v) q WHERE v IS NOT NULL ORDER BY v;
 NEW.scheduled_end:=CASE WHEN NEW.scheduled_at IS NOT NULL AND NEW.duration_minutes IS NOT NULL THEN NEW.scheduled_at+NEW.duration_minutes*interval '1 minute' ELSE NULL END;
 IF changed AND active_booking THEN
  IF person IS NULL OR NEW.duration_minutes IS NULL THEN RAISE EXCEPTION 'Add an eligible technician and explicit duration before booking; legacy unknown-duration work must be reviewed'; END IF;
  IF NOT EXISTS(SELECT 1 FROM admin_users u WHERE u.id=person AND u.username=NEW.assigned_to AND u.enabled<>0 AND (u.role IN ('owner','admin') OR u.role='technician' AND EXISTS(SELECT 1 FROM isp_scopes WHERE user_id=u.id AND branch_id=NEW.branch_id))) THEN RAISE EXCEPTION 'Choose an active technician assigned to this branch'; END IF;
  IF EXISTS(SELECT 1 FROM isp_work_orders w WHERE w.id<>NEW.id AND w.state IN ('open','in_progress') AND w.scheduled_at IS NOT NULL AND (w.assigned_user_id=person OR w.assigned_user_id IS NULL AND w.assigned_to=NEW.assigned_to) AND (w.duration_minutes IS NULL OR w.scheduled_at<NEW.scheduled_end AND w.scheduled_at+w.duration_minutes*interval '1 minute'>NEW.scheduled_at)) THEN RAISE EXCEPTION 'Technician is already booked or has an unreviewed legacy booking; review the schedule'; END IF;
  IF EXISTS(SELECT 1 FROM isp_work_availability a WHERE a.user_id=person AND a.enabled AND a.kind='blocked' AND a.starts_at<NEW.scheduled_end AND a.ends_at>NEW.scheduled_at) THEN RAISE EXCEPTION 'Technician has a blocked absence during this booking'; END IF;
  exception_ok:=coalesce(current_setting('vendo.work_role',true),'') IN ('owner','admin') AND length(trim(NEW.availability_exception_reason))>0 AND current_setting('vendo.work_exception',true)=NEW.availability_exception_reason;
  IF NOT EXISTS(SELECT 1 FROM isp_work_availability a WHERE a.branch_id=NEW.branch_id AND a.user_id=person AND a.enabled AND a.kind='available' AND a.starts_at<=NEW.scheduled_at AND a.ends_at>=NEW.scheduled_end) AND NOT coalesce(exception_ok,false) THEN RAISE EXCEPTION 'Configure an available shift or record an authorized reviewed availability exception'; END IF;
 END IF;
 RETURN NEW; END $$;
 DROP TRIGGER IF EXISTS isp_work_schedule_guard ON isp_work_orders;
 CREATE TRIGGER isp_work_schedule_guard BEFORE INSERT OR UPDATE ON isp_work_orders FOR EACH ROW EXECUTE FUNCTION isp_work_schedule_guard();
 CREATE OR REPLACE FUNCTION isp_work_schedule_log() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='INSERT' AND NEW.scheduled_at IS NOT NULL OR TG_OP='UPDATE' AND (NEW.scheduled_at,NEW.duration_minutes,NEW.assigned_to,NEW.assigned_user_id,NEW.availability_exception_reason,NEW.state) IS DISTINCT FROM (OLD.scheduled_at,OLD.duration_minutes,OLD.assigned_to,OLD.assigned_user_id,OLD.availability_exception_reason,OLD.state) THEN
 INSERT INTO isp_work_schedule_events(id,branch_id,work_order_id,actor,action,before_state,after_state) VALUES(gen_random_uuid(),NEW.branch_id,NEW.id,coalesce(nullif(current_setting('vendo.work_actor',true),''),'database:'||session_user),'job.schedule',CASE WHEN TG_OP='UPDATE' THEN jsonb_build_object('scheduled_at',OLD.scheduled_at,'scheduled_end',OLD.scheduled_end,'duration_minutes',OLD.duration_minutes,'assigned_user_id',OLD.assigned_user_id,'assigned_to',OLD.assigned_to,'state',OLD.state,'availability_exception_reason',OLD.availability_exception_reason) ELSE NULL END,jsonb_build_object('scheduled_at',NEW.scheduled_at,'scheduled_end',NEW.scheduled_end,'duration_minutes',NEW.duration_minutes,'assigned_user_id',NEW.assigned_user_id,'assigned_to',NEW.assigned_to,'state',NEW.state,'availability_exception_reason',NEW.availability_exception_reason));END IF;RETURN NEW;END $$;
 DROP TRIGGER IF EXISTS isp_work_schedule_log ON isp_work_orders;
 CREATE TRIGGER isp_work_schedule_log AFTER INSERT OR UPDATE ON isp_work_orders FOR EACH ROW EXECUTE FUNCTION isp_work_schedule_log();
 CREATE OR REPLACE FUNCTION isp_work_availability_guard() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE person bigint;job record; BEGIN
 IF TG_OP='UPDATE' AND (NEW.id,NEW.branch_id,NEW.user_id) IS DISTINCT FROM (OLD.id,OLD.branch_id,OLD.user_id) THEN RAISE EXCEPTION 'Availability identity is immutable; disable and create another shift';END IF;
 person:=CASE WHEN TG_OP='DELETE' THEN OLD.user_id ELSE NEW.user_id END;PERFORM pg_advisory_xact_lock(hashtextextended('isp-work-person:'||person::text,0));
 FOR job IN SELECT * FROM isp_work_orders WHERE assigned_user_id=person AND state IN ('open','in_progress') AND scheduled_at IS NOT NULL AND duration_minutes IS NOT NULL LOOP
  IF EXISTS(SELECT 1 FROM isp_work_availability a WHERE a.user_id=person AND a.enabled AND a.kind='blocked' AND a.starts_at<job.scheduled_end AND a.ends_at>job.scheduled_at) THEN RAISE EXCEPTION 'This absence conflicts with an active booking; reschedule that job first';END IF;
  IF job.availability_exception_reason='' AND NOT EXISTS(SELECT 1 FROM isp_work_availability a WHERE a.user_id=person AND a.branch_id=job.branch_id AND a.enabled AND a.kind='available' AND a.starts_at<=job.scheduled_at AND a.ends_at>=job.scheduled_end) THEN RAISE EXCEPTION 'This shift change would remove availability from an active booking; reschedule it first';END IF;
 END LOOP;RETURN NULL;END $$;
 DROP TRIGGER IF EXISTS isp_work_availability_guard ON isp_work_availability;
 CREATE TRIGGER isp_work_availability_guard AFTER INSERT OR UPDATE OR DELETE ON isp_work_availability FOR EACH ROW EXECUTE FUNCTION isp_work_availability_guard();
 `);}
async function actor(db,user,exception=''){await db.query("SELECT set_config('vendo.work_role',$1,true),set_config('vendo.work_actor',$2,true),set_config('vendo.work_exception',$3,true)",[user.role,user.username||'',exception]);}
function mapped(error){if(error.code==='P0001'&&/booking|booked|Technician|technician|availability|shift|identity|absence|duration/i.test(error.message))error.status=409;return error;}
async function availabilitySave(db,branch,b,user){
 if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['request_id','id','expected_revision','user_id','starts_at','ends_at','kind','enabled','reason'].includes(k)))c.fail('Unsupported availability fields');
 const id=b.id?c.uuid(b.id):null,person=b.user_id,starts=timestamp(b.starts_at),ends=timestamp(b.ends_at),reason=c.text(b.reason,1000,true);
 if(!Number.isSafeInteger(person)||person<1||!Number.isSafeInteger(b.expected_revision)||b.expected_revision<0||!['available','blocked'].includes(b.kind)||typeof b.enabled!=='boolean'||Date.parse(ends)<=Date.parse(starts)||Date.parse(ends)-Date.parse(starts)>31*86400000)c.fail('Review the technician, shift duration and availability state');
 try{return await c.run(db,branch,b,user,'work.availability',async()=>{
  const old=id?await db.get('SELECT * FROM isp_work_availability WHERE id=$1 AND branch_id=$2 FOR UPDATE',[id,branch]):null;if(id&&!old)c.fail('Availability not found in this branch',404);if(b.expected_revision!==(old?.revision||0))c.fail('Availability changed. Reload before saving.',409);if(old&&old.user_id!==person)c.fail('Availability identity is immutable; disable and create another shift',409);
  if(!(await require('./isp-work-orders').assignees(db,branch)).some(a=>a.id===person))c.fail('Choose an active technician assigned to this branch',409);
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('isp-work-person:'||$1::text,0))",[person]);await actor(db,user);
  const availability=old?await db.get('UPDATE isp_work_availability SET starts_at=$1,ends_at=$2,kind=$3,enabled=$4,reason=$5,actor=$6,revision=revision+1,updated_at=now() WHERE id=$7 RETURNING *',[starts,ends,b.kind,b.enabled,reason,user.username,id]):await db.get('INSERT INTO isp_work_availability(id,branch_id,user_id,starts_at,ends_at,kind,enabled,reason,actor) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',[randomUUID(),branch,person,starts,ends,b.kind,b.enabled,reason,user.username]);
  await db.query('INSERT INTO isp_work_schedule_events(id,branch_id,availability_id,actor,action,before_state,after_state) VALUES($1,$2,$3,$4,$5,$6,$7)',[randomUUID(),branch,availability.id,user.username,'availability.save',old?JSON.stringify(old):null,JSON.stringify(availability)]);await c.audit(db,branch,user,'work.availability',availability.id);return {availability};
 },{roles:MANAGERS});}catch(e){throw mapped(e);}
}
async function list(db,branch,user,params=new URLSearchParams()){
 await c.allowed(db,branch,user);const range=dates(params),assignees=await require('./isp-work-orders').assignees(db,branch),ids=assignees.map(a=>a.id),edge=await require('./isp-connection').isEdge(db);
 const jobs=await db.all(`SELECT w.*,c.name AS customer_name FROM isp_work_orders w LEFT JOIN isp_customers c ON c.id=w.customer_id AND c.branch_id=w.branch_id WHERE w.branch_id=$1 AND (w.scheduled_at IS NULL AND w.state IN ('open','in_progress') OR w.scheduled_at<$3 AND (w.scheduled_end>$2 OR w.duration_minutes IS NULL)) ORDER BY w.scheduled_at NULLS LAST,w.id LIMIT 501`,[branch,range.start,range.end]);
 const availability=await db.all('SELECT * FROM isp_work_availability WHERE branch_id=$1 AND starts_at<$3 AND ends_at>$2 ORDER BY starts_at,id LIMIT 501',[branch,range.start,range.end]);
 const foreign=await db.all(`SELECT coalesce(w.assigned_user_id,u.id) AS user_id,w.scheduled_at AS starts_at,w.scheduled_end AS ends_at,w.duration_minutes IS NULL AS duration_unknown,'busy' AS kind FROM isp_work_orders w LEFT JOIN admin_users u ON w.assigned_user_id IS NULL AND u.username=w.assigned_to WHERE w.branch_id<>$1 AND coalesce(w.assigned_user_id,u.id)=ANY($2::bigint[]) AND w.state IN ('open','in_progress') AND w.scheduled_at IS NOT NULL AND (w.duration_minutes IS NULL OR w.scheduled_at<$4 AND w.scheduled_end>$3) UNION ALL SELECT user_id,starts_at,ends_at,false,'blocked' FROM isp_work_availability WHERE branch_id<>$1 AND user_id=ANY($2::bigint[]) AND enabled AND kind='blocked' AND starts_at<$4 AND ends_at>$3 ORDER BY starts_at LIMIT 501`,[branch,ids,range.start,range.end]);
 return {range,jobs:jobs.slice(0,500),assignees,availability:availability.slice(0,500),foreign_busy:foreign.slice(0,500),events:await db.all('SELECT * FROM isp_work_schedule_events WHERE branch_id=$1 ORDER BY created_at DESC,id DESC LIMIT 100',[branch]),permissions:{book:!edge&&['owner','admin','technician'].includes(user.role),availability:!edge&&MANAGERS.includes(user.role),exception:!edge&&MANAGERS.includes(user.role)},limits:{jobs:500,availability:500,foreign_busy:500,events:100},truncated:jobs.length>500||availability.length>500||foreign.length>500,note:'Bookings share staff identity across branches. Unknown legacy durations require explicit review. Foreign busy rows contain no customer or job identifiers.'};
}
async function handle({db,json,readBody},req,res,method,route,branch,user){if(!['work-schedule','work-availability-save'].includes(route))return false;res.setHeader?.('Cache-Control','no-store');if(method==='GET'&&route==='work-schedule')json(res,200,await list(db,branch,user,new URL(req.url,'http://localhost').searchParams));else if(method==='POST'&&route==='work-availability-save')json(res,200,await availabilitySave(db,branch,await readBody(req),user));else c.fail('Use the appropriate schedule method',405);return true;}
module.exports={initialize,actor,mapped,timestamp,duration,dates,availabilitySave,list,handle};
