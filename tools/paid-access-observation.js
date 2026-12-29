'use strict';
const {fresh}=require('./network-freshness');
const FILE='/run/debian-vendoos/access-observations/status.json',mac=/^[a-f0-9]{2}(?::[a-f0-9]{2}){5}$/;
function parseAllowed(raw){const body=typeof raw==='string'?JSON.parse(raw):raw,set=body?.nftables?.map(item=>item.set).find(s=>s?.name==='allowed_macs');if(!set)throw Error('Paid access set unavailable');
 const values=(set.elem||[]).map(e=>typeof e==='string'?e:e?.elem?.val||e?.val).filter(v=>typeof v==='string').map(v=>v.toLowerCase());if(values.length>20000||values.some(v=>!mac.test(v)))throw Error('Paid access observation exceeds limits');return new Set(values);}
function read(fs,file=FILE,now=Date.now()){try{const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>800000)return {available:false};const r=JSON.parse(fs.readFileSync(file,'utf8'));if(!fresh(r.sampled_at,15000,now)||r.available!==true||!Array.isArray(r.allowed)||r.allowed.length>20000||r.allowed.some(v=>typeof v!=='string'||!mac.test(v)))return {available:false,sampled_at:r.sampled_at};return {...r,allowed:new Set(r.allowed)};}catch{return {available:false};}}
function missing(batch,allowed){const desired=[...batch.matchAll(/add element inet vendo allowed_macs \{ ([a-f0-9:]{17}) timeout/g)].map(m=>m[1]);return desired.filter(mac=>!allowed.has(mac));}
async function reconcile(batch,{readKernel,buildCurrent,apply}){
 let allowed=parseAllowed(readKernel()),absent=missing(batch,allowed),after=0;
 if(absent.length){
  // Shaping or accounting may have awaited work since the first read. Expired,
  // paused and blocked entitlements must be removed from the repair command.
  const current=await buildCurrent();apply(current);allowed=parseAllowed(readKernel());after=missing(current,allowed).length;
 }
 return {allowed,missing_before:absent.length,missing_after:after};
}
module.exports={FILE,parseAllowed,read,missing,reconcile};
