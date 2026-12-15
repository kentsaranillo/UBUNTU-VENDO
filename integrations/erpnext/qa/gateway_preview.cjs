'use strict';
// No engine, nft, host-interface or external service commands run in this fixture.
const fs=require('node:fs');
const PROJECT='kingslink-erpnext-dev',MARKER='kingslink_isp_preview_gateway';
function checkIdentity(current,params){if(params.branch_id!==current.branch_id||params.gateway_id!==current.gateway_id)throw Error('Private preview identity does not match dedicated database');}
async function discover(db){return db.transaction(async()=>{
 await db.query('SET TRANSACTION READ ONLY');
 const location=await db.get('SELECT current_database() AS database,current_user AS db_user,current_schema() AS schema');
 if(location.database!=='kingslink_gateway'||location.db_user!=='kingslink_gateway'||location.schema!=='public')throw Error('Dedicated preview database identity required');
 const local=await db.all('SELECT g.id AS gateway_id,g.branch_id,g.revoked FROM isp_gateways g JOIN isp_branches b ON b.id=g.branch_id WHERE g.local_node');
 if(local.length!==1||local[0].revoked||(await db.get('SELECT count(*) AS n FROM isp_branches')).n!==1)throw Error('Exactly one local preview gateway and branch required');
 const {branch_id,gateway_id}=local[0],database_marker={version:1,project:PROJECT,branch_id,gateway_id,...location};
 const counts=await db.get('SELECT (SELECT count(*) FROM isp_customers) AS customers,(SELECT count(*) FROM isp_services) AS services,(SELECT count(*) FROM isp_invoices) AS invoices,(SELECT count(*) FROM isp_payments) AS payments,(SELECT count(*) FROM subscriber_accounts) AS accounts');
 const legacy=await db.get(`SELECT EXISTS(SELECT 1 FROM isp_services s LEFT JOIN isp_erpnext_services m ON m.service_id=s.id LEFT JOIN isp_service_policies p ON p.service_id=s.id WHERE m.service_id IS NULL OR p.billing_owner IS DISTINCT FROM 'erpnext' OR s.branch_id<>$1 OR s.gateway_id IS DISTINCT FROM $2) OR EXISTS(SELECT 1 FROM isp_customers c LEFT JOIN isp_erpnext_customers m ON m.customer_id=c.id WHERE m.customer_id IS NULL OR c.branch_id<>$1) OR EXISTS(SELECT 1 FROM subscriber_accounts a LEFT JOIN isp_local_bindings b ON b.account_id=a.id LEFT JOIN isp_erpnext_services m ON m.service_id=b.service_id WHERE m.service_id IS NULL) AS present`,[branch_id,gateway_id]);
 if(legacy.present||counts.invoices||counts.payments)throw Error('Existing native records cannot be adopted by a preview fixture');
 const saved=await db.get('SELECT value FROM settings WHERE key=$1',[MARKER]);let marker=null;
 if(saved){try{marker=JSON.parse(saved.value);}catch{throw Error('Invalid dedicated preview database marker');}if(Object.keys(database_marker).some(key=>marker[key]!==database_marker[key]))throw Error('Dedicated preview database marker mismatch');}
 return {stage:'discover',branch_id,gateway_id,database_marker,marker_state:marker?'verified':'uninitialized',pristine:!Object.values(counts).some(Boolean),hardware_commands:false};
 });}
async function main(){
 const url=new URL(process.env.DATABASE_URL);
 if(!fs.existsSync('/.dockerenv')||url.hostname!=='gateway-db'||url.pathname!=='/kingslink_gateway'||process.env.DATA_DIR!=='/data'||process.env.DISABLE_SYSTEM_POWER!=='1')throw Error('Dedicated preview required');
 const {PostgresDatabase}=require('/app/postgres-db'),db=new PostgresDatabase();try{
  const current=await discover(db),mode=process.argv[2];
  if(mode==='discover'){console.log(JSON.stringify(current));return;}
  const params=JSON.parse(fs.readFileSync(0,'utf8'));checkIdentity(current,params);
  const branch=current.branch_id,gateway=current.gateway_id;
  const s=require('/app/tools/subscribers');
  if(mode==='configure'){
   if(params.project!==PROJECT||current.marker_state!=='verified'&&(params.allow_marker_bootstrap!==true||!current.pristine&&params.persisted_identity_confirmed!==true))throw Error('Reviewed private preview identity required before marker initialization');
   const c={...s.defaults(),enabled:true,parent_interface:'test0'};
   await db.transaction(async()=>{await db.query('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value',[MARKER,JSON.stringify(current.database_marker)]);await db.query('UPDATE isp_branches SET name=$1 WHERE id=$2',['Development branch',branch]);await db.query('UPDATE isp_gateways SET name=$1 WHERE id=$2',['Development gateway (simulated test0)',gateway]);await db.query('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value',[s.KEY,JSON.stringify(c)]);});
   console.log(JSON.stringify({stage:'configure',branch_id:branch,gateway_id:gateway,marker_state:'verified',interface:'test0',hardware_commands:false}));return;
  }
  if(current.marker_state!=='verified')throw Error('Dedicated preview database marker required');
  const ids=params.external_keys;
  if(!Array.isArray(ids)||ids.length!==3||ids.some(id=>!/^[a-f0-9-]{36}$/.test(id)))throw Error('Preview identities required');
  const mappings=await db.all('SELECT service_id,external_service_key FROM isp_erpnext_services WHERE branch_id=$1 AND external_service_key=ANY($2::uuid[])',[branch,ids]);
  if(mappings.length!==3)throw Error('Preview mappings unavailable');
  if(await db.get("SELECT 1 FROM isp_service_policies WHERE billing_owner<>'erpnext' LIMIT 1"))throw Error('Only explicitly external preview services allowed');
  const store=s.secretStore('/data'),a=require('/app/tools/isp-activation');
  if(mode==='hold'||mode==='release'){
   const id=mappings.find(m=>m.external_service_key===params.prepaid_external_key)?.service_id;if(!id)throw Error('Preview hold identity unavailable');
   await db.query('UPDATE isp_service_policies SET suspended=$1 WHERE service_id=$2',[mode==='hold',id]);await require('/app/tools/isp-billing').reconcileService(db,store,id);
  }else if(mode==='ack'){
   const commands=await a.exportCommands(db,{id:gateway},store);await a.receive(db,commands,store);await a.apply(db,store);
   const accounts=await db.all('SELECT * FROM subscriber_accounts'),payment=require('/app/tools/subscriber-payment-access');
   const payload={state:'applied',qa:{evidence:'SIMULATED_RUNTIME_WITNESS',hardware_verified:false,internet_verified:false},account_versions:accounts.map(row=>({id:row.id,version:s.accountVersion(row),access_mode:payment.mode(row)}))};
   await db.query('INSERT INTO subscriber_runtime(id,payload,sampled_at) VALUES(1,$1,now()) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,sampled_at=excluded.sampled_at',[JSON.stringify(payload)]);
   await a.apply(db,store);const acks=await a.acknowledgements(db);await db.transaction(()=>a.acceptAcks(db,{id:gateway},acks));await a.acknowledgeLocal(db,acks.filter(row=>row.state==='applied').map(row=>row.id));
  }else if(mode!=='status')throw Error('Unsupported preview stage');
  const result=[];
  for(const mapping of mappings){const state=await require('/app/tools/isp-erpnext-bridge').status(db,branch,mapping.external_service_key);const binding=await db.get('SELECT ac.* FROM isp_local_bindings b JOIN subscriber_accounts ac ON ac.id=b.account_id WHERE b.service_id=$1',[mapping.service_id]);result.push({...state,expiry_mode_at_deadline:binding?.expires_at?require('/app/tools/subscriber-payment-access').mode(binding,Date.parse(binding.expires_at)+1):null});}
  const invoices=(await db.get('SELECT count(*) AS n FROM isp_invoices i JOIN isp_erpnext_customers c ON c.customer_id=i.customer_id')).n;if(invoices!==0)throw Error('Native external billing must remain absent');
  console.log(JSON.stringify({stage:mode,services:result,native_external_invoice_count:invoices,runtime_evidence:'SIMULATED_RUNTIME_WITNESS',physical_hardware_verified:false,hardware_commands:false}));
 }finally{await db.close();}
}
module.exports={discover,checkIdentity,PROJECT,MARKER};
// CommonJS stdin has no require.main; only the explicit read-only discovery
// invocation may run from stdin. Imported pure fixtures never invoke main.
if(require.main===module||process.argv[1]==='-'&&process.argv[2]==='discover')main().catch(error=>{console.log(JSON.stringify({error_type:error.code||error.name||'Error'}));process.exitCode=1;});
