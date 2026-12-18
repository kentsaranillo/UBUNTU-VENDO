'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{preparePolicyRoutes}=require('../tools/policy-routes');
const policies=[{interface:'wanA'},{interface:'wanB'}],wans=new Map([['wanA',{interface:'wanA',gateway:'192.168.1.1'}],['wanB',{interface:'wanB',gateway:'192.168.2.1'}]]);
const rule=slot=>({priority:11100+slot,table:10100+slot,fwmark:'0x'+(0x100+slot).toString(16),fwmask:'0xffff'});
function fixture(rules){const calls=[];return {calls,run:(_file,args)=>{calls.push(args);return args.join(' ')==='-j rule show'?JSON.stringify(rules):'';}};}
test('restarting the worker preserves every active policy rule and never flushes its route table',()=>{
 const f=fixture([rule(1),rule(2)]),retire=preparePolicyRoutes(f.run,policies,policies,wans);retire();
 assert.equal(f.calls.filter(a=>a[0]==='route'&&a[1]==='replace').length,2);assert.ok(!f.calls.some(a=>a.includes('del')||a.includes('flush')||a.includes('add')));
});
test('new policy routes are ready before obsolete owned routes retire after nft publication',()=>{
 const f=fixture([rule(2)]),retire=preparePolicyRoutes(f.run,policies,[policies[0]],wans);assert.ok(f.calls.some(a=>a[0]==='route'&&a[1]==='replace'&&a.includes('10101')));assert.ok(!f.calls.some(a=>a.includes('flush')||a.includes('del')));
 f.calls.push(['nft-published']);retire();const published=f.calls.findIndex(a=>a[0]==='nft-published');assert.ok(f.calls.findIndex(a=>a[0]==='rule'&&a[1]==='del')>published);assert.ok(f.calls.filter(a=>a.includes('flush')).every(a=>a.includes('10102')));
});
test('unowned rules are not deleted and conflicting priorities reject before route changes',()=>{
 const foreign={...rule(1),fwmark:'0x999'},f=fixture([foreign]);assert.throws(()=>preparePolicyRoutes(f.run,policies,[policies[0]],wans),/another rule/);assert.equal(f.calls.length,1);
 const g=fixture([{...foreign,priority:22222}]);preparePolicyRoutes(g.run,policies,[],wans)();assert.equal(g.calls.length,1);
});
