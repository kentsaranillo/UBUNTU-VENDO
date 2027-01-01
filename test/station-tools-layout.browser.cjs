/* Populated, historical and failed states for the two station tools. No live API. */
'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core'),setup=require('./fixtures/admin-management.cjs');
const out=process.env.REVIEW_OUTPUT||path.resolve(__dirname,'../output/playwright/station-layout');fs.mkdirSync(out,{recursive:true});
const observed=Array.from({length:62},(_,i)=>({id:162-i,machine_id:i%3+1,machine_name:['Main station','Market','Campus'][i%3],client_mac:'02:FA:00:00:00:'+i.toString(16).padStart(2,'0'),client_ip:'10.250.0.'+(i+20),amount_centavos:500,credited_seconds:3600,status:i===4?'cancelled':'completed',created_at:'2026-12-28T01:00:00Z',report_count:5,acknowledgement_ms:i===0?null:146,credit_delay_ms:i===0?null:28,total_ms:i===0?null:2258}));
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE}),results=[];
 try{
  for(const width of [320,375,414,768,1024,1440]){
   const p=await browser.newPage(),errors=[],requests=[];let failTrace=false,failProfiles=false;
   p.on('pageerror',e=>errors.push(e.message));await setup(p);await p.setViewportSize({width,height:width<521?844:960});
   await p.route('http://vendo.test/api/admin/stations/coin-trace**',async r=>{
    const u=new URL(r.request().url());requests.push(u);if(failTrace)return r.fulfill({status:503,contentType:'application/json',body:'{"error":"Trace unavailable"}'});
    let rows=observed.filter(row=>(!u.searchParams.get('before')||row.id<Number(u.searchParams.get('before')))&&(!u.searchParams.get('status')||row.status===u.searchParams.get('status'))&&(!u.searchParams.get('machine_id')||row.machine_id===Number(u.searchParams.get('machine_id')))&&(!u.searchParams.get('search')||row.client_mac.includes(u.searchParams.get('search'))));
    const limit=Number(u.searchParams.get('limit')),more=rows.length>limit;rows=rows.slice(0,limit);
    return r.fulfill({contentType:'application/json',body:JSON.stringify({sessions:rows,next_before:more?rows.at(-1).id:null,summary:{scope:'loaded_page',loaded:rows.length,completed:rows.filter(r=>r.status==='completed').length,uncredited:rows.filter(r=>r.status==='cancelled').length,median_acknowledgement_ms:rows.some(r=>r.acknowledgement_ms!=null)?146:null,median_credit_delay_ms:rows.some(r=>r.credit_delay_ms!=null)?28:null}})});
   });
   const rates=[1,5,10,20].map((n,i)=>({id:i+1,name:'PHP '+n,price_centavos:n*100,duration_seconds:[600,3600,10800,86400][i],points:i+1,enabled:true}));
   await p.route('http://vendo.test/api/admin/rates/profiles**',r=>r.fulfill({status:failProfiles?503:200,contentType:'application/json',body:JSON.stringify(failProfiles?{error:'Catalog unavailable'}:{profiles:['Standard','Market','Student'].map((name,i)=>({id:i+1,name,description:['Everyday access','Short visits','Campus access'][i],rate_ids:[1,2,3,4],revision:1})),rates,machines:[{id:1,name:'Main station'},{id:2,name:'Market'},{id:3,name:'Campus'}],assignments:[{machine_id:1,profile_id:1,revision:1,state:'applied'},{machine_id:2,profile_id:2,revision:1,state:'modified'}]})}));
   await p.evaluate(()=>switchTab('stations'));await p.locator('#stationsTab [data-section-key=trace]').click();await p.waitForFunction(()=>$('coinTraceBody').rows.length===25);
   for(const id of ['coinTraceSearch','coinTraceStatus','coinTraceStation','coinTraceRefresh'])assert(await p.locator('#'+id).isVisible(),id+' must be reachable');
   assert.equal(await p.locator('#coinTracePanel .ks2-table-foot').count(),1);assert.equal(await p.locator('#coinTracePanel .ks-table-foot').count(),0);
   await p.waitForFunction(()=>$('ks2Stats-stations').textContent.includes('146'));assert.match(await p.locator('#ks2Stats-stations').innerText(),/Completed/);assert.match(await p.locator('#ks2Stats-stations').innerText(),/146/);assert.match(await p.locator('#ks2Stats-stations').innerText(),/28/);
   assert.equal(await p.locator('#coinTraceBody tr').first().locator('td').nth(4).textContent(),'—');
   const table=p.locator('#coinTraceBody').locator('..'),frame=p.locator('#coinTracePanel .table-wrap'),frozen=p.locator('#coinTraceBody tr').first().locator('.table-pin-name');
   await p.waitForTimeout(100);assert.match(await frozen.textContent(),/#162/);const initial=await frozen.boundingBox();await frame.evaluate(e=>e.scrollLeft=1e6);assert(Math.abs((await frozen.boundingBox()).x-initial.x)<1);await frame.evaluate(e=>e.scrollLeft=0);
   if([375,1440].includes(width))await p.screenshot({path:path.join(out,'trace-list-'+width+'.png')});
   await p.locator('#coinTraceNext').click();await p.waitForFunction(()=>$('coinTracePageNumber').textContent==='2');assert.match(await p.locator('#coinTraceBody tr').first().textContent(),/#137/);
   await p.locator('#coinTracePrevious').click();await p.waitForFunction(()=>$('coinTracePageNumber').textContent==='1');assert.match(await p.locator('#coinTraceBody tr').first().textContent(),/#162/);
   await p.locator('#coinTracePageSize').selectOption('50');await p.waitForFunction(()=>$('coinTraceBody').rows.length===50);assert.equal(requests.at(-1).searchParams.get('limit'),'50');
   await p.locator('#coinTraceStatus').selectOption('cancelled');await p.waitForFunction(()=>$('coinTraceBody').querySelectorAll('[data-coin-trace-id]').length===1);assert.match(await p.locator('#coinTraceBody').textContent(),/Cancelled/);
   await p.locator('#coinTraceStatus').selectOption('');await p.locator('#coinTraceStation').selectOption('2');await p.waitForFunction(()=>$('coinTraceBody').rows.length===21);assert.equal(requests.at(-1).searchParams.get('machine_id'),'2');
   await p.locator('#coinTraceSearch').fill('02:FA:00:00:00:04');await p.waitForFunction(()=>$('coinTraceBody').querySelectorAll('[data-coin-trace-id]').length===1);assert.match(await p.locator('#coinTraceBody').textContent(),/#158/);
   failTrace=true;await p.locator('#coinTraceSearch').fill('missing');await p.locator('#coinTraceMessage').getByText('Trace unavailable').waitFor();assert.match(await p.locator('#coinTraceBody').textContent(),/Unable to load/);assert(!await p.locator('#coinTraceNext').isEnabled());
   failTrace=false;await p.locator('#coinTraceRefresh').click();await p.locator('#coinTraceBody').getByText('No matching coin sessions.').waitFor();
   await p.evaluate(()=>switchTab('rates'));await p.locator('#ratesTab [data-section-key=profiles]').click();await p.locator('#rateProfilesList .ks-profile-card').nth(2).waitFor();
   // Profile cards render before the layout's scheduled summary refresh.
   await p.waitForFunction(()=>$('ks2ProfileMeta')?.textContent.includes('3 profiles · 3 stations'));
   assert.equal(await p.locator('#ks2Stats-rates').isVisible(),false);assert.match(await p.locator('#ks2ProfileMeta').textContent(),/3 profiles · 3 stations/);
   assert.equal(await p.locator('#rateProfilesList .ks-profile-card.assigned').count(),1);assert.equal(await p.locator('#rateProfilesList .ks-profile-card.needs-reapply').count(),1);
   assert.equal(await p.locator('#rateProfilesList .ks-profile-rates>div').evaluateAll(rows=>rows.every(r=>r.getBoundingClientRect().height<=36)),true,'Rate rows stay compact');
   if(width<768)assert.equal(await p.locator('#rateProfilesList .ks-icon').evaluateAll(es=>es.every(e=>{const r=e.getBoundingClientRect();return r.width>=44&&r.height>=44;})),true);
   assert(!await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth));if([375,1440].includes(width))await p.screenshot({path:path.join(out,'profiles-list-'+width+'.png')});
   await p.locator('[data-ks2=profile-select]').click();await p.getByRole('button',{name:'Student',exact:true}).click();await p.locator('#stationToolsDialog[open]').waitFor();assert.match(await p.locator('#stationToolsTitle').textContent(),/Apply Student/);await p.keyboard.press('Escape');
   failProfiles=true;await p.locator('#addRateProfile').click();await p.locator('#rateProfilesMessage').getByText('Catalog unavailable').waitFor();assert.equal(await p.locator('#stationToolsDialog[open]').count(),0,'Failed catalog load must not open a stale editor');
   assert.deepEqual(errors,[]);results.push({width,traceFilters:true,singlePager:true,measuredOnly:true,cursorNavigation:true,emptyAndFailure:true,frozenIdentity:true,profileCards:true,profileTouchTargets:true,profileSelector:true,catalogFailure:true});await p.close();
  }
  fs.writeFileSync(path.join(out,'station-layout-results.json'),JSON.stringify({pass:true,results},null,2));console.log(JSON.stringify({pass:true,widths:results.map(r=>r.width),traceAndProfiles:true}));
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
