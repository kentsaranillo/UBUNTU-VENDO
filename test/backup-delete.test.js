'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {deleteBackups}=require('../tools/backup-delete');
async function fixture(t){
 const parent=path.resolve(os.tmpdir()),directory=await fs.promises.mkdtemp(path.join(parent,'kingsos-backup-delete-'));
 t.after(async()=>{assert.equal(path.dirname(path.resolve(directory)),parent);assert(path.basename(directory).startsWith('kingsos-backup-delete-'));await fs.promises.rm(directory,{recursive:true,force:true});});
 return {directory,write:async name=>{await fs.promises.writeFile(path.join(directory,name),'disposable fixture');return name;},exists:name=>fs.existsSync(path.join(directory,name))};
}
test('one request deletes more than 1000 selected files; unselected backup remains',async t=>{
 const f=await fixture(t),names=Array.from({length:1201},(_,i)=>'selected-'+i+'.dump');await f.write('keep.dump');
 for(const name of names)await f.write(name);
 const result=await deleteBackups({directory:f.directory,names:[...names,names[0]]});assert.equal(result.deleted_count,1201);assert.deepEqual(result.deleted,names);assert(!result.error);assert(f.exists('keep.dump'));assert.equal((await fs.promises.readdir(f.directory)).length,1);
});
test('invalid, missing and in-use selections do not remove any valid backup',async t=>{
 const f=await fixture(t);await f.write('keep.dump');
 for(const names of [[],null,['keep.dump','../outside.dump'],['keep.dump',{}],['keep.dump','missing.dump']]){await assert.rejects(deleteBackups({directory:f.directory,names}),e=>[400,404].includes(e.status));assert(f.exists('keep.dump'));}
 await assert.rejects(deleteBackups({directory:f.directory,names:['keep.dump'],pendingNames:new Set(['keep.dump'])}),e=>e.status===409);assert(f.exists('keep.dump'));
});
test('symlink, non-file and outside-directory targets are rejected before unlink',async t=>{
 const f=await fixture(t);await f.write('keep.dump');const defaults=fs.promises;
 for(const stat of [{isSymbolicLink:()=>true,isFile:()=>true},{isSymbolicLink:()=>false,isFile:()=>false}]){
  let unlinked=false;await assert.rejects(deleteBackups({directory:f.directory,names:['keep.dump'],io:{...defaults,lstat:async()=>stat,unlink:async()=>{unlinked=true;}}}),e=>e.status===400);assert(!unlinked);
 }
 await assert.rejects(deleteBackups({directory:f.directory,names:['keep.dump'],io:{...defaults,realpath:async file=>file===f.directory?f.directory:path.join(path.dirname(f.directory),'outside.dump')}}),e=>e.status===400);assert(f.exists('keep.dump'));
});
test('filesystem failure reports exactly what was deleted and leaves remaining files',async t=>{
 const f=await fixture(t),names=['one.dump','two.dump','three.dump'];for(const name of names)await f.write(name);
 const result=await deleteBackups({directory:f.directory,names,io:{...fs.promises,unlink:async file=>{if(path.basename(file)==='two.dump')throw Object.assign(Error('denied'),{code:'EACCES'});return fs.promises.unlink(file);}}});
 assert.deepEqual(result.deleted,['one.dump']);assert.equal(result.deleted_count,1);assert.equal(result.remaining_count,2);assert.equal(result.failed_name,'two.dump');assert(result.error);assert(!f.exists('one.dump'));assert(f.exists('two.dump')&&f.exists('three.dump'));
 const retried=await deleteBackups({directory:f.directory,names:['two.dump','three.dump']});assert.equal(retried.deleted_count,2);
});
