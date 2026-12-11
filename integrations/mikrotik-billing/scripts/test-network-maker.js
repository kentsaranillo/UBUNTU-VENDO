const assert = require('node:assert/strict');
process.env.DB_PATH = ':memory:';
const express = require('express');
const app = express();
app.use(express.json());
app.use('/topology', require('../routes/topology'));
const server = app.listen(0, '127.0.0.1', async () => {
  const base = `http://127.0.0.1:${server.address().port}/topology`;
  const request = async (path='', method='GET', body) => { const r=await fetch(base+path,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});assert.equal(r.status,200);return r.json(); };
  try {
    const data = {nodes:[{id:'r1',type:'router',label:'Core',x:10,y:20}],edges:[],meta:{kind:'network-maker',version:1}};
    const created = await request('', 'POST', {name:'Network maker test',data});
    const legacy = await request('', 'POST', {name:'Existing map topology',data:{nodes:[],edges:[]}});
    const rows = await request();
    assert.equal(rows.find(r=>r.id===created.id).kind,'network-maker');
    assert.equal(rows.find(r=>r.id===legacy.id).kind,null);
    assert.deepEqual((await request('/'+created.id)).data,data);
    data.nodes[0].x=150;
    await request('/'+created.id,'PUT',{name:'Moved router',data});
    assert.equal((await request('/'+created.id)).data.nodes[0].x,150);
    await request('/'+created.id,'DELETE');
    assert(!(await request()).some(r=>r.id===created.id));
    console.log('PASS: topology maker storage, kind isolation, update and delete (in-memory database)');
  } catch(e) { console.error(e);process.exitCode=1; }
  finally {server.close();}
});
