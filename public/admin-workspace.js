/* Compact admin presentation; customer portal previews are excluded. */
'use strict';
(()=>{
 if(window.vendoWorkspaceUiLoaded)return;window.vendoWorkspaceUiLoaded=true;
 const modules=[...document.querySelectorAll('.tab-panel')];
 const paths={info:'M12 11v6M12 7h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',network:'M4 6h16v5H4zM12 11v5M3 20v-4h18v4M7 8h.01',route:'M4 5h6v6H4zM14 13h6v6h-6zM10 8h7v5M7 11v6h7',speed:'M4 18a9 9 0 1 1 16 0M12 15l5-7M5 18h14',eye:'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',pause:'M8 5v14M16 5v14',play:'m7 4 14 8-14 8z',back:'m15 5-7 7 7 7',next:'m9 5 7 7-7 7',filter:'M4 5h16l-6 7v6l-4 2v-8Z',export:'M12 3v12m-4-4 4 4 4-4M4 16v5h16v-5',print:'M7 8V3h10v5M7 17H4V9h16v8h-3M7 14h10v7H7z',add:'M12 4v16M4 12h16',save:'M4 3h13l4 4v14H3V3h1M7 3v6h10V3M7 21v-7h10v7',reset:'M20 7v5h-5M20 12a8 8 0 1 0-2 5M20 7l-3-3',delete:'M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5',edit:'m15 4 5 5M4 20l5-1L20 8a2.8 2.8 0 0 0-4-4L5 15l-1 5Z',shield:'M12 2 3 6v6c0 6 9 10 9 10s9-4 9-10V6ZM8 12l3 3 5-6',settings:'M4 7h16M4 17h16M8 4v6M16 14v6',wallet:'M3 5h18v15H3ZM3 9h18M16 13h5v4h-5Z',power:'M12 2v10M6 5a9 9 0 1 0 12 0',activity:'M3 12h4l3-8 4 16 3-8h4'};
 Object.assign(paths,{disconnect:'M12 2v10M6 5a9 9 0 1 0 12 0',block:'M5.6 5.6l12.8 12.8M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0'});
 paths.star='m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9Z';
 const svg=name=>{const el=document.createElementNS('http://www.w3.org/2000/svg','svg');el.setAttribute('viewBox','0 0 24 24');el.setAttribute('class','workspace-action-icon');el.setAttribute('aria-hidden','true');const path=document.createElementNS(el.namespaceURI,'path');path.setAttribute('d',paths[name]||paths.settings);el.append(path);return el;};
 const eligible=el=>el&&!el.closest('#portalEditorPreview')&&el.closest('.workspace-module');
 modules.forEach(el=>el.classList.add('workspace-module'));
 const utilities={filterSales:['filter','Filter sales'],exportSales:['export','Export sales CSV'],filterVouchers:['filter','Filter vouchers'],exportVouchers:['export','Export vouchers CSV'],remoteRefresh:['reset','Refresh remote access']};
 Object.assign(utilities,{openCustomerVlanCreate:['add','Create customer VLAN'],refreshFirmwareStatus:['reset','Refresh firmware status'],checkVlans:['shield','Check VLAN health'],resetRateSelection:['reset','Reset unsaved rate selections'],setDefaultRates:['save','Set selected packages as defaults'],useDefaultRates:['reset','Inherit default rates for this station'],interfacePagePrevious:['back','Previous interfaces'],interfacePageNext:['next','Next interfaces']});
 Object.assign(utilities,{addRate:['add','Add rate'],saveAssignments:['save','Save station rates'],applyRatesAll:['network','Apply rates to all vendos'],reprintVoucherBatch:['print','Reprint voucher batch'],printSelectedVouchers:['print','Print selected vouchers'],deleteVoucherCount:['delete','Delete unused vouchers by quantity'],deleteSelectedVouchers:['delete','Delete selected vouchers'],deleteVoucherBatch:['delete','Delete voucher batch']});
 utilities.clearSelectedSessions=['reset','Clear customer selection'];
 utilities.setDefaultRates=['star','Set selected packages as defaults'];utilities.useDefaultRates=['export','Inherit default rates for this station'];
 const commands={openCustomerVlanCreate:'add',checkVlans:'shield',addWanSource:'network',addWan:'add',addPbrPolicy:'route',addRate:'add',printVouchers:'print',printSelectedVouchers:'print',reprintVoucherBatch:'print',saveAssignments:'save',setDefaultRates:'save',useDefaultRates:'reset',resetRateSelection:'reset',applyRatesAll:'save',resetSales:'reset',deleteSelectedVouchers:'delete',deleteVoucherBatch:'delete',deleteVoucherCount:'delete',backupNow:'add',deleteSelectedBackups:'delete',updateCheck:'reset',updateInstall:'export',remoteSetup:'shield',deployAllFirmware:'export',rebootServer:'reset',shutdownServer:'power'};
 const sectionIcons={liveflow:'activity',health:'activity',wan:'route',customers:'network',diagnostics:'settings',changes:'save',overview:'eye',interfaces:'network',multiwan:'route',routing:'route',bandwidth:'speed',dhcp:'network',vlans:'network',roles:'settings',access:'shield',portal:'edit','portal-code':'edit',advertising:'activity',payments:'wallet',integrations:'shield',remote:'shield',updates:'export',power:'power',backups:'save',firmware:'settings',generate:'add',manage:'print',transactions:'wallet',performance:'activity',health:'activity'};
 const labels={salesFrom:'From date',salesTo:'To date',salesMachine:'Station',salesMethod:'Payment method',voucherBatchFilter:'Batch code',voucherStatusFilter:'Voucher status'};
 for(const [id,label]of Object.entries(labels)){const input=document.getElementById(id);if(!eligible(input)||input.closest('label'))continue;const wrapper=document.createElement('label');wrapper.className='workspace-filter-field';const text=document.createElement('span');text.textContent=label;input.before(wrapper);wrapper.append(text,input);}
 function addIcon(button,name,iconOnly,label){
  if(!eligible(button)||button.classList.contains('station-icon-button')||button.classList.contains('session-icon-button'))return;
  if(!iconOnly)for(const node of button.childNodes)if(node.nodeType===3)node.textContent=node.textContent.replace(/^\s*[＋↻✎]\s*(?=\S)/,'');
  if(!button.querySelector(':scope > .workspace-action-icon'))button.prepend(svg(name));
  button.classList.add('workspace-action');
  if(iconOnly&&!button.classList.contains('workspace-icon-only')){
   const text=label||button.getAttribute('aria-label')||button.textContent.trim();button.setAttribute('aria-label',text);button.title=text;
   const hidden=document.createElement('span');hidden.className='workspace-sr-only';hidden.textContent=text;
   [...button.childNodes].forEach(node=>{if(node.nodeType===3||node.nodeType===1&&!node.classList.contains('workspace-action-icon'))node.remove();});button.append(hidden);button.classList.add('workspace-icon-only');
  }
 }
 function decorate(){
  document.querySelectorAll('#activityTab #eventList>.activity-item').forEach((row,index)=>{row.dataset.eventLevel=admin.data?.events?.[index]?.level||'info';});
  for(const [id,[name,label]]of Object.entries(utilities))addIcon(document.getElementById(id),name,true,label);
  for(const [id,name]of Object.entries(commands))if(!utilities[id])addIcon(document.getElementById(id),name,false);
  modules.forEach(root=>{
   root.querySelectorAll('.module-tab').forEach(button=>addIcon(button,sectionIcons[button.dataset.sectionKey]||'settings',false));
   root.querySelectorAll('[data-rate-edit],[data-rate-delete],[data-voucher-delete],[data-seller-delete],[data-backup-download],[data-backup-verify],[data-backup-restore]').forEach(button=>{
    const name=button.hasAttribute('data-rate-edit')?'edit':button.hasAttribute('data-backup-download')?'export':button.hasAttribute('data-backup-verify')?'shield':button.hasAttribute('data-backup-restore')?'reset':'delete';
    const backup=button.dataset.backupDownload||button.dataset.backupVerify||button.dataset.backupRestore;
    addIcon(button,name,true,button.getAttribute('aria-label')||(backup?button.textContent.trim()+' '+backup:button.textContent.trim()));
   });
   decorateRows(root);
   root.querySelectorAll('form button[type="submit"],form>.button:not([type])').forEach(button=>{if(/save|create|generate|record|add|upload/i.test(button.textContent))addIcon(button,/generate|add|create/i.test(button.textContent)?'add':'save',false);});
  });
 }

 // Repeated row actions use the same icons while retaining their original event targets.
 const rowActions=[['data-interface-config','settings','Edit WAN source'],['data-interface-description','edit','Edit interface description'],['data-zone-edit','edit','Edit VLAN'],['data-zone-delete','delete','Delete VLAN'],['data-admin-user-save','save','Save user'],['data-admin-user-delete','delete','Delete user'],['data-firmware-download','export','Download firmware'],['data-firmware-deploy','export','Deploy release'],['data-firmware-machine','export','Update station firmware'],['data-campaign-edit','edit','Edit campaign'],['data-campaign-delete','delete','Delete campaign'],['data-campaign-toggle','pause','Change campaign state'],['data-remote-leave','delete','Leave external ZeroTier network']];
 rowActions.push(['data-subscriber-edit','edit','Edit subscriber'],['data-subscriber-delete','delete','Delete subscriber'],['data-subscriber-disconnect','disconnect','Disconnect subscriber'],['data-bypass-edit','edit','Edit bypass'],['data-bypass-delete','delete','Remove bypass'],['data-reward-edit','edit','Edit reward'],['data-reward-remove','delete','Remove reward']);
 function decorateRows(root){
  for(const [attribute,icon,label]of rowActions)root.querySelectorAll('['+attribute+']').forEach(button=>{
   if(!button.matches('button,a'))return;
   const subject=button.closest('tr,.health-item')?.querySelector('strong')?.textContent?.trim();
   addIcon(button,icon,true,button.getAttribute('aria-label')||(subject?label+' · '+subject:label));
  });
  root.querySelectorAll('[data-subscriber-toggle],[data-bypass-toggle],[data-lease-bypass]').forEach(button=>{
   if(button.classList.contains('workspace-icon-only'))return;
   const text=button.textContent.trim(),subject=button.closest('tr')?.querySelector('strong')?.textContent?.trim();
   addIcon(button,/^enable/i.test(text)?'play':/^disable/i.test(text)?'pause':'shield',true,button.getAttribute('aria-label')||(subject?text+' · '+subject:text));
  });
  // A few modules bind row handlers directly instead of exposing a data attribute.
  root.querySelectorAll('td button:not(.workspace-icon-only):not(.station-icon-button):not(.session-icon-button)').forEach(button=>{
   const text=button.textContent.trim(),icon=({Revoke:'block',Edit:'edit',Save:'save',Delete:'delete',Remove:'delete',Disconnect:'disconnect',Print:'print',Download:'export'})[text];
   if(icon){const subject=button.closest('tr')?.querySelector('strong')?.textContent?.trim();addIcon(button,icon,true,button.getAttribute('aria-label')||(subject?text+' · '+subject:text));}
  });
  root.querySelectorAll('.table-wrap').forEach(wrap=>{
   if(!wrap.hasAttribute('tabindex'))wrap.tabIndex=0;
   if(!wrap.hasAttribute('role'))wrap.setAttribute('role','region');
   if(!wrap.hasAttribute('aria-label')&&!wrap.hasAttribute('aria-labelledby'))wrap.setAttribute('aria-label',(wrap.closest('.panel')?.querySelector('h2,h3')?.textContent?.trim()||titles[root.id.replace('Tab','')]||'Records')+' table');
  });
  root.querySelectorAll('thead th:not([scope])').forEach(cell=>cell.scope='col');
  root.querySelectorAll('table input[type="checkbox"]').forEach(input=>{
   if(input.closest('label'))return;
   const label=document.createElement('label');label.className='table-select-control';input.before(label);label.append(input);
  });
  root.querySelectorAll('.wan-remove,.pbr-remove').forEach(button=>addIcon(button,'delete',true,button.getAttribute('aria-label')||'Remove this configuration row'));
  root.querySelectorAll('[data-network-section]').forEach(button=>{const icon=button.querySelector('.network-task-icon');if(icon&&!icon.querySelector('svg'))icon.replaceChildren(svg(sectionIcons[button.dataset.networkSection]||'network'));button.dataset.workspaceHint=button.querySelector('small')?.textContent||button.textContent.trim();});
  root.querySelectorAll('[data-remote-action]').forEach(button=>addIcon(button,'shield',true,(button.dataset.remoteAction==='revoke'?'Revoke':'Authorize')+' remote device '+button.dataset.remoteMember));
  root.querySelectorAll('.portal-theme-option').forEach(option=>{const description=option.querySelector('small')?.textContent;if(description){option.dataset.workspaceHint=description;option.setAttribute('title',description);}});
 }
 function prepareHelp(){
  const dialog=document.createElement('dialog');dialog.id='workspaceHelpDialog';dialog.className='workspace-help-dialog';dialog.setAttribute('aria-labelledby','workspaceHelpTitle');
  dialog.innerHTML='<div class="workspace-help-heading"><h2 id="workspaceHelpTitle">Help</h2><button type="button" aria-label="Close help">×</button></div><div id="workspaceHelpBody"></div>';
  document.body.append(dialog);dialog.querySelector('button').onclick=()=>dialog.close();dialog.addEventListener('click',event=>{if(event.target===dialog){const box=dialog.getBoundingClientRect();if(event.clientX<box.left||event.clientX>box.right||event.clientY<box.top||event.clientY>box.bottom)dialog.close();}});
  let helpIndex=0;
  modules.forEach(root=>root.querySelectorAll('p.muted:not([id]):not([role]),p.telemetry-direction').forEach(note=>{
   if(root.id==='overviewTab'||note.closest('#portalEditorPreview,.modal,details')||note.querySelector('input,button,a')||note.textContent.trim().length<70||/warning|restore|replace|interrupt|disconnect|reconnect|safety|reboot|shut.?down/i.test(note.textContent))return;
   const heading=note.closest('.panel,.panel-head')?.querySelector('h2,h3')?.textContent||'About this setting';
   const button=document.createElement('button');button.type='button';button.className='workspace-help-button';button.append(svg('info'));const label=document.createElement('span');label.textContent='Help';button.append(label);button.setAttribute('aria-label','Help · '+heading);button.setAttribute('aria-haspopup','dialog');button.dataset.workspaceHint='Learn how this setting works';
   note.id='workspace-help-note-'+(++helpIndex);note.classList.add('workspace-help-source');button.onclick=()=>{document.getElementById('workspaceHelpTitle').textContent=heading;document.getElementById('workspaceHelpBody').replaceChildren(...[...note.childNodes].map(node=>node.cloneNode(true)));dialog.showModal();};
   const title=note.parentElement.matches('.panel-head>div,.panel-header>div')?note.parentElement.querySelector('h2,h3'):null;
   if(title){title.classList.add('workspace-heading-with-help');title.append(button);button.classList.add('workspace-help-icon');label.className='workspace-sr-only';}else note.before(button);
  }));
  const guide=document.querySelector('#accessControlPanel .role-guide');if(guide){const details=document.createElement('details'),summary=document.createElement('summary');details.className='workspace-guide';summary.textContent='Role permissions';guide.before(details);details.append(summary,guide);}
  const tip=document.createElement('div');tip.id='workspaceActionHint';tip.className='workspace-action-hint';tip.setAttribute('role','tooltip');tip.hidden=true;document.body.append(tip);let source;
  function hide(){if(source){const ids=(source.getAttribute('aria-describedby')||'').split(' ').filter(id=>id&&id!==tip.id);if(ids.length)source.setAttribute('aria-describedby',ids.join(' '));else source.removeAttribute('aria-describedby');}source=null;tip.hidden=true;}
  function show(target){const control=target.closest?.('.workspace-action,.station-icon-button,.session-icon-button,[data-workspace-hint]');if(!control||control.disabled)return;const text=control.dataset.workspaceHint||control.getAttribute('aria-label')||control.title;if(!text)return;hide();source=control;tip.textContent=text;tip.hidden=false;const box=control.getBoundingClientRect(),rect=tip.getBoundingClientRect();tip.style.left=Math.max(8,Math.min(innerWidth-rect.width-8,box.left+box.width/2-rect.width/2))+'px';tip.style.top=(box.bottom+rect.height+12<innerHeight?box.bottom+7:Math.max(8,box.top-rect.height-7))+'px';control.setAttribute('aria-describedby',((control.getAttribute('aria-describedby')||'')+' '+tip.id).trim());}
  document.addEventListener('pointerover',e=>{if(e.pointerType==='mouse')show(e.target);});document.addEventListener('pointerout',hide);document.addEventListener('focusin',e=>show(e.target));document.addEventListener('focusout',hide);document.addEventListener('pointerdown',hide);document.addEventListener('keydown',e=>{if(e.key==='Escape')hide();});window.addEventListener('scroll',hide,true);window.addEventListener('resize',hide);
 }

 const count=value=>Number(value||0).toLocaleString(),sum=(rows,key)=>rows.reduce((n,row)=>n+(Number(row[key])||0),0),money=value=>typeof peso==='function'?peso(value):String(value);
 const sessionRows=()=>visibleSessionRows();
 const summaries={sessionsTab:()=>[['Clients',count(sessionRows().length)],['Paid active',count(sessionRows().filter(r=>r.status==='active'&&Number(r.remaining_seconds)>0).length)],['Paused',count(sessionRows().filter(r=>r.status==='paused').length)]],ratesTab:()=>[['Enabled',count(admin.rates.filter(r=>r.enabled).length)],['Points plans',count(admin.rates.filter(r=>r.points>0).length)],['Stations',count(admin.data?.machines?.length)]],vouchersTab:()=>[['Loaded',count(admin.vouchers.length)],['Unused',count(admin.vouchers.filter(r=>r.status==='unused').length)],['Used',count(admin.vouchers.filter(r=>r.status==='used').length)]],sellersTab:()=>[['Active sellers',count(admin.sellers.filter(r=>r.enabled).length)],['Vouchers',count(sum(admin.sellers,'voucher_count'))],['Redeemed',count(sum(admin.sellers,'redeemed_count'))]],salesTab:()=>[['Transactions',count(admin.sales.length)],['Total',money(sum(admin.sales,'amount_centavos'))],['Coin',money(sum(admin.sales.filter(r=>r.method==='coin'),'amount_centavos'))]],collectionsTab:()=>[['Receipts',count(admin.collections.length)],['Collected',money(sum(admin.collections,'actual_amount_centavos'))],['Variance',money(sum(admin.collections,'variance_centavos'))]],activityTab:()=>[['Events',count(admin.data?.events?.length)],['Warnings',count((admin.data?.events||[]).filter(r=>r.level==='warning').length)],['Errors',count((admin.data?.events||[]).filter(r=>r.level==='error').length)]]};
 for(const id of Object.keys(summaries)){const root=document.getElementById(id);if(!root)continue;const strip=document.createElement('div');strip.className='workspace-summary';strip.setAttribute('role','group');strip.setAttribute('aria-label',(titles[id.replace('Tab','')]||'Module')+' summary');root.prepend(strip);}
 function updateSummaries(){for(const [id,read]of Object.entries(summaries)){const root=document.getElementById(id),strip=root?.querySelector(':scope>.workspace-summary');if(!strip)continue;const rows=read().map(([label,value])=>[label,admin.data?value:'—']),key=JSON.stringify(rows);if(strip.dataset.snapshot===key)continue;strip.dataset.snapshot=key;strip.replaceChildren(...rows.map(([label,value])=>{const cell=document.createElement('div'),caption=document.createElement('small'),total=document.createElement('strong');caption.textContent=label;total.textContent=value;cell.append(caption,total);return cell;}));}}
 let scheduled=false;const observer=new MutationObserver(()=>{if(scheduled)return;scheduled=true;requestAnimationFrame(()=>{scheduled=false;decorate();updateSummaries();});});modules.forEach(root=>observer.observe(root,{childList:true,subtree:true}));
 prepareHelp();
 decorate();updateSummaries();setInterval(()=>{if(!document.hidden&&!document.getElementById('adminApp').classList.contains('hidden'))updateSummaries();},2000);
})();
