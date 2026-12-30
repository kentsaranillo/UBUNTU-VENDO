'use strict';
const crypto=require('node:crypto');
const {fingerprint,canonical,approvedCaseMatches}=require('./credit-reviews');
const fail=(message,status=409)=>{throw Object.assign(Error(message),{status});};
const validDate=text=>typeof text==='string'&&Number.isFinite(Date.parse(text));
const positive=n=>Number.isSafeInteger(n)&&n>0;
const reservedCode=code=>/^RC-\d+-[A-F0-9]{24}$/.test(code);

// Not ordinary vouchers: old software cannot redeem these without checking
// recipient/evidence, even after a downgrade. No cascading deletion; backed up.
function createCreditRecoveries(db,{now=()=>new Date().toISOString()}={}){
 async function initialize(){await db.query("CREATE TABLE IF NOT EXISTS coin_credit_recoveries(session_id BIGINT PRIMARY KEY CHECK(session_id>0),code_hash TEXT NOT NULL UNIQUE,code_plain TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('issued','redeemed')),amount_centavos BIGINT NOT NULL CHECK(amount_centavos>0),seconds BIGINT NOT NULL CHECK(seconds>0),rate_limit TEXT NOT NULL,recipient_mac TEXT NOT NULL,zone_id BIGINT NOT NULL,source_machine_id BIGINT NOT NULL,evidence_sha256 TEXT NOT NULL,authorization_sha256 TEXT NOT NULL,evidence_json JSONB NOT NULL,issued_by TEXT NOT NULL,issued_at TEXT NOT NULL,redeemed_at TEXT,CHECK((state='issued' AND redeemed_at IS NULL) OR (state='redeemed' AND redeemed_at IS NOT NULL)))");}
 async function evidence(sessionId){
  if(!positive(sessionId))fail('Choose a valid session.',400);
  const facts=await db.get("SELECT to_jsonb(s) AS session,COALESCE((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM coin_pulses p WHERE p.session_id=s.id),'[]'::jsonb) AS pulses,COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM sales x WHERE x.session_id=s.id OR x.reference='COIN-'||s.id::text),'[]'::jsonb) AS sales,(SELECT to_jsonb(r) FROM coin_credit_receipts r WHERE r.session_id=s.id) AS receipt FROM coin_sessions s WHERE s.id=$1",[sessionId]);
  if(!facts)fail('Session not found.',404);return facts;
 }
 function eligible(facts){
  const s=facts.session;
  return s.status==='cancelled'&&Number(s.credited_seconds)===0&&!s.completed_at&&Number(s.recovery_pending||0)===0&&
   !facts.receipt&&!facts.sales.length&&/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(s.client_mac)&&
   Array.isArray(facts.pulses)&&facts.pulses.length>0&&facts.pulses.every(p=>Number(p.machine_id)===Number(s.machine_id)&&Number(p.session_id)===Number(s.id)&&positive(Number(p.value_centavos)))&&
   facts.pulses.reduce((sum,p)=>sum+Number(p.value_centavos),0)===Number(s.amount_centavos);
 }
 async function inspect(sessionId){const facts=await evidence(sessionId);return {session_id:sessionId,evidence_sha256:fingerprint(facts),eligible:eligible(facts)};}
 function validateAuthorization({actor,approvedCase,quote,references,attestation},facts,at){
  if(typeof actor!=='string'||!actor.trim()||actor.length>80||/[\r\n\0]/.test(actor))fail('Supply the reviewer.',400);
  if(attestation!=='not_refunded_or_credited')fail('Confirm the payment was not refunded or credited.',400);
  if(!eligible(facts)||!approvedCaseMatches(facts,approvedCase,at))fail('Session does not match the approved unpaid legacy case.');
  const created=facts.session.created_at.replace(' ','T'),createdMs=Date.parse(created+(/Z$|[+-]\d\d:\d\d$/.test(created)?'':'Z'));
  if(!quote||Object.keys(quote).sort().join(',')!=='amount_centavos,effective_at,points,rate_limit,seconds'||!positive(quote.seconds)||quote.seconds>31536000||
    quote.amount_centavos!==Number(facts.session.amount_centavos)||quote.points!==0||typeof quote.rate_limit!=='string'||quote.rate_limit.length>40||!(/^\d+(?:\.\d+)?[KMG]?\/\d+(?:\.\d+)?[KMG]?$/).test(quote.rate_limit)||quote.rate_limit.split('/').some(s=>{const n=Number(s.replace(/[KMG]$/,''));return !Number.isFinite(n)||n<=0||n>1000000;})||
    !validDate(quote.effective_at)||Date.parse(quote.effective_at)>createdMs)fail('Supply the verified historical rate, not current pricing.',400);
  if(!references||typeof references.finding!=='string'||!references.finding.trim()||references.finding.length>2000||
    !Array.isArray(references.sources)||!references.sources.length||references.sources.length>20||
    references.sources.some(s=>!s||typeof s.name!=='string'||!s.name.trim()||s.name.length>500||/[\r\n\0]/.test(s.name)||!(/^[a-f0-9]{64}$/).test(s.sha256||'')))fail('Supply hashed historical evidence.',400);
 }
 async function lockSource(sessionId){
  const s=await db.get('SELECT machine_id FROM coin_sessions WHERE id=$1',[sessionId]);if(!s)fail('Session not found.',404);
  if(!await db.get('SELECT id FROM machines WHERE id=$1 FOR UPDATE',[s.machine_id]))fail('Station not found.',404);
  const locked=await db.get('SELECT machine_id FROM coin_sessions WHERE id=$1 FOR UPDATE',[sessionId]);
  if(!locked||String(locked.machine_id)!==String(s.machine_id))fail('Session association changed.');
 }
 const reference=id=>'RECOVERY-COIN-'+id;
 function authorization(row){return {session_id:Number(row.session_id),code_hash:row.code_hash,evidence_sha256:row.evidence_sha256,state:row.state,redeemed_at:row.redeemed_at,
  amount_centavos:Number(row.amount_centavos),seconds:Number(row.seconds),rate_limit:row.rate_limit,recipient_mac:row.recipient_mac,
  zone_id:Number(row.zone_id),source_machine_id:Number(row.source_machine_id),evidence_json:row.evidence_json,issued_by:row.issued_by,issued_at:row.issued_at};}
 async function validateRow(row){
  const facts=await evidence(Number(row.session_id)),proof=row.evidence_json;
  if(!proof||fingerprint(facts)!==row.evidence_sha256||fingerprint(authorization(row))!==row.authorization_sha256||
    crypto.createHash('sha256').update(row.code_plain).digest('hex')!==row.code_hash||!(/^RC-\d+-[A-F0-9]{24}$/).test(row.code_plain))fail('Recovery evidence changed. Administrator review required.');
  validateAuthorization({actor:row.issued_by,...proof},facts,row.issued_at);
  if(Number(row.seconds)!==proof.quote.seconds||row.rate_limit!==proof.quote.rate_limit||Number(row.amount_centavos)!==proof.quote.amount_centavos||
    row.recipient_mac!==facts.session.client_mac||Number(row.zone_id)!==Number(facts.session.zone_id)||Number(row.source_machine_id)!==Number(facts.session.machine_id))fail('Recovery terms changed.');
  const sales=await db.all('SELECT * FROM sales WHERE reference=$1',[reference(row.session_id)]);
  // A later sales reset can remove this zero-cash row. Never replay it: the
  // registry's redeemed receipt and grant were committed in one transaction.
  if(sales.length>1||sales.some(s=>s.method!=='manual'||Number(s.amount_centavos)!==0||Number(s.credited_seconds)!==Number(row.seconds)||
    Number(s.zone_id)!==Number(row.zone_id)||s.client_mac!==row.recipient_mac||s.session_id!=null||Number(s.machine_id)!==Number(row.source_machine_id))||
    row.state==='issued'&&sales.length||!['issued','redeemed'].includes(row.state)||row.state==='issued'&&row.redeemed_at!=null||row.state==='redeemed'&&!validDate(row.redeemed_at))fail('Recovery settlement requires review.');
  return facts;
 }
 // Root maintenance only; no public issuance endpoint. Identical retries
 // return the SAME code, including after redemption.
 async function issue({sessionId,expectedFingerprint,actor,approvedCase,quote,references,attestation}){
  if(typeof process.getuid!=='function'||process.getuid()!==0)fail('Recovery issuance requires privileged maintenance.',403);
  if(!positive(sessionId)||!(/^[a-f0-9]{64}$/).test(expectedFingerprint||''))fail('Supply the inspected fingerprint.',400);
  return db.transaction(async()=>{
   await lockSource(sessionId);
   const facts=await evidence(sessionId),digest=fingerprint(facts),at=now(),proof={approvedCase,quote,references,attestation};
   if(digest!==expectedFingerprint)fail('Session evidence changed. Inspect it again.');
   validateAuthorization({actor,...proof},facts,at);
   const prior=await db.get('SELECT * FROM coin_credit_recoveries WHERE session_id=$1 FOR UPDATE',[sessionId]);
   if(prior){await validateRow(prior);if(canonical(prior.evidence_json)!==canonical(proof)||prior.issued_by!==actor)fail('A different recovery already exists.');return {session_id:sessionId,code:prior.code_plain,state:prior.state,seconds:Number(prior.seconds),duplicate:true};}
   if(await db.get('SELECT 1 FROM sales WHERE reference=$1 LIMIT 1',[reference(sessionId)]))fail('A previous correction exists.');
   const code='RC-'+sessionId+'-'+crypto.randomBytes(12).toString('hex').toUpperCase();
   const row={session_id:sessionId,code_hash:crypto.createHash('sha256').update(code).digest('hex'),code_plain:code,state:'issued',redeemed_at:null,
    evidence_sha256:digest,amount_centavos:Number(facts.session.amount_centavos),seconds:quote.seconds,rate_limit:quote.rate_limit,
    recipient_mac:facts.session.client_mac,zone_id:Number(facts.session.zone_id),source_machine_id:Number(facts.session.machine_id),
    evidence_json:proof,issued_by:actor,issued_at:at};
   row.authorization_sha256=fingerprint(authorization(row));
   await db.query("INSERT INTO coin_credit_recoveries(session_id,code_hash,code_plain,state,amount_centavos,seconds,rate_limit,recipient_mac,zone_id,source_machine_id,evidence_sha256,authorization_sha256,evidence_json,issued_by,issued_at) VALUES($1,$2,$3,'issued',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
    [sessionId,row.code_hash,code,row.amount_centavos,row.seconds,row.rate_limit,row.recipient_mac,row.zone_id,row.source_machine_id,digest,row.authorization_sha256,JSON.stringify(proof),actor,at]);
   await db.query("INSERT INTO events(level,type,message,details_json) VALUES('info','coin.recovery_issued',$1,$2)",
    ['Recovery code prepared for coin session '+sessionId+'; no time added',JSON.stringify({session_id:sessionId,seconds:quote.seconds,issued_by:actor,evidence_sha256:digest})]);
   return {session_id:sessionId,code,state:'issued',seconds:quote.seconds,duplicate:false};
  });
 }
 // Called INSIDE the finance transaction, using its private additive grant.
 async function redeem({hash,zoneId,mac,ip},grant){
  const lookup=await db.get('SELECT session_id FROM coin_credit_recoveries WHERE code_hash=$1',[hash]);if(!lookup)fail('Recovery code is invalid or already used.',400);
  await lockSource(Number(lookup.session_id));
  const row=await db.get('SELECT * FROM coin_credit_recoveries WHERE session_id=$1 FOR UPDATE',[lookup.session_id]);
  if(!row||row.code_hash!==hash||row.state!=='issued')fail('Recovery code is invalid or already used.',400);
  if(Number(row.zone_id)!==zoneId||row.recipient_mac!==mac)fail('Use this recovery code on the original device and Wi-Fi network.',403);
  await validateRow(row);
  const access=await grant(zoneId,mac,Number(row.seconds),row.rate_limit,ip,Number(row.source_machine_id));
  const redeemed={...row,state:'redeemed',redeemed_at:now()};
  await db.query("UPDATE coin_credit_recoveries SET state='redeemed',redeemed_at=$2,authorization_sha256=$3 WHERE session_id=$1",[row.session_id,redeemed.redeemed_at,fingerprint(authorization(redeemed))]);
  await db.query("INSERT INTO sales(machine_id,zone_id,client_mac,method,amount_centavos,credited_seconds,reference) VALUES($1,$2,$3,'manual',0,$4,$5)",[row.source_machine_id,zoneId,mac,row.seconds,reference(row.session_id)]);
  await db.query("INSERT INTO events(level,type,message,details_json) VALUES('info','coin.recovery_redeemed',$1,$2)",
   ['Recovery for coin session '+row.session_id+' redeemed once',JSON.stringify({session_id:Number(row.session_id),seconds:Number(row.seconds),cash_centavos:0})]);
  return {ok:true,access};
 }
 async function matching(ids){
  const result=new Map(),values=[...new Set(ids.filter(positive))].slice(0,500);if(!values.length)return result;
  for(const row of await db.all('SELECT * FROM coin_credit_recoveries WHERE session_id=ANY($1::bigint[])',[values])){
   try{await validateRow(row);result.set(Number(row.session_id),{session_id:Number(row.session_id),state:row.state,seconds:Number(row.seconds)});}
   catch(e){if(![400,404,409].includes(e.status))throw e;}
  }return result;
 }
 return {initialize,inspect,issue,redeem,matching};
}
module.exports={createCreditRecoveries,reservedCode};
