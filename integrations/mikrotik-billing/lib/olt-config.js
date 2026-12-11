'use strict';
const dgram=require('node:dgram'),crypto=require('node:crypto'),net=require('node:net');
const {seq,tlv,integer,oid}=require('./olt-snmp')._test;
const {parse}=require('./olt-discovery')._test;
const H='1.3.6.1.4.1.50224.3.3.2.1',V='1.3.6.1.4.1.37950.1.1.5.12.1';
function exchange(cfg,bindings,set=false){
 if(!net.isIP(cfg.host)||!Number.isInteger(cfg.port)||cfg.port<1||cfg.port>65535||typeof cfg.community!=='string'||!cfg.community||Buffer.byteLength(cfg.community)>128||cfg.response_host&&(!net.isIP(cfg.response_host)||net.isIP(cfg.response_host)!==net.isIP(cfg.host)))return Promise.reject(Error('Invalid SNMP connection settings'));
 if(!bindings.length||bindings.length>12)return Promise.reject(Error('Invalid configuration request'));
 const id=crypto.randomInt(1,0x7fffffff),packet=seq(integer(1),tlv(4,Buffer.from(cfg.community)),tlv(set?163:160,Buffer.concat([integer(id),integer(0),integer(0),seq(...bindings.map(b=>seq(oid(b.oid),set?b.type==='text'?tlv(4,Buffer.from(b.value)):integer(b.value):tlv(5,[]))))])));
 return new Promise((resolve,reject)=>{const s=dgram.createSocket(net.isIP(cfg.host)===6?'udp6':'udp4');let done=false;const finish=(e,r)=>{if(done)return;done=true;clearTimeout(timer);try{s.close();}catch(_){}e?reject(e):resolve(r);};
 const timer=setTimeout(()=>finish(Error(set?'Device did not acknowledge the change; its outcome is unknown. Reload current settings before trying again.':'Reading ONU configuration timed out')),cfg.timeout||4000);
 s.on('error',()=>finish(Error('SNMP configuration network error')));
 s.on('message',(bytes,peer)=>{if(peer.port!==cfg.port||![cfg.host,cfg.response_host].includes(peer.address))return;try{if(bytes.length>8192)throw Error('Oversized response');const rows=parse(bytes,id,cfg.community);if(rows.length!==bindings.length||rows.some((r,i)=>r.oid!==bindings[i].oid))throw Error('Unexpected configuration response');finish(null,rows);}catch(e){finish(e);}});
 // Never retry a SET: a lost acknowledgement does not mean it was not applied.
 s.send(packet,cfg.port,cfg.host,e=>{if(e)finish(Error('SNMP configuration send failed'));});
 });
}
function schema(o,u){
 if(o.technology!=='EPON')throw Error('Configuration is not supported for this model');
 if(o.vendor==='HSGQ'&&['QLT-E04I','QLT-E4-OLT'].includes(o.model))return {
 identityOid:H+'.7.'+u.device_index,
 fields:[{key:'name',label:'ONU name',type:'text',max:64,oid:H+'.2.'+u.device_index},{key:'admin',label:'ONU data channel',type:'choice',choices:[[1,'Enabled'],[2,'Disabled — disconnects service']],oid:H+'.9.'+u.device_index}],
 native_url:'http://'+o.host+'/',notes:'VLAN, bandwidth, WAN/PPPoE and Wi-Fi settings are not verified by this SNMP driver. Use the OLT native interface for additional settings.'};
 if(o.vendor==='VSOL'&&o.model==='V1600D4-DP-2AC')return {
 identityOid:V+'.25.1.5.'+u.pon+'.'+u.onu_no,
 fields:[{key:'name',label:'ONU description',type:'text',max:64,oid:V+'.25.1.9.'+u.pon+'.'+u.onu_no}],
 native_url:'https://'+o.host+'/action/main.html',notes:'Description changes use the documented VSOL commit command. Other settings must be configured in the native interface until their command and read-back support is verified.'};
 throw Error('Configuration is not supported for this model');
}
function mac(value){if(!Buffer.isBuffer(value))return '';return value.length===6?[...value].map(x=>x.toString(16).padStart(2,'0')).join(':').toUpperCase():value.toString().trim().toUpperCase();}
async function read(cfg,o,u){
 const s=schema(o,u),rows=await exchange(cfg,[{oid:s.identityOid},...s.fields.map(f=>({oid:f.oid}))]);
 if(mac(rows[0].value)!==u.serial.toUpperCase())throw Error('ONU identity changed. Refresh discovery before configuring this position.');
 const fields=s.fields.map((f,i)=>{const row=rows[i+1],supported=f.type==='text'?row.tag===4:row.tag===2&&f.choices.some(([v])=>v===row.value);return {...f,oid:undefined,supported,value:supported?f.type==='text'?row.value.toString('utf8'):row.value:null};});
 return {fields,native_url:s.native_url,notes:s.notes};
}
function changes(current,values){
 if(!values||typeof values!=='object'||Array.isArray(values))throw Error('Invalid changes');const result=[];
 for(const [key,value] of Object.entries(values)){const f=current.fields.find(f=>f.key===key);if(!f?.supported)throw Error('Unsupported setting: '+key);
 let v=value;if(f.type==='text'){if(typeof v!=='string'||Buffer.byteLength(v)>f.max||/[\x00-\x1f\x7f]/.test(v))throw Error(f.label+' must be at most '+f.max+' bytes with no control characters');}
 else{if(!['string','number'].includes(typeof value)||String(value).trim()==='')throw Error('Invalid '+f.label);v=Number(value);if(!f.choices.some(([n])=>n===v))throw Error('Invalid '+f.label);}
 if(v!==f.value)result.push({key,label:f.label,before:f.value,after:v});
 }if(!result.length)throw Error('No settings changed');return result;
}
async function apply(cfg,o,u,diff){
 const s=schema(o,u);let bindings;
 if(o.vendor==='VSOL'){
  if(diff.length!==1||diff[0].key!=='name')throw Error('Unsupported VSOL setting');
  bindings=[{oid:V+'.16.1.0',value:u.pon},{oid:V+'.16.2.0',value:u.onu_no},{oid:V+'.16.3.0',type:'text',value:diff[0].after},{oid:V+'.16.4.0',value:1}];
 }else bindings=diff.map(d=>{const f=s.fields.find(f=>f.key===d.key);if(!f)throw Error('Unsupported setting');return {oid:f.oid,type:f.type==='text'?'text':'integer',value:d.after};});
 await exchange(cfg,bindings,true);
}
module.exports={read,changes,apply,schema,_test:{exchange,mac}};
