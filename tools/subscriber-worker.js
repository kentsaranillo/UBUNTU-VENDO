'use strict';
const fs=require('node:fs'),path=require('node:path'),net=require('node:net'),crypto=require('node:crypto'),payment=require('./subscriber-payment-access'),{execFileSync}=require('node:child_process'),s=require('./subscribers'),n=require('./network-changes');
function parseSessions(text){return String(text).split(/\r?\n/).map(l=>l.split('|').map(v=>v.trim())).filter(r=>r.length>=8&&/^vppp\d+$/.test(r[0])&&net.isIPv4(r[2])).map(r=>({interface:r[0],username:r[1],ip:r[2],protocol:r[3],state:r[4],uptime_seconds:Number(r[5])||0,bytes_in:Number(r[6])||0,bytes_out:Number(r[7])||0,rate_limit:r[8]||null}));}
function pppSessionState(row,account){
 // A link event can precede CHAP/IPCP completion. Leave that handshake to the
 // engine, without adding any firewall authorization for the pending session.
 if(row.state!=='active')return 'pending';
 return account?.kind==='pppoe'&&account.username===row.username&&account.ip_address===row.ip&&s.admitted(account)?'active':'terminate';
}
function cli(command,password,{timeout=3000}={}){return new Promise((resolve,reject)=>{let result='',done=false;const socket=net.createConnection({host:'127.0.0.1',port:2009});const finish=e=>{if(done)return;done=true;socket.destroy();e?reject(e):resolve(result);};socket.setTimeout(timeout,()=>finish(Error('Subscriber engine CLI timed out')));socket.on('error',finish);socket.on('connect',()=>socket.write(password+'\n'+command+'\nexit\n'));socket.on('data',b=>{result+=b;if(result.length>2e6)finish(Error('Subscriber engine response is too large'));});socket.on('close',()=>finish());});}
function applyIpoeCooldown(cooldown,account,command,now=Date.now()){
 // Reactivation must clear a preceding suspension/disconnect hold immediately.
 // Actual admission still checks enabled, expiry and access mode below.
 if(command.api_activation===true&&payment.mode(account,now)==='full')cooldown.delete(account.id);
 else cooldown.set(account.id,now+30000);
}
function authBatch(c,sessions,accounts=[],options={}){return require('./subscriber-payment-firewall').batch(c,sessions,accounts,options);}
function firewall(c,sessions,accounts=[]){const intf=c.parent_interface?c.parent_interface+'.'+c.vlan_id:null;return `add table inet vendo_subscribers\ndelete table inet vendo_subscribers\ntable inet vendo_subscribers {
 set authorized { type ifname . ipv4_addr; flags timeout; timeout 10s; }
 set ipoe_pairs { type ether_addr . ipv4_addr; flags timeout; timeout 10s; }
 set ipoe_ips { type ipv4_addr; flags timeout; timeout 10s; }
${require('./subscriber-payment-firewall').definitions} set accounting_upload { type ipv4_addr; counter; }
 set accounting_download { type ipv4_addr; counter; }
${require('./subscriber-payment-firewall').natRules(intf)} chain input { type filter hook input priority -5; policy accept;
 ${require('./subscriber-payment-firewall').inputRules(intf)}
 ${intf?'iifname "'+intf+'" udp dport 67 accept\niifname "'+intf+'" ether saddr . ip saddr @ipoe_pairs ip protocol icmp accept\niifname "'+intf+'" ether saddr . ip saddr @ipoe_pairs meta l4proto { tcp, udp } ct status dnat ct original proto-dst 53 th dport 5354 accept\niifname "'+intf+'" drop':''}
 iifname "vppp*" meta iifname . ip saddr @authorized ip protocol icmp accept
 iifname "vppp*" meta iifname . ip saddr @authorized meta l4proto { tcp, udp } ct status dnat ct original proto-dst 53 th dport 5354 accept
 iifname "vppp*" drop
 iifname != "lo" meta l4proto { tcp, udp } th dport 5355 drop
 iifname != "lo" tcp dport 3081 drop
 }
 chain forward { type filter hook forward priority -5; policy accept;
 ${require('./subscriber-payment-firewall').forwardRules(intf,{portal:true})}${require('./subscriber-payment-firewall').forwardRules(intf)}
 ${intf?'iifname "'+intf+'" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16 } drop\niifname "'+intf+'" ether saddr . ip saddr @ipoe_pairs ip saddr @accounting_upload return\noifname "'+intf+'" ip daddr @ipoe_ips ip daddr @accounting_download return\niifname "'+intf+'" drop\noifname "'+intf+'" drop':''}
 iifname "vppp*" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16 } drop
 iifname "vppp*" meta nfproto ipv6 drop
 oifname "vppp*" meta nfproto ipv6 drop
 iifname "vppp*" meta iifname . ip saddr @authorized ip saddr @accounting_upload return
 iifname "vppp*" drop
 oifname "vppp*" meta oifname . ip daddr @authorized ip daddr @accounting_download return
 oifname "vppp*" drop
 }
}\n`+authBatch(c,sessions,accounts);}
async function main(){const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase(),data=process.env.DATA_DIR||'/var/lib/debian-vendoos',dir=path.join(data,'subscribers'),run=process.env.SUBSCRIBER_RUN_DIR||'/run/debian-vendoos',secrets=s.secretStore(data);await db.initialize();await n.initialize(db);fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.mkdirSync(run,{recursive:true});let signature='',secretSignature='',lastVlan='',accountingSignature='',lastAccounting=0;let counterEpoch=crypto.randomUUID();const cooldown=new Map(),cliFile=path.join(dir,'cli.key');let password;try{password=fs.readFileSync(cliFile,'utf8').trim();}catch{password=crypto.randomBytes(32).toString('hex');fs.writeFileSync(cliFile,password,{mode:0o600});}
 const cmd=(bin,args,input)=>bin==='/usr/sbin/nft'&&input!==undefined&&input!==null&&args.includes('-')?require('./subscriber-payment-firewall').runNftBatch(input,{directory:run,args}):execFileSync(bin,args,{input,encoding:'utf8',maxBuffer:8*1024*1024,timeout:15000,stdio:input?['pipe','pipe','pipe']:['ignore','pipe','pipe']});const write=(file,value,mode=0o600)=>{fs.writeFileSync(file+'.tmp',value,{mode});fs.renameSync(file+'.tmp',file);};
 function cleanupVlans(keep){for(const i of JSON.parse(cmd('/usr/sbin/ip',['-j','link','show']))){if(i.ifalias==='vendo-subscriber'&&i.ifname!==keep)cmd('/usr/sbin/ip',['link','delete','dev',i.ifname]);}}
 async function accounting(accounts){for(const [set,column]of [['accounting_upload','bytes_out'],['accounting_download','bytes_in']]){const parsed=JSON.parse(cmd('/usr/sbin/nft',['-j','list','set','inet','vendo_subscribers',set])),elements=parsed.nftables.map(r=>r.set).find(Boolean)?.elem||[],existing=new Map(elements.map(v=>{const e=v.elem||v;return [typeof e==='string'?e:e.val,Number(e.counter?.bytes||v.counter?.bytes||0)];})),ips=new Set(accounts.map(a=>a.ip_address)),lines=[],readings=[];for(const a of accounts){const counter=existing.get(a.ip_address);if(counter===undefined)lines.push('add element inet vendo_subscribers '+set+' { '+a.ip_address+' }');readings.push({id:a.id,ip:a.ip_address,counter:counter??0});}for(const ip of existing.keys())if(!ips.has(ip))lines.push('delete element inet vendo_subscribers '+set+' { '+ip+' }');await require('./subscriber-accounting').record(db,counterEpoch,column,readings);if(lines.length)cmd('/usr/sbin/nft',['-f','-'],lines.join('\n')+'\n');}}
 let paymentTableReady=false,portalReady=false,lastPortalCheck=0,shapeStatus={pending:0,readback_available:true};const shaped=new Map();
 const paymentDns=require('./subscriber-payment-dns').createPaymentDns({onPins:(_pins,added)=>{if(!paymentTableReady||!portalReady)throw Error('Payment access is not ready');if(added?.length)cmd('/usr/sbin/nft',['-f','-'],require('./subscriber-payment-dns').pinBatch(added,Date.now(),false));}});
 async function paymentReady(accounts){
  if(!accounts.some(a=>payment.grant(a))){portalReady=false;paymentDns.update([]);await paymentDns.stop();return false;}
  if(Date.now()-lastPortalCheck>1500){lastPortalCheck=Date.now();try{const result=await fetch('http://127.0.0.1:3081/api/customer/access-info',{signal:AbortSignal.timeout(700),redirect:'error'}),body=await result.text();if(body.length>256)throw Error();const value=JSON.parse(body);portalReady=result.ok&&value.customer_only===true&&value.version===1;}catch{portalReady=false;}}
  paymentDns.update(accounts);if(!paymentDns.ready)try{await paymentDns.start();}catch{portalReady=false;}return portalReady&&paymentDns.ready;
 }
 function rateValue(value){return String(value||'').trim().split('/').map(v=>{const m=/^(\d+(?:\.\d+)?)([kmg]?)$/i.exec(v.trim());return m?Number(m[1])*({k:1,m:1000,g:1000000}[m[2].toLowerCase()]||1):NaN;}).join('/');}
 async function shapeSessions(rows,byUsername){
  const authorized=new Set(),pending=new Set(),requests=[],deadline=Date.now()+1200;let readback=true;
  for(const row of rows){const account=byUsername.get(row.username);if(row.state!=='active'||!account||account.kind!=='pppoe'||account.ip_address!==row.ip)continue;
   const rates=s.effectiveRates(account),target=rates.download_kbps+'/'+rates.upload_kbps,mode=payment.mode(account),identity=row.username+'|'+row.ip,previous=shaped.get(row.interface),observed=rateValue(row.rate_limit);
   if(observed===target){shaped.set(row.interface,{target,mode,identity});authorized.add(row.interface);continue;}
   if(!row.rate_limit){readback=false;if(mode==='full'&&(!previous||previous.identity!==identity||previous.mode==='full')){authorized.add(row.interface);continue;}}
   pending.add(account.id);requests.push({row,account,target,mode,identity,priority:mode==='full'?0:1});
  }
  const selected=requests.sort((a,b)=>a.priority-b.priority).slice(0,50);
  if(selected.length){
   try{await cli(selected.map(r=>'shaper change '+r.row.interface+' '+r.target).join('\n'),password,{timeout:Math.max(1,Math.min(700,deadline-Date.now()))});}catch{}
   if(Date.now()<deadline)try{
    const current=parseSessions(await cli('show sessions ifname,username,ip,type,state,uptime-raw,rx-bytes-raw,tx-bytes-raw,rate-limit',password,{timeout:Math.max(1,Math.min(500,deadline-Date.now()))})),observed=new Map(current.map(r=>[r.interface,r]));
    for(const request of selected){const row=observed.get(request.row.interface);if(row&&row.state==='active'&&row.username===request.row.username&&row.ip===request.row.ip&&rateValue(row.rate_limit)===request.target){shaped.set(row.interface,{target:request.target,mode:request.mode,identity:request.identity});authorized.add(row.interface);pending.delete(request.account.id);}}
   }catch{}
  }
  shapeStatus={pending:pending.size,readback_available:readback};return {authorized,pending};
 }
 async function status(payload){let install=null;try{install=JSON.parse(fs.readFileSync(path.join(run,'subscriber-install.json'),'utf8'));}catch{}await db.query('INSERT INTO subscriber_runtime(id,payload) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,sampled_at=now()',[JSON.stringify({...payload,install})]);}
 async function poll(){let release;for(let attempt=0;attempt<12&&!release;attempt++){release=await n.lock(db);if(!release)await new Promise(r=>setTimeout(r,40+Math.floor(Math.random()*80)));}if(!release)return;try{const values=Object.fromEntries((await db.all('SELECT key,value FROM settings')).map(r=>[r.key,r.value])),c={...s.defaults(),...JSON.parse(values[s.KEY]||'{}')},radiusConfig=c.radius_auth?await db.get('SELECT * FROM isp_radius_config WHERE id=1 AND enabled'):null,radiusClient=c.radius_auth?await db.get("SELECT c.* FROM isp_radius_clients c JOIN isp_gateways g ON g.id=c.gateway_id WHERE g.local_node AND c.address='127.0.0.1' AND c.enabled"):null,radius=radiusConfig&&radiusClient?{...radiusConfig,secret:secrets.decrypt(radiusClient.secret_cipher)}:null,revision=await n.revision(db),installed=fs.existsSync(s.ENGINE),wanted=JSON.stringify({c,radius}),intf=c.parent_interface+'.'+c.vlan_id;
 if(values.subscriber_install_requested){cmd('/usr/bin/systemctl',['start','--no-block','vendo-subscriber-install.service']);await db.query('DELETE FROM settings WHERE key=$1 AND value=$2',['subscriber_install_requested',values.subscriber_install_requested]);}
 const accounts=await db.all('SELECT * FROM subscriber_accounts ORDER BY id');
 if(!c.enabled){portalReady=false;paymentDns.update([]);await paymentDns.stop();if(signature!==wanted){cmd('/usr/bin/systemctl',['stop','vendo-subscriber-engine.service']);cleanupVlans(null);cmd('/usr/sbin/nft',['-f','-'],firewall(c,[]));signature=wanted;secretSignature='';counterEpoch=crypto.randomUUID();}write(path.join(run,'subscriber-interfaces.json'),JSON.stringify({sampled_at:new Date().toISOString(),interfaces:[]}),0o644);await status({state:installed?'disabled':'not_installed',engine_installed:installed,sessions:[]});await n.report(db,'subscriber',revision);return;}
 s.validateServer(c,{zones:await db.all('SELECT * FROM zones'),settings:values,interfaces:JSON.parse(cmd('/usr/sbin/ip',['-j','-4','address','show']))});if(c.pppoe&&!installed)throw Error('PPPoE engine is not installed');
 if(signature!==wanted){cmd('/usr/sbin/nft',['-c','-f','-'],firewall(c,[]));cmd('/usr/sbin/nft',['-f','-'],firewall(c,[]));cmd('/usr/bin/systemctl',['stop','vendo-subscriber-engine.service']);cleanupVlans(intf);let link;try{link=JSON.parse(cmd('/usr/sbin/ip',['-j','-d','link','show','dev',intf]))[0];}catch{}if(link&&link.ifalias!=='vendo-subscriber')throw Error('Dedicated VLAN exists but is not owned by the subscriber service');if(!link){cmd('/usr/sbin/ip',['link','add','link',c.parent_interface,'name',intf,'type','vlan','id',String(c.vlan_id)]);cmd('/usr/sbin/ip',['link','set','dev',intf,'alias','vendo-subscriber']);}cmd('/usr/sbin/ip',['link','set','dev',intf,'up']);cmd('/usr/sbin/ip',['-4','address','flush','dev',intf]);cmd('/usr/sbin/ip',['address','replace',c.gateway+'/'+s.cidr(c.subnet).prefix,'dev',intf]);const ipv6='/proc/sys/net/ipv6/conf/'+intf+'/disable_ipv6';if(fs.existsSync(ipv6))fs.writeFileSync(ipv6,'1');if(c.pppoe){const rendered=s.render(c,accounts,{dir,cliPassword:password,decrypt:secrets.decrypt,radius});write(path.join(dir,'engine.conf'),rendered.config);write(path.join(dir,'chap-secrets'),rendered.secrets);cmd('/usr/bin/systemctl',['start','vendo-subscriber-engine.service']);let ready=false;for(let attempt=0;attempt<12;attempt++){try{await cli('show stat',password);ready=true;break;}catch{await new Promise(r=>setTimeout(r,150));}}if(!ready)throw Error('PPPoE engine did not become ready');secretSignature=rendered.secrets;}signature=wanted;lastVlan=intf;counterEpoch=crypto.randomUUID();}
 paymentTableReady=true;const paymentApplied=await paymentReady(accounts);
 if(c.pppoe){const rendered=s.render(c,accounts,{dir,cliPassword:password,decrypt:secrets.decrypt,radius});if(secretSignature!==rendered.secrets){write(path.join(dir,'chap-secrets'),rendered.secrets);secretSignature=rendered.secrets;}}
 // API account saves and disconnect commands commit in one transaction, so
 // PostgreSQL now() gives them exactly the same timestamp. A later explicit
 // disconnect does not update the account and must retain its normal hold.
 for(const q of await db.all("SELECT q.*,COALESCE(a.enabled AND a.access_reason='external-api' AND a.updated_at=q.created_at,false) AS api_activation FROM subscriber_commands q LEFT JOIN subscriber_accounts a ON a.username=q.username WHERE q.state='queued' ORDER BY q.created_at LIMIT 100")){if(!/^[A-Za-z0-9_.@:\-]{1,64}$/.test(q.username))throw Error('Invalid subscriber command');const a=accounts.find(a=>a.username===q.username);if(a?.kind==='ipoe'){applyIpoeCooldown(cooldown,a,q);for(const direction of ['-s','-d'])try{cmd('/usr/sbin/conntrack',['-D','-f','ipv4',direction,a.ip_address]);}catch{}}else if(c.pppoe)await cli('terminate username '+q.username+' hard',password);await db.query("UPDATE subscriber_commands SET state='complete' WHERE id=$1",[q.id]);}
 const eligible=accounts.filter(a=>s.admitted(a)&&c[a.kind]&&(!cooldown.has(a.id)||cooldown.get(a.id)<=Date.now())),valid=[];
 const observed=c.pppoe?parseSessions(await cli('show sessions ifname,username,ip,type,state,uptime-raw,rx-bytes-raw,tx-bytes-raw,rate-limit',password)):[],interfaces=new Set(observed.map(r=>r.interface)),byUsername=new Map(eligible.map(a=>[a.username,a]));for(const name of shaped.keys())if(!interfaces.has(name))shaped.delete(name);const shaping=await shapeSessions(observed,byUsername);
 for(const r of observed){const a=byUsername.get(r.username),state=pppSessionState(r,a);if(state==='pending')continue;if(state==='terminate'){await cli('terminate if '+r.interface+' hard',password);continue;}if(shaping.authorized.has(r.interface)){const mode=payment.mode(a);valid.push({...r,account_id:a.id,label:a.label,access_mode:mode,state:mode==='restricted'?'restricted':'active',authorization_until:a.expires_at,payment_access:payment.grant(a)});}}
 // Link/account events can arrive in bursts. Preserve normal counter sampling
 // cadence while admitting a newly allocated address without waiting for it.
 const nextAccounting=counterEpoch+'|'+accounts.map(a=>a.id+':'+a.ip_address).join('|');if(nextAccounting!==accountingSignature||Date.now()-lastAccounting>=1800){await accounting(accounts);accountingSignature=nextAccounting;lastAccounting=Date.now();}const usage=new Map((await db.all('SELECT id,bytes_in,bytes_out FROM subscriber_accounts')).map(a=>[a.id,a]));for(const a of accounts)Object.assign(a,usage.get(a.id));cmd('/usr/sbin/nft',['-f','-'],authBatch(c,valid,eligible,{ready:paymentApplied,pins:paymentDns.snapshot()}));
 const leases=require('./customer-bypass').readLeases(fs);for(const a of eligible.filter(a=>a.kind==='ipoe')){const lease=leases.find(l=>l.mac===a.mac&&l.ip===a.ip_address);if(lease)valid.push({account_id:a.id,label:a.label,username:a.username,protocol:'IPoE / DHCP lease',interface:intf,ip:a.ip_address,state:payment.mode(a)==='restricted'?'restricted':'lease',access_mode:payment.mode(a),lease_expires_at:lease.expires_at,bytes_in:a.bytes_out,bytes_out:a.bytes_in});}
 write(path.join(run,'subscriber-interfaces.json'),JSON.stringify({sampled_at:new Date().toISOString(),interfaces:[...new Set([...valid.filter(r=>r.protocol!=='IPoE / DHCP lease').map(r=>r.interface),...(c.ipoe?[intf]:[])])]}),0o644);
 let dhcpApplied=true;if(c.ipoe){const expected=s.dhcpConfig(c,accounts);dhcpApplied=fs.readFileSync(path.join(run,'dnsmasq-vlans.conf'),'utf8').includes(expected)&&cmd('/usr/bin/systemctl',['is-active','vendo-dnsmasq.service']).trim()==='active';}await status({state:dhcpApplied?'applied':'applying',engine_installed:installed,sessions:valid,vlan:intf,payment_access:{state:paymentApplied?'applied':'unavailable',resolver_port:5355,portal_port:3081,dns_issues:paymentDns.diagnostics,local_https_supported:false,external_checkout_verified:false,shaper:shapeStatus},account_versions:accounts.filter(a=>(payment.mode(a)!=='restricted'||paymentApplied)&&!shaping.pending.has(a.id)).map(a=>({id:a.id,version:s.accountVersion(a),access_mode:payment.mode(a)}))});if(dhcpApplied)await n.report(db,'subscriber',revision);
 }catch(e){await status({state:'failed',error:String(e.message).slice(0,240),sessions:[],vlan:lastVlan||null});await n.report(db,'subscriber',await n.revision(db),String(e.message).slice(0,240));console.error('Subscriber worker:',e.message);}finally{await release();}}
 const wakeups=require('./subscriber-wakeup'),wakeup=wakeups.createWakeup(),stopDatabase=await wakeups.watchDatabase(db,wakeup,{onError:console.error}),stopLinks=wakeups.watchLinks(wakeup,{onError:console.error});
 try{await poll();while(await wakeup.wait())await poll();}finally{stopLinks();await stopDatabase();await db.close();}
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={parseSessions,cli,firewall,authBatch,applyIpoeCooldown,pppSessionState};
