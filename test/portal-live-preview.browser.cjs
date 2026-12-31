'use strict';
// Isolated local HTTP admin/nonce/editor/opaque preview. Source/history API
// overrides are fictional GETs. No deployed gateway, records or coin APIs.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
if(process.env.PORTAL_ASSET_BASE)throw Error('Live preview tests require isolated local assets.');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {fixture:proFixture}=require('./portal-code-pro.browser.cjs');
const out=process.env.QA_OUTPUT||path.join(os.tmpdir(),'kingsos-portal-live-preview');
const base='/api/admin/portal-designs';
const clone=value=>JSON.parse(JSON.stringify(value));
const source=heading=>({name:'Fictional live design',html:`<main class="live-card">
  <h1 id="liveHeading">${heading}</h1>
  <h2 data-kingsos="status">Waiting</h2>
  <p data-kingsos="remaining"></p>
  <button data-kingsos-action="insert-coin">INSERT COIN</button>
  <button data-kingsos-action="pause">PAUSE</button>
  <button data-kingsos-action="rates">WIFI RATES</button>
  <form data-kingsos-form="voucher"><label>Voucher<input name="code"></label><button type="submit">REDEEM</button></form>
  <p data-kingsos="notice"></p>
</main>`,css:'body{font:16px Arial;background:white;color:#123}.live-card{padding:16px}button,input{min-height:44px}#liveHeading{color:rgb(20,40,80)}',js:'document.body.dataset.liveScript="one";'});
const template={id:'lite',...source('Template live')},published={id:70,design_id:7,version:1,draft_revision:1,...source('Published snapshot')};
const permissions={read:true,write:true,publish:true,activate:true,deactivate:true,archive:true};

async function eventually(read,message){
 const deadline=Date.now()+12000;let last;
 while(Date.now()<deadline){try{const result=await read();if(result)return result;}catch(error){last=error;}
  await new Promise(resolve=>setTimeout(resolve,25));
 }
 throw Error(message+(last?' ('+last.message+')':''));
}
async function child(page){return eventually(async()=>{
 const outer=await page.locator('#pceFrame').elementHandle();if(!outer)return false;
 const relay=await outer.contentFrame();if(!relay)return false;
 const inner=await relay.locator('iframe').elementHandle();return inner&&await inner.contentFrame();
},'Opaque author frame did not load');}
async function heading(page,value){await eventually(async()=>{const frame=await child(page);return frame.evaluate(value=>document.getElementById('liveHeading')?.textContent===value,value);},'Expected live heading '+value);}
const field=(page,key)=>page.locator('#pce'+key[0].toUpperCase()+key.slice(1));
async function language(page,key){await page.locator('[data-pce-tab="'+key+'"]').click();}
async function append(page,key,text){
 await language(page,key);
 const enhanced=page.locator('.pce-cm-host[data-language="'+key+'"] .cm-content');
 const input=await enhanced.count()?enhanced:field(page,key);
 const previous=await field(page,key).inputValue();await input.click();await input.press('Control+End');await page.keyboard.type(text);
 await eventually(async()=>await field(page,key).inputValue()===previous+text,'Typed '+key+' text did not reach canonical source');
 return previous;
}
async function importSource(page,value){
 await page.locator('#pceImport').setInputFiles({name:'isolated-live-fixture.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({format:'kingsos.portal-design',version:1,...value}))});
 await eventually(async()=>await field(page,'html').inputValue()===value.html&&await page.locator('#portalCodePanel').getAttribute('aria-busy')==='false','Local source import did not finish');
}
const previewCount=f=>f.requests.filter(row=>row.path==='/portal-code-preview').length;
async function advance(page,milliseconds){return page.evaluate(ms=>window.__liveClock.advance(ms),milliseconds);}
async function pending(page){return page.evaluate(()=>window.__liveClock.pending());}
async function flush(page){await eventually(()=>pending(page),'Live preview was not scheduled at the 450ms contract');assert.equal(await advance(page,450),1,'One debounce callback fires');}
async function readyPreview(page){await eventually(async()=>(await page.locator('#pceBindings').innerText()).startsWith('Bindings ready'),'SDK bindings did not become ready');return child(page);}
async function noErrors(f){
 assert.deepEqual(f.errors,[]);assert.deepEqual(f.external,[]);assert.deepEqual(f.unexpected,[]);assert.deepEqual(f.missing,[]);
 assert.deepEqual(await f.page.evaluate(()=>window.__proCSP),[],'Admin CSP remains strict');
 assert.deepEqual(f.allCalls.filter(row=>!['GET','HEAD'].includes(row.method)),[],'Preview and typing never write any API');
 assert.equal(f.allCalls.some(row=>row.path.startsWith('/api/public/')),false,'No customer APIs exist in editor preview');
}
async function fixture(browser,options={}){
 const f=await proFixture(browser,options),{page,context}=f;f.allCalls=[];
 page.on('request',request=>{const url=new URL(request.url());if(url.pathname.startsWith('/api/'))f.allCalls.push({method:request.method(),path:url.pathname});});
 const detail=()=>({design:clone(f.rows.get(7)),versions:[{id:70,design_id:7,version:1,draft_revision:1,hash:'b'.repeat(64),created_by:'Fictional owner',created_at:'2026-12-01T00:00:00Z'}],active:{theme:'lite',design_id:null,revision_id:null,state_token:'a'.repeat(64)},permissions});
 f.holdTemplate=null;
  await context.route(f.origin+base,async route=>{if(route.request().method()==='GET'&&f.holdList){const gate=f.holdList;f.holdList=null;gate.started();await gate.wait;}return route.fallback();});
 await context.route(f.origin+base+'/templates/lite',async route=>{if(f.holdTemplate){const gate=f.holdTemplate;f.holdTemplate=null;gate.started();await gate.wait;}return route.fulfill({json:{template:clone(template),permissions}});});
 await context.route(f.origin+base+'/7',route=>route.request().method()==='GET'?route.fulfill({json:detail()}):route.fallback());
 await context.route(f.origin+base+'/7/versions/70',route=>route.fulfill({json:{revision:clone(published)}}));
 // Control only the specified debounce interval. Browser rendering, HTTP,
 // CodeMirror, worker computation, IME events and every other timer stay real.
 // A changed delay fails the pending/deadline assertions rather than sleeping.
 await page.evaluate(()=>{
  const schedule=window.setTimeout.bind(window),cancel=window.clearTimeout.bind(window),tasks=new Map();let now=0,next=-1;
  window.setTimeout=(callback,delay,...args)=>{if(delay!==450||typeof callback!=='function')return schedule(callback,delay,...args);const id=next--;tasks.set(id,{due:now+delay,callback:()=>callback(...args)});return id;};
  window.clearTimeout=id=>{if(tasks.has(id))tasks.delete(id);else cancel(id);};
  window.__liveClock={pending:()=>tasks.size,advance(ms){now+=ms;let fired=0;for(const[id,task]of[...tasks])if(task.due<=now){tasks.delete(id);task.callback();fired++;}return fired;}};
 });
 return f;
}

async function enhanced(browser){
 const f=await fixture(browser),{page}=f,results={};
 try{
  await f.open();await eventually(async()=>await page.locator('#portalCodePanel').getAttribute('data-code-pro')==='ready','Enhanced editor did not initialize');
  assert(await page.locator('#pceLivePreview').isChecked(),'Live preview defaults on');assert.equal(previewCount(f),0,'Starter waits for debounce, no manual Preview click');
  await flush(page);await readyPreview(page);results.defaultStarter=true;
  await page.locator('#pceTemplate').selectOption('builtin:lite');await page.locator('[data-pce="open-theme"]').click();
  await eventually(async()=>(await page.locator('#pceStatus').innerText()).startsWith('Theme opened as a local copy'),'Theme GET did not finish');
  await flush(page);await heading(page,'Template live');results.themeCopy=true;
  await importSource(page,source('Imported live'));await flush(page);await heading(page,'Imported live');results.import=true;

  const beforeHTML=previewCount(f);await append(page,'html','\nLIVE_TYPED_HTML');
  assert.equal(await pending(page),1);assert.equal(await advance(page,449),0);assert.equal(previewCount(f),beforeHTML,'No iframe before the deadline');assert.equal(await advance(page,1),1);
  await eventually(async()=>{const frame=await child(page);return frame.evaluate(()=>document.body.innerText.includes('LIVE_TYPED_HTML'));},'HTML typing did not render');assert.equal(previewCount(f),beforeHTML+1);results.htmlTyping450ms=true;
  const beforeCSS=previewCount(f);await append(page,'css','\n#liveHeading { color: rgb(120, 30, 80); }');await flush(page);
  await eventually(async()=>{const frame=await child(page);return frame.evaluate(()=>getComputedStyle(document.getElementById('liveHeading')).color==='rgb(120, 30, 80)');},'CSS typing did not repaint');assert.equal(previewCount(f),beforeCSS+1);results.cssTyping=true;
  const beforeJS=previewCount(f);await append(page,'js','\ndocument.body.dataset.liveScript = "two";');await flush(page);
  await eventually(async()=>{const frame=await child(page);return frame.evaluate(()=>document.body.dataset.liveScript==='two');},'JavaScript did not run in the author sandbox');assert.equal(previewCount(f),beforeJS+1);assert.equal(await page.evaluate(()=>document.body.dataset.liveScript),undefined,'Author JavaScript never executes in admin origin');results.jsOpaqueTyping=true;

  const beforeBurst=previewCount(f);await append(page,'js','\n// burst one');await advance(page,200);await append(page,'js','\n// burst two');await advance(page,200);await append(page,'js','\n// burst three');
  assert.equal(await pending(page),1);assert.equal(await advance(page,449),0);assert.equal(previewCount(f),beforeBurst);assert.equal(await advance(page,1),1);await readyPreview(page);await eventually(()=>previewCount(f)===beforeBurst+1,'Burst should produce one preview');results.burstCoalescing=true;

  await language(page,'css');const rawCSS=await field(page,'css').inputValue();await page.locator('[data-pce-pro="format"]').click();
  await eventually(async()=>(await page.locator('#pceProStatus').innerText()).startsWith('Formatted CSS'),'CSS formatting did not finish');
  const formatted=await field(page,'css').inputValue();assert.notEqual(formatted,rawCSS);await flush(page);await readyPreview(page);
  await eventually(async()=>{const frame=await child(page);return frame.evaluate(value=>[...document.querySelectorAll('style')].some(style=>style.textContent===value),formatted);},'Formatted CSS did not enter preview');
  const content=page.locator('.pce-cm-host[data-language="css"] .cm-content');await content.click();await content.press('Control+z');
  await eventually(async()=>await field(page,'css').inputValue()===rawCSS,'One format undo did not restore source');await flush(page);await readyPreview(page);
  await eventually(async()=>{const frame=await child(page);return frame.evaluate(value=>[...document.querySelectorAll('style')].some(style=>style.textContent===value),rawCSS);},'Undo did not update preview');results.formatAndSingleUndo=true;

  await page.locator('#pceLivePreview').uncheck();const beforeOff=previewCount(f);await append(page,'html','\nLIVE_OFF_TEXT');assert.equal(await advance(page,1000),0);assert.equal(previewCount(f),beforeOff);
  await page.locator('[data-pce="preview"]').click();await eventually(async()=>{const frame=await child(page);return frame.evaluate(()=>document.body.innerText.includes('LIVE_OFF_TEXT'));},'Manual preview must work with Live off');
  assert.equal(previewCount(f),beforeOff+1);await page.locator('#pceLivePreview').check();await flush(page);assert.equal(previewCount(f),beforeOff+1,'Unchanged source is deduplicated');results.offAndManual=true;

  const designName=await page.locator('#pceName').inputValue();await page.locator('#pceName').fill('');await append(page,'html','\nEMPTY_NAME_STILL_PREVIEWS');await flush(page);
  await eventually(async()=>{const frame=await child(page);return frame.evaluate(()=>document.body.innerText.includes('EMPTY_NAME_STILL_PREVIEWS'));},'Preview must not require a stored design name');
  await page.locator('[data-pce="save"]').click();await eventually(async()=>/design name/.test(await page.locator('#pceStatus').innerText()),'Save must retain its own name validation');assert.equal(f.allCalls.some(call=>call.method!=='GET'),false);await page.locator('#pceName').fill(designName);results.previewIndependentOfSaveName=true;

  const beforeInvalid=previewCount(f),lastGood=await field(page,'html').inputValue();
  await page.evaluate(()=>{const input=document.getElementById('pceHtml');input.value='X'.repeat(128*1024+1);input.dispatchEvent(new Event('input',{bubbles:true}));});await flush(page);
  assert.equal(previewCount(f),beforeInvalid);assert.match(await page.locator('#pceBindings').innerText(),/Preview not updated.*HTML.*128 KiB/);assert.equal((await field(page,'html').inputValue()).length,128*1024+1,'Invalid source is retained for correction');
  await eventually(async()=>{const frame=await child(page);return frame.evaluate(()=>document.body.innerText.includes('LIVE_OFF_TEXT'));},'Last valid preview must survive invalid source');
  await page.evaluate(text=>{const input=document.getElementById('pceHtml');input.value=text;input.dispatchEvent(new Event('input',{bubbles:true}));},lastGood);await flush(page);await readyPreview(page);assert.equal(previewCount(f),beforeInvalid+1,'Correcting invalid source refreshes even the identical last-good source');assert(!/Preview not updated/.test(await page.locator('#pceBindings').innerText()),'Correction clears the invalid-source diagnostic');results.oversizeRetainsLastGood=true;

  await append(page,'js','\n// stale generation');const beforeNew=previewCount(f),oldGeneration=await page.evaluate(()=>KingsOSPortalCodeEditor.context().generation);await page.locator('[data-pce="new"]').click();await flush(page);await readyPreview(page);
  assert((await page.evaluate(()=>KingsOSPortalCodeEditor.context().generation))>oldGeneration);assert.equal(previewCount(f),beforeNew+1);assert.equal(await field(page,'js').inputValue().then(x=>x.includes('stale generation')),false);results.generation=true;

  await importSource(page,source('Before busy'));await flush(page);await heading(page,'Before busy');await append(page,'html','\nBUSY_QUEUED');
  let release,started;const waiting=new Promise(resolve=>{release=resolve;}),began=new Promise(resolve=>{started=resolve;});f.holdList={wait:waiting,started};f.releaseList=release;
  const busyGeneration=await page.evaluate(()=>KingsOSPortalCodeEditor.context().generation);await page.locator('[data-pce="refresh"]').click();await began;const beforeBusy=previewCount(f);assert.equal(await page.evaluate(()=>KingsOSPortalCodeEditor.context().generation),busyGeneration,'The held list fetch has not changed generation');await advance(page,1000);assert.equal(previewCount(f),beforeBusy,'Busy alone fences the queued source');
  release();await eventually(async()=>await page.locator('#pceDirty').innerText()==='Local starter'&&await page.locator('#portalCodePanel').getAttribute('aria-busy')==='false','Busy source did not finish');await flush(page);await readyPreview(page);results.busy=true;

  f.rows.set(7,{id:7,draft_revision:3,published_version:1,...source('Stored draft')});const stored=clone(f.rows.get(7));
  await page.locator('[data-pce="refresh"]').click();await eventually(async()=>await page.locator('#pceDirty').innerText()==='Draft r3','Stored draft did not load');await flush(page);await heading(page,'Stored draft');
  await page.locator('.pce-history summary').click();await page.locator('[data-pce="preview-version"]').click();await heading(page,'Published snapshot');
  const beforeVersion=previewCount(f);await advance(page,2000);assert.equal(previewCount(f),beforeVersion);await heading(page,'Published snapshot');assert.equal(await field(page,'html').inputValue(),stored.html,'Published preview never mutates draft');
  await append(page,'css','\n/* return to current draft */');await flush(page);await heading(page,'Stored draft');
  await page.locator('[data-pce="restore"]').click();await eventually(async()=>await field(page,'html').inputValue()===published.html,'Restore draft did not load source');await flush(page);await heading(page,'Published snapshot');assert.deepEqual(f.rows.get(7),stored,'Restore remains a local operation');results.publishedPinAndRestore=true;

  results.widths=[];for(const width of[320,390,768,1440]){await page.setViewportSize({width,height:1000});await page.locator('.pce-live').scrollIntoViewIfNeeded();const box=await page.locator('.pce-live').boundingBox();assert(box.height>=44&&box.width>=44,'Live label is a44px target');assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,'No page overflow at'+width);await page.screenshot({path:path.join(out,'live-'+width+'.png'),fullPage:true});results.widths.push(width);}

  await append(page,'html','\nHIDDEN_QUEUED');const beforeHide=previewCount(f);await page.locator('#portalCodePanel').evaluate(el=>{el.hidden=true;});await advance(page,1000);assert.equal(previewCount(f),beforeHide,'Hidden editor cannot refresh');
  await eventually(async()=>await page.locator('#pceFrame').getAttribute('src')===null,'Hidden preview must be removed');await page.locator('#portalCodePanel').evaluate(el=>{el.hidden=false;});await eventually(()=>pending(page),'Showing editor reschedules current source');await flush(page);await readyPreview(page);results.hidden=true;
  await append(page,'html','\nBACKGROUND_QUEUED');const beforeBackground=previewCount(f);await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'});document.dispatchEvent(new Event('visibilitychange'));});await advance(page,1000);assert.equal(previewCount(f),beforeBackground);await page.evaluate(()=>{delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'));});await eventually(()=>pending(page),'Foreground editor did not reschedule');await flush(page);await readyPreview(page);results.background=true;

  await append(page,'html','\nOLD_ACTOR_QUEUED');const beforeActor=previewCount(f),actorGeneration=await page.evaluate(()=>KingsOSPortalCodeEditor.context().generation);
  await page.evaluate(()=>{const request=window.requestAnimationFrame.bind(window),cancel=window.cancelAnimationFrame.bind(window),queued=new Map();let id=0;window.requestAnimationFrame=callback=>{queued.set(++id,callback);return id;};window.cancelAnimationFrame=key=>queued.delete(key);window.__restoreLiveRAF=()=>{window.requestAnimationFrame=request;window.cancelAnimationFrame=cancel;for(const callback of queued.values())request(callback);delete window.__restoreLiveRAF;};admin.token='fixture-editor-owner-b';admin.currentUser={...admin.currentUser,id:2,username:'Fictional owner B'};window.dispatchEvent(new Event('vendo:admin-session'));});
  assert.equal(await page.evaluate(()=>KingsOSPortalCodeEditor.context().generation),actorGeneration);await advance(page,1000);assert.equal(previewCount(f),beforeActor,'A different writable owner cannot render the old actor source before RAF cleanup');
  await page.evaluate(()=>window.__restoreLiveRAF());await eventually(async()=>await page.locator('#pceDirty').innerText()==='Draft r3'&&!(await field(page,'html').inputValue()).includes('OLD_ACTOR_QUEUED'),'New session must load clean server source');await flush(page);await heading(page,'Stored draft');results.actorBeforeRAF=true;

  await append(page,'js','\n// readonly queued');const beforeReadonly=previewCount(f);await page.evaluate(()=>{admin.currentUser.read_only=true;window.dispatchEvent(new Event('vendo:admin-session'));});await advance(page,1000);assert.equal(previewCount(f),beforeReadonly);await eventually(async()=>await page.locator('#pceLivePreview').isDisabled(),'Read-only Live toggle must be disabled');results.readOnly=true;
  await page.evaluate(()=>{admin.token='';admin.currentUser=null;window.dispatchEvent(new Event('vendo:admin-session'));});await advance(page,1000);assert.equal(previewCount(f),beforeReadonly);await eventually(async()=>await field(page,'html').inputValue()==='','Logout must clear source');results.logout=true;
  await noErrors(f);results.apiWrites=0;return results;
 }catch(error){await page.screenshot({path:path.join(out,'failure-enhanced.png'),fullPage:true}).catch(()=>{});fs.writeFileSync(path.join(out,'failure-enhanced.json'),JSON.stringify({error:error.stack,calls:f.allCalls,errors:f.errors,unexpected:f.unexpected,status:await page.locator('#pceStatus').innerText(),bindings:await page.locator('#pceBindings').innerText(),pending:await pending(page)},null,2));throw error;}
 finally{f.releaseTemplate?.();f.releaseList?.();await page.evaluate(()=>window.__restoreLiveRAF?.()).catch(()=>{});await f.close();}
}

async function fallbackIME(browser){
 const f=await fixture(browser,{engineFailure:true}),{page}=f;
 try{
  await f.open();await eventually(async()=>await page.locator('#portalCodePanel').getAttribute('data-code-pro')==='fallback','Basic editor fallback did not load');await flush(page);await readyPreview(page);
  await importSource(page,source('Fallback live'));await flush(page);await heading(page,'Fallback live');
  const before=previewCount(f);await language(page,'html');await field(page,'html').dispatchEvent('compositionstart',{data:'雪'});await field(page,'html').fill((await field(page,'html').inputValue())+'\nIME雪');await advance(page,1000);assert.equal(previewCount(f),before,'IME intermediate source cannot refresh');
  await field(page,'html').dispatchEvent('compositionend',{data:'雪'});await flush(page);await eventually(async()=>{const frame=await child(page);return frame.evaluate(()=>document.body.innerText.includes('IME雪'));},'Completed IME input did not refresh');
  const previous=await append(page,'html','\nFALLBACK_TYPED');await flush(page);await eventually(async()=>{const frame=await child(page);return frame.evaluate(()=>document.body.innerText.includes('FALLBACK_TYPED'));},'Fallback typing did not refresh');
  const typed=await field(page,'html').inputValue();await field(page,'html').press('Control+z');
  // Native textarea history may group characters, words or the full typing
  // operation. Verify its exact resulting source is previewed, independently
  // of the strict one-step formatter undo already checked in the CM editor.
  await eventually(async()=>{const value=await field(page,'html').inputValue();return value!==typed&&typed.startsWith(value)&&value.startsWith(previous);},'Native undo did not change its canonical typing result');
  const undone=await field(page,'html').inputValue(),tail=undone.slice(undone.indexOf('</main>')+7);await flush(page);
  await eventually(async()=>{const frame=await child(page);return frame.evaluate(expected=>document.querySelector('main').nextSibling?.textContent===expected,tail);},'Fallback undo result did not refresh exactly');
  await noErrors(f);return {fallbackTyping:true,ime:true,nativeUndo:true,apiWrites:0};
 }catch(error){await page.screenshot({path:path.join(out,'failure-fallback.png'),fullPage:true}).catch(()=>{});fs.writeFileSync(path.join(out,'failure-fallback.json'),JSON.stringify({error:error.stack,source:await field(page,'html').inputValue(),status:await page.locator('#pceBindings').innerText(),pending:await pending(page)},null,2));throw error;}
 finally{await f.close();}
}
async function run(){
 fs.mkdirSync(out,{recursive:true});const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
 try{const results={mode:'isolatedHTTPNonceAssetsFictionalSourceAPIs',physicalServiceProof:false,enhanced:await enhanced(browser),fallback:await fallbackIME(browser)};fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(results,null,2));console.log(JSON.stringify({pass:true,...results,out}));return results;}
 finally{await browser.close();}
}
if(require.main===module)run().catch(error=>{console.error(error.stack);process.exitCode=1;});
module.exports={run};
