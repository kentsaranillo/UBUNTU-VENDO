'use strict';
const nativeFs=require('node:fs/promises'),nativeOs=require('node:os'),path=require('node:path');
const number=v=>Number.isFinite(v)&&v>=0;
const clean=v=>String(v??'').replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,120);
function memory(text,total,free){
 const values=Object.fromEntries([...String(text).matchAll(/^([A-Za-z_()]+):\s*(\d+)\s+kB\s*$/gm)].map(m=>[m[1],Number(m[2])*1024]));
 const capacity=number(values.MemTotal)&&values.MemTotal>0?values.MemTotal:total,available=number(values.MemAvailable)?Math.min(capacity,values.MemAvailable):number(free)?Math.min(capacity,free):null,used=number(available)&&number(capacity)?capacity-available:null;
 const swapTotal=number(values.SwapTotal)?values.SwapTotal:null,swapUsed=number(swapTotal)&&number(values.SwapFree)?Math.max(0,swapTotal-values.SwapFree):null;
 return {memory_total_bytes:capacity||null,memory_available_bytes:available,memory_used_bytes:used,memory_percent:capacity>0&&number(used)?Math.round(used/capacity*100):null,memory_source:number(values.MemAvailable)?'MemAvailable':'OS free memory',swap_total_bytes:swapTotal,swap_used_bytes:swapUsed};
}
function disk(stat){
 const total=Number(stat?.blocks)*Number(stat?.bsize),free=Number(stat?.bfree)*Number(stat?.bsize),available=Number(stat?.bavail)*Number(stat?.bsize);
 if(![total,free,available].every(number)||!total||free>total||available>total)return {disk_total_bytes:null,disk_used_bytes:null,disk_available_bytes:null,disk_percent:null};
 const used=total-free;return {disk_total_bytes:total,disk_used_bytes:used,disk_available_bytes:available,disk_percent:used+available?Math.round(used/(used+available)*100):null};
}
function cpuTimes(cpus){if(!Array.isArray(cpus)||!cpus.length)return null;const r=cpus.reduce((r,c)=>({idle:r.idle+c.times.idle,total:r.total+Object.values(c.times).reduce((n,v)=>n+v,0)}),{idle:0,total:0});return number(r.idle)&&number(r.total)?r:null;}
function cpuPercent(current,previous){if(!current||!previous)return null;const total=current.total-previous.total,idle=current.idle-previous.idle;return total>0&&idle>=0&&idle<=total?Math.round((total-idle)/total*100):null;}
function createHistory(){
 const windowMs=900000,limit=451;let cpu=[],ram=[],temperature=[],lastAt=null,lastTemperature=null,source=null;
 const trim=(rows,at)=>rows.filter(p=>p[0]>=at-windowMs&&p[0]<=at).slice(-limit);
 return {append(h){const at=Date.parse(h.sampled_at);if(!Number.isFinite(at))return null;
  // A clock correction cannot join observations across a reversed time axis.
  if(lastAt!==null&&at<lastAt){cpu=[];ram=[];temperature=[];lastTemperature=null;}
  cpu=trim([...cpu.filter(p=>p[0]!==at),[at,number(h.cpu_percent)&&h.cpu_percent<=100?h.cpu_percent:null]],at);
  ram=trim([...ram.filter(p=>p[0]!==at),[at,number(h.memory_percent)&&h.memory_percent<=100?h.memory_percent:null]],at);
  const t=Date.parse(h.temperature_sampled_at);
  if(Number.isFinite(t)&&t<=at&&t!==lastTemperature){
   if(h.temperature_label&&source&&source!==h.temperature_label)temperature=[];
   if(h.temperature_label)source=h.temperature_label;
   const value=typeof h.temperature_c==='number'&&Number.isFinite(h.temperature_c)&&h.temperature_c>=-40&&h.temperature_c<=150?h.temperature_c:null;
   temperature=trim([...temperature,[t,value]],at);lastTemperature=t;
  }else temperature=trim(temperature,at);
  lastAt=at;return {window_ms:windowMs,interval_ms:2000,temperature_interval_ms:10000,temperature_label:source,series:{cpu,ram,temperature}};
 }};
}
function createSampler({fs=nativeFs,os=nativeOs,now=Date.now,root='/',proc='/proc',hwmon='/sys/class/hwmon',thermal='/sys/class/thermal',osRelease='/etc/os-release',version=require('../package.json').version}={}){
 const history=createHistory();
 let cached={sampled_at:null,available:false},previous=null,previousAt=0,pending=null,sensors=[],discovered=-Infinity,temperatureAt=-Infinity,temperatures=[],diskAt=-Infinity,diskData=disk(null),osName=null;
 const read=async f=>{try{return await fs.readFile(f,{encoding:'utf8',signal:AbortSignal.timeout(750)});}catch{return '';}};
 const list=async f=>{try{return await fs.readdir(f);}catch{return [];}};
 async function discover(at){
  const rows=[];
  for(const name of (await list(hwmon)).filter(n=>/^hwmon\d+$/.test(n)).slice(0,16)){
   const base=path.join(hwmon,name),driver=clean(await read(path.join(base,'name')))||name;
   for(const file of (await list(base)).filter(n=>/^temp\d+_input$/.test(n)).sort((a,b)=>parseInt(a.slice(4))-parseInt(b.slice(4))).slice(0,16)){
    const stem=file.replace('_input',''),label=clean(await read(path.join(base,stem+'_label')))||stem,critical=Number(String(await read(path.join(base,stem+'_crit'))).trim())/1000;
    rows.push({file:path.join(base,file),label:clean(driver+' · '+label),cpu:/coretemp|k10temp|zenpower|cpu/i.test(driver),package:/package|tctl|tdie/i.test(label),critical_c:critical>0&&critical<=150?critical:null});
   }
  }
  for(const name of (await list(thermal)).filter(n=>/^thermal_zone\d+$/.test(n)).slice(0,16)){
   const base=path.join(thermal,name),label=clean(await read(path.join(base,'type')))||name;rows.push({file:path.join(base,'temp'),label,cpu:/cpu|pkg|k10/i.test(label),package:/pkg|package/i.test(label),critical_c:null});
  }
  sensors=rows.sort((a,b)=>Number(b.cpu)-Number(a.cpu)||Number(b.package)-Number(a.package)).slice(0,16);discovered=at;
 }
 async function sample(){
  const at=now(),cpus=os.cpus(),current=cpuTimes(cpus);
  if(previousAt&&at<previousAt){previous=null;discovered=-Infinity;temperatureAt=-Infinity;diskAt=-Infinity;}
  const [mem]=await Promise.all([read(path.join(proc,'meminfo')),(async()=>{
   if(at-discovered>=60000)await discover(at);
   if(at-temperatureAt>=10000){const values=await Promise.all(sensors.map(async s=>{const value=String(await read(s.file)).trim(),celsius=value!==''?Number(value)/1000:NaN;return Number.isFinite(celsius)&&celsius>=-40&&celsius<=150?{label:s.label,celsius,critical_c:s.critical_c,cpu:s.cpu,package:s.package}:null;}));temperatures=values.filter(Boolean);temperatureAt=at;}
  })(),(async()=>{if(at-diskAt>=30000){try{diskData=disk(await fs.statfs(root));}catch{diskData=disk(null);}diskAt=at;}})(),(async()=>{if(osName===null){const text=await read(osRelease),value=text.match(/^PRETTY_NAME=(.*)$/m)?.[1]||os.type();osName=clean(value.replace(/^(["'])(.*)\1$/,'$2').replace(/\\(["\\])/g,'$1'));}})()]);
  const primary=[...temperatures].sort((a,b)=>Number(b.cpu)-Number(a.cpu)||Number(b.package)-Number(a.package)||b.celsius-a.celsius)[0];
  cached={sampled_at:new Date(at).toISOString(),available:true,cpu_percent:at-previousAt<=30000?cpuPercent(current,previous):null,cpu_count:cpus.length||null,cpu_model:clean(cpus[0]?.model)||null,...memory(mem,os.totalmem(),os.freemem()),...diskData,disk_sampled_at:new Date(diskAt).toISOString(),temperature_c:primary?.celsius??null,temperature_label:primary?.label||null,temperature_critical_c:primary?.critical_c??null,temperature_sampled_at:new Date(temperatureAt).toISOString(),temperatures:temperatures.map(({cpu,package:pkg,...s})=>s),load_average:os.loadavg().map(v=>number(v)?Math.round(v*100)/100:null),load_1m:number(os.loadavg()[0])?Math.round(os.loadavg()[0]*100)/100:null,uptime_seconds:Math.floor(os.uptime()),architecture:os.arch(),os_name:osName,kernel:os.release(),hostname:os.hostname(),app_version:version,node_version:process.version,app_uptime_seconds:Math.floor(process.uptime()),process_rss_bytes:process.memoryUsage().rss};
  cached.history=history.append(cached);previous=current;previousAt=at;return cached;
 }
 return {read:()=>cached,sample:()=>{if(!pending)pending=sample().finally(()=>{pending=null;});return pending;}};
}
module.exports={memory,disk,cpuTimes,cpuPercent,createHistory,createSampler};
