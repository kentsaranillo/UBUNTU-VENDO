(()=>{
 'use strict';
 const q=id=>document.getElementById(id),panel=q('integrationsPanel');if(!panel)return;
 let loading=false,loaded=false;
 const allowed=()=>['owner','admin'].includes(admin.currentUser?.role);
 const message=(text,error=false)=>{q('apiMessage').textContent=text;q('apiMessage').classList.toggle('api-error',error);};
 const hideKey=()=>{q('apiToken').value='';q('apiCreatedKey').classList.add('hidden');};
 const date=value=>value?new Date(value).toLocaleString():'Never';
 function rowCell(row,text){const cell=document.createElement('td');cell.textContent=text;row.append(cell);return cell;}
 function render(data){
  q('apiBase').textContent=location.origin+data.base_path;
  if(!loaded){
   q('apiScopes').replaceChildren();
   Object.entries(data.scopes).forEach(([scope,label])=>{const wrapper=document.createElement('label'),input=document.createElement('input'),text=document.createElement('span');input.type='checkbox';input.name='scope';input.value=scope;input.checked=data.default_scopes.includes(scope);text.textContent=label;wrapper.append(input,text);q('apiScopes').append(wrapper);});
   const expires=new Date(Date.now()+90*86400000);expires.setMinutes(expires.getMinutes()-expires.getTimezoneOffset());q('apiKeyForm').elements.expires_at.value=expires.toISOString().slice(0,16);
  }
  loaded=true;q('apiKeysBody').replaceChildren();
  data.keys.forEach(key=>{
   const row=document.createElement('tr'),identity=rowCell(row,key.name),hint=document.createElement('small');hint.textContent=key.token_prefix+'…';identity.append(hint);
   rowCell(row,key.scopes.join(', '));rowCell(row,date(key.last_used_at));
   const expired=Date.parse(key.expires_at)<=Date.now(),status=key.revoked_at?'Revoked':expired?'Expired':'Active';rowCell(row,date(key.expires_at)+' · '+status);
   const actions=rowCell(row,'');if(!key.revoked_at){const button=document.createElement('button');button.className='button secondary compact';button.type='button';button.textContent='Revoke';button.setAttribute('aria-label','Revoke '+key.name);button.onclick=async()=>{button.disabled=true;try{await api('/api/admin/integrations/keys/'+key.id,{method:'DELETE'});hideKey();message('Key revoked.');await load();}catch(error){message(error.message,true);button.disabled=false;}};actions.append(button);}q('apiKeysBody').append(row);
  });
  if(!data.keys.length){const row=document.createElement('tr');rowCell(row,'No API keys.').colSpan=5;q('apiKeysBody').append(row);}
 }
 async function load(){if(!allowed()||loading)return;loading=true;try{render(await api('/api/admin/integrations/keys'));}catch(error){message(error.message,true);}finally{loading=false;}}
 q('apiRefresh').onclick=load;q('apiHideKey').onclick=hideKey;
 q('apiCopyKey').onclick=async()=>{try{if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(q('apiToken').value);else{q('apiToken').select();if(!document.execCommand('copy'))throw Error('Select the key and copy it.');}message('Key copied.');}catch(error){q('apiToken').select();message('Select the key and copy it.');}};
 q('apiDownloadSpec').onclick=()=>download('/api/admin/integrations/openapi','kingsos-integration-v1.openapi.json').catch(error=>message(error.message,true));
 q('apiKeyForm').onsubmit=async event=>{
  event.preventDefault();if(!allowed())return;const form=event.currentTarget,button=q('apiCreateKey');button.disabled=true;hideKey();
  try{const result=await api('/api/admin/integrations/keys',{method:'POST',body:JSON.stringify({name:form.elements.name.value,expires_at:new Date(form.elements.expires_at.value).toISOString(),allowed_ips:form.elements.allowed_ips.value.split(/[\s,]+/).filter(Boolean),scopes:[...form.querySelectorAll('input[name=scope]:checked')].map(input=>input.value)})});
   q('apiToken').value=result.token;q('apiCreatedKey').classList.remove('hidden');message('Key created. Copy it before leaving this screen.');await load();
  }catch(error){message(error.message,true);}finally{button.disabled=false;}
 };
 document.addEventListener('click',event=>{const section=event.target.closest('[data-section-key]'),module=event.target.closest('[data-tab]');if(section?.dataset.sectionKey==='integrations')load();else if(section||module&&module.dataset.tab!=='system')hideKey();});
 window.addEventListener('vendo:admin-session',()=>{if(!allowed()){hideKey();loaded=false;q('apiKeysBody').replaceChildren();}else if(!panel.classList.contains('module-section-hidden'))load();});
 window.addEventListener('pagehide',hideKey);
})();
