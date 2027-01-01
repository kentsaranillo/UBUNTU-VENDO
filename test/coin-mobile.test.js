'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
function mobile(api){
 const source=fs.readFileSync(path.join(__dirname,'../public/app.js'),'utf8');
 // Include the real shared access setter/clock used by cancellation, rather
 // than swallowing a missing-helper ReferenceError as a simulated failure.
 const definitions=source.slice(source.indexOf('function accessClock()'),source.indexOf('function tickAccess()'))+source.slice(source.indexOf('function applyCoinUpdate'),source.indexOf('function renderCoin(session)'))+source.slice(source.indexOf('async function pollCoin()'),source.indexOf('async function completeCoin()'))+source.slice(source.indexOf('async function cancelCoin()'),source.indexOf('async function pauseOrResume()'));
 const state={session:{id:1,token:'test',status:'open',amount_centavos:100},coinStream:null,accessEpoch:0,accessRead:null,accessAnchor:null};
 const delays=[];const ctx={state,api,window:{},AbortController,notice:()=>{},renderCoin:()=>{},clearTimeout:()=>{},setTimeout:(fn,ms)=>{delays.push(ms);return 1;},stopCoinCountdown:()=>{},stopCoinStream:()=>{},stopInsertAudio:()=>{},closeModal:()=>{},refreshAccess:async()=>{}};
 vm.createContext(ctx);vm.runInContext(definitions,ctx);return {ctx,state,delays};
}
test('mobile polling cannot overwrite a newer streamed credit',async()=>{
 let release;const {ctx,state}=mobile(()=>new Promise(r=>release=r));
 const pending=ctx.pollCoin();ctx.applyCoinUpdate({id:1,status:'open',amount_centavos:200});release({id:1,status:'open',amount_centavos:100});await pending;
 assert.equal(state.session.amount_centavos,200);
});
test('mobile retains paid credit on temporary failure and retries promptly',async()=>{
 const {ctx,state,delays}=mobile(async()=>{throw new Error('connection interrupted');});await ctx.pollCoin();
 assert.equal(state.session.amount_centavos,100);assert.equal(delays.at(-1),750);
});
test('healthy event stream still gets a safety poll and terminal state cannot reopen',async()=>{
 const {ctx,state,delays}=mobile(async()=>({id:1,status:'open',amount_centavos:100}));state.coinStream={readyState:1};await ctx.pollCoin();assert.equal(delays.at(-1),1500);
 ctx.applyCoinUpdate({id:1,status:'completed',amount_centavos:100});assert.equal(ctx.applyCoinUpdate({id:1,status:'open',amount_centavos:100}),false);
});

test('cancel failure preserves paid coins and the live session',async()=>{
 const {ctx,state}=mobile(async()=>{throw new Error('temporary failure');});await ctx.cancelCoin();assert.equal(state.session.amount_centavos,100);
});
test('paid cancellation applies the confirmed access result',async()=>{
 const {ctx,state}=mobile(async()=>({session:{status:'completed'},access:{status:'active',remaining_seconds:600}}));await ctx.cancelCoin();assert.equal(state.session,null);assert.equal(state.access.remaining_seconds,600);
});

test('paid cancellation invalidates an older access read and anchors confirmed credit',async()=>{
 const {ctx,state}=mobile(async()=>({session:{status:'completed'},access:{status:'active',remaining_seconds:600}}));let aborted=false;
 state.accessRead={epoch:0,controller:{abort(){aborted=true;}}};await ctx.cancelCoin();
 assert.equal(aborted,true);assert.equal(state.accessRead,null);assert.equal(state.accessEpoch,1);assert.equal(state.accessAnchor.seconds,600);assert.equal(state.session,null);
});

test('an older poll cannot erase a newer station-ready acknowledgement',()=>{const {ctx,state}=mobile(async()=>({}));state.session={...state.session,slot_ready:true,slot_state:'ready',slot_checked_at:2000};ctx.applyCoinUpdate({id:1,status:'open',amount_centavos:100,slot_ready:false,slot_state:'starting',slot_checked_at:1000});assert.equal(state.session.slot_ready,true);assert.equal(state.session.slot_checked_at,2000);});
