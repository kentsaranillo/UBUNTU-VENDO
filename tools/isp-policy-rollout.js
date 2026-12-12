'use strict';
const {randomUUID}=require('node:crypto'),terms=require('./isp-billing-terms');
const DAY=86400000,stamp=day=>new Date(day+'T00:00:00+08:00').getTime();
async function initialize(db){await db.query([
 'ALTER TABLE isp_billing_periods ADD COLUMN IF NOT EXISTS terms jsonb;',
 'ALTER TABLE isp_service_policies ADD COLUMN IF NOT EXISTS access_expires_at timestamptz;',
 'ALTER TABLE isp_service_policies ADD COLUMN IF NOT EXISTS access_base_until timestamptz;',
 "CREATE TABLE IF NOT EXISTS isp_plan_policy_changes(id uuid PRIMARY KEY,service_id uuid NOT NULL REFERENCES isp_services(id),branch_id uuid NOT NULL REFERENCES isp_branches(id),plan_id uuid NOT NULL,plan_revision bigint NOT NULL,terms jsonb NOT NULL CHECK(jsonb_typeof(terms)='object'),effective_start date NOT NULL,state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','applied','superseded')),created_by text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),applied_at timestamptz);",
 "CREATE UNIQUE INDEX IF NOT EXISTS isp_plan_policy_pending ON isp_plan_policy_changes(service_id) WHERE state='pending';",
 'CREATE INDEX IF NOT EXISTS isp_plan_policy_branch ON isp_plan_policy_changes(branch_id,plan_id,state);'
 ].join('\n'));}
function nextStart(policy,today,latestEnd){
 const bill=require('./isp-billing'),anchor=policy.billing_day,y=Number(today.slice(0,4)),m=Number(today.slice(5,7)),last=new Date(Date.UTC(y,m,0)).getUTCDate();
 let candidate=today.slice(0,8)+String(Math.min(anchor,last)).padStart(2,'0');if(candidate<=today)candidate=bill.nextMonth(candidate,anchor);
 return [candidate,policy.next_bill_date,latestEnd||candidate].sort().at(-1);
}
async function queue(db,branch,plan,actor){
 const rows=await db.all("SELECT p.service_id,p.billing_day,p.next_bill_date::text,(SELECT max(b.period_end)::text FROM isp_billing_periods b WHERE b.service_id=s.id) AS last_end FROM isp_service_plan_snapshots x JOIN isp_services s ON s.id=x.service_id AND s.branch_id=x.branch_id JOIN isp_customers c ON c.id=s.customer_id AND c.branch_id=s.branch_id JOIN isp_service_policies p ON p.service_id=s.id WHERE x.branch_id=$1 AND x.plan_id=$2 AND p.enabled AND s.state<>'closed' AND c.archived_at IS NULL ORDER BY s.id FOR UPDATE OF s,p",[branch,plan.id]);
 const today=require('./isp-billing').localDate((await db.get('SELECT clock_timestamp() AS now')).now),value=terms.normalize(plan);
 if(rows.length){
 const ids=rows.map(r=>r.service_id);
 // Preserve historical invoice terms before any future activation.
 await db.query("UPDATE isp_billing_periods b SET terms=jsonb_build_object('billing_mode',p.billing_mode,'payment_terms_days',p.payment_terms_days,'grace_days',p.grace_days) FROM isp_service_policies p WHERE p.service_id=b.service_id AND b.terms IS NULL AND b.service_id=ANY($1::uuid[])",[ids]);
 await db.query("UPDATE isp_plan_policy_changes SET state='superseded' WHERE state='pending' AND service_id=ANY($1::uuid[])",[ids]);
 const batch=rows.map(r=>({id:randomUUID(),service_id:r.service_id,effective_start:nextStart(r,today,r.last_end)}));
 await db.query('INSERT INTO isp_plan_policy_changes(id,service_id,branch_id,plan_id,plan_revision,terms,effective_start,created_by) SELECT id,service_id,$2,$3,$4,$5::jsonb,effective_start,$6 FROM jsonb_to_recordset($1::jsonb) AS x(id uuid,service_id uuid,effective_start date)',[JSON.stringify(batch),branch,plan.id,plan.revision,JSON.stringify(value),actor]);
 }
 await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[branch,actor,'billing.plan_policy_scheduled',plan.id]);return {scheduled_services:rows.length,effective:'next_cycle'};
}
async function pending(db,service){return db.get("SELECT *,effective_start::text FROM isp_plan_policy_changes WHERE service_id=$1 AND state='pending' FOR UPDATE",[service]);}
async function activate(db,p,change){
 const t=terms.normalize(change.terms);await db.query('UPDATE isp_service_policies SET billing_mode=$1,payment_terms_days=$2,grace_days=$3,config_revision=config_revision+1,updated_at=now() WHERE service_id=$4',[t.billing_mode,t.payment_terms_days,t.grace_days,p.service_id]);
 await db.query("UPDATE isp_plan_policy_changes SET state='applied',applied_at=now() WHERE id=$1 AND state='pending'",[change.id]);
 await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[p.branch_id,change.created_by,'billing.plan_policy_applied',p.service_id]);Object.assign(p,t);
}
// Historic invoices retain their own deadline and grace after mode changes.
function accessWindow(p,next,periods,current){
 const bill=require('./isp-billing');let expected=p.billing_start,coverage=null,coveredTerms=null,paidExpected=p.billing_start,settled=null;
 for(const b of periods){const t=terms.normalize(b.terms||current);
  if(b.period_start===paidExpected&&b.paid_centavos===b.amount_centavos){settled=b.period_end;paidExpected=b.period_end;}
  if(b.period_start!==expected)break;
  if(t.billing_mode==='prepaid'&&b.paid_centavos!==b.amount_centavos)break;
  coverage=b.period_end;coveredTerms=t;expected=b.period_end;
 }
 const windows=[];
 if(current.billing_mode==='postpaid'){const end=bill.nextMonth(next,p.billing_day),base=stamp(terms.addDays(terms.dueDate(next,end,current),1));windows.push({base,cutoff:base+current.grace_days*DAY});}
 else if(coverage){const base=stamp(coverage);windows.push({base,cutoff:base+(coveredTerms.billing_mode==='prepaid'?coveredTerms.grace_days:0)*DAY});}
 if(windows.length){let priorCovered=false;for(const b of periods){const t=terms.normalize(b.terms||current);
  if(b.paid_centavos<b.amount_centavos){const base=t.billing_mode==='postpaid'?stamp(terms.addDays(b.due_date,1)):stamp(b.period_start),grace=t.billing_mode==='postpaid'||priorCovered?t.grace_days:0;windows.push({base,cutoff:base+grace*DAY});}
  if(t.billing_mode==='postpaid'||b.paid_centavos===b.amount_centavos)priorCovered=true;
 }}
 const w=windows.sort((a,b)=>a.cutoff-b.cutoff)[0];return {paidUntil:settled?bill.boundary(settled):null,base:w?new Date(w.base).toISOString():null,cutoff:w?new Date(w.cutoff).toISOString():null};
}
async function summary(db,branch){return db.all("SELECT plan_id,count(*) AS pending_services,min(effective_start)::text AS first_cycle FROM isp_plan_policy_changes WHERE branch_id=$1 AND state='pending' GROUP BY plan_id",[branch]);}
module.exports={initialize,nextStart,queue,pending,activate,accessWindow,summary};
