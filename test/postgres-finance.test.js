'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {createPostgresStore}=require('../postgres-store');
const {createPostgresFinance}=require('../postgres-finance');

test('native PostgreSQL: concurrent financial requests preserve money and time', {skip:!process.env.TEST_DATABASE_URL}, async()=>{
  const schema='finance_test_'+crypto.randomBytes(8).toString('hex');
  const admin=createPostgresStore({connectionString:process.env.TEST_DATABASE_URL});
  let db;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    if(process.env.TEST_PG_RUNTIME==='1'){
      process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA=schema;
      db=new (require('../postgres-db').PostgresDatabase)();
    } else db=createPostgresStore({connectionString:process.env.TEST_DATABASE_URL,max:10,options:`-c search_path=${schema},pg_catalog`});
    await db.query(`
      CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE zones(id BIGINT PRIMARY KEY);
      CREATE TABLE machines(id BIGINT PRIMARY KEY,enabled BIGINT DEFAULT 1,cash_on_hand_centavos BIGINT DEFAULT 0,lifetime_coin_centavos BIGINT DEFAULT 0,last_coin_at TEXT,updated_at TEXT);
      CREATE TABLE rates(id BIGINT PRIMARY KEY,zone_id BIGINT,enabled BIGINT DEFAULT 1,is_default BIGINT DEFAULT 1,sort_order BIGINT DEFAULT 0,price_centavos BIGINT,duration_seconds BIGINT,rate_limit TEXT);
      CREATE TABLE machine_rates(machine_id BIGINT,rate_id BIGINT REFERENCES rates(id));
      CREATE TABLE coin_sessions(id BIGINT PRIMARY KEY,machine_id BIGINT REFERENCES machines(id),zone_id BIGINT,client_mac TEXT,client_ip TEXT,status TEXT DEFAULT 'open',recovery_pending BIGINT DEFAULT 0,amount_centavos BIGINT DEFAULT 0,credited_seconds BIGINT DEFAULT 0,lease_expires_at TEXT,completed_at TEXT);
      CREATE UNIQUE INDEX one_open_session ON coin_sessions(machine_id) WHERE status='open';
      CREATE TABLE coin_pulses(id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,machine_id BIGINT REFERENCES machines(id),session_id BIGINT REFERENCES coin_sessions(id),pulse_id TEXT,value_centavos BIGINT CHECK(value_centavos>0),UNIQUE(machine_id,pulse_id));
      CREATE TABLE access_entitlements(id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,zone_id BIGINT,client_mac TEXT,status TEXT,expires_at TEXT,remaining_seconds BIGINT DEFAULT 0,rate_limit TEXT,ip_address TEXT,last_machine_id BIGINT,first_seen_at TEXT,last_seen_at TEXT,updated_at TEXT,auto_reconnect BIGINT DEFAULT 0,UNIQUE(zone_id,client_mac));
      CREATE TABLE sales(id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,machine_id BIGINT,zone_id BIGINT,client_mac TEXT,method TEXT,amount_centavos BIGINT,credited_seconds BIGINT,session_id BIGINT UNIQUE,reference TEXT);
      CREATE TABLE vouchers(id BIGINT PRIMARY KEY,code_hash TEXT UNIQUE,status TEXT DEFAULT 'unused',expires_at TEXT,duration_seconds BIGINT,rate_limit TEXT,batch_code TEXT,price_centavos BIGINT,used_by_mac TEXT,used_at TEXT);
      CREATE TABLE device_identities(id BIGINT PRIMARY KEY,zone_id BIGINT,last_mac TEXT);
      CREATE TABLE loyalty_ledger(identity_id BIGINT,points BIGINT,reason TEXT,reference TEXT UNIQUE);
      CREATE TABLE events(level TEXT,type TEXT,message TEXT,details_json TEXT);
      INSERT INTO zones VALUES(1);
      INSERT INTO machines(id) VALUES(1),(2);
      INSERT INTO rates(id,zone_id,price_centavos,duration_seconds,rate_limit) VALUES(1,1,100,60,'5M/5M');
      INSERT INTO device_identities VALUES(1,1,'02:00:00:00:00:01');
    `);
    const now=Date.now();
    const finance=createPostgresFinance(db,{clock:()=>now});
    const mac='02:00:00:00:00:01';
    await db.query('INSERT INTO coin_sessions(id,machine_id,zone_id,client_mac,lease_expires_at) VALUES(1,1,1,$1,$2)',[mac,new Date(now+60000).toISOString()]);
    const report={machineId:1,sessionId:1,pulseId:'pulse-one',valueCentavos:100};
    const duplicate=await Promise.all(Array.from({length:30},()=>finance.recordPulse(report)));
    assert.equal(duplicate.filter(r=>!r.duplicate).length,1);
    assert.equal(Number((await db.get('SELECT cash_on_hand_centavos FROM machines WHERE id=1')).cash_on_hand_centavos),100);
    await assert.rejects(finance.recordPulse({...report,valueCentavos:200}),/conflicts/);
    await Promise.all(Array.from({length:19},(_,i)=>finance.recordPulse({...report,pulseId:'pulse-'+(i+2)})));
    assert.equal(Number((await db.get('SELECT amount_centavos FROM coin_sessions WHERE id=1')).amount_centavos),2000);
    const completed=await Promise.all(Array.from({length:20},()=>finance.completeSession(1)));
    assert.equal(completed.filter(r=>!r.duplicate).length,1);
    assert.equal((await finance.state(1,mac)).remaining_seconds,1200);
    assert.equal(Number((await db.get("SELECT count(*) AS n FROM sales WHERE method='coin'")).n),1);
    assert.equal(Number((await db.get('SELECT sum(points) AS n FROM loyalty_ledger')).n),2);
    assert.equal(Number((await db.get("SELECT count(*) AS n FROM events WHERE type='coin.completed'")).n),1);
    // A retransmission after completion must acknowledge the original pulse,
    // rather than crediting it to the station's next customer.
    assert.equal((await finance.recordPulse(report)).duplicate,true);
    await assert.rejects(finance.recordPulse({...report,pulseId:'late-pulse'}),/No active/);
    const code='PG-VOUCHER-ONE';
    await db.query("INSERT INTO vouchers(id,code_hash,duration_seconds,rate_limit,batch_code,price_centavos) VALUES(1,$1,600,'5M/5M','NORMAL',1000)",[crypto.createHash('sha256').update(code).digest('hex')]);
    const redemptions=await Promise.allSettled(Array.from({length:20},()=>finance.redeemVoucher({zoneId:1,mac,code})));
    assert.equal(redemptions.filter(r=>r.status==='fulfilled').length,1);
    assert.equal((await finance.state(1,mac)).remaining_seconds,1800);
    assert.equal(Number((await db.get("SELECT count(*) AS n FROM sales WHERE method='voucher'")).n),1);
    // Simultaneous creation of a previously nonexistent customer entitlement.
    const fresh='02:00:00:00:00:02';
    await Promise.all(Array.from({length:20},()=>finance.grantAccess(1,fresh,30)));
    assert.equal((await finance.state(1,fresh)).remaining_seconds,600);
    await db.query("UPDATE access_entitlements SET status='paused',remaining_seconds=600,expires_at=NULL WHERE client_mac=$1",[fresh]);
    await Promise.all(Array.from({length:20},()=>finance.grantAccess(1,fresh,30)));
    const paused=await finance.state(1,fresh);
    assert.equal(paused.status,'paused');assert.equal(paused.remaining_seconds,1200);
    await db.query("UPDATE access_entitlements SET status='blocked' WHERE client_mac=$1",[fresh]);
    const blockedCode='BLOCKED-VOUCHER';
    await db.query("INSERT INTO vouchers(id,code_hash,duration_seconds,rate_limit,batch_code,price_centavos) VALUES(2,$1,600,'5M/5M','NORMAL',1000)",[crypto.createHash('sha256').update(blockedCode).digest('hex')]);
    await assert.rejects(finance.redeemVoucher({zoneId:1,mac:fresh,code:blockedCode}),/blocked/);
    assert.equal((await db.get('SELECT status FROM vouchers WHERE id=2')).status,'unused');
    // Completion racing a new pulse either includes it once or rejects it
    // after completion; it cannot record cash without matching session credit.
    const raceMac='02:00:00:00:00:03';
    await db.query('INSERT INTO coin_sessions(id,machine_id,zone_id,client_mac,lease_expires_at) VALUES(2,2,1,$1,$2)',[raceMac,new Date(now+60000).toISOString()]);
    await finance.recordPulse({machineId:2,sessionId:2,pulseId:'race-initial',valueCentavos:100});
    await Promise.allSettled([
      finance.completeSession(2),
      finance.recordPulse({machineId:2,sessionId:2,pulseId:'race-later',valueCentavos:200})
    ]);
    const raceSession=await db.get('SELECT * FROM coin_sessions WHERE id=2');
    assert.equal(raceSession.status,'completed');
    const pulseSum=Number((await db.get('SELECT sum(value_centavos) AS n FROM coin_pulses WHERE session_id=2')).n);
    assert.equal(Number(raceSession.amount_centavos),pulseSum);
    assert.equal(Number(raceSession.credited_seconds),pulseSum/100*60);
    assert.equal((await finance.state(1,raceMac)).remaining_seconds,pulseSum/100*60);
    // Blocked-customer completion must retain the uncompleted paid session
    // and cash record; it must not silently consume the credit.
    await db.query('INSERT INTO coin_sessions(id,machine_id,zone_id,client_mac,lease_expires_at) VALUES(3,2,1,$1,$2)',[fresh,new Date(now+60000).toISOString()]);
    await finance.recordPulse({machineId:2,sessionId:3,pulseId:'blocked-credit',valueCentavos:100});
    await assert.rejects(finance.completeSession(3),/blocked/);
    assert.equal((await db.get('SELECT status FROM coin_sessions WHERE id=3')).status,'open');
    assert.equal(Number((await db.get('SELECT count(*) AS n FROM sales WHERE session_id=3')).n),0);
    // Non-exact denominations must choose the best lower-price combination,
    // rather than an inferior exact match at the rounded-down GCD amount.
    await db.query('INSERT INTO machines(id) VALUES(3)');
    await db.query("INSERT INTO rates(id,zone_id,price_centavos,duration_seconds,rate_limit) VALUES(2,1,200,1000,'5M/5M'),(3,1,300,10,'5M/5M')");
    await db.query('INSERT INTO machine_rates VALUES(3,2),(3,3)');
    await db.query('INSERT INTO coin_sessions(id,machine_id,zone_id,client_mac,lease_expires_at) VALUES(4,3,1,$1,$2)',['02:00:00:00:00:04',new Date(now+60000).toISOString()]);
    await finance.recordPulse({machineId:3,sessionId:4,pulseId:'fractional-rate',valueCentavos:350});
    assert.equal(Number((await finance.completeSession(4)).session.credited_seconds),1000);
    // Paid cancellation is completion and is idempotent under competing Done requests.
    await db.query('INSERT INTO machines(id) VALUES(4),(5),(6),(7)');
    for(const [id,machine,amount,expires]of [[5,4,100,now+60000],[6,5,0,now+60000],[7,6,100,now-1000],[8,7,0,now-1000]]){
      await db.query('INSERT INTO coin_sessions(id,machine_id,zone_id,client_mac,amount_centavos,lease_expires_at) VALUES($1,$2,1,$3,$4,$5)',[id,machine,'02:00:00:00:01:'+String(id).padStart(2,'0'),amount,new Date(expires).toISOString()]);
    }
    const closes=await Promise.all(Array.from({length:20},(_,i)=>i%2?finance.closeSession(5):finance.completeSession(5)));
    assert.equal(closes.filter(r=>!r.duplicate).length,1);
    assert.equal((await db.get('SELECT status FROM coin_sessions WHERE id=5')).status,'completed');
    assert.equal(Number((await db.get('SELECT count(*) AS n FROM sales WHERE session_id=5')).n),1);
    assert.equal((await finance.closeSession(6,{expiredOnly:true})).session.status,'open','stale expiry work cannot cancel a renewed session');
    await finance.recordPulse({machineId:5,sessionId:6,pulseId:'cancel-pulse-race',valueCentavos:100});
    await Promise.allSettled([finance.closeSession(6),finance.recordPulse({machineId:5,sessionId:6,pulseId:'cancel-racing-pulse',valueCentavos:100})]);
    const cancelledPaid=await db.get('SELECT * FROM coin_sessions WHERE id=6');
    assert.equal(cancelledPaid.status,'completed');
    assert.equal(Number(cancelledPaid.amount_centavos),Number((await db.get('SELECT sum(value_centavos) AS n FROM coin_pulses WHERE session_id=6')).n));
    assert.equal(Number((await db.get('SELECT amount_centavos FROM sales WHERE session_id=6')).amount_centavos),Number(cancelledPaid.amount_centavos));
    assert.equal((await finance.closeSession(7,{expiredOnly:true})).session.status,'completed');
    assert.equal((await finance.closeSession(8,{expiredOnly:true})).session.status,'expired');
    await assert.rejects(finance.closeSession(3,{expiredOnly:false}),/blocked/);
    assert.equal((await db.get('SELECT status FROM coin_sessions WHERE id=3')).status,'open');
    // A failed paid completion releases the slot without losing recoverable credit.
    await db.query('UPDATE coin_sessions SET lease_expires_at=$1 WHERE id=3',[new Date(now-1000).toISOString()]);
    await finance.deferSession(3);
    const deferred=await db.get('SELECT * FROM coin_sessions WHERE id=3');assert.equal(deferred.status,'expired');assert.equal(Number(deferred.recovery_pending),1);
    await db.query('INSERT INTO coin_sessions(id,machine_id,zone_id,client_mac,lease_expires_at) VALUES(9,2,1,$1,$2)',['02:00:00:00:02:09',new Date(now+60000).toISOString()]);
    await db.query("UPDATE access_entitlements SET status='expired' WHERE zone_id=1 AND client_mac=$1",[fresh]);
    assert.equal((await finance.closeSession(3,{expiredOnly:true})).session.status,'completed');
    assert.equal(Number((await db.get('SELECT recovery_pending FROM coin_sessions WHERE id=3')).recovery_pending),0);
    assert.equal((await db.get('SELECT status FROM coin_sessions WHERE id=9')).status,'open');
    // Verify the ALS transaction stays on one connection and fully rolls back.
    await assert.rejects(db.transaction(async()=>{await db.query("INSERT INTO settings VALUES('rollback','yes')");await db.query('SELECT 1/0');}));
    assert.equal(await db.get("SELECT * FROM settings WHERE key='rollback'"),undefined);
    if(process.env.TEST_PG_RUNTIME==='1'){
      await assert.rejects(db.transaction(async()=>{await db.transaction(()=>db.query("INSERT INTO settings VALUES('nested-rollback','yes')"));throw new Error('rollback outer');}));
      assert.equal(await db.get("SELECT * FROM settings WHERE key='nested-rollback'"),undefined);
    } else await assert.rejects(db.transaction(()=>db.transaction(()=>db.query('SELECT 1'))),/Nested/);
    assert.equal(Number((await db.get('SELECT 1 AS n')).n),1);
    // An unrelated customer's row can be updated while another customer is
    // holding its row lock; there is no SQLite-style database-wide write lock.
    let release,locked;
    const held=new Promise(r=>release=r), ready=new Promise(r=>locked=r);
    const pending=db.transaction(async()=>{await db.query('SELECT id FROM machines WHERE id=1 FOR UPDATE');locked();await held;});
    await ready;
    try { await db.query('UPDATE machines SET cash_on_hand_centavos=42 WHERE id=2'); }
    finally {release();await pending;}
  } finally {
    if(db)await db.close();
    // Name is generated locally from a fixed prefix and random hex only.
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.close();
  }
});
