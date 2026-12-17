'use strict';
(()=>{
 const sidebar=document.getElementById('adminSidebar'),toggle=document.getElementById('adminNavToggle'),backdrop=document.getElementById('adminNavBackdrop'),search=document.getElementById('adminModuleSearch'),results=document.getElementById('adminModuleResults'),title=document.getElementById('pageTitle'),current=document.getElementById('workspaceCurrent');
 if(!sidebar||!toggle||!search)return;
 function navigation(open,{restore=false}={}){
  document.body.classList.toggle('admin-nav-open',open);toggle.setAttribute('aria-expanded',String(open));toggle.setAttribute('aria-label',open?'Close navigation':'Open navigation');backdrop.hidden=!open;
  if(open)sidebar.querySelector('.nav-button:not([hidden]):not(.rbac-hidden)')?.focus();else if(restore)toggle.focus();
 }
 toggle.addEventListener('click',()=>navigation(toggle.getAttribute('aria-expanded')!=='true'));backdrop.addEventListener('click',()=>navigation(false,{restore:true}));
 sidebar.addEventListener('click',event=>{if(event.target.closest('[data-tab],.admin-brand,#logoutButton'))navigation(false);});
 const desktop=matchMedia('(min-width:1024px)');desktop.addEventListener('change',()=>navigation(false));
 function closeResults(){results.hidden=true;search.setAttribute('aria-expanded','false');}
 function find(){
  const query=search.value.trim().toLowerCase();results.replaceChildren();if(!query){closeResults();return;}
  const items=[...sidebar.querySelectorAll('[data-tab]')].filter(button=>!button.hidden&&!button.closest('[hidden],.rbac-hidden')&&button.textContent.toLowerCase().includes(query));
  for(const source of items){const button=document.createElement('button');button.type='button';button.textContent=source.textContent.trim();button.addEventListener('click',()=>{source.click();search.value='';closeResults();navigation(false);title.focus({preventScroll:true});});results.append(button);}
  if(!items.length){const empty=document.createElement('p');empty.textContent='No matching modules';results.append(empty);}
  results.hidden=false;search.setAttribute('aria-expanded','true');
 }
 search.addEventListener('input',find);search.addEventListener('keydown',event=>{if(event.key==='ArrowDown'){event.preventDefault();results.querySelector('button')?.focus();}else if(event.key==='Escape'){closeResults();search.blur();}});
 document.addEventListener('pointerdown',event=>{if(!event.target.closest('.module-finder'))closeResults();});
 document.addEventListener('keydown',event=>{
  if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'&&!document.getElementById('adminApp').classList.contains('hidden')){event.preventDefault();search.focus();search.select();}
  if(event.key==='Escape'){closeResults();if(document.body.classList.contains('admin-nav-open'))navigation(false,{restore:true});}
  if(event.key==='Tab'&&document.body.classList.contains('admin-nav-open')&&!desktop.matches){const controls=[...sidebar.querySelectorAll('a,button,input')].filter(el=>!el.hidden&&!el.disabled&&!el.closest('[hidden],.rbac-hidden')&&getComputedStyle(el).visibility!=='hidden'),first=controls[0],last=controls.at(-1);if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}}
 });
 title.tabIndex=-1;function breadcrumb(){current.textContent=title.textContent;}
 new MutationObserver(breadcrumb).observe(title,{childList:true,characterData:true,subtree:true});breadcrumb();
 document.addEventListener('vendo:admin-session',()=>{navigation(false);closeResults();search.value='';});
})();
