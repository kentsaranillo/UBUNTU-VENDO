'use strict';

const {randomUUID,createHash}=require('node:crypto');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
const uuid=value=>{if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(String(value)))fail('Choose a valid record');return String(value).toLowerCase();};
const text=(value,max=2000)=>{if(typeof value!=='string'||value.length>max)fail('Text is missing or too long');return value.trim();};
const STEPS=[{key:'survey',label:'Survey and service address confirmed'},{key:'resources',label:'Ports and fiber resources confirmed'},{key:'physical',label:'Physical installation and optical checks recorded'},{key:'session_verified',label:'Customer session tested by technician'},{key:'accepted',label:'Customer acceptance recorded'}];
const KINDS=['installation','repair','survey','other'],PRIORITIES=['low','normal','high','urgent'],STATES=['open','in_progress','completed','cancelled'];
const TRANSITIONS={open:['in_progress','cancelled'],in_progress:['completed','cancelled','open'],completed:['open'],cancelled:['open']};
function transition(from,to,reason=''){if(!from){if(to!=='open')fail('New work orders start open',409);return;}if(to!==from&&!TRANSITIONS[from]?.includes(to))fail('This work order transition is not allowed. Reopen terminal work before starting it.',409);if((['completed','cancelled'].includes(from)||to!==from&&(to==='cancelled'||from==='in_progress'&&to==='open'))&&!text(reason,1000))fail('Record a reason to cancel, requeue, reopen or amend terminal work',409);}
async function eligibleAssignee(db,branch,name){const staff=await db.get('SELECT id,role FROM admin_users WHERE username=$1 AND enabled<>0 FOR SHARE',[name]);if(!staff||!['owner','admin','technician'].includes(staff.role)||staff.role==='technician'&&!await db.get('SELECT 1 FROM isp_scopes WHERE user_id=$1 AND branch_id=$2 FOR SHARE',[staff.id,branch]))fail('Choose an active administrator or technician assigned to this branch',409);}
async function assignees(db,branch){return db.all("SELECT u.id,u.username,u.role FROM admin_users u WHERE u.enabled<>0 AND (u.role IN ('owner','admin') OR u.role='technician' AND EXISTS(SELECT 1 FROM isp_scopes s WHERE s.user_id=u.id AND s.branch_id=$1)) ORDER BY u.username",[branch]);}
async function initialize(db){await db.transaction(async()=>{
 await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-work-orders-init:'+db.schema]);
 await db.query(`ALTER TABLE isp_work_orders ADD COLUMN IF NOT EXISTS service_id uuid REFERENCES isp_services(id);
 ALTER TABLE isp_work_orders ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'repair' CHECK(kind IN ('installation','repair','survey','other'));
 ALTER TABLE isp_work_orders ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent'));
 ALTER TABLE isp_work_orders ADD COLUMN IF NOT EXISTS scheduled_at timestamptz;
 ALTER TABLE isp_work_orders ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1;
 ALTER TABLE isp_work_orders ADD COLUMN IF NOT EXISTS checklist jsonb NOT NULL DEFAULT '{}';
 ALTER TABLE isp_work_orders ADD COLUMN IF NOT EXISTS completion_notes text NOT NULL DEFAULT '';
 CREATE INDEX IF NOT EXISTS isp_work_schedule ON isp_work_orders(branch_id,scheduled_at) WHERE state IN ('open','in_progress');
 CREATE TABLE IF NOT EXISTS isp_work_order_requests(branch_id uuid NOT NULL REFERENCES isp_branches(id),request_id uuid NOT NULL,fingerprint text NOT NULL,work_order_id uuid NOT NULL REFERENCES isp_work_orders(id),PRIMARY KEY(branch_id,request_id));
 CREATE TABLE IF NOT EXISTS isp_work_order_events(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,branch_id uuid NOT NULL REFERENCES isp_branches(id),work_order_id uuid NOT NULL REFERENCES isp_work_orders(id),actor text NOT NULL,action text NOT NULL,from_state text,to_state text NOT NULL,details jsonb NOT NULL DEFAULT '{}',created_at timestamptz NOT NULL DEFAULT now());
 CREATE INDEX IF NOT EXISTS isp_work_events ON isp_work_order_events(branch_id,work_order_id,id DESC);`);
 await require('./isp-work-schedule').initialize(db);
 });}
function normalize(b,old={}){
 const get=(key,fallback)=>Object.hasOwn(b,key)?b[key]:(old[key]??fallback);
 const v={title:text(get('title',''),160),customer_id:get('customer_id',null)||null,service_id:get('service_id',null)||null,kind:get('kind','repair'),priority:get('priority','normal'),assigned_to:text(get('assigned_to',''),80),notes:text(get('notes','')),state:get('state','open'),scheduled_at:get('scheduled_at',null),duration_minutes:require('./isp-work-schedule').duration(get('duration_minutes',null)),availability_exception_reason:text(get('availability_exception_reason',''),1000),completion_notes:text(get('completion_notes',''))};
 if(!v.title)fail('Enter a work order title');if(!KINDS.includes(v.kind)||!PRIORITIES.includes(v.priority)||!STATES.includes(v.state))fail('Choose a work type, priority and state');
 for(const k of ['customer_id','service_id'])if(v[k])v[k]=uuid(v[k]);
 if(!Object.hasOwn(b,'scheduled_at')&&v.scheduled_at instanceof Date)v.scheduled_at=v.scheduled_at.toISOString();
 if(v.scheduled_at){if(typeof v.scheduled_at!=='string'||!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(v.scheduled_at)||!Number.isFinite(Date.parse(v.scheduled_at)))fail('Schedule must include a timezone');v.scheduled_at=new Date(v.scheduled_at).toISOString();}else v.scheduled_at=null;
 const input=get('checklist',{});if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!STEPS.some(s=>s.key===k)))fail('Unknown installation checklist step');
 v.checklist={};for(const step of STEPS){const item=input[step.key]??old.checklist?.[step.key]??{done:false,note:''};if(!item||typeof item!=='object'||Array.isArray(item)||typeof item.done!=='boolean')fail('Checklist steps must include a completion flag');v.checklist[step.key]={done:item.done,note:text(item.note??'',1000)};}
 return v;
}
async function save(db,b,user,{legacy=false,store}={}){
 if(!b||typeof b!=='object'||Array.isArray(b))fail('Send work order details');if(!['owner','admin','technician'].includes(user?.role))fail('Your role cannot change field work',403);
 const branch=uuid(b.branch_id),id=b.id?uuid(b.id):null,actor=user.username;
 await require('./isp-platform').allowed(db,user,branch);
 return db.transaction(async()=>{
  await require('./isp-connection').writable(db);
  let old,requestId;if(id){old=await db.get('SELECT * FROM isp_work_orders WHERE id=$1 AND branch_id=$2 FOR UPDATE',[id,branch]);if(!old)fail('Work order not found in this branch',404);if(!Number.isSafeInteger(b.expected_revision)||b.expected_revision!==old.revision)fail('Work order changed. Refresh before saving.',409);}
  else{requestId=b.request_id?uuid(b.request_id):legacy?randomUUID():uuid(b.request_id);await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[branch+':work-request:'+requestId]);}
  const v=normalize(b,old),fingerprint=createHash('sha256').update(JSON.stringify(v)).digest('hex');
  if(requestId){const previous=await db.get('SELECT * FROM isp_work_order_requests WHERE branch_id=$1 AND request_id=$2',[branch,requestId]);if(previous){const legacyValues={...v};delete legacyValues.duration_minutes;delete legacyValues.availability_exception_reason;const legacyFingerprint=createHash('sha256').update(JSON.stringify(legacyValues)).digest('hex');if(previous.fingerprint!==fingerprint&&!(v.duration_minutes===null&&!v.availability_exception_reason&&previous.fingerprint===legacyFingerprint))fail('This request was already used for different work order details',409);return {order:await db.get('SELECT * FROM isp_work_orders WHERE id=$1 AND branch_id=$2',[previous.work_order_id,branch]),replayed:true};}}
  if(v.customer_id&&!await db.get('SELECT id FROM isp_customers WHERE id=$1 AND branch_id=$2 AND archived_at IS NULL',[v.customer_id,branch]))fail('Choose a customer in this branch',404);
  if(v.service_id){const service=await db.get('SELECT customer_id FROM isp_services WHERE id=$1 AND branch_id=$2',[v.service_id,branch]);if(!service)fail('Choose a service in this branch',404);if(v.customer_id&&v.customer_id!==service.customer_id)fail('The service belongs to a different customer',409);v.customer_id=service.customer_id;}
  if(old&&old.state!=='open'&&(v.kind!==old.kind||v.service_id!==old.service_id||v.customer_id!==old.customer_id))fail('Reopen the work order before changing its work type or service',409);
  transition(old?.state,v.state,b.reason??'');
  if(v.assigned_to&&(!old||v.assigned_to!==old.assigned_to||v.state==='completed'&&old.state!=='completed'))await eligibleAssignee(db,branch,v.assigned_to);
  if(v.state==='completed'){
   if(old?.state!=='in_progress'&&old?.state!=='completed')fail('Start the work order before completing it',409);
   if(!v.completion_notes)fail('Record completion notes before closing the job');
   if(v.kind==='installation'&&(!v.service_id||!v.assigned_to||STEPS.some(s=>!v.checklist[s.key].done)))fail('Installation completion requires a service, technician and all checklist steps',409);
  }
  const scheduleChanged=!old||v.scheduled_at!==(old.scheduled_at instanceof Date?old.scheduled_at.toISOString():old.scheduled_at)||v.duration_minutes!==old.duration_minutes||v.assigned_to!==old.assigned_to||v.availability_exception_reason!==old.availability_exception_reason;
  if(scheduleChanged)v.availability_exception_reason=Object.hasOwn(b,'availability_exception_reason')?text(b.availability_exception_reason,1000):'';
  if(scheduleChanged&&v.availability_exception_reason&&!['owner','admin'].includes(user.role))fail('Only administrators may review an availability exception',403);
  await require('./isp-work-schedule').actor(db,user,scheduleChanged?v.availability_exception_reason:'');
  const at=new Date().toISOString(),checklist={};for(const step of STEPS){const item=v.checklist[step.key],prior=old?.checklist?.[step.key];checklist[step.key]=prior&&prior.done===item.done&&prior.note===item.note?prior:{...item,actor,at};}
  const values=[v.customer_id,v.service_id,v.title,v.kind,v.priority,v.assigned_to,v.notes,v.state,v.scheduled_at,JSON.stringify(checklist),v.completion_notes,v.duration_minutes,v.availability_exception_reason];
  const order=old?await db.get('UPDATE isp_work_orders SET customer_id=$1,service_id=$2,title=$3,kind=$4,priority=$5,assigned_to=$6,notes=$7,state=$8,scheduled_at=$9,checklist=$10,completion_notes=$11,duration_minutes=$12,availability_exception_reason=$13,revision=revision+1,updated_at=now() WHERE id=$14 AND branch_id=$15 RETURNING *',[...values,id,branch]):await db.get('INSERT INTO isp_work_orders(customer_id,service_id,title,kind,priority,assigned_to,notes,state,scheduled_at,checklist,completion_notes,duration_minutes,availability_exception_reason,id,branch_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *',[...values,randomUUID(),branch]);
  if(requestId)await db.query('INSERT INTO isp_work_order_requests(branch_id,request_id,fingerprint,work_order_id) VALUES($1,$2,$3,$4)',[branch,requestId,fingerprint,order.id]);
  const billing=order.kind==='installation'&&order.state==='completed'&&old?.state==='in_progress'?await require('./isp-billing-automation').installationCompleted(db,store,order,b):null;
  const action=old?'work-order.update':'work-order.create';await db.query('INSERT INTO isp_work_order_events(branch_id,work_order_id,actor,action,from_state,to_state,details) VALUES($1,$2,$3,$4,$5,$6,$7)',[branch,order.id,actor,action,old?.state||null,order.state,JSON.stringify({revision:order.revision,reason:text(b.reason??'',1000),before:old?normalize({},old):null,after:normalize({},order),...(billing?{billing}:{} )})]);
  await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[branch,actor,action,order.id]);return {order,replayed:false,...(billing?{billing}:{})};
 }).catch(error=>{throw require('./isp-work-schedule').mapped(error);});
}
async function list(db,branch){const orders=await db.all('SELECT * FROM isp_work_orders WHERE branch_id=$1 AND NOT EXISTS(SELECT 1 FROM isp_customers ac WHERE ac.id=isp_work_orders.customer_id AND ac.branch_id=isp_work_orders.branch_id AND ac.archived_at IS NOT NULL) ORDER BY CASE priority WHEN \'urgent\' THEN 0 WHEN \'high\' THEN 1 WHEN \'normal\' THEN 2 ELSE 3 END,scheduled_at NULLS LAST,created_at DESC LIMIT 1000',[branch]),summary=await db.get("SELECT count(*) FILTER(WHERE state='open') AS open,count(*) FILTER(WHERE state='in_progress') AS in_progress,count(*) FILTER(WHERE state='completed') AS completed,count(*) FILTER(WHERE state IN ('open','in_progress') AND scheduled_at<now()) AS overdue FROM isp_work_orders WHERE branch_id=$1 AND NOT EXISTS(SELECT 1 FROM isp_customers ac WHERE ac.id=isp_work_orders.customer_id AND ac.branch_id=isp_work_orders.branch_id AND ac.archived_at IS NOT NULL)",[branch]);return {orders,summary,checklist_steps:STEPS,assignees:await assignees(db,branch),transition_contract:TRANSITIONS,limit:1000};}
async function handle({db,json,readBody,store},req,res,method,route,branch,user){
 if(!['work-orders','work-order-save','work-order-state','work-order-history'].includes(route))return false;
 await require('./isp-platform').allowed(db,user,branch);
 if(method==='GET'&&route==='work-orders'){json(res,200,await list(db,branch));return true;}
 if(method==='GET'&&route==='work-order-history'){const id=uuid(new URL(req.url,'http://localhost').searchParams.get('id'));if(!await db.get('SELECT id FROM isp_work_orders WHERE id=$1 AND branch_id=$2',[id,branch]))fail('Work order not found',404);json(res,200,{events:await db.all('SELECT * FROM isp_work_order_events WHERE work_order_id=$1 AND branch_id=$2 ORDER BY id DESC LIMIT 100',[id,branch])});return true;}
 if(method!=='POST'||route==='work-order-history')fail('Unsupported work order operation',405);
 if(!['owner','admin','technician'].includes(user.role))fail('Your role cannot change field work',403);
 const b=await readBody(req);json(res,200,await save(db,{...b,branch_id:branch},user,{legacy:route==='work-orders',store}));return true;
}
module.exports={initialize,normalize,save,list,handle,assignees,STEPS,TRANSITIONS,transition};
