'use strict';
// Actual admin markup and local assets; every API is a fictional in-memory fixture.
// No listener, credentials, customer requests, settings writes or coin hardware.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {create:createTemplates}=require('../tools/portal-templates');
const root=path.resolve(__dirname,'..'),publicDir=path.join(root,'public'),origin='http://editor.test';
const base='/api/admin/portal-designs',output=process.env.QA_OUTPUT||path.join(os.tmpdir(),'kingsos-portal-code-editor');
// These are the server's /admin and trusted /portal-code-preview response policies.
const adminCSP="default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";
const previewCSP="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const copy=value=>JSON.parse(JSON.stringify(value)),sourceKeys=['css','html','js','name'];

async function fixture(browser){
 const context=await browser.newContext({viewport:{width:1440,height:1000},reducedMotion:'reduce'}),page=await context.newPage();
 const calls=[],errors=[],external=[],unexpected=[],missing=[],designs=new Map(),versions=new Map();
 let nextDesign=1,nextVersion=11,staleDraft=false,staleActivation=false,cancelDiscard=false,templateGate=null,active={theme:'lite',design_id:null,revision_id:null,fallback_theme:'lite',state_token:'a'.repeat(64)};
 const permissions={read:true,write:true,publish:true,activate:true,deactivate:true,archive:true};
 const templateFactory=createTemplates({publicDir,branding:async()=>({portal_theme:'lite',brand_name:'Fictional editor WiFi'})});
 const templates=templateFactory.list();
 const detail=id=>({design:copy(designs.get(id)),versions:copy(versions.get(id)||[]),active:copy(active),permissions});
 const bodyOf=request=>request.method()==='GET'?null:request.postDataJSON();
 page.on('pageerror',error=>errors.push(error.message));
 await context.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url()),method=request.method();
  if(url.origin!==origin){external.push(request.url());return route.abort();}
  if(url.pathname.startsWith('/api/')){
   const body=bodyOf(request);calls.push({path:url.pathname,method,body:copy(body)});
   if(url.pathname.startsWith('/api/public/')){unexpected.push('Customer API '+method+' '+url.pathname);return route.fulfill({status:500,json:{error:'Customer APIs are forbidden in editor previews'}});}
   let data={},status=200;
   if(url.pathname===base||url.pathname.startsWith(base+'/')){
    assert.equal(request.headers().authorization,'Bearer fixture-editor-owner');
    const match=url.pathname.slice(base.length).match(/^\/(\d+)(?:\/(publish|activate|versions)(?:\/(\d+))?)?$/),id=match&&Number(match[1]),operation=match&&match[2];
    if(url.pathname===base&&method==='GET')data={designs:[...designs.values()].filter(row=>!row.archived).map(copy),templates,active:copy(active),permissions};
    else if(url.pathname.startsWith(base+'/templates/')&&method==='GET'){
     if(templateGate){const gate=templateGate;templateGate=null;gate.started();await gate.promise;}
     data={template:await templateFactory.get(decodeURIComponent(url.pathname.slice((base+'/templates/').length))),permissions};
    }
    else if(url.pathname===base&&method==='POST'){
     assert.deepEqual(Object.keys(body).sort(),sourceKeys);const row={id:nextDesign++,draft_revision:1,...body};designs.set(row.id,row);versions.set(row.id,[]);data=detail(row.id);
    }else if(match&&designs.has(id)&&method==='GET'&&!operation)data=detail(id);
    else if(match&&designs.has(id)&&method==='PUT'&&!operation){
     assert.deepEqual(Object.keys(body).sort(),['css','draft_revision','html','js','name']);
     if(staleDraft){staleDraft=false;status=409;data={error:'Fictional concurrent draft revision'};}
     else{const row=designs.get(id);assert.equal(body.draft_revision,row.draft_revision);designs.set(id,{...row,...body,draft_revision:row.draft_revision+1});data=detail(id);}
    }else if(match&&designs.has(id)&&method==='POST'&&operation==='publish'){
     const row=designs.get(id),history=versions.get(id);assert.deepEqual(body,{draft_revision:row.draft_revision});
     if(!history.some(version=>version.draft_revision===row.draft_revision))history.unshift({...copy(row),id:nextVersion++,design_id:id,version:history.length+1,created_by:'Fictional owner',created_at:'2026-12-12T00:00:00.000Z',hash:'b'.repeat(64)});
     data=detail(id);
    }else if(match&&designs.has(id)&&method==='GET'&&operation==='versions'){
     const revision=versions.get(id).find(row=>row.id===Number(match[3]));if(revision)data={revision:copy(revision)};else{status=404;data={error:'Unknown fictional revision'};}
    }else if(match&&designs.has(id)&&method==='POST'&&operation==='activate'){
     assert.deepEqual(Object.keys(body).sort(),['expected_active_token','revision_id']);assert.equal(body.expected_active_token,active.state_token);
     assert(versions.get(id).some(row=>row.id===body.revision_id));
     if(staleActivation){staleActivation=false;active={...active,state_token:'e'.repeat(64)};status=409;data={error:'Fictional concurrent activation'};}
     else{active={...active,theme:'custom-code',design_id:id,revision_id:body.revision_id,state_token:'c'.repeat(64)};data=detail(id);}
    }else if(url.pathname===base+'/deactivate'&&method==='POST'){
     assert.deepEqual(body,{expected_active_token:active.state_token});
     // The real backend deliberately keeps the last design/revision pin.
     active={...active,theme:'lite',state_token:'d'.repeat(64)};data={active:copy(active),permissions};
    }else if(match&&designs.has(id)&&method==='DELETE'&&!operation){
     assert(active.theme!=='custom-code'||active.design_id!==id);designs.get(id).archived=true;data={success:true};
    }else{unexpected.push(method+' '+url.pathname);status=404;data={error:'Unexpected editor fixture API'};}
   }else if(url.pathname==='/api/admin/settings'&&method==='GET')data={portal_theme:active.theme,brand_name:'Fictional editor WiFi'};
   else if(method==='GET'){
    // Unrelated admin modules remain permission-fenced. The editor is the only
    // write fixture; a settings or hardware write is a test failure.
    status=403;data={error:'Unrelated module is outside this editor fixture'};
   }else{unexpected.push(method+' '+url.pathname);status=405;data={error:'Unrelated writes are forbidden'};}
   return route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)});
  }
  let file,headers={};
  if(url.pathname==='/admin'){file=path.join(publicDir,'admin.html');headers={'content-security-policy':adminCSP};}
  else if(url.pathname==='/portal-code-preview'){file=path.join(publicDir,'portal-code-preview.html');headers={'content-security-policy':previewCSP};}
  else if(url.pathname.startsWith('/assets/'))file=path.resolve(publicDir,url.pathname.slice('/assets/'.length));
  if(!file||!file.startsWith(publicDir+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){missing.push(url.pathname);return route.fulfill({status:404,body:''});}
  return route.fulfill({path:file,headers});
 });
 page.on('dialog',dialog=>{if(cancelDiscard&&dialog.message().startsWith('Discard')){cancelDiscard=false;return dialog.dismiss();}return dialog.accept();});
 await page.goto(origin+'/admin#system',{waitUntil:'networkidle'});
 assert.equal(calls.filter(call=>call.path.startsWith(base)).length,0,'Hidden editor must not fetch');
 await page.evaluate(()=>{
  admin.token='fixture-editor-owner';admin.currentUser={id:1,username:'Fictional owner',role:'owner',read_only:false,write_scopes:['*'],modules:Object.keys(titles),can_manage_users:true};
  admin.settings={portal_theme:'lite',brand_name:'Fictional editor WiFi'};admin.data={machines:[]};showApp();applyRoleAccess();switchTab('system');
 });
 // This manual-preview suite edits deliberately hostile export-only source.
 // The dedicated live-preview suite covers automatic execution enabled.
 await page.evaluate(()=>document.getElementById('pceLivePreview').checked=false);
 await page.locator('#systemTab [data-section-key="portal-code"]').click();
 await page.waitForFunction(()=>document.querySelector('#pceStatus').textContent.includes('Local starter'));
 return {page,context,calls,errors,external,unexpected,missing,designs,versions,templates,get active(){return copy(active);},failDraft(){staleDraft=true;},failActivation(){staleActivation=true;},cancelDiscard(){cancelDiscard=true;},holdTemplate(){let release,started;const promise=new Promise(resolve=>release=resolve),begin=new Promise(resolve=>started=resolve);templateGate={promise,started};return{release,started:begin};}};
}

async function preview(page){
 await page.locator('[data-pce="preview"]').click();
 await page.waitForFunction(()=>document.querySelector('#pceBindings').textContent.startsWith('Bindings ready'));
 const host=page.frames().find(frame=>frame.url()===origin+'/portal-code-preview'),inner=host?.childFrames()[0];
 assert(host&&inner,'Trusted outer and opaque author frames exist');
 assert.equal(await host.locator('iframe').getAttribute('sandbox'),'allow-scripts');
 assert.equal(await host.locator('iframe').getAttribute('referrerpolicy'),'no-referrer');
 assert.match(await inner.locator('[data-kingsos="status"]').innerText(),/CONNECTED/);
 // Use physical pointer coordinates. Nested transformed iframe locator clicks
 // do not consistently account for the preview scale in every browser.
 await page.locator('#pceFrame').scrollIntoViewIfNeeded();
 const outer=await page.locator('#pceFrame').boundingBox(),button=await inner.locator('[data-kingsos-action="insert-coin"]').evaluate(element=>{const r=element.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};}),size=await host.evaluate(()=>({width:innerWidth,height:innerHeight}));
  const point={x:outer.x+(button.x+button.width/2)*outer.width/size.width,y:outer.y+(button.y+button.height/2)*outer.height/size.height};
  await inner.evaluate(()=>{window.__editorTestPointer=null;window.__editorTestHover=null;const trace=event=>({x:event.clientX,y:event.clientY,tag:event.target.tagName,action:event.target.closest('[data-kingsos-action]')?.dataset.kingsosAction});addEventListener('pointerdown',event=>{window.__editorTestPointer=trace(event);},{capture:true,once:true});addEventListener('pointermove',event=>{window.__editorTestHover=trace(event);},{capture:true});});
  try{
   // DOM-ready precedes Chromium's nested-frame compositor hit-test update.
   // Wait for a real harmless hover to reach the intended button, then make
   // exactly one click. No synthetic DOM action or operation retry is used.
   let hovered=false;
   for(let attempt=0;attempt<20&&!hovered;attempt++){
    await page.mouse.move(point.x+(attempt%2?.25:0),point.y);
    try{await inner.waitForFunction(()=>window.__editorTestHover?.action==='insert-coin',{},{timeout:150});hovered=true;}catch(error){if(error.name!=='TimeoutError')throw error;}
   }
   assert(hovered,'Browser hit testing reached the visible coin control');
   await page.mouse.click(point.x,point.y);
   await page.waitForFunction(()=>document.querySelector('#pceBindings').textContent.includes('No coin slot was opened'),{},{timeout:5000});
  }
  catch(error){
   const diagnostics={outer,button,size,point,currentOuter:await page.locator('#pceFrame').boundingBox(),top:await page.evaluate(point=>({atPoint:document.elementFromPoint(point.x,point.y)?.outerHTML.slice(0,300),bindings:document.querySelector('#pceBindings').textContent}),point),inner:await inner.evaluate(()=>({pointer:window.__editorTestPointer,hover:window.__editorTestHover,scrollY,bodyHeight:document.body.scrollHeight,viewport:{width:innerWidth,height:innerHeight},coin:document.querySelector('[data-kingsos-action="insert-coin"]').getBoundingClientRect().toJSON(),notice:document.querySelector('[data-kingsos="notice"]').textContent}))};
   fs.writeFileSync(path.join(output,'preview-pointer-failure.json'),JSON.stringify(diagnostics,null,2));await page.screenshot({path:path.join(output,'preview-pointer-failure.png'),fullPage:true});throw error;
  }
}

(async()=>{
 fs.mkdirSync(output,{recursive:true});
 const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
 try{
  const f=await fixture(browser),{page}=f;
  assert.match(await page.locator('#pceHtml').inputValue(),/data-kingsos="status"/);
  assert.equal(f.templates.length,10);assert.equal(await page.locator('#pceTemplate optgroup[label="Built-in themes"] option').count(),10);
  const writesBeforeBuiltin=f.calls.filter(call=>call.method!=='GET').length,activeBeforeBuiltin=f.active;
  await page.locator('#pceTemplate').selectOption('builtin:lite');await page.locator('[data-pce="open-theme"]').click();
  await page.waitForFunction(()=>document.querySelector('#pceStatus').textContent.startsWith('Theme opened as a local copy'));
  assert.equal(await page.locator('#pceName').inputValue(),'Lite copy');assert.equal(await page.locator('#pceDesign').inputValue(),'');assert.equal(await page.locator('#pceDirty').innerText(),'Unsaved changes');
  assert.equal(await page.locator('#pceVersion').inputValue(),'');assert.equal(await page.locator('[data-pce="publish"]').isDisabled(),true);
  assert.equal(f.calls.filter(call=>call.method!=='GET').length,writesBeforeBuiltin,'Opening a built-in is GET only');assert.deepEqual(f.active,activeBeforeBuiltin);
  await preview(page);
  assert.equal(f.calls.some(call=>call.path.startsWith('/api/public/')),false);
  await page.screenshot({path:path.join(output,'editor-starter-1440.png'),fullPage:true});

  await page.locator('[data-pce="save"]').click();
  await page.waitForFunction(()=>document.querySelector('#pceDirty').textContent==='Draft r1');
  const draft=f.designs.get(1);assert.equal(draft.id,1);assert.equal(f.versions.get(1).length,0);assert.equal(f.active.theme,'lite');
  await page.locator('[data-pce="publish"]').click();
  await page.waitForFunction(()=>document.querySelector('#pceVersion').value==='11');
  assert.equal(f.versions.get(1).length,1);assert.equal(f.active.theme,'lite','Publish never activates');

  await page.locator('[data-pce-tab="js"]').click();
  const pendingJS=draft.js+'\n// local source retained during activation';await page.locator('#pceJs').fill(pendingJS);
  f.failActivation();await page.locator('[data-pce="activate"]').click();
  await page.waitForFunction(()=>document.querySelector('#pceStatus').textContent.includes('Another owner changed'));
  assert.equal(await page.locator('#pceJs').inputValue(),pendingJS);assert.equal(f.active.theme,'lite');
  await page.locator('[data-pce="activate"]').click();
  await page.waitForFunction(()=>document.querySelector('#pceActive').textContent.startsWith('Active:'));
  assert.equal(f.active.theme,'custom-code');assert.equal(f.active.revision_id,11);assert.equal(await page.locator('#pceJs').inputValue(),pendingJS);
  assert(f.calls.some(call=>call.path==='/api/admin/settings'&&call.method==='GET'),'Activation refreshes the existing Portal settings view');
  assert.equal(await page.evaluate(()=>admin.settings.portal_theme),'custom-code');

  await page.locator('[data-pce-tab="html"]').click();await page.locator('#pceHtml').fill('<p>Local pending source</p>');
  f.failDraft();await page.locator('[data-pce="save"]').click();
  await page.waitForFunction(()=>document.querySelector('#pceStatus').textContent.includes('server draft changed'));
  assert.equal(await page.locator('#pceHtml').inputValue(),'<p>Local pending source</p>');assert.equal(f.designs.get(1).draft_revision,1);
  await page.locator('.pce-history summary').click();
  const writesBeforeRestore=f.calls.filter(call=>call.method!=='GET').length;
  await page.locator('[data-pce="restore"]').click();
  await page.waitForFunction(()=>document.querySelector('#pceStatus').textContent.includes('restored locally'));
  assert.equal(await page.locator('#pceHtml').inputValue(),draft.html);assert.equal(f.calls.filter(call=>call.method!=='GET').length,writesBeforeRestore,'Restore is a local draft');
  await page.locator('[data-pce="save"]').click();await page.waitForFunction(()=>document.querySelector('#pceDirty').textContent==='Draft r2');
  await page.locator('[data-pce="deactivate"]').click();
  await page.waitForFunction(()=>document.querySelector('#pceActive').textContent.startsWith('Built-in'));
  assert.deepEqual([f.active.theme,f.active.design_id,f.active.revision_id],['lite',1,11]);
  assert.equal(await page.locator('[data-pce="deactivate"]').isDisabled(),true);assert.equal(await page.locator('[data-pce="archive"]').isEnabled(),true);
  assert.equal((await page.locator('#pceDesign option:checked').innerText()).includes('active'),false);assert.equal((await page.locator('#pceVersion option:checked').innerText()).includes('active'),false);
  const history=copy(f.versions.get(1));await page.locator('[data-pce="archive"]').click();
  await page.waitForFunction(()=>document.querySelector('#pceStatus').textContent==='Design archived.');
  assert.equal(f.designs.get(1).archived,true);assert.deepEqual(f.versions.get(1),history);assert.equal(await page.locator('#pceDesign option').count(),1);

  await page.locator('[data-pce-tab="css"]').click();
  await page.locator('#pceCss').fill((await page.locator('#pceCss').inputValue())+'\n/* keyboard save */');
  await page.locator('#pceCss').press('Control+s');await page.waitForFunction(()=>document.querySelector('#pceDirty').textContent==='Draft r1');assert(f.designs.has(2));
  await page.locator('#pceCss').press('Control+Enter');await page.waitForFunction(()=>document.querySelector('#pceBindings').textContent.startsWith('Bindings ready'));
  await page.locator('#pceIndent').check();await page.locator('#pceCss').focus();await page.locator('#pceCss').evaluate(element=>element.setSelectionRange(0,0));await page.locator('#pceCss').press('Tab');
  assert.equal((await page.locator('#pceCss').inputValue()).startsWith('  '),true);await page.locator('#pceCss').press('Escape');assert.equal(await page.locator('#pceIndent').isChecked(),false);
  await page.locator('#pceCss').press('Tab');assert.equal(await page.locator('#pceCss').evaluate(element=>element===document.activeElement),false,'Escape restores normal Tab navigation');

  const originalCustom=copy(f.designs.get(2));await page.locator('#pceTemplate').selectOption('custom:2');
  const beforeCancelledCopy=f.calls.length,pendingCSS=await page.locator('#pceCss').inputValue();f.cancelDiscard();await page.locator('[data-pce="open-theme"]').click();
  assert.equal(f.calls.length,beforeCancelledCopy,'Unsaved cancel happens before any GET');assert.equal(await page.locator('#pceCss').inputValue(),pendingCSS);
  const beforeCustomCopy=f.calls.filter(call=>call.method!=='GET').length,activeBeforeCustom=f.active;
  await page.locator('[data-pce="open-theme"]').click();await page.waitForFunction(()=>document.querySelector('#pceStatus').textContent.startsWith('Theme opened as a local copy'));
  assert.equal(await page.locator('#pceName').inputValue(),originalCustom.name.slice(0,75).trimEnd()+' copy');assert.equal(await page.locator('#pceDesign').inputValue(),'');
  assert.equal(await page.locator('#pceCss').inputValue(),originalCustom.css);assert.equal(f.calls.filter(call=>call.method!=='GET').length,beforeCustomCopy);assert.deepEqual(f.designs.get(2),originalCustom);assert.deepEqual(f.active,activeBeforeCustom);
  await page.locator('[data-pce="save"]').click();await page.waitForFunction(()=>document.querySelector('#pceDesign').value==='3');
  assert.deepEqual(f.designs.get(2),originalCustom,'Saving a copied custom theme never updates its original');assert.equal(f.versions.get(3).length,0);assert.deepEqual(f.active,activeBeforeCustom);
  const copyRequest=f.calls.filter(call=>call.method==='POST'&&call.path===base).at(-1);assert.equal(copyRequest.body.name,originalCustom.name.slice(0,75).trimEnd()+' copy');

  // A late GET cannot replace the current draft after navigating away.
  const beforeDelayedName=await page.locator('#pceName').inputValue(),gate=f.holdTemplate();await page.locator('#pceTemplate').selectOption('builtin:neon');
  await page.locator('[data-pce="open-theme"]').click();await gate.started;assert.equal(await page.locator('#pceTemplate').isDisabled(),true);
  await page.locator('#systemTab [data-section-key="general"]').click();gate.release();await page.waitForFunction(()=>document.querySelector('#portalCodePanel').getAttribute('aria-busy')==='false');
  assert.equal(await page.locator('#pceName').inputValue(),beforeDelayedName);await page.locator('#systemTab [data-section-key="portal-code"]').click();

  // Import accepts source only; authorization, stored IDs and active pointers
  // from an exported or malicious file must never become editor state.
  const imported={format:'kingsos.portal-design',version:1,name:'Imported local',html:'<textarea></textarea><script>parent.document.body.dataset.untrusted="yes"</script>',css:'body{color:navy}/*'+'x'.repeat(100*1024)+'*/',js:'/* local imported source */',id:99,draft_revision:99,token:'must-not-export',state_token:'f'.repeat(64),permissions:{publish:true},active:{theme:'custom-code'}};
  const callsBeforeImport=f.calls.length;await page.locator('#pceImport').setInputFiles({name:'fixture.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(imported))});
  await page.waitForFunction(()=>document.querySelector('#pceStatus').textContent.startsWith('Imported locally'));
  assert.equal(f.calls.length,callsBeforeImport);assert.equal(await page.locator('#pceHtml').inputValue(),imported.html);assert.equal(await page.locator('body').getAttribute('data-untrusted'),null);
  assert.equal(await page.locator('[data-pce="publish"]').isDisabled(),true);assert.equal(await page.locator('#pceDesign').inputValue(),'');
  const [download]=await Promise.all([page.waitForEvent('download'),page.locator('[data-pce="export"]').click()]);
  const exported=JSON.parse(fs.readFileSync(await download.path(),'utf8'));
  assert.deepEqual(exported,Object.fromEntries(['format','version',...sourceKeys].map(key=>[key,imported[key]])));assert.equal(JSON.stringify(exported).includes('must-not-export'),false);

  for(const width of [320,390,768,1440]){
   await page.setViewportSize({width,height:900});await page.locator('#portalCodePanel').scrollIntoViewIfNeeded();
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,'No horizontal overflow at '+width);
   if(width<1024)for(const selector of ['#pceTemplate','#pceName','#pceDesign','#pceHtml'])assert(await page.locator(selector).evaluate(el=>parseFloat(getComputedStyle(el).fontSize))>=16,'Readable mobile input '+selector);
   for(const selector of ['#pceTemplate','[data-pce="open-theme"]','#pceDesign','#pceName','[data-pce="save"]','[data-pce="preview"]']){
    const size=await page.locator(selector).boundingBox(),minimum=width<1024||selector==='#pceTemplate'||selector.startsWith('[data-pce=')?44:32;
    assert(size.width>=44&&size.height>=minimum,selector+' usable target at '+width);
   }
   await page.screenshot({path:path.join(output,'editor-'+width+'.png'),fullPage:true});
  }
  const editorCalls=()=>f.calls.filter(call=>call.path.startsWith(base)).length;
  await page.locator('#systemTab [data-section-key="general"]').click();const beforeHidden=editorCalls();
  await page.evaluate(()=>KingsOSPortalCodeEditor.refresh());assert.equal(editorCalls(),beforeHidden,'Hidden panel refresh makes no editor requests');
  await page.locator('#systemTab [data-section-key="portal-code"]').click();
  await page.evaluate(()=>{admin.currentUser.read_only=true;window.dispatchEvent(new Event('vendo:admin-session'));});
  await page.waitForFunction(()=>document.querySelector('#pceHtml').readOnly);
  assert.equal(await page.locator('[data-pce="save"]').isDisabled(),true);assert.equal(await page.locator('[data-pce="publish"]').isDisabled(),true);
  assert.equal(await page.locator('#pceTemplate').isDisabled(),true);assert.equal(await page.locator('[data-pce="open-theme"]').isDisabled(),true);
  await page.evaluate(()=>{admin.currentUser.read_only=false;window.dispatchEvent(new Event('vendo:admin-session'));});
  await page.waitForFunction(()=>!document.querySelector('#pceHtml').readOnly&&!document.querySelector('[data-pce="save"]').disabled);
  await page.locator('[data-pce-tab="html"]').click();await page.locator('#pceHtml').fill('<p>Unsaved owner source before role downgrade</p>');
  await page.evaluate(()=>{admin.currentUser.read_only=false;admin.currentUser.role='technician';admin.currentUser.write_scopes=[];window.dispatchEvent(new Event('vendo:admin-session'));});
  await page.waitForFunction(()=>document.querySelector('#pceHtml').readOnly&&!document.querySelector('#pceHtml').value.includes('Unsaved owner source'));
  assert.equal(await page.locator('[data-pce="save"]').isDisabled(),true);assert.equal(await page.locator('[data-pce="publish"]').isDisabled(),true);assert.equal(await page.locator('[data-pce="activate"]').isDisabled(),true);
  assert.equal((await page.locator('#pceHtml').inputValue()).includes('Unsaved owner source'),false,'Session permission changes clear the previous local draft');

  assert.deepEqual(f.errors,[]);assert.deepEqual(f.external,[]);assert.deepEqual(f.unexpected,[]);assert.deepEqual(f.missing,[]);
  assert.equal(f.calls.some(call=>call.path.startsWith('/api/public/')),false);assert.equal(f.calls.some(call=>call.path==='/api/admin/settings'&&call.method!=='GET'),false);
  console.log(JSON.stringify({pass:true,actualAdmin:true,strictAdminCSP:true,trustedPreview:true,builtinCopyGetOnly:true,customCopyCreatesNew:true,unsavedCopyCancel:true,lateCopyIgnored:true,css128KiB:true,numericIds:true,publishDoesNotActivate:true,activationCAS:true,staleSourceRetained:true,deactivateRetainedPinArchive:true,historyRetained:true,importLocalOnly:true,exportSourceOnly:true,keyboard:true,readOnly:true,sameTokenDowngrade:true,hiddenNoFetch:true,noCustomerAPI:true,widths:[320,390,768,1440]}));
  await f.context.close();
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
