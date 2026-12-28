const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core'),root=path.resolve(__dirname,'..'),output=path.join(root,'output/playwright');
const setup=require('./fixtures/admin-management.cjs');
fs.mkdirSync(output,{recursive:true});
const audit=()=>{
 const shown=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&s.display!=='none';};
 const describe=e=>(e.id?'#'+e.id:e.tagName.toLowerCase()+'.'+String(e.className).replace(/\s/g,'.')).slice(0,130);
 const inPreview=e=>e.closest('#portalEditorPreview,.theme-thumbnail,.ad-guide-example');
 const controls=[...document.querySelectorAll('#adminMain button,#adminMain input:not([type=hidden]),#adminMain select,#adminMain textarea,.modal.open button,.modal.open input,.modal.open select,dialog[open] button')].filter(e=>shown(e)&&!inPreview(e));
 const dark=[...document.querySelectorAll('#adminMain *,.modal.open *,dialog[open] *')].filter(e=>shown(e)&&!inPreview(e)&&!e.closest('svg')&&!e.matches('meter,progress,input[type=color],.network-health-indicator')).map(e=>{const s=getComputedStyle(e),c=s.backgroundColor.match(/[\d.]+/g)?.map(Number);return c&&c.length>=3&&(c.length<4||c[3]>.5)&&Math.max(...c.slice(0,3))<120?{element:describe(e),color:s.backgroundColor}:null;}).filter(Boolean);
 const tiny=controls.filter(e=>!e.matches('[type=checkbox],[type=radio],[type=color]')&&e.getBoundingClientRect().height<43.8).map(e=>({element:describe(e),height:e.getBoundingClientRect().height}));
 const fonts=[...new Set(controls.map(e=>getComputedStyle(e).fontFamily))];
 const lowContrast=[];
 const rgb=c=>c.match(/[\d.]+/g)?.map(Number),lum=c=>c.slice(0,3).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0);
 for(const e of document.querySelectorAll('#adminMain *,.modal.open *,dialog[open] *')){
  if(!shown(e)||inPreview(e)||e.closest('svg,button:disabled,[aria-disabled=true],.workspace-sr-only')||![...e.childNodes].some(n=>n.nodeType===3&&n.textContent.trim()))continue;
  const s=getComputedStyle(e),fg=rgb(s.color);let bg=null;
  for(let a=e;a;a=a.parentElement){const c=rgb(getComputedStyle(a).backgroundColor);if(c&&(c.length<4||c[3]===1)){bg=c;break;}}
  if(!fg||!bg)continue;const ls=[lum(fg),lum(bg)].sort((a,b)=>a-b),contrast=(ls[1]+.05)/(ls[0]+.05);if(contrast<4.45)lowContrast.push({element:describe(e),color:s.color,bg,contrast:Math.round(contrast*100)/100,text:e.textContent.slice(0,45)});
 }
 const overflow=document.documentElement.scrollWidth>innerWidth;
 const overflowElements=overflow?[...document.querySelectorAll('#adminMain *')].filter(e=>shown(e)&&!e.closest('.table-wrap,#portalEditorPreview')&&e.getBoundingClientRect().right>innerWidth+1).map(e=>({element:describe(e),right:e.getBoundingClientRect().right,width:e.getBoundingClientRect().width})).slice(0,15):[];
 const tableColumns=[...document.querySelectorAll('#adminMain .table-wrap>table')].filter(shown).map(table=>{const w=table.parentElement,h=table.tHead?.querySelector('.table-pin-name'),a=table.tHead?.querySelector('.table-pin-actions'),start=w.scrollLeft;w.scrollLeft=0;const x=h?.getBoundingClientRect().x,ax=a?.getBoundingClientRect().x;w.scrollLeft=w.scrollWidth;const fixed=!!h&&Math.abs(h.getBoundingClientRect().x-x)<1&&(!a||Math.abs(a.getBoundingClientRect().x-ax)<1&&h.getBoundingClientRect().right<=a.getBoundingClientRect().left+1);w.scrollLeft=start;return {identity:!!h,fixed,columns:[...table.querySelectorAll('thead .table-pin-name,thead .table-pin-actions,tbody .table-pin-name,tbody .table-pin-actions')].every(e=>getComputedStyle(e).position==='sticky')};});
 return {overflow,overflowElements,dark,tiny,fonts,lowContrast,controlCount:controls.length,tableColumns};
};
async function populate(p){
 await p.route('http://vendo.test/api/admin/**',async r=>{const u=new URL(r.request().url());let body=[];
  if(u.pathname.endsWith('/rates/profiles'))body={profiles:[],rates:[],machines:[],assignments:[]};
  else if(u.pathname.endsWith('/insights'))body={sampled_at:new Date().toISOString(),wans:[],connections:{rows:[]},ipv6:{}};
  else if(u.pathname.endsWith('/changes'))body={changes:[],workers:[]};else if(u.pathname.endsWith('/bypass'))body={rules:[],applied:true};else if(u.pathname.endsWith('/leases'))body={leases:[]};
  else if(u.pathname.endsWith('/loyalty/rewards'))body={rewards:[{id:'hour',name:'One hour',points:50,duration_seconds:3600,enabled:true}]};
  else if(u.pathname.endsWith('/subscribers'))body={config:{enabled:true,pppoe:true,ipoe:true,parent_interface:'trunk0',vlan_id:4090,subnet:'10.50.0.0/20',gateway:'10.50.0.1',pool_start:'10.50.0.10',pool_end:'10.50.15.250'},accounts:[{id:1,kind:'pppoe',username:'test-customer',label:'Test customer',enabled:true,ip_address:'10.50.0.10',password_set:true}],runtime:{state:'applied',sessions:[]},engine_installed:true};
  else if(u.pathname.endsWith('/staff/access'))body={users:[],machines:[]};
  else if(u.pathname.endsWith('/payments/status'))body={enabled:false,configured:false,orders:[]};
  else if(u.pathname.endsWith('/integrations/keys'))body={keys:[],scopes:[]};
  else if(u.pathname.endsWith('/system/updates'))body={current:{version:'0.47.5',commit:'test'},latest:null,repo:'kentsaranillo/UBUNTU-VENDO',busy:false,worker_ready:true,available:false};
  return r.fulfill({contentType:'application/json',body:JSON.stringify(body)});
 });
 await p.evaluate(()=>{
  admin.sessions=[{id:1,hostname:'Test phone',ip:'10.0.0.20',mac:'02:00:00:00:00:20',status:'active',machine_name:'Main station',remaining_seconds:3600,rate_limit:'10M/5M',bytes_in:42000000,bytes_out:12000000,last_purchase:{method:'coin',pulse_count:5,amount_centavos:500,credited_seconds:3600,purchased_at:new Date().toISOString()}}];
  admin.rates=[{id:1,name:'One hour',price_centavos:500,duration_seconds:3600,expiry_seconds:86400,pause_limit:3,points:5,enabled:1,is_default:1,rate_limit:'10M/5M'}];
  admin.vouchers=[{id:1,code_value:'TEST1234',batch_code:'QA-BATCH',seller_code:'TEST',price_centavos:500,duration_seconds:3600,status:'unused',created_at:new Date().toISOString(),expires_at:new Date(Date.now()+86400000).toISOString()}];
  admin.sellers=[{code:'TEST',name:'Test seller',enabled:1,redeemed_count:2,voucher_count:10,location:'Main station'}];
  admin.sales=admin.data.sales;admin.collections=[{id:1,collected_at:new Date().toISOString(),machine_name:'Main station',actual_amount_centavos:10000,system_amount_centavos:10000,variance_centavos:0}];
  admin.users=[{id:1,username:'Admin',role:'owner',enabled:1,updated_at:new Date().toISOString()}];
  admin.network={settings:{},uptime_seconds:3600,memory_percent:25,disk:{used_percent:20},dhcp_leases:[],interfaces:[{ifname:'eno1',operstate:'up',carrier:1,speed_mbps:1000,mtu:1500,addr_info:[{local:'192.168.1.10',prefixlen:24}]}],interface_configs:{}};renderNetwork();
  admin.zones=[{id:1,name:'Test customer VLAN',vlan_id:100,parent_if:'trunk0',subnet:'10.100.0.0/24',gateway:'10.100.0.1',dhcp_start:'10.100.0.10',dhcp_end:'10.100.0.250',enabled:true}];
  admin.firmware=[{id:1,version:'1.0.0',board:'ESP8266',file_name:'station.bin',size_bytes:360000,signed:true,sha256:'a'.repeat(64)}];admin.firmwareStatus={counts:{total:1,online:1,up_to_date:1},machines:[{id:1,name:'Main station',hardware_id:'QA-ONLY',board:'ESP8266',installed_version:'1.0.0',target_version:'1.0.0',status:'up_to_date',online:true}],rollouts:[{board:'ESP8266',version:'1.0.0',status:'canary',canary_count:1,target_count:3}]};
  renderSessions();renderRates();renderVouchers();renderSellers();renderSales();renderCollections();renderAdminUsers();renderBackups([{name:'vendo-test.dump',size_bytes:240000,created_at:new Date().toISOString()}]);renderFirmware();
  renderPortalEditor({portal_theme:'lite',brand_name:'Test WiFi',portal_headline:'WiFi access',portal_primary_color:'#000000',portal_accent_color:'#ffffff'});
 });
 await p.waitForTimeout(100);
}
(async()=>{const b=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE}),results=[];try{
 for(const width of (process.env.REVIEW_WIDTHS||'320,375,414,768,1024,1440').split(',').map(Number)){
  const p=await b.newPage({viewport:{width,height:980}}),errors=[];p.on('pageerror',e=>errors.push(e.message));await setup(p);await populate(p);await p.setViewportSize({width,height:980});
  for(const tab of ['overview','sessions','stations','rates','vouchers','sellers','sales','collections','network','system','activity']){
   await p.evaluate(tab=>switchTab(tab),tab);await p.waitForTimeout(50);
   const sections=await p.locator('#'+tab+'Tab>.module-subnav>[data-section-key]').evaluateAll(es=>es.map(e=>e.dataset.sectionKey));
   for(const section of sections.length?sections:['main']){
    if(section!=='main')await p.locator('#'+tab+'Tab>.module-subnav>[data-section-key="'+section+'"]').click();
    await p.waitForTimeout(70);const check=await p.evaluate(audit);results.push({width,tab,section,...check});
    if(tab==='network'&&['wan','customers'].includes(section))for(const view of (section==='wan'?['interfaces','multiwan','routing','bandwidth','setup']:['dhcp','bypass','vlans','speed','servers'])){
     await p.evaluate(({section,view})=>openNetworkView(section,view),{section,view});await p.waitForTimeout(50);results.push({width,tab,section:section+'/'+view,...await p.evaluate(audit)});
    }
    if(process.env.CAPTURE==='1'&&['sessions','stations','rates','vouchers','sellers','collections','system'].includes(tab))await p.screenshot({path:path.join(output,`modules-${tab}-${section}-${width}.png`),fullPage:true});
   }
  }
  await p.evaluate(()=>switchTab('rates'));
  for(const dialog of ['rate','machine','zone','extend','interface','station','network','help']){
   await p.evaluate(dialog=>{
    if(dialog==='rate')openRateEditor(admin.rates[0]);else if(dialog==='machine')openMachineEditor(admin.data.machines[0]);else if(dialog==='zone')openZoneEditor(1);else if(dialog==='extend')openExtendSession(admin.sessions[0]);else if(dialog==='interface')openInterfaceConfig('eno1');else document.getElementById({station:'stationViewDialog',network:'networkApplyDialog',help:'workspaceHelpDialog'}[dialog]).showModal();
   },dialog);
   results.push({width,tab:'dialogs',section:dialog,...await p.evaluate(audit)});
   await p.evaluate(()=>{document.querySelectorAll('.modal.open').forEach(e=>e.classList.remove('open'));document.querySelectorAll('dialog[open]').forEach(e=>e.close());});
  }
  results.push({width,errors});await p.close();
 }
 fs.writeFileSync(path.join(output,'modules-review.json'),JSON.stringify(results,null,2));
 for(const r of results){assert.equal(r.overflow||false,false,JSON.stringify({width:r.width,tab:r.tab,section:r.section,overflow:r.overflowElements}));assert.deepEqual(r.dark||[],[],JSON.stringify(r));assert.deepEqual(r.lowContrast||[],[],JSON.stringify(r));if(r.width<768)assert.deepEqual(r.tiny||[],[],JSON.stringify(r));assert.deepEqual(r.errors||[],[],JSON.stringify(r));assert.equal((r.tableColumns||[]).every(t=>t.identity&&t.columns&&t.fixed),true,JSON.stringify({width:r.width,tab:r.tab,section:r.section,tableColumns:r.tableColumns}));}
 console.log(JSON.stringify({pass:true,widths:[...new Set(results.map(r=>r.width))],views:results.filter(r=>r.tab).length,noOverflow:true,lightComponents:true,textContrast:true,touchTargets:true,noPageErrors:true}));
 }finally{await b.close();}})().catch(e=>{console.error(e);process.exitCode=1});
