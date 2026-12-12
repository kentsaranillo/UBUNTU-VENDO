'use strict';
// Status filters run before LIMIT/OFFSET. Their CASE order mirrors the public
// directory classifier; native tests compare both paths, including stale evidence.
const SQL=String.raw`WITH candidates AS MATERIALIZED (
 SELECT id,branch_id,name,phone,address,reference,revision,created_at,archived_at
 FROM isp_customers
 WHERE branch_id=$1 AND (archived_at IS NOT NULL)=$2
 AND ($3::text IS NULL OR name ILIKE $3 ESCAPE '\' OR phone ILIKE $3 ESCAPE '\' OR reference ILIKE $3 ESCAPE '\')
), raw_services AS (
 SELECT s.customer_id,s.state AS service_state,p.service_id AS policy_id,p.enabled,p.suspended,
 coalesce(p.access_kind,s.kind) AS access_kind,p.billing_start,p.billing_mode='postpaid' AS postpaid,
 coalesce(p.access_base_until,CASE WHEN p.billing_mode='postpaid' THEN p.postpaid_until ELSE p.paid_until END) AS until_at,p.access_expires_at,
 coalesce(p.grace_days,0) AS grace_days,g.local_node,
 coalesce(g.local_node AND $6::boolean AND p.username=ANY($7::text[]),false) AS native_session,
 coalesce(p.roaming,false) AND EXISTS(
  SELECT 1 FROM isp_radius_sessions r
  JOIN isp_radius_leases l ON l.service_id=r.service_id AND l.id=r.lease_id AND l.gateway_id=r.gateway_id
  JOIN isp_gateways rg ON rg.id=r.gateway_id
  WHERE r.service_id=s.id AND r.stopped_at IS NULL
  AND r.last_seen_at>$4::timestamptz-interval '150 seconds' AND r.last_seen_at<$4::timestamptz+interval '5 seconds'
  AND l.expires_at>$4::timestamptz
  AND rg.last_seen_at>$4::timestamptz-interval '45 seconds' AND rg.last_seen_at<$4::timestamptz+interval '5 seconds'
 ) AS radius_online,
 (SELECT min(i.due_date) FROM isp_billing_periods b JOIN isp_invoices i ON i.id=b.invoice_id
  WHERE b.service_id=s.id AND i.paid_centavos<i.amount_centavos) AS recurring_due
 FROM candidates c JOIN isp_services s ON s.customer_id=c.id AND s.branch_id=c.branch_id
 LEFT JOIN isp_service_policies p ON p.service_id=s.id
 LEFT JOIN isp_gateways g ON g.id=s.gateway_id AND g.branch_id=s.branch_id
), access AS (
 SELECT *,
 coalesce(policy_id IS NOT NULL AND enabled AND NOT suspended AND service_state<>'closed'
  AND coalesce(access_expires_at,until_at+grace_days*interval '1 day')>$4::timestamptz
  AND (billing_start::timestamp AT TIME ZONE 'Asia/Manila')<=$4::timestamptz,false) AS eligible,
 CASE WHEN service_state='closed' THEN 'closed' WHEN NOT enabled THEN 'disabled'
  WHEN suspended THEN 'manual_hold'
  WHEN (billing_start::timestamp AT TIME ZONE 'Asia/Manila')>$4::timestamptz THEN 'scheduled'
  WHEN until_at IS NULL THEN CASE WHEN postpaid THEN 'updating' ELSE 'awaiting_payment' END
  WHEN until_at>$4::timestamptz THEN CASE WHEN postpaid THEN 'postpaid' ELSE 'paid' END
  WHEN coalesce(access_expires_at,until_at+grace_days*interval '1 day')>$4::timestamptz THEN 'grace' ELSE 'overdue' END AS access_state
 FROM raw_services
), service_states AS (
 SELECT *,
 CASE WHEN policy_id IS NULL AND service_state<>'closed' THEN 'offline'
  WHEN service_state='closed' OR access_state IN ('overdue','awaiting_payment','manual_hold','disabled','closed')
   THEN CASE WHEN native_session THEN 'suspending' ELSE 'suspended' END
  WHEN native_session OR radius_online THEN 'online'
  WHEN policy_id IS NULL THEN 'offline' WHEN service_state='suspended' THEN 'suspended'
  WHEN local_node AND $6::boolean AND access_kind='pppoe' THEN 'offline' ELSE 'unknown' END AS connection_status
 FROM access
), grouped AS (
 SELECT customer_id,
 CASE WHEN bool_or(connection_status='online') THEN 'online'
  WHEN bool_or(connection_status='suspending') THEN 'suspending'
  WHEN bool_or(connection_status='suspended') THEN 'suspended'
  WHEN bool_or(connection_status='unknown') THEN 'unknown' ELSE 'offline' END AS connection_status,
 bool_or(recurring_due<$5::date AND NOT eligible AND access_state IN ('overdue','awaiting_payment')) AS non_payment,
 bool_or(postpaid AND eligible) AS current_postpaid
 FROM service_states GROUP BY customer_id
), balances AS (
 SELECT i.customer_id,count(*) AS invoice_count,sum(i.amount_centavos-i.paid_centavos) AS balance,
 coalesce(sum(i.amount_centavos-i.paid_centavos) FILTER(WHERE i.due_date<$5::date),0) AS overdue
 FROM isp_invoices i JOIN candidates c ON c.id=i.customer_id AND c.branch_id=i.branch_id GROUP BY i.customer_id
), classified AS (
 SELECT c.*,CASE WHEN c.archived_at IS NOT NULL THEN 'archived' ELSE coalesce(g.connection_status,'offline') END AS connection_status,
 CASE WHEN g.non_payment THEN 'non_payment' WHEN b.overdue>0 THEN 'overdue' WHEN b.balance>0 THEN 'due'
  WHEN b.invoice_count>0 THEN 'paid' WHEN g.current_postpaid THEN 'current' ELSE 'not_started' END AS billing_status
 FROM candidates c LEFT JOIN grouped g ON g.customer_id=c.id LEFT JOIN balances b ON b.customer_id=c.id
), matched AS (
 SELECT * FROM classified WHERE ($8::text='' OR connection_status=$8) AND ($9::text='' OR billing_status=$9)
)
SELECT (SELECT count(*) FROM matched) AS total,
 coalesce((SELECT jsonb_agg(page) FROM (
  SELECT * FROM matched ORDER BY created_at DESC,id LIMIT $10 OFFSET $11
 ) page),'[]'::jsonb) AS clients`;
function options(params){
 const connection=params.get('connection')||'',billing=params.get('billing')||'';
 if(params.getAll('connection').length>1||!['','online','offline','suspended'].includes(connection))throw Object.assign(Error('Choose All, Online, Offline or Suspended for the connection filter'),{status:400});
 if(params.getAll('billing').length>1||!['','due','overdue','non_payment'].includes(billing))throw Object.assign(Error('Choose All, Due, Overdue or Non-payment for the billing filter'),{status:400});
 return {connection,billing};
}
async function select(db,branch,input,now,runtime,fresh){
 const pattern=input.q?'%'+input.q.replace(/[\\%_]/g,'\\$&')+'%':null;
 return db.get(SQL,[branch,input.archived,pattern,new Date(now).toISOString(),require('./isp-billing').localDate(new Date(now)),fresh,
 Array.isArray(runtime.sessions)?runtime.sessions.filter(s=>s&&s.state==='active'&&typeof s.username==='string').map(s=>s.username):[],
 input.connection||'',input.billing||'',input.size,input.page*input.size]);
}
module.exports={options,select};
