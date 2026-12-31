'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{createAdminPage,PLACEHOLDER}=require('../tools/admin-page');
test('professional editor styles get a fresh matching style-only CSP nonce',()=>{
 const source='<meta name="kingsos-editor-style-nonce" content="'+PLACEHOLDER+'"><script src="/assets/admin.js"></script>';
 const first=createAdminPage(source),second=createAdminPage(source);assert.notEqual(first.nonce,second.nonce);assert.match(first.nonce,/^[A-Za-z0-9+/]{24}$/);
 assert(first.html.includes('content="'+first.nonce+'"'));assert(!first.html.includes(PLACEHOLDER));assert(first.policy.includes("style-src 'self' 'nonce-"+first.nonce+"'"));
 assert(first.policy.includes("script-src 'self'"));assert(first.policy.includes("worker-src 'self'"));assert(first.policy.includes("frame-ancestors 'none'"));assert(!first.policy.includes('unsafe-inline'));assert(!first.policy.includes('unsafe-eval'));assert(!first.policy.includes('blob:'));
 for(const nonce of ['',null,"bad';script-src *",'a'.repeat(23),'a'.repeat(25),'_'.repeat(24)])assert.throws(()=>createAdminPage(source,nonce));assert.throws(()=>createAdminPage('<html></html>'));
 assert.equal(source.includes(PLACEHOLDER),true,'Source file remains unchanged');
});
