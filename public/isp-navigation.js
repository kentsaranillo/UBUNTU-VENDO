/* Compatibility entry points only. ISP tools now live inside the canonical dashboard. */
'use strict';
(()=>{
 const app=document.getElementById('adminApp'),selector=document.getElementById('adminWorkspaceSelector'),vendo=document.getElementById('vendoModuleNav'),oldNav=document.getElementById('ispWorkspaceNav');
 if(!app||!selector||!vendo||!oldNav)return;
 const destinations={overview:'overview',customers:'customers/customer-tools',billing:'billing/ledger',payments:'billing/payments',recurring:'billing/recurring',reports:'reports/reconciliation',nms:'network/monitoring',ftth:'network/fiber',incidents:'network/outages',devices:'network/olt',work:'operations/work',support:'operations/support',inventory:'operations/inventory',configuration:'settings/configuration',plans:'settings/plans',settings:'settings/branches',setup:'settings/gateways',radius:'settings/radius'};
 const identity=()=>typeof admin==='object'?admin:null;
 const authenticated=()=>{const state=identity();return !!(state?.token&&state.currentUser&&!app.classList.contains('hidden'));};
 const permitted=()=>authenticated()&&identity().currentUser.modules?.includes('isp');
 const firstVendo=modules=>[...vendo.querySelectorAll('[data-tab]')].map(b=>b.dataset.tab).find(key=>key!=='isp'&&modules.includes(key));
 function openIsp(compatibility=false){
  if(!permitted())return;
  const params=new URLSearchParams(location.search),view=params.getAll('isp_view').length===1?params.get('isp_view'):null;
  const section=compatibility&&Object.hasOwn(destinations,view||'')?destinations[view]:'overview';
  const url=new URL('/isp',location.origin);
  if(compatibility&&params.has('isp_branch')){const branch=params.getAll('isp_branch').length===1?params.get('isp_branch'):'';url.searchParams.set('branch',/^[a-f0-9-]{36}$/i.test(branch||'')?branch:'unavailable');}
  url.hash=section;location.replace(url.pathname+url.search+url.hash);
 }
 let syncing=false;
 function synchronize(){
  if(syncing)return;syncing=true;
  try{
   const state=identity(),modules=state?.currentUser?.modules||[],active=authenticated(),allowed=permitted();
   selector.hidden=!allowed;oldNav.hidden=true;vendo.hidden=false;document.body.dataset.adminWorkspace='vendo';document.body.dataset.ispNavigationEnhanced='false';
   selector.querySelectorAll('[data-admin-workspace]').forEach(button=>{button.setAttribute('aria-pressed',String(button.dataset.adminWorkspace==='vendo'));button.disabled=button.dataset.adminWorkspace==='vendo'&&!firstVendo(modules);});
   const hash=location.hash.slice(1);
   if(active&&hash==='isp'&&allowed){openIsp(true);return;}
   if(active&&!modules.includes(hash)){const target=firstVendo(modules);if(target&&typeof switchTab==='function')switchTab(target);else if(allowed)openIsp();}
  }finally{syncing=false;}
 }
 document.addEventListener('click',event=>{if(!event.target.closest('[data-tab="isp"]'))return;if(!permitted())return;event.preventDefault();event.stopImmediatePropagation();openIsp();},true);
 selector.addEventListener('click',event=>{const button=event.target.closest('[data-admin-workspace]');if(button?.dataset.adminWorkspace==='isp'){event.preventDefault();openIsp();}});
 window.addEventListener('vendo:admin-session',synchronize);window.addEventListener('hashchange',synchronize);
 new MutationObserver(synchronize).observe(app,{attributes:true,attributeFilter:['class']});
 synchronize();
})();
