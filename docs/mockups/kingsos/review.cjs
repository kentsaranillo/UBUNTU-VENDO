/* Local prototype review. Never opens or writes to the live gateway. */
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'C:/Users/badtrans/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core');
const fs=require('node:fs');const path=require('node:path');const assert=require('node:assert/strict');
const out=path.join(__dirname,'screens');fs.mkdirSync(out,{recursive:true});
const base=process.env.MOCKUP_URL||'http://127.0.0.1:8766/';
const views=[
 ['overview','Overview'],['users','Live users'],['stations','Stations'],['stations/Coin trace','Coin trace'],['rates','Wi-Fi rates'],['rates/Points rewards','Points rewards'],['rates/Station profiles','Station rate profiles'],['vouchers','Vouchers'],['vouchers/Print templates','Voucher print templates'],['sellers','Sellers'],['sellers/Collectors','Collectors'],['sales','Sales'],['sales/Daily report','Daily report'],['collections','Collections'],['collections/Station balances','Station balances'],['network','Network health'],['network/WAN/Uplinks','WAN balancing'],['network/WAN/Interfaces','WAN interfaces'],['network/WAN/Routing','Policy routing'],['network/WAN/QoS','Bandwidth & QoS'],['network/Customers/DHCP leases','DHCP leases'],['network/Customers/VLANs','Customer VLANs'],['network/Customers/Internet bypass','Internet bypass'],['network/Customers/IPoE / PPPoE','Subscriber accounts'],['network/Diagnostics','Diagnostics'],['network/Changes','Network changes'],['system','General settings'],['system/Portal','Portal settings'],['system/Team','Team access'],['system/Backups','Backup & restore'],['system/Firmware','Station firmware'],['system/API access','Integration API'],['system/Remote access','Remote access'],['system/Updates','Updates'],['activity','Activity'],['portal','Lite portal'],['portal/Neon','Neon portal'],['portal/Ad showcase','Ad showcase'],['portal/Seller portal','Seller portal'],['portal/Collector portal','Collector portal'],['portal/Login','Login']
];
// Route strings containing a slash inside a label are assigned explicitly below.
function args(route){if(route==='network/Customers/IPoE / PPPoE')return ['network','Customers','IPoE / PPPoE'];return route.split('/')}
const slug=s=>s.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/-$/,'');
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
 const page=await browser.newPage({viewport:{width:1440,height:960},deviceScaleFactor:1,reducedMotion:'reduce'});const errors=[],external=[];
 page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(!r.url().startsWith(base)&&!r.url().startsWith('data:'))external.push(r.url())});
 await page.goto(base,{waitUntil:'networkidle'});await page.evaluate(()=>document.fonts.ready);
 const results=[];
 for(const width of [375,414,768,1024,1440]){
  await page.setViewportSize({width,height:width<521?844:960});
  for(const [route,label] of views){
   await page.evaluate(a=>window.KingsOSMockup.route(...a),args(route));
   await page.waitForTimeout(20);
   const audit=await page.evaluate(()=>({overflow:document.documentElement.scrollWidth>innerWidth,content:!!document.querySelector('h1')?.textContent,table:!!document.querySelector('table'),blank:document.querySelector('#content').innerText.trim().length<50,broken:[...document.images].filter(i=>!i.complete||!i.naturalWidth).map(i=>i.alt)}));
   results.push({width,route,...audit});assert(!audit.overflow,`Page overflow at ${width}: ${route}`);assert(!audit.blank,`Blank screen: ${route}`);assert(!audit.broken.length,`Broken images: ${route}`);
   if(width===1440||width===375)await page.screenshot({path:path.join(out,slug(label)+(width===375?'-mobile':'-desktop')+'.png')});
  }
 }
 // Functional sample flows: filtering, row selection, coin trace, batch rates, vouchers, access.
 await page.setViewportSize({width:1440,height:960});
 await page.evaluate(()=>KingsOSMockup.route('users'));
 await page.locator('#tableSearch').fill('Maria');assert.equal(await page.locator('tbody tr[data-row]').count(),1);
 await page.locator('#tableSearch').fill('');await page.locator('tbody .row-select').first().check();await page.getByText('1 selected',{exact:true}).waitFor();
 await page.getByRole('button',{name:'Clear',exact:true}).click();
 await page.locator('tbody [data-action="trace"]').first().click();await page.getByRole('dialog').waitFor();assert.equal(await page.locator('.trace-stage').count(),5);
 await page.screenshot({path:path.join(out,'coin-trace-detail-desktop.png')});await page.getByRole('button',{name:'Close',exact:true}).click();
 await page.evaluate(()=>KingsOSMockup.route('rates','Station profiles'));await page.getByRole('button',{name:'Apply to stations',exact:true}).click();
 await page.getByRole('dialog').getByRole('combobox',{name:'Rate profile',exact:true}).selectOption('Student');await page.getByRole('button',{name:'Preview changes',exact:true}).click();
 await page.getByRole('dialog').getByText('Terminal',{exact:true}).waitFor();await page.screenshot({path:path.join(out,'profile-apply-preview-desktop.png')});
 await page.getByRole('button',{name:'Apply to 1 station',exact:true}).click();await page.evaluate(()=>KingsOSMockup.route('stations'));assert.match(await page.locator('tr[data-row="ST-003"]').innerText(),/Student/);
 await page.evaluate(()=>KingsOSMockup.route('vouchers'));await page.getByRole('button',{name:'Generate',exact:true}).click();await page.getByRole('dialog').getByLabel('Quantity',{exact:true}).fill('3');await page.getByRole('dialog').getByRole('button',{name:'Generate',exact:true}).click();assert.match(await page.locator('.table-foot').innerText(),/39/);
 await page.evaluate(()=>KingsOSMockup.route('network','Customers','IPoE / PPPoE'));await page.locator('tr[data-row="SUB-001"] [data-action="more"]').click();await page.getByRole('menuitem',{name:'Activate / suspend'}).click();assert.match(await page.locator('tr[data-row="SUB-001"]').innerText(),/Suspended/);
 await page.evaluate(()=>KingsOSMockup.route('portal'));await page.getByRole('button',{name:'INSERT COIN',exact:true}).click();await page.getByRole('button',{name:'Simulate ₱5 coin'}).click();await page.getByRole('dialog').getByText('Coin credited',{exact:true}).waitFor();await page.getByRole('button',{name:'Done',exact:true}).click();
 await page.evaluate(()=>KingsOSMockup.route('network','Diagnostics'));await page.getByRole('button',{name:'Save changes',exact:true}).click();assert.match(await page.locator('#diagnosticResult').innerText(),/0% loss/);
 // Mobile sticky columns survive horizontal + vertical scroll, navigation is keyboard accessible.
 await page.setViewportSize({width:375,height:844});await page.evaluate(()=>KingsOSMockup.route('users'));
 const sticky=await page.evaluate(()=>{const s=document.querySelector('.table-scroll');s.scrollLeft=500;s.scrollTop=250;const r=s.getBoundingClientRect(),f=document.querySelector('tbody .identity').getBoundingClientRect(),a=document.querySelector('tbody .actions').getBoundingClientRect(),h=document.querySelector('thead').getBoundingClientRect();return {identity:Math.abs(f.left-r.left)<2,actions:Math.abs(a.right-r.right)<2,header:Math.abs(h.top-r.top)<2};});assert(sticky.identity&&sticky.actions&&sticky.header,JSON.stringify(sticky));
 await page.locator('tbody [data-action="trace"]').nth(10).click({force:true});await page.screenshot({path:path.join(out,'coin-trace-detail-mobile.png')});await page.keyboard.press('Escape');
 await page.getByRole('button',{name:'Open menu',exact:true}).click();await page.screenshot({path:path.join(out,'navigation-mobile.png')});await page.keyboard.press('Escape');assert.equal(await page.locator('body.nav-open').count(),0);
 assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
 const report={pass:true,screens:views.length,viewports:[375,414,768,1024,1440],checks:results.length,flows:['table search','selection','coin trace','rate profile preview and apply','voucher generation','subscriber suspension','coin simulation','diagnostic','sticky headers and columns','mobile menu'],sticky,externalRequests:external,pageErrors:errors,results};
 fs.writeFileSync(path.join(__dirname,'review.json'),JSON.stringify(report,null,2));
 // Gallery is also available offline and links into every interactive screen.
 fs.writeFileSync(path.join(__dirname,'gallery.html'),`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>KingsOS · Screen gallery</title><style>body{margin:0;background:#f3f6fa;color:#1c2940;font:14px system-ui,sans-serif}header{padding:28px 36px;background:#102033;color:#fff;display:flex;justify-content:space-between;align-items:center}h1{font-size:26px;letter-spacing:-1px;margin:0}header p{color:#b5cbde;font-size:12px;margin:7px 0 0}a{color:#08735d;text-decoration:none}.open{color:#4ee2bd;border:1px solid #3b716c;padding:10px 15px;border-radius:7px}.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:20px;padding:24px 36px}.card{background:#fff;border:1px solid #dce5ef;border-radius:10px;overflow:hidden}.card img{width:100%;display:block;border-bottom:1px solid #e2e8f0}.card span{display:flex;padding:13px 15px;align-items:center;justify-content:space-between;font-size:12px;font-weight:600}.card b{font-size:10px;color:#6b7f96;font-weight:400}@media(max-width:900px){.grid{grid-template-columns:repeat(2,minmax(0,1fr));padding:20px;gap:12px}header{padding:22px}}@media(max-width:520px){.grid{grid-template-columns:1fr}header{display:block}.open{display:inline-block;margin-top:15px}}</style><header><div><h1>KingsOS <span style="font-weight:400;color:#9bb6cf">/ Interface preview</span></h1><p>${views.length} screens · Desktop & mobile · Sample data only</p></div><a class="open" href="index.html">Open interactive mockup ↗</a></header><main class="grid">${views.map(([r,label],i)=>`<a class="card" href="index.html#${args(r).map(encodeURIComponent).join('/')}"><img src="screens/${slug(label)}-desktop.png" alt="${label}" loading="lazy"><span>${String(i+1).padStart(2,'0')} &nbsp; ${label}<b>Open ↗</b></span></a>`).join('')}</main></html>`);
 await page.setViewportSize({width:1800,height:1200});await page.goto(base+'gallery.html');await page.locator('img').evaluateAll(images=>images.forEach(i=>i.loading='eager'));await page.waitForFunction(()=>[...document.images].every(i=>i.complete));await page.screenshot({path:path.join(__dirname,'all-screens.png'),fullPage:true});
 await browser.close();console.log(JSON.stringify({...report,results:undefined}));
})().catch(e=>{console.error(e);process.exit(1)});
