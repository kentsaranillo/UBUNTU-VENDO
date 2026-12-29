'use strict';
const nativeFs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {fresh}=require('./network-freshness');
const TASKS=new Set(['test','capacity','bundle','drill','pitr-plan','pitr-stage','configure']);
const fail=(message,status=409)=>{throw Object.assign(Error(message),{status});};
function createOperations({fs=nativeFs,requests='/run/debian-vendoos/operations-requests',state='/var/lib/kingsos-operations',activeCoins=async()=>false,activeNetwork=async()=>false,event=async()=>{},now=Date.now}={}){
 let submitting=false;
 const tickets=new Map();
 const read=(file,max=256000)=>{try{const s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink()||s.size>max)return null;return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}};
 function status(){let jobs=[];try{jobs=fs.readdirSync(path.join(state,'status')).filter(n=>/^[a-f0-9-]{36}\.json$/.test(n)).map(n=>read(path.join(state,'status',n))).filter(Boolean);}catch{}
  const summary=read(path.join(state,'summary.json')),workerReady=fs.existsSync(requests)&&fs.existsSync(path.join(state,'status'))&&summary?.worker_ready===true&&fresh(summary.updated_at,1800000,now());
  try{for(const name of fs.readdirSync(requests).filter(n=>/^[a-f0-9-]{36}\.request$/.test(n))){const r=read(path.join(requests,name),16384);if(r&&TASKS.has(r.task)&&!jobs.some(j=>j.id===r.id))jobs.push({id:r.id,task:r.task,phase:'queued',created_at:r.created_at,message:workerReady?'Waiting for worker':'Worker unavailable. Check kingsos-operations.path and .timer on the server.'});}}catch{}
  jobs.sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));jobs=jobs.slice(0,20);
  return {worker_ready:workerReady,worker_message:workerReady?'Ready':'Worker unavailable or heartbeat stale. Check kingsos-operations.path and kingsos-operations.timer.',summary,jobs,busy:jobs.some(j=>['queued','running'].includes(j.phase)),tasks:[...TASKS].filter(t=>t!=='configure')};}
 function options(task,input={}){if(!input||typeof input!=='object'||Array.isArray(input))fail('Invalid options.',400);
  if(task==='configure'){if(Object.keys(input).some(k=>!['daily_bundle','weekly_drill','include_zerotier'].includes(k)))fail('Unknown setting.',400);return Object.fromEntries(['daily_bundle','weekly_drill','include_zerotier'].map(k=>{if(typeof input[k]!=='boolean')fail('Use on/off settings.',400);return [k,input[k]];}));}
  if(task==='bundle'){if(Object.keys(input).some(k=>!['encrypted','password','include_zerotier'].includes(k)))fail('Unknown bundle option.',400);const encrypted=input.encrypted===true,password=String(input.password||'');if(encrypted&&(password.length<16||password.length>256))fail('Use an export password of 16–256 characters.',400);return {encrypted,password:encrypted?password:'',include_zerotier:input.include_zerotier===true};}
  if(Object.keys(input).length)fail('This test does not accept custom commands, paths or endpoints.',400);return {};
 }
 async function request(task,input,username){if(!TASKS.has(task))fail('Choose a supported operation.',400);const opts=options(task,input);if(submitting)fail('An operation is already queued.');submitting=true;try{const current=status();if(!current.worker_ready)fail(current.worker_message,503);if(current.busy)fail('Wait for the current operation to finish.');
  try{if(fs.readdirSync(requests).some(n=>n.endsWith('.request')))fail('An operation is already queued.');}catch(e){if(e.status)throw e;fail('Request service unavailable.',503);}
  if(await activeNetwork())fail('Finish the network change first.');if(await activeCoins())fail('Finish active coin insertion first.');
  const id=crypto.randomUUID(),at=new Date(now()).toISOString(),request={id,task,options:opts,requested_by:String(username).slice(0,64),created_at:at};
  const temp=path.join(requests,id+'.tmp'),target=path.join(requests,id+'.request');
  try{fs.writeFileSync(temp,JSON.stringify(request),{mode:0o600,flag:'wx'});fs.renameSync(temp,target);}catch(e){try{fs.unlinkSync(temp);}catch{}throw e;}
  await event('info','system.operation_requested','System operation requested',{id,task,username});return {id,task,phase:'queued',created_at:at,message:'Queued'};
 }finally{submitting=false;}
 }
 function exported(id){if(!/^[a-f0-9-]{36}$/.test(id))fail('Invalid export.',400);const p=path.join(state,'exports',id+'.kingsos.enc');let stat;try{stat=fs.lstatSync(p);}catch{fail('Export unavailable.',404);}if(!stat.isFile()||stat.isSymbolicLink())fail('Export unavailable.',404);return {path:p,size:stat.size,name:'kingsos-recovery-'+id+'.enc'};}
 function issueExport(id,sessionHash){exported(id);for(const [key,t]of tickets)if(t.expires<now())tickets.delete(key);if(tickets.size>=32)fail('Too many pending downloads. Retry shortly.');const ticket=crypto.randomBytes(32).toString('base64url');tickets.set(crypto.createHash('sha256').update(ticket).digest('hex'),{id,sessionHash,expires:now()+120000});return {url:'/api/system-export/'+id+'?ticket='+ticket};}
 function consumeExport(id,ticket){if(typeof ticket!=='string'||ticket.length>100)fail('Download ticket expired.',403);const key=crypto.createHash('sha256').update(ticket).digest('hex'),t=tickets.get(key);tickets.delete(key);if(!t||t.id!==id||t.expires<now())fail('Download ticket expired.',403);return {...exported(id),sessionHash:t.sessionHash};}
 return {status,request,exported,options,issueExport,consumeExport};
}
module.exports={createOperations,TASKS};
