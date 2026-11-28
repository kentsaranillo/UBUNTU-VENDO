'use strict';
// Runs only against a deliberately named private clone. Never point the test
// server or synthetic coin/voucher requests at production.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {spawn}=require('node:child_process');
const {Pool}=require('pg');
const {PostgresDatabase}=require('../postgres-db');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const quantile=(a,p)=>a.length?[...a].sort((x,y)=>x-y)[Math.min(a.length-1,Math.floor(a.length*p))]:0;
const summary=a=>({samples:a.length,p50_ms:+quantile(a,.5).toFixed(2),p95_ms:+quantile(a,.95).toFixed(2),p99_ms:+quantile(a,.99).toFixed(2),max_ms:+Math.max(0,...a).toFixed(2)});
async function main(){
  const url=process.env.TEST_DATABASE_URL;
  if(!url||!/^vendo_(load|perf)_/.test(decodeURIComponent(new URL(url).pathname.slice(1))))throw new Error('TEST_DATABASE_URL must name a private vendo_load_* or vendo_perf_* clone');
  process.env.DATABASE_URL=url;process.env.PG_SCHEMA='public';
  const db=new PostgresDatabase();
  const prod=new Pool({connectionString:process.env.PRODUCTION_DATABASE_URL||'postgresql:///vendoos?host=/var/run/postgresql',max:2,statement_timeout:2500,connectionTimeoutMillis:2500,application_name:'vendo-load-observer'});
  const port=3091,base='http://127.0.0.1:'+port;
  const nonce=crypto.randomBytes(4).toString('hex');
  const dir=path.resolve(process.env.PERF_OUTPUT_DIR||path.join(__dirname,'../output/postgres-performance'));
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const report={created_at:new Date().toISOString(),scope:'private production-data clone; loopback HTTP; shared server hardware',database:decodeURIComponent(new URL(url).pathname.slice(1)),simulated_stations:1000,simulated_customer_zones:50,tiers:[],financial:{},production:{health_ms:[],station_age_seconds:[],failures:0},postgres:{max_lock_waiters:0,max_lock_wait_ms:0,sqlstates:{}},tables:[]};
  let child,monitor,monitorBusy=false,stopped=false,abortReason='',sequence=0,adminToken;
  const log=fs.openSync(path.join(dir,'test-server.log'),'w',0o600);
  const mac=i=>('02:FA:'+nonce.slice(0,2)+':'+nonce.slice(2,4)+':'+((i>>8)&255).toString(16).padStart(2,'0')+':'+(i&255).toString(16).padStart(2,'0')).toUpperCase();
  const samples=[];
  function check(value,message){if(!value)throw new Error(message);}
  async function request(route,{headers={},body,expected=[200],timeout=15000}={}){
    const start=performance.now();let status=0,data;
    try{
      const r=await fetch(base+route,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(timeout)});
      status=r.status;data=await r.json();
      return {status,data,ms:performance.now()-start,ok:expected.includes(status)};
    }catch{return {status,data,ms:performance.now()-start,ok:false};}
  }
  try{
    const before=await db.get('SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()');
    const zoneIds=[];
    for(let i=0;i<50;i++)zoneIds.push((await db.get(`INSERT INTO zones(code,name,subnet,gateway,managed,vlan_id,parent_if,dhcp_start,dhcp_end,netmask) VALUES($1,$2,$3,$4,1,$5,'load-test',$6,$7,'255.255.255.0') RETURNING id`,['load-'+nonce+'-'+i,'Load zone '+i,`198.18.${i}.0/24`,`198.18.${i}.1`,2000+i,`198.18.${i}.20`,`198.18.${i}.254`])).id);
    const rate=(await db.get("INSERT INTO rates(name,price_centavos,duration_seconds,rate_limit,is_default) VALUES('Load test 60 seconds',100,60,'5M/5M',1) RETURNING id")).id;
    const stations=[],customers=[];
    const now=new Date().toISOString(),expiry=new Date(Date.now()+7200000).toISOString();
    await db.transaction(async()=>{
      for(let i=0;i<1000;i++){
        const token=crypto.randomBytes(20).toString('hex'),zoneIndex=Math.floor(i/20),hardware='LOAD-'+nonce+'-'+i;
        const machine=await db.get(`INSERT INTO machines(hardware_id,name,zone_id,token_hash,board,last_seen_at,firmware_version,last_status_json) VALUES($1,$2,$3,$4,'ESP8266',$5,'load-simulation',$6) RETURNING id`,[hardware,'Load station '+i,zoneIds[zoneIndex],sha(token),now,JSON.stringify({uptime_seconds:100,free_heap:20000,rssi:-50})]);
        await db.query('INSERT INTO machine_rates VALUES($1,$2)',[machine.id,rate]);
        stations.push({id:machine.id,hardware,headers:{'x-vendo-device':hardware,authorization:'Bearer '+token}});
        const key=crypto.randomBytes(20).toString('hex');
        const identity=(await db.get('INSERT INTO device_identities(token_hash,zone_id,last_mac) VALUES($1,$2,$3) RETURNING id',[sha(key),zoneIds[zoneIndex],mac(i)])).id;
        const ip=`198.18.${zoneIndex}.${100+i%20}`;
        await db.query("INSERT INTO access_entitlements(zone_id,client_mac,status,expires_at,remaining_seconds,rate_limit,ip_address,identity_id) VALUES($1,$2,'active',$3,0,'5M/5M',$4,$5)",[zoneIds[zoneIndex],mac(i),expiry,ip,identity]);
        customers.push({headers:{'x-test-client-mac':mac(i),'x-test-client-ip':ip,'x-vendo-device-key':key}});
      }
    });
    const username='load.qa.'+nonce,password=crypto.randomBytes(20).toString('hex'),salt=crypto.randomBytes(16).toString('hex');
    await db.query("INSERT INTO admin_users(username,password_salt,password_hash,role) VALUES($1,$2,$3,'admin')",[username,salt,crypto.scryptSync(password,salt,64).toString('hex')]);
    child=spawn(process.env.NODE_BINARY||process.execPath,[process.env.PERF_SERVER_ENTRY||path.resolve(__dirname,'../server.js')],{env:{...process.env,DATABASE_URL:url,HOST:'127.0.0.1',PORT:String(port),DATA_DIR:path.join(dir,'data'),BACKUP_DIR:path.join(dir,'backups'),PORTAL_URL:base+'/',ADMIN_PASSWORD:password,PROVISION_KEY:crypto.randomBytes(32).toString('hex'),ALLOW_TEST_MAC:'1',DISABLE_SYSTEM_POWER:'1'},stdio:['ignore',log,'pipe']});
    child.stderr.on('data',chunk=>{fs.writeSync(log,chunk);for(const m of chunk.toString().matchAll(/code:\s*'([A-Z0-9]{5})'/g))report.postgres.sqlstates[m[1]]=(report.postgres.sqlstates[m[1]]||0)+1;});
    for(let i=0;i<100;i++){if((await request('/health')).ok)break;await sleep(100);}
    const login=await request('/api/admin/login',{body:{username,password}});check(login.ok,'Load admin login failed');adminToken=login.data.token;
    const admin={authorization:'Bearer '+adminToken};
    async function observe(){
      if(monitorBusy)return;monitorBusy=true;
      try{
        const t=performance.now();const health=await fetch('http://127.0.0.1:3080/health',{signal:AbortSignal.timeout(2500)});await health.arrayBuffer();
        const elapsed=performance.now()-t;report.production.health_ms.push(elapsed);
        if(!health.ok||elapsed>2000)report.production.failures++;
        const station=await prod.query('SELECT last_seen_at FROM machines WHERE id=1');
        if(station.rows[0]?.last_seen_at)report.production.station_age_seconds.push((Date.now()-Date.parse(station.rows[0].last_seen_at))/1000);
        const locks=await db.get("SELECT count(*) FILTER(WHERE wait_event_type='Lock') AS n,COALESCE(max(extract(epoch FROM clock_timestamp()-query_start)*1000) FILTER(WHERE wait_event_type='Lock'),0) AS ms FROM pg_stat_activity WHERE datname=current_database() AND state='active'");
        report.postgres.max_lock_waiters=Math.max(report.postgres.max_lock_waiters,Number(locks.n));report.postgres.max_lock_wait_ms=Math.max(report.postgres.max_lock_wait_ms,Number(locks.ms));
        if(report.production.failures>=3){stopped=true;abortReason='Production health guard stopped the test';}
      }catch{report.production.failures++;if(report.production.failures>=3){stopped=true;abortReason='Production observer failed';}}
      finally{monitorBusy=false;}
    }
    monitor=setInterval(observe,1000);await observe();
    const context=await request('/api/public/context',customers[0]);report.baseline_context_ms=context.ms;check(context.ok,'Customer context failed');
    const tableNames=await db.all("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
    await Promise.all(tableNames.map(async r=>{const t=performance.now();const result=await db.get('SELECT count(*) AS n FROM "'+r.tablename.replaceAll('"','""')+'"');report.tables.push({table:r.tablename,rows:Number(result.n),ms:+(performance.now()-t).toFixed(2)});}));
    for(const concurrency of [10,50,100,200]){
      if(stopped)break;const latencies=[],statuses={},operations={};let errors=0;
      const start=performance.now(),until=start+8000;
      await Promise.all(Array.from({length:concurrency},async()=>{
        while(!stopped&&performance.now()<until){
          const n=sequence++,i=n%1000,kind=n%20;let route,opts,op;
          if(kind<10){op='heartbeat';route='/api/device/heartbeat';opts={headers:stations[i].headers,body:{firmware_version:'load-simulation',uptime_seconds:100+n,free_heap:20000,rssi:-50}};}
          else if(kind<17){op='access';route='/api/public/access';opts=customers[i];}
          else if(kind<19){op='portal-context';route='/api/public/context';opts=customers[i];}
          else{op='admin-summary';route='/api/admin/summary';opts={headers:admin};}
          const r=await request(route,opts);latencies.push(r.ms);statuses[r.status]=(statuses[r.status]||0)+1;(operations[op]||= []).push(r.ms);if(!r.ok)errors++;
        }
      }));
      const elapsed=(performance.now()-start)/1000;
      report.tiers.push({concurrency,requests:latencies.length,seconds:+elapsed.toFixed(2),requests_per_second:+(latencies.length/elapsed).toFixed(1),errors,statuses,...summary(latencies),operations:Object.fromEntries(Object.entries(operations).map(([k,v])=>[k,summary(v)]))});
      console.log(JSON.stringify({progress:'load-tier',...report.tiers.at(-1)}));
    }
    if(stopped)throw new Error(abortReason);
    const client={headers:{'x-test-client-mac':mac(2000),'x-test-client-ip':'198.18.0.100'}};
    const opened=await request('/api/public/sessions',{...client,body:{machine_id:stations[0].id},expected:[201]});check(opened.ok,'Coin session did not open');
    const session=opened.data;
    const duplicates=await Promise.all(Array.from({length:100},()=>request('/api/device/pulse',{headers:stations[0].headers,body:{session_id:session.id,pulse_id:'load-duplicate-'+nonce,value_centavos:100}})));
    check(duplicates.every(r=>r.ok),'Duplicate pulse HTTP error');
    const pulses=await Promise.all(Array.from({length:100},(_,i)=>request('/api/device/pulse',{headers:stations[0].headers,body:{session_id:session.id,pulse_id:'load-'+nonce+'-'+i,value_centavos:100}})));
    check(pulses.every(r=>r.ok),'Distinct pulse HTTP error');
    const completions=await Promise.all(Array.from({length:100},()=>request('/api/public/sessions/'+session.id+'/complete',{headers:{...client.headers,authorization:'Bearer '+session.token},body:{}})));
    check(completions.every(r=>r.ok),'Completion HTTP error');
    const coin=await db.get('SELECT amount_centavos,credited_seconds,status FROM coin_sessions WHERE id=$1',[session.id]);
    const sales=await db.get('SELECT count(*) AS n,sum(amount_centavos) AS amount FROM sales WHERE session_id=$1',[session.id]);
    const cash=await db.get('SELECT cash_on_hand_centavos AS n FROM machines WHERE id=$1',[stations[0].id]);
    check(Number(coin.amount_centavos)===10100&&Number(coin.credited_seconds)===6060&&Number(sales.n)===1&&Number(sales.amount)===10100&&Number(cash.n)===10100,'Coin reconciliation failed');
    report.financial.coins={duplicate_retries:100,distinct_pulses:100,completion_requests:100,recorded_pulses:101,sales:1,amount_centavos:10100,credited_seconds:6060,latency_ms:summary([...duplicates,...pulses,...completions].map(r=>r.ms)),passed:true};
    async function voucher(code){await db.query("INSERT INTO vouchers(code_hash,code_hint,code_value,batch_code,duration_seconds,price_centavos,rate_limit) VALUES($1,$2,$2,$3,60,100,'5M/5M')",[sha(code),code,'LOAD-'+nonce]);}
    const code='LOAD-RACE-'+nonce.toUpperCase();await voucher(code);
    const race=await Promise.all(Array.from({length:100},(_,i)=>request('/api/public/vouchers/redeem',{headers:{'x-test-client-mac':mac(3000+i),'x-test-client-ip':'198.18.0.100'},body:{code},expected:[200,400]})));
    check(race.every(r=>r.ok)&&race.filter(r=>r.status===200).length===1,'Voucher race reconciliation failed');
    report.financial.voucher_race={requests:100,redeemed:1,rejected_as_already_used:99,latency_ms:summary(race.map(r=>r.ms)),passed:true};
    const codes=[];for(let i=0;i<100;i++){const code='LOAD-UNIQUE-'+nonce.toUpperCase()+'-'+i;await voucher(code);codes.push(code);}
    const independent=await Promise.all(codes.map((code,i)=>request('/api/public/vouchers/redeem',{headers:{'x-test-client-mac':mac(4000+i),'x-test-client-ip':'198.18.0.100'},body:{code}})));
    check(independent.every(r=>r.ok),'Independent voucher redemption failed');
    report.financial.independent_vouchers={requests:100,redeemed:100,latency_ms:summary(independent.map(r=>r.ms)),passed:true};
    const after=await db.get('SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()');report.postgres.deadlocks_delta=Number(after.deadlocks)-Number(before.deadlocks);
    check(report.postgres.deadlocks_delta===0,'Deadlocks detected');
    check(!Object.keys(report.postgres.sqlstates).some(c=>['55P03','40P01','53300','57014'].includes(c)),'Database timeout or connection exhaustion detected');
    report.passed=report.tiers.every(t=>t.errors===0);
    if(!report.passed)process.exitCode=1;
  }catch(error){report.passed=false;report.error=error.message;process.exitCode=1;}
  finally{
    clearInterval(monitor);while(monitorBusy)await sleep(20);
    report.production.health=summary(report.production.health_ms);delete report.production.health_ms;
    report.production.max_station_age_seconds=+Math.max(0,...report.production.station_age_seconds).toFixed(2);delete report.production.station_age_seconds;
    if(child&&child.exitCode===null){child.kill();await Promise.race([new Promise(r=>child.once('exit',r)),sleep(6000)]);if(child.exitCode===null)child.kill('SIGKILL');}
    fs.closeSync(log);await db.close();await prod.end();
    fs.writeFileSync(path.join(dir,'report.json'),JSON.stringify(report,null,2),{mode:0o600});
    console.log(JSON.stringify(report,null,2));
  }
}
main().catch(e=>{console.error('Load test setup failed:',e.message);process.exitCode=1;});
