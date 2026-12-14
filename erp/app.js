'use strict';
(() => {
  if(location.pathname==='/erp'||location.pathname==='/erp/')history.replaceState(null,'','/isp'+location.search+location.hash);
  const $ = id => document.getElementById(id);
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const icons = {
    overview:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
    customers:'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M16 3a4 4 0 0 1 0 8M22 21v-2a4 4 0 0 0-3-3.87M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
    billing:'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 7h6M9 11h6M9 15h3',
    network:'M12 3v6M4 17v-5h16v5M8 17H1v5h7zM16 17h7v5h-7zM8 1h8v6H8z',
    operations:'M9 5H5a2 2 0 0 0-2 2v13h18V7a2 2 0 0 0-2-2h-4M9 3h6v5H9zM7 12h10M7 16h7',
    business:'M3 7h18v14H3zM8 7V3h8v4M3 12h18M10 12v3h4v-3',
    reports:'M4 21V3M4 21h17M8 17v-5M13 17V8M18 17V4',
    settings:'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2',
    gateway:'M3 8h18v12H3zM7 16h.01M11 16h.01M7 8V3M17 8V3M3 12h18',
    plus:'M12 5v14M5 12h14', search:'m21 21-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
    refresh:'M20 7a8 8 0 1 0 0 10M20 3v5h-5', menu:'M4 6h16M4 12h16M4 18h16', arrow:'M19 12H5M11 6l-6 6 6 6',
    check:'m5 12 4 4L19 6', clock:'M12 7v5l3 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
    money:'M2 6h20v12H2zM6 9h.01M18 15h.01M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0'
  };
  const icon = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${icons[name] || icons.overview}"/></svg>`;
  document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = icon(el.dataset.icon); });
  const storedToken = () => localStorage.getItem('vendo_admin_token') || sessionStorage.getItem('vendo_staff_token') || '';
  const state = {token:storedToken(),user:null,branches:[],branch:'',view:'overview',customer:'',data:null,detail:null,extra:{},search:'',generation:0,navigation:0,detailRequest:0,boot:0,loading:false,dialog:null,dialogEpoch:0,directory:null,directoryPage:0,directoryRequest:0,showArchived:false,directoryConnection:'',directoryBilling:'',clientActionRequest:0,loadedAt:null,companyProfile:null,paymentAccess:null,clockOffset:0,bills:null,billingTab:'collect',billingPage:0,billingStatus:'all',billingPeriod:'all',billingRequest:0,tool:'',toolsEpoch:0,connection:null,connectionService:'',connectionRequest:0};
  const views = {
    overview:['YOUR DAILY WORKSPACE','Overview','Start with what needs attention. Everything else is one click away.'],
    customers:['CUSTOMER SERVICE','Customers','One customer record. Plans, installation, billing and service status together.'],
    billing:['COLLECTIONS & SERVICE','Billing','Find unpaid bills, record payments, and let monthly billing run automatically.'],
    network:['CONNECTION HEALTH','Network','Cached gateway and device reports, with clear timestamps.'],
    operations:['FIELD & SUPPORT','Operations','Installation jobs, support requests and materials for this branch.'],
    business:['BUSINESS WORKSPACE','Business','Purchasing, expenses, accounting and staff in one branch workspace.'],
    reports:['BRANCH PERFORMANCE','Reports','Balances, receipts and service delivery from your existing records.'],
    settings:['WORKSPACE SETUP','Settings','Manage service plans and find the advanced controls when you need them.']
  };
  const tools = {
    policy:{parent:'billing',view:'billing-policy',label:'Policy & settings',contextOnly:true},
    'payment-access':{parent:'billing',view:'payment-access',label:'Non-payment portal'},
    'billing-workspace':{parent:'billing',view:'billing-source',label:'Imported billing workspace',contextOnly:true},
    monitoring:{parent:'network',view:'nms',label:'Monitoring'},
    routeros:{parent:'network',view:'routeros',label:'MikroTik PPPoE'},
    olt:{parent:'network',view:'devices',deviceTab:'olt',label:'OLT'},
    tr069:{parent:'network',view:'devices',deviceTab:'tr069',label:'TR-069'},
    fiber:{parent:'network',view:'ftth',label:'Fiber'},
    outages:{parent:'network',view:'incidents',label:'Outages'},
    work:{parent:'operations',view:'work',label:'Work orders'},
    inventory:{parent:'operations',view:'inventory',label:'Inventory'},
    support:{parent:'operations',view:'support',label:'Support'},
    recurring:{parent:'billing',view:'recurring',label:'Subscription policies',contextOnly:true},
    payments:{parent:'billing',view:'payments',label:'Payment gateway',contextOnly:true},
    company:{parent:'settings',view:'company-profile',label:'Company details'},
    branches:{parent:'settings',view:'settings',label:'Branches & access'},
    gateways:{parent:'network',view:'setup',label:'Gateways'},
    radius:{parent:'network',view:'radius',label:'RADIUS'},
    reconciliation:{parent:'reports',view:'reports',label:'Reconciliation'},
    plans:{parent:'billing',view:'plans',label:'Plan controls',contextOnly:true},
    configuration:{parent:'settings',view:'configuration',label:'Setup guide',contextOnly:true},
    'customer-tools':{parent:'customers',view:'customers',label:'Customer workspace',contextOnly:true},
    ledger:{parent:'billing',view:'billing',label:'Invoice controls',contextOnly:true}
  };
  const toolFor = (view,deviceTab) => Object.keys(tools).find(key=>tools[key].view===view && (view!=='devices'||tools[key].deviceTab===(deviceTab||'olt')));
  const toolKey = value => Object.hasOwn(tools,value)?value:toolFor(value);
  let toolsController=null,toolsScope='',toolsDormant=false,lastVisibleNav='';
  let businessController=null,businessScope='';state.businessTab='purchasing';
  const businessTasks={
    purchasing:['Purchasing','Order materials, receive stock, then record and pay the supplier bill.','Search orders, suppliers and stock…'],
    expenses:['Expenses','Review company spending and the next approval or payment.','Search expenses…'],
    accounting:['Accounting','Review the books, reconcile cash and bank, and close reviewed periods.','Search displayed accounts and entries…'],
    staff:['Staff & payroll','Manage staff records, prepare payroll and review recorded payments.','Search staff and payroll records…']
  };
  const taskDescriptions={policy:'Set monthly billing terms, then review the automation that follows installation.',monitoring:'Check device reports and alerts collected in the background.',routeros:'Connect a MikroTik PPPoE gateway to client setup, monthly billing and access control.',olt:'Review OLT inventory, supported profiles and the latest observed evidence.',tr069:'Find an ONU, link its customer and review remote action results.',fiber:'Trace the fiber path and manage recorded ports and customer connections.',outages:'Review affected services and coordinate recovery.',work:'Assign field work, book a technician and record completion.',inventory:'Receive, issue and return materials against the correct field job.',support:'Find the customer issue and record the next response.',company:'Edit company identity and the contact details used on printed documents.',branches:'Manage branch access for staff using the shared company login.',gateways:'Enroll gateways and review their synchronization evidence.',radius:'Manage trusted network access clients and roaming settings.',reconciliation:'Compare branch receipts and gateway reporting before resolving differences.',plans:'Manage the plans offered to new customers.'};
  function closeWorkspaceMenu(restoreFocus=false){const button=$('workspaceMenuButton');if(!button)return;delete document.querySelector('.sidebar').dataset.menuOpen;button.setAttribute('aria-expanded','false');if(restoreFocus)button.focus();}
  function renderWorkspaceChrome(){
    const [eyebrow,baseTitle,baseSubtitle]=views[state.view],business=state.view==='business'?businessTasks[state.businessTab]||businessTasks.purchasing:null;
    const title=business?business[0]:state.tool?tools[state.tool].label:state.customer&&state.detail?.customer?'Customer details':baseTitle;
    const company=state.companyProfile?.profile;if(company?.display_name){document.querySelector('.brand small').textContent=company.display_name;document.querySelector('.brand').title=company.display_name;const mark=document.querySelector('.brand-mark');if(mark.dataset.companyRevision!==String(company.revision)+company.logo_url){mark.dataset.companyRevision=String(company.revision)+company.logo_url;mark.replaceChildren();if(company.logo_url){const logo=document.createElement('img');logo.src=company.logo_url;logo.alt='';mark.append(logo);}else mark.textContent=company.display_name.slice(0,1).toUpperCase();}}$('erpEyebrow').textContent=eyebrow;$('erpTitle').textContent=title;$('erpSubtitle').textContent=business?business[1]:state.tool?(taskDescriptions[state.tool]||'Review '+tools[state.tool].label.toLowerCase()+' for this branch.'):baseSubtitle;
    document.title=title+' · Kingslink ISP';
    const labels={overview:'Search next actions…',customers:'Search clients, contact or account…',billing:'Search client, bill or receipt…',network:'Search gateways and devices…',operations:'Search jobs, support and stock…',reports:'Search service delivery…'};
    const noSearch=state.customer||!state.tool&&state.view==='settings'||['configuration','billing-workspace','tr069','routeros','company','payment-access'].includes(state.tool);
    const searchLabel=business?business[2]:state.tool==='policy'?'Search service plans…':state.tool?'Search '+tools[state.tool].label.toLowerCase()+'…':labels[state.view]||'Search displayed records…';
    $('workspaceSearchField').hidden=!!noSearch;$('erpSearchScope').hidden=!!noSearch;$('erpSearch').disabled=!!noSearch;$('erpSearch').placeholder=searchLabel;$('erpSearch').setAttribute('aria-label',searchLabel.replace('…',''));
    $('erpSearchScope').textContent=state.view==='billing'&&!state.tool?'Filters this list; branch totals stay unchanged.':state.view==='reports'&&!state.tool?'Service delivery list only; financial totals stay unchanged.':state.view==='overview'&&!state.tool?'Next actions only; branch totals stay unchanged.':business?'Filters the displayed records.':'Search within the current list.';
    $('newConnectionButton').hidden=!['overview','customers'].includes(state.view)||!!state.tool||!!state.customer||!state.data?.operations?.permissions?.onboard;
    $('printViewButton').hidden=['routeros','company','payment-access'].includes(state.tool)||!state.tool&&['settings','reports'].includes(state.view);
    $('printViewButton').textContent=state.view==='billing'&&!state.tool?'Print list':state.view==='customers'&&!state.customer&&!state.tool?'Print directory':'Print view';
  }
  const workspaceHash=()=>`#${state.view}${state.view==='business'?'/'+state.businessTab:state.tool?'/'+state.tool:state.customer?'/'+state.customer:''}`;
  function dropBusiness(){businessController?.destroy();businessController=null;businessScope='';$('ispBusinessHost').replaceChildren();$('ispBusinessHost').hidden=true;}
  function renderBusiness(){
    const scope=state.token+':'+state.branch+':'+state.navigation;
    if(!businessController||scope!==businessScope){dropBusiness();businessScope=scope;const token=state.token,branch=state.branch,intent=state.navigation,current=()=>state.view==='business'&&token===state.token&&branch===state.branch&&intent===state.navigation&&storedToken()===token;
      const root=document.createElement('div');$('ispBusinessHost').append(root);
      const scopedApi=async(url,request={})=>{if(!current())throw Object.assign(Error('Workspace changed.'),{status:499});const u=new URL(url,location.origin);if(u.origin!==location.origin||!(u.pathname.startsWith('/api/admin/isp/erp-')||/^\/api\/admin\/isp\/(?:workforce(?:-[a-z]+)*|company-finance|fiber-drums|fiber-drum-(?:detail|item-save|opening|move))$/.test(u.pathname))||u.searchParams.getAll('branch').length!==1||u.searchParams.get('branch')!==branch)throw Error('Unsupported business request.');const result=await requestApi(u.pathname+u.search,request,token);if(!current())throw Object.assign(Error('Workspace changed.'),{status:499});return result;};
      businessController=window.VendoBusiness.mount(root,{api:scopedApi,branch,user:state.user,branchInfo:state.branches.find(b=>b.id===branch),initial:state.businessTab,valid:current,onNavigate:detail=>{if(!current())return;if(detail.tab){state.businessTab=detail.tab;history.replaceState(null,'',workspaceHash());renderWorkspaceChrome();}else if(detail.view)navigate(detail.view,'',detail.tool||'');}});
    }
    $('ispBusinessHost').hidden=false;
  }
  function dropTools(){state.toolsEpoch++;toolsController?.destroy();toolsController=null;toolsScope='';toolsDormant=false;$('ispToolsHost').replaceChildren();$('ispToolsHost').hidden=true;}
  function renderTools(){
    const descriptor=tools[state.tool];if(!descriptor)return;
    if(state.tool==='billing-workspace'){const src='/isp-billing?branch='+encodeURIComponent(state.branch)+'&embedded=1';if($('ispToolsHost').querySelector('iframe')?.getAttribute('src')!==src){dropTools();const frame=document.createElement('iframe');frame.id='importedBillingFrame';frame.title='Connected billing workspace';frame.src=src;frame.className='imported-billing-frame';frame.addEventListener('load',()=>{const doc=frame.contentDocument;if(!doc?.body||doc.getElementById('ispEmbeddedTheme'))return;doc.documentElement.classList.add('isp-source-document');doc.body.classList.add('isp-source-theme');for(const [id,label] of [['invoice-filter','Invoice status'],['invoice-period','Invoice period'],['client-status-filter','Customer status']]){const input=doc.getElementById(id);if(input&&!input.labels?.length&&!input.hasAttribute('aria-label'))input.setAttribute('aria-label',label);}const stats=doc.getElementById('client-stat-cards');if(stats){stats.tabIndex=0;stats.setAttribute('role','region');stats.setAttribute('aria-label','Customer summary');}const theme=doc.createElement('link');theme.id='ispEmbeddedTheme';theme.rel='stylesheet';theme.href='/assets/isp-theme.css?v=1';doc.head.append(theme);const standards=doc.createElement('link');standards.id='ispEmbeddedStandards';standards.rel='stylesheet';standards.href='/assets/isp-ui-standards.css?v=1';doc.head.append(standards);});$('ispToolsHost').append(frame);}$('erpBasicView').hidden=true;$('ispToolsHost').hidden=false;return;}
    const scope=state.token+':'+state.branch;
    if(!toolsController||toolsScope!==scope){
      dropTools();toolsScope=scope;const epoch=state.toolsEpoch,token=state.token,branch=state.branch;
      const current=()=>epoch===state.toolsEpoch&&token===state.token&&branch===state.branch&&storedToken()===token;
      const root=document.createElement('div');root.id='ispWorkspace';$('ispToolsHost').append(root);
      const facade={get token(){return current()?state.token:'';},get currentUser(){return current()?state.user:null;},get data(){return {machines:[]};}};
      const scopedApi=async(path,options={})=>{
        if(!current())throw Object.assign(Error('Workspace changed.'),{status:499});
        const u=new URL(path,location.origin),method=options.method||'GET';
        if(u.origin!==location.origin||!u.pathname.startsWith('/api/admin/')||!['GET','POST'].includes(method))throw Error('Unsupported workspace request.');
        if(u.pathname.startsWith('/api/admin/isp/')&&u.searchParams.has('branch')&&(u.searchParams.getAll('branch').length!==1||u.searchParams.get('branch')!==branch))throw Object.assign(Error('Branch changed. Refresh this workspace.'),{status:409});
        const result=await requestApi(u.pathname+u.search,options,token);
        if(!current())throw Object.assign(Error('Workspace changed.'),{status:499});return result;
      };
      toolsController=window.mountVendoIspTools({root,admin:facade,api:scopedApi,escape,now:serverNow,embedded:true,branch,view:descriptor.view,deviceTab:descriptor.deviceTab,
        visible:()=>current()&&!!state.tool&&!document.hidden,
        onAccessChanged:message=>{if(current())accessDenied(message);},
        onNewConnection:()=>{if(current())openForm('connection');},
        onNavigate:detail=>{if(!current()||!state.tool)return;if(detail.view==='overview'){navigate('overview');return;}const key=toolFor(detail.view,detail.deviceTab);if(!key)return;if(key!==state.tool){state.tool=key;state.view=tools[key].parent;state.customer='';state.search='';$('erpSearch').value='';history.replaceState(null,'',workspaceHash());render();}}
      });
    }
    if(toolsDormant||toolsController.currentView!==descriptor.view || (descriptor.deviceTab&&toolsController.currentDeviceTab!==descriptor.deviceTab)){toolsDormant=false;toolsController.navigate(descriptor.view,descriptor.deviceTab);}
  }
  function uuid() {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16)); bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
    const s = [...bytes].map(v => v.toString(16).padStart(2,'0')).join('');
    return `${s.slice(0,8)}-${s.slice(8,12)}-${s.slice(12,16)}-${s.slice(16,20)}-${s.slice(20)}`;
  }
  const money = cents => new Intl.NumberFormat('en-PH',{style:'currency',currency:'PHP'}).format(Number(cents || 0) / 100);
  const date = value => value && Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat('en-PH',{timeZone:'Asia/Manila',dateStyle:'medium'}).format(new Date(value)) : 'Not reported';
  const when = value => value && Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat('en-PH',{timeZone:'Asia/Manila',dateStyle:'medium',timeStyle:'short'}).format(new Date(value)) : 'Not reported';
  const today = () => {const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(serverNow())).map(v => [v.type,v.value])); return `${p.year}-${p.month}-${p.day}`;};
  const serverNow = () => Date.now() + state.clockOffset;
  const fresh = (value,maxAge=90000) => {const age = serverNow() - Date.parse(value); return Number.isFinite(age) && age >= -30000 && age <= maxAge;};
  const quote = value => {const text = String(value).trim(); if (!/^\d+(\.\d{1,2})?$/.test(text)) throw Error('Enter an amount with up to two decimal places.'); const [a,b=''] = text.split('.'); const n = Number(a) * 100 + Number(b.padEnd(2,'0')); if (!Number.isSafeInteger(n) || n < 1 || n > 100000000) throw Error('Enter an amount between ₱0.01 and ₱1,000,000.'); return n;};
  const badge = (text,kind='') => `<span class="badge ${kind}"><i></i>${escape(text)}</span>`;
  const button = (label,action,id='',kind='') => `<button type="button" class="table-button ${kind}" data-action="${action}" data-id="${escape(id)}">${escape(label)}</button>`;
  const toolLink=(view,label)=>{const key=toolKey(view);return key?`<a class="table-button" data-isp-tool="${key}" href="/isp#${tools[key].parent}/${key}">${escape(label)}</a>`:'';};
  const permission = key => !!state.data?.permissions?.[key];
  const customerName = id => state.directory?.clients?.find(c=>c.id===id)?.name || state.data?.customers.find(c => c.id === id)?.name || 'Client';
  const gatewayName = id => state.data?.gateways.find(g => g.id === id)?.name || 'Unassigned gateway';
  const progress = id => state.data?.operations?.services?.find(s => s.service_id === id);
  const filtered = rows => (rows || []).filter(row => !state.search || JSON.stringify(row).toLowerCase().includes(state.search));
  function notice(text='',error=false) { $('erpStatus').textContent = text; $('erpStatus').classList.toggle('error',error); $('erpStatus').hidden = !text; }
  function closeDialog() { state.dialogEpoch++; if ($('erpDialog').open) $('erpDialog').close(); $('erpForm').reset(); $('erpFields').replaceChildren(); state.dialog = null;delete document.body.dataset.statementPrint;window.VendoPrint?.clear(); }
  function clearPrivate() { closeWorkspaceMenu();clearTimeout(directorySearchTimer);clearTimeout(billingSearchTimer);dropBusiness();dropTools();state.generation++; state.navigation++; state.detailRequest++; state.data=null; state.detail=null; state.extra={};state.bills=null;state.billingRequest++;state.directory=null;state.directoryConnection='';state.directoryBilling='';state.directoryRequest++;state.clientActionRequest++; state.customer='';state.companyProfile=null;state.paymentAccess=null;window.VendoPrint?.setCompany?.(null); closeDialog(); $('erpBasicView').replaceChildren(); $('erpApp').hidden=true; }
  function signIn() { clearPrivate(); location.replace('/admin?return=isp'); }
  async function api(path,body,token=state.token) {
    return requestApi(path,{method:body===undefined?'GET':'POST',...(body===undefined?{}:{headers:{'content-type':'application/json'},body:JSON.stringify(body)})},token);
  }
  async function requestApi(path,options={},token=state.token) {
    const headers=new Headers(options.headers);headers.set('authorization',`Bearer ${token}`);
    const response=await fetch(path,{...options,cache:'no-store',credentials:'same-origin',headers});
    const serverStamp=Date.parse(response.headers.get('date'));if(Number.isFinite(serverStamp) && token===state.token)state.clockOffset=serverStamp-Date.now();
    const value = await response.json().catch(() => ({}));
    if (response.status === 401 && token === state.token && storedToken() === token) { localStorage.removeItem('vendo_admin_token'); sessionStorage.removeItem('vendo_staff_token'); state.token=''; signIn(); }
    if (!response.ok) { const error = Error(value.error || `Request failed (${response.status}).`); error.status=response.status; throw error; }
    return value;
  }
  const endpoint = (route,branch=state.branch) => `/api/admin/isp/${route}${route.includes('?')?'&':'?'}branch=${encodeURIComponent(branch)}`;
  function accessDenied(message) {
    clearPrivate();$('erpAccess').hidden=false;
    $('erpAccess').innerHTML=`<h1>Workspace access changed</h1><p>${escape(message)}</p><div class="actions"><button type="button" class="primary-button" id="erpReloadAccess">Reload access</button><a class="secondary-button" href="/admin">VendoOS</a><button type="button" class="secondary-button" id="erpDeniedLogout">Sign out</button></div>`;
    $('erpReloadAccess').onclick=start;$('erpDeniedLogout').onclick=logout;
  }
  async function start() {
    const boot=++state.boot,token=state.token;
    if (!token) { signIn(); return; }
    try {
      const {user} = await api('/api/admin/me',undefined,token);
      if (boot !== state.boot || token !== state.token) return;
      if (!user?.modules?.includes('isp')) { accessDenied('Your existing login is valid. Ask an administrator to assign ISP access and branch permissions.'); return; }
      state.user=user; const b=await api('/api/admin/isp/branches',undefined,token);
      if (boot !== state.boot || token !== state.token) return;
      state.branches=b.branches || []; const saved=sessionStorage.getItem(`vendo_erp_branch_${user.id || user.username}`);
      const requested=new URLSearchParams(location.search);state.branch=requested.has('branch')?(requested.getAll('branch').length===1?state.branches.find(v=>v.id===requested.get('branch'))?.id||'':''):state.branches.find(v=>v.id===saved)?.id||state.branches[0]?.id||'';
      $('branchSelect').innerHTML=state.branches.map(v => `<option value="${escape(v.id)}">${escape(v.name)}</option>`).join(''); $('branchSelect').value=state.branch;
      $('erpUser').textContent=user.username; $('erpAccess').hidden=true; $('erpApp').hidden=false;
      if (!state.branch) { $('erpBasicView').innerHTML=empty('No assigned branches','Ask an administrator to assign a branch to this account.'); $('newConnectionButton').hidden=true; $('erpMain').setAttribute('aria-busy','false'); return; }
      readHash(); await load();
    } catch (error) { if (token===state.token) { $('erpAccess').hidden=false; $('erpAccess').innerHTML=`<h1>Workspace unavailable</h1><p>${escape(error.message)}</p><a class="primary-button" href="/admin">Open VendoOS</a>`; } }
  }
  const canonicalView=(view,id)=>view==='settings'&&['gateways','radius','plans'].includes(id)?tools[id].parent:view;
  function readHash() {
    const [requested,id] = location.hash.slice(1).split('/'),view=canonicalView(requested,id); state.view=Object.hasOwn(views,view) ? view : 'overview';if(view!==requested&&Object.hasOwn(views,view))history.replaceState(null,'',location.pathname+location.search+'#'+view+(id?'/'+id:''));
    state.customer=state.view==='customers' && /^[0-9a-f-]{36}$/i.test(id || '') ? id : '';
    state.tool=Object.hasOwn(tools,id||'')&&tools[id].parent===state.view?id:'';if(state.view==='business')state.businessTab=['purchasing','expenses','accounting','staff'].includes(id)?id:'purchasing';
  }
  function navigate(view,customer='',tool='') {
    if(state.tool==='billing-workspace'&&tool!=='billing-workspace')dropTools();
    if (!Object.hasOwn(views,view)) return;
    closeWorkspaceMenu();clearTimeout(directorySearchTimer);clearTimeout(billingSearchTimer);
    if(businessController)dropBusiness();
    const wasTool=!!state.tool;
    if(state.tool&&(state.tool!==tool||state.view!==view)){toolsController?.deactivate();toolsDormant=true;}closeDialog(); state.navigation++; state.detailRequest++; state.view=view; state.tool=Object.hasOwn(tools,tool)&&tools[tool].parent===view?tool:'';state.customer=state.tool?'':customer; state.detail=null;state.connection=null;state.connectionService='';state.connectionRequest++; state.search=''; $('erpSearch').value='';
    const hash=workspaceHash(); if(location.hash !== hash) history.replaceState(null,'',hash);
    render();$('erpMain').focus({preventScroll:true});if(wasTool&&!state.tool){load();return;}if(customer) loadDetail();loadExtra();
  }
  async function load() {
    if (!state.branch || !state.token) return;
    const generation=++state.generation,branch=state.branch,token=state.token; state.loading=true; $('erpMain').setAttribute('aria-busy','true');
    try {
      const [data,plans,billing,operations,work,company,paymentAccess]=await Promise.all(['snapshot','plans','billing-status','operations','work-orders','company-profile','payment-access'].map(route => api(endpoint(route,branch),undefined,token)));
      if(generation!==state.generation || branch!==state.branch || token!==state.token) return;
      state.companyProfile=company;state.paymentAccess=paymentAccess;window.VendoPrint?.setCompany?.(company?.profile||null);state.data={...data,customers:data.customers || [],services:data.services || [],invoices:data.invoices || [],payments:data.payments || [],gateways:data.gateways || [],assets:data.assets || [],history:data.history || [],plans:plans.plans || [],billing,operations,work};
      state.loadedAt=new Date(serverNow()).toISOString(); $('erpUpdated').textContent=`Updated ${new Date(serverNow()).toLocaleTimeString('en-PH',{timeZone:'Asia/Manila',hour:'2-digit',minute:'2-digit'})}`;
      render(); if(state.customer) await loadDetail(); await loadExtra();
    } catch(error) { if(generation===state.generation && token===state.token) { if(error.status===403) {accessDenied('Your ISP or branch permissions changed. Reload your permitted branches or return to VendoOS.');return;} notice(error.message+' Use Refresh to try again.',true); if(state.data)render(); if(!state.data) $('erpBasicView').innerHTML=empty('Records could not be loaded','Your existing data is preserved. Refresh when the server is available.'); } }
    finally { if(generation===state.generation) { state.loading=false; $('erpMain').setAttribute('aria-busy','false'); } }
  }
  async function loadDetail() {
    const id=state.customer,branch=state.branch,token=state.token,intent=state.navigation,request=++state.detailRequest; if(!id) return;
    try { const detail=await api(endpoint('customer-detail?customer='+encodeURIComponent(id),branch),undefined,token);
      if(request!==state.detailRequest || intent!==state.navigation || id!==state.customer || branch!==state.branch || token!==state.token) return;
      state.detail=detail; render();await loadConnection();
    } catch(error) { if(request===state.detailRequest && intent===state.navigation && branch===state.branch && token===state.token) { if(error.status===403){accessDenied('Your access to this customer’s branch changed. Reload your permitted branches.');return;} state.detail=null; notice(error.message,true); $('erpBasicView').innerHTML=empty('Customer could not be opened','Return to Customers and refresh the record.'); } }
  }
  async function loadConnection(service=state.connectionService){
    const id=state.customer,branch=state.branch,token=state.token,intent=state.navigation,request=++state.connectionRequest;if(!id||state.tool)return;state.connectionService=service||state.detail?.services?.[0]?.id||'';state.connection={loading:true};render();
    try{const data=await api(endpoint('customer-connection?customer='+encodeURIComponent(id)+(state.connectionService?'&service='+encodeURIComponent(state.connectionService):''),branch),undefined,token);if(request!==state.connectionRequest||id!==state.customer||branch!==state.branch||token!==state.token||intent!==state.navigation)return;state.connection=data;render();}catch(error){if(request===state.connectionRequest&&id===state.customer&&branch===state.branch&&token===state.token&&intent===state.navigation){state.connection={error:error.message};render();}}
  }
  function customerConnection(){const d=state.connection,services=d?.services||state.detail?.services||[];return '<section class="onu-connection-panel"><div class="onu-connection-toolbar"><h3>Customer connection</h3><div class="actions">'+(services.length>1?'<label>Service <select data-connection-service aria-label="Connection service">'+services.map(s=>'<option value="'+escape(s.id)+'" '+(s.id===state.connectionService?'selected':'')+'>'+escape(s.name)+'</option>').join('')+'</select></label>':'')+button('Refresh connection','connection-refresh','')+(state.connectionService?button('Device tools','device-tools',state.connectionService):'')+(permission('finance')?button('Enroll ONU','enroll-onu',state.connectionService,'strong'):'')+'</div></div>'+(d?.loading?'<p class="onu-note" role="status">Loading connection evidence…</p>':d?.error?'<p class="onu-note" role="status">'+escape(d.error)+' Use Refresh connection to retry.</p>':window.VendoOnu?.connectionView(d)||'<p class="onu-note">Connection evidence unavailable.</p>')+'</section>';}
  async function loadExtra() {
    const view=state.view,branch=state.branch,token=state.token,intent=state.navigation,generation=state.generation;
    if(state.tool||view==='business')return;
    if(view==='customers'&&!state.customer){await loadDirectory();return;}
    if(view==='billing'){await loadBills();return;}
    const routes=view==='network' ? ['olt','tr069','subscriber-network'] : view==='operations' ? ['inventory','tickets'] : [];
    if(!routes.length) return;
    const results=await Promise.allSettled(routes.map(route=>api(endpoint(route,branch),undefined,token)));
    if(view!==state.view || branch!==state.branch || token!==state.token || intent!==state.navigation || generation!==state.generation) return;
    for(let i=0;i<routes.length;i++) state.extra[routes[i]]=results[i].status==='fulfilled' ? results[i].value : {unavailable:true,error:results[i].reason.message};
    render();
  }
  function empty(title,description,action='') { return `<div class="empty">${icon('customers')}<h3>${escape(title)}</h3><p>${escape(description)}</p>${action}</div>`; }
  function panel(title,description,body,action='') { return `<section class="panel"><header class="panel-heading"><div><h2>${title}</h2>${description?`<p>${description}</p>`:''}</div>${action}</header>${body}</section>`; }
  function table(headings,rows,emptyText='No records to show.') { return rows.length ? `<div class="table-wrap" tabindex="0" role="region" aria-label="${escape(headings[0])} table"><table class="data-table cols-${headings.length}"><thead><tr>${headings.map(v=>`<th scope="col">${escape(v)}</th>`).join('')}</tr></thead><tbody>${rows.map(cells=>`<tr>${cells.map(v=>`<td>${v}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : empty(emptyText,'Records will appear here when they are available.'); }
  function metric(label,value,note,name='overview') { return `<div class="metric"><div class="metric-label">${escape(label)}${icon(name)}</div><div class="metric-value">${escape(value)}</div><div class="metric-note">${escape(note)}</div></div>`; }
  function accessStatus(id) {
    const policy=state.data.billing.policies?.find(v=>v.service_id===id),collection=policy?.access?.state;
    if(['manual_hold','disabled','closed','scheduled'].includes(collection))return badge(({overdue:'Overdue',manual_hold:'Administrator hold',disabled:'Billing disabled',closed:'Closed',scheduled:'Billing scheduled',awaiting_payment:'Awaiting payment'})[collection],collection==='overdue'?'bad':'warn');
    if(policy?.recheck_pending)return badge('Updating access','warn');
    if(!policy&&(state.detail?.services?.find(s=>s.id===id)?.access_setup||state.data.services?.find(s=>s.id===id)?.access_setup))return badge('Account prepared');
    if(['overdue','awaiting_payment'].includes(collection))return badge(collection==='overdue'?'Overdue':'Awaiting payment',collection==='overdue'?'bad':'warn');
    const p=progress(id); if(p?.ready && fresh(state.data.operations.sampled_at,20000)) return badge('Gateway confirmed','good');if(p?.ready)return badge('Gateway report delayed','warn');
    const step=p?.steps?.find(v=>v.key==='access'); if(step?.state==='blocked') return badge('Needs attention','bad');
    return badge(policy?.access?.eligible || policy?.paid_until && Date.parse(policy.paid_until)>serverNow() ? 'Activation pending' : policy ? 'Payment / billing pending' : 'Setup needed','warn');
  }
  function overview() {
    const d=state.data,pending=(d.operations.services || []).filter(v=>v.next?.key!=='complete'),work=d.work.orders || [],ready=(d.operations.services || []).filter(v=>v.ready && fresh(d.operations.sampled_at,20000)).length;
    const actions=filtered(pending).slice(0,6).map(s=>[`<button class="text-button" data-action="customer" data-id="${escape(s.customer_id)}">${escape(s.customer_name)}</button><small>${escape(s.service_name)}</small>`,badge(s.next?.label || 'Review service','warn'),button('Open customer','customer',s.customer_id)]);
    return `<div class="metrics">${metric('Customers',Number(d.operations.summary?.customers??d.customers.filter(c=>!c.archived_at).length),'In this branch','customers')}${metric('Outstanding balance',money(d.totals?.outstanding_centavos),'Across all branch invoices','billing')}${metric('Confirmed services',ready,'Fresh gateway application evidence','network')}${metric('Open work orders',work.filter(v=>['open','in_progress'].includes(v.state)).length,'Installation and service visits','operations')}</div><div class="split-grid"><div>${panel('Next actions','Follow each connection to its next useful step.',actions.length?table(['Customer / service','Next step',''],actions):empty('You’re up to date',d.customers.length?'No service setup is waiting for attention.':'Add your first plan, then create a customer connection.',permission('finance')?button('Manage plans','view','settings','strong'):''),`<span class="count-pill">${pending.length} waiting</span>`)}${panel('Recent activity','Actions recorded for this branch.',`<div class="panel-body">${activity()}</div>`)}</div><div>${panel('Three everyday tasks','Billing continues automatically from the saved policy.',`<div class="panel-body"><div class="workflow-guide">${[['Add client','Choose the plan, billing type and monthly policy.'],['Complete installation','Record the work; billing starts automatically.'],['Payments & service','Confirm funds and check the live service status.']].map((v,i)=>`<div><b>${i+1}</b><span>${escape(v[0])}<small>${escape(v[1])}</small></span></div>`).join('')}</div></div>`)}${panel('Branch connection','Local access follows accepted paid validity.',`<div class="panel-body">${d.gateways.map(g=>`<div class="summary-line"><span>${escape(g.name)}</span>${badge(g.revoked?'Revoked':fresh(g.last_seen_at)?'Report current':'Awaiting report',g.revoked?'bad':fresh(g.last_seen_at)?'good':'warn')}</div>`).join('') || '<p class="note">No gateway is assigned to this branch.</p>'}<p class="note section-gap">A gateway report and an ONU’s online status are separate checks.</p></div>`)}</div></div>`;
  }
  function activity() { const rows=(state.data.history || []).slice(0,5); return rows.length ? `<ul class="activity-list">${rows.map(r=>`<li><span class="activity-dot"></span><div><strong>${escape(String(r.action || 'Record updated').replaceAll('.',' · ').replaceAll('_',' '))}</strong><small>${escape(r.actor || 'System')} · ${escape(when(r.created_at))}</small></div></li>`).join('')}</ul>` : '<p class="note">New customer and service activity will appear here.</p>'; }
  async function loadDirectory(){
    if(state.view!=='customers'||state.customer||state.tool||!state.data)return;
    const branch=state.branch,token=state.token,intent=state.navigation,generation=state.generation,request=++state.directoryRequest,key=[state.branch,state.directoryPage,state.showArchived,state.search,state.directoryConnection,state.directoryBilling].join('|');
    state.directory=state.directory?.key===key?{...state.directory,updating:true}:{clients:[],total:0,page:state.directoryPage,size:25,loading:true};render();
    try{const data=await api(endpoint('customer-directory?page='+state.directoryPage+'&archived='+(state.showArchived?'1':'0')+'&q='+encodeURIComponent(state.search)+'&connection='+encodeURIComponent(state.directoryConnection)+'&billing='+encodeURIComponent(state.directoryBilling),branch),undefined,token);if(request!==state.directoryRequest||branch!==state.branch||token!==state.token||intent!==state.navigation||generation!==state.generation||state.customer||state.tool)return;state.directory={...data,key};render();}
    catch(error){if(request===state.directoryRequest&&branch===state.branch&&token===state.token&&intent===state.navigation){if(error.status===403){accessDenied('Your access to this branch changed.');return;}state.directory={clients:[],total:0,page:state.directoryPage,size:25,error:error.message};render();}}
  }
  const directoryButton=(label,action,id,disabled=false,hint='')=>'<button type="button" class="client-action'+(action==='client-pay'&&!disabled?' strong':'')+'" data-action="'+action+'" data-id="'+escape(id)+'"'+(disabled?' disabled':'')+' title="'+escape(hint||label)+'">'+label+'</button>';
  function customers(){
    if(state.customer)return customerDetail();
    const d=state.directory,labels={online:'Online',offline:'Offline',suspended:'Suspended',suspending:'Suspending',unknown:'Unknown',archived:'Removed',paid:'Paid',current:'Current',due:'Due',overdue:'Overdue',non_payment:'Non-payment',not_started:'Not started'};
    const tone=v=>['online','paid','current'].includes(v)?'good':['suspended','non_payment','overdue'].includes(v)?'bad':['due','suspending'].includes(v)?'warn':'';
    const activeFilters=Boolean(state.directoryConnection||state.directoryBilling),filterSelect=(name,label,values,value)=>'<div class="directory-filter"><label for="directory-'+name+'">'+label+'</label><select data-directory-filter="'+name+'" id="directory-'+name+'"'+(name==='connection'&&state.showArchived?' disabled title="Connection filters apply to active client records"':'')+'>'+values.map(([v,text])=>'<option value="'+v+'"'+(v===value?' selected':'')+'>'+text+'</option>').join('')+'</select></div>';
    const filters='<div class="directory-filters" role="group" aria-label="Customer status filters">'+filterSelect('connection','Connection',[['','All connections'],['online','Online'],['offline','Offline'],['suspended','Suspended']],state.directoryConnection)+filterSelect('billing','Billing',[['','All billing statuses'],['due','Due'],['overdue','Overdue'],['non_payment','Non-payment']],state.directoryBilling)+directoryButton('Clear filters','directory-clear','',!activeFilters)+'</div>';
    const tools='<div class="directory-controls"><span aria-live="polite">'+Number(d?.total||0)+' '+(activeFilters?'matching ':'')+(Number(d?.total||0)===1?'client':'clients')+'</span>'+button(state.showArchived?'Active clients':'Removed clients','directory-archived')+'</div>';
    if(!d||d.loading)return panel('Customer directory','Pay, review statements and manage service from one row.',filters+'<div class="loading-state">Loading clients…</div>',tools);
    if(d.error)return panel('Customer directory','',filters+empty('Directory could not be loaded',d.error,button('Refresh clients','directory-refresh')),tools);
    const rows=d.clients.map(c=>{const plans=[...new Set(c.services.map(s=>s.plan_name||s.name))],modes=[...new Set(c.services.map(s=>s.billing_mode==='postpaid'?'Postpaid':'Prepaid'))],reason=c.services.map(s=>s.reason).filter(Boolean).join('; ');
      const actions=(permission('finance')?directoryButton('Pay','client-pay',c.id,!c.can_pay,'Record payment for the oldest unpaid invoice')+directoryButton('Reconnect','client-reconnect',c.id,!c.can_reconnect,reason||'Billing eligibility is required'):'')+directoryButton('SOA','client-soa',c.id,false,'Statement of account');
      const more=permission('finance')?'<details class="row-actions"><summary aria-label="More actions for '+escape(c.name)+'">More</summary><div>'+directoryButton('Edit','client-edit',c.id)+(c.archived_at?directoryButton('Restore','client-restore',c.id):directoryButton('Remove','client-remove',c.id))+'</div></details>':'';
      const cells=[['Client','<button class="text-button" data-action="customer" data-id="'+escape(c.id)+'">'+escape(c.name)+'</button><small>'+escape(c.reference||c.phone||'No contact recorded')+'</small>'],['Plan',escape(plans.join(', ')||'No service')+'<small>'+escape(modes.join(' / '))+'</small>'],['Connection','<span title="'+escape(reason)+'">'+badge(labels[c.connection_status]||'Unknown',tone(c.connection_status))+'</span>'],['Billing',badge(labels[c.billing_status]||'Not started',tone(c.billing_status))],['Balance / due','<span class="money">'+money(c.balance_centavos)+'</span><small>'+escape(c.due_date?'Due '+c.due_date:'No unpaid invoice')+'</small>'],['Actions','<div class="client-actions">'+actions+directoryButton('Open','customer',c.id)+more+'</div>']];
      return '<tr>'+cells.map(([label,html])=>'<td data-label="'+escape(label)+'">'+html+'</td>').join('')+'</tr>';
    }).join('');
    const pages=Math.max(1,Math.ceil(d.total/d.size)),pager='<div class="directory-pager">'+directoryButton('Previous','directory-page',Math.max(0,d.page-1),d.page===0)+'<span>Page '+(d.page+1)+' of '+pages+'</span>'+directoryButton('Next','directory-page',d.page+1,(d.page+1)*d.size>=d.total)+'</div>';
    return panel('Customer directory','Connection status and billing status are shown separately.',filters+(d.clients.length?'<div class="client-table-wrap" tabindex="0" role="region" aria-label="Client directory"><table class="client-table"><thead><tr>'+['Client','Plan','Connection','Billing','Balance / due','Actions'].map(v=>'<th scope="col">'+v+'</th>').join('')+'</tr></thead><tbody>'+rows+'</tbody></table></div>'+pager:empty(activeFilters?'No clients match these filters':state.showArchived?'No removed clients':'No clients found',activeFilters?'Change a status, adjust your search, or clear filters.':'Add a client or change your search.')),tools);
  }
  async function clientAction(action,id,element){
    if(action==='directory-clear'){state.directoryConnection='';state.directoryBilling='';state.directoryPage=0;await loadDirectory();return;}
    if(action==='directory-page'){state.directoryPage=Number(id);await loadDirectory();return;}
    if(action==='directory-archived'){state.showArchived=!state.showArchived;state.directoryConnection='';state.directoryPage=0;await loadDirectory();return;}
    if(action==='directory-refresh'){await loadDirectory();return;}
    const c=state.directory?.clients.find(v=>v.id===id);if(!c)return;
    if(action==='client-edit'&&permission('finance')){openForm('customer',c);return;}
    if(['client-remove','client-restore'].includes(action)&&permission('finance')){openForm(action==='client-remove'?'remove-client':'restore-client',c);return;}
    if(action!=='client-soa'&&!permission('finance'))return;
    const branch=state.branch,token=state.token,intent=state.navigation,epoch=state.dialogEpoch,request=++state.clientActionRequest;element.disabled=true;
    try{let result;if(action==='client-pay')result=await api(endpoint('customer-payable?customer='+id,branch),undefined,token);else if(action==='client-soa')result=await api(endpoint('customer-statement?customer='+id,branch),undefined,token);else result=await api(endpoint('customer-reconnect',branch),{customer_id:id},token);
      if(branch!==state.branch||token!==state.token||intent!==state.navigation||epoch!==state.dialogEpoch||request!==state.clientActionRequest)return;
      if(action==='client-pay')openForm('payment',result);else if(action==='client-soa')openForm('statement',result);else {await loadDirectory();notice(result.message);}
    }catch(error){if(branch===state.branch&&token===state.token&&intent===state.navigation)notice(error.message,true);}finally{if(element.isConnected)element.disabled=false;}
  }
  const printBranch=()=>state.branches.find(b=>b.id===state.branch)||{};
  const reportKinds=[['all','All financial reports'],['summary','Financial summary'],['invoices','Invoice register'],['receipts','Payment receipts'],['balances','Outstanding balances'],['journal','Accounting journal'],['customers','Customer directory'],['services','Service register'],['work','Field work']];
  function printDocument(r){return '<div class="print-preview">'+window.VendoPrint.render(r)+'</div>';}
  function reportFields(r){return '<div class="statement-controls signup-fields full-width">'+field('report_kind','Report type','select',reportKinds.map(([v,label])=>'<option value="'+v+'"'+(r.report_kind===v?' selected':'')+'>'+label+'</option>').join(''))+field('report_from','From','date',r.from,'required')+field('report_to','To','date',r.to,'required')+'<button type="button" class="secondary-button full-width" data-report-refresh>Update report preview</button><p class="note full-width">Customer, service and outstanding-balance reports show current records across all dates. Other reports use the selected posting period.</p></div>'+printDocument(r);}
  async function fetchReport(kind,extra=''){return api(endpoint('print-report?kind='+encodeURIComponent(kind)+extra,state.branch));}
  async function printable(action,id){
    if(!state.data||state.loading)return notice('Wait for the workspace to finish loading.','warn');
    const branch=state.branch,token=state.token,intent=state.navigation,epoch=state.dialogEpoch;
    try{
      let r,type='document';
      if(action==='print-view'&&state.view==='billing'&&!state.tool)r=await api(billsEndpoint(true),undefined,token);
      else if(action==='print-invoice')r=await api(endpoint('invoice-document?invoice='+encodeURIComponent(id),branch),undefined,token);
      else if(action==='customer-statement')r={...await api(endpoint('customer-statement?customer='+encodeURIComponent(id),branch),undefined,token),kind:'statement',title:'Statement of account',branch:printBranch()};
      else if(action==='document-report'||action==='print-view'&&state.view==='customers'&&!state.customer&&!state.tool){const kind=action==='document-report'?id:'customers';r=await fetchReport(kind,'&q='+encodeURIComponent(state.search)+'&connection='+encodeURIComponent(kind==='customers'?state.directoryConnection:'')+'&billing='+encodeURIComponent(kind==='customers'?state.directoryBilling:''));type='report-print';}
      else r=window.VendoPrint.snapshot(state.tool==='billing-workspace'?($('importedBillingFrame')?.contentDocument?.querySelector('.page.active')||$('erpMain')):$('erpMain'),{title:views[state.view][1]+(state.tool?' - '+tools[state.tool].label:''),branch:printBranch(),note:'Displayed snapshot. Search: '+(state.search||'All')+'. Updated: '+when(state.loadedAt)+'. Use the financial report controls for complete records by posting period.'});
      if(branch!==state.branch||token!==state.token||intent!==state.navigation||epoch!==state.dialogEpoch)return;
      if(r.kind==='statement')openForm('statement',r);else openForm(type,r);
    }catch(error){if(branch===state.branch&&token===state.token&&intent===state.navigation)notice(error.message,'bad');}
  }
  function statementFields(r){return '<div class="statement-controls signup-fields full-width">'+field('soa_from','From','date',r.from,'required')+field('soa_to','To','date',r.to,'required')+'<button type="button" class="secondary-button full-width" data-soa-refresh>Update statement period</button></div><div class="soa-sheet full-width">'+window.VendoPrint.render({...r,kind:'statement',title:'Statement of account',branch:printBranch()})+'</div>';}
  function customerDetail() {
    const d=state.detail;if(!d) return '<div class="loading-state">Loading customer records…</div>';
    const c=d.customer;
    return `<button type="button" class="back-link" data-action="view" data-id="customers">${icon('arrow')}All customers</button><div class="customer-banner"><div class="customer-avatar">${escape(c.name.trim().slice(0,2).toUpperCase())}</div><div><h2>${escape(c.name)}</h2><p>${escape(c.phone || 'No phone')} · ${escape(c.reference || c.id.slice(0,8))}<br>${escape(c.address || 'No installation address')}</p></div>${permission('finance')?button('Edit customer','edit-customer',c.id):''}</div>${panel('Services & activation','Follow the saved plan, payment and gateway result.',d.services.length?d.services.map(s=>{
      const p=progress(s.id),snapshot=s.plan?.snapshot,currentPolicy=state.data.billing.policies?.find(v=>v.service_id===s.id),policy=s.policy || currentPolicy,invoice=d.invoices.find(v=>v.id===p?.invoice_id && v.amount_centavos>v.paid_centavos),order=d.orders.find(v=>v.service_id===s.id && v.kind==='installation' && ['open','in_progress'].includes(v.state));
      const automatic=snapshot?.billing_automation===true || (d.billing?.automation?.enabled ?? state.data.billing.automation?.enabled),finished=d.orders.some(v=>v.service_id===s.id&&v.kind==='installation'&&v.state==='completed');
      const blocked=currentPolicy?.access?.eligible===false,updating=currentPolicy?.recheck_pending,accessNote=updating&&!currentPolicy?.suspended?'A confirmed receipt is being checked against the current service term.':blocked?currentPolicy.access.state==='overdue'?'The billing deadline and grace have ended. Automatic suspension is required.':currentPolicy.access.state==='manual_hold'?'An administrator hold remains in effect.':'The service must meet its billing terms before access can be enabled.':p?.steps?.find(v=>v.key==='access')?.detail || 'Gateway activation is not confirmed.',serviceSteps=(p?.steps||[]).map(v=>v.key==='access'&&(blocked||updating)||v.key==='payment'&&['overdue','awaiting_payment','scheduled'].includes(currentPolicy?.access?.state)?{...v,state:'pending',detail:accessNote}:v);
      const next=order && permission('field_work') ? button(order.state==='open'?'Start installation':'Complete installation',order.state==='open'?'start-work':'complete-work',order.id,'strong') : !policy && automatic && !finished && permission('field_work') ? button('Create installation','create-installation',s.id,'strong') : !policy && permission('finance') && snapshot ? button('Set up billing','setup-billing',s.id,'strong') : invoice && permission('finance') ? button('Record payment','pay',invoice.id,'strong') : '';
      return `<article class="service-card"><div class="service-top"><div><h3>${escape(s.name)} ${accessStatus(s.id)}</h3><p>${snapshot?`${escape(snapshot.name)} · ${Number(snapshot.download_kbps)/1000} / ${Number(snapshot.upload_kbps)/1000} Mbps · `:''}${money(s.monthly_centavos)}/month · ${(policy?.billing_mode||snapshot?.billing_mode)==='postpaid'?'Postpaid':'Prepaid'}${s.access_setup&&!policy?'<br>Account: '+escape(s.access_setup.username)+(s.access_setup.ip_address?' · IP: '+escape(s.access_setup.ip_address):''):''}<br>${escape(gatewayName(s.gateway_id))}</p></div><div class="actions">${next}${(policy||s.access_setup) && permission('finance')?button('Access details','billing-access',s.id):''}${!policy && !automatic && permission('finance') && snapshot && order?button('Set up billing','setup-billing',s.id):''}</div></div><div class="steps">${serviceSteps.filter(v=>['plan','installation','billing','payment','access'].includes(v.key)).map(v=>`<span class="step ${escape(v.state)}" title="${escape(v.detail || '')}">${icon(v.state==='complete'?'check':'clock')}${escape(v.label)}</span>`).join('')}</div><p class="service-evidence">${policy?.next_cycle_policy?escape('Billing policy changes on '+policy.next_cycle_policy.effective_start+': '+(policy.next_cycle_policy.terms.billing_mode==='postpaid'?'Postpaid':'Prepaid')+'. '):''}${automatic&&!policy&&!finished?'Billing starts automatically when installation is completed. ':''}${escape(accessNote)} Physical ONU verification is a separate check.</p></article>`;
    }).join(''):empty('No service yet','Add a plan-based service for this customer.',permission('finance')?button('Add service','add-service',c.id,'strong'):''),permission('finance') && d.services.length?button('Add service','add-service',c.id):'')}<div class="metrics">${metric('Services',d.services.length,'Saved agreements','network')}${metric('Outstanding',money(d.totals?.outstanding_centavos ?? d.invoices.reduce((n,v)=>n+v.amount_centavos-v.paid_centavos,0)),'Customer invoice balance','billing')}${metric('Received',money(d.totals?.paid_centavos),'Applied to customer invoices','money')}${metric('Installation jobs',d.orders.filter(v=>v.kind==='installation').length,'Operator-recorded field evidence','operations')}</div>${customerConnection()}${panel('Invoices','Record a receipt only after verifying the funds.',invoiceTable(d.invoices,false),button('SOA','customer-statement',c.id))}${panel('Payment history','Existing receipts remain part of the shared billing record.',paymentTable(d.payments))}${panel('Field work','Installation evidence is separate from paid access.',workTable(d.orders))}`;
  }
  function invoiceTable(invoices,includeCustomer=true) {
    return table(['Invoice',...(includeCustomer?['Customer']:[]),'Due','Amount','Balance','Status',''],filtered(invoices).map(i=>[
      `<strong>${escape(i.reference)}</strong><small>${escape(i.id.slice(0,8))}</small>`,...(includeCustomer?[`<button class="text-button" data-action="customer" data-id="${escape(i.customer_id)}">${escape(customerName(i.customer_id))}</button>`]:[]),escape(date(i.due_date)),`<span class="money">${money(i.amount_centavos)}</span>`,`<span class="money">${money(i.amount_centavos-i.paid_centavos)}</span>`,badge(i.paid_centavos>=i.amount_centavos?'Paid':i.paid_centavos?'Partial':'Unpaid',i.paid_centavos>=i.amount_centavos?'good':'warn'),(i.paid_centavos<i.amount_centavos && permission('finance')?button('Record payment','pay',i.id,'strong'):'')+button('Print invoice','print-invoice',i.id)
    ]),'No invoices yet.');
  }
  function paymentTable(rows) { return table(['Receipt','Method','Amount','Recorded'],filtered(rows).map(p=>[escape(p.reference),escape(String(p.method).toUpperCase()),`<span class="money">${money(p.amount_centavos)}</span>`,escape(when(p.created_at))]),'No payments recorded.'); }
  function billsEndpoint(document=false){return endpoint('billing-workspace?'+new URLSearchParams({tab:state.billingTab,page:state.billingPage,q:state.search,status:state.billingStatus,period:state.billingPeriod,...(document?{document:'1'}:{})}),state.branch);}
  async function loadBills(){
    if(state.view!=='billing'||state.tool)return;
    const request=++state.billingRequest,branch=state.branch,token=state.token,intent=state.navigation;
    state.bills={loading:true,summary:state.bills?.summary};render();
    try{const data=await api(billsEndpoint(),undefined,token);if(request!==state.billingRequest||branch!==state.branch||token!==state.token||intent!==state.navigation||state.view!=='billing'||state.tool)return;state.bills=data;state.billingPage=data.page;render();}
    catch(error){if(request===state.billingRequest&&branch===state.branch&&token===state.token&&intent===state.navigation){if(error.status===403){accessDenied('Your billing access changed. Reload your permitted branches.');return;}state.bills={error:error.message};render();}}
  }
  async function billingAction(action,id,element){
    if(action==='billing-tab'){if(!['collect','invoices','payments'].includes(id))return;state.billingTab=id;state.billingStatus='all';state.billingPage=0;await loadBills();document.querySelector('[data-action="billing-tab"][data-id="'+id+'"]')?.focus({preventScroll:true});return;}
    if(action==='billing-page'){state.billingPage=Number(id);await loadBills();return;}
    if(action==='billing-retry'){await loadBills();return;}
    if(!permission('finance')||state.bills?.loading||state.loading||state.dialog)return;
    const branch=state.branch,token=state.token,intent=state.navigation,epoch=state.dialogEpoch;const request=++state.clientActionRequest;element.disabled=true;
    try{const r=action==='billing-pay-client'?await api(endpoint('customer-payable?customer='+encodeURIComponent(id),branch),undefined,token):await api(endpoint('invoice-document?invoice='+encodeURIComponent(id),branch),undefined,token);if(branch!==state.branch||token!==state.token||intent!==state.navigation||epoch!==state.dialogEpoch||request!==state.clientActionRequest)return;const record=action==='billing-pay-client'?r:{...r.invoice,customer_name:r.customer.name};if(record.amount_centavos<=record.paid_centavos){notice('This invoice is already paid. The list has been refreshed.');await loadBills();return;}openForm('payment',record);}catch(error){if(branch===state.branch&&token===state.token&&intent===state.navigation)notice(error.message,true);}finally{if(element.isConnected)element.disabled=false;}
  }
  function billing(){
    const d=state.bills,sum=d?.summary,labels={collect:'To collect',invoices:'Invoices',payments:'Payments'},tones={overdue:'bad',due:'warn',upcoming:'',paid:'good'},statusLabels={overdue:'Overdue',due:'Due today',upcoming:'Upcoming',paid:'Paid'};
    const metrics='<div class="metrics billing-metrics">'+metric('Unpaid balance',sum?money(sum.outstanding_centavos):'—','All unpaid bills','billing')+metric('Overdue',sum?money(sum.overdue_centavos):'—','Due before today','clock')+metric('Collected this month',sum?money(sum.received_month_centavos):'—','Confirmed receipts','money')+'</div><p class="billing-totals-note">Branch totals. The list below follows your filters.</p>';
    const tabs='<nav class="billing-tabs" aria-label="Billing records">'+Object.entries(labels).map(([key,label])=>'<button type="button" data-action="billing-tab" data-id="'+key+'" aria-pressed="'+(state.billingTab===key)+'">'+label+'</button>').join('')+'</nav>';
    const statuses=state.billingTab==='invoices'?[['all','All bills'],['unpaid','Unpaid'],['overdue','Overdue'],['paid','Paid']]:[['all','All unpaid'],['overdue','Overdue']];
    const controls='<div class="billing-controls">'+(state.billingTab!=='payments'?'<label><span>Bill status</span><select aria-label="Bill status" id="billingStatus" data-billing-filter="status">'+statuses.map(([key,label])=>'<option value="'+key+'"'+(key===state.billingStatus?' selected':'')+'>'+label+'</option>').join('')+'</select></label>':'')+(state.billingTab!=='collect'?'<label><span>Period</span><select aria-label="Period" id="billingPeriod" data-billing-filter="period"><option value="all"'+(state.billingPeriod==='all'?' selected':'')+'>All dates</option><option value="month"'+(state.billingPeriod==='month'?' selected':'')+'>This month</option></select></label>':'')+'<span>'+escape(d?.total===undefined?'Loading…':d.total+' '+(state.billingTab==='collect'?(d.total===1?'client':'clients'):state.billingTab==='invoices'?(d.total===1?'bill':'bills'):(d.total===1?'receipt':'receipts')))+'</span></div>';
    let body;
    if(d?.error)body=empty('Billing could not load',d.error,button('Try again','billing-retry'));
    else if(!d||d.loading)body='<div class="billing-loading" role="status">Loading '+labels[state.billingTab].toLowerCase()+'…</div>';
    else if(!d.rows.length)body=empty(state.billingTab==='collect'?(state.search||state.billingStatus!=='all'?'No matching unpaid bills':'No unpaid bills'):state.billingTab==='invoices'?'No matching invoices':'No matching payments',state.billingTab==='collect'?'Open Invoices to review paid and earlier bills.':'Change the search, status or period to see other records.',state.billingTab==='collect'?button('View invoices','billing-tab','invoices'):'');
    else{
      const rows=d.rows.map(r=>{
        const name='<button type="button" class="text-button" data-action="customer" data-id="'+escape(r.customer_id)+'">'+escape(r.name)+'</button>';
        if(state.billingTab==='collect')return [name+'<small>'+escape(date(r.due_date))+' · '+Number(r.invoice_count)+' bill'+(Number(r.invoice_count)===1?'':'s')+'</small>'+badge(statusLabels[r.status],tones[r.status])+(r.archived_at?'<small>Removed client · retained balance</small>':''),'<strong class="money">'+money(r.balance_centavos)+'</strong>',(permission('finance')?button('Pay','billing-pay-client',r.customer_id,'strong'):'')+button('SOA','customer-statement',r.customer_id)];
        if(state.billingTab==='invoices')return [name+'<small>'+escape(r.reference)+' · Due '+escape(date(r.due_date))+'</small>',badge(statusLabels[r.status],tones[r.status])+'<strong class="money">'+money(r.amount_centavos-r.paid_centavos)+'</strong><small>Total '+money(r.amount_centavos)+'</small>',(permission('finance')&&r.paid_centavos<r.amount_centavos?button('Pay','billing-pay-invoice',r.id,'strong'):'')+button('Print','print-invoice',r.id)];
        return [name+'<small>'+escape(r.reference)+'</small><small>'+escape(r.invoice_reference)+'</small>','<strong class="money">'+money(r.amount_centavos)+'</strong>',escape(date(r.created_at))+'<small>'+escape(({cash:'Cash',bank:'Bank transfer',gcash:'GCash',maya:'Maya'})[r.method]||r.method)+'</small>'];
      });
      const columns=state.billingTab==='collect'?['Client / due','Unpaid balance','Actions']:state.billingTab==='invoices'?['Client / bill','Balance','Actions']:['Client / receipt','Amount','Date / method'];
      body='<div class="billing-table">'+table(columns,rows)+'</div><div class="directory-pager">'+directoryButton('Previous','billing-page',Math.max(0,d.page-1),d.page===0)+'<span>Page '+(d.page+1)+' of '+Math.max(1,Math.ceil(d.total/d.size))+'</span>'+directoryButton('Next','billing-page',d.page+1,(d.page+1)*d.size>=d.total)+'</div>';
    }
    return metrics+panel(labels[state.billingTab],state.billingTab==='collect'?'Select Pay to record funds against the oldest unpaid invoice.':state.billingTab==='invoices'?'All bills, including paid and earlier invoices.':'Confirmed payments already recorded for this branch.',tabs+controls+body,'<button type="button" class="table-button" data-action="billing-policy" aria-label="Policy & settings">'+icon('settings')+'Policy & settings</button>');
  }
  function sharedSubscriberNetwork(){
    const d=state.extra['subscriber-network'],title='Shared subscriber network',intro='PPPoE and IPoE use the same settings in Vendo and ERP.';
    if(d?.unavailable)return panel(title,intro,'<div class="panel-body note">'+escape(d.error)+' Use Refresh to try again.</div>');
    if(!d||d.branch_id!==state.branch)return panel(title,intro,'<div class="panel-body note">Loading shared subscriber settings…</div>');
    if(!d.available)return panel(title,'Branch gateway','<div class="panel-body note">This branch is served by another gateway. This server’s subscriber VLAN settings are not shown for that branch.</div>');
    if(!d.configured)return panel(title,intro,'<div class="panel-body note">The shared subscriber server is not configured yet.</div>');
    const c=d.config,o=d.observation,current=o.fresh&&fresh(o.sampled_at,20000),matches=current&&o.matches_desired,label=!current?'Status delayed':o.current_config===false?'Applying':matches?(c.enabled?'Applied':'Disabled'):o.state==='failed'?'Failed':o.state==='not_installed'?'Engine not installed':'Applying';
    const fields=[['VLAN',c.vlan_id],['Interface',d.interface||'Not selected'],['Subnet / gateway',c.subnet+' · '+c.gateway],['Shared address pool',c.pool_start+' – '+c.pool_end]];
    return '<div class="shared-subscriber-panel">'+panel(title,intro,'<div class="panel-body"><dl class="key-values shared-subscriber-values">'+fields.map(([k,v])=>'<div><dt>'+escape(k)+'</dt><dd>'+escape(v)+'</dd></div>').join('')+'</dl><p class="note section-gap">This server · '+escape(d.gateway.name)+' · Observed '+escape(when(o.sampled_at))+'. Reports are cached.</p></div>'+table(['Protocol','Server','Vendo accounts','ERP linked'],['pppoe','ipoe'].map(kind=>[escape(kind==='pppoe'?'PPPoE':'IPoE'),badge(c.enabled&&c[kind]?'Enabled':'Disabled',c.enabled&&c[kind]?'good':''),escape(d.accounts.native[kind]),escape(d.accounts.erp_linked[kind])]))+(d.capacity?'<p class="panel-body note">Pool addresses: '+Number(d.capacity.addresses).toLocaleString('en-PH')+' · Maximum accounts: '+Number(d.capacity.account_limit).toLocaleString('en-PH')+' · PPPoE session limit: '+Number(d.capacity.pppoe_session_limit).toLocaleString('en-PH')+'</p>':'')+'<p class="panel-body note">ERP-linked accounts use this shared pool and subscriber service. Changes to Vendo subscriber settings appear here after refresh. Account counts do not indicate online sessions.</p>',badge(label,matches&&c.enabled?'good':label==='Failed'?'bad':'warn'))+'</div>';
  }
  function mikrotikWorkspace() {
    return '<div class="settings-grid">'+panel('MikroTik PPPoE integration','One customer record controls the subscription and router account.','<div class="panel-body"><p class="note">Use a separate RouterOS v7 gateway. Connect its private HTTPS management address, then check the observed router identity and PPPoE server before approving changes.</p><div class="actions section-gap">'+(permission('manage')?button('Manage MikroTik routers','routeros','','strong'):'<p class="note">A company administrator manages router connections.</p>')+toolLink('setup','Gateway records')+'</div></div>')+panel('From signup to active service','Complete the router setup once, then follow the normal customer workflow.','<div class="panel-body"><ol class="integration-steps"><li>Choose the router gateway and an existing PPPoE profile.</li><li>Run the read-only probe and approve the router identity and enforcement checks.</li><li>Add a client, choose a plan, and generate or enter the PPPoE account. Enter an unused private IPv4 from the router subscriber range.</li><li>Complete installation. Billing follows the saved prepaid or postpaid policy.</li><li>Confirmed payment permits activation. Overdue policy suspends the managed account; paid validity permits reconnection after verified router readback.</li></ol><p class="note section-gap">The router owns its PPPoE subscriber interface and address routing. Keep subscriber addresses outside the Vendo customer and management networks. RADIUS roaming has separate settings.</p></div>')+'</div>';
  }
  function network() {
    const d=state.data,olt=state.extra.olt,tr=state.extra.tr069;
    return panel('Serving gateways','A current report is evidence from the gateway, not an individual customer session.',table(['Gateway','Report','Subscribers','Last seen'],filtered(d.gateways).map(g=>[escape(g.name)+`<small>${g.local_node?'This server':'Branch gateway'}</small>`,badge(g.revoked?'Revoked':fresh(g.last_seen_at)?'Current':'Delayed / unknown',g.revoked?'bad':fresh(g.last_seen_at)?'good':'warn'),escape(fresh(g.telemetry?.subscriber_sampled_at)?g.telemetry?.active_subscribers ?? 'Unknown':'Unknown'),escape(when(g.last_seen_at))])),toolLink('setup','Manage gateways'))+
      panel('OLT monitoring','Read-only observations from qualified device profiles.',!olt?'<div class="panel-body note">Loading OLT reports…</div>':olt.unavailable?empty('OLT reports unavailable',olt.error):table(['OLT / model','Address','Monitoring','ONU inventory'],filtered(olt.devices || []).map(v=>[escape(v.name)+`<small>${escape(v.model || 'Model not set')}</small>`,escape(v.management_ip),badge(v.monitor?.stale?'Stale report':v.monitor?.status || v.inventory?.state || 'Unknown',!v.monitor?.stale && v.monitor?.status==='ok'?'good':'')+`<small>${escape(when(v.monitor?.last_success_at || v.monitor?.sampled_at))}</small>`,escape(v.inventory?.onu_count ?? v.onu_count ?? 'Not reported')])))+
      panel('TR-069 devices','Device identity and last inform are reported by the ACS.',!tr?'<div class="panel-body note">Loading ACS reports…</div>':tr.unavailable?empty('ACS reports unavailable',tr.error):`<div class="panel-body"><dl class="key-values"><div><dt>ACS collector</dt><dd>${badge(tr.runtime?.state || 'Unknown',tr.runtime?.state==='ready'?'good':'')}</dd></div><div><dt>Last successful collection</dt><dd>${escape(when(tr.runtime?.last_success_at))}</dd></div>${tr.local_acs?`<div class="full-width"><dt>Device enrollment URL</dt><dd>${escape(tr.local_acs.cwmp_url)}</dd></div>`:''}</dl></div>${table(['Device','Serial','Last inform','Assignment'],filtered(tr.devices || []).map(v=>[escape(v.identity?.model || v.model || 'ONU')+`<small>${escape(v.identity?.manufacturer || '')}</small>`,escape(v.identity?.serial || 'Unknown'),escape(when(v.last_inform)),badge(v.service_id?'Linked to service':'Needs assignment',v.service_id?'good':'warn')]),'No enrolled TR-069 devices.')}`,toolLink('tr069','Device controls'))+'<div class="shared-subscriber-block">'+sharedSubscriberNetwork()+'</div>';
  }
  function workTable(rows) { return table(['Work order','Customer','Technician','State',''],filtered(rows).map(o=>[
    `<strong>${escape(o.title)}</strong><small>${escape(o.kind)} · ${escape(o.scheduled_at?when(o.scheduled_at):'Unscheduled')}</small>`,o.customer_id?`<button class="text-button" data-action="customer" data-id="${escape(o.customer_id)}">${escape(customerName(o.customer_id))}</button>`:'—',escape(o.assigned_to || 'Unassigned'),badge(o.state.replaceAll('_',' '),o.state==='completed'?'good':o.state==='cancelled'?'bad':'warn'),permission('field_work')?o.state==='open'?button('Start','start-work',o.id,'strong'):o.state==='in_progress'?button('Complete','complete-work',o.id,'strong'):'':''
  ]),'No work orders yet.'); }
  function operations() {
    const work=state.data.work,inventory=state.extra.inventory,tickets=state.extra.tickets;
    return `<div class="metrics">${metric('Open jobs',work.summary?.open || 0,'Waiting for field work','operations')}${metric('In progress',work.summary?.in_progress || 0,'Assigned work underway','clock')}${metric('Completed',work.summary?.completed || 0,'Recorded technician evidence','overview')}${metric('Overdue jobs',work.summary?.overdue || 0,'Check appointments and assignments','clock')}</div>${panel('Installation & service work','Start the job, then record the required completion evidence.',workTable(work.orders || []))}${panel('Support requests','Customer issues and service follow-ups.',!tickets?'<div class="panel-body note">Loading support records…</div>':tickets.unavailable?empty('Support records unavailable',tickets.error):table(['Subject','Customer','Priority','State'],filtered(tickets.tickets || []).map(v=>[escape(v.subject),escape(v.customer_name || customerName(v.customer_id)),escape(v.priority),badge(v.state.replaceAll('_',' '),v.state==='resolved'?'good':'')])),toolLink('support','Support tools'))}${panel('Stock overview','Recorded stock and material movements for this branch.',!inventory?'<div class="panel-body note">Loading inventory…</div>':inventory.unavailable?empty('Inventory unavailable',inventory.error):table(['Item','SKU','Unit','Available'],filtered(inventory.items || []).slice(0,10).map(v=>[escape(v.name),escape(v.sku),escape(v.unit),escape(v.available ?? 'See stock ledger')])),toolLink('inventory','Manage inventory'))}`;
  }
  function reports() {
    const d=state.data,received=d.payments.reduce((sum,p)=>sum+p.amount_centavos,0),billed=d.invoices.reduce((sum,p)=>sum+p.amount_centavos,0);
    return `<div class="metrics">${metric('Invoice balance',money(d.totals?.outstanding_centavos),'All branch invoices','billing')}${metric('Overdue balance',money(d.totals?.overdue_centavos),'All overdue branch invoices','clock')}${metric('Billed in list',money(billed),'Latest invoice records, up to 1,000','reports')}${metric('Received in list',money(received),'Latest payment records, up to 1,000','money')}</div>${panel('Branch financial records','Exports use the records currently loaded for this branch.',`<div class="panel-body"><p class="note">Invoice balances above use the server’s branch totals. Listed invoice and receipt sums cover the latest 1,000 records and are not lifetime totals.</p><div class="actions section-gap">${button('Print report','document-report','summary','strong')}</div><details class="workspace-disclosure" data-workspace-section="report-registers"><summary>Other reports and exports</summary><div class="actions">${button('Print invoices','document-report','invoices')+button('Print receipts','document-report','receipts')+button('Print balances','document-report','balances')+button('Print journal','document-report','journal')+button('Print all financial reports','document-report','all')+button('Export invoices','export-invoices')+button('Export receipts','export-payments')}</div></details></div>`)}${panel('Service delivery','Confirmed gateway application is separate from an ONU or internet test.',table(['Customer','Service','Current evidence',''],filtered(d.operations.services || []).map(s=>[escape(s.customer_name),escape(s.service_name),accessStatus(s.service_id),button('Open customer','customer',s.customer_id)])))}${panel('Recent audit trail','Branch-scoped actions from the central record.',`<div class="panel-body">${activity()}</div>`)}`;
  }
  function paymentAccessWorkspace(){
    const data=state.paymentAccess||{},p=data.profile||{},ready=data.runtime?.state==='applied'&&!data.runtime?.stale,editable=state.user?.role==='owner'&&data.permissions?.manage;
    const identity=panel('Non-payment access','Keep billing-suspended customers connected to their account.',
      '<div class="panel-body"><dl class="key-values payment-access-summary"><div><dt>Status</dt><dd>'+badge(p.enabled?(ready?'Portal worker ready':'Saved · awaiting gateway'):'Not enabled',p.enabled&&ready?'good':'')+'</dd></div><div><dt>Customer portal</dt><dd>'+(data.portal_url?'<a href="'+escape(data.portal_url)+'" target="_blank" rel="noopener noreferrer">'+escape(data.portal_url)+'</a>':'Choose a stable private server address')+'</dd></div><div><dt>Payment destinations</dt><dd>'+Number(p.allowed_hosts?.length||0)+' exact hosts</dd></div><div><dt>Access limit</dt><dd>Payment portal only · 512 / 256 kbps</dd></div></dl><p class="note">Administrator holds, removed clients and closed services remain blocked. Payment access does not add paid time or enable general internet.</p></div>',editable?button('Edit non-payment access','payment-access-edit'):'');
    const steps=panel('From overdue to reconnected','Payment confirmation controls the next step.',
      '<div class="panel-body"><ol class="integration-steps"><li>Enable this branch’s payment access and use the server’s private customer-only portal address.</li><li>Configure the online payment gateway and exact checkout, wallet and public return hosts. The public HTTPS return must serve customer pages only. Test the provider flow before live use.</li><li>Customers sign in, choose an invoice and pay securely. Verified payment updates billing automatically; the gateway confirms restored service.</li></ol><div class="actions section-gap">'+toolLink('payments','Payment gateway settings')+'</div><p class="note section-gap">Native PPPoE and IPoE use a restricted connection. MikroTik requires a separately reviewed restricted profile and firewall. A partial payment or an unconfirmed checkout does not restore full access.</p></div>');
    return '<div class="content-grid">'+identity+steps+'</div>';
  }
  function billingPolicy(){
    const d=state.data,a=d.billing.automation||{},access=d.billing.access_automation||{},canEdit=permission('finance');
    const plans=filtered(d.plans).map(p=>[
      (canEdit?'<button type="button" class="text-button" data-action="edit-plan" data-id="'+escape(p.id)+'" aria-label="Edit service plan '+escape(p.name)+'">'+escape(p.name)+'</button>':'<strong>'+escape(p.name)+'</strong>')+'<small>'+money(p.monthly_centavos)+' / month</small>'+((d.billing.policy_change_summary||[]).find(v=>v.plan_id===p.id)?.pending_services?'<small>'+Number(d.billing.policy_change_summary.find(v=>v.plan_id===p.id).pending_services)+' services · next cycle</small>':'')+(!p.enabled?badge('Archived'):'') ,
      badge(p.billing_mode==='postpaid'?'Postpaid':'Prepaid',p.billing_mode==='postpaid'?'blue':'')+'<small>'+(p.billing_mode==='postpaid'?'Invoice after each month. '+(Number(p.payment_terms_days||0)?Number(p.payment_terms_days)+' days to pay.':'Due on invoice day.'):'Pay before the service month.')+'</small>',
      '<strong>'+Number(p.grace_days||0)+' days</strong>',
      canEdit?button('Edit policy','edit-plan-policy',p.id):'<span class="note">View only</span>'
    ]);
    const planPanel=panel('Plan billing policies','Edit policy for payment terms. Select a plan name for price or speed. Apply to existing billed clients when their next unbilled cycle starts.','<div class="policy-plans">'+table(['Plan / monthly fee','Payment policy','Grace',''],plans,'No service plans found.')+'</div>',canEdit?'<span class="actions">'+button('Add plan','new-plan','','strong')+'</span>':'');
    const rules='<dl class="policy-rules"><div><dt>Billing cycle</dt><dd>Monthly<small>Automatic billing follows the installation date.</small></dd></div><div><dt>Billing starts</dt><dd>After installation<small>New client agreements start when installation is completed.</small></dd></div><div><dt>Overdue service</dt><dd>'+escape(access.automatic_disconnect?'Automatic suspension':'Not enabled')+'<small>After the payment deadline and saved grace period.</small></dd></div><div><dt>Confirmed payment</dt><dd>'+escape(access.automatic_reconnect?'Automatic access review':'Not enabled')+'<small>Eligible service reconnects; administrator holds stay in effect.</small></dd></div></dl><p class="note policy-footnote">Prepaid needs the first payment before service. Its grace period applies after a paid term ends. Postpaid accepts payment through its due date. Billing dates use Manila time.</p>';
    const legacy='<details class="policy-legacy"><summary>Installations without a saved agreement</summary><div class="policy-legacy-body"><p>New client agreements already start billing automatically after installation. This default is used only when an installation has no automatic billing agreement.</p><div class="policy-default-line"><span>Current default</span>'+badge(a.enabled?'Start automatically':'Manual enrollment',a.enabled?'good':'')+(canEdit?button('Edit installation default','billing-automation'):'')+'</div></div></details>';
    const advanced='<details class="policy-advanced"><summary>Advanced tools</summary><div class="actions section-gap">'+toolLink('recurring','Subscriber policy overrides')+toolLink('payments','Online payment gateway')+toolLink('payment-access','Non-payment portal')+(permission('finance')?button('Company sales tax','sales-tax')+button('Billing reminders','billing-reminders'):'')+toolLink('billing-workspace','Imported workspace (advanced)')+'</div><p class="note section-gap">Use subscriber overrides to review an existing service. Plan edits apply to new agreements.</p></details>';
    return '<div class="billing-policy-page">'+planPanel+panel('Automatic billing & access','Rules used by the current billing engine.','<div class="panel-body">'+rules+legacy+advanced+'</div>')+'</div>';
  }
  function companyWorkspace() {
    const d=state.companyProfile,p=d?.profile;if(!p)return empty('Company details unavailable','Use Refresh to load the current company profile.');
    const rows=[['Display name',p.display_name],['Legal name',p.legal_name],['Address',p.address],['Phone',p.phone],['Email',p.email],['Website',p.website]].map(([label,value])=>'<div><dt>'+escape(label)+'</dt><dd>'+escape(value||'Not set')+'</dd></div>').join('');
    return panel('Company identity','Shared by every branch in this company.','<div class="panel-body"><dl class="key-values">'+rows+'</dl><p class="note section-gap">'+(d.configured?'Saved revision '+Number(p.revision)+' · Updated '+escape(when(p.updated_at)):'These defaults come from existing settings. Save the company profile to manage them here.')+'</p><p class="note section-gap">Printed headers use the current company details. Previously issued tax, invoice and payroll records retain their saved financial information.</p></div>',d.permissions?.manage&&state.user?.role==='owner'?button('Edit company details','company-edit','','strong'):'<span class="badge">View only</span>');
  }
  function settings() {
    const roles={owner:'Company owner',admin:'Administrator',cashier:'Cashier',technician:'Technician',viewer:'Read only'};
    return '<div class="settings-grid">'+panel('Company details','Name, contact details and the identity used on printed documents.','<div class="panel-body"><p class="note">One company profile is shared across branches.</p><div class="actions section-gap">'+toolLink('company','Open company details')+(permission('manage')?button('Company setup checklist','company-setup'):'')+'</div></div>')+panel('Branches & access','Choose who can manage each branch. Staff employment and payroll are in Business.','<div class="panel-body">'+toolLink('branches','Manage branches & access')+'<dl class="key-values section-gap"><div><dt>Current branch</dt><dd>'+escape(state.branches.find(b=>b.id===state.branch)?.name)+'</dd></div><div><dt>Your access</dt><dd>'+escape(roles[state.user.role]||state.user.role)+'</dd></div></dl></div>')+panel('Find the right module','Each setting has one primary home.','<div class="panel-body"><dl class="key-values"><div><dt>Plans and collection policy</dt><dd>'+toolLink('policy','Open Policy & settings')+'</dd></div><div><dt>Gateways, MikroTik and RADIUS</dt><dd>'+toolLink('gateways','Open Network settings')+'</dd></div><div><dt>Purchasing, accounts and payroll</dt><dd>'+button('Open Business','view','business')+'</dd></div></dl></div>')+'</div>';
  }
  function limitNote() { return '<p class="limit-note">Lists show up to 1,000 recent branch records. Open a customer for its own invoice and receipt history.</p>'; }
  function render() {
    const disclosures=new Map([...$('erpBasicView').querySelectorAll('details[data-workspace-section]')].map(el=>[el.dataset.workspaceSection,el.open]));
    $('erpApp').dataset.view=state.view;$('erpMain').dataset.view=state.view;
    if(!state.data) return;
    renderWorkspaceChrome();
    document.querySelectorAll('#erpNav [data-view]').forEach(v=>v.setAttribute('aria-current',v.dataset.view===state.view?'page':'false'));
    document.body.classList.toggle('simple-billing',state.view==='billing'&&!state.tool);document.body.classList.toggle('billing-policy-mode',state.tool==='policy');
    const sections=Object.keys(tools).filter(key=>tools[key].parent===state.view&&(!tools[key].contextOnly||key===state.tool));$('ispModuleTabs').hidden=!sections.length;$('ispModuleTabs').innerHTML=`<button type="button" data-tool="" aria-current="${state.tool?'false':'page'}">Overview</button>`+sections.map(key=>`<button type="button" data-tool="${key}" aria-current="${key===state.tool?'page':'false'}">${escape(tools[key].label)}</button>`).join('');
    if(state.tool==='policy'){$('ispModuleTabs').hidden=false;$('ispModuleTabs').innerHTML='<button type="button" data-tool="">← Back to Billing</button>'; }
    if(state.view==='business'){$('ispModuleTabs').hidden=true;$('erpBasicView').hidden=true;$('ispToolsHost').hidden=true;renderBusiness();$('erpMain').setAttribute('aria-busy','false');if(lastVisibleNav!=='business'){lastVisibleNav='business';requestAnimationFrame(()=>{if(state.view!=='business')return;const nav=$('erpNav'),selected=nav.querySelector('[data-view=business]'),a=nav.getBoundingClientRect(),b=selected.getBoundingClientRect();if(b.left<a.left)nav.scrollLeft-=a.left-b.left;else if(b.right>a.right)nav.scrollLeft+=b.right-a.right;});}return;}$('ispBusinessHost').hidden=true;
    const policyView=state.tool==='policy',routerView=state.tool==='routeros',companyView=state.tool==='company',paymentAccessView=state.tool==='payment-access',nativeView=policyView||routerView||companyView||paymentAccessView;$('erpBasicView').hidden=!!state.tool&&!nativeView;$('ispToolsHost').hidden=!state.tool||nativeView;if(nativeView){if(toolsController||$('importedBillingFrame'))dropTools();$('erpBasicView').innerHTML=paymentAccessView?paymentAccessWorkspace():companyView?companyWorkspace():routerView?mikrotikWorkspace():billingPolicy();}else if(state.tool){renderTools();$('ispToolsHost').hidden=false;}else $('erpBasicView').innerHTML=({overview,customers,billing,network,operations,reports,settings})[state.view]();
    for(const el of $('erpBasicView').querySelectorAll('details[data-workspace-section]'))if(disclosures.has(el.dataset.workspaceSection))el.open=disclosures.get(el.dataset.workspaceSection);
    $('erpMain').setAttribute('aria-busy',state.loading||state.view==='billing'&&!state.tool&&state.bills?.loading?'true':'false');
    const navKey=state.view+'/'+state.tool;if(navKey!==lastVisibleNav){lastVisibleNav=navKey;requestAnimationFrame(()=>{if(navKey!==state.view+'/'+state.tool)return;for(const id of ['erpNav','ispModuleTabs']){const nav=$(id),selected=nav.querySelector('[aria-current="page"]');if(!selected||nav.hidden)continue;const outer=nav.getBoundingClientRect(),inner=selected.getBoundingClientRect();if(inner.left<outer.left)nav.scrollLeft-=outer.left-inner.left;else if(inner.right>outer.right)nav.scrollLeft+=inner.right-outer.right;}});}
  }
  const options = (rows,label='name') => rows.map(v=>`<option value="${escape(v.id ?? v.value)}">${escape(v[label] ?? v.label)}</option>`).join('');
  function field(name,label,type='text',value='',extra='',note='') {
    const input=type==='textarea'?`<textarea aria-label="${escape(label)}" name="${name}" ${extra}>${escape(value)}</textarea>`:type==='select'?`<select aria-label="${escape(label)}" name="${name}" ${extra}>${value}</select>`:`<input aria-label="${escape(label)}" name="${name}" type="${type}" value="${escape(value)}" ${extra}>`;
    return `<label ${type==='textarea'?'class="full-width"':''}>${escape(label)}${input}${note?`<small>${escape(note)}</small>`:''}</label>`;
  }
  function openForm(type,record={}) {
    if(!state.data) return; closeDialog();
    const context={type,record:structuredClone(record),branch:state.branch,token:state.token,request_id:uuid(),navigation:state.navigation,planQuotes:structuredClone(state.data.plans),workSteps:structuredClone(state.data.work.checklist_steps || []),automationRevision:state.data.billing.automation?.revision||0}; state.dialog=context;
    let title='',submit='',intro='',fields=''; const d=state.data;
    if(type==='connection' || type==='add-service') {
      if(!permission('finance')) return;
      const plans=d.plans.filter(v=>v.enabled),gateways=d.gateways.filter(v=>!v.revoked);
      if(!plans.length || !gateways.length) { state.dialog=null; notice(!plans.length?'Add your first available service plan, then create the connection.':'Assign a serving gateway in VendoOS ISP setup before creating a connection.',true); navigate(!plans.length?'settings':'network'); return; }
      title=type==='connection'?'Add client':'Add service';submit=type==='connection'?'Done':'Create service';intro=type==='connection'?'Client → Plan & billing → Account → Done. Monthly billing starts automatically after installation.':'The new service uses this client’s existing account.';
      const assignees=d.work.assignees || [],staff=assignees.map(v=>`<option value="${escape(v.username)}">${escape(v.username)}</option>`).join('');
      const planFields=field('plan_id','Service plan','select',options(plans),'required')+field('gateway_id','Serving gateway','select',options(gateways),'required')+'<div class="form-quote full-width" id="erpPlanQuote"></div>';
      if(type==='connection'){
        context.accountSetup=true;
        fields='<fieldset class="signup-section full-width"><legend><b>1</b> Client</legend><div class="signup-fields">'+field('name','Customer name','text','','required maxlength="120" autocomplete="name"')+field('phone','Phone','tel','','maxlength="60" autocomplete="tel"')+field('address','Installation address','textarea','','required maxlength="500"')+'</div></fieldset>'+
          '<fieldset class="signup-section full-width"><legend><b>2</b> Plan & billing</legend><div class="signup-fields">'+planFields+field('client_billing_mode','Billing type','select','<option value="prepaid">Prepaid · pay before service</option><option value="postpaid">Postpaid · bill after service</option>')+field('client_billing_policy','Billing policy','select','<option value="plan">Every month · use plan policy</option><option value="custom">Every month · custom payment terms</option>')+'<div id="erpClientTerms" class="signup-fields full-width" hidden>'+field('client_payment_days','Days to pay after invoice','number',7,'min="0" max="31" step="1"')+field('client_grace_days','Grace days before suspension','number',0,'min="0" max="31" step="1"')+'</div><p class="note full-width">Future invoices, overdue cutoff and payment reconnection run automatically. Confirm payments only after funds are received.</p></div></fieldset>'+
          '<fieldset class="signup-section full-width"><legend><b>3</b> Subscriber account</legend><div class="signup-fields"><div id="erpPppoeSetup" class="full-width">'+field('account_mode','PPPoE account','select','<option value="generate">Generate automatically</option><option value="manual">Enter manually</option>')+'<p id="erpGeneratedHint" class="note section-gap">Done creates a unique username and secure password. Open Access details to configure the router.</p><div id="erpManualAccount" class="signup-fields section-gap" hidden>'+field('subscriber_username','PPPoE username','text','','maxlength="64" autocomplete="off"')+field('subscriber_password','PPPoE password','password','','minlength="8" maxlength="128" autocomplete="new-password"')+'</div></div><div id="erpRouterIp" class="full-width" hidden>'+field('subscriber_ip_address','Assigned private IPv4','text','','maxlength="15" inputmode="decimal" autocomplete="off"','Required for MikroTik PPPoE. Use an unused address from its subscriber range, outside the Vendo and management networks.')+'</div><div id="erpIpoeSetup" class="full-width" hidden>'+field('subscriber_mac','Customer router MAC','text','','maxlength="17" placeholder="aa:bb:cc:dd:ee:ff"')+'</div></div></fieldset>'+
          '<details class="connection-options full-width"><summary>More details (optional)</summary><div class="signup-fields section-gap">'+field('reference','Account reference','text','','maxlength="80"')+field('assigned_to','Installation technician','select','<option value="">Assign later</option>'+staff)+field('notes','Installation instructions','textarea','','maxlength="2000"')+'</div></details>';
      }else fields=planFields;
    } else if(type==='payment-access') {
      if(state.user?.role!=='owner'||!state.paymentAccess?.permissions?.manage){state.dialog=null;return;}title='Non-payment portal settings';submit='Save payment access';intro='Limit billing-suspended customers to their account and approved payment destinations.';
      fields=field('enabled','Payment access','select','<option value="false">Disabled</option><option value="true">Enabled for billing suspension</option>')+field('portal_ipv4','Private customer portal IPv4','text',record.portal_ipv4||state.paymentAccess.suggested_portal_ipv4||'','maxlength="15" inputmode="decimal" autocomplete="off"','Use the server’s stable private address. The customer-only portal uses port 3081.')+field('allowed_hosts','Approved payment hostnames','textarea',(record.allowed_hosts||[]).join('\n'),'maxlength="8128" spellcheck="false"','One exact hostname per line. Include the verified checkout, wallet and public return hosts. URLs and wildcards are not allowed.')+'<p class="note full-width">Paid validity stays unchanged. Manual holds remain blocked. Payment gateway configuration is separate.</p>';
    } else if(type==='company-profile') {
      if(state.user?.role!=='owner'||!state.companyProfile?.permissions?.manage){state.dialog=null;return;}title='Edit company details';submit='Save company details';intro='Updates the shared company identity for all branches and printed headers.';
      fields=field('display_name','Company display name','text',record.display_name||'','required maxlength="160"')+field('legal_name','Legal company name','text',record.legal_name||'','maxlength="200"')+field('address','Company address','textarea',record.address||'','maxlength="500"')+field('phone','Company phone','tel',record.phone||'','maxlength="60"')+field('email','Company email','email',record.email||'','maxlength="254"')+field('website','Company website','url',record.website||'','maxlength="300"')+field('logo_url','Company logo','select','<option value="">No logo</option>'+((state.companyProfile.logo_options||[]).map(v=>'<option value="'+escape(v.url)+'" '+(v.url===record.logo_url?'selected':'')+'>'+escape(v.label)+'</option>').join('')),'','Choose an existing local company logo.');
    } else if(type==='plan') {
      if(!permission('finance')) return; title=record.id?'Edit service plan':'Add service plan';submit='Save plan'; intro='Price, speed and billing option apply to new agreements. Existing services keep their terms.';
      fields=field('code','Plan code','text',record.code || '','required maxlength="40"')+field('name','Plan name','text',record.name || '','required maxlength="120"')+field('access_kind','Access method','select','<option value="pppoe">PPPoE</option><option value="ipoe">IPoE</option>')+field('monthly_php','Monthly price (PHP)','text',record.monthly_centavos?String(record.monthly_centavos/100):'','required inputmode="decimal"')+field('download_mbps','Download (Mbps)','number',record.download_kbps?record.download_kbps/1000:'','required min="0.001" step="0.001"')+field('upload_mbps','Upload (Mbps)','number',record.upload_kbps?record.upload_kbps/1000:'','required min="0.001" step="0.001"')+field('billing_mode','Billing option','select','<option value="prepaid">Prepaid · pay before service</option><option value="postpaid">Postpaid · bill after service</option>')+field('payment_terms_days','Days to pay after invoice','number',record.payment_terms_days??7,'required min="0" max="31" step="1"','Postpaid only. Payment is accepted throughout the due date.')+field('grace_days','Grace days before disconnection','number',record.grace_days??0,'required min="0" max="31" step="1"')+(record.id?field('enabled','Availability','select','<option value="true">Available</option><option value="false">Archived</option>'):'');
    } else if(type==='plan-policy') {
      if(!permission('finance')||!record.id){state.dialog=null;return;}title='Edit billing policy';submit='Save policy';intro=record.name+' · '+money(record.monthly_centavos)+' / month. Choose which clients receive these terms.';
      fields=field('billing_mode','Billing type','select','<option value="prepaid">Prepaid · pay before service</option><option value="postpaid">Postpaid · invoice after each month</option>')+field('payment_terms_days','Days to pay after invoice','number',record.payment_terms_days??0,'required min="0" max="31" step="1"')+field('grace_days','Grace period (days)','number',record.grace_days??0,'required min="0" max="31" step="1"')+'<p id="erpPolicyHelp" class="policy-form-help full-width" role="status" aria-live="polite"></p><label class="full-width"><span id="erpPolicyScopeLabel">Apply changes to</span><select aria-labelledby="erpPolicyScopeLabel" name="apply_existing_next_cycle"><option value="false">New agreements only</option><option value="true">Existing billed clients too · next cycle</option></select></label><p class="note full-width">Existing invoices, paid time, price, speed and holds stay unchanged. Applies to enabled billing services on this plan.</p><details class="full-width"><summary>Which clients are included?</summary><p class="note">Includes custom billing terms on this plan. Unenrolled, disabled, closed and removed clients are excluded. Already invoiced periods keep their terms; advance billing may delay the change. Select next cycle again to replace an earlier scheduled change. Otherwise, scheduled changes are kept.</p></details>';
    } else if(type==='document') {title=record.title||'Print preview';submit='Print / Save PDF';intro='Review the document, then print or save it as PDF.';fields=printDocument(record);
    } else if(type==='report-print') {title=record.title;submit='Print / Save PDF';intro='Complete branch records for the selected report.';fields=reportFields(record);
    } else if(type==='statement') { title='Statement of account';submit='Print SOA';intro=record.customer.name;fields=statementFields(record);document.body.dataset.statementPrint='true';
    } else if(type==='remove-client'||type==='restore-client') { title=type==='remove-client'?'Remove client':'Restore client';submit=title;intro=record.name;fields='<p class="dialog-warning full-width">'+(type==='remove-client'?'This hides the client from the active directory and stops managed subscription access and future billing. Invoices and receipts are kept. You can restore the client record later.':'This restores the client record. Service access and billing stay disabled until reviewed.')+'</p>';
    } else if(type==='customer') {
      if(!permission('finance')) return;title='Edit client';submit='Save client';fields=field('name','Customer name','text',record.name,'required maxlength="120"')+field('phone','Phone','tel',record.phone,'maxlength="60"')+field('address','Installation address','textarea',record.address,'maxlength="500"')+field('reference','Account reference','text',record.reference,'maxlength="80"');
    } else if(type==='billing') {
      if(!permission('finance') || !record.plan?.snapshot) return;
      const plan=record.plan.snapshot;title='Set up billing';submit='Start billing'; intro=`${record.name} · ${money(record.monthly_centavos)} per month. ${plan.billing_mode==='postpaid'?'Postpaid: the first invoice follows the service month, with '+Number(plan.payment_terms_days||0)+' days to pay.':'Prepaid: today creates an unpaid invoice; payment is required before service.'} A future start schedules billing.`;
      fields=field('billing_start','Billing begins','date',today(),`required min="${today()}"`)+(record.access_setup?'<p class="note full-width">Using the account selected during signup: <strong>'+escape(record.access_setup.username)+'</strong>.</p>':plan.access_kind==='ipoe'?field('mac','Customer MAC address','text','','required maxlength="17" placeholder="aa:bb:cc:dd:ee:ff"'):field('username','PPPoE username','text','','required maxlength="64" autocomplete="off"')+field('password','PPPoE password','password','','required autocomplete="new-password"'))+field('ip_address','Assigned IPv4','text',record.access_setup?.ip_address||'','maxlength="15"','Required for a MikroTik gateway; a prepared subscriber address is kept.');
    } else if(type==='billing-automation') {
      if(!permission('finance'))return;title='Installation default';submit='Save default';intro='Applies to installations without their own automatic billing agreement. New client agreements still start automatically after installation.';fields=field('enabled','Without a saved billing agreement','select','<option value="true">Automatically after installation</option><option value="false">Enroll manually</option>')+'<p class="note full-width">The saved plan supplies the price and payment terms when billing starts. Existing billing policies and confirmed receipts keep their current values.</p>';
    } else if(type==='credentials') {
      title='Subscriber access details';submit='Done';intro=record.name+' · '+record.access_kind.toUpperCase();fields=field('username','Subscriber login','text',record.username,'readonly autocomplete="off"')+(record.ip_address?field('ip_address','Assigned IPv4','text',record.ip_address,'readonly'):'')+(record.access_kind==='pppoe'?field('password','Subscriber password','text',record.password,'readonly autocomplete="off"'):'')+'<p class="note full-width">Use these details when configuring this customer’s equipment. Viewing is recorded in the audit trail.</p>';
    } else if(type==='payment') {
      if(!permission('finance')) return;const balance=record.amount_centavos-record.paid_centavos;if(balance<=0) return;
      title='Record payment';submit='Record payment';intro=`${record.reference} · ${(record.customer_name||customerName(record.customer_id))} · Remaining balance ${money(balance)}.`;
      fields='<p class="dialog-warning full-width">Record only funds you have verified. This records a receipt; it does not charge GCash, Maya or a bank account.</p>'+field('amount_php','Amount received (PHP)','text',(balance/100).toFixed(2),'required inputmode="decimal"')+field('method','Payment method','select','<option value="cash">Cash</option><option value="bank">Bank transfer</option><option value="gcash">GCash</option><option value="maya">Maya</option>')+field('reference','Receipt / transaction reference','text','','required maxlength="80"')+`<label class="check-label full-width"><input type="checkbox" name="verified" required><span>I verified that these funds were received.</span></label>`;
    } else if(type==='work') {
      if(!permission('field_work')) return;const automatic=(d.billing.automation?.enabled||state.detail?.services?.find(s=>s.id===record.service_id)?.plan?.snapshot?.billing_automation)&&!d.billing.policies?.some(p=>p.service_id===record.service_id);title='Complete installation';submit='Complete work order';intro=automatic?'Completing this installation starts billing at the saved plan price today. Check only work the technician actually verified. Prepaid needs confirmed payment; postpaid uses its agreed payment deadline.':'Check only work that the technician actually verified. These records do not prove an automatic ONU configuration or authorize paid internet.';
      fields=field('assigned_to','Installation technician','select',options((d.work.assignees || []).map(v=>({id:v.username,name:v.username}))),'required')+(d.work.checklist_steps || []).map(step=>`<label class="check-label full-width"><input type="checkbox" name="check_${escape(step.key)}" ${record.checklist?.[step.key]?.done?'checked':''} required><span>${escape(step.label)}</span></label>`).join('')+field('completion_notes','Completion notes','textarea','','required maxlength="2000"')+(d.billing.automation?.enabled && !d.billing.policies?.some(p=>p.service_id===record.service_id)&&d.services.find(s=>s.id===record.service_id)?.kind==='ipoe'&&!state.detail?.services?.find(s=>s.id===record.service_id)?.access_setup?.mac?field('subscriber_mac','Customer router MAC','text','','required maxlength="17" placeholder="aa:bb:cc:dd:ee:ff"','Required for the IPoE subscriber account.'): '');
    } else { state.dialog=null;return; }
    $('erpDialogEyebrow').textContent=type==='plan-policy'?'BILLING POLICY':type==='billing-automation'?'INSTALLATION DEFAULT':type==='payment-access'?'BILLING & ACCESS':type==='company-profile'?'COMPANY SETTINGS':type==='plan'?'SERVICE PLAN':'CUSTOMER WORKFLOW';
    $('erpDialogTitle').textContent=title; $('erpSave').textContent=submit; $('erpFormIntro').textContent=intro; $('erpFields').innerHTML=fields; $('erpFormError').hidden=true; $('erpSave').disabled=false;if(type==='billing-automation')$('erpForm').elements.enabled.value=String(d.billing.automation?.enabled||false);
    if(type==='plan-policy')$('erpForm').elements.billing_mode.value=record.billing_mode||'prepaid';
    if(type==='payment-access')$('erpForm').elements.enabled.value=String(record.enabled===true);
    if(type==='plan') { $('erpForm').elements.billing_mode.value=record.billing_mode || 'prepaid'; $('erpForm').elements.access_kind.value=record.access_kind || 'pppoe'; if(record.id) $('erpForm').elements.enabled.value=String(record.enabled); }
    if(type==='work' && record.assigned_to) $('erpForm').elements.assigned_to.value=record.assigned_to;
    if(type==='connection' && (d.work.assignees || []).some(v=>v.username===state.user.username)) $('erpForm').elements.assigned_to.value=state.user.username;
    updatePlanQuote(); $('erpDialog').showModal();
  }
  function updatePlanQuote(event) {
    const c=state.dialog;if(!c)return;
    const form=$('erpForm');
    if(c.type==='plan'||c.type==='plan-policy'){
      const postpaid=form.elements.billing_mode.value==='postpaid',terms=form.elements.payment_terms_days;
      if(event?.target?.name==='billing_mode')terms.value=postpaid?'7':'0';
      terms.closest('label').hidden=!postpaid;terms.disabled=!postpaid;
      if(c.type==='plan-policy')$('erpPolicyHelp').textContent=postpaid?'Invoices are issued after each service month. Payment is accepted through the due date, followed by the saved grace period.':'Payment is required before service. Grace applies to renewal after a paid service term ends.';return;
    }
    const el=$('erpPlanQuote');if(!el)return;const plan=c.planQuotes.find(v=>v.id===form.elements.plan_id?.value);
    let agreement=plan||{};
    if(c.type==='connection'&&plan){
      if(c.billingPlan!==plan.id){c.billingPlan=plan.id;form.elements.client_billing_mode.value=plan.billing_mode||'prepaid';form.elements.client_billing_policy.value='plan';form.elements.client_payment_days.value=plan.billing_mode==='postpaid'?plan.payment_terms_days??7:7;form.elements.client_grace_days.value=plan.grace_days||0;}
      const post=form.elements.client_billing_mode.value==='postpaid',custom=form.elements.client_billing_policy.value==='custom';
      $('erpClientTerms').hidden=!custom;form.elements.client_payment_days.closest('label').hidden=!post;
      form.elements.client_payment_days.disabled=!custom||!post;form.elements.client_payment_days.required=custom&&post;
      form.elements.client_grace_days.disabled=!custom;form.elements.client_grace_days.required=custom;
      agreement={...plan,billing_mode:post?'postpaid':'prepaid',payment_terms_days:post?(custom?Number(form.elements.client_payment_days.value):plan.billing_mode==='postpaid'?plan.payment_terms_days??7:7):0,grace_days:custom?Number(form.elements.client_grace_days.value):plan.grace_days||0};
    }
    const postpaid=agreement.billing_mode==='postpaid',billingLabel=postpaid?'Postpaid · invoice after each month · '+Number(agreement.payment_terms_days??7)+' days to pay':'Prepaid · monthly invoice before service · payment required';
    el.innerHTML=plan?'<span><strong>'+escape(plan.name)+'</strong><br>'+Number(plan.download_kbps)/1000+' / '+Number(plan.upload_kbps)/1000+' Mbps · '+escape(plan.access_kind.toUpperCase())+'<small class="quote-billing">'+escape(billingLabel)+' · '+Number(agreement.grace_days||0)+' grace days</small></span><strong>'+money(plan.monthly_centavos)+' / month</strong>':'';
    if(c.type==='connection'){
      const pppoe=plan?.access_kind!=='ipoe',manual=pppoe&&form.elements.account_mode.value==='manual';
      $('erpPppoeSetup').hidden=!pppoe;$('erpIpoeSetup').hidden=pppoe;form.elements.account_mode.disabled=!pppoe;
      $('erpManualAccount').hidden=!manual;$('erpGeneratedHint').hidden=manual;
      for(const name of ['subscriber_username','subscriber_password']){form.elements[name].disabled=!manual;form.elements[name].required=manual;}
      form.elements.subscriber_mac.disabled=pppoe;form.elements.subscriber_mac.required=!pppoe;const router=pppoe&&!!state.data.gateways.find(g=>g.id===form.elements.gateway_id.value)?.routeros_managed;const fixed=form.elements.subscriber_ip_address;$('erpRouterIp').hidden=!router;fixed.disabled=!router;fixed.required=router;
    }
  }
  async function save(event) {
    event.preventDefault();const c=state.dialog;if(!c || c.saving || c.stale) return;
    if(c.type==='credentials'){closeDialog();return;}
    if(c.type==='statement'){const form=$('erpForm');if(form.elements.soa_from.value!==c.record.from||form.elements.soa_to.value!==c.record.to){$('erpFormError').textContent='Update the statement period before printing.';$('erpFormError').hidden=false;return;}window.VendoPrint.print({...c.record,kind:'statement',title:'Statement of account',branch:printBranch()});return;}
    if(c.type==='document'){window.VendoPrint.print(c.record);return;}
    if(c.type==='report-print'){const f=$('erpForm').elements;if(f.report_kind.value!==c.record.report_kind||f.report_from.value!==c.record.from||f.report_to.value!==c.record.to){$('erpFormError').textContent='Update the report preview before printing.';$('erpFormError').hidden=false;return;}window.VendoPrint.print(c.record);return;}
    const f=Object.fromEntries(new FormData($('erpForm'))),record=c.record;let route,body;
    try {
      if(c.pendingRequest) { route=c.pendingRequest.route;body=structuredClone(c.pendingRequest.body); }
      else if(c.type==='connection' || c.type==='add-service') {
        const plan=c.planQuotes.find(v=>v.id===f.plan_id);if(!plan) throw Error('Reload the service plan before continuing.');
        route=c.type==='connection'?'onboard':'service-from-plan';body={request_id:c.request_id,plan_id:plan.id,expected_plan_revision:plan.revision,gateway_id:f.gateway_id};
        if(c.type==='connection') Object.assign(body,{name:f.name,phone:f.phone,address:f.address,reference:f.reference,assigned_to:f.assigned_to,notes:f.notes,client_billing:{billing_mode:f.client_billing_mode,policy:f.client_billing_policy,cadence:'monthly',...(f.client_billing_policy==='custom'?{payment_terms_days:f.client_billing_mode==='postpaid'?Number(f.client_payment_days):0,grace_days:Number(f.client_grace_days)}:{})},subscriber_account:plan.access_kind==='ipoe'?{mode:'mac',mac:f.subscriber_mac}:f.account_mode==='manual'?{mode:'manual',username:f.subscriber_username,password:f.subscriber_password}:{mode:'generate'}});else Object.assign(body,{customer_id:record.id});if(c.type==='connection'&&f.subscriber_ip_address?.trim())body.subscriber_account.ip_address=f.subscriber_ip_address.trim();
      } else if(c.type==='payment-access') {
        if(state.user?.role!=='owner')throw Error('Company owner access is required.');route='payment-access-save';body={request_id:c.request_id,expected_revision:record.revision,enabled:f.enabled==='true',portal_ipv4:f.portal_ipv4||'',allowed_hosts:(f.allowed_hosts||'').split(/\r?\n/).map(v=>v.trim()).filter(Boolean)};
      } else if(c.type==='company-profile') {
        if(state.user?.role!=='owner')throw Error('Company owner access is required.');route='company-profile-save';body={request_id:c.request_id,expected_revision:record.revision,...Object.fromEntries(['display_name','legal_name','address','phone','email','website','logo_url'].map(k=>[k,f[k]||'']))};
      } else if(c.type==='plan-policy') {
        route='plan-save';body={id:record.id,expected_revision:record.revision,code:record.code,name:record.name,access_kind:record.access_kind,monthly_centavos:record.monthly_centavos,download_kbps:record.download_kbps,upload_kbps:record.upload_kbps,enabled:record.enabled,billing_mode:f.billing_mode,payment_terms_days:f.billing_mode==='postpaid'?Number(f.payment_terms_days):0,grace_days:Number(f.grace_days),apply_existing_next_cycle:f.apply_existing_next_cycle==='true'};
      } else if(c.type==='plan') {
        const down=Number(f.download_mbps)*1000,up=Number(f.upload_mbps)*1000;if(!Number.isSafeInteger(down)||!Number.isSafeInteger(up)) throw Error('Use speeds with at most three decimal places.');
        route='plan-save';body={...(record.id?{id:record.id}:{}),expected_revision:record.revision || 0,code:f.code,name:f.name,access_kind:f.access_kind,monthly_centavos:quote(f.monthly_php),download_kbps:down,upload_kbps:up,billing_mode:f.billing_mode,payment_terms_days:f.billing_mode==='postpaid'?Number(f.payment_terms_days):0,grace_days:Number(f.grace_days),enabled:f.enabled!=='false'};
      } else if(c.type==='remove-client'||c.type==='restore-client') {route=c.type==='remove-client'?'customer-archive':'customer-restore';body={customer_id:record.id,expected_revision:record.revision};
      } else if(c.type==='customer') { route='customer-edit';body={id:record.id,expected_revision:record.revision,name:f.name,phone:f.phone,address:f.address,reference:f.reference}; }
      else if(c.type==='billing') {
        const plan=record.plan.snapshot;route='billing-enroll';body={request_id:c.request_id,service_id:record.id,expected_plan_revision:record.plan.revision || plan.revision,expected_monthly_centavos:plan.monthly_centavos,billing_start:f.billing_start,...(plan.access_kind==='ipoe'?{mac:f.mac}:{username:f.username,password:f.password}),...(f.ip_address?{ip_address:f.ip_address}:{})};
      } else if(c.type==='billing-automation') {route='billing-automation';body={enabled:f.enabled==='true',expected_revision:c.automationRevision};
      } else if(c.type==='payment') {
        if(!f.verified) throw Error('Verify the funds before recording this receipt.');const amount=quote(f.amount_php);if(amount>record.amount_centavos-record.paid_centavos) throw Error('Amount exceeds the invoice’s saved balance. Refresh the record before changing it.');
        route='payments';body={invoice_id:record.id,amount_centavos:amount,method:f.method,reference:f.reference.trim()};
      } else if(c.type==='work') {
        route='work-order-save';body={id:record.id,expected_revision:record.revision,state:'completed',assigned_to:f.assigned_to,completion_notes:f.completion_notes,...(f.subscriber_mac?{subscriber_mac:f.subscriber_mac}:{}),checklist:Object.fromEntries(c.workSteps.map(v=>[v.key,{done:f['check_'+v.key]==='on',note:record.checklist?.[v.key]?.note || ''}]))};
      }
      if(!route || c.branch!==state.branch || c.token!==state.token) return;
      c.saving=true; $('erpSave').disabled=true;
      const result=await api(endpoint(route,c.branch),body,c.token);
      if(c!==state.dialog || c.branch!==state.branch || c.token!==state.token) return;
      closeDialog();
      if(c.type==='connection') {if(state.tool)dropTools();state.tool=''; state.view='customers';state.customer=result.customer.id;state.navigation++;history.replaceState(null,'','#customers/'+result.customer.id); }
      if(['customer','remove-client','restore-client'].includes(c.type))state.directoryPage=0;
      await load();
      if(c.branch!==state.branch || c.token!==state.token) return;
      $('erpMain').focus({preventScroll:true});
      notice(c.type==='payment-access'?'Non-payment access saved. Service changes are applied by the gateway.':c.type==='company-profile'?'Company details saved. Shared company headers are updated.':c.type==='remove-client'||c.type==='restore-client'?result.message:c.type==='plan-policy'?(result.plan?.policy_rollout?'Policy saved. '+result.plan.policy_rollout.scheduled_services+' existing billing services scheduled for their next unbilled cycle.':'Plan policy saved for new agreements. Previously scheduled changes are unchanged.'):c.type==='billing-automation'?'Installation default saved. Existing billing policies are unchanged.':c.type==='payment'?'Payment recorded. Access updates automatically; check service status in the customer record.':c.type==='billing'?'Billing saved. Review the invoice balance and record payment only after funds are received.':c.type==='connection'?'Client saved. Monthly invoices and access control start automatically after installation.':c.type==='work'?(result.billing?.state==='started'?(result.billing.billing_mode==='postpaid'?'Installation completed. Postpaid service starts now; its invoice follows the service month.':'Installation completed. The first unpaid invoice and monthly billing were created automatically.'):'Installation evidence recorded. Review billing and gateway status.'):'Changes saved.');
    } catch(error) {
      if(c===state.dialog && c.branch===state.branch && c.token===state.token) {
        const uncertain=!error.status || error.status>=500;
        if(uncertain && route && body) {
          c.pendingRequest={route,body:structuredClone(body)};
          $('erpFields').querySelectorAll('input,select,textarea').forEach(el=>{el.disabled=true;});
        }
        if(error.status===409 || c.pendingRequest && !uncertain) c.stale=true;
        $('erpFormError').textContent=error.message+(c.stale?' Close this form and refresh to review the latest record.':uncertain?' The result could not be confirmed. Retry the same details, or close and refresh before making changes.':''); $('erpFormError').hidden=false;
      }
    } finally { c.saving=false;if(c===state.dialog) $('erpSave').disabled=!!c.stale; }
  }
  async function act(action,id,element) {
    if(action==='connection-refresh'){await loadConnection();return;}if(action==='payment-access-edit'){if(state.user?.role==='owner'&&state.paymentAccess?.permissions?.manage)openForm('payment-access',state.paymentAccess.profile);return;}if(action==='company-edit'){if(state.user?.role==='owner'&&state.companyProfile?.permissions?.manage)openForm('company-profile',state.companyProfile.profile);return;}
    if(action==='device-tools'){if(!window.VendoDeviceOps)return;const branch=state.branch,token=state.token,intent=state.navigation,customer=state.customer;const current=()=>branch===state.branch&&token===state.token&&intent===state.navigation&&customer===state.customer&&storedToken()===token;const scopedApi=async(url,request)=>{if(!current())throw Object.assign(Error('Workspace changed.'),{status:499});const result=await requestApi(url,request,token);if(!current())throw Object.assign(Error('Workspace changed.'),{status:499});return result;};window.VendoDeviceOps.open({api:scopedApi,branch,customer,service:id,initial:'diagnostics',valid:current,onDone:()=>current()?loadDetail():undefined});return;}
    if(action==='enroll-onu'){if(!permission('finance')||!window.VendoOnu)return;const branch=state.branch,token=state.token,intent=state.navigation,customer=state.customer;window.VendoOnu.open({api:(url,request)=>api(url,request?.body?JSON.parse(request.body):undefined,token),branch,customer,service:id,valid:()=>branch===state.branch&&token===state.token&&intent===state.navigation&&customer===state.customer,onDone:()=>loadDetail()});return;}
    if(['billing-reminders','routeros','company-setup'].includes(action)&&permission('manage')){const module=action==='company-setup'?window.VendoSetupStatus:action==='routeros'?window.VendoRouterOS:window.VendoBillingReminders;if(!module)return;const token=state.token,branch=state.branch,intent=state.navigation,current=()=>state.token===token&&state.branch===branch&&state.navigation===intent&&storedToken()===token;module.open({root:$('erpMain'),branch,api:(url,options)=>{if(!current())throw Error('Workspace changed');return requestApi(url,options,token);},valid:current});return;}
    if(action==='sales-tax'&&permission('finance')&&window.VendoSalesTax){const token=state.token,branch=state.branch,intent=state.navigation;const current=()=>state.token===token&&state.branch===branch&&state.navigation===intent&&storedToken()===token;window.VendoSalesTax.open({branch,api:(url,options)=>{if(!current())throw Error('Workspace changed');return requestApi(url,options,token);},valid:current});return;}
    if(action==='billing-policy'){navigate('billing','','policy');return;}
    if(action==='edit-plan-policy'){if(permission('finance')){const plan=state.data?.plans.find(p=>p.id===id);if(plan)openForm('plan-policy',plan);}return;}
    if(['billing-tab','billing-page','billing-retry','billing-pay-client','billing-pay-invoice'].includes(action)){await billingAction(action,id,element);return;}
    if(['print-invoice','document-report','print-view','customer-statement'].includes(action)){await printable(action,id);return;}
    const d=state.data;if(!d) return;
    if(['client-pay','client-soa','client-edit','client-remove','client-restore','client-reconnect','directory-page','directory-archived','directory-refresh','directory-clear'].includes(action)){await clientAction(action,id,element);return;}
    if(action==='view') { navigate(id);return; }
    if(action==='customer') { navigate('customers',id);return; }
    if(action==='new-connection') { openForm('connection');return; }
    if(action==='new-plan' || action==='edit-plan') { openForm('plan',d.plans.find(v=>v.id===id) || {});return; }
    if(action==='edit-customer') { const record=state.detail?.customer || d.customers.find(v=>v.id===id);if(record?.id===id) openForm('customer',record);return; }
    if(action==='add-service') { const record=state.detail?.customer;if(record?.id===id) openForm('add-service',record);return; }
    if(action==='billing-automation'){openForm('billing-automation');return;}
    if(action==='billing-access' && permission('finance')){const branch=state.branch,token=state.token,intent=state.navigation,dialogAt=state.dialogEpoch;try{const access=await api(endpoint('billing-access',branch),{service_id:id},token);if(branch===state.branch&&token===state.token&&intent===state.navigation&&dialogAt===state.dialogEpoch)openForm('credentials',access);}catch(error){if(branch===state.branch&&token===state.token&&intent===state.navigation)notice(error.message,true);}return;}
    if(action==='create-installation' && permission('field_work')){const s=state.detail?.services.find(s=>s.id===id);if(!s)return;const branch=state.branch,token=state.token;element.disabled=true;try{await api(endpoint('work-order-save',branch),{request_id:uuid(),service_id:id,customer_id:s.customer_id,title:('Install '+s.name).slice(0,160),kind:'installation'},token);if(branch===state.branch&&token===state.token)await load();}catch(error){if(branch===state.branch&&token===state.token)notice(error.message,true);}return;}
    if(action==='setup-billing') { const service=state.detail?.services.find(v=>v.id===id);if(service) openForm('billing',service);return; }
    if(action==='pay') { const invoice=state.detail?.invoices.find(v=>v.id===id) || d.invoices.find(v=>v.id===id);if(invoice) openForm('payment',invoice);return; }
    if(action==='complete-work') { const work=(state.detail?.orders || []).find(v=>v.id===id) || (d.work.orders || []).find(v=>v.id===id);if(work?.state==='in_progress') openForm('work',work);return; }
    if(action==='export-invoices' || action==='export-payments') { exportCsv(action);return; }
    if(action==='print') {await printable('print-view');return;}
    const branch=state.branch,token=state.token;
    if(action==='start-work' && permission('field_work')) {
      const work=(state.detail?.orders || []).find(v=>v.id===id) || d.work.orders.find(v=>v.id===id);if(!work || work.state!=='open') return;
      element.disabled=true;
      try { await api(endpoint('work-order-save',branch),{id:work.id,expected_revision:work.revision,state:'in_progress'},token);if(branch===state.branch && token===state.token) { await load();notice('Work started. Record completion only when the installation checks are complete.'); } }
      catch(error) { if(branch===state.branch && token===state.token) notice(error.message,true); }
      finally { if(element.isConnected) element.disabled=false; }
    }
    if(action==='run-billing' && permission('finance')) {
      element.disabled=true;
      try { await api(endpoint('billing-run',branch),{},token);if(branch===state.branch && token===state.token) { await load();notice('Scheduled billing checked. Existing periods and receipts are preserved.'); } }
      catch(error) { if(branch===state.branch && token===state.token) notice(error.message,true); }
      finally { if(element.isConnected) element.disabled=false; }
    }
  }
  function exportCsv(action) {
    const invoice=action==='export-invoices',rows=invoice?[['Invoice','Customer','Due','Amount (PHP)','Paid (PHP)','Balance (PHP)'],...state.data.invoices.map(v=>[v.reference,customerName(v.customer_id),v.due_date,(v.amount_centavos/100).toFixed(2),(v.paid_centavos/100).toFixed(2),((v.amount_centavos-v.paid_centavos)/100).toFixed(2)])]:[['Reference','Method','Amount (PHP)','Recorded'],...state.data.payments.map(v=>[v.reference,v.method,(v.amount_centavos/100).toFixed(2),v.created_at])];
    const cell=value=>{let s=String(value ?? '');if(/^[\s]*[=+@-]/.test(s)) s="'"+s;return '"'+s.replaceAll('"','""')+'"';};
    const url=URL.createObjectURL(new Blob(['\uFEFF'+rows.map(r=>r.map(cell).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'})),link=document.createElement('a');link.href=url;link.download=`${invoice?'invoices':'receipts'}-${state.branch.slice(0,8)}-${today()}.csv`;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  window.addEventListener('message',event=>{const frame=$('importedBillingFrame');if(event.origin!==location.origin||event.source!==frame?.contentWindow||event.data?.branch!==state.branch)return;if(event.data.type==='vendoos-billing-height'){const h=event.data.height;if(Number.isFinite(h)&&h>0)frame.style.height=Math.max(650,Math.min(1600,h))+'px';return;}if(event.data.type!=='vendoos-billing-navigation')return;if(event.data.view==='signout')logout();else if(event.data.view==='billing')navigate('billing');else if(event.data.view==='customers'&&/^[a-f0-9-]{36}$/.test(event.data.customer||''))navigate('customers',event.data.customer);});
  $('workspaceMenuButton').onclick=()=>{const button=$('workspaceMenuButton'),open=button.getAttribute('aria-expanded')!=='true';button.setAttribute('aria-expanded',String(open));if(open)document.querySelector('.sidebar').dataset.menuOpen='true';else closeWorkspaceMenu();};
  document.querySelector('.skip-link').addEventListener('click',event=>{event.preventDefault();closeWorkspaceMenu();$('erpMain').focus();});
  document.querySelector('.sidebar').addEventListener('keydown',event=>{if(event.key==='Escape'&&$('workspaceMenuButton').getAttribute('aria-expanded')==='true'){event.preventDefault();closeWorkspaceMenu(true);}});
  document.addEventListener('click',event=>{if(!event.target.closest('.sidebar'))closeWorkspaceMenu();});
  $('erpNav').addEventListener('click',event=>{const b=event.target.closest('button[data-view]');if(b && $('erpNav').contains(b)) navigate(b.dataset.view);});
  $('ispModuleTabs').onclick=event=>{const b=event.target.closest('[data-tool]');if(b)navigate(state.view,'',b.dataset.tool);};
  $('erpMain').addEventListener('click',event=>{const link=event.target.closest('[data-isp-tool]');if(link){event.preventDefault();const key=link.dataset.ispTool;if(Object.hasOwn(tools,key))navigate(tools[key].parent,'',key);return;}const b=event.target.closest('[data-action]');if(b) act(b.dataset.action,b.dataset.id,b);});
  $('erpMain').addEventListener('change',async event=>{if(event.target.hasAttribute('data-connection-service')){await loadConnection(event.target.value);return;}const filter=event.target.dataset.billingFilter;if(['status','period'].includes(filter)){const id=event.target.id;state[filter==='status'?'billingStatus':'billingPeriod']=event.target.value;state.billingPage=0;await loadBills();$(id)?.focus({preventScroll:true});return;}const key=event.target.dataset.directoryFilter;if(!['connection','billing'].includes(key))return;const target=event.target.id;state[key==='connection'?'directoryConnection':'directoryBilling']=event.target.value;state.directoryPage=0;clearTimeout(directorySearchTimer);const request=state.directoryRequest+1;await loadDirectory();if(request===state.directoryRequest&&state.view==='customers'&&!state.customer&&!state.tool)$(target)?.focus();});
  $('printViewButton').onclick=()=>state.view==='business'?businessController?.print():printable('print-view');
  $('newConnectionButton').onclick=()=>openForm('connection'); $('refreshButton').onclick=()=>{notice();if(state.view==='business'){businessController?.refresh();return;}if(state.tool==='billing-workspace')$('importedBillingFrame')?.contentWindow?.location.reload();else if(state.tool)toolsController?.refresh();load();};
  let directorySearchTimer,billingSearchTimer;
  $('erpSearch').oninput=event=>{state.search=event.target.value.trim().toLowerCase();if(state.view==='business'){businessController?.search(state.search);return;}if(state.tool){if(state.tool==='policy')render();else toolsController?.search(state.search);return;}if(state.view==='billing'){state.billingPage=0;state.billingRequest++;clearTimeout(billingSearchTimer);state.bills={loading:true,summary:state.bills?.summary};render();billingSearchTimer=setTimeout(()=>loadBills(),200);}else if(state.view==='customers'&&!state.customer){state.directoryPage=0;state.directoryRequest++;clearTimeout(directorySearchTimer);state.directory={clients:[],total:0,page:0,size:25,loading:true};render();directorySearchTimer=setTimeout(()=>loadDirectory(),200);}else render();};
  $('branchSelect').onchange=()=>{ closeWorkspaceMenu();clearTimeout(directorySearchTimer);clearTimeout(billingSearchTimer);dropBusiness();dropTools();state.branch=$('branchSelect').value; sessionStorage.setItem(`vendo_erp_branch_${state.user.id || state.user.username}`,state.branch);state.generation++;state.navigation++;state.detailRequest++;state.data=null;state.detail=null;state.extra={};state.bills=null;state.billingRequest++;state.billingTab='collect';state.billingStatus='all';state.billingPeriod='all';state.billingPage=0;state.directory=null;state.directoryRequest++;state.directoryPage=0;state.showArchived=false;state.directoryConnection='';state.directoryBilling='';state.clientActionRequest++;state.customer='';state.search='';$('erpSearch').value='';const url=new URL(location.href);if(url.searchParams.has('branch'))url.searchParams.set('branch',state.branch);history.replaceState(null,'',url.pathname+url.search+workspaceHash());closeDialog();notice();$('erpBasicView').hidden=false;$('erpBasicView').innerHTML='<div class="loading-state">Loading branch records…</div>';load(); };
  $('erpFields').addEventListener('click',async event=>{if(!event.target.closest('[data-report-refresh]'))return;const c=state.dialog;if(c?.type!=='report-print'||c.saving)return;c.saving=true;try{const f=$('erpForm').elements,result=await fetchReport(f.report_kind.value,'&from='+f.report_from.value+'&to='+f.report_to.value+'&q='+encodeURIComponent(state.search)+'&connection='+encodeURIComponent(f.report_kind.value==='customers'?state.directoryConnection:'')+'&billing='+encodeURIComponent(f.report_kind.value==='customers'?state.directoryBilling:''));if(c===state.dialog&&c.branch===state.branch&&c.token===state.token)openForm('report-print',result);}catch(error){if(c===state.dialog){$('erpFormError').textContent=error.message;$('erpFormError').hidden=false;}}finally{c.saving=false;}});
  $('erpFields').onclick=async event=>{if(!event.target.closest('[data-soa-refresh]'))return;const c=state.dialog;if(c?.type!=='statement'||c.saving)return;c.saving=true;try{const from=$('erpForm').elements.soa_from.value,to=$('erpForm').elements.soa_to.value,result=await api(endpoint('customer-statement?customer='+c.record.customer.id+'&from='+encodeURIComponent(from)+'&to='+encodeURIComponent(to),c.branch),undefined,c.token);if(c===state.dialog&&c.branch===state.branch&&c.token===state.token)openForm('statement',result);}catch(error){if(c===state.dialog){$('erpFormError').textContent=error.message;$('erpFormError').hidden=false;}}finally{c.saving=false;}};
  $('erpForm').onsubmit=save; $('erpForm').onchange=updatePlanQuote; $('erpForm').oninput=updatePlanQuote;
  $('closeDialogButton').onclick=closeDialog; $('cancelDialogButton').onclick=closeDialog;
  $('erpDialog').addEventListener('cancel',()=>closeDialog());
  async function logout(){const token=state.token;try { await api('/api/admin/logout',{},token); } catch {} if(token===state.token && storedToken()===token) {localStorage.removeItem('vendo_admin_token');sessionStorage.removeItem('vendo_staff_token');state.token='';signIn();} }
  $('logoutButton').onclick=logout;
  window.addEventListener('storage',event=>{if(!['vendo_admin_token','vendo_staff_token'].includes(event.key) && event.key!==null) return;const token=storedToken();if(token!==state.token) {clearPrivate();state.token=token;state.boot++;start();}});
  window.addEventListener('hashchange',()=>{if(!state.data) return;const [requested,id]=location.hash.slice(1).split('/'),view=canonicalView(requested,id);if(view==='business'&&['purchasing','expenses','accounting','staff'].includes(id))state.businessTab=id;navigate(Object.hasOwn(views,view)?view:'overview',/^[0-9a-f-]{36}$/i.test(id || '')?id:'',Object.hasOwn(tools,id||'')?id:'');});
  setInterval(()=>{if(state.token && state.data && state.view!=='business' && !document.hidden && !$('erpDialog').open && !state.loading) load();},20000);
  start();
})();
