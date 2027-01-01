'use strict';
// Actual compiled portals and a private loopback fixture. Customer APIs, device
// identities and access records are fictional; no running gateway is contacted.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),zlib=require('node:zlib'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {buildPortalArt,GAME_THEMES}=require('../tools/build-portal-art');
const {createPortalAssets,acceptedEncoding}=require('../tools/portal-assets');
const root=path.resolve(__dirname,'..'),publicDir=path.join(root,'public'),output=process.env.QA_OUTPUT||path.join(os.tmpdir(),'kingsos-portal-art-performance');
const manifest=JSON.parse(fs.readFileSync(path.join(publicDir,'portal-dist/manifest.json'),'utf8'));
const html=fs.readFileSync(path.join(publicDir,'portal.html'),'utf8'),renderer=createPortalAssets(publicDir),art=buildPortalArt({publicDir:publicDir,write:false});
const originalMedia=JSON.parse(fs.readFileSync(path.join(publicDir,'portal-media.json'),'utf8'));
const frozen=require('./fixtures/portal-performance-v0531.json');
const mime={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.webp':'image/webp','.png':'image/png','.woff2':'font/woff2'};
const viewports=[[320,568],[390,844],[1440,900]];

function assertOriginalPixels(){
 assert.equal(frozen.sourceVersion,'0.53.1');
 for(const file of frozen.files)assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(publicDir,'portal-dist',file.name))).digest('hex'),file.sha256,'Frozen legacy asset is retained unchanged');
 assert.equal(art.sheets.length,2);assert.deepEqual(manifest.media.games,art.games);
 for(const sheet of art.sheets){
  assert.equal(fs.readFileSync(path.join(publicDir,'portal-games',sheet.filename),'utf8'),sheet.svg);
  const shared=Buffer.from(sheet.svg.match(/data:image\/webp;base64,([^"']+)/)[1],'base64');
  for(const view of sheet.views){
   const original=fs.readFileSync(path.join(publicDir,'portal-games',view.id+'.svg'),'utf8');
   assert(shared.equals(Buffer.from(original.match(/data:image\/webp;base64,([^"']+)/)[1],'base64')),'Shared artwork keeps original image bytes: '+view.id);
   assert.equal(view.viewBox,original.match(/viewBox="([^"]+)"/)[1]);
  }
 }
 for(const theme of GAME_THEMES)for(const suffix of ['', '?v=1'])assert.deepEqual(manifest.media.banners['/assets/portal-games/'+theme+'-banner.svg'+suffix],{type:'image/svg+xml',src:art.games[theme].banner});
 for(const [url,value]of Object.entries(originalMedia.banners))assert.deepEqual(manifest.media.banners[url],value,'Base media mapping is preserved');
 assert.equal(manifest.media.banners['/assets/uploads/customer-banner.svg'],undefined,'Uploaded URLs are not rewritten');
}

async function fixture(browser,{theme,baseline=false,width=390,height=844,throttled=false,missingOptimized=false,unsupportedType=false,preload=true,freezeClock=true}){
 const requests=[],errors=[],external=[],unexpected=[],compression=new Map();let origin;
 const settings={portal_theme:theme,brand_name:'Fictional art fixture',portal_banner_url:theme==='ad-showcase'?'/assets/portal-ad-showcase-cafe.png?v=1':'/assets/portal-games/'+theme+'-banner.svg?v=1',portal_logo_url:'',portal_announcement:''};
 const contextResponse={settings,access:{status:'active',remaining_seconds:9000},device_key:'fixture-key',identity_id:'fixture-id',selected_machine_id:1,machines:[{id:1,name:'Fixture station',online:true}],rates:[{id:1,name:'One hour',price_centavos:500,duration_seconds:3600,rate_limit:'5M/5M'}],payments:{enabled:false},campaigns:[],loyalty:null};
 const server=http.createServer((req,res)=>{try{
  const url=new URL(req.url,origin),pathname=url.pathname;let content,type,file,cache='no-store';
  if(req.method!=='GET'){unexpected.push(req.method+' '+pathname);res.writeHead(405);return res.end();}
  if(pathname==='/api/public/context'){content=Buffer.from(JSON.stringify(contextResponse));type='application/json; charset=utf-8';}
  else if(pathname==='/api/public/access'){content=Buffer.from(JSON.stringify(contextResponse.access));type='application/json; charset=utf-8';}
  else if(pathname==='/api/public/loyalty'){content=Buffer.from('null');type='application/json; charset=utf-8';}
  else if(pathname.startsWith('/api/')){unexpected.push(req.method+' '+pathname);res.writeHead(404);return res.end();}
  else if(pathname==='/favicon.ico'){res.writeHead(204);return res.end();}
  else if(pathname==='/'){let page=baseline?frozen.pages[theme]:renderer.render(html,theme);if(!preload)page=page.replace(/<link\b[^>]*>/gi,tag=>/\brel=["']preload["']/.test(tag)&&/shared\.[a-f0-9]{12}\.svg/.test(tag)?'':tag);content=Buffer.from(page);type=mime['.html'];}
  else if(pathname.startsWith('/assets/')){
   file=path.resolve(publicDir,decodeURIComponent(pathname.slice('/assets/'.length)));
   if(!file.startsWith(publicDir+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){unexpected.push('Missing '+pathname);res.writeHead(404);return res.end();}
   if(missingOptimized&&pathname===manifest.media.banners['/assets/portal-ad-showcase-cafe.png?v=1'].src){requests.push({path:pathname,encoding:'',bytes:0,status:404});res.writeHead(404);return res.end();}
   const ext=path.extname(file);type=mime[ext]||'application/octet-stream';cache='public, max-age=31536000, immutable';content=fs.readFileSync(file);
  }else{unexpected.push('Unexpected '+pathname);res.writeHead(404);return res.end();}
  const compressible=/\.(?:js|css|svg)$/.test(pathname)||pathname==='/',encoding=compressible&&content.length>1024?acceptedEncoding(req.headers['accept-encoding']):'';
  const key=pathname+':'+encoding;let body=compression.get(key);
  if(!body){body=encoding==='br'?zlib.brotliCompressSync(content,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:4}}):encoding==='gzip'?zlib.gzipSync(content,{level:6}):content;compression.set(key,body);}
  requests.push({path:pathname,encoding,bytes:body.length});res.writeHead(200,{'content-type':type,'content-length':body.length,'cache-control':cache,...(encoding?{'content-encoding':encoding,vary:'Accept-Encoding'}:{})});res.end(body);
 }catch(error){unexpected.push(error.message);if(!res.headersSent)res.writeHead(500);res.end();}});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});origin='http://127.0.0.1:'+server.address().port;
 let context;
 try{
  context=await browser.newContext({viewport:{width,height},reducedMotion:'reduce',serviceWorkers:'block'});
  await context.addInitScript(()=>{
   window.__artAudit={intervals:[],largest:[]};const interval=window.setInterval;
   window.setInterval=(fn,ms,...args)=>{const id=interval(fn,ms,...args);if(ms===1000)window.__artAudit.intervals.push(id);return id;};
   const observer=new MutationObserver(()=>{const button=document.getElementById('coinButton');if(button&&!button.disabled){window.__artAudit.coinReady=performance.now();observer.disconnect();}});observer.observe(document,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled']});
   try{new PerformanceObserver(list=>window.__artAudit.largest.push(...list.getEntries().map(entry=>({time:entry.startTime,url:entry.url,id:entry.element?.id,size:entry.size})))).observe({type:'largest-contentful-paint',buffered:true});}catch{}
  });
  if(unsupportedType)await context.addInitScript(()=>{const descriptor=Object.getOwnPropertyDescriptor(HTMLSourceElement.prototype,'type');Object.defineProperty(HTMLSourceElement.prototype,'type',{get(){return descriptor.get.call(this);},set(value){descriptor.set.call(this,value==='image/webp'?'image/x-unsupported-art-fixture':value);}});});
  async function open(){
   const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));page.on('request',request=>{if(/^https?:/.test(request.url())&&new URL(request.url()).origin!==origin)external.push(request.url());});
   if(throttled){const session=await context.newCDPSession(page);await session.send('Network.enable');await session.send('Network.emulateNetworkConditions',{offline:false,latency:40,downloadThroughput:256000,uploadThroughput:128000,connectionType:'wifi'});}
   await page.goto(origin+'/',{waitUntil:'domcontentloaded'});await page.waitForFunction(()=>!document.getElementById('coinButton').disabled);
   // Stop only the already-started display clock after the controller is
   // ready. This prevents elapsed seconds from producing false image diffs;
   // no customer operation is performed by this performance fixture.
   if(freezeClock)await page.evaluate(()=>window.__artAudit.intervals.forEach(clearInterval));
   await page.waitForFunction(()=>{const image=document.getElementById('portalBannerImage');return image.complete&&image.naturalWidth>0;});
   await page.evaluate(async()=>{await document.fonts.ready;await document.getElementById('portalBannerImage').decode();await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
   await page.waitForLoadState('networkidle');
   return page;
  }
  return {open,requests,errors,external,unexpected,async close(){await context.close();await new Promise(resolve=>server.close(resolve));}};
 }catch(error){if(context)await context.close();await new Promise(resolve=>server.close(resolve));throw error;}
}
async function geometry(page){return page.evaluate(()=>Object.fromEntries(['.portal-card','#portalBannerImage','#coinButton','#pauseButton','#ratesButton','#voucherForm','#remainingTime','#connectionStatus'].map(selector=>{const rect=document.querySelector(selector).getBoundingClientRect();return[selector,{x:rect.x,y:rect.y,width:rect.width,height:rect.height}]})));}
async function pixels(page,first,second,card){
 return page.evaluate(async({a,b,card})=>{
  const load=data=>new Promise(resolve=>{const image=new Image();image.onload=()=>resolve(image);image.src='data:image/png;base64,'+data;});
  const [one,two]=await Promise.all([load(a),load(b)]),canvas=document.createElement('canvas');canvas.width=one.naturalWidth;canvas.height=one.naturalHeight;
  const context=canvas.getContext('2d',{willReadFrequently:true});context.drawImage(one,0,0);const original=context.getImageData(0,0,canvas.width,canvas.height).data;context.clearRect(0,0,canvas.width,canvas.height);context.drawImage(two,0,0);const changed=context.getImageData(0,0,canvas.width,canvas.height).data;
  let sum=0,count=0,max=0,interior=0,interiorMax=0;const histogram=new Array(256).fill(0),interiorPoints=[];
  for(let pixel=0;pixel<original.length/4;pixel++){
   const x=pixel%canvas.width,y=Math.floor(pixel/canvas.width),insideCard=x>=Math.floor(card.x)&&x<Math.ceil(card.x+card.width)&&y>=Math.floor(card.y)&&y<Math.ceil(card.y+card.height),edge=insideCard&&(x<Math.ceil(card.x+11)||x>=Math.floor(card.x+card.width-11)||y<Math.ceil(card.y+20)||y>=Math.floor(card.y+card.height-34));
   for(let channel=0;channel<4;channel++){const difference=Math.abs(original[pixel*4+channel]-changed[pixel*4+channel]);histogram[difference]++;sum+=difference;max=Math.max(max,difference);if(difference){count++;if(insideCard&&!edge){interior++;interiorMax=Math.max(interiorMax,difference);if(interiorPoints.length<10)interiorPoints.push({x,y,channel,difference});}}}
  }
  return {mean:sum/original.length,changedChannels:count,maxChannelDifference:max,interiorChangedChannels:interior,interiorMax,interiorPoints,histogram:{one:histogram[1],two:histogram[2],threeToFive:histogram.slice(3,6).reduce((a,b)=>a+b,0),above32:histogram.slice(33).reduce((a,b)=>a+b,0)}};
 },{a:first.toString('base64'),b:second.toString('base64'),card});
}
function clean(value){assert.deepEqual(value.errors,[]);assert.deepEqual(value.external,[]);assert.deepEqual(value.unexpected,[]);}
const artRequests=requests=>requests.filter(request=>request.path.startsWith('/assets/portal-games/')&&request.path.endsWith('.svg'));
async function timings(page){return page.evaluate(()=>{const navigation=performance.getEntriesByType('navigation')[0],paint=performance.getEntriesByName('first-contentful-paint')[0];return{ttfbMs:navigation?navigation.responseStart-navigation.requestStart:null,coinReadyMs:window.__artAudit.coinReady,firstContentfulPaintMs:paint?.startTime,largestContentfulPaint:window.__artAudit.largest.at(-1)||null};});}
async function benchmark(browser,theme,baseline,{preload=true}={}){
 const value=await fixture(browser,{theme,baseline,throttled:true,preload,freezeClock:false});
 try{
  let start=performance.now(),page=await value.open();const coldMs=performance.now()-start,cold=artRequests(value.requests).slice(),coldTiming=await timings(page),before=value.requests.length,coldBodyBytes=value.requests.reduce((sum,row)=>sum+row.bytes,0);
  await page.close();start=performance.now();page=await value.open();const warmMs=performance.now()-start,warm=artRequests(value.requests.slice(before)),warmTiming=await timings(page);clean(value);
  return {coldMs:Math.round(coldMs),warmMs:Math.round(warmMs),coldTiming,warmTiming,coldBodyBytes,warmBodyBytes:value.requests.slice(before).reduce((sum,row)=>sum+row.bytes,0),coldArtBytes:cold.reduce((sum,row)=>sum+row.bytes,0),warmArtBytes:warm.reduce((sum,row)=>sum+row.bytes,0),coldRequests:cold,warmRequests:warm};
 }finally{await value.close();}
}
async function main(){
 fs.mkdirSync(output,{recursive:true});assertOriginalPixels();
 const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});const visual=[],network=[],ad=[];
 try{
  for(const theme of GAME_THEMES)for(const [width,height]of viewports){
   const baseline=await fixture(browser,{theme,baseline:true,width,height});let before,original;
   try{const page=await baseline.open();before=await geometry(page);original=await page.screenshot();clean(baseline);}finally{await baseline.close();}
   const current=await fixture(browser,{theme,width,height});
   try{
    const page=await current.open(),after=await geometry(page),snapshot=await page.screenshot();assert.deepEqual(after,before,'Native geometry unchanged: '+theme+' '+width);
    const difference=await pixels(page,original,snapshot,before['.portal-card']);
    const name=theme+'-'+width+'x'+height;fs.writeFileSync(path.join(output,name+'-original.png'),original);fs.writeFileSync(path.join(output,name+'-shared.png'),snapshot);
    if(difference.mean>.35||difference.interiorChangedChannels!==0)fs.writeFileSync(path.join(output,'visual-failure.json'),JSON.stringify({theme,width,height,before,after,difference},null,2));
    assert(difference.mean<=.35,'Thin-border rasterization budget: '+theme+' '+width+' '+difference.mean);
    // Exact card content/art, excluding its thin border. The separate page
    // background gradient can dither by one value between browser contexts.
    assert.equal(difference.interiorChangedChannels,0,'Banner/content changed beyond border: '+theme+' '+width+' '+JSON.stringify(difference));
    const requests=artRequests(current.requests);assert.equal(requests.filter(row=>/shared\.[a-f0-9]{12}\.svg$/.test(row.path)).length,1,'One shared artwork response per cold portal');
    assert.equal(requests.some(row=>/-banner\.svg$|-frame\.svg$/.test(row.path)),false,'Fallback originals are not redundantly downloaded');
    visual.push({theme,width,height,geometryUnchanged:true,difference});clean(current);
   }finally{await current.close();}
  }
  for(const theme of ['mythic-arena','counter-ops']){
   const baseline=await benchmark(browser,theme,true),current=await benchmark(browser,theme,false),saved=1-current.coldArtBytes/baseline.coldArtBytes;
   assert.equal(baseline.coldRequests.length,2);assert.equal(current.coldRequests.length,1);assert(saved>=.49,'Shared artwork removes approximately half its compressed bytes');
   const totalSaved=1-current.coldBodyBytes/baseline.coldBodyBytes;assert(totalSaved>=.4,'Total cold response bodies improve by at least40%');
   assert.equal(current.warmArtBytes,0,'Warm navigation reuses immutable shared artwork');network.push({theme,conditions:{latencyMs:40,downloadBytesPerSecond:256000},baseline,current,artBytesSavedRatio:saved,totalBodyBytesSavedRatio:totalSaved});
  }
  for(const mode of ['normal','unsupported-type','missing-optimized']){
   const value=await fixture(browser,{theme:'ad-showcase',unsupportedType:mode==='unsupported-type',missingOptimized:mode==='missing-optimized'});
   try{
    const page=await value.open(),optimized=manifest.media.banners['/assets/portal-ad-showcase-cafe.png?v=1'].src,current=await page.locator('#portalBannerImage').evaluate(image=>new URL(image.currentSrc).pathname);
    assert.equal(current,mode==='normal'?optimized:'/assets/portal-ad-showcase-cafe.png','Native image selection/fallback '+mode);
    if(mode==='unsupported-type')assert.equal(value.requests.some(request=>request.path===optimized),false,'Unsupported MIME skips optimized bytes');
    if(mode==='normal'){
     const equal=await page.evaluate(async({optimized})=>{const load=src=>new Promise(resolve=>{const image=new Image();image.onload=()=>resolve(image);image.src=src;});const [old,next]=await Promise.all([load('/assets/portal-ad-showcase-cafe.png'),load(optimized)]);if(old.naturalWidth!==next.naturalWidth||old.naturalHeight!==next.naturalHeight)return false;const canvas=document.createElement('canvas');canvas.width=old.naturalWidth;canvas.height=old.naturalHeight;const context=canvas.getContext('2d',{willReadFrequently:true});context.drawImage(old,0,0);const first=context.getImageData(0,0,canvas.width,canvas.height).data;context.clearRect(0,0,canvas.width,canvas.height);context.drawImage(next,0,0);const second=context.getImageData(0,0,canvas.width,canvas.height).data;for(let i=0;i<first.length;i++)if(first[i]!==second[i])return false;return true;},{optimized});assert(equal,'Ad lossless WebP preserves every decoded RGBA pixel');
    }
    clean(value);ad.push({mode,current,decodedRGBAUnchanged:mode==='normal'?true:undefined});
   }finally{await value.close();}
  }
  const result={pass:true,unchangedEmbeddedWebP:true,artwork:art.sheets.map(sheet=>({filename:sheet.filename,embeddedSHA256:sheet.embeddedHash,embeddedBytes:sheet.embeddedBytes,sharedSVGBytes:sheet.bytes,views:sheet.views.length})),allThemes:GAME_THEMES,viewports,visual,network,ad,note:'Actual loopback HTTP/cache and CDP network throttling; all customer APIs are fictional. Frozen actual0.53.1 pages/assets form the baseline with no runtime git dependency. Only visual-case display intervals are stopped; benchmark clocks run normally. Timing is reported rather than hard-gated against host CPU scheduling. Content geometry/pixels are preserved; bounded thin-border antialiasing is disclosed.'};
  fs.writeFileSync(path.join(output,'results.json'),JSON.stringify(result,null,2));console.log(JSON.stringify({pass:true,visualCases:visual.length,unchangedEmbeddedWebP:true,network,ad,output}));
 }finally{await browser.close();}
}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1;});
module.exports={fixture,benchmark};
