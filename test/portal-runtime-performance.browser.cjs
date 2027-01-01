'use strict';
// Current controller source, built portal CSS, and fictional local HTTP APIs.
// The app script route intentionally reads public/app.js, so logic tests do not
// depend on a concurrently rebuilt/minified asset. Release suites also exercise
// the compiled portal. No deployed server, DB, coin station or payment exists.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
if(process.env.PORTAL_ASSET_BASE)throw Error('Runtime performance tests require isolated local assets.');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {fixture:baseFixture}=require('./portal-template-copies.browser.cjs');
const out=process.env.QA_OUTPUT||path.join(os.tmpdir(),'kingsos-portal-runtime-performance'),publicDir=path.resolve(__dirname,'../public');
const clone=value=>JSON.parse(JSON.stringify(value));
function gate(){let release,started,ready=false;return {wait:new Promise(r=>release=r),began:new Promise(r=>started=r),get ready(){return ready;},release:()=>release(),started:()=>{ready=true;started();}};}
async function eventually(read,message){const end=Date.now()+12000;let error;while(Date.now()<end){try{const value=await read();if(value)return value;}catch(e){error=e;}await new Promise(r=>setTimeout(r,25));}throw Error(message+(error?': '+error.message:''));}
const snapshot=page=>page.evaluate(()=>KingsOSDesignCore.getState());
async function hidden(page,value){await page.evaluate(value=>{if(value)Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'});else delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'));},value);}
async function foreground(page){await hidden(page,true);await hidden(page,false);}
async function fixture(browser,options={}){
 const f=await baseFixture(browser);f.reads=[];f.posts=[];f.pending=[];f.readReplies=[];f.serverAccess={status:options.status||'active',remaining_seconds:options.seconds??9000};f.postAccess={status:'active',remaining_seconds:7200};f.postGate=null;f.paymentGate=options.payment?gate():null;
 const loyalty={enabled:true,points:100,rewards:[{id:'r1',name:'Fictional reward',points:20,duration_seconds:7200}]};
 await f.context.addInitScript(({ignoreAbort,noAbort})=>{
  if(noAbort)window.AbortController=undefined;
  const native=window.fetch.bind(window);window.__accessParsed=0;window.__accessAborted=0;
  window.fetch=(url,init={})=>{
   if(String(url)!=='/api/public/access')return native(url,init);
   init.signal?.addEventListener('abort',()=>window.__accessAborted++);
   const request=ignoreAbort?{...init,signal:undefined}:init;
   return native(url,request).then(response=>{const read=response.json.bind(response);response.json=()=>read().then(value=>{window.__accessParsed++;return value;});return response;});
  };
 },{ignoreAbort:!!options.ignoreAbort,noAbort:!!options.noAbort});
 await f.context.route('**/assets/portal-dist/portal-app.*.js',route=>route.fulfill({path:path.join(publicDir,'app.js'),contentType:'text/javascript'}));
 await f.context.route('**/api/public/context',route=>route.fulfill({json:{settings:{portal_theme:'lite'},access:clone(f.serverAccess),device_key:'FICTIONAL',identity_id:'FICTIONAL',machines:[{id:1,name:'Fictional station',online:true}],selected_machine_id:1,rates:[{id:1,name:'Fictional hour',price_centavos:500,duration_seconds:3600}],payments:{enabled:false},loyalty:clone(loyalty)}}));
 await f.context.route('**/api/public/loyalty',route=>route.fulfill({json:clone(loyalty)}));
 await f.context.route('**/api/public/access',async route=>{
  const row=f.readReplies.shift()||{value:clone(f.serverAccess)},index=f.reads.length;f.reads.push({index});
  if(row.gate){row.gate.started();await row.gate.wait;}
  await route.fulfill({json:row.value}).catch(()=>{});
 });
 const post=async(route,kind)=>{f.posts.push({kind});const access=clone(f.postAccess),held=f.postGate;f.postGate=null;if(held){held.started();await held.wait;}f.serverAccess=access;const value=kind==='pause'||kind==='resume'?access:{access,...(kind==='reward'?{points:80,credited_seconds:7200,points_spent:20}:{})};await route.fulfill({json:value}).catch(()=>{});};
 await f.context.route('**/api/public/vouchers/redeem',route=>post(route,'voucher'));
 await f.context.route('**/api/public/access/pause',route=>post(route,'pause'));
 await f.context.route('**/api/public/access/resume',route=>post(route,'resume'));
 await f.context.route('**/api/public/loyalty/redeem',route=>post(route,'reward'));
 await f.context.route('**/api/public/sessions/1/complete',route=>post(route,'coin'));
 await f.context.route('**/api/public/sessions/1/cancel',route=>post(route,'cancel'));
 if(options.payment)await f.context.route('**/api/public/payments/orders/*',async route=>{f.paymentGate.started();await f.paymentGate.wait;await route.fulfill({json:{order:{status:options.payment,...(options.payment==='fulfilled'?{voucher_code:'GOOD-FIXTURE'}:{})}}}).catch(()=>{});});
 await f.page.clock.install();
 f.holdRead=value=>{const held=gate();f.pending.push(held);f.readReplies.push({value:clone(value),gate:held});return held;};
 f.openCurrent=()=>f.open('lite','native',{width:390,height:844},{status:options.status||'active'});
 const close=f.close;f.close=async()=>{for(const held of f.pending)held.release();f.postGate?.release();f.paymentGate?.release();await close();};
 return f;
}
async function clean(f){assert.deepEqual(f.errors,[]);assert.deepEqual(f.external,[]);assert.deepEqual(f.missing,[]);}

async function clockAndDOM(browser){const f=await fixture(browser);try{
 await f.openCurrent();const before=await snapshot(f.page),date=await f.page.evaluate(()=>Date.now());await f.page.clock.fastForward(60000);const after=await snapshot(f.page);assert(before.remainingSeconds-after.remainingSeconds>=59&&before.remainingSeconds-after.remainingSeconds<=61,'One throttled callback must consume actual elapsed time');
 await f.page.evaluate(()=>{window.__mutations=[];new MutationObserver(rows=>window.__mutations.push(...rows.map(row=>({id:row.target.id||row.target.parentElement?.id||'',type:row.type,attribute:row.attributeName})))).observe(document.body,{subtree:true,childList:true,attributes:true,characterData:true});});
 await f.page.clock.runFor(3000);const changes=await f.page.evaluate(()=>window.__mutations);assert(changes.length<=8);assert(changes.every(row=>row.id==='remainingTime'),'Ordinary ticks update only the timer');
 const driftBefore=await snapshot(f.page),now=await f.page.evaluate(()=>Date.now());await f.page.clock.setSystemTime(new Date(now-300000));await f.page.clock.runFor(5000);const driftAfter=await snapshot(f.page);assert(driftBefore.remainingSeconds-driftAfter.remainingSeconds>=4&&driftBefore.remainingSeconds-driftAfter.remainingSeconds<=6,'Backward system-clock adjustment cannot add paid time');
 const restoredTime=await f.page.evaluate(()=>Date.now());await f.page.clock.setSystemTime(new Date(restoredTime+60000));const jumped=await snapshot(f.page);await f.page.clock.setSystemTime(new Date(restoredTime));assert((await snapshot(f.page)).remainingSeconds<=jumped.remainingSeconds,'Forward-then-back clock changes cannot restore already displayed elapsed time');
 await clean(f);return {throttleElapsedMs:(await f.page.evaluate(()=>Date.now()))-date+300000,timerMutations:changes.length,ordinaryTickOnlyTimer:true,backwardClockNoGain:true};
}finally{await f.close();}}

async function visibility(browser){const f=await fixture(browser);try{
 await f.openCurrent();const before=await snapshot(f.page),oldText=await f.page.locator('#remainingTime').innerText();await hidden(f.page,true);await f.page.clock.fastForward(60000);assert.equal(await f.page.locator('#remainingTime').innerText(),oldText,'Hidden page does not repaint');assert.equal(f.reads.length,0);const asleep=await snapshot(f.page);assert(before.remainingSeconds-asleep.remainingSeconds>=59);
 f.serverAccess={status:'active',remaining_seconds:asleep.remainingSeconds};await hidden(f.page,false);await f.page.evaluate(()=>{document.dispatchEvent(new Event('visibilitychange'));document.dispatchEvent(new Event('visibilitychange'));});await eventually(()=>f.reads.length===1,'Foreground reconcile was not requested');await eventually(()=>f.page.evaluate(()=>window.__accessParsed===1),'Foreground reply did not settle');assert.equal(f.reads.length,1,'Duplicate visible events do not refetch');assert.notEqual(await f.page.locator('#remainingTime').innerText(),oldText);await clean(f);return {hiddenPaints:0,elapsedCatchup:true,foregroundRequests:1};
}finally{await f.close();}}

async function singleFlightAndDelay(browser){const f=await fixture(browser,{seconds:1});try{
 const held=f.holdRead({status:'active',remaining_seconds:100});await f.openCurrent();await f.page.clock.runFor(5000);await held.began;await new Promise(r=>setTimeout(r,100));assert.equal(f.reads.length,1,'Expired tick burst must share one access GET');held.release();await eventually(()=>f.page.evaluate(()=>window.__accessParsed===1),'Held reply did not parse');const value=await snapshot(f.page);assert(value.remainingSeconds<=96&&value.remainingSeconds>=93,'Delayed GET snapshot consumes request elapsed time');await clean(f);return {inflightAccessGETs:1,delayedGETRemaining:value.remainingSeconds};
}finally{await f.close();}}

async function foregroundFresh(browser){const f=await fixture(browser,{seconds:1,ignoreAbort:true});try{
 const held=f.holdRead({status:'none',remaining_seconds:0});await f.openCurrent();await f.page.clock.runFor(1000);await held.began;await hidden(f.page,true);f.serverAccess={status:'active',remaining_seconds:7200};await hidden(f.page,false);await eventually(()=>f.reads.length===2,'Foreground must not join a pre-hidden GET');await eventually(async()=>(await snapshot(f.page)).remainingSeconds>7000,'External credit was missed on foreground');held.release();await eventually(()=>f.page.evaluate(()=>window.__accessParsed===2),'Old foreground read did not settle');assert((await snapshot(f.page)).remainingSeconds>7000);await clean(f);return {newEpochRead:true,externalCreditVisible:true,oldReadIgnored:true};
}finally{await f.close();}}

async function paused(browser){const f=await fixture(browser,{status:'paused',seconds:180});try{
 await f.openCurrent();const before=await snapshot(f.page);await f.page.clock.fastForward(180000);const after=await snapshot(f.page);assert.equal(after.remainingSeconds,before.remainingSeconds);assert(after.paused);assert.equal(f.reads.length,0);assert.match(await f.page.locator('#pauseLabel').innerText(),/RESUME INTERNET/);await clean(f);return {pausedSecondsUnchanged:after.remainingSeconds};
}finally{await f.close();}}

async function staleAfterPost(browser,kind){const f=await fixture(browser,{ignoreAbort:true,status:kind==='resume'?'paused':'active'});try{
 await f.openCurrent();const held=f.holdRead({status:'none',remaining_seconds:0});await foreground(f.page);await held.began;
 if(kind==='pause'){f.postAccess={status:'paused',remaining_seconds:8888};await f.page.locator('#pauseButton').click();}
 else if(kind==='resume'){await f.page.locator('#pauseButton').click();}
 else if(kind==='voucher'){await f.page.locator('#voucherCode').fill('GOOD-FIXTURE');await f.page.locator('#redeemButton').click();}
 else if(kind==='reward'){await f.page.locator('#loyaltyBalance button').click();await f.page.locator('[data-reward-id="r1"]').click();}
 else {await f.page.locator('#coinButton').click();await f.page.locator('#coinModal.open').waitFor();await f.credit();await f.page.locator('#doneButton').isEnabled();if(kind==='cancel')await f.page.locator('#coinModal .modal-close').click();else await f.page.locator('#doneButton').click();}
 await eventually(()=>f.posts.some(row=>row.kind===kind),'Trusted POST did not occur');await eventually(async()=>{const value=await snapshot(f.page);return value.status===(kind==='pause'?'paused':'active')&&value.remainingSeconds>7000;},'Fresh POST snapshot did not apply');held.release();await eventually(()=>f.page.evaluate(()=>window.__accessParsed===1),'Unabortable old GET did not finish');const value=await snapshot(f.page);assert.equal(value.status,kind==='pause'?'paused':'active');assert(value.remainingSeconds>7000,'Old GET overwrote a fresh '+kind+' snapshot');await clean(f);return {kind,staleGETIgnored:true};
}finally{await f.close();}}

async function freshPostOnArrival(browser){const f=await fixture(browser,{status:'none',seconds:0});try{
 await f.openCurrent();f.postAccess={status:'active',remaining_seconds:3};const held=gate();f.postGate=held;f.pending.push(held);await f.page.locator('#voucherCode').fill('GOOD-FIXTURE');await f.page.locator('#redeemButton').click();await held.began;await f.page.clock.runFor(5000);held.release();await eventually(async()=>(await snapshot(f.page)).status==='active','Delayed POST did not apply');const value=await snapshot(f.page);assert.equal(value.remainingSeconds,3,'Fresh credit did not exist during server processing and must arrive unconsumed');await clean(f);return {postDelayMs:5000,newCreditSeconds:value.remainingSeconds};
}finally{await f.close();}}

async function terminalRefresh(browser,kind){const payment=kind==='payment'? 'redeemed':null,f=await fixture(browser,{ignoreAbort:true,payment});try{
 await f.openCurrent();const held=f.holdRead({status:'none',remaining_seconds:0});await foreground(f.page);await eventually(()=>held.ready,'Old GET did not start');f.serverAccess={status:'active',remaining_seconds:7200};
 if(payment){await f.page.evaluate(()=>{sessionStorage.setItem('vendo_pending_payment',JSON.stringify({orderId:'fixture-order',token:'fixture-payment-token'}));resumePaymentReturn();});await eventually(()=>f.paymentGate.ready,'Payment return lookup did not start');f.paymentGate.release();}else{await f.page.locator('#coinButton').click();await f.page.locator('#coinModal.open').waitFor();await f.page.evaluate(()=>window.__emitCoin({id:1,status:'completed',amount_centavos:500,credited_seconds:3600,seconds_left:0,slot_checked_at:Date.now()}));}
 await eventually(()=>f.reads.length===2,'Trusted terminal event must issue a new-epoch authoritative GET');await eventually(async()=>(await snapshot(f.page)).remainingSeconds>7000,'Terminal refresh did not load paid access');held.release();await eventually(()=>f.page.evaluate(()=>window.__accessParsed===2),'Late pre-credit GET did not parse');assert((await snapshot(f.page)).remainingSeconds>7000);await clean(f);return {kind,terminalReadFresh:true,oldReadIgnored:true};
}catch(error){fs.writeFileSync(path.join(out,'terminal-failure-'+kind+'.json'),JSON.stringify({kind,error:error.stack,reads:f.reads,posts:f.posts,errors:f.errors,core:await snapshot(f.page),debug:await f.page.evaluate(()=>({epoch:state.accessEpoch,readEpoch:state.accessRead?.epoch,sessionStatus:state.session?.status,sessionId:state.session?.id,streams:window.__coinStreams.map(s=>s.readyState),parsed:window.__accessParsed,notice:document.getElementById('portalNotice').textContent}))},null,2));throw error;}finally{await f.close();}}

async function timeout(browser){const f=await fixture(browser,{seconds:1});try{
 const held=f.holdRead({status:'none',remaining_seconds:0});await f.openCurrent();await f.page.clock.runFor(1000);await held.began;await f.page.clock.runFor(20000);await eventually(()=>f.page.evaluate(()=>window.__accessAborted>=1),'Own access read signal lost its20s deadline');await eventually(async()=>(await f.page.locator('#portalNotice').innerText()).includes('Response delayed'),'Current timeout must remain visible');held.release();await clean(f);return {ownSignalDeadline:true,currentErrorVisible:true};
}finally{await f.close();}}

async function noAbortTimeout(browser){const f=await fixture(browser,{seconds:1,noAbort:true});try{
 const held=f.holdRead({status:'none',remaining_seconds:0});await f.openCurrent();await f.page.clock.runFor(1000);await eventually(()=>held.ready,'Legacy held GET did not start');await f.page.clock.runFor(20000);await eventually(async()=>(await f.page.locator('#portalNotice').innerText()).includes('Response delayed'),'Legacy GET must time out without AbortController');f.serverAccess={status:'active',remaining_seconds:7200};await f.page.clock.runFor(1000);await eventually(()=>f.reads.length>=2,'Legacy timeout must release the marker for retry');await eventually(async()=>(await snapshot(f.page)).remainingSeconds>7000,'Legacy retry did not apply');held.release();await eventually(()=>f.page.evaluate(()=>window.__accessParsed===2),'Legacy late response did not finish');assert((await snapshot(f.page)).remainingSeconds>7000,'Legacy late response replaced a newer snapshot');await clean(f);return {deadlineWithoutAbort:true,retry:true,lateReplyIgnored:true};
}finally{await f.close();}}

async function run(){fs.mkdirSync(out,{recursive:true});const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{}),args:['--mute-audio']});try{
 const results={mode:'isolatedCurrentControllerAndFictionalHTTP',productionRequests:false,clock:await clockAndDOM(browser),visibility:await visibility(browser),foregroundFresh:await foregroundFresh(browser),singleFlight:await singleFlightAndDelay(browser),paused:await paused(browser),stalePosts:[],freshPost:await freshPostOnArrival(browser),terminal:[],timeout:await timeout(browser),noAbortTimeout:await noAbortTimeout(browser)};
 for(const kind of['voucher','pause','resume','coin','cancel','reward'])results.stalePosts.push(await staleAfterPost(browser,kind));
 for(const kind of['sse','payment'])results.terminal.push(await terminalRefresh(browser,kind));
 fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(results,null,2));console.log(JSON.stringify({pass:true,...results,out}));return results;
}finally{await browser.close();}}
if(require.main===module)run().catch(error=>{console.error(error.stack);process.exitCode=1;});
module.exports={run,terminalRefresh};
