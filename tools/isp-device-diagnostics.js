'use strict';

const fs=require('node:fs'),tr069=require('./isp-tr069'),management=require('./tr069-network');
const {fresh}=require('./network-freshness');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
const uuid=value=>{if(typeof value!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value))fail('Choose a valid device, customer or service');return value.toLowerCase();};
const object=value=>{if(!value||typeof value!=='object'||Array.isArray(value))fail('Send device alert settings');return value;};
const epoch=value=>value instanceof Date?value.getTime():Date.parse(value);
const admin=user=>['owner','admin'].includes(user?.role);
const DEFAULT=Object.freeze({enabled:true,missed_multiplier:3,min_delay_seconds:300,boot_threshold:3,boot_window_seconds:3600});
const POLICY_COLUMNS='enabled,missed_multiplier,min_delay_seconds,boot_threshold,boot_window_seconds,revision,updated_at';

async function initialize(db){
 await db.transaction(async()=>{
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-device-diagnostics-ddl:'+db.schema]);
  await db.query(`
   CREATE TABLE IF NOT EXISTS isp_device_alert_policy(
    branch_id uuid PRIMARY KEY REFERENCES isp_branches(id),enabled boolean NOT NULL DEFAULT true,
    missed_multiplier integer NOT NULL DEFAULT 3 CHECK(missed_multiplier BETWEEN 2 AND 10),
    min_delay_seconds integer NOT NULL DEFAULT 300 CHECK(min_delay_seconds BETWEEN 60 AND 86400),
    boot_threshold integer NOT NULL DEFAULT 3 CHECK(boot_threshold BETWEEN 2 AND 20),
    boot_window_seconds integer NOT NULL DEFAULT 3600 CHECK(boot_window_seconds BETWEEN 300 AND 86400),
    revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),updated_at timestamptz NOT NULL DEFAULT now());
   CREATE TABLE IF NOT EXISTS isp_device_health_state(
    device_id uuid PRIMARY KEY REFERENCES isp_tr069_devices(id) ON DELETE CASCADE,
    branch_id uuid NOT NULL REFERENCES isp_branches(id),service_id uuid REFERENCES isp_services(id) ON DELETE SET NULL,
    assignment_revision bigint NOT NULL,sampled_at timestamptz,last_inform timestamptz,uptime bigint,uptime_observed_at timestamptz,
    boot_events jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(boot_events)='array' AND jsonb_array_length(boot_events)<=64),
    updated_at timestamptz NOT NULL DEFAULT now());
   CREATE INDEX IF NOT EXISTS isp_device_health_branch ON isp_device_health_state(branch_id,service_id);
   CREATE TABLE IF NOT EXISTS isp_device_alert_runtime(
    id integer PRIMARY KEY CHECK(id=1),cursor uuid,visited_in_cycle integer NOT NULL DEFAULT 0,
    sampled_at timestamptz,last_cycle_at timestamptz);
   INSERT INTO isp_device_alert_runtime(id) VALUES(1) ON CONFLICT DO NOTHING;
  `);
 });
}

async function ready(db){return Boolean((await db.get("SELECT to_regclass('isp_device_alert_policy') IS NOT NULL AND to_regclass('isp_device_health_state') IS NOT NULL AND to_regclass('isp_device_alert_runtime') IS NOT NULL ready"))?.ready);}
async function allowed(db,branch,user,write=false){
 await require('./isp-platform').allowed(db,user,uuid(branch));
 if(write?!admin(user):!['owner','admin','technician'].includes(user?.role))fail(write?'Only administrators can change device alert settings':'Device diagnostics require administrator or technician access',403);
}
async function policy(db,branch){return await db.get('SELECT '+POLICY_COLUMNS+' FROM isp_device_alert_policy WHERE branch_id=$1',[branch])||{...DEFAULT,revision:0,updated_at:null};}
function normalizePolicy(input){
 const b=object(input),keys=['enabled','missed_multiplier','min_delay_seconds','boot_threshold','boot_window_seconds','expected_revision'];
 if(Object.keys(b).some(k=>!keys.includes(k)))fail('Unsupported device alert setting');
 if(typeof b.enabled!=='boolean')fail('Choose whether device alerts are enabled');
 const out={enabled:b.enabled};
 for(const [key,min,max]of [['missed_multiplier',2,10],['min_delay_seconds',60,86400],['boot_threshold',2,20],['boot_window_seconds',300,86400]]){
  if(!Number.isSafeInteger(b[key])||b[key]<min||b[key]>max)fail('Invalid '+key.replaceAll('_',' ')+' ('+min+'–'+max+')');out[key]=b[key];
 }
 if(!Number.isSafeInteger(b.expected_revision)||b.expected_revision<0)fail('Reload device alert settings before saving',409);
 return {...out,expected_revision:b.expected_revision};
}
async function savePolicy(db,branch,input,user){
 branch=uuid(branch);await allowed(db,branch,user,true);const b=normalizePolicy(input);
 return db.transaction(async()=>{
  await require('./isp-connection').writable(db);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['device-alert-policy:'+branch]);
  const old=await policy(db,branch);if(old.revision!==b.expected_revision)fail('Device alert settings changed. Reload before saving.',409);
  const saved=await db.get('INSERT INTO isp_device_alert_policy(branch_id,enabled,missed_multiplier,min_delay_seconds,boot_threshold,boot_window_seconds) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(branch_id) DO UPDATE SET enabled=excluded.enabled,missed_multiplier=excluded.missed_multiplier,min_delay_seconds=excluded.min_delay_seconds,boot_threshold=excluded.boot_threshold,boot_window_seconds=excluded.boot_window_seconds,revision=isp_device_alert_policy.revision+1,updated_at=now() RETURNING '+POLICY_COLUMNS,[branch,b.enabled,b.missed_multiplier,b.min_delay_seconds,b.boot_threshold,b.boot_window_seconds]);
  if(!b.enabled)await db.query("UPDATE isp_incidents SET state='resolved',resolved_at=now(),suppressed=false,parent_id=NULL,observed_fresh=false,revision=revision+1 WHERE branch_id=$1 AND source_type='tr069' AND state<>'resolved'",[branch]);
  await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[branch,user.username,'device_alert_policy.saved',branch]);
  return {policy:saved};
 });
}

function collectorHealthy(config,runtime,now=Date.now()){
 return Boolean(config?.enabled&&runtime?.state==='ready'&&!runtime.error&&fresh(runtime.last_success_at,Math.max(90000,(config.interval_seconds||60)*2000+15000),now));
}
function sampleState(device,previous,settings,context={}){
 const now=context.now??Date.now(),p=device.payload||{},same=previous?.branch_id===device.branch_id&&previous?.service_id===device.service_id&&previous?.assignment_revision===device.revision;
 const old=same?previous:null,cutoff=now-settings.boot_window_seconds*1000;
 let boots=(Array.isArray(old?.boot_events)?old.boot_events:[]).filter(at=>Number.isFinite(epoch(at))&&epoch(at)>=cutoff&&epoch(at)<=now+5000).slice(-64);
 let sampleAt=old?.sampled_at||null,lastInform=old?.last_inform||null,uptime=old?.uptime??null,uptimeAt=old?.uptime_observed_at||null;
 const interval=p.inform_interval_seconds,informAt=epoch(p.last_inform),observedAt=epoch(p.uptime_observed_at||p.last_inform),newSample=Number.isFinite(epoch(device.sampled_at))&&(!sampleAt||epoch(device.sampled_at)>epoch(sampleAt));
 const validUptime=Number.isSafeInteger(p.uptime)&&p.uptime>=0;
 const cacheFresh=context.collectorHealthy===true&&fresh(device.sampled_at,context.cacheMaxAgeMs||120000,now);
 if(cacheFresh&&newSample){
  sampleAt=device.sampled_at;
  if(Number.isFinite(informAt)&&informAt<=now+5000)lastInform=p.last_inform;
  if(validUptime&&Number.isFinite(observedAt)&&observedAt<=now+5000&&(!uptimeAt||observedAt>epoch(uptimeAt))){
   if(Number.isSafeInteger(uptime)&&p.uptime+30<uptime&&Number.isFinite(informAt)&&(!old?.last_inform||informAt>epoch(old.last_inform)))boots.push(new Date(observedAt).toISOString());
   uptime=p.uptime;uptimeAt=new Date(observedAt).toISOString();
  }
 }
 boots=[...new Set(boots)].slice(-64);
 const contactKnown=Number.isInteger(interval)&&interval>=30&&interval<=604800&&Number.isFinite(informAt)&&informAt<=now+5000;
 const overdue=contactKnown&&now-informAt>Math.max(settings.min_delay_seconds,interval*settings.missed_multiplier)*1000;
 const enabled=settings.enabled&&device.service_id&&!device.customer_archived_at&&device.service_state!=='closed';
 const missed=!enabled?false:!cacheFresh||!contactKnown?null:overdue;
 const repeated=!enabled?false:!cacheFresh?null:boots.length>=settings.boot_threshold;
 return {health:{device_id:device.id,branch_id:device.branch_id,service_id:device.service_id,assignment_revision:device.revision,sampled_at:sampleAt,last_inform:lastInform,uptime,uptime_observed_at:uptimeAt,boot_events:boots},missed,repeated,cache_fresh:cacheFresh,contact_known:contactKnown,boot_count:boots.length};
}

// Called only inside the existing incident reconciler transaction/lock. Work is
// bounded and cursored; it never performs a network request or a device action.
async function collectAlerts(db,{now=Date.now(),limit=500}={}){
 if(!Number.isInteger(limit)||limit<1||limit>1000)fail('Invalid device alert batch size');
 if(!await ready(db))return {observations:[],visited:0,more:false};
 await require('./isp-connection').writable(db);
 const [runtime,config,acs,cached]=await Promise.all([
  db.get('SELECT * FROM isp_device_alert_runtime WHERE id=1'),db.get('SELECT enabled,interval_seconds FROM isp_tr069_config WHERE id=1'),
  db.get('SELECT state,error,last_success_at,cycle_devices FROM isp_tr069_runtime WHERE id=1'),db.get('SELECT count(*) cached_count FROM isp_tr069_devices')
 ]);
 const rows=await db.all(`SELECT d.id,d.branch_id,d.service_id,d.revision,d.payload,d.sampled_at,s.customer_id,s.gateway_id,s.state AS service_state,c.archived_at AS customer_archived_at,
  row_to_json(h) AS prior,f.onu_id AS physical_asset_id
  FROM isp_tr069_devices d JOIN isp_services s ON s.id=d.service_id AND s.branch_id=d.branch_id
  JOIN isp_customers c ON c.id=s.customer_id AND c.branch_id=s.branch_id
  LEFT JOIN isp_device_health_state h ON h.device_id=d.id
  LEFT JOIN isp_fiber_attachments f ON f.service_id=s.id AND f.branch_id=s.branch_id AND f.state<>'released'
  WHERE ($1::uuid IS NULL OR d.id>$1::uuid) ORDER BY d.id LIMIT $2 FOR SHARE OF d`,[runtime?.cursor||null,limit+1]);
 const page=rows.slice(0,limit),branches=[...new Set(page.map(d=>d.branch_id))].sort();
 // A disabled policy must not be followed by an alert opened from an older
 // enabled snapshot. Hold these locks until the reconciler commits; policy
 // writes take their exclusive equivalent before touching incident rows.
 for(const branch of branches)await db.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))',['device-alert-policy:'+branch]);
 const policies=branches.length?await db.all('SELECT * FROM isp_device_alert_policy WHERE branch_id=ANY($1::uuid[])',[branches]):[];
 await db.query(`UPDATE isp_incidents i SET state='resolved',resolved_at=now(),suppressed=false,parent_id=NULL,observed_fresh=false,revision=revision+1
  WHERE i.source_type='tr069' AND i.state<>'resolved' AND (
   NOT EXISTS(SELECT 1 FROM isp_tr069_devices d JOIN isp_services s ON s.id=d.service_id AND s.branch_id=d.branch_id WHERE d.id=i.source_id AND d.branch_id=i.branch_id)
   OR EXISTS(SELECT 1 FROM isp_tr069_devices d JOIN isp_device_health_state h ON h.device_id=d.id WHERE d.id=i.source_id AND (h.assignment_revision<>d.revision OR h.service_id IS DISTINCT FROM d.service_id OR h.branch_id<>d.branch_id)))`);
 const policyMap=new Map(policies.map(p=>[p.branch_id,p])),goodCollector=collectorHealthy(config,acs,now),cacheMaxAgeMs=tr069.cacheSeconds(config||{interval_seconds:60},{...acs,...cached})*1000,observations=[],health=[];
 if(!goodCollector)await db.query("UPDATE isp_incidents SET observed_fresh=false,revision=revision+1 WHERE source_type='tr069' AND state<>'resolved' AND observed_fresh");
 for(const d of page){
  const p={...DEFAULT,...policyMap.get(d.branch_id)},sample=sampleState(d,d.prior,p,{now,collectorHealthy:goodCollector,cacheMaxAgeMs});health.push(sample.health);
  const name=d.payload?.identity?.serial||'Linked ONU',base={branch_id:d.branch_id,source_type:'tr069',source_id:d.id,name,collector_id:d.gateway_id,physical_asset_id:d.physical_asset_id,impact:{count:1,customer_count:1,service_ids:[d.service_id],customer_ids:[d.customer_id],unknown:false,coverage:'Assigned ACS device service'}};
  observations.push({...base,key:'tr069:'+d.id+':missed',condition:'missed_inform',severity:'warning',unhealthy:sample.missed,observed_fresh:sample.cache_fresh&&sample.contact_known});
  observations.push({...base,key:'tr069:'+d.id+':boots',condition:'repeated_uptime_resets',severity:'warning',unhealthy:sample.repeated,observed_fresh:sample.cache_fresh,boot_count:sample.boot_count});
 }
 if(health.length)await db.query(`INSERT INTO isp_device_health_state(device_id,branch_id,service_id,assignment_revision,sampled_at,last_inform,uptime,uptime_observed_at,boot_events)
  SELECT device_id,branch_id,service_id,assignment_revision,sampled_at,last_inform,uptime,uptime_observed_at,boot_events FROM jsonb_to_recordset($1::jsonb) AS x(device_id uuid,branch_id uuid,service_id uuid,assignment_revision bigint,sampled_at timestamptz,last_inform timestamptz,uptime bigint,uptime_observed_at timestamptz,boot_events jsonb)
  ON CONFLICT(device_id) DO UPDATE SET branch_id=excluded.branch_id,service_id=excluded.service_id,assignment_revision=excluded.assignment_revision,sampled_at=excluded.sampled_at,last_inform=excluded.last_inform,uptime=excluded.uptime,uptime_observed_at=excluded.uptime_observed_at,boot_events=excluded.boot_events,updated_at=now()`,[JSON.stringify(health)]);
 const more=rows.length>limit;
 await db.query("UPDATE isp_device_alert_runtime SET cursor=$1,visited_in_cycle=CASE WHEN $2::uuid IS NULL THEN $3 ELSE visited_in_cycle+$3 END,sampled_at=now(),last_cycle_at=CASE WHEN $4 THEN last_cycle_at ELSE now() END WHERE id=1",[more?page.at(-1).id:null,runtime?.cursor||null,page.length,more]);
 return {observations,visited:page.length,more};
}

function matchingLease(address,config,leases,now=Date.now()){
 const range=require('./network-insights').range(config.subnet),ip=require('./network-insights').ip,n=ip(address);
 if(!config.enabled||!range||n===null||n===undefined||n<=range.start||n>=range.end)return null;
 return leases.find(l=>l.ip===address&&(!l.expires_at||epoch(l.expires_at)>now))||null;
}
function leaseSnapshot(io=fs){
 for(const path of ['/var/lib/misc/dnsmasq.leases','/var/lib/dnsmasq/dnsmasq.leases'])try{const stat=io.statSync(path);if(!stat.isFile()||stat.size>4*1024*1024)continue;return require('./customer-bypass').parseLeases(io.readFileSync(path,'utf8'));}catch{}
 return [];
}
async function resolve(db,branch,query,user){
 let d=null,service=null,customer=null;
 if(query.device){d=await db.get('SELECT id,branch_id,service_id,revision,payload,sampled_at FROM isp_tr069_devices WHERE id=$1 AND (branch_id=$2 OR $3::boolean AND branch_id IS NULL)',[uuid(query.device),branch,admin(user)]);if(!d)fail('Device not found in this branch',404);if(d.service_id)service=await db.get('SELECT id,customer_id FROM isp_services WHERE id=$1 AND branch_id=$2',[d.service_id,branch]);}
 if(query.service){const id=uuid(query.service);if(service&&service.id!==id)fail('Choose the service assigned to this device',409);service=await db.get('SELECT id,customer_id FROM isp_services WHERE id=$1 AND branch_id=$2',[id,branch]);if(!service)fail('Service not found in this branch',404);if(d&&d.service_id!==service.id)fail('Device is not linked to this service',409);}
 if(query.customer){customer=await db.get('SELECT id FROM isp_customers WHERE id=$1 AND branch_id=$2',[uuid(query.customer),branch]);if(!customer)fail('Customer not found in this branch',404);if(service&&service.customer_id!==customer.id)fail('Service belongs to another customer',409);if(!service)service=await db.get('SELECT id,customer_id FROM isp_services WHERE customer_id=$1 AND branch_id=$2 ORDER BY created_at DESC,id LIMIT 1',[customer.id,branch]);}
 if(d&&service&&d.service_id!==service.id)fail('Link the device to this service before combining customer diagnostics',409);
 if(!query.device&&!query.service&&!query.customer)fail('Choose a device, customer or service to diagnose');
 if(service&&!d){const rows=await db.all('SELECT id,branch_id,service_id,revision,payload,sampled_at FROM isp_tr069_devices WHERE service_id=$1 AND branch_id=$2 ORDER BY acs_id LIMIT 2',[service.id,branch]);if(rows.length>1)fail('This service has multiple ACS devices. Choose a specific device to diagnose.',409);d=rows[0]||null;}
 return {device:d,service,customer_id:service?.customer_id||customer?.id||null};
}
function check(key,label,state,summary,observed_at,next_action){return {key,label,state,summary,observed_at:observed_at||null,next_action};}
function fiberFinding(physical){
 if(!physical)return {state:'unknown',summary:'No physical fiber circuit is recorded.',observed_at:null};
 const sample=physical.olts?.find(o=>o.match_count===1&&o.onu&&['ok','partial'].includes(o.inventory_state));
 if(!sample)return {state:'unknown',summary:'The circuit is recorded, but no current unambiguous OLT observation matches its serial.',observed_at:null};
 const label=String(sample.onu.status||'').trim().toLowerCase(),down=/^(offline|down|los|losi|dying[ -]gasp|power[ -]off|link[ -]down)$/.test(label),up=/^(online|up|operational|working)$/.test(label);
 return {state:down?'failed':up?(sample.inventory_state==='partial'?'warning':'good'):'unknown',summary:down?'A matching cached OLT sample reports '+label+'. Verify the optical/power path.':up?'A matching cached OLT sample reports '+label+(sample.inventory_state==='partial'?'; inventory coverage is partial.':'.'):'The serial matches a cached OLT row, but its reported status is not a recognized up/down label.',observed_at:sample.sampled_at};
}
async function read(db,branch,query,user,{now=Date.now(),io=fs,networkStatus,leases,connectionRead=require('./isp-customer-connection').read}={}){
 await allowed(db,branch,user);const {device:d,service,customer_id}=await resolve(db,branch,query,user),[config,runtime,cached,setting,settings,edge]=await Promise.all([
  db.get('SELECT enabled,interval_seconds FROM isp_tr069_config WHERE id=1'),db.get('SELECT state,error,last_success_at,cycle_devices FROM isp_tr069_runtime WHERE id=1'),db.get('SELECT count(*) cached_count FROM isp_tr069_devices'),
  db.get('SELECT value FROM settings WHERE key=$1',[management.KEY]),policy(db,branch),require('./isp-connection').isEdge(db)
 ]);
 let c,invalidManagement=false;try{c=management.read(setting?.value);}catch{c=management.defaults();invalidManagement=true;}
 const p=d?.payload||{},actual=networkStatus||management.status({fs:io}),networkFresh=fresh(actual.sampled_at,90000,now),collector=collectorHealthy(config,runtime,now),cacheFresh=Boolean(d&&collector&&fresh(d.sampled_at,tr069.cacheSeconds(config||{interval_seconds:60},{...runtime,...cached})*1000,now)),checks=[];
 checks.push(check('management','Management network',invalidManagement?'failed':!c.enabled?'unknown':!networkFresh?'unknown':actual.state==='applied'?'good':actual.state==='failed'?'failed':'warning',invalidManagement?'Saved management network settings could not be validated.':!c.enabled?'The local management network is disabled or not configured.':!networkFresh?'Management worker observation is missing or delayed.':actual.state==='applied'?'The management network worker reports Applied.':'The management network worker requires attention.',actual.sampled_at,'Open Network → TR-069 system settings and verify the dedicated management path.'));
 const lease=matchingLease(p.ip_address,c,leases||leaseSnapshot(io),now);
 checks.push(check('dhcp','Management address / DHCP',!d?'unknown':lease?'good':'unknown',!d?'No discovered device is linked.':lease?'A current management DHCP lease matches the reported address; the lease alone does not prove ONU identity.':'No current management DHCP lease matches the reported address. The ONU may use a static address or report another interface.',lease?actual.sampled_at:null,'Verify the ONU management VLAN, address and DHCP/static configuration.'));
 checks.push(check('collector','ACS collector',collector?'good':'unknown',!config?.enabled?'ACS integration is disabled.':collector?'The background ACS collector has a recent successful page.':'ACS collection is delayed or unavailable; device health cannot be concluded from an old cache.',runtime?.last_success_at,'Review ACS connection settings and the background collector before treating missing contact as an ONU failure.'));
 const period=p.inform_interval_seconds,inform=epoch(p.last_inform),contactKnown=cacheFresh&&Number.isInteger(period)&&period>=30&&period<=604800&&Number.isFinite(inform)&&inform<=now+5000,missed=contactKnown&&now-inform>Math.max(settings.min_delay_seconds,period*settings.missed_multiplier)*1000;
 checks.push(check('contact','ONU ACS contact',!d||!cacheFresh?'unknown':!contactKnown?'unknown':missed?'warning':'good',!d?'No ACS device is linked to this service.':!cacheFresh?'The device cache is delayed; its contact state is unknown.':!contactKnown?'Contact is recorded, but the expected inform interval is unavailable.':missed?'Expected management informs have been missed. This is not proof of an internet outage.':'The ONU has contacted ACS within the configured expected interval.',p.last_inform,'Check the ONU power and dedicated management path; use Refresh observations to request a read when the device next informs.'));
 const history=d?await db.get('SELECT boot_events,updated_at FROM isp_device_health_state WHERE device_id=$1 AND branch_id=$2 AND assignment_revision=$3',[d.id,branch,d.revision]):null,boots=(Array.isArray(history?.boot_events)?history.boot_events:[]).filter(at=>epoch(at)>=now-settings.boot_window_seconds*1000&&epoch(at)<=now+5000);
 checks.push(check('stability','Observed uptime resets',!history||!cacheFresh?'unknown':boots.length>=settings.boot_threshold?'warning':'good',!history?'No assigned-device uptime history is available yet.':!cacheFresh?'The collector is delayed; uptime stability is unknown.':boots.length+' observed uptime reset'+(boots.length===1?'':'s')+' in the last '+Math.round(settings.boot_window_seconds/60)+' minutes. Counter resets do not identify their hardware cause.',history?.updated_at,'If resets repeat, inspect the ONU power supply and logs before scheduling any restart or firmware action.'));
 let connection=null;if(service&&customer_id)connection=await connectionRead(db,branch,customer_id,service.id,user,{now});
 const state=connection?.connection,fiber=fiberFinding(state?.fiber);
 checks.push(check('fiber','Fiber / OLT evidence',fiber.state,fiber.summary,fiber.observed_at,'Open Fiber to verify the NAP/PON assignment and the OLT collector’s model-specific inventory coverage.'));
 const access=state?.billing?.access;
 checks.push(check('billing','Billing eligibility',!access?'unknown':access.eligible?'good':['not_started','scheduled','updating'].includes(access.state)?'warning':'failed',!access?'No customer service is linked.':access.eligible?'The selected service is currently eligible for access.':'Access requires billing or administrator review: '+String(access.state||'unknown').replaceAll('_',' ')+'.',connection?.sampled_at,'Open the customer billing record. Confirm payment or review holds before reconnecting.'));
 const session=state?.session;
 checks.push(check('session','Subscriber authentication / session',!session?'unknown':session.state==='online'?'good':session.state==='unknown'?'unknown':access?.eligible?'failed':'warning',session?session.reason:'No linked subscriber session can be evaluated.',connection?.sampled_at,'Check the subscriber account and router credentials. A DHCP lease alone does not prove an active IPoE connection.'));
 checks.push(check('internet','Internet access','unknown','No end-to-end internet test is performed by this cached diagnostic view.',null,'Test internet access from the customer side after the management, billing and session checks.'));
 const incidents=service?await db.all("SELECT id,name,source_type,source_id,condition,severity,state,parent_id,suppressed,observed_fresh,first_seen_at,last_seen_at,impact FROM isp_incidents WHERE branch_id=$1 AND state<>'resolved' AND (source_id=$2::uuid OR impact->'service_ids' @> $3::jsonb) ORDER BY suppressed,(severity='critical') DESC,first_seen_at DESC LIMIT 100",[branch,d?.id||null,JSON.stringify([service.id])]):d?await db.all("SELECT id,name,source_type,source_id,condition,severity,state,parent_id,suppressed,observed_fresh,first_seen_at,last_seen_at,impact FROM isp_incidents WHERE branch_id=$1 AND source_type='tr069' AND source_id=$2 AND state<>'resolved' ORDER BY first_seen_at DESC LIMIT 100",[branch,d.id]):[];
 const blocker=d?.branch_id===branch?await db.get("SELECT id FROM isp_tr069_jobs WHERE device_id=$1 AND (state IN ('queued','submitting','pending') OR state='uncertain' AND reviewed_at IS NULL) LIMIT 1",[d.id]):null;
 const permissions={refresh:Boolean(!edge&&cacheFresh&&!blocker&&d?.branch_id===branch&&['owner','admin','technician'].includes(user.role)&&d.payload?.capabilities?.refresh)};
 return {device:d?{id:d.id,branch_id:d.branch_id,service_id:service?.id||null,revision:d.revision,identity:p.identity||{},last_inform:p.last_inform||null,sampled_at:d.sampled_at}:null,customer_id,service_id:service?.id||null,checks,incidents,connection:state,sampled_at:new Date(now).toISOString(),internet_verified:false,permissions,refresh:permissions.refresh?{device_id:d.id,expected_revision:d.revision,operation:'refresh'}:null,refresh_disabled_reason:permissions.refresh?null:blocker?'Review the pending or uncertain ACS task before requesting another refresh.':!cacheFresh?'Wait for a current ACS cache before queuing a device refresh.':edge?'Device operations are managed centrally.':'Link a discovered device to this branch before refreshing.',...(admin(user)?{management:{enabled:c.enabled,vlan_id:c.vlan_id,gateway:c.gateway}}:{})};
}
async function refresh(db,store,branch,input,user){await allowed(db,branch,user);const b=object(input);if(Object.keys(b).some(k=>!['device_id','expected_revision','request_id'].includes(k)))fail('Unsupported diagnostic refresh fields');return tr069.task(db,store,branch,{device_id:uuid(b.device_id),expected_revision:b.expected_revision,request_id:uuid(b.request_id),operation:'refresh'},user);}
async function handle({db,json,readBody,store},req,res,method,route,branch,user){
 if(!['device-diagnostics','diagnostic-refresh','device-alert-policy'].includes(route))return false;
 const url=new URL(req.url,'http://localhost');res.setHeader?.('Cache-Control','no-store');let result,status=200;
 if(method==='GET'&&route==='device-diagnostics')result=await read(db,branch,{device:url.searchParams.get('device'),customer:url.searchParams.get('customer'),service:url.searchParams.get('service')},user);
 else if(method==='GET'&&route==='device-alert-policy'){await allowed(db,branch,user);const edge=await require('./isp-connection').isEdge(db),runtime=await db.get('SELECT sampled_at,last_cycle_at,visited_in_cycle FROM isp_device_alert_runtime WHERE id=1');result={policy:await policy(db,branch),runtime:runtime?{sampled_at:runtime.sampled_at,last_cycle_at:runtime.last_cycle_at,...(admin(user)?{visited_in_cycle:runtime.visited_in_cycle}:{})}:null,permissions:{configure:admin(user)&&!edge}};}
 else if(method==='POST'&&route==='device-alert-policy')result=await savePolicy(db,branch,await readBody(req),user);
 else if(method==='POST'&&route==='diagnostic-refresh'){result=await refresh(db,store,branch,await readBody(req),user);status=202;}
 else fail('Unsupported device diagnostics operation',405);
 json(res,status,result);return true;
}

module.exports={initialize,handle,read,refresh,policy,savePolicy,normalizePolicy,collectorHealthy,sampleState,collectAlerts,matchingLease,leaseSnapshot,fiberFinding,DEFAULT};
