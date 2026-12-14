'use strict';

const c=require('./isp-erp-core'),policy=require('./isp-payment-access-policy');
const DEFAULT={enabled:false,portal_ipv4:'',allowed_hosts:[],revision:0,updated_by:null,updated_at:null};
async function initialize(db){await db.transaction(async()=>{
 await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-payment-access-ddl:'+db.schema]);
 await db.query(`CREATE TABLE IF NOT EXISTS isp_payment_access(
 branch_id uuid PRIMARY KEY REFERENCES isp_branches(id),enabled boolean NOT NULL DEFAULT false,
 portal_ipv4 text NOT NULL DEFAULT '',allowed_hosts jsonb NOT NULL DEFAULT '[]',revision bigint NOT NULL DEFAULT 1,
 updated_by text NOT NULL,updated_at timestamptz NOT NULL DEFAULT now());`);
 });}
async function current(db,branch){
 if(!(await db.get("SELECT to_regclass('isp_payment_access') IS NOT NULL AS ready"))?.ready)return {...DEFAULT};
 return await db.get('SELECT enabled,portal_ipv4,allowed_hosts,revision,updated_by,updated_at FROM isp_payment_access WHERE branch_id=$1',[branch])||{...DEFAULT};
}
function validate(input){
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['request_id','expected_revision','enabled','portal_ipv4','allowed_hosts'].includes(k)))c.fail('Use only the non-payment access settings');
 c.uuid(input.request_id);
 if(!Number.isSafeInteger(input.expected_revision)||input.expected_revision<0||typeof input.enabled!=='boolean')c.fail('Reload the current non-payment access settings',409);
 if(typeof input.portal_ipv4!=='string'||input.portal_ipv4&&!policy.private4(input.portal_ipv4)||input.enabled&&!input.portal_ipv4)c.fail('Enter the server’s stable private customer portal IPv4 address');
 return {enabled:input.enabled,portal_ipv4:input.portal_ipv4,allowed_hosts:policy.hosts(input.allowed_hosts)};
}
async function settings(db,branch,user){
 await c.allowed(db,branch,user);const profile=await current(db,branch);
 const native=await db.get('SELECT value FROM settings WHERE key=$1',['network_subscriber_server']);let gateway='';try{gateway=JSON.parse(native?.value||'{}').gateway||'';}catch{}
 const sample=await db.get("SELECT sampled_at,payload::jsonb->'payment_access' AS status FROM subscriber_runtime WHERE id=1 AND EXISTS(SELECT 1 FROM isp_gateways WHERE branch_id=$1 AND local_node AND NOT revoked)",[branch]);
 const runtime=sample?.status?{...sample.status,sampled_at:sample.sampled_at,stale:Date.now()-Date.parse(sample.sampled_at)>15000}:null;
 return {profile,portal_url:profile.portal_ipv4?`http://${profile.portal_ipv4}:3081/customer`:'',suggested_portal_ipv4:gateway,
  listener_configured:process.env.CUSTOMER_PORTAL_PORT==='3081',runtime,scope:'branch',permissions:{manage:user.role==='owner'&&!await require('./isp-connection').isEdge(db)},
  behavior:{debt_only:true,manual_holds_blocked:true,full_internet:false,download_kbps:512,upload_kbps:256,grant_hours:72}};
}
async function save(db,branch,input,user){
 const value=validate(input);
 return c.run(db,branch,input,user,'payment-access.save',async()=>{
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-payment-access:'+branch]);
  const old=await db.get('SELECT revision FROM isp_payment_access WHERE branch_id=$1 FOR UPDATE',[branch]);
  if((old?.revision||0)!==input.expected_revision)c.fail('Non-payment access changed. Reload before saving.',409);
  if(value.enabled&&process.env.CUSTOMER_PORTAL_PORT!=='3081')c.fail('The dedicated customer portal listener is not configured on this server.',409);
  await db.query(`INSERT INTO isp_payment_access(branch_id,enabled,portal_ipv4,allowed_hosts,updated_by)
   VALUES($1,$2,$3,$4,$5) ON CONFLICT(branch_id) DO UPDATE SET enabled=excluded.enabled,portal_ipv4=excluded.portal_ipv4,
   allowed_hosts=excluded.allowed_hosts,revision=isp_payment_access.revision+1,updated_by=excluded.updated_by,updated_at=now()`,[branch,value.enabled,value.portal_ipv4,JSON.stringify(value.allowed_hosts),user.username]);
  await db.query('UPDATE isp_service_policies SET last_reconciled_at=NULL WHERE service_id IN (SELECT id FROM isp_services WHERE branch_id=$1)',[branch]);
  await c.audit(db,branch,user,'billing.payment_access_changed',branch);return settings(db,branch,user);
 },{roles:['owner']});
}
async function accessFor(db,p,desired,state,now){
 const result={access_mode:desired.enabled?'full':'blocked',access_reason:state.state,payment_access:null};
 if(p.customer_archived_at||!p.enabled||p.suspended||p.service_state==='closed'||p.actual_state==='closed'||p.roaming||!desired.enabled&&!['overdue','awaiting_payment'].includes(state.state))return result;
 if(!desired.enabled&&!await db.get('SELECT 1 FROM isp_billing_periods b JOIN isp_invoices i ON i.id=b.invoice_id WHERE b.service_id=$1 AND i.paid_centavos<i.amount_centavos LIMIT 1',[p.service_id]))return result;
 const config=await current(db,p.branch_id);if(!config.enabled)return result;
 const grant=policy.makeGrant(config,now),gateway=await db.get('SELECT local_node,revoked FROM isp_gateways WHERE id=$1',[p.gateway_id]);
 if(!gateway||gateway.revoked)return result;
 const adapter=await db.get('SELECT * FROM isp_routeros_adapters WHERE gateway_id=$1',[p.gateway_id]);
 if(adapter){if(!require('./isp-routeros').grantReady?.(adapter,grant))return result;}
 else if(!gateway.local_node)return result;
 result.payment_access=grant;if(!desired.enabled)result.access_mode='restricted';return result;
}
async function handle({db,json,readBody},req,res,method,route,branch,user){
 if(!['payment-access','payment-access-save'].includes(route))return false;
 if(route==='payment-access'&&method!=='GET'||route==='payment-access-save'&&method!=='POST')c.fail('Use GET to read or POST to save non-payment access',405);
 const result=route==='payment-access'?await settings(db,branch,user):await save(db,branch,await readBody(req),user);
 res.setHeader?.('Cache-Control','no-store');json(res,200,result);return true;
}
module.exports={initialize,current,validate,settings,save,accessFor,handle};
