/* Viewport-sized record tables. Existing controls, table nodes and handlers stay intact. */
'use strict';
(()=>{
 const main=document.querySelector('.admin-page #adminMain,.staff-page main');
 if(!main||window.vendoManagementTablesLoaded)return;
 window.vendoManagementTablesLoaded=true;
 const root=document.querySelector('.admin-page #adminApp')||main;
 const parents=new Map(),observed=new WeakSet();let queued=false;
 const pixels=value=>Number.parseFloat(value)||0;
 const shown=element=>{const box=element.getBoundingClientRect();return box.width>0&&box.height>0&&getComputedStyle(element).visibility!=='hidden';};
 const set=(element,name,value)=>{if(element.style.getPropertyValue(name)!==value)element.style.setProperty(name,value);};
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
 function layout(){
  if(document.hidden)return;
  prepare();
  const visual=window.visualViewport,bottom=(visual?.offsetTop||0)+(visual?.height||innerHeight),offset=stickyOffset();
  const mainBottom=pixels(getComputedStyle(main).paddingBottom);
  for(const [parent,entry]of parents){
   if(!parent.isConnected){parents.delete(parent);continue;}
   for(const wrap of entry.wraps)if(!wrap.isConnected)entry.wraps.delete(wrap);
   const wraps=[...entry.wraps].filter(shown);
   if(!wraps.length)continue;
   const first=wraps[0],firstBox=first.getBoundingClientRect();
   if(entry.controls){
    set(entry.controls,'--table-controls-top',offset+'px');
    entry.controls.classList.toggle('table-controls-tall',entry.controls.getBoundingClientRect().height>(visual?.height||innerHeight)*.6);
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
    set(wrap,'--table-viewport-height',height+'px');wrap.classList.add('table-fill');
   }
  }
 }
 function schedule(){if(queued)return;queued=true;requestAnimationFrame(()=>{queued=false;layout();});}
 new MutationObserver(schedule).observe(root,{childList:true,subtree:true,attributes:true,attributeFilter:['class','hidden','open']});
 watch(main);window.addEventListener('resize',schedule,{passive:true});window.addEventListener('scroll',schedule,{passive:true});
 window.visualViewport?.addEventListener('resize',schedule,{passive:true});window.visualViewport?.addEventListener('scroll',schedule,{passive:true});
 document.addEventListener('visibilitychange',schedule);document.fonts?.ready.then(schedule);schedule();
})();
