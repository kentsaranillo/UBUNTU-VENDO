'use strict';
// Run locally on the server with its root-owned environment loaded. Never
// print credentials, bearer tokens or customer record contents.
const {PostgresDatabase}=require('../postgres-db');
async function main(){
  const db=new PostgresDatabase();
  const base='http://127.0.0.1:'+(process.env.PORT||3080);
  const report={};
  try{
    report.health=(await fetch(base+'/health')).status;
    report.database=(await db.get('SELECT current_database() AS name')).name;
    report.tables=Number((await db.get("SELECT count(*) AS n FROM information_schema.tables WHERE table_schema='public'")).n);
    const login=await fetch(base+'/api/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:process.env.ADMIN_USERNAME||'admin',password:process.env.ADMIN_PASSWORD})});
    report.admin_login=login.status;
    if(login.ok){
      const {token}=await login.json();
      const headers={authorization:'Bearer '+token};report.modules={};
      for(const route of ['summary','capacity','network','zones','machines','rates','vouchers','sales','collections','backups','firmware','settings','payments/status','campaigns']){
        const response=await fetch(base+'/api/admin/'+route,{headers});
        report.modules[route]=response.status;
        if(route==='capacity'&&response.ok)report.engine=(await response.json()).database.engine;
        else await response.arrayBuffer();
      }
      const backup=await fetch(base+'/api/admin/backups',{method:'POST',headers:{...headers,'content-type':'application/json'},body:'{}'});
      report.backup_status=backup.status;
      if(backup.ok)report.backup=(await backup.json()).name;
      else await backup.arrayBuffer();
      await fetch(base+'/api/admin/logout',{method:'POST',headers:{...headers,'content-type':'application/json'},body:'{}'});
    }
    console.log(JSON.stringify(report,null,2));
    if(report.health!==200||report.tables!==29||report.admin_login!==200||report.backup_status!==201||Object.values(report.modules||{}).some(s=>s!==200))process.exitCode=1;
  }finally{await db.close();}
}
main().catch(()=>{console.error('PostgreSQL live smoke check failed');process.exitCode=1;});
