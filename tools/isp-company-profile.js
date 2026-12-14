'use strict';

const fs=require('node:fs'),path=require('node:path'),c=require('./isp-erp-core');
const FIELDS=['display_name','legal_name','address','phone','email','website','logo_url'];
const PUBLIC_DIR=path.resolve(__dirname,'../public');
const BUNDLED_LOGOS=[['/assets/defaults/vendo-logo.svg','Default logo'],['/assets/portal-lite-logo.svg','Compact logo']];

async function initialize(db){await db.transaction(async()=>{
 await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-company-profile-ddl:'+db.schema]);
 await db.query(`CREATE TABLE IF NOT EXISTS isp_company_profile(
 id integer PRIMARY KEY CHECK(id=1),display_name text NOT NULL,legal_name text NOT NULL DEFAULT '',address text NOT NULL DEFAULT '',
 phone text NOT NULL DEFAULT '',email text NOT NULL DEFAULT '',website text NOT NULL DEFAULT '',logo_url text NOT NULL DEFAULT '',
 revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),updated_by text NOT NULL,updated_at timestamptz NOT NULL DEFAULT now());`);
 });}

function validate(input){
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['request_id','expected_revision',...FIELDS].includes(k)))c.fail('Use only the company profile fields');
 c.uuid(input.request_id);if(!Number.isSafeInteger(input.expected_revision)||input.expected_revision<0)c.fail('Reload the current company profile before saving',409);
 const p={display_name:c.text(input.display_name,160,true),legal_name:c.text(input.legal_name,200),phone:c.text(input.phone,60),email:c.text(input.email,254),website:c.text(input.website,300),logo_url:c.text(input.logo_url,300)};
 if(input.address!=null&&(typeof input.address!=='string'||input.address.length>500||/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/.test(input.address)))c.fail('Use an address of at most 500 characters');
 p.address=(input.address||'').replace(/\r\n?/g,'\n').trim();
 if(p.phone&&(!/^[+()0-9 .#xX/-]+$/.test(p.phone)||!/[0-9]/.test(p.phone)))c.fail('Enter a valid contact phone number');
 if(p.email&&!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(p.email))c.fail('Enter a valid company email address');
 if(p.website){let url;try{url=new URL(p.website);}catch{c.fail('Use a full HTTP or HTTPS website address');}if(!['https:','http:'].includes(url.protocol)||url.username||url.password||!url.hostname)c.fail('Use a full HTTP or HTTPS website address without credentials');}
 return p;
}

async function exists(db,table){return Boolean((await db.get('SELECT to_regclass($1) IS NOT NULL AS ready',[table]))?.ready);}
async function branding(db){if(!await exists(db,'settings'))return {};return Object.fromEntries((await db.all('SELECT key,value FROM settings WHERE key=ANY($1::text[])',[['brand_name','portal_logo_url']])).map(r=>[r.key,r.value]));}
function localLogo(url,{dataDir}={}){
 if(typeof url!=='string'||!/^\/assets\/[A-Za-z0-9_./-]+\.(?:png|jpe?g|webp|svg)(?:\?v=\d+)?$/.test(url))return false;
 const relative=url.split('?')[0].slice('/assets/'.length);if(relative.split('/').some(v=>!v||v==='.'||v==='..'))return false;
 const upload=relative.startsWith('uploads/'),root=upload?path.resolve(dataDir||process.env.DATA_DIR||path.join(__dirname,'../data'),'portal-assets'):PUBLIC_DIR;
 if(upload&&!/^uploads\/portal-logo\.(?:png|jpe?g|webp)$/.test(relative))return false;
 try{const resolvedRoot=fs.realpathSync(root),file=fs.realpathSync(path.join(root,upload?relative.slice('uploads/'.length):relative)),within=path.relative(resolvedRoot,file),stat=fs.statSync(file);return Boolean(within)&&within!=='..'&&!within.startsWith('..'+path.sep)&&!path.isAbsolute(within)&&stat.isFile()&&stat.size>0&&stat.size<=2*1024*1024;}catch{return false;}
}
async function logos(db,options={}){
 const saved=await branding(db),rows=BUNDLED_LOGOS.filter(([url])=>localLogo(url,options)).map(([url,label])=>({url,label}));
 if(localLogo(saved.portal_logo_url,options)&&!rows.some(r=>r.url===saved.portal_logo_url))rows.push({url:saved.portal_logo_url,label:'Current branding logo'});
 return rows;
}
async function current(db,options={}){
 const row=await db.get('SELECT display_name,legal_name,address,phone,email,website,logo_url,revision,updated_by,updated_at FROM isp_company_profile WHERE id=1');
 if(row)return row;
 const brand=await branding(db),tax=await exists(db,'isp_sales_tax_versions')?await require('./isp-sales-tax').current(db):{},branch=await db.get("SELECT name,area FROM isp_branches ORDER BY (code='MAIN') DESC,created_at,id LIMIT 1");
 return {display_name:brand.brand_name||tax.registered_name||branch?.name||'',legal_name:tax.registered_name||'',address:tax.registered_address||branch?.area||'',phone:'',email:'',website:'',logo_url:localLogo(brand.portal_logo_url,options)?brand.portal_logo_url:'',revision:0,updated_by:null,updated_at:null};
}
async function settings(db,branch,user,options={}){
 await c.allowed(db,branch,user);const profile=await current(db,options);
 return {scope:'company',configured:profile.revision>0,profile,logo_options:await logos(db,options),permissions:{manage:user.role==='owner'&&!await require('./isp-connection').isEdge(db)}};
}
async function save(db,branch,input,user,options={}){
 const p=validate(input);
 return c.run(db,branch,input,user,'company-profile.save',async()=>{
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-company-profile']);
  const previous=await db.get('SELECT revision FROM isp_company_profile WHERE id=1 FOR UPDATE');
  if((previous?.revision||0)!==input.expected_revision)c.fail('Company details changed. Reload before saving.',409);
  if(p.logo_url&&!(await logos(db,options)).some(r=>r.url===p.logo_url))c.fail('Choose an existing local logo from the listed assets');
  await db.query(`INSERT INTO isp_company_profile(id,display_name,legal_name,address,phone,email,website,logo_url,updated_by)
   VALUES(1,$1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name,legal_name=excluded.legal_name,address=excluded.address,
   phone=excluded.phone,email=excluded.email,website=excluded.website,logo_url=excluded.logo_url,updated_by=excluded.updated_by,revision=isp_company_profile.revision+1,updated_at=now()`,[p.display_name,p.legal_name,p.address,p.phone,p.email,p.website,p.logo_url,user.username]);
  await c.audit(db,branch,user,'company_profile.saved','1');return settings(db,branch,user,options);
 },{roles:['owner']});
}
async function handle({db,json,readBody,dataDir},req,res,method,route,branch,user){
 if(!['company-profile','company-profile-save'].includes(route))return false;
 if(route==='company-profile'&&method!=='GET'||route==='company-profile-save'&&method!=='POST')c.fail('Use GET to read or POST to save company details',405);
 const result=route==='company-profile'?await settings(db,branch,user,{dataDir}):await save(db,branch,await readBody(req),user,{dataDir});
 res.setHeader?.('Cache-Control','no-store');json(res,200,result);return true;
}
module.exports={initialize,validate,current,settings,save,handle,localLogo,logos,FIELDS};
