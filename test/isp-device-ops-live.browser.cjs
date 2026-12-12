'use strict';
// Opt-in native HTTP rehearsal. Requires an isolated erp-qa-fixture with VENDO_QA_ONU=1.
// The only allowed app ports are loopback 13089 (tunnel) and 3089 (native fixture).
// Never reads production credentials, connects to ACS directly, or starts a rollout.
// Usage: node test/isp-device-ops-live.browser.cjs <connection.json|-> [screenshot-directory]
// Or set VENDO_DEVICE_OPS_METADATA / ERP_FIXTURE_METADATA; '-' reads JSON from stdin.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createHash,randomUUID}=require('node:crypto');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
let phase='metadata';
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const fail=code=>{const error=Error(code);error.rehearsalCode=code;throw error;};
const verify=(condition,code)=>{if(!condition)fail(code);};
function fixtureMetadata(){
  const file=process.argv[2]||process.env.VENDO_DEVICE_OPS_METADATA||process.env.ERP_FIXTURE_METADATA;
  let text;try{text=file&&file!=='-'?fs.readFileSync(file,'utf8'):process.stdin.isTTY?null:fs.readFileSync(0,'utf8');}catch{fail('METADATA_READ_FAILED');}
  verify(typeof text==='string'&&text.length>1&&text.length<16384,'METADATA_REQUIRED');
  let meta;try{meta=JSON.parse(text);}catch{fail('METADATA_INVALID');}
  let base,server;try{base=new URL(meta.base);server=new URL(meta.server_base);}catch{fail('FIXTURE_ORIGIN_INVALID');}
  const loopback=u=>['127.0.0.1','localhost','[::1]'].includes(u.hostname)&&u.protocol==='http:'&&u.pathname==='/'&&!u.username&&!u.password&&!u.search&&!u.hash;
  verify(loopback(base)&&['13089','3089'].includes(base.port),'ISOLATED_APP_ORIGIN_REQUIRED');
  verify(loopback(server)&&server.port==='3089','ISOLATED_SERVER_ORIGIN_REQUIRED');
  verify(meta.simulated_acs===true,'VIRTUAL_ACS_REQUIRED');
  for(const key of ['branch','customer_id','service_id','device_id'])verify(typeof meta[key]==='string'&&/^[a-f0-9-]{36}$/i.test(meta[key]),'FIXTURE_IDS_REQUIRED');
  verify(typeof meta.token==='string'&&meta.token.length>10,'FIXTURE_TOKEN_REQUIRED');
  return {...meta,base:base.origin};
}
async function main(){
  const meta=fixtureMetadata(),out=process.argv[3]||process.env.QA_OUTPUT||path.join(os.tmpdir(),'vendo-device-ops-live');
  fs.mkdirSync(out,{recursive:true});
  const endpoint=route=>'/api/admin/isp/'+route+(route.includes('?')?'&':'?')+'branch='+encodeURIComponent(meta.branch);
  async function api(route,body,expected){
    const response=await fetch(meta.base+endpoint(route),{method:body===undefined?'GET':'POST',redirect:'error',signal:AbortSignal.timeout(20000),headers:{authorization:'Bearer '+meta.token,origin:meta.base,...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
    verify(expected?response.status===expected:response.ok,'HTTP_'+route.split('?')[0].replaceAll('-','_').toUpperCase()+'_'+response.status);
    let value;try{value=await response.json();}catch{fail('INVALID_API_JSON');}return value;
  }
  const fleet=()=>api('tr069?q='+encodeURIComponent('QAONU0001')+'&limit=25&offset=0');
  async function waitEvidence(label,read,accept){
    const end=Date.now()+90000;let iteration=0;
    while(Date.now()<end){const value=await read();if(accept(value))return value;if(iteration++%4===0)await api('tr069-sync',{},202);await pause(750);}
    fail(label+'_OBSERVATION_TIMEOUT');
  }
  async function idle(page){await page.waitForFunction(()=>document.querySelector('.dop-dialog')?.getAttribute('aria-busy')==='false');}
  async function click(page,action,value){const button=page.locator('.dop-dialog [data-dop-action="'+action+'"]'+(value?'[data-value="'+value+'"]':''));await button.first().click();if(!['done','close'].includes(action))await idle(page);}
  async function submit(page,kind,route){
    const response=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/admin/isp/'+route&&r.request().method()==='POST');
    await page.locator('.dop-dialog [data-dop-form="'+kind+'"] button[type=submit]').click();const result=await response;verify(result.ok(),'UI_'+route.replaceAll('-','_').toUpperCase()+'_'+result.status());const value=await result.json();await idle(page);return value;
  }
  async function overflow(page){verify(!await page.evaluate(()=>{const dialog=document.querySelector('.dop-dialog');return document.documentElement.scrollWidth>innerWidth+1||dialog&&dialog.scrollWidth>dialog.clientWidth+1;}),'HORIZONTAL_OVERFLOW');}
  async function screenshot(page,name,width){await overflow(page);await page.screenshot({path:path.join(out,name+'-'+width+'.png')});}
  phase='virtual_acs_cache';await api('tr069-sync',{},202);
  const discovered=await waitEvidence('FIXTURE_CACHE',fleet,data=>data.runtime?.state==='ready'&&data.devices?.some(d=>d.id===meta.device_id&&d.identity?.oui&&d.identity?.hardware_version&&d.identity?.product_class));
  let device=discovered.devices.find(d=>d.id===meta.device_id);
  verify(device.identity.manufacturer==='QA vendor'&&device.identity.model==='QA virtual ONU'&&device.identity.serial==='QAONU0001','EXACT_VIRTUAL_DEVICE_REQUIRED');
  const firmwareJobsBefore=new Set((discovered.jobs||[]).filter(j=>j.operation==='firmware').map(j=>j.id));
  phase='monitor_enrollment';
  const enrollment=await api('onu-enroll',{request_id:randomUUID(),customer_id:meta.customer_id,service_id:meta.service_id,device_id:device.id,expected_revision:device.revision,expected_serial:device.identity.serial,profile:'monitor'},202);
  await waitEvidence('MONITOR_REFRESH',()=>api('onu-enrollment?id='+encodeURIComponent(enrollment.enrollment.id)),data=>data.verified===true&&data.enrollment?.state==='observed');
  device=(await fleet()).devices.find(d=>d.id===meta.device_id);verify(device?.service_id===meta.service_id,'ENROLLMENT_LINK_NOT_RECORDED');
  const baselineRollouts=new Set(((await api('device-firmware')).rollouts||[]).map(r=>r.id)),registered=new Set();
  const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
  try{
    for(const width of [390,1600]){
      phase='gui_open_'+width;
      const context=await browser.newContext({viewport:{width,height:1000}}),page=await context.newPage(),errors=[];let blockedRequest=false;
      page.setDefaultTimeout(30000);page.on('pageerror',()=>errors.push('BROWSER_PAGE_ERROR'));
      await context.addInitScript(token=>localStorage.setItem('vendo_admin_token',token),meta.token);
      await page.route('**/*',route=>{const u=new URL(route.request().url());if(u.origin!==meta.base||['/api/admin/isp/device-rollout-create','/api/admin/isp/device-rollout-action','/api/admin/isp/device-rollout-preview'].includes(u.pathname)){blockedRequest=true;return route.abort('blockedbyclient');}return route.continue();});
      await page.goto(meta.base+'/isp#customers/'+meta.customer_id);
      await page.locator('.onu-connection-panel [data-action=device-tools]').waitFor();await page.locator('.onu-connection-panel [data-action=device-tools]').click();await idle(page);
      verify(await page.getByRole('heading',{name:'Guided troubleshooting',exact:true}).count()===1,'DEVICE_WORKSPACE_NOT_OPEN');
      const diagnostics=await api('device-diagnostics?device='+meta.device_id);verify(diagnostics.device.id===meta.device_id&&diagnostics.checks.length>=5,'DIAGNOSTIC_CHAIN_MISSING');verify(diagnostics.internet_verified===false,'DIAGNOSTICS_MUST_NOT_CLAIM_INTERNET');
      await screenshot(page,'diagnostics',width);
      phase='profile_save_'+width;
      await click(page,'tab','profiles');await click(page,'profile-new');
      const profileName='QA exact model '+width+' '+Date.now(),ssid='QA Kingslink '+width;
      await page.locator('.dop-dialog [name=profile_name]').fill(profileName);
      const ssidParameter=page.locator('.dop-parameter[data-path="Device.WiFi.SSID.1.SSID"]');await ssidParameter.locator('input[type=checkbox]').check();await ssidParameter.locator('input:not([type=checkbox])').fill(ssid);
      const saved=await submit(page,'profile','device-profile-save'),profile=saved.profile;verify(profile?.id&&profile.parameters.length===1&&!profile.parameters[0].secret,'NONSECRET_PROFILE_NOT_SAVED');
      phase='profile_test_'+width;
      await click(page,'profile-test',profile.id);verify(await page.getByRole('heading',{name:'Review profile test',exact:true}).count()===1,'PROFILE_DIFF_REVIEW_MISSING');await screenshot(page,'profile-review',width);
      const applying=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/admin/isp/device-profile-apply'&&r.request().method()==='POST');await click(page,'config-submit');const appliedResponse=await applying;verify(appliedResponse.status()===202,'PROFILE_TEST_NOT_QUEUED');const applied=await appliedResponse.json();
      await waitEvidence('PROFILE_READBACK',fleet,data=>data.jobs?.some(j=>j.id===applied.job.id&&j.state==='observed'));
      const configuration=await api('device-configuration?device='+meta.device_id);verify(configuration.parameters.some(p=>p.path==='Device.WiFi.SSID.1.SSID'&&p.value===ssid),'PROFILE_SSID_READBACK_MISMATCH');
      phase='profile_qualify_'+width;await click(page,'refresh');await click(page,'profile-qualify',profile.id);await page.locator('.dop-dialog [name=qualification_reason]').fill('Isolated virtual CPE: later ACS contact and exact non-secret SSID readback verified.');const qualified=await submit(page,'qualify','device-profile-qualify');verify(qualified.profile?.qualified===true,'PROFILE_QUALIFICATION_NOT_RECORDED');
      phase='history_'+width;await click(page,'tab','history');
      const history=await api('device-history?device='+meta.device_id);verify(history.snapshots?.length>0&&history.events?.some(v=>v.job_id===applied.job.id),'PROFILE_HISTORY_MISSING');verify(!JSON.stringify(history).includes('QA-PRIVATE-KEY'),'SECRET_EXPOSED_IN_HISTORY');
      phase='firmware_upload_'+width;await click(page,'tab','firmware');await click(page,'firmware-new');
      const bytes=Buffer.from('FICTIONAL QA IMAGE; NEVER DEPLOY; '+width+'; '+Date.now()),sha=createHash('sha256').update(bytes).digest('hex');
      await page.locator('.dop-dialog [name=firmware_file]').setInputFiles({name:'qa-fixture-'+width+'.bin',mimeType:'application/octet-stream',buffer:bytes});
      await page.locator('.dop-dialog [name=firmware_name]').fill('QA FICTIONAL IMAGE - DO NOT DEPLOY '+width);await page.locator('.dop-dialog [name=firmware_to_version]').fill('QA-NOT-A-REAL-RELEASE-'+width);await page.locator('.dop-dialog [name=firmware_sha256]').fill(sha);await page.locator('.dop-dialog [name=firmware_vendor_reference]').fill('Isolated fixture bytes only. Simulated image review; no vendor image and no hardware deployment.');
      const registeredResponse=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/admin/isp/device-firmware-register'&&r.request().method()==='POST'),uploadedResponse=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/admin/isp/device-firmware-upload'&&r.request().method()==='POST');
      await page.locator('.dop-dialog [data-dop-form=firmware] button[type=submit]').click();const registrationResponse=await registeredResponse;verify(registrationResponse.status()===201,'FIRMWARE_REGISTRATION_FAILED');const registration=await registrationResponse.json(),packageId=registration.package.id;registered.add(packageId);
      const uploadResponse=await uploadedResponse;verify(uploadResponse.ok(),'FIRMWARE_BINARY_UPLOAD_FAILED');verify(uploadResponse.request().headers()['content-type']==='application/octet-stream','FIRMWARE_UPLOAD_NOT_BINARY');verify(createHash('sha256').update(uploadResponse.request().postDataBuffer()).digest('hex')===sha,'FIRMWARE_TRANSPORT_HASH_MISMATCH');await idle(page);
      let image=(await api('device-firmware')).packages.find(p=>p.id===packageId);verify(image.state==='uploaded'&&image.sha256===sha&&Number(image.size_bytes)===bytes.length,'FIRMWARE_HASH_NOT_VALIDATED');
      phase='firmware_review_'+width;await click(page,'firmware-review',packageId);await page.locator('.dop-dialog [name=firmware_reason]').fill('ISOLATED QA: simulate approval of fictional fixture bytes only; immediately revoke and never dispatch.');await page.locator('.dop-dialog [name=vendor_image_confirmed]').check();const review=await submit(page,'firmware-review','device-firmware-review');verify(review.package?.state==='approved','FIRMWARE_REVIEW_NOT_RECORDED');await screenshot(page,'firmware-review',width);
      image=(await api('device-firmware')).packages.find(p=>p.id===packageId);await api('device-firmware-review',{id:packageId,expected_revision:image.revision,approved:false,reason:'End isolated rehearsal: fictional QA image is not deployable.',vendor_image_confirmed:true});
      const connection=await api('customer-connection?customer='+meta.customer_id+'&service='+meta.service_id);verify(connection.connection?.internet_verified===false&&connection.connection?.billing?.access?.eligible===false,'BILLING_OR_INTERNET_WAS_CHANGED');
      verify(!blockedRequest,'UNEXPECTED_NETWORK_OR_ROLLOUT_REQUEST');verify(errors.length===0,'BROWSER_PAGE_ERROR');verify(await page.locator('iframe').count()===0,'LEGACY_FRAME_OPENED');await overflow(page);await context.close();
      console.log(JSON.stringify({width,nativeHttp:true,nativePostgres:true,virtualAcsOnly:true,monitorEnrollmentObserved:true,profileReadbackQualified:true,diagnostics:true,historyRedacted:true,binaryUploadHashValidated:true,firmwareReviewRevoked:true,rolloutStarted:false,physicalEquipmentUsed:false}));
    }
    phase='final_invariants';const finalFleet=await fleet();verify(!(finalFleet.jobs||[]).some(j=>j.operation==='firmware'&&!firmwareJobsBefore.has(j.id)),'FIRMWARE_TASK_WAS_QUEUED');verify(((await api('device-firmware')).rollouts||[]).every(r=>baselineRollouts.has(r.id)),'ROLLOUT_WAS_CREATED');
  }finally{
    await browser.close().catch(()=>{});let cleanupFailed=false;
    for(const id of registered){try{const image=((await api('device-firmware')).packages||[]).find(p=>p.id===id);if(image?.state==='approved')await api('device-firmware-review',{id,expected_revision:image.revision,approved:false,reason:'Cleanup isolated QA fictional image; never deploy.',vendor_image_confirmed:true});}catch{cleanupFailed=true;}}
    if(cleanupFailed)fail('QA_IMAGE_REVOKE_CLEANUP_FAILED');
  }
  console.log('PASS isolated device operations rehearsal; screenshots saved.');
}
main().catch(error=>{console.error('FAIL isolated device operations rehearsal at '+phase+' / '+(error.rehearsalCode||'CHECK_FAILED'));process.exitCode=1;});
