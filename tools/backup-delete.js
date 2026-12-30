'use strict';
const path=require('node:path'),nativeIo=require('node:fs').promises;
const fail=(message,status)=>{throw Object.assign(Error(message),{status});};
async function deleteBackups({directory,names,pendingNames=new Set(),io=nativeIo}){
 if(!Array.isArray(names)||!names.length||names.some(name=>typeof name!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:db|dump)$/.test(name)))fail('Select at least one valid backup.',400);
 const selected=[...new Set(names)];
 if(selected.some(name=>pendingNames.has(name)))fail('A selected backup is in use by a pending restore. Wait for it to finish before deleting.',409);
 let directoryReal;try{directoryReal=await io.realpath(directory);}catch{fail('Backup directory not found.',404);}
 const files=[];
 // Validate the WHOLE selection before deleting any file. Async filesystem
 // operations keep coin requests responsive even with a large selection.
 for(const name of selected){
  const file=path.join(directory,name);let stat,real;
  try{stat=await io.lstat(file);real=await io.realpath(file);}catch{fail('Backup not found: '+name,404);}
  if(stat.isSymbolicLink()||!stat.isFile())fail('Not a regular backup file: '+name,400);
  if(path.dirname(real)!==directoryReal)fail('Backup is outside the backup directory: '+name,400);
  files.push({name,file});
 }
 const deleted=[];
 for(const item of files){
  try{await io.unlink(item.file);deleted.push(item.name);}
  catch{return {deleted,deleted_count:deleted.length,remaining_count:selected.length-deleted.length,failed_name:item.name,error:'Could not delete '+item.name+'. Check file permissions or whether another operation is using it.'};}
 }
 return {deleted,deleted_count:deleted.length};
}
module.exports={deleteBackups};
