/* Viewport-sized record tables. Existing controls, table nodes and handlers stay intact. */
'use strict';
(()=>{
 const main=document.querySelector('.admin-page #adminMain,.staff-page main');
 if(!main||window.vendoManagementTablesLoaded)return;
 window.vendoManagementTablesLoaded=true;
 const root=document.querySelector('.admin-page #adminApp')||main;
 const parents=new Map(),observed=new WeakSet(),columnStates=new WeakMap();let queued=false;
 const pixels=value=>Number.parseFloat(value)||0;
 const shown=element=>{const box=element.getBoundingClientRect();return box.width>0&&box.height>0&&getComputedStyle(element).visibility!=='hidden';};
 const set=(element,name,value)=>{if(element.style.getPropertyValue(name)!==value)element.style.setProperty(name,value);};
 const mark=(element,name,on)=>{if(element.classList.contains(name)!==on)element.classList.toggle(name,on);};
 const resize=window.ResizeObserver?new ResizeObserver(()=>schedule()):null;
 function watch(element){if(element&&!observed.has(element)){observed.add(element);resize?.observe(element);}}
 const safeControls=element=>element.matches('h2,h3,p,.panel-head,.panel-header,.filter-bar,.rate-toolbar,.table-tools,.operations-selection,.operations-table-hint,.toolbar,#stationHealthStrip,#sessionStationFilter');
 function prepare(){
  for(const wrap of root.querySelectorAll('.table-wrap,.staff-page .table')){
   if(wrap.closest('#portalEditorPreview')||!wrap.querySelector('table'))continue;
   const parent=wrap.parentElement;
   let entry=parents.get(parent);
   if(!entry){entry={parent,wraps:new Set(),controls:null};parents.set(parent,entry);}
   if(entry.wraps.has(wrap))continue;
   entry.wraps.add(wrap);parent.classList.add('table-workspace');
   if(!entry.controls){
    const prefix=[];
    for(const child of parent.children){if(child===wrap)break;prefix.push(child);}
    // Configuration forms and previous record tables keep their normal page flow.
    if(prefix.length&&prefix.every(safeControls)){
     const controls=document.createElement('div');controls.className='table-controls';
     parent.insertBefore(controls,prefix[0]);for(const child of prefix)controls.append(child);
     entry.controls=controls;watch(controls);
    }
   }
   if(!wrap.hasAttribute('tabindex'))wrap.tabIndex=0;
   if(!wrap.hasAttribute('role'))wrap.setAttribute('role','region');
   if(!wrap.hasAttribute('aria-label')&&!wrap.hasAttribute('aria-labelledby'))wrap.setAttribute('aria-label',(parent.querySelector('h2,h3')?.textContent.trim()||'Records')+' table');
   watch(parent);
  }
 }
 function stickyOffset(){
  let bottom=0;
  for(const nav of root.querySelectorAll('#networkTab>.module-subnav,#networkWanNav,#networkCustomersNav,.staff-page #workspace>.toolbar')){
   if(!shown(nav))continue;
   const style=getComputedStyle(nav);
   if(style.position==='sticky')bottom=Math.max(bottom,pixels(style.top)+nav.getBoundingClientRect().height);
  }
  return bottom;
 }
 function pinColumns(wrap){
  const table=wrap.querySelector('table'),heads=[...table.tHead?.rows[0]?.cells||[]];
  if(!heads.length||heads.some(cell=>cell.colSpan!==1||cell.rowSpan!==1))return;
  const labels=heads.map(cell=>cell.textContent.trim().replace(/\s+/g,' ').toLowerCase());
  const selection=heads.findIndex((cell,index)=>index===0&&(cell.querySelector('input[type=checkbox]')||/^(select\b|use\s*\/\s*no\.?$|enabled$|on$)/.test(labels[index])));
  const action=labels.findIndex(label=>/^(actions?|manage|sale)$/.test(label));
  let identity=-1;
  for(const pattern of [/^(customer|client|subscriber)$/, /^(customer ip|device\b|name\b|user\b)/, /^(station|code|reward|vlan|interface|network|wan|receipt|amount|setting)\b/]){
   identity=labels.findIndex((label,index)=>index!==selection&&index!==action&&pattern.test(label));if(identity!==-1)break;
  }
  if(identity===-1)identity=heads.findIndex((_,index)=>index!==selection&&index!==action);
  const requested=Number(table.dataset.identityColumn);if(table.hasAttribute('data-identity-column')&&Number.isInteger(requested)&&requested>=0&&requested<heads.length&&requested!==action&&requested!==selection)identity=requested;
  const signature=labels.join('|')+':'+selection+':'+identity+':'+action;
  let state=columnStates.get(table);
  if(!state||state.signature!==signature){state={signature,rows:new WeakSet()};columnStates.set(table,state);}
  for(const row of [table.tHead.rows[0],...[...table.tBodies].flatMap(body=>[...body.rows])]){
   if(state.rows.has(row))continue;
   // Empty/loading rows span the table and must not become frozen columns.
   if(row.cells.length!==heads.length||[...row.cells].some(cell=>cell.colSpan!==1))continue;
   for(const [index,cell]of [...row.cells].entries()){
    mark(cell,'table-pin-select',index===selection);mark(cell,'table-pin-name',index===identity);mark(cell,'table-pin-actions',index===action);
    if(index===identity&&row.parentElement!==table.tHead&&!cell.title)cell.title=cell.textContent.trim();
    if(index===action&&row.parentElement!==table.tHead&&(cell.classList.contains('table-actions')||[...cell.children].some(child=>child.matches('button,a')))){
     const group=document.createElement('div');group.className='table-actions';
     while(cell.firstChild)group.append(cell.firstChild);
     cell.append(group);mark(cell,'table-actions',false);
    }
   }
   state.rows.add(row);
  }
  mark(table,'table-pinned',true);
  const actionCells=[...table.querySelectorAll('tbody .table-pin-actions')];
  const actionGroups=actionCells.map(cell=>window.vendoTableActions?.prepare(cell)||cell.querySelector('.table-actions'));
  const buttons=[...(actionGroups.find(group=>group&&shown(group))?.querySelectorAll('button,a')||[])].filter(shown);
  const buttonWidth=Math.max(28,...buttons.map(button=>button.getBoundingClientRect().width));
  const touch=buttonWidth>=44,gap=touch?8:4,actionStyle=getComputedStyle(heads[action<0?0:action]);
  const padding=pixels(actionStyle.paddingLeft)+pixels(actionStyle.paddingRight);
  const selectWidth=selection<0?0:touch?44:32;
  const count=buttons.length?Math.max(1,...actionGroups.map(group=>group?.children.length||1)):1;
  const minimumActions=action<0?0:Math.min(2,count)*buttonWidth+(count>1?gap:0)+padding;
  const approved=document.body.classList.contains('ks-approved');
  const nameWidth=Math.max(72,Math.min(approved?(touch?145:190)-selectWidth:200,approved?200:Math.floor(wrap.clientWidth*.3),wrap.clientWidth-selectWidth-minimumActions-48));
  set(table,'--table-pin-name-width',nameWidth+'px');set(table,'--table-select-width',selectWidth+'px');
  const left=selection<0?0:heads[selection].getBoundingClientRect().width;
  const actualNameWidth=identity<0?0:heads[identity].getBoundingClientRect().width;
  const budget=Math.max(buttonWidth,wrap.clientWidth-actualNameWidth-left-48-padding);
  if(approved||window.matchMedia('(max-width:767px)').matches)for(const cell of actionCells)window.vendoTableActions?.fit(cell,budget>=buttonWidth*2+gap);
  const columns=Math.min(count,Math.max(1,Math.floor((budget+gap)/(buttonWidth+gap))));
  set(table,'--table-action-columns',String(columns));set(table,'--table-action-gap',gap+'px');
  set(table,'--table-name-left',left+'px');
  const right=action<0?0:heads[action].getBoundingClientRect().width;
  set(wrap,'--table-frozen-left',(left+(identity<0?0:heads[identity].getBoundingClientRect().width))+'px');
  set(wrap,'--table-frozen-right',right+'px');
 }
 function layout(){
  if(document.hidden)return;
  window.vendoTableActions?.sync();
  prepare();
  const visual=window.visualViewport,bottom=(visual?.offsetTop||0)+(visual?.height||innerHeight),offset=stickyOffset();
  const mainBottom=pixels(getComputedStyle(main).paddingBottom);
  for(const [parent,entry]of parents){
   if(!parent.isConnected){parents.delete(parent);continue;}
   for(const wrap of entry.wraps)if(!wrap.isConnected)entry.wraps.delete(wrap);
   const wraps=[...entry.wraps].filter(shown);
   if(!wraps.length)continue;
   for(const wrap of wraps)pinColumns(wrap);
   const first=wraps[0],firstBox=first.getBoundingClientRect();
   if(entry.controls){
    set(entry.controls,'--table-controls-top',offset+'px');
    mark(entry.controls,'table-controls-tall',entry.controls.getBoundingClientRect().height>(visual?.height||innerHeight)*.6);
   }
   const controlsBottom=entry.controls&&getComputedStyle(entry.controls).position==='sticky'?entry.controls.getBoundingClientRect().bottom:offset;
   for(const wrap of wraps){
    let headerTop=Math.max(0,controlsBottom-wrap.getBoundingClientRect().top);
    for(const row of wrap.querySelector('table').tHead?.rows||[]){
     for(const cell of row.cells)set(cell,'--table-column-top',headerTop+'px');
     headerTop+=row.getBoundingClientRect().height;
    }
   }
   // Do not resize a previous section above the viewport while visiting the next one.
   if(firstBox.top<0||firstBox.top>=bottom-96)continue;
   const children=[...parent.children],last=children.slice(children.indexOf(first)).filter(shown).at(-1)||first;
   const totalHeight=wraps.reduce((sum,wrap)=>sum+wrap.getBoundingClientRect().height,0);
   const afterAndBetween=Math.max(0,last.getBoundingClientRect().bottom-firstBox.top-totalHeight)+pixels(getComputedStyle(last).marginBottom);
   const style=getComputedStyle(parent);
   const available=bottom-firstBox.top-afterAndBetween-pixels(style.paddingBottom)-pixels(style.marginBottom)-mainBottom;
   if(available<96*wraps.length)continue;
   const height=Math.floor(available/wraps.length);
   for(const wrap of wraps){
    set(wrap,'--table-viewport-height',height+'px');mark(wrap,'table-fill',true);
   }
  }
 }
 function schedule(){if(queued)return;queued=true;requestAnimationFrame(()=>{queued=false;layout();});}
 new MutationObserver(schedule).observe(root,{childList:true,subtree:true,attributes:true,attributeFilter:['class','hidden','open','disabled','aria-disabled']});
 watch(main);window.addEventListener('resize',schedule,{passive:true});window.addEventListener('scroll',schedule,{passive:true});
 window.visualViewport?.addEventListener('resize',schedule,{passive:true});window.visualViewport?.addEventListener('scroll',schedule,{passive:true});
 document.addEventListener('visibilitychange',schedule);document.fonts?.ready.then(schedule);schedule();
})();
