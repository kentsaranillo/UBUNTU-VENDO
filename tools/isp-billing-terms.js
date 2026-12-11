'use strict';
const fail=message=>{throw Object.assign(Error(message),{status:400});};
function normalize(value={}){
 const billing_mode=value.billing_mode??'prepaid';if(!['prepaid','postpaid'].includes(billing_mode))fail('Choose prepaid or postpaid billing');
 const payment_terms_days=value.payment_terms_days??(billing_mode==='postpaid'?7:0),grace_days=value.grace_days??0;
 for(const [name,n]of [['Payment terms',payment_terms_days],['Grace period',grace_days]])if(!Number.isInteger(n)||n<0||n>31)fail(name+' must be 0–31 days');
 if(billing_mode==='prepaid'&&payment_terms_days!==0)fail('Prepaid plans use payment before service; payment terms must be zero');
 return {billing_mode,payment_terms_days,grace_days};
}
function addDays(day,days){if(!/^\d{4}-\d{2}-\d{2}$/.test(day)||!Number.isInteger(days))fail('Use a valid billing date');const d=new Date(day+'T12:00:00Z');if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==day)fail('Use a valid billing date');d.setUTCDate(d.getUTCDate()+days);return d.toISOString().slice(0,10);}
function dueDate(start,end,terms){return terms.billing_mode==='postpaid'?addDays(end,terms.payment_terms_days):start;}
function postpaidUntil(nextPeriodEnd,terms,periods){
 let due=dueDate('',nextPeriodEnd,terms);
 for(const p of periods)if(p.paid_centavos<p.amount_centavos&&p.due_date<due)due=p.due_date;
 // A postpaid customer can pay throughout the displayed due date in Manila.
 return new Date(addDays(due,1)+'T00:00:00+08:00').toISOString();
}
module.exports={normalize,addDays,dueDate,postpaidUntil};
