const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core'),root=path.resolve(__dirname,'../public'),output=path.resolve(__dirname,'../output/playwright');
fs.mkdirSync(output,{recursive:true});
(async()=>{const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})}),checks=[];try{
 for(const width of [320,375,414,768,1024,1440])for(const role of ['seller','collector']){
  const page=await browser.newPage({viewport:{width,height:980}}),errors=[],writes=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>sessionStorage.setItem('vendo_staff_token','fixture-only'));
  await page.route('http://vendo.test/**',async r=>{const url=new URL(r.request().url());if(url.pathname.startsWith('/api/')){
   if(r.request().method()!=='GET')writes.push(url.pathname);
   const body={user:{id:1,username:'Test '+role,role},seller_code:'TEST',totals:{issued:10,unused:8,used:2,amount:1000},rates:[{id:1,name:'One hour',price_centavos:500,duration_seconds:3600}],vouchers:[{id:1,code_value:'TEST1234',batch_code:'QA-BATCH',price_centavos:500,duration_seconds:3600,status:'unused'}],stations:[{id:1,name:'Main station',cash_on_hand_centavos:5000}],collections:[{id:1,machine_name:'Main station',collected_at:'2026-12-17',system_amount_centavos:1000,actual_amount_centavos:1000,variance_centavos:0}]};
   body.vouchers=Array.from({length:100},(_,i)=>({...body.vouchers[0],id:i+1,code_value:'TEST'+String(i+1).padStart(4,'0')}));body.collections=Array.from({length:100},(_,i)=>({...body.collections[0],id:i+1}));
   return r.fulfill({contentType:'application/json',body:JSON.stringify(body)});
  }return r.fulfill({path:path.join(root,url.pathname.startsWith('/assets/')?url.pathname.slice(8):'staff.html')});});
  await page.goto('http://vendo.test/'+role);await page.waitForSelector('#workspace:not([hidden])');
  assert.equal(await page.locator('body').evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(245, 247, 251)');
  assert.equal(await page.locator('#'+role).isVisible(),true);assert.equal(await page.locator('#'+(role==='seller'?'collector':'seller')).isVisible(),false);
  if(role==='seller'){
   await page.locator('[data-voucher]').first().check();assert.equal(await page.locator('#print').isEnabled(),true);await page.locator('#search').fill('missing');assert.match(await page.locator('#vouchers').textContent(),/No vouchers/);await page.locator('#search').fill('');
  }else{
   await page.locator('[data-collect]').click();assert.equal(await page.locator('#collect').isVisible(),true);await page.locator('#collect [name=amount]').fill('50');await page.locator('#cancelCollection').click();assert.equal(await page.locator('#collect').isVisible(),false);
  }
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.evaluate(()=>window.scrollTo(0,0));await page.waitForSelector('#'+role+' .table-fill');await page.waitForTimeout(80);
  const filterBefore=await page.locator('#search').boundingBox();await page.locator('#'+role+' .table').evaluate(e=>e.scrollTop=e.scrollHeight);
  const sticky=await page.locator('#'+role+' .table').evaluate(e=>({scroll:e.scrollTop,delta:Math.abs(e.querySelector('th').getBoundingClientRect().top-e.getBoundingClientRect().top-1)}));assert.equal(sticky.scroll>500,true);assert.equal(sticky.delta<2,true);assert.equal(Math.abs((await page.locator('#search').boundingBox()).y-filterBefore.y)<1,true);
  const fixed=await page.locator('#'+role+' .table').evaluate(w=>{const row=w.querySelector('tbody tr:last-child'),name=row.querySelector('.table-pin-name'),action=row.querySelector('.table-pin-actions'),start={name:name.getBoundingClientRect().x,action:action?.getBoundingClientRect().x};w.scrollLeft=w.scrollWidth;return {name:Math.abs(name.getBoundingClientRect().x-start.name)<1,action:!action||Math.abs(action.getBoundingClientRect().x-start.action)<1,headers:[...w.querySelectorAll('th.table-pin-name,th.table-pin-actions')].every(e=>getComputedStyle(e).position==='sticky')};});assert.deepEqual(fixed,{name:true,action:true,headers:true});
  const styles=await page.locator('#workspace button,#workspace input:not([type=checkbox]):not([type=hidden]),#workspace select').evaluateAll(es=>es.filter(e=>e.getBoundingClientRect().height>0).map(e=>({height:e.getBoundingClientRect().height,font:getComputedStyle(e).fontFamily,rowAction:!!e.closest('table')})));
  assert.equal(styles.every(e=>e.height>=(width<768?44:e.rowAction?28:36)&&e.font.startsWith('Geist')),true);assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
  if([375,1440].includes(width))await page.screenshot({path:path.join(output,`staff-${role}-${width}.png`),fullPage:true});checks.push({width,role,noOverflow:true,consistentControls:true,searchOrCollectionForm:true,noWrites:true});await page.close();
 }
 for(const width of [375,1440]){
  const page=await browser.newPage({viewport:{width,height:980}});await page.route('http://vendo.test/**',r=>{const u=new URL(r.request().url());return r.fulfill({path:path.join(root,u.pathname.startsWith('/assets/')?u.pathname.slice(8):'voucher-print.html')});});
  await page.goto('http://vendo.test/voucher-print');await page.locator('#printTemplate').selectOption('strip');assert.equal(await page.locator('body').getAttribute('data-template'),'strip');assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.equal(await page.locator('header button').evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(0, 133, 108)');
  await page.emulateMedia({media:'print'});assert.equal(await page.locator('header').isVisible(),false);assert.equal(await page.locator('body').evaluate(e=>getComputedStyle(e).fontFamily),'Arial, sans-serif');await page.close();checks.push({width,role:'voucher-print',screenControls:true,printUnchanged:true});
 }
 fs.writeFileSync(path.join(output,'staff-theme-review.json'),JSON.stringify({pass:true,checks},null,2));console.log(JSON.stringify({pass:true,checks:checks.length,roles:['seller','collector'],printPreview:true}));
 }finally{await browser.close();}})().catch(e=>{console.error(e);process.exitCode=1});
