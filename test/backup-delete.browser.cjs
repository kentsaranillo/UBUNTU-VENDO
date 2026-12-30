'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),{chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core'),setup=require('./fixtures/admin-management.cjs');
const output=process.env.REVIEW_OUTPUT||path.resolve(__dirname,'../output/playwright/backup-delete');
const fixtures=count=>Array.from({length:count},(_,i)=>({name:'qa-backup-'+String(i).padStart(3,'0')+'.dump',size_bytes:1024,created_at:'2026-12-30T09:00:00Z'}));
(async()=>{
 fs.mkdirSync(output,{recursive:true});const browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE}),checks=[];
 try{for(const width of [375,1440]){
  const page=await browser.newPage({viewport:{width,height:900}}),errors=[],writes=[];let rows=fixtures(1001),failAt=0,abortAt=0,delay=false,dialogs=0,accept=true;
  page.on('pageerror',e=>errors.push(e.message));page.on('dialog',async d=>{dialogs++;if(accept)await d.accept();else await d.dismiss();});
  await setup(page);await page.setViewportSize({width,height:900});
  await page.route('http://vendo.test/api/admin/backups',r=>r.fulfill({contentType:'application/json',body:JSON.stringify(rows)}));
  await page.route('http://vendo.test/api/admin/backups/delete-batch',async r=>{
   const names=r.request().postDataJSON().names;writes.push([...names]);assert(names.length>0);
   if(delay)await new Promise(resolve=>setTimeout(resolve,1000));
   if(writes.length===failAt){const deleted=names.slice(0,100);rows=rows.filter(row=>!deleted.includes(row.name));return r.fulfill({status:409,contentType:'application/json',body:JSON.stringify({deleted,deleted_count:deleted.length,error:'A selected backup could not be deleted.'})});}
   rows=rows.filter(row=>!names.includes(row.name));
   if(writes.length===abortAt)return r.abort('failed');
   return r.fulfill({contentType:'application/json',body:JSON.stringify({deleted:names,deleted_count:names.length})});
  });
  await page.evaluate(()=>{refresh=async()=>{renderBackups(await api('/api/admin/backups'));return true;};switchTab('system');});
  await page.locator('#systemTab [data-section-key=backups]').click();await page.evaluate(()=>refresh());
  await page.locator('#selectAllBackups').check();accept=false;await page.locator('#deleteSelectedBackups').click();await page.waitForTimeout(40);assert.equal(writes.length,0);assert.equal(rows.length,1001);accept=true;
  // Select all has no 100-file cap: one confirmation and one request containing
  // every selected name. Polls and repeated clicks must not change that set.
  delay=true;const initial=rows.map(r=>r.name),beforeDialogs=dialogs;
  await page.locator('#deleteSelectedBackups').click();await page.waitForFunction(()=>backupDeleteBusy);
  assert(await page.locator('#deleteSelectedBackups').isDisabled());assert(await page.locator('#selectAllBackups').isDisabled());assert(await page.locator('[data-backup-select]').first().isDisabled());
  await page.evaluate(()=>{renderBackups(Array.from({length:1002},(_,i)=>({name:i===1001?'unselected-new.dump':'qa-backup-'+String(i).padStart(3,'0')+'.dump',size_bytes:1024,created_at:'2026-12-30T09:00:00Z'})));deleteBackupSelection();});
  assert(await page.locator('#selectAllBackups').isDisabled());await page.waitForFunction(()=>!backupDeleteBusy);
  assert.equal(dialogs-beforeDialogs,1);assert.deepEqual(writes.map(r=>r.length),[1001]);assert.deepEqual(writes.flat(),initial);assert.equal(rows.length,0);assert.match(await page.locator('#adminNotice').textContent(),/1001 backups deleted/);assert.equal(await page.locator('[data-backup-select]').count(),0);assert(!writes.flat().includes('unselected-new.dump'));
  // A filesystem failure reports confirmed deletions and retains remaining.
  rows=fixtures(250);writes.length=0;failAt=1;delay=false;await page.evaluate(()=>refresh());await page.locator('#selectAllBackups').check();await page.locator('#deleteSelectedBackups').click();await page.waitForFunction(()=>!backupDeleteBusy);
  assert.deepEqual(writes.map(r=>r.length),[250]);assert.equal(rows.length,150);assert.equal(await page.locator('[data-backup-select]:checked').count(),150);assert.match(await page.locator('#adminNotice').textContent(),/100 of 250 backups confirmed deleted.*could not be deleted/);assert(!await page.locator('#deleteSelectedBackups').isDisabled());
  const retained=rows.map(r=>r.name);writes.length=0;failAt=0;await page.locator('#deleteSelectedBackups').click();await page.waitForFunction(()=>!backupDeleteBusy);assert.deepEqual(writes.flat(),retained);assert.deepEqual(writes.map(r=>r.length),[150]);assert.equal(rows.length,0);
  // A lost HTTP response is not retried: refresh reveals what remains, even
  // when that first request actually completed on the server.
  rows=fixtures(170);writes.length=0;abortAt=1;await page.evaluate(()=>refresh());await page.locator('#selectAllBackups').check();await page.locator('#deleteSelectedBackups').click();await page.waitForFunction(()=>!backupDeleteBusy);
  assert.equal(writes.length,1);assert.equal(rows.length,0);assert.equal(await page.locator('[data-backup-select]:checked').count(),0);assert.match(await page.locator('#adminNotice').textContent(),/0 of 170 backups confirmed deleted.*Stopped/);
  assert(!await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth));assert.deepEqual(errors,[]);
  await page.screenshot({path:path.join(output,'backup-delete-'+width+'.png')});checks.push({width,cancelSafe:true,selectAllInOneRequest:1001,doubleClickBlocked:true,selectionSnapshotPreserved:true,partialFailureReported:true,remainingSelectionRetained:true,ambiguousRequestNotRetried:true,overflow:false,errors});await page.close();
 }}finally{await browser.close();}
 fs.writeFileSync(path.join(output,'results.json'),JSON.stringify(checks,null,2));console.log(JSON.stringify(checks));
})().catch(e=>{console.error(e);process.exitCode=1;});
