'use strict';
const {selectBranch,clickWorkspaceAction}=require('./erp.browser.cjs');
// GET-only acceptance audit against an explicitly disposable, native HTTP/PG fixture.
// node test/isp-workspace-refinement.browser.cjs <private connection.json> [output] [search-fixtures.json]
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
let phase='metadata';
function metadata(file){
 const s=fs.lstatSync(file);assert(s.isFile()&&!s.isSymbolicLink()&&(process.platform==='win32'||!(s.mode&0o077)),'Private metadata required');
 const raw=fs.readFileSync(file,'utf8');assert(raw.length<16384);const m=JSON.parse(raw),u=new URL(m.base),v=new URL(m.server_base);
 const local=x=>x.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(x.hostname)&&x.pathname==='/'&&!x.username&&!x.password&&!x.search&&!x.hash;
 assert(local(u)&&['13089','3089'].includes(u.port)&&local(v)&&v.port==='3089','Disposable loopback fixture required');
 assert(m.simulated_business===true&&/^erp_browser_[a-f0-9]{16}$/.test(m.business_schema));
 assert(/^qa-business-owner-[a-f0-9]{12}$/.test(m.business_owner_username));assert(/^[a-f0-9-]{36}$/i.test(m.branch));return {...m,base:u.origin};
}
const tasks=[
 ['overview','Overview'],['customers','Customers'],['billing','Billing'],['network','Network'],['operations','Operations'],['business','Purchasing'],['reports','Reports'],['settings','Settings'],
 ['network/monitoring','Monitoring'],['network/olt','OLT'],['network/tr069','TR-069'],['network/fiber','Fiber'],['network/outages','Outages'],
 ['operations/work','Work orders'],['operations/inventory','Inventory'],['operations/support','Support'],
 ['business/purchasing','Purchasing'],['business/expenses','Expenses'],['business/accounting','Accounting'],['business/staff','Staff'],
 ['settings/branches','Branches'],['settings/gateways','Gateways'],['settings/radius','RADIUS'],['reports/reconciliation','Reconciliation'],
 ['billing/policy','Policy & settings'],['billing/recurring','Subscription policies'],['billing/payments','Payment gateway'],['billing/ledger','Invoice controls'],
 ['settings/plans','Plan controls'],['settings/configuration','Setup guide'],['customers/customer-tools','Customer workspace'],['billing/billing-workspace','Imported billing workspace']
];
async function main(){
 const m=metadata(process.argv[2]),out=process.argv[3]||path.join(require('node:os').tmpdir(),'vendo-workspace-refinement');fs.mkdirSync(out,{recursive:true});
 const me=await fetch(m.base+'/api/admin/me',{headers:{authorization:'Bearer '+m.business_token},redirect:'error'}).then(r=>r.json());assert.equal(me.user?.role,'owner');assert.equal(me.user.username,m.business_owner_username);
 const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})}),results=[],accessibility=[];
 const axeSource=fs.readFileSync(require.resolve('axe-core/axe.min.js'),'utf8');
 const fixtures=JSON.parse(fs.readFileSync(process.argv[4]||process.env.ERP_SEARCH_FIXTURES||'','utf8'));assert.equal(fixtures.production,false);assert.equal(fixtures.branch,m.branch);
 const apple=fixtures.records.find(v=>v.name.includes('APPLE')),pear=fixtures.records.find(v=>v.name.includes('PEAR'));assert(apple&&pear);
 try{for(const width of [390,1600]){
  const context=await browser.newContext({viewport:{width,height:1000}}),page=await context.newPage(),writes=[],errors=[];page.setDefaultTimeout(20000);
  page.on('pageerror',e=>errors.push(e.message));
  await context.addInitScript(({token,branch,owner})=>{if(!sessionStorage.getItem('qa-seeded')){localStorage.setItem('vendo_admin_token',token);sessionStorage.setItem('vendo_erp_branch_'+owner,branch);sessionStorage.setItem('qa-seeded','1');}}, {token:m.business_token,branch:m.branch,owner:me.user.id||me.user.username});
  await context.route('**/*',r=>{const q=r.request(),u=new URL(q.url());if(u.origin!==m.base||!['GET','HEAD'].includes(q.method())){writes.push({method:q.method(),path:u.pathname});return r.abort();}return r.continue();});
  async function idle(){await page.locator('#erpMain[aria-busy=false]').waitFor();if(await page.locator('.business-workspace').count())await page.locator('.business-workspace[aria-busy=false]').waitFor();if(await page.locator('#ispWorkspace').count())await page.waitForFunction(()=>!!document.querySelector('#ispWorkspace')?.dataset.view);}
  async function clean(){assert(!await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),'Document horizontal overflow at '+page.url());}
  async function audit(label,selector='#erpApp'){await page.evaluate(axeSource);const result=await page.evaluate(async selector=>window.axe.run(document.querySelector(selector),{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}}),selector);accessibility.push({width,label,selector,violations:result.violations.filter(v=>['critical','serious'].includes(v.impact)).map(v=>({id:v.id,impact:v.impact,help:v.help,nodes:v.nodes.map(n=>({target:n.target,summary:n.failureSummary}))}))});}
  async function go(route){await page.goto(m.base+'/isp#'+route);await idle();await clean();}
  const visited=[];
  for(const [route,title]of tasks){phase=width+' route '+route;await go(route);const h=await page.locator('#erpTitle').innerText();assert(h.toLowerCase().includes(title.toLowerCase()),route+' contextual title: '+h);visited.push({route,title:h});if(!route.includes('/'))await page.screenshot({path:path.join(out,route+'-'+width+'.png'),fullPage:true});if(!route.includes('/')||route==='billing/policy')await audit(route);}
  // Reach all primary tasks by actual controls, not programmatic navigation.
  for(const group of ['overview','customers','billing','network','operations','business','reports','settings']){
   phase=width+' keyboard '+group;
   const menu=page.locator('#workspaceMenuButton');if(await menu.isVisible()&&await menu.getAttribute('aria-expanded')!=='true')await menu.click();
   const link=page.locator('#erpNav [data-view='+group+']');await link.focus();await page.keyboard.press('Enter');await idle();assert.equal(new URL(page.url()).hash.split('/')[0],'#'+group);if(width===390)assert.equal(await menu.getAttribute('aria-expanded'),'false');
  }
  phase=width+' skip and Escape';await go('network');await page.locator('.skip-link').focus();await page.keyboard.press('Enter');assert.equal(new URL(page.url()).hash,'#network','Skip link changed task');assert.equal(await page.evaluate(()=>document.activeElement.id),'erpMain');
  if(width===390){await page.locator('#workspaceMenuButton').click();await page.keyboard.press('Escape');assert.equal(await page.locator('#workspaceMenuButton').getAttribute('aria-expanded'),'false');assert.equal(await page.evaluate(()=>document.activeElement.id),'workspaceMenuButton');}
  // Real HTTP search, real two-customer invoice rows. No seeded browser response.
  await go('billing');const search=page.locator('#erpSearch');
  async function query(q){const response=page.waitForResponse(r=>{const u=new URL(r.url());return u.pathname==='/api/admin/isp/billing-workspace'&&u.searchParams.get('q')===q.toLowerCase()&&u.searchParams.get('branch')===m.branch;});await search.fill(q);const r=await response;assert(r.ok());await idle();}
  await query(apple.name);await page.getByText(apple.name,{exact:true}).first().waitFor();assert.equal(await page.getByText(pear.name,{exact:true}).count(),0);
  await query('');await page.getByText(apple.name,{exact:true}).first().waitFor();await page.getByText(pear.name,{exact:true}).first().waitFor();
  let release,arrive;const held=new Promise(r=>release=r),arrived=new Promise(r=>arrive=r);
  const hold=async route=>{const response=await route.fetch();arrive();await Promise.race([held,new Promise((_,reject)=>setTimeout(()=>reject(Error('Held native search timeout')),15000))]);await route.fulfill({response}).catch(()=>{});};
  await page.route('**/api/admin/isp/billing-workspace?*',async route=>{if(new URL(route.request().url()).searchParams.get('q')===apple.name.toLowerCase())return hold(route);return route.continue();});
  await search.fill(apple.name);await arrived;await query(pear.name);release();await page.waitForTimeout(250);await page.getByText(pear.name,{exact:true}).first().waitFor();assert.equal(await page.getByText(apple.name,{exact:true}).count(),0,'Late search replaced latest query');
  await page.unroute('**/api/admin/isp/billing-workspace?*');
  // A response for the old task must not restore Billing after the operator leaves.
  let releaseView,arriveView;const viewHeld=new Promise(r=>releaseView=r),viewArrived=new Promise(r=>arriveView=r);
  await page.route('**/api/admin/isp/billing-workspace?*',async route=>{const response=await route.fetch();arriveView();await Promise.race([viewHeld,new Promise((_,reject)=>setTimeout(()=>reject(Error('Held view timeout')),15000))]);await route.fulfill({response}).catch(()=>{});},{times:1});
  await search.fill(apple.name);await viewArrived;const menu=page.locator('#workspaceMenuButton');if(await menu.isVisible()&&await menu.getAttribute('aria-expanded')!=='true')await menu.click();await page.locator('#erpNav [data-view=network]').click();releaseView();await idle();await page.waitForTimeout(250);assert.equal(await page.locator('#erpTitle').innerText(),'Network');assert.equal(await page.getByText(apple.name,{exact:true}).count(),0);
  await page.unroute('**/api/admin/isp/billing-workspace?*');
  await go('customers');const customerResponse=page.waitForResponse(r=>{const u=new URL(r.url());return u.pathname==='/api/admin/isp/customer-directory'&&u.searchParams.get('q')===apple.name.toLowerCase()&&u.searchParams.get('branch')===m.branch;});await search.fill(apple.name);assert((await customerResponse).ok());await page.getByText(apple.name,{exact:true}).first().waitFor();assert.equal(await page.getByText(pear.name,{exact:true}).count(),0);
  for(const [tab,subs]of [['purchasing',['orders','bills','suppliers','stock']],['accounting',['reports','cash','accounts']],['staff',['directory','attendance','leave','payroll']]]){
   await go('business/'+tab);for(const sub of subs){await page.locator('[data-biz=sub][data-id='+sub+']').click();await idle();await clean();assert(await page.locator('.business-workspace h2').first().innerText(),'Missing Business task heading');}
  }
  // Teardown uses storage removal; never revokes the shared fixture session.
  phase=width+' report/context teardown';await go('business/accounting');await page.getByText('Accounting tools',{exact:true}).click();await page.locator('[data-biz=company-finance]').click();await page.locator('.cf-dialog .cf-report').waitFor();await audit('Company financial report dialog','.cf-dialog');await go('settings');assert.equal(await page.locator('.cf-dialog').count(),0,'Old view retained report');
  await page.getByRole('button',{name:'Company setup checklist',exact:true}).click();await page.locator('.isp-setup-status .setup-cards[aria-busy=false]').waitFor();await audit('Company setup checklist','.isp-setup-status');await page.locator('[data-setup-close]').click();
  await go('operations/work');await page.getByRole('button',{name:'Dispatcher',exact:true}).click();await page.locator('.ws-dialog').waitFor();await audit('Dispatcher','.ws-dialog');await page.locator('[data-ws=close]').click();
  const options=await page.locator('#branchSelect option').evaluateAll(n=>n.map(v=>v.value).filter(Boolean));const other=options.find(v=>v!==m.branch);
  if(other){
   phase=width+' native branch race';await go('overview');let releaseBranch,arriveBranch;const branchHeld=new Promise(r=>releaseBranch=r),branchArrived=new Promise(r=>arriveBranch=r);
   await page.route('**/api/admin/isp/snapshot?*',async route=>{if(new URL(route.request().url()).searchParams.get('branch')!==m.branch)return route.continue();const response=await route.fetch();arriveBranch();await Promise.race([branchHeld,new Promise((_,reject)=>setTimeout(()=>reject(Error('Held branch timeout')),15000))]);await route.fulfill({response}).catch(()=>{});},{times:1});
   await clickWorkspaceAction(page,'#refreshButton');await branchArrived;await selectBranch(page,other);await idle();releaseBranch();await page.waitForTimeout(250);assert.equal(await page.locator('#branchSelect').inputValue(),other);assert.equal(await page.getByText(apple.name,{exact:true}).count(),0);assert.equal(await page.getByText('QA ONU Customer',{exact:true}).count(),0,'Old branch customer returned');
   const emptyText=await page.locator('#erpMain').innerText();assert(/plan|client|customer|connection/i.test(emptyText),'No empty branch operating guidance');await page.screenshot({path:path.join(out,'empty-branch-'+width+'.png'),fullPage:true});await page.unroute('**/api/admin/isp/snapshot?*');await selectBranch(page,m.branch);await idle();assert.equal(await page.locator('#branchSelect').inputValue(),m.branch);
  }
  await go('business/accounting');const peer=await context.newPage();await peer.goto(m.base+'/isp/assets/style.css');await peer.evaluate(()=>localStorage.removeItem('vendo_admin_token'));await peer.close();await page.waitForURL('**/admin?return=isp');assert.equal(await page.locator('.business-workspace,.cf-dialog,#ispWorkspace[data-view]').count(),0,'Private module retained on session removal');
  assert.deepEqual(writes,[],'Navigation attempted mutation/external call');assert.deepEqual(errors,[],'Browser script errors');
  results.push({width,visited,businessSubtasks:11,realInvoiceSearch:true,lateSearchFenced:true,keyboardTasks:true,skipPreservesTask:true,noNavigationWrites:true,viewTeardown:true,storageTeardown:true,branchSwitch:!!other,lateBranchResponseFenced:!!other,emptyBranchGuidance:!!other});await context.close();
 }
 const roleContext=await browser.newContext({viewport:{width:390,height:1000}}),rolePage=await roleContext.newPage();await roleContext.addInitScript(t=>localStorage.setItem('vendo_admin_token',t),m.token);
 await roleContext.route('**/*',r=>{const u=new URL(r.request().url());assert.equal(u.origin,m.base);assert(['GET','HEAD'].includes(r.request().method()));return r.continue();});
 await rolePage.goto(m.base+'/isp#business/accounting');await rolePage.locator('.business-workspace[aria-busy=false]').waitFor();assert.equal(await rolePage.locator('[data-biz=company-finance]').count(),0,'Owner-only company report visible to admin');await roleContext.close();
 }finally{await browser.close();}
 const denied=await fetch(m.base+'/api/admin/isp/company-finance?branch='+encodeURIComponent(m.branch),{headers:{authorization:'Bearer '+m.token},redirect:'error'});assert.equal(denied.status,403,'Company financial scope must stay owner-only');
 fs.writeFileSync(path.join(out,'accessibility.json'),JSON.stringify(accessibility,null,2));fs.writeFileSync(path.join(out,'summary.json'),JSON.stringify({production:false,realHttp:true,realPostgresFixture:true,deviceProviderCalls:false,financialWrites:false,results,accessibilityScans:accessibility.length,seriousCritical:accessibility.reduce((n,r)=>n+r.violations.length,0)},null,2));console.log(JSON.stringify(results));assert(accessibility.every(v=>v.violations.length===0),'Serious/critical accessibility findings saved in accessibility.json');
}
main().catch(e=>{console.error('FAIL independent workspace acceptance at '+phase+': '+e.message.slice(0,700));process.exitCode=1;});
