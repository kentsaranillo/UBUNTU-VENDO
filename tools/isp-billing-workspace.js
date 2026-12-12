'use strict';
const bill=require('./isp-billing'),documents=require('./isp-documents');
const SIZE=25,LIMIT=10000,TABS=['collect','invoices','payments'];
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
function queryOptions(params){
 for(const key of ['tab','page','q','status','period','document'])if(params.getAll(key).length>1)fail('Use one value for each billing filter');
 const tab=params.get('tab')||'collect',page=Number(params.get('page')||0),q=(params.get('q')||'').trim(),status=params.get('status')||'all',period=params.get('period')||'all',document=params.get('document')||'0';
 if(!TABS.includes(tab)||!Number.isSafeInteger(page)||page<0||page>1000000||q.length>120||!['all','month'].includes(period)||!['0','1'].includes(document))fail('Choose valid billing filters');
 if(!(tab==='invoices'?['all','unpaid','paid','overdue']:tab==='collect'?['all','overdue']:['all']).includes(status))fail('Choose a valid bill status');
 return {tab,page,q,status,period:tab==='collect'?'all':period,document:document==='1'};
}
async function read(db,branch,options){return documents.consistent(db,async()=>{
 const o=options,today=bill.localDate(new Date()),from=today.slice(0,8)+'01',to=bill.nextMonth(from,1),start=bill.boundary(from).toISOString(),end=bill.boundary(to).toISOString(),pattern='%'+o.q.replace(/[\\%_]/g,c=>'\\'+c)+'%';
 const summary=await db.get('SELECT (SELECT coalesce(sum(amount_centavos-paid_centavos),0) FROM isp_invoices WHERE branch_id=$1) AS outstanding_centavos,(SELECT coalesce(sum(amount_centavos-paid_centavos),0) FROM isp_invoices WHERE branch_id=$1 AND due_date<$2::date) AS overdue_centavos,(SELECT coalesce(sum(amount_centavos),0) FROM isp_payments WHERE branch_id=$1 AND created_at>=$3 AND created_at<$4) AS received_month_centavos',[branch,today,start,end]);
 let sql,args,order;
 if(o.tab==='collect'){
  args=[branch,pattern,today];sql="SELECT c.id AS customer_id,c.name,c.reference,c.archived_at,count(*) AS invoice_count,min(i.due_date)::text AS due_date,sum(i.amount_centavos-i.paid_centavos) AS balance_centavos FROM isp_customers c JOIN isp_invoices i ON i.customer_id=c.id AND i.branch_id=c.branch_id WHERE c.branch_id=$1 AND i.paid_centavos<i.amount_centavos AND (c.name ILIKE $2 OR c.reference ILIKE $2 OR c.phone ILIKE $2 OR EXISTS(SELECT 1 FROM isp_invoices si WHERE si.branch_id=c.branch_id AND si.customer_id=c.id AND si.reference ILIKE $2)) GROUP BY c.id HAVING "+(o.status==='overdue'?'min(i.due_date)<$3::date':'$3::date IS NOT NULL');order='due_date,name,customer_id';
 }else{
  const payment=o.tab==='payments',a=payment?'p':'i';args=payment?[branch,pattern]:[branch,pattern,today];
  const where=[a+'.branch_id=$1',payment?'(c.name ILIKE $2 OR c.reference ILIKE $2 OR p.reference ILIKE $2 OR i.reference ILIKE $2)':'(c.name ILIKE $2 OR c.reference ILIKE $2 OR i.reference ILIKE $2)','$'+(payment?'1::uuid':'3::date')+' IS NOT NULL'];
  if(o.period==='month'){args.push(start,end);where.push(a+'.created_at>=$'+(args.length-1),a+'.created_at<$'+args.length);}
  if(o.status==='unpaid')where.push('i.paid_centavos<i.amount_centavos');if(o.status==='paid')where.push('i.paid_centavos>=i.amount_centavos');if(o.status==='overdue')where.push('i.paid_centavos<i.amount_centavos','i.due_date<$3::date');
  sql=payment?'SELECT p.id,p.reference,p.method,p.amount_centavos,p.created_at,i.id AS invoice_id,i.reference AS invoice_reference,c.id AS customer_id,c.name FROM isp_payments p JOIN isp_invoices i ON i.id=p.invoice_id AND i.branch_id=p.branch_id JOIN isp_customers c ON c.id=i.customer_id AND c.branch_id=i.branch_id':'SELECT i.id,i.reference,i.description,i.amount_centavos,i.paid_centavos,i.due_date::text,i.created_at,c.id AS customer_id,c.name FROM isp_invoices i JOIN isp_customers c ON c.id=i.customer_id AND c.branch_id=i.branch_id';sql+=' WHERE '+where.join(' AND ');order=payment?'created_at DESC,id':'due_date,created_at DESC,id';
 }
 const total=Number((await db.get('SELECT count(*) AS count FROM ('+sql+') selected',args)).count);if(o.document&&total>LIMIT)fail('Narrow the search or period; this print list exceeds 10,000 records');const page=Math.min(o.page,Math.max(0,Math.ceil(total/SIZE)-1)),limit=o.document?LIMIT+1:SIZE,offset=o.document?0:page*SIZE;
 const rows=await db.all('SELECT * FROM ('+sql+') selected ORDER BY '+order+' LIMIT $'+(args.length+1)+' OFFSET $'+(args.length+2),[...args,limit,offset]);
 const data={...o,document:undefined,page,size:SIZE,total,rows:rows.map(r=>({...r,status:o.tab==='payments'?'confirmed':r.paid_centavos>=r.amount_centavos?'paid':r.due_date<today?'overdue':r.due_date===today?'due':'upcoming'})),summary,today,month:from.slice(0,7),generated_at:new Date().toISOString()};
 if(!o.document)return data;
 const branchInfo=await db.get('SELECT id,name,code FROM isp_branches WHERE id=$1',[branch]),columns=o.tab==='collect'?['Client','Reference','Oldest due','Unpaid bills','Unpaid balance']:o.tab==='invoices'?['Invoice','Client','Due','Amount','Paid','Balance']:['Receipt','Client','Invoice','Date','Method','Amount'];
 return {kind:'report',title:o.tab==='collect'?'Unpaid client balances':o.tab==='invoices'?'Invoice register':'Payment receipts',branch:branchInfo,generated_at:data.generated_at,columns,rows:data.rows.map(r=>o.tab==='collect'?[r.name,r.reference,r.due_date,String(r.invoice_count),{money:r.balance_centavos}]:o.tab==='invoices'?[r.reference,r.name,r.due_date,{money:r.amount_centavos},{money:r.paid_centavos},{money:r.amount_centavos-r.paid_centavos}]:[r.reference,r.name,r.invoice_reference,{date:r.created_at},r.method,{money:r.amount_centavos}]),summary:[{label:o.tab==='collect'?'Unpaid balance':o.tab==='invoices'?'Total billed':'Total received',money:data.rows.reduce((n,r)=>n+Number(o.tab==='collect'?r.balance_centavos:r.amount_centavos),0)}],note:'Complete matching list. Search: '+(o.q||'All')+'. Status: '+o.status+'. '+(o.period==='month'?'Posting month: '+from.slice(0,7)+'.':'All posting dates.')+' Invoice balances are current.'};
 });}
async function handle({db,json},req,res,method,route,branch){if(route!=='billing-workspace')return false;if(method!=='GET')fail('Use GET to view billing records',405);const data=await read(db,branch,queryOptions(new URL(req.url,'http://localhost').searchParams));res.setHeader?.('Cache-Control','no-store');json(res,200,data);return true;}
module.exports={handle,read,queryOptions,SIZE,LIMIT};
