'use strict';
let poleMapReportContext=null;
function poleMapReportAllAreas(report,boundaries){
  const normalize=v=>String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^A-Z0-9]/g,'');
  const key=(m,b)=>normalize(m)+'|'+normalize(b),groups=new Map();
  for(const f of boundaries.features){const p=f.properties;groups.set(key(p.municipality,p.barangay),{municipality:p.municipality,barangay:p.barangay,poles:[]});}
  for(const a of poleBarangayAreas(report.poles||[])){
    const k=key(a.municipality,a.barangay);if(!groups.has(k))groups.set(k,{...a,poles:[]});groups.get(k).poles.push(...a.poles);
  }
  return [...groups.values()].sort((a,b)=>a.municipality.localeCompare(b.municipality)||a.barangay.localeCompare(b.barangay));
}
function poleWholeMunicipalityBasemap(){return poleMapReportModal('municipality');}
async function poleMapReportModal(scope='municipality'){
  try{
    const [report,boundaries,company]=await Promise.all([poleReportAsBuilt(),poleWorkspaceBoundaryData(),getCompany()]);
    const areas=poleMapReportAllAreas(report,boundaries);
    if(!areas.length)return toast('No municipality boundaries are available.','warning');
    poleMapReportContext={report,boundaries,company,areas};
    const municipalities=[...new Set(areas.map(a=>a.municipality))];
    _ospShow('Utility Pole and Fiber Cable Map',`<div class="col-12"><label class="form-label" for="pole-map-municipality">Municipality</label><select id="pole-map-municipality" class="form-select" onchange="poleMapReportAreas()">${municipalities.map(m=>`<option>${esc(m)}</option>`).join('')}</select></div><div class="col-12"><label class="form-label" for="pole-map-scope">Map coverage</label><select id="pole-map-scope" class="form-select" onchange="poleMapReportAreas()"><option value="municipality">Whole municipality — all barangays</option><option value="selected">Selected barangays</option></select></div><div class="col-12"><div class="d-flex justify-content-between"><b>Barangays to include</b><button type="button" class="btn btn-sm btn-link" onclick="document.querySelectorAll('#pole-map-areas input').forEach(e=>e.checked=true)">Select all</button></div><div id="pole-map-areas" class="border rounded p-2" style="max-height:240px;overflow:auto"></div><p class="small text-muted mt-2">A4 portrait map with satellite imagery, boundaries, routes, poles, legend and counts. Whole municipality includes all available barangay boundaries and zero-pole barangays. Satellite imagery requires internet.</p></div>`,()=>poleMapReportPrint(),()=>{});
    if(scope==='municipality')$('osp-modal-title').textContent='Whole Municipality Basemap';
    $('pole-map-scope').value=scope==='selected'?'selected':'municipality';
    $('osp-modal-save').textContent='Open map report';poleMapReportAreas();
  }catch(e){toast('Map report: '+e.message,'danger');}
}
function poleMapReportAreas(){
  const context=poleMapReportContext;if(!context)return;
  const whole=$('pole-map-scope')?.value==='municipality';
  $('pole-map-areas').innerHTML=context.areas.map((a,i)=>a.municipality===$('pole-map-municipality').value?`<label class="d-block py-1"><input type="checkbox" value="${i}" checked ${whole?'disabled':''}> ${esc(a.barangay)} <span class="text-muted">(${a.poles.length} poles)</span></label>`:'').join('');
}
function poleMapReportPrint(){
  const context=poleMapReportContext;
  const selected=[...document.querySelectorAll('#pole-map-areas input:checked')].map(e=>context.areas[Number(e.value)]);
  if(!selected.length){toast('Select at least one barangay.','warning');return false;}
  const w=window.open('','_blank');if(!w){toast('Allow pop-ups to open the map report.','warning');return false;}
  try{w.document.write(poleMapReportHtml(context,selected,{wholeMunicipality:$('pole-map-scope')?.value==='municipality'}));w.document.close();}catch(e){w.close();toast('Map report: '+e.message,'danger');return false;}
}
function poleMapReportHtml(context,selected,options={}){
  const normalize=v=>String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^A-Z0-9]/g,'');
  const poles=[...new Map(selected.flatMap(a=>a.poles).map(p=>[p.id||p.client_key,p])).values()].sort(poleWorkspaceCompareCodes);
  const ids=new Set(poles.map(p=>String(p.id)));
  const spans=(context.report.spans||[]).filter(s=>s.from&&s.to&&ids.has(String(s.from.id))&&ids.has(String(s.to.id)));
  const features=selected.map(a=>context.boundaries.features.find(f=>normalize(f.properties.municipality)===normalize(a.municipality)&&normalize(f.properties.barangay)===normalize(a.barangay))).filter(Boolean);
  const rings=f=>f.geometry.type==='Polygon'?f.geometry.coordinates:f.geometry.type==='MultiPolygon'?f.geometry.coordinates.flatMap(p=>p):[];
  const boundaryPoints=features.flatMap(f=>rings(f).flat());
  if(options.wholeMunicipality&&!boundaryPoints.length)throw new Error('Municipality boundary coverage is unavailable. Choose selected barangays instead.');
  const points=options.wholeMunicipality?boundaryPoints:poles.map(p=>[+p.gps_lng,+p.gps_lat]).concat(boundaryPoints);
  if(!points.length)throw new Error('This selection has no map geometry or GPS points.');
  const merc=([lng,lat])=>({x:(lng+180)/360,y:(1-Math.log(Math.tan(Math.PI/4+Math.max(-85.05112878,Math.min(85.05112878,lat))*Math.PI/360))/Math.PI)/2});
  const projected=points.map(merc),minX=Math.min(...projected.map(p=>p.x)),maxX=Math.max(...projected.map(p=>p.x)),minY=Math.min(...projected.map(p=>p.y)),maxY=Math.max(...projected.map(p=>p.y));
  const x=24,y=150,width=752,height=730,cx=(minX+maxX)/2,cy=(minY+maxY)/2;
  const zoom=Math.max(2,Math.min(18,Math.floor(Math.log2(Math.min(width/(Math.max(maxX-minX,.00001)*256*1.12),height/(Math.max(maxY-minY,.00001)*256*1.12))))));
  const world=256*2**zoom,left=cx*world-width/2,top=cy*world-height/2;
  const xy=point=>{const p=merc(point);return [x+p.x*world-left,y+p.y*world-top];};
  let tiles='',tileCount=0;
  for(let ty=Math.max(0,Math.floor(top/256));ty<=Math.min(2**zoom-1,Math.floor((top+height)/256));ty++)for(let tx=Math.floor(left/256);tx<=Math.floor((left+width)/256);tx++){
    tileCount++;const wx=((tx%2**zoom)+2**zoom)%2**zoom;
    tiles+=`<image href="https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${zoom}/${ty}/${wx}" x="${x+tx*256-left}" y="${y+ty*256-top}" width="256" height="256" onload="tileDone(false)" onerror="this.style.display='none';tileDone(true)"/>`;
  }
  const outlines=features.map(f=>`<path d="${rings(f).map(r=>r.map((p,i)=>(i?'L':'M')+xy(p).join(' ')).join(' ')+' Z').join(' ')}" fill="none" stroke="#b91c1c" stroke-width="2"/>`).join('');
  const routes=spans.map(s=>{const a=xy([+s.from.gps_lng,+s.from.gps_lat]),b=xy([+s.to.gps_lng,+s.to.gps_lat]);return `<line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" stroke="#2525d6" stroke-width="3"/>`;}).join('');
  const markers=poles.map(p=>{const [px,py]=xy([+p.gps_lng,+p.gps_lat]);return `<circle cx="${px}" cy="${py}" r="3.8" fill="#3cff16" stroke="#12651a" stroke-width="1"><title>${esc(p.label||p.id)}</title></circle>`;}).join('');
  const labelBoxes=[];
  const labels=selected.map((a,labelIndex)=>{
    const f=features.find(f=>normalize(f.properties.barangay)===normalize(a.barangay));
    if(options.wholeMunicipality&&!f)return '';
    const coords=f?rings(f).flat():a.poles.map(p=>[+p.gps_lng,+p.gps_lat]);
    const lng=(Math.min(...coords.map(p=>p[0]))+Math.max(...coords.map(p=>p[0])))/2,lat=(Math.min(...coords.map(p=>p[1]))+Math.max(...coords.map(p=>p[1])))/2;
    const [px,py]=xy([lng,lat]);const size=options.wholeMunicipality?12:16;
    let label=a.barangay,lx=px,ly=py,placed=false;
    for(const short of [false,true]){
      if(short)label=String(labelIndex+1);
      const w=label.length*size*.6+8,h=size+6;
      for(const radius of [0,20,40,60,80,110,140]){
        for(const [dx,dy] of [[0,-radius],[radius,0],[-radius,0],[0,radius],[radius,-radius],[-radius,radius],[radius,radius],[-radius,-radius]]){
          const tx=Math.max(x+w/2+3,Math.min(x+width-w/2-3,px+dx)),ty=Math.max(y+h+3,Math.min(y+height-6,py+dy));
          const box={left:tx-w/2,right:tx+w/2,top:ty-h,bottom:ty+4};
          if(labelBoxes.some(b=>box.left<b.right&&box.right>b.left&&box.top<b.bottom&&box.bottom>b.top))continue;
          labelBoxes.push(box);lx=tx;ly=ty;placed=true;break;
        }if(placed)break;
      }if(placed)break;
    }
    const leader=Math.hypot(lx-px,ly-py)>15?`<line x1="${px}" y1="${py}" x2="${lx}" y2="${ly-4}" stroke="white" stroke-opacity=".7" stroke-width="1"/>`:'';
    return `${leader}<text x="${lx}" y="${ly}" fill="white" stroke="#233327" stroke-width="3" paint-order="stroke" text-anchor="middle" font-size="${size}" font-weight="bold">${esc(label)}</text>`;
  }).join('');
  const midLat=points.reduce((n,p)=>n+p[1],0)/points.length,pixelsPerMetre=world/(40075016.686*Math.cos(midLat*Math.PI/180));
  const metres=[10,20,50,100,200,500,1000,2000,5000,10000,20000,50000].filter(m=>m*pixelsPerMetre<=180).pop()||10,scale=metres*pixelsPerMetre;
  const rowData=selected.length<=8?selected:[{barangay:'Selected barangays (see register)',poles}];
  const tableRows=rowData.map(a=>`<tr><td>${esc(a.barangay)}</td><td>${a.poles.length}</td></tr>`).join('');
  const countTable=rows=>`<table><thead><tr><th>BARANGAY</th><th>NO. OF POLES</th></tr></thead><tbody>${rows}<tr class="total"><td>TOTAL</td><td>${poles.length}</td></tr></tbody></table>`;
  const appendix=selected.length>8?`<section class="sheet appendix"><h2>Barangay Pole Register</h2><p>${esc(selected[0].municipality)}</p>${countTable(selected.map((a,i)=>`<tr><td>${i+1}. ${esc(a.barangay)}</td><td>${a.poles.length}</td></tr>`).join(''))}</section>`:'';
  const missing=selected.length-features.length;
  const outsideExtent=options.wholeMunicipality?poles.filter(p=>{const q=merc([+p.gps_lng,+p.gps_lat]);return q.x<minX||q.x>maxX||q.y<minY||q.y>maxY;}).length:0;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Electrical Utility Pole and Fiber Optic Cable Basemap</title><style>@page{size:A4 portrait;margin:8mm}*{box-sizing:border-box;print-color-adjust:exact;-webkit-print-color-adjust:exact}body{margin:0;background:#e2e8f0;font:12px Arial,sans-serif;color:#111}.toolbar{padding:12px;background:#153047;color:white;position:sticky;top:0;z-index:2}.toolbar button{padding:8px 16px}.sheet{width:194mm;margin:10px auto;padding:3mm;border:2px solid black;background:white;break-after:page}.sheet:last-child{break-after:auto}.map{display:block;width:100%;height:auto}.footer{display:grid;grid-template-columns:1fr 1fr;gap:16px;padding:8px 15px}.legend p{margin:6px 0}.symbol{display:inline-block;width:25px;margin-right:7px}.fiber{border-top:3px solid #2525d6}.pole{width:11px;height:11px;background:#3cff16;border:1px solid #12651a;border-radius:50%;margin-left:7px;margin-right:14px}.boundary{height:12px;border:2px solid #b91c1c}table{width:100%;border-collapse:collapse;font-size:9px}th,td{border:1px solid #222;padding:3px;text-align:left}th{background:#32bce9}td:last-child{text-align:center}.total{background:#ff0;font-weight:bold}.source{font-size:8px;line-height:1.4;padding:5px 15px}.appendix{min-height:100mm}.appendix table{font-size:12px}tr{break-inside:avoid}thead{display:table-header-group}@media screen{.sheet{max-width:calc(100vw - 16px)}.toolbar{overflow-wrap:anywhere}.footer{gap:10px;padding:8px}.legend{min-width:0;font-size:10px}.source{overflow-wrap:anywhere}}@media print{body{background:white}.toolbar{display:none}.sheet{width:100%;margin:0;break-inside:avoid}.appendix{break-inside:auto}}</style><script>let finished=0,failed=0;function tileDone(error){finished++;if(error)failed++;const s=document.getElementById('image-status');if(s)s.textContent=failed?'Some imagery failed to load. Review before printing.':finished>=${tileCount}?'Map ready. Review, then print.':'Loading satellite imagery…';const b=document.getElementById('print-map');if(b&&finished>=${tileCount})b.disabled=false;}setTimeout(()=>{const b=document.getElementById('print-map');if(b)b.disabled=false;if(finished<${tileCount})document.getElementById('image-status').textContent='Imagery is incomplete. Check your connection before printing.';},20000);</script></head><body><div class="toolbar"><button id="print-map" disabled onclick="window.print()">Print / Save PDF</button> <span id="image-status">Loading satellite imagery…</span></div><section class="sheet"><svg class="map" viewBox="0 0 800 890" xmlns="http://www.w3.org/2000/svg"><text x="400" y="36" text-anchor="middle" font-size="25" font-weight="bold">ELECTRICAL UTILITY POLE and</text><text x="400" y="65" text-anchor="middle" font-size="25" font-weight="bold">FIBER OPTIC CABLE</text><text x="400" y="94" text-anchor="middle" font-size="24" font-weight="bold">${options.wholeMunicipality?'WHOLE MUNICIPALITY BASEMAP':'MAP — BASEMAP'}</text><text x="400" y="125" text-anchor="middle" font-size="14">${esc(selected[0].municipality)} · ${esc(context.company.cp_name||'Fiber Plant')}</text><defs><clipPath id="report-map-clip"><rect x="${x}" y="${y}" width="${width}" height="${height}"/></clipPath></defs><g clip-path="url(#report-map-clip)"><rect x="${x}" y="${y}" width="${width}" height="${height}" fill="#d1d5db"/>${tiles}${outlines}${routes}${markers}${labels}</g><g transform="translate(75 170)"><path d="M0 75 L25 0 L50 75 L25 58 Z" fill="white" stroke="black" stroke-width="2"/><path d="M25 0 L25 58 L0 75 Z" fill="black"/><text x="25" y="94" text-anchor="middle" font-size="14" fill="white" stroke="black" paint-order="stroke">N</text></g><g transform="translate(55 285)"><rect x="-8" y="-20" width="${scale+16}" height="40" fill="white" fill-opacity=".85"/><rect width="${scale/2}" height="7" fill="white" stroke="black"/><rect x="${scale/2}" width="${scale/2}" height="7" fill="black"/><text y="-5" font-size="12">0</text><text x="${scale}" y="-5" text-anchor="end" font-size="12">${metres>=1000?metres/1000+' km':metres+' m'}</text></g></svg><div class="footer"><div class="legend"><b>LEGEND:</b><p><span class="symbol fiber"></span>FIBER OPTIC CABLE</p><p><span class="symbol pole"></span>ELECTRICAL UTILITY POLE</p><p><span class="symbol boundary"></span>BARANGAY BOUNDARY</p></div>${countTable(tableRows)}</div><div class="source">Satellite imagery: Esri World Imagery. Boundaries: PSA/NAMRIA-derived, PSGC 3Q 2026; indicative, not cadastral. Counts include GPS-mapped survey records in the selected barangays. ${missing?missing+' barangay boundary/boundaries unavailable; verify names.':''} ${outsideExtent?outsideExtent+' pole GPS point(s) fall outside the municipality extent and require review; retained in the counts.':''} Generated ${esc(new Date().toLocaleString('en-PH',{timeZone:'Asia/Manila'}))}.</div></section>${appendix}</body></html>`;
}
