'use strict';
// Read-only tombstones. Never load retired modules, inspect credentials, or touch DB.
const {createHash}=require('node:crypto');
const PREFIXES=['/erp','/isp','/isp-billing','/isp-pay','/isp_pay','/customer','/api/admin/isp','/api/customer','/api/gateway','/api/internal/radius','/api/erpnext-bridge','/api/webhooks/isp-payments','/internal/isp-firmware'];
function retiredPath(value){
  const original=String(value||'').split('?')[0].split('#')[0];
  let path=original;
  const candidates=[];
  for(let i=0;i<3;i++){
    path=path.replaceAll('\\','/').replace(/^\/+/, '/');candidates.push(path);
    try{const decoded=decodeURIComponent(path);if(decoded===path)break;path=decoded;}catch{break;}
  }
  for(const raw of [...candidates]){try{candidates.push(new URL(raw,'http://retired.invalid').pathname);}catch{}}
  return candidates.some(p=>PREFIXES.some(prefix=>p===prefix||p.startsWith(prefix+'/'))||
    /^\/(?:assets\/)?(?:isp-[a-z0-9_.-]+|customer)\.(?:js|css|html)$/i.test(p)||
    /^\/api\/(?:v[12]\/)?method\/kingslink_isp\./.test(p));
}
function gone(req,res){
  const body=JSON.stringify({error:'This ISP/ERP module has been retired from KingsOS.',code:'ISP_MODULE_RETIRED'});
  res.writeHead(410,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','content-length':Buffer.byteLength(body)});
  res.end(req.method==='HEAD'?undefined:body);
  return true;
}
function handle(req,res){return retiredPath(req.url)?gone(req,res):false;}
function voucherEvent(envelope){
  const data=envelope?.data||{};
  const legacy=data?.attributes?.type;
  const type=legacy||(envelope?.event_type==='send.webhook'?data.type:'');
  const session=legacy?data.attributes.data:data.data;
  if(type!=='checkout_session.payment.paid')return {type,session:null,eventId:null,retired:false};
  const reference=String(session?.attributes?.reference_number||'');
  if(reference.startsWith('ISP-')||reference.startsWith('KISP:'))return {type,session:null,eventId:null,retired:true};
  let eventId=legacy?data.id:data.id;
  if(!eventId){
    if(legacy)throw Object.assign(Error('Incomplete voucher payment event'),{status:400});
    const paid=Array.isArray(session?.attributes?.payments)?session.attributes.payments.filter(p=>(p.attributes||p).status==='paid'):[];
    if(!/^cs_[A-Za-z0-9]{1,96}$/.test(session?.id||'')||paid.length!==1||!/^pay_[A-Za-z0-9]{1,96}$/.test(paid[0]?.id||'')||typeof data.livemode!=='boolean')throw Object.assign(Error('Incomplete voucher payment event'),{status:400});
    eventId='checkout_'+createHash('sha256').update(type+':'+session.id+':'+paid[0].id).digest('hex');
  }
  return {type,session,eventId,retired:false};
}
module.exports={retiredPath,handle,gone,voucherEvent};
