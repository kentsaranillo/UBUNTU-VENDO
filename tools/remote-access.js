'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),{randomBytes}=require('node:crypto');
function createRemoteAccess({root='/var/lib/vendoos-remote',queue='/run/debian-vendoos/remote-requests'}={}){
 let pending=false;
 async function read(name){try{return JSON.parse(await fs.readFile(path.join(root,name),'utf8'));}catch{return null;}}
 async function status(){return {...(await read('status.json')||{installed:false,configured:false}),job:await read('job.json')};}
 async function request(action,memberId,networkId){
  const network=String(networkId||'').trim().toLowerCase();
  if(!['setup','authorize','revoke','join','leave'].includes(action)||['authorize','revoke'].includes(action)&&!/^[a-f0-9]{10}$/.test(memberId||'')||['join','leave'].includes(action)&&(!/^[a-f0-9]{16}$/.test(network)||/^0+$/.test(network)))throw Object.assign(Error('Invalid remote-access action or Node ID'),{status:400});
  if(pending)throw Object.assign(Error('A remote-access request is already being queued'),{status:409});
  pending=true;
  try{const current=await status();if(action==='leave'&&current.network_id===network)throw Object.assign(Error('The automatic management network cannot be left here'),{status:409});if(current.job?.phase==='running'||(await fs.readdir(queue)).some(name=>name.endsWith('.request')))throw Object.assign(Error('Remote setup is already running'),{status:409});const id=randomBytes(16).toString('hex'),file=path.join(queue,id+'.tmp');await fs.writeFile(file,JSON.stringify({id,action,member_id:memberId||'',...(['join','leave'].includes(action)?{network_id:network}:{})}),{mode:0o600,flag:'wx'});await fs.rename(file,path.join(queue,id+'.request'));return {id,phase:'queued',message:'Remote-access request queued.'};}finally{pending=false;}
 }
 return {status,request};
}
module.exports={createRemoteAccess};
