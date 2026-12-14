'use strict';

const {randomBytes}=require('node:crypto');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
const uuid=value=>{if(typeof value!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value))fail('Choose a valid service');return value.toLowerCase();};
async function initialize(db){await db.query(`CREATE TABLE IF NOT EXISTS isp_billing_automation(
 branch_id uuid PRIMARY KEY REFERENCES isp_branches(id),enabled boolean NOT NULL DEFAULT false,
 revision bigint NOT NULL DEFAULT 1,updated_by text NOT NULL,updated_at timestamptz NOT NULL DEFAULT now());`);await require('./isp-access-setup').initialize(db);}
async function status(db,branch){
 const row=await db.get('SELECT enabled,revision,updated_by,updated_at FROM isp_billing_automation WHERE branch_id=$1',[branch]);
 return {...(row||{enabled:false,revision:0}),start_event:'installation_completed',cadence:'monthly',billing_modes:['prepaid','postpaid'],timezone:'Asia/Manila'};
}
async function configure(db,branch,input,user){
 if(!['owner','admin'].includes(user?.role))fail('Only administrators can change billing automation',403);
 await require('./isp-platform').allowed(db,user,branch);
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['enabled','expected_revision'].includes(k))||typeof input.enabled!=='boolean'||!Number.isSafeInteger(input.expected_revision)||input.expected_revision<0)fail('Choose automatic or manual billing and reload its current settings');
 return db.transaction(async()=>{
  await require('./isp-connection').writable(db);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['billing-automation:'+branch]);
  const prior=await db.get('SELECT revision FROM isp_billing_automation WHERE branch_id=$1 FOR UPDATE',[branch]);
  if((prior?.revision||0)!==input.expected_revision)fail('Billing automation changed. Refresh before saving.',409);
  if(prior)await db.query('UPDATE isp_billing_automation SET enabled=$1,revision=revision+1,updated_by=$2,updated_at=now() WHERE branch_id=$3',[input.enabled,user.username,branch]);
  else await db.query('INSERT INTO isp_billing_automation(branch_id,enabled,updated_by) VALUES($1,$2,$3)',[branch,input.enabled,user.username]);
  await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[branch,user.username,input.enabled?'billing.automation_enabled':'billing.automation_disabled',branch]);
  return status(db,branch);
 });
}
// Called inside the work-order transaction. A failed invoice rolls back completion
// too, so a retry cannot lose the installation event or create a second period.
async function installationCompleted(db,store,order,input={}){
 await db.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))',['billing-automation:'+order.branch_id]);
 const setting=await db.get('SELECT enabled FROM isp_billing_automation WHERE branch_id=$1 FOR SHARE',[order.branch_id]);
 const quoted=await db.get('SELECT snapshot FROM isp_service_plan_snapshots WHERE service_id=$1 AND branch_id=$2',[order.service_id,order.branch_id]);
 if(!setting?.enabled&&quoted?.snapshot?.billing_automation!==true)return {state:'manual'};
 const service=await db.get('SELECT * FROM isp_services WHERE id=$1 AND branch_id=$2 FOR UPDATE',[order.service_id,order.branch_id]);
 if(!service||service.state==='closed')fail('Billing cannot start for a missing or closed service. Review the service before completing installation.',409);
 const prior=await db.get('SELECT service_id FROM isp_service_policies WHERE service_id=$1',[service.id]);
 if(prior)return {state:'existing',service_id:service.id};
 if(!store)fail('Automatic billing is unavailable. Refresh and retry installation completion.',503);
 const saved=await db.get('SELECT plan_revision,snapshot FROM isp_service_plan_snapshots WHERE service_id=$1 AND branch_id=$2',[service.id,order.branch_id]),plan=saved?.snapshot;
 if(!plan||plan.revision!==saved.plan_revision||plan.currency!=='PHP'||!['pppoe','ipoe'].includes(plan.access_kind)||plan.access_kind!==service.kind||!Number.isSafeInteger(plan.monthly_centavos)||plan.monthly_centavos<1||plan.monthly_centavos!==service.monthly_centavos)fail('Automatic billing needs valid saved plan terms. Review the service agreement or choose manual billing before completing installation.',409);
 const draft=await require('./isp-access-setup').get(db,service.id),terms=require('./isp-billing-terms').normalize(plan);if(draft&&draft.access_kind!==plan.access_kind)fail('Prepared subscriber account does not match the saved plan',409);
 const mac=input.subscriber_mac||draft?.mac||'';if(draft?.mac&&String(mac).toLowerCase()!==draft.mac)fail('Use the MAC saved for this subscriber account');
 if(plan.access_kind==='ipoe'&&!require('./customer-bypass').mac(String(mac).toLowerCase()))fail('Enter the customer router’s valid unicast MAC address to start IPoE billing.');
 const billing=require('./isp-billing'),actor='billing-automation',start=billing.localDate(new Date(order.updated_at));
 const policy=await billing.savePolicy(db,store,order.branch_id,{service_id:service.id,expected_config_revision:0,enabled:true,access_kind:plan.access_kind,username:plan.access_kind==='pppoe'?(draft?.username||'isp-'+service.id.replaceAll('-','')):'',password:plan.access_kind==='pppoe'?(draft?store.decrypt(draft.password_cipher):randomBytes(24).toString('base64url')):'',mac:plan.access_kind==='ipoe'?String(mac).toLowerCase():null,ip_address:draft?.ip_address||'',download_kbps:plan.download_kbps,upload_kbps:plan.upload_kbps,billing_start:start,...terms,roaming:false,offline_seconds:300},actor);
 const reconciliation=await billing.reconcileService(db,store,service.id,{actor});
 await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[order.branch_id,actor,'billing.installation_enrolled',service.id]);
 return {state:'started',service_id:service.id,username:policy.username,access_kind:policy.access_kind,created_invoices:reconciliation.created_invoices,billing_start:start,billing_mode:terms.billing_mode};
}
async function access(db,store,branch,input,user){
 if(!['owner','admin'].includes(user?.role))fail('Only administrators can view subscriber credentials',403);
 await require('./isp-platform').allowed(db,user,branch);
 if(!input||Object.keys(input).some(k=>k!=='service_id'))fail('Choose a service');const id=uuid(input.service_id);
 return db.transaction(async()=>{
  await require('./isp-connection').writable(db);
  const row=await db.get('SELECT p.access_kind,p.username,p.password_cipher,p.mac,p.ip_address,s.name,false AS prepared FROM isp_service_policies p JOIN isp_services s ON s.id=p.service_id WHERE s.id=$1 AND s.branch_id=$2 UNION ALL SELECT d.access_kind,d.username,d.password_cipher,d.mac,d.ip_address,s.name,true AS prepared FROM isp_service_access_drafts d JOIN isp_services s ON s.id=d.service_id WHERE s.id=$1 AND s.branch_id=$2 AND NOT EXISTS(SELECT 1 FROM isp_service_policies WHERE service_id=d.service_id) LIMIT 1',[id,branch]);
  if(!row)fail('Billing access details are not available for this service',404);
  await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[branch,user.username,'billing.credentials_viewed',id]);
  return {service_id:id,name:row.name,access_kind:row.access_kind,username:row.username,password:row.access_kind==='pppoe'?store.decrypt(row.password_cipher):'',mac:row.mac,ip_address:row.ip_address||'',prepared:row.prepared};
 });
}
module.exports={initialize,status,configure,installationCompleted,access};
