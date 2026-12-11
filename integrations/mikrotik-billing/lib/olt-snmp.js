'use strict';
// Bounded SNMPv2c GET only. Standard system objects (RFC 3416 / RFC 3418).
// Deliberately no SET, walks, credentials defaults, or vendor-specific commands.
const dgram=require('node:dgram'),crypto=require('node:crypto'),net=require('node:net');
const OIDS=['1.3.6.1.2.1.1.1.0','1.3.6.1.2.1.1.2.0','1.3.6.1.2.1.1.3.0','1.3.6.1.2.1.1.5.0'];
function tlv(tag,body){body=Buffer.from(body);const n=body.length;return Buffer.concat([Buffer.from(n<128?[tag,n]:n<256?[tag,0x81,n]:[tag,0x82,n>>8,n&255]),body]);}
function integer(n){const b=Buffer.alloc(4);b.writeUInt32BE(n);let i=0;while(i<3&&b[i]===0&&!(b[i+1]&128))i++;return tlv(2,b.subarray(i));}
function oid(s){return tlv(6,Buffer.from(s.split('.').map(Number).reduce((a,n,i)=>{if(i===0)return[n*40];if(i===1){a[0]+=n;return a;}const p=[n&127];while(n>=128){n=Math.floor(n/128);p.unshift((n&127)|128);}return a.concat(p);},[])));}
function seq(...xs){return tlv(0x30,Buffer.concat(xs));}
function request(id,community){return seq(integer(1),tlv(4,Buffer.from(community)),tlv(0xa0,Buffer.concat([integer(id),integer(0),integer(0),seq(...OIDS.map(o=>seq(oid(o),tlv(5,[]))))])));}
function children(bytes){let i=0;const out=[];while(i<bytes.length){if(i+2>bytes.length)throw Error('Malformed SNMP response');const tag=bytes[i++];let len=bytes[i++];if(len&128){const count=len&127;if(!count||count>2||i+count>bytes.length)throw Error('Invalid SNMP length');len=0;for(let n=0;n<count;n++)len=len*256+bytes[i++];}if(i+len>bytes.length)throw Error('Truncated SNMP response');out.push({tag,body:bytes.subarray(i,i+len)});i+=len;if(out.length>32)throw Error('Oversized SNMP response');}return out;}
function uint(x,tag=2){if(!x||x.tag!==tag||!x.body.length||x.body.length>5||x.body[0]&128)throw Error('Invalid SNMP integer');return [...x.body].reduce((n,v)=>n*256+v,0);}
function decodeOid(x){if(!x||x.tag!==6||!x.body.length)throw Error('Invalid SNMP OID');const values=[];let n=0,pending=false;for(const b of x.body){n=n*128+(b&127);if(!Number.isSafeInteger(n))throw Error('Invalid SNMP OID');pending=!!(b&128);if(!pending){values.push(n);n=0;}}if(pending||!values.length)throw Error('Invalid SNMP OID');const first=values.shift(),a=Math.min(2,Math.floor(first/40));return [a,first-a*40,...values].join('.');}
function response(bytes,id,community){const top=children(bytes);if(top.length!==1||top[0].tag!==0x30)throw Error('Invalid SNMP envelope');const m=children(top[0].body);if(m.length!==3||uint(m[0])!==1||m[1].tag!==4||!m[1].body.equals(Buffer.from(community))||m[2].tag!==0xa2)throw Error('Unexpected SNMP response');const p=children(m[2].body);if(p.length!==4||uint(p[0])!==id)throw Error('SNMP request ID mismatch');if(uint(p[1])!==0)throw Error('OLT returned SNMP error '+uint(p[1]));uint(p[2]);if(p[3].tag!==0x30)throw Error('Invalid SNMP variable list');const vars=children(p[3].body);if(vars.length!==OIDS.length)throw Error('Incomplete SNMP response');const values=vars.map((v,i)=>{if(v.tag!==0x30)throw Error('Invalid SNMP variable');const pair=children(v.body);if(pair.length!==2||decodeOid(pair[0])!==OIDS[i])throw Error('Unexpected SNMP object');const x=pair[1];if([0x80,0x81,0x82].includes(x.tag))return null;if(i===1)return decodeOid(x);if(i===2)return uint(x,0x43)/100;if(x.tag!==4)throw Error('Unexpected SNMP value type');return x.body.toString('utf8').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,1024);});if(values.every(v=>v===null))throw Error('OLT does not expose the requested system objects');return {description:values[0],object_id:values[1],uptime_seconds:values[2],name:values[3]};}
function readSystemOnce({host,port=161,community,timeout=4000,response_host=''}){
 if(response_host&&(!net.isIP(response_host)||net.isIP(response_host)!==net.isIP(host)))return Promise.reject(Error('Invalid SNMP reply address'));
 if(!net.isIP(host)||!Number.isInteger(port)||port<1||port>65535||typeof community!=='string'||!community.length||Buffer.byteLength(community)>128)return Promise.reject(Error('Invalid SNMP connection settings'));
 return new Promise((resolve,reject)=>{const socket=dgram.createSocket(net.isIP(host)===6?'udp6':'udp4'),id=crypto.randomInt(1,0x7fffffff);let done=false;
 const finish=(err,data)=>{if(done)return;done=true;clearTimeout(timer);try{socket.close();}catch(_){}err?reject(err):resolve(data);};
 const timer=setTimeout(()=>finish(Object.assign(Error('SNMP timed out. Check the read-only community, UDP port and OLT access list.'),{code:'SNMP_TIMEOUT'})),timeout);
 socket.on('error',()=>finish(Error('SNMP network request failed')));
 // Connected UDP socket accepts responses only from the configured endpoint.
 socket.on('message',(bytes,peer)=>{if(peer.port!==port||![host,response_host].filter(Boolean).includes(peer.address))return;if(bytes.length>8192)return finish(Error('SNMP response exceeds size limit'));try{finish(null,response(bytes,id,community));}catch(e){finish(e);}});
 const sent=e=>{if(e)finish(Error('SNMP request could not be sent'));};
 if(response_host)socket.send(request(id,community),port,host,sent);
 else socket.connect(port,host,()=>socket.send(request(id,community),sent));
 });
}
async function readSystem(cfg){
 try{return await readSystemOnce(cfg);}catch(e){
  // A lost UDP GET is safe to repeat once. Never retry invalid replies or writes.
  if(e.code!=='SNMP_TIMEOUT')throw e;
  return readSystemOnce(cfg);
 }
}
module.exports={readSystem,_test:{tlv,integer,oid,seq,children,request,response,OIDS}};
