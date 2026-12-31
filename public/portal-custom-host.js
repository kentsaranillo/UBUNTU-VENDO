/* Custom HTML never shares the trusted controller's origin or credentials. */
'use strict';
(()=>{
 const core=window.KingsOSDesignCore,sdk=window.KingsOSDesignFrame;if(!core||!sdk)return;
 let frame,channel,ready=false,busy=false,lastRequest=0,lastState='',scheduled=false,timeout,observer,tools,lastAction='insert-coin';
 const replies=new Map(),allowed=new Set(['insert-coin','rates','pause','resume','redeem-voucher','rewards','select-station']);
 function post(data){if(frame?.contentWindow)frame.contentWindow.postMessage(Object.assign({channel},data),'*');}
 function fallback(message){document.body.classList.add('portal-custom-fallback');if(tools)tools.textContent='Return to design';if(message){const notice=document.getElementById('portalNotice');notice.textContent=String(message).slice(0,240);notice.classList.add('error');}}
 function state(){if(!ready)return;const modal=Boolean(document.querySelector('.modal.open'));frame.inert=modal;frame.tabIndex=modal?-1:0;frame.setAttribute('aria-hidden',String(modal));const value=core.getState(),serialized=JSON.stringify(value);if(serialized!==lastState){lastState=serialized;post({type:'kingsos.state',state:value});}}
 function schedule(){if(scheduled)return;scheduled=true;requestAnimationFrame(()=>{scheduled=false;state();});}
 function finish(id,response){replies.set(id,response);while(replies.size>128)replies.delete(replies.keys().next().value);post(response);}
 function payload(action,value){
  if(value===undefined)value={};if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid portal action.');
  const keys=Object.keys(value),expected=action==='redeem-voucher'?['code']:action==='select-station'?['machineId']:[];if(keys.length!==expected.length||keys.some(k=>!expected.includes(k)))throw Error('Invalid portal action fields.');
  if(action==='redeem-voucher'){if(typeof value.code!=='string'||!value.code.trim()||value.code.length>64||/[\u0000-\u001f]/.test(value.code))throw Error('Enter a valid voucher code.');return {code:value.code};}
  if(action==='select-station'){if(!Number.isSafeInteger(value.machineId)||value.machineId<1)throw Error('Choose a valid station.');return {machineId:value.machineId};}return {};
 }
 window.addEventListener('message',async event=>{
  const data=event.data;if(!frame||event.source!==frame.contentWindow||event.origin!==location.origin||!data||typeof data!=='object'||Array.isArray(data)||data.channel!==channel)return;
  if(data.type==='kingsos.ready'){
   if(data.protocol!==1||data.bindings?.valid!==true){fallback('Custom design is missing WiFi controls. Standard controls remain available.');return;}
   clearTimeout(timeout);ready=true;document.body.classList.add('portal-custom-active');tools.hidden=false;lastState='';state();return;
  }
  if(data.type==='kingsos.error'){fallback('The custom design reported an error. Standard WiFi controls are available.');return;}
  if(data.type!=='kingsos.action'||!ready||typeof data.id!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(data.id))return;
  const id=data.id;if(replies.has(id)){post(replies.get(id));return;}
  if(busy){post({type:'kingsos.result',id,ok:false,error:'A portal action is already in progress.'});return;}
  busy=true;
  try{
   if(!allowed.has(data.action))throw Error('Unsupported portal action.');const args=payload(data.action,data.payload);
   if(document.body.classList.contains('portal-custom-fallback')||document.querySelector('.modal.open'))throw Error('Finish the current dialog first.');
   if(Date.now()-lastRequest<300)throw Error('Please wait before trying again.');lastRequest=Date.now();lastAction=data.action;
   let result;
   if(data.action==='insert-coin')result=await core.insertCoin();else if(data.action==='rates')result=await core.showRates();else if(data.action==='pause')result=await core.pause();else if(data.action==='resume')result=await core.resume();else if(data.action==='redeem-voucher')result=await core.redeemVoucher(args.code);else if(data.action==='rewards')result=await core.showRewards();else result=await core.selectStation(args.machineId);
   finish(id,{type:'kingsos.result',id,ok:true,result});schedule();
  }catch(error){finish(id,{type:'kingsos.result',id,ok:false,error:String(error.message||'Portal action failed.').slice(0,240)});}finally{busy=false;}
 });
 window.addEventListener('kingsos:modal-closed',()=>{if(!ready||document.querySelector('.modal.open'))return;lastState='';state();requestAnimationFrame(()=>{if(frame?.isConnected&&!document.querySelector('.modal.open')){frame.focus({preventScroll:true});post({type:'kingsos.focus',action:lastAction});}});});
 async function init(){
  try{
   const response=await fetch('/api/public/portal-design',{cache:'no-store',credentials:'omit',signal:window.AbortSignal?.timeout?AbortSignal.timeout(15000):undefined});if(!response.ok)throw Error('Design not available.');const value=await response.json(),design=value.design;if(!design)return;
   channel=sdk.nonce();frame=document.createElement('iframe');frame.id='kingsosCustomPortal';frame.title=design.name||'WiFi portal';frame.setAttribute('sandbox','allow-scripts');frame.referrerPolicy='no-referrer';frame.setAttribute('allow',"camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'; usb 'none'; serial 'none'; clipboard-read 'none'; clipboard-write 'none'");
   tools=document.createElement('button');tools.type='button';tools.id='kingsosPortalTools';tools.textContent='WiFi controls';tools.setAttribute('aria-label','Open standard WiFi controls');tools.hidden=true;tools.onclick=()=>{if(document.querySelector('.modal.open'))return;const enabled=document.body.classList.toggle('portal-custom-fallback');tools.textContent=enabled?'Return to design':'WiFi controls';};
   document.body.append(frame,tools);sdk.mountPreview(frame,design,{origin:location.origin,channel});
   observer=new MutationObserver(schedule);observer.observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['class','disabled','data-access-state','data-station-state']});
   timeout=setTimeout(()=>{if(!ready){frame.remove();tools.remove();observer.disconnect();fallback('Custom design could not start. Standard WiFi controls are available.');}},7000);
  }catch{fallback('Custom design is unavailable. Standard WiFi controls are available.');}
 }
 init();
})();
