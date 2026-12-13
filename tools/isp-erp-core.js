'use strict';

const {randomUUID,createHash}=require('node:crypto');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
const uuid=v=>{if(typeof v!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v))fail('Choose a valid record');return v.toLowerCase();};
function text(v,max=160,required=false){if(v==null&&!required)return '';if(typeof v!=='string'||v.length>max||/[\x00-\x1f\x7f]/.test(v)||required&&!v.trim())fail('Enter valid text (maximum '+max+' characters)');return v.trim();}
function money(v,min=1){if(!Number.isSafeInteger(v)||v<min||v>1000000000000)fail('Use an amount in integer centavos within the allowed range');return v;}
function date(v){if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(Date.parse(v))||new Date(v).toISOString().slice(0,10)!==v)fail('Use a valid YYYY-MM-DD date');return v;}
const today=()=>require('./isp-billing').localDate(new Date());
function canonical(v){if(Array.isArray(v))return v.map(canonical);if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])]));return v;}
const hash=v=>createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');
const ACCOUNTS=[
 ['cash_clearing','Receipts and payments clearing','asset'],['bank','Bank','asset'],['accounts_receivable','Customer receivables','asset'],['inventory_asset','Materials inventory','asset'],
 ['goods_received_not_invoiced','Goods received, awaiting supplier bill','liability'],['accounts_payable','Supplier payables','liability'],['employee_payable','Staff reimbursements payable','liability'],
 ['payroll_payable','Employee net payroll payable','liability'],['payroll_deductions_payable','Payroll deductions payable','liability'],['payroll_expense','Gross payroll expense','expense'],
 ['payrollemployer_expense','Employer statutory contribution expense','expense'],['payrollemployer_payable','Employer statutory contributions payable','liability'],
 ['output_tax_payable','Output tax payable','liability'],['equity_opening','Opening balances','equity'],['service_revenue','Internet service revenue','revenue'],['other_revenue','Other revenue','revenue'],['operating_expense','Operating expenses','expense'],['supplies_expense','Materials consumed','expense'],['staff_expense','Staff expenses','expense']
];

async function initialize(db){await db.transaction(async()=>{
 await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-erp-core-ddl:'+db.schema]);
 await db.query(`
 CREATE TABLE IF NOT EXISTS isp_erp_requests(branch_id uuid NOT NULL REFERENCES isp_branches(id),request_id uuid NOT NULL,actor text NOT NULL,kind text NOT NULL,fingerprint text NOT NULL,result jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(branch_id,request_id));
 CREATE TABLE IF NOT EXISTS isp_erp_accounts(code text PRIMARY KEY,name text NOT NULL,kind text NOT NULL CHECK(kind IN ('asset','liability','equity','revenue','expense')),enabled boolean NOT NULL DEFAULT true);
 ALTER TABLE isp_erp_accounts ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1;
 ALTER TABLE isp_erp_accounts ADD COLUMN IF NOT EXISTS cash_account boolean NOT NULL DEFAULT false;
 CREATE TABLE IF NOT EXISTS isp_erp_periods(branch_id uuid PRIMARY KEY REFERENCES isp_branches(id),closed_through date,revision bigint NOT NULL DEFAULT 1,updated_at timestamptz NOT NULL DEFAULT now());
 CREATE TABLE IF NOT EXISTS isp_erp_entries(id uuid PRIMARY KEY,branch_id uuid NOT NULL REFERENCES isp_branches(id),source_type text NOT NULL,source_id uuid NOT NULL,reference text NOT NULL,description text NOT NULL,date date NOT NULL,actor text NOT NULL,fingerprint text NOT NULL,reversal_of uuid REFERENCES isp_erp_entries(id),created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(branch_id,source_type,source_id),UNIQUE(reversal_of));
 ALTER TABLE isp_erp_entries ADD COLUMN IF NOT EXISTS posting_txid text NOT NULL DEFAULT txid_current()::text;
 CREATE INDEX IF NOT EXISTS isp_erp_entries_date ON isp_erp_entries(branch_id,date,id);
 CREATE TABLE IF NOT EXISTS isp_erp_lines(entry_id uuid NOT NULL REFERENCES isp_erp_entries(id),ordinal integer NOT NULL,account text NOT NULL REFERENCES isp_erp_accounts(code),debit_centavos bigint NOT NULL DEFAULT 0,credit_centavos bigint NOT NULL DEFAULT 0,CHECK((debit_centavos>0 AND credit_centavos=0) OR (credit_centavos>0 AND debit_centavos=0)),PRIMARY KEY(entry_id,ordinal));
 CREATE INDEX IF NOT EXISTS isp_erp_lines_account ON isp_erp_lines(account,entry_id);
 CREATE OR REPLACE FUNCTION isp_erp_balanced() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE target uuid; n bigint; d numeric; c numeric; BEGIN IF TG_TABLE_NAME='isp_erp_entries' THEN target:=NEW.id; ELSE target:=NEW.entry_id; END IF; SELECT count(*),coalesce(sum(debit_centavos),0),coalesce(sum(credit_centavos),0) INTO n,d,c FROM isp_erp_lines WHERE entry_id=target; IF n<2 OR d<>c OR d<=0 THEN RAISE EXCEPTION 'Journal entry must have balanced debit and credit lines'; END IF; RETURN NULL; END $$;
 DROP TRIGGER IF EXISTS isp_erp_entry_balanced ON isp_erp_entries;
 CREATE CONSTRAINT TRIGGER isp_erp_entry_balanced AFTER INSERT ON isp_erp_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION isp_erp_balanced();
 DROP TRIGGER IF EXISTS isp_erp_line_balanced ON isp_erp_lines;
 CREATE CONSTRAINT TRIGGER isp_erp_line_balanced AFTER INSERT ON isp_erp_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION isp_erp_balanced();
 DROP TRIGGER IF EXISTS isp_erp_entry_immutable ON isp_erp_entries;
 CREATE TRIGGER isp_erp_entry_immutable BEFORE UPDATE OR DELETE ON isp_erp_entries FOR EACH ROW EXECUTE FUNCTION isp_immutable();
 DROP TRIGGER IF EXISTS isp_erp_line_immutable ON isp_erp_lines;
 CREATE TRIGGER isp_erp_line_immutable BEFORE UPDATE OR DELETE ON isp_erp_lines FOR EACH ROW EXECUTE FUNCTION isp_immutable();
 CREATE OR REPLACE FUNCTION isp_erp_line_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NOT EXISTS(SELECT 1 FROM isp_erp_entries WHERE id=NEW.entry_id AND posting_txid=txid_current()::text) THEN RAISE EXCEPTION 'Posted journal lines are immutable'; END IF; RETURN NEW; END $$;
 DROP TRIGGER IF EXISTS isp_erp_line_insert ON isp_erp_lines;
 CREATE TRIGGER isp_erp_line_insert BEFORE INSERT ON isp_erp_lines FOR EACH ROW EXECUTE FUNCTION isp_erp_line_insert();
 CREATE OR REPLACE FUNCTION isp_erp_legacy_open_period() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE closed date; BEGIN PERFORM pg_advisory_xact_lock(hashtextextended('erp-ledger:'||NEW.branch_id::text,0)); SELECT closed_through INTO closed FROM isp_erp_periods WHERE branch_id=NEW.branch_id; IF closed IS NOT NULL AND (NEW.created_at AT TIME ZONE 'Asia/Manila')::date<=closed THEN RAISE EXCEPTION 'Accounting period is closed'; END IF; RETURN NEW; END $$;
 DROP TRIGGER IF EXISTS isp_erp_legacy_open ON isp_journal;
 CREATE TRIGGER isp_erp_legacy_open BEFORE INSERT ON isp_journal FOR EACH ROW EXECUTE FUNCTION isp_erp_legacy_open_period();
 CREATE OR REPLACE FUNCTION isp_erp_open_period() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE closed date; BEGIN PERFORM pg_advisory_xact_lock(hashtextextended('erp-ledger:'||NEW.branch_id::text,0)); SELECT closed_through INTO closed FROM isp_erp_periods WHERE branch_id=NEW.branch_id; IF (closed IS NOT NULL AND NEW.date<=closed) OR NEW.date>(now() AT TIME ZONE 'Asia/Manila')::date THEN RAISE EXCEPTION 'Posting date must be in an open period'; END IF; RETURN NEW; END $$;
 DROP TRIGGER IF EXISTS isp_erp_open ON isp_erp_entries;
 CREATE TRIGGER isp_erp_open BEFORE INSERT ON isp_erp_entries FOR EACH ROW EXECUTE FUNCTION isp_erp_open_period();
 `);
 for(const a of ACCOUNTS)await db.query('INSERT INTO isp_erp_accounts(code,name,kind) VALUES($1,$2,$3) ON CONFLICT(code) DO NOTHING',a);
 await db.query("UPDATE isp_erp_accounts SET cash_account=true WHERE code IN ('bank','cash_clearing') AND NOT cash_account");
 });}

async function allowed(db,branch,user,roles,write=false){await require('./isp-platform').allowed(db,user,uuid(branch));if(roles&&!roles.includes(user?.role))fail('Your role cannot perform this business operation',403);if(write)await require('./isp-connection').writable(db);}
async function audit(db,branch,user,action,id){await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[branch,user.username||user,'erp.'+action,String(id)]);}
async function paymentAccounts(db){return db.all("SELECT code,name FROM isp_erp_accounts WHERE enabled AND cash_account AND kind='asset' ORDER BY name,code");}
async function paymentAccount(db,code){text(code,40,true);const a=await db.get("SELECT code FROM isp_erp_accounts WHERE code=$1 AND enabled AND cash_account AND kind='asset' FOR SHARE",[code]);if(!a)fail('Choose an enabled cash or bank account');return code;}
async function run(db,branch,input,user,kind,fn,{roles=['owner','admin']}={}){
 if(!input||typeof input!=='object'||Array.isArray(input))fail('Send a JSON object');branch=uuid(branch);const request=uuid(input.request_id),fingerprint=hash(input);
 return db.transaction(async()=>{
  await allowed(db,branch,user,roles,true);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['erp-request:'+branch+':'+request]);
  const old=await db.get('SELECT * FROM isp_erp_requests WHERE branch_id=$1 AND request_id=$2',[branch,request]);
  if(old){if(old.actor!==user.username||old.kind!==kind||old.fingerprint!==fingerprint)fail('This request was already used with different details',409);return {...old.result,replayed:true};}
  const result=await fn();if(!result||typeof result!=='object'||Array.isArray(result))throw Error('ERP_MUTATION_RESULT_REQUIRED');
  await db.query('INSERT INTO isp_erp_requests(branch_id,request_id,actor,kind,fingerprint,result) VALUES($1,$2,$3,$4,$5,$6)',[branch,request,user.username,kind,fingerprint,JSON.stringify(result)]);
  return {...result,replayed:false};
 });
}
async function ledgerLock(db,branch){await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['erp-ledger:'+uuid(branch)]);}
async function assertOpen(db,branch,day){date(day);await ledgerLock(db,branch);const p=await db.get('SELECT closed_through::text FROM isp_erp_periods WHERE branch_id=$1',[branch]);if(p?.closed_through&&day<=p.closed_through)fail('This accounting period is closed. Use an open posting date.',409);if(day>today())fail('A posted transaction cannot be dated in the future');}
function journalInput(input){const b={source_type:text(input.source_type,80,true),source_id:uuid(input.source_id),reference:text(input.reference,160,true),description:text(input.description,1000,true),date:date(input.date||today()),actor:text(input.actor,160,true),reversal_of:input.reversal_of?uuid(input.reversal_of):null};
 if(!Array.isArray(input.lines)||input.lines.length<2||input.lines.length>40)fail('Use 2–40 journal lines');let debit=0,credit=0;
 b.lines=input.lines.map(l=>{if(!l||typeof l!=='object')fail('Invalid journal line');const d=money(l.debit_centavos??0,0),c=money(l.credit_centavos??0,0);if((d===0)===(c===0))fail('Each journal line needs either a debit or a credit');debit+=d;credit+=c;return {account:text(l.account,80,true),debit_centavos:d,credit_centavos:c};});
 if(!Number.isSafeInteger(debit)||debit!==credit||debit<=0)fail('Journal debits and credits must balance');return b;
}
async function post(db,branch,input){const b=journalInput(input),fingerprint=hash(b);return db.transaction(async()=>{
 await ledgerLock(db,branch);const prior=await db.get('SELECT *,date::text FROM isp_erp_entries WHERE branch_id=$1 AND source_type=$2 AND source_id=$3',[branch,b.source_type,b.source_id]);
 if(prior){if(prior.fingerprint!==fingerprint)fail('Posted source already has a different journal',409);return prior;}
 await assertOpen(db,branch,b.date);
 const accounts=await db.all('SELECT code FROM isp_erp_accounts WHERE enabled AND code=ANY($1::text[]) FOR SHARE',[b.lines.map(l=>l.account)]),known=new Set(accounts.map(a=>a.code));if(b.lines.some(l=>!known.has(l.account)))fail('Choose enabled chart-of-account codes');
 const entry=await db.get('INSERT INTO isp_erp_entries(id,branch_id,source_type,source_id,reference,description,date,actor,fingerprint,reversal_of) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *,date::text',[randomUUID(),branch,b.source_type,b.source_id,b.reference,b.description,b.date,b.actor,fingerprint,b.reversal_of]);
 for(let i=0;i<b.lines.length;i++){const l=b.lines[i];await db.query('INSERT INTO isp_erp_lines(entry_id,ordinal,account,debit_centavos,credit_centavos) VALUES($1,$2,$3,$4,$5)',[entry.id,i,l.account,l.debit_centavos,l.credit_centavos]);}
 return entry;
 });}

module.exports={initialize,allowed,run,post,audit,paymentAccount,paymentAccounts,ledgerLock,assertOpen,journalInput,fail,uuid,text,money,date,today,hash,ACCOUNTS};
