'use strict';
function accessView(row,now=Date.now()){
  if(!row)return {status:'none',auto_reconnect:false,remaining_seconds:0,expires_at:null,rate_limit:null,ip_address:null,bytes_in:0,bytes_out:0};
  if(row.status==='blocked')return {status:'blocked',auto_reconnect:false,remaining_seconds:0,expires_at:null,rate_limit:row.rate_limit,ip_address:row.ip_address,bytes_in:Number(row.bytes_in||0),bytes_out:Number(row.bytes_out||0)};
  let remaining=Number(row.remaining_seconds||0);
  if(row.status==='active'&&row.expires_at)remaining=Math.max(0,Math.ceil((Date.parse(row.expires_at)-now)/1000));
  return {status:remaining>0?row.status:'expired',auto_reconnect:Boolean(row.auto_reconnect)&&row.status==='paused'&&remaining>0,remaining_seconds:remaining,expires_at:row.expires_at,rate_limit:row.rate_limit,ip_address:row.ip_address,bytes_in:Number(row.bytes_in||0),bytes_out:Number(row.bytes_out||0)};
}
const RATE_COLUMNS='id,name,price_centavos,duration_seconds,rate_limit,pausable,sort_order,expiry_seconds,pause_limit,points,is_default,enabled';
async function ratesForMachines(db,machines,includeDisabled=false){
  if(!machines.length)return {};
  const ids=[...new Set(machines.map(m=>m.id))],zones=[...new Set(machines.map(m=>m.zone_id))];
  const [assignments,available]=await Promise.all([
    db.all(`SELECT m.machine_id,${RATE_COLUMNS.split(',').map(c=>'r.'+c).join(',')} FROM machine_rates m JOIN rates r ON r.id=m.rate_id WHERE m.machine_id=ANY($1::bigint[]) ORDER BY r.sort_order,r.price_centavos`,[ids]),
    db.all(`SELECT zone_id,${RATE_COLUMNS} FROM rates WHERE (zone_id=ANY($1::bigint[]) OR zone_id IS NULL) ${includeDisabled?'':'AND enabled=1'} ORDER BY sort_order,price_centavos`,[zones])
  ]);
  const assigned=new Map();
  for(const row of assignments){const {machine_id,...rate}=row;const id=String(machine_id);if(!assigned.has(id))assigned.set(id,[]);if(includeDisabled||Number(rate.enabled))assigned.get(id).push(rate);}
  const byZone=new Map();
  for(const zone of zones){const choices=available.filter(r=>r.zone_id===null||String(r.zone_id)===String(zone));const defaults=choices.filter(r=>Number(r.is_default));byZone.set(String(zone),(defaults.length?defaults:choices).map(({zone_id,...rate})=>rate));}
  return Object.fromEntries(machines.map(m=>[m.id,assigned.has(String(m.id))?assigned.get(String(m.id)):byZone.get(String(m.zone_id))]));
}
const MACHINE_ROWS_SQL=`WITH live AS (
 SELECT last_machine_id,count(*) AS total FROM access_entitlements WHERE status='active' AND NULLIF(expires_at,'')::timestamptz>$2::timestamptz GROUP BY last_machine_id
), daily AS (
 SELECT machine_id,sum(amount_centavos) AS total FROM sales WHERE created_at>=vendo_datetime('now','start of day') GROUP BY machine_id
)
SELECT m.*,z.name zone_name,z.code zone_code,CASE WHEN m.last_seen_at>$1 THEN 1 ELSE 0 END online,
 COALESCE(live.total,0) active_users,COALESCE(daily.total,0) sales_today_centavos
 FROM machines m JOIN zones z ON z.id=m.zone_id LEFT JOIN live ON live.last_machine_id=m.id LEFT JOIN daily ON daily.machine_id=m.id WHERE m.enabled=1 ORDER BY m.name`;
const STATION_CLIENTS_SQL=`WITH live AS (
 SELECT last_machine_id,count(*) AS total FROM access_entitlements
 WHERE status='active' AND NULLIF(expires_at,'')::timestamptz>$1::timestamptz GROUP BY last_machine_id
) SELECT m.id,COALESCE(live.total,0) active_users FROM machines m
 LEFT JOIN live ON live.last_machine_id=m.id WHERE m.enabled=1 ORDER BY m.id`;
const LATEST_PURCHASE_JOIN_SQL=`LEFT JOIN LATERAL (
 SELECT s.method,s.amount_centavos,s.credited_seconds,s.created_at,s.session_id
 FROM sales s WHERE s.zone_id=a.zone_id AND s.client_mac=a.client_mac
 AND s.method IN ('coin','voucher') AND s.credited_seconds>0 ORDER BY s.id DESC LIMIT 1
) purchase ON true
LEFT JOIN LATERAL (
 SELECT count(*) AS total FROM coin_pulses p WHERE p.session_id=purchase.session_id AND purchase.method='coin'
) purchase_pulses ON true`;
module.exports={accessView,ratesForMachines,MACHINE_ROWS_SQL,STATION_CLIENTS_SQL,LATEST_PURCHASE_JOIN_SQL};
