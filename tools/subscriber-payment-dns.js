'use strict';

const dns=require('node:dns'),dgram=require('node:dgram'),net=require('node:net'),os=require('node:os'),{createHash}=require('node:crypto'),access=require('./subscriber-payment-access');
const public4=ip=>require('./isp-payment-access-policy').public4(ip);
function question(wire){
 if(!Buffer.isBuffer(wire)||wire.length<17||wire.length>512||wire.readUInt16BE(2)&0xf800||wire.readUInt16BE(4)!==1||wire.readUInt16BE(6)||wire.readUInt16BE(8)||wire.readUInt16BE(10)>1)throw Error('Invalid DNS question');
 let cursor=12;const labels=[];for(let count=0;count<128;count++){const size=wire[cursor++];if(size===0)break;if(!size||size>63||cursor+size>wire.length)throw Error('Invalid DNS name');const label=wire.subarray(cursor,cursor+size).toString('ascii');if(!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label))throw Error('Invalid DNS name');labels.push(label.toLowerCase());cursor+=size;}
 if(!labels.length||labels.join('.').length>253||cursor+4>wire.length||wire[cursor-1]!==0)throw Error('Invalid DNS question');
 const type=wire.readUInt16BE(cursor),qclass=wire.readUInt16BE(cursor+2);if(qclass!==1)throw Error('Invalid DNS class');return {host:labels.join('.'),type,end:cursor+4};
}
function response(wire,q,ips=[],ttl=0,rcode=0){
 const header=Buffer.alloc(12);wire.copy(header,0,0,2);header.writeUInt16BE(0x8000|(wire.readUInt16BE(2)&0x0100)|rcode,2);header.writeUInt16BE(1,4);header.writeUInt16BE(ips.length,6);
 const answers=ips.map(ip=>{const answer=Buffer.alloc(16);answer.writeUInt16BE(0xc00c,0);answer.writeUInt16BE(1,2);answer.writeUInt16BE(1,4);answer.writeUInt32BE(ttl,6);answer.writeUInt16BE(4,10);Buffer.from(ip.split('.').map(Number)).copy(answer,12);return answer;});return Buffer.concat([header,wire.subarray(12,q.end),...answers]);
}
function pinBatch(pins,now=Date.now(),flush=true){
 const selected=new Map();for(const p of pins)if(public4(p.ip)&&net.isIPv4(p.source)&&p.expires_at>now){const key=p.source+'|'+p.ip;if(!selected.has(key)||selected.get(key).expires_at<p.expires_at)selected.set(key,p);}
 const rows=[...selected.values()].map(p=>`${p.source} . ${p.ip} . 443 timeout ${Math.max(1,Math.ceil((p.expires_at-now)/1000))}s`);
 return (flush?'flush set inet vendo_subscribers payment_destinations\n':'')+(rows.length?'add element inet vendo_subscribers payment_destinations { '+rows.join(', ')+' }\n':'');
}
function createPaymentDns({resolve4,onPins=()=>{},now=Date.now,maxInflight=16,localIPv4=()=>Object.values(os.networkInterfaces()).flat().filter(a=>a?.family==='IPv4').map(a=>a.address)}={}){
 const upstream=new dns.promises.Resolver({timeout:1500,tries:1});upstream.setServers(['1.1.1.1','8.8.8.8']);resolve4||=(host=>upstream.resolve4(host,{ttl:true}));
 let clients=new Map(),cache=new Map(),pins=new Map(),inflight=new Map(),udp,tcp,ready=false,connections=new Set(),globalQuota={since:0,count:0};const quotas=new Map(),issues=new Map();
 const digest=g=>createHash('sha256').update(JSON.stringify(g)).digest('hex');
 function snapshot(){const time=now();for(const [key,pin]of pins)if(pin.expires_at<=time||clients.get(pin.source)?.signature!==pin.signature)pins.delete(key);return [...pins.values()];}
 function update(accounts){const next=new Map(),hosts=new Set();for(const a of accounts){const g=access.mode(a,now())==='restricted'?access.grant(a,now()):null;if(g&&net.isIPv4(a.ip_address)){next.set(a.ip_address,{grant:g,signature:digest(g)});for(const host of g.allowed_hosts)hosts.add(host);}}clients=next;snapshot();for(const ip of quotas.keys())if(!clients.has(ip))quotas.delete(ip);for(const host of issues.keys())if(!hosts.has(host))issues.delete(host);}
 async function lookup(host){
  const hit=cache.get(host);if(hit&&hit.expires_at>now())return hit;if(inflight.has(host))return inflight.get(host);if(inflight.size>=maxInflight)throw Error('DNS busy');
  const work=(async()=>{const records=await resolve4(host);if(!Array.isArray(records)||!records.length||records.length>32)throw Error('Payment DNS response invalid');const addresses=records.map(r=>typeof r==='string'?r:r.address);if(addresses.some(ip=>localIPv4().includes(ip)))throw Object.assign(Error('Local HTTPS payment origins are unsupported'),{code:'LOCAL_HTTPS_NOT_SUPPORTED'});if(addresses.some(ip=>!public4(ip)))throw Object.assign(Error('Payment DNS returned a non-public address'),{code:'NON_PUBLIC_PAYMENT_ADDRESS'});const ips=[...new Set(addresses)].slice(0,8),ttl=Math.max(1,Math.min(60,...records.map(r=>Number.isFinite(r.ttl)&&r.ttl>=0?Math.max(1,Math.floor(r.ttl)):30))),value={ips,expires_at:now()+ttl*1000};cache.set(host,value);issues.delete(host);if(cache.size>2048)cache.delete(cache.keys().next().value);return value;})().catch(error=>{issues.set(host,{host,code:error.code==='LOCAL_HTTPS_NOT_SUPPORTED'||error.code==='NON_PUBLIC_PAYMENT_ADDRESS'?error.code:'PAYMENT_DNS_UNAVAILABLE',sampled_at:new Date(now()).toISOString()});if(issues.size>32)issues.delete(issues.keys().next().value);throw error;}).finally(()=>inflight.delete(host));inflight.set(host,work);return work;
 }
 async function answer(wire,source){
  let q;try{q=question(wire);}catch{return null;}const current=clients.get(source),time=now();if(!current||!access.grant({access_mode:'restricted',access_reason:'overdue',payment_access:current.grant},time))return response(wire,q,[],0,3);
  if(time-globalQuota.since>=1000)globalQuota={since:time,count:1};else if(++globalQuota.count>500)return response(wire,q,[],0,5);
  const quota=quotas.get(source);if(!quota||time-quota.since>=1000)quotas.set(source,{since:time,count:1});else if(++quota.count>30)return response(wire,q,[],0,5);
  const portal=new URL(current.grant.portal_url).hostname;
  if(q.host!==portal&&!current.grant.allowed_hosts.includes(q.host))return response(wire,q,[],0,3);
  if(q.type===28)return response(wire,q);if(q.type!==1)return response(wire,q,[],0,3);
  if(q.host===portal)return response(wire,q,[current.grant.portal_ipv4],Math.max(1,Math.min(30,Math.floor((Date.parse(current.grant.valid_until)-time)/1000))));
  try{const value=await lookup(q.host);if(clients.get(source)?.signature!==current.signature||Date.parse(current.grant.valid_until)<=now())return response(wire,q,[],0,3);const end=Math.min(value.expires_at,Date.parse(current.grant.valid_until)),ttl=Math.max(1,Math.floor((end-now())/1000)),added=[];if(pins.size+value.ips.filter(ip=>!pins.has(source+'|'+q.host+'|'+ip)).length>131072)throw Error('Payment DNS pin capacity reached');for(const ip of value.ips){const key=source+'|'+q.host+'|'+ip,old=pins.get(key);if(old&&old.expires_at===end)continue;if(pins.size>=131072&&!old)throw Error('Payment DNS pin capacity reached');const pin={source,ip,expires_at:end,signature:current.signature};pins.set(key,pin);added.push(pin);}try{if(added.length)await onPins(null,added);}catch(error){for(const pin of added)pins.delete(source+'|'+q.host+'|'+pin.ip);issues.set(q.host,{host:q.host,code:'PAYMENT_POLICY_INSTALL_FAILED',sampled_at:new Date(now()).toISOString()});throw error;}issues.delete(q.host);return response(wire,q,value.ips,ttl);}catch{return response(wire,q,[],0,2);}
 }
 async function start({host='0.0.0.0',port=5355}={}){
  if(ready)return;udp=dgram.createSocket('udp4');tcp=net.createServer(socket=>{if(connections.size>=64){socket.destroy();return;}connections.add(socket);socket.setTimeout(1500,()=>socket.destroy());let wire=Buffer.alloc(0),done=false;socket.on('data',part=>{if(done)return;wire=Buffer.concat([wire,part]);if(wire.length>514){socket.destroy();return;}if(wire.length<2)return;const size=wire.readUInt16BE(0);if(size>512||size<17){socket.destroy();return;}if(wire.length<size+2)return;done=true;answer(wire.subarray(2,size+2),String(socket.remoteAddress).replace(/^::ffff:/,'')).then(result=>{if(!result)return socket.destroy();const length=Buffer.alloc(2);length.writeUInt16BE(result.length);socket.end(Buffer.concat([length,result]));}).catch(()=>socket.destroy());});socket.on('error',()=>{});socket.on('close',()=>connections.delete(socket));});
  udp.on('message',(wire,peer)=>{answer(wire,peer.address).then(result=>{if(result&&udp)udp.send(result,peer.port,peer.address,()=>{});}).catch(()=>{});});udp.on('error',()=>{});tcp.on('error',()=>{});
  try{await Promise.all([new Promise((resolve,reject)=>{udp.once('error',reject);udp.bind(port,host,resolve);}),new Promise((resolve,reject)=>{tcp.once('error',reject);tcp.listen(port,host,resolve);})]);ready=true;}catch(error){await stop();throw error;}
 }
 async function stop(){ready=false;for(const socket of connections)socket.destroy();await Promise.all([udp?new Promise(resolve=>{try{udp.close(resolve);}catch{resolve();}}):null,tcp?new Promise(resolve=>{try{tcp.close(resolve);}catch{resolve();}}):null]);udp=null;tcp=null;}
 return {update,answer,snapshot,start,stop,get ready(){return ready;},get diagnostics(){return [...issues.values()];}};
}
module.exports={public4,question,response,pinBatch,createPaymentDns};
