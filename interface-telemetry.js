'use strict';
const fs=require('node:fs'),path=require('node:path');
function readInterfaceCounters(root='/sys/class/net'){
 try{return fs.readdirSync(root).filter(name=>name!=='lo'&&/^[A-Za-z0-9_.:-]+$/.test(name)).sort().map(name=>{
  const base=path.join(root,name),read=file=>{try{return fs.readFileSync(path.join(base,file),'utf8').trim();}catch{return null;}},number=file=>{const value=read(file);return value!==null&&value!==''&&Number.isFinite(Number(value))&&Number(value)>=0?Number(value):null;};
  const physical=fs.existsSync(path.join(base,'device'));
  return {interface:name,ifindex:number('ifindex'),physical,operstate:read('operstate')||'unknown',rx_bytes:number('statistics/rx_bytes'),tx_bytes:number('statistics/tx_bytes'),link_speed_mbps:physical?number('speed'):null,duplex:physical?read('duplex'):null,carrier:physical?number('carrier'):null,rx_errors:physical?number('statistics/rx_errors'):null,tx_errors:physical?number('statistics/tx_errors'):null,rx_dropped:physical?number('statistics/rx_dropped'):null,tx_dropped:physical?number('statistics/tx_dropped'):null};
 });}catch{return [];}
}
function interfaceRate(item,previous,elapsed){
 const valid=Boolean(previous&&elapsed>0&&item.ifindex===previous.ifindex&&[item.rx_bytes,item.tx_bytes,previous.rx_bytes,previous.tx_bytes].every(Number.isFinite)&&item.rx_bytes>=previous.rx_bytes&&item.tx_bytes>=previous.tx_bytes);
 return {...item,sample_valid:valid,rx_bps:valid?Math.round((item.rx_bytes-previous.rx_bytes)*8/elapsed):0,tx_bps:valid?Math.round((item.tx_bytes-previous.tx_bytes)*8/elapsed):0};
}
function wanTelemetry(status,interfaces,now=Date.now()){
 return (Array.isArray(status?.wans)?status.wans:[]).map(w=>{
  const i=interfaces.find(i=>i.interface===w.interface),checked=Date.parse(w.last_checked||status.updated_at),fresh=(status.enabled!==false||status.monitoring===true)&&Number.isFinite(checked)&&now-checked<=30000&&now-checked>=-5000;
  return {interface:String(w.interface||''),gateway:w.gateway||null,online:fresh&&typeof w.online==='boolean'?w.online:null,stale:!fresh,diagnosis:status.enabled===false&&status.monitoring!==true?'monitor_disabled':fresh?String(w.diagnosis||'unknown'):'stale',last_checked:Number.isFinite(checked)?new Date(checked).toISOString():null,probe_ms:fresh&&Number.isFinite(w.latency_ms)?w.latency_ms:null,checks:fresh?Object.fromEntries(['cable','gateway','ping','https','dns'].map(k=>[k,typeof w.checks?.[k]==='boolean'?w.checks[k]:null])):{},rx_bps:i?.sample_valid?i.rx_bps:null,tx_bps:i?.sample_valid?i.tx_bps:null,link_speed_mbps:i?.link_speed_mbps??null,duplex:i?.duplex??null,rx_errors:i?.rx_errors??null,tx_errors:i?.tx_errors??null,rx_dropped:i?.rx_dropped??null,tx_dropped:i?.tx_dropped??null};
 });
}
module.exports={readInterfaceCounters,interfaceRate,wanTelemetry};
