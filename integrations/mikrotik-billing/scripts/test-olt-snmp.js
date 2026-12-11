'use strict';
const assert=require('node:assert/strict'),dgram=require('node:dgram');
const {readSystem,_test:t}=require('../lib/olt-snmp');
const {seq,tlv,integer,oid,children,OIDS}=t;
function reply(request){const env=children(children(request)[0].body),p=children(env[2].body);assert.equal(env[2].tag,0xa0,'GET only, never SET');const values=[tlv(4,Buffer.from('VSOL test system')),oid('1.3.6.1.4.1.99999'),tlv(0x43,[1,0]),tlv(4,Buffer.from('Lab OLT'))];return seq(integer(1),tlv(4,env[1].body),tlv(0xa2,Buffer.concat([tlv(2,p[0].body),integer(0),integer(0),seq(...OIDS.map((o,i)=>seq(oid(o),values[i])))])));}
(async()=>{const server=dgram.createSocket('udp4');await new Promise(r=>server.bind(0,'127.0.0.1',r));let mode='ok';server.on('message',(msg,peer)=>{if(mode==='drop')return;server.send(mode==='bad'?Buffer.from([0x30,0x82,0xff,0xff]):reply(msg),peer.port,peer.address);});
 try{const cfg={host:'127.0.0.1',port:server.address().port,community:'test-read-only',timeout:150};const data=await readSystem(cfg);assert.equal(data.name,'Lab OLT');assert.equal(data.uptime_seconds,2.56);assert.equal(data.object_id,'1.3.6.1.4.1.99999');mode='bad';await assert.rejects(readSystem(cfg),/Truncated/);mode='drop';await assert.rejects(readSystem(cfg),/timed out/);await assert.rejects(readSystem({...cfg,community:''}),/settings/);
 const req=t.request(123,'sample'),res=reply(req);assert.throws(()=>t.response(res,456,'sample'),/ID mismatch/);assert.throws(()=>t.response(res,123,'wrong'),/Unexpected/);for(let i=0;i<res.length;i++)assert.throws(()=>t.response(res.subarray(0,i),123,'sample'));
 mode='ok';assert.equal((await readSystem({...cfg,response_host:'127.0.0.1'})).name,'Lab OLT');
 server.removeAllListeners('message');let attempts=0;
 server.on('message',(msg,peer)=>{attempts++;if(attempts===2)server.send(reply(msg),peer.port,peer.address);});
 assert.equal((await readSystem(cfg)).name,'Lab OLT');assert.equal(attempts,2,'Retry one lost GET');
 attempts=0;server.removeAllListeners('message');server.on('message',()=>attempts++);
 await assert.rejects(readSystem(cfg),/timed out/);assert.equal(attempts,2,'Bound timeout retries');
 await assert.rejects(readSystem({...cfg,response_host:'any'}),/reply address/);
 const relay=dgram.createSocket('udp4');await new Promise(r=>relay.bind(server.address().port,'127.0.0.2',r));
 server.removeAllListeners('message');server.on('message',(msg,peer)=>relay.send(reply(msg),peer.port,peer.address));
 try{await assert.rejects(readSystem(cfg),/timed out/);assert.equal((await readSystem({...cfg,response_host:'127.0.0.2'})).name,'Lab OLT');await assert.rejects(readSystem({...cfg,response_host:'127.0.0.3'}),/timed out/);}finally{relay.close();}
 console.log('SNMP tests passed: real UDP GET, typed values, timeout, malformed/truncated data, request/community validation.');
 }finally{server.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
