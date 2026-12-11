'use strict';
const assert=require('node:assert/strict'),dgram=require('node:dgram');
const {discoverHsgq,discoverVsol,_test:d}=require('../lib/olt-discovery');
const {seq,tlv,integer,oid,children}=require('../lib/olt-snmp')._test;
(async()=>{const server=dgram.createSocket('udp4');await new Promise(r=>server.bind(0,'127.0.0.1',r));let mode='ok',vendor='hsgq';
 server.on('message',(bytes,peer)=>{
  if(mode==='drop')return;if(mode==='drop-once'){mode='ok';return;}
  const env=children(children(bytes)[0].body),p=children(env[2].body);assert.equal(env[2].tag,165,'GETBULK only');
  const vb=children(children(p[3].body)[0].body),requested=vb[0].body;
  let root;
  const base=vendor==='hsgq'?d.INFO:'1.3.6.1.4.1.37950.1.1.5.12.1.25.1';
  for(const c of vendor==='hsgq'?[2,7,8,15]:[4,5,9,17])if(oid(base+'.'+c).subarray(2).equals(requested))root=c;
  const value=vendor==='vsol'?(root===5?tlv(4,Buffer.from('00:11:22:33:44:55')):root===9?tlv(4,Buffer.from('NULL')):integer(root===4?1:100)):root===2?tlv(4,Buffer.from('ONU01/01')):root===7?tlv(4,Buffer.from('001122334455','hex')):integer(root===8?1:100);
  const vars=root?[seq(oid(base+'.'+root+(vendor==='hsgq'?'.16777473':'.1.2')),value),seq(oid(base+'.'+root+(vendor==='hsgq'?'.16777473':'.1.2')),tlv(130,[]))]:[seq(oid(d.INFO),tlv(130,[]))];
  if(mode==='loop')vars[1]=vars[0];
  const res=seq(integer(1),tlv(4,mode==='wrong-community'?Buffer.from('wrong'):env[1].body),tlv(162,Buffer.concat([tlv(2,p[0].body),integer(0),integer(0),seq(...vars)])));
  server.send(res,peer.port,peer.address);
 });
 try{const cfg={host:'127.0.0.1',port:server.address().port,community:'fixture',timeout:50};
  assert.deepEqual(await discoverHsgq(cfg),[{device_index:'16777473',pon:1,onu_no:1,serial:'00:11:22:33:44:55',name:'ONU01/01',status:'online',distance_m:100,rx_dbm:null,optical_error:null}]);
  vendor='vsol';assert.deepEqual(await discoverVsol(cfg),[{device_index:'1.2',pon:1,onu_no:2,serial:'00:11:22:33:44:55',name:'',status:'online',distance_m:100}]);vendor='hsgq';
  mode='drop-once';assert.equal((await d.walk(cfg,d.INFO+'.2')).length,1,'Retries a dropped UDP packet');
  mode='loop';await assert.rejects(d.walk(cfg,d.INFO+'.2'),/Non-increasing/);
  mode='wrong-community';await assert.rejects(d.walk(cfg,d.INFO+'.2'),/Unexpected/);
  mode='drop';await assert.rejects(d.walk(cfg,d.INFO+'.2'),/timed out/);
  mode='ok';await assert.rejects(d.walk(cfg,d.INFO+'.2',{maxRows:0}),/row limit/);
  await assert.rejects(d.walk(cfg,d.INFO+'.2',{deadline:Date.now()-1}),/time limit/);
  await assert.rejects(d.walk({...cfg,community:''},d.INFO+'.2'),/settings/);
  assert(d.compare('1.3.10','1.3.9')>0);
  console.log('OLT discovery tests passed: live decoding, read-only packets, bounds, ordering, credentials, timeout.');
 }finally{server.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
