'use strict';
(() => {
 const e=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const money=v=>{const n=Number(v);if(!Number.isSafeInteger(n))throw Error('Invalid document amount');return new Intl.NumberFormat('en-PH',{style:'currency',currency:'PHP'}).format(n/100);};
 const date=v=>v&&Number.isFinite(Date.parse(v))?new Intl.DateTimeFormat('en-PH',{timeZone:'Asia/Manila',dateStyle:'medium'}).format(new Date(v)):'';
 const cell=v=>v&&typeof v==='object'?(Object.hasOwn(v,'money')?'<span class="vp-number">'+e(money(v.money))+'</span>':Object.hasOwn(v,'date')?e(date(v.date)):e('')):e(v);
 const table=(headers,rows)=>'<table class="vp-table"><thead><tr>'+headers.map(h=>'<th scope="col">'+e(h)+'</th>').join('')+'</tr></thead><tbody>'+(rows.length?rows.map(r=>'<tr>'+r.map(v=>'<td>'+cell(v)+'</td>').join('')+'</tr>').join(''):'<tr><td colspan="'+headers.length+'">No records in this report.</td></tr>')+'</tbody></table>';
 const sum=(label,value)=>'<div class="vp-total"><span>'+e(label)+'</span><strong>'+e(money(value))+'</strong></div>';
 function taxInfo(t){if(!t?.snapshot?.enabled)return '';const p=t.snapshot;return '<p class="vp-note">'+e(p.registered_name)+' · TIN '+e(p.tin)+'<br>'+e(p.registered_address)+'</p>'+sum('Net sales',t.net_centavos)+sum('Output tax ('+(p.rate_basis_points/100)+'%)',t.tax_centavos)+'<p class="vp-note">Management invoice. Government invoice registration and approved numbering are reviewed separately.</p>';}
 function customer(c){return '<section class="vp-customer"><h2>'+e(c.name)+'</h2><p>'+[c.reference,c.address,c.phone].filter(Boolean).map(e).join('<br>')+'</p></section>';}
 function section(r){return (r.title?'<h2>'+e(r.title)+'</h2>':'')+(r.note?'<p class="vp-note">'+e(r.note)+'</p>':'')+table(r.columns||[],r.rows||[])+(r.summary||[]).map(s=>sum(s.label,s.money)).join('');}
 let activeCompany=null;
 function setCompany(profile){activeCompany=profile&&typeof profile==='object'?{...profile}:null;}
 function companyHeader(p){const name=p.display_name||p.legal_name||'VendoOS',local=typeof p.logo_url==='string'&&/^\/assets\/[A-Za-z0-9_./-]+\.(?:png|jpe?g|webp|svg)(?:\?v=\d+)?$/.test(p.logo_url)&&!p.logo_url.split('?')[0].split('/').some(v=>v==='.'||v==='..');return (local?'<img class="vp-company-logo" src="'+e(p.logo_url)+'" alt="">':'')+'<p class="vp-brand">'+e(name)+'</p>'+(p.legal_name&&p.legal_name!==name?'<p class="vp-company-detail">'+e(p.legal_name)+'</p>':'')+(p.address?'<p class="vp-company-detail">'+e(p.address).replace(/\r?\n/g,'<br>')+'</p>':'')+([p.phone,p.email,p.website].some(Boolean)?'<p class="vp-company-detail">'+[p.phone,p.email,p.website].filter(Boolean).map(e).join(' � ')+'</p>':'');}
 function render(r){
 const company=r.company||activeCompany||{},companyName=company.display_name||company.legal_name||'VendoOS';let content='';
 if(r.kind==='invoice'){const i=r.invoice;content=customer(r.customer)+'<dl class="vp-meta"><div><dt>Invoice</dt><dd>'+e(i.reference)+'</dd></div><div><dt>Issued</dt><dd>'+e(date(i.created_at))+'</dd></div><div><dt>Due</dt><dd>'+e(i.due_date)+'</dd></div><div><dt>Status</dt><dd>'+(i.paid_centavos>=i.amount_centavos?'PAID':i.paid_centavos?'PARTIALLY PAID':'UNPAID')+'</dd></div></dl>'+table(['Description','Amount'],[[i.description,{money:i.amount_centavos}]])+taxInfo(r.tax)+sum('Invoice total',i.amount_centavos)+sum('Paid to date',i.paid_centavos)+sum('Balance due',i.amount_centavos-i.paid_centavos)+(r.payments.length?'<h2>Payment history</h2>'+table(['Receipt','Date','Method','Amount'],r.payments.map(p=>[p.reference,{date:p.created_at},p.method,{money:p.amount_centavos}])):'');}
 else if(r.kind==='statement'){content=customer(r.customer)+'<p>Statement period: '+e(r.from)+' to '+e(r.to)+'</p>'+sum('Opening balance',r.opening_centavos)+table(['Date','Reference / description','Charge','Payment','Balance'],r.lines.map(l=>[{date:l.created_at},l.reference+'\n'+(l.description||''),l.kind==='invoice'?{money:l.amount_centavos}:'-',l.kind==='payment'?{money:l.amount_centavos}:'-',{money:l.balance_centavos}]))+sum('Closing balance for period',r.closing_centavos)+sum('Total outstanding now',r.totals.outstanding_centavos);}
 else if(r.kind==='view')content=r.html||'';
 else if(r.sections)content=r.sections.map(s=>'<section class="vp-report-section">'+section(s)+'</section>').join('');
 else content=section({...r,title:''});
 return '<article class="vp-document"><header class="vp-header"><div>'+companyHeader(company)+'<h1>'+e(r.title||'Report')+'</h1><p>'+e(r.branch?.name||'')+(r.branch?.code?' · '+e(r.branch.code):'')+'</p></div><p class="vp-issued">Generated '+e(date(r.generated_at||new Date().toISOString()))+'<br>Amounts in PHP</p></header>'+(r.from&&r.kind!=='statement'?'<p class="vp-period">'+e(r.from)+' to '+e(r.to)+'</p>':'')+(r.note&&r.kind==='view'?'<p class="vp-note">'+e(r.note)+'</p>':'')+content+'<footer class="vp-footer">'+e(companyName)+' · '+e(r.branch?.name||'')+'</footer></article>';
 }
 let oldTitle;
 function clear(){delete document.body.dataset.vendoPrint;document.getElementById('vendoPrintOutput')?.remove();document.getElementById('vendoPrintPage')?.remove();if(oldTitle!==undefined){document.title=oldTitle;oldTitle=undefined;}}
 function print(r){
 clear();const output=document.createElement('section');output.id='vendoPrintOutput';output.setAttribute('aria-hidden','true');output.innerHTML=render(r);document.body.append(output);
 const wide=r.landscape||(r.columns||[]).length>6||(r.sections||[]).some(s=>s.columns.length>6);
 const page=document.createElement('style');page.id='vendoPrintPage';page.textContent='@page{size:A4 '+(wide?'landscape':'portrait')+';margin:12mm}';document.head.append(page);oldTitle=document.title;document.title=(r.title||'Report')+(r.invoice?.reference?' - '+r.invoice.reference:'');document.body.dataset.vendoPrint='true';
 try{window.print();}catch(error){clear();throw error;}
 }
 function snapshot(element,info){
 const clone=element.cloneNode(true);
 clone.querySelectorAll('[hidden],dialog,iframe,form,script,style,.actions,.isp-actions,.directory-filters,.directory-controls,.directory-pager,.workspace-tools,.module-tabs,.isp-subnavigation,.isp-section-heading button,.isp-profile-options').forEach(n=>n.remove());
 clone.querySelectorAll('table').forEach(t=>{const th=[...t.querySelectorAll('thead tr:first-child th')],remove=th.map((h,i)=>['','actions','action','edit','release','controls'].includes(h.textContent.trim().toLowerCase())?i:-1).filter(i=>i>=0).reverse();for(const i of remove)t.querySelectorAll('tr').forEach(row=>row.children[i]?.remove());});
 clone.querySelectorAll('button').forEach(n=>{const span=document.createElement('span');span.textContent=n.textContent;n.replaceWith(span);});
 clone.querySelectorAll('input,select,textarea,svg').forEach(n=>n.remove());
 clone.querySelectorAll('*').forEach(n=>{for(const a of [...n.attributes])if(/^on/i.test(a.name)||['id','tabindex'].includes(a.name))n.removeAttribute(a.name);});
 const sources=element.querySelectorAll('canvas');clone.querySelectorAll('canvas').forEach((n,i)=>{try{const img=document.createElement('img');img.src=sources[i].toDataURL('image/png');img.alt='Report chart';n.replaceWith(img);}catch{n.remove();}});
 return {kind:'view',...info,generated_at:new Date().toISOString(),html:clone.innerHTML,landscape:[...clone.querySelectorAll('thead tr')].some(r=>r.children.length>6)};
 }
 window.addEventListener('afterprint',clear);
 window.VendoPrint=Object.freeze({render,print,clear,snapshot,table,escape:e,setCompany});
})();
