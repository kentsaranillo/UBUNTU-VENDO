'use strict';
const {randomUUID}=require('node:crypto'),net=require('node:net'),s=require('./subscribers');
const fail=(message,status=409)=>{throw Object.assign(Error(message),{status});};
async function exists(db,table){return Boolean((await db.get('SELECT to_regclass($1) IS NOT NULL AS ready',[table]))?.ready);}
function plan(config,accounts){
 const first=s.ipnum(config.pool_start),last=s.ipnum(config.pool_end);if(!net.isIPv4(config.pool_start)||!net.isIPv4(config.pool_end)||!Number.isFinite(first)||!Number.isFinite(last)||last<first)fail('Enter a valid subscriber pool',400);
 if(accounts.length>last-first+1)fail('The new pool has fewer addresses than existing subscriber accounts');
 const used=new Set(),seen=new Set();for(const a of accounts){if(!Number.isSafeInteger(a.id)||a.id<1||seen.has(a.id)||!net.isIPv4(a.ip_address))fail('Existing subscriber addresses require review');seen.add(a.id);const n=s.ipnum(a.ip_address);if(n>=first&&n<=last){if(used.has(a.ip_address))fail('Existing subscriber addresses are duplicated');used.add(a.ip_address);}}
 let cursor=first;return [...accounts].sort((a,b)=>a.id-b.id).map(a=>{const n=s.ipnum(a.ip_address);if(n>=first&&n<=last)return {id:a.id,ip_address:a.ip_address};while(cursor<=last&&used.has(s.numip(cursor)))cursor++;if(cursor>last)fail('The new subscriber pool is full');const ip_address=s.numip(cursor++);used.add(ip_address);return {id:a.id,ip_address};});
}
async function capture(db){return await exists(db,'subscriber_accounts')?db.all('SELECT id,ip_address FROM subscriber_accounts ORDER BY id'):undefined;}
function difference(before,after){if(!before.subscriber_addresses||!after.subscriber_addresses)return [];const old=new Map(before.subscriber_addresses.map(a=>[a.id,a.ip_address]));return after.subscriber_addresses.filter(a=>old.has(a.id)&&old.get(a.id)!==a.ip_address).map(a=>({key:'Subscriber '+a.id+' · IPv4 address',before:old.get(a.id),after:a.ip_address}));}
async function move(db,current,target){const map=new Map(current.map(a=>[a.id,a])),changed=target.filter(a=>map.has(a.id)&&map.get(a.id).ip_address!==a.ip_address);if(!changed.length)return 0;
 await db.query('UPDATE subscriber_accounts a SET ip_address=x.ip_address,updated_at=clock_timestamp() FROM jsonb_to_recordset($1::jsonb) AS x(id bigint,ip_address text) WHERE a.id=x.id',[JSON.stringify(changed)]);
 const commands=changed.map(a=>({id:randomUUID(),username:map.get(a.id).username}));await db.query('INSERT INTO subscriber_commands(id,username) SELECT id,username FROM jsonb_to_recordset($1::jsonb) AS x(id text,username text)',[JSON.stringify(commands)]);return changed.length;
}
async function apply(db,config){const current=await db.all('SELECT id,kind,username,ip_address FROM subscriber_accounts ORDER BY id FOR UPDATE'),target=plan(config,current),old=new Map(current.map(a=>[a.id,a.ip_address])),changed=target.filter(a=>old.get(a.id)!==a.ip_address);
 if(changed.length&&await exists(db,'isp_service_policies')&&await exists(db,'isp_local_bindings')){const fixed=await db.get("SELECT p.service_id FROM isp_service_policies p JOIN isp_local_bindings b ON b.service_id=p.service_id WHERE b.account_id=ANY($1::bigint[]) AND p.ip_address<>'' LIMIT 1",[changed.map(a=>a.id)]);if(fixed)fail('Fixed-address ERP services require an explicit address migration plan. No subscriber addresses were changed.');}
 return move(db,current,target);
}
async function validateRestore(db,state){if(!state.subscriber_addresses&&!Object.hasOwn(state.settings,s.KEY))return;if(!await exists(db,'subscriber_accounts'))return;
 const current=await db.all('SELECT id,ip_address FROM subscriber_accounts ORDER BY id FOR UPDATE'),mapping=state.subscriber_addresses||[],wanted=new Map(),final=new Set();for(const a of mapping){if(!Number.isSafeInteger(a.id)||!net.isIPv4(a.ip_address)||wanted.has(a.id))fail('Saved subscriber address mappings require review');wanted.set(a.id,a.ip_address);}
 let config;try{config={...s.defaults(),...JSON.parse(state.settings[s.KEY]||'{}')};}catch{fail('Saved subscriber settings require review');}
 const occupied=new Map(current.map(a=>[a.ip_address,a.id]));for(const a of current){const ip=wanted.get(a.id)||a.ip_address;if(final.has(ip))fail('Subscriber addresses changed since this network snapshot. Prepare a new pool migration.');final.add(ip);if(config.enabled&&(s.ipnum(ip)<s.ipnum(config.pool_start)||s.ipnum(ip)>s.ipnum(config.pool_end)))fail('Cannot restore this pool: newer subscriber accounts have addresses outside it. Prepare a new pool migration.');const occupant=occupied.get(ip);if(occupant&&occupant!==a.id)fail('Subscriber addresses changed since this network snapshot. Prepare a new pool migration.');}
}
async function restoreAddresses(db,state){if(!state.subscriber_addresses)return;const current=await db.all('SELECT id,kind,username,ip_address FROM subscriber_accounts ORDER BY id FOR UPDATE');await move(db,current,state.subscriber_addresses);}
module.exports={plan,capture,difference,apply,validateRestore,restoreAddresses};
