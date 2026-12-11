'use strict';
// Read-only bounded SNMPv2c GETBULK. No caller-controlled OIDs are exposed by HTTP.
const dgram=require('node:dgram'),crypto=require('node:crypto'),net=require('node:net');
const {seq,tlv,integer,oid,children}=require('./olt-snmp')._test;
const INFO='1.3.6.1.4.1.50224.3.3.2.1';
function decodeOid(b){const a=[];let n=0;for(const x of b){n=n*128+(x&127);if(!Number.isSafeInteger(n))throw Error('Invalid OID');if(!(x&128)){a.push(n);n=0;}}if(!a.length||(b.at(-1)&128))throw Error('Invalid OID');const f=a.shift(),first=Math.min(2,Math.floor(f/40));return [first,f-first*40,...a].join('.');}
function number(x){if(!x||![2,65,66,67].includes(x.tag)||!x.body.length||x.body.length>5)throw Error('Invalid numeric value');let n=0;for(const b of x.body)n=n*256+b;if(x.tag===2&&(x.body[0]&128))n-=2**(8*x.body.length);return n;}
function parse(bytes,id,community){
 const top=children(bytes);if(top.length!==1||top[0].tag!==48)throw Error('Invalid SNMP envelope');
 const m=children(top[0].body);if(m.length!==3||number(m[0])!==1||m[1].tag!==4||!m[1].body.equals(Buffer.from(community))||m[2].tag!==162)throw Error('Unexpected SNMP response');
 const p=children(m[2].body);if(p.length!==4||number(p[0])!==id)throw Error('SNMP request ID mismatch');if(number(p[1]))throw Error('OLT returned SNMP error '+number(p[1]));if(p[3].tag!==48)throw Error('Invalid variable list');
 return children(p[3].body).map(v=>{if(v.tag!==48)throw Error('Invalid variable');const pair=children(v.body);if(pair.length!==2||pair[0].tag!==6)throw Error('Invalid variable');const x=pair[1];return {oid:decodeOid(pair[0].body),tag:x.tag,value:x.tag===4?x.body:[2,65,66,67].includes(x.tag)?number(x):null};});
}
function compare(a,b){const x=a.split('.').map(Number),y=b.split('.').map(Number);for(let i=0;i<Math.max(x.length,y.length);i++){if(i===x.length)return -1;if(i===y.length)return 1;if(x[i]!==y[i])return x[i]-y[i];}return 0;}
async function walk(cfg,root,{maxRows=1024,deadline=Date.now()+20000}={}){
 if(!net.isIP(cfg.host)||!Number.isInteger(cfg.port??161)||(cfg.port??161)<1||(cfg.port??161)>65535||typeof cfg.community!=='string'||!cfg.community||Buffer.byteLength(cfg.community)>128)throw Error('Invalid SNMP settings');
 if(cfg.response_host&&(!net.isIP(cfg.response_host)||net.isIP(cfg.response_host)!==net.isIP(cfg.host)))throw Error('Invalid SNMP reply address');
 const socket=dgram.createSocket(net.isIP(cfg.host)===6?'udp6':'udp4');let pending;
 socket.on('error',()=>pending?.(Error('SNMP network request failed')));
 try{
  if(!cfg.response_host)await new Promise((resolve,reject)=>{pending=reject;socket.connect(cfg.port??161,cfg.host,resolve);});
  const rows=[];let cursor=root;
  while(true){
   if(Date.now()>=deadline)throw Error('ONU discovery exceeded time limit');
   const id=crypto.randomInt(1,0x7fffffff);
   const packet=seq(integer(1),tlv(4,Buffer.from(cfg.community)),tlv(165,Buffer.concat([integer(id),integer(0),integer(16),seq(seq(oid(cursor),tlv(5,[])))])));
   const fetchBatch=()=>new Promise((resolve,reject)=>{let settled=false;const done=(e,data)=>{if(settled)return;settled=true;clearTimeout(timer);socket.removeListener('message',onMessage);pending=null;e?reject(e):resolve(data);};const onMessage=(b,peer)=>{if(peer.port!==(cfg.port??161)||![cfg.host,cfg.response_host].includes(peer.address))return;try{if(b.length>16384)throw Error('SNMP response exceeds size limit');done(null,parse(b,id,cfg.community));}catch(e){done(e);}};const timer=setTimeout(()=>done(Error('ONU discovery timed out')),Math.min(cfg.timeout||2500,Math.max(1,deadline-Date.now())));pending=done;socket.on('message',onMessage);const sent=e=>{if(e)done(Error('SNMP send failed'));};if(cfg.response_host)socket.send(packet,cfg.port??161,cfg.host,sent);else socket.send(packet,sent);});
   let batch;for(let attempt=0;attempt<2;attempt++){try{batch=await fetchBatch();break;}catch(e){if(attempt||!/timed out/.test(e.message)||Date.now()>=deadline)throw e;}}
   if(!batch.length)throw Error('Empty SNMP discovery response');
   for(const row of batch){if([128,129,130].includes(row.tag)||!row.oid.startsWith(root+'.'))return rows;if(compare(row.oid,cursor)<=0)throw Error('Non-increasing SNMP OID');if(rows.length>=maxRows)throw Error('ONU discovery exceeds row limit');rows.push(row);cursor=row.oid;}
  }
 }finally{pending=null;try{socket.close();}catch(_){}}
}
async function discoverHsgq(cfg){
 const deadline=Date.now()+30000,columns={};
 // Column definitions: https://oid-base.com/get/1.3.6.1.4.1.50224.3.3.2.1
 for(const col of [2,7,8,15])columns[col]=await walk(cfg,INFO+'.'+col,{deadline});
 const opticalRoot='1.3.6.1.4.1.50224.3.3.3.1.4';let optics=new Map(),optical_error=null;
 try{const rows=await walk(cfg,opticalRoot,{deadline});optics=new Map(rows.filter(r=>r.oid.endsWith('.0.0')).map(r=>[r.oid.slice((opticalRoot+'.').length).split('.')[0],r.value]));}catch(e){optical_error=String(e.message).slice(0,200);}
 const maps=Object.fromEntries(Object.entries(columns).map(([c,rows])=>[c,new Map(rows.map(r=>[r.oid.split('.').at(-1),r]))]));
 return columns[7].map(r=>{
  const key=r.oid.split('.').at(-1),index=Number(key),mac=r.value;
  if(r.tag!==4||!Buffer.isBuffer(mac)||mac.length!==6||mac.every(x=>x===0))throw Error('Invalid ONU MAC returned by device');
  const name=maps[2].get(key),status=maps[8].get(key),distance=maps[15].get(key);
  if(!name||!status||!distance)throw Error('ONU table changed during discovery; retry');
  // EPON device index: slot in bits 24..31, PON in bits 8..15, ONU in bits 0..7.
  const pon=(index>>>8)&255,onu_no=index&255;
  if(!pon||!onu_no)throw Error('Unsupported HSGQ ONU index');
  const raw=optics.get(key),rx_dbm=status.value===1&&Number.isInteger(raw)&&raw>=-5000&&raw<=1000?raw/100:null;
  return {device_index:key,pon,onu_no,serial:[...mac].map(x=>x.toString(16).padStart(2,'0')).join(':').toUpperCase(),name:Buffer.isBuffer(name.value)?name.value.toString('utf8').replace(/[\x00-\x1f\x7f]/g,'').slice(0,200):'',status:status.value===1?'online':status.value===2?'offline':'unknown',distance_m:Number.isInteger(distance.value)&&distance.value>=0?distance.value:null,rx_dbm,optical_error};
 });
}
async function discoverVsol(cfg){
 const base='1.3.6.1.4.1.37950.1.1.5.12.1.25.1',deadline=Date.now()+30000,maps={};
 for(const col of [4,5,9,17]){const rows=await walk(cfg,base+'.'+col,{deadline});maps[col]=new Map(rows.map(r=>[r.oid.slice((base+'.'+col+'.').length),r]));}
 return [...maps[5]].map(([key,mac])=>{
  const parts=key.split('.').map(Number),status=maps[4].get(key),name=maps[9].get(key),distance=maps[17].get(key);
  if(parts.length!==2||parts.some(n=>!Number.isInteger(n)||n<1)||!status||!name||!distance)throw Error('VSOL ONU table changed during discovery; retry');
  const serial=Buffer.isBuffer(mac.value)?mac.value.toString('utf8').trim().toUpperCase():'';
  if(!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(serial))throw Error('Invalid VSOL ONU MAC');
  const label=Buffer.isBuffer(name.value)?name.value.toString('utf8').replace(/[\x00-\x1f\x7f]/g,'').slice(0,200):'';
  return {device_index:key,pon:parts[0],onu_no:parts[1],serial,name:label==='NULL'?'':label,status:status.value===1?'online':status.value===0?'offline':'unknown',distance_m:Number.isInteger(distance.value)&&distance.value>=0?distance.value:null};
 });
}
function driverFor(o){if(o.technology!=='EPON')return null;if(o.vendor==='HSGQ'&&['QLT-E04I','QLT-E4-OLT'].includes(o.model))return {read:module.exports.discoverHsgq,object_id:'1.3.6.1.4.1.50224.3.1.1'};if(o.vendor==='VSOL'&&o.model==='V1600D4-DP-2AC')return {read:module.exports.discoverVsol,object_id:'1.3.6.1.4.1.37950.1.1.5.10.14.1'};return null;}
module.exports={discoverHsgq,discoverVsol,driverFor,_test:{walk,parse,compare,INFO}};
