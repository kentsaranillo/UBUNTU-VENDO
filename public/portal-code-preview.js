/* Trusted, credential-free relay. Never execute author source in this document. */
'use strict';
(()=>{
 let frame=null,channel=null;
 const origin=location.origin,relayTypes=new Set(['kingsos.ready','kingsos.action','kingsos.error']),incoming=new Set(['kingsos.state','kingsos.result','kingsos.focus']);
 window.addEventListener('message',event=>{
  const data=event.data;if(!data||typeof data!=='object'||Array.isArray(data))return;
  if(event.source===parent&&event.origin===origin){
   if(data.type==='kingsos.configure'){
    if(!KingsOSDesignFrame.validChannel(data.channel))return;
    try{
     const code=KingsOSDesignFrame.validateSource(data.source);channel=data.channel;frame?.remove();
     frame=document.createElement('iframe');frame.title='Custom portal preview';frame.setAttribute('sandbox','allow-scripts');frame.referrerPolicy='no-referrer';frame.setAttribute('allow',"camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'; usb 'none'; serial 'none'");
     frame.srcdoc=KingsOSDesignFrame.createDocument(code,{origin,channel});document.getElementById('previewLoading')?.remove();document.body.append(frame);
    }catch(error){parent.postMessage({type:'kingsos.error',channel:data.channel,message:String(error.message).slice(0,240)},origin);}return;
   }
   if(frame&&data.channel===channel&&incoming.has(data.type))frame.contentWindow.postMessage(data,'*');return;
  }
  if(frame&&event.source===frame.contentWindow&&event.origin==='null'&&data.channel===channel&&relayTypes.has(data.type))parent.postMessage(data,origin);
 });
})();
