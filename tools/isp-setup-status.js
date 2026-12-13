'use strict';
const core=require('./isp-erp-core');
const fresh=(stamp,seconds,now)=>{const value=stamp instanceof Date?stamp.getTime():typeof stamp==='string'?Date.parse(stamp):NaN;return Number.isFinite(value)&&Number.isFinite(now)&&now-value>=0&&now-value<=seconds*1000;};
const card=(id,title,state,detail,href,next,required=false)=>({id,title,state,detail,href,next,required});
async function read(db,branch,user,{now=Date.now(),paymentConfig=async()=>({enabled:false})}={}){
 await core.allowed(db,branch,user,['owner','admin']);
 if(await require('./isp-connection').isEdge(db))core.fail('Open company setup on the central controller',403);
 const legacy=await paymentConfig();
 return db.transaction(async()=>{
  await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
  const b=await db.get('SELECT id,name,code FROM isp_branches WHERE id=$1',[branch]);
  const plans=await db.get('SELECT count(*) n FROM isp_plans WHERE branch_id=$1 AND enabled',[branch]);
  const gateways=await db.all('SELECT name,local_node,revoked,last_seen_at,telemetry FROM isp_gateways WHERE branch_id=$1',[branch]);
  const billing=await db.get('SELECT enabled,revision FROM isp_billing_automation WHERE branch_id=$1',[branch]);
  const customer=await db.get('SELECT count(*) n FROM isp_customers WHERE branch_id=$1 AND archived_at IS NULL',[branch]);
  const work=await db.get("SELECT count(*) n FROM isp_work_orders WHERE branch_id=$1 AND state IN ('open','in_progress')",[branch]);
  const merchant=await db.get('SELECT m.id,m.branch_id,v.revision,v.provider,v.mode,v.enabled,r.created_at revoked_at FROM isp_payment_merchants m JOIN isp_payment_merchant_versions v ON v.merchant_id=m.id AND v.revision=m.active_revision LEFT JOIN isp_payment_merchant_revocations r ON r.merchant_id=v.merchant_id AND r.revision=v.revision WHERE m.branch_id=$1 OR m.branch_id IS NULL ORDER BY (m.branch_id IS NOT NULL) DESC LIMIT 1',[branch]);
  const acs=await db.get('SELECT c.enabled,c.revision,r.state,r.last_success_at FROM isp_tr069_config c LEFT JOIN isp_tr069_runtime r ON r.id=c.id WHERE c.id=1');
  const olt=await db.get("SELECT count(*) n FROM isp_assets WHERE branch_id=$1 AND kind='olt'",[branch]);
  const stock=await db.get('SELECT count(*) n FROM isp_inventory_items WHERE branch_id=$1 AND enabled',[branch]);
  const staff=await db.get('SELECT count(*) n FROM isp_erp_staff WHERE branch_id=$1 AND active AND archived_at IS NULL',[branch]);
  const policy=await db.get('SELECT enabled,revision FROM isp_workforce_policies WHERE effective_from<=$1 ORDER BY effective_from DESC,revision DESC LIMIT 1',[core.today()]);
  const reminders=await db.get('SELECT v.enabled,c.revision FROM isp_reminder_config c LEFT JOIN isp_reminder_versions v ON v.revision=c.revision WHERE c.id=1');
  const ledger=await db.get('SELECT coalesce(sum(debit_centavos),0) debit_centavos,coalesce(sum(credit_centavos),0) credit_centavos FROM isp_erp_ledger WHERE branch_id=$1',[branch]);
  const current=gateways.filter(g=>!g.revoked&&fresh(g.last_seen_at,90,now)&&g.telemetry?.subscriber_state==='applied'&&fresh(g.telemetry?.subscriber_sampled_at,90,now));
  const paymentEnabled=merchant?merchant.enabled&&!merchant.revoked_at:legacy.enabled===true;
  const cards=[
   card('plans','Service plans',plans.n?'ready':'setup',plans.n+' available plan(s).','#settings/plans',plans.n?'Review the offer before adding clients.':'Create the first plan and select prepaid/postpaid terms.',true),
   card('customers','Customers and installation',customer.n?'ready':'setup',customer.n+' customer(s); '+work.n+' open installation/field job(s).','#customers',customer.n?'Open a customer to continue its installation, bills or support.':'Add client, choose a plan and create the linked installation job.'),
   card('gateway','Subscriber gateway',current.length?'ready':'review',current.length?'Fresh gateway reports show subscriber configuration applied.':'No fresh applied subscriber report is available. Saved configuration alone does not prove customer access.','#network/monitoring','Review the gateway report and confirm the actual customer session.',true),
   card('billing','Monthly billing',billing?.enabled?'ready':'optional',billing?.enabled?'Automatic billing is enabled for this branch.':'Automatic monthly billing is disabled. Existing manual billing remains available.','#billing/policy','Review start-after-installation, prepaid/postpaid, due date and grace policy.'),
   card('payments','Online collections',paymentEnabled?'review':'optional',paymentEnabled?(merchant?merchant.provider+' / '+merchant.mode+' route selected. Settlement still needs verification.':'Legacy company payment route selected. Verify its settlement evidence.'):'Online checkout is disabled or not configured. Manual cash/bank receipts remain available.','#billing/payments','Review branch merchant routing, register callbacks and verify a sandbox settlement.'),
   card('devices','OLT and TR-069',acs?.enabled&&fresh(acs.last_success_at,180,now)?'review':'optional',olt.n+' OLT(s). '+(acs?.enabled?'ACS is enabled; device and model qualification is separate.':'ACS collection is disabled.'),'#network/tr069','Link the exact ONU to its customer, verify fresh Inform and review supported controls.'),
   card('stock','Materials and cable',stock.n?'ready':'setup',stock.n+' enabled stock item(s).','#operations/inventory','Receive stock, then issue materials against the correct field job.'),
   card('staff','Staff and payroll',staff.n?'ready':'optional',staff.n+' active staff record(s); reviewed Workforce automation '+(policy?.enabled?'enabled.':'disabled.'),'#business/staff','Review salary terms, attendance and deductions before preparing payroll.'),
   card('accounting','Accounting',ledger.debit_centavos===ledger.credit_centavos?'ready':'review',ledger.debit_centavos===ledger.credit_centavos?'Recorded branch journals balance. Source documents and bank reconciliation still need review.':'Recorded journals do not balance; investigate before posting more entries.','#business/accounting','Review the ledger, bank matches, close dates and company-wide reports.',true),
   card('reminders','Customer reminders',reminders?.enabled?'review':'optional',reminders?.enabled?'Customer reminders are enabled; delivery depends on current consent, a reviewed route and delivery evidence.':'Customer reminder delivery is disabled.','#billing/policy','Configure the delivery route and consent; review message outcomes before broad sending.')
  ];
  return {company:'Kingslink',branch:b,as_of:new Date(now).toISOString(),read_only:true,source:'saved_configuration_and_cached_evidence',cards,required_attention:cards.filter(c=>c.required&&c.state!=='ready').map(c=>c.id),workflow:['Add client','Select plan and billing type','Complete installation','Apply eligible access','Confirm payment','Review accounting'],notes:['This checklist makes no equipment or provider requests.','Configuration readiness and applied customer internet access are different.','Optional integrations remain optional; enabling a setting is not delivery or settlement proof.']};
 });
}
async function handle({db,json,paymentConfig},req,res,method,route,branch,user){if(route!=='setup-status')return false;if(method!=='GET')core.fail('Use GET for the company setup checklist',405);const result=await read(db,branch,user,{paymentConfig});res.setHeader?.('Cache-Control','no-store');json(res,200,result);return true;}
module.exports={read,handle,fresh};
