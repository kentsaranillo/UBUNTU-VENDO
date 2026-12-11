'use strict';
const fail=message=>{throw Object.assign(Error(message),{status:400});};
function normalize(input){
 if(input===undefined)return undefined;
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['billing_mode','policy','cadence','payment_terms_days','grace_days'].includes(k)))fail('Choose the client billing option and monthly policy');
 if(!['prepaid','postpaid'].includes(input.billing_mode))fail('Choose Prepaid or Postpaid');
 if(input.cadence!=='monthly'||!['plan','custom'].includes(input.policy))fail('Choose monthly billing with the plan policy or custom payment terms');
 const result={billing_mode:input.billing_mode,policy:input.policy,cadence:'monthly'};
 if(input.policy==='plan'){if(input.payment_terms_days!==undefined||input.grace_days!==undefined)fail('Plan policy uses its saved payment and grace terms');}
 else Object.assign(result,require('./isp-billing-terms').normalize(input));
 return result;
}
function resolve(plan,input){
 const choice=normalize(input);if(!choice)return require('./isp-billing-terms').normalize(plan);
 const base=require('./isp-billing-terms').normalize(plan);
 const terms=choice.policy==='custom'?require('./isp-billing-terms').normalize(choice):{billing_mode:choice.billing_mode,payment_terms_days:choice.billing_mode==='prepaid'?0:base.billing_mode==='postpaid'?base.payment_terms_days:7,grace_days:base.grace_days};
 return {...terms,billing_policy:'monthly',billing_policy_source:choice.policy,billing_start_event:'installation_completed',billing_automation:true};
}
module.exports={normalize,resolve};
