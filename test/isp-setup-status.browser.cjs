'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const branch='00000000-0000-4000-8000-000000000001';
(async()=>{
 const out=process.env.QA_SCREENSHOTS||path.join(process.env.TEMP||process.cwd(),'isp-setup-status-qa');fs.mkdirSync(out,{recursive:true});
 const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
 try{for(const width of [320,390,768,1600]){
  const page=await browser.newPage({viewport:{width,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><button id="opener">Open company setup</button></body></html>'}));
  await page.goto('http://setup-fixture.invalid');
  for(const file of ['public/isp-setup-status.css','public/isp-workspace-components.css'])await page.addStyleTag({path:path.join(__dirname,'..',file)});
  await page.addScriptTag({path:path.join(__dirname,'../public/isp-setup-status.js')});
  await page.evaluate(branch=>{
   window.calls=[];window.prints=[];window.mode='good';window.allowed=true;window.accessChanged=0;
   const ids=['plans','customers','gateway','billing','payments','devices','stock','staff','accounting','reminders'];
   const fixture=()=>({branch:{id:branch,name:'QA fictional branch'},as_of:new Date().toISOString(),cards:ids.map(id=>({id,title:id==='plans'?'<script>unsafe</script>':id,state:id==='gateway'?'review':'optional',detail:'Saved evidence only',next:'Review the next action',href:id==='plans'?'javascript:alert(1)':'#customers'}))});
   window.VendoPrint={print:r=>prints.push(r)};
   window.api=async(url,init={})=>{calls.push({url,method:init.method||'GET'});if(mode==='pending')return new Promise(resolve=>window.release=()=>resolve(fixture()));if(mode==='failure')throw Object.assign(Error('Snapshot unavailable'),{status:503});if(mode==='forbidden')throw Object.assign(Error('Access expired'),{status:403});const r=fixture();if(mode==='mismatch')r.branch.id='00000000-0000-4000-8000-000000000002';return r;};
   window.show=()=>VendoSetupStatus.open({branch,api,valid:()=>allowed,onAccessChanged:()=>accessChanged++});
   document.getElementById('opener').onclick=show;show();
  },branch);
  const ready=()=>page.locator('.setup-cards[aria-busy=false]').waitFor({state:'attached'});await ready();
  assert.equal(await page.locator('[data-setup-card]').count(),10);assert.equal(await page.locator('[data-setup-card]:visible').count(),5);
  assert.equal(await page.locator('[data-setup-card=plans] script').count(),0);assert.equal(await page.locator('[href^="javascript:"]').count(),0);
  await page.locator('[data-setup-additional] summary').focus();await page.keyboard.press('Enter');assert.equal(await page.locator('[data-setup-card]:visible').count(),10);
  await page.locator('[data-setup-refresh]').click();await ready();assert.equal(await page.locator('[data-setup-additional]').evaluate(e=>e.open),true);
  await page.locator('[data-setup-print]').click();assert.equal(await page.evaluate(()=>prints[0].rows.length),10);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);assert.equal(await page.locator('dialog').evaluate(e=>e.scrollWidth<=e.clientWidth+1),true);
  await page.locator('[data-setup-additional] summary').click();await page.screenshot({path:path.join(out,'setup-'+width+'.png')});
  await page.evaluate(()=>mode='failure');await page.locator('[data-setup-refresh]').click();await ready();assert.equal(await page.locator('[data-setup-card]').count(),0);assert.equal(await page.locator('[data-setup-print]').isDisabled(),true);await page.getByText('Snapshot unavailable',{exact:true}).waitFor();
  await page.evaluate(()=>mode='mismatch');await page.locator('[data-setup-refresh]').click();await ready();assert.equal(await page.locator('[data-setup-card]').count(),0);await page.getByText('The checklist response does not match the selected branch',{exact:true}).waitFor();
  await page.evaluate(()=>mode='good');await page.locator('[data-setup-refresh]').click();await ready();
  await page.evaluate(()=>mode='forbidden');await page.locator('[data-setup-refresh]').click();await page.locator('dialog').waitFor({state:'detached'});assert.equal(await page.evaluate(()=>accessChanged),1);
  await page.evaluate(()=>{mode='pending';show();});await page.waitForFunction(()=>typeof release==='function');await page.evaluate(()=>allowed=false);await page.locator('dialog').waitFor({state:'detached'});await page.evaluate(()=>release());assert.equal(await page.locator('dialog').count(),0);
  assert.equal(await page.evaluate(branch=>calls.every(c=>c.method==='GET'&&new URL(c.url,location.origin).searchParams.get('branch')===branch),branch),true);assert.deepEqual(errors,[]);
  console.log(JSON.stringify({width,coreStepsFirst:true,optionalExpansionKeyboard:true,printComplete:true,failedRefreshClearsData:true,branchMismatchRejected:true,accessChangeCloses:true,lateResponseIgnored:true,overflow:false}));await page.close();
 }}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
