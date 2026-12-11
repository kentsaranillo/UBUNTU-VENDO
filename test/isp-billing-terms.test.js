'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),terms=require('../tools/isp-billing-terms'),billing=require('../tools/isp-billing');
test('old agreements retain prepaid defaults and invalid billing terms are rejected',()=>{
 assert.deepEqual(terms.normalize(),{billing_mode:'prepaid',payment_terms_days:0,grace_days:0});assert.equal(terms.normalize({billing_mode:'postpaid'}).payment_terms_days,7);
 for(const b of [{billing_mode:'other'},{billing_mode:'prepaid',payment_terms_days:7},{billing_mode:'postpaid',payment_terms_days:-1},{grace_days:32},{payment_terms_days:'7'}])assert.throws(()=>terms.normalize(b));
});
test('postpaid invoices fall after service and payment deadlines include the displayed Manila due date',()=>{
 const t=terms.normalize({billing_mode:'postpaid',payment_terms_days:7});assert.equal(terms.dueDate('2028-01-31','2028-02-29',t),'2028-03-07');assert.equal(terms.postpaidUntil('2028-02-29',t,[]),'2028-03-07T16:00:00.000Z');assert.equal(terms.dueDate('2028-01-31','2028-02-29',terms.normalize()),'2028-01-31');assert.throws(()=>terms.addDays('2028-02-30',1));
});
test('oldest unsettled invoice caps postpaid access and partial payment cannot release it',()=>{
 const t=terms.normalize({billing_mode:'postpaid',payment_terms_days:7}),p=[{due_date:'2028-02-07',amount_centavos:150000,paid_centavos:75000}];assert.equal(terms.postpaidUntil('2028-03-01',t,p),'2028-02-07T16:00:00.000Z');p[0].paid_centavos=150000;assert.equal(terms.postpaidUntil('2028-03-01',t,p),'2028-03-08T16:00:00.000Z');
});
test('postpaid credit ends exactly at deadline plus grace and never bypasses a hold',()=>{
 const p={enabled:true,suspended:false,billing_mode:'postpaid',billing_start:'2028-01-01',postpaid_until:'2028-02-07T16:00:00Z',paid_until:null,grace_days:2};assert.equal(billing.accessState(p,'2028-02-07T15:59:59Z').state,'postpaid');assert.equal(billing.accessState(p,'2028-02-08T15:59:59Z').state,'grace');assert.equal(billing.entitlementUntil(p,'2028-02-08T15:59:59Z'),'2028-02-09T16:00:00.000Z');assert.equal(billing.accessState(p,'2028-02-09T16:00:00Z').state,'overdue');for(const change of [{suspended:true},{enabled:false},{service_state:'closed'},{billing_start:'2028-03-01'}])assert.equal(billing.entitlementUntil({...p,...change},'2028-02-01'),null);
});
