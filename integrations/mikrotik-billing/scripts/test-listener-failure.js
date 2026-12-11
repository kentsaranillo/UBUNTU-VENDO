'use strict';
// Exercise the actual startup listener against an occupied local port, without
// starting jobs or loading the production database.
const fs=require('node:fs'),http=require('node:http'),vm=require('node:vm'),assert=require('node:assert/strict'),path=require('node:path');
(async()=>{
 const owner=http.createServer((req,res)=>res.end('existing server'));
 await new Promise(resolve=>owner.listen(0,'127.0.0.1',resolve));
 let attempted;
 try {
  const source=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');
  const start=source.lastIndexOf('app.listen(PORT,');
  assert(start>=0);
  const code=source.slice(start,source.indexOf('// (captive-portal',start));
  const result=await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error('Listener failure did not terminate startup')),3000);
   vm.runInNewContext(code,{
    PORT:owner.address().port,
    app:{listen(port,cb){attempted=http.createServer();return attempted.listen(port,'127.0.0.1',cb);}},
    logger:{error(event,{error}){assert.equal(event,'http_listen_failed');assert.equal(error.code,'EADDRINUSE');}},
    process:{exit(code){clearTimeout(timer);resolve(code);}},
    console:{log(){throw Error('Occupied listener unexpectedly started');}}
   });
  });
  assert.equal(result,1);
  const r=await fetch('http://127.0.0.1:'+owner.address().port);assert.equal(await r.text(),'existing server');
  console.log('Passed: occupied HTTP port exits with code 1; existing listener is unchanged.');
 }finally{attempted?.close();owner.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
