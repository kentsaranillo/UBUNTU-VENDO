'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
function database(file,failedCommand){
 const failure=new Error('injected '+failedCommand+' connection failure'),releases=[];
 const client={query:async sql=>{if(sql===failedCommand)throw failure;return {rows:[],rowCount:0};},release:error=>releases.push(error)};
 class Pool{on(){}async connect(){return client;}async query(){return {rows:[{healthy:true}]};}async end(){}}
 const mod={exports:{}};
 const scopedRequire=name=>name==='pg'?{Pool,types:{setTypeParser(){}}}:name==='./postgres-schema'?{postgresDDL:s=>s}:require(name);
 vm.runInNewContext('(function(require,module,process){'+fs.readFileSync(path.join(__dirname,'..',file),'utf8')+'\n})',{console})(scopedRequire,mod,{env:{DATABASE_URL:'postgresql:///test'},argv:['node','test']});
 return {db:file==='postgres-db.js'?new mod.exports.PostgresDatabase():mod.exports.createPostgresStore(),releases,failure};
}
test('failed PostgreSQL COMMIT destroys its connection before returning to the pool',async()=>{
 const {db,releases,failure}=database('postgres-db.js','COMMIT');
 await assert.rejects(db.transaction(async()=>42),e=>e===failure);assert.deepEqual(releases,[failure]);
 assert.equal((await db.get('SELECT 1')).healthy,true);
});
test('context cleanup destroys a connection whose ROLLBACK fails',async()=>{
 const {db,releases,failure}=database('postgres-db.js','ROLLBACK');
 await assert.rejects(db.context(async()=>{await db.exec('BEGIN');throw new Error('work failed');}));assert.deepEqual(releases,[failure]);
});
test('PostgreSQL store destroys a connection whose ROLLBACK fails',async()=>{
 const {db,releases,failure}=database('postgres-store.js','ROLLBACK');
 await assert.rejects(db.transaction(async()=>{throw new Error('work failed');}),/work failed/);assert.deepEqual(releases,[failure]);
});
