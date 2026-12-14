'use strict';

const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core'),{fixture,noOverflow}=require('./erp.browser.cjs');
const ROOT=path.resolve(__dirname,'..'),out=process.env.QA_OUTPUT||path.join(os.tmpdir(),'isp-payment-recovery-ui');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
function staticAsset(route,pathname){const f=path.resolve(ROOT,'public',pathname==='/customer'?'customer.html':pathname.replace(/^\/assets\//,''));assert(f.startsWith(path.join(ROOT,'public')+path.sep));return route.fulfill({contentType:({'.html':'text/html','.css':'text/css','.js':'text/javascript','.svg':'image/svg+xml'})[path.extname(f)]||'application/octet-stream',body:fs.readFileSync(f)});}
async function settings(browser,width,role='owner'){
 const context=await browser.newContext({viewport:{width,height:1000}}),p=await context.newPage(),f=fixture(role),writes=[],seen=new Map(),errors=[];
 let profile={enabled:true,portal_ipv4:'172.20.0.1',allowed_hosts:['checkout.paymongo.com'],revision:1},lose=true;
 await context.route('http://erp.test/**',f.route);await context.route('http://erp.test/assets/**',route=>staticAsset(route,new URL(route.request().url()).pathname));
 await p.route('http://erp.test/api/admin/isp/payment-access?*',route=>route.fulfill({json:{profile,portal_url:'http://172.20.0.1:3081/customer',suggested_portal_ipv4:'172.20.0.1',listener_configured:true,permissions:{manage:role==='owner'}}}));
 await p.route('http://erp.test/api/admin/isp/payment-access-save?*',route=>{const body=route.request().postDataJSON();writes.push(body);let result=seen.get(body.request_id);if(!result){if(body.expected_revision!==profile.revision)return route.fulfill({status:409,json:{error:'Non-payment access changed. Reload.'}});profile={...profile,enabled:body.enabled,portal_ipv4:body.portal_ipv4,allowed_hosts:body.allowed_hosts,revision:profile.revision+1};result={profile};seen.set(body.request_id,result);}if(lose){lose=false;return route.fulfill({status:503,json:{error:'Unconfirmed save'}});}return route.fulfill({json:result});});
 await context.addInitScript(()=>localStorage.setItem('vendo_admin_token','erp-fixture-token'));p.on('pageerror',e=>errors.push(e.message));
 await p.goto('http://erp.test/isp#billing/payment-access');await p.locator('#erpMain[aria-busy=false]').waitFor();await p.getByRole('heading',{name:'Non-payment access',exact:true}).waitFor();await noOverflow(p);
 if(role==='owner'){
  await p.getByRole('button',{name:'Edit non-payment access',exact:true}).click();assert.equal(await p.getByLabel('Payment access',{exact:true}).inputValue(),'true','Editing an enabled profile must preserve enabled');
  await p.getByLabel('Approved payment hostnames',{exact:true}).fill('checkout.paymongo.com\nmerchant.example.com');await p.locator('#erpSave').click();await p.locator('#erpFormError:not([hidden])').waitFor();assert.equal(await p.getByLabel('Private customer portal IPv4',{exact:true}).isDisabled(),true);await p.locator('#erpSave').click();await p.waitForFunction(()=>!document.querySelector('#erpDialog').open);assert.deepEqual(writes[0],writes[1]);
  await p.getByRole('button',{name:'Edit non-payment access',exact:true}).click();profile.revision++;await p.locator('#erpSave').click();await p.locator('#erpFormError:not([hidden])').waitFor();assert.equal(await p.locator('#erpSave').isDisabled(),true);await p.locator('#cancelDialogButton').click();
 }else assert.equal(await p.getByRole('button',{name:'Edit non-payment access',exact:true}).count(),0);
 assert.deepEqual(errors,[]);await noOverflow(p);if([390,1600].includes(width))await p.screenshot({path:path.join(out,'settings-'+role+'-'+width+'.png'),fullPage:true});await context.close();return {kind:'settings',width,role,passed:true};
}
async function customer(browser,width,variant='normal'){
 const context=await browser.newContext({viewport:{width,height:1000}}),p=await context.newPage(),errors=[],writes=[];let authenticated=false,paid=false,ack=false,order=null,flaky=variant==='network-retry'?1:0;
 p.on('pageerror',e=>errors.push(e.message));if(variant==='popup-blocked')await context.addInitScript(()=>window.open=()=>null);
 await context.route('https://checkout.paymongo.com/**',route=>route.fulfill({contentType:'text/html',body:'<h1>Fictional secure checkout</h1>'}));
 await context.route('http://customer.test/**',async route=>{
  const req=route.request(),u=new URL(req.url());if(!u.pathname.startsWith('/api/customer/'))return staticAsset(route,u.pathname);
  if(u.pathname.endsWith('/login')){authenticated=true;return route.fulfill({json:{csrfToken:'fixture-csrf'}});}
  if(!authenticated)return route.fulfill({status:401,json:{error:'Sign in'}});
  if(req.method()==='POST'){assert.equal(req.headers()['x-csrf-token'],'fixture-csrf');writes.push({path:u.pathname,body:req.postDataJSON()});}
  if(u.pathname.endsWith('/checkout')){if(req.method()==='GET'&&paid&&flaky-->0)return route.fulfill({status:503,json:{error:'Temporary confirmation outage'}});if(req.method()==='POST')order={id:id(4),invoice_id:id(3),provider:'paymongo',mode:'test',amount_centavos:10000,state:'pending',checkout_url:'https://checkout.paymongo.com/recovery-fixture'};if(paid)order={...order,state:'paid',checkout_url:null};return route.fulfill({json:{order}});}
  if(u.pathname.endsWith('/summary')){const held=variant==='hold',partial=variant==='partial',full=paid&&ack&&!held&&!partial;return route.fulfill({json:{customer:{id:id(1),name:'Recovery fixture customer',branch:'Test branch',reference:'TEST-ONLY'},user:{login:'fixture'},csrfToken:'fixture-csrf',services:[{id:id(2),name:'Fixture fiber',kind:'pppoe',state:full?'active':'suspended',activation_state:full?'applied':paid&&!held&&!partial?'pending':'applied',desired_enabled:paid&&!held&&!partial,suspended:held,access_mode:held?'blocked':paid&&!partial?'full':'restricted',access_reason:held?'manual_hold':'overdue',payment_recheck_pending:false,download_kbps:10000,upload_kbps:2000,monthly_centavos:10000}],invoices:[{id:id(3),service_id:id(2),reference:'TEST-INV',description:'Fixture subscription',amount_centavos:10000,paid_centavos:paid?(partial?6000:10000):0,due_date:'2026-12-01'}],payments:[],totals:{outstanding_centavos:paid?(partial?4000:0):10000,paid_centavos:paid?10000:0},limits:{invoices:100},checkout:{enabled:true,provider:'paymongo',mode:'test'},checkouts:order?[{...order,state:paid?'paid':'pending'}]:[]}});}
  throw Error('Unexpected recovery API '+u.pathname);
 });
 await p.goto('http://customer.test/customer');await p.getByLabel('Customer login',{exact:true}).fill('fixture');await p.getByLabel('Password',{exact:true}).fill('FictionalPortalPassword');await p.locator('#customerLoginForm button').click();await p.waitForFunction(()=>!document.getElementById('customerApp').hidden);
 if(variant==='hold')await p.locator('[data-view=billing]').click();else await p.getByRole('heading',{name:'Payment access only',exact:true}).waitFor();
 if(variant==='popup-blocked'){
  await p.locator('[data-pay-invoice]:visible').click();const resume=p.locator('[data-payment-continue]:visible');await resume.waitFor();assert.equal(await resume.getAttribute('target'),'_blank');assert.equal(await resume.getAttribute('rel'),'noopener noreferrer');
  const opened=context.waitForEvent('page');await resume.click();const checkout=await opened;await checkout.waitForURL('https://checkout.paymongo.com/recovery-fixture');await checkout.close();
 }else{const opened=p.waitForEvent('popup');await p.locator('[data-pay-invoice]:visible').click();const checkout=await opened;await checkout.waitForURL('https://checkout.paymongo.com/recovery-fixture');assert.equal(await checkout.evaluate(()=>window.opener===null),true);await checkout.close();}
 assert.equal(p.url(),'http://customer.test/customer');assert.equal(writes.length,1);assert.equal(writes[0].body.invoice_id,id(3));assert.equal(await p.getByText(/Service access restored/).count(),0);
 paid=true;await p.locator('[data-payment-status]:visible').click();
 if(variant==='hold')await p.getByText('Payment confirmed. An administrator hold still requires provider review.',{exact:true}).first().waitFor();
 else if(variant==='partial')await p.getByText(/The service still needs its remaining billing requirements/).first().waitFor();
 else{
  await p.getByText('Payment confirmed. Restoring service — waiting for the gateway.',{exact:true}).first().waitFor();assert.equal(await p.getByText(/Service access restored/).count(),0,'A paid invoice without current ACK must not claim restoration');await p.screenshot({path:path.join(out,'waiting-'+width+'-'+variant+'.png'),fullPage:true});ack=true;await p.getByText('Service access restored. The gateway has confirmed your paid connection.',{exact:true}).first().waitFor();
 }
 assert.equal(writes.length,1,'Polling and verified restoration never create another payment');assert.deepEqual(errors,[]);await noOverflow(p);await p.screenshot({path:path.join(out,'customer-'+width+'-'+variant+'.png'),fullPage:true});await context.close();return {kind:'customer',width,variant,passed:true};
}
(async()=>{fs.mkdirSync(out,{recursive:true});const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})}),results=[];try{for(const width of [320,390,768,1600])results.push(await settings(browser,width),await customer(browser,width));results.push(await settings(browser,390,'viewer'));for(const variant of ['hold','partial','popup-blocked','network-retry'])results.push(await customer(browser,390,variant));fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(results,null,2));console.log(JSON.stringify({passed:true,results}));}finally{await browser.close();}})().catch(e=>{console.error(e.stack);process.exitCode=1;});
