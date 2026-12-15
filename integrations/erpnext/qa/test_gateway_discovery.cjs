'use strict';
// Pure SQL-adapter fixture; no PostgreSQL, Docker, filesystem or network calls.
const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
const {discover,checkIdentity,PROJECT}=require('./gateway_preview.cjs');
function fixture(patch={}){
 const id={branch_id:randomUUID(),gateway_id:randomUUID()},location={database:'kingslink_gateway',db_user:'kingslink_gateway',schema:'public'};
 const data={id,location,locals:[{...id,revoked:false}],branches:1,counts:{customers:0,services:0,invoices:0,payments:0,accounts:0},legacy:false,marker:null,...patch},sql=[];
 return {data,sql,transaction:async work=>work(),query:async query=>{sql.push(query);assert.equal(query,'SET TRANSACTION READ ONLY');},all:async query=>{sql.push(query);return data.locals;},get:async query=>{sql.push(query);if(query.includes('current_database()'))return data.location;if(query.includes('count(*) AS n FROM isp_branches'))return {n:data.branches};if(query.includes('AS customers'))return data.counts;if(query.includes('SELECT EXISTS'))return {present:data.legacy};if(query.includes('SELECT value FROM settings'))return data.marker?{value:data.marker}:undefined;throw Error('Unexpected fixture SQL');}};
}
test('discovery reads dynamic identities and never issues a mutation',async()=>{
 const db=fixture(),result=await discover(db);assert.deepEqual({branch_id:result.branch_id,gateway_id:result.gateway_id},db.data.id);assert.equal(result.pristine,true);assert.equal(result.marker_state,'uninitialized');
 assert.ok(db.sql.every(sql=>/^(SELECT|SET TRANSACTION READ ONLY)/.test(sql)));
 db.data.marker=JSON.stringify({version:1,project:PROJECT,...db.data.id,...db.data.location});assert.equal((await discover(db)).marker_state,'verified');
 checkIdentity(result,db.data.id);assert.throws(()=>checkIdentity(result,{...db.data.id,gateway_id:randomUUID()}));
});
test('discovery rejects ambiguous identities, legacy records, financial rows and foreign markers',async()=>{
 for(const patch of [{location:{database:'live',db_user:'kingslink_gateway',schema:'public'}},{location:{database:'kingslink_gateway',db_user:'postgres',schema:'public'}},{location:{database:'kingslink_gateway',db_user:'kingslink_gateway',schema:'other'}},{locals:[]},{locals:[{branch_id:randomUUID(),gateway_id:randomUUID(),revoked:true}]},{branches:2},{legacy:true},{counts:{customers:0,services:0,invoices:1,payments:0,accounts:0}},{marker:'not-json'},{marker:JSON.stringify({version:1,project:'foreign'})}])await assert.rejects(discover(fixture(patch)));
 const duplicate=fixture();duplicate.data.locals.push({...duplicate.data.locals[0],gateway_id:randomUUID()});await assert.rejects(discover(duplicate));
});
test('the actual stdin discovery entrypoint runs with CommonJS require.main absent',async()=>{
 const db=fixture();db.close=async()=>{};const output=[];
 const load=name=>{if(name==='node:fs')return {existsSync:value=>value==='/.dockerenv'};if(name==='/app/postgres-db')return {PostgresDatabase:function(){return db;}};throw Error('Unexpected dependency');};
 const source=require('node:fs').readFileSync(require('node:path').join(__dirname,'gateway_preview.cjs'),'utf8');
 const context={require:load,module:{exports:{}},URL,process:{env:{DATABASE_URL:'postgres://gateway-db/kingslink_gateway',DATA_DIR:'/data',DISABLE_SYSTEM_POWER:'1'},argv:['node','-','discover']},console:{log:value=>output.push(JSON.parse(value))}};
 await require('node:vm').runInNewContext(source,context);
 assert.equal(output.length,1);assert.equal(output[0].stage,'discover');assert.equal(output[0].gateway_id,db.data.id.gateway_id);assert.ok(db.sql.every(sql=>/^(SELECT|SET TRANSACTION READ ONLY)/.test(sql)));
});
