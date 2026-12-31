/* KingsOS design SDK. Author code belongs only in an opaque sandbox. */
'use strict';
(function(global){
 const LIMITS={html:128*1024,css:128*1024,js:64*1024,total:256*1024};
 function source(value){
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Enter HTML, CSS and JavaScript source.');
  const result={};let total=0;
  for(const key of ['html','css','js']){const text=value[key]===undefined?'':value[key];if(typeof text!=='string')throw Error(key+' must be text.');const size=new TextEncoder().encode(text).length;if(size>LIMITS[key])throw Error(key.toUpperCase()+' is too large.');total+=size;result[key]=text;}
  if(total>LIMITS.total)throw Error('The design exceeds 256 KiB.');return result;
 }
 function validChannel(channel){return typeof channel==='string'&&/^[a-zA-Z0-9_-]{16,128}$/.test(channel);}
 function originOf(value){const u=new URL(value);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error('Invalid portal origin.');return u.origin;}
 const encoded=value=>JSON.stringify(value).replace(/[<>&\u2028\u2029]/g,char=>'\\u'+char.charCodeAt(0).toString(16).padStart(4,'0'));
 function runtime(config){
  'use strict';
  const channel=config.channel,origin=config.origin,pending=new Map(),listeners=new Set(),voucherBusy=new WeakSet();let snapshot=null,sequence=0,lastError=0;
  const actions=new Set(['insert-coin','rates','pause','resume','redeem-voucher','rewards','select-station']);
  const post=value=>parent.postMessage(Object.assign({channel},value),'*');
  function report(message){if(Date.now()-lastError<500)return;lastError=Date.now();post({type:'kingsos.error',message:String(message||'Design script error').slice(0,240)});}
  // RTC is unnecessary for a captive design. CSP and browser policies remain
  // the primary boundary; no platform tokens are ever sent into this frame.
  for(const name of ['RTCPeerConnection','webkitRTCPeerConnection','mozRTCPeerConnection'])try{Object.defineProperty(window,name,{value:undefined,writable:false,configurable:false});}catch{}
  function request(action,payload={}){
   if(!actions.has(action))return Promise.reject(Error('Unsupported portal action.'));
   const id=String(++sequence);return new Promise((resolve,reject)=>{const timeout=setTimeout(()=>{pending.delete(id);reject(Error('Portal response delayed. Check your connection.'));},25000);pending.set(id,{resolve,reject,timeout});post({type:'kingsos.action',id,action,payload});});
  }
  const copy=value=>value===null?null:JSON.parse(JSON.stringify(value));
  const api=Object.freeze({version:1,getState:()=>copy(snapshot),onState(callback){if(typeof callback!=='function')throw Error('onState needs a function.');listeners.add(callback);if(snapshot)callback(copy(snapshot));return()=>listeners.delete(callback);},insertCoin:()=>request('insert-coin'),showRates:()=>request('rates'),pause:()=>request('pause'),resume:()=>request('resume'),redeemVoucher:code=>request('redeem-voucher',{code:String(code||'')}),showRewards:()=>request('rewards'),selectStation:machineId=>request('select-station',{machineId:Number(machineId)})});
  Object.defineProperty(window,'KingsOS',{value:api,writable:false,configurable:false});
  function clock(seconds){let n=Math.max(0,Math.floor(Number(seconds)||0));return [[86400,'d'],[3600,'h'],[60,'m'],[1,'s']].map(([unit,suffix])=>{const part=Math.floor(n/unit);n%=unit;return String(part).padStart(2,'0')+suffix;}).join(' ');}
  function put(name,text){document.querySelectorAll('[data-kingsos="'+name+'"]').forEach(el=>{const value=String(text??'');if(el.textContent!==value)el.textContent=value;});}
  function asset(value){try{if(/^data:image\//i.test(value))return value;const u=new URL(value,origin);return u.origin===origin&&u.pathname.startsWith('/assets/')&&!u.username&&!u.password?u.href:'';}catch{return '';}}
  function render(state){
   snapshot=copy(state);document.documentElement.dataset.accessState=String(state.status||'none');if(document.body)document.body.dataset.accessState=String(state.status||'none');
   put('status',state.statusLabel||'DISCONNECTED');put('remaining',clock(state.remainingSeconds));put('notice',state.notice||'');put('points',Number(state.points)||0);put('pause-label',state.paused?'RESUME':'PAUSE');
   put('brand-name',state.brand?.name||'KingsOS');put('headline',state.brand?.headline||'');put('tagline',state.brand?.tagline||'');put('coin-amount','₱'+((Number(state.coinAmountCentavos)||0)/100).toFixed(2));put('coin-time',clock(state.coinCreditSeconds));put('coin-lease',clock(state.coinLeaseSeconds));
   for(const el of document.querySelectorAll('[data-kingsos-src]')){const kind=el.dataset.kingsosSrc,url=asset(kind==='logo'?state.brand?.logoUrl:kind==='banner'?state.brand?.bannerUrl:'');if(url&&el.getAttribute('src')!==url)el.setAttribute('src',url);if(!url)el.removeAttribute('src');}
   for(const el of document.querySelectorAll('[data-kingsos-action]')){const action=el.dataset.kingsosAction,disabled=action==='insert-coin'?!state.coinEnabled:action==='pause'||action==='resume'?!state.pauseEnabled:false;if('disabled'in el)el.disabled=disabled;el.setAttribute('aria-disabled',String(disabled));if(!['BUTTON','A','INPUT'].includes(el.tagName)){el.setAttribute('role','button');if(!el.hasAttribute('tabindex'))el.tabIndex=0;}}
   for(const select of document.querySelectorAll('select[data-kingsos="stations"]')){
    const stations=Array.isArray(state.stations)?state.stations:[],signature=JSON.stringify(stations.map(s=>[s.id,s.name,s.online]));
    if(select.dataset.stationSignature!==signature){select.replaceChildren(...stations.map(s=>{const option=document.createElement('option');option.value=String(s.id);option.textContent=String(s.name||'Station')+(s.online===false?' · offline':'');return option;}));select.dataset.stationSignature=signature;}
    select.value=String(state.selectedStationId||'');select.disabled=Boolean(state.coinActive);
   }
   for(const listener of listeners)try{listener(copy(snapshot));}catch(error){report(error.message);}
  }
  function bindings(){const required={status:'[data-kingsos="status"]',remaining:'[data-kingsos="remaining"]','insert-coin':'[data-kingsos-action="insert-coin"]',pause:'[data-kingsos-action="pause"]',rates:'[data-kingsos-action="rates"]',voucher:'form[data-kingsos-form="voucher"] input[name="code"]'},missing=Object.entries(required).filter(([,selector])=>!document.querySelector(selector)).map(([name])=>name);return {valid:!missing.length,missing};}
  window.addEventListener('message',event=>{
   if(event.source!==parent||!event.data||event.data.channel!==channel)return;const data=event.data;
   if(data.type==='kingsos.state'&&data.state&&typeof data.state==='object'&&!Array.isArray(data.state)){render(data.state);return;}
   if(data.type==='kingsos.result'&&typeof data.id==='string'){const row=pending.get(data.id);if(!row)return;clearTimeout(row.timeout);pending.delete(data.id);data.ok?row.resolve(data.result||{}):row.reject(Error(String(data.error||data.message||'Action unavailable').slice(0,240)));}
   if(data.type==='kingsos.focus'&&actions.has(data.action))document.querySelector('[data-kingsos-action="'+data.action+'"]')?.focus();
  });
  function voucher(form){const input=form.querySelector('[name="code"]'),button=form.querySelector('[type="submit"],button');if(!input||input.disabled||voucherBusy.has(form))return;voucherBusy.add(form);if(button)button.disabled=true;request('redeem-voucher',{code:input.value}).then(()=>{input.value='';}).catch(error=>put('notice',error.message)).finally(()=>{voucherBusy.delete(form);if(button)button.disabled=false;});}
  // Native form submission is deliberately forbidden by the sandbox. Handle
  // the actual click/Enter before the browser reaches its submission step.
  document.addEventListener('click',event=>{if(event.defaultPrevented)return;const submit=event.target.closest?.('button,input[type="submit"]'),form=submit?.form;if(submit?.type==='submit'&&form?.matches('form[data-kingsos-form="voucher"]')){event.preventDefault();if(!submit.disabled)voucher(form);return;}const el=event.target.closest?.('[data-kingsos-action]');if(!el)return;event.preventDefault();if(el.disabled||el.getAttribute('aria-disabled')==='true')return;let action=el.dataset.kingsosAction;if(action==='pause'&&snapshot?.paused)action='resume';request(action).catch(error=>put('notice',error.message));});
  document.addEventListener('keydown',event=>{if(event.defaultPrevented)return;const form=event.target.form;if(event.key==='Enter'&&event.target.matches?.('input[name="code"]')&&form?.matches('form[data-kingsos-form="voucher"]')){event.preventDefault();voucher(form);return;}const el=event.target.closest?.('[data-kingsos-action]');if(el&&!['BUTTON','A','INPUT'].includes(el.tagName)&&['Enter',' '].includes(event.key)){event.preventDefault();el.click();}});
  document.addEventListener('submit',event=>{if(event.defaultPrevented)return;const form=event.target.closest?.('form[data-kingsos-form="voucher"]');if(!form)return;event.preventDefault();voucher(form);});
  document.addEventListener('change',event=>{if(event.target.matches?.('select[data-kingsos="stations"]'))api.selectStation(event.target.value).catch(error=>put('notice',error.message));});
  window.addEventListener('error',event=>report(event.message));window.addEventListener('unhandledrejection',event=>report(event.reason?.message||event.reason));
  const ready=()=>{post({type:'kingsos.ready',protocol:1,bindings:bindings()});if(snapshot)render(snapshot);};
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',ready,{once:true});else ready();
 }
 function createDocument(value,options){
  const code=source(value),origin=originOf(options.origin);if(!validChannel(options.channel))throw Error('Invalid preview channel.');
  const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src "+origin+"/assets/ data:; font-src "+origin+"/assets/ data:; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; webrtc 'block'";
  const css=code.css.replace(/<\/style/gi,'<\\/style'),js=code.js.replace(/<\/script/gi,'<\\/script');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="'+policy.replace(/&/g,'&amp;').replace(/"/g,'&quot;')+'"><title>KingsOS custom design</title><style>html,body{margin:0;min-height:100%}*{box-sizing:border-box}</style><script>('+runtime.toString()+')('+encoded({origin,channel:options.channel})+');<\/script><style>'+css+'</style></head><body>'+code.html+'<script>'+js+'<\/script></body></html>';
 }
 function nonce(){const bytes=new Uint8Array(16);global.crypto.getRandomValues(bytes);return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');}
 function mountPreview(frame,value,options={}){
  const code=source(value),origin=originOf(options.origin||global.location.origin),channel=options.channel||nonce();if(origin!==global.location.origin||!validChannel(channel))throw Error('Invalid preview host.');
  frame.setAttribute('sandbox','allow-scripts allow-same-origin');frame.referrerPolicy='no-referrer';frame.setAttribute('allow',"camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'; usb 'none'; serial 'none'; clipboard-read 'none'; clipboard-write 'none'");
  frame.removeAttribute('srcdoc');frame.onload=()=>{if(frame.isConnected)frame.contentWindow.postMessage({type:'kingsos.configure',channel,source:code},origin);};frame.src=origin+'/portal-code-preview';return channel;
 }
 const exported=Object.freeze({createDocument,mountPreview,nonce,validateSource:source,validChannel,LIMITS});
 if(typeof module!=='undefined'&&module.exports)module.exports=exported;else global.KingsOSDesignFrame=exported;
})(typeof window!=='undefined'?window:globalThis);
