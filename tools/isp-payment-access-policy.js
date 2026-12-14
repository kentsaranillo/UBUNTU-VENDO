'use strict';

const net=require('node:net');
const fail=message=>{throw Object.assign(Error(message),{status:400});};
const private4=v=>net.isIPv4(v)&&(v.startsWith('10.')||v.startsWith('192.168.')||(/^172\.(\d+)\./.test(v)&&+v.split('.')[1]>=16&&+v.split('.')[1]<=31));
function public4(v){
 if(!net.isIPv4(v)||private4(v))return false;
 const [a,b,c]=v.split('.').map(Number);
 return a>0&&a!==127&&a<224&&!(a===100&&b>=64&&b<=127)&&!(a===169&&b===254)&&!(a===192&&b===0)&&!(a===198&&(b===18||b===19||b===51&&c===100))&&!(a===203&&b===0&&c===113);
}
function hosts(values){
 if(!Array.isArray(values)||values.length>32)fail('List at most 32 exact payment hostnames');
 const names=values.map(v=>{
  if(typeof v!=='string'||v!==v.trim()||v.length>253)fail('Use exact payment hostnames without URLs or wildcards');
  const name=v.toLowerCase();
  if(net.isIP(name)||!name.includes('.')||!name.split('.').every(x=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x))||/(?:^|\.)(?:localhost|local|internal|invalid|test)$/.test(name))fail('Use exact public payment hostnames without URLs or wildcards');
  return name;
 });
 if(new Set(names).size!==names.length)fail('Remove duplicate payment hostnames');
 return names.sort();
}
function normalizeGrant(value){
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['revision','portal_url','portal_ipv4','portal_port','allowed_hosts','valid_until','download_kbps','upload_kbps'].includes(k)))fail('Invalid restricted payment access grant');
 if(!Number.isSafeInteger(value.revision)||value.revision<1||!private4(value.portal_ipv4)||value.portal_port!==3081||value.portal_url!==`http://${value.portal_ipv4}:3081/customer`)fail('Use the private customer-only portal on port 3081');
 if(typeof value.valid_until!=='string'||!Number.isFinite(Date.parse(value.valid_until))||new Date(value.valid_until).toISOString()!==value.valid_until)fail('Restricted access must have a valid deadline');
 for(const key of ['download_kbps','upload_kbps'])if(!Number.isSafeInteger(value[key])||value[key]<64||value[key]>1024)fail('Restricted payment access speed must be 64–1024 kbps');
 return {revision:value.revision,portal_url:value.portal_url,portal_ipv4:value.portal_ipv4,portal_port:3081,allowed_hosts:hosts(value.allowed_hosts),valid_until:value.valid_until,download_kbps:value.download_kbps,upload_kbps:value.upload_kbps};
}
function grantAlive(value,now=Date.now()){
 try{const g=normalizeGrant(value),delta=Date.parse(g.valid_until)-Number(now instanceof Date?now.getTime():now);return delta>0&&delta<=3*86400000;}catch{return false;}
}
function makeGrant(profile,now=new Date()){
 const clock=new Date(now),deadline=new Date(Math.floor(clock.getTime()/86400000)*86400000+3*86400000).toISOString();
 return normalizeGrant({revision:Number(profile.revision),portal_ipv4:profile.portal_ipv4,portal_port:3081,portal_url:`http://${profile.portal_ipv4}:3081/customer`,allowed_hosts:profile.allowed_hosts,valid_until:deadline,download_kbps:512,upload_kbps:256});
}
module.exports={private4,public4,isPublic4:public4,hosts,normalizeGrant,grantAlive,makeGrant};
