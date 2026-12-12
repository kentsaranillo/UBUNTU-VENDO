'use strict';

const test=require('node:test'),assert=require('node:assert/strict');
const config=require('../tools/isp-device-config'),tr069=require('../tools/isp-tr069');
const {randomUUID,randomBytes}=require('node:crypto'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const at='2026-12-12T02:00:00.123Z';
const leaf=(value,writable=true)=>({_value:value,_writable:writable,_timestamp:at});
function raw(){return {_id:'AABBCC-Fixture-001',_lastInform:at,_deviceId:{_OUI:'AABBCC',_ProductClass:'Fixture',_SerialNumber:'001'},Device:{DeviceInfo:{Manufacturer:leaf('Vendor'),ModelName:leaf('Fixture'),HardwareVersion:leaf('HW1'),SoftwareVersion:leaf('1.0'),UpTime:leaf(1234)},ManagementServer:{Password:leaf('ACS-SECRET'),PeriodicInformInterval:leaf(60),PeriodicInformEnable:leaf(true)},WiFi:{SSID:{1:{SSID:leaf('Home')}},AccessPoint:{1:{SSIDReference:leaf('Device.WiFi.SSID.1.'),Security:{KeyPassphrase:leaf('WIFI-SECRET')}}}},PPP:{Interface:{1:{Username:leaf('subscriber'),Password:leaf('PPP-SECRET')}}},Ethernet:{VLANTermination:{1:{VLANID:leaf(4090)}}}}};}

test('configuration extraction caches allowlisted values and secret presence without credentials',()=>{
 const p=tr069.sanitize(raw()),values=p.parameters;
 assert.equal(p.uptime_observed_at,at);assert.equal(p.identity.oui,'AABBCC');assert.equal(p.identity.product_class,'Fixture');assert.equal(p.identity.hardware_version,'HW1');
 assert.equal(values.find(v=>v.path==='Device.ManagementServer.PeriodicInformInterval').value,60);
 assert.equal(values.find(v=>v.path==='Device.PPP.Interface.1.Username').value,'subscriber');
 for(const path of ['Device.PPP.Interface.1.Password','Device.WiFi.AccessPoint.1.Security.KeyPassphrase']){const v=values.find(v=>v.path===path);assert.equal(v.secret,true);assert.equal(v.value,null);assert.equal(v.writable,true);assert.equal(v.observed_at,at);}
 assert.equal(/ACS-SECRET|PPP-SECRET|WIFI-SECRET|ManagementServer.Password/.test(JSON.stringify(p)),false);
 assert.equal(values.some(v=>v.path==='Device.ManagementServer.PeriodicInformEnable'),true);
 const input=raw();input.Device.PPP.Interface[1].Password._writable='true';assert.equal(config.parameters(input).find(v=>v.kind==='ppp_password').writable,false);
});

test('parameter definitions allow supported TR181 and TR098 leaves and reject arbitrary control paths',()=>{
 for(const path of ['Device.ManagementServer.PeriodicInformInterval','InternetGatewayDevice.ManagementServer.PeriodicInformEnable','Device.WiFi.SSID.1.SSID','InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID','Device.WiFi.AccessPoint.1.Security.PreSharedKey','InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey','Device.PPP.Interface.1.Password','InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username','Device.Ethernet.VLANTermination.1.VLANID','InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.X_VENDOR_VLANID'])assert.ok(config.definition(path),path);
 for(const path of ['Device.ManagementServer.Password','Device.ManagementServer.URL','Device.DeviceInfo.X_VENDOR_Command','Device.FactoryReset','Device.WiFi.SSID.*.SSID','Device.PPP.Interface.1.Password.Child','Device.Ethernet.VLANTermination.-1.VLANID'])assert.equal(config.definition(path),null,path);
});

test('profile values require a cached writable leaf, bounded values and matching credential sources',()=>{
 const p=path=>({path,writable:true});
 assert.equal(config.validate(p('Device.ManagementServer.PeriodicInformInterval'),'literal',30).value,30);
 for(const v of [0,29,86401,60.5,'60'])assert.throws(()=>config.validate(p('Device.ManagementServer.PeriodicInformInterval'),'literal',v));
 assert.throws(()=>config.validate(p('Device.ManagementServer.PeriodicInformEnable'),'literal',false));
 assert.equal(config.validate(p('Device.Ethernet.VLANTermination.1.VLANID'),'literal',4094).value,4094);
 for(const v of [0,4095,'4090'])assert.throws(()=>config.validate(p('Device.Ethernet.VLANTermination.1.VLANID'),'literal',v));
 assert.equal(config.validate(p('Device.WiFi.SSID.1.SSID'),'literal','é'.repeat(16)).value,'é'.repeat(16));
 for(const v of ['', 'é'.repeat(17),'bad\nname'])assert.throws(()=>config.validate(p('Device.WiFi.SSID.1.SSID'),'literal',v));
 const password=p('Device.PPP.Interface.1.Password'),username=p('Device.PPP.Interface.1.Username');
 assert.equal(config.validate(password,'pppoe_password').value,null);assert.equal(config.validate(password,'pppoe_password').secret,true);
 assert.equal(config.validate(username,'pppoe_username').source,'pppoe_username');
 assert.throws(()=>config.validate(password,'pppoe_username'));assert.throws(()=>config.validate(username,'pppoe_password'));
 assert.throws(()=>config.validate({...password,writable:false},'literal','valid-secret'));
 assert.throws(()=>config.validate(p('Device.ManagementServer.URL'),'literal','https://example.test'));
 for(const v of ['short','é'.repeat(8),'x'.repeat(64)])assert.throws(()=>config.validate(p('Device.WiFi.AccessPoint.1.Security.KeyPassphrase'),'literal',v));
 assert.equal(config.validate(p('Device.WiFi.AccessPoint.1.Security.KeyPassphrase'),'literal','a'.repeat(64)).value.length,64);
});

test('identity matching is exact across firmware and hardware qualification fields',()=>{
 const a=config.identity({manufacturer:'Vendor',model:'M1',oui:'AABBCC',product_class:'M1',hardware_version:'HW1',software_version:'1.0',serial:'omit',password:'omit'});
 assert.deepEqual(Object.keys(a),config.KEYS);assert.equal(config.qualifiedIdentity(a),true);assert.equal(config.compatible(a,{...a}),true);
 for(const key of config.KEYS){assert.equal(config.compatible(a,{...a,[key]:''}),false,key);assert.equal(config.compatible(a,{...a,[key]:a[key]+'-other'}),false,key);}
 assert.equal(config.qualifiedIdentity({...a,model:'*'}),false);assert.equal(config.qualifiedIdentity({...a,model:'M?'}),false);assert.equal(config.identity({model:'line\nname'}).model,'linename');
});

test('readback evidence requires a later inform and a later matching non-secret value',()=>{
 const submitted=new Date(at),later=new Date(submitted.getTime()+1).toISOString(),path='Device.WiFi.SSID.1.SSID',job={submitted_at:submitted},task={parameterValues:[[path,'New name','xsd:string']]};
 const payload={last_inform:later,parameters:[{path,value:'New name',secret:false,observed_at:later}]};
 assert.equal(config.observed(job,payload,task),true);
 assert.equal(config.observed(job,{...payload,last_inform:at},task),false);
 assert.equal(config.observed(job,{...payload,parameters:[{...payload.parameters[0],observed_at:at}]},task),false);
 assert.equal(config.observed(job,{...payload,parameters:[{...payload.parameters[0],value:'Old name'}]},task),false);
 assert.equal(config.observed(job,{...payload,parameters:[{...payload.parameters[0],secret:true}]},task),false);
 const safe=config.safe([{path:'Device.PPP.Interface.1.Password',secret:true,value:'NO-LOG-SECRET',source:'literal'}]);assert.equal(safe[0].value,null);assert.equal(safe[0].password_set,true);assert.equal(JSON.stringify(safe).includes('NO-LOG-SECRET'),false);
});

test('native model profiles and configuration history preserve scope, review, secrets and assignment fences',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.PG_SCHEMA='device_config_'+randomBytes(6).toString('hex');
 const {PostgresDatabase}=require('../postgres-db'),db=new PostgresDatabase(),profiles=require('../tools/isp-device-profiles'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'device-config-')),store=require('../tools/subscribers').secretStore(dir);
 const owner={id:1,username:'owner',role:'owner'},tech={id:2,username:'tech',role:'technician'},viewer={id:3,username:'viewer',role:'viewer'};
 const ssid='Device.WiFi.SSID.1.SSID',key='Device.WiFi.AccessPoint.1.Security.KeyPassphrase',interval='Device.ManagementServer.PeriodicInformInterval',password='PROFILE-WIFI-SECRET-123';
 let branch,other,customer,service,service2,foreignService,device,otherModel,foreignDevice,profile,preview,testJob,normalJob,snapshot;
 const wanted=[{path:ssid,source:'literal',value:'Profile network'},{path:key,source:'literal',value:password},{path:interval,source:'literal',value:900}];
 const request=(extra={})=>({request_id:randomUUID(),profile_id:profile.id,device_id:device,expected_device_revision:1,expected_profile_revision:profile.revision,expected_preview:preview.fingerprint,mode:'test',...extra});
 const fresh=async()=>db.query("UPDATE isp_tr069_config SET enabled=true;UPDATE isp_tr069_runtime SET state='ready',error='',last_success_at=clock_timestamp();UPDATE isp_tr069_devices SET sampled_at=clock_timestamp()");
 try{
  await db.initialize();await db.query("CREATE TABLE settings(key text PRIMARY KEY,value text);CREATE TABLE admin_users(id bigint PRIMARY KEY,username text,role text,enabled integer DEFAULT 1);INSERT INTO admin_users VALUES(1,'owner','owner',1),(2,'tech','technician',1),(3,'viewer','viewer',1)");
  await require('../tools/isp-platform').initialize(db);await require('../tools/isp-services').initialize(db);await profiles.initialize(db);await Promise.all([profiles.initialize(db),profiles.initialize(db)]);
  branch=(await db.get("SELECT id FROM isp_branches WHERE code='MAIN'")).id;other=randomUUID();customer=randomUUID();const foreignCustomer=randomUUID();service=randomUUID();service2=randomUUID();foreignService=randomUUID();device=randomUUID();otherModel=randomUUID();foreignDevice=randomUUID();
  await db.query("INSERT INTO isp_branches(id,name,code) VALUES($1,'Foreign branch','CONFIG-OTHER')",[other]);await db.query("INSERT INTO isp_customers(id,branch_id,name) VALUES($1,$2,'Fixture customer'),($3,$4,'Foreign customer')",[customer,branch,foreignCustomer,other]);await db.query("INSERT INTO isp_services(id,branch_id,customer_id,name,kind,monthly_centavos) VALUES($1,$4,$5,'First service','pppoe',10000),($2,$4,$5,'Second service','pppoe',10000),($3,$6,$7,'Foreign service','pppoe',10000)",[service,service2,foreignService,branch,customer,other,foreignCustomer]);await db.query('INSERT INTO isp_scopes(user_id,branch_id) VALUES(2,$1),(3,$1)',[branch]);
  for(const [id,b,s,model]of [[device,branch,service,'Fixture'],[otherModel,branch,service2,'Other model'],[foreignDevice,other,foreignService,'Fixture']]){const p=tr069.sanitize(raw());p.identity.model=model;p.last_inform=new Date().toISOString();await db.query('INSERT INTO isp_tr069_devices(id,acs_id,branch_id,service_id,payload) VALUES($1,$2,$3,$4,$5)',[id,'AABBCC-Fixture-'+id,b,s,JSON.stringify(p)]);}
  await fresh();
  await t.test('model profiles require branch ownership, exact qualified identity and encrypted secret settings',async()=>{
   const body={name:'Fixture profile',enabled:true,device_id:device,expected_device_revision:1,parameters:wanted};
   await assert.rejects(profiles.save(db,store,branch,body,tech),e=>e.status===403);await assert.rejects(profiles.save(db,store,branch,{...body,device_id:foreignDevice},owner),e=>e.status===404);await assert.rejects(profiles.configuration(db,other,foreignDevice,tech),e=>e.status===403);await assert.rejects(profiles.list(db,store,branch,viewer),e=>e.status===403);
   profile=(await profiles.save(db,store,branch,body,owner)).profile;assert.equal(profile.qualified,false);assert.equal(profile.parameters.find(p=>p.path===key).value,null);assert.equal(profile.parameters.find(p=>p.path===key).password_set,true);
   const encrypted=await db.get('SELECT parameters_cipher FROM isp_device_profiles WHERE id=$1',[profile.id]);assert.equal(encrypted.parameters_cipher.includes(password),false);assert.equal(store.decrypt(encrypted.parameters_cipher).includes(password),true);assert.equal(JSON.stringify(await profiles.list(db,store,branch,tech)).includes(password),false);
   const rev=await db.get('SELECT parameters_cipher FROM isp_device_profile_versions WHERE profile_id=$1 AND revision=1',[profile.id]);assert.equal(rev.parameters_cipher.includes(password),false);
   await assert.rejects(profiles.preview(db,store,branch,{kind:'profile',id:profile.id,device_id:otherModel,expected_device_revision:1,expected_profile_revision:1},owner),e=>e.status===409);await assert.rejects(profiles.preview(db,store,other,{kind:'profile',id:profile.id,device_id:foreignDevice,expected_device_revision:1,expected_profile_revision:1},owner),e=>e.status===404);
  });
  await t.test('review fingerprints and request UUIDs fence stale inputs and deduplicate test application',async()=>{
   preview=await profiles.preview(db,store,branch,{kind:'profile',id:profile.id,device_id:device,expected_device_revision:1,expected_profile_revision:1},owner);assert.equal(preview.compatible,true);assert.equal(preview.requires_manual_proof,true);assert.equal(preview.changes.find(p=>p.path===key).after,'[redacted]');assert.equal(JSON.stringify(preview).includes(password),false);
   await assert.rejects(profiles.apply(db,store,branch,request({expected_preview:'stale'}),owner),e=>e.status===409);await assert.rejects(profiles.apply(db,store,branch,request({expected_profile_revision:2}),owner),e=>e.status===409);await assert.rejects(profiles.apply(db,store,branch,request({mode:'apply'}),owner),e=>e.status===409);
   const b=request(),results=await Promise.all([profiles.apply(db,store,branch,b,owner),profiles.apply(db,store,branch,b,owner)]);assert.equal(new Set(results.map(r=>r.job.id)).size,1);assert.equal(results.filter(r=>r.replayed).length,1);testJob=results[0].job;assert.equal((await db.get('SELECT count(*) n FROM isp_tr069_jobs')).n,1);await assert.rejects(profiles.apply(db,store,branch,{...b,expected_preview:'changed'},owner),e=>e.status===409);
   const task=await db.get('SELECT payload_cipher,managed FROM isp_tr069_jobs WHERE id=$1',[testJob.id]);assert.equal(task.payload_cipher.includes(password),false);assert.equal(store.decrypt(task.payload_cipher).includes(password),true);assert.equal(JSON.stringify(task.managed).includes(password),false);
  });
  await t.test('qualification requires admitted test evidence, later readback and explicit secret proof; failed tasks never qualify',async()=>{
   const b={id:profile.id,expected_revision:1,test_job_id:testJob.id,manual_verified:true,reason:'Verified passphrase on the fixture device'};await assert.rejects(profiles.qualify(db,store,branch,b,owner),e=>e.status===409);
   const now=Date.now(),payload=(await db.get('SELECT payload FROM isp_tr069_devices WHERE id=$1',[device])).payload;payload.last_inform=new Date(now).toISOString();for(const v of payload.parameters){if(v.path===ssid)v.value='Profile network';if(v.path===interval)v.value=900;v.observed_at=new Date(now).toISOString();}
   await db.query("UPDATE isp_tr069_jobs SET state='pending',provider_task_id='0123456789abcdef01234567',submitted_at=$1 WHERE id=$2",[new Date(now-1000),testJob.id]);await db.query('UPDATE isp_tr069_devices SET payload=$1,sampled_at=clock_timestamp() WHERE id=$2',[JSON.stringify(payload),device]);
   await assert.rejects(profiles.qualify(db,store,branch,{...b,manual_verified:false},owner),e=>e.status===409);await db.query("UPDATE isp_tr069_jobs SET state='failed' WHERE id=$1",[testJob.id]);await assert.rejects(profiles.qualify(db,store,branch,b,owner),e=>e.status===409);await db.query("UPDATE isp_tr069_jobs SET state='uncertain' WHERE id=$1",[testJob.id]);
   profile=(await profiles.qualify(db,store,branch,b,owner)).profile;assert.equal(profile.qualified,true);assert.equal(profile.qualification_source,'operator');assert.equal(JSON.stringify(profile).includes(password),false);
   await tr069.review(db,branch,{job_id:testJob.id,expected_state:'uncertain',reason:'Fixture reviewed; no automatic retry is requested'},owner);
   preview=await profiles.preview(db,store,branch,{kind:'profile',id:profile.id,device_id:device,expected_device_revision:1,expected_profile_revision:1},owner);normalJob=(await profiles.apply(db,store,branch,request({mode:'apply'}),owner)).job;assert.notEqual(normalJob.id,testJob.id);
   const changed=structuredClone(payload);changed.parameters.find(p=>p.path===ssid).value='External edit';await db.query('UPDATE isp_tr069_devices SET payload=$1 WHERE id=$2',[JSON.stringify(changed),device]);await assert.rejects(profiles.apply(db,store,branch,request({mode:'apply'}),owner),e=>e.status===409);await db.query('UPDATE isp_tr069_devices SET payload=$1 WHERE id=$2',[JSON.stringify(payload),device]);await db.query("UPDATE isp_tr069_jobs SET state='observed' WHERE id=$1",[normalJob.id]);
  });
  await t.test('configuration history omits secrets and restore remains tied to the same device assignment',async()=>{
   await profiles.recordSamples(db);await profiles.recordSamples(db);await profiles.recordJobs(db);const history=await profiles.history(db,branch,device,0,tech);assert.equal(history.snapshots.length,1);assert.ok(history.events.length>=2);assert.equal(/PROFILE-WIFI-SECRET|PPP-SECRET|WIFI-SECRET|ACS-SECRET/.test(JSON.stringify(history)),false);snapshot=history.snapshots[0];
   const values=snapshot.parameter_values||snapshot.values;assert.ok(values.every(v=>!v.secret));assert.equal(values.some(v=>v.path===key),false);
   const p=await profiles.preview(db,store,branch,{kind:'snapshot',id:snapshot.id,device_id:device,expected_device_revision:1},owner);assert.equal(p.requires_manual_proof,false);const body={snapshot_id:snapshot.id,device_id:device,expected_device_revision:1,expected_preview:p.fingerprint,request_id:randomUUID()},restored=await profiles.apply(db,store,branch,body,owner,true);assert.equal(restored.job.operation,'restore');assert.equal((await profiles.apply(db,store,branch,body,owner,true)).replayed,true);await db.query("UPDATE isp_tr069_jobs SET state='observed' WHERE id=$1",[restored.job.id]);
   await db.query('UPDATE isp_tr069_devices SET service_id=$1,revision=revision+1 WHERE id=$2',[service2,device]);await assert.rejects(profiles.preview(db,store,branch,{kind:'snapshot',id:snapshot.id,device_id:device,expected_device_revision:2},owner),e=>e.status===409);
   await db.query('UPDATE isp_tr069_devices SET branch_id=$1,service_id=$2,revision=revision+1 WHERE id=$3',[other,foreignService,device]);await assert.rejects(profiles.history(db,branch,device,0,owner),e=>e.status===404);const moved=await profiles.history(db,other,device,0,owner);assert.equal(moved.snapshots.length,0);assert.equal(moved.events.length,0);
  });
  await t.test('dynamic PPPoE credentials are encrypted and revalidated against current service policy before dispatch',async()=>{
   const original='DYNAMIC-PPP-SECRET-123',changed='CHANGED-PPP-SECRET-456';await db.query("INSERT INTO isp_service_policies(service_id,username,password_cipher,download_kbps,upload_kbps,billing_start,billing_day,next_bill_date) VALUES($1,'fixture-pppoe',$2,10000,10000,current_date,1,current_date)",[service2,store.encrypt(original)]);
   const profile=(await profiles.save(db,store,branch,{name:'Service credentials',enabled:true,device_id:otherModel,expected_device_revision:1,parameters:[{path:'Device.PPP.Interface.1.Username',source:'pppoe_username'},{path:'Device.PPP.Interface.1.Password',source:'pppoe_password'}]},owner)).profile;
   const p=await profiles.preview(db,store,branch,{kind:'profile',id:profile.id,device_id:otherModel,expected_device_revision:1,expected_profile_revision:1},owner),r=await profiles.apply(db,store,branch,{request_id:randomUUID(),profile_id:profile.id,device_id:otherModel,expected_device_revision:1,expected_profile_revision:1,expected_preview:p.fingerprint,mode:'test'},owner);
   const job=await db.get('SELECT * FROM isp_tr069_jobs WHERE id=$1',[r.job.id]),d=await db.get('SELECT * FROM isp_tr069_devices WHERE id=$1',[otherModel]);assert.equal(JSON.stringify(r).includes(original),false);assert.equal(job.payload_cipher.includes(original),false);assert.equal(store.decrypt(job.payload_cipher).includes(original),true);
   assert.equal((await db.transaction(()=>profiles.validateDispatch(db,job,d,{store}))).ready,true);await db.query('UPDATE isp_service_policies SET password_cipher=$1,config_revision=config_revision+1 WHERE service_id=$2',[store.encrypt(changed),service2]);await assert.rejects(db.transaction(()=>profiles.validateDispatch(db,job,d,{store})),e=>e.status===409);await db.query("UPDATE isp_tr069_jobs SET state='failed' WHERE id=$1",[job.id]);
   const secretOnly=(await profiles.save(db,store,branch,{name:'Secret-only contact fence',enabled:true,device_id:otherModel,expected_device_revision:1,parameters:[{path:'Device.PPP.Interface.1.Password',source:'pppoe_password'}]},owner)).profile,secretPreview=await profiles.preview(db,store,branch,{kind:'profile',id:secretOnly.id,device_id:otherModel,expected_device_revision:1,expected_profile_revision:1},owner),secretJob=await profiles.apply(db,store,branch,{request_id:randomUUID(),profile_id:secretOnly.id,device_id:otherModel,expected_device_revision:1,expected_profile_revision:1,expected_preview:secretPreview.fingerprint,mode:'test'},owner);
   await db.query("UPDATE isp_tr069_jobs SET state='pending',provider_task_id='123456789abcdef012345678',submitted_at=$1 WHERE id=$2",[new Date(Date.now()-1000),secretJob.job.id]);await db.query("UPDATE isp_tr069_devices SET payload=jsonb_set(payload,'{last_inform}','null'::jsonb) WHERE id=$1",[otherModel]);await assert.rejects(profiles.qualify(db,store,branch,{id:secretOnly.id,expected_revision:1,test_job_id:secretJob.job.id,manual_verified:true,reason:'No current contact exists in this fixture'},owner),e=>e.status===409);await db.query("UPDATE isp_tr069_jobs SET state='failed' WHERE id=$1",[secretJob.job.id]);await db.query("UPDATE isp_tr069_devices SET payload=jsonb_set(payload,'{last_inform}',to_jsonb($1::text)) WHERE id=$2",[new Date().toISOString(),otherModel]);
  });
  await t.test('dynamic management VLAN protection and observed-only qualification retain their safety fences',async()=>{
   const management=require('../tools/tr069-network'),m={...management.defaults(),enabled:true,parent_interface:'lan0',vlan_id:4092};await db.query('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value',[management.KEY,JSON.stringify(m)]);
   let d=(await db.get('SELECT payload FROM isp_tr069_devices WHERE id=$1',[otherModel])).payload;d.parameters.find(p=>p.kind==='vlan').value=4092;await db.query('UPDATE isp_tr069_devices SET payload=$1 WHERE id=$2',[JSON.stringify(d),otherModel]);
   const blocked=(await profiles.save(db,store,branch,{name:'Protected management path',enabled:true,device_id:otherModel,expected_device_revision:1,parameters:[{path:'Device.Ethernet.VLANTermination.1.VLANID',source:'literal',value:4090}]},owner)).profile;await assert.rejects(profiles.preview(db,store,branch,{kind:'profile',id:blocked.id,device_id:otherModel,expected_device_revision:1,expected_profile_revision:1},owner),e=>e.status===409);
   const normal=(await profiles.save(db,store,branch,{name:'Observed SSID test',enabled:true,device_id:otherModel,expected_device_revision:1,parameters:[{path:ssid,source:'literal',value:'Observed network'}]},owner)).profile,p=await profiles.preview(db,store,branch,{kind:'profile',id:normal.id,device_id:otherModel,expected_device_revision:1,expected_profile_revision:1},owner),r=await profiles.apply(db,store,branch,{request_id:randomUUID(),profile_id:normal.id,device_id:otherModel,expected_device_revision:1,expected_profile_revision:1,expected_preview:p.fingerprint,mode:'test'},owner);
   const now=Date.now();d.last_inform=new Date(now).toISOString();d.parameters.find(v=>v.path===ssid).value='Observed network';d.parameters.find(v=>v.path===ssid).observed_at=new Date(now).toISOString();await db.query('UPDATE isp_tr069_devices SET payload=$1,sampled_at=clock_timestamp() WHERE id=$2',[JSON.stringify(d),otherModel]);await db.query("UPDATE isp_tr069_jobs SET state='observed',provider_task_id='abcdef0123456789abcdef01',submitted_at=$1 WHERE id=$2",[new Date(now-1000),r.job.id]);
   const q=await profiles.qualify(db,store,branch,{id:normal.id,expected_revision:1,test_job_id:r.job.id},owner);assert.equal(q.profile.qualified,true);assert.equal(q.profile.qualification_source,'observed');
  });
 }finally{await db.query('DROP SCHEMA IF EXISTS "'+db.schema+'" CASCADE');await db.close();const exact=path.resolve(dir);if(path.dirname(exact)!==path.resolve(os.tmpdir())||!path.basename(exact).startsWith('device-config-'))throw Error('Temporary directory scope');fs.rmSync(exact,{recursive:true,force:true});}
});
