'use strict';
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
async function deleteCustomers(db,ids,{event=async()=>{},actor='admin'}={}){
 if(!Array.isArray(ids)||!ids.length||ids.length>500||ids.some(id=>!Number.isSafeInteger(id)||id<1))fail('Select 1–500 valid customer records.');const unique=[...new Set(ids)].sort((a,b)=>a-b);
 return db.transaction(async()=>{const read=async()=> (await db.query('SELECT id,zone_id,client_mac FROM access_entitlements WHERE id=ANY($1::bigint[]) ORDER BY id',[unique])).rows;const before=await read();if(before.length!==unique.length)fail('One or more customers changed. Refresh the list and select again.',409);
 const keys=[...new Set(before.map(r=>JSON.stringify([String(r.zone_id),r.client_mac])))].sort();for(const key of keys)await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[key]);
 const current=await read();if(current.length!==before.length||current.some((r,i)=>r.zone_id!==before[i].zone_id||r.client_mac!==before[i].client_mac))fail('One or more customers changed. Refresh the list and select again.',409);
 const pending=(await db.query("SELECT id FROM coin_sessions WHERE (zone_id,client_mac) IN (SELECT zone_id,client_mac FROM access_entitlements WHERE id=ANY($1::bigint[])) AND (status='open' OR recovery_pending=1) LIMIT 1",[unique])).rows[0];if(pending)fail('Finish or recover coin insertion for the selected customers before deleting them.',409);
 const result=await db.query('DELETE FROM access_entitlements WHERE id=ANY($1::bigint[]) RETURNING id',[unique]);if(result.rowCount!==unique.length)fail('Customers changed. Refresh and select again.',409);await event('warning',unique.length===1?'access.deleted':'access.batch_deleted',unique.length+' customer access record(s) deleted',{actor,access_ids:unique});return {deleted_count:result.rowCount,ids:unique};
 });
}
module.exports={deleteCustomers};
