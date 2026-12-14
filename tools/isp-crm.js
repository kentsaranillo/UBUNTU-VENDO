'use strict';

const {randomUUID,createHash}=require('node:crypto');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
const uuid=value=>{if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(String(value)))fail('Choose a valid record');return String(value).toLowerCase();};
function object(value){if(!value||typeof value!=='object'||Array.isArray(value))fail('Send a JSON object');return value;}
function label(value,max=120){if(typeof value!=='string')fail('A name is required');const name=value.trim();if(!name||name.length>max||/[\x00-\x1f\x7f]/.test(name))fail('Use a name of 1–'+max+' characters without control characters');return name;}
function revision(value){if(!Number.isSafeInteger(value)||value<0)fail('Reload the record before saving its revision',409);return value;}
const PLAN_COLUMNS='id,branch_id,code,name,access_kind,monthly_centavos,download_kbps,upload_kbps,billing_mode,payment_terms_days,grace_days,enabled,revision,created_at,updated_at';
const SERVICE_COLUMNS='id,branch_id,customer_id,name,gateway_id,kind,monthly_centavos,state,created_at';
const STAGES=['lead','pending_install','ready','closed'];

async function initialize(db){
 await db.transaction(async()=>{
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-crm-ddl:'+(db.schema||'public')]);
  await db.query(`
   CREATE TABLE IF NOT EXISTS isp_plans(
    id uuid PRIMARY KEY,branch_id uuid NOT NULL REFERENCES isp_branches(id),code text NOT NULL,name text NOT NULL,
    access_kind text NOT NULL CHECK(access_kind IN ('pppoe','ipoe')),
    monthly_centavos bigint NOT NULL CHECK(monthly_centavos BETWEEN 1 AND 100000000),
    download_kbps integer NOT NULL CHECK(download_kbps BETWEEN 64 AND 10000000),
    upload_kbps integer NOT NULL CHECK(upload_kbps BETWEEN 64 AND 10000000),
    enabled boolean NOT NULL DEFAULT true,revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
    created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE(branch_id,code),UNIQUE(id,branch_id));
   ALTER TABLE isp_plans ADD COLUMN IF NOT EXISTS billing_mode text NOT NULL DEFAULT 'prepaid' CHECK(billing_mode IN ('prepaid','postpaid'));
   ALTER TABLE isp_plans ADD COLUMN IF NOT EXISTS payment_terms_days integer NOT NULL DEFAULT 0 CHECK(payment_terms_days BETWEEN 0 AND 31);
   ALTER TABLE isp_plans ADD COLUMN IF NOT EXISTS grace_days integer NOT NULL DEFAULT 0 CHECK(grace_days BETWEEN 0 AND 31);
   CREATE INDEX IF NOT EXISTS isp_plans_branch ON isp_plans(branch_id,enabled,code);
   CREATE TABLE IF NOT EXISTS isp_service_plan_snapshots(
    service_id uuid PRIMARY KEY REFERENCES isp_services(id),branch_id uuid NOT NULL REFERENCES isp_branches(id),
    plan_id uuid NOT NULL,plan_revision bigint NOT NULL,snapshot jsonb NOT NULL,
    request_id uuid NOT NULL,request_payload_hash text NOT NULL CHECK(request_payload_hash ~ '^[a-f0-9]{64}$'),
    created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(branch_id,request_id),
    FOREIGN KEY(plan_id,branch_id) REFERENCES isp_plans(id,branch_id));
   CREATE INDEX IF NOT EXISTS isp_service_plan_branch ON isp_service_plan_snapshots(branch_id,plan_id);
   CREATE OR REPLACE FUNCTION isp_crm_snapshot_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'A sold service plan snapshot is immutable'; END $$;
   DROP TRIGGER IF EXISTS isp_service_plan_immutable ON isp_service_plan_snapshots;
   CREATE TRIGGER isp_service_plan_immutable BEFORE UPDATE OR DELETE ON isp_service_plan_snapshots FOR EACH ROW EXECUTE FUNCTION isp_crm_snapshot_immutable();
   CREATE TABLE IF NOT EXISTS isp_customer_profiles(
    customer_id uuid PRIMARY KEY,branch_id uuid NOT NULL REFERENCES isp_branches(id),stage text NOT NULL CHECK(stage IN ('lead','pending_install','ready','closed')),
    revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),updated_at timestamptz NOT NULL DEFAULT now(),updated_by text NOT NULL,
    FOREIGN KEY(customer_id,branch_id) REFERENCES isp_customers(id,branch_id));
   CREATE INDEX IF NOT EXISTS isp_customer_stage_branch ON isp_customer_profiles(branch_id,stage);
   CREATE INDEX IF NOT EXISTS isp_crm_services_customer ON isp_services(branch_id,customer_id,created_at DESC);
   CREATE INDEX IF NOT EXISTS isp_crm_invoices_customer ON isp_invoices(branch_id,customer_id,created_at DESC);
   CREATE INDEX IF NOT EXISTS isp_crm_payments_invoice ON isp_payments(invoice_id,created_at DESC);
   CREATE INDEX IF NOT EXISTS isp_crm_orders_customer ON isp_work_orders(branch_id,customer_id,created_at DESC);
   CREATE INDEX IF NOT EXISTS isp_crm_audit_record ON isp_audit(branch_id,record_id,id DESC);
  `);
 });
}
function validatePlan(input,prior=null){
 object(input);const p={...prior,...input},code=label(p.code,32).toUpperCase();
 if(!/^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(code))fail('Plan code uses letters, numbers, dashes or underscores');
 const name=label(p.name),access_kind=p.access_kind;if(!['pppoe','ipoe'].includes(access_kind))fail('Choose PPPoE or IPoE');
 if(!Number.isSafeInteger(p.monthly_centavos)||p.monthly_centavos<1||p.monthly_centavos>100000000)fail('Monthly fee must use integer centavos between 1 and 100,000,000');
 for(const key of ['download_kbps','upload_kbps'])if(!Number.isInteger(p[key])||p[key]<64||p[key]>10000000)fail('Speeds must be 64–10,000,000 kbps');
 const enabled=Object.hasOwn(input,'enabled')?input.enabled:prior?.enabled??true;if(typeof enabled!=='boolean')fail('Plan availability must be true or false');
 return {code,name,access_kind,monthly_centavos:p.monthly_centavos,download_kbps:p.download_kbps,upload_kbps:p.upload_kbps,...require('./isp-billing-terms').normalize(p),enabled};
}
async function audit(db,branch,actor,action,id){await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[branch,actor,action,id]);}
async function savePlan(db,branch,input,actor){
 uuid(branch);object(input);if(Object.hasOwn(input,'apply_existing_next_cycle')&&typeof input.apply_existing_next_cycle!=='boolean')fail('Choose whether to apply terms next cycle');if(input.apply_existing_next_cycle&&!input.id)fail('Save a plan before applying its terms to existing clients');const expected=revision(input.expected_revision),id=input.id?uuid(input.id):null;
 return db.transaction(async()=>{
  await require('./isp-connection').writable(db);
  const prior=id?await db.get('SELECT '+PLAN_COLUMNS+' FROM isp_plans WHERE id=$1 AND branch_id=$2 FOR UPDATE',[id,branch]):null;
  if(id&&!prior)fail('Plan not found in this branch',404);
  if(prior?prior.revision!==expected:expected!==0)fail('This plan changed. Reload before saving.',409);
  const p=validatePlan(input,prior),args=[p.code,p.name,p.access_kind,p.monthly_centavos,p.download_kbps,p.upload_kbps,p.enabled,p.billing_mode,p.payment_terms_days,p.grace_days];
  let result;
  try{result=prior?await db.get('UPDATE isp_plans SET code=$1,name=$2,access_kind=$3,monthly_centavos=$4,download_kbps=$5,upload_kbps=$6,enabled=$7,billing_mode=$8,payment_terms_days=$9,grace_days=$10,revision=revision+1,updated_at=now() WHERE id=$11 AND branch_id=$12 RETURNING '+PLAN_COLUMNS,[...args,id,branch]):await db.get('INSERT INTO isp_plans(code,name,access_kind,monthly_centavos,download_kbps,upload_kbps,enabled,billing_mode,payment_terms_days,grace_days,id,branch_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING '+PLAN_COLUMNS,[...args,randomUUID(),branch]);}
  catch(error){if(error.code==='23505')fail('A plan with this code already exists in the branch',409);throw error;}
  await audit(db,branch,actor,prior?(p.enabled?'crm.plan_updated':'crm.plan_archived'):'crm.plan_created',result.id);
  if(input.apply_existing_next_cycle)result.policy_rollout=await require('./isp-policy-rollout').queue(db,branch,result,actor);
  return result;
 });
}
function requestedService(input){
 object(input);for(const key of Object.keys(input))if(!['request_id','customer_id','plan_id','gateway_id','name','expected_plan_revision','client_billing'].includes(key))fail('Unsupported planned-service fields');
 const expected=revision(input.expected_plan_revision);if(expected<1)fail('Reload the quoted plan before creating a service',409);
 return {request_id:uuid(input.request_id),customer_id:uuid(input.customer_id),plan_id:uuid(input.plan_id),gateway_id:uuid(input.gateway_id),expected_plan_revision:expected,...(input.client_billing===undefined?{}:{client_billing:require('./isp-client-billing').normalize(input.client_billing)}),name:input.name==null||input.name===''?null:label(input.name,160)};
}
function snapshot(plan){return {id:plan.id,code:plan.code,name:plan.name,access_kind:plan.access_kind,monthly_centavos:plan.monthly_centavos,download_kbps:plan.download_kbps,upload_kbps:plan.upload_kbps,revision:plan.revision,...require('./isp-billing-terms').normalize(plan),currency:'PHP'};}
async function serviceWithPlan(db,branch,id){
 const row=await db.get('SELECT '+SERVICE_COLUMNS+' FROM isp_services WHERE id=$1 AND branch_id=$2',[id,branch]);
 if(!row)fail('Planned service not found in this branch',404);
 const plan=await db.get('SELECT plan_id AS id,plan_revision AS revision,snapshot,created_at FROM isp_service_plan_snapshots WHERE service_id=$1 AND branch_id=$2',[id,branch]);
 return {...row,plan:plan||null};
}
async function createService(db,branch,input,actor){
 uuid(branch);const b=requestedService(input),hash=createHash('sha256').update(JSON.stringify({customer_id:b.customer_id,plan_id:b.plan_id,gateway_id:b.gateway_id,name:b.name,expected_plan_revision:b.expected_plan_revision,...(b.client_billing?{client_billing:b.client_billing}:{})})).digest('hex');
 return db.transaction(async()=>{
  await require('./isp-connection').writable(db);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['crm-service:'+branch+':'+b.request_id]);
  const previous=await db.get('SELECT service_id,request_payload_hash FROM isp_service_plan_snapshots WHERE branch_id=$1 AND request_id=$2',[branch,b.request_id]);
  if(previous){if(previous.request_payload_hash!==hash)fail('This request ID was already used with different service details',409);return {service:await serviceWithPlan(db,branch,previous.service_id),replayed:true};}
  const customer=await db.get('SELECT id FROM isp_customers WHERE id=$1 AND branch_id=$2 AND archived_at IS NULL FOR SHARE',[b.customer_id,branch]);if(!customer)fail('Customer not found in this branch',404);
  const gateway=await db.get('SELECT id FROM isp_gateways WHERE id=$1 AND branch_id=$2 AND NOT revoked FOR SHARE',[b.gateway_id,branch]);if(!gateway)fail('Choose an available gateway in this branch',404);
  const plan=await db.get('SELECT '+PLAN_COLUMNS+' FROM isp_plans WHERE id=$1 AND branch_id=$2 FOR SHARE',[b.plan_id,branch]);if(!plan)fail('Plan not found in this branch',404);if(plan.revision!==b.expected_plan_revision)fail('This plan changed after it was quoted. Reload its price and speeds before creating the service.',409);if(!plan.enabled)fail('This plan is archived. Choose an available plan.',409);
  const id=randomUUID();
  await db.query("INSERT INTO isp_services(id,branch_id,customer_id,name,gateway_id,kind,monthly_centavos,state) VALUES($1,$2,$3,$4,$5,$6,$7,'planned')",[id,branch,b.customer_id,b.name||plan.name,b.gateway_id,plan.access_kind,plan.monthly_centavos]);
  await db.query('INSERT INTO isp_service_plan_snapshots(service_id,branch_id,plan_id,plan_revision,snapshot,request_id,request_payload_hash) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,branch,plan.id,plan.revision,JSON.stringify({...snapshot(plan),...(b.client_billing?require('./isp-client-billing').resolve(plan,b.client_billing):{})}),b.request_id,hash]);
  await audit(db,branch,actor,'crm.service_planned',id);
  return {service:await serviceWithPlan(db,branch,id),replayed:false};
 });
}
async function setStage(db,branch,input,actor){
 uuid(branch);object(input);const customer=uuid(input.customer_id),expected=revision(input.expected_revision),stage=input.stage;if(!STAGES.includes(stage))fail('Choose lead, pending installation, ready or closed');
 return db.transaction(async()=>{
  await require('./isp-connection').writable(db);
  if(!await db.get('SELECT id FROM isp_customers WHERE id=$1 AND branch_id=$2 FOR UPDATE',[customer,branch]))fail('Customer not found in this branch',404);
  const prior=await db.get('SELECT customer_id,stage,revision FROM isp_customer_profiles WHERE customer_id=$1 AND branch_id=$2 FOR UPDATE',[customer,branch]);
  if(prior?prior.revision!==expected:expected!==0)fail('This customer stage changed. Reload before saving.',409);
  const profile=prior?await db.get('UPDATE isp_customer_profiles SET stage=$1,revision=revision+1,updated_by=$2,updated_at=now() WHERE customer_id=$3 AND branch_id=$4 RETURNING customer_id,stage,revision,updated_at,updated_by',[stage,actor,customer,branch]):await db.get('INSERT INTO isp_customer_profiles(customer_id,branch_id,stage,updated_by) VALUES($1,$2,$3,$4) RETURNING customer_id,stage,revision,updated_at,updated_by',[customer,branch,stage,actor]);
  await audit(db,branch,actor,'crm.customer_stage_'+stage,customer);return {profile:{...profile,informational:true}};
 });
}
async function customerDetail(db,branch,customer){
 uuid(branch);uuid(customer);
 const contact=await db.get('SELECT id,branch_id,name,phone,address,reference,revision,created_at FROM isp_customers WHERE id=$1 AND branch_id=$2',[customer,branch]);if(!contact)fail('Customer not found in this branch',404);
 const params=[branch,customer];
 const [profile,services,policies,activations,plans,gateways,invoices,payments,totals,orders,history]=await Promise.all([
  db.get('SELECT customer_id,stage,revision,updated_at,updated_by FROM isp_customer_profiles WHERE branch_id=$1 AND customer_id=$2',params),
  db.all('SELECT '+SERVICE_COLUMNS+' FROM isp_services WHERE branch_id=$1 AND customer_id=$2 ORDER BY created_at DESC,id LIMIT 1000',params),
  db.all(`SELECT p.service_id,p.enabled,p.suspended,p.access_kind,p.username,p.mac,p.ip_address,p.download_kbps,p.upload_kbps,p.billing_start::text,p.billing_day,p.next_bill_date::text,p.grace_days,p.billing_mode,p.payment_terms_days,p.postpaid_until,p.access_expires_at,p.access_base_until,p.roaming,p.offline_seconds,p.paid_until,p.revision,p.config_revision,p.last_reconciled_at,p.last_error,p.updated_at,(SELECT jsonb_build_object('effective_start',pc.effective_start,'terms',pc.terms,'plan_revision',pc.plan_revision) FROM isp_plan_policy_changes pc WHERE pc.service_id=p.service_id AND pc.state='pending') AS next_cycle_policy,(length(p.password_cipher)>0) AS password_set FROM isp_service_policies p JOIN isp_services s ON s.id=p.service_id WHERE s.branch_id=$1 AND s.customer_id=$2`,params),
  db.all(`SELECT c.service_id,c.id,c.revision,c.state,c.error,c.created_at,c.applied_at,jsonb_build_object('enabled',c.desired->'enabled','expires_at',c.desired->'expires_at') AS desired FROM isp_activation_commands c JOIN isp_services s ON s.id=c.service_id JOIN isp_service_policies p ON p.service_id=c.service_id AND p.revision=c.revision WHERE s.branch_id=$1 AND s.customer_id=$2`,params),
  db.all('SELECT x.service_id,x.plan_id AS id,x.plan_revision AS revision,x.snapshot,x.created_at FROM isp_service_plan_snapshots x JOIN isp_services s ON s.id=x.service_id AND s.branch_id=x.branch_id WHERE s.branch_id=$1 AND s.customer_id=$2',params),
  db.all(`SELECT DISTINCT g.id,g.name,g.local_node,g.revoked,g.last_seen_at,jsonb_build_object('subscriber_state',g.telemetry->'subscriber_state','active_subscribers',g.telemetry->'active_subscribers','subscriber_sampled_at',g.telemetry->'subscriber_sampled_at') AS telemetry FROM isp_gateways g JOIN isp_services s ON s.gateway_id=g.id AND s.branch_id=g.branch_id WHERE s.branch_id=$1 AND s.customer_id=$2`,params),
  db.all('SELECT id,branch_id,customer_id,reference,description,amount_centavos,paid_centavos,due_date::text,created_at FROM isp_invoices WHERE branch_id=$1 AND customer_id=$2 ORDER BY created_at DESC,id LIMIT 100',params),
  db.all('SELECT p.id,p.branch_id,p.invoice_id,p.amount_centavos,p.reference,p.method,p.actor,p.created_at,i.reference AS invoice_reference FROM isp_payments p JOIN isp_invoices i ON i.id=p.invoice_id AND i.branch_id=p.branch_id WHERE i.branch_id=$1 AND i.customer_id=$2 ORDER BY p.created_at DESC,p.id LIMIT 100',params),
  db.get(`SELECT count(*) AS invoice_count,coalesce(sum(amount_centavos),0) AS invoiced_centavos,coalesce(sum(paid_centavos),0) AS paid_centavos,coalesce(sum(amount_centavos-paid_centavos),0) AS outstanding_centavos,coalesce(sum(amount_centavos-paid_centavos) FILTER(WHERE due_date<(now() AT TIME ZONE 'Asia/Manila')::date),0) AS overdue_centavos FROM isp_invoices WHERE branch_id=$1 AND customer_id=$2`,params),
  db.all('SELECT id,branch_id,customer_id,service_id,kind,priority,scheduled_at,revision,checklist,completion_notes,title,assigned_to,state,notes,created_at,updated_at FROM isp_work_orders WHERE branch_id=$1 AND customer_id=$2 ORDER BY created_at DESC,id LIMIT 50',params),
  db.all(`SELECT a.actor,a.action,a.created_at,a.record_id FROM isp_audit a WHERE a.branch_id=$1 AND (a.record_id=($2::uuid)::text OR a.record_id IN (SELECT id::text FROM isp_services WHERE branch_id=$1 AND customer_id=$2) OR a.record_id IN (SELECT id::text FROM isp_invoices WHERE branch_id=$1 AND customer_id=$2) OR a.record_id IN (SELECT p.id::text FROM isp_payments p JOIN isp_invoices i ON i.id=p.invoice_id AND i.branch_id=p.branch_id WHERE i.branch_id=$1 AND i.customer_id=$2) OR a.record_id IN (SELECT id::text FROM isp_work_orders WHERE branch_id=$1 AND customer_id=$2)) ORDER BY a.id DESC LIMIT 25`,params)
 ]);
 const policyMap=new Map(policies.map(p=>[p.service_id,p])),activationMap=new Map(activations.map(c=>[c.service_id,c])),planMap=new Map(plans.map(p=>[p.service_id,p])),gatewayMap=new Map(gateways.map(g=>[g.id,g]));
 const accessRows=await db.all("SELECT service_id,access_kind,mode,username,mac,ip_address,(password_cipher<>'') AS password_set,true AS prepared FROM isp_service_access_drafts WHERE service_id=ANY($1::uuid[])",[services.map(s=>s.id)]),accessMap=new Map(accessRows.map(r=>[r.service_id,r]));
 return {customer:contact,profile:{...(profile||{customer_id:customer,stage:'existing',revision:0}),informational:true},services:services.map(s=>{const plan=planMap.get(s.id);return {...s,access_setup:accessMap.get(s.id)||null,plan:plan?{id:plan.id,revision:plan.revision,snapshot:plan.snapshot,created_at:plan.created_at}:null,policy:policyMap.get(s.id)||null,activation:activationMap.get(s.id)||null,gateway:gatewayMap.get(s.gateway_id)||null};}),invoices,payments,totals,orders,history,limits:{services:1000,invoices:100,payments:100,orders:50,history:25}};
}
async function handle({db,json,readBody},req,res,method,route,branch,user){
 if(!['plans','plan-save','service-from-plan','customer-detail','customer-stage'].includes(route))return false;
 await require('./isp-platform').allowed(db,user,branch);
 if(method==='GET'&&route==='plans'){json(res,200,{plans:await db.all('SELECT '+PLAN_COLUMNS+' FROM isp_plans WHERE branch_id=$1 ORDER BY code,id',[branch])});return true;}
 if(method==='GET'&&route==='customer-detail'){const url=new URL(req.url,'http://localhost'),detail=await customerDetail(db,branch,url.searchParams.get('customer')),edge=await require('./isp-connection').isEdge(db),owner=['owner','admin'].includes(user.role);json(res,200,{...detail,permissions:{finance:owner&&!edge,inventory:(owner||user.role==='technician')&&!edge,manage:owner&&!edge},mode:edge?'edge':'central'});return true;}
 if(!['owner','admin'].includes(user.role))fail('Only administrators can change customer plans or stages',403);
 if(method!=='POST')fail('Use POST for this customer operation',405);
 const body=await readBody(req);let result;
 if(route==='plan-save')result={plan:await savePlan(db,branch,body,user.username)};
 else if(route==='service-from-plan')result=await createService(db,branch,body,user.username);
 else if(route==='customer-stage')result=await setStage(db,branch,body,user.username);
 else fail('Use GET to read customer information',405);
 json(res,200,result);return true;
}

module.exports={initialize,handle,savePlan,createService,customerDetail,setStage,validatePlan,requestedService,snapshot,STAGES};
