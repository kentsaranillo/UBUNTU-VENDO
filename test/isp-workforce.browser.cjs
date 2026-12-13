'use strict';
// Product workforce component rendered in an isolated browser with fictional API
// records. No real location, staff, payments or external services are used.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const out=process.env.QA_OUTPUT||path.join(os.tmpdir(),'vendo-workforce-qa');
const id='a0000000-0000-4000-8000-000000000001';
async function setup(browser,{role='owner',secure=false}={}){
 const context=await browser.newContext({viewport:{width:390,height:844},ignoreHTTPSErrors:true});
 const page=await context.newPage();await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Workforce isolated fixture</title>'}));
 await page.goto((secure?'https':'http')+'://workforce.test/');await page.addStyleTag({path:path.resolve('public/isp-workforce.css')});await page.addScriptTag({path:path.resolve('public/isp-workforce.js')});
 await page.evaluate(({id,role})=>{
  window.writes=[];window.geoCalls=0;window.failNext=false;
  const person={id,full_name:'Ana Reyes',staff_code:'KL-001',user_id:8,active:true,archived_at:null,frequency:'twice_monthly',payroll_revision:1,enrollment_revision:0};
  const policy={revision:1,snapshot:{effective_from:'2026-11-01',enabled:false,review_note:'Reviewed sample',calendar:{workdays:[1,2,3,4,5],regular_minutes:480,break_minutes:0,hourly_divisor_hours:160,overtime_basis_points:12500,rest_day_basis_points:13000,reviewed_through:'2026-12-31',holidays:[]},job_incentive_centavos:{installation:5000,repair:2000,survey:1000,other:0},statutory:{enabled:[]}}};
  const catalog={id:'ph-private-2025-v1',checked_on:'2026-12-13',reviewed_through:'2026-12-31',normalized_schedule_sha256:'a'.repeat(64),sources:[{issuer:'SSS',document:'Official dated schedule',effective_from:'2025-01-01',url:'https://www.sss.gov.ph/sss-contribution-table/'}]};
  let attendance=[];
  window.testApi=async(url,init={})=>{
   const route=new URL(url,location.origin).pathname.split('/').at(-1);
   if(init.method==='POST'){
    const body=JSON.parse(init.body);window.writes.push({route,body});if(window.failNext){window.failNext=false;throw Error('Response was not confirmed; fixture network loss.');}
    if(route==='erp-attendance-action'){attendance=[{id:'a0000000-0000-4000-8000-000000000002',staff_id:id,revision:1,state:'open',started_at:new Date().toISOString(),clock_in_evidence:body.location}];return {attendance:attendance[0]};}
    if(route==='workforce-policy-save'&&!body.calendar.workdays.length)throw Object.assign(Error('Choose distinct ISO work weekdays 1–7'),{status:400});if(route==='workforce-preview')return {ready:true,employees:[{staff_id:id,full_name:person.full_name,state:'ready',calculation:{gross_centavos:1000000,deductions_centavos:0,net_centavos:1000000},snapshot:{sources:[],employer_centavos:0,allocation:'first_cutoff_no_monthly_contributions'}}]};
    return {policy};
   }
   if(route==='workforce')return role==='technician'?{permissions:{policy:false,enroll:false},location:{secure_context_required:true}}:{permissions:{policy:role==='owner',enroll:true},policies:[policy],staff:[person],payment_accounts:[{code:'bank',name:'Company bank'}],employer_runs:[],catalog};
   if(route==='erp-staff')return {staff:[person]};if(route==='erp-attendance')return {attendance,permissions:{clock:true,review:role!=='technician'}};throw Error('Unexpected fixture API: '+route);
  };
  Object.defineProperty(navigator,'geolocation',{configurable:true,value:{getCurrentPosition(success,error){window.geoCalls++;error({code:1});}}});
  window.instance=window.VendoWorkforce.open({api:window.testApi,branch:id});
 },{id,role});
 await page.locator('dialog h3').waitFor();return {context,page};
}
(async()=>{
 fs.mkdirSync(out,{recursive:true});const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
 try{
  const {context,page}=await setup(browser);assert.equal(await page.evaluate(()=>window.isSecureContext),false);
  for(const width of [320,390,768,1366,1600]){
   await page.setViewportSize({width,height:900});for(const key of ['clock','employees','preview','employer','policy']){await page.locator('[data-wf-tab="'+key+'"]').click();const overflow=await page.evaluate(()=>({document:document.documentElement.scrollWidth>innerWidth,dialog:document.querySelector('dialog').scrollWidth>document.querySelector('dialog').clientWidth+1}));assert.deepEqual(overflow,{document:false,dialog:false},'No horizontal overflow at '+width+' '+key);}
   await page.screenshot({path:path.join(out,'workforce-policy-'+width+'.png'),fullPage:true});
  }
  await page.locator('[data-wf-tab="policy"]').click();await page.locator('[data-wf-policy] [name=reviewed]').check();await page.locator('[data-wf-policy] button[type=submit]').click();await page.waitForFunction(()=>window.writes.some(w=>w.route==='workforce-policy-save'));const saved=await page.evaluate(()=>window.writes.find(w=>w.route==='workforce-policy-save').body);assert.equal(saved.calendar.overtime_basis_points,12500);assert.equal(saved.enabled,false);assert.equal(saved.reviewed,true);assert.deepEqual(saved.statutory.enabled,[]);
  await page.locator('[data-wf-tab="policy"]').click();await page.locator('[data-wf-policy] [name=reviewed]').check();for(let day=1;day<=7;day++)await page.locator('[name=weekday_'+day+']').uncheck();await page.locator('[data-wf-policy] button[type=submit]').click();await page.locator('[data-wf-reload]:not([hidden])').waitFor();assert.equal(await page.locator('[data-wf-retry]').isVisible(),false);const rejected=await page.evaluate(()=>window.writes.at(-1));await page.locator('[name=weekday_1]').check();await page.locator('[data-wf-policy] button[type=submit]').click();await page.waitForFunction(()=>window.writes.at(-1).body.calendar.workdays.length===1);const corrected=await page.evaluate(()=>window.writes.at(-1));assert.notEqual(rejected.body.request_id,corrected.body.request_id);assert.deepEqual(corrected.body.calendar.workdays,[1]);
  await page.locator('[data-wf-tab="preview"]').click();for(const frequency of ['monthly','weekly','twice_monthly']){await page.locator('[data-wf-preview] [name=frequency]').selectOption(frequency);const dates=await page.locator('[data-wf-preview]').evaluate(form=>({frequency:form.elements.frequency.value,period_start:form.elements.period_start.value,period_end:form.elements.period_end.value}));require('../tools/isp-erp-payroll').period(dates);}
  await page.locator('[data-wf-tab="clock"]').click();await page.locator('[name=gps_consent]').check();await page.locator('[data-wf-clock]').click();await page.waitForFunction(()=>window.writes.some(w=>w.route==='erp-attendance-action'));const http=await page.evaluate(()=>({write:window.writes.find(w=>w.route==='erp-attendance-action'),geo:window.geoCalls}));assert.equal(http.geo,0);assert.equal(http.write.body.location.status,'insecure_context');assert.equal(http.write.body.location.consent,true);assert.equal(http.write.body.location.latitude,undefined);
  await context.close();
  const tech=await setup(browser,{role:'technician',secure:true});assert.equal(await tech.page.locator('[data-wf-tab]').count(),1);assert.equal(await tech.page.locator('input[name=monthly_basic]').count(),0);assert.equal(await tech.page.evaluate(()=>window.isSecureContext),true);
  await tech.page.locator('[name=gps_consent]').check();await tech.page.evaluate(()=>window.failNext=true);await tech.page.locator('[data-wf-clock]').click();await tech.page.locator('[data-wf-retry]:not([hidden])').waitFor();const denied=await tech.page.evaluate(()=>({write:window.writes[0],geo:window.geoCalls}));assert.equal(denied.geo,1);assert.equal(denied.write.body.location.status,'denied');assert.equal(denied.write.body.location.latitude,undefined);await tech.page.locator('[data-wf-retry]').click();await tech.page.waitForFunction(()=>window.writes.length===2);const writes=await tech.page.evaluate(()=>window.writes);assert.deepEqual(writes[0],writes[1],'Retries preserve exact UUID and location evidence');await tech.context.close();
  const cancelled=await setup(browser,{role:'technician',secure:true});await cancelled.page.evaluate(()=>Object.defineProperty(navigator,'geolocation',{configurable:true,value:{getCurrentPosition(success){window.geoCalls++;window.resolveGps=()=>success({coords:{latitude:10.5,longitude:122.4,accuracy:10},timestamp:Date.now()});}}}));await cancelled.page.locator('[name=gps_consent]').check();await cancelled.page.locator('[data-wf-clock]').click();await cancelled.page.waitForFunction(()=>window.geoCalls===1);await cancelled.page.locator('[data-wf-close]').click();await cancelled.page.evaluate(()=>window.resolveGps());await cancelled.page.evaluate(()=>new Promise(requestAnimationFrame));assert.equal(await cancelled.page.evaluate(()=>window.writes.length),0,'A GPS prompt resolving after dialog close cannot clock or mutate records');assert.equal(await cancelled.page.locator('dialog').count(),0);await cancelled.context.close();
  console.log(JSON.stringify({ok:true,widths:[320,390,768,1366,1600],checks:['all workforce tabs','no document/dialog horizontal overflow','explicit policy review','HTTP location unavailable','secure denied GPS','technician salary privacy','exact request retries','closed deferred GPS causes no mutation','validation failures allow corrected new request','preview dates follow frequency'],screenshots:out}));
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
