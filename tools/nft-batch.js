'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{execFileSync}=require('node:child_process');
const MAX_NFT_BYTES=16*1024*1024;
// Node passes child stdin as a socket; some supported nft versions reject it.
// A private regular file keeps each batch atomic across those versions too.
function runNftBatch(input,{directory=os.tmpdir(),args=['-f','-'],execute=execFileSync,timeout=15000}={}){
 const bytes=typeof input==='string'?Buffer.from(input):Buffer.isBuffer(input)?input:null;
 if(!bytes||bytes.length>MAX_NFT_BYTES)throw Error('nft batch exceeds its bounded input size');
 if(!Array.isArray(args)||!(args.length===2&&args[0]==='-f'&&args[1]==='-'||args.length===3&&args[0]==='-c'&&args[1]==='-f'&&args[2]==='-'))throw Error('Unsupported nft batch operation');
 const temporary=fs.mkdtempSync(path.join(directory,'nft-batch-')),file=path.join(temporary,'rules.nft');let failure;
 try{
  fs.chmodSync(temporary,0o700);fs.writeFileSync(file,bytes,{mode:0o600,flag:'wx'});
  return execute('/usr/sbin/nft',[...args.slice(0,-1),file],{encoding:'utf8',maxBuffer:8*1024*1024,timeout,stdio:['ignore','pipe','pipe']});
 }catch(error){failure=error;throw error;}
 finally{
  let cleanup;
  try{fs.unlinkSync(file);}catch(error){if(error.code!=='ENOENT')cleanup=error;}
  try{fs.rmdirSync(temporary);}catch(error){if(error.code!=='ENOENT')cleanup||=error;}
  if(cleanup){if(failure)failure.cleanup_error=cleanup.message;else throw cleanup;}
 }
}
module.exports={runNftBatch,MAX_NFT_BYTES};
