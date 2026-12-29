'use strict';
async function pendingWorkers(db,{now=Date.now()}={}){
 const {rows}=await db.query("SELECT worker,revision,applied_at,error,COALESCE((SELECT revision FROM network_changes ORDER BY created_at DESC LIMIT 1),'baseline') expected_revision FROM network_worker_state WHERE worker IN ('wan','vlan','access')");
 return ['wan','vlan','access'].flatMap(worker=>{
  const row=rows.find(r=>r.worker===worker),age=row?now-new Date(row.applied_at).getTime():NaN;
  const reason=!row?'has not reported':row.error?'reported an apply error':row.revision!==row.expected_revision?'has not applied the current revision':!Number.isFinite(age)||age< -10000||age>120000?'has no recent acknowledgement':null;
  return reason?[`${worker}: ${reason}`]:[];
 });
}
if(require.main===module){
 (async()=>{const db=new (require('../postgres-db').PostgresDatabase)();try{const pending=await pendingWorkers(db);if(pending.length)throw Error(pending.join('; '));}finally{await db.close();}})().catch(e=>{console.error('Gateway readiness:',e.message);process.exitCode=1;});
}
module.exports={pendingWorkers};
