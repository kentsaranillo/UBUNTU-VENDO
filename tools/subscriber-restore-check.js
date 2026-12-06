'use strict';
async function verify(db,dataDir){
 if(!(await db.get("SELECT to_regclass('subscriber_accounts') IS NOT NULL ready")).ready)return {checked:0};
 const rows=await db.all("SELECT password_cipher FROM subscriber_accounts WHERE kind='pppoe'");
 if(!rows.length)return {checked:0};
 const store=require('./subscribers').secretStore(dataDir);
 for(const row of rows){try{if(!store.decrypt(row.password_cipher))throw Error('Empty secret');}catch{throw Error('Subscriber passwords cannot be restored with this server’s encryption key. Restore subscriber-encryption.key from the original server data backup, or reset those passwords before migrating. No database was replaced.');}}
 return {checked:rows.length};
}
if(require.main===module){(async()=>{const database=process.argv[2];if(!/^vendo_restore_[a-f0-9]{16}$/.test(database||''))throw Error('Choose an isolated restore database');const {Client}=require('pg'),client=new Client({host:'/var/run/postgresql',database});await client.connect();try{const db={get:async(sql)=>(await client.query(sql)).rows[0],all:async(sql)=>(await client.query(sql)).rows};console.log(JSON.stringify(await verify(db,process.env.DATA_DIR||'/var/lib/debian-vendoos')));}finally{await client.end();}})().catch(e=>{console.error(e.message);process.exitCode=1;});}
module.exports={verify};
