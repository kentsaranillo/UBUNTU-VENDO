'use strict';
const net=require('node:net');
async function initialize(db){await db.query(`CREATE TABLE IF NOT EXISTS subscriber_accounting_cursors(account_id bigint NOT NULL REFERENCES subscriber_accounts(id) ON DELETE CASCADE,direction text NOT NULL CHECK(direction IN ('bytes_in','bytes_out')),ip_address text NOT NULL,epoch text NOT NULL,counter bigint NOT NULL CHECK(counter>=0),PRIMARY KEY(account_id,direction))`);}
async function record(db,epoch,direction,readings){
 if(!['bytes_in','bytes_out'].includes(direction)||typeof epoch!=='string'||!epoch||epoch.length>100||!Array.isArray(readings)||readings.some(r=>!Number.isSafeInteger(r.id)||r.id<1||!net.isIPv4(r.ip)||!Number.isSafeInteger(r.counter)||r.counter<0)||new Set(readings.map(r=>r.id)).size!==readings.length)throw Error('Invalid subscriber counter sample');
 if(!readings.length)return [];
 return db.transaction(async()=>{await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['subscriber-accounting:'+direction]);return (await db.query(`WITH readings AS (
 SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(id bigint,ip text,counter bigint)
), deltas AS (
 SELECT r.*,CASE WHEN p.epoch=$2 AND p.ip_address=r.ip THEN CASE WHEN r.counter>=p.counter THEN r.counter-p.counter ELSE r.counter END ELSE 0 END delta
 FROM readings r LEFT JOIN subscriber_accounting_cursors p ON p.account_id=r.id AND p.direction=$3
 WHERE p.account_id IS NULL OR p.epoch IS DISTINCT FROM $2 OR p.ip_address IS DISTINCT FROM r.ip OR p.counter IS DISTINCT FROM r.counter
), updated AS (
 UPDATE subscriber_accounts a SET ${direction}=a.${direction}+d.delta FROM deltas d
 WHERE a.id=d.id AND a.ip_address=d.ip RETURNING a.id
)
INSERT INTO subscriber_accounting_cursors(account_id,direction,ip_address,epoch,counter)
 SELECT r.id,$3,r.ip,$2,r.counter FROM readings r JOIN updated u ON u.id=r.id
 ON CONFLICT(account_id,direction) DO UPDATE SET ip_address=excluded.ip_address,epoch=excluded.epoch,counter=excluded.counter
 RETURNING account_id`,[JSON.stringify(readings),epoch,direction])).rows;});
}
module.exports={initialize,record};
