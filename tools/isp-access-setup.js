'use strict';
const {randomBytes,createHash,timingSafeEqual}=require('node:crypto');
const fail=(m,status=400)=>{throw Object.assign(Error(m),{status});};
function normalize(input){
 if(input===undefined)return null;
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['mode','username','password','mac','ip_address'].includes(k)))fail('Choose generated or manual subscriber details');
 const ip=require('./isp-subscriber-address').normalizeAddress(input.ip_address),address=ip===undefined?{}:{ip_address:ip};
 if(input.mode==='generate'){if(input.username||input.password||input.mac)fail('Generated accounts do not need manual credentials');return {mode:'generate',...address};}
 if(input.mode==='manual'){
  const username=typeof input.username==='string'?input.username.trim():'',password=input.password;
  if(!/^[A-Za-z0-9_.@-]{1,64}$/.test(username)||username.startsWith('-'))fail('PPPoE username: use 1–64 letters, numbers, dots, @, dashes or underscores');
  if(typeof password!=='string'||!/^[\x21-\x7e]{8,128}$/.test(password))fail('PPPoE password: use 8–128 printable characters without spaces');
  if(input.mac)fail('PPPoE accounts use a username and password');
  return {mode:'manual',username,password,...address};
 }
 if(input.mode==='mac'){
  const mac=String(input.mac||'').toLowerCase();if(!require('./customer-bypass').mac(mac)||input.username||input.password)fail('Enter the customer router’s valid unicast MAC address');return {mode:'mac',mac,...address};
 }
 fail('Choose Generate or Manual for the PPPoE account');
}
function publicRequest(input){if(!input)return null;const {password,...rest}=input;return rest;}
function requestDigest(input){return input?.mode==='manual'?createHash('sha256').update(input.password).digest():null;}
function sameRequest(cipher,input,store){const expected=requestDigest(input);if(!expected)return !cipher;if(!cipher||!store)return false;const actual=Buffer.from(store.decrypt(cipher),'hex');return actual.length===32&&timingSafeEqual(actual,expected);}
async function initialize(db){await db.query("CREATE TABLE IF NOT EXISTS isp_service_access_drafts(service_id uuid PRIMARY KEY REFERENCES isp_services(id),access_kind text NOT NULL CHECK(access_kind IN ('pppoe','ipoe')),mode text NOT NULL CHECK(mode IN ('generate','manual','mac')),username text NOT NULL UNIQUE,password_cipher text NOT NULL,mac text,created_by text NOT NULL,created_at timestamptz NOT NULL DEFAULT now());ALTER TABLE isp_service_access_drafts ADD COLUMN IF NOT EXISTS ip_address text NOT NULL DEFAULT '';");}
async function assertUsername(db,username,service=null){
 await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['subscriber-name:'+username]);
 const conflict=await db.get('SELECT 1 FROM isp_service_access_drafts WHERE username=$1 AND service_id IS DISTINCT FROM $2::uuid UNION ALL SELECT 1 FROM isp_service_policies WHERE username=$1 AND service_id IS DISTINCT FROM $2::uuid UNION ALL SELECT 1 FROM subscriber_accounts a LEFT JOIN isp_local_bindings b ON b.account_id=a.id WHERE a.username=$1 AND b.service_id IS DISTINCT FROM $2::uuid LIMIT 1',[username,service]);
 if(conflict)fail('That subscriber username or MAC is already assigned. Choose another.');
}
function publicDraft(d){return d?{service_id:d.service_id,access_kind:d.access_kind,mode:d.mode,username:d.username,mac:d.mac,ip_address:d.ip_address||'',password_set:Boolean(d.password_cipher),prepared:true}:null;}
async function prepare(db,store,service,input,actor){
 const b=normalize(input);if(!b){await require('./isp-subscriber-address').assertRouterAddress(db,service,'');return null;}if(!store)fail('Subscriber account setup is unavailable',503);
 if(service.kind==='ipoe'?b.mode!=='mac':service.kind!=='pppoe'||b.mode==='mac')fail('Subscriber details must match the selected plan');
 const username=b.mode==='generate'?'isp-'+service.id.replaceAll('-',''):b.mode==='manual'?b.username:b.mac;
 await assertUsername(db,username,service.id);const ip_address=await require('./isp-subscriber-address').assertRouterAddress(db,service,b.ip_address);
 const password=b.mode==='generate'?randomBytes(24).toString('base64url'):b.mode==='manual'?b.password:b.mac;
 const row=await db.get('INSERT INTO isp_service_access_drafts(service_id,access_kind,mode,username,password_cipher,mac,created_by,ip_address) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[service.id,service.kind,b.mode,username,store.encrypt(password),b.mac||null,actor,ip_address]);return publicDraft(row);
}
async function get(db,service){return db.get('SELECT * FROM isp_service_access_drafts WHERE service_id=$1',[service]);}
module.exports={initialize,normalize,publicRequest,requestDigest,sameRequest,assertUsername,publicDraft,prepare,get};
