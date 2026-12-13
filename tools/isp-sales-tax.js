'use strict';

const c=require('./isp-erp-core');
const SOURCE='https://bir-cdn.bir.gov.ph/BIR/pdf/RR%20No.3-%202024.pdf';
async function initialize(db){await db.transaction(async()=>{
 await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-sales-tax-ddl:'+db.schema]);
 await db.query(`CREATE TABLE IF NOT EXISTS isp_sales_tax_config(id integer PRIMARY KEY CHECK(id=1),revision bigint NOT NULL DEFAULT 0);
 INSERT INTO isp_sales_tax_config(id) VALUES(1) ON CONFLICT DO NOTHING;
 CREATE TABLE IF NOT EXISTS isp_sales_tax_versions(revision bigint PRIMARY KEY,effective_from date NOT NULL,policy jsonb NOT NULL,actor text NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
 CREATE TABLE IF NOT EXISTS isp_invoice_tax(invoice_id uuid PRIMARY KEY REFERENCES isp_invoices(id),branch_id uuid NOT NULL REFERENCES isp_branches(id),input_centavos bigint NOT NULL CHECK(input_centavos>0),net_centavos bigint NOT NULL CHECK(net_centavos>0),tax_centavos bigint NOT NULL CHECK(tax_centavos>=0),gross_centavos bigint NOT NULL CHECK(gross_centavos=net_centavos+tax_centavos),snapshot jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
 CREATE INDEX IF NOT EXISTS isp_invoice_tax_branch ON isp_invoice_tax(branch_id,created_at,invoice_id);
 CREATE OR REPLACE FUNCTION isp_invoice_tax_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NOT EXISTS(SELECT 1 FROM isp_invoices WHERE id=NEW.invoice_id AND branch_id=NEW.branch_id AND amount_centavos=NEW.gross_centavos) THEN RAISE EXCEPTION 'Invoice tax must match its branch and posted total'; END IF; RETURN NEW; END $$;
 DROP TRIGGER IF EXISTS isp_invoice_tax_guard ON isp_invoice_tax;
 CREATE TRIGGER isp_invoice_tax_guard BEFORE INSERT ON isp_invoice_tax FOR EACH ROW EXECUTE FUNCTION isp_invoice_tax_guard();
 DROP TRIGGER IF EXISTS isp_sales_tax_versions_immutable ON isp_sales_tax_versions;
 CREATE TRIGGER isp_sales_tax_versions_immutable BEFORE UPDATE OR DELETE ON isp_sales_tax_versions FOR EACH ROW EXECUTE FUNCTION isp_immutable();
 DROP TRIGGER IF EXISTS isp_invoice_tax_immutable ON isp_invoice_tax;
 CREATE TRIGGER isp_invoice_tax_immutable BEFORE UPDATE OR DELETE ON isp_invoice_tax FOR EACH ROW EXECUTE FUNCTION isp_immutable();`);
 });}
function validate(b){
 if(typeof b.enabled!=='boolean'||!['inclusive','exclusive'].includes(b.mode))c.fail('Choose a tax status and inclusive or exclusive pricing');
 const effective_from=c.date(b.effective_from);if(effective_from<c.today())c.fail('Tax changes apply today or to a future issue date');
 const rate_basis_points=b.rate_basis_points;if(!Number.isSafeInteger(rate_basis_points)||rate_basis_points<0||rate_basis_points>10000||b.enabled&&rate_basis_points===0)c.fail('Enter a reviewed tax percentage between 0.01 and 100');
 const policy={enabled:b.enabled,mode:b.mode,rate_basis_points,effective_from,registered_name:c.text(b.registered_name,200,b.enabled),tin:c.text(b.tin,80,b.enabled),registered_address:c.text(b.registered_address,500,b.enabled),review_note:c.text(b.review_note,1000,true),reviewed:b.reviewed===true,source:SOURCE};
 if(b.enabled&&!policy.reviewed)c.fail('Review the company tax registration and rate before enabling');return policy;
}
function calculate(input,policy={enabled:false}){
 c.money(input);const p=policy||{enabled:false};let net=BigInt(input),tax=0n;
 if(p.enabled){if(!Number.isSafeInteger(p.rate_basis_points)||p.rate_basis_points<=0||p.rate_basis_points>10000||!['inclusive','exclusive'].includes(p.mode))c.fail('The saved tax policy needs review',409);const r=BigInt(p.rate_basis_points);
  if(p.mode==='inclusive'){net=(BigInt(input)*10000n+(10000n+r)/2n)/(10000n+r);tax=BigInt(input)-net;}else tax=(net*r+5000n)/10000n;
 }
 const gross=net+tax;if(net<=0n||gross>100000000n)c.fail('The invoice total including tax exceeds the allowed invoice amount');
 return {input_centavos:input,net_centavos:Number(net),tax_centavos:Number(tax),gross_centavos:Number(gross)};
}
async function current(db,day=c.today()){
 c.date(day);const v=await db.get('SELECT revision,policy,effective_from::text FROM isp_sales_tax_versions WHERE effective_from<=$1 ORDER BY effective_from DESC,revision DESC LIMIT 1',[day]);return v?{...v.policy,revision:v.revision,effective_from:v.effective_from}:{enabled:false,mode:'inclusive',rate_basis_points:0,revision:0,effective_from:null};
}
async function settings(db,branch,user){await c.allowed(db,branch,user,['owner','admin','cashier']);const cfg=await db.get('SELECT revision FROM isp_sales_tax_config WHERE id=1'),recent=await db.all('SELECT revision,effective_from::text,policy,actor,created_at FROM isp_sales_tax_versions ORDER BY revision DESC LIMIT 25'),future=await db.all('SELECT revision,effective_from::text,policy,actor,created_at FROM (SELECT DISTINCT ON(effective_from) revision,effective_from,policy,actor,created_at FROM isp_sales_tax_versions WHERE effective_from>$1 ORDER BY effective_from,revision DESC) upcoming ORDER BY effective_from LIMIT 101',[c.today()]),versions=[...new Map([...recent,...future.slice(0,100)].map(v=>[v.revision,v])).values()].sort((a,b)=>b.revision-a.revision);return {company:'Kingslink',scope:'company',revision:cfg.revision,current:await current(db),versions,history:{recent_limit:25,future_limit:100,future_truncated:future.length>100},permissions:{manage:user.role==='owner'},note:'Management billing and tax ledger. Tax registration, approved invoice numbering and government filing remain subject to company review.'};}
async function save(db,branch,b,user){return c.run(db,branch,b,user,'sales-tax.policy',async()=>{
 const policy=validate(b);await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-sales-tax-company']);const cfg=await db.get('SELECT revision FROM isp_sales_tax_config WHERE id=1 FOR UPDATE');if(b.expected_revision!==cfg.revision)c.fail('Company tax settings changed. Reload before saving.',409);
 const revision=cfg.revision+1;await db.query('INSERT INTO isp_sales_tax_versions(revision,effective_from,policy,actor) VALUES($1,$2,$3,$4)',[revision,policy.effective_from,JSON.stringify(policy),user.username]);await db.query('UPDATE isp_sales_tax_config SET revision=$1 WHERE id=1',[revision]);await c.audit(db,branch,user,'sales_tax.saved',String(revision));return {revision,policy};
 },{roles:['owner']});}
async function prepare(db,amount,day=c.today()){const snapshot=await current(db,day);return {...calculate(amount,snapshot),snapshot};}
async function post(db,branch,invoice,tax,actor){
 await db.query('INSERT INTO isp_invoice_tax(invoice_id,branch_id,input_centavos,net_centavos,tax_centavos,gross_centavos,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7)',[invoice.id,branch,tax.input_centavos,tax.net_centavos,tax.tax_centavos,tax.gross_centavos,JSON.stringify(tax.snapshot)]);
 if(!tax.snapshot.enabled)return false;
 const lines=[{account:'accounts_receivable',debit_centavos:tax.gross_centavos},{account:'service_revenue',credit_centavos:tax.net_centavos}];if(tax.tax_centavos)lines.push({account:'output_tax_payable',credit_centavos:tax.tax_centavos});
 const day=await db.get("SELECT ($1::timestamptz AT TIME ZONE 'Asia/Manila')::date::text AS day",[invoice.created_at]);
 await c.post(db,branch,{source_type:'customer_invoice',source_id:invoice.id,reference:invoice.reference,description:invoice.description,date:day.day,actor,lines});return true;
}
async function document(db,branch,invoice){return db.get('SELECT input_centavos,net_centavos,tax_centavos,gross_centavos,snapshot FROM isp_invoice_tax WHERE invoice_id=$1 AND branch_id=$2',[invoice,branch]);}
async function report(db,branch,user,params){await c.allowed(db,branch,user,['owner','admin','cashier']);const to=c.date(params.get('to')||c.today()),from=c.date(params.get('from')||to.slice(0,7)+'-01');if(from>to)c.fail('Start date must precede end date');const rows=await db.all(`SELECT i.reference,i.created_at,c.name,t.net_centavos,t.tax_centavos,t.gross_centavos,t.snapshot FROM isp_invoice_tax t JOIN isp_invoices i ON i.id=t.invoice_id AND i.branch_id=t.branch_id JOIN isp_customers c ON c.id=i.customer_id AND c.branch_id=i.branch_id WHERE t.branch_id=$1 AND (i.created_at AT TIME ZONE 'Asia/Manila')::date BETWEEN $2 AND $3 ORDER BY i.created_at,i.id LIMIT 10001`,[branch,from,to]);if(rows.length>10000)c.fail('Choose a shorter report period');return {kind:'report',title:'Sales tax register',branch:await db.get('SELECT name,code FROM isp_branches WHERE id=$1',[branch]),from,to,columns:['Invoice','Customer','Issue date','Net sales','Output tax','Total','Policy'],rows:rows.map(r=>[r.reference,r.name,{date:r.created_at},{money:r.net_centavos},{money:r.tax_centavos},{money:r.gross_centavos},r.snapshot.enabled?'v'+r.snapshot.revision+' / '+r.snapshot.mode:'No tax']),summary:[{label:'Net sales',money:rows.reduce((n,r)=>n+r.net_centavos,0)},{label:'Output tax',money:rows.reduce((n,r)=>n+r.tax_centavos,0)},{label:'Gross billed',money:rows.reduce((n,r)=>n+r.gross_centavos,0)}],note:'Posted invoice snapshots only. Legacy invoices without a reviewed tax snapshot are excluded. This is a management register, not a tax return.',generated_at:new Date().toISOString()};}
async function handle(ctx,req,res,method,route,branch,user){if(!['sales-tax','sales-tax-save','sales-tax-report','invoice-quote'].includes(route))return false;const {db,json,readBody}=ctx;let r;if(route==='sales-tax-save'){if(method!=='POST')c.fail('Use POST',405);r=await save(db,branch,await readBody(req),user);}else{if(method!=='GET')c.fail('Use GET',405);await c.allowed(db,branch,user,['owner','admin','cashier']);const params=new URL(req.url,'http://localhost').searchParams;r=route==='sales-tax'?await settings(db,branch,user):route==='sales-tax-report'?await report(db,branch,user,params):await prepare(db,Number(params.get('amount_centavos')));}res.setHeader?.('Cache-Control','no-store');json(res,200,r);return true;}
module.exports={initialize,validate,calculate,current,settings,save,prepare,post,document,report,handle,SOURCE};
