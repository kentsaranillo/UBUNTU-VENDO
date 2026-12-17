'use strict';
const {spawn}=require('node:child_process');
const CHANNEL='vendo_subscriber_changed';

// Notifications are hints. The serialized worker always rereads and validates
// committed state; the regular reconciliation timer remains the recovery path.
function createWakeup({interval=2000,minimum=200}={}){
 let pending=false,closed=false,timer=null,resolve=null,due=0,last=0;
 function finish(){timer=null;const done=resolve;resolve=null;pending=false;last=Date.now();done?.(!closed);}
 function schedule(delay){const target=Date.now()+delay;if(timer&&target>=due)return;clearTimeout(timer);due=target;timer=setTimeout(finish,delay);}
 return {
  signal(){if(closed)return;pending=true;if(resolve)schedule(Math.max(0,last+minimum-Date.now()));},
  wait(){if(closed)return Promise.resolve(false);if(resolve)throw Error('Subscriber reconciliation is already waiting');return new Promise(done=>{resolve=done;schedule(pending?Math.max(0,last+minimum-Date.now()):interval);});},
  close(){closed=true;clearTimeout(timer);timer=null;const done=resolve;resolve=null;done?.(false);}
 };
}

async function installNotifications(db){
 if(!/^[a-z][a-z0-9_]{0,62}$/.test(db.schema))throw Error('Invalid subscriber schema');
 const schema='"'+db.schema+'"';
 await db.transaction(async()=>{
  await db.query("SET LOCAL lock_timeout='750ms'");
  await db.query(`CREATE OR REPLACE FUNCTION ${schema}.vendo_subscriber_notify() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
   BEGIN PERFORM pg_catalog.pg_notify('${CHANNEL}',TG_TABLE_SCHEMA); RETURN NULL; END $$;
   CREATE OR REPLACE TRIGGER vendo_subscriber_account_wakeup AFTER INSERT OR DELETE OR UPDATE OF kind,username,mac,label,password_cipher,ip_address,download_kbps,upload_kbps,enabled,expires_at,radius_only,access_mode,access_reason,payment_access
    ON ${schema}.subscriber_accounts FOR EACH STATEMENT EXECUTE FUNCTION ${schema}.vendo_subscriber_notify();
   CREATE OR REPLACE TRIGGER vendo_subscriber_command_wakeup AFTER INSERT ON ${schema}.subscriber_commands FOR EACH STATEMENT EXECUTE FUNCTION ${schema}.vendo_subscriber_notify();`);
 });
}

async function watchDatabase(db,wakeup,{onError=()=>{}}={}){
 const {Client}=require('pg');let stopped=false,client=null,retry=null,installed=false;
 function lost(next){
  if(stopped||client!==next)return;client=null;next.end().catch(()=>{});
  onError('Subscriber change listener unavailable; periodic reconciliation remains active.');
  if(!retry)retry=setTimeout(()=>{retry=null;connect();},5000);
 }
 async function connect(){
  if(stopped||client)return;
  const next=new Client({...db.pool.options,application_name:'vendo-subscriber-wakeup'});client=next;
  next.on('notification',event=>{if(event.channel===CHANNEL&&event.payload===db.schema)wakeup.signal();});
  next.on('error',()=>lost(next));next.on('end',()=>lost(next));
  try{
   if(!installed){await installNotifications(db);installed=true;}
   if(stopped)return;await next.connect();await next.query('LISTEN '+CHANNEL);
   // Cover changes committed during an interrupted listener connection.
   wakeup.signal();
  }catch{lost(next);}
 }
 await connect();
 return async()=>{stopped=true;clearTimeout(retry);const previous=client;client=null;if(previous)await previous.end().catch(()=>{});};
}

function watchLinks(wakeup,{launch=spawn,onError=()=>{}}={}){
 let stopped=false,child=null,retry=null;
 function start(){
  if(stopped)return;let buffer='';const current=launch('/usr/sbin/ip',['-o','monitor','link'],{stdio:['ignore','pipe','ignore']});child=current;
  current.stdout.on('data',chunk=>{
   buffer+=chunk;const lines=buffer.split('\n');buffer=lines.pop();if(buffer.length>65536)buffer='';
   if(lines.some(line=>/\bvppp\d+(?=[:@\s])/.test(line)))wakeup.signal();
  });
  function lost(){if(stopped||child!==current)return;child=null;onError('Subscriber link listener unavailable; periodic reconciliation remains active.');if(!retry)retry=setTimeout(()=>{retry=null;start();},5000);}
  current.on('error',lost);current.on('close',lost);
 }
 start();return ()=>{stopped=true;clearTimeout(retry);child?.kill();child=null;};
}
module.exports={CHANNEL,createWakeup,installNotifications,watchDatabase,watchLinks};
