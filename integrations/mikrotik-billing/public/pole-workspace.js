'use strict';
let poleWorkspaceReady=false, polePreviewResolve=null, polePreviewLayer=null;
const poleRouteUndo=[];
function poleWorkspaceCodeParts(p){
  const label=String(p.label||'').trim();
  const match=label.match(/^([^-]+)\s*-\s*(.+?)\s*-\s*(\d+)$/);
  const normalize=v=>String(v||'').normalize('NFD').replace(/[\u0300-\u036f.]/g,'').replace(/\s+/g,' ').trim().toUpperCase();
  return match?{valid:true,municipality:normalize(match[1]),barangay:normalize(match[2]),number:Number(match[3])}:{valid:false,municipality:normalize(p.municipality),barangay:normalize(p.barangay),number:Infinity};
}
function poleWorkspaceCompareCodes(a,b){
  const x=poleWorkspaceCodeParts(a),y=poleWorkspaceCodeParts(b);
  return Number(y.valid)-Number(x.valid)||x.municipality.localeCompare(y.municipality,undefined,{numeric:true})||x.barangay.localeCompare(y.barangay,undefined,{numeric:true})||(x.number===y.number?0:x.number-y.number)||String(a.label||'').localeCompare(String(b.label||''),undefined,{numeric:true})||String(a.id||a.client_key||'').localeCompare(String(b.id||b.client_key||''),undefined,{numeric:true});
}
let poleBoundaryPromise=null,poleBoundaryData=null;
function poleWorkspaceBoundaryData(){
  if(!poleBoundaryPromise)poleBoundaryPromise=fetch('/data/pole-barangays.geojson').then(r=>{if(!r.ok)throw new Error('Boundary data unavailable');return r.json();}).then(d=>{poleBoundaryData=d;return d;}).catch(e=>{poleBoundaryPromise=null;throw e;});
  return poleBoundaryPromise;
}
function poleWorkspaceNeedsAreaReview(p){
  if(!poleBoundaryData)return false;
  const a=PoleGeography.lookup(poleBoundaryData,p.gps_lat,p.gps_lng,p.gps_accuracy_m);
  return a.status!=='verified'||a.municipality!==p.municipality||a.barangay!==p.barangay;
}
function poleWorkspaceAreaCounts(){
  const box=$('pole-area-counts');if(!box)return;
  const groups=new Map();let total=0,review=0;
  for(const p of (_poleSurvey.poles||[]).filter(poleWorkspaceMatches)){
    const key=JSON.stringify([p.municipality||'Unassigned',p.barangay||'Unassigned']);
    if(!groups.has(key))groups.set(key,{municipality:p.municipality||'Unassigned',barangay:p.barangay||'Unassigned',count:0,review:0});
    const g=groups.get(key);g.count++;total++;
    if(poleBoundaryData){const a=PoleGeography.lookup(poleBoundaryData,p.gps_lat,p.gps_lng,p.gps_accuracy_m);if(a.status!=='verified'||a.municipality!==p.municipality||a.barangay!==p.barangay){g.review++;review++;}}
  }
  box.innerHTML='<summary>Barangay pole counts · '+total+' poles · '+groups.size+' areas'+(poleBoundaryData?' · '+review+' need area review':'')+'</summary><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Municipality</th><th>Barangay</th><th>Poles</th><th>Area review</th></tr></thead><tbody>'+[...groups.values()].sort((a,b)=>a.municipality.localeCompare(b.municipality)||a.barangay.localeCompare(b.barangay)).map(g=>'<tr><td>'+esc(g.municipality)+'</td><td>'+esc(g.barangay)+'</td><td>'+g.count+'</td><td>'+(poleBoundaryData?g.review:'Checking')+'</td></tr>').join('')+'</tbody></table></div>';
}
let poleWorkspaceSelectedRoute=null;
function poleWorkspaceSelectRoute(span){
  if(polePreviewResolve)return toast('Save or cancel the preview first.','info');
  if(!poleSurveyRequireMode('edit','edit or delete a route connection'))return;
  if(!span?.from?.id||!span?.to?.id||span.from.offline_pending||span.to.offline_pending)return toast('Sync both poles before editing this connection.','warning');
  poleEditTool('select');
  poleWorkspaceSelectedRoute=span;_poleSurvey.selectedSpan={from:span.from,to:span.to};
  $('pole-route-action-title').textContent=(span.from.label||span.from.id)+' → '+(span.to.label||span.to.id);
  $('pole-route-actions').hidden=false;poleSurveyRenderMap();
  poleSurveyRouteStatus('Route selected. Choose Edit connection or Delete connection.');
}
function poleWorkspaceEditRoute(){
  const span=poleWorkspaceSelectedRoute;if(!span)return;
  poleEditTool('reroute');poleSurveySelectSpan(span);
}
async function poleWorkspaceDeleteRoute(){
  if(!poleSurveyRequireMode('edit','delete a route connection')||polePreviewResolve)return;
  const span=poleWorkspaceSelectedRoute;if(!span)return;
  const points=[[span.from.gps_lat,span.from.gps_lng],[span.to.gps_lat,span.to.gps_lng]];
  if(!await poleWorkspacePreview('Delete this connection?',points,'Remove the highlighted connection between these two poles. Both poles and their survey records will remain.'))return;
  try{
    const current=await api('/network/pole-surveys/'+span.to.id);
    if(String(current.parent_id)!==String(span.from.id))throw new Error('This connection has changed. Reload and select the route again.');
    await poleWorkspaceRouteChange(span.to.id,null);
    _poleSurvey.selectedSpan=null;poleWorkspaceSelectedRoute=null;
    await poleSurveyLoad();poleSurveyRouteStatus('Connection deleted. More tools → Undo route connection restores it.');toast('Route connection deleted. Both poles kept.','success');
  }catch(e){toast(e.message,'danger');}
}
function poleWorkspaceSetup(){
  if(poleWorkspaceReady)return;poleWorkspaceReady=true;
  const root=$('fiber-tab-poles');root.classList.add('pole-compact');
  const counts=document.createElement('details');counts.id='pole-area-counts';counts.className='pole-summary-fold';root.querySelector('.pole-survey-list-header').after(counts);
  poleWorkspaceBoundaryData().then(poleWorkspaceAreaCounts).catch(()=>{});
  const summary=$('pole-survey-summary'),details=document.createElement('details');details.className='pole-summary-fold';details.innerHTML='<summary>Survey totals & GPS warnings</summary>';summary.before(details);details.append(summary);
  const search=document.createElement('div');search.className='pole-search-row';search.innerHTML='<input id="pole-quick-search" class="form-control form-control-sm" placeholder="Find pole, route or place…" aria-label="Search map and table"><select id="pole-area-filter" class="form-select form-select-sm" aria-label="Filter municipality and barangay"><option value="">All areas</option></select><button class="btn btn-sm btn-outline-primary" onclick="poleWorkspaceLocate()" title="My location">GPS</button>';
  root.querySelector('.pole-survey-head').after(search);
  search.querySelector('input').oninput=()=>{ $('pole-survey-search').value=$('pole-quick-search').value;poleSurveyRenderMap();poleSurveyRenderList();};
  search.querySelector('select').onchange=()=>{poleSurveyRenderMap();poleSurveyRenderList();};
  const route=document.createElement('select');route.id='pole-route-filter';route.className='form-select form-select-sm';route.setAttribute('aria-label','Filter route group');route.innerHTML='<option value="">All routes</option>';search.insertBefore(route,search.lastElementChild);route.onchange=()=>{poleSurveyRenderMap();poleSurveyRenderList();};
  const dock=document.createElement('div');dock.className='pole-bottom-dock';root.append(dock);
  const routeActions=document.createElement('div');routeActions.id='pole-route-actions';routeActions.hidden=true;routeActions.innerHTML='<b id="pole-route-action-title"></b><div class="d-flex flex-wrap gap-2 mt-2"><button class="btn btn-sm btn-primary" onclick="poleWorkspaceEditRoute()">Edit connection</button><button class="btn btn-sm btn-outline-danger" onclick="poleWorkspaceDeleteRoute()">Delete connection</button><button class="btn btn-sm btn-outline-secondary" onclick="poleEditTool(\'select\')">Close</button></div>';root.append(routeActions);
  const survey=document.createElement('div');survey.dataset.poleMode='survey';survey.className='pole-capture-dock';dock.append(survey);
  root.querySelectorAll('.pole-primary-actions > [data-pole-mode="survey"]').forEach(el=>survey.append(el));
  dock.append(root.querySelector('.pole-edit-toolbar'));
  const toolbar=dock.querySelector('.pole-edit-toolbar');
  const more=document.createElement('details');more.className='pole-more';more.innerHTML='<summary class="btn btn-sm btn-outline-secondary">More tools</summary><div class="pole-more-body"></div>';dock.append(more);
  const body=more.querySelector('div');body.append(toolbar.querySelector('.border-top'));
  body.append($('pole-sync-btn'),$('pole-capture-session-status'));
  const measure=toolbar.querySelector('[data-edit-tool="measure"]');measure.dataset.poleMode='edit';body.append(measure);
  root.querySelectorAll('.pole-primary-actions > .dropdown').forEach(el=>body.append(el));
  const undo=document.createElement('button');undo.dataset.poleMode='edit';undo.className='btn btn-sm btn-outline-secondary';undo.textContent='Undo route connection';undo.onclick=poleWorkspaceUndoRoute;body.append(undo);
  const pending=document.createElement('button');pending.className='btn btn-sm btn-outline-primary';pending.textContent='Pending uploads';pending.onclick=()=>{ $('pole-survey-review-filter').value='pending';poleSurveyShowData();more.open=false; };body.append(pending);
  const expand=document.createElement('button');expand.className='btn btn-sm btn-outline-secondary';expand.textContent='Expand table';expand.onclick=()=>{const panel=$('pole-data-panel');const full=panel.classList.toggle('pole-table-fullscreen');expand.textContent=full?'Close full screen':'Expand table';};root.querySelector('.pole-survey-list-header').append(expand);
  const grouping=document.createElement('select');grouping.id='pole-print-grouping';grouping.className='form-select form-select-sm';grouping.style.maxWidth='195px';grouping.setAttribute('aria-label','Group printed table by');grouping.innerHTML='<option value="municipality">Print by municipality</option><option value="barangay">Print by barangay</option>';root.querySelector('.pole-survey-list-header').append(grouping);
  const print=document.createElement('button');print.className='btn btn-sm btn-outline-primary';print.textContent='Print pole table';print.onclick=poleWorkspacePrintTable;root.querySelector('.pole-survey-list-header').append(print);
  const municipalityMap=document.createElement('li');municipalityMap.innerHTML='<button class="dropdown-item" type="button" onclick="poleWholeMunicipalityBasemap()"><i class="bi bi-globe-asia-australia"></i><b>Whole Municipality Basemap</b><small>All barangays, boundaries, fiber routes and pole counts</small></button>';root.querySelector('.pole-report-menu').append(municipalityMap);
  const utilityMap=document.createElement('li');utilityMap.innerHTML='<button class="dropdown-item" type="button" onclick="poleMapReportModal(\'selected\')"><i class="bi bi-map"></i><b>Selected Barangays Basemap</b><small>Choose barangays for a detailed utility pole and fiber map</small></button>';root.querySelector('.pole-report-menu').append(utilityMap);
  const report=document.createElement('li');report.innerHTML='<button class="dropdown-item" type="button" onclick="poleWorkspacePrintTable(\'municipality\')"><i class="bi bi-table"></i><b>Pole table by municipality</b><small>Coordinates, area, cable, attachments and COOP acknowledgment</small></button>';root.querySelector('.pole-report-menu').append(report);
  const barangayReport=document.createElement('li');barangayReport.innerHTML='<button class="dropdown-item" type="button" onclick="poleWorkspacePrintTable(\'barangay\')"><i class="bi bi-table"></i><b>Pole table by barangay</b><small>Separate barangay sections within each municipality</small></button>';root.querySelector('.pole-report-menu').append(barangayReport);
  $('pole-data-tab').addEventListener('click',()=>{poleWorkspaceClose();poleSurveyRenderList();});
  $('pole-survey-search').oninput=()=>{$('pole-quick-search').value=$('pole-survey-search').value;poleSurveyRenderList();poleSurveyRenderMap();};
  const drawer=document.createElement('aside');drawer.id='pole-detail-drawer';drawer.hidden=true;drawer.setAttribute('aria-label','Pole details');drawer.innerHTML='<header><b>Pole details</b><button class="btn btn-sm btn-outline-secondary" onclick="poleWorkspacePhotoGps()">Use photo GPS</button><button class="btn btn-sm btn-outline-secondary" onclick="this.closest(\'aside\').classList.toggle(\'expanded\')">Expand</button><button class="btn btn-sm btn-outline-secondary" onclick="poleWorkspaceClose()" aria-label="Close pole details">×</button></header><div id="pole-detail-body"></div>';root.append(drawer);
  const preview=document.createElement('div');preview.id='pole-change-preview';preview.hidden=true;preview.innerHTML='<b id="pole-preview-title"></b><p id="pole-preview-copy"></p><button class="btn btn-primary" onclick="poleWorkspaceFinishPreview(true)">Save change</button> <button class="btn btn-outline-secondary" onclick="poleWorkspaceFinishPreview(false)">Cancel</button>';root.append(preview);
  if(typeof poleStudioSetup==='function')poleStudioSetup();
  let frame;
  const fit=()=>{cancelAnimationFrame(frame);frame=requestAnimationFrame(()=>{
    if(!root.getClientRects().length||!matchMedia('(max-width:767px)').matches)return;
    const map=$('pole-survey-map'),height=Math.max(120,Math.floor(innerHeight-map.getBoundingClientRect().top-dock.getBoundingClientRect().height-12));
    const value=height+'px';if(root.style.getPropertyValue('--pole-map-height')!==value){root.style.setProperty('--pole-map-height',value);_poleSurvey.map?.invalidateSize();}
  });};
  if(window.ResizeObserver){const observer=new ResizeObserver(fit);observer.observe(root);observer.observe(dock);}
  window.addEventListener('resize',fit);document.addEventListener('shown.bs.tab',fit);fit();
}
function poleWorkspaceAreas(){
  const sel=$('pole-area-filter');if(!sel)return;const value=sel.value;
  const keys=[...new Set(_poleSurvey.poles.map(p=>[p.municipality||'',p.barangay||''].join(' / ')))].sort();
  sel.innerHTML='<option value="">All areas</option>'+keys.map(k=>`<option value="${esc(k)}">${esc(k)}</option>`).join('');sel.value=keys.includes(value)?value:'';
  const route=$('pole-route-filter'),old=route.value,groups=[...new Set(_poleSurvey.poles.map(p=>p.route_group||'').filter(Boolean))].sort();route.innerHTML='<option value="">All routes</option>'+groups.map(k=>`<option value="${esc(k)}">${esc(k)}</option>`).join('');route.value=groups.includes(old)?old:'';
}
function poleWorkspaceMatches(p){
  const q=($('pole-quick-search')?.value||'').trim().toLowerCase(),area=$('pole-area-filter')?.value;
  const route=$('pole-route-filter')?.value;
  return (!route||p.route_group===route)&&(!area||[p.municipality||'',p.barangay||''].join(' / ')===area)&&(!q||[p.label,p.route_group,p.municipality,p.barangay,p.location_name,p.owner].join(' ').toLowerCase().includes(q));
}
function poleWorkspaceTableHtml(poles,company,scope,grouping='municipality'){
  const renderRows=items=>items.map(p=>{
    const attachments=Array.isArray(p.attachments)?p.attachments:p.attachment?[p.attachment]:null;
    const types=attachments?[...new Set(attachments.map(a=>a.cable_type).filter(Boolean))].join(', '):p.survey_cable_type||'';
    const count=attachments?attachments.length:p.attachment_count;
    const valid=p.gps_lat!=null&&p.gps_lng!=null&&Number.isFinite(+p.gps_lat)&&Number.isFinite(+p.gps_lng);
    return '<tr>'+[p.label||'—',valid?(+p.gps_lat).toFixed(6)+', '+(+p.gps_lng).toFixed(6):'Not recorded',p.municipality||'—',p.barangay||'—',types||'—',count==null?'Not recorded':String(count),'',[(p.offline_pending?'Pending sync. ':''),p.notes||''].join('')].map(v=>'<td>'+esc(v)+'</td>').join('')+'</tr>';
  }).join('');
  const groups=new Map();
  for(const p of poles){const municipality=String(p.municipality||'Unassigned municipality').trim(),barangay=String(p.barangay||'Unassigned barangay').trim();const key=JSON.stringify(grouping==='barangay'?[municipality,barangay]:[municipality]);if(!groups.has(key))groups.set(key,{municipality,barangay,items:[]});groups.get(key).items.push(p);}
  const headings=['Pole code','Coordinates','Municipality','Barangay','Cable type','Total attachments','Acknowledged by COOP','Remarks'].map(v=>'<th>'+v+'</th>').join('');
  const sections=[...groups.values()].sort((a,b)=>a.municipality.localeCompare(b.municipality)||a.barangay.localeCompare(b.barangay)).map(g=>{
    g.items.sort(poleWorkspaceCompareCodes);
    const title='Municipality: '+g.municipality+(grouping==='barangay'?' · Barangay: '+g.barangay:'');
    return '<section><table><thead><tr><th class="group-heading" colspan="8">'+esc(title)+' · '+g.items.length+' poles</th></tr><tr>'+headings+'</tr></thead><tbody>'+renderRows(g.items)+'</tbody></table><div class="signatures"><div>Prepared by / Date</div><div>Checked by / Date</div><div>COOP representative / Date</div></div></section>';
  }).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Pole Attachment Table</title><style>@page{size:A4 landscape;margin:10mm}*{box-sizing:border-box}body{font:11px Arial,sans-serif;color:#111;margin:0}h1{font-size:19px;margin:0 0 5px}h2{font-size:15px;margin:0 0 8px}p{margin:5px 0}.toolbar{padding:12px;background:#e8eef4;margin-bottom:12px}button{padding:8px 16px}table{width:100%;border-collapse:collapse;table-layout:fixed;margin-top:12px}thead{display:table-header-group}th,td{border:1px solid #555;padding:7px 5px;text-align:left;vertical-align:top;overflow-wrap:anywhere;white-space:pre-wrap}th{background:#eee}td{height:40px}tr{break-inside:avoid}th:nth-child(1){width:10%}th:nth-child(2){width:16%}th:nth-child(3),th:nth-child(4){width:12%}th:nth-child(5){width:10%}th:nth-child(6){width:8%}th:nth-child(7){width:16%}th:nth-child(8){width:16%}section+section{break-before:page;margin-top:24px}.group-heading{font-size:13px;background:#e8eef4;width:auto!important}thead tr:last-child th:nth-child(1){width:10%}.signatures{display:flex;justify-content:space-between;gap:30px;margin-top:35px;break-inside:avoid}.signatures div{flex:1;border-top:1px solid;padding-top:6px;font-size:11px}@media print{.toolbar{display:none}}</style></head><body><div class="toolbar"><button onclick="window.print()">Print / Save PDF</button></div><h1>${esc(company)}</h1><h2>Fiber Plant — Pole Attachment Table</h2><p>${esc(scope)} · ${poles.length} poles · ${esc(new Date().toLocaleString('en-PH',{timeZone:'Asia/Manila'}))}</p><p>Coordinates: latitude, longitude (decimal degrees). Total attachments: recorded cable attachments per pole.</p><p>COOP acknowledgment is blank for the representative’s name/signature and date.</p>${sections}</body></html>`;
}
async function poleWorkspacePrintTable(grouping){
  grouping=typeof grouping==='string'?grouping:($('pole-print-grouping')?.value||'municipality');
  grouping=grouping==='barangay'?'barangay':'municipality';
  const review=$('pole-survey-review-filter')?.value||'all';
  const poles=(_poleSurvey.poles||[]).filter(p=>poleWorkspaceMatches(p)&&(review==='all'||review==='area-review'&&poleWorkspaceNeedsAreaReview(p)||review==='pending'&&p.offline_pending||review==='gps-review'&&(poleSurveyQuality(p).poorGps||poleSurveyQuality(p).photoOffset)||review==='incomplete'&&poleSurveyIncomplete(p)));
  if(!poles.length)return toast('No poles match the current filters.','info');
  const w=window.open('','_blank');if(!w)return toast('Allow pop-ups to print the pole table.','warning');
  w.document.body.textContent='Preparing pole attachment table…';
  try{
    const records=[];
    for(let i=0;i<poles.length;i+=6)records.push(...await Promise.all(poles.slice(i,i+6).map(async p=>p.offline_pending||navigator.onLine===false?p:await api('/network/pole-surveys/'+p.id))));
    const sort=$('pole-survey-sort')?.value||'municipality',key=sort==='group'?'route_group':sort;
    records.sort(poleWorkspaceCompareCodes);
    const cp=await getCompany().catch(()=>({}));
    const scope=[$('pole-area-filter')?.value||'All areas',$('pole-route-filter')?.value||'All routes',review!=='all'?'Review: '+review:'',$('pole-quick-search')?.value?'Search: '+$('pole-quick-search').value:'',navigator.onLine===false?'Offline cached data; cable types may be incomplete':''].filter(Boolean).join(' · ');
    w.document.open();w.document.write(poleWorkspaceTableHtml(records,cp.cp_name||'Fiber Plant',scope,grouping));w.document.close();
  }catch(e){w.close();toast('Unable to prepare pole table: '+e.message,'danger');}
}
function poleWorkspaceClose(){
  if($('pole-route-actions'))$('pole-route-actions').hidden=true;
  const list=$('pole-survey-list'),home=document.querySelector('#pole-data-panel .card');
  if(list&&home)home.append(list);if($('pole-detail-drawer'))$('pole-detail-drawer').hidden=true;
}
function poleWorkspaceOpen(){
  if(!$('pole-detail-body'))return;
  $('fiber-tab-poles').classList.remove('studio-panels-hidden');
  $('pole-data-panel').classList.remove('pole-table-fullscreen');
  $('pole-detail-body').append($('pole-survey-list'));$('pole-detail-drawer').hidden=false;
  poleSurveyShowMap();
}
function poleWorkspacePreview(title,points,copy){
  if(polePreviewResolve)return Promise.resolve(false);
  poleWorkspaceClose();poleSurveyShowMap();
  $('pole-preview-title').textContent=title;$('pole-preview-copy').textContent=copy;$('pole-change-preview').hidden=false;
  if(_poleSurvey.map&&window.L){polePreviewLayer=L.layerGroup().addTo(_poleSurvey.map);L.polyline(points,{color:'#f97316',weight:6,dashArray:'8 6',interactive:false}).addTo(polePreviewLayer);L.circleMarker(points[points.length-1],{radius:12,color:'#f97316',interactive:false}).addTo(polePreviewLayer);_poleSurvey.map.fitBounds(L.latLngBounds(points),{padding:[80,100],maxZoom:19});}
  return new Promise(resolve=>{polePreviewResolve=resolve;});
}
function poleWorkspaceFinishPreview(save){
  if(polePreviewLayer){polePreviewLayer.remove();polePreviewLayer=null;}
  if($('pole-change-preview'))$('pole-change-preview').hidden=true;
  const resolve=polePreviewResolve;polePreviewResolve=null;if(resolve)resolve(save);
}
async function poleWorkspaceRouteChange(id,parent){
  const before=await api('/network/pole-surveys/'+id);
  await api('/network/pole-surveys/'+id+'/upstream','PATCH',{parent_id:parent});
  poleRouteUndo.push({id,before:before.parent_id,after:parent});
}
async function poleWorkspaceUndoRoute(){
  if(!poleSurveyRequireMode('edit','undo a route connection'))return;
  const last=poleRouteUndo[poleRouteUndo.length-1];if(!last)return toast('No route change to undo in this session.','info');
  try{const current=await api('/network/pole-surveys/'+last.id);if(String(current.parent_id)!==String(last.after))return toast('This route has changed since your edit. Review it before undoing.','warning');await api('/network/pole-surveys/'+last.id+'/upstream','PATCH',{parent_id:last.before});poleRouteUndo.pop();await poleSurveyLoad();toast('Previous connection restored.','success');}catch(e){toast(e.message,'danger');}
}
async function poleWorkspacePhotoGps(){
  if(!poleSurveyRequireMode('edit','restore photo GPS'))return;
  if(!_poleSurvey.selectedId)return toast('Sync this pole before restoring photo GPS.','info');
  try{const p=await api('/network/pole-surveys/'+_poleSurvey.selectedId);const ph=(p.photos||[]).find(x=>x.gps_lat!=null&&x.gps_lng!=null&&Number.isFinite(+x.gps_lat)&&Number.isFinite(+x.gps_lng)&&Math.abs(+x.gps_lat)<=90&&Math.abs(+x.gps_lng)<=180);if(!ph)return toast('This pole has no valid photo GPS.','warning');if(!await poleWorkspacePreview('Use photo GPS for '+p.label,[[p.gps_lat,p.gps_lng],[ph.gps_lat,ph.gps_lng]],'Photo accuracy: '+(ph.gps_accuracy_m==null?'unknown':'±'+Math.round(ph.gps_accuracy_m)+' m')+'. Review the orange position before saving.'))return;await poleSurveyApiWithWarnings('/network/pole-surveys/'+p.id+'/position','PATCH',{gps_lat:ph.gps_lat,gps_lng:ph.gps_lng,gps_accuracy_m:ph.gps_accuracy_m,gps_source:'Photo GPS restore #'+ph.id});await poleSurveyLoad();toast('Pin aligned with photo GPS.','success');}catch(e){toast(e.message,'warning');}
}
function poleWorkspaceLocate(){navigator.geolocation.getCurrentPosition(p=>{if(_poleSurvey.map)_poleSurvey.map.setView([p.coords.latitude,p.coords.longitude],18);else toast('Interactive map is unavailable.','warning');},e=>toast(e.message,'warning'),{enableHighAccuracy:true,timeout:15000});}
const poleOriginalInit=poleSurveyInit;poleSurveyInit=function(){poleWorkspaceSetup();return poleOriginalInit();};
const poleOriginalVisible=poleSurveyVisible;poleSurveyVisible=function(p){return poleOriginalVisible(p)&&poleWorkspaceMatches(p);};
const poleOriginalList=poleSurveyRenderList;poleSurveyRenderList=function(){poleWorkspaceClose();const result=poleOriginalList();poleWorkspaceAreas();poleWorkspaceAreaCounts();return result;};
const poleOriginalView=poleSurveyView;poleSurveyView=async function(id){await poleOriginalView(id);poleWorkspaceOpen();};
const poleOriginalOfflineView=poleSurveyViewOffline;poleSurveyViewOffline=async function(key){_poleSurvey.selectedId=null;await poleOriginalOfflineView(key);poleWorkspaceOpen();};
const poleOriginalData=poleSurveyShowData;poleSurveyShowData=function(){poleWorkspaceClose();poleSurveyRenderList();poleOriginalData();};
const poleOriginalTool=poleEditTool;poleEditTool=function(tool){if(polePreviewResolve)return toast('Save or cancel the preview first.','info');poleWorkspaceClose();return poleOriginalTool(tool);};
const poleOriginalMode=poleSurveySetMode;poleSurveySetMode=function(...args){if(polePreviewResolve)return toast('Save or cancel the preview first.','info');return poleOriginalMode(...args);};
const poleOriginalModal=poleSurveyModal;poleSurveyModal=function(p){
  const result=poleOriginalModal(p);
  if(_poleSurvey.mode==='survey'&&!p?.id&&!p?._offlineEdit&&_poleSurvey.captureSession?.shared&&$('pole-municipality')){
    const details=document.createElement('details');details.className='col-12 border rounded p-2';
    const title=document.createElement('summary');title.className='small fw-semibold';title.textContent='Capture settings · '+(_poleSurvey.captureSession.shared.route_group||'Current route')+' · locked until End Capture';details.append(title);
    const fields=document.createElement('div');fields.className='row g-2 pt-2';details.append(fields);
    const first=$('pole-route-group').parentElement;first.before(details);
    ['pole-route-group'].forEach(id=>{const field=$(id);if(field)fields.append(field.parentElement);});
  }
  return result;
};
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&polePreviewResolve)poleWorkspaceFinishPreview(false);});
