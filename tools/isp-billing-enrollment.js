'use strict';
const {createHash,timingSafeEqual}=require('node:crypto');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
function uuid(value){if(typeof value!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value))fail('Choose a valid service and request');return value.toLowerCase();}
function normalize(input){
 if(!input||typeof input!=='object'||Array.isArray(input))fail('Send billing enrollment details');
 const allowed=['request_id','service_id','expected_plan_revision','expected_monthly_centavos','billing_start','username','password','mac','ip_address'];
 if(Object.keys(input).some(k=>!allowed.includes(k)))fail('Unsupported billing enrollment fields');
 for(const k of ['expected_plan_revision','expected_monthly_centavos'])if(!Number.isSafeInteger(input[k])||input[k]<1)fail('Reload the saved service terms before enrolling billing',409);
 if(typeof input.billing_start!=='string')fail('Use a YYYY-MM-DD billing date');require('./isp-billing').boundary(input.billing_start);
 const b={request_id:uuid(input.request_id),service_id:uuid(input.service_id),expected_plan_revision:input.expected_plan_revision,expected_monthly_centavos:input.expected_monthly_centavos,billing_start:input.billing_start};
 for(const k of ['username','password','mac','ip_address']){const v=input[k]??'';if(typeof v!=='string'||v.length>(k==='password'?128:64)||/[\x00-\x1f\x7f]/.test(v))fail('Enter valid subscriber credentials');b[k]=k==='password'?v:v.trim();}
 b.mac=b.mac.toLowerCase();return b;
}
async function initialize(db){await db.transaction(async()=>{
 await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-billing-enrollment-ddl:'+(db.schema||'public')]);
 await db.query(`CREATE TABLE IF NOT EXISTS isp_billing_enrollments(branch_id uuid NOT NULL REFERENCES isp_branches(id),request_id uuid NOT NULL,service_id uuid NOT NULL UNIQUE REFERENCES isp_service_policies(service_id),actor text NOT NULL,fingerprint text NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),credential_cipher text,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(branch_id,request_id));
 CREATE INDEX IF NOT EXISTS isp_billing_enrollments_branch ON isp_billing_enrollments(branch_id,service_id);`);
 });}
function sameCredential(cipher,password,store){const original=cipher?Buffer.from(store.decrypt(cipher),'hex'):createHash('sha256').update('').digest();if(original.length!==32)fail('Enrollment verification requires administrator review',409);return timingSafeEqual(original,createHash('sha256').update(password).digest());}
async function result(db,branch,service,replayed,reconciliation){
 const row=await db.get('SELECT p.*,p.billing_start::text,p.next_bill_date::text FROM isp_service_policies p JOIN isp_services s ON s.id=p.service_id WHERE p.service_id=$1 AND s.branch_id=$2',[service,branch]);
 if(!row)fail('The enrollment requires administrator review',409);
 const invoice=await db.get('SELECT i.id,i.branch_id,i.customer_id,i.reference,i.description,i.amount_centavos,i.paid_centavos,i.due_date::text,i.created_at FROM isp_billing_periods b JOIN isp_invoices i ON i.id=b.invoice_id AND i.branch_id=$2 WHERE b.service_id=$1 ORDER BY b.period_start LIMIT 1',[service,branch]);
 if(!reconciliation){const command=await db.get('SELECT id,desired,state FROM isp_activation_commands WHERE service_id=$1 AND revision=$2',[service,row.revision]);reconciliation={service_id:service,created_invoices:0,paid_until:row.paid_until instanceof Date?row.paid_until.toISOString():row.paid_until,revision:row.revision,command_id:command?.id||null,desired:command?.desired||null,state:command?.state||'pending'};}
 return {policy:require('./isp-billing').publicPolicy(row),reconciliation,invoice:invoice||null,replayed};
}
async function enroll(db,store,branch,input,user){
 branch=uuid(branch);await require('./isp-platform').allowed(db,user,branch);if(!['owner','admin'].includes(user?.role))fail('Only administrators can enroll automatic billing',403);
 const b=normalize(input),actor=String(user.username||'');if(!actor||actor.length>80)fail('An authenticated administrator is required',403);
 const {password,...publicFields}=b,fingerprint=createHash('sha256').update(JSON.stringify({branch,actor,...publicFields})).digest('hex');
 try{return await db.transaction(async()=>{
  await require('./isp-connection').writable(db);await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['billing-enrollment:'+branch+':'+b.request_id]);
  const prior=await db.get('SELECT service_id,actor,fingerprint,credential_cipher FROM isp_billing_enrollments WHERE branch_id=$1 AND request_id=$2',[branch,b.request_id]);
  if(prior){if(prior.actor!==actor||prior.fingerprint!==fingerprint||!sameCredential(prior.credential_cipher,password,store))fail('This enrollment request was already used with different details. Reopen billing setup to start another request.',409);return result(db,branch,prior.service_id,true);}
  if(b.billing_start<require('./isp-billing').localDate(new Date()))fail('First billing date must be today or later');
  const service=await db.get('SELECT * FROM isp_services WHERE id=$1 AND branch_id=$2 FOR UPDATE',[b.service_id,branch]);if(!service)fail('Service not found in this branch',404);if(service.state==='closed')fail('A closed service cannot enroll automatic billing',409);
  if(await db.get('SELECT service_id FROM isp_service_policies WHERE service_id=$1',[service.id]))fail('This service already has a billing policy. Open its existing configuration instead.',409);
  const saved=await db.get('SELECT plan_revision,snapshot FROM isp_service_plan_snapshots WHERE service_id=$1 AND branch_id=$2',[service.id,branch]);if(!saved)fail('This service has no saved plan terms. Use advanced billing configuration.',409);
  const snap=saved.snapshot;if(!snap||typeof snap!=='object'||Array.isArray(snap))fail('Saved service terms require administrator review',409);
  if(saved.plan_revision!==b.expected_plan_revision||snap.revision!==saved.plan_revision||snap.monthly_centavos!==b.expected_monthly_centavos||service.monthly_centavos!==snap.monthly_centavos)fail('The saved service terms or monthly fee changed. Reload the service before enrolling billing.',409);
  if(!['pppoe','ipoe'].includes(snap.access_kind)||!Number.isSafeInteger(snap.monthly_centavos)||snap.monthly_centavos<1||snap.currency!=='PHP')fail('Saved service terms require administrator review',409);
  if(snap.access_kind==='pppoe'&&b.mac||snap.access_kind==='ipoe'&&(b.username||b.password))fail('Use only the credentials required by the saved access protocol');
  const draft=await require('./isp-access-setup').get(db,service.id),chosen={username:b.username,password:b.password,mac:b.mac};if(draft){if(draft.access_kind!==snap.access_kind||b.username&&b.username!==draft.username||b.mac&&b.mac!==draft.mac)fail('Use the subscriber account prepared for this service',409);const prepared=store.decrypt(draft.password_cipher);if(b.password&&!timingSafeEqual(createHash('sha256').update(b.password).digest(),createHash('sha256').update(prepared).digest()))fail('Use the subscriber account prepared for this service',409);chosen.username=draft.access_kind==='pppoe'?draft.username:'';chosen.password=draft.access_kind==='pppoe'?prepared:'';chosen.mac=draft.mac||'';}
  if(draft?.ip_address&&b.ip_address&&b.ip_address!==draft.ip_address)fail('Use the fixed IPv4 address prepared for this subscriber',409);
  const billing=require('./isp-billing');await billing.savePolicy(db,store,branch,{service_id:service.id,enabled:true,expected_config_revision:0,access_kind:snap.access_kind,username:chosen.username,password:chosen.password,mac:chosen.mac,ip_address:draft?.ip_address||b.ip_address,download_kbps:snap.download_kbps,upload_kbps:snap.upload_kbps,billing_start:b.billing_start,...require('./isp-billing-terms').normalize(snap),roaming:false,offline_seconds:300},actor);
  const reconciliation=await billing.reconcileService(db,store,service.id,{actor});
  await db.query('INSERT INTO isp_billing_enrollments(branch_id,request_id,service_id,actor,fingerprint,credential_cipher) VALUES($1,$2,$3,$4,$5,$6)',[branch,b.request_id,service.id,actor,fingerprint,password?store.encrypt(createHash('sha256').update(password).digest('hex')):null]);
  await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[branch,actor,'billing.guided_enrollment',service.id]);
  return result(db,branch,service.id,false,reconciliation);
 });}catch(error){if(error.code==='23505')fail('That subscriber is already enrolled. Review the existing billing policy.',409);throw error;}
}
module.exports={initialize,enroll,normalize};
