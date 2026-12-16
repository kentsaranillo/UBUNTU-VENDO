'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const retired=require('../tools/retired-isp');
const source=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');
function json(res,status,data){const b=JSON.stringify(data);res.writeHead(status,{'content-type':'application/json','content-length':Buffer.byteLength(b)});res.end(b);}
function fixture(){
 const events=new Set(),vouchers=[],sales=[];let contexts=0,cleanup=0,decrypts=0;
 const order={id:'vendo-order',checkout_session_id:'cs_vendofixture',amount_centavos:500,zone_id:1,duration_seconds:3600,rate_limit:'10mbit',status:'pending'};
 const db={context:async cb=>{contexts++;return cb();},exec:async()=>{},query:async()=>{},prepare(sql){return{get:async(...args)=>{
  if(sql.includes('FROM checkout_orders'))return args[0]===order.id?{...order}:null;
  if(sql.includes('FROM payment_webhook_events'))return events.has(args[0])?{ok:1}:undefined;
  if(sql.startsWith('INSERT INTO vouchers')){vouchers.push({code:args[2]});return{id:vouchers.length};}
  throw Error('Unexpected fixture SQL');
 },run:async(...args)=>{
  if(sql.startsWith('UPDATE checkout_orders')){order.status='fulfilled';order.voucher_id=args[0];return;}
  if(sql.startsWith('INSERT INTO sales')){sales.push(args);return;}
  if(sql.startsWith('INSERT INTO payment_webhook_events')){events.add(args[0]);return;}
  throw Error('Unexpected fixture write');
 }};}};
 const routePrefix=source.slice(source.indexOf('  async function route(req, res) {'),source.indexOf("      if (method === 'GET' && pathname === '/health')"));
 const signature=source.slice(source.indexOf('  function paymongoSignatureValid('),source.indexOf('  async function fulfillPaymongoSession('));
 const fulfillment=source.slice(source.indexOf('  async function fulfillPaymongoSession('),source.indexOf('  function bearer('));
 const config={webhookSecret:'qa-retirement-signature-only',secretKey:'sk_test_fixture'};
 const factory=new Function('db','retiredIsp','cleanup','fs','path','DATA_DIR','paymentConfig','readRawBody','json','crypto','cleanText','sha','nowIso','event',signature+'\n'+fulfillment+'\n'+routePrefix+"return json(res,200,{core:true});\n});\n}\nreturn route;");
 const route=factory(db,retired,async()=>{cleanup++;},{existsSync:()=>false},path,'unused',async()=>{decrypts++;return config;},async req=>{let b=[];for await(const c of req)b.push(c);return Buffer.concat(b);},json,crypto,(v,n)=>String(v??'').slice(0,n),v=>crypto.createHash('sha256').update(v).digest('hex'),()=>new Date().toISOString(),async()=>{});
 return{route,config,stats:()=>({contexts,cleanup,decrypts,vouchers:vouchers.length,sales:sales.length,events:events.size}),order};
}
async function server(fn){const s=http.createServer((q,r)=>fn(q,r).catch(e=>json(r,500,{error:e.message})));await new Promise(r=>s.listen(0,'127.0.0.1',r));return{s,base:'http://127.0.0.1:'+s.address().port};}
function payload(reference='vendo-order',flat=false){const session={id:'cs_vendofixture',type:'checkout_session',attributes:{reference_number:reference,amount_total:500,currency:'PHP',payments:[{id:'pay_vendofixture',attributes:{status:'paid',amount:500,currency:'PHP'}}]}};return flat?{event_type:'send.webhook',data:{type:'checkout_session.payment.paid',livemode:false,data:session}}:{data:{id:'evt_vendofixture',type:'event',attributes:{type:'checkout_session.payment.paid',livemode:false,data:session}}};}
function signed(body,config){const raw=JSON.stringify(body),t=String(Math.floor(Date.now()/1000));return{raw,signature:'t='+t+',te='+crypto.createHmac('sha256',config.webhookSecret).update(t+'.'+raw).digest('hex')+',li='};}
test('retired route families return 410 before DB/auth/body/decryption, including encoded/traversal variants',async()=>{
 const f=fixture(),{s,base}=await server(f.route);try{
  for(const p of ['/isp','/erp/assets/app.js','/isp-billing','/customer','/assets/customer.js','/assets/isp-platform.js','/api/admin/isp/billing-enroll','/api/customer/checkout','/api/gateway/sync','/api/internal/radius/authorize','/api/erpnext-bridge/v1/request','/api/webhooks/isp-payments/abc/1','/internal/isp-firmware/file','/api/v2/method/kingslink_isp.customer_payments.issue_link','/%69sp/assets/app.js','/isp/%2e%2e/admin','/foo/../isp/assets/app.js','/erp%5Cassets%5Capp.js']){
   // http.request retains raw dot segments, unlike fetch URL normalization.
   const result=await new Promise((resolve,reject)=>{const target=new URL(base);const q=http.request({hostname:target.hostname,port:target.port,path:p,method:'POST',headers:{'content-type':'application/json'}},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>resolve({status:r.statusCode,headers:r.headers,body:b}));});q.on('error',reject);q.end('{"password":"must-never-be-read"}');});
   assert.equal(result.status,410,p);assert.equal(result.headers['cache-control'],'no-store');assert.equal(JSON.parse(result.body).code,'ISP_MODULE_RETIRED');
  }
  assert.deepEqual(f.stats(),{contexts:0,cleanup:0,decrypts:0,vouchers:0,sales:0,events:0});
 }finally{await new Promise(r=>s.close(r));}
});
test('actual server voucher signature and fulfillment handlers still issue exactly one voucher for legacy and flat events',async()=>{
 const f=fixture(),{s,base}=await server(f.route);try{
  let msg=signed(payload(),f.config);let r=await fetch(base+'/api/webhooks/paymongo',{method:'POST',body:msg.raw,headers:{'paymongo-signature':'invalid'}});assert.equal(r.status,401);assert.equal(f.stats().vouchers,0);
  for(const body of [payload(),payload(),payload('vendo-order',true)]){msg=signed(body,f.config);r=await fetch(base+'/api/webhooks/paymongo',{method:'POST',body:msg.raw,headers:{'paymongo-signature':msg.signature}});assert.equal(r.status,200,await r.text());}
  assert.equal(f.stats().vouchers,1);assert.equal(f.stats().sales,1);assert.equal(f.order.status,'fulfilled');
  for(const flat of [false,true]){msg=signed(payload('ISP-retired-invoice',flat),f.config);r=await fetch(base+'/api/webhooks/paymongo',{method:'POST',body:msg.raw,headers:{'paymongo-signature':msg.signature}});assert.equal(r.status,410);}
  assert.equal(f.stats().vouchers,1);assert.equal(f.stats().sales,1);
 }finally{await new Promise(r=>s.close(r));}
});
test('core Vendo routes and manual subscriber engine remain, retired collectors/imports/role access do not',()=>{
 for(const p of ['/','/admin','/api/public/sessions','/api/public/vouchers/redeem','/api/webhooks/paymongo','/api/admin/network/subscribers','/api/admin/network/tr069-management','/api/admin/firmware/1/download','/assets/network-customers.js','/assets/uploads/isp-gaming.png'])assert.equal(retired.retiredPath(p),false,p);
 for(const pattern of [/ispPlatform/,/erpnextBridge/,/customerPortalApi/,/stopIspCollector/,/stopIspTransport/,/ERP_DIR/,/require\(['"]\.\/tools\/isp-/])assert.doesNotMatch(source,pattern);
 assert.match(source,/if\(retiredIsp\.handle\(req,res\)\)return;\s*return db\.context/);
 assert.match(source,/await subscriberApi\(req,res/);assert.match(source,/await tr069NetworkApi\(req,res/);
 for(const route of ["pathname === '/api/public/sessions'","pathname === '/api/public/vouchers/redeem'","pathname === '/api/webhooks/paymongo'"])assert.ok(source.includes(route));
 assert.doesNotMatch(source.slice(source.indexOf('const ROLE_MODULES'),source.indexOf('const ROLE_WRITE_SCOPES')),/['"]isp['"]/);
 const tool=fs.readFileSync(path.join(__dirname,'../tools/retired-isp.js'),'utf8');assert.doesNotMatch(tool,/require\(['"]\.\//);assert.doesNotMatch(tool,/\b(?:DROP TABLE|DELETE FROM|UPDATE isp_)\b/i);
});
test('flat voucher event identity remains stable across retries and rejects incomplete identities',()=>{
 const incompleteLegacy=payload();delete incompleteLegacy.data.id;incompleteLegacy.data.livemode=false;assert.throws(()=>retired.voucherEvent(incompleteLegacy));
 const first=retired.voucherEvent(payload('vendo-order',true));assert.equal(first.eventId,retired.voucherEvent(payload('vendo-order',true)).eventId);assert.match(first.eventId,/^checkout_[a-f0-9]{64}$/);
 assert.throws(()=>retired.voucherEvent({event_type:'send.webhook',data:{type:'checkout_session.payment.paid',livemode:false,data:{id:'cs_a',attributes:{reference_number:'vendo-order'}}}}));
});
