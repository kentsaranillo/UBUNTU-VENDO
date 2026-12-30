'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {observations,createIncidents}=require('../tools/system-incidents');
const {PGlite}=require('@electric-sql/pglite');
test('stale WAN telemetry is unknown; redundant all-WAN incidents collapse',()=>{
 const at=Date.now(),wans=[{interface:'wan1',online:false},{interface:'wan2',online:false}];
 let r=observations({now:at,network:{sampled_at:new Date(at-60000).toISOString(),wans}});
 assert.equal(r.find(r=>r.key==='telemetry').bad,true);assert.equal(r.find(r=>r.key==='internet').unknown,true);assert(r.filter(r=>r.key.startsWith('wan:')).every(r=>r.unknown));
 r=observations({now:at,network:{sampled_at:new Date(at).toISOString(),wans}});assert.equal(r.find(r=>r.key==='internet').bad,true);assert(r.filter(r=>r.key.startsWith('wan:')).every(r=>r.unknown));
});
test('a reviewed diagnostic resolves as a review; a real mismatch always wins',()=>{
 const reviewed=[{session_id:77,decision:'diagnostic_test'}];
 let rows=observations({credits:{issues:[],reviewed}}).filter(r=>r.key==='credit:77');assert.equal(rows.length,1);assert.equal(rows[0].bad,false);assert.match(rows[0].cause,/diagnostic test reviewed/);assert.match(rows[0].action,/No customer time/);
 rows=observations({credits:{issues:[{session_id:77,cause:'Pulse/payment mismatch',action:'Review'}],reviewed}}).filter(r=>r.key==='credit:77');assert.equal(rows.length,1);assert.equal(rows[0].bad,true);assert.equal(rows[0].severity,'critical');
});
test('issued recovery remains pending time; a conflicting credit issue always wins',()=>{
 const recoveries=[{session_id:23,state:'issued',seconds:600}];
 let rows=observations({credits:{issues:[],recoveries}}).filter(r=>r.key==='credit:23');assert.equal(rows.length,1);assert.equal(rows[0].bad,false);assert.match(rows[0].cause,/recovery code ready/);assert.match(rows[0].action,/no time added yet/);
 rows=observations({credits:{issues:[{session_id:23,cause:'Pulse/payment mismatch',action:'Review'}],recoveries}}).filter(r=>r.key==='credit:23');assert.equal(rows.length,1);assert(rows[0].bad);
});

test('incidents require repeated failures and recoveries, notify once and audit acknowledgement',async()=>{
 const pg=new PGlite(),db={query:(sql,args)=>pg.query(sql,args),all:async(sql,args)=>(await pg.query(sql,args)).rows,get:async(sql,args)=>(await pg.query(sql,args)).rows[0],transaction:async fn=>fn()};
 const events=[],i=createIncidents(db,{event:async(...args)=>events.push(args)});try{await i.initialize();const sample=bad=>[{key:'station:1',bad,severity:'warning',cause:'Station offline',action:'Check power'}];
 await i.sample(sample(true));assert.equal((await i.list()).length,0);await i.sample(sample(true));await i.sample(sample(true));assert.equal(events.length,1);assert.equal((await i.list())[0].occurrences,1);
 await i.acknowledge('station:1','owner',15);assert.equal((await i.list())[0].acknowledged_by,'owner');await i.sample(sample(false));await i.sample(sample(false));assert.equal((await i.list())[0].state,'open');await i.sample(sample(false));assert.equal((await i.list())[0].state,'resolved');assert.equal(events.length,2,'muted recovery remains in incident history without duplicate notification');
 await i.sample(sample(true));await i.sample(sample(true));assert.equal((await i.list())[0].occurrences,2);assert.equal((await i.list())[0].acknowledged_by,null);
 const wan=bad=>[{key:'wan:1',bad,severity:'warning',cause:'WAN unavailable',action:'Check ISP'}];await i.sample(wan(true));await i.sample(wan(true));for(let n=0;n<5;n++)await i.sample(wan(false));const recoveries=events.filter(e=>e[1]==='system.incident_recovered');assert.equal(recoveries.length,1);assert.equal(recoveries[0][2],'Recovered: WAN unavailable');
 }finally{await pg.close();}
});
