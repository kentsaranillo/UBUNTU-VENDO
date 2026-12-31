'use strict';
// Actual HTTP/CSP/admin assets and fictional, isolated source APIs only.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {createAdminPage}=require('../tools/admin-page');
const root=path.resolve(__dirname,'..'),publicDir=path.join(root,'public'),base='/api/admin/portal-designs';
const out=process.env.QA_OUTPUT||path.join(os.tmpdir(),'kingsos-portal-code-pro');
const clone=value=>JSON.parse(JSON.stringify(value));
const permission={read:true,write:true,publish:true,activate:true,deactivate:true,archive:true};
const template={id:'lite',name:'Fictional starter',html:'<main>\n  <h1>Template copy</h1>\n</main>',css:'body{color:navy;background:white}',js:'const templateOnly={value:1};'};
const relayCSP="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml','.webp':'image/webp','.png':'image/png','.woff2':'font/woff2','.woff':'font/woff','.ico':'image/x-icon'};

function protectedAdmin(raw,mode){
 const result=createAdminPage(raw);let html=result.html;
 if(mode==='missing')html=html.replace(/<meta name="kingsos-editor-style-nonce"[^>]*>\s*/,'');
 if(mode==='invalid')html=html.replace(/(<meta name="kingsos-editor-style-nonce" content=")[^"]+/, '$1invalid nonce');
 return {html,csp:result.policy};
}
function deferred(){let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};}
async function fixture(browser,{nonceMode='valid',engineFailure=false,holdFormatter=false,livePreview=true}={}){
 const requests=[],calls=[],errors=[],violations=[],external=[],unexpected=[],missing=[],rows=new Map();
 const active={theme:'lite',design_id:null,revision_id:null,fallback_theme:'lite',state_token:'a'.repeat(64)};
 const formatStarted=deferred(),formatRelease=deferred();let origin,context,nextId=1;
 const reply=(res,status,value)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value));};
 const detail=id=>({design:clone(rows.get(id)),versions:[],active:clone(active),permissions:permission});
 const server=http.createServer(async(req,res)=>{try{
  const u=new URL(req.url,origin),pathname=u.pathname;requests.push({path:pathname,method:req.method});
  if(pathname.startsWith('/api/')){
   const chunks=[];for await(const chunk of req)chunks.push(chunk);const raw=Buffer.concat(chunks).toString('utf8'),body=raw?JSON.parse(raw):null;calls.push({path:pathname,method:req.method,body});
   if(pathname===base||pathname.startsWith(base+'/'))assert(['Bearer fixture-editor-owner','Bearer fixture-editor-owner-b'].includes(req.headers.authorization),'Source APIs use the existing fictional admin session');
   if(pathname===base&&req.method==='GET')return reply(res,200,{designs:[...rows.values()].map(clone),templates:[{id:'lite',name:'Fictional starter'}],active:clone(active),permissions:permission});
   if(pathname===base+'/templates/lite'&&req.method==='GET')return reply(res,200,{template:clone(template),permissions:permission});
   const match=pathname.match(/^\/api\/admin\/portal-designs\/(\d+)$/),id=match&&Number(match[1]);
   if(pathname===base&&req.method==='POST'){assert.deepEqual(Object.keys(body).sort(),['css','html','js','name']);const row={...body,id:nextId++,draft_revision:1,published_version:0};rows.set(row.id,row);return reply(res,201,detail(row.id));}
   if(match&&rows.has(id)&&req.method==='GET')return reply(res,200,detail(id));
   if(match&&rows.has(id)&&req.method==='PUT'){assert.equal(body.draft_revision,rows.get(id).draft_revision);rows.set(id,{...rows.get(id),...body,draft_revision:body.draft_revision+1});return reply(res,200,detail(id));}
   if(pathname.startsWith('/api/public/')||req.method!=='GET'){unexpected.push(req.method+' '+pathname);return reply(res,403,{error:'No customer, settings or hardware APIs exist in this source-only fixture'});}
   return reply(res,403,{error:'Unrelated admin module is outside this fixture'});
  }
  if(pathname==='/admin'){
   const result=protectedAdmin(fs.readFileSync(path.join(publicDir,'admin.html'),'utf8'),nonceMode);res.writeHead(200,{'content-type':'text/html; charset=utf-8','content-security-policy':result.csp,'cache-control':'no-store'});return res.end(result.html);
  }
  if(pathname==='/portal-code-preview'){res.writeHead(200,{'content-type':mime['.html'],'content-security-policy':relayCSP});return res.end(fs.readFileSync(path.join(publicDir,'portal-code-preview.html')));}
  if(pathname.startsWith('/assets/')){
   if(/\/editor-dist\/portal-code-format-worker\./.test(pathname)){formatStarted.resolve();if(holdFormatter)await formatRelease.promise;}
   if(engineFailure&&/\/editor-dist\/portal-code-engine\./.test(pathname)){res.writeHead(503,{'content-type':'text/plain'});return res.end('Isolated engine-load failure');}
   const file=path.resolve(publicDir,decodeURIComponent(pathname.slice('/assets/'.length)));
   if(file.startsWith(publicDir+path.sep)&&fs.existsSync(file)&&fs.statSync(file).isFile()){res.writeHead(200,{'content-type':mime[path.extname(file)]||'application/octet-stream','cache-control':'no-store'});return res.end(fs.readFileSync(file));}
  }
  missing.push(pathname);res.writeHead(404);res.end();
 }catch(error){unexpected.push(error.message);if(!res.headersSent)reply(res,500,{error:error.message});else res.end();}});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});origin='http://127.0.0.1:'+server.address().port;
 try{
  context=await browser.newContext({viewport:{width:1440,height:1000},reducedMotion:'reduce'});
  // Only unexpected external requests are intercepted. All actual fixture
  // documents, bundles, workers and APIs travel through the HTTP listener.
  await context.route('**/*',route=>{const url=new URL(route.request().url());if(url.origin===origin)return route.continue();external.push(url.origin);return route.abort();});
  const page=await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message));page.on('dialog',dialog=>dialog.accept());
  await page.addInitScript(()=>{window.__proCSP=[];addEventListener('securitypolicyviolation',event=>window.__proCSP.push({directive:event.effectiveDirective,blocked:event.blockedURI,source:event.sourceFile,line:event.lineNumber,column:event.columnNumber,sample:event.sample,time:performance.now(),target:event.target?.outerHTML?.slice(0,800),active:document.activeElement?.outerHTML?.slice(0,800),phase:window.__proTestPhase||'startup'}));});
  await page.goto(origin+'/admin#system',{waitUntil:'networkidle'});
  assert.equal(requests.some(row=>row.path.includes('/editor-dist/')),false,'No engine, manifest or formatter loads for the hidden editor');
  await page.evaluate(()=>{admin.token='fixture-editor-owner';admin.currentUser={id:1,username:'Fictional owner',role:'owner',read_only:false,write_scopes:['*'],modules:Object.keys(titles),can_manage_users:true};admin.settings={portal_theme:'lite',brand_name:'Fictional pro editor'};admin.data={machines:[]};showApp();applyRoleAccess();switchTab('system');});
  assert.equal(requests.some(row=>row.path.includes('/editor-dist/')),false,'Opening System does not load the code engine');
  if(!livePreview)await page.evaluate(()=>document.getElementById('pceLivePreview').checked=false);
  const open=async()=>{await page.locator('#systemTab [data-section-key="portal-code"]').click();await page.waitForFunction(()=>document.querySelector('#pceDirty').textContent==='Local starter');};
  return {page,context,origin,requests,calls,errors,violations,external,unexpected,missing,rows,open,formatStarted:formatStarted.promise,releaseFormat:()=>formatRelease.resolve(),async close(){formatRelease.resolve();await context.close();await new Promise(resolve=>server.close(resolve));}};
 }catch(error){formatRelease.resolve();if(context)await context.close();await new Promise(resolve=>server.close(resolve));throw error;}
}
const textarea=(page,language)=>page.locator('#pce'+language[0].toUpperCase()+language.slice(1));
const host=(page,language)=>page.locator('.pce-cm-host[data-language="'+language+'"]');
async function language(page,value){await page.locator('[data-pce-tab="'+value+'"]').click();return host(page,value).locator('.cm-content');}
async function replace(page,value,text){
 await language(page,value);
 if(value==='html'){
  // Whole HTML files use the real local Import workflow rather than a
  // synthetic bulk IME insertion of an HTML string into contenteditable.
  const source=await page.evaluate(()=>Object.fromEntries(['name','html','css','js'].map(key=>[key,document.getElementById(key==='name'?'pceName':'pce'+key[0].toUpperCase()+key.slice(1)).value])));source.html=text;
  await page.locator('#pceImport').setInputFiles({name:'pro-source-fixture.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({format:'kingsos.portal-design',version:1,...source}))});
 }else{
  const content=host(page,value).locator('.cm-content');await content.click();await page.keyboard.press('Control+a');if(text)await page.keyboard.type(text);else await page.keyboard.press('Backspace');
 }
 await page.waitForFunction(({language,text})=>document.getElementById('pce'+language[0].toUpperCase()+language.slice(1)).value===text&&document.querySelector('#portalCodePanel').dataset.codePro==='ready',{language:value,text});return host(page,value).locator('.cm-content');
}
async function ready(f){await f.open();await f.page.locator('#portalCodePanel[data-code-pro="ready"]').waitFor();assert.equal(f.requests.some(row=>/portal-code-format-worker\./.test(row.path)),false,'Formatter stays lazy until Format');}
async function sourceMatchesPaint(page,value){const content=await language(page,value),paint=await content.locator('.cm-line').evaluateAll(lines=>lines.map(line=>line.textContent).join('\n'));assert.equal(paint,await textarea(page,value).inputValue(),'Canonical source and rendered '+value.toUpperCase()+' document agree');}
async function clean(f){assert.deepEqual(f.errors,[]);assert.deepEqual(f.external,[]);assert.deepEqual(f.unexpected,[]);assert.deepEqual(f.missing,[]);assert.deepEqual(await f.page.evaluate(()=>window.__proCSP),[],'Strict production CSP permits editor styles without unsafe-inline');}
async function format(page){await page.locator('[data-pce-pro="format"]').click();await page.waitForFunction(()=>!document.querySelector('[data-pce-pro="format"]').disabled);}
async function fallback(browser,options){const f=await fixture(browser,{...options,livePreview:false});try{
 await f.open();await f.page.locator('#portalCodePanel[data-code-pro="fallback"]').waitFor();
 assert.equal(await f.page.locator('#pceHtml').isVisible(),true,'Native textarea remains usable');
 await f.page.locator('#pceHtml').fill('<main>Native editor still works</main>');await f.page.locator('[data-pce="save"]').click();await f.page.waitForFunction(()=>document.querySelector('#pceDirty').textContent==='Draft r1');
 assert.equal(f.calls.filter(call=>call.path===base&&call.method==='POST').length,1);assert.equal(f.rows.get(1).html,'<main>Native editor still works</main>');
 assert.equal(await f.page.locator('.cm-editor').count(),0);await clean(f);
 return {nativeSave:true,mode:options.nonceMode||'engine-failure'};
 }finally{await f.close();}}

async function staleFormat(browser,kind){const f=await fixture(browser,{holdFormatter:true,livePreview:false});try{
 await ready(f);const {page}=f,text=template.html;await replace(page,'html',text);await page.locator('[data-pce-pro="format"]').click();await f.formatStarted;
 let expected;
 if(kind==='text'){
  const content=await language(page,'html');await content.click();await page.keyboard.press('Control+End');await page.keyboard.insertText('\n<!-- newer text -->');expected=text+'\n<!-- newer text -->';
 }else if(kind==='source'){
  await page.locator('#pceTemplate').selectOption('builtin:lite');await page.locator('[data-pce="open-theme"]').click();await page.waitForFunction(()=>document.querySelector('#pceStatus').textContent.startsWith('Theme opened as a local copy'));expected=template.html;
 }else if(kind==='save'){
  await page.locator('[data-pce="save"]').click();await page.waitForFunction(()=>document.querySelector('#pceDirty').textContent==='Draft r1');expected=text;
 }else{
  await page.evaluate(()=>{admin.currentUser.read_only=true;window.dispatchEvent(new Event('vendo:admin-session'));});await page.waitForFunction(()=>document.querySelector('#pceHtml').readOnly&&document.querySelector('#portalCodePanel').getAttribute('aria-busy')==='false'&&document.querySelector('#pceDirty').textContent==='Local starter');expected=await page.locator('#pceHtml').inputValue();assert.notEqual(expected,text);
 }
 f.releaseFormat();await page.waitForFunction(()=>document.querySelector('[data-pce-pro="format"]').textContent==='Format');
 assert.equal(await page.locator('#pceHtml').inputValue(),expected,'Late formatter result cannot replace newer '+kind+' state');
 assert.equal(f.calls.filter(call=>call.method!=='GET').length,kind==='save'?1:0);await clean(f);return {kind,staleResultIgnored:true};
 }finally{await f.close();}}

async function immediateSessionFence(browser){const f=await fixture(browser,{holdFormatter:true,livePreview:false});try{
 await ready(f);const {page}=f,source='<main><h1>Owner A unsaved</h1><p>Keep text until session clears</p></main>';await replace(page,'html',source);await page.locator('[data-pce-pro="format"]').click();await f.formatStarted;
 await page.evaluate(()=>{
  const request=window.requestAnimationFrame.bind(window),cancel=window.cancelAnimationFrame.bind(window),queued=new Map();let next=0;
  window.requestAnimationFrame=callback=>{queued.set(++next,callback);return next;};window.cancelAnimationFrame=id=>queued.delete(id);
  window.__restoreFixtureRAF=()=>{window.requestAnimationFrame=request;window.cancelAnimationFrame=cancel;for(const callback of queued.values())request(callback);delete window.__restoreFixtureRAF;};
  admin.token='fixture-editor-owner-b';admin.currentUser={...admin.currentUser,id:2,username:'Fictional owner B'};window.dispatchEvent(new Event('vendo:admin-session'));
 });
 await page.locator('#pceHtml').focus();await page.keyboard.press('Control+s');f.releaseFormat();
 await page.waitForFunction(()=>document.querySelector('[data-pce-pro="format"]').textContent==='Format',null,{polling:50});
 assert.equal(f.calls.filter(call=>call.method!=='GET').length,0,'Identity mismatch blocks Save before the queued core session check');
 assert.equal(await page.locator('#pceHtml').inputValue(),source,'A stale formatter cannot modify the previous actor source before RAF cleanup');
 await page.evaluate(()=>window.__restoreFixtureRAF());await page.waitForFunction(()=>!document.querySelector('#pceHtml').value.includes('Owner A unsaved'));
 await clean(f);return {ownerAndTokenChangedBeforeRAF:true,noOldActorSave:true,noStaleFormat:true};
 }finally{await f.page.evaluate(()=>window.__restoreFixtureRAF?.()).catch(()=>{});await f.close();}}

async function main(){
 fs.mkdirSync(out,{recursive:true});const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
 try{
  // Parser/error/undo tests pause automatic execution; the live-preview suite enables it.
  const results={},f=await fixture(browser,{livePreview:false});try{await ready(f);const {page}=f;
   const nonce=await page.locator('meta[name="kingsos-editor-style-nonce"]').getAttribute('content');assert.match(nonce,/^[A-Za-z0-9+/]{24}$/);
   assert(await page.locator('style').evaluateAll((styles,nonce)=>styles.some(style=>style.nonce===nonce),nonce),'CodeMirror styles use the fresh permitted nonce');
   assert.equal(await page.locator('#pceHtml').isVisible(),false,'Canonical textarea is retained behind the enhanced editor');
   await page.evaluate(value=>{window.__proTestPhase=value;},'syntax-fold');const markup='<main>\n  <section>\n    <h1>Syntax and folding</h1>\n  </section>\n</main>';
   await replace(page,'html',markup);await host(page,'html').locator('.cm-lineNumbers .cm-gutterElement:visible').nth(1).waitFor();assert((await host(page,'html').locator('.cm-lineNumbers .cm-gutterElement:visible').count())>1,'Visible line numbers');assert((await host(page,'html').locator('.cm-line span').count())>0,'Syntax-highlighted tokens');
   await host(page,'html').locator('[title="Fold line"]:visible').first().click();assert((await host(page,'html').locator('.cm-foldPlaceholder').count())>0);await host(page,'html').locator('[title="Unfold line"]:visible').first().click();assert.equal(await textarea(page,'html').inputValue(),markup);
   await page.evaluate(value=>{window.__proTestPhase=value;},'completion');let content=await replace(page,'html','');await content.click();await page.keyboard.type('<di');await page.keyboard.press('Control+Space');await host(page,'html').locator('.cm-tooltip-autocomplete').waitFor();assert.match(await host(page,'html').locator('.cm-tooltip-autocomplete').innerText(),/div/);await page.keyboard.press('Escape');
   await page.evaluate(value=>{window.__proTestPhase=value;},'brackets-undo');content=await replace(page,'js','');await page.waitForTimeout(600);await content.click();await page.keyboard.type('(');await page.waitForFunction(()=>document.querySelector('#pceJs').value==='()');assert((await host(page,'js').locator('.cm-matchingBracket').count())>=2,'Matching brackets are decorated');await page.keyboard.press('Control+z');await page.waitForFunction(()=>document.querySelector('#pceJs').value==='');
   await page.keyboard.type("'");await page.waitForFunction(()=>document.querySelector('#pceJs').value==="''");await page.evaluate(()=>window.__proTestPhase='multiline-unicode-replacement');const unicode='雪🙂\nsecond line café';await replace(page,'js',unicode);assert.equal(await textarea(page,'js').inputValue(),unicode);assert.deepEqual(await page.evaluate(()=>window.__proCSP),[],'Ordinary Unicode selection replacement is CSP-clean');results.unicodeReplacementAndQuoteCompletion=true;
   await page.evaluate(value=>{window.__proTestPhase=value;},'search-replace');await replace(page,'html','<p>TOKEN TOKEN</p>');content=await language(page,'html');await content.press('Control+h');const search=host(page,'html').locator('.cm-search');await search.waitFor();await search.locator('input[name="search"]').fill('TOKEN');await search.locator('input[name="replace"]').fill('VALUE');await search.locator('button[name="replaceAll"]').click();await page.waitForFunction(()=>document.querySelector('#pceHtml').value==='<p>VALUE VALUE</p>');await search.locator('[name="close"]').click();
   await page.evaluate(value=>{window.__proTestPhase=value;},'per-language-undo');await replace(page,'css','body { color: red; }');await page.waitForTimeout(600);content=await language(page,'css');await content.click();await page.keyboard.press('Control+End');await page.keyboard.insertText('\n/* local CSS edit */');const cssEdited=await textarea(page,'css').inputValue();await language(page,'js');await language(page,'css');assert.equal(await textarea(page,'css').inputValue(),cssEdited);content=await language(page,'css');await content.press('Control+z');await page.waitForFunction(()=>document.querySelector('#pceCss').value==='body { color: red; }');
   assert.equal(await page.locator('#pceDirty').innerText(),'Unsaved changes');const saveSources=await page.evaluate(()=>Object.fromEntries(['html','css','js'].map(key=>[key,document.getElementById('pce'+key[0].toUpperCase()+key.slice(1)).value]))),beforeSave=f.calls.filter(call=>call.method!=='GET').length;await page.locator('[data-pce="save"]').click();await page.waitForFunction(()=>document.querySelector('#pceDirty').textContent==='Draft r1');assert.equal(f.calls.filter(call=>call.method!=='GET').length,beforeSave+1);assert.equal(f.rows.get(1).html,'<p>VALUE VALUE</p>');for(const key of ['html','css','js'])assert.equal(f.rows.get(1)[key],saveSources[key],'Save sends canonical '+key.toUpperCase()+' source');
   await page.evaluate(value=>{window.__proTestPhase=value;},'open-copy');const beforeCopy=f.calls.filter(call=>call.method!=='GET').length;await page.locator('#pceTemplate').selectOption('builtin:lite');await page.locator('[data-pce="open-theme"]').click();await page.waitForFunction(()=>document.querySelector('#pceStatus').textContent.startsWith('Theme opened as a local copy'));assert.equal(await page.locator('#pceDesign').inputValue(),'');assert.equal(await page.locator('#pceName').inputValue(),template.name+' copy');assert.equal(f.calls.filter(call=>call.method!=='GET').length,beforeCopy);
   for(const key of ['html','css','js']){assert.equal(await textarea(page,key).inputValue(),template[key]);await sourceMatchesPaint(page,key);}results.copyAndCanonicalSync=true;
   assert.equal(f.requests.some(row=>row.path.includes('portal-code-format-worker.')),false);
   await page.evaluate(value=>{window.__proTestPhase=value;},'format-html');await replace(page,'html','<main><h1>Hi</h1><p>雪🙂</p></main>');await format(page);assert.match(await textarea(page,'html').inputValue(),/\n/);
   await page.evaluate(value=>{window.__proTestPhase=value;},'format-css-undo-redo');const beforeFormat='body{color:red;background:white}.item{margin:0}';await replace(page,'css',beforeFormat);await format(page);const formattedCSS=await textarea(page,'css').inputValue();assert.match(formattedCSS,/color: red;/);content=await language(page,'css');await content.press('Control+z');await page.waitForFunction(text=>document.querySelector('#pceCss').value===text,beforeFormat);await content.press('Control+y');await page.waitForFunction(text=>document.querySelector('#pceCss').value===text,formattedCSS);results.formatSingleUndoRedo=true;
   await page.evaluate(value=>{window.__proTestPhase=value;},'format-js');await replace(page,'js','globalThis.__pceFormatExecuted=true;const value={alpha:1,beta:[2,3]};');await format(page);assert.match(await textarea(page,'js').inputValue(),/const value =/);assert.equal(await page.evaluate(()=>window.__pceFormatExecuted),undefined,'Formatting parses author JavaScript without executing it');
   await page.evaluate(value=>{window.__proTestPhase=value;},'invalid-format');const invalid='const broken = ;';await replace(page,'js',invalid);await format(page);assert.equal(await textarea(page,'js').inputValue(),invalid);assert.match(await page.locator('#pceProStatus').innerText(),/error|failed|format|unexpected/i);results.formatterStaticAndInvalidSourcePreserved=true;
   await page.locator('[data-pce-pro="wrap"]').click();assert.equal(await page.locator('[data-pce-pro="wrap"]').getAttribute('aria-pressed'),'true');assert.match(await host(page,'js').locator('.cm-content').evaluate(el=>getComputedStyle(el).whiteSpace),/wrap/);
   const light=await host(page,'js').locator('.cm-editor').evaluate(el=>getComputedStyle(el).backgroundColor);await page.locator('#pceEditorTheme').selectOption('dark');assert.equal(await page.locator('#portalCodePanel').getAttribute('data-code-theme'),'dark');const dark=await host(page,'js').locator('.cm-editor').evaluate(el=>getComputedStyle(el).backgroundColor);assert.notEqual(light,dark);await page.locator('#pceEditorTheme').selectOption('light');
   await page.locator('[data-pce-pro="fullscreen"]').click();assert.equal(await page.locator('#portalCodePanel').evaluate(el=>el.classList.contains('pce-code-fullscreen')),true);content=await language(page,'js');await content.press('Escape');assert.equal(await page.locator('#portalCodePanel').evaluate(el=>el.classList.contains('pce-code-fullscreen')),false);
   await page.evaluate(value=>{window.__proTestPhase=value;},'responsive');results.widths=[];for(const width of [320,390,768,1440]){
    await page.setViewportSize({width,height:1000});await page.locator('#portalCodePanel').scrollIntoViewIfNeeded();assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,'No document horizontal overflow at '+width);
    if(width<1024)for(const selector of ['#pceTemplate','#pceName','#pceDesign','#pceEditorTheme','.pce-cm-host[data-language="js"] .cm-content'])assert(await page.locator(selector).evaluate(el=>parseFloat(getComputedStyle(el).fontSize))>=16,'16px mobile field '+selector);
    for(const selector of ['#pceTemplate','#pceName','#pceDesign','#pceEditorTheme','[data-pce="save"]','[data-pce-pro="format"]','[data-pce-pro="search"]','[data-pce-pro="wrap"]','[data-pce-pro="fullscreen"]']){const box=await page.locator(selector).boundingBox();assert(box.width>=44&&box.height>=44,'44px target '+selector+' at '+width);}
    await page.locator('[data-pce-pro="search"]').click();const mobileSearch=host(page,'js').locator('.cm-search');await mobileSearch.waitFor();assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,'Search panel keeps document within viewport '+width);for(const input of await mobileSearch.locator('input:not([type=checkbox])').all()){const box=await input.boundingBox();assert(box.height>=44,'Search field has44px height');if(width<1024)assert(await input.evaluate(el=>parseFloat(getComputedStyle(el).fontSize))>=16,'Search fields use16px text on mobile');}for(const button of await mobileSearch.locator('button').all()){const box=await button.boundingBox();assert(box.height>=44&&box.width>=44,'Search control has44px target');}await mobileSearch.locator('[name="close"]').click();await page.screenshot({path:path.join(out,'pro-'+width+'.png'),fullPage:true});
    await page.locator('[data-pce-pro="fullscreen"]').click();const fullscreen=await page.locator('#portalCodePanel .pce-code').boundingBox(),inset=width<1024?8:16;assert(fullscreen.x>=0&&fullscreen.y>=0&&fullscreen.x<=inset+1&&fullscreen.y<=inset+1&&fullscreen.x+fullscreen.width<=width+1&&fullscreen.y+fullscreen.height<=1001&&fullscreen.width>=width-inset*2-1&&fullscreen.height>=1000-inset*2-1,'Fullscreen fills the viewport at '+width);await page.screenshot({path:path.join(out,'fullscreen-'+width+'.png')});content=await language(page,'js');await content.press('Escape');assert.equal(await page.locator('#portalCodePanel').evaluate(el=>el.classList.contains('pce-code-fullscreen')),false);results.widths.push(width);
   }
   await page.evaluate(value=>{window.__proTestPhase=value;},'readonly');const writes=f.calls.filter(call=>call.method!=='GET').length;await page.evaluate(()=>{admin.currentUser.read_only=true;window.dispatchEvent(new Event('vendo:admin-session'));});await page.waitForFunction(()=>document.querySelector('#pceJs').readOnly);content=await language(page,'js');const readOnly=await textarea(page,'js').inputValue();await content.click();await page.keyboard.type('SHOULD_NOT_EDIT');assert.equal(await textarea(page,'js').inputValue(),readOnly);assert.equal(await page.locator('[data-pce="save"]').isDisabled(),true);assert.equal(f.calls.filter(call=>call.method!=='GET').length,writes);results.readOnly=true;
   await clean(f);results.strictNonceCSP=true;results.syntaxFoldingCompletionBracketsSearch=true;results.perLanguageUndo=true;
  }catch(error){await f.page.screenshot({path:path.join(out,'failure.png'),fullPage:true});fs.writeFileSync(path.join(out,'failure.json'),JSON.stringify({message:error.message,errors:f.errors,unexpected:f.unexpected,missing:f.missing,requests:f.requests.slice(-15),page:await f.page.evaluate(()=>({pro:document.querySelector('#portalCodePanel')?.dataset.codePro,status:document.querySelector('#pceProStatus')?.textContent,core:document.querySelector('#pceStatus')?.textContent,csp:window.__proCSP,sources:['Html','Css','Js'].map(key=>({language:key,value:document.getElementById('pce'+key)?.value.slice(0,300)}))}))},null,2));throw error;}finally{await f.close();}
  results.staleFormats=[];for(const kind of ['text','source','save','session'])results.staleFormats.push(await staleFormat(browser,kind));
  results.immediateSessionFence=await immediateSessionFence(browser);
  results.fallback=[];for(const options of [{engineFailure:true},{nonceMode:'missing'},{nonceMode:'invalid'}])results.fallback.push(await fallback(browser,options));
  fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(results,null,2));console.log(JSON.stringify({pass:true,...results,out}));
 }finally{await browser.close();}
}
if(require.main===module)main().catch(error=>{console.error(error.stack);process.exitCode=1;});
module.exports={fixture,staleFormat,immediateSessionFence,fallback};
