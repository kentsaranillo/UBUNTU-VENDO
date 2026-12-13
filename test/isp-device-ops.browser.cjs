'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), os=require('node:os'), http=require('node:http');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {toolsFixture}=require('./fixtures/isp-dashboard-tools.cjs');
const root=path.resolve(__dirname,'..'), out=process.env.QA_OUTPUT||path.join(os.tmpdir(),'vendo-device-ops');
const ids={device:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',second:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',profile:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',snapshot:'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',image:'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',rollout:'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'};
async function installMock(page,{readonly=false,initial='diagnostics'}={}) {
  await page.evaluate(({ids,readonly,initial})=>{
    window.mock={writes:[],live:true,readonly,failApply:true,defer:false,resolve:null};
    const identity={manufacturer:'VSOL',model:'Test ONU',oui:'ABC123',product_class:'TEST',hardware_version:'A1',software_version:'1.0',serial:'ONU-TEST-001'};
    const device={id:ids.device,revision:7,acs_id:'test-onu',identity}, second={...device,id:ids.second,identity:{...identity,serial:'ONU-TEST-002'}};
    const now='2026-12-12T02:00:00.000Z', sha='a'.repeat(64);
    const profile={id:ids.profile,name:'Home configuration',identity,enabled:true,qualified:false,revision:3,parameters:[{path:'Device.WiFi.SSID.1.SSID',label:'WiFi name',type:'xsd:string',source:'literal',value:'Kingslink'}],last_test:{id:'job-proof',state:'observed',can_qualify:true,updated_at:now}};
    const image={id:ids.image,name:'Vendor image',...identity,from_version:'1.0',to_version:'1.1',file_name:'test.bin',size_bytes:4,sha256:sha,vendor_reference:'https://vendor.test/release',state:'approved',revision:2};
    const policy={enabled:true,missed_multiplier:3,min_delay_seconds:180,boot_threshold:3,boot_window_seconds:900,revision:4};
    const mock=window.mock;mock.device=device;mock.profile=profile;mock.image=image;mock.rollouts=[];
    const copy=value=>JSON.parse(JSON.stringify(value));
    mock.api=async(url,init={})=>{
      const u=new URL(url,location.origin),route=u.pathname.split('/').pop(),write=init.method==='POST';
      if(u.searchParams.get('branch')!=='branch-test')throw Error('Missing branch');
      let body=null;if(write){body=typeof init.body==='string'?JSON.parse(init.body):{binary:true,size:init.body.size,sha256:init.headers['x-firmware-sha256']};mock.writes.push({route,body,raw:typeof init.body==='string'?init.body:null});if(mock.readonly)throw Object.assign(Error('Forbidden'),{status:403});}
      if(mock.defer&&route==='device-diagnostics')return new Promise(resolve=>{mock.resolve=()=>resolve({device,checks:[{label:'STALE PRIVATE EVIDENCE',state:'good',summary:'Do not show after navigation'}],permissions:{refresh:true}});});
      if(route==='tr069')return {devices:[device,second],page:{total:2,limit:25,offset:0}};
      if(route==='device-profiles')return {profiles:[copy(profile)],permissions:{manage:!mock.readonly}};
      if(route==='device-configuration')return {device,parameters:[{path:'Device.DeviceInfo.SerialNumber',type:'xsd:string',value:'ONU-TEST-001',writable:false},{path:'Device.WiFi.SSID.1.SSID',label:'WiFi name',type:'xsd:string',value:'Kingslink',writable:true},{path:'Device.PPP.Interface.1.Password',label:'PPP password',type:'xsd:string',secret:true,writable:true},{path:'Device.PPP.Interface.1.Username',label:'PPP username',type:'xsd:string',value:'test-user',writable:true}],sampled_at:now};
      if(route==='device-profile-save'){Object.assign(profile,body,{id:ids.profile,identity,revision:profile.revision+1});return {profile:copy(profile)};}
      if(route==='device-config-preview')return {fingerprint:'preview-config',compatible:true,violations:[],changes:[{path:'Device.WiFi.SSID.1.SSID',label:'WiFi name',before:'Old WiFi',after:'Kingslink'},{path:'Device.PPP.Interface.1.Password',secret:true,before:'NEVER-LEAK-OLD',after:'NEVER-LEAK-NEW'}],requires_manual_proof:true};
      if(route==='device-profile-apply'){if(mock.failApply){mock.failApply=false;throw Object.assign(Error('Connection lost after submission'),{status:503});}return {job:{id:'queued-job',state:'queued'},replayed:true};}
      if(route==='device-profile-qualify'){profile.qualified=true;return {profile:copy(profile)};}
      if(route==='device-history')return {snapshots:[{id:ids.snapshot,created_at:now,identity,values:[]}],events:[{id:'event',created_at:now,actor:'Operator',action:'Configuration write',state:'uncertain',changes:[{path:'Device.PPP.Interface.1.Password',before:'NEVER-LEAK-OLD',after:'NEVER-LEAK-NEW',secret:true}]}],page:{offset:0,limit:25,total:1,has_next:false},permissions:{restore:!mock.readonly}};
      if(route==='device-config-restore')return {job:{id:'restore-job',state:'pending'}};
      if(route==='device-diagnostics')return {device,checks:[{key:'acs',label:'ACS inform',state:'good',summary:'Inform received recently',observed_at:now},{key:'optics',label:'Optical signal',state:'warning',summary:'Low signal observed',observed_at:now,next_action:'Inspect connectors before changing ONU settings'},{key:'service',label:'Service access',state:'unknown',summary:'No direct internet evidence',observed_at:now,next_action:'Verify with the customer'}],incidents:[{id:'incident',name:'PON link warning',state:'open',last_seen_at:now}],sampled_at:now,permissions:{refresh:!mock.readonly}};
      if(route==='device-alert-policy'){if(write){Object.assign(policy,body);policy.revision++;}return {policy:copy(policy),permissions:{configure:!mock.readonly}};}
      if(route==='diagnostic-refresh')return {job:{state:'queued'}};
      if(route==='device-firmware')return {packages:[copy(image)],rollouts:copy(mock.rollouts),permissions:{manage:!mock.readonly},delivery:{state:'ready'}};
      if(route==='device-firmware-register'){Object.assign(image,body,{id:ids.image,state:'staged',revision:3});return {package:copy(image),upload_url:'/api/admin/isp/device-firmware-upload?branch=branch-test&id='+ids.image};}
      if(route==='device-firmware-upload'){image.state='uploaded';image.revision++;return {package:copy(image)};}
      if(route==='device-firmware-review'){image.state=body.approved?'approved':'revoked';image.revision++;return {package:copy(image)};}
      if(route==='device-rollout-preview')return {fingerprint:'preview-rollout',compatible:true,violations:[],summary:'Two exact identity targets; one test device first.'};
      if(route==='device-rollout-create'){mock.rollouts=[{...body,id:ids.rollout,name:'Test rollout',state:'draft',revision:1,counts:{queued:2}}];return {rollout:copy(mock.rollouts[0])};}
      if(route==='device-rollout-detail')return {rollout:{...copy(mock.rollouts[0]),targets:[{device_id:ids.device,canary:true,state:'queued',job_id:'task-001',job_state:'uncertain',identity},{device_id:ids.second,canary:false,state:'waiting',identity:null}]},events:[{id:'event',actor:'Operator',action:'rollout_started',created_at:now}]};
      if(route==='device-rollout-action'){const r=mock.rollouts[0];r.state=body.action==='start'?'canary_review':body.action==='expand'?'running':body.action==='cancel'?'cancelled':'paused';r.revision++;return {rollout:copy(r)};}
      throw Error('Unexpected endpoint '+route);
    };
    mock.open=next=>window.VendoDeviceOps.open({api:mock.api,branch:'branch-test',device,initial:next||initial,valid:()=>mock.live});
    mock.open();
  },{ids,readonly,initial});
  await idle(page);
}
async function idle(page){await page.waitForFunction(()=>document.querySelector('.dop-dialog')?.getAttribute('aria-busy')==='false');}
async function click(page,action,value){const selector='[data-dop-action="'+action+'"]'+(value?'[data-value="'+value+'"]':'');await page.locator(selector).first().click();if(!['done','close'].includes(action))await idle(page);}
async function tab(page,name){await click(page,'tab',name);}
async function submit(page,kind){await page.locator('[data-dop-form="'+kind+'"] button[type=submit]').click();await idle(page);}
async function noOverflow(page){const issue=await page.evaluate(()=>{const d=document.querySelector('.dop-dialog');return {viewport:document.documentElement.scrollWidth>innerWidth+1,dialog:d.scrollWidth>d.clientWidth+1};});assert.deepEqual(issue,{viewport:false,dialog:false});}
async function writes(page,route){return page.evaluate(route=>mock.writes.filter(v=>v.route===route),route);}
(async()=>{
  fs.mkdirSync(out,{recursive:true});
  const server=http.createServer((req,res)=>{
    const name=req.url.split('?')[0];
    if(name==='/isp-device-ops.js'||name==='/isp-device-ops.css'){res.setHeader('content-type',name.endsWith('.js')?'text/javascript':'text/css');res.end(fs.readFileSync(path.join(root,'public',name.slice(1))));return;}
    res.setHeader('content-type','text/html;charset=utf-8');res.end('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/isp-device-ops.css"><script src="/isp-device-ops.js"></script><style>body{font-family:Arial,sans-serif;background:#eef4f5;margin:0;padding:1rem}h1{font-size:1.25rem}</style></head><body><h1>ISP dashboard</h1></body></html>');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+server.address().port;
  const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
  try {
    for(const width of (process.env.QA_WIDTHS||'320,390,768,1600').split(',').map(Number)){
      const page=await browser.newPage({viewport:{width,height:900}}),errors=[];page.on('pageerror',error=>errors.push(error.message));
      await page.goto(url);await installMock(page);
      await page.getByText('Inspect connectors before changing ONU settings',{exact:false}).waitFor();await noOverflow(page);
      await page.screenshot({path:path.join(out,'diagnostics-'+width+'.png')});
      await page.locator('.dop-advanced summary').click();await page.locator('[name=missed_multiplier]').fill('5');await submit(page,'policy');
      assert.equal((await writes(page,'device-alert-policy'))[0].body.missed_multiplier,5);
      await tab(page,'profiles');await click(page,'profile-new');
      await page.locator('[name=profile_name]').fill('Compact WiFi');
      await page.locator('[name=parameter_enabled_1]').check();await page.locator('[name=parameter_value_1]').fill('Kingslink-New');
      await page.locator('[name=parameter_enabled_2]').check();await page.locator('[name=parameter_source_2]').selectOption('pppoe_password');
      await submit(page,'profile');
      const saved=(await writes(page,'device-profile-save'))[0].body;assert.match(saved.request_id,/^[a-f0-9-]{36}$/);
      assert.deepEqual(saved.parameters,[{path:'Device.WiFi.SSID.1.SSID',source:'literal',value:'Kingslink-New'},{path:'Device.PPP.Interface.1.Password',source:'pppoe_password'}]);
      await click(page,'profile-test');assert.equal(await page.getByText('NEVER-LEAK-NEW',{exact:false}).count(),0);await noOverflow(page);
      await page.screenshot({path:path.join(out,'profile-review-'+width+'.png')});
      await click(page,'config-submit');await page.getByText('Connection lost after submission',{exact:false}).waitFor();
      assert.equal(await page.locator('[data-dop-action=tab]:enabled').count(),0);
      await click(page,'retry');const attempts=await writes(page,'device-profile-apply');assert.equal(attempts.length,2);assert.equal(attempts[0].raw,attempts[1].raw);assert.match(attempts[0].body.request_id,/^[a-f0-9-]{36}$/);
      await page.getByText('Queued and uncertain states do not confirm device application.',{exact:false}).waitFor();
      await click(page,'profile-qualify');await page.locator('[name=qualification_reason]').fill('Verified saved SSID and subscriber authentication on the test ONU');await page.locator('[name=manual_verified]').check();await submit(page,'qualify');
      const qualify=(await writes(page,'device-profile-qualify'))[0].body;assert.equal(qualify.manual_verified,true);assert.match(qualify.reason,/Verified saved/);
      await tab(page,'history');await page.locator('.dop-table-wrap details summary').click();assert.equal(await page.getByText('NEVER-LEAK-OLD',{exact:false}).count(),0);
      await click(page,'snapshot-preview');await click(page,'config-submit');assert.equal((await writes(page,'device-config-restore'))[0].body.expected_preview,'preview-config');
      await tab(page,'firmware');await click(page,'firmware-new');
      await page.locator('[name=firmware_file]').setInputFiles({name:'test.bin',mimeType:'application/octet-stream',buffer:Buffer.from('test')});
      await page.locator('[name=firmware_name]').fill('Reviewed test image');await page.locator('[name=firmware_to_version]').fill('1.1');await page.locator('[name=firmware_sha256]').fill('a'.repeat(64));await page.locator('[name=firmware_vendor_reference]').fill('https://vendor.test/release');await submit(page,'firmware');
      const registered=(await writes(page,'device-firmware-register'))[0].body;assert.equal(registered.size_bytes,4);assert.match(registered.request_id,/^[a-f0-9-]{36}$/);assert.equal((await writes(page,'device-firmware-upload'))[0].body.binary,true);
      await click(page,'firmware-review');await page.locator('[name=firmware_reason]').fill('Vendor checksum and exact target hardware verified');await page.locator('[name=vendor_image_confirmed]').check();await submit(page,'firmware-review');
      assert.equal((await writes(page,'device-firmware-review'))[0].body.vendor_image_confirmed,true);
      await click(page,'rollout-new');await page.locator('[name=window_start]').fill('2026-12-13T01:00');await page.locator('[name=window_end]').fill('2026-12-13T03:00');
      await page.locator('[data-rollout-device="'+ids.device+'"]').check();await page.locator('[data-rollout-device="'+ids.second+'"]').check();await submit(page,'rollout');
      assert.equal((await writes(page,'device-rollout-preview'))[0].body.window_start,'2026-12-12T17:00:00.000Z');
      await click(page,'rollout-create');assert.equal((await writes(page,'device-rollout-action')).length,0);await noOverflow(page);await page.screenshot({path:path.join(out,'firmware-'+width+'.png')});
      await click(page,'rollout-action',ids.rollout+'|start');await page.locator('[name=rollout_reason]').fill('Begin reviewed test group in maintenance window');await submit(page,'rollout-action');
      assert.equal((await writes(page,'device-rollout-action'))[0].body.action,'start');
      await page.locator('[data-dop-action=rollout-action][data-value$="|expand"]').waitFor({state:'visible'});assert.equal((await writes(page,'device-rollout-action')).length,1);
      await click(page,'rollout-detail');await page.getByText('Assignment no longer in this branch',{exact:true}).waitFor();await page.getByText('uncertain',{exact:true}).waitFor();await noOverflow(page);await click(page,'back');
      await click(page,'done');assert.equal(await page.locator('dialog').count(),0);
      await page.evaluate(()=>{mock.readonly=true;mock.open('profiles');});await idle(page);assert.equal(await page.locator('[data-dop-action=profile-new]:enabled').count(),0);
      const before=await page.evaluate(()=>mock.writes.length);await tab(page,'firmware');assert.equal(await page.locator('[data-dop-action=firmware-new]:enabled').count(),0);await tab(page,'history');assert.equal(await page.locator('[data-dop-action=snapshot-preview]:enabled').count(),0);await tab(page,'diagnostics');assert.equal(await page.locator('[data-dop-action=diagnostic-refresh]:enabled').count(),0);assert.equal(await page.evaluate(()=>mock.writes.length),before);
      await page.evaluate(()=>{mock.defer=true;mock.open('diagnostics');});await page.waitForFunction(()=>!!mock.resolve);await page.evaluate(()=>{mock.live=false;mock.resolve();});await page.waitForSelector('.dop-dialog',{state:'detached'});assert.equal(await page.getByText('STALE PRIVATE EVIDENCE').count(),0);
      assert.deepEqual(errors,[]);await page.close();console.log('PASS device operations UI '+width+'px: profiles, retry, history, diagnostics, firmware, readonly, stale scope');
    }
    for(const width of [390,1600]){
      const context=await browser.newContext({viewport:{width,height:1000}}),page=await context.newPage(),f=await toolsFixture(page),[branch,,customer,,,,,,service]=f.ids;let upload=null;
      await context.addInitScript(()=>localStorage.setItem('vendo_admin_token','qa'));
      await page.route('http://erp.test/api/admin/isp/device-firmware-upload?**',async route=>{upload={authorization:route.request().headers().authorization,contentType:route.request().headers()['content-type'],body:route.request().postDataBuffer().toString()};return route.fulfill({contentType:'application/json',body:JSON.stringify({ok:true})});});
      await page.route('http://erp.test/api/admin/isp/customer-directory?**',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({clients:[{id:customer,name:'Maria Santos',reference:'C-001',revision:1,services:[{id:service,name:'Fiber 100'}],balance_centavos:0}],total:1,page:0,size:25})}));
      await page.route('http://erp.test/api/admin/isp/customer-connection?**',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({services:[{id:service,name:'Fiber 100'}],connection:{service:{id:service},billing:{},session:{},fiber:null,onus:[]}})}));
      await page.goto('http://erp.test/isp#network/tr069');await page.getByRole('heading',{name:'TR-069 devices',exact:true}).waitFor();
      await page.evaluate(()=>{mock={opened:null};window.VendoDeviceOps.open=options=>{mock.opened=options;return {destroy(){}};};});
      await page.locator('[data-isp-device-ops=""]').click();assert.equal(await page.evaluate(()=>mock.opened.initial),'profiles');assert.equal(await page.evaluate(()=>mock.opened.valid()),true);
      await page.evaluate(async()=>{await mock.opened.api('/api/admin/isp/device-firmware-upload?branch='+mock.opened.branch+'&id=test',{method:'POST',headers:{'content-type':'application/octet-stream','x-firmware-sha256':'a'.repeat(64)},body:new Blob(['firmware-test'])});});
      assert.deepEqual(upload,{authorization:'Bearer qa',contentType:'application/octet-stream',body:'firmware-test'});
      await page.locator('[data-isp-device-ops="'+f.trId+'"]').click();assert.equal(await page.evaluate(()=>mock.opened.device.id),f.trId);
      await page.locator('#erpSearch').fill('no-device-matches-this-query');await page.getByText('No ACS devices in this scope.',{exact:true}).first().waitFor();await page.locator('#erpSearch').fill('');
      await page.goto('http://erp.test/isp#customers');await page.getByRole('button',{name:'Maria Santos',exact:true}).click();await page.locator('.onu-connection-panel [data-action=device-tools]').waitFor();
      await page.evaluate(()=>{mock={opened:null};window.VendoDeviceOps.open=options=>{mock.opened=options;return {destroy(){}};};});await page.locator('.onu-connection-panel [data-action=device-tools]').click();assert.equal(await page.evaluate(()=>mock.opened.service),service);assert.equal(await page.evaluate(()=>mock.opened.initial),'diagnostics');assert.equal(await page.evaluate(()=>mock.opened.valid()),true);
      await page.locator('[data-view=network]').click();assert.equal(await page.evaluate(()=>mock.opened.valid()),false);assert.deepEqual(f.errors,[]);await context.close();console.log('PASS actual ISP shell '+width+'px: toolbar, device row, common search, customer connection, binary authenticated API');
    }
    console.log('Screenshots: '+out);
  } finally {await browser.close();await new Promise(resolve=>server.close(resolve));}
})().catch(error=>{console.error(error);process.exitCode=1;});
