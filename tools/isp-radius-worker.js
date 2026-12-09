'use strict';

const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createHash,randomBytes}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const radius=require('./isp-radius');
const BINARY='/usr/sbin/freeradius',BASE='/var/lib/vendo-radius',RUN='/run/vendo-radius';

function command(bin,args,timeout=12000){return execFileSync(bin,args,{encoding:'utf8',timeout,maxBuffer:1024*1024,stdio:['ignore','pipe','pipe']});}
function number(value){const n=Number(String(value).trim());if(!Number.isSafeInteger(n)||n<0)throw Error('Invalid service user identity');return n;}
function identities(){return {uid:number(command('/usr/bin/id',['-u','freerad'])),gid:number(command('/usr/bin/id',['-g','freerad'])),vendoGid:number(command('/usr/bin/getent',['group','vendo']).split(':')[2])};}
function assigned(config,interfaces=os.networkInterfaces()){
 return radius.privateIP(config.listen_address)&&Object.values(interfaces).flat().some(r=>r&&r.address===config.listen_address)&&Number.isInteger(config.auth_port)&&Number.isInteger(config.acct_port)&&config.auth_port!==config.acct_port&&[config.auth_port,config.acct_port].every(p=>p>=1024&&p<=65535);
}
function filterClients(rows,remote=Boolean(process.env.ISP_CENTRAL_URL)){
 return rows.filter(c=>c.enabled&&!c.revoked&&(remote||c.address!=='127.0.0.1'||c.local_node)).sort((a,b)=>a.id.localeCompare(b.id));
}
function prepareKey(data,group){
 // Reuse the existing value, including keys first created by the app. Only
 // ownership/mode are repaired so the app can read the root-owned credential.
 const value=radius.key(data),file=path.join(data,'radius-api.key');
 if(!/^[a-f0-9]{64}$/.test(value))throw Error('The RADIUS API key is invalid');
 fs.chownSync(file,0,group);fs.chmodSync(file,0o640);return value;
}
function write(file,value,mode=0o640,gid){
 const temporary=file+'.tmp-'+randomBytes(6).toString('hex');
 fs.writeFileSync(temporary,value,{encoding:'utf8',mode,flag:'wx'});
 if(gid!==undefined)fs.chownSync(temporary,0,gid);
 fs.chmodSync(temporary,mode);fs.renameSync(temporary,file);
}
function active(){try{return command('/usr/bin/systemctl',['is-active','vendo-radius.service'],3000).trim()==='active';}catch{return false;}}
function stop(){command('/usr/bin/systemctl',['stop','vendo-radius.service'],10000);}
function signature(config,clients,key){return createHash('sha256').update(JSON.stringify({config:{enabled:config.enabled,listen_address:config.listen_address,auth_port:config.auth_port,acct_port:config.acct_port},clients:clients.map(c=>({id:c.id,address:c.address,enabled:c.enabled,secret:c.secret})),key,render:radius.render.toString()})).digest('hex');}
function installState(){try{const value=fs.readFileSync('/run/debian-vendoos/radius-install.json','utf8');return value.length<=8192?JSON.parse(value):null;}catch{return null;}}

async function main(){
 if(process.getuid?.()!==0)throw Error('The RADIUS configuration worker requires root');
 const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase(),data=process.env.DATA_DIR||'/var/lib/debian-vendoos',store=require('./subscribers').secretStore(data);
 await db.initialize();let busy=false,stopping=false,applied='',lastError='';
 try{applied=fs.readFileSync(path.join(BASE,'applied.sha256'),'utf8').trim();}catch{}
 const status=async(state,payload)=>db.query('INSERT INTO isp_radius_runtime(id,state,payload,sampled_at) VALUES(1,$1,$2,now()) ON CONFLICT(id) DO UPDATE SET state=excluded.state,payload=excluded.payload,sampled_at=now()',[state,JSON.stringify({...payload,install:installState()})]);
 async function tick(){
  if(busy||stopping)return;busy=true;let config;
  try{
   const install=await db.get("SELECT value FROM settings WHERE key='isp_radius_install_requested'");
   if(install){command('/usr/bin/systemctl',['start','--no-block','vendo-radius-install.service'],5000);await db.query('DELETE FROM settings WHERE key=$1 AND value=$2',['isp_radius_install_requested',install.value]);}
   config=await db.get('SELECT * FROM isp_radius_config WHERE id=1');if(!config)return;
   const installed=fs.existsSync(BINARY);
   if(!config.enabled){if(active())stop();await status('disabled',{enabled:false,engine_installed:installed,daemon_active:false});lastError='';return;}
   if(!installed){if(active())stop();await status('not_installed',{enabled:true,engine_installed:false,daemon_active:false});return;}
   if(!assigned(config))throw Error('Saved RADIUS listener is not a private address assigned to this server, or ports are invalid');
   const ids=identities();
   fs.mkdirSync(BASE,{recursive:true,mode:0o750});fs.chownSync(BASE,0,ids.gid);fs.chmodSync(BASE,0o750);
   fs.mkdirSync(RUN,{recursive:true,mode:0o750});fs.chownSync(RUN,ids.uid,ids.gid);fs.chmodSync(RUN,0o750);
   const apiKey=prepareKey(data,ids.vendoGid),rows=await db.all('SELECT c.*,g.local_node,g.revoked FROM isp_radius_clients c JOIN isp_gateways g ON g.id=c.gateway_id ORDER BY c.id');
   const clients=filterClients(rows,await require('./isp-connection').isEdge(db)).map(c=>({...c,secret:store.decrypt(c.secret_cipher)})),wanted=signature(config,clients,apiKey);
   const snapshot={enabled:true,engine_installed:true,listen_address:config.listen_address,auth_port:config.auth_port,acct_port:config.acct_port,clients:clients.length,revision:wanted.slice(0,12)};
   if(wanted===applied&&active()){await status('applied',{...snapshot,daemon_active:true});lastError='';return;}
   await status('applying',{...snapshot,daemon_active:active()});
   const candidate=path.join(BASE,'config-'+wanted.slice(0,24)),live=path.join(BASE,'live');
   let previous='';try{previous=fs.realpathSync(live);}catch{}
   if(candidate!==previous){
    if(fs.existsSync(candidate)){
     const st=fs.lstatSync(candidate);if(!st.isDirectory()||st.isSymbolicLink())throw Error('RADIUS staging path is not an owned directory');
     // The path is a fixed child of the root-owned directory and is never the
     // live target. No user input participates in recursive removal.
     fs.rmSync(candidate,{recursive:true,force:true});
    }
    fs.mkdirSync(candidate,{mode:0o700});fs.chownSync(candidate,0,ids.gid);
    const rendered=radius.render(config,clients,apiKey,{dir:candidate,runDir:RUN,port:Number(process.env.PORT||3080)});
    write(path.join(candidate,'radiusd.conf'),rendered.config,0o640,ids.gid);write(path.join(candidate,'dictionary'),rendered.dictionary,0o640,ids.gid);
   }
   // Debug validation output can contain REST/shared credentials. It is kept
   // in a private root-only file rather than copied into runtime or journal.
   try{const output=command(BINARY,['-XC','-d',candidate],12000);write(path.join(BASE,'validation.log'),output,0o600);}
   catch(error){write(path.join(BASE,'validation.log'),String(error.stdout||'')+'\n'+String(error.stderr||''),0o600);throw Error('FreeRADIUS rejected the staged configuration');}
   fs.chmodSync(candidate,0o750);
   if(candidate!==previous){
    const temporary=path.join(BASE,'live.tmp-'+randomBytes(6).toString('hex'));
    fs.symlinkSync(path.basename(candidate),temporary);fs.renameSync(temporary,live);
   }
   try{command('/usr/bin/systemctl',['restart','vendo-radius.service'],15000);if(!active())throw Error('Not active');}
   catch{throw Error('The custom RADIUS service did not become active; check its journal');}
   applied=wanted;write(path.join(BASE,'applied.sha256'),wanted+'\n',0o600);await status('applied',{...snapshot,daemon_active:true});lastError='';
  }catch(error){
   // A rejected rotation/revocation must not leave a daemon accepting the old
   // shared secret indefinitely. Preserve the previous files but fail closed.
   try{if(active())stop();}catch{}
   const message=error.message==='FreeRADIUS rejected the staged configuration'||error.message?.startsWith('Saved RADIUS listener')||error.message?.startsWith('The custom RADIUS service')||error.message==='The RADIUS API key is invalid'?error.message:'RADIUS configuration could not be applied';
   try{await status('failed',{enabled:Boolean(config?.enabled),engine_installed:fs.existsSync(BINARY),daemon_active:false,error:message});}catch{}
   if(lastError!==message){console.error('ISP RADIUS worker:',message,error.code||'');lastError=message;}
  }finally{busy=false;}
 }
 await tick();const timer=setInterval(tick,5000);
 async function shutdown(){stopping=true;clearInterval(timer);while(busy)await new Promise(r=>setTimeout(r,50));await db.close();process.exit(0);}
 process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
}
if(require.main===module)main().catch(error=>{console.error('ISP RADIUS worker startup failed:',error.code||error.message);process.exitCode=1;});
module.exports={main,assigned,filterClients,signature,prepareKey};
