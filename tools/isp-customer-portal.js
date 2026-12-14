'use strict';

const {randomBytes,randomUUID,createHash,createHmac,timingSafeEqual,scrypt}=require('node:crypto');
const {promisify}=require('node:util');
const derive=promisify(scrypt),SESSION_SECONDS=12*3600,COOKIE='vendo_customer_session',WINDOW=10*60*1000,MAX_ATTEMPTS=10,MAX_IP_ATTEMPTS=120,MAX_LIMIT_KEYS=10000;
const hash=value=>createHash('sha256').update(value).digest('hex');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
const uuid=value=>{if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(String(value)))fail('Choose a valid customer');return String(value).toLowerCase();};
const throttle=new Map();let activeHashes=0,dummy;
function same(a,b){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
function strongPassword(value){
 if(typeof value!=='string'||[...value].length<12||[...value].length>128||Buffer.byteLength(value)>512||/[\x00-\x1f\x7f]/.test(value)||new Set([...value]).size<3||new Set(['password1234','password12345','password123456','123456789012','qwerty123456','administrator']).has(value.toLowerCase()))fail('Use a password of 12–128 characters; avoid common or repeated passwords');
 return value;
}
async function hashWork(work){if(activeHashes>=2)fail('Sign-in is busy. Try again shortly.',429);activeHashes++;try{return await work();}finally{activeHashes--;}}
async function hashPassword(value){strongPassword(value);return hashWork(async()=>{const salt=randomBytes(16),key=await derive(value,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024});return ['scrypt-v1','32768','8','1',salt.toString('hex'),key.toString('hex')].join('$');});}
async function verifyPassword(value,encoded){
 if(typeof value!=='string'||Buffer.byteLength(value)>512)return false;
 const parts=String(encoded||'').split('$');if(parts.length!==6||parts.slice(0,4).join('$')!=='scrypt-v1$32768$8$1'||!/^[a-f0-9]{32}$/.test(parts[4])||!/^[a-f0-9]{128}$/.test(parts[5]))return false;
 return hashWork(async()=>same(await derive(value,Buffer.from(parts[4],'hex'),64,{N:32768,r:8,p:1,maxmem:64*1024*1024}),Buffer.from(parts[5],'hex')));
}
function dummyHash(){if(!dummy)dummy=hashPassword('Customer-dummy-'+randomBytes(32).toString('hex')).catch(e=>{dummy=null;throw e;});return dummy;}
function normalizeLogin(value){if(typeof value!=='string')fail('Use a login of 3–64 letters, numbers, dots, @, dashes or underscores');const login=value.trim().toLowerCase();if(!/^[a-z0-9][a-z0-9_.@-]{2,63}$/.test(login))fail('Use a login of 3–64 letters, numbers, dots, @, dashes or underscores');return login;}
function publicAccount(row){return {id:row.id,customer_id:row.customer_id,branch_id:row.branch_id,login:row.login,enabled:row.enabled,revision:row.revision,password_set:Boolean(row.password_hash),created_at:row.created_at,updated_at:row.updated_at};}
async function initialize(db){await db.transaction(async()=>{await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-customer-portal-init:'+db.schema]);await db.query(`
 CREATE TABLE IF NOT EXISTS isp_portal_accounts(id uuid PRIMARY KEY,customer_id uuid NOT NULL UNIQUE,branch_id uuid NOT NULL REFERENCES isp_branches(id),login text NOT NULL UNIQUE CHECK(login=lower(login)),enabled boolean NOT NULL DEFAULT true,password_hash text NOT NULL,revision bigint NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(customer_id,branch_id) REFERENCES isp_customers(id,branch_id));
 CREATE INDEX IF NOT EXISTS isp_portal_accounts_branch ON isp_portal_accounts(branch_id,customer_id);
 CREATE TABLE IF NOT EXISTS isp_portal_sessions(token_hash text PRIMARY KEY CHECK(token_hash ~ '^[a-f0-9]{64}$'),account_id uuid NOT NULL REFERENCES isp_portal_accounts(id) ON DELETE CASCADE,account_revision bigint NOT NULL,csrf_hash text NOT NULL CHECK(csrf_hash ~ '^[a-f0-9]{64}$'),created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL);
 CREATE INDEX IF NOT EXISTS isp_portal_session_account ON isp_portal_sessions(account_id,created_at DESC);
 CREATE INDEX IF NOT EXISTS isp_portal_session_expiry ON isp_portal_sessions(expires_at);
 `);});}
async function saveAccount(db,branch,input,user){
 if(!input||typeof input!=='object'||Array.isArray(input))fail('Send a portal account object');const customer=uuid(input.customer_id),login=normalizeLogin(input.login),expected=input.expected_revision;
 if(typeof input.enabled!=='boolean')fail('Enabled must be true or false');if(!Number.isSafeInteger(expected)||expected<0)fail('Reload the portal account before saving.',409);
 const password=input.password===undefined||input.password===''?null:await hashPassword(input.password);
 return db.transaction(async()=>{
  await require('./isp-connection').writable(db);
  if(!await db.get('SELECT id FROM isp_customers WHERE id=$1 AND branch_id=$2 FOR SHARE',[customer,branch]))fail('Customer not found in this branch',404);
  const old=await db.get('SELECT * FROM isp_portal_accounts WHERE customer_id=$1 AND branch_id=$2 FOR UPDATE',[customer,branch]);
  if(old?old.revision!==expected:expected!==0)fail('This portal account changed. Reload before saving.',409);if(!old&&!password)fail('Set a password for the new portal account');
  let row;try{row=old?await db.get('UPDATE isp_portal_accounts SET login=$1,enabled=$2,password_hash=$3,revision=revision+1,updated_at=now() WHERE id=$4 RETURNING *',[login,input.enabled,password||old.password_hash,old.id]):await db.get('INSERT INTO isp_portal_accounts(id,customer_id,branch_id,login,enabled,password_hash) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[randomUUID(),customer,branch,login,input.enabled,password]);}catch(e){if(e.code==='23505')fail('This customer login is already in use',409);throw e;}
  await db.query('DELETE FROM isp_portal_sessions WHERE account_id=$1',[row.id]);await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[branch,user.username,old?'portal.account_updated':'portal.account_created',customer]);return {account:publicAccount(row),sessions_revoked:true};
 });
}
async function handleAdmin({db,json,readBody},req,res,method,route,branch,user){
 if(!['portal-accounts','portal-account'].includes(route))return false;
 await require('./isp-platform').allowed(db,user,branch);if(!['owner','admin'].includes(user.role))fail('Only administrators can manage customer logins',403);
 if(route==='portal-accounts'&&method==='GET'){const accounts=await db.all('SELECT id,customer_id,branch_id,login,enabled,revision,created_at,updated_at,(length(password_hash)>0) AS password_set FROM isp_portal_accounts WHERE branch_id=$1 ORDER BY login LIMIT 2000',[branch]);json(res,200,{accounts,limit:2000});return true;}
 if(route!=='portal-account'||method!=='POST')fail('Use the customer portal account operation',405);json(res,200,await saveAccount(db,branch,await readBody(req),user));return true;
}
function admit(ip,login,now=Date.now()){
 for(const [key,value]of throttle)if(value.until<=now)throttle.delete(key);
 const keys=['ip:'+hash(ip),'login:'+hash(login)];
 if(keys.some(key=>(throttle.get(key)?.attempts||0)>=(key.startsWith('ip:')?MAX_IP_ATTEMPTS:MAX_ATTEMPTS))||throttle.size+keys.filter(key=>!throttle.has(key)).length>MAX_LIMIT_KEYS)fail('Too many sign-in attempts. Try again later.',429);
 for(const key of keys){const old=throttle.get(key);throttle.set(key,{attempts:(old?.attempts||0)+1,until:old?.until||now+WINDOW});}
}
function tokenFrom(req){const values=String(req.headers?.cookie||'').split(';').map(v=>v.trim()).filter(v=>v.startsWith(COOKIE+'=')).map(v=>v.slice(COOKIE.length+1));return values.length===1&&/^[a-f0-9]{64}$/.test(values[0])?values[0]:null;}
function csrf(token){return createHmac('sha256',token).update('customer-portal-csrf-v1').digest('hex');}
function cookie(req,res,token,seconds,secure){res.setHeader('set-cookie',COOKIE+'='+token+'; Max-Age='+seconds+'; Path=/api/customer; HttpOnly; SameSite=Strict'+(req.socket?.encrypted||secure?'; Secure':''));}
async function authenticated(db,req){
 const token=tokenFrom(req);if(!token)fail('Sign in to your customer account',401);
 const account=await db.get('SELECT a.id,a.customer_id,a.branch_id,a.login,a.revision,s.csrf_hash,s.expires_at FROM isp_portal_sessions s JOIN isp_portal_accounts a ON a.id=s.account_id AND a.revision=s.account_revision WHERE s.token_hash=$1 AND s.expires_at>now() AND a.enabled',[hash(token)]);
 if(!account)fail('Sign in to your customer account',401);return {account,token,csrfToken:csrf(token)};
}
function mutation(req,session){const value=String(req.headers['x-csrf-token']||'');if(!/^[a-f0-9]{64}$/.test(value)||!same(hash(value),session.account.csrf_hash))fail('Refresh the page before sending this request',403);}
function sameOrigin(req,secure){const origin=req.headers.origin;if(origin){let parsed;try{parsed=new URL(origin);}catch{fail('Request origin is not allowed',403);}if(!['http:','https:'].includes(parsed.protocol)||parsed.host!==req.headers.host||parsed.protocol!==(req.socket?.encrypted||secure?'https:':'http:'))fail('Request origin is not allowed',403);}if(req.headers['sec-fetch-site']==='cross-site')fail('Request origin is not allowed',403);}
function publicTicket(value){return Object.fromEntries(['id','number','subject','state','priority','service_id','created_at','updated_at','first_response_due_at','resolution_due_at','first_responded_at','resolved_at'].map(key=>[key,value[key]]));}
function publicMessage(value){if(!value||value.internal===true)return null;return {id:value.id,body:value.body,author_kind:value.author_kind,author:value.author_kind==='customer'?'You':'Support team',created_at:value.created_at};}
async function summary(db,account){
 const params=[account.branch_id,account.customer_id];
 const customer=await db.get('SELECT c.id,c.name,c.phone,c.address,c.reference,b.name AS branch FROM isp_customers c JOIN isp_branches b ON b.id=c.branch_id WHERE c.branch_id=$1 AND c.id=$2',params);if(!customer)fail('Sign in to your customer account',401);
 const [services,invoices,payments,totals]=await Promise.all([
  db.all(`SELECT s.id,s.name,s.kind,s.monthly_centavos,s.state,x.snapshot->>'name' AS plan_name,coalesce(p.download_kbps,(x.snapshot->>'download_kbps')::integer) AS download_kbps,coalesce(p.upload_kbps,(x.snapshot->>'upload_kbps')::integer) AS upload_kbps,p.paid_until,p.suspended,p.enabled AS policy_enabled,c.state AS activation_state,(c.desired->>'enabled')::boolean AS desired_enabled,c.desired->>'access_mode' AS access_mode,c.desired->>'expires_at' AS access_expires_at,c.desired->'payment_access'->>'valid_until' AS payment_access_until,c.desired->>'access_reason' AS access_reason,(q.service_id IS NOT NULL) AS payment_recheck_pending FROM isp_services s LEFT JOIN isp_service_plan_snapshots x ON x.service_id=s.id AND x.branch_id=s.branch_id LEFT JOIN isp_service_policies p ON p.service_id=s.id LEFT JOIN isp_activation_commands c ON c.service_id=s.id AND c.revision=p.revision LEFT JOIN isp_billing_rechecks q ON q.service_id=s.id WHERE s.branch_id=$1 AND s.customer_id=$2 ORDER BY s.created_at DESC,s.id LIMIT 100`,params),
  db.all('SELECT i.id,i.reference,i.description,i.amount_centavos,i.paid_centavos,i.due_date::text,i.created_at,(SELECT b.service_id FROM isp_billing_periods b WHERE b.invoice_id=i.id LIMIT 1) AS service_id FROM isp_invoices i WHERE i.branch_id=$1 AND i.customer_id=$2 ORDER BY i.created_at DESC,i.id LIMIT 100',params),
  db.all('SELECT p.id,p.amount_centavos,p.reference,p.method,p.created_at,i.reference AS invoice_reference FROM isp_payments p JOIN isp_invoices i ON i.id=p.invoice_id AND i.branch_id=p.branch_id WHERE i.branch_id=$1 AND i.customer_id=$2 ORDER BY p.created_at DESC,p.id LIMIT 100',params),
  db.get(`SELECT count(*) AS invoice_count,coalesce(sum(amount_centavos-paid_centavos),0) AS outstanding_centavos,coalesce(sum(paid_centavos),0) AS paid_centavos,coalesce(sum(amount_centavos-paid_centavos) FILTER(WHERE due_date<(now() AT TIME ZONE 'Asia/Manila')::date),0) AS overdue_centavos FROM isp_invoices WHERE branch_id=$1 AND customer_id=$2`,params)
 ]);
 for(const service of services){
  service.desired_access_mode=service.access_mode||(service.desired_enabled===true?'full':service.desired_enabled===false?'blocked':null);
  const paidValid=service.desired_enabled===true&&Number.isFinite(Date.parse(service.access_expires_at))&&Date.parse(service.access_expires_at)>Date.now();
  const recoveryRemaining=Date.parse(service.payment_access_until)-Date.now(),recoveryValid=service.desired_access_mode!=='restricted'||recoveryRemaining>0&&recoveryRemaining<=3*86400000;
  service.access_mode=service.activation_state==='applied'&&(service.desired_enabled!==true||paidValid)&&recoveryValid?service.desired_access_mode:null;
 }
 return {customer,services,invoices,payments,totals,limits:{services:100,invoices:100,payments:100},currency:'PHP'};
}
function createApi({db,json,readBody,paymentConfig=async()=>({enabled:false}),store,secureCookies=process.env.CUSTOMER_PORTAL_SECURE_COOKIES==='1'}){
 return async(req,res,method,pathname,url)=>{
  if(!pathname.startsWith('/api/customer/'))return false;
  const listenerSecurity=require('./isp-customer-listener').requestSecurity(req),requestSecure=listenerSecurity?listenerSecurity.secure:secureCookies;
  res.setHeader('cache-control','no-store');res.setHeader('pragma','no-cache');
  const reply=(status,value)=>{json(res,status,value);return true;};
  try{
   if(await require('./isp-connection').isEdge(db))fail('Use the central customer portal for this account',503);
   if(method==='POST'){if(!/^application\/json(?:;|$)/i.test(String(req.headers['content-type']||'')))fail('Send this request as JSON',415);sameOrigin(req,requestSecure);}
   if(pathname==='/api/customer/login'&&method==='POST'){
    const input=await readBody(req);let login='';try{login=normalizeLogin(input?.login);}catch{}
    admit(listenerSecurity?.client_address||String(req.socket?.remoteAddress||'unknown'),login||'invalid-login');
    const dummyPassword=await dummyHash(),account=login?await db.get('SELECT id,customer_id,branch_id,login,enabled,password_hash,revision FROM isp_portal_accounts WHERE login=$1',[login]):null;
    const valid=await verifyPassword(typeof input?.password==='string'?input.password:'',account?.enabled?account.password_hash:dummyPassword);
    if(!account?.enabled||!valid)fail('Invalid login or password',401);
    const token=randomBytes(32).toString('hex'),csrfToken=csrf(token),expires=new Date(Date.now()+SESSION_SECONDS*1000);
    await db.transaction(async()=>{await require('./isp-connection').writable(db);const current=await db.get('SELECT enabled,revision FROM isp_portal_accounts WHERE id=$1 FOR UPDATE',[account.id]);if(!current?.enabled||current.revision!==account.revision)fail('Invalid login or password',401);await db.query('DELETE FROM isp_portal_sessions WHERE expires_at<=now()');await db.query('DELETE FROM isp_portal_sessions WHERE token_hash IN (SELECT token_hash FROM isp_portal_sessions WHERE account_id=$1 ORDER BY created_at DESC OFFSET 4)',[account.id]);await db.query('INSERT INTO isp_portal_sessions(token_hash,account_id,account_revision,csrf_hash,expires_at) VALUES($1,$2,$3,$4,$5)',[hash(token),account.id,account.revision,hash(csrfToken),expires.toISOString()]);});
    cookie(req,res,token,SESSION_SECONDS,requestSecure);return reply(200,{user:{id:account.customer_id,login:account.login},csrfToken,expires_at:expires.toISOString()});
   }
   const session=await authenticated(db,req),account=session.account;
   if(method==='POST')mutation(req,session);
   if(pathname==='/api/customer/invoice-document'&&method==='GET')return reply(200,await require('./isp-documents').invoice(db,account.branch_id,(url||new URL(req.url,'http://localhost')).searchParams.get('invoice'),account.customer_id));
   if(pathname==='/api/customer/statement'&&method==='GET'){const p=(url||new URL(req.url,'http://localhost')).searchParams;return reply(200,await require('./isp-documents').statement(db,account.branch_id,account.customer_id,p.get('from'),p.get('to')));}
   if(pathname==='/api/customer/summary'&&method==='GET'){const checkout=require('./isp-checkout'),orders=await checkout.status(db,account);return reply(200,{...await summary(db,account),user:{id:account.customer_id,login:account.login},csrfToken:session.csrfToken,expires_at:account.expires_at,checkout:checkout.available(await require('./isp-branch-payments').resolve(db,account.branch_id,store,await paymentConfig())),checkouts:orders.orders});}
   if(pathname==='/api/customer/checkout'&&method==='GET')return reply(200,await require('./isp-checkout').status(db,account,(url||new URL(req.url,'http://localhost')).searchParams.get('order')));
   if(pathname==='/api/customer/checkout'&&method==='POST')return reply(200,await require('./isp-checkout').create(db,account,await readBody(req),await paymentConfig(),{store}));
   if(pathname==='/api/customer/logout'&&method==='POST'){await db.transaction(async()=>{await require('./isp-connection').writable(db);await db.query('DELETE FROM isp_portal_sessions WHERE account_id=$1',[account.id]);});cookie(req,res,'',0,requestSecure);return reply(200,{ok:true});}
   if(pathname==='/api/customer/password'&&method==='POST'){
    const input=await readBody(req),row=await db.get('SELECT password_hash,revision FROM isp_portal_accounts WHERE id=$1',[account.id]);if(!await verifyPassword(input?.current_password,row?.password_hash))fail('The current password is incorrect',400);const encoded=await hashPassword(input.new_password);
    await db.transaction(async()=>{await require('./isp-connection').writable(db);const latest=await db.get('SELECT revision FROM isp_portal_accounts WHERE id=$1 FOR UPDATE',[account.id]);if(latest?.revision!==account.revision||latest.revision!==row.revision)fail('Sign in again before changing the password',401);await db.query('UPDATE isp_portal_accounts SET password_hash=$1,revision=revision+1,updated_at=now() WHERE id=$2',[encoded,account.id]);await db.query('DELETE FROM isp_portal_sessions WHERE account_id=$1',[account.id]);await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[account.branch_id,'customer:'+account.id,'portal.password_changed',account.customer_id]);});cookie(req,res,'',0,requestSecure);return reply(200,{ok:true,sign_in_required:true});
   }
   const support=require('./isp-support'),actor={id:account.id,customer_id:account.customer_id,branch_id:account.branch_id,login:account.login};
   if(pathname==='/api/customer/tickets'&&method==='GET'){const result=await support.customerList(db,actor);return reply(200,{tickets:result.tickets.map(publicTicket),limit:result.limit});}
   if(pathname==='/api/customer/tickets'&&method==='POST'){const result=await support.customerCreate(db,actor,await readBody(req));return reply(200,{ticket:publicTicket(result.ticket),replayed:Boolean(result.replayed)});}
   if(pathname==='/api/customer/ticket'&&method==='GET'){const result=await support.customerDetail(db,actor,(url||new URL(req.url,'http://localhost')).searchParams.get('ticket'));return reply(200,{ticket:publicTicket(result.ticket),messages:result.messages.map(publicMessage).filter(Boolean),limits:result.limits});}
   if(pathname==='/api/customer/ticket-reply'&&method==='POST'){const body=await readBody(req);if(!body||typeof body!=='object'||Array.isArray(body))fail('Send a ticket reply');const {ticket_id,...input}=body,result=await support.customerReply(db,actor,uuid(ticket_id),input);return reply(200,{ticket:publicTicket(result.ticket),message:publicMessage(result.message),replayed:Boolean(result.replayed)});}
   return reply(404,{error:'Not found'});
  }catch(error){if(error.status===401)cookie(req,res,'',0,requestSecure);if(error.status)return reply(error.status,{error:error.message});throw error;}
 };
}

module.exports={initialize,createApi,handleAdmin,saveAccount,summary,hashPassword,verifyPassword,strongPassword,normalizeLogin,publicAccount,publicTicket,publicMessage,authenticated,tokenFrom,admit,COOKIE,SESSION_SECONDS};
