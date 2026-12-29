'use strict';
(()=>{
 const $=id=>document.getElementById(id);if(!$('nccWanCards'))return;
 let insights={},traffic={},trafficError='',userId,serverClock;
 // Server observations use the server clock. Monotonic elapsed time expires
 // samples even when the phone/PC clock is wrong or changes while viewing.
 const observeClock=value=>{const at=Date.parse(value);if(Number.isFinite(at)&&(!serverClock||at>serverClock.at))serverClock={at,received:performance.now()};};
 const now=()=>serverClock?serverClock.at+Math.max(0,performance.now()-serverClock.received):Date.now();
 const finite=value=>typeof value==='number'&&Number.isFinite(value),text=value=>esc(String(value??'—'));
 const time=value=>value?new Date(value).toLocaleTimeString():'Not sampled';
 const fresh=(at,limit)=>Boolean(at&&Number.isFinite(Date.parse(at))&&now()-Date.parse(at)>=-5000&&now()-Date.parse(at)<=limit);
 const speed=value=>finite(value)?bitrate(value):'—';
 const pill=(label,state)=>`<span class="ncc-state ${state}"><i aria-hidden="true"></i>${text(label)}</span>`;
 function wanSnapshot(){
  const overview=admin.data||{},stamp=overview.sampled_at||overview.server_time;
  // Network polling stops outside its tab. A retained Network sample must not
  // hide the newer Overview sample after returning to the dashboard.
  return Array.isArray(traffic.wan_telemetry)&&fresh(traffic.sampled_at,12000)&&(!fresh(stamp,12000)||Date.parse(traffic.sampled_at)>=Date.parse(stamp))?traffic:overview;
 }
 function wanRows(){
  // Overview receives usage directly; visiting Network is not required to
  // establish the authoritative clock. Repainting an old sample never renews it.
  observeClock(admin.data?.server_time);
  const network=admin.network||{},settings=network.settings||{},quality=insights.wans||[],sample=wanSnapshot(),measured=sample.wan_telemetry||[];let configured=[];
  try{configured=JSON.parse(settings.multi_wan_config||'[]').filter(w=>w.enabled!==false);}catch{}
  if(settings.multi_wan_enabled!=='1')configured=settings.network_wan_if?[{interface:settings.network_wan_if}]:[];
  if(!configured.length)configured=(quality.length?quality:measured).map(w=>({interface:w.source_interface||w.interface}));
  return configured.map((item,index)=>{
   const q=quality.find(w=>w.source_interface===item.interface||w.interface===item.interface),actual=q?.interface||item.interface,m=measured.find(w=>w.interface===actual||w.interface===item.interface),runtime=network.multi_wan?.wans?.find(w=>w.source_interface===item.interface||w.interface===actual);
   const qFresh=q&&!insights.stale&&fresh(insights.sampled_at,45000)&&!q.stale,mFresh=m&&!m.stale&&fresh(m.last_checked,30000),online=qFresh?q.online:mFresh?m.online:fresh(runtime?.last_checked,30000)?runtime.online:null;
   const state=online===false?'failed':online!==true?'unknown':qFresh&&(q.condition==='degraded'||finite(q.latency_ms)&&q.latency_ms>=100)?'warning':'good';
   const sampled=sample.sampled_at||sample.server_time,rateFresh=fresh(sampled,12000)&&!(sample===traffic&&trafficError),rx=rateFresh?m?.rx_bps:null,tx=rateFresh?m?.tx_bps:null,link=m?.link_speed_mbps,load=finite(link)&&link>0&&finite(rx)&&finite(tx)?Math.min(100,Math.max(rx,tx)/(link*1000000)*100):null;
   return {id:item.interface,actual,highLatency:qFresh&&finite(q.latency_ms)&&q.latency_ms>=100,name:network.interface_descriptions?.[item.interface]||'WAN '+(index+1),online,state,rx,tx,load,link,latency:qFresh?q.latency_ms:null,loss:qFresh?q.packet_loss_percent:null,checked:qFresh?insights.sampled_at:m?.last_checked,draining:q?.draining||false};
  });
 }
 function renderWans(rows){const markup=rows.map(w=>`<article class="ncc-wan-card ${w.state}"><header><div><span class="ncc-label">UPLINK</span><h3>${text(w.name)}</h3><small>${text(w.actual)}</small></div>${pill(w.state==='good'?'Online':w.state==='failed'?'Offline':w.state==='warning'?'Degraded':'Not verified',w.state)}</header><div class="ncc-speeds"><span><small>↓ Download</small><strong>${speed(w.rx)}</strong></span><span><small>↑ Upload</small><strong>${speed(w.tx)}</strong></span></div><div class="ncc-wan-metrics"><span title="Mean ICMP latency; high threshold is 100 ms">Latency <b>${finite(w.latency)?text(w.latency)+' ms':'—'}</b></span><span>Loss <b>${finite(w.loss)?text(w.loss)+'%':'—'}</b></span><span title="Utilization of the Ethernet link, not the ISP subscription speed">Link use <b>${finite(w.load)?w.load.toFixed(1)+'%':'—'}</b></span></div><meter class="ncc-load" min="0" max="100" value="${finite(w.load)?w.load:0}" role="${finite(w.load)?'meter':'img'}" aria-label="${text(w.name)} Ethernet link utilization" aria-valuemin="0" aria-valuemax="100" ${finite(w.load)?`aria-valuenow="${w.load.toFixed(1)}"`:'aria-valuetext="Not measured"'}></meter><footer>Health ${text(time(w.checked))}${w.draining?' · Draining new connections':''}${!finite(w.load)?' · Link capacity or traffic unavailable':''}</footer></article>`).join('')||'<p class="ncc-empty">No WAN is configured. Open WAN → Uplinks to configure an ISP.</p>';
  const presented=window.kingsWanMarkup?window.kingsWanMarkup(rows):markup;$('nccWanCards').innerHTML=presented;$('networkWanStatus').innerHTML=presented;
  const stamp=traffic.sampled_at||admin.data?.sampled_at;$('nccSampleTime').textContent=trafficError||(fresh(stamp,12000)?'Traffic '+time(stamp)+' · sampled every 2s':stamp?'Traffic sample delayed · '+time(stamp):'Waiting for measured traffic');
 }
 function findings(rows,machines){const results=[];
  for(const w of rows)if(['failed','warning'].includes(w.state))results.push({state:w.state,title:w.name+(w.state==='failed'?' is offline':w.highLatency?' · high latency':' is degraded'),detail:w.actual+(w.highLatency?' · '+w.latency+' ms; threshold 100 ms':(finite(w.loss)?' · '+w.loss+'% loss':'')+(w.state==='warning'?' · Review DNS and jitter checks':'')),view:'multiwan',group:'wan'});
  for(const w of insights.workers||[])if(w.error)results.push({state:'failed',title:w.worker+' configuration failed',detail:w.error,section:'changes'});
  for(const c of insights.conflicts||[])results.push({state:c.severity==='error'?'failed':'warning',title:'Configuration needs review',detail:c.message,section:'diagnostics'});
  for(const c of admin.network?.vlan_health?.checks||[])if(!c.ok)results.push({state:'failed',title:c.label,detail:c.detail||c.value,view:'vlans',group:'customers'});
  for(const m of machines){if(m.online===false||m.online===0)results.push({state:'failed',title:m.name+' is offline',detail:'No recent station heartbeat',station:m.id});else if(['high','rto'].includes(m.ping?.status))results.push({state:m.ping.status==='rto'?'failed':'warning',title:m.name+(m.ping.status==='rto'?' · ping RTO':' · high ping'),detail:m.ping.status==='rto'?'ICMP timed out; heartbeat is still online':m.ping.rtt_ms+' ms · high threshold 100 ms',station:m.id});}
  if(insights.stale)results.push({state:'unknown',title:'Health measurements are delayed',detail:'Waiting for the background monitor',section:'diagnostics'});
  return results.sort((a,b)=>({failed:0,warning:1,unknown:2}[a.state]-({failed:0,warning:1,unknown:2}[b.state])));
 }
 function renderAlerts(list){$('nccAlertCount').textContent=list.length;$('nccAlertCount').className='badge '+(list.length?'offline':'neutral');if($('nccAlerts').contains(document.activeElement))return;
  const stationAccess=admin.currentUser?.modules?.includes('stations');$('nccAlerts').innerHTML=list.length?list.slice(0,12).map((f,i)=>{const actionable=!f.station||stationAccess;return `<${actionable?'button type="button"':'div'} class="ncc-alert ${f.state}" ${actionable?`data-ncc-finding="${i}"`:''}><span aria-hidden="true">${f.state==='failed'?'!':f.state==='warning'?'△':'—'}</span><span><strong>${text(f.title)}</strong><small>${text(f.detail)}</small></span>${actionable?'<b aria-hidden="true">›</b>':''}</${actionable?'button':'div'}>`;}).join('')+(list.length>12?`<small class="ncc-overflow-note">Showing 12 of ${list.length} findings. Open Stations or Diagnostics for full detail.</small>`:''):'<div class="ncc-all-clear"><span aria-hidden="true">✓</span><strong>No issues in the available samples</strong><small>Missing measurements remain unverified.</small></div>';
  $('nccAlerts').onclick=e=>{const b=e.target.closest('[data-ncc-finding]');if(!b)return;const f=list[Number(b.dataset.nccFinding)];if(f.station){const m=admin.data?.machines?.find(m=>m.id===f.station);if(!m)return;admin.stationHealthFilter='all';$('stationSearch').value=m.name;switchTab('stations');renderStations();}else if(f.view)openNetworkView(f.group,f.view);else $('networkTab').querySelector(':scope>.module-subnav [data-section-key="'+f.section+'"]')?.click();};
 }
 function renderStationStrip(machines){if(!Array.isArray(admin.data?.machines)){$('stationHealthStrip').innerHTML='<span class="ncc-empty">Waiting for station snapshot</span>';return;}const selected=admin.stationHealthFilter||'all',items=[['all','All',machines.length],['online','Online',machines.filter(m=>Boolean(m.online)).length],['offline','Offline',machines.filter(m=>m.online===0||m.online===false).length],['high','High ping',machines.filter(m=>m.ping?.status==='high').length],['rto','RTO',machines.filter(m=>m.ping?.status==='rto').length]];if(!$('stationHealthStrip').contains(document.activeElement))$('stationHealthStrip').innerHTML=items.map(([key,label,count])=>`<button type="button" data-station-health="${key}" aria-pressed="${selected===key}" class="ncc-filter ${selected===key?'selected':''} ${key==='offline'||key==='rto'?'failed':key==='high'?'warning':key==='online'?'good':''}">${label}<b>${count}</b></button>`).join('');}
 function render(){
  if(userId!==admin.currentUser?.id){userId=admin.currentUser?.id;admin.networkTrafficRestricted=false;trafficError='';}
  const rows=wanRows(),machines=admin.data?.machines||[],verified=rows.filter(w=>w.online===true).length,healthy=rows.filter(w=>w.state==='good').length,known=rows.some(w=>w.online!==null),issues=findings(rows,machines),worst=issues.some(f=>f.state==='failed')?'failed':issues.some(f=>f.state==='warning')?'warning':!known||issues.some(f=>f.state==='unknown')?'unknown':'good';
  const zoneCounts=admin.zones?.some(z=>finite(z.active_client_count)),clients=zoneCounts?admin.zones.reduce((n,z)=>n+(z.enabled?Number(z.active_client_count)||0:0),0):null,available=machines.filter(m=>Boolean(m.online)).length;
  const stats=[['Internet',!known?'Unverified':verified?'Online':'Offline',rows.length?verified+' / '+rows.length+' responding':'No configured uplink',!known?'unknown':verified?'good':'failed'],['Healthy WANs',rows.length?healthy+' / '+rows.length:'—','Health checks and link state',healthy===rows.length&&rows.length?'good':'unknown'],['Active clients',zoneCounts?clients:'—','Paid or bypass authorization','neutral'],['Stations',admin.data?.machines?available+' / '+machines.length:'—','Recent station heartbeats',!admin.data?.machines?'unknown':available===machines.length?'good':'warning']];
  $('networkOverviewStats').innerHTML=stats.map(([label,value,detail,state])=>`<div class="ncc-kpi ${state}"><span>${label}</span><strong>${text(value)}</strong><small>${text(detail)}</small></div>`).join('');$('networkOverviewStatus').outerHTML=`<span id="networkOverviewStatus" class="ncc-state ${worst}"><i aria-hidden="true"></i>${worst==='failed'?'Needs attention':worst==='warning'?'Review warnings':worst==='unknown'?'Waiting for measurements':'Network healthy'}</span>`;
  renderWans(rows);renderAlerts(issues);renderStationStrip(machines);
  const zones=admin.zones||[];$('vlanHealthTotals').innerHTML=`<span><b>${zones.length}</b> Networks</span><span><b>${zones.filter(z=>z.enabled).length}</b> Enabled</span><span><b>${zoneCounts?clients:'—'}</b> Authorized clients</span><span><b>${zoneCounts?zones.reduce((n,z)=>n+(Number(z.inactive_client_count)||0),0):'—'}</b> Inactive clients</span><small>${admin.snapshot_received_at?'Updated '+new Date(admin.snapshot_received_at).toLocaleTimeString():'Waiting for snapshot'}</small>`;
 }
 window.kingsWanRows=wanRows;window.renderNetworkControlCenter=render;window.updateNetworkTraffic=value=>{observeClock(value.server_time);traffic=value;trafficError='';render();};window.networkTrafficUnavailable=error=>{trafficError=error?.status===403?'Traffic telemetry unavailable for this role':'Traffic connection interrupted · retrying';if(error?.status===403)admin.networkTrafficRestricted=true;render();};
 window.addEventListener('vendo:network-insights',e=>{insights=e.detail||{};observeClock(insights.server_time);render();});
 const originalNetwork=renderNetwork;renderNetwork=function(){originalNetwork();render();};const originalStations=renderStations;renderStations=function(){originalStations();render();};
 $('stationHealthStrip').onclick=e=>{const b=e.target.closest('[data-station-health]');if(!b)return;admin.stationHealthFilter=b.dataset.stationHealth;$('stationSearch').value='';document.activeElement?.blur();renderStations();};
 const measure=()=>{const root=$('networkTab'),sidebar=document.querySelector('.sidebar'),nav=root.querySelector(':scope>.module-subnav');const sidebarStyle=sidebar?getComputedStyle(sidebar):null,sidebarRect=sidebar?.getBoundingClientRect(),horizontalHeader=sidebarStyle?.position==='sticky'&&sidebarRect.width>=innerWidth*.9&&sidebarRect.height<innerHeight*.5;root.style.setProperty('--ncc-sidebar-height',(horizontalHeader?sidebarRect.height:0)+'px');root.style.setProperty('--ncc-main-nav-height',(nav?.getBoundingClientRect().height||44)+'px');};if(window.ResizeObserver){const resize=new ResizeObserver(measure);resize.observe(document.querySelector('.sidebar'));resize.observe($('networkTab').querySelector(':scope>.module-subnav'));}window.addEventListener('resize',measure);measure();
 render();
})();
