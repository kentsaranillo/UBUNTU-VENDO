const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core'),setup=require('./fixtures/admin-management.cjs');
const output=path.resolve(__dirname,'../output/playwright');fs.mkdirSync(output,{recursive:true});
(async()=>{const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})}),checks=[];try{
 for(const config of [{width:320,height:700},{width:375,height:812},{width:414,height:896},{width:768,height:1024},{width:1024,height:900},{width:1440,height:900},{width:1024,height:900,touch:true}]){
  const p=await browser.newPage({viewport:{width:config.width,height:config.height},hasTouch:!!config.touch}),errors=[],writes=[];p.on('pageerror',e=>errors.push(e.message));await setup(p);await p.setViewportSize({width:config.width,height:config.height});
  if(process.env.DENSITY_BASE)await p.route('http://vendo.test/assets/management-ui.css*',r=>r.fulfill({path:path.resolve(process.env.DENSITY_BASE)}));
  if(process.env.DENSITY_BASE_DIR){for(const file of ['management-ui.css','admin-workspace.js'])await p.route('http://vendo.test/assets/'+file+'*',r=>r.fulfill({path:path.resolve(process.env.DENSITY_BASE_DIR,file)}));await p.route('http://vendo.test/',r=>r.fulfill({path:path.resolve(process.env.DENSITY_BASE_DIR,'admin.html')}));}
  if(process.env.DENSITY_BASE||process.env.DENSITY_BASE_DIR)await p.reload();
  await p.evaluate(()=>{
   admin.token='fixture-only';admin.currentUser={id:1,username:'QA',role:'owner',modules:Object.keys(titles),can_manage_users:true,write_scopes:['*']};showApp();applyRoleAccess();notice('');
   admin.data={machines:Array.from({length:40},(_,i)=>({id:i+1,name:'Station '+String(i+1).padStart(2,'0'),zone_name:'Customer VLAN',online:true,enabled:1,active_users:8,board:'ESP8266',coin_pin:2,enable_pin:15})),total_machines:40,online_machines:40};
   admin.sessions=Array.from({length:40},(_,i)=>({id:i+1,hostname:'Phone '+(i+1),ip:'10.0.0.'+(i+10),mac:'02:00:00:00:00:'+String(i+10).padStart(2,'0'),status:'active',remaining_seconds:3600,rate_limit:'10M/5M',bytes_in:1000000,bytes_out:500000,machine_name:'Main station'}));
   admin.rates=Array.from({length:40},(_,i)=>({id:i+1,name:'Plan '+(i+1),enabled:1,is_default:1,price_centavos:500,duration_seconds:3600,expiry_seconds:86400,points:5,rate_limit:'10M/5M'}));
   admin.vouchers=Array.from({length:40},(_,i)=>({id:i+1,code_value:'TEST'+String(i+1).padStart(4,'0'),batch_code:'QA-BATCH',status:'unused',duration_seconds:3600,price_centavos:500}));
   renderStations();renderSessions();renderRates();renderVouchers();
  });
  assert.equal(await p.locator('#adminRates tr').count(),40,'The shared pager must receive all loaded rates, including rates beyond the legacy first ten');
  for(const [tab,selector]of [['stations','.station-table'],['sessions','.session-table'],['rates','.rate-table'],['vouchers','#vouchersBody']]){
   await p.evaluate(tab=>switchTab(tab),tab);if(tab==='vouchers')await p.locator('#vouchersTab [data-section-key=manage]').click();
   const table=selector==='#vouchersBody'?'#vouchersBody':selector;await p.evaluate(()=>window.scrollTo(0,0));await p.waitForTimeout(60);
   const m=await p.evaluate(sel=>{
    const table=document.querySelector(sel).closest('table'),wrap=table.closest('.table-wrap'),frame=wrap.getBoundingClientRect(),rows=[...table.tBodies[0].rows].map(r=>r.getBoundingClientRect());
    return {tableTop:Math.round(frame.top),rowHeight:Math.round(rows[0].height*100)/100,actionHeight:Math.max(0,...[...table.tBodies[0].rows[0].querySelectorAll('.table-actions,.rate-select-cell')].map(e=>e.getBoundingClientRect().height)),visibleRows:rows.filter(r=>r.top>=Math.max(frame.top,0)&&r.bottom<=Math.min(frame.bottom,innerHeight)).length,containerHeight:Math.round(frame.height),documentOverflow:document.documentElement.scrollWidth>innerWidth};
   },table);
   checks.push({...config,tab,...m});assert.equal(m.documentOverflow,false);
   if(!process.env.DENSITY_BASE&&!process.env.DENSITY_BASE_DIR){
    assert.equal(m.rowHeight<=(config.width<=900||config.touch?Math.max(64,m.actionHeight+16):48),true,JSON.stringify(checks.at(-1)));
    if(config.width===1440)assert.equal(m.visibleRows>=Math.min(12,Math.floor((m.containerHeight-64)/m.rowHeight)),true,JSON.stringify(checks.at(-1)));
    if(config.width<768){assert.equal(m.tableTop<520,true,JSON.stringify(checks.at(-1)));assert.equal(m.visibleRows>=1,true,JSON.stringify(checks.at(-1)));}
    if(config.width<768&&tab==='sessions')assert.equal(m.rowHeight<=64&&m.visibleRows>=(config.width<375?4:6),true,'Compact mobile client rows '+JSON.stringify(checks.at(-1)));
    if(config.width<768&&tab==='stations'){
     const filters=await p.locator('#ks2StationStatus').evaluateAll(es=>es.map(e=>{const r=e.getBoundingClientRect();return {top:r.top,width:r.width,height:r.height};}));
     assert.equal(filters.every(r=>Math.abs(r.top-filters[0].top)<1&&r.width>=44&&r.height>=44),true,'Station filters stay in one touch-friendly row');
     await p.locator('[data-ks2=module-menu]').click();assert.equal(await p.getByRole('button',{name:'Manage customer VLANs',exact:true}).isVisible(),true);await p.keyboard.press('Escape');
    }
    const actions=await p.locator('#'+tab+'Tab td .table-actions button,#'+tab+'Tab [data-voucher-delete]').evaluateAll(es=>es.filter(e=>e.getBoundingClientRect().height>0).map(e=>({label:e.getAttribute('aria-label'),icon:!!e.querySelector('svg'),height:e.getBoundingClientRect().height,width:e.getBoundingClientRect().width})));
    assert.equal(actions.every(a=>a.label&&a.icon&&a.height>=(config.width<768||config.touch?44:28)),true,JSON.stringify(actions));
    assert.equal(await p.locator('#'+tab+'Tab .table-wrap').first().getAttribute('tabindex'),'0');
    if([375,1440].includes(config.width))await p.screenshot({path:path.join(output,`compact-${tab}-${config.width}.png`),fullPage:true});
   }
  }
  if(!process.env.DENSITY_BASE&&!process.env.DENSITY_BASE_DIR){
   let accounts=[{id:1,kind:'pppoe',username:'test-login',label:'Test subscriber',enabled:true,download_kbps:10000,upload_kbps:5000,ip_address:'10.50.0.10',password_set:true}];
   await p.route('http://vendo.test/api/admin/network/subscribers',r=>r.fulfill({contentType:'application/json',body:JSON.stringify({config:{enabled:true,pppoe:true,ipoe:true,vlan_id:4090,parent_interface:'trunk0'},accounts,runtime:{state:'applied',sessions:[]},engine_installed:true})}));
   await p.route('http://vendo.test/api/admin/network/subscriber-accounts/*',async r=>{writes.push({path:new URL(r.request().url()).pathname,method:r.request().method()});if(r.request().method()==='DELETE')accounts=[];return r.fulfill({contentType:'application/json',body:'{"ok":true,"archived":true,"message":"Deleted. Historical records preserved."}'});});
   await p.evaluate(()=>openNetworkView('customers','servers'));
   assert.equal(await p.locator('#networkCustomersNav').evaluate(nav=>{const n=nav.getBoundingClientRect(),b=nav.querySelector('.active').getBoundingClientRect();return b.left>=n.left-1&&b.right<=n.right+1;}),true,'Selected network view is visible');
   await p.locator('#subscriberRefresh').click();await p.waitForSelector('[data-subscriber-edit="1"] svg',{state:'attached'});await p.waitForTimeout(80);
   const edit=p.locator('#subscriberAccountsBody .table-action-primary');if(await edit.isVisible()){await edit.focus();assert.match(await p.locator('#workspaceActionHint').textContent(),/Edit subscriber/);await p.keyboard.press('Enter');}else{await p.locator('#subscriberAccountsBody .table-action-more').click();await p.getByRole('menuitem',{name:'Edit subscriber · Test subscriber',exact:true}).click();}assert.equal(await p.locator('#subscriberAccountForm [name=label]').inputValue(),'Test subscriber');
   await p.locator('#subscriberAccountsBody .table-action-more').click();p.once('dialog',d=>d.accept());await p.locator('.table-row-menu-item.danger').click();await p.waitForSelector('[data-subscriber-delete="1"]',{state:'detached'});assert.deepEqual(writes,[{path:'/api/admin/network/subscriber-accounts/1',method:'DELETE'}]);
   let keys=[{id:9,name:'Test integration',token_prefix:'fixture',scopes:['reports:read'],expires_at:'2099-01-01',revoked_at:null}];
   await p.route('http://vendo.test/api/admin/integrations/keys',r=>r.fulfill({contentType:'application/json',body:JSON.stringify({keys,scopes:[]})}));
   await p.route('http://vendo.test/api/admin/integrations/keys/9',r=>{writes.push({path:new URL(r.request().url()).pathname,method:r.request().method()});keys=[];return r.fulfill({contentType:'application/json',body:'{"ok":true}'});});
   await p.evaluate(()=>switchTab('system'));await p.locator('#systemTab [data-section-key=integrations]').click();await p.waitForSelector('#apiKeysBody button svg');assert.match(await p.locator('#apiKeysBody button').getAttribute('aria-label'),/Revoke Test integration/);await p.locator('#apiKeysBody button svg').dispatchEvent('click');await p.waitForFunction(()=>document.getElementById('apiKeysBody').textContent.includes('No API keys'));assert.deepEqual(writes.at(-1),{path:'/api/admin/integrations/keys/9',method:'DELETE'});
   await p.evaluate(()=>{admin.currentUser={...admin.currentUser,role:'viewer',can_manage_users:false,read_only:true,write_scopes:[]};applyRoleAccess();switchTab('rates');});assert.equal(await p.locator('[data-rate-edit]').first().isVisible(),false);
  }
  assert.deepEqual(errors,[]);await p.close();
 }
 fs.writeFileSync(path.join(output,process.env.DENSITY_BASE||process.env.DENSITY_BASE_DIR?'compact-baseline.json':'compact-tables.json'),JSON.stringify({pass:true,checks},null,2));console.log(JSON.stringify({pass:true,tables:checks.length,checks}));
 }finally{await browser.close();}})().catch(e=>{console.error(e);process.exitCode=1});
