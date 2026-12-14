'use strict';

function grant(account,now=Date.now()){
 if(!account||account.radius_only||!['full','restricted'].includes(account.access_mode)||!account.payment_access)return null;
 if(account.access_mode==='restricted'&&!['overdue','awaiting_payment'].includes(account.access_reason))return null;
 if(account.access_mode==='full'&&!account.enabled)return null;
 try{const policy=require('./isp-payment-access-policy'),value=policy.normalizeGrant(account.payment_access);return value&&policy.grantAlive(value,now)?value:null;}catch{return null;}
}
function mode(account,now=Date.now()){
 if(account?.access_mode==='blocked')return 'blocked';
 if(account?.enabled&&(!account.expires_at||Date.parse(account.expires_at)>now))return 'full';
 return grant(account,now)?'restricted':'blocked';
}
function rates(account,now=Date.now()){
 const value=mode(account,now)==='restricted'?grant(account,now):null;
 return value?{download_kbps:value.download_kbps,upload_kbps:value.upload_kbps}:{download_kbps:account.download_kbps,upload_kbps:account.upload_kbps};
}
function transition(desired){
 const mode=desired.access_mode||(desired.enabled?'full':'blocked');
 if(!['full','restricted','blocked'].includes(mode)||desired.enabled&&mode!=='full'||!desired.enabled&&mode==='full')throw Error('Invalid native access mode');
 const reason=String(desired.access_reason||'');let payment_access=null;
 if(desired.payment_access&&mode!=='blocked'){payment_access=require('./isp-payment-access-policy').normalizeGrant(desired.payment_access);if(desired.roaming)throw Error('Roaming cannot use native payment-only access');}
 if(mode==='restricted'&&(!['overdue','awaiting_payment'].includes(reason)||!payment_access||!require('./isp-payment-access-policy').grantAlive(payment_access,Date.now())))throw Error('Restricted access requires current non-payment permission');
 if(mode==='blocked')payment_access=null;
 return {access_mode:mode,access_reason:reason,payment_access};
}
function sameTransport(before,after){return before&&['kind','username','mac','ip_address','password_cipher','radius_only'].every(k=>(before[k]??null)===(after[k]??null));}
module.exports={grant,mode,rates,transition,sameTransport};
