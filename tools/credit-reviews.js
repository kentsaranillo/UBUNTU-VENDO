'use strict';
const crypto=require('node:crypto');
const DIAGNOSTIC_LABELS=new Set(['diagnostic','relay-diagnostic','relay-fixed-test','coin-pin-test']);
const fail=(message,status=409)=>{throw Object.assign(Error(message),{status});};
function canonical(value){
 if(value===null||typeof value==='string'||typeof value==='boolean')return JSON.stringify(value);
 if(typeof value==='number'&&Number.isFinite(value)&&Math.abs(value)<=Number.MAX_SAFE_INTEGER)return JSON.stringify(value);
 if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
 if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
 fail('Review evidence cannot be represented safely.');
}
const fingerprint=facts=>crypto.createHash('sha256').update(canonical(facts)).digest('hex');
function approvedCaseMatches(facts,policy,reviewedAt){
 const keys=['session_id','machine_id','zone_id','client_mac','client_ip','created_at','legacy_before','amount_centavos','pulse_count','pulse_value_centavos'];
 if(!policy||typeof policy!=='object'||Array.isArray(policy)||Object.keys(policy).length!==keys.length||keys.some(k=>!Object.hasOwn(policy,k)))return false;
 const s=facts.session;for(const key of ['session_id','machine_id','zone_id','amount_centavos','pulse_count','pulse_value_centavos'])if(!Number.isSafeInteger(policy[key])||policy[key]<=0)return false;
 if(Number(s.id)!==policy.session_id||Number(s.machine_id)!==policy.machine_id||Number(s.zone_id)!==policy.zone_id||Number(s.amount_centavos)!==policy.amount_centavos)return false;
 if(policy.client_mac!==s.client_mac||policy.client_ip!==s.client_ip||policy.created_at!==s.created_at)return false;
 const utc=text=>typeof text==='string'?Date.parse(text.replace(' ','T')+(/(?:Z|[+-]\d\d:\d\d)$/.test(text)?'':'Z')):NaN;
 const created=utc(s.created_at),cutoff=utc(policy.legacy_before),reviewed=utc(reviewedAt);
 if(![created,cutoff,reviewed].every(Number.isFinite)||created>=cutoff||cutoff>reviewed)return false;
 return facts.pulses.length===policy.pulse_count&&facts.pulses.every(p=>Number(p.value_centavos)===policy.pulse_value_centavos)&&policy.pulse_count*policy.pulse_value_centavos===policy.amount_centavos;
}
function diagnosticEligibility(facts){
 const s=facts.session,amount=Number(s.amount_centavos),pulses=facts.pulses||[];
 if(s.status!=='expired'||Number(s.recovery_pending||0)!==0||Number(s.credited_seconds)!==0||s.completed_at)return false;
 if(!DIAGNOSTIC_LABELS.has(s.client_ip)||facts.receipt||facts.sales.length)return false;
 if(Object.values(facts.customers).some(n=>Number(n)!==0))return false;
 if(!Number.isSafeInteger(amount)||amount<=0||!pulses.length)return false;
 let total=0;for(const p of pulses){const n=Number(p.value_centavos);if(!Number.isSafeInteger(n)||n<=0||String(p.machine_id)!==String(s.machine_id)||String(p.session_id)!==String(s.id))return false;total+=n;if(!Number.isSafeInteger(total))return false;}
 return total===amount;
}
function createCreditReviews(db,{now=()=>new Date().toISOString()}={}){
 async function initialize(){
  // Keep an independent audit record if an operator later removes the original
  // customer/session. Never cascade this decision into the financial ledger.
  await db.query(`CREATE TABLE IF NOT EXISTS coin_credit_reviews(
   session_id BIGINT PRIMARY KEY CHECK(session_id>0),
   evidence_sha256 TEXT NOT NULL CHECK(evidence_sha256 ~ '^[a-f0-9]{64}$'),
   decision TEXT NOT NULL CHECK(decision='diagnostic_test'),
   reviewed_by TEXT NOT NULL,reviewed_at TEXT NOT NULL,evidence_json JSONB NOT NULL)`);
 }
 async function evidence(sessionId){
  if(!Number.isSafeInteger(sessionId)||sessionId<=0)fail('Choose a valid session.',400);
  const row=await db.get(`SELECT to_jsonb(s) AS session,
   COALESCE((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM coin_pulses p WHERE p.session_id=s.id),'[]'::jsonb) AS pulses,
   COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM sales x WHERE x.session_id=s.id OR lower(x.client_mac)=lower(s.client_mac) OR x.reference='COIN-'||s.id::text),'[]'::jsonb) AS sales,
   (SELECT to_jsonb(r) FROM coin_credit_receipts r WHERE r.session_id=s.id) AS receipt,
   jsonb_build_object('access',(SELECT count(*) FROM access_entitlements a WHERE lower(a.client_mac)=lower(s.client_mac)),
    'identities',(SELECT count(*) FROM device_identities d WHERE lower(d.last_mac)=lower(s.client_mac)),
    'history',(SELECT count(*) FROM device_mac_history h WHERE lower(h.mac)=lower(s.client_mac))) AS customers
   FROM coin_sessions s WHERE s.id=$1`,[sessionId]);
  if(!row)fail('Session not found.',404);return row;
 }
 async function inspect(sessionId){const facts=await evidence(sessionId);return {session_id:sessionId,evidence_sha256:fingerprint(facts),diagnostic_eligible:diagnosticEligibility(facts),summary:{client_ip:facts.session.client_ip,status:facts.session.status,amount_centavos:Number(facts.session.amount_centavos),credited_seconds:Number(facts.session.credited_seconds),pulse_count:facts.pulses.length,related_sales:facts.sales.length,customers:facts.customers}};}
 function validateReferences(evidence){
  if(!evidence||typeof evidence!=='object'||Array.isArray(evidence)||Object.keys(evidence).some(k=>!['finding','sources'].includes(k)))fail('Supply a documented review.',400);
  if(typeof evidence.finding!=='string'||!evidence.finding.trim()||evidence.finding.length>2000||!Array.isArray(evidence.sources)||evidence.sources.length<1||evidence.sources.length>20)fail('Supply the historical evidence and its hashes.',400);
  for(const source of evidence.sources)if(!source||typeof source.name!=='string'||!source.name.trim()||source.name.length>500||/[\r\n\0]/.test(source.name)||!(/^[a-f0-9]{64}$/).test(source.sha256||''))fail('Invalid historical evidence reference.',400);
 }
 // Trusted maintenance interface only. No HTTP route exposes this operation.
 // It adds audit metadata; it never grants access or changes money/time rows.
 async function reviewDiagnostic({sessionId,expectedFingerprint,actor,evidence:references,approvedCase}){
  if(typeof process.getuid!=='function'||process.getuid()!==0)fail('Diagnostic reviews require privileged maintenance.',403);
  if(!Number.isSafeInteger(sessionId)||sessionId<=0||!(/^[a-f0-9]{64}$/).test(expectedFingerprint||''))fail('Supply the inspected session fingerprint.',400);
  if(typeof actor!=='string'||!actor.trim()||actor.length>80||/[\r\n\0]/.test(actor))fail('Supply the reviewer.',400);validateReferences(references);
  return db.transaction(async()=>{
   const lookup=await db.get('SELECT machine_id FROM coin_sessions WHERE id=$1',[sessionId]);if(!lookup)fail('Session not found.',404);
   // Match the finance machine→session lock order, with no network calls while held.
   if(!await db.get('SELECT id FROM machines WHERE id=$1 FOR UPDATE',[lookup.machine_id]))fail('Station not found.',404);
   if(!await db.get('SELECT id FROM coin_sessions WHERE id=$1 FOR UPDATE',[sessionId]))fail('Session not found.',404);
   const facts=await evidence(sessionId),digest=fingerprint(facts);
   if(String(facts.session.machine_id)!==String(lookup.machine_id))fail('Station association changed. Inspect it again.');
   if(digest!==expectedFingerprint)fail('Session evidence changed. Inspect it again before reviewing.');
   if(!diagnosticEligibility(facts)||!approvedCaseMatches(facts,approvedCase,now()))fail('This session does not match the approved legacy diagnostic case.');
   const prior=await db.get('SELECT * FROM coin_credit_reviews WHERE session_id=$1',[sessionId]);
   if(prior){if(prior.evidence_sha256!==digest||prior.decision!=='diagnostic_test'||!approvedCaseMatches(facts,prior.evidence_json?.approved_case,prior.reviewed_at)||canonical(prior.evidence_json.approved_case)!==canonical(approvedCase))fail('An existing review refers to different evidence.');return {session_id:sessionId,decision:prior.decision,duplicate:true,financial_records_changed:false};}
   await db.query("INSERT INTO coin_credit_reviews(session_id,evidence_sha256,decision,reviewed_by,reviewed_at,evidence_json) VALUES($1,$2,'diagnostic_test',$3,$4,$5)",[sessionId,digest,actor,now(),JSON.stringify({...references,approved_case:approvedCase})]);
   await db.query("INSERT INTO events(level,type,message,details_json) VALUES('info','coin.diagnostic_reviewed',$1,$2)",[`Coin session ${sessionId} reviewed as a diagnostic test; no time added`,JSON.stringify({session_id:sessionId,decision:'diagnostic_test',evidence_sha256:digest,reviewed_by:actor,source_count:references.sources.length,financial_records_changed:false})]);
   return {session_id:sessionId,decision:'diagnostic_test',duplicate:false,financial_records_changed:false};
  });
 }
 async function matching(sessionIds){
  const ids=[...new Set(sessionIds.filter(id=>Number.isSafeInteger(id)&&id>0))].slice(0,500),matches=new Map();if(!ids.length)return matches;
  for(const review of await db.all('SELECT session_id,evidence_sha256,decision,reviewed_by,reviewed_at,evidence_json FROM coin_credit_reviews WHERE session_id=ANY($1::bigint[])',[ids])){
   const id=Number(review.session_id);if(review.decision!=='diagnostic_test'||!Number.isSafeInteger(id))continue;
   try{const facts=await evidence(id);if(diagnosticEligibility(facts)&&approvedCaseMatches(facts,review.evidence_json?.approved_case,review.reviewed_at)&&fingerprint(facts)===review.evidence_sha256)matches.set(id,{session_id:id,decision:review.decision,reviewed_by:review.reviewed_by,reviewed_at:review.reviewed_at});}catch(error){if(![400,404,409].includes(error.status))throw error;}
  }
  return matches;
 }
 return {initialize,inspect,reviewDiagnostic,matching};
}
module.exports={createCreditReviews,canonical,fingerprint,diagnosticEligibility,approvedCaseMatches};
