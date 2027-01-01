'use strict';
// Isolated virtual-origin rehearsal. No server settings or physical coin device.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {createPortalAssets}=require('../tools/portal-assets');
const root=path.resolve(__dirname,'..'),publicDir=path.join(root,'public');
const themes=['mythic-arena','strike-zone','block-world','spike-protocol','ancient-clash','counter-ops'];
const legacy=['lite','neon','battle-royale','ad-showcase'];
const out=process.env.QA_OUTPUT||path.join(require('node:os').tmpdir(),'kingsos-game-themes');
const copy=value=>JSON.parse(JSON.stringify(value));
function assetOrigin(value){
 if(!value)return null;let url;try{url=new URL(value);}catch{throw Error('Invalid PORTAL_ASSET_BASE');}
 const allowed=url.protocol==='http:'&&(url.hostname==='172.16.20.11'&&url.port==='3080'||url.hostname==='127.0.0.1'&&Number(url.port)>0&&Number(url.port)<=65535);
 if(!allowed||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('PORTAL_ASSET_BASE permits only the approved server origin or an explicit loopback HTTP port');
 return url.origin;
}
const staticOrigin=assetOrigin(process.env.PORTAL_ASSET_BASE),mode=staticOrigin?'liveAssetsWithIsolatedCustomerAPI':'isolatedLocalAssets';

async function portalFixture(browser,theme,{offline=false,handshakeError=false}={}){
 const context=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce'}),page=await context.newPage();
 const errors=[],missing=[],external=[],calls=[];
 let access={status:'active',remaining_seconds:9000},session=null,sessionId=0,coinStartError=false,pauseError=false,voucherError=false;
 const settings={portal_theme:theme,brand_name:'Fictional fixture WiFi',portal_headline:'Ignored game headline',portal_tagline:'Ignored game tagline',portal_announcement:'',portal_banner_url:themes.includes(theme)?'/assets/portal-games/'+theme+'-banner.svg?v=1':'',portal_logo_url:''};
 const now=()=>new Date().toISOString();
 const sessionValue=()=>({...session,seconds_left:55});
 await context.addInitScript(()=>{window.__coinStreams=[];window.EventSource=class{constructor(url){this.url=url;this.readyState=1;window.__coinStreams.push(this);}close(){this.readyState=2;} };window.__emitCoin=value=>{for(const stream of window.__coinStreams)if(stream.readyState===1)stream.onmessage?.({data:JSON.stringify(value)});};});
 page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url()),method=request.method();
  if(url.origin!=='http://portal.test'){external.push(url.origin);return route.abort();}
  if(url.pathname.startsWith('/api/')){
   calls.push({path:url.pathname,method});let value={},status=200;
   if(url.pathname==='/api/public/context'){
    if(handshakeError){status=503;value={error:'Fictional handshake unavailable'};}
    else value={settings,access:copy(access),device_key:'fixture-device-key',identity_id:'fixture-identity',client_mac:'02:00:00:00:00:01',client_ip:'10.20.0.10',selected_machine_id:offline?null:1,machines:offline?[]:[{id:1,name:'Fictional station',online:true}],rates:[{id:1,name:'One hour',price_centavos:500,duration_seconds:3600,rate_limit:'5M/5M'}],payments:{enabled:false},campaigns:[],loyalty:{enabled:false,points:0}};
   }else if(url.pathname==='/api/public/branding')value=settings;
   else if(url.pathname==='/api/public/access')value=copy(access);
   else if(url.pathname==='/api/public/loyalty')value={enabled:false,points:0};
   else if(url.pathname==='/api/public/access/pause'||url.pathname==='/api/public/access/resume'){
    if(pauseError){pauseError=false;status=503;value={error:'Fictional temporary pause error'};}
    else{access={...access,status:url.pathname.endsWith('/pause')?'paused':'active'};value=copy(access);}
   }else if(url.pathname==='/api/public/sessions'&&method==='POST'){
    assert.deepEqual(request.postDataJSON(),{machine_id:1});
    if(coinStartError){coinStartError=false;status=503;value={error:'Fictional temporary slot error'};}
    else{session={id:++sessionId,token:'fixture-session-token',status:'open',amount_centavos:0,credited_seconds:0,slot_ready:true,slot_state:'ready',slot_checked_at:Date.now()};value=sessionValue();}
   }else if(/^\/api\/public\/sessions\/\d+$/.test(url.pathname)){
    assert.equal(request.headers().authorization,'Bearer fixture-session-token');value=sessionValue();
   }else if(/\/sessions\/\d+\/complete$/.test(url.pathname)){
    assert.equal(request.headers().authorization,'Bearer fixture-session-token');access={status:'active',remaining_seconds:9000+session.credited_seconds};session.status='completed';value={access:copy(access),session:sessionValue()};
   }else if(/\/sessions\/\d+\/cancel$/.test(url.pathname)){
    assert.equal(request.headers().authorization,'Bearer fixture-session-token');
    session.status='cancelled';value={access:copy(access),session:sessionValue()};
   }else if(url.pathname==='/api/public/vouchers/redeem'){
    assert.match(request.postDataJSON().code,/^(?:BAD|GOOD)-FIXTURE$/);
    if(voucherError){voucherError=false;status=400;value={error:'Fictional invalid voucher'};}
    else{access={status:'active',remaining_seconds:12600};value={access:copy(access)};}
   }else throw Error('Unexpected fixture API '+method+' '+url.pathname);
   return route.fulfill({status,contentType:'application/json',body:JSON.stringify(value)});
  }
  if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:createPortalAssets(publicDir).render(fs.readFileSync(path.join(publicDir,'portal.html'),'utf8'),theme)});
  // Optional static-delivery proof only. Every customer API above remains fake;
  // no credentials, browser cookies, redirects, config or physical devices.
  if(staticOrigin&&url.pathname.startsWith('/assets/')){
   const target=new URL(url.pathname+url.search,staticOrigin);
   if(target.origin!==staticOrigin||!target.pathname.startsWith('/assets/'))throw Error('Static asset path escaped its approved origin');
   const response=await fetch(target,{redirect:'error',signal:AbortSignal.timeout(10000),headers:{'Accept-Encoding':'identity'}});
   if(response.status!==200)missing.push(url.pathname);
   if(Number(response.headers.get('content-length'))>8*1024*1024)throw Error('Static asset exceeds fixture limit');
   const body=Buffer.from(await response.arrayBuffer());if(body.length>8*1024*1024)throw Error('Static asset exceeds fixture limit');
   return route.fulfill({status:response.status,contentType:response.headers.get('content-type')||'application/octet-stream',body});
  }
  const file=path.resolve(publicDir,url.pathname.replace(/^\/assets\//,''));
  if(!file.startsWith(publicDir+path.sep)||!fs.existsSync(file)){missing.push(url.pathname);return route.fulfill({status:404,body:''});}
  return route.fulfill({path:file});
 });
 await page.goto('http://portal.test/',{waitUntil:'networkidle'});
 await page.waitForFunction(()=>document.body.dataset.accessState!=='checking'&&!document.getElementById('connectionStatus').textContent.includes('Finding'));
 await page.evaluate(()=>document.fonts.ready);
 return {page,context,errors,missing,external,calls,settings,
  async credit(){assert(session);session={...session,amount_centavos:500,credited_seconds:3600,slot_checked_at:Date.now()};await page.evaluate(value=>window.__emitCoin(value),sessionValue());},
  failStart(){coinStartError=true;},failPause(){pauseError=true;},failVoucher(){voucherError=true;}};
}

async function geometry(page,{portrait=true}={}){
 const value=await page.evaluate(()=>{
  const rect=selector=>{const e=document.querySelector(selector),r=e.getBoundingClientRect(),s=getComputedStyle(e.querySelector('strong')||e);return{x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height,display:s.display,visibility:s.visibility,font:Number.parseFloat(s.fontSize),weight:Number(s.fontWeight),shadow:s.textShadow,text:e.innerText};};
  const controls=['#coinButton','#pauseButton','#ratesButton','#voucherCode','#redeemButton','.portal-footer'];
  const result=Object.fromEntries(controls.map(selector=>[selector,rect(selector)]));
  result.card=rect('.portal-card');result.banner=rect('#portalBanner');result.clock=rect('#remainingTime');result.status=rect('#connectionStatus');
  result.status.color=getComputedStyle(document.getElementById('connectionStatus')).color;
  result.width=innerWidth;result.height=innerHeight;result.documentWidth=document.documentElement.scrollWidth;result.documentHeight=document.documentElement.scrollHeight;
  result.domOrder=Boolean(document.getElementById('coinButton').compareDocumentPosition(document.getElementById('pauseButton'))&Node.DOCUMENT_POSITION_FOLLOWING)&&Boolean(document.getElementById('pauseButton').compareDocumentPosition(document.getElementById('ratesButton'))&Node.DOCUMENT_POSITION_FOLLOWING);
  const art=document.getElementById('portalBannerImage');result.artLoaded=art.complete&&art.naturalWidth>0;result.artFilter=getComputedStyle(art).filter;result.artZ=Number(getComputedStyle(art).zIndex)||0;
  result.overlay=[...document.querySelectorAll('#portalBanner .promo-shade,#portalBanner .portal-hero')].flatMap(e=>[null,'::before','::after'].map(pseudo=>{const style=getComputedStyle(e,pseudo);return{class:e.className,pseudo,content:style.content,display:style.display,opacity:Number(style.opacity),z:Number(style.zIndex)||0,background:style.backgroundImage,color:style.backgroundColor};}));
  return result;
 });
 assert(value.documentWidth<=value.width+1,'horizontal document overflow');
 for(const selector of ['#coinButton','#pauseButton','#ratesButton','#voucherCode','#redeemButton']){
  const box=value[selector];assert(box.width>=44&&box.height>=44,selector+' touch target');
  assert(box.x>=-1&&box.right<=value.width+1,selector+' horizontally clipped');
  if(portrait)assert(box.y>=0&&box.bottom<=value.height+1,selector+' outside portrait viewport');
 }
 assert(value['#coinButton'].bottom<=value['#pauseButton'].y+2,'PAUSE must follow INSERT COIN');
 assert(value['#pauseButton'].bottom<=value['#ratesButton'].y+2,'WIFI RATES must follow PAUSE');
 assert(value.domOrder,'keyboard/DOM order must match visible coin/pause/rates order');
 assert.equal(value['#coinButton'].text.trim(),'INSERT COIN');assert.equal(value['#pauseButton'].text.trim(),'PAUSE');assert.equal(value['#ratesButton'].text.trim(),'WIFI RATES');
 assert(value['#coinButton'].weight>=700&&value['#coinButton'].font>=20,'prominent bold coin control');
 if(value.width<=767){
  assert(value['#coinButton'].height<=54&&value['#coinButton'].font<=24,'phone coin control stays compact');
  for(const selector of ['#pauseButton','#ratesButton','#voucherCode','#redeemButton'])assert(value[selector].height<=46,selector+' phone row stays compact');
 }
 assert(value.clock.font>=20&&/^\d+d \d+h \d+m \d+s$/.test(value.clock.text),'compact readable clock');
 assert(value.status.weight>=700,'connected status bold');const rgb=value.status.color.match(/[\d.]+/g).map(Number);assert(rgb[1]>rgb[0]*1.2&&rgb[1]>rgb[2]*1.2,'connected status green');
 assert.equal(value.status.text,'CONNECTED');assert(value.artLoaded,'banner image missing');
 assert.equal(value.artFilter,'none','banner must retain approved unfiltered artwork');
 for(const overlay of value.overlay){
  if(overlay.display==='none'||overlay.opacity===0||overlay.pseudo&&['none','normal'].includes(overlay.content))continue;
  if(overlay.class==='portal-hero'&&overlay.pseudo&&overlay.z<value.artZ)continue;
  if(overlay.class==='promo-shade'||overlay.pseudo){assert.equal(overlay.background,'none','unexpected banner overlay');assert.match(overlay.color,/rgba\([^,]+,[^,]+,[^,]+, 0\)/,'unexpected opaque banner shade');}
 }
 assert.match(value['.portal-footer'].text,/Powered by KingsOS/);
 if(portrait){assert(value.documentHeight<=value.height+1,'portrait requires vertical scrolling');assert(value['.portal-footer'].bottom<=value.height+1,'footer below screen');}
 if(value.width>=1000){assert(value.card.width<=520,'old desktop split layout remains');assert(Math.abs(value.card.x+value.card.width/2-value.width/2)<3,'desktop card not centered');}
 return value;
}

async function axe(page,selector){
 const source=process.env.AXE_CORE_PATH||require.resolve('axe-core/axe.min.js');
 if(!fs.existsSync(source))throw Error('AXE_CORE_PATH must point to a local axe.min.js');
 if(!await page.evaluate(()=>Boolean(window.axe)))await page.addScriptTag({path:source});
 const result=await page.evaluate(async selector=>{const r=await window.axe.run(document.querySelector(selector),{runOnly:{type:'tag',values:['wcag2a','wcag2aa']}});return r.violations.filter(v=>['serious','critical'].includes(v.impact)).map(v=>({id:v.id,impact:v.impact,targets:v.nodes.map(n=>n.target)}));},selector);
 assert.deepEqual(result,[],selector+' serious/critical accessibility violations');return result;
}

async function paint(page,preview=false){return page.evaluate(preview=>{
 const root=document.querySelector(preview?'#portalEditorPreview':'.portal-page'),card=root.querySelector('.portal-card'),coin=root.querySelector(preview?'#previewCoinButton':'#coinButton'),pause=root.querySelector(preview?'.preview-pause':'#pauseButton'),rates=root.querySelector('.rates-cta');
 const read=element=>{const s=getComputedStyle(element);return{background:s.backgroundColor,image:s.backgroundImage.replace(/http:\/\/[^/]+/g,''),color:s.color};};
 const label=element=>{const c=getComputedStyle(element),s=getComputedStyle(element.querySelector('strong')||element);return{align:c.textAlign,justify:c.justifyContent,font:s.fontFamily.split(',')[0],size:s.fontSize,weight:s.fontWeight,shadow:s.textShadow};};
 const art=getComputedStyle(root.querySelector(preview?'#previewBanner':'#portalBannerImage'));
 return{card:read(card),frame:getComputedStyle(card).borderImageSource.replace(/http:\/\/[^/]+/g,''),coin:read(coin),pause:read(pause),rates:read(rates),voucher:read(root.querySelector('.voucher-row input')),redeem:read(root.querySelector('.voucher-row .button')),timer:read(root.querySelector('.game-time-card')),coinLabel:label(coin),pauseLabel:label(pause),ratesLabel:label(rates),timerLabel:label(root.querySelector(preview?'#previewCreditLabel':'#creditLabel')),shadeDisplay:getComputedStyle(root.querySelector('.promo-shade')).display,art:{filter:art.filter,position:art.objectPosition}};
},preview);}

async function exercise(fixture,theme){
 const {page}=fixture;
 await page.setViewportSize({width:390,height:844});
 await page.locator('#pauseButton').click();await page.waitForFunction(()=>document.body.dataset.accessState==='paused');
 assert.match(await page.locator('#pauseButton').innerText(),/RESUME/);await page.locator('#pauseButton').click();await page.waitForFunction(()=>document.body.dataset.accessState==='active');
 await page.locator('#ratesButton').click();await page.locator('#ratesModal.open').waitFor();
 assert.equal(await page.locator('#ratesModal').getAttribute('aria-hidden'),'false');assert.match(await page.locator('#ratesList').innerText(),/One hour/);await axe(page,'#ratesModal');
 await page.keyboard.press('Escape');await page.locator('#ratesModal.open').waitFor({state:'detached'});assert.equal(await page.evaluate(()=>document.activeElement.id),'ratesButton');
 fixture.failStart();await page.locator('#coinButton').click();await page.getByText('Fictional temporary slot error',{exact:true}).waitFor();assert.equal(await page.locator('#coinButton').isEnabled(),true);
 await page.locator('#coinButton').click();await page.locator('#coinModal.open').waitFor();assert.equal(await page.locator('#doneButton').isDisabled(),true);
 await fixture.credit();await page.waitForFunction(()=>document.getElementById('coinAmount').textContent.includes('5.00'));
 assert.match(await page.locator('#coinCredit').innerText(),/01h 00m 00s/);assert.equal(await page.locator('#doneButton').isEnabled(),true);
 await axe(page,'#coinModal');await page.screenshot({path:path.join(out,theme+'-coin-modal.png')});
 await page.locator('#doneButton').focus();await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'Cancel coin session');
 await page.locator('#doneButton').click();await page.locator('#coinModal.open').waitFor({state:'detached'});assert.equal(await page.locator('#coinButton').isEnabled(),true);
 await page.locator('#coinButton').click();await page.locator('#coinModal.open').waitFor();await page.keyboard.press('Escape');await page.locator('#coinModal.open').waitFor({state:'detached'});assert.equal(await page.locator('#coinButton').isEnabled(),true);
 fixture.failVoucher();await page.locator('#voucherCode').fill('BAD-FIXTURE');await page.locator('#redeemButton').click();await page.waitForFunction(()=>document.getElementById('voucherCode').getAttribute('aria-invalid')==='true');assert.equal(await page.locator('#redeemButton').isEnabled(),true);
 await page.locator('#voucherToastClose').click();await page.locator('#voucherCode').fill('GOOD-FIXTURE');await page.locator('#redeemButton').click();await page.waitForFunction(()=>document.getElementById('voucherCode').value==='');assert.equal(await page.locator('#redeemButton').innerText(),'REDEEM');assert.equal(await page.locator('#redeemButton').isEnabled(),true);
 assert.equal(await page.locator('#voucherCode').getAttribute('aria-invalid'),'false');await page.locator('#voucherToastClose').click();
 assert.equal(fixture.calls.filter(call=>call.path==='/api/public/context').length,1,'no duplicate startup handshake');
 assert.deepEqual(fixture.errors,[]);assert.deepEqual(fixture.missing,[]);assert.deepEqual(fixture.external,[]);
}

// Optimized customer art and the editor's original standalone SVG select the
// same immutable view. Pixel/geometry equivalence is covered independently by
// portal-art-performance; keep every other preview paint comparison strict.
function comparableFrame(value,theme){
 const media=JSON.parse(fs.readFileSync(path.join(publicDir,'portal-dist/manifest.json'),'utf8')).media;
 const allowed=['url("/assets/portal-games/'+theme+'-frame.svg?v=1")'];
 if(media?.games?.[theme]?.frame)allowed.push('url("'+media.games[theme].frame+'")');
 assert(allowed.includes(value.frame),'Unexpected frame artwork '+value.frame);
 return {...value,frame:'verified-original-view:'+theme};
}
async function adminPreviews(browser,paints){
 const context=await browser.newContext({reducedMotion:'reduce'}),page=await context.newPage(),errors=[],writes=[],missing=[];
 page.on('pageerror',error=>errors.push(error.message));
 await require('./fixtures/admin-management.cjs')(page);
 await page.route('http://vendo.test/api/**',route=>{if(!['GET','HEAD'].includes(route.request().method()))writes.push(new URL(route.request().url()).pathname);return route.fulfill({contentType:'application/json',body:'[]'});});
 page.on('response',response=>{if(response.status()>=400&&response.url().includes('/assets/'))missing.push(new URL(response.url()).pathname);});
 await page.evaluate(()=>{switchTab('system');renderPortalEditor({portal_theme:'battle-royale',portal_announcement:'',timezone:'Asia/Manila'});});
 await page.locator('#systemTab [data-section-key="portal"]').click();
 const previewChecks=[];
 for(const [width,height]of [[1440,900],[768,1024],[390,844],[320,568]]){await page.setViewportSize({width,height});for(const theme of themes){
  const radio=page.locator('[name=portal_theme][value="'+theme+'"]');assert.equal(await radio.count(),1);await radio.check();
  await page.waitForFunction(theme=>document.getElementById('portalEditorPreview').classList.contains('portal-theme-'+theme),theme);
  await page.waitForFunction(()=>document.getElementById('previewBanner').complete&&document.getElementById('previewBanner').naturalWidth>0);
  await page.evaluate(()=>document.fonts.ready);
  assert.equal(await page.locator('#portalEditorPreview').evaluate(element=>element.classList.contains('portal-game')),true);
  assert.equal(await page.locator('#previewBanner').getAttribute('src'),'/assets/portal-games/'+theme+'-banner.svg?v=1');
  assert.equal(await page.locator('#previewCoinButton').innerText(),'INSERT COIN');assert.equal(await page.locator('#portalEditorPreview .preview-pause').innerText(),'PAUSE');assert.equal(await page.locator('#portalEditorPreview .rates-cta').innerText(),'WIFI RATES');
  assert.match(await page.locator('#previewGameFooter').innerText(),/Powered by KingsOS/);
  let expectedPaint=comparableFrame(paints[theme],theme);if(width!==1440){const customer=await portalFixture(browser,theme);try{await customer.page.setViewportSize({width,height});expectedPaint=comparableFrame(await paint(customer.page),theme);}finally{await customer.context.close();}}
  let actualPaint;for(let attempt=0;attempt<30;attempt++){actualPaint=comparableFrame(await paint(page,true),theme);if(JSON.stringify(actualPaint)===JSON.stringify(expectedPaint))break;await page.waitForTimeout(50);}
  const previewScale=await page.locator('#portalEditorPreview').evaluate(e=>Number.parseFloat(getComputedStyle(e).getPropertyValue('--preview-scale'))||1),ratesLabel=await page.locator('#portalEditorPreview .rates-cta .action-copy strong').boundingBox(),ratesCopy=await page.locator('#portalEditorPreview .rates-cta .action-copy').boundingBox();
  assert(ratesLabel&&ratesLabel.width>=80*previewScale&&ratesLabel.height>=16*previewScale&&ratesCopy&&ratesCopy.width>=80*previewScale&&ratesCopy.height>=16*previewScale,theme+' preview WIFI RATES text must be visibly rendered, not clipped to a hidden label');
  const layout=await page.locator('#portalEditorPreview').evaluate(root=>{const card=root.querySelector('.portal-card').getBoundingClientRect(),box=e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,height:r.height};};return {card:box(root.querySelector('.portal-card')),actionsPosition:getComputedStyle(root.querySelector('.portal-actions')).position,heroHeight:root.querySelector('.portal-hero').getBoundingClientRect().height,controls:[...root.querySelectorAll('#previewCoinButton,.preview-pause,.rates-cta,.voucher-row,.portal-footer')].map(box)};});
  assert.notEqual(layout.actionsPosition,'fixed','preview controls must not attach to viewport');assert(layout.heroHeight<=layout.card.height*.5,'preview artwork fits its card '+JSON.stringify({theme,width,layout}));
  for(const row of layout.controls){assert(row.x>=layout.card.x-1&&row.right<=layout.card.right+1,'preview row stays inside card width');assert(row.y>=layout.card.y&&row.bottom<=layout.card.bottom+1,'preview row stays inside card height');}
  if(width<=767){assert(layout.controls[0].height<=54,'compact preview coin');assert(layout.card.height<=height+1,'phone preview fits viewport height');}
  await page.locator('#portalEditorPreview').screenshot({path:path.join(out,theme+'-admin-preview-'+width+'.png')});
  if(JSON.stringify(actualPaint)!==JSON.stringify(expectedPaint))fs.writeFileSync(path.join(out,'preview-paint-failure.json'),JSON.stringify({theme,width,actual:actualPaint,expected:expectedPaint},null,2));
  assert.deepEqual(actualPaint,expectedPaint,theme+' preview must use the customer portal paint/frame');previewChecks.push({theme,width,height});
 }}
 assert.deepEqual(writes,[],'theme selection must not save');assert.deepEqual(missing,[]);assert.deepEqual(errors,[]);await context.close();return{themes:6,viewports:4,checks:previewChecks.length,noSaveOnSelect:true};
}

async function run(){
 fs.mkdirSync(out,{recursive:true});
 console.log(JSON.stringify({phase:'start',mode,staticAssetOrigin:staticOrigin,customerAPI:'isolated fictional fixture; no physical service proof'}));
 const browser=await chromium.launch({headless:true,args:['--mute-audio'],...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})}),checks=[],paints={};
 try{
  for(const theme of themes){const f=await portalFixture(browser,theme);try{
   for(const [width,height]of [[320,568],[375,667],[390,844],[1440,900]]){
    await f.page.setViewportSize({width,height});await f.page.waitForTimeout(60);await geometry(f.page);await axe(f.page,'.portal-shell');
    if(width!==320)await f.page.screenshot({path:path.join(out,theme+'-'+width+'.png')});checks.push({theme,width,height,fit:true});
   }
   paints[theme]=await paint(f.page);await exercise(f,theme);
   await f.page.setViewportSize({width:667,height:375});await geometry(f.page,{portrait:false});await f.page.locator('#redeemButton').scrollIntoViewIfNeeded();const redeemBox=await f.page.locator('#redeemButton').boundingBox();assert(redeemBox.y>=0&&redeemBox.y+redeemBox.height<=375,'landscape redeem must scroll fully into view');
   await f.page.screenshot({path:path.join(out,theme+'-landscape.png')});
  }catch(error){await f.page.screenshot({path:path.join(out,theme+'-FAIL.png'),fullPage:true}).catch(()=>{});fs.writeFileSync(path.join(out,'failure.json'),JSON.stringify({mode,theme,error:error.message,checks},null,2));throw error;}finally{await f.context.close();}}
  for(const theme of legacy){const f=await portalFixture(browser,theme);try{assert.equal(await f.page.locator('body').evaluate(element=>element.classList.contains('portal-game')),false);await f.page.locator('#ratesButton').click();await f.page.locator('#ratesModal.open').waitFor();await f.page.keyboard.press('Escape');assert.deepEqual(f.errors,[]);assert.deepEqual(f.missing,[]);}finally{await f.context.close();}}
  const offline=await portalFixture(browser,'block-world',{offline:true});try{assert.equal(await offline.page.locator('#coinButton').isDisabled(),true);await offline.page.locator('#ratesButton').click();await offline.page.locator('#ratesModal.open').waitFor();assert.deepEqual(offline.errors,[]);}finally{await offline.context.close();}
  const handshake=await portalFixture(browser,'strike-zone',{handshakeError:true});try{await handshake.page.locator('body.portal-game').waitFor();assert.equal(await handshake.page.locator('#coinButton').isDisabled(),true);assert.match(await handshake.page.locator('#connectionStatus').innerText(),/DISCONNECTED/);assert.deepEqual(handshake.errors,[]);}finally{await handshake.context.close();}
  const admin=await adminPreviews(browser,paints);fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({pass:true,mode,staticAssetOrigin:staticOrigin,customerAPI:'isolated fictional fixture; no physical service proof',checks,admin},null,2));console.log(JSON.stringify({pass:true,mode,portraitChecks:checks.length,themes:6,legacy:4,admin,output:out}));
 }finally{await browser.close();}
}
if(require.main===module)run().catch(error=>{console.error(error);process.exitCode=1;});
module.exports={portalFixture,geometry,axe,paint,assetOrigin,themes,run};
