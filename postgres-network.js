'use strict';
const ACTIVE_ACCESS_SQL=`SELECT client_mac,expires_at FROM access_entitlements
 WHERE status='active' AND expires_at IS NOT NULL AND expires_at::timestamptz>clock_timestamp() ORDER BY client_mac`;
const LIMITED_ACCESS_SQL=`SELECT a.id,a.ip_address,a.rate_limit,z.managed,z.parent_if,z.vlan_id
 FROM access_entitlements a JOIN zones z ON z.id=a.zone_id
 WHERE a.status='active' AND a.expires_at IS NOT NULL AND a.expires_at::timestamptz>clock_timestamp()
 AND a.ip_address IS NOT NULL AND a.ip_address<>'' ORDER BY a.id`;
const TRAFFIC_ACCESS_SQL=`SELECT id,ip_address FROM access_entitlements
 WHERE status='active' AND expires_at IS NOT NULL AND expires_at::timestamptz>clock_timestamp()
 AND ip_address ~ '^[0-9]{1,3}([.][0-9]{1,3}){3}$' ORDER BY id`;
module.exports={ACTIVE_ACCESS_SQL,LIMITED_ACCESS_SQL,TRAFFIC_ACCESS_SQL};
