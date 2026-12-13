'use strict';
// A read-only adapter over the SAME combined ledger used by isp-erp-finance.
// No second journal, posting path, close operation or elimination is introduced.
const c=require('./isp-erp-core');
const REPORTS=new Set(['trial_balance','profit_loss','balance_sheet','ledger']);
const MAX_BRANCHES=200;
function integer(value,min,max){if(!/^\d+$/.test(String(value)))c.fail('Choose a valid report page');const n=Number(value);if(!Number.isSafeInteger(n)||n<min||n>max)c.fail('Choose a valid report page');return n;}
function options(params=new URLSearchParams()){
 const to=c.date(params.get('to')||c.today()),from=c.date(params.get('from')||to.slice(0,7)+'-01'),report=params.get('report')||'trial_balance';
 if(from>to)c.fail('Start date must precede end date');if(!REPORTS.has(report))c.fail('Choose an accounting report');
 let branches=null;if(params.has('branches')){const raw=params.get('branches').split(',');if(!raw.length||raw.length>MAX_BRANCHES)c.fail('Choose 1–200 distinct branches');branches=raw.map(c.uuid);if(new Set(branches).size!==branches.length)c.fail('Choose distinct branches');}
 const account=c.text(params.get('account')||'',40);return {from,to,report,branches,account,offset:integer(params.get('offset')||0,0,1000000),limit:integer(params.get('limit')||50,1,100)};
}
function safe(n){if(!Number.isSafeInteger(n))c.fail('Report total exceeds the supported monetary range',409);return n;}
function add(a,b){return safe(a+Number(b));}
function format(grouped,report){
 const totals={debit_centavos:0,credit_centavos:0,net_income_centavos:0,assets_centavos:0,liabilities_centavos:0,equity_centavos:0,balanced:true};
 let earnings=0;
 for(const r of grouped){for(const k of ['period_debit','period_credit','closing'])r[k]=safe(Number(r[k]));const natural=['asset','expense'].includes(r.kind)?r.closing:-r.closing;
  if(r.kind==='asset')totals.assets_centavos=add(totals.assets_centavos,natural);if(r.kind==='liability')totals.liabilities_centavos=add(totals.liabilities_centavos,natural);if(r.kind==='equity')totals.equity_centavos=add(totals.equity_centavos,natural);
  if(r.kind==='revenue'){totals.net_income_centavos=add(totals.net_income_centavos,r.period_credit-r.period_debit);earnings=add(earnings,-r.closing);}if(r.kind==='expense'){totals.net_income_centavos=add(totals.net_income_centavos,r.period_credit-r.period_debit);earnings=add(earnings,-r.closing);}
 }
 let rows;
 if(report==='profit_loss')rows=grouped.filter(r=>['revenue','expense'].includes(r.kind)).map(r=>({account:r.account,name:r.name,kind:r.kind,debit_centavos:r.period_debit,credit_centavos:r.period_credit,balance_centavos:r.kind==='revenue'?r.period_credit-r.period_debit:r.period_debit-r.period_credit}));
 else{rows=grouped.filter(r=>report!=='balance_sheet'||['asset','liability','equity'].includes(r.kind)).map(r=>({account:r.account,name:r.name,kind:r.kind,debit_centavos:Math.max(0,r.closing),credit_centavos:Math.max(0,-r.closing),balance_centavos:report==='balance_sheet'&&!['asset','expense'].includes(r.kind)?-r.closing:r.closing,period_debit_centavos:r.period_debit,period_credit_centavos:r.period_credit}));
  if(report==='balance_sheet'){totals.equity_centavos=add(totals.equity_centavos,earnings);rows.push({account:'current_earnings',name:'Accumulated earnings',kind:'equity',debit_centavos:Math.max(0,-earnings),credit_centavos:Math.max(0,earnings),balance_centavos:earnings});}
 }
 for(const r of rows){totals.debit_centavos=add(totals.debit_centavos,r.debit_centavos);totals.credit_centavos=add(totals.credit_centavos,r.credit_centavos);for(const [k,v]of Object.entries(r))if(k.endsWith('_centavos'))safe(v);}
 if(report==='balance_sheet')totals.balanced=totals.assets_centavos===safe(totals.liabilities_centavos+totals.equity_centavos);else if(report==='trial_balance')totals.balanced=totals.debit_centavos===totals.credit_centavos;
 return {rows,totals};
}
async function report(db,branch,user,params=new URLSearchParams()){
 if(user?.role!=='owner')c.fail('Company financial reports are available to the owner only',403);
 const o=options(params);
 return db.transaction(async()=>{
  // This API is a top-level read. One snapshot covers branch totals and ledger page.
  await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await c.allowed(db,branch,user,['owner']);
  if(await require('./isp-connection').isEdge(db))c.fail('Company financial reports require the central company database',403);
  const available=await db.all('SELECT b.id,b.code,b.name,p.closed_through::text,coalesce(p.revision,0) AS period_revision FROM isp_branches b LEFT JOIN isp_erp_periods p ON p.branch_id=b.id ORDER BY b.code LIMIT 201');
  if(available.length>MAX_BRANCHES)c.fail('Company reporting supports at most 200 branches; narrow the company dataset before reporting',409);
  const ids=new Set(available.map(b=>b.id));if(o.branches?.some(id=>!ids.has(id)))c.fail('A requested branch is unavailable',403);
  const branches=o.branches?available.filter(b=>o.branches.includes(b.id)):available;
  const selected=branches.map(b=>b.id),accounts=await db.all('SELECT code,name,kind FROM isp_erp_accounts ORDER BY kind,code');
  if(o.account&&!accounts.some(a=>a.code===o.account))c.fail('Choose a chart account');
  if(await db.get('SELECT account FROM isp_erp_ledger WHERE branch_id=ANY($1::uuid[]) AND date<=$2 AND account NOT IN(SELECT code FROM isp_erp_accounts) LIMIT 1',[selected,o.to]))c.fail('An existing journal uses an unmapped account. Review its chart classification before reporting.',409);
  const groups=await db.all(`SELECT l.branch_id,a.code AS account,a.name,a.kind,coalesce(sum(l.debit_centavos) FILTER(WHERE l.date>=$3),0)::bigint AS period_debit,coalesce(sum(l.credit_centavos) FILTER(WHERE l.date>=$3),0)::bigint AS period_credit,coalesce(sum(l.debit_centavos-l.credit_centavos),0)::bigint AS closing FROM isp_erp_ledger l JOIN isp_erp_accounts a ON a.code=l.account WHERE l.branch_id=ANY($1::uuid[]) AND l.date<=$2 GROUP BY l.branch_id,a.code ORDER BY a.kind,a.code,l.branch_id`,[selected,o.to,o.from]);
  const merged=new Map(accounts.map(a=>[a.code,{account:a.code,name:a.name,kind:a.kind,period_debit:0,period_credit:0,closing:0}]));
  for(const r of groups){const m=merged.get(r.account);for(const k of ['period_debit','period_credit','closing'])m[k]=add(m[k],r[k]);}
  const statement=o.report==='ledger'?'trial_balance':o.report,result=format([...merged.values()],statement);
  const breakdown=branches.map(b=>({branch_id:b.id,branch_code:b.code,branch_name:b.name,...format(groups.filter(r=>r.branch_id===b.id),statement).totals}));
  let page={offset:0,limit:o.limit,has_next:false};
  if(o.report==='ledger'){
   const records=await db.all(`SELECT l.entry_key,l.id,l.branch_id,b.code AS branch_code,b.name AS branch_name,l.reference,l.date::text,l.description,l.source_type,l.actor,l.ordinal,l.account,l.debit_centavos,l.credit_centavos FROM isp_erp_ledger l JOIN isp_branches b ON b.id=l.branch_id WHERE l.branch_id=ANY($1::uuid[]) AND l.date BETWEEN $2 AND $3 AND ($4='' OR l.account=$4) ORDER BY l.date,l.created_at,l.entry_key,l.ordinal LIMIT $5 OFFSET $6`,[selected,o.from,o.to,o.account,o.limit+1,o.offset]);
   const sums=await db.get(`SELECT coalesce(sum(debit_centavos),0)::bigint AS debit_centavos,coalesce(sum(credit_centavos),0)::bigint AS credit_centavos FROM isp_erp_ledger WHERE branch_id=ANY($1::uuid[]) AND date BETWEEN $2 AND $3 AND ($4='' OR account=$4)`,[selected,o.from,o.to,o.account]);
   result.rows=records.slice(0,o.limit);for(const r of result.rows){safe(r.debit_centavos);safe(r.credit_centavos);}result.totals={...result.totals,debit_centavos:safe(sums.debit_centavos),credit_centavos:safe(sums.credit_centavos),balanced:sums.debit_centavos===sums.credit_centavos};page={offset:o.offset,limit:o.limit,has_next:records.length>o.limit};
  }
  return {company:'Kingslink',scope:o.branches?'selected_branches':'company',currency:'PHP',report:o.report,from:o.from,to:o.to,account:o.account,accounts,available_branches:available,branches,breakdown,...result,page,basis:['profit_loss','ledger'].includes(o.report)?'period':'as_of_end_date',source:'isp_erp_ledger',read_only:true,close_readiness:branches.map(b=>({branch_id:b.id,closed_through:b.closed_through,closed_through_report_end:Boolean(b.closed_through&&b.closed_through>=o.to)})),notes:['One company with branch dimensions; no inter-company eliminations or postings.','Period close status is informational; this report does not close periods.']};
 });
}
async function handle({db,json},req,res,method,route,branch,user){if(route!=='company-finance')return false;if(user?.role!=='owner')c.fail('Company financial reports are available to the owner only',403);if(method!=='GET')c.fail('Company financial reports are read-only',405);res.setHeader?.('Cache-Control','no-store');json(res,200,await report(db,branch,user,new URL(req.url,'http://localhost').searchParams));return true;}
module.exports={handle,report,options,format,MAX_BRANCHES};
