'use strict';
const {walk}=require('./olt-discovery')._test;
// Optional identity reads: never infer a retail model from a MAC vendor prefix.
async function scan(o,cfg){
 const h=o.vendor==='HSGQ',base=h?'1.3.6.1.4.1.50224.3.3.2.1':'1.3.6.1.4.1.37950.1.1.5.12.2.1.2.1';
 const fields=h?{vendor:25,model:26,hardware:27,serial:28,software:13}:{vendor:3,model:4,serial:5,hardware:6,software:7};
 const rows=new Map(),errors=[],deadline=Date.now()+45000;
 for(const [field,col] of Object.entries(fields)){
  try{for(const r of await walk(cfg,base+'.'+col,{deadline,maxRows:2048})){
   const key=r.oid.slice((base+'.'+col+'.').length);if(!Buffer.isBuffer(r.value))continue;
   const value=r.value.toString('utf8').replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,128);
   const entry=rows.get(key)||{device_index:key};entry[field]=value==='NULL'?'':value;rows.set(key,entry);
  }}catch(e){errors.push(field+': '+e.message);}
 }
 return {observed_at:new Date().toISOString(),rows:[...rows.values()],errors};
}
module.exports={scan};
