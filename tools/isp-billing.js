'use strict';

const {randomUUID,createHash}=require('node:crypto');
const net=require('node:net');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
const identifier=value=>{if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(String(value)))fail('Choose a valid service');return value;};
const DAY=86400000;
function civil(value){
 // pg's DATE decoder may return a local-midnight Date; preserve its civil day.
 const s=value instanceof Date?`${value.getFullYear()}-${String(value.getMonth()+1).padStart(2,'0')}-${String(value.getDate()).padStart(2,'0')}`:String(value||'');
 if(!/^\d{4}-\d{2}-\d{2}$/.test(s)||!Number.isFinite(Date.parse(s))||new Date(s).toISOString().slice(0,10)!==s)fail('Use a valid YYYY-MM-DD billing date');
 return s;
}
function nowDate(value=new Date()){
 const d=value instanceof Date?value:new Date(value);
 if(!Number.isFinite(d.getTime()))fail('Invalid billing clock');
 return d;
}
function localDate(value){
 const parts=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(nowDate(value));
 const p=Object.fromEntries(parts.map(v=>[v.type,v.value]));return `${p.year}-${p.month}-${p.day}`;
}
function boundary(value){return new Date(civil(value)+'T00:00:00+08:00');}
function entitlementUntil(policy,clock=new Date()){
 const now=nowDate(clock),base=policy.access_base_until||(policy.billing_mode==='postpaid'?policy.postpaid_until:policy.paid_until),until=base?new Date(base):null;
 if(policy.customer_archived_at||!policy.enabled||policy.suspended||policy.service_state==='closed'||policy.actual_state==='closed'||!until||!Number.isFinite(until.getTime()))return null;
 const grace=Number(policy.grace_days||0);if(!Number.isInteger(grace)||grace<0||grace>31)return null;
 const expiry=policy.access_expires_at?new Date(policy.access_expires_at):new Date(until.getTime()+grace*DAY);
 if(!Number.isFinite(expiry.getTime())||expiry<=now||policy.billing_start&&boundary(policy.billing_start)>now)return null;
 return expiry.toISOString();
}
function accessState(policy,clock=new Date()){
 const now=nowDate(clock),postpaid=policy.billing_mode==='postpaid',base=policy.access_base_until||(postpaid?policy.postpaid_until:policy.paid_until),until=base?new Date(base):null,valid=until&&Number.isFinite(until.getTime());
 const cutoff=policy.access_expires_at?new Date(policy.access_expires_at):valid?new Date(until.getTime()+Number(policy.grace_days||0)*DAY):null;
 const state=policy.customer_archived_at?'disabled':policy.service_state==='closed'||policy.actual_state==='closed'?'closed':!policy.enabled?'disabled':policy.suspended?'manual_hold':policy.billing_start&&boundary(policy.billing_start)>now?'scheduled':!valid?(postpaid?'updating':'awaiting_payment'):until>now?(postpaid?'postpaid':'paid'):cutoff>now?'grace':'overdue';
 if(policy.billing_owner==='erpnext')return {state:['disabled','closed','manual_hold','scheduled'].includes(state)?state:entitlementUntil(policy,now)?'external_eligible':'external_inactive',billing_owner:'erpnext',eligible:Boolean(entitlementUntil(policy,now)),due_at:null,disconnect_at:cutoff?.toISOString()||null,automatic_disconnect:true,automatic_reconnect:true};
 return {state,billing_mode:postpaid?'postpaid':'prepaid',eligible:Boolean(entitlementUntil(policy,now)),due_at:postpaid&&valid?until.toISOString():null,disconnect_at:cutoff?.toISOString()||null,automatic_disconnect:true,automatic_reconnect:true};
}
function nextMonth(value,anchor){
 civil(value);const y=Number(value.slice(0,4)),m=Number(value.slice(5,7));
 if(!Number.isInteger(anchor)||anchor<1||anchor>31)fail('Billing day must be 1–31');
 const month=new Date(Date.UTC(y,m,1)),last=new Date(Date.UTC(month.getUTCFullYear(),month.getUTCMonth()+1,0)).getUTCDate();
 return `${month.getUTCFullYear()}-${String(month.getUTCMonth()+1).padStart(2,'0')}-${String(Math.min(anchor,last)).padStart(2,'0')}`;
}
function publicPolicy(row){
 if(!row)return null;const {password_cipher,desired_fingerprint,...rest}=row;
 return {...rest,password_set:Boolean(password_cipher),external_billing:row.billing_owner==='erpnext',billing_notice:row.billing_owner==='erpnext'?'Managed by ERPNext':null};
}
function errorText(error){return error.status?error.message:'Billing reconciliation failed'+(error.code?' ('+String(error.code).slice(0,20)+')':'');}
async function initialize(db){
 await db.transaction(async()=>{
 await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-billing-ddl:'+(db.schema||'public')]);
 await db.query(`
 CREATE TABLE IF NOT EXISTS isp_service_policies(
  service_id uuid PRIMARY KEY REFERENCES isp_services(id),
  enabled boolean NOT NULL DEFAULT false,suspended boolean NOT NULL DEFAULT false,
  access_kind text NOT NULL DEFAULT 'pppoe' CHECK(access_kind IN ('pppoe','ipoe')),
  username text NOT NULL UNIQUE,password_cipher text NOT NULL,
  mac text,ip_address text NOT NULL DEFAULT '',
  download_kbps integer NOT NULL CHECK(download_kbps BETWEEN 64 AND 10000000),
  upload_kbps integer NOT NULL CHECK(upload_kbps BETWEEN 64 AND 10000000),
  billing_start date NOT NULL,billing_day integer NOT NULL CHECK(billing_day BETWEEN 1 AND 31),
  next_bill_date date NOT NULL,grace_days integer NOT NULL DEFAULT 0 CHECK(grace_days BETWEEN 0 AND 31),
  roaming boolean NOT NULL DEFAULT false,
  offline_seconds integer NOT NULL DEFAULT 3600 CHECK(offline_seconds BETWEEN 0 AND 86400),
  paid_until timestamptz,revision bigint NOT NULL DEFAULT 0,config_revision bigint NOT NULL DEFAULT 1 CHECK(config_revision>0),
  desired_fingerprint text NOT NULL DEFAULT '',last_reconciled_at timestamptz,last_error text,
  updated_at timestamptz NOT NULL DEFAULT now());
 ALTER TABLE isp_service_policies ADD COLUMN IF NOT EXISTS billing_mode text NOT NULL DEFAULT 'prepaid' CHECK(billing_mode IN ('prepaid','postpaid'));
 ALTER TABLE isp_service_policies ADD COLUMN IF NOT EXISTS payment_terms_days integer NOT NULL DEFAULT 0 CHECK(payment_terms_days BETWEEN 0 AND 31);
 ALTER TABLE isp_service_policies ADD COLUMN IF NOT EXISTS postpaid_until timestamptz;
 ALTER TABLE isp_service_policies ADD COLUMN IF NOT EXISTS config_revision bigint NOT NULL DEFAULT 1 CHECK(config_revision>0);
 ALTER TABLE isp_service_policies ADD COLUMN IF NOT EXISTS billing_owner text NOT NULL DEFAULT 'native' CHECK(billing_owner IN ('native','erpnext'));
 CREATE TABLE IF NOT EXISTS isp_billing_periods(
  service_id uuid NOT NULL REFERENCES isp_services(id),period_start date NOT NULL,period_end date NOT NULL,
  invoice_id uuid NOT NULL UNIQUE REFERENCES isp_invoices(id),amount_centavos bigint NOT NULL CHECK(amount_centavos>0),
  created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(service_id,period_start),CHECK(period_end>period_start));
 CREATE TABLE IF NOT EXISTS isp_activation_commands(
  id uuid PRIMARY KEY,gateway_id uuid NOT NULL REFERENCES isp_gateways(id),service_id uuid NOT NULL REFERENCES isp_services(id),
  revision bigint NOT NULL,desired jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','applying','applied','failed','superseded')),
  created_at timestamptz NOT NULL DEFAULT now(),applied_at timestamptz,error text,
  UNIQUE(service_id,revision));
 CREATE INDEX IF NOT EXISTS isp_activation_pending ON isp_activation_commands(gateway_id,created_at) WHERE state IN ('pending','applying','failed');
 CREATE TABLE IF NOT EXISTS isp_billing_runs(
  id uuid PRIMARY KEY,branch_id uuid NOT NULL REFERENCES isp_branches(id),started_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz,
  policy_count integer NOT NULL DEFAULT 0,created_invoices integer NOT NULL DEFAULT 0,error_count integer NOT NULL DEFAULT 0,actor text NOT NULL);
 CREATE INDEX IF NOT EXISTS isp_billing_run_branch ON isp_billing_runs(branch_id,started_at DESC);
 CREATE INDEX IF NOT EXISTS isp_policy_reconcile ON isp_service_policies(last_reconciled_at);
 -- The service ID is deliberately not an FK: receipt posting must not wait on
 -- the service lock held by reconciliation while holding its invoice lock.
 CREATE TABLE IF NOT EXISTS isp_billing_rechecks(
  service_id uuid PRIMARY KEY,payment_id uuid NOT NULL REFERENCES isp_payments(id),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),retry_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),last_error text);
 CREATE INDEX IF NOT EXISTS isp_billing_recheck_ready ON isp_billing_rechecks(retry_at,requested_at);
 CREATE OR REPLACE FUNCTION isp_payment_billing_recheck() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
  INSERT INTO isp_billing_rechecks(service_id,payment_id)
   SELECT service_id,NEW.id FROM isp_billing_periods WHERE invoice_id=NEW.invoice_id
   ON CONFLICT(service_id) DO UPDATE SET payment_id=excluded.payment_id,requested_at=clock_timestamp(),retry_at=clock_timestamp(),attempts=0,last_error=NULL;
  RETURN NEW;
 END $$;
 DROP TRIGGER IF EXISTS isp_payment_billing_recheck ON isp_payments;
 CREATE TRIGGER isp_payment_billing_recheck AFTER INSERT ON isp_payments FOR EACH ROW EXECUTE FUNCTION isp_payment_billing_recheck();
 `);
 await require('./isp-policy-rollout').initialize(db);
 await require('./isp-billing-enrollment').initialize(db);
 await require('./isp-billing-automation').initialize(db);
 await require('./isp-payment-access').initialize(db);
 });
}
function validatePolicy(input,prior,service){
 if(!input||typeof input!=='object'||Array.isArray(input))fail('Send a service policy object');
 const p={...prior,...input};
 if(typeof p.enabled!=='boolean')fail('Enabled must be true or false');
 const access_kind=p.access_kind||(['pppoe','ipoe'].includes(service.kind)?service.kind:'pppoe');
 if(!['pppoe','ipoe'].includes(access_kind))fail('Choose PPPoE or IPoE access');
 if(prior&&prior.access_kind!==access_kind)fail('An existing policy cannot change its access protocol');
 let mac=null,username=String(p.username||'').trim();
 if(access_kind==='ipoe'){
  mac=String(p.mac||'').toLowerCase();
  if(!require('./customer-bypass').mac(mac))fail('Enter a valid unicast subscriber MAC');
  username=mac;
 }else if(!/^[A-Za-z0-9_.@-]{1,64}$/.test(username)||username.startsWith('-'))fail('Username must use 1–64 letters, numbers, dots, @, dashes or underscores');
 if(prior&&prior.username!==username)fail('An existing policy cannot change its username');
 if(p.password!==undefined&&p.password!==''&&!/^[\x21-\x7e]{8,128}$/.test(p.password))fail('Password must use 8–128 printable characters without spaces');
 if(access_kind==='pppoe'&&!prior?.password_cipher&&!p.password)fail('Set the subscriber password');
 const ip_address=String(p.ip_address||'');if(ip_address&&!net.isIPv4(ip_address))fail('Enter a valid IPv4 subscriber address');
 for(const k of ['download_kbps','upload_kbps'])if(!Number.isInteger(p[k])||p[k]<64||p[k]>10000000)fail('Speeds must be 64–10,000,000 kbps');
 const billing_start=civil(p.billing_start),billing_day=p.billing_day??Number(billing_start.slice(-2));
 if(!Number.isInteger(billing_day)||billing_day<1||billing_day>31)fail('Billing day must be 1–31');
 if(prior&&(prior.billing_start!==billing_start||prior.billing_day!==billing_day))fail('Billing start and day cannot change after enrollment; create a replacement service');
 const terms=require('./isp-billing-terms').normalize(p);if(prior&&(terms.billing_mode!==(prior.billing_mode||'prepaid')||terms.payment_terms_days!==(prior.payment_terms_days||0)))fail('Billing mode and payment terms are part of the service agreement. Create a replacement service to change them.');
 const grace_days=terms.grace_days,offline_seconds=p.offline_seconds??3600;
 if(!Number.isInteger(grace_days)||grace_days<0||grace_days>31)fail('Grace must be 0–31 days');
 if(!Number.isInteger(offline_seconds)||offline_seconds<0||offline_seconds>86400)fail('Offline allowance must be 0–86,400 seconds');
 const roaming=p.roaming??false,suspended=p.suspended??false;if(typeof roaming!=='boolean'||typeof suspended!=='boolean')fail('Roaming and suspension must be true or false');
 if(roaming&&access_kind!=='pppoe')fail('Roaming requires a PPPoE username; IPoE MACs remain gateway-bound');
 if(p.enabled&&prior?.billing_owner!=='erpnext'&&(!Number.isSafeInteger(service.monthly_centavos)||service.monthly_centavos<1))fail('Set a positive monthly service fee before enabling automatic billing');
 if(!service.gateway_id)fail('Assign this service to a gateway first');
 return {enabled:p.enabled,suspended,access_kind,username,mac,ip_address,download_kbps:p.download_kbps,upload_kbps:p.upload_kbps,billing_start,billing_day,...terms,roaming,offline_seconds,password:p.password||''};
}
async function savePolicy(db,store,branch,input,actor){
 const id=identifier(input?.service_id);
 return db.transaction(async()=>{
  await require('./isp-connection').writable(db);const service=await db.get('SELECT s.*,c.archived_at AS customer_archived_at FROM isp_services s JOIN isp_customers c ON c.id=s.customer_id AND c.branch_id=s.branch_id WHERE s.id=$1 AND s.branch_id=$2 FOR UPDATE OF s',[id,branch]);
  if(!service)fail('Service not found in this branch',404);
  if(service.customer_archived_at)fail('Restore the removed client record before reviewing service access');
  if(service.state==='closed')fail('A closed service cannot be enrolled');
  const gateway=await db.get('SELECT id FROM isp_gateways WHERE id=$1 AND branch_id=$2 AND NOT revoked',[service.gateway_id,branch]);
  if(!gateway)fail('Choose an available gateway in this branch');
  const prior=await db.get('SELECT *,billing_start::text,next_bill_date::text FROM isp_service_policies WHERE service_id=$1 FOR UPDATE',[id]);
  const expected=input.expected_config_revision;
  if(prior?(!Number.isSafeInteger(expected)||expected!==prior.config_revision):(Object.hasOwn(input,'expected_config_revision')&&expected!==0))fail('Billing policy changed. Reload the current policy before saving.',409);
  const p=validatePolicy(input,prior,service);if(prior?.billing_owner==='erpnext'&&(p.password||['access_kind','username','mac','ip_address','download_kbps','upload_kbps','billing_start','billing_day','grace_days','billing_mode','payment_terms_days','roaming','offline_seconds'].some(k=>(p[k]??null)!==(prior[k]??null))))fail('This service is managed by ERPNext. Native edits may change administrative holds only.',409);await require('./isp-access-setup').assertUsername(db,p.username,id);p.ip_address=await require('./isp-subscriber-address').assertRouterAddress(db,service,p.ip_address);const cipher=p.access_kind==='ipoe'?prior?.password_cipher||store.encrypt(p.username):p.password?store.encrypt(p.password):prior.password_cipher;
  const args=[p.enabled,p.access_kind,p.username,cipher,p.mac,p.ip_address,p.download_kbps,p.upload_kbps,p.billing_start,p.billing_day,p.grace_days,p.roaming,p.offline_seconds,p.billing_mode,p.payment_terms_days,id];
  const row=prior?await db.get('UPDATE isp_service_policies SET enabled=$1,access_kind=$2,username=$3,password_cipher=$4,mac=$5,ip_address=$6,download_kbps=$7,upload_kbps=$8,billing_start=$9,billing_day=$10,grace_days=$11,roaming=$12,offline_seconds=$13,billing_mode=$14,payment_terms_days=$15,config_revision=config_revision+1,updated_at=now(),last_reconciled_at=NULL,last_error=NULL WHERE service_id=$16 RETURNING *,billing_start::text,next_bill_date::text',args):await db.get('INSERT INTO isp_service_policies(enabled,access_kind,username,password_cipher,mac,ip_address,download_kbps,upload_kbps,billing_start,billing_day,grace_days,roaming,offline_seconds,billing_mode,payment_terms_days,service_id,next_bill_date) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$9) RETURNING *,billing_start::text,next_bill_date::text',args);
  await db.query('UPDATE isp_service_policies SET suspended=$1 WHERE service_id=$2',[p.suspended,id]);row.suspended=p.suspended;
  await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[branch,actor,'billing.policy_saved',id]);
  return publicPolicy(row);
 });
}
async function reconcileService(db,store,serviceId,options={}){
 const now=nowDate(options.now),today=localDate(now),maxPeriods=options.maxPeriods??12;
 if(!Number.isInteger(maxPeriods)||maxPeriods<1||maxPeriods>24)fail('Invalid billing batch size');
 return db.transaction(async()=>{
  // Policy edits and worker reconciliation take locks in the same order.
  await require('./isp-connection').writable(db);await db.get('SELECT id FROM isp_services WHERE id=$1 FOR UPDATE',[serviceId]);
  const p=await db.get('SELECT p.*,p.billing_start::text,p.next_bill_date::text,s.branch_id,s.customer_id,s.gateway_id,s.monthly_centavos,s.state AS service_state,s.name AS service_name,c.archived_at AS customer_archived_at FROM isp_service_policies p JOIN isp_services s ON s.id=p.service_id JOIN isp_customers c ON c.id=s.customer_id AND c.branch_id=s.branch_id WHERE p.service_id=$1 FOR UPDATE OF p',[serviceId]);
  if(!p)return {service_id:serviceId,created_invoices:0,skipped:true};
  if(p.billing_owner==='erpnext')return require('./isp-erpnext-bridge').reconcileExternal(db,store,p,{...options,now});
  const recheck=await db.get('SELECT payment_id FROM isp_billing_rechecks WHERE service_id=$1',[serviceId]);
  const rollout=require('./isp-policy-rollout'),pending=await rollout.pending(db,serviceId);let change=pending,terms=require('./isp-billing-terms').normalize(p),created=0,next=p.next_bill_date;
  let history=Boolean(await db.get("SELECT 1 FROM isp_plan_policy_changes WHERE service_id=$1 AND state='applied' LIMIT 1",[serviceId]));
  const activate=async()=>{await rollout.activate(db,p,change);terms=require('./isp-billing-terms').normalize(p);change=null;history=true;};
  if(p.enabled&&!p.customer_archived_at&&p.service_state!=='closed'){
   for(let n=0;n<maxPeriods;n++){
    if(change&&next>=change.effective_start&&change.effective_start<=today)await activate();
    const end=nextMonth(next,p.billing_day);if((terms.billing_mode==='postpaid'?end:next)>today)break;const old=await db.get('SELECT invoice_id FROM isp_billing_periods WHERE service_id=$1 AND period_start=$2',[serviceId,next]);
    if(!old){
     const inv=await require('./isp-platform').invoice(db,p.branch_id,{customer_id:p.customer_id,reference:`AUTO-${serviceId}-${next}`,description:`${p.service_name}: ${next} to ${end} (exclusive)`,amount_centavos:p.monthly_centavos,due_date:require('./isp-billing-terms').dueDate(next,end,terms)},options.actor||'billing-worker',{automatic:true});
     await db.query('INSERT INTO isp_billing_periods(service_id,period_start,period_end,invoice_id,amount_centavos,terms) VALUES($1,$2,$3,$4,$5,$6)' ,[serviceId,next,end,inv.id,inv.amount_centavos,JSON.stringify(terms)]);
     created++;
    }
    next=end;
   }
   if(change&&next>=change.effective_start&&change.effective_start<=today)await activate();
  }
  // Read posted invoice balances; partial payment never purchases a complete term.
  const periods=await db.all('SELECT b.period_start::text,b.period_end::text,i.amount_centavos,i.paid_centavos,i.due_date::text,b.terms FROM isp_billing_periods b JOIN isp_invoices i ON i.id=b.invoice_id WHERE b.service_id=$1 ORDER BY b.period_start',[serviceId]);
  let end=null,expected=p.billing_start;
  for(const b of periods){if(b.period_start!==expected||b.paid_centavos!==b.amount_centavos)break;end=b.period_end;expected=b.period_end;}
  const paidUntil=end?boundary(end):null,postpaidUntil=terms.billing_mode==='postpaid'?require('./isp-billing-terms').postpaidUntil(nextMonth(next,p.billing_day),terms,periods):null,base=postpaidUntil?new Date(postpaidUntil):paidUntil,expiry=base?new Date(base.getTime()+p.grace_days*DAY):null;
  if(history){const window=rollout.accessWindow(p,next,periods,terms);p.access_expires_at=window.cutoff;p.access_base_until=window.base;}
  const desired={enabled:Boolean(entitlementUntil({...p,paid_until:paidUntil,postpaid_until:postpaidUntil},now)),username:p.username,kind:p.access_kind,mac:p.mac,ip_address:p.ip_address,download_kbps:p.download_kbps,upload_kbps:p.upload_kbps,expires_at:p.access_expires_at||expiry?.toISOString()||null,paid_until:paidUntil?.toISOString()||null,roaming:p.roaming,offline_seconds:p.offline_seconds,label:p.service_name};
  Object.assign(desired,await require('./isp-payment-access').accessFor(db,p,desired,accessState({...p,paid_until:paidUntil,postpaid_until:postpaidUntil},now),now));
  const fingerprint=createHash('sha256').update(JSON.stringify({desired,gateway_id:p.gateway_id,password_cipher:p.password_cipher})).digest('hex');
  let revision=p.revision,commandId=null;
  if(fingerprint!==p.desired_fingerprint){
   revision++;
   await db.query("UPDATE isp_activation_commands SET state='superseded',error=NULL WHERE service_id=$1 AND state IN ('pending','applying','failed')",[serviceId]);
   commandId=randomUUID();
   await db.query('INSERT INTO isp_activation_commands(id,gateway_id,service_id,revision,desired) VALUES($1,$2,$3,$4,$5)',[commandId,p.gateway_id,serviceId,revision,JSON.stringify(desired)]);
  }
  await db.query('UPDATE isp_service_policies SET paid_until=$1,next_bill_date=$2,revision=$3,desired_fingerprint=$4,last_reconciled_at=$5,last_error=NULL,postpaid_until=$6,access_expires_at=$8,access_base_until=$9 WHERE service_id=$7',[paidUntil?.toISOString()||null,next,revision,fingerprint,now.toISOString(),postpaidUntil,serviceId,p.access_expires_at||null,p.access_base_until||null]);
  // A receipt committed during this run must retain its newer reconciliation
  // request, even if the balance was read before that receipt arrived.
  if(recheck)await db.query('DELETE FROM isp_billing_rechecks WHERE service_id=$1 AND payment_id=$2',[serviceId,recheck.payment_id]);
  return {service_id:serviceId,created_invoices:created,paid_until:paidUntil?.toISOString()||null,desired,revision,command_id:commandId,access:accessState({...p,paid_until:paidUntil,postpaid_until:postpaidUntil},now)};
 });
}
async function reconcilePayment(db,store,invoiceId,options={}){
 const row=await db.get('SELECT service_id FROM isp_billing_periods WHERE invoice_id=$1',[invoiceId]);
 return row?reconcileService(db,store,row.service_id,{...options,maxPeriods:12}):null;
}
async function run(db,store,options={}){
 const now=nowDate(options.now),params=[now.toISOString()],where=options.branch?' AND s.branch_id=$2':'';if(options.branch)params.push(identifier(options.branch));
 const rows=await db.all('SELECT p.service_id,s.branch_id FROM isp_service_policies p JOIN isp_services s ON s.id=p.service_id JOIN isp_customers c ON c.id=s.customer_id AND c.branch_id=s.branch_id LEFT JOIN isp_billing_rechecks q ON q.service_id=p.service_id WHERE (q.service_id IS NULL OR q.retry_at<=$1)'+where+' ORDER BY (q.service_id IS NOT NULL) DESC,q.requested_at NULLS LAST,p.last_reconciled_at NULLS FIRST,p.service_id LIMIT 100',params),groups=new Map();
 for(const row of rows){if(!groups.has(row.branch_id))groups.set(row.branch_id,[]);groups.get(row.branch_id).push(row.service_id);}
 const summaries=[];
 for(const [branch,ids]of groups){
  const id=randomUUID(),summary={id,branch_id:branch,policies:ids.length,created_invoices:0,errors:0};
  await db.query('INSERT INTO isp_billing_runs(id,branch_id,started_at,actor) VALUES($1,$2,$3,$4)',[id,branch,now.toISOString(),options.actor||'billing-worker']);
  for(const service of ids){try{summary.created_invoices+=(await reconcileService(db,store,service,{now,actor:options.actor})).created_invoices;}catch(error){summary.errors++;const message=errorText(error);await db.query('UPDATE isp_service_policies SET last_reconciled_at=$1,last_error=$2 WHERE service_id=$3',[now.toISOString(),message,service]);await db.query("UPDATE isp_billing_rechecks SET attempts=attempts+1,last_error=$1,retry_at=$2::timestamptz+(least(300,5*power(2,least(attempts,6))) * interval '1 second') WHERE service_id=$3",[String(message).slice(0,240),now.toISOString(),service]);}}
  await db.query('UPDATE isp_billing_runs SET finished_at=now(),policy_count=$1,created_invoices=$2,error_count=$3 WHERE id=$4',[summary.policies,summary.created_invoices,summary.errors,id]);summaries.push(summary);
 }
 return {summaries};
}
async function status(db,branch){
 const [policies,commands,runs,automation,rechecks]=await Promise.all([
  db.all('SELECT p.*,p.billing_start::text,p.next_bill_date::text,s.name,s.gateway_id,s.state AS actual_state,c.archived_at AS customer_archived_at,pc.effective_start::text AS policy_change_start,pc.terms AS next_cycle_terms,q.requested_at AS recheck_requested_at,q.last_error AS recheck_error FROM isp_service_policies p JOIN isp_services s ON s.id=p.service_id JOIN isp_customers c ON c.id=s.customer_id AND c.branch_id=s.branch_id LEFT JOIN isp_billing_rechecks q ON q.service_id=p.service_id LEFT JOIN isp_plan_policy_changes pc ON pc.service_id=p.service_id AND pc.state=\'pending\' WHERE s.branch_id=$1 ORDER BY s.name LIMIT 1000',[branch]),
  db.all('SELECT c.* FROM isp_activation_commands c JOIN isp_services s ON s.id=c.service_id WHERE s.branch_id=$1 ORDER BY c.created_at DESC LIMIT 100',[branch]),
  db.all('SELECT * FROM isp_billing_runs WHERE branch_id=$1 ORDER BY started_at DESC LIMIT 25',[branch]),
  require('./isp-billing-automation').status(db,branch),
  db.get('SELECT count(*) AS pending,count(*) FILTER(WHERE q.last_error IS NOT NULL) AS failed FROM isp_billing_rechecks q JOIN isp_services s ON s.id=q.service_id WHERE s.branch_id=$1',[branch])
 ]);
 const policy_change_summary=await require('./isp-policy-rollout').summary(db,branch);
 return {policy_change_summary,policies:policies.map(p=>({...publicPolicy(p),next_invoice_date:p.billing_mode==='postpaid'?nextMonth(p.next_bill_date,p.billing_day):p.next_bill_date,access:accessState(p),recheck_pending:Boolean(p.recheck_requested_at)})),commands,runs,automation,access_automation:{automatic_disconnect:true,automatic_reconnect:true,pending_rechecks:rechecks.pending,failed_rechecks:rechecks.failed},timezone:'Asia/Manila',cadence:'monthly',billing_modes:['prepaid','postpaid'],worker_interval_seconds:60};
}
async function handle({db,json,readBody,store},req,res,method,route,branch,user){
 if(!['billing-status','service-policy','billing-run','billing-enroll','billing-automation','billing-access'].includes(route))return false;
 if(method==='GET'&&route==='billing-status'){json(res,200,await status(db,branch));return true;}
 if(!['owner','admin'].includes(user.role))fail('Only administrators can change automatic billing',403);
 if(method!=='POST')fail('Use POST for this billing action',405);if(await require('./isp-connection').isEdge(db))fail('Manage automatic billing on the central controller',409);
 if(route==='billing-automation'){json(res,200,{automation:await require('./isp-billing-automation').configure(db,branch,await readBody(req),user)});return true;}
 if(route==='billing-access'){res.setHeader?.('Cache-Control','no-store');json(res,200,await require('./isp-billing-automation').access(db,store,branch,await readBody(req),user));return true;}
 if(route==='billing-enroll'){json(res,200,await require('./isp-billing-enrollment').enroll(db,store,branch,await readBody(req),user));return true;}
 if(route==='service-policy'){
  let result;try{result=await savePolicy(db,store,branch,await readBody(req),user.username);}
  catch(e){if(e.code==='23505')fail('That subscriber username is already enrolled',409);throw e;}
  try{const reconciliation=await reconcileService(db,store,result.service_id,{actor:user.username});json(res,200,{policy:result,saved:true,reconciliation});}
  catch(error){const message=errorText(error);await db.query('UPDATE isp_service_policies SET last_error=$1 WHERE service_id=$2',[message,result.service_id]);json(res,202,{policy:result,saved:true,reconciliation:{state:'failed',error:message}});}
 }else if(route==='billing-run')json(res,200,await run(db,store,{branch,actor:user.username}));
 else fail('Use GET to read billing status',405);
 return true;
}
function start(db,store){let busy=false,stopped=false;const tick=async()=>{if(busy||stopped)return;busy=true;try{if(await require('./isp-connection').isEdge(db))return;await run(db,store);}catch(error){console.error('ISP billing worker:',error.code||error.message);}finally{busy=false;}};const timer=setInterval(tick,60000);timer.unref();tick();return()=>{stopped=true;clearInterval(timer);};}

module.exports={initialize,handle,start,run,status,savePolicy,reconcileService,reconcilePayment,entitlementUntil,accessState,validatePolicy,publicPolicy,localDate,nextMonth,boundary};
