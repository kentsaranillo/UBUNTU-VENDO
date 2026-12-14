'use strict';
// The real ERP shell/controller with the deterministic API fixture; no live writes.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {start,id,noOverflow,navigateMain,clickWorkspaceAction}=require('./erp.browser.cjs');
const MAIN=id(1),OTHER=id(2),CUSTOMER=id(5),out=process.env.QA_OUTPUT||path.join(os.tmpdir(),'vendo-branch-sidebar');
let phase='launch';
async function idle(page){await page.locator('#erpMain[aria-busy="false"]').waitFor();}
async function openMenu(page){const menu=page.locator('#workspaceMenuButton');if(await menu.isVisible()&&await menu.getAttribute('aria-expanded')!=='true')await menu.click();}
async function switchBranch(page,value){await openMenu(page);await page.locator('#branchSelect').selectOption(value);await idle(page);}
async function layout(page,width){
 assert.equal(await page.locator('#branchSelect').count(),1,'One branch selector');
 assert.equal(await page.locator('#erpNav #branchSelect').count(),1,'Branch scope belongs to the primary menu');
 assert.equal(await page.locator('.topbar #branchSelect').count(),0,'Header contains no branch placeholder');
 assert.equal(await page.locator('#erpNav [data-view]').count(),8,'All primary tasks remain together');
 const box=await page.locator('#branchSelect').boundingBox(),rail=await page.locator('.sidebar').boundingBox();
 assert(box&&rail&&box.height>=44,'Branch selection has a touch-sized target');
 assert(box.x>=rail.x&&box.x+box.width<=rail.x+rail.width+1,'Branch selector stays within navigation');
 if(width>=1024)assert(rail.x===0&&rail.width<=250,'Desktop branch selector stays on the left');
 assert.equal(await page.locator('.workspace > .topbar').count(),0,'No empty account header remains');
 const controls=page.locator('#erpNav .workspace-account-controls'),account=await controls.boundingBox();
 assert(account&&account.x>=rail.x&&account.x+account.width<=rail.x+rail.width+1,'Account actions stay with the left menu');
 for(const id of ['erpUser','refreshButton','logoutButton'])assert(await controls.locator('#'+id).isVisible(),'Account control visible in Menu: '+id);
 for(const id of ['refreshButton','logoutButton'])assert((await controls.locator('#'+id).boundingBox()).height>=44,'Account control retains touch target');
 await noOverflow(page);
}
async function main(){
 fs.mkdirSync(out,{recursive:true});
 const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})}),results=[];
 try{for(const width of [320,390,768,1440,1600]){
  phase=width+' shell';const {context,page,f,errors}=await start(browser,width);page.setDefaultTimeout(15000);await idle(page);
  const menu=page.locator('#workspaceMenuButton'),branch=page.locator('#branchSelect');
  assert(f.state.reads.some(r=>r.path==='/api/admin/me'),'Existing shared session is verified');
  assert.equal(await branch.inputValue(),MAIN);assert.equal(await branch.locator('option').count(),2);
  if(width<1024){
   assert.equal(await branch.isVisible(),false,'Branch scope collapses with mobile navigation');
   assert.equal(await menu.getAttribute('aria-expanded'),'false');
   await menu.focus();await page.keyboard.press('Enter');assert.equal(await menu.getAttribute('aria-expanded'),'true');
   await page.keyboard.press('Tab');assert.equal(await branch.evaluate(el=>el===document.activeElement),true,'Branch selection follows Menu in keyboard order');
   await layout(page,width);await page.screenshot({path:path.join(out,'menu-'+width+'.png'),fullPage:true});
   await page.keyboard.press('Escape');assert.equal(await menu.getAttribute('aria-expanded'),'false');
   assert.equal(await menu.evaluate(el=>el===document.activeElement),true,'Escape returns focus to Menu');
   assert.equal(await branch.isVisible(),false);await noOverflow(page);await openMenu(page);
  }else{assert.equal(await menu.isVisible(),false);assert.equal(await branch.isVisible(),true);}
  await layout(page,width);
  if(width>=1024)await page.screenshot({path:path.join(out,'sidebar-'+width+'.png'),fullPage:true});
  phase=width+' real branch controls';
  f.state.customers.push({id:CUSTOMER,name:'Main scope customer',revision:1});
  await clickWorkspaceAction(page,'#refreshButton');await idle(page);await navigateMain(page,'Customers');
  await page.getByText('Main scope customer',{exact:true}).waitFor();
  f.state.delayedDetail=true;await page.getByRole('button',{name:'Open',exact:true}).first().click();
  while(!f.state.releaseDetail)await page.waitForTimeout(10);
  await switchBranch(page,OTHER);const lateDetail=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/admin/isp/customer-detail');f.state.delayedDetail=false;f.state.releaseDetail();
  await (await lateDetail).finished();await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.getByText('Branch B customer',{exact:true}).waitFor();
  assert.equal(await page.locator('.customer-banner').count(),0,'Former-branch detail cannot return after selection');
  assert.doesNotMatch(await page.locator('#erpMain').innerText(),/Main scope customer/);
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('vendo_erp_branch_1')),OTHER,'Selected branch persists in the existing session key');
  if(width<1024){assert.equal(await menu.getAttribute('aria-expanded'),'false');assert.equal(await branch.isVisible(),false);}
  await noOverflow(page);
  await page.reload();await idle(page);assert.equal(await branch.inputValue(),OTHER,'Reload keeps selected scope');
  await switchBranch(page,MAIN);await page.getByText('Main scope customer',{exact:true}).waitFor();
  await navigateMain(page,'Billing');await idle(page);await openMenu(page);await layout(page,width);
  await page.screenshot({path:path.join(out,'billing-menu-'+width+'.png'),fullPage:true});
  assert.equal(f.state.writes.length,0,'Scope and navigation never write');
  phase=width+' session guard';
  await page.evaluate(()=>{localStorage.removeItem('vendo_admin_token');window.dispatchEvent(new StorageEvent('storage',{key:'vendo_admin_token',newValue:null}));});
  await page.locator('#erpApp').waitFor({state:'hidden'});assert.equal(await branch.isVisible(),false,'Session teardown also hides branch scope');
  assert.deepEqual(errors,[]);results.push({width,singleSidebarSelector:true,keyboardDisclosure:width<1024,branchSwitch:true,branchPersists:true,lateDetailFenced:true,sessionGuard:true,accountControlsWithMenu:true,overflow:false,writes:0});
  await context.close();
 }
 phase='viewer scope';const viewer=await start(browser,390,'viewer');await idle(viewer.page);await openMenu(viewer.page);assert.equal(await viewer.page.locator('#branchSelect option').count(),1,'Viewer retains only its assigned branch');await layout(viewer.page,390);assert.equal(viewer.f.state.writes.length,0);assert.deepEqual(viewer.errors,[]);await viewer.context.close();
 fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({results,viewerAssignedScope:true},null,2)+'\n');console.log(JSON.stringify({results,viewerAssignedScope:true,out}));
 }finally{await browser.close();}
}
main().catch(error=>{console.error(phase+': '+error.stack);process.exitCode=1;});
