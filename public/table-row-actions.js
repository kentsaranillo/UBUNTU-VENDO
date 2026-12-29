/* Compact mobile actions; invoke the original controls so handlers and confirmations stay intact. */
'use strict';
(()=>{
 if(window.vendoTableActions)return;
 const mobile=matchMedia('(max-width:767px)'),states=new WeakMap();let opened=null;
 const compactMode=()=>mobile.matches||document.body.classList.contains('ks-approved');
 const mark=(el,name,on)=>{if(el.classList.contains(name)!==on)el.classList.toggle(name,on);};
 const attr=(el,name,value)=>{if(el.getAttribute(name)!==value)el.setAttribute(name,value);};
 const label=button=>button.getAttribute('aria-label')||button.title||button.textContent.trim();
 const disabled=button=>button.disabled||button.getAttribute('aria-disabled')==='true';
 const available=source=>[...source.querySelectorAll('button,a')].filter(button=>!button.closest('[hidden],.rbac-hidden,.hidden')&&getComputedStyle(button).display!=='none'&&getComputedStyle(button).visibility!=='hidden');
 const invoke=button=>{if(button.isConnected&&!disabled(button)){close(true);button.click();}};
 function close(focus=false){
  if(!opened)return;const {menu,state}=opened;opened=null;menu.remove();attr(state.more,'aria-expanded','false');state.more.removeAttribute('aria-controls');
  if(focus&&state.more.isConnected)state.more.focus({preventScroll:true});
 }
 function open(state){
  if(opened?.state===state){close(true);return;}close();
  if(!compactMode()||!state.cell.isConnected)return;
  const menu=document.createElement('div');menu.id='vendoTableActionMenu';menu.className='table-row-menu';menu.setAttribute('role','menu');menu.setAttribute('aria-labelledby','vendoTableActionTitle');menu.tabIndex=-1;
  const heading=document.createElement('div');heading.id='vendoTableActionTitle';heading.className='table-row-menu-title';heading.textContent=state.details||state.name;menu.append(heading);
  const primaryRect=state.primary.getBoundingClientRect(),primaryStyle=getComputedStyle(state.primary),primaryVisible=!state.primary.hidden&&primaryRect.width>0&&primaryRect.height>0&&primaryStyle.display!=='none'&&primaryStyle.visibility!=='hidden';
  for(const source of available(state.source)){
   if(source===state.primarySource&&primaryVisible)continue;
   const item=document.createElement('button');item.type='button';item.className='table-row-menu-item';item.setAttribute('role','menuitem');item.tabIndex=-1;item.disabled=disabled(source);mark(item,'danger',source.classList.contains('danger'));
   const icon=source.querySelector('svg')?.cloneNode(true);if(icon)menu.appendChild(item).append(icon);else menu.append(item);
   const text=document.createElement('span');text.textContent=label(source);item.append(text);item.onclick=()=>{if(available(state.source).includes(source))invoke(source);};
  }
  document.body.append(menu);opened={menu,state};attr(state.more,'aria-expanded','true');attr(state.more,'aria-controls',menu.id);
  const visual=window.visualViewport,top=visual?.offsetTop||0,bottom=top+(visual?.height||innerHeight),anchor=state.more.getBoundingClientRect();
  opened.anchor=anchor;
  menu.style.setProperty('--row-menu-height',Math.max(100,bottom-top-16)+'px');
  const box=menu.getBoundingClientRect(),x=Math.max(8,Math.min(anchor.right-box.width,innerWidth-box.width-8));
  const y=Math.max(top+8,Math.min(bottom-box.height-8,bottom-anchor.bottom>=Math.min(160,box.height)?anchor.bottom+4:anchor.top-box.height-4));
  menu.style.setProperty('--row-menu-x',x+'px');menu.style.setProperty('--row-menu-y',y+'px');
  menu.addEventListener('keydown',event=>{
   if(event.key==='Escape'){event.preventDefault();close(true);return;}
   if(event.key==='Tab'){close(true);return;}
   if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
   event.preventDefault();const items=[...menu.querySelectorAll('button:not(:disabled)')],index=items.indexOf(document.activeElement);if(!items.length)return;
   const next=event.key==='Home'?0:event.key==='End'?items.length-1:(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length;items[next].focus();
  });
  (menu.querySelector('button:not(:disabled)')||menu).focus({preventScroll:true});
 }
 function button(className){const el=document.createElement('button');el.type='button';el.className='mini-button workspace-action workspace-icon-only '+className;return el;}
 function prepare(cell){
  const source=cell.querySelector(':scope>.table-actions:not(.table-actions-compact)');if(!source)return null;
  let state=states.get(cell);
  if(!compactMode()){mark(cell,'table-actions-mobile',false);if(opened?.state===state)close();return source;}
  const choices=available(source);
  if(!state&&choices.length>1){
   const tray=document.createElement('div');tray.className='table-actions table-actions-compact';
   const primary=button('table-action-primary'),more=button('table-action-more');
   more.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5h.01M12 12h.01M12 19h.01"/></svg>';
   more.setAttribute('aria-haspopup','menu');more.setAttribute('aria-expanded','false');tray.append(primary,more);cell.append(tray);
   state={cell,source,tray,primary,more,signature:''};states.set(cell,state);mark(source,'table-actions-source',true);
   primary.onclick=()=>{if(available(state.source).includes(state.primarySource))invoke(state.primarySource);};more.onclick=()=>open(state);more.onkeydown=event=>{if(event.key==='ArrowDown'){event.preventDefault();if(opened?.state!==state)open(state);}};
  }
  if(!state)return source;
  const compact=compactMode()&&choices.length>1;mark(cell,'table-actions-mobile',compact);
  if(!compact){if(opened?.state===state)close();return source;}
  const identity=cell.parentElement.querySelector('.table-pin-name'),strong=identity?.querySelector('strong'),field=identity?.querySelector('select,input:not([type=password]):not([type=hidden])');
  state.name=(field?.value||strong?.textContent||identity?.textContent||'Record').trim().slice(0,120);
  state.details=strong?[strong.textContent,...[...identity.querySelectorAll('small')].map(el=>el.textContent)].join('\n'):state.name;
  state.primarySource=choices.find(el=>!disabled(el)&&el.matches('[data-coin-trace-mac],[data-session-action=pause],[data-session-action=resume],[data-session-action=unblock],[data-station-view]'))||choices.find(el=>!disabled(el)&&!el.classList.contains('danger'))||choices[0];
  const signature=choices.map(el=>label(el)+':'+disabled(el)+':'+el.className).join('|');
  if(signature!==state.signature){
   if(opened?.state===state)close(true);state.signature=signature;
   const icon=state.primarySource.querySelector('svg')?.cloneNode(true);state.primary.replaceChildren(...(icon?[icon]:[document.createTextNode(label(state.primarySource).split(' ')[0])]));
  }
  if(state.primary.disabled!==disabled(state.primarySource))state.primary.disabled=disabled(state.primarySource);attr(state.primary,'aria-label',label(state.primarySource));attr(state.primary,'title',label(state.primarySource));mark(state.primary,'danger',state.primarySource.classList.contains('danger'));
  attr(state.more,'aria-label','More actions for '+state.name);attr(state.more,'title','More actions');
  return state.tray;
 }
 window.vendoTableActions={prepare,defer(body,valid){if(!opened||opened.state.cell.closest('tbody')?.id!==body)return false;if(valid&&!valid(opened.state.primarySource)){close();return false;}return true;},fit(cell,showPrimary){const state=states.get(cell);if(state&&state.primary.hidden===showPrimary)state.primary.hidden=!showPrimary;},sync(){if(opened&&(!compactMode()||!opened.state.cell.isConnected||!opened.state.more.getClientRects().length))close();}};
 document.addEventListener('click',event=>{if(opened&&!opened.menu.contains(event.target)&&!opened.state.more.contains(event.target))close();},true);
 window.addEventListener('scroll',event=>{if(opened?.anchor&&!opened.menu.contains(event.target)){const rect=opened.state.more.getBoundingClientRect();if(Math.abs(rect.x-opened.anchor.x)>1||Math.abs(rect.y-opened.anchor.y)>1)close();}},true);
 window.addEventListener('resize',()=>close());
})();
