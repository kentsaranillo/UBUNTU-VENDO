'use strict';
(()=>{
 const sender=window.opener,button=document.getElementById('printSheet'),status=document.getElementById('printStatus');
 document.getElementById('printTemplate').addEventListener('change',e=>{document.body.dataset.template=e.target.value;});
 button.addEventListener('click',()=>window.print());
 const receive=event=>{
  if(event.origin!==location.origin||event.source!==sender||event.data?.type!=='vendo.print.content'||typeof event.data.tickets!=='string'||event.data.tickets.length>12000000)return;
  window.removeEventListener('message',receive);
  const main=document.getElementById('printTickets');main.innerHTML=event.data.tickets;
  main.querySelectorAll('.voucher-ticket').forEach(ticket=>{const instructions=document.createElement('div');instructions.className='ticket-instructions';instructions.textContent='Connect to KINGSLINK WiFi. Open http://10.0.0.1 in your browser. Enter the voucher code and press Submit. ONE TIME USE ONLY. NON REFUNDABLE.';ticket.append(instructions);});
  if(document.getElementById('printStyles').sheet){status.hidden=true;button.disabled=false;}
  else status.textContent='Print styles could not load. Close this preview and try again.';
  window.opener=null;
 };
 window.addEventListener('message',receive);
 if(sender)sender.postMessage({type:'vendo.print.ready'},location.origin);
 else status.textContent='Open this preview using Print selected or Reprint batch in Vouchers.';
})();
