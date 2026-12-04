/* Scoped admin presentation; Network and the customer portal preview are excluded. */
'use strict';
(()=>{
 if(window.vendoWorkspaceUiLoaded)return;window.vendoWorkspaceUiLoaded=true;
 const modules=[...document.querySelectorAll('.tab-panel')].filter(el=>el.id!=='networkTab');
 const paths={filter:'M4 5h16l-6 7v6l-4 2v-8Z',export:'M12 3v12m-4-4 4 4 4-4M4 16v5h16v-5',print:'M7 8V3h10v5M7 17H4V9h16v8h-3M7 14h10v7H7z',add:'M12 4v16M4 12h16',save:'M4 3h13l4 4v14H3V3h1M7 3v6h10V3M7 21v-7h10v7',reset:'M20 7v5h-5M20 12a8 8 0 1 0-2 5M20 7l-3-3',delete:'M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5',edit:'m15 4 5 5M4 20l5-1L20 8a2.8 2.8 0 0 0-4-4L5 15l-1 5Z',shield:'M12 2 3 6v6c0 6 9 10 9 10s9-4 9-10V6ZM8 12l3 3 5-6',settings:'M4 7h16M4 17h16M8 4v6M16 14v6',wallet:'M3 5h18v15H3ZM3 9h18M16 13h5v4h-5Z',power:'M12 2v10M6 5a9 9 0 1 0 12 0',activity:'M3 12h4l3-8 4 16 3-8h4'};
 const svg=name=>{const el=document.createElementNS('http://www.w3.org/2000/svg','svg');el.setAttribute('viewBox','0 0 24 24');el.setAttribute('class','workspace-action-icon');el.setAttribute('aria-hidden','true');const path=document.createElementNS(el.namespaceURI,'path');path.setAttribute('d',paths[name]||paths.settings);el.append(path);return el;};
 const eligible=el=>el&&!el.closest('#networkTab,#portalEditorPreview')&&el.closest('.workspace-module');
 modules.forEach(el=>el.classList.add('workspace-module'));
 const utilities={filterSales:['filter','Filter sales'],exportSales:['export','Export sales CSV'],filterVouchers:['filter','Filter vouchers'],exportVouchers:['export','Export vouchers CSV'],remoteRefresh:['reset','Refresh remote access']};
 const commands={addRate:'add',addPointsRate:'add',printVouchers:'print',printSelectedVouchers:'print',reprintVoucherBatch:'print',saveAssignments:'save',setDefaultRates:'save',useDefaultRates:'reset',resetRateSelection:'reset',applyRatesAll:'save',resetSales:'reset',deleteSelectedVouchers:'delete',deleteVoucherBatch:'delete',deleteVoucherCount:'delete',backupNow:'add',deleteSelectedBackups:'delete',updateCheck:'reset',updateInstall:'export',remoteSetup:'shield',deployAllFirmware:'export',rebootServer:'reset',shutdownServer:'power'};
 const sectionIcons={access:'shield',portal:'edit',advertising:'activity',payments:'wallet',remote:'shield',updates:'export',power:'power',backups:'save',firmware:'settings',generate:'add',manage:'print',transactions:'wallet',performance:'activity',health:'activity'};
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
  for(const [id,name]of Object.entries(commands))addIcon(document.getElementById(id),name,false);
  modules.forEach(root=>{
   root.querySelectorAll('.module-tab').forEach(button=>addIcon(button,sectionIcons[button.dataset.sectionKey]||'settings',false));
   root.querySelectorAll('[data-rate-edit],[data-rate-delete],[data-voucher-delete],[data-seller-delete],[data-backup-download],[data-backup-verify],[data-backup-restore]').forEach(button=>{
    const name=button.hasAttribute('data-rate-edit')?'edit':button.hasAttribute('data-backup-download')?'export':button.hasAttribute('data-backup-verify')?'shield':button.hasAttribute('data-backup-restore')?'reset':'delete';
    const backup=button.dataset.backupDownload||button.dataset.backupVerify||button.dataset.backupRestore;
    addIcon(button,name,true,button.getAttribute('aria-label')||(backup?button.textContent.trim()+' '+backup:button.textContent.trim()));
   });
   root.querySelectorAll('form button[type="submit"],form>.button:not([type])').forEach(button=>{if(/save|create|generate|record|add|upload/i.test(button.textContent))addIcon(button,/generate|add|create/i.test(button.textContent)?'add':'save',false);});
  });
 }
 const count=value=>Number(value||0).toLocaleString(),sum=(rows,key)=>rows.reduce((n,row)=>n+(Number(row[key])||0),0),money=value=>typeof peso==='function'?peso(value):String(value);
 const sessionRows=()=>{const q=document.getElementById('sessionSearch').value.toLowerCase();return admin.sessions.filter(r=>!q||`${r.mac} ${r.previous_mac||''} ${r.ip} ${r.machine_name}`.toLowerCase().includes(q));};
 const summaries={sessionsTab:()=>[['Customers in view',count(sessionRows().length)],['Active sessions',count(sessionRows().filter(r=>r.status==='active').length)],['Paused',count(sessionRows().filter(r=>r.status==='paused').length)]],ratesTab:()=>[['Enabled rates',count(admin.rates.filter(r=>r.enabled).length)],['Points plans',count(admin.rates.filter(r=>r.points>0).length)],['Stations',count(admin.data?.machines?.length)]],vouchersTab:()=>[['Loaded vouchers',count(admin.vouchers.length)],['Unused in view',count(admin.vouchers.filter(r=>r.status==='unused').length)],['Used in view',count(admin.vouchers.filter(r=>r.status==='used').length)]],sellersTab:()=>[['Active sellers',count(admin.sellers.filter(r=>r.enabled).length)],['Assigned vouchers',count(sum(admin.sellers,'voucher_count'))],['Redeemed',count(sum(admin.sellers,'redeemed_count'))]],salesTab:()=>[['Transactions in view',count(admin.sales.length)],['Value in view',money(sum(admin.sales,'amount_centavos'))],['Coin sales in view',money(sum(admin.sales.filter(r=>r.method==='coin'),'amount_centavos'))]],collectionsTab:()=>[['Loaded receipts',count(admin.collections.length)],['Cash collected',money(sum(admin.collections,'actual_amount_centavos'))],['Variance',money(sum(admin.collections,'variance_centavos'))]],activityTab:()=>[['Loaded events',count(admin.data?.events?.length)],['Warnings',count((admin.data?.events||[]).filter(r=>r.level==='warning').length)],['Errors',count((admin.data?.events||[]).filter(r=>r.level==='error').length)]]};
 for(const id of Object.keys(summaries)){const root=document.getElementById(id);if(!root)continue;const strip=document.createElement('div');strip.className='workspace-summary';strip.setAttribute('role','group');strip.setAttribute('aria-label',(titles[id.replace('Tab','')]||'Module')+' summary');root.prepend(strip);}
 function updateSummaries(){for(const [id,read]of Object.entries(summaries)){const root=document.getElementById(id),strip=root?.querySelector(':scope>.workspace-summary');if(!strip)continue;const rows=read().map(([label,value])=>[label,admin.data?value:'—']),key=JSON.stringify(rows);if(strip.dataset.snapshot===key)continue;strip.dataset.snapshot=key;strip.replaceChildren(...rows.map(([label,value])=>{const cell=document.createElement('div'),caption=document.createElement('small'),total=document.createElement('strong');caption.textContent=label;total.textContent=value;cell.append(caption,total);return cell;}));}}
 let scheduled=false;const observer=new MutationObserver(()=>{if(scheduled)return;scheduled=true;requestAnimationFrame(()=>{scheduled=false;decorate();updateSummaries();});});modules.forEach(root=>observer.observe(root,{childList:true,subtree:true}));
 decorate();updateSummaries();setInterval(()=>{if(!document.hidden&&!document.getElementById('adminApp').classList.contains('hidden'))updateSummaries();},2000);
})();
