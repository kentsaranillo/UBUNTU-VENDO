/* Rack elevation editor, backed by the same topology nodes and undo history. */
(() => {
  'use strict';
  const R=window.NetworkRackRules;
  const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const $=id=>document.getElementById(id);
  let host,rackId,deviceId;
  function rack(){return host.nodes().find(n=>n.id===rackId&&n.type==='rack');}
  function device(){return host.nodes().find(n=>n.id===deviceId);}
  function message(text){$('nr-message').textContent=text;}
  function slots(r,print=false){
    const mounted=host.nodes().filter(n=>n.rackId===r.id);
    return Array.from({length:R.rackHeight(r)},(_,i)=>{
      const u=R.rackHeight(r)-i,n=mounted.find(n=>u>=Number(n.rackUnit)&&u<Number(n.rackUnit)+Number(n.rackSize||1));
      const top=n&&u===Number(n.rackUnit)+Number(n.rackSize||1)-1;
      return `<${print?'div':'button'} ${print?'':'type="button"'} class="nr-slot ${n?'nr-filled':''}" data-unit="${u}" ${n?`data-mounted="${esc(n.id)}"`:''} title="U${u}${n?' · '+esc(n.label):' · Empty'}"><span>U${u}</span><span>${n?(top?esc(n.label):'↳ '+esc(n.label)):'Empty'}</span>${top&&host.picture(n)?`<img src="${host.picture(n)}" alt="">`:''}</${print?'div':'button'}>`;
    }).join('');
  }
  function render(){
    const racks=host.nodes().filter(n=>n.type==='rack');if(!racks.some(r=>r.id===rackId))rackId=racks[0]?.id;
    $('nr-racks').innerHTML=racks.map(r=>`<option value="${esc(r.id)}">${esc(r.label)}</option>`).join('');$('nr-racks').value=rackId||'';
    const r=rack();$('nr-work').hidden=!r;$('nr-empty').hidden=!!r;
    if(!r)return;
    $('nr-height').value=String(R.rackHeight(r));$('nr-height').disabled=!host.write();
    const equipment=host.nodes().filter(R.mountable);
    if(!equipment.some(n=>n.id===deviceId))deviceId=equipment[0]?.id;
    $('nr-device').innerHTML='<option value="">Choose equipment…</option>'+equipment.map(n=>`<option value="${esc(n.id)}">${esc(n.label)}${n.rackId?' · mounted':''}</option>`).join('');$('nr-device').value=deviceId||'';
    $('nr-stock').innerHTML=equipment.filter(n=>!n.rackId||n.rackId===r.id).map(n=>`<button type="button" draggable="${host.write()}" data-device="${esc(n.id)}">${esc(n.label)}<small>${n.rackId?'U'+n.rackUnit+' · '+(n.rackSize||1)+'U':'Not mounted'}</small></button>`).join('')||'<p>Add equipment to your topology or create a patch panel below.</p>';
    $('nr-slots').innerHTML=slots(r);
    const used=host.nodes().filter(n=>n.rackId===r.id).reduce((a,n)=>a+Number(n.rackSize||1),0);$('nr-occupancy').textContent=`${used}U used · ${R.rackHeight(r)-used}U available`;
    $('nr-unit').max=R.rackHeight(r);$('nr-size').max=R.rackHeight(r);
    document.querySelectorAll('#nr-dialog [data-write]').forEach(b=>b.disabled=!host.write());
    selection();
  }
  function selection(){const n=device();$('nr-device').value=deviceId||'';$('nr-size').value=n?.rackSize||1;$('nr-unit').value=n?.rackId===rackId?n.rackUnit:1;$('nr-remove').disabled=!host.write()||!n?.rackId;}
  function place(){
    if(!host.write())return;
    const n=device(),r=rack(),u=Number($('nr-unit').value),size=Number($('nr-size').value);
    const error=R.placement(host.nodes(),r,n,u,size);if(error){message(error);return;}
    Object.assign(n,{rackId:r.id,rackUnit:u,rackSize:size});host.commit();render();message(`${n.label} placed at U${u}–U${u+size-1}. Save the network to keep this layout.`);
  }
  function print(){
    const r=rack();if(!r)return;
    const win=window.open('','_blank');if(!win){message('Allow pop-ups to open the rack report.');return;}
    const members=host.nodes().filter(n=>n.rackId===r.id).sort((a,b)=>b.rackUnit-a.rackUnit),ids=new Set(members.map(n=>n.id)),edges=host.edges().filter(e=>ids.has(e.source)||ids.has(e.target));
    const label=id=>host.nodes().find(n=>n.id===id)?.label||'Unknown device';
    const rows=members.map(n=>`<tr><td>U${n.rackUnit}–U${Number(n.rackUnit)+Number(n.rackSize||1)-1}</td><td>${esc(n.label)}</td><td>${esc(n.model)}</td><td>${esc(n.ip)}</td><td>${esc(n.notes)}</td></tr>`).join('');
    win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(r.label)} — Rack report</title><style>body{font:12px Arial;color:#182333;margin:24px}h1{font-size:22px}h2{font-size:17px}.nr-slot{display:grid;grid-template-columns:45px 1fr 90px;border:1px solid #b5bfce;height:16px;align-items:center;font-size:10px;padding:1px 5px}.nr-slot img{max-height:15px;max-width:85px}.nr-filled{background:#e4eef8}.elevation{max-width:560px;margin:auto}.register{break-before:page}table{border-collapse:collapse;width:100%;margin:14px 0}th,td{border:1px solid #bbc4d1;padding:6px;text-align:left;overflow-wrap:anywhere}thead{display:table-header-group}tr{break-inside:avoid}@page{size:A4 portrait;margin:12mm}@media print{body{margin:0}.print-tools{display:none}}</style></head><body><div class="print-tools"><button id="nr-print-now" disabled>Print / Save PDF</button><span id="nr-ready"> Preparing pictures…</span></div><h1>${esc(r.label)} · ${R.rackHeight(r)}U rack</h1><p>${esc(host.name())} · ${esc(r.site||'')} · ${esc(new Date().toLocaleString('en-PH',{timeZone:'Asia/Manila'}))}</p><div class="elevation">${slots(r,true)}</div><section class="register"><h2>Equipment list — ${esc(r.label)}</h2><table><thead><tr><th>Units</th><th>Equipment</th><th>Model</th><th>IP</th><th>Notes</th></tr></thead><tbody>${rows||'<tr><td colspan="5">No equipment mounted.</td></tr>'}</tbody></table><h2>Cable connections</h2><table><thead><tr><th>From / port</th><th>To / port</th><th>Medium</th><th>Bandwidth</th><th>Notes</th></tr></thead><tbody>${edges.map(e=>`<tr><td>${esc(label(e.source))}<br>${esc(e.sourcePort||'')}</td><td>${esc(label(e.target))}<br>${esc(e.targetPort||'')}</td><td>${esc(e.medium)}</td><td>${esc(e.speed)}</td><td>${esc(e.ports||'')} ${esc(e.notes||'')}</td></tr>`).join('')||'<tr><td colspan="5">No drawn connections for this rack.</td></tr>'}</tbody></table></section></body></html>`);win.document.close();
    win.document.getElementById('nr-print-now').onclick=()=>win.print();
    Promise.all([...win.document.images].map(img=>img.decode().catch(()=>null))).then(()=>{win.document.getElementById('nr-print-now').disabled=false;win.document.getElementById('nr-ready').textContent=' Ready to print.';});
  }
  function setup(){
    if($('nr-dialog'))return;
    const d=document.createElement('dialog');d.id='nr-dialog';d.setAttribute('aria-labelledby','nr-title');d.innerHTML=`<header><strong id="nr-title">Rack layout editor</strong><button type="button" id="nr-close">Close</button></header><div class="nr-toolbar"><label>Rack<select id="nr-racks"></select></label><button type="button" id="nr-new" data-write>Add rack</button><button type="button" id="nr-print">Print rack report</button></div><p id="nr-empty">Add a rack to start arranging your equipment.</p><div id="nr-work"><div class="nr-toolbar"><label>Rack height<select id="nr-height">${R.heights.map(h=>`<option value="${h}">${h}U</option>`).join('')}</select></label><span id="nr-occupancy"></span></div><div class="nr-mobile-tabs"><button type="button" id="nr-show-equipment">Equipment</button><button type="button" id="nr-show-elevation">Rack units</button></div><div class="nr-columns"><section class="nr-equipment"><h3>Equipment</h3><p>Drag equipment onto a unit, or select it and tap an empty slot. Unit 1 is at the bottom.</p><div id="nr-stock"></div><button type="button" id="nr-patch" data-write>Add patch panel</button><label>Equipment<select id="nr-device"></select></label><label>Bottom unit<input id="nr-unit" type="number" min="1" value="1"></label><label>Equipment height (U)<input id="nr-size" type="number" min="1" value="1"></label><div class="nr-toolbar"><button type="button" id="nr-place" data-write>Place / move</button><button type="button" id="nr-remove" data-write>Unmount</button></div></section><section class="nr-elevation"><h3>Front elevation</h3><div id="nr-slots"></div></section></div></div><p id="nr-message" role="status"></p>`;document.body.append(d);
    $('nr-close').onclick=()=>d.close();$('nr-show-equipment').onclick=()=>d.classList.remove('nr-view-elevation');$('nr-show-elevation').onclick=()=>d.classList.add('nr-view-elevation');$('nr-new').onclick=()=>{if(!host.write())return;rackId=host.add('rack').id;render();};$('nr-patch').onclick=()=>{if(!host.write())return;deviceId=host.add('patch').id;render();};
    $('nr-racks').onchange=e=>{rackId=e.target.value;render();message('');};$('nr-device').onchange=e=>{deviceId=e.target.value;selection();};
    $('nr-height').onchange=e=>{const r=rack();if(!r||!host.write())return;const height=Number(e.target.value);if(host.nodes().some(n=>n.rackId===r.id&&Number(n.rackUnit)+Number(n.rackSize||1)-1>height)){e.target.value=R.rackHeight(r);message('Move equipment below the new rack height before resizing.');return;}r.rackHeight=height;host.commit();render();message('Rack height updated.');};
    $('nr-place').onclick=place;$('nr-remove').onclick=()=>{const n=device();if(!n||!host.write())return;delete n.rackId;delete n.rackUnit;delete n.rackSize;host.commit();render();message('Equipment unmounted; it remains in the topology with its connections.');};$('nr-print').onclick=print;
    $('nr-stock').onclick=e=>{const b=e.target.closest('[data-device]');if(b){deviceId=b.dataset.device;selection();}};
    $('nr-stock').ondragstart=e=>{const b=e.target.closest('[data-device]');if(b&&host.write()){deviceId=b.dataset.device;selection();e.dataTransfer.setData('text/plain',deviceId);}};
    $('nr-slots').ondragover=e=>{if(e.target.closest('[data-unit]'))e.preventDefault();};
    $('nr-slots').ondrop=e=>{e.preventDefault();const slot=e.target.closest('[data-unit]');if(!slot)return;const id=e.dataTransfer.getData('text/plain');if(!host.nodes().some(n=>n.id===id))return;deviceId=id;selection();$('nr-unit').value=slot.dataset.unit;place();};
    $('nr-slots').onclick=e=>{const slot=e.target.closest('[data-unit]');if(!slot)return;if(slot.dataset.mounted){deviceId=slot.dataset.mounted;selection();message('Selected mounted equipment. Choose another empty unit to move it.');}else{$('nr-unit').value=slot.dataset.unit;if(deviceId)place();}};
  }
  window.NetworkRackEditor={open(context,id){host=context;setup();rackId=id;deviceId=null;render();message('Rack changes join the topology undo history. Save the network when finished.');$('nr-dialog').showModal();}};
})();
