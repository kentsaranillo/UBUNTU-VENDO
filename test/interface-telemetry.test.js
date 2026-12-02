'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {readInterfaceCounters,interfaceRate,wanTelemetry}=require('../interface-telemetry');
test('Linux counters distinguish physical links and unavailable readings',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'vendo-telemetry-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 for(const name of ['eth0','eth0.200','lo']){fs.mkdirSync(path.join(root,name,'statistics'),{recursive:true});for(const [file,value]of Object.entries({'ifindex':'2','operstate':'up','speed':'-1','statistics/rx_bytes':'100','statistics/tx_bytes':'200'}))fs.writeFileSync(path.join(root,name,file),value);}
 fs.mkdirSync(path.join(root,'eth0/device'));const rows=readInterfaceCounters(root);assert.equal(rows.length,2);assert.equal(rows[0].physical,true);assert.equal(rows[0].link_speed_mbps,null);assert.equal(rows[0].rx_errors,null);assert.equal(rows[1].physical,false);assert.equal(rows[1].rx_bytes,100);
});
test('traffic speeds use bits per second and actual elapsed time',()=>{
 const before={ifindex:2,rx_bytes:100,tx_bytes:200};const result=interfaceRate({ifindex:2,rx_bytes:250100,tx_bytes:125200},before,2);assert.equal(result.rx_bps,1000000);assert.equal(result.tx_bps,500000);assert.equal(result.sample_valid,true);
});
test('counter resets, unavailable counters, recreated links and first samples never create spikes',()=>{
 const before={ifindex:2,rx_bytes:1000,tx_bytes:1000};for(const [current,previous,time]of [[{...before,rx_bytes:0},before,2],[{...before,rx_bytes:null},before,2],[{...before,ifindex:3},before,2],[before,null,2],[before,before,0]]){const r=interfaceRate(current,previous,time);assert.equal(r.sample_valid,false);assert.equal(r.rx_bps,0);}
});
test('WAN cards expose measured health without exposing raw modem credentials',()=>{
 const now=Date.now(),status={enabled:true,updated_at:new Date(now).toISOString(),wans:[{interface:'eth0',online:true,diagnosis:'online',latency_ms:12.5,password:'private',checks:{https:true,dns:true}}]};const r=wanTelemetry(status,[{interface:'eth0',sample_valid:true,rx_bps:1000000,tx_bps:200000,link_speed_mbps:1000}],now)[0];assert.equal(r.online,true);assert.equal(r.rx_bps,1000000);assert.equal(r.link_speed_mbps,1000);assert.equal(r.probe_ms,12.5);assert.equal('password'in r,false);
});
test('stale or disabled modem monitoring is unknown rather than falsely online',()=>{
 const now=Date.now(),wans=[{interface:'eth0',online:true,latency_ms:20,checks:{https:true}}];let r=wanTelemetry({enabled:true,wans,updated_at:new Date(now-31000).toISOString()},[],now)[0];assert.equal(r.online,null);assert.equal(r.probe_ms,null);r=wanTelemetry({enabled:false,wans,updated_at:new Date(now).toISOString()},[],now)[0];assert.equal(r.online,null);assert.equal(r.diagnosis,'monitor_disabled');
});
