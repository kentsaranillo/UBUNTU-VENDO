'use strict';
// Quotes and settlement receipts share the pulse/payment transaction. They are
// evidence for recovery, never a second balance or an invitation to replay sales.
function createReceipts(db,{now=()=>new Date().toISOString()}={}){
 const reviews=require('./credit-reviews').createCreditReviews(db,{now});
 const recoveries=require('./credit-recoveries').createCreditRecoveries(db,{now});
 async function initialize(){await db.query(`CREATE TABLE IF NOT EXISTS coin_credit_receipts(
 session_id BIGINT PRIMARY KEY REFERENCES coin_sessions(id) ON DELETE CASCADE,
 amount_centavos BIGINT NOT NULL CHECK(amount_centavos>0),seconds BIGINT NOT NULL CHECK(seconds>=0),
 rate_limit TEXT NOT NULL,points BIGINT NOT NULL DEFAULT 0,state TEXT NOT NULL CHECK(state IN ('pending','applied')),
 quoted_at TEXT NOT NULL,applied_at TEXT)`);await reviews.initialize();await recoveries.initialize();}
 async function save(session,quote){await db.query(`INSERT INTO coin_credit_receipts(session_id,amount_centavos,seconds,rate_limit,points,state,quoted_at)
 VALUES($1,$2,$3,$4,$5,'pending',$6) ON CONFLICT(session_id) DO UPDATE SET amount_centavos=excluded.amount_centavos,
 seconds=excluded.seconds,rate_limit=excluded.rate_limit,points=excluded.points,quoted_at=excluded.quoted_at WHERE coin_credit_receipts.state='pending'`,
 [session.id,session.amount_centavos,quote.seconds,quote.rate_limit,quote.points||0,now()]);}
 async function validate(session,{requireQuote=false}={}){
  if(Number(session.amount_centavos)<=0)return null;
  const sum=await db.get('SELECT COALESCE(sum(value_centavos),0) total FROM coin_pulses WHERE session_id=$1',[session.id]);
  if(Number(sum.total)!==Number(session.amount_centavos))throw Object.assign(Error('Pulse total differs from recorded payment. Review Coin Trace.'),{status:409});
  const receipt=await db.get('SELECT * FROM coin_credit_receipts WHERE session_id=$1',[session.id]);
  if(requireQuote&&!receipt)throw Object.assign(Error('No stored rate quote. Administrator review required.'),{status:409});
  if(receipt&&(Number(receipt.amount_centavos)!==Number(session.amount_centavos)||receipt.state!=='pending'))throw Object.assign(Error('Payment receipt requires review. Credit was not replayed.'),{status:409});
  return receipt;
 }
 async function forCompletion(session,fallback){const row=await validate(session);return row?{seconds:Number(row.seconds),rate_limit:row.rate_limit,points:Number(row.points)}:fallback();}
 async function applied(session,quote){await db.query("UPDATE coin_credit_receipts SET state='applied',applied_at=$2 WHERE session_id=$1 AND state='pending'",[session.id,now()]);}
 async function scan(extraSessionIds=[]){
  const rows=await db.all(`SELECT s.id,s.status,s.client_mac,s.machine_id,s.amount_centavos,s.credited_seconds,s.completed_at,s.lease_expires_at,s.recovery_pending,
  r.state receipt_state,r.seconds quoted_seconds,r.amount_centavos quoted_amount,
  (SELECT COALESCE(sum(p.value_centavos),0) FROM coin_pulses p WHERE p.session_id=s.id) pulse_total,
  (SELECT count(*) FROM sales x WHERE x.session_id=s.id AND x.method='coin') sale_count,
  (SELECT COALESCE(sum(x.credited_seconds),0) FROM sales x WHERE x.session_id=s.id AND x.method='coin') sale_seconds
  FROM coin_sessions s LEFT JOIN coin_credit_receipts r ON r.session_id=s.id
  WHERE s.amount_centavos>0 AND (s.status IN ('open','expired','cancelled') OR s.completed_at>$1 OR s.id=ANY($2::bigint[])) ORDER BY CASE WHEN s.id=ANY($2::bigint[]) THEN 0 WHEN s.status IN ('open','expired','cancelled') THEN 1 ELSE 2 END,s.id DESC LIMIT 500`,[new Date(Date.parse(now())-86400000).toISOString(),extraSessionIds.filter(n=>Number.isSafeInteger(n)&&n>0).slice(0,100)]);
  const issues=[];
  for(const r of rows){let cause='',action='Review Coin Trace; do not manually replay the payment.';
   if(Number(r.pulse_total)!==Number(r.amount_centavos))cause='Pulse/payment mismatch';
   else if(r.status==='completed'&&(Number(r.sale_count)!==1||Number(r.sale_seconds)!==Number(r.credited_seconds)))cause='Settlement ledger mismatch';
   else if(r.receipt_state&&(Number(r.quoted_amount)!==Number(r.amount_centavos)||r.status==='completed'&&(r.receipt_state!=='applied'||Number(r.quoted_seconds)!==Number(r.credited_seconds))))cause='Receipt mismatch';
   else if((r.status==='cancelled'||r.status==='expired'||r.status==='open'&&Date.parse(r.lease_expires_at)<Date.parse(now())-60000)){cause='Confirmed payment awaiting settlement';action=r.receipt_state==='pending'?'Automatic recovery retries the stored quote. Check blocked devices and Coin Trace if it persists.':'Legacy payment retained; review historical pricing and prior compensation before any correction.';}
   if(cause)issues.push({session_id:Number(r.id),machine_id:Number(r.machine_id),client_mac:r.client_mac,cause,action});
  }
  const reviewed=await reviews.matching(issues.filter(r=>r.cause==='Confirmed payment awaiting settlement').map(r=>r.session_id));
  const recovered=await recoveries.matching(issues.filter(r=>r.cause==='Confirmed payment awaiting settlement').map(r=>r.session_id));
  return {sampled_at:now(),scope:'Up to 500 paid sessions: unresolved incidents first, pending/cancelled payments, then settlements in 24 hours. Reviewed diagnostics and recovery claims require unchanged evidence; settled credit is never replayed.',checked:rows.length,checked_ids:rows.map(r=>Number(r.id)),issues:issues.filter(r=>!reviewed.has(r.session_id)&&!recovered.has(r.session_id)),reviewed:[...reviewed.values()],recoveries:[...recovered.values()]};
 }
 return {initialize,save,validate,forCompletion,applied,scan,recoveries};
}
module.exports={createReceipts};
