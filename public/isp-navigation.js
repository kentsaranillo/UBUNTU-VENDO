/* Presentation bridge: server authorization remains authoritative. */
'use strict';
(()=>{
 const app=document.getElementById('adminApp'),panel=document.getElementById('ispTab'),selector=document.getElementById('adminWorkspaceSelector'),vendo=document.getElementById('vendoModuleNav'),isp=document.getElementById('ispWorkspaceNav'),title=document.getElementById('pageTitle');
 if(!app||!panel||!selector||!vendo||!isp)return;
 const groups=new Set(['overview','customers','billing','network','support']);
 const toolViews=new Set(['overview','customers','billing','payments','recurring','reports','nms','ftth','incidents','devices','work','support','inventory','configuration','plans','settings','setup','radius']);
 const linkedParams=new URLSearchParams(location.search),advanced=linkedParams.getAll('isp_view').length===1&&toolViews.has(linkedParams.get('isp_view'));
 const workspaceViews={overview:'overview',customers:'customers',billing:'billing',network:'network',support:'operations',configuration:'settings'};
 function openWorkspace(group='overview'){const state=identity();if(!state?.token||!state.currentUser?.modules?.includes('isp')||app.classList.contains('hidden'))return;const branch=document.getElementById('ispBranch')?.value;if(/^[a-f0-9-]{36}$/i.test(branch||''))sessionStorage.setItem('vendo_erp_branch_'+(state.currentUser.id||state.currentUser.username),branch);location.assign('/isp#'+(workspaceViews[group]||'overview'));}
 let bridgeReady=window.vendoIspNavigationReady===true,lastView=null,pending=null,session='',syncing=false;
 const identity=()=>typeof admin==='object'?admin:null;
 const firstVendo=modules=>[...vendo.querySelectorAll('[data-tab]')].map(b=>b.dataset.tab).find(key=>key!=='isp'&&modules.includes(key));
 const switchModule=name=>{if(typeof switchTab==='function')switchTab(name);};
 function broadcast(detail){if(!bridgeReady){pending=detail;return;}window.dispatchEvent(new CustomEvent('vendo:isp-navigate',{detail}));}
 function synchronize(){
  if(syncing)return;syncing=true;
  try{
   const state=identity(),modules=state?.currentUser?.modules||[],authenticated=Boolean(state?.token&&state.currentUser&&!app.classList.contains('hidden')),permitted=authenticated&&modules.includes('isp');
   const signature=state?.token||'';if(signature!==session){session=signature;lastView=null;pending=null;}
   const hash=location.hash.slice(1);
   if(authenticated&&!modules.includes(hash)){const fallback=firstVendo(modules)||(permitted?'isp':null);if(fallback)switchModule(fallback);}
   else if(permitted&&hash==='isp'&&!panel.classList.contains('active'))switchModule('isp');
   else if(authenticated&&hash!=='isp'&&panel.classList.contains('active')&&modules.includes(hash))switchModule(hash);
   if(permitted&&location.hash==='#isp'&&!advanced){openWorkspace('overview');return;}
   const active=Boolean(permitted&&location.hash==='#isp'&&panel.classList.contains('active'));
   document.body.dataset.adminWorkspace=active?'isp':'vendo';document.body.dataset.ispNavigationEnhanced=String(active&&bridgeReady);
   selector.hidden=!permitted;isp.hidden=!active;vendo.hidden=active;
   selector.querySelectorAll('[data-admin-workspace]').forEach(button=>{button.setAttribute('aria-pressed',String(button.dataset.adminWorkspace===(active?'isp':'vendo')));button.disabled=button.dataset.adminWorkspace==='vendo'&&!firstVendo(modules);});
   let currentButton=null;isp.querySelectorAll('[data-isp-shell-group],[data-isp-shell-view]').forEach(button=>{const current=active&&(button.dataset.ispShellView?lastView?.view==='configuration'||lastView?.group==='configuration':button.dataset.ispShellGroup===(lastView?.group||'overview'));button.classList.toggle('active',!!current);if(current){button.setAttribute('aria-current','page');currentButton=button;}else button.removeAttribute('aria-current');});
   if(currentButton&&isp.scrollWidth>isp.clientWidth){const outer=isp.getBoundingClientRect(),inner=currentButton.getBoundingClientRect();if(inner.left<outer.left)isp.scrollLeft+=inner.left-outer.left;else if(inner.right>outer.right)isp.scrollLeft+=inner.right-outer.right;}
   if(active){const text=lastView?.title||'Today';if(title.textContent!==text)title.textContent=text;}
   else if(authenticated&&typeof titles==='object'){const text=titles[location.hash.slice(1)];if(text&&title.textContent!==text)title.textContent=text;}
  }finally{syncing=false;}
 }
 function enterIsp(detail){openWorkspace(detail?.view==='configuration'?'configuration':detail?.group||'overview');}
 document.addEventListener('click',event=>{if(!event.target.closest('[data-tab="isp"]'))return;const state=identity();if(!state?.token||!state.currentUser?.modules?.includes('isp')||app.classList.contains('hidden'))return;event.preventDefault();event.stopImmediatePropagation();openWorkspace('overview');},true);
 document.querySelector('.admin-brand')?.addEventListener('click',event=>{const state=identity();if(!state?.token||!state.currentUser||app.classList.contains('hidden'))return;event.preventDefault();event.stopImmediatePropagation();if(document.body.dataset.adminWorkspace==='isp')enterIsp({group:'overview'});else{const modules=state.currentUser.modules||[],target=modules.includes('overview')?'overview':firstVendo(modules);if(target)switchModule(target);synchronize();}},true);
 selector.addEventListener('click',event=>{const button=event.target.closest('[data-admin-workspace]');if(!button||button.disabled)return;if(button.dataset.adminWorkspace==='isp')enterIsp(lastView?.group==='configuration'?{view:'configuration'}:{group:lastView?.group||'overview'});else{const modules=identity()?.currentUser?.modules||[],target=modules.includes('overview')?'overview':firstVendo(modules);if(target)switchModule(target);synchronize();}});
 isp.addEventListener('click',event=>{const button=event.target.closest('[data-isp-shell-group],[data-isp-shell-view]');if(button)enterIsp(button.dataset.ispShellView?{view:'configuration'}:{group:button.dataset.ispShellGroup});});
 window.addEventListener('vendo:isp-ready',()=>{bridgeReady=true;synchronize();if(pending){const detail=pending;pending=null;const state=identity();if(state?.token&&state.currentUser?.modules?.includes('isp')&&location.hash==='#isp')broadcast(detail);}});
 window.addEventListener('vendo:isp-view',event=>{const d=event.detail;if(!d||typeof d.title!=='string'||!d.title||d.title.length>120||!groups.has(d.group)&&d.group!=='configuration')return;const state=identity();if(!state?.token||!state.currentUser?.modules?.includes('isp')||app.classList.contains('hidden'))return;bridgeReady=true;lastView={view:String(d.view||''),group:d.group,title:d.title};synchronize();if(pending){const detail=pending;pending=null;if(location.hash==='#isp')broadcast(detail);}});
 window.addEventListener('vendo:admin-session',synchronize);window.addEventListener('hashchange',synchronize);
 new MutationObserver(synchronize).observe(app,{attributes:true,attributeFilter:['class']});new MutationObserver(synchronize).observe(panel,{attributes:true,attributeFilter:['class']});
 new MutationObserver(synchronize).observe(title,{childList:true,subtree:true,characterData:true});
 document.addEventListener('click',event=>{if(event.target.closest('[data-tab]')||event.target.closest('.admin-brand'))queueMicrotask(synchronize);});
 synchronize();
})();
