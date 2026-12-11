'use strict';
function poleStudioSetup(){
  const root=$('fiber-tab-poles');if(!root||root.classList.contains('pole-studio'))return;
  root.classList.add('pole-studio');
  const menu=document.createElement('div');menu.className='studio-menu';menu.innerHTML='<span class="studio-brand">Fp</span><strong>Fiber Plant Studio</strong><button type="button" class="btn btn-sm" onclick="poleSurveyShowMap()">Map</button><button type="button" class="btn btn-sm" onclick="poleSurveyShowData()">Data</button><button type="button" class="btn btn-sm studio-panel-toggle" onclick="poleStudioTogglePanels()" aria-expanded="true">Panels</button>';
  root.prepend(menu);
  menu.querySelector('.studio-panel-toggle').setAttribute('aria-expanded',String(!matchMedia('(max-width:767px)').matches));
  const reportMenu=root.querySelector('.pole-report-menu');if(reportMenu)menu.insertBefore(reportMenu.closest('.dropdown'),menu.lastElementChild);
  const stage=document.createElement('div');stage.className='studio-stage';
  stage.append(root.querySelector('.pole-survey-tabs'),$('pole-route-edit-status'),root.querySelector('.pole-survey-tab-content'));root.append(stage);
  const inspector=document.createElement('aside');inspector.className='studio-inspector';inspector.setAttribute('aria-label','Workspace panels');
  inspector.innerHTML='<div class="studio-panel-title">WORKSPACE <button class="btn btn-sm" onclick="poleStudioTogglePanels()" aria-label="Collapse workspace panels">×</button></div><details open class="studio-panel"><summary>Map appearance</summary><div class="studio-panel-body"><label for="studio-basemap">Base map</label><select id="studio-basemap" class="form-select form-select-sm" onchange="poleStudioBasemap(this.value)"><option>Street</option><option>Satellite</option><option>Hybrid</option><option>Terrain</option></select><button class="btn btn-sm btn-outline-secondary mt-2" onclick="poleSurveyFit()">Fit all poles</button></div></details>';
  root.append(inspector);
  const filters=root.querySelector('.pole-map-tools');if(filters){const holder=filters.closest('.dropdown');filters.classList.remove('dropdown-menu','dropdown-menu-end');filters.classList.add('studio-filters');inspector.querySelector('.studio-panel-body').append(filters);holder.remove();}
  const summary=root.querySelector('.pole-summary-fold:has(#pole-survey-summary)');if(summary)inspector.append(summary);
  inspector.append($('pole-area-counts'));
  const hint=document.createElement('div');hint.className='studio-properties-hint';hint.innerHTML='<b>Properties</b><p>Select a pole on the map to inspect its GPS, photos and attachments.</p><small>Edit shortcuts: V Select · D Edit · M Move · C Connect · R Reroute</small>';inspector.append(hint,$('pole-detail-drawer'));
  const status=document.createElement('div');status.className='studio-statusbar';status.innerHTML='<span>Map workspace</span><span>Changes use Save / Cancel previews</span>';root.append(status);
  status.append($('pole-offline-status'));
  root.querySelectorAll('[data-edit-tool]').forEach(button=>{button.title=button.textContent.trim();});
  let observedMap=null;
  const search=root.querySelector('.pole-search-row');
  const refresh=()=>{
    const compactLandscape=matchMedia('(max-width:767px) and (max-height:500px) and (orientation:landscape)').matches;
    if(compactLandscape&&search.parentElement===root)inspector.querySelector('.studio-panel-body').prepend(search);
    else if(!compactLandscape&&search.parentElement!==root)root.insertBefore(search,stage);
    if(root.getClientRects().length){
      root.style.setProperty('--studio-panels-top',Math.ceil(menu.getBoundingClientRect().bottom+4)+'px');
      const viewport=window.visualViewport,available=Math.max(160,Math.floor((viewport?.height||innerHeight)-Math.max(0,root.getBoundingClientRect().top-(viewport?.offsetTop||0))-4));
      if(root.style.getPropertyValue('--studio-height')!==available+'px')root.style.setProperty('--studio-height',available+'px');
    }
    const select=$('studio-basemap');if(select)select.value=_poleSurvey.activeMapStyle||localStorage.getItem('kl_pole_map_style')||'Street';if(_poleSurvey.map&&observedMap!==_poleSurvey.map){observedMap=_poleSurvey.map;observedMap.on('baselayerchange',e=>{if(select)select.value=e.name;});}_poleSurvey.map?.invalidateSize();
  };
  document.addEventListener('shown.bs.tab',refresh);
  window.addEventListener('resize',refresh);window.visualViewport?.addEventListener('resize',refresh);
  if(window.ResizeObserver)new ResizeObserver(refresh).observe(stage);
  refresh();
}
function poleStudioTogglePanels(){
  const root=$('fiber-tab-poles'),mobile=matchMedia('(max-width:767px)').matches;
  if(mobile){
    if($('pole-detail-drawer')&&!$('pole-detail-drawer').hidden){poleWorkspaceClose();root.classList.remove('studio-mobile-panels');}
    else root.classList.toggle('studio-mobile-panels');
  }else root.classList.toggle('studio-panels-hidden');
  root.querySelector('.studio-panel-toggle').setAttribute('aria-expanded',String(mobile?root.classList.contains('studio-mobile-panels'):!root.classList.contains('studio-panels-hidden')));
  setTimeout(()=>_poleSurvey.map?.invalidateSize(),50);
}
function poleStudioBasemap(name){
  const map=_poleSurvey.map,layers=_poleSurvey.baseLayers;if(!map||!layers?.[name])return toast('The interactive map is still loading.','info');
  Object.values(layers).forEach(layer=>{if(map.hasLayer(layer))map.removeLayer(layer);});layers[name].addTo(map);
  _poleSurvey.activeMapStyle=name;localStorage.setItem('kl_pole_map_style',name);map.fire('baselayerchange',{name,layer:layers[name]});
}
document.addEventListener('keydown',e=>{
  if(e.ctrlKey||e.metaKey||e.altKey||e.repeat||e.target.closest('input,select,textarea,[contenteditable="true"]')||document.querySelector('.modal.show'))return;
  const root=$('fiber-tab-poles');if(!root?.getClientRects().length||_poleSurvey.mode!=='edit')return;
  const tool={v:'select',d:'edit',m:'move',c:'connect',r:'reroute'}[e.key.toLowerCase()];if(tool){e.preventDefault();poleEditTool(tool);}
});
