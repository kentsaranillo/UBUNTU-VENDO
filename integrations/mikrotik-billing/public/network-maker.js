/* Network Topology Maker. Uses the existing Fiber module permissions and topology API. */
(() => {
  'use strict';
  const types = {internet:['Cloud','☁'],router:['Router','⇄'],mikrotik:['MikroTik','⇄'],rack:['Rack','▥'],switch:['Switch','▦'],firewall:['Firewall','▥'],server:['Server','▤'],ap:['Wireless AP','◉'],olt:['OLT','▣'],onu:['ONU / ONT','⌂'],client:['Client','▰'],device:['Accessory','▣'],patch:['Patch panel','▦'],note:['Note','T']};
  const state = {id:null,name:'Untitled network',nodes:[],edges:[],sel:null,mode:'select',from:null,dirty:false,history:[],cursor:-1,view:{x:0,y:0,w:1200,h:750}};
  const $ = id => document.getElementById(id);
  const safe = v => String(v ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const uid = () => 'nt-' + Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16)).join('-');
  const writable = () => typeof canWriteModule !== 'function' || canWriteModule('fiber');
  let root, svg, drag, busy=false, deviceLibrary=null, libraryTarget=null;
  const data = () => ({nodes:state.nodes.map(n=>({...n,picture:pictureFor(n)})),edges:state.edges,meta:{kind:'network-maker',version:1}});
  const snapshot = () => JSON.stringify(data());
  function checkpoint() { state.history.splice(state.cursor+1); state.history.push(snapshot()); if(state.history.length>80)state.history.shift(); state.cursor=state.history.length-1; state.dirty=true; render(); }
  function resetHistory() {state.history=[snapshot()];state.cursor=0;state.dirty=false;render();}
  function restore(delta) {const i=state.cursor+delta;if(i<0||i>=state.history.length)return;state.cursor=i;Object.assign(state,JSON.parse(state.history[i]));state.sel=null;state.from=null;state.dirty=true;render();properties();}
  function selected(){return state.nodes.find(n=>n.id===state.sel)||state.edges.find(e=>e.id===state.sel);}
  function status(message){$('nm-status').textContent=message||`${state.nodes.length} devices · ${state.edges.length} connections${state.dirty?' · Unsaved changes':''}`;}
  const pictureChecks=new Map();
  function validPicture(value){
    if(typeof value!=='string'||value.length>600000)return false;
    if(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value))return true;
    if(pictureChecks.has(value))return pictureChecks.get(value);
    let ok=false;
    if(/^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+={0,2}$/.test(value))try{
      const xml=atob(value.split(',')[1]);
      if(/<!DOCTYPE|<!ENTITY|<\?/i.test(xml))throw Error('Unsupported SVG declaration');
      const doc=new DOMParser().parseFromString(xml,'image/svg+xml');
      const allowed=new Set(['svg','g','defs','path','rect','circle','ellipse','line','polyline','polygon','text','tspan','linearGradient','radialGradient','stop','clipPath','mask','pattern','use','title','desc']);
      ok=doc.documentElement.localName==='svg'&&[...doc.querySelectorAll('*')].every(el=>el.namespaceURI==='http://www.w3.org/2000/svg'&&allowed.has(el.localName)&&[...el.attributes].every(a=>{
        if(a.namespaceURI==='http://www.w3.org/2000/xmlns/')return true;
        if(a.namespaceURI&&a.namespaceURI!=='http://www.w3.org/1999/xlink')return false;
        if(/^on/i.test(a.localName)||/[\\@<>]/.test(a.value))return false;
        if(['href','src'].includes(a.localName)&&!/^#[\w.-]+$/.test(a.value))return false;
        return !/url\s*\(/i.test(a.value)||/^url\(#[\w.-]+\)$/.test(a.value);
      }));
    }catch(_){ok=false;}
    if(pictureChecks.size>1000)pictureChecks.clear();pictureChecks.set(value,ok);return ok;
  }
  const pictureFor=n=>validPicture(n.picture)?n.picture:(window.NETWORK_DEVICE_DEFAULTS?.[n.type==='patch'?'switch':n.type]||'');
  const dimensions = n => n.type === 'rack' ? {w:150,h:210} : pictureFor(n) ? {w:170,h:120} : {w:130,h:70};
  function drawNode(n) {
    const {w,h}=dimensions(n), picture=pictureFor(n);
    return `<g data-id="${safe(n.id)}" transform="translate(${n.x},${n.y})" class="nm-node"><title>${safe(n.label)}${n.model?' · '+safe(n.model):''}</title><rect width="${w}" height="${h}" rx="9" fill="${n.type==='note'?'#50462a':'#26364b'}" stroke="${n.id===state.sel||n.id===state.from?'#fbbf24':'#5c7391'}" stroke-width="2"/>${picture?`<image href="${picture}" x="8" y="7" width="${w-16}" height="${h-48}" preserveAspectRatio="xMidYMid meet"/>`:`<text x="14" y="29" fill="#7dd3fc" font-size="23">${types[n.type]?.[1]||'▣'}</text>`}<text x="${picture?10:47}" y="${picture?h-26:27}" fill="white" font-size="12">${safe(n.label.slice(0,picture?23:13))}</text><text x="12" y="${picture?h-10:52}" fill="#b9c9dd" font-size="11">${safe((n.ip||types[n.type]?.[0]||'Device').slice(0,23))}</text></g>`;
  }
  function refreshPicture(n) {
    const preview=$('nm-picture-preview');if(!preview)return;
    preview.innerHTML=validPicture(n.picture)?`<img src="${n.picture}" alt="Device picture">`:'No picture selected';
    $('nm-picture-remove').disabled=!writable()||!n.picture;
  }
  async function attachPicture(file,n) {
    if(!file||!writable())return;
    if(!['image/jpeg','image/png','image/webp','image/svg+xml'].includes(file.type)||file.size>10*1024*1024)throw Error('Choose an SVG, JPG, PNG or WebP image up to 10 MB.');
    if(file.type==='image/svg+xml'){
      const bytes=new Uint8Array(await file.arrayBuffer());if(bytes.length>440000)throw Error('SVG must be smaller than 440 KB.');
      let binary='';for(const b of bytes)binary+=String.fromCharCode(b);
      const picture='data:image/svg+xml;base64,'+btoa(binary);
      if(!validPicture(picture))throw Error('Use a standalone SVG without scripts, external resources or embedded HTML.');
      if(!writable()||!state.nodes.includes(n))return;
      if(snapshot().length+picture.length>8e6)throw Error('Design has reached its 8 MB limit.');
      n.picture=picture;delete n.pictureCredit;checkpoint();if(selected()===n)refreshPicture(n);return;
    }
    const url=URL.createObjectURL(file);
    try {
      const img=new Image();img.src=url;await img.decode();
      if(!img.naturalWidth||!img.naturalHeight)throw Error('This image could not be read.');
      const scale=Math.min(1,640/Math.max(img.naturalWidth,img.naturalHeight));
      const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(img.naturalWidth*scale));canvas.height=Math.max(1,Math.round(img.naturalHeight*scale));
      canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height);
      const picture=canvas.toDataURL('image/webp',.82);
      if(!validPicture(picture))throw Error('Image is too detailed. Choose a smaller picture.');
      if(!writable()||!state.nodes.includes(n))return;
      if(snapshot().length-(n.picture?.length||0)+picture.length>8e6)throw Error('This design has reached its 8 MB picture limit. Remove pictures or split the design.');
      n.picture=picture;checkpoint();if(selected()===n)refreshPicture(n);status('Device picture added. Save the network to keep it.');
    } finally {URL.revokeObjectURL(url);}
  }
  async function showLibrary(target=null) {
    if(!writable())return;
    libraryTarget=target;
    if(!deviceLibrary){
      status('Loading device library…');
      const response=await fetch('/data/network-device-library.json');
      if(!response.ok)throw Error('Device library could not load. Connect to the server and try again.');
      const content=await response.json();
      deviceLibrary=content.items.filter(item=>typeof item.name==='string'&&validPicture(item.picture));
      $('nm-library-category').innerHTML='<option value="">All categories</option>'+[...new Set(deviceLibrary.map(i=>i.category))].sort().map(c=>`<option>${safe(c)}</option>`).join('');
    }
    $('nm-library-title').textContent=target?'Choose picture for '+target.label:'Add a device from the library';
    $('nm-library-search').value='';$('nm-library-category').value='';
    renderLibrary();$('nm-library').showModal();$('nm-library-search').focus();status();
  }
  function renderLibrary(){
    const term=$('nm-library-search').value.trim().toLowerCase(),category=$('nm-library-category').value;
    const matches=deviceLibrary.map((item,index)=>({...item,index})).filter(item=>(!category||item.category===category)&&item.name.toLowerCase().includes(term));
    $('nm-library-count').textContent=matches.length+' devices';
    $('nm-library-items').innerHTML=matches.length?matches.map(item=>`<button type="button" data-library-index="${item.index}" title="${safe(item.name)}"><img src="${item.picture}" alt="" loading="lazy"><span>${safe(item.name)}</span><small>${safe(item.category)}</small></button>`).join(''):'<p>No models match. Try a shorter model number or upload your own picture in Properties.</p>';
  }
  function useLibrary(index){
    if(!writable())return;
    const item=deviceLibrary?.[index];if(!item)return;
    if(snapshot().length+item.picture.length>8e6){status('Design has reached its 8 MB limit.');return;}
    let n=libraryTarget;
    if(n&&!state.nodes.includes(n)){status('The selected device no longer exists.');$('nm-library').close();return;}
    if(!n){
      const type=Object.hasOwn(types,item.type)?item.type:item.category==='Switches'?'switch':item.category==='Wireless'?'ap':item.category==='Accessories'?'device':'mikrotik';
      n={id:uid(),type,label:item.name,model:item.name,x:state.view.x+state.view.w/2-85,y:state.view.y+state.view.h/2-60};state.nodes.push(n);
    }
    n.picture=item.picture;n.pictureCredit=item.credit||'Device library';
    state.sel=n.id;checkpoint();properties();$('nm-library').close();status('Device picture selected. Save the network to keep it.');
  }
  function render(){
    svg.setAttribute('viewBox',`${state.view.x} ${state.view.y} ${state.view.w} ${state.view.h}`);
    $('nm-links').innerHTML=state.edges.map(e=>{const a=state.nodes.find(n=>n.id===e.source),b=state.nodes.find(n=>n.id===e.target);if(!a||!b)return '';const ad=dimensions(a),bd=dimensions(b),x=a.x+ad.w/2,y=a.y+ad.h/2,X=b.x+bd.w/2,Y=b.y+bd.h/2,mid=(x+X)/2;const path=e.route==='straight'?`M${x},${y} L${X},${Y}`:`M${x},${y} H${mid} V${Y} H${X}`;return `<g data-id="${safe(e.id)}" class="nm-edge"><path d="${path}" fill="none" stroke="transparent" stroke-width="18"/><path d="${path}" fill="none" stroke="${e.id===state.sel?'#fbbf24':e.medium==='wireless'?'#a78bfa':e.medium==='fiber'?'#22c55e':'#38bdf8'}" stroke-width="3" ${e.medium==='wireless'?'stroke-dasharray="8 5"':''}/><text x="${mid}" y="${(y+Y)/2-9}" text-anchor="middle" fill="#dbeafe" font-size="12" paint-order="stroke" stroke="#171e2b" stroke-width="4">${safe(e.label||(e.sourcePort||e.targetPort?[e.sourcePort||'?',e.targetPort||'?'].join(' → '):e.speed||e.medium))}</text></g>`;}).join('');
    $('nm-nodes').innerHTML=state.nodes.map(drawNode).join('');
    $('nm-empty').style.display=state.nodes.length?'none':'';
    $('nm-select').classList.toggle('active',state.mode==='select');$('nm-connect').classList.toggle('active',state.mode==='connect');
    $('nm-undo').disabled=!writable()||state.cursor<1;$('nm-redo').disabled=!writable()||state.cursor>=state.history.length-1;
    status();
  }
  function properties(){
    const n=selected();const panel=$('nm-properties');
    if(!n){panel.innerHTML='<p>Select a device or connection to edit its details.</p><p>Drag devices to move them. Connect: tap the source, then destination. Drag empty canvas to pan. Use + / − to zoom.</p><p>Device details are planning information, not live monitoring.</p>';return;}
    const field=(key,label,options)=>`<label>${label}${options?`<select name="${key}">${options.map(o=>`<option value="${safe(o)}" ${n[key]===o?'selected':''}>${safe(o)}</option>`).join('')}</select>`:`<input name="${key}" value="${safe(n[key]||'')}" maxlength="200">`}</label>`;
    panel.innerHTML=`<form id="nm-form"><strong>${n.source?'Connection':safe(types[n.type]?.[0]||'Device')}</strong>${field('label','Label')}${n.source?field('source','Source',state.nodes.map(n=>n.id))+field('target','Destination',state.nodes.map(n=>n.id))+field('medium','Cable / medium',['fiber','ethernet','wireless'])+field('speed','Bandwidth (e.g. 10 Gbps)')+field('sourcePort','Source port (e.g. SFP1)')+field('targetPort','Destination port (e.g. SFP2)')+field('ports','Cable / legacy port notes')+field('route','Route style',['elbow','straight']):field('ip','IP address / subnet')+field('model','Model')+field('site','Site / barangay')}${field('notes','Notes')}<button type="submit" ${writable()?'':'disabled'}>Apply changes</button><button type="button" data-action="remove" ${writable()?'':'disabled'}>Delete selected</button></form>`;
    if(!n.source){
      panel.insertAdjacentHTML('beforeend',`<button type="button" data-action="racks">${n.type==='rack'?'Edit rack layout':'Mount in rack / view racks'}</button>`);
      panel.insertAdjacentHTML('beforeend',`<section class="nm-picture-controls"><strong>Actual device picture</strong><button type="button" data-action="choose-picture">Choose from device library</button><div id="nm-picture-preview"></div><label>Upload / replace picture<input id="nm-picture-file" type="file" accept="image/svg+xml,image/jpeg,image/png,image/webp" ${writable()?'':'disabled'}></label><button id="nm-picture-remove" type="button">Remove picture</button><small>SVG, JPG, PNG or WebP. Photos are resized; SVG remains vector. Pictures are included in saved designs and exports.</small></section>`);
      refreshPicture(n);
      $('nm-picture-file').onchange=e=>{const file=e.target.files[0];e.target.value='';attachPicture(file,n).catch(error);};
      $('nm-picture-remove').onclick=()=>{if(!writable())return;delete n.picture;checkpoint();refreshPicture(n);};
    }
    if(n.source)for(const key of ['source','target'])panel.querySelectorAll(`[name="${key}"] option`).forEach(o=>o.textContent=state.nodes.find(n=>n.id===o.value)?.label||o.value);
    $('nm-form').onsubmit=e=>{e.preventDefault();if(!writable())return;const values=Object.fromEntries(new FormData(e.target));if(n.source&&values.source===values.target){status('Choose two different devices.');return;}Object.assign(n,values);checkpoint();};
  }
  function add(type,x,y){if(!writable())return;const n={id:uid(),type,label:`${types[type][0]} ${state.nodes.filter(n=>n.type===type).length+1}`,x:x??state.view.x+state.view.w/2-65+(state.nodes.length%4)*20,y:y??state.view.y+state.view.h/2-35+(state.nodes.length%4)*20};state.nodes.push(n);state.sel=n.id;checkpoint();properties();return n;}
  function remove(){if(!writable()||!state.sel)return;const n=selected();if(!confirm(`Delete ${n?.label||'selected connection'}${n?.source?'':' and its connections'}?`))return;for(const mounted of state.nodes.filter(n=>n.rackId===state.sel)){delete mounted.rackId;delete mounted.rackUnit;delete mounted.rackSize;}state.nodes=state.nodes.filter(n=>n.id!==state.sel);state.edges=state.edges.filter(e=>e.id!==state.sel&&e.source!==state.sel&&e.target!==state.sel);state.sel=null;state.from=null;checkpoint();properties();}
  function fit(){if(!state.nodes.length){state.view={x:0,y:0,w:1200,h:750};render();return;}const xs=state.nodes.map(n=>n.x),ys=state.nodes.map(n=>n.y);state.view={x:Math.min(...xs)-80,y:Math.min(...ys)-80,w:Math.max(400,Math.max(...state.nodes.map(n=>n.x+dimensions(n).w))-Math.min(...xs)+160),h:Math.max(300,Math.max(...state.nodes.map(n=>n.y+dimensions(n).h))-Math.min(...ys)+160)};render();}
  function zoom(f){const v=state.view;if(v.w*f<150||v.w*f>20000)return;v.x+=v.w*(1-f)/2;v.y+=v.h*(1-f)/2;v.w*=f;v.h*=f;render();}
  function point(e){const p=svg.createSVGPoint();p.x=e.clientX;p.y=e.clientY;return p.matrixTransform(svg.getScreenCTM().inverse());}
  function discard(){return !state.dirty||confirm('Discard unsaved topology changes?');}
  async function list(){const rows=await api('/topology');$('nm-open').innerHTML='<option value="">Open saved network…</option>'+rows.filter(r=>r.kind==='network-maker').map(r=>`<option value="${r.id}">${safe(r.name)}</option>`).join('');$('nm-open').value=state.id||'';}
  function validate(d){if(d?.meta?.kind!=='network-maker'||!Array.isArray(d.nodes)||!Array.isArray(d.edges)||d.nodes.length>2000||d.edges.length>5000)throw Error('Choose a Network Topology Maker JSON file (up to 2,000 devices).');const ids=new Set();for(const n of d.nodes){if(!n||typeof n.id!=='string'||ids.has(n.id)||!types[n.type]||!Number.isFinite(n.x)||!Number.isFinite(n.y)||Math.abs(n.x)>1e7||Math.abs(n.y)>1e7||typeof n.label!=='string')throw Error('Invalid device data.');if(n.picture!=null&&!validPicture(n.picture))throw Error('Invalid device picture. Use safe embedded SVG, JPG, PNG or WebP images.');ids.add(n.id);}const edges=new Set();for(const e of d.edges){if(!e||typeof e.id!=='string'||ids.has(e.id)||edges.has(e.id)||!ids.has(e.source)||!ids.has(e.target)||e.source===e.target)throw Error('Invalid connection data.');edges.add(e.id);}const rackError=window.NetworkRackRules.validate(d.nodes);if(rackError)throw Error(rackError);return d;}
  async function open(id){if(!id||busy)return;if(!discard()){$('nm-open').value=state.id||'';return;}busy=true;try{const row=await api('/topology/'+encodeURIComponent(id));const d=validate(row.data);Object.assign(state,{id:row.id,name:row.name,nodes:d.nodes,edges:d.edges,sel:null,from:null});$('nm-name').value=state.name;resetHistory();fit();properties();}finally{busy=false;}}
  async function save(copy=false){if(!writable()||busy)return;const name=$('nm-name').value.trim();if(!name){status('Enter a network name before saving.');return;}busy=true;const saved=snapshot();if(saved.length>8e6){busy=false;throw Error('Design exceeds 8 MB. Remove some device pictures before saving.');}try{const row=await api('/topology'+(state.id&&!copy?'/'+state.id:''),state.id&&!copy?'PUT':'POST',{name,data:JSON.parse(saved)});state.id=row.id||state.id;state.name=name;state.dirty=snapshot()!==saved||$('nm-name').value.trim()!==name;await list();render();status(state.dirty?'Saved snapshot; newer changes remain unsaved.':'Network saved.');}finally{busy=false;}}
  function download(content,type,ext){const blob=new Blob([content],{type});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=($('nm-name').value||'network').replace(/[^\w .-]/g,'_')+'.'+ext;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);}
  function exportSvg(){const old={...state.view};fit();const clone=svg.cloneNode(true);clone.setAttribute('xmlns','http://www.w3.org/2000/svg');clone.setAttribute('width','1600');clone.setAttribute('height','1000');clone.insertAdjacentHTML('afterbegin','<rect x="-10000000" y="-10000000" width="20000000" height="20000000" fill="#171e2b"/>');download(new XMLSerializer().serializeToString(clone),'image/svg+xml','svg');state.view=old;render();}
  function template(){if(!writable()||!discard())return;state.id=null;state.nodes=[];state.edges=[];['internet','firewall','router','switch','olt','server','ap','onu'].forEach((type,i)=>state.nodes.push({id:uid(),type,label:types[type][0],x:i<4?80+i*210:710+(i-5)*180,y:i<4?100:350}));[[0,1],[1,2],[2,3],[3,4],[3,5],[3,6],[4,7]].forEach(([a,b])=>state.edges.push({id:uid(),source:state.nodes[a].id,target:state.nodes[b].id,medium:a===4?'fiber':'ethernet',route:'elbow',label:''}));state.sel=null;state.from=null;state.name='ISP network plan';$('nm-name').value=state.name;resetHistory();state.dirty=true;fit();properties();}
  function duplicate(){
    const n=selected();if(!writable()||!n||n.source){status('Select a device to duplicate.');return;}
    if(snapshot().length+JSON.stringify(n).length>8e6){status('Design has reached its 8 MB limit.');return;}
    const copy={...n,id:uid(),label:n.label+' copy',x:n.x+40,y:n.y+40,ip:''};delete copy.rackId;delete copy.rackUnit;delete copy.rackSize;state.nodes.push(copy);state.sel=copy.id;checkpoint();properties();
  }
  function arrange(){
    if(!writable()||!state.nodes.length)return;
    const incoming=new Map(state.nodes.map(n=>[n.id,0])),adj=new Map(state.nodes.map(n=>[n.id,[]]));
    for(const e of state.edges){if(adj.has(e.source)&&incoming.has(e.target)){adj.get(e.source).push(e.target);incoming.set(e.target,incoming.get(e.target)+1);}}
    const levels=new Map(),queue=state.nodes.filter(n=>!incoming.get(n.id)).map(n=>n.id);
    if(!queue.length)queue.push(state.nodes[0].id);queue.forEach(id=>levels.set(id,0));
    for(let i=0;i<queue.length;i++)for(const id of adj.get(queue[i])||[])if(!levels.has(id)){levels.set(id,Math.min(20,levels.get(queue[i])+1));queue.push(id);}
    state.nodes.forEach(n=>{if(!levels.has(n.id))levels.set(n.id,0);});
    const groups=new Map();for(const n of state.nodes){const level=levels.get(n.id);if(!groups.has(level))groups.set(level,[]);groups.get(level).push(n);}
    let column=0;for(const level of [...groups.keys()].sort((a,b)=>a-b)){const group=groups.get(level);group.forEach((n,i)=>{n.x=80+(column+Math.floor(i/4))*260;n.y=80+(i%4)*260;});column+=Math.ceil(group.length/4);}
    checkpoint();fit();status('Layout arranged. Undo restores the previous positions.');
  }
  function focusItem(id){
    const n=state.nodes.find(n=>n.id===id),e=state.edges.find(e=>e.id===id);
    const nodes=n?[n]:e?[state.nodes.find(n=>n.id===e.source),state.nodes.find(n=>n.id===e.target)].filter(Boolean):[];
    if(!nodes.length){status('This item no longer has a visible device.');return;}
    const left=Math.min(...nodes.map(n=>n.x)),top=Math.min(...nodes.map(n=>n.y)),right=Math.max(...nodes.map(n=>n.x+dimensions(n).w)),bottom=Math.max(...nodes.map(n=>n.y+dimensions(n).h));
    state.view={x:left-120,y:top-100,w:Math.max(500,right-left+240),h:Math.max(350,bottom-top+200)};
    state.sel=id;state.mode='select';state.from=null;render();properties();
    if(innerWidth>900)root.classList.remove('nm-show-panel');
    $('nm-navigator').close();$('nm-review').close();svg.closest('.nm-canvas').focus();
  }
  function renderNavigator(){
    const term=$('nm-nav-search').value.trim().toLowerCase();
    const matches=state.nodes.filter(n=>[n.label,n.ip,n.model,n.site,types[n.type]?.[0]].some(v=>String(v||'').toLowerCase().includes(term))).sort((a,b)=>a.label.localeCompare(b.label,undefined,{numeric:true}));
    $('nm-nav-count').textContent=matches.length+' of '+state.nodes.length+' devices';
    $('nm-nav-results').innerHTML=matches.map(n=>`<button type="button" data-focus-id="${safe(n.id)}"><strong>${safe(n.label)}</strong><span>${safe(types[n.type]?.[0]||'Device')} · ${safe(n.ip||'No IP')} ${n.site?' · '+safe(n.site):''}</span></button>`).join('')||'<p>No matching devices.</p>';
  }
  function review(){
    const issues=window.NetworkTopologyChecks.inspect(state.nodes,state.edges);
    $('nm-review-count').textContent=issues.length?issues.length+' items to review':state.nodes.length?'No issues found by these checks.':'Add devices to start checking your topology.';
    $('nm-review-results').innerHTML=issues.map(issue=>`<section><strong>${safe(issue.title)}</strong><p>${safe(issue.detail)}</p>${issue.ids.map(id=>{const n=state.nodes.find(n=>n.id===id),e=state.edges.find(e=>e.id===id);return `<button type="button" data-focus-id="${safe(id)}">${safe(n?.label||e?.label||'View connection')}</button>`;}).join('')}</section>`).join('');
    $('nm-review').showModal();
  }
  async function action(name){if(busy&&!['panels','fit','in','out'].includes(name))return;switch(name){case 'racks':window.NetworkRackEditor.open({nodes:()=>state.nodes,edges:()=>state.edges,picture:pictureFor,write:writable,commit:()=>{checkpoint();properties();},add,name:()=>$('nm-name').value},selected()?.type==='rack'?state.sel:selected()?.rackId);break;case 'find':$('nm-nav-search').value='';renderNavigator();$('nm-navigator').showModal();$('nm-nav-search').focus();break;case 'check':review();break;case 'duplicate':duplicate();break;case 'arrange':arrange();break;case 'device-library':return showLibrary();case 'choose-picture':if(selected()&&!selected().source)return showLibrary(selected());break;case 'save':return save();case 'copy':return save(true);case 'new':if(!discard())return;Object.assign(state,{id:null,nodes:[],edges:[],sel:null,from:null,name:'Untitled network'});$('nm-name').value=state.name;$('nm-open').value='';resetHistory();properties();fit();break;case 'template':template();break;case 'remove':remove();break;case 'undo':if(writable())restore(-1);break;case 'redo':if(writable())restore(1);break;case 'fit':fit();break;case 'in':zoom(.8);break;case 'out':zoom(1.25);break;case 'select':case 'connect':state.mode=name;state.from=null;render();status(name==='connect'?'Tap source device, then destination.':'Select or drag a device. Drag empty canvas to pan.');break;case 'panels':root.classList.toggle('nm-show-panel');break;case 'json':download(JSON.stringify({name:$('nm-name').value,...data()},null,2),'application/json','json');break;case 'export-svg':exportSvg();break;case 'import':if(writable())$('nm-import').click();break;}}
  function error(e){status(e.message||'Unable to complete action.');}
  function size(){if(!root)return;const top=root.getBoundingClientRect().top;root.style.setProperty('--nm-height',Math.max(240,(window.visualViewport?.height||innerHeight)-top-8)+'px');}
  window.networkMakerInit=async()=>{size();root.querySelectorAll('[data-type],#nm-save,#nm-copy,#nm-template,#nm-template-start,#nm-import').forEach(b=>b.disabled=!writable());render();properties();try{await list();}catch(e){error(e);}};
  function setup(){
    const tabs=$('fiber-main-tabs'),content=$('fiber-main-tab-content');if(!tabs||!content)return;
    tabs.insertAdjacentHTML('beforeend','<li class="nav-item"><button class="nav-link" data-bs-toggle="tab" data-bs-target="#fiber-tab-topology" onclick="networkMakerInit()">Network Topology</button></li>');
    content.insertAdjacentHTML('beforeend','<div class="tab-pane fade" id="fiber-tab-topology"></div>');root=$('fiber-tab-topology');
    const button=(action,label)=>`<button type="button" data-action="${action}" id="nm-${action}">${label}</button>`;
    root.innerHTML=`<div class="nm-shell"><header><strong>Network Studio</strong><input id="nm-name" aria-label="Network name" value="Untitled network" maxlength="150">${button('save','Save')}${button('device-library','Devices')}<details><summary>File</summary><div class="nm-file">${button('new','New network')}${button('copy','Save a copy')}${button('template','ISP starter template')}${button('racks','Rack layout')}${button('arrange','Auto layout')}${button('duplicate','Duplicate selected')}<select id="nm-open" aria-label="Open saved network"></select>${button('json','Export JSON')}${button('export-svg','Export SVG')}${button('import','Import JSON')}</div></details>${button('panels','Properties')}</header><nav class="nm-options">${button('find','Find')}${button('check','Check')}${button('select','Select / move')}${button('connect','Connect')}${button('undo','Undo')}${button('redo','Redo')}${button('fit','Fit')}${button('in','+')}${button('out','−')}</nav><div class="nm-body"><aside class="nm-palette" aria-label="Add devices">${Object.entries(types).filter(([t])=>!['device','patch'].includes(t)).map(([t,[label,icon]])=>`<button type="button" data-type="${t}" draggable="true" title="Add ${label}" ${writable()?'':'disabled'}><b>${icon}</b><span>${label}</span></button>`).join('')}</aside><div class="nm-canvas" tabindex="0" aria-label="Network drawing canvas"><svg id="nm-svg" xmlns="http://www.w3.org/2000/svg"><defs><pattern id="nm-grid" width="25" height="25" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" fill="#39475b"/></pattern></defs><rect x="-10000000" y="-10000000" width="20000000" height="20000000" fill="url(#nm-grid)"/><g id="nm-links"></g><g id="nm-nodes"></g></svg><div id="nm-empty"><strong>Plan your network</strong><p>Add devices from the toolbar, then use Connect.</p>${button('template-start','Load ISP starter template')}</div></div><aside class="nm-inspector"><h3>Properties</h3><div id="nm-properties"></div></aside></div><footer id="nm-status" role="status"></footer><input id="nm-import" type="file" accept=".json,application/json" hidden></div>`;
    root.insertAdjacentHTML('beforeend',`<dialog id="nm-library" aria-labelledby="nm-library-title"><div class="nm-library-heading"><strong id="nm-library-title">Device library</strong><button type="button" id="nm-library-close" aria-label="Close device library">Close</button></div><div class="nm-library-filters"><input id="nm-library-search" placeholder="Search model, e.g. CCR1036" aria-label="Search device models"><select id="nm-library-category" aria-label="Device category"><option value="">All categories</option><option>Routers</option><option>Switches</option><option>Wireless</option><option>Accessories</option></select></div><div id="nm-library-count" role="status"></div><div id="nm-library-items"></div><p class="nm-library-credit">SVG device library · MikroTik pack, network-automation and Tabler. <a href="/data/network-svg/SOURCES.txt" target="_blank" rel="noopener">Sources and credits</a>. OLT/ONU symbols are generic, not vendor models.</p></dialog>`);
    root.insertAdjacentHTML('beforeend',`<dialog id="nm-navigator" class="nm-utility-dialog" aria-labelledby="nm-nav-title"><div class="nm-utility-heading"><strong id="nm-nav-title">Find a device</strong><button type="button" data-close-dialog="nm-navigator">Close</button></div><input id="nm-nav-search" placeholder="Search name, IP, model or site…" aria-label="Search topology devices"><p id="nm-nav-count" role="status"></p><div id="nm-nav-results"></div></dialog><dialog id="nm-review" class="nm-utility-dialog" aria-labelledby="nm-review-title"><div class="nm-utility-heading"><strong id="nm-review-title">Topology checks</strong><button type="button" data-close-dialog="nm-review">Close</button></div><p>Checks this drawing for duplicate IPs, unconnected devices and parallel links. Review findings before making changes; this does not test live connectivity.</p><strong id="nm-review-count" role="status"></strong><div id="nm-review-results"></div></dialog>`);
    $('nm-nav-search').oninput=renderNavigator;
    root.addEventListener('click',e=>{const b=e.target.closest('button');if(b?.dataset.closeDialog)$(b.dataset.closeDialog).close();if(b?.dataset.focusId)focusItem(b.dataset.focusId);});
    $('nm-library-close').onclick=()=>$('nm-library').close();
    $('nm-library-search').oninput=renderLibrary;$('nm-library-category').onchange=renderLibrary;
    $('nm-library-items').onclick=e=>{const b=e.target.closest('[data-library-index]');if(b)useLibrary(Number(b.dataset.libraryIndex));};
    svg=$('nm-svg');root.addEventListener('click',e=>{const b=e.target.closest('button');if(b?.dataset.type)add(b.dataset.type);if(b?.dataset.action)Promise.resolve(action(b.dataset.action==='template-start'?'template':b.dataset.action)).catch(error);});
    $('nm-name').oninput=()=>{state.dirty=true;status();};$('nm-open').onchange=e=>open(e.target.value).catch(error);
    $('nm-import').onchange=async e=>{const file=e.target.files[0];e.target.value='';if(!file||!writable()||!discard())return;try{if(file.size>8e6)throw Error('Maximum file size is 8 MB.');const d=validate(JSON.parse(await file.text()));Object.assign(state,{id:null,nodes:d.nodes,edges:d.edges,sel:null,from:null,name:String(d.name||'Imported network')});$('nm-name').value=state.name;resetHistory();state.dirty=true;fit();properties();}catch(e){error(e);}};
    root.querySelectorAll('[data-type]').forEach(b=>b.ondragstart=e=>e.dataTransfer.setData('text/plain',b.dataset.type));svg.ondragover=e=>e.preventDefault();svg.ondrop=e=>{e.preventDefault();const t=e.dataTransfer.getData('text/plain');if(types[t]){const p=point(e);add(t,p.x-65,p.y-35);}};
    svg.onpointerdown=e=>{if(e.button!==0)return;e.preventDefault();const id=e.target.closest('[data-id]')?.dataset.id,p=point(e),n=state.nodes.find(n=>n.id===id);if(state.mode==='connect'&&n&&writable()){if(state.from&&state.from!==id){state.edges.push({id:uid(),source:state.from,target:id,medium:'fiber',route:'elbow',label:''});state.from=null;checkpoint();status('Connection added. Tap another source to continue.');}else{state.from=id;render();status('Now tap the destination device.');}return;}state.sel=id||null;properties();render();drag={id:n&&writable()?id:null,x:p.x,y:p.y,start:n?{x:n.x,y:n.y}:null,view:{...state.view},moved:false};svg.setPointerCapture(e.pointerId);};
    svg.onpointermove=e=>{if(!drag)return;const p=point(e),dx=p.x-drag.x,dy=p.y-drag.y;if(Math.abs(dx)+Math.abs(dy)>1)drag.moved=true;if(drag.id){const n=state.nodes.find(n=>n.id===drag.id);n.x=Math.round((drag.start.x+dx)/10)*10;n.y=Math.round((drag.start.y+dy)/10)*10;}else{state.view.x-=dx;state.view.y-=dy;}render();};
    const end=()=>{if(drag?.id&&drag.moved)checkpoint();drag=null;};svg.onpointerup=end;svg.onpointercancel=end;
    svg.addEventListener('wheel',e=>{e.preventDefault();zoom(e.deltaY>0?1.1:.9);},{passive:false});
    root.addEventListener('keydown',e=>{if($('nm-navigator').open||$('nm-review').open||$('nm-library').open||e.target.matches('input,select,textarea')||!root.classList.contains('active'))return;if(e.key==='Escape'){state.from=null;state.mode='select';render();}if(e.key==='Delete'){e.preventDefault();remove();}if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'){e.preventDefault();if(writable())restore(e.shiftKey?1:-1);}});
    window.addEventListener('beforeunload',e=>{if(state.dirty){e.preventDefault();e.returnValue='';}});window.addEventListener('resize',size);window.visualViewport?.addEventListener('resize',size);document.addEventListener('shown.bs.tab',size);resetHistory();properties();size();
  }
  setup();
})();
