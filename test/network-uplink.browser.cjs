'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),{chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core'),setup=require('./fixtures/admin-management.cjs');
const out=process.env.REVIEW_OUTPUT||path.resolve(__dirname,'../output/playwright/uplink');fs.mkdirSync(out,{recursive:true});
(async()=>{const browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE});try{
 for(const width of [320,375,414,768,1024,1440]){
  const p=await browser.newPage(),errors=[],writes=[];let pending=null,failInsights=false;
  p.on('pageerror',e=>errors.push(e.message));await setup(p);await p.setViewportSize({width,height:width<521?844:960});
  await p.route('http://vendo.test/api/admin/network/changes',r=>r.fulfill({contentType:'application/json',body:JSON.stringify({changes:pending?[pending]:[],workers:[]})}));
  await p.route('http://vendo.test/api/admin/network/insights',r=>failInsights?r.fulfill({status:503,contentType:'application/json',body:'{"error":"Fixture monitor unavailable"}'}):r.fallback());
  await p.route('http://vendo.test/api/**',r=>{if(r.request().method()!=='GET'){writes.push(new URL(r.request().url()).pathname);return r.abort();}return r.fallback();});
  await p.evaluate(()=>{
   const wans=[{interface:'wan0',weight:1,enabled:true,health_target:'1.1.1.1'},{interface:'wan1',weight:2,enabled:true,health_target:'8.8.8.8'}];
   admin.network={settings:{multi_wan_enabled:'1',multi_wan_mode:'pcc',multi_wan_config:JSON.stringify(wans),network_customer_if:'lan0'},interfaces:[{ifname:'wan0'},{ifname:'wan1'},{ifname:'lan0'}],interface_configs:{wan0:{mode:'dhcp'},wan1:{mode:'dhcp'}},multi_wan:{enabled:true,mode:'pcc',active_count:2,wans:wans.map(w=>({...w,online:true,latency_ms:15}))}};
   renderMultiWan();openNetworkView('wan','multiwan');
  });
  await p.locator('#multiWanForm').scrollIntoViewIfNeeded();await p.waitForTimeout(100);
  assert.equal(await p.locator('#multiWanBody tr').count(),2);
  const header=await p.locator('#multiWanBody').locator('..').locator('th').first().boundingBox();assert(header.width>=44&&header.height<40,'The toggle header must remain readable and one line');
  assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await p.locator('#multiWanBody .wan-weight').first().fill('7');await p.locator('#multiWanBody .wan-weight').first().focus();await p.evaluate(()=>renderMultiWan());assert.equal(await p.locator('#multiWanBody .wan-weight').first().inputValue(),'7');
  await p.locator('#addWanSource').click();await p.locator('#interfaceConfigModal.open').waitFor();await p.locator('#interfaceConfigForm [name=mode]').selectOption('static');assert(await p.locator('#interfaceStaticFields').isVisible());await p.locator('#interfaceConfigForm [name=mode]').selectOption('pppoe');assert(await p.locator('#interfacePppoeFields').isVisible());await p.locator('#interfaceConfigForm [data-interface-config-close]').last().click();
  const show=async(state,workers,error=null)=>{pending={id:'fixture-change',revision:'fixture-revision',state,route:'/api/admin/network/multiwan',actor:'Fixture',created_at:new Date().toISOString(),deadline:new Date(Date.now()+90000).toISOString(),confirmation_required:true,changes:[],workers,error};await p.locator('#networkInsightsRefresh').evaluate(e=>e.click());await p.waitForFunction(({state,error})=>document.getElementById('networkPendingTitle').textContent===(state==='rollback_failed'?'Rollback needs attention':error?'Failed':{rolling_back:'Restoring saved configuration',applying:'Applying',awaiting_confirmation:'Applied · confirmation required'}[state]),{state,error});};
  await show('rolling_back',[{worker:'subscriber',state:'waiting'}]);assert.match(await p.locator('#networkPendingDetail').innerText(),/Waiting for: subscriber/);assert(!await p.locator('#networkConfirm').isVisible());assert(!await p.locator('#networkRollback').isVisible());
  await show('applying',[{worker:'wan',state:'waiting'}]);assert.match(await p.locator('#networkPendingDetail').innerText(),/Waiting for: wan/);assert(!await p.locator('#networkConfirm').isVisible());assert(await p.locator('#networkRollback').isEnabled());
  await show('awaiting_confirmation',[{worker:'wan',state:'applied'}]);assert(await p.locator('#networkConfirm').isVisible());assert(await p.locator('#networkConfirm').isEnabled());assert(await p.locator('#networkRollback').isEnabled());
  failInsights=true;await p.locator('#networkInsightsRefresh').evaluate(e=>e.click());await p.waitForFunction(()=>document.getElementById('networkPendingTitle').textContent==='Network status unavailable');assert(!await p.locator('#networkConfirm').isEnabled());
  failInsights=false;await show('awaiting_confirmation',[{worker:'wan',state:'applied'}]);assert(await p.locator('#networkConfirm').isEnabled());
  await show('rollback_failed',[{worker:'vlan',state:'failed',error:'DHCP did not become ready'}],'vlan: DHCP did not become ready');await p.waitForFunction(()=>document.getElementById('networkPendingDetail').textContent.includes('DHCP did not become ready'));assert.match(await p.locator('#networkPendingDetail').innerText(),/Failed: vlan/);assert(!await p.locator('#networkConfirm').isVisible());
  pending=null;await p.locator('#networkInsightsRefresh').evaluate(e=>e.click());await p.locator('#networkPending').waitFor({state:'hidden'});
  await p.locator('#multiWanForm').scrollIntoViewIfNeeded();await p.screenshot({path:path.join(out,'uplink-'+width+'.png')});assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);console.log(JSON.stringify({width,uplinkRows:true,readableHeader:true,draftPreserved:true,sourceModes:true,waitingWorkerDetails:true,confirmationAndRollbackStates:true,operationalWrites:0}));await p.close();
 }
}finally{await browser.close();}})().catch(e=>{console.error(e);process.exitCode=1});
