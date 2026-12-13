'use strict';

// NAS credential operations are durable database settings changes only.
// This module never opens a NAS socket or changes a RADIUS listener.
const {randomUUID,randomBytes}=require('node:crypto'),core=require('./isp-erp-core');
const ROUTES=new Set(['radius-client','radius-rotate','radius-revoke']);
function actor(user){
 const id=String(user?.user_id??user?.id??'');
 if(!/^[1-9]\d{0,19}$/.test(id)||!['owner','admin'].includes(user?.role))core.fail('Authenticated administrator identity required',403);
 return {id,username:core.text(user.username,160,true)};
}
function normalize(route,body){
 if(!ROUTES.has(route))core.fail('Unsupported NAS credential operation',404);
 if(!body||typeof body!=='object'||Array.isArray(body))core.fail('Send a NAS settings object');
 const create=route==='radius-client',keys=create?['request_id','gateway_id','name','address','expected_revision']:['request_id','id','expected_revision'];
 if(Object.keys(body).some(k=>!keys.includes(k)))core.fail('Unsupported NAS credential field');
 const request_id=core.uuid(body.request_id),expected_revision=body.expected_revision;
 if(!Number.isSafeInteger(expected_revision)||expected_revision<(create?0:1)||create&&expected_revision!==0)core.fail('Reload the NAS client revision before saving');
 if(!create)return {request_id,id:core.uuid(body.id),expected_revision};
 const gateway_id=core.uuid(body.gateway_id),name=core.text(body.name,128,true),address=core.text(body.address,45,true);
 if(!require('./isp-radius').privateIP(address))core.fail('NAS source must be a stable private or VPN IPv4 address');
 return {request_id,gateway_id,name,address,expected_revision};
}
function fingerprint(route,body){return core.hash({route,body});}
async function initialize(db){
 await db.transaction(async()=>{
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['isp-radius-settings-ddl:'+db.schema]);
  await db.query(`
   ALTER TABLE isp_radius_clients ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1;
   CREATE TABLE IF NOT EXISTS isp_radius_setting_requests(
    branch_id uuid NOT NULL REFERENCES isp_branches(id),request_id uuid NOT NULL,
    actor_id text NOT NULL,actor text NOT NULL,operation text NOT NULL,fingerprint text NOT NULL,
    client_id uuid NOT NULL REFERENCES isp_radius_clients(id),client_revision bigint NOT NULL,
    result_cipher text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(branch_id,request_id));
   CREATE INDEX IF NOT EXISTS isp_radius_settings_client ON isp_radius_setting_requests(client_id,created_at);
   DROP TRIGGER IF EXISTS isp_radius_setting_requests_immutable ON isp_radius_setting_requests;
   CREATE TRIGGER isp_radius_setting_requests_immutable BEFORE UPDATE OR DELETE ON isp_radius_setting_requests
    FOR EACH ROW EXECUTE FUNCTION isp_immutable();
  `);
 });
}
async function access(db,branch,user){actor(user);await core.allowed(db,branch,user,['owner','admin'],true);}
async function mutate(db,store,branch,route,input,user){
 const who=actor(user),b=normalize(route,input),branchId=core.uuid(branch),digest=fingerprint(route,b);
 try{return await db.transaction(async()=>{
  await access(db,branchId,user);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['radius-settings-request:'+branchId+':'+b.request_id]);
  const prior=await db.get('SELECT * FROM isp_radius_setting_requests WHERE branch_id=$1 AND request_id=$2',[branchId,b.request_id]);
  if(prior){
   if(prior.actor_id!==who.id||prior.actor!==who.username||prior.operation!==route||prior.fingerprint!==digest)core.fail('This request ID was already used for different NAS settings',409);
   const current=await db.get('SELECT c.id,c.revision,c.enabled,g.revoked FROM isp_radius_clients c JOIN isp_gateways g ON g.id=c.gateway_id AND g.branch_id=c.branch_id WHERE c.id=$1 AND c.branch_id=$2 FOR SHARE OF c,g',[prior.client_id,branchId]);
   const secretResult=route!=='radius-revoke';
   if(!current||current.revision!==prior.client_revision||secretResult&&(!current.enabled||current.revoked)||!secretResult&&current.enabled)core.fail('The NAS client changed or was revoked. This older credential result is no longer current; reload the client.',409);
   const result=JSON.parse(store.decrypt(prior.result_cipher));
   return {...result,replayed:true};
  }
  let row,result;
  if(route==='radius-client'){
   await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['radius-settings-address:'+b.address]);
   const gateway=await db.get('SELECT id FROM isp_gateways WHERE id=$1 AND branch_id=$2 AND NOT revoked FOR SHARE',[b.gateway_id,branchId]);
   if(!gateway)core.fail('Gateway not found in this branch',404);
   const secret=randomBytes(32).toString('hex');
   row=await db.get('INSERT INTO isp_radius_clients(id,branch_id,gateway_id,name,address,secret_cipher,enabled,revision) VALUES($1,$2,$3,$4,$5,$6,true,1) RETURNING id,name,revision,enabled',[randomUUID(),branchId,b.gateway_id,b.name,b.address,store.encrypt(secret)]);
   result={...row,secret};
  }else{
   // Lock the client before checking its revision or replacing its secret.
   row=await db.get('SELECT c.*,g.revoked AS gateway_revoked FROM isp_radius_clients c JOIN isp_gateways g ON g.id=c.gateway_id AND g.branch_id=c.branch_id WHERE c.id=$1 AND c.branch_id=$2 FOR UPDATE OF c FOR SHARE OF g',[b.id,branchId]);
   if(!row)core.fail('NAS client not found in this branch',404);
   if(row.revision!==b.expected_revision)core.fail('NAS client changed. Reload before rotating or revoking its credential.',409);
   if(route==='radius-rotate'){
    if(row.gateway_revoked)core.fail('The gateway is revoked. Review gateway access before rotating this NAS credential.',409);
    const secret=randomBytes(32).toString('hex');
    row=await db.get('UPDATE isp_radius_clients SET secret_cipher=$1,enabled=true,revision=revision+1 WHERE id=$2 RETURNING id,name,revision,enabled',[store.encrypt(secret),b.id]);
    result={...row,secret};
   }else{
    row=await db.get('UPDATE isp_radius_clients SET enabled=false,revision=revision+1 WHERE id=$1 RETURNING id,name,revision,enabled',[b.id]);
    result={ok:true,...row};
   }
  }
  await db.query('INSERT INTO isp_radius_setting_requests(branch_id,request_id,actor_id,actor,operation,fingerprint,client_id,client_revision,result_cipher) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[branchId,b.request_id,who.id,who.username,route,digest,row.id,row.revision,store.encrypt(JSON.stringify(result))]);
  await db.query('INSERT INTO isp_audit(branch_id,actor,action,record_id) VALUES($1,$2,$3,$4)',[branchId,who.username,route.replace('radius-','radius.'),row.id]);
  return {...result,replayed:false};
 });}catch(error){
  if(error.code==='23505')core.fail('A NAS client already uses this source address. Reload the existing client instead of creating another.',409);
  throw error;
 }
}
async function handle({db,store,json,readBody},req,res,method,route,branch,user){
 if(!ROUTES.has(route))return false;
 actor(user);if(method!=='POST')core.fail('Use POST for NAS credential settings',405);
 const result=await mutate(db,store,branch,route,await readBody(req),user);
 res.setHeader?.('Cache-Control','no-store');json(res,route==='radius-revoke'?200:201,result);return true;
}
module.exports={initialize,handle,mutate,normalize,fingerprint,actor};
