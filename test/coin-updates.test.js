'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {createCoinUpdates}=require('../coin-updates');
function response(){const r=new EventEmitter();r.messages=[];r.writeHead=()=>{};r.flushHeaders=()=>{};r.socket={setNoDelay:()=>{}};r.write=s=>r.messages.push(JSON.parse(s.slice(6)));r.end=()=>{r.writableEnded=true;r.emit('close');};r.destroy=()=>{r.destroyed=true;r.emit('close');};return r;}
test('stream subscription observes coins committed while its first read is pending',async()=>{
  const streams=new Map();let release;const gate=new Promise(r=>release=r);let amount=0;
  const updates=createCoinUpdates({streams,read:async()=>{await gate;return {status:'open',amount};},view:async r=>r});
  const res=response(),opening=updates.subscribe(null,res,1);assert.equal(streams.get(1).size,1);
  amount=100;const pulse=updates.publish(1);release();await Promise.all([opening,pulse]);
  assert.equal(res.messages.at(-1).amount,100);res.end();assert.equal(streams.size,0);
});
test('slow snapshots cannot overtake newer coin updates and completion closes the stream',async()=>{
  const streams=new Map();let amount=0,status='open',release;
  const updates=createCoinUpdates({streams,read:async()=>({amount,status}),view:async row=>{if(row.amount===100)await new Promise(r=>release=r);return row;}});
  const res=response();await updates.subscribe(null,res,1);amount=100;const first=updates.publish(1);
  while(!release)await new Promise(r=>setImmediate(r));amount=200;const second=updates.publish(1);release();await Promise.all([first,second]);
  assert.deepEqual(res.messages.map(m=>m.amount),[0,100,200]);status='completed';await updates.publish(1);assert.equal(res.writableEnded,true);assert.equal(streams.size,0);
});

test('slow stream clients are disconnected instead of buffering unlimited credit snapshots',async()=>{
 const streams=new Map(),updates=createCoinUpdates({streams,read:async()=>({status:'open'}),view:async r=>r});
 const res=response();res.write=()=>false;await updates.subscribe(null,res,1);assert.equal(res.destroyed,true);assert.equal(streams.size,0);
});
test('failed stream initialization removes its listener',async()=>{
 const streams=new Map(),updates=createCoinUpdates({streams,read:async()=>{throw new Error('database interruption');},view:async r=>r});
 const res=response();await assert.rejects(updates.subscribe(null,res,1),/interruption/);assert.equal(streams.size,0);assert.equal(res.destroyed,true);
});
test('one session cannot monopolize streaming connections',async()=>{
 const streams=new Map(),updates=createCoinUpdates({streams,read:async()=>({status:'open'}),view:async r=>r}),clients=[];
 try{for(let i=0;i<8;i++){const res=response();clients.push(res);await updates.subscribe(null,res,1);}await assert.rejects(updates.subscribe(null,response(),1),e=>e.status===429);}finally{clients.forEach(r=>r.end());}
 assert.equal(streams.size,0);
});

test('closing update streams drains pending reads, is idempotent and rejects new subscriptions',async()=>{
 const streams=new Map();let release;const gate=new Promise(r=>release=r),updates=createCoinUpdates({streams,read:async()=>{await gate;return {status:'open',amount:100};},view:async r=>r}),res=response();
 const opening=updates.subscribe(null,res,1);let drained=false;const closing=updates.close().then(()=>drained=true);assert.equal(res.writableEnded,true);assert.equal(streams.size,0);await new Promise(r=>setImmediate(r));assert.equal(drained,false);await assert.rejects(updates.subscribe(null,response(),2),e=>e.status===503);release();await Promise.all([opening,closing]);await updates.close();assert.equal(drained,true);
});
