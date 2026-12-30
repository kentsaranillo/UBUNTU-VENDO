'use strict';
const crypto = require('node:crypto');
const fail = (message,status=409) => { throw Object.assign(new Error(message),{status}); };
const number = value => {
  const result=Number(value);
  if(!Number.isSafeInteger(result)) throw new Error('Database integer exceeds supported precision');
  return result;
};

// Migration target for the financial paths. Not enabled in server.js until
// every consumer and backup/restore path is PostgreSQL-compatible.
function createPostgresFinance(db,{leaseSeconds=20,clock=()=>Date.now(),receipts=null,recoveries=receipts?.recoveries||null}={}) {
  const iso = () => new Date(clock()).toISOString();
  const future = seconds => new Date(clock()+seconds*1000).toISOString();
  const integer = (value,min=1) => {
    if(!Number.isSafeInteger(value)||value<min) fail('Invalid integer',400);
    return value;
  };
  const customer = async (zone,mac) => {
    // Lock even when the customer's entitlement does not exist yet. Row locks
    // alone cannot protect the initial INSERT of concurrent top-ups.
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify([String(zone),mac])]);
  };
  async function state(zone,mac) {
    const row=await db.get('SELECT * FROM access_entitlements WHERE zone_id=$1 AND client_mac=$2',[zone,mac]);
    if(!row) return {status:'none',remaining_seconds:0,expires_at:null};
    const remaining=row.status==='active'&&row.expires_at?Math.max(0,Math.ceil((Date.parse(row.expires_at)-clock())/1000)):number(row.remaining_seconds);
    return {...row,status:row.status==='blocked'?'blocked':remaining>0?row.status:'expired',remaining_seconds:row.status==='blocked'?0:remaining};
  }
  async function grant(zone,mac,seconds,rate,ip=null,machine=null) {
    integer(seconds); await customer(zone,mac);
    const current=await state(zone,mac);
    if(current.status==='blocked') fail('This device is blocked',403);
    const settings=Object.fromEntries((await db.all("SELECT key,value FROM settings WHERE key IN ('global_user_speed_enabled','global_user_download_mbps','global_user_upload_mbps')")).map(r=>[r.key,r.value]));
    const down=Number(settings.global_user_download_mbps),up=Number(settings.global_user_upload_mbps);
    if(settings.global_user_speed_enabled==='1'&&Number.isFinite(down)&&down>0&&Number.isFinite(up)&&up>0) rate=`${down}M/${up}M`;
    const total=integer(current.remaining_seconds+seconds), paused=current.status==='paused';
    await db.query(`INSERT INTO access_entitlements(zone_id,client_mac,status,expires_at,remaining_seconds,rate_limit,ip_address,last_machine_id,first_seen_at,last_seen_at,updated_at,auto_reconnect)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$9,0)
      ON CONFLICT(zone_id,client_mac) DO UPDATE SET status=excluded.status,expires_at=excluded.expires_at,
      remaining_seconds=excluded.remaining_seconds,rate_limit=excluded.rate_limit,
      ip_address=COALESCE(excluded.ip_address,access_entitlements.ip_address),
      last_machine_id=COALESCE(excluded.last_machine_id,access_entitlements.last_machine_id),
      last_seen_at=excluded.last_seen_at,updated_at=excluded.updated_at,auto_reconnect=0`,
      [zone,mac,paused?'paused':'active',paused?null:future(total),paused?total:0,rate,ip,machine,iso()]);
    return state(zone,mac);
  }
  async function loyalty(zone,mac,amount,reference,reason,configured=0) {
    const points=number(configured)||Math.floor(number(amount)/1000);
    if(points<=0)return;
    await db.query(`INSERT INTO loyalty_ledger(identity_id,points,reason,reference)
      SELECT id,$3,$4,$5 FROM device_identities WHERE zone_id=$1 AND last_mac=$2
      ON CONFLICT DO NOTHING`,[zone,mac,points,reason,'LOYALTY-'+reference]);
  }
  async function rates(zone,machine) {
    const assigned=await db.all('SELECT r.* FROM rates r JOIN machine_rates m ON m.rate_id=r.id WHERE m.machine_id=$1 AND r.enabled=1 ORDER BY r.sort_order,r.price_centavos',[machine]);
    const mapping=await db.get('SELECT 1 FROM machine_rates WHERE machine_id=$1 LIMIT 1',[machine]);
    if(mapping)return assigned;
    const available=await db.all('SELECT * FROM rates WHERE (zone_id=$1 OR zone_id IS NULL) AND enabled=1 ORDER BY sort_order,price_centavos',[zone]);
    const defaults=available.filter(r=>number(r.is_default));
    return defaults.length?defaults:available;
  }
  function credit(amount,available) {
    // Same best-value coin pricing as SQLite, scaled by price GCD to avoid
    // allocating one array entry per centavo for normal peso rates.
    const gcd=(a,b)=>b?gcd(b,a%b):a;
    if(!available.length||amount<=0)return {seconds:0,rate_limit:'5M/5M'};
    const divisor=available.reduce((g,r)=>gcd(g,number(r.price_centavos)),0);
    const units=Math.floor(amount/divisor);
    if(units>1000000)fail('Coin amount requires administrator review');
    const dp=Array(units+1).fill(null);dp[0]={seconds:0,rate_limit:available[0].rate_limit,points:0};
    let best=dp[0];
    for(let i=1;i<=units;i++)for(const r of available){
      const cost=number(r.price_centavos)/divisor;
      if(cost<=i&&dp[i-cost]){
        const candidate={seconds:dp[i-cost].seconds+number(r.duration_seconds),rate_limit:r.rate_limit,points:(dp[i-cost].points||0)+number(r.points||0)};
        if(!dp[i]||candidate.seconds>dp[i].seconds)dp[i]=candidate;
        if(dp[i].seconds>best.seconds)best=dp[i];
      }
    }
    return amount%divisor===0&&dp[units]?dp[units]:best;
  }
  async function lockedSession(sessionId,work){
    integer(sessionId);
    return db.transaction(async()=>{
      const lookup=await db.get('SELECT machine_id FROM coin_sessions WHERE id=$1',[sessionId]);
      if(!lookup)fail('Session not found',404);
      await db.query('SELECT id FROM machines WHERE id=$1 FOR UPDATE',[lookup.machine_id]);
      const session=await db.get('SELECT * FROM coin_sessions WHERE id=$1 FOR UPDATE',[sessionId]);
      return work(session);
    });
  }
  async function completeLocked(session){
    const sessionId=number(session.id);
    const calculate=async()=>credit(number(session.amount_centavos),await rates(session.zone_id,session.machine_id));
    const result=receipts?await receipts.forCompletion(session,calculate):await calculate();
    if(result.seconds<=0)fail('No valid coin credit was received');
    const access=await grant(session.zone_id,session.client_mac,result.seconds,result.rate_limit,session.client_ip,session.machine_id);
    await db.query(`INSERT INTO sales(machine_id,zone_id,client_mac,method,amount_centavos,credited_seconds,session_id,reference)
      VALUES($1,$2,$3,'coin',$4,$5,$6,$7)`,[session.machine_id,session.zone_id,session.client_mac,session.amount_centavos,result.seconds,sessionId,`COIN-${sessionId}`]);
    await loyalty(session.zone_id,session.client_mac,session.amount_centavos,`COIN-${sessionId}`,'Coin session',result.points||0);
    await db.query("INSERT INTO events(level,type,message,details_json) VALUES('info','coin.completed',$1,$2)",[`Coin session ${sessionId} credited`,JSON.stringify({machine_id:session.machine_id,seconds:result.seconds})]);
    const updated=await db.get("UPDATE coin_sessions SET status='completed',recovery_pending=0,credited_seconds=$1,completed_at=$2 WHERE id=$3 RETURNING *",[result.seconds,iso(),sessionId]);
    if(receipts)await receipts.applied(updated,result);
    return {session:updated,access,duplicate:false};
  }
  return {
    state,
    quote:async(zone,amount,machine)=>{integer(amount,0);return credit(amount,amount>0?await rates(zone,machine):[]);},
    async changeAccess(zone,mac,action){
      return db.transaction(async()=>{
        await customer(zone,mac);
        const row=await state(zone,mac);
        if(action==='auto_resume'&&(row.status!=='paused'||!number(row.auto_reconnect||0)||row.remaining_seconds<=0))return false;
        if(action==='pause'&&(row.status!=='active'||row.remaining_seconds<=0))fail('No active time to pause');
        if(['resume','auto_resume'].includes(action)&&(row.status!=='paused'||row.remaining_seconds<=0))fail('No paused time to resume');
        if(!['pause','resume','auto_resume'].includes(action))fail('Invalid access action',400);
        const paused=action==='pause';
        await db.query(`UPDATE access_entitlements SET status=$3,expires_at=$4,remaining_seconds=$5,auto_reconnect=0,last_seen_at=$6,updated_at=$6 WHERE zone_id=$1 AND client_mac=$2`,[zone,mac,paused?'paused':'active',paused?null:future(row.remaining_seconds),paused?row.remaining_seconds:0,iso()]);
        return state(zone,mac);
      });
    },
    grantAccess: (zone,mac,seconds,rate='5M/5M',ip=null,machine=null)=>db.transaction(()=>grant(zone,mac,seconds,rate,ip,machine)),
    async recordPulse({machineId,sessionId,pulseId,valueCentavos}) {
      integer(machineId);integer(sessionId);integer(valueCentavos);
      if(valueCentavos>100000||typeof pulseId!=='string'||!pulseId.length||pulseId.length>100)fail('Invalid pulse report',400);
      return db.transaction(async()=>{
        const machine=await db.get('SELECT id,enabled FROM machines WHERE id=$1 FOR UPDATE',[machineId]);
        if(!machine||!number(machine.enabled))fail('Station is disabled',403);
        const previous=await db.get('SELECT session_id,value_centavos FROM coin_pulses WHERE machine_id=$1 AND pulse_id=$2',[machineId,pulseId]);
        if(previous){
          if(number(previous.session_id)!==sessionId||number(previous.value_centavos)!==valueCentavos)fail('Pulse identifier conflicts with an earlier report');
          return {duplicate:true,session:await db.get('SELECT * FROM coin_sessions WHERE id=$1',[sessionId])};
        }
        const session=await db.get('SELECT * FROM coin_sessions WHERE id=$1 AND machine_id=$2 FOR UPDATE',[sessionId,machineId]);
        if(!session||session.status!=='open'||Date.parse(session.lease_expires_at)<=clock())fail('No active customer session');
        await db.query('INSERT INTO coin_pulses(machine_id,session_id,pulse_id,value_centavos) VALUES($1,$2,$3,$4)',[machineId,sessionId,pulseId,valueCentavos]);
        const updated=await db.get('UPDATE coin_sessions SET amount_centavos=amount_centavos+$1,lease_expires_at=$2 WHERE id=$3 RETURNING *',[valueCentavos,future(leaseSeconds),sessionId]);
        if(receipts)await receipts.save(updated,credit(number(updated.amount_centavos),await rates(updated.zone_id,updated.machine_id)));
        await db.query('UPDATE machines SET cash_on_hand_centavos=cash_on_hand_centavos+$1,lifetime_coin_centavos=lifetime_coin_centavos+$1,last_coin_at=$2,updated_at=$2 WHERE id=$3',[valueCentavos,iso(),machineId]);
        return {duplicate:false,session:updated};
      });
    },
    async completeSession(sessionId,{allowExpired=false}={}) {
      return lockedSession(sessionId,async session=>{
        if(session.status==='completed')return {session,access:await state(session.zone_id,session.client_mac),duplicate:true};
        if(session.status!=='open'||(!allowExpired&&Date.parse(session.lease_expires_at)<=clock()))fail('Coin session is no longer active');
        return completeLocked(session);
      });
    },
    async deferSession(sessionId){
      return lockedSession(sessionId,async session=>{
        if(session.status!=='open'||number(session.amount_centavos)<=0||Date.parse(session.lease_expires_at)>clock())return;
        // Retain paid money for retry while releasing the physical slot.
        await db.query("UPDATE coin_sessions SET status='expired',recovery_pending=1 WHERE id=$1",[sessionId]);
      });
    },
    async closeSession(sessionId,{expiredOnly=false}={}){
      return lockedSession(sessionId,async session=>{
        if(session.status==='completed')return {session,access:await state(session.zone_id,session.client_mac),duplicate:true};
        if(expiredOnly&&session.status==='expired'&&number(session.recovery_pending||0))return completeLocked(session);
        if(session.status!=='open'||(expiredOnly&&Date.parse(session.lease_expires_at)>clock()))return {session,duplicate:true};
        // Cancellation and expiry must use the same locks as pulse crediting.
        // A paid session is completed, never silently discarded.
        if(number(session.amount_centavos)>0)return completeLocked(session);
        const updated=await db.get('UPDATE coin_sessions SET status=$1 WHERE id=$2 RETURNING *',[expiredOnly?'expired':'cancelled',sessionId]);
        return {session:updated,duplicate:false};
      });
    },
    async redeemVoucher({zoneId,mac,code,ip=null}) {
      integer(zoneId);
      if(typeof code!=='string'||code.length>64)fail('Invalid voucher',400);
      const normalized=code.trim().toUpperCase().replace(/\s/g,'');
      const hash=crypto.createHash('sha256').update(normalized).digest('hex');
      return db.transaction(async()=>{
        if(require('./tools/credit-recoveries').reservedCode(normalized)){
          if(!recoveries)fail('Recovery codes require administrator review.',400);
          return recoveries.redeem({hash,zoneId,mac,ip},grant);
        }
        const voucher=await db.get('SELECT * FROM vouchers WHERE code_hash=$1 FOR UPDATE',[hash]);
        if(!voucher||voucher.status!=='unused'||(voucher.expires_at&&Date.parse(voucher.expires_at)<=clock()))fail('Voucher is invalid, expired, or already used',400);
        const access=await grant(zoneId,mac,number(voucher.duration_seconds),voucher.rate_limit,ip);
        await db.query("UPDATE vouchers SET status='used',used_by_mac=$1,used_at=$2 WHERE id=$3",[mac,iso(),voucher.id]);
        if(!voucher.batch_code.startsWith('PAYMONGO-')){
          await db.query("INSERT INTO sales(zone_id,client_mac,method,amount_centavos,credited_seconds,reference) VALUES($1,$2,'voucher',$3,$4,$5)",[zoneId,mac,voucher.price_centavos,voucher.duration_seconds,`VOUCHER-${voucher.id}`]);
          await loyalty(zoneId,mac,voucher.price_centavos,`VOUCHER-${voucher.id}`,'Voucher redeemed');
        }
        return {ok:true,access};
      });
    }
  };
}
module.exports={createPostgresFinance};
