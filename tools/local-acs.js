'use strict';

const net=require('node:net');
function localAcs({fs=require('node:fs'),X509Certificate=require('node:crypto').X509Certificate}={}){
 try{
  const read=path=>{const st=fs.lstatSync(path);if(!st.isFile()||st.uid!==0||(st.mode&0o022)||st.size>65536)throw Error('Unsafe ACS metadata');return fs.readFileSync(path,'utf8');};
  const c=JSON.parse(read('/etc/vendo-acs-ingress/config.json'));if(c.schema!==1||net.isIP(c.address)!==4||!Number.isInteger(c.port)||c.port<1024||c.port>65535)return null;
  const certificate=read('/etc/vendo-acs-ingress/ca.crt'),ca=new X509Certificate(certificate),leaf=new X509Certificate(read('/etc/vendo-acs-ingress/server.crt'));if(!ca.ca||!leaf.checkIP(c.address)||!leaf.verify(ca.publicKey))return null;
  return {cwmp_url:'https://'+c.address+':'+c.port+'/',ca_available:true,certificate_expires_at:new Date(leaf.validTo).toISOString(),certificate};
 }catch{return null;}
}
async function hasCachedCpes(db){
 if(!(await db.get('SELECT to_regclass($1) IS NOT NULL AS ready',['isp_tr069_devices']))?.ready)return false;
 return Boolean(await db.get('SELECT id FROM isp_tr069_devices LIMIT 1'));
}
module.exports={localAcs,hasCachedCpes};
