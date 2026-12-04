'use strict';
const bypass=require('./customer-bypass');
async function counts(db,zones,leases,rules,now=Date.now()){
 const desired=bypass.sets(rules,zones,[],now),macs=new Set(desired.macs),ips=new Set(desired.ips),pairs=new Set(desired.pairs);
 const observed=leases.filter(l=>!l.expires_at||Date.parse(l.expires_at)>now).flatMap(l=>{const zone=bypass.customerZone(l.ip,zones);return zone?[{zone_id:zone.id,mac:l.mac.toLowerCase(),active:macs.has(l.mac.toLowerCase())||ips.has(l.ip)||pairs.has(l.mac.toLowerCase()+' . '+l.ip)}]:[];});
 const result=await db.query(`WITH observations AS (
 SELECT zone_id,lower(client_mac) mac,((status='active' AND expires_at IS NOT NULL AND expires_at::timestamptz>$5::timestamptz) OR lower(client_mac)=ANY($2::text[]) OR ip_address=ANY($3::text[]) OR (lower(client_mac)||' . '||ip_address)=ANY($4::text[])) active FROM access_entitlements
 UNION ALL SELECT zone_id,mac,active FROM jsonb_to_recordset($1::jsonb) AS lease(zone_id bigint,mac text,active boolean)
 ), clients AS (SELECT zone_id,mac,bool_or(COALESCE(active,false)) active FROM observations WHERE mac IS NOT NULL AND mac<>'' GROUP BY zone_id,mac)
 SELECT zone_id,count(*) FILTER(WHERE active) active_client_count,count(*) FILTER(WHERE NOT active) inactive_client_count,count(*) known_client_count FROM clients GROUP BY zone_id`,[JSON.stringify(observed),desired.macs,desired.ips,desired.pairs,new Date(now).toISOString()]);
 const indexed=new Map(result.rows.map(r=>[Number(r.zone_id),r]));return zones.map(z=>{const row=indexed.get(Number(z.id))||{active_client_count:0,inactive_client_count:0,known_client_count:0};return {...z,active_client_count:z.enabled?Number(row.active_client_count):0,inactive_client_count:Number(z.enabled?row.inactive_client_count:row.known_client_count),known_client_count:Number(row.known_client_count)};});
}
module.exports={counts};
