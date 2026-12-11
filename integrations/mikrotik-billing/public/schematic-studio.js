'use strict';
function schematicStudioSetup(){
  const root=$('fiber-tab-schematic');if(!root||root.classList.contains('schematic-studio'))return;
  root.classList.add('schematic-studio');const workspace=root.querySelector('.sch-workspace');
  const menu=document.createElement('div');menu.className='schematic-menu';menu.innerHTML='<span class="schematic-brand">Fs</span><strong>Schematic Studio</strong><button type="button" class="btn btn-sm schematic-panels-button" onclick="schematicStudioPanels()" aria-expanded="true">Panels</button>';workspace.prepend(menu);
  menu.querySelector('.schematic-panels-button').setAttribute('aria-expanded',String(!matchMedia('(max-width:767px)').matches));
  menu.insertBefore(root.querySelector('.sch-primary-actions'),menu.lastElementChild);
  const fileMenu=menu.querySelector('.sch-tools-menu>summary');fileMenu.innerHTML='<i class="bi bi-folder2-open"></i><span> File / Export</span>';
  const rail=document.createElement('aside');rail.className='schematic-rail';rail.setAttribute('aria-label','Equipment tools');rail.append(root.querySelector('.sch-quickbar'));workspace.append(rail);
  const captions=['OLT','PLC','FBT','NAP','LCP','Splice','ONU','Text'];rail.querySelectorAll('button').forEach((button,i)=>{const label=document.createElement('span');label.textContent=captions[i];button.append(label);});
  const actions=root.querySelector('.sch-view-actions');root.querySelector('.sch-toolbar-main').append(actions);root.querySelector('.sch-toolbar-secondary').remove();
  const inspector=document.createElement('aside');inspector.className='schematic-inspector';inspector.innerHTML='<header>PROPERTIES<button class="btn btn-sm" onclick="schematicStudioPanels()" aria-label="Close schematic panels">×</button></header><div id="schematic-selection-info"></div><button class="btn btn-sm btn-outline-primary" onclick="schEditSelected()">Edit selected item</button><details open><summary>Canvas & history</summary><div class="schematic-canvas-tools"></div></details><details><summary>Fiber color reference</summary><div id="schematic-color-reference"></div></details><p class="schematic-guide">Drag equipment onto the canvas. Double-click a device to edit it. Drag empty space to pan; use the wheel to zoom.</p>';workspace.append(inspector);
  const tools=inspector.querySelector('.schematic-canvas-tools');
  ['schAutoArrange()','schAutoArrangeHorizontal()','schUndo()','schRedo()','schZoom(0.8)','schZoom(1.25)'].forEach(action=>{const button=root.querySelector('[onclick="'+action+'"]');if(button)tools.append(button);});
  tools.append($('sch-zoom-label'),$('sch-snap').closest('.form-check'));inspector.querySelector('#schematic-color-reference').append($('sch-tia-legend'));
  // Keep the original controls and handlers, but give every editing tool one home.
  const toolbox=document.createElement('section');toolbox.className='schematic-toolbox';toolbox.setAttribute('aria-label','All schematic tools');
  toolbox.innerHTML='<div class="schematic-tool-tabs" role="tablist" aria-label="Schematic tool groups"></div><div class="schematic-tool-panels"></div>';
  const groups=[['equipment','Equipment'],['edit','Edit'],['view','View'],['file','File / Reports']];
  for(const [id,label] of groups){
    const tab=document.createElement('button');tab.type='button';tab.className='btn btn-sm';tab.id='schematic-tools-tab-'+id;tab.textContent=label;tab.setAttribute('role','tab');tab.setAttribute('aria-controls','schematic-tools-'+id);tab.onclick=()=>schematicStudioToolGroup(id);toolbox.querySelector('.schematic-tool-tabs').append(tab);
    const group=document.createElement('div');group.id='schematic-tools-'+id;group.className='schematic-tool-group';group.setAttribute('role','tabpanel');group.setAttribute('aria-labelledby',tab.id);toolbox.querySelector('.schematic-tool-panels').append(group);
  }
  const modes=actions.querySelector('.btn-group');modes.classList.add('schematic-mode-tools');toolbox.prepend(modes);
  const move=(action,target)=>{const b=root.querySelector('[onclick="'+action+'"]');if(b)toolbox.querySelector('#schematic-tools-'+target).append(b);};
  toolbox.querySelector('#schematic-tools-equipment').append(rail.querySelector('.sch-quickbar'));rail.remove();
  ['schUndo()','schRedo()','schDuplicate()','schEditSelected()','schDeleteSel()'].forEach(a=>move(a,'edit'));
  // Remove the old inspector shortcut after moving the original Edit control.
  inspector.querySelector('[onclick="schEditSelected()"]')?.remove();
  ['schZoom(0.8)','schZoom(1.25)','schZoomFit()','schAutoArrange()','schAutoArrangeHorizontal()'].forEach(a=>move(a,'view'));
  toolbox.querySelector('#schematic-tools-view').append($('sch-zoom-label'),$('sch-snap').closest('.form-check'));
  tools.closest('details').remove();
  const primary=menu.querySelector('.sch-primary-actions');
  [...primary.querySelectorAll('button')].forEach(b=>toolbox.querySelector('#schematic-tools-file').append(b));primary.remove();
  // Short captions make icon actions discoverable on phones and touch screens.
  toolbox.querySelectorAll('button').forEach(b=>{if(!b.textContent.trim()){const label=b.getAttribute('aria-label')||b.title;if(label){const span=document.createElement('span');span.textContent=label.replace('schematic','').trim();b.append(span);}}});
  const picker=root.querySelector('.sch-design-picker');menu.insertBefore(picker,menu.querySelector('.schematic-panels-button'));
  root.querySelector('.sch-command-card').replaceWith(toolbox);
  toolbox.querySelector('.schematic-tool-tabs').addEventListener('keydown',event=>{const tabs=[...toolbox.querySelectorAll('[role="tab"]')];let index=tabs.indexOf(event.target);if(index<0)return;if(event.key==='ArrowRight')index=(index+1)%tabs.length;else if(event.key==='ArrowLeft')index=(index+tabs.length-1)%tabs.length;else if(event.key==='Home')index=0;else if(event.key==='End')index=tabs.length-1;else return;event.preventDefault();tabs[index].click();tabs[index].focus();});
  schematicStudioToolGroup('equipment');
  const status=document.createElement('footer');status.className='schematic-statusbar';status.append($('sch-status'));workspace.append(status);
  const refresh=()=>{if(!root.getClientRects().length)return;const viewport=window.visualViewport;const height=Math.max(160,Math.floor((viewport?.height||innerHeight)-Math.max(0,root.getBoundingClientRect().top-(viewport?.offsetTop||0))-4));if(root.style.getPropertyValue('--schematic-height')!==height+'px')root.style.setProperty('--schematic-height',height+'px');root.style.setProperty('--schematic-panel-top',Math.ceil(menu.getBoundingClientRect().bottom+4)+'px');};
  window.addEventListener('resize',refresh);window.visualViewport?.addEventListener('resize',refresh);document.addEventListener('shown.bs.tab',refresh);if(window.ResizeObserver)new ResizeObserver(refresh).observe(root);refresh();schematicStudioSelection();
}
function schematicStudioToolGroup(id){
  const root=$('fiber-tab-schematic');
  root.querySelectorAll('.schematic-tool-group').forEach(group=>group.hidden=group.id!=='schematic-tools-'+id);
  root.querySelectorAll('.schematic-tool-tabs [role="tab"]').forEach(tab=>{const active=tab.id==='schematic-tools-tab-'+id;tab.classList.toggle('btn-primary',active);tab.setAttribute('aria-selected',String(active));tab.tabIndex=active?0:-1;});
}
function schematicStudioPanels(){
  const root=$('fiber-tab-schematic'),mobile=matchMedia('(max-width:767px)').matches;
  root.classList.toggle(mobile?'schematic-panels-open':'schematic-panels-hidden');
  root.querySelector('.schematic-panels-button').setAttribute('aria-expanded',String(mobile?root.classList.contains('schematic-panels-open'):!root.classList.contains('schematic-panels-hidden')));
}
function schematicStudioSelection(){
  const box=$('schematic-selection-info');if(!box)return;
  const selection=SCH.sel,record=selection?(selection.kind==='link'?schLinkById(selection.id):schNodeById(selection.id)):null;
  if(!record){box.innerHTML='<b>No item selected</b><p>Select a device or cable to inspect it.</p>';return;}
  const label=selection.kind==='link'?'Fiber connection':record.label||SCH.TYPES[record.type]?.t||'Device';
  const fields=selection.kind==='link'?[['From',schNodeById(record.from)?.label||record.from],['To',schNodeById(record.to)?.label||record.to],['Length (km)',record.km??0],['Splices',record.splices??0]]:[['Type',SCH.TYPES[record.type]?.t||record.type],['Latitude',record.lat??'Not recorded'],['Longitude',record.lng??'Not recorded']];
  box.innerHTML='<b>'+esc(label)+'</b><dl>'+fields.map(([name,value])=>'<dt>'+esc(name)+'</dt><dd>'+esc(String(value))+'</dd>').join('')+'</dl>';
}
const schematicStudioOriginalInit=schInit;schInit=async function(...args){schematicStudioSetup();return schematicStudioOriginalInit(...args);};
const schematicStudioOriginalRender=schRender;schRender=function(...args){const result=schematicStudioOriginalRender(...args);schematicStudioSelection();return result;};
