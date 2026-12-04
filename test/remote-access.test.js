'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {createRemoteAccess}=require('../tools/remote-access');
async function fixture(t){const root=await fs.mkdtemp(path.join(os.tmpdir(),'vendo-remote-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));const queue=path.join(root,'queue');await fs.mkdir(queue);return {root,queue,...createRemoteAccess({root,queue})};}
test('remote actions are limited to setup and valid device approvals',async t=>{
 const f=await fixture(t);await assert.rejects(f.request('shell','bad'),/Invalid/);await assert.rejects(f.request('authorize','../root'),/Invalid/);const job=await f.request('setup');assert.match(job.id,/^[a-f0-9]{32}$/);const data=JSON.parse(await fs.readFile(path.join(f.queue,job.id+'.request'),'utf8'));assert.deepEqual(Object.keys(data),['id','action','member_id']);await assert.rejects(f.request('setup'),/already running/);
});
test('private status survives a web-process restart without a controller token',async t=>{
 const f=await fixture(t);await fs.writeFile(path.join(f.root,'status.json'),JSON.stringify({configured:true,network_id:'0123456789abcdef'}));assert.equal((await f.status()).network_id,'0123456789abcdef');
});
test('joining another account normalizes its Network ID and queues no credentials',async t=>{
 const f=await fixture(t);const job=await f.request('join',null,' ABCDEF0123456789 ');const data=JSON.parse(await fs.readFile(path.join(f.queue,job.id+'.request'),'utf8'));assert.deepEqual(data,{id:job.id,action:'join',member_id:'',network_id:'abcdef0123456789'});
});
test('network actions reject invalid IDs and protect the automatic network',async t=>{
 const f=await fixture(t);for(const id of ['0000000000000000','../network','https://example.com','abcdef012345678'])await assert.rejects(f.request('join',null,id),{status:400});await fs.writeFile(path.join(f.root,'status.json'),JSON.stringify({network_id:'0123456789abcdef'}));await assert.rejects(f.request('leave',null,'0123456789abcdef'),{status:409});const job=await f.request('leave',null,'abcdef0123456789');assert.equal(JSON.parse(await fs.readFile(path.join(f.queue,job.id+'.request'),'utf8')).action,'leave');
});
test('station rate writes require price-management privileges',()=>{
 const src=require('node:fs').readFileSync(path.join(__dirname,'../server.js'),'utf8'),vm=require('node:vm'),definition=src.slice(src.indexOf('  function adminCan('),src.indexOf('  const staffRoute ='));const context={normalizedAdminRole:r=>r,adminEndpointGroup:()=> 'machines',FULL_ACCESS_ROLES:new Set(['owner','admin']),ROLE_READ_GROUPS:{technician:new Set(['machines'])}};vm.createContext(context);vm.runInContext(definition,context);assert.equal(context.adminCan({role:'technician'},'PUT','/api/admin/machines/1/rates'),false);for(const role of ['owner','admin'])assert.equal(context.adminCan({role},'PUT','/api/admin/machines/1/rates'),true);
});
test('only Owner/Admin can see or configure remote administration',()=>{
 const src=require('node:fs').readFileSync(path.join(__dirname,'../server.js'),'utf8'),vm=require('node:vm'),definition=src.slice(src.indexOf('  function adminCan('),src.indexOf('  const staffRoute ='));const context={normalizedAdminRole:r=>r,adminEndpointGroup:()=> 'system',FULL_ACCESS_ROLES:new Set(['owner','admin']),ROLE_READ_GROUPS:{}};vm.createContext(context);vm.runInContext(definition,context);for(const role of ['viewer','technician','seller','collector'])assert.equal(context.adminCan({role},'GET','/api/admin/system/remote-access'),false);assert.equal(context.adminCan({role:'owner'},'POST','/api/admin/system/remote-access'),true);
});
