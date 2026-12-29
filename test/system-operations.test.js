'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createOperations}=require('../tools/system-operations');
function fixture(t,extra={}){const root=fs.mkdtempSync(path.join(os.tmpdir(),'kingsos-ops-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));for(const dir of ['requests','status'])fs.mkdirSync(path.join(root,dir));fs.writeFileSync(path.join(root,'summary.json'),JSON.stringify({worker_ready:true,updated_at:new Date((extra.now||Date.now)()).toISOString()}));return {root,ops:createOperations({requests:path.join(root,'requests'),state:root,...extra})};}
test('operations queue is bounded to fixed tasks; secrets never appear in status',async t=>{
 const {root,ops}=fixture(t);await assert.rejects(ops.request('shell',{},'owner'),/supported/);await assert.rejects(ops.request('test',{url:'http://localhost'},'owner'),/custom/);
 const job=await ops.request('bundle',{encrypted:true,password:'test-export-passphrase'},'owner');assert.equal(job.phase,'queued');
 const request=JSON.parse(fs.readFileSync(path.join(root,'requests',job.id+'.request')));assert.equal(request.options.password,'test-export-passphrase');assert(!JSON.stringify(ops.status()).includes('passphrase'));
 await assert.rejects(ops.request('test',{},'owner'),/already queued|current operation/);
});
test('operations respect coin and network gates, export symlinks are refused',async t=>{
 const {root,ops}=fixture(t,{activeCoins:async()=>true});await assert.rejects(ops.request('test',{},'owner'),/coin/);
 const n=fixture(t,{activeNetwork:async()=>true});await assert.rejects(n.ops.request('test',{},'owner'),/network/);
 assert.throws(()=>ops.exported('../../etc/passwd'),/Invalid/);
 fs.mkdirSync(path.join(root,'exports'));const id='a'.repeat(36);fs.writeFileSync(path.join(root,'source'),'secret');
 if(process.platform!=='win32'){fs.symlinkSync(path.join(root,'source'),path.join(root,'exports',id+'.kingsos.enc'));assert.throws(()=>ops.exported(id),/unavailable/);}
});
test('operation options reject weak encryption and command injection fields',async t=>{
 const {ops}=fixture(t);await assert.rejects(ops.request('bundle',{encrypted:true,password:'short'},'owner'),/password/);
 await assert.rejects(ops.request('configure',{daily_bundle:true,weekly_drill:true,include_zerotier:false,command:'evil'},'owner'),/Unknown/);
});
test('encrypted exports stream through short-lived one-use tickets, tied to the owner session',async t=>{
 let now=0;const {root,ops}=fixture(t,{now:()=>now});fs.mkdirSync(path.join(root,'exports'));const id='a'.repeat(36);fs.writeFileSync(path.join(root,'exports',id+'.kingsos.enc'),'encrypted-bytes');
 const issued=ops.issueExport(id,'session-hash'),ticket=new URL(issued.url,'http://localhost').searchParams.get('ticket');assert.equal(ops.consumeExport(id,ticket).sessionHash,'session-hash');assert.throws(()=>ops.consumeExport(id,ticket),/expired/);
 const expired=ops.issueExport(id,'session-hash');now=120001;assert.throws(()=>ops.consumeExport(id,new URL(expired.url,'http://localhost').searchParams.get('ticket')),/expired/);
});
test('stale worker heartbeats refuse new jobs and display queued requests without secrets',async t=>{
 const {root,ops}=fixture(t);fs.writeFileSync(path.join(root,'summary.json'),JSON.stringify({worker_ready:true,updated_at:'2000-01-01T00:00:00Z'}));assert.equal(ops.status().worker_ready,false);await assert.rejects(ops.request('test',{},'owner'),/Worker unavailable/);
 const id='a'.repeat(36);fs.writeFileSync(path.join(root,'requests',id+'.request'),JSON.stringify({id,task:'bundle',created_at:new Date().toISOString(),options:{password:'private'}}));const state=ops.status();assert.equal(state.jobs[0].phase,'queued');assert(!JSON.stringify(state).includes('private'));
});
