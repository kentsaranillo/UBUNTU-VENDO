const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core'),setup=require('./fixtures/admin-management.cjs');
const output=path.resolve(__dirname,'../output/playwright');fs.mkdirSync(output,{recursive:true});
(async()=>{const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})}),checks=[];try{
 for(const config of [{width:320,height:700},{width:375,height:812},{width:414,height:896},{width:768,height:1024},{width:1024,height:900},{width:1440,height:900},{width:1024,height:900,touch:true}]){
  const p=await browser.newPage({viewport:{width:config.width,height:config.height},hasTouch:!!config.touch}),errors=[];
  p.on('pageerror',e=>errors.push(e.message));await setup(p);await p.setViewportSize({width:config.width,height:config.height});
  await p.evaluate(()=>{
   // Exercise layout with stable records; polling and menu refreshes have a separate behavior check.
   sessionUsageRefreshBusy=true;sessionListRevision++;refresh=async()=>{};
   notice('');admin.sessions=Array.from({length:200},(_,i)=>({id:i+1,hostname:'Phone '+String(i+1).padStart(3,'0'),ip:'10.0.0.'+(i+10),mac:'02:00:00:00:00:'+String(i+10),status:'active',remaining_seconds:3600,rate_limit:'10M/5M',machine_name:'Main station',bytes_in:1e6,bytes_out:1e5}));
   admin.rates=Array.from({length:80},(_,i)=>({id:i+1,name:'Plan '+(i+1),price_centavos:500,duration_seconds:3600,expiry_seconds:86400,points:5,enabled:1,is_default:1,rate_limit:'10M/5M'}));
   admin.vouchers=Array.from({length:200},(_,i)=>({id:i+1,code_value:'TEST'+String(i+1).padStart(4,'0'),batch_code:'QA-BATCH',status:'unused',duration_seconds:3600,price_centavos:500}));
   admin.sales=Array.from({length:200},(_,i)=>({created_at:new Date(Date.now()-i*60000).toISOString(),machine_name:'Main station',method:'coin',client_mac:'02:00:00:00:00:10',amount_centavos:500,credited_seconds:3600}));
   renderSessions();renderRates();renderVouchers();renderSales();
  });
  const sessionRows=await p.evaluate(()=>admin.sessions);
  await p.route('http://vendo.test/api/admin/sessions',r=>r.fulfill({contentType:'application/json',body:JSON.stringify(sessionRows)}));
  for(const [tab,body,filter]of [['sessions','sessionsBody','#sessionSearch'],['rates','adminRates','#rateSearch'],['vouchers','vouchersBody','#voucherBatchFilter'],['sales','salesBody','#salesFrom']]){
   await p.evaluate(tab=>switchTab(tab),tab);if(tab==='vouchers')await p.locator('#vouchersTab [data-section-key=manage]').click();await p.evaluate(()=>window.scrollTo(0,0));
   const wrap=p.locator('#'+body).locator('xpath=ancestor::div[contains(@class,"table-wrap")][1]');
   await p.waitForFunction(id=>document.getElementById(id).closest('.table-wrap').classList.contains('table-fill'),body);
   await p.waitForTimeout(100);
   const initial=await p.evaluate(id=>{const w=document.getElementById(id).closest('.table-wrap'),r=w.getBoundingClientRect(),toolbar=w.closest('.tab-panel').querySelector('.ks2-toolbar'),f=toolbar?.getBoundingClientRect();return {top:r.top,bottom:r.bottom,height:r.height,toolbarTop:f?.top,toolbarBottom:f?.bottom,toolbarSticky:toolbar&&(getComputedStyle(toolbar).position==='sticky'||getComputedStyle(document.getElementById('adminMain')).overflow==='hidden'),overflow:document.documentElement.scrollWidth>innerWidth,documentHeight:document.documentElement.scrollHeight,footerBottom:w.nextElementSibling?.getBoundingClientRect().bottom};},body);
   assert.equal(initial.overflow,false);assert.equal(initial.toolbarSticky,true,tab+' toolbar');assert.equal(initial.bottom<=config.height+1,true,JSON.stringify({tab,config,initial}));
   assert.equal(config.height-(initial.footerBottom||initial.bottom)<40,true,JSON.stringify({tab,config,initial}));
   if(tab==='sessions')assert.equal(initial.documentHeight<=config.height+2,true,'Live users fits the viewport');
   const filterBox=await p.locator(filter).boundingBox();await wrap.evaluate(w=>{w.scrollTop=w.scrollHeight;w.scrollLeft=Math.min(180,w.scrollWidth-w.clientWidth);});await p.waitForTimeout(80);
   let frozen=null;
   for(const edge of ['start','middle','end']){
    await wrap.evaluate((w,edge)=>w.scrollLeft=edge==='start'?0:edge==='end'?w.scrollWidth:180,edge);await p.waitForTimeout(30);
    const pins=await wrap.evaluate(w=>{
     const table=w.querySelector('table'),row=[...table.tBodies[0].rows].filter(r=>r.getBoundingClientRect().height>0).at(-1),name=row.querySelector('.table-pin-name').getBoundingClientRect(),head=table.tHead.querySelector('.table-pin-name').getBoundingClientRect(),a=row.querySelector('.table-pin-actions'),action=a?.getBoundingClientRect(),frame=w.getBoundingClientRect();
     return {nameX:name.x,actionX:action?.x,nameRight:name.right,actionLeft:action?.left,frameRight:frame.right,headDelta:Math.abs(head.x-name.x),actionsReachable:!a||[...a.querySelectorAll('button')].filter(b=>b.getBoundingClientRect().width>0).every(b=>{const r=b.getBoundingClientRect();return r.left>=action.left&&r.right<=action.right&&r.width>=28;}),headerOnTop:document.elementFromPoint(head.x+head.width/2,head.y+head.height/2)?.closest('th')===table.tHead.querySelector('.table-pin-name')};
    });
    assert.equal(pins.headDelta<1&&pins.actionsReachable&&pins.headerOnTop,true,JSON.stringify({tab,config,edge,pins}));
    if(pins.actionX!==undefined){assert.equal(pins.actionLeft-pins.nameRight>=45,true,'Frozen columns leave room for scrolling data '+JSON.stringify({tab,config,pins}));assert.equal(pins.actionX<pins.frameRight,true);}
    if(frozen){assert.equal(Math.abs(pins.nameX-frozen.nameX)<1,true,'Identity stays fixed '+JSON.stringify({tab,config,edge,pins,frozen}));if(pins.actionX!==undefined)assert.equal(Math.abs(pins.actionX-frozen.actionX)<1,true,'Actions stay fixed '+JSON.stringify({tab,config,edge,pins,frozen}));}else frozen=pins;
   }
   const scrolled=await p.evaluate(id=>{const w=document.getElementById(id).closest('.table-wrap'),r=w.getBoundingClientRect(),h=w.querySelector('th').getBoundingClientRect(),table=w.querySelector('table');return {scrollTop:w.scrollTop,maxScroll:w.scrollHeight-w.clientHeight,scrollLeft:w.scrollLeft,headerTop:h.top,top:r.top,windowY:scrollY,columnDelta:Math.abs(table.tHead.rows[0].cells[1].getBoundingClientRect().left-table.tBodies[0].rows[0].cells[1].getBoundingClientRect().left)};},body);
   assert.equal(scrolled.scrollTop>100&&Math.abs(scrolled.scrollTop-scrolled.maxScroll)<2,true,JSON.stringify({tab,scrolled}));assert.equal(Math.abs(scrolled.headerTop-scrolled.top-1)<2,true,JSON.stringify({tab,scrolled}));assert.equal(scrolled.windowY,0);
   assert.equal(scrolled.columnDelta<1,true,'Header and body columns stay aligned '+JSON.stringify({tab,config,scrolled}));
   const afterFilter=await p.locator(filter).boundingBox();assert.equal(Math.abs(afterFilter.y-filterBox.y)<1,true,JSON.stringify({tab,config,filterBox,afterFilter}));assert.equal(afterFilter.y>=0&&afterFilter.y+afterFilter.height<=config.height,true);
   if(config.width===375||config.width===1440)await p.screenshot({path:path.join(output,`table-scroll-${tab}-${config.width}.png`)});
   checks.push({...config,tab,tableHeight:Math.round(initial.height),bottomGap:Math.round(config.height-initial.bottom),filtersFixed:true,columnHeadersSticky:true,horizontalScrollAligned:true,identityAndActionsFixed:true,actionsReachable:true,pageScroll:0});
  }
  await p.evaluate(()=>{switchTab('rates');document.getElementById('loyaltyRewardsPanel').open=true;window.scrollTo(0,200);});await p.waitForTimeout(150);
  assert.equal(await p.locator('#adminRates').evaluate(body=>{const wrap=body.closest('.table-wrap'),controls=wrap.closest('.tab-panel').querySelector('.ks2-toolbar'),header=wrap.querySelector('th').getBoundingClientRect();return header.top>=controls.getBoundingClientRect().bottom-2;}),true,'Headers remain clear of sticky filters during page scrolling');
  await p.evaluate(()=>{document.getElementById('loyaltyRewardsPanel').open=false;window.scrollTo(0,0);switchTab('sessions');});await p.locator('#sessionSearch').fill('Phone 123');await p.waitForFunction(()=>document.getElementById('sessionsBody').textContent.includes('Phone 123'));assert.equal(await p.locator('#sessionsBody tr').count(),1);assert.equal(await p.locator('#sessionSearch').inputValue(),'Phone 123');
  const sizeBefore=await p.locator('#sessionsBody').evaluate(e=>e.closest('.table-wrap').clientHeight);await p.setViewportSize({width:config.width,height:config.height-160});await p.waitForTimeout(100);const sizeAfter=await p.locator('#sessionsBody').evaluate(e=>e.closest('.table-wrap').clientHeight);assert.equal(sizeAfter<sizeBefore,true);assert.equal(await p.locator('#sessionSearch').inputValue(),'Phone 123');
  await p.setViewportSize({width:config.width,height:config.height});await p.waitForTimeout(80);assert.equal(await p.locator('#sessionsBody').evaluate(e=>e.closest('.table-wrap').clientHeight)>sizeAfter,true);
  assert.deepEqual(errors,[]);await p.close();
 }
 fs.writeFileSync(path.join(output,'table-viewport.json'),JSON.stringify({pass:true,checks},null,2));console.log(JSON.stringify({pass:true,cases:checks.length,viewportFill:true,stickyFilters:true,stickyHeaders:true,resizePreservesFilter:true}));
 }finally{await browser.close();}})().catch(e=>{console.error(e);process.exitCode=1});
