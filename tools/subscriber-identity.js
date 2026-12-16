'use strict';

const fail=(status=400)=>{throw Object.assign(Error('That subscriber username or MAC is already assigned. Choose another.'),{status});};
async function exists(db,table){return Boolean((await db.get('SELECT to_regclass($1) IS NOT NULL AS ready',[table]))?.ready);}
async function assertUsername(db,username){
 await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['subscriber-name:'+username]);
 if(await db.get('SELECT 1 FROM subscriber_accounts WHERE username=$1 LIMIT 1',[username]))fail(409);
 // Retired project records still reserve identities. Read them only when the
 // retained tables exist; a fresh manual-network installation needs no project.
 for(const table of ['isp_service_access_drafts','isp_service_policies']){
  if(await exists(db,table)&&await db.get('SELECT 1 FROM '+table+' WHERE username=$1 LIMIT 1',[username]))fail();
 }
}
module.exports={assertUsername};
