'use strict';
(()=>{
 const $=id=>document.getElementById(id),escape=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 if(!$('operationsPanel'))return;
 const owner=()=>['owner','admin'].includes(admin.currentUser?.role),names={test:'System test',capacity:'Capacity test',bundle:'Full recovery bundle',drill:'Restore test','pitr-plan':'WAL recovery check','pitr-stage':'WAL recovery preparation',configure:'Schedule'};
 let state=null,health=null,pending=false,timer,loading=false,localJob=null;
 const active=()=>Boolean(admin.token&&!$('adminApp').classList.contains('hidden'));
 function markup(id,html){const node=$(id);if(node._opsMarkup!==html){node._opsMarkup=html;node.innerHTML=html;}}
 function resultRows(value,prefix='',depth=0){if(depth>4||!value)return [];
  const rows=[];for(const [key,item]of Object.entries(value)){if(/password|secret|env|manifest|path|directory|traceback|download_id/i.test(key))continue;const label=prefix?prefix+' · '+key.replaceAll('_',' '):key.replaceAll('_',' ');
   if(item&&typeof item==='object')rows.push(...resultRows(item,label,depth+1));
   else if(typeof item==='boolean'||typeof item==='number'||typeof item==='string'&&item.length<350){const verdict=/^(ok|passed|verified)$|_passed$/.test(key);rows.push(`<tr><td>${escape(label)}</td><td>${escape(typeof item==='boolean'?verdict?item?'Passed':'Failed':item?'Yes':'No':item)}</td></tr>`);}
  }return rows.slice(0,80);
 }
 function jobsMarkup(jobs){return jobs.map(j=>`<details class="ops-job" ${j.id===localJob?.id?'open':''}><summary><strong>${escape(names[j.task]||j.task)}</strong><span class="badge ${j.phase==='complete'?'online':j.phase==='failed'?'offline':''}">${escape(j.phase)}</span><time>${escape(new Date(j.created_at).toLocaleString())}</time></summary><p>${escape(j.message)}</p>${j.result?'<div class="table-wrap"><table><tbody>'+resultRows(j.result).join('')+'</tbody></table></div>':''}${j.result?.download_id?`<button class="button secondary compact" type="button" data-operation-export="${escape(j.id)}">Download encrypted bundle</button>`:''}</details>`).join('')||'<p class="muted">No operations run yet.</p>';}
 function render(){
  if(!active())return;
  document.querySelectorAll('[data-operation],#operationsSchedule button,#encryptedBundleForm button').forEach(b=>{b.hidden=!owner();b.disabled=pending||state?.busy||Boolean(localJob)||!state?.worker_ready;});
  $('operationsWorker').textContent=state?.worker_ready?'Ready':'Worker unavailable';
  if(state){const jobs=[...(state.jobs||[])];if(localJob&&!jobs.some(j=>j.id===localJob.id))jobs.unshift(localJob);
   markup('operationsResults',jobsMarkup(jobs.filter(j=>['test','capacity'].includes(j.task)).slice(0,5)));
   markup('recoveryResults',jobsMarkup(jobs.filter(j=>!['test','capacity','configure'].includes(j.task)).slice(0,5)));
   const running=jobs.find(j=>['queued','running'].includes(j.phase));$('operationsMessage').textContent=running?(names[running.task]||running.task)+' · '+running.message:'';
   const settings=state.summary?.settings;
   if(settings&&$('operationsSchedule').dataset.version!==JSON.stringify(settings)){for(const name of ['daily_bundle','weekly_drill','include_zerotier'])$('operationsSchedule').elements[name].checked=settings[name]===true;$('operationsSchedule').dataset.version=JSON.stringify(settings);}
   $('recoveryStatus').textContent='Last full bundle: '+(state.summary?.last_bundle_at?new Date(state.summary.last_bundle_at).toLocaleString():'Not run')+' · Last restore test: '+(state.summary?.last_drill_at?new Date(state.summary.last_drill_at).toLocaleString():'Not run');
  }
  const credits=health?.credits;$('creditCheckSummary').textContent=credits?.sampled_at?`${credits.checked} sessions checked · ${credits.issues.length} need review${credits.reviewed?.length?` · ${credits.reviewed.length} reviewed diagnostic`:''}${credits.recoveries?.length?` · ${credits.recoveries.length} recovery claim`:''} · ${new Date(credits.sampled_at).toLocaleTimeString()}`:'Collecting credit checks…';
  markup('creditIssues',credits?.issues?.length?credits.issues.map(r=>`<tr><td>${escape(r.client_mac)}</td><td>${escape(r.session_id)}</td><td>${escape(r.cause)}</td><td>${escape(r.action)}</td></tr>`).join(''):'<tr><td colspan="4">'+(credits?.sampled_at?'No unresolved credit mismatch in the checked sessions.':'Waiting for credit checks.')+'</td></tr>');
  renderIncidents();
 }
 function renderIncidents(){const target=$('ks2AttentionRows');if(!target||!health)return;let rows=(health.incidents||[]).filter(r=>r.state==='open');if(rows.some(r=>r.incident_key==='internet'))rows=rows.filter(r=>!r.incident_key.startsWith('wan:'));
  $('ks2AttentionCount').textContent=rows.length;
  const html=rows.length?rows.map(r=>`<div class="ks2-alert-row ops-incident"><span class="badge ${r.severity==='critical'?'offline':''}">${escape(r.severity)}</span><div><strong>${escape(r.cause)}</strong><small>${escape(r.action)}</small>${r.acknowledged_by?'<small>Acknowledged by '+escape(r.acknowledged_by)+'</small>':''}</div>${owner()?`<button type="button" class="mini-button" data-incident-ack="${escape(r.incident_key)}" title="Acknowledge incident" aria-label="Acknowledge ${escape(r.cause)}">✓</button><select data-incident-mute="${escape(r.incident_key)}" aria-label="Mute ${escape(r.cause)}"><option value="0">Mute…</option><option value="15">15 min</option><option value="60">1 hour</option><option value="240">4 hours</option></select>`:''}</div>`).join(''):'<div class="ks2-all-clear">No confirmed active incidents.</div>';
  if(target.innerHTML!==html)target.innerHTML=html;
 }
 window.kingsosRenderIncidents=renderIncidents;
 async function refresh(){if(!active()||loading)return;loading=true;try{health=await api('/api/admin/system/incidents');if(owner())state=await api('/api/admin/system/operations');if(localJob&&state?.jobs?.some(j=>j.id===localJob.id))localJob=null;render();}catch(error){$('operationsError').textContent=error.message;}finally{loading=false;clearTimeout(timer);if(active())timer=setTimeout(refresh,state?.busy||localJob?2000:15000);}}
 async function run(task,options={}){if(pending||!owner())return;pending=true;render();$('operationsError').textContent='';try{localJob=await api('/api/admin/system/operations',{method:'POST',body:JSON.stringify({task,options})});$('encryptedBundleForm').reset();if(task==='test'||task==='capacity'){switchTab('system');document.querySelector('#systemTab [data-section-key="tools"]')?.click();}}catch(error){$('operationsError').textContent=error.message;}finally{pending=false;render();clearTimeout(timer);timer=setTimeout(refresh,500);}}
 document.addEventListener('click',async event=>{const task=event.target.closest('[data-operation]')?.dataset.operation;if(task){await run(task);return;}const ack=event.target.closest('[data-incident-ack]');if(ack&&owner()){try{await api('/api/admin/system/incidents/acknowledge',{method:'POST',body:JSON.stringify({key:ack.dataset.incidentAck})});await refresh();}catch(error){$('operationsError').textContent=error.message;}}
  const exportButton=event.target.closest('[data-operation-export]');if(exportButton&&owner()){try{const ticket=await api('/api/admin/system/operations/export/'+exportButton.dataset.operationExport+'/ticket',{method:'POST',body:'{}'});const link=document.createElement('a');link.href=ticket.url;link.rel='noreferrer';link.download='kingsos-recovery-'+exportButton.dataset.operationExport+'.enc';link.click();}catch(error){$('operationsError').textContent=error.message;}}
 });
 document.addEventListener('change',async event=>{if(!event.target.matches('[data-incident-mute]')||!owner()||!Number(event.target.value))return;try{await api('/api/admin/system/incidents/acknowledge',{method:'POST',body:JSON.stringify({key:event.target.dataset.incidentMute,mute_minutes:Number(event.target.value)})});await refresh();}catch(error){$('operationsError').textContent=error.message;}});
 $('operationsSchedule').addEventListener('submit',event=>{event.preventDefault();const f=event.currentTarget;run('configure',Object.fromEntries(['daily_bundle','weekly_drill','include_zerotier'].map(k=>[k,f.elements[k].checked])));});
 $('encryptedBundleForm').addEventListener('submit',event=>{event.preventDefault();run('bundle',{encrypted:true,password:event.currentTarget.elements.password.value,include_zerotier:$('operationsSchedule').elements.include_zerotier.checked});});
 window.addEventListener('vendo:admin-session',()=>{clearTimeout(timer);if(active())refresh();else{health=null;state=null;localJob=null;}});
 const overviewTimer=setInterval(()=>{if(!$('ks2Overview')||$('overviewTestSystem')||!active())return;const button=document.createElement('button');button.id='overviewTestSystem';button.type='button';button.className='ks2-button';button.dataset.operation='test';button.textContent='Test system';button.hidden=!owner();$('ks2Overview').querySelector('.ks2-attention header')?.append(button);},1000);overviewTimer.unref?.();
})();
