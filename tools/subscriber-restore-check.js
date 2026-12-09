'use strict';
async function verify(db,dataDir){
 const rows=[];
 for(const [table,column]of [['subscriber_accounts','password_cipher'],['isp_service_policies','password_cipher'],['isp_billing_enrollments','credential_cipher'],['isp_monitor_config','secret_cipher'],['isp_radius_clients','secret_cipher'],['isp_local_commands','password_cipher'],['isp_radius_cache','password_cipher'],['isp_radius_pending','password_cipher'],['isp_remote_monitors','config_cipher'],['isp_gateway_connection',"desired->>'token_cipher'"],['isp_gateway_connection',"active->>'token_cipher'"]]){
  if((await db.get(`SELECT to_regclass('${table}') IS NOT NULL ready`)).ready)rows.push(...await db.all(`SELECT ${column} AS password_cipher FROM ${table} WHERE ${column}<>''`));
 }
 let tlsChecked=0;
 let tlsPin=null;if((await db.get("SELECT to_regclass('isp_sync_identity') IS NOT NULL ready")).ready)tlsPin=(await db.all('SELECT pin_sha256 AS pin FROM isp_sync_identity WHERE id=1'))[0]?.pin||null;if(!tlsPin&&(await db.get("SELECT to_regclass('isp_sync_listener_runtime') IS NOT NULL ready")).ready)tlsPin=(await db.all("SELECT payload->>'pin_sha256' AS pin FROM isp_sync_listener_runtime WHERE id=1"))[0]?.pin||null;{if(tlsPin){try{const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),dir=path.join(dataDir,'isp-sync-tls'),certificate=new crypto.X509Certificate(fs.readFileSync(path.join(dir,'certificate.pem'))),privateKey=crypto.createPrivateKey(fs.readFileSync(path.join(dir,'private-key.pem')));if(!certificate.checkPrivateKey(privateKey)||crypto.createHash('sha256').update(certificate.raw).digest('hex')!==tlsPin)throw Error('Identity mismatch');tlsChecked=1;}catch{throw Error('Gateway TLS identity cannot be restored with this server’s certificate and key. Restore isp-sync-tls from the original data backup. No database was replaced.');}}}
 if(!rows.length)return {checked:tlsChecked};
 const store=require('./subscribers').secretStore(dataDir);
 for(const row of rows){try{if(!store.decrypt(row.password_cipher))throw Error('Empty secret');}catch{throw Error('Subscriber passwords cannot be restored with this server’s encryption key. Restore subscriber-encryption.key from the original server data backup, or reset those passwords before migrating. No database was replaced.');}}
 return {checked:rows.length+tlsChecked};
}
if(require.main===module){(async()=>{const database=process.argv[2];if(!/^vendo_restore_[a-f0-9]{16}$/.test(database||''))throw Error('Choose an isolated restore database');const {Client}=require('pg'),client=new Client({host:'/var/run/postgresql',database});await client.connect();try{const db={get:async(sql)=>(await client.query(sql)).rows[0],all:async(sql)=>(await client.query(sql)).rows};console.log(JSON.stringify(await verify(db,process.env.DATA_DIR||'/var/lib/debian-vendoos')));}finally{await client.end();}})().catch(e=>{console.error(e.message);process.exitCode=1;});}
module.exports={verify};
