'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {buildRules,markFor,owned,createStickyWan,MODES,modeFor}=require('../tools/sticky-wan');
const wans=[{interface:'wanA',gateway:'198.18.1.2',weight:1},{interface:'wanB',gateway:'198.18.2.2',weight:3}];
test('WAN identity survives reordering, loss and recovery; marks cannot overlap policy marks',()=>{
 assert.notEqual(markFor('wanA'),markFor('wanB'));assert.equal(owned(markFor('wanA')),true);assert.equal(owned(0x101),false);
 const before=buildRules(wans,['lan0']),after=buildRules([...wans].reverse(),['lan0']);
 for(const wan of wans){assert.ok(before.includes(String(markFor(wan.interface))));assert.ok(after.includes(String(markFor(wan.interface))));}
 assert.ok(before.indexOf('ct mark != 0 meta mark set ct mark return')<before.indexOf('numgen random'));
});
test('PCC and device affinity use fixed hashes; weights apply only to unassigned connections',()=>{
 assert.match(buildRules(wans,['lan0'],[],'pcc'),/jhash ip saddr \. ip daddr mod 4 seed/);
 assert.match(buildRules(wans,['lan0'],[],'device'),/jhash ip saddr mod 4 seed/);
 assert.match(buildRules(wans,['lan0']),new RegExp('1-3 : '+markFor('wanB')));
 assert.match(buildRules(wans,['lan0']),/ct mark 0 ct mark set/);
});
test('failover selects primary for new flows while retaining healthy backup marks',()=>{
 const rules=buildRules(wans,['lan0'],[],'failover');assert.match(rules,/numgen random mod 1/);
 assert.ok(rules.includes(`ct mark != { ${markFor('wanA')}, ${markFor('wanB')} }`));
 assert.ok(!rules.split('numgen random')[1].includes(String(markFor('wanB'))));
});
test('empty healthy pool clears only owned marks and does not assign a failed WAN',()=>{
 const rules=buildRules([],['lan0']);assert.ok(!rules.includes('numgen'));assert.match(rules,/ct mark & 0xf0000000 == 0x20000000 ct mark set 0/);
 assert.throws(()=>buildRules(wans,['lan0"; drop ruleset']),/Invalid/);assert.equal(modeFor({multi_wan_mode:'bad'}),'sticky');assert.equal(MODES.length,5);
});
test('route preparation precedes atomic classifier replacement; old routes removed afterward',()=>{
 const calls=[],a=markFor('wanA'),b=markFor('wanB');let existing=[{priority:12000,fwmark:String(b),table:b}];
 const run=(exe,args)=>{calls.push([exe,args]);if(args.includes('rule')&&args.includes('show'))return JSON.stringify(existing);if(args.includes('route')&&args.includes('show'))return '[]';return '';};
 const manager=createStickyWan({run,runLong:run,fs:{writeFileSync(){}},file:'/fixture/sticky.nft'});
 manager.sync({enabled:true,active:[wans[0]],customers:['lan0']});
 const apply=calls.findIndex(([exe,args])=>exe.includes('nft')&&args[0]==='-f');
 assert.ok(calls.findIndex(([,args])=>args[0]==='route'&&args[1]==='replace')<apply);
 assert.ok(calls.findIndex(([,args])=>args[0]==='rule'&&args[1]==='del')>apply);
 assert.ok(calls.some(([,args])=>args.includes(`${a}/0xffffffff`)));
});
