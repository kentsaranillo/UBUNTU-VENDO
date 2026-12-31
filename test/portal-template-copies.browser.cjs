'use strict';
// Actual compiled native portal and actual nested SDK/controller. All HTTP is
// served by an API fixture bound to an ephemeral 127.0.0.1 port; no deployed
// assets, administrator credentials, settings writes or coin device are used.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),crypto=require('node:crypto'),assert=require('node:assert/strict');
if(process.env.PORTAL_ASSET_BASE)throw Error('Template copy tests require isolated local assets; unset PORTAL_ASSET_BASE.');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {create:createTemplates}=require('../tools/portal-templates');
const {createPortalAssets}=require('../tools/portal-assets');
const {validateBindings,LIMITS}=require('../tools/portal-designs');
const root=path.resolve(__dirname,'..'),publicDir=path.join(root,'public');
const out=process.env.QA_OUTPUT||path.join(os.tmpdir(),'kingsos-portal-template-copies');
const parentPolicy="default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'";
const relayPolicy="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const presets={
 lite:['#000000','#ffffff',''],
 'battle-royale':['#ffa847','#70d5ff','/assets/portal-world-battle-royale-bright.webp?v=1'],
 neon:['#ff45d4','#39eaff','/assets/portal-world-neon.webp?v=1'],
 'ad-showcase':['#a4492c','#26634d','/assets/portal-ad-showcase-cafe.png?v=1'],
 'mythic-arena':['#ffda21','#87aeed'], 'strike-zone':['#ffee12','#8d9299'],
 'block-world':['#0756ef','#7acaff'], 'spike-protocol':['#ff4055','#849bb9'],
 'ancient-clash':['#ffb91b','#75958c'], 'counter-ops':['#ffad0a','#90a6c1']
};
const games=new Set(Object.keys(presets).slice(4));
for(const id of games)presets[id][2]='/assets/portal-games/'+id+'-banner.svg?v=1';
const brand={portal_theme:'block-world',portal_primary_color:presets['block-world'][0],portal_accent_color:presets['block-world'][1],portal_banner_url:presets['block-world'][2],portal_logo_url:'/assets/portal-lite-logo.svg',brand_name:'Fictional copy WiFi',portal_headline:'Fresh coffee. Fast WiFi.',portal_tagline:'A fictional local offer',portal_announcement:''};
const clone=value=>JSON.parse(JSON.stringify(value));
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const clockSeconds=text=>{const match=/^(\d+)d (\d+)h (\d+)m (\d+)s$/.exec(text||'');return match?Number(match[1])*86400+Number(match[2])*3600+Number(match[3])*60+Number(match[4]):NaN;};
const trackedAssets=()=>{const manifest=JSON.parse(fs.readFileSync(path.join(publicDir,'portal-dist/manifest.json'),'utf8'));return Object.fromEntries(['portal.html',...Object.values(manifest.styles).map(name=>'portal-dist/'+name)].map(file=>[file,hash(fs.readFileSync(path.join(publicDir,file)))]));};

async function fixture(browser){
 const assets=createPortalAssets(publicDir),factory=createTemplates({publicDir,branding:async()=>clone(brand)});
 const calls=[],external=[],missing=[],errors=[],messages=[];let theme='lite',mode='native',design=null,access,session,options={},origin;
 const settings=()=>({...brand,portal_theme:mode==='copy'?'custom-code':theme,...(mode==='native'?{portal_primary_color:presets[theme][0],portal_accent_color:presets[theme][1],portal_banner_url:presets[theme][2]}:{})});
 const contextDTO=()=>({settings:settings(),access:clone(access),device_key:'PRIVATE_FIXTURE_DEVICE_KEY',identity_id:'PRIVATE_FIXTURE_IDENTITY',client_mac:'02:00:00:00:00:01',client_ip:'10.20.0.10',selected_machine_id:options.optional?null:1,machines:[{id:1,name:'Fictional main station',online:true},...(options.optional?[{id:2,name:'Fictional second station',online:true}]:[])],rates:[{id:1,name:'One hour',price_centavos:500,duration_seconds:3600,rate_limit:'5M/5M'}],payments:{enabled:false},campaigns:[],loyalty:{enabled:!!options.optional,points:options.optional?50:0,rewards:options.optional?[{id:1,name:'Fictional one-hour reward',points:50,duration_seconds:3600}]:[]}});
 const value=()=>({...session,seconds_left:55});
 const send=(response,status,body,type='application/json',headers={})=>{response.writeHead(status,{'content-type':type,...headers});response.end(typeof body==='string'||Buffer.isBuffer(body)?body:JSON.stringify(body));};
 const server=http.createServer(async(request,response)=>{
  try{
   const url=new URL(request.url,origin),pathname=url.pathname;
   if(pathname.startsWith('/api/')){
    const chunks=[];for await(const chunk of request)chunks.push(chunk);const text=Buffer.concat(chunks).toString(),body=text?JSON.parse(text):null;
    calls.push({path:pathname,method:request.method,body});
    if(pathname==='/api/public/context')return send(response,200,contextDTO());
    if(pathname==='/api/public/branding')return send(response,200,settings());
    if(pathname==='/api/public/access')return send(response,200,access);
    if(pathname==='/api/public/loyalty')return send(response,200,contextDTO().loyalty);
    if(pathname==='/api/public/portal-design')return send(response,200,{design});
    if(pathname==='/api/public/access/pause'||pathname==='/api/public/access/resume'){access.status=pathname.endsWith('/pause')?'paused':'active';return send(response,200,access);}
    if(pathname==='/api/public/sessions'&&request.method==='POST'){assert.deepEqual(body,{machine_id:1});session={id:1,token:'PRIVATE_FIXTURE_SESSION_TOKEN',status:'open',amount_centavos:0,credited_seconds:0,slot_ready:true,slot_state:'ready',slot_checked_at:Date.now()};return send(response,200,value());}
    if(/^\/api\/public\/sessions\/1(?:\/complete|\/cancel)?$/.test(pathname)){
     assert.equal(request.headers.authorization,'Bearer PRIVATE_FIXTURE_SESSION_TOKEN');
     if(pathname.endsWith('/complete')){session.status='completed';access={status:'active',remaining_seconds:12600};return send(response,200,{session:value(),access});}
     if(pathname.endsWith('/cancel')){session.status='cancelled';return send(response,200,{session:value(),access});}
     return send(response,200,value());
    }
    if(pathname==='/api/public/vouchers/redeem'){assert.deepEqual(body,{code:'GOOD-FIXTURE'});access={status:'active',remaining_seconds:16200};return send(response,200,{access});}
    return send(response,500,{error:'Unexpected isolated API'});
   }
   if(pathname==='/')return send(response,200,assets.render(fs.readFileSync(path.join(publicDir,'portal.html'),'utf8'),mode==='copy'?'custom-code':theme),'text/html',{'content-security-policy':parentPolicy});
   let file;
   if(pathname==='/portal-code-preview')file=path.join(publicDir,'portal-code-preview.html');
   else if(pathname.startsWith('/assets/'))file=path.resolve(publicDir,pathname.slice('/assets/'.length));
   if(!file||!file.startsWith(publicDir+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){missing.push(pathname);return send(response,404,'');}
   const ext=path.extname(file),mime={'.html':'text/html','.css':'text/css','.js':'text/javascript','.svg':'image/svg+xml','.woff':'font/woff','.woff2':'font/woff2','.png':'image/png','.webp':'image/webp'}[ext]||'application/octet-stream';
   return send(response,200,fs.readFileSync(file),mime,{...(pathname==='/portal-code-preview'?{'content-security-policy':relayPolicy}:{}),...(['.woff','.woff2'].includes(ext)?{'access-control-allow-origin':'*'}:{})});
  }catch(error){errors.push(error.message);send(response,500,{error:'Isolated fixture failed'});}
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});origin='http://127.0.0.1:'+server.address().port;
 const context=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce'}),page=await context.newPage();
 await context.route('**/*',route=>{if(new URL(route.request().url()).origin!==origin){external.push(new URL(route.request().url()).origin);return route.abort();}return route.continue();});
 await context.addInitScript(()=>{window.__coinStreams=[];window.EventSource=class{constructor(){this.readyState=1;window.__coinStreams.push(this);}close(){this.readyState=2;}};window.__emitCoin=value=>{for(const stream of window.__coinStreams)if(stream.readyState===1)stream.onmessage?.({data:JSON.stringify(value)});};});
 page.on('pageerror',error=>errors.push(error.message));page.on('console',message=>messages.push(message.text()));
 return {page,context,calls,external,missing,errors,messages,factory,
  async open(id,kind,size,extra={}){theme=id;mode=kind;options=extra;access={status:extra.status||'active',remaining_seconds:9000};session=null;design=kind==='copy'?await factory.get(id):null;await page.setViewportSize(size);await page.goto(origin+'/',{waitUntil:'networkidle'});let frame=page;if(kind==='copy'){await page.locator('body.portal-custom-active').waitFor();const outer=await(await page.locator('#kingsosCustomPortal').elementHandle()).contentFrame();await outer.locator('iframe').waitFor();frame=await(await outer.locator('iframe').elementHandle()).contentFrame();await frame.waitForFunction(()=>KingsOS.getState()?.ready);}else await page.waitForFunction(()=>document.body.dataset.stationState==='online'&&!document.getElementById('connectionStatus').textContent.includes('Finding'));await frame.evaluate(()=>document.fonts.ready);await page.waitForTimeout(60);return frame;},
  async credit(){session={...session,amount_centavos:500,credited_seconds:3600,slot_checked_at:Date.now()};await page.evaluate(value=>window.__emitCoin(value),value());},
  async close(){await context.close();server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));}
 };
}

async function metrics(frame){return frame.evaluate(()=>{
 const result={width:innerWidth,height:innerHeight,documentWidth:document.documentElement.scrollWidth,documentHeight:document.documentElement.scrollHeight,classes:document.body.className,accessState:document.body.dataset.accessState};
 for(const id of ['portalMain','portalBanner','portalBannerImage','connectionStatus','creditLabel','remainingTime','coinButton','pauseButton','ratesButton','voucherCode','redeemButton','loyaltyBalance','portalNotice']){const el=document.getElementById(id),r=el.getBoundingClientRect(),style=getComputedStyle(el),label=el.querySelector('strong')||el;result[id]={x:r.x,y:r.y,width:r.width,height:r.height,bottom:r.bottom,right:r.right,visible:!!el.getClientRects().length&&style.visibility!=='hidden',text:el.innerText??el.textContent,color:style.color,background:style.backgroundColor,font:getComputedStyle(label).fontFamily,fontSize:getComputedStyle(label).fontSize,weight:getComputedStyle(label).fontWeight,src:el.getAttribute('src')||'',loaded:el.tagName!=='IMG'||el.complete&&el.naturalWidth>0};}
 result.pickerVisible=!!document.querySelector('#stationPicker:not(.hidden)');result.timerCard=!!document.querySelector('.game-time-card');result.noticeFlag=document.body.classList.contains('portal-has-notice');result.pauseLabel=document.getElementById('pauseLabel').textContent;result.expiryText=document.getElementById('expiryText').textContent;result.pauseDisabled=document.getElementById('pauseButton').disabled;result.styleVars=Object.fromEntries(['--portal-primary','--portal-accent','--brand','--brand-dark','--game-primary','--game-line'].map(key=>[key,getComputedStyle(document.body).getPropertyValue(key).trim()]));const reward=document.querySelector('.loyalty-redeem');result.reward=reward?.getClientRects().length?{background:getComputedStyle(reward).backgroundColor,color:getComputedStyle(reward).color,text:reward.textContent}:null;result.footer=(()=>{const e=document.querySelector('.portal-footer'),r=e.getBoundingClientRect();return{x:r.x,y:r.y,bottom:r.bottom,width:r.width,height:r.height};})();return result;
 });}

async function run(){
 fs.mkdirSync(out,{recursive:true});console.log(JSON.stringify({phase:'start',mode:'isolatedLoopbackNativeAndOpaqueTemplateCopies',physicalServiceProof:false}));
 const report={mode:'isolatedLoopbackNativeAndOpaqueTemplateCopies',physicalServiceProof:false,checks:[],failures:[],renders:[]};
 const check=(name,pass,details)=>{report.checks.push({name,pass:!!pass,...(details?{details}:{})});if(!pass)report.failures.push(name);};
 const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{}),args:['--mute-audio']});let f;
 try{
  const before=trackedAssets();f=await fixture(browser);const catalog=f.factory.list();check('catalog exposes exactly the ten known presets',catalog.length===10&&catalog.every(row=>Object.hasOwn(presets,row.id)));
  for(const {id}of catalog){
   const source=await f.factory.get(id);validateBindings(source.html);check(id+' bounded source uses SDK without legacy controller or private values',Buffer.byteLength(source.css)<=LIMITS.css&&Buffer.byteLength(source.html+source.css+source.js)<=LIMITS.total&&!/PRIVATE_FIXTURE|client_mac|client_ip|device_key|identity_id|<audio|id="(?:coinModal|ratesModal|rewardsModal)"|<script/i.test(source.html)&&!/(?:fetch\(|localStorage|sessionStorage)/.test(source.js));
   for(const size of [{width:320,height:568},{width:390,height:844},{width:1440,height:900}]){
    const nativeFrame=await f.open(id,'native',size),native=await metrics(nativeFrame);if(size.width!==320)await f.page.screenshot({path:path.join(out,id+'-native-'+size.width+'.png')});
    const author=await f.open(id,'copy',size),copy=await metrics(author);if(size.width!==320)await f.page.screenshot({path:path.join(out,id+'-copy-'+size.width+'.png')});
    const diffs=[];for(const key of ['portalBanner','connectionStatus','creditLabel','remainingTime','coinButton','pauseButton','ratesButton','voucherCode','redeemButton']){
     if(native[key].visible!==copy[key].visible)diffs.push({control:key,property:'visible',native:native[key].visible,copy:copy[key].visible});
     if(native[key].visible&&copy[key].visible)for(const property of ['x','y','width','height'])if(Math.abs(native[key][property]-copy[key][property])>2)diffs.push({control:key,property,native:native[key][property],copy:copy[key][property]});
    }
    const colors=['connectionStatus','coinButton','ratesButton','redeemButton'].flatMap(key=>['color','background'].filter(prop=>native[key][prop]!==copy[key][prop]).map(prop=>({control:key,property:prop,native:native[key][prop],copy:copy[key][prop]})));
    const row={theme:id,size,native,copy,diffs,colors};report.renders.push(row);
    check(id+' '+size.width+' copy matches native control geometry',!diffs.length,diffs);
    check(id+' '+size.width+' copy matches native control paint',!colors.length&&JSON.stringify(copy.reward)===JSON.stringify(native.reward)&&JSON.stringify(copy.styleVars)===JSON.stringify(native.styleVars),{controls:colors,nativeReward:native.reward,copyReward:copy.reward,nativeVars:native.styleVars,copyVars:copy.styleVars});
    // Native and copy are separate real loads. Permit at most two elapsed
    // countdown ticks while still requiring the exact compact clock format.
    check(id+' '+size.width+' source art/clock/status stay intact',copy.portalBannerImage.src===native.portalBannerImage.src&&(!native.portalBannerImage.src||copy.portalBannerImage.loaded)&&copy.connectionStatus.text===native.connectionStatus.text&&Math.abs(clockSeconds(copy.remainingTime.text)-clockSeconds(native.remainingTime.text))<=2&&copy.timerCard===native.timerCard&&copy.expiryText===native.expiryText);
    check(id+' '+size.width+' copy has no horizontal overflow or clipped controls',copy.documentWidth<=size.width+1&&['coinButton','pauseButton','ratesButton','voucherCode','redeemButton'].every(key=>copy[key].x>=-1&&copy[key].right<=size.width+1));
    if(games.has(id))check(id+' '+size.width+' copy portrait fits same viewport',copy.documentHeight<=size.height+1&&copy.footer.bottom<=size.height+1);
   }
   const author=await f.open(id,'copy',{width:390,height:844});const start=f.calls.length;
   const state=await author.evaluate(()=>KingsOS.getState());check(id+' public state omits credentials and customer identity',!/PRIVATE_FIXTURE|client_mac|client_ip|device_key|identity_id|authorization/i.test(JSON.stringify(state)));
   await author.locator('#ratesButton').click();await f.page.locator('#ratesModal.open').waitFor();await f.page.keyboard.press('Escape');await f.page.locator('#ratesModal.open').waitFor({state:'detached'});await f.page.waitForTimeout(350);
   await author.locator('#coinButton').click();await f.page.locator('#coinModal.open').waitFor();await f.credit();await author.waitForFunction(()=>KingsOS.getState()?.coinCreditSeconds===3600);await f.page.locator('#doneButton').click();await f.page.locator('#coinModal.open').waitFor({state:'detached'});await f.page.waitForTimeout(350);
   await author.locator('#pauseButton').click();await author.waitForFunction(()=>KingsOS.getState()?.paused);const paused=await author.locator('#pauseLabel').innerText();check(id+' paused control matches native RESUME INTERNET label',paused.trim()==='RESUME INTERNET',{actual:paused});await f.page.waitForTimeout(350);
   await author.locator('#pauseButton').click();await author.waitForFunction(()=>!KingsOS.getState()?.paused);await f.page.waitForTimeout(350);
   for(const method of ['click','Enter']){await author.locator('#voucherCode').fill('GOOD-FIXTURE');if(method==='click')await author.locator('#redeemButton').click();else await author.locator('#voucherCode').press('Enter');await author.waitForFunction(()=>document.getElementById('voucherCode').value==='');await f.page.waitForTimeout(350);}
   const writes=f.calls.slice(start).filter(row=>row.method==='POST');check(id+' actions route through trusted original APIs exactly once',writes.filter(row=>row.path==='/api/public/sessions').length===1&&writes.filter(row=>row.path.endsWith('/complete')).length===1&&writes.filter(row=>row.path==='/api/public/access/pause').length===1&&writes.filter(row=>row.path==='/api/public/access/resume').length===1&&writes.filter(row=>row.path==='/api/public/vouchers/redeem').length===2,{paths:writes.map(row=>row.path)});
   const optional=await f.open(id,'copy',{width:320,height:568},{optional:true}),optionalMetrics=await metrics(optional);check(id+' optional picker and rewards remain present',optionalMetrics.pickerVisible&&await optional.locator('#loyaltyBalance').isVisible());
   await optional.evaluate(()=>KingsOS.showRates());await f.page.locator('#ratesModal.open').waitFor();await f.page.keyboard.press('Escape');await f.page.waitForTimeout(350);await optional.evaluate(()=>KingsOS.redeemVoucher('GOOD-FIXTURE'));await optional.waitForFunction(()=>KingsOS.getState()?.notice);const afterNotice=await metrics(optional);check(id+' notice sets native responsive layout flag',afterNotice.noticeFlag,{notice:afterNotice.portalNotice.text,classes:afterNotice.classes});
   for(const status of ['paused','none']){const native=await metrics(await f.open(id,'native',{width:390,height:844},{status})),copy=await metrics(await f.open(id,'copy',{width:390,height:844},{status}));check(id+' '+status+' state/label/disabled presentation matches native',copy.connectionStatus.text===native.connectionStatus.text&&copy.connectionStatus.color===native.connectionStatus.color&&copy.pauseLabel===native.pauseLabel&&copy.pauseDisabled===native.pauseDisabled,{native:{status:native.connectionStatus.text,color:native.connectionStatus.color,pause:native.pauseLabel,disabled:native.pauseDisabled},copy:{status:copy.connectionStatus.text,color:copy.connectionStatus.color,pause:copy.pauseLabel,disabled:copy.pauseDisabled}});}
   const landscape=await f.open(id,'copy',{width:667,height:375}),landscapeMetrics=await metrics(landscape);await landscape.locator('#redeemButton').scrollIntoViewIfNeeded();const reachable=await landscape.locator('#redeemButton').evaluate(el=>{const r=el.getBoundingClientRect();return r.y>=0&&r.bottom<=innerHeight+1;});check(id+' landscape voucher remains reachable without horizontal overflow',landscapeMetrics.documentWidth<=668&&reachable);
  }
  check('read-only templates leave all original markup and compiled styles unchanged',JSON.stringify(trackedAssets())===JSON.stringify(before));
  check('no external requests missing assets or runtime errors',!f.external.length&&!f.missing.length&&!f.errors.length,{external:f.external,missing:f.missing,errors:f.errors});
 }catch(error){report.error=error.stack;check('template rehearsal completed',false,{message:error.message});if(f)await f.page.screenshot({path:path.join(out,'failure.png'),fullPage:true}).catch(()=>{});}
 finally{if(f)await f.close();await browser.close();report.pass=!report.failures.length;fs.writeFileSync(path.join(out,'template-report.json'),JSON.stringify(report,null,2));}
 console.log(JSON.stringify({pass:report.pass,mode:report.mode,checks:report.checks.length,failures:report.failures,error:report.error||null,output:out}));return report;
}
if(require.main===module)run().then(report=>{if(!report.pass)process.exitCode=1;}).catch(error=>{console.error(error);process.exitCode=1;});
module.exports={run,fixture,metrics};
