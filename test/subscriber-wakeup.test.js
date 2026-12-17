'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events'),crypto=require('node:crypto');
const {CHANNEL,createWakeup,watchDatabase,watchLinks}=require('../tools/subscriber-wakeup');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

test('early PPP link events wait for CHAP/IPCP while active unknown, mismatched or expired sessions are rejected',()=>{
 const {pppSessionState}=require('../tools/subscriber-worker'),account={kind:'pppoe',username:'test',ip_address:'100.64.10.10',enabled:true},row={username:'test',ip:account.ip_address,state:'active'};
 assert.equal(pppSessionState({username:'',ip:'0.0.0.0',state:'starting'},undefined),'pending');
 assert.equal(pppSessionState({...row,state:'starting'},account),'pending');
 assert.equal(pppSessionState(row,account),'active');
 for(const denied of [undefined,{...account,kind:'ipoe'},{...account,username:'other'},{...account,ip_address:'100.64.10.11'},{...account,enabled:false},{...account,expires_at:'2020-01-01'}])assert.equal(pppSessionState(row,denied),'terminate');
});

test('reconciliation coalesces events, retains changes during work and preserves its periodic fallback',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
 const wakeup=createWakeup({interval:70,minimum:25});
 try{
  const first=wakeup.wait();for(let i=0;i<100;i++)wakeup.signal();t.mock.timers.tick(0);assert.equal(await first,true);
  // The worker is running here; a commit must not get lost before its next wait.
  wakeup.signal();let complete=false;const second=wakeup.wait().then(value=>{complete=true;return value;});t.mock.timers.tick(24);await Promise.resolve();assert.equal(complete,false);t.mock.timers.tick(1);assert.equal(await second,true);
  complete=false;const periodic=wakeup.wait().then(value=>{complete=true;return value;});t.mock.timers.tick(69);await Promise.resolve();assert.equal(complete,false);t.mock.timers.tick(1);assert.equal(await periodic,true);
  const pending=wakeup.wait();wakeup.close();assert.equal(await pending,false);assert.equal(await wakeup.wait(),false);
 }finally{wakeup.close();}
});

test('link monitor only wakes for PPP interfaces, including split and deleted-link messages',()=>{
 const child=new EventEmitter();child.stdout=new EventEmitter();let signals=0,killed=false;child.kill=()=>{killed=true;};
 const stop=watchLinks({signal(){signals++;}},{launch(bin,args){assert.equal(bin,'/usr/sbin/ip');assert.deepEqual(args,['-o','monitor','link']);return child;}});
 child.stdout.emit('data',Buffer.from('12: eno1: <UP>\n13: qtrunk.100: <UP>\n'));assert.equal(signals,0);
 child.stdout.emit('data',Buffer.from('14: vpp'));assert.equal(signals,0);
 child.stdout.emit('data',Buffer.from('p2: <POINTOPOINT,UP>\n'));assert.equal(signals,1);
 child.stdout.emit('data',Buffer.from('Deleted 14: vppp2: <POINTOPOINT>\n'));assert.equal(signals,2);
 stop();assert.equal(killed,true);child.emit('close');
});

test('PostgreSQL wakeups follow commits, isolate schemas and ignore accounting and command completion',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 const previous={DATABASE_URL:process.env.DATABASE_URL,PG_SCHEMA:process.env.PG_SCHEMA};process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='wakeup_'+crypto.randomBytes(8).toString('hex');
 const db=new(require('../postgres-db').PostgresDatabase)();let stop,signals=0;const errors=[];
 async function until(predicate){for(let i=0;i<50;i++){if(predicate())return;await sleep(20);}assert.fail('PostgreSQL notification was not delivered');}
 try{
  await db.initialize();await require('../tools/subscribers').initialize(db);
  stop=await watchDatabase(db,{signal(){signals++;}},{onError:m=>errors.push(m)});assert.deepEqual(errors,[]);signals=0;
  await db.query("SELECT pg_notify($1,$2)",[CHANNEL,'unrelated_schema']);await sleep(60);assert.equal(signals,0);
  await assert.rejects(db.transaction(async()=>{await db.query("INSERT INTO subscriber_commands(id,username) VALUES('rollback','test')");await sleep(40);assert.equal(signals,0);throw Error('rollback');}),/rollback/);
  await sleep(60);assert.equal(signals,0);
  await db.transaction(async()=>{await db.query("INSERT INTO subscriber_commands(id,username) VALUES('command','test')");await sleep(40);assert.equal(signals,0);});
  await until(()=>signals===1);signals=0;
  await db.query("UPDATE subscriber_commands SET state='complete' WHERE id='command'");await sleep(60);assert.equal(signals,0);
  await db.query("INSERT INTO subscriber_accounts(kind,username,password_cipher,ip_address,download_kbps,upload_kbps) VALUES('pppoe','test','fixture','100.64.10.10',1000,1000)");await until(()=>signals===1);signals=0;
  await db.query("UPDATE subscriber_accounts SET bytes_in=bytes_in+10,bytes_out=bytes_out+20 WHERE username='test'");await sleep(60);assert.equal(signals,0);
  await db.query("UPDATE subscriber_accounts SET enabled=false,updated_at=now() WHERE username='test'");await until(()=>signals===1);signals=0;
  await db.query("DELETE FROM subscriber_accounts WHERE username='test'");await until(()=>signals===1);
  assert.deepEqual(errors,[]);
 }finally{if(stop)await stop();await db.query('DROP SCHEMA "'+db.schema+'" CASCADE');await db.close();for(const [key,value]of Object.entries(previous))if(value===undefined)delete process.env[key];else process.env[key]=value;}
});
