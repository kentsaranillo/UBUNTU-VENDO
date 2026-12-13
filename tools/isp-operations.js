'use strict';

const {randomUUID,createHash}=require('node:crypto');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
function uuid(value){if(typeof value!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value))fail('Choose a valid record');return value.toLowerCase();}
function text(value,max,required=false,multiline=false){if(typeof value!=='string'||value.length>max||(multiline?/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/:/[\x00-\x1f\x7f]/).test(value))fail('Enter valid contact and installation details');const clean=value.trim();if(required&&!clean)fail('Enter the customer name');return clean;}
function normalizeInput(input){
 if(!input||typeof input!=='object'||Array.isArray(input))fail('Send new connection details');
 const keys=['request_id','name','phone','address','reference','plan_id','expected_plan_revision','gateway_id','service_name','assigned_to','scheduled_at','duration_minutes','availability_exception_reason','notes','subscriber_account','client_billing'];
 if(Object.keys(input).some(key=>!keys.includes(key)))fail('Unsupported new connection fields');
 if(!Number.isSafeInteger(input.expected_plan_revision)||input.expected_plan_revision<1)fail('Reload the quoted plan before starting an installation',409);
 let scheduled_at=null;if(input.scheduled_at){if(typeof input.scheduled_at!=='string'||!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(input.scheduled_at)||!Number.isFinite(Date.parse(input.scheduled_at)))fail('Installation schedule must include a timezone');scheduled_at=new Date(input.scheduled_at).toISOString();}
 return {request_id:uuid(input.request_id),name:text(input.name,120,true),phone:text(input.phone??'',60),address:text(input.address??'',500),reference:text(input.reference??'',80),plan_id:uuid(input.plan_id),expected_plan_revision:input.expected_plan_revision,gateway_id:uuid(input.gateway_id),service_name:text(input.service_name??'',160),assigned_to:text(input.assigned_to??'',80),scheduled_at,duration_minutes:require('./isp-work-schedule').duration(input.duration_minutes??null),availability_exception_reason:text(input.availability_exception_reason??'',1000),notes:text(input.notes??'',2000,false,true),...(input.client_billing===undefined?{}:{client_billing:require('./isp-client-billing').normalize(input.client_billing)}),...(input.subscriber_account===undefined?{}:{subscriber_account:require('./isp-access-setup').normalize(input.subscriber_account)})};
}
function childId(request,kind){const b=createHash('sha256').update('isp-onboarding:'+kind+':'+request).digest().subarray(0,16);b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;const h=b.toString('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;}
async function initialize(db){await db.transaction(async()=>{await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-operations-init:'+db.schema]);await db.query(`
 CREATE TABLE IF NOT EXISTS isp_onboarding_requests(
 branch_id uuid NOT NULL REFERENCES isp_branches(id),request_id uuid NOT NULL,
 fingerprint text NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
 customer_id uuid NOT NULL REFERENCES isp_customers(id),service_id uuid NOT NULL UNIQUE REFERENCES isp_services(id),
 work_order_id uuid NOT NULL UNIQUE REFERENCES isp_work_orders(id),requires_fiber boolean NOT NULL DEFAULT true,
 actor text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(branch_id,request_id));
 ALTER TABLE isp_onboarding_requests ADD COLUMN IF NOT EXISTS credential_cipher text;
 CREATE INDEX IF NOT EXISTS isp_onboarding_branch ON isp_onboarding_requests(branch_id,created_at);
 CREATE INDEX IF NOT EXISTS isp_operations_install_service ON isp_work_orders(branch_id,service_id,created_at DESC,id DESC) WHERE kind='installation';
 `);});}
async function result(db,branch,row,replayed){
 const customer=await db.get('SELECT id,branch_id,name,phone,address,reference,revision,created_at FROM isp_customers WHERE id=$1 AND branch_id=$2',[row.customer_id,branch]);
 const service=await db.get('SELECT id,branch_id,customer_id,name,gateway_id,kind,monthly_centavos,state,created_at FROM isp_services WHERE id=$1 AND branch_id=$2',[row.service_id,branch]);
 const order=await db.get('SELECT * FROM isp_work_orders WHERE id=$1 AND branch_id=$2',[row.work_order_id,branch]);
 if(!customer||!service||!order)fail('The connection record needs administrator review',409);return {customer,service,order,replayed,account:require('./isp-access-setup').publicDraft(await require('./isp-access-setup').get(db,service.id))};
}
async function onboard(db,branch,input,user,store){
 branch=uuid(branch);if(!['owner','admin'].includes(user?.role))fail('Only administrators can start a new connection',403);
 const b=normalizeInput(input),{request_id,...values}=b,actor=text(user.username,80,true),publicValues={...values,...(values.subscriber_account?{subscriber_account:require('./isp-access-setup').publicRequest(values.subscriber_account)}:{})},fingerprint=createHash('sha256').update(JSON.stringify({branch,actor,...publicValues})).digest('hex');
 return db.transaction(async()=>{
  await require('./isp-connection').writable(db);await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[branch+':onboarding:'+request_id]);
  const old=await db.get('SELECT * FROM isp_onboarding_requests WHERE branch_id=$1 AND request_id=$2',[branch,request_id]);
  if(old){const legacyValues={...publicValues};delete legacyValues.duration_minutes;delete legacyValues.availability_exception_reason;const legacyFingerprint=createHash('sha256').update(JSON.stringify({branch,actor,...legacyValues})).digest('hex');if((old.fingerprint!==fingerprint&&!(b.duration_minutes===null&&!b.availability_exception_reason&&old.fingerprint===legacyFingerprint))||!require('./isp-access-setup').sameRequest(old.credential_cipher,b.subscriber_account,store))fail('This request was already used for different connection details',409);return result(db,branch,old,true);}
  if(b.assigned_to){const assigned=await db.get("SELECT id,role FROM admin_users WHERE username=$1 AND enabled<>0",[b.assigned_to]);if(!assigned||!['owner','admin','technician'].includes(assigned.role)||!['owner','admin'].includes(assigned.role)&&!await db.get('SELECT 1 FROM isp_scopes WHERE user_id=$1 AND branch_id=$2',[assigned.id,branch]))fail('Choose an active technician assigned to this branch',409);}
  const customer=await db.get('INSERT INTO isp_customers(id,branch_id,name,phone,address,reference) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[randomUUID(),branch,b.name,b.phone,b.address,b.reference]);
  const {service}=await require('./isp-crm').createService(db,branch,{request_id:childId(request_id,'service'),customer_id:customer.id,plan_id:b.plan_id,expected_plan_revision:b.expected_plan_revision,gateway_id:b.gateway_id,name:b.service_name||null,...(b.client_billing?{client_billing:b.client_billing}:{})},actor);
  await require('./isp-access-setup').prepare(db,store,service,b.subscriber_account,actor);
  const {order}=await require('./isp-work-orders').save(db,{branch_id:branch,request_id:childId(request_id,'work'),customer_id:customer.id,service_id:service.id,title:('Install '+b.name).slice(0,160),kind:'installation',priority:'normal',assigned_to:b.assigned_to,scheduled_at:b.scheduled_at,duration_minutes:b.duration_minutes,availability_exception_reason:b.availability_exception_reason,notes:b.notes},user);
  await require('./isp-crm').setStage(db,branch,{customer_id:customer.id,stage:'pending_install',expected_revision:0},actor);
  const saved=await db.get('INSERT INTO isp_onboarding_requests(branch_id,request_id,fingerprint,customer_id,service_id,work_order_id,actor,credential_cipher) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[branch,request_id,fingerprint,customer.id,service.id,order.id,actor,require('./isp-access-setup').requestDigest(b.subscriber_account)?store.encrypt(require('./isp-access-setup').requestDigest(b.subscriber_account).toString('hex')):null]);
  await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[branch,actor,'operations.connection_planned',service.id]);
  return result(db,branch,saved,false);
 });
}
const finiteDate=v=>{const n=v instanceof Date?v.getTime():v?Date.parse(v):NaN;return Number.isFinite(n)?n:null;};
function evidence(row,clock=Date.now()){
 const steps=[],step=(key,label,state,detail)=>steps.push({key,label,state,detail}),fresh=value=>{const stamp=finiteDate(value);return stamp!==null&&stamp<=clock+5000&&clock-stamp<20000;};
 const paidAt=finiteDate(row.paid_until),paid=paidAt!==null&&paidAt>clock;
 const eligible=row.policy_id?require('./isp-billing').entitlementUntil({enabled:row.policy_enabled,suspended:row.suspended,paid_until:row.paid_until,grace_days:row.grace_days,billing_start:row.billing_start,service_state:row.service_state,billing_mode:row.billing_mode,postpaid_until:row.postpaid_until,access_expires_at:row.access_expires_at,access_base_until:row.access_base_until},new Date(clock)):null;
 const gatewayFresh=finiteDate(row.gateway_seen_at)!==null&&clock-finiteDate(row.gateway_seen_at)<45000&&finiteDate(row.gateway_seen_at)<=clock+5000&&fresh(row.subscriber_sampled_at);
 const reconciled=finiteDate(row.policy_reconciled_at)!==null&&finiteDate(row.policy_reconciled_at)>=finiteDate(row.policy_updated_at);
 const expires=finiteDate(row.desired_expires_at),matching=Boolean(reconciled&&row.command_gateway_matches&&row.policy_id&&row.command_revision===row.policy_revision&&row.command_enabled===true&&row.command_state==='applied'&&eligible&&expires===Date.parse(eligible));
 const confirmed=Boolean(matching&&!row.gateway_revoked&&gatewayFresh&&row.subscriber_state==='applied');
 step('plan','Service terms',row.plan_revision||row.monthly_centavos>0?'complete':'pending',row.plan_revision?'Quoted plan revision '+row.plan_revision+' recorded':'Custom service terms; review price and speeds');
 step('installation','Installation',row.install_state==='completed'?'complete':row.install_state==='cancelled'?'blocked':'pending',row.install_state==='completed'?'Technician checklist completed; operator-recorded evidence':row.install_id?'Work order '+row.install_state:'No installation work order recorded');
 const fiberRequired=Boolean(row.requires_fiber||row.attachment_id||row.kind==='ftth');
 step('fiber','Fiber assignment',row.fiber_state==='connected'?'complete':row.attachment_id?'pending':fiberRequired?'blocked':'unknown',row.attachment_id?'Physical circuit '+row.fiber_state+'; does not confirm ONU status':fiberRequired?'Reserve an ONU and a NAP port':'No FTTH assignment recorded for this service');
 step('device','ONU provisioning',row.attachment_id?'unknown':fiberRequired?'blocked':'unknown',row.attachment_id?'Recorded hardware requires a model-qualified device read-back; no live ONU proof':'No independently verified ONU provisioning');
 step('billing','Billing policy',!row.policy_id?'pending':!row.policy_enabled||row.suspended?'blocked':'complete',!row.policy_id?'Configure billing dates and subscriber credentials':row.suspended?'Policy is suspended':!row.policy_enabled?'Policy is disabled':'Recurring billing enabled');
 step('payment',row.billing_mode==='postpaid'?'Postpaid eligibility':'Paid term',paid||row.billing_mode==='postpaid'&&eligible?'complete':'pending',row.billing_mode==='postpaid'&&eligible?'Postpaid access within agreed payment terms':paid?'Paid until '+new Date(paidAt).toISOString():eligible?'Paid term ended; access is within configured grace':'No current paid term');
 step('access','Gateway activation',confirmed?'complete':row.command_state==='failed'||row.gateway_revoked?'blocked':!eligible?'pending':!gatewayFresh?'unknown':'pending',confirmed?(row.billing_mode==='postpaid'?'Postpaid command applied; gateway report fresh':paid?'Current enabled command applied; gateway report fresh':'Enabled during grace; current command applied and report fresh'):row.gateway_revoked?'Assigned gateway revoked':row.command_state==='failed'?'Gateway rejected activation':!eligible?'Requires an enabled policy and eligible paid or grace term':!gatewayFresh?'Gateway subscriber report is delayed or missing':!reconciled?'Saved policy awaits billing reconciliation':'Awaiting current policy revision and matching expiry acknowledgment');
 const targets={plan:'customers',installation:'work',fiber:'ftth',device:'ftth',billing:'recurring',payment:'billing',access:'nms'};
 const actionable=steps.filter(s=>s.key!=='device'&&(s.key!=='fiber'||fiberRequired)),nextStep=actionable.find(s=>s.state!=='complete')||steps.find(s=>s.key==='device'&&fiberRequired&&s.state!=='complete');
 const context={service_id:row.service_id,customer_id:row.customer_id,gateway_id:row.gateway_id||null,install_id:row.install_id||null,attachment_id:row.attachment_id||null,invoice_id:row.invoice_id||null};
 return {...context,customer_name:row.customer_name,service_name:row.service_name,steps,ready:confirmed,next:nextStep?{key:nextStep.key,label:({plan:'Review service terms',installation:'Complete installation',fiber:'Assign fiber resources',device:'Verify ONU on equipment',billing:'Configure billing policy',payment:'Review invoice and payment',access:'Check gateway activation'})[nextStep.key],target:targets[nextStep.key],context}:{key:'complete',label:'Review customer',target:'customers',context},evidence_scope:'Gateway application acknowledgment and cached gateway health; not an individual ONU or live subscriber-session test'};
}
async function list(db,branch){
 branch=uuid(branch);const rows=await db.all(`WITH selected AS (SELECT v.* FROM isp_services v JOIN isp_customers c ON c.id=v.customer_id AND c.branch_id=v.branch_id WHERE v.branch_id=$1 AND c.archived_at IS NULL ORDER BY v.created_at DESC,v.id LIMIT 1001)
 SELECT s.id AS service_id,s.customer_id,s.gateway_id,s.name AS service_name,s.kind,s.monthly_centavos,s.state AS service_state,c.name AS customer_name,i.id AS invoice_id,
 x.plan_revision,o.requires_fiber,w.id AS install_id,w.state AS install_state,f.id AS attachment_id,f.state AS fiber_state,
 p.service_id AS policy_id,p.enabled AS policy_enabled,p.suspended,p.billing_start::text,p.paid_until,p.grace_days,p.billing_mode,p.postpaid_until,p.access_expires_at,p.access_base_until,p.revision AS policy_revision,p.last_reconciled_at AS policy_reconciled_at,p.updated_at AS policy_updated_at,
 a.revision AS command_revision,a.state AS command_state,(a.gateway_id=s.gateway_id) AS command_gateway_matches,(a.desired->'enabled') AS command_enabled,a.desired->>'expires_at' AS desired_expires_at,
 g.revoked AS gateway_revoked,g.last_seen_at AS gateway_seen_at,g.telemetry->>'subscriber_sampled_at' AS subscriber_sampled_at,g.telemetry->>'subscriber_state' AS subscriber_state
 FROM selected s JOIN isp_customers c ON c.id=s.customer_id AND c.branch_id=s.branch_id
 LEFT JOIN isp_service_plan_snapshots x ON x.service_id=s.id AND x.branch_id=s.branch_id
 LEFT JOIN isp_onboarding_requests o ON o.service_id=s.id AND o.branch_id=s.branch_id
 LEFT JOIN LATERAL(SELECT id,state FROM isp_work_orders WHERE branch_id=s.branch_id AND service_id=s.id AND kind='installation' ORDER BY created_at DESC,id DESC LIMIT 1) w ON true
 LEFT JOIN LATERAL(SELECT id,state FROM isp_fiber_attachments WHERE branch_id=s.branch_id AND service_id=s.id AND state<>'released' ORDER BY created_at DESC,id DESC LIMIT 1) f ON true
 LEFT JOIN isp_service_policies p ON p.service_id=s.id
 LEFT JOIN LATERAL(SELECT inv.id FROM isp_billing_periods bp JOIN isp_invoices inv ON inv.id=bp.invoice_id AND inv.branch_id=s.branch_id AND inv.customer_id=s.customer_id WHERE bp.service_id=s.id AND bp.period_start<=(now() AT TIME ZONE 'Asia/Manila')::date AND inv.paid_centavos<inv.amount_centavos ORDER BY bp.period_start,inv.created_at,inv.id LIMIT 1) i ON true
 LEFT JOIN isp_activation_commands a ON a.service_id=s.id AND a.revision=p.revision
 LEFT JOIN isp_gateways g ON g.id=s.gateway_id AND g.branch_id=s.branch_id ORDER BY s.created_at DESC,s.id`,[branch]);
 const truncated=rows.length>1000,services=rows.slice(0,1000).map(row=>evidence(row));
 const summary=await db.get(`SELECT (SELECT count(*) FROM isp_customers WHERE branch_id=$1 AND archived_at IS NULL) AS customers,(SELECT count(*) FROM isp_services WHERE branch_id=$1) AS services,(SELECT count(*) FROM isp_work_orders WHERE branch_id=$1 AND NOT EXISTS(SELECT 1 FROM isp_customers ac WHERE ac.id=isp_work_orders.customer_id AND ac.branch_id=isp_work_orders.branch_id AND ac.archived_at IS NOT NULL) AND kind='installation' AND state IN ('open','in_progress')) AS pending_installations,(SELECT count(*) FROM isp_service_policies p JOIN isp_services s ON s.id=p.service_id WHERE s.branch_id=$1 AND p.enabled AND NOT p.suspended AND (coalesce(p.access_expires_at,(CASE WHEN p.billing_mode='postpaid' THEN p.postpaid_until ELSE p.paid_until END)+p.grace_days*interval '1 day') IS NULL OR coalesce(p.access_expires_at,(CASE WHEN p.billing_mode='postpaid' THEN p.postpaid_until ELSE p.paid_until END)+p.grace_days*interval '1 day')<=now())) AS awaiting_payment,(SELECT count(*) FROM isp_activation_commands a JOIN isp_service_policies p ON p.service_id=a.service_id AND p.revision=a.revision JOIN isp_services s ON s.id=a.service_id WHERE s.branch_id=$1 AND a.state IN ('pending','applying','failed')) AS activation_pending`,[branch]);
 return {services,summary,limits:{services:1000},truncated,sampled_at:new Date().toISOString()};
}
async function handle({db,json,readBody,store},req,res,method,route,branch,user){
 if(!['operations','onboard'].includes(route))return false;await require('./isp-platform').allowed(db,user,branch);
 if(route==='operations'&&method==='GET'){const value=await list(db,branch);json(res,200,{...value,permissions:{onboard:['owner','admin'].includes(user.role)&&!await require('./isp-connection').isEdge(db)}});return true;}
 if(route==='onboard'&&method==='POST'){json(res,200,await onboard(db,branch,await readBody(req),user,store));return true;}
 fail('Unsupported operations request',405);
}
module.exports={initialize,normalizeInput,onboard,list,evidence,handle};
