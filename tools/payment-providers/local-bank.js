'use strict';
const c=require('./common');
function validate(v){if(!/^[A-Za-z0-9_-]{3,80}$/.test(v.merchant_reference)||String(v.credentials.webhook_secret||'').length<32)c.fail('Bank integration requires a merchant code and at least 32-character HMAC secret');if(v.bank_contract_confirmed!==true)c.fail('Confirm the company bank adapter integration contract before enabling');}
async function create(v,order){return {id:'bank_'+order.id,url:null};}
function authenticate(v,req,raw){return c.hmac(v.credentials.webhook_secret,raw,req.headers['x-kingslink-timestamp'],req.headers['x-kingslink-signature']);}
function hint(body){if(body?.status!=='settled')return null;c.uuid(body.event_id);c.uuid(body.order_id);if(!/^bank_[a-f0-9-]{36}$/.test(body.session_id||''))c.fail('Invalid bank session');return {order_id:body.order_id,session_id:body.session_id,event_id:body.event_id};}
function resource(v,order,p){if(p.merchant!==v.merchant_reference||p.branch_id!==order.branch_id||p.mode!==v.mode||p.reference!=='ISP-'+order.id||!Number.isSafeInteger(p.amount_centavos)||p.amount_centavos<1||!/^[A-Za-z0-9_-]{1,96}$/.test(p.payment_id||''))c.fail('Bank settlement identity does not match',409);return {orderId:order.id,reference:p.reference,session_id:p.session_id,payment_id:p.payment_id,amount:p.amount_centavos,currency:p.currency,method:'bank',session_livemode:v.mode==='live',payment_livemode:v.mode==='live'};}
module.exports={validate,create,authenticate,hint,resource};
