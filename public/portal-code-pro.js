/* Optional professional editing layer. Canonical source stays in the textareas. */
'use strict';
(()=>{
 const panel=document.getElementById('portalCodePanel'),tools=document.getElementById('pceCodeTools');
 if(!panel||!tools)return;
 const q=id=>document.getElementById(id),keys=['html','css','js'],fields=Object.fromEntries(keys.map(key=>[key,q('pce'+key[0].toUpperCase()+key.slice(1))]));
 const instances=new Map(),hosts=new Map();
 let context={generation:0,revision:'local',language:'html',visible:false,readOnly:true,busy:false},engine=null,manifest=null,loading=null,loadController=null,failed=false,bridging=false,wrap=false,theme='light',full=false,returnFocus=null,formatWorker=null,formatTask=null,nextTask=0;
 try{const value=localStorage.getItem('kingsos-code-theme');if(value==='dark'||value==='light')theme=value;}catch{}
 const notice=(text,error=false)=>{const element=q('pceProStatus');if(element){element.textContent=text;element.classList.toggle('pce-pro-error',error);}};
 const current=()=>instances.get(context.language);
 const freshContext=()=>window.KingsOSPortalCodeEditor?.context?.();
 const editable=()=>{const live=freshContext();return context.visible&&!context.readOnly&&!context.busy&&!!live?.visible&&!live.readOnly&&!live.busy&&live.generation===context.generation&&live.language===context.language&&String(live.revision||'local')===context.revision;};
 const nonce=()=>{const value=document.querySelector('meta[name="kingsos-editor-style-nonce"]')?.content||'';return /^[A-Za-z0-9+/]{24}$/.test(value)?value:null;};
 const sourceBytes=value=>new TextEncoder().encode(value).length;
 function controls(){
  const ready=!!current()&&context.visible;
  tools.querySelectorAll('[data-pce-pro]').forEach(button=>{
   const action=button.dataset.pcePro;button.disabled=!ready||(action==='format'&&(!editable()||!!formatTask));
   if(action==='format')button.textContent=formatTask?'Formatting…':'Format';
   if(action==='wrap')button.setAttribute('aria-pressed',String(wrap));
   if(action==='fullscreen'){button.setAttribute('aria-pressed',String(full));button.textContent=full?'Exit full screen':'Full screen';}
  });
  if(q('pceEditorTheme')){q('pceEditorTheme').value=theme;q('pceEditorTheme').disabled=!ready;}
  panel.dataset.codeTheme=theme;
 }
 function clearViews(){
  for(const instance of instances.values())instance.destroy();instances.clear();
  for(const host of hosts.values())host.remove();hosts.clear();
  for(const key of keys){fields[key]?.classList.remove('pce-source-enhanced');if(fields[key])fields[key].hidden=key!==context.language;}
  if(q('pceCursor'))q('pceCursor').textContent='Ln 1, Col 1';
 }
 function fullscreen(value){
  if(value&&(!current()||!context.visible))return;
  if(value===full)return;full=value;panel.classList.toggle('pce-code-fullscreen',full);document.body.classList.toggle('pce-pro-fullscreen-open',full);
  if(full){returnFocus=document.activeElement;current()?.focus();notice('Full screen · press Escape to return.');}
  else if(context.visible&&returnFocus?.isConnected){returnFocus.focus();returnFocus=null;}
  requestAnimationFrame(()=>current()?.measure());controls();
 }
 function cancelFormat(message){
  if(formatTask){clearTimeout(formatTask.timer);formatTask=null;formatWorker?.terminate();formatWorker=null;if(message)notice(message);}
  controls();
 }
 function stopFormatter(){cancelFormat();formatWorker?.terminate();formatWorker=null;}
 function abortLoad(){loadController?.abort();loadController=null;}
 function fallback(message){clearViews();panel.dataset.codePro='fallback';notice(message,true);controls();}
 function engineShape(value){return value&&value.version===1&&typeof value.create==='function';}
 async function assets(signal){
  if(manifest)return manifest;
  const response=await fetch('/assets/editor-dist/manifest.json',{credentials:'same-origin',cache:'no-cache',signal});if(!response.ok)throw Error('Editor manifest unavailable.');
  const value=await response.json();
  if(value?.version!==1||!/^portal-code-engine\.[a-f0-9]{12}\.js$/.test(value.engine||'')||!/^portal-code-format-worker\.[a-f0-9]{12}\.js$/.test(value.formatter||''))throw Error('Invalid editor manifest.');
  manifest=value;return value;
 }
 function script(name,signal){return new Promise((resolve,reject)=>{
  const node=document.createElement('script');node.src='/assets/editor-dist/'+name;node.async=true;
  const cleanup=()=>{node.onload=null;node.onerror=null;signal.removeEventListener('abort',abort);};
  const abort=()=>{cleanup();node.remove();reject(new DOMException('Editor closed.','AbortError'));};
  node.onload=()=>{cleanup();resolve();};node.onerror=()=>{cleanup();node.remove();reject(Error('Editor engine unavailable.'));};
  signal.addEventListener('abort',abort,{once:true});if(signal.aborted){abort();return;}document.head.append(node);
 });}
 async function ensureEngine(){
  if(engine||loading||failed||!context.visible)return;
  if(!nonce()){fallback('Basic editor · advanced styling needs a fresh secure administrator page.');return;}
  if(typeof Worker!=='function'||typeof TextEncoder!=='function'){fallback('Basic editor · advanced tools are unavailable in this browser.');return;}
  const controller=new AbortController();loadController=controller;panel.dataset.codePro='loading';notice('Loading local code tools…');
  loading=(async()=>{
   try{
    const value=await assets(controller.signal);if(controller.signal.aborted||!context.visible)return;
    if(!engineShape(window.KingsOSPortalCodeEngine))await script(value.engine,controller.signal);
    if(controller.signal.aborted||!context.visible)return;
    if(!engineShape(window.KingsOSPortalCodeEngine))throw Error('Editor engine did not initialize.');
    engine=window.KingsOSPortalCodeEngine;mount();notice('Code tools ready · Ctrl/Cmd+F find · Ctrl+Space complete · Shift+Alt+F format.');
   }catch(error){if(error.name!=='AbortError'){failed=true;fallback('Basic editor · advanced tools could not load. Reload to retry.');}}
   finally{if(loadController===controller)loadController=null;loading=null;controls();if(controller.signal.aborted&&context.visible&&!engine&&!failed)queueMicrotask(ensureEngine);}
  })();
  await loading;
 }
 function escape(){
  if(full){fullscreen(false);return true;}
  if(q('pceIndent')?.checked){q('pceIndent').checked=false;notice('Tab indentation off · Tab moves keyboard focus.');return true;}
  return false;
 }
 function mount(){
  if(!engine||!context.visible)return;
  const key=context.language,field=fields[key];if(!field)return;
  if(!instances.has(key)){
   const host=document.createElement('div');host.className='pce-cm-host';host.dataset.language=key;field.after(host);hosts.set(key,host);
   const generation=context.generation;
   try{
    const instance=engine.create({parent:host,source:field.value,language:key,nonce:nonce(),readOnly:context.readOnly||context.busy,wrap,theme,
     indentEnabled:()=>!!q('pceIndent')?.checked,onEscape:escape,
     onCursor:value=>{if(context.visible&&context.language===key&&q('pceCursor'))q('pceCursor').textContent='Ln '+value.line+', Col '+value.column;},
     onChange:value=>{
      if(bridging||context.generation!==generation||context.language!==key||!editable())return;
      cancelFormat('Formatting canceled · source changed.');field.value=value;bridging=true;
      try{field.dispatchEvent(new Event('input',{bubbles:true}));}finally{bridging=false;}
     }
    });instances.set(key,instance);field.classList.add('pce-source-enhanced');
   }catch{host.remove();hosts.delete(key);failed=true;fallback('Basic editor · code tools could not initialize. Your source is retained.');return;}
  }
  for(const [language,host]of hosts){host.hidden=language!==key;const instance=instances.get(language);instance.configure({readOnly:context.readOnly||context.busy,wrap,theme});if(instance.getSource()!==fields[language].value)instance.setSource(fields[language].value);}
  panel.dataset.codePro='ready';controls();
 }
 function formatResult(event){
  const task=formatTask,data=event.data;if(!task||!data||data.id!==task.id||data.language!==task.language)return;
  clearTimeout(task.timer);formatTask=null;controls();
  if(task.generation!==context.generation||task.revision!==context.revision||context.language!==task.language||!editable()||fields[task.language].value!==task.source){notice('Formatting canceled · the draft changed.');return;}
  if(data.ok!==true||typeof data.source!=='string'){
   const issue=data.error||{},where=Number.isSafeInteger(issue.line)?' at line '+issue.line+(Number.isSafeInteger(issue.column)?', column '+issue.column:''):'';
   notice('Cannot format'+where+': '+String(issue.message||'Review the syntax first.').slice(0,500),true);return;
  }
  const limits={html:128*1024,css:256*1024,js:64*1024};
  if(sourceBytes(data.source)>limits[task.language]||keys.reduce((total,key)=>total+sourceBytes(key===task.language?data.source:fields[key].value),0)>384*1024){notice('Formatted code exceeds the source limits. Your draft is unchanged.',true);return;}
  if(data.source===task.source){notice('Already formatted · no source changes.');return;}
  if(current()?.replaceSource(data.source))notice('Formatted '+task.language.toUpperCase()+' · undo once to restore the previous source.');
 }
 async function format(){
  if(!current()||!editable()||formatTask)return;
  const task={id:++nextTask,generation:context.generation,revision:context.revision,language:context.language,source:fields[context.language].value,timer:null};formatTask=task;controls();notice('Formatting '+task.language.toUpperCase()+' locally…');
  try{
   const value=await assets();if(formatTask!==task||!editable())return;
   if(!formatWorker){const worker=new Worker('/assets/editor-dist/'+value.formatter);formatWorker=worker;worker.addEventListener('message',formatResult);worker.addEventListener('error',()=>{if(formatWorker!==worker)return;cancelFormat();worker.terminate();formatWorker=null;notice('Formatter unavailable · your source is unchanged. Try again.',true);});}
   task.timer=setTimeout(()=>{if(formatTask===task){cancelFormat();notice('Formatting timed out · your source is unchanged. Try a smaller file.',true);}},12000);
   formatWorker.postMessage({id:task.id,language:task.language,source:task.source});
  }catch{if(formatTask===task){cancelFormat();notice('Formatter unavailable · your source is unchanged.',true);}}
 }
 function sync(value){
  if(!value||typeof value!=='object')return;
  const previous=context;context={generation:value.generation,revision:String(value.revision||'local'),language:keys.includes(value.language)?value.language:'html',visible:!!value.visible,readOnly:!!value.readOnly,busy:!!value.busy};
  if(previous.generation!==context.generation){stopFormatter();fullscreen(false);clearViews();}
  if(!context.visible){abortLoad();stopFormatter();fullscreen(false);clearViews();panel.dataset.codePro='idle';controls();return;}
  if(formatTask&&(previous.language!==context.language||!editable()||fields[formatTask.language].value!==formatTask.source))cancelFormat('Formatting canceled · the editor changed.');
  if(!context.busy&&context.readOnly&&!previous.readOnly)fullscreen(false);
  if(bridging){controls();return;}
  if(engine)mount();else ensureEngine();controls();
 }
 tools.addEventListener('click',event=>{
  const button=event.target.closest('[data-pce-pro]');if(!button||button.disabled)return;
  switch(button.dataset.pcePro){case'format':format();break;case'search':current()?.search();break;case'wrap':wrap=!wrap;for(const instance of instances.values())instance.configure({wrap});controls();break;case'fullscreen':fullscreen(!full);break;}
 });
 q('pceEditorTheme')?.addEventListener('change',event=>{theme=event.target.value==='dark'?'dark':'light';try{localStorage.setItem('kingsos-code-theme',theme);}catch{}for(const instance of instances.values())instance.configure({theme});controls();});
 panel.addEventListener('keydown',event=>{if(event.altKey&&event.shiftKey&&!event.ctrlKey&&!event.metaKey&&event.key.toLowerCase()==='f'){event.preventDefault();format();}});
 document.addEventListener('keydown',event=>{if(event.key==='Escape'&&full){event.preventDefault();fullscreen(false);}},true);
 window.addEventListener('vendo:admin-session',()=>{const value=freshContext();if(value)sync(value);});
 window.KingsOSCodePro={sync,destroy(){context={...context,visible:false};abortLoad();stopFormatter();fullscreen(false);clearViews();controls();}};
 controls();const initial=window.KingsOSPortalCodeEditor?.context?.();if(initial)sync(initial);
})();
