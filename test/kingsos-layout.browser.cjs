/* Compare the rendered application with the approved prototype at identical sizes. */
'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core'),setup=require('./fixtures/admin-management.cjs');
const out=process.env.REVIEW_OUTPUT||path.resolve(__dirname,'../output/playwright/layout-parity');fs.mkdirSync(out,{recursive:true});
const rect=(node)=>{const r=node.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};};
const metrics=({reference})=>{
 const r=s=>{const e=document.querySelector(s),b=e.getBoundingClientRect();return {x:b.x,y:b.y,width:b.width,height:b.height};};
 return {top:r(reference?'.topbar':'.workspace-bar'),title:r(reference?'h1':'#pageTitle'),stats:r(reference?'.stats':'.tab-panel.active .ks2-stats'),sidebar:r(reference?'.sidebar':'#adminSidebar'),font:getComputedStyle(document.querySelector('h1')).fontFamily};
};
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE}),checks=[];
 try{
  for(const width of [320,375,414,768,1024,1440]){
   const settingsWrites=[],rewardWrites=[];let rewards=[{id:'qa-hour',name:'One hour',points:50,duration_seconds:3600,rate_limit:'5M/5M',enabled:true}];const height=width<521?844:960,p=await browser.newPage({viewport:{width,height}}),reference=await browser.newPage({viewport:{width,height}}),errors=[],writes=[];
   p.on('pageerror',e=>{errors.push(e.message);console.error('Page error',width,e.message);});await setup(p);await p.setViewportSize({width,height});
   await reference.route('http://mockup.test/**',r=>r.fulfill({contentType:'text/html',path:path.resolve(__dirname,'../docs/mockups/kingsos/index.html')}));await reference.goto('http://mockup.test/');
   await p.route('http://vendo.test/api/admin/rates/profiles**',r=>r.fulfill({contentType:'application/json',body:JSON.stringify({profiles:[],rates:[],machines:[],assignments:[]})}));
   await p.route('http://vendo.test/api/admin/sellers',r=>{writes.push(r.request().postDataJSON());return r.fulfill({contentType:'application/json',body:'{"ok":true}'});});
   await p.route('http://vendo.test/api/admin/loyalty/rewards',r=>{if(r.request().method()==='PUT'){const body=r.request().postDataJSON();rewardWrites.push(body);rewards=body.rewards;}return r.fulfill({contentType:'application/json',body:JSON.stringify({rewards})});});
   await p.route('http://vendo.test/api/admin/settings',r=>{const data=r.request().postDataJSON();settingsWrites.push(data);return r.fulfill({contentType:'application/json',body:JSON.stringify(data)});});
   await p.evaluate(()=>{
    admin.sessions=Array.from({length:34},(_,i)=>({id:i+1,hostname:'Client '+(i+1),mac:'02:00:00:00:00:'+i.toString(16).padStart(2,'0'),ip:'10.250.1.'+(20+i),status:'active',remaining_seconds:3600,machine_name:'Main station'}));renderSessions();refresh=async()=>{};
   });
   for(const [actual,sample]of [['overview','overview'],['sessions','users']]){
    await p.evaluate(t=>switchTab(t),actual);await reference.evaluate(t=>KingsOSMockup.route(t),sample);await Promise.all([p.evaluate(()=>document.fonts.ready),reference.evaluate(()=>document.fonts.ready)]);await p.waitForTimeout(100);
    const a=await p.evaluate(metrics,{reference:false}),b=await reference.evaluate(metrics,{reference:true});
    for(const [key,fields]of [['top',['height']],['title',['x','y']],['stats',['x','y','width','height']]])for(const field of fields)assert(Math.abs(a[key][field]-b[key][field])<=6,JSON.stringify({width,actual,key,field,actualValue:a[key][field],approvedValue:b[key][field]}));
    if(width>=1280)assert.equal(a.sidebar.width,b.sidebar.width);
    assert.match(a.font,/Geist/);assert(!await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth));
    if(actual==='sessions'){await p.locator('#sessionsBody .table-action-more').first().waitFor({state:'visible'});assert.equal(await p.locator('#sessionsBody .table-action-more svg').first().evaluate(e=>getComputedStyle(e).stroke==='none'),false,'Action icons must be painted on desktop and mobile');}
    if([375,1440].includes(width)){await p.screenshot({path:path.join(out,`actual-${actual}-${width}.png`)});await reference.screenshot({path:path.join(out,`approved-${actual}-${width}.png`)});}
   }
   await p.evaluate(()=>{window.originalWanRows=window.kingsWanRows;window.kingsWanRows=()=>[{actual:'qa-wan',name:'QA uplink',state:'warning',online:true,highLatency:true,latency:150,rx:1000,tx:0},{actual:'qa-stale',name:'QA stale',state:'unknown',online:null}];switchTab('overview');kingsLayout.schedule();});await p.route('http://vendo.test/api/admin/system/incidents',r=>r.fulfill({contentType:'application/json',body:JSON.stringify({incidents:[{incident_key:'wan:qa-wan',state:'open',severity:'warning',cause:'QA uplink quality warning',action:'Open network health for measured details'}],credits:{checked:0,issues:[]}})}));await p.evaluate(()=>window.dispatchEvent(new Event('vendo:admin-session')));await p.locator('#ks2AttentionRows').getByText('QA uplink quality warning',{exact:true}).waitFor();assert.doesNotMatch(await p.locator('#ks2AttentionRows').textContent(),/QA stale/);await p.unroute('http://vendo.test/api/admin/system/incidents');await p.evaluate(()=>{window.kingsWanRows=window.originalWanRows;delete window.originalWanRows;switchTab('sessions');});await p.waitForTimeout(60);
   assert.equal(await p.locator('#overviewTab>.module-subnav').count(),0);
   assert.deepEqual(await p.locator('#sessionsBody').evaluate(e=>[...e.closest('table').tHead.rows[0].cells].slice(1,4).map(c=>c.textContent.trim())),['Client','Status','Station']);
   assert.equal(await p.locator('#sessionsBody tr:visible').count(),25);await p.locator('[data-body=sessionsBody][data-ks2=next]').click();assert.equal(await p.locator('#sessionsBody tr:visible').count(),9);
   await p.locator('#selectAllSessions').check();assert.equal(await p.evaluate(()=>admin.selectedSessionIds.size),9,'Select all affects only the displayed page');
   await p.locator('#sessionSearch').fill('Client 34');assert.equal(await p.locator('#sessionsBody tr:visible').count(),1);await p.locator('#sessionSearch').fill('');
   await p.evaluate(()=>switchTab('rates'));
   for(const section of ['profiles','cash','profiles','cash']){await p.locator('#ratesTab [data-section-key='+section+']').click();await p.waitForTimeout(40);assert.equal(await p.locator('#addRate').count(),1);assert.equal(await p.locator('#addRateProfile').count(),1);assert.equal(await p.locator('#ks2Primary #'+(section==='profiles'?'addRateProfile':'addRate')).count(),1);}
   await p.locator('#ratesTab [data-section-key=rewards]').click();await p.waitForFunction(()=>$('rewardsAdminList').querySelector('[data-reward-edit]'));assert(await p.locator('#ks2RewardSearch').isVisible());assert((await p.locator('#loyaltyRewardsPanel .table-wrap').boundingBox()).height>300);
   await p.locator('#ks2Primary [data-ks2=quick]').click();assert(await p.locator('#ks2QuickDialog #rewardForm').isVisible());await p.keyboard.press('Escape');await p.waitForTimeout(40);
   await p.locator('#rewardsAdminList .table-action-primary').click();await p.locator('#ks2QuickDialog[open]').waitFor();await p.locator('#rewardForm [name=points]').fill('25');await p.locator('#rewardForm button[type=submit]').click();await p.waitForFunction(()=>!$('ks2QuickDialog').open);assert.equal(rewardWrites.length,1);assert.equal(rewardWrites[0].rewards[0].points,25);
   for(const [tab,form]of [['stations','stationEnrollForm'],['vouchers','voucherGenerateForm'],['sellers','sellerForm'],['collections','collectionForm']]){
    await p.evaluate(t=>switchTab(t),tab);await p.waitForFunction(t=>document.body.dataset.ksModule===t,tab);await p.locator('#ks2Primary [data-ks2=quick]').click();assert(await p.locator('#ks2QuickDialog[open] #'+form).isVisible());await p.keyboard.press('Escape');await p.waitForTimeout(30);assert.equal(await p.locator('#'+form).count(),1);assert.equal(await p.locator('#ks2QuickDialog[open]').count(),0);
   }
   await p.evaluate(()=>switchTab('sellers'));await p.waitForFunction(()=>document.body.dataset.ksModule==='sellers');await p.locator('#ks2Primary [data-ks2=quick]').click();await p.locator('#sellerForm [name=code]').fill('TEST');await p.locator('#sellerForm [name=name]').fill('QA seller');await p.locator('#sellerForm button[type=submit],#sellerForm button.primary').click();await p.waitForFunction(()=>!$('ks2QuickDialog').open);assert.equal(writes.length,1);assert.equal(writes[0].name,'QA seller');
   await p.evaluate(()=>{switchTab('system');renderPortalEditor({...admin.settings,brand_name:'QA network',timezone:'Asia/Manila'});});await p.locator('#systemTab [data-section-key=general]').click();
   assert.equal(await p.evaluate(()=>new FormData($('settingsForm')).get('brand_name')),'QA network');assert.equal(await p.evaluate(()=>$('settingsForm').elements.timezone.value),'Asia/Manila');await p.locator('#ks2SaveGeneral').click();await p.waitForFunction(()=>$('adminNotice').textContent==='System and portal settings saved.');assert.equal(settingsWrites.length,1);assert.equal(settingsWrites[0].brand_name,'QA network');assert.equal(settingsWrites[0].timezone,'Asia/Manila');assert.match(settingsWrites[0].auto_pause_reconnect_enabled,/^[01]$/);
   await p.evaluate(()=>{admin.currentUser={...admin.currentUser,role:'viewer',can_manage_users:false,write_scopes:[],read_only:true};applyRoleAccess();});await p.waitForTimeout(80);assert.equal(await p.locator('#ks2SaveGeneral').isVisible(),false);
   await p.evaluate(()=>{admin.sessions=[];switchTab('sessions');renderSessions();});await p.waitForTimeout(80);assert.equal(await p.locator('#sessionsBody td[colspan]').evaluate(e=>{const range=document.createRange();range.selectNodeContents(e);const r=range.getBoundingClientRect();return r.x>=0&&r.right<=innerWidth;}),true,'Empty-table messages must remain visible without horizontal scrolling');
   await p.evaluate(()=>showLogin());assert.equal(await p.locator('#adminApp').isVisible(),false,'The authenticated shell stays hidden after sign out');assert.deepEqual(errors,[]);
   checks.push({width,referenceGeometry:true,pagination:true,selectionScope:true,primaryActionsSurviveTabs:true,originalForms:true,rewardEdit:true,settingsFormAssociation:true,readOnly:true,signOut:true});await p.close();await reference.close();
  }
  fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({pass:true,checks},null,2));console.log(JSON.stringify({pass:true,checks:checks.length,referenceGeometry:true,forms:true,permissions:true}));
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
