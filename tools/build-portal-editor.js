'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),zlib=require('node:zlib'),esbuild=require('esbuild');
const root=path.resolve(__dirname,'..'),output=path.join(root,'public','editor-dist');
const hash=value=>crypto.createHash('sha256').update(value).digest('hex').slice(0,12);
async function bundle(entry,globalName){
 const result=await esbuild.build({absWorkingDir:root,absWorkingDir:root,entryPoints:[path.join(root,'client',entry+'.js')],bundle:true,write:false,metafile:true,format:'iife',...(globalName?{globalName}:{}),platform:'browser',target:['chrome90','firefox90','safari15'],minify:true,legalComments:'eof',charset:'utf8',logLevel:'warning'});
 const file=result.outputFiles[0].contents,name=entry+'.'+hash(file)+'.js';fs.writeFileSync(path.join(output,name),file);
 return {name,bytes:file.length,gzip:zlib.gzipSync(file).length,inputs:Object.keys(result.metafile.inputs)};
}
function notices(inputs){
 const packages=new Map();
 for(const input of inputs){
  const parts=input.replace(/\\/g,'/').split('/'),index=parts.lastIndexOf('node_modules');if(index<0||!parts[index+1])continue;
  const length=parts[index+1].startsWith('@')?2:1,directory=path.resolve(root,...parts.slice(0,index+1+length));if(packages.has(directory))continue;
  const json=JSON.parse(fs.readFileSync(path.join(directory,'package.json'),'utf8'));
  const licenses=fs.readdirSync(directory).filter(name=>/^licen[sc]e(?:[._-].*)?$/i.test(name)&&fs.statSync(path.join(directory,name)).isFile());
  if(!licenses.length)throw Error('Missing bundled package license: '+json.name);
  packages.set(directory,{name:json.name,version:json.version,license:json.license,text:licenses.map(name=>fs.readFileSync(path.join(directory,name),'utf8').trim()).join('\n\n')});
 }
 const text=['KingsOS portal code editor — bundled third-party notices','Locally bundled CodeMirror, Lezer and Prettier packages.\n'];
 for(const entry of [...packages.values()].sort((a,b)=>a.name.localeCompare(b.name)))text.push(entry.name+' '+entry.version+' ('+entry.license+')','='.repeat(72),entry.text,'');
 fs.writeFileSync(path.join(output,'THIRD_PARTY_NOTICES.txt'),text.join('\n').trimEnd()+'\n');
}
async function build(){
 fs.mkdirSync(output,{recursive:true});
 const engine=await bundle('portal-code-engine','KingsOSPortalCodeEngine'),formatter=await bundle('portal-code-format-worker');
 if(engine.gzip>256*1024||formatter.gzip>384*1024)throw Error('Editor gzip budget exceeded (engine256KiB / formatter384KiB). Review the lazy bundles before release.');
 notices([...engine.inputs,...formatter.inputs]);
 const manifest={version:1,engine:engine.name,formatter:formatter.name,bytes:{engine:engine.bytes,formatter:formatter.bytes},gzip:{engine:engine.gzip,formatter:formatter.gzip}};
 manifest.id=hash(JSON.stringify(manifest));const temporary=path.join(output,'manifest.json.tmp');fs.writeFileSync(temporary,JSON.stringify(manifest,null,2)+'\n');fs.renameSync(temporary,path.join(output,'manifest.json'));
 console.log(JSON.stringify(manifest));
}
build().catch(error=>{console.error(error);process.exitCode=1;});
