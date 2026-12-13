'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{execFileSync}=require('node:child_process'),http=require('node:http'),https=require('node:https');
const {createProxy,cleanHeaders}=require('../deploy/debian/genieacs-cwmp-proxy.cjs');
const openssl=process.env.OPENSSL||process.env.OPENSSL_BINARY||'openssl';
function listen(server){return new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server.address().port));});}
function request(port,options={},body=''){return new Promise((resolve,reject)=>{const req=https.request({hostname:'127.0.0.1',port,path:'/',method:'POST',...options},res=>{const parts=[];res.on('data',p=>parts.push(p));res.on('end',()=>resolve({code:res.statusCode,headers:res.headers,body:Buffer.concat(parts).toString()}));});req.on('error',reject);req.end(body);});}
test('hop-by-hop stripping preserves CWMP authentication and cookies',()=>{
 const headers=cleanHeaders({authorization:'Digest fixture',cookie:'session=fixture',connection:'X-Internal', 'x-internal':'remove','transfer-encoding':'chunked'});
 assert.equal(headers.authorization,'Digest fixture');assert.equal(headers.cookie,'session=fixture');assert.equal(headers['x-internal'],undefined);assert.equal(headers.connection,undefined);assert.equal(headers['transfer-encoding'],undefined);
});
test('real TLS, SAN trust, fixed CWMP forwarding, challenge and bounded requests',async()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'vendo-ingress-test-'));let upstream,proxy;
 try{
 const key=path.join(tmp,'key.pem'),cert=path.join(tmp,'cert.pem');
 execFileSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-sha256','-days','1','-keyout',key,'-out',cert,'-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1'],{stdio:'ignore'});
 const ca=fs.readFileSync(cert),seen=[];
 upstream=http.createServer((req,res)=>{const parts=[];req.on('data',p=>parts.push(p));req.on('end',()=>{seen.push({method:req.method,url:req.url,headers:req.headers,body:Buffer.concat(parts).toString(),socket:req.socket});if(!req.headers.authorization){res.writeHead(401,{'WWW-Authenticate':'Digest realm="GenieACS", nonce="fixture"'});res.end();}else{res.writeHead(200,{'Content-Type':'text/xml','Set-Cookie':'session=fixture; HttpOnly'});res.end('<SOAP/>');}});});
 const target=await listen(upstream);proxy=createProxy({address:'127.0.0.1',port:7548},{key:fs.readFileSync(key),cert:ca},target);const port=await listen(proxy);
 const challenge=await request(port,{ca});assert.equal(challenge.code,401);assert.match(challenge.headers['www-authenticate'],/GenieACS/);
 const result=await request(port,{ca,path:'/cwmp?fixture=1',headers:{authorization:'Digest fixture',cookie:'session=fixture','x-forwarded-for':'spoofed'}},'<Inform/>');
 assert.equal(result.code,200);assert.equal(result.body,'<SOAP/>');assert.match(result.headers['set-cookie'][0],/session=fixture/);assert.equal(seen.at(-1).url,'/cwmp?fixture=1');assert.equal(seen.at(-1).body,'<Inform/>');assert.equal(seen.at(-1).headers.authorization,'Digest fixture');assert.equal(seen.at(-1).headers['x-forwarded-for'],undefined);
 const a=new https.Agent({keepAlive:true,maxSockets:1}),b=new https.Agent({keepAlive:true,maxSockets:1});
 try{const hit=async(agent,body)=>{await request(port,{ca,agent,headers:{authorization:'Digest fixture'}},body);return seen.at(-1).socket;};const a1=await hit(a,'A Inform'),b1=await hit(b,'B Inform'),a2=await hit(a,''),b2=await hit(b,'');assert.equal(a1,a2,'CPE A keeps its CWMP socket');assert.equal(b1,b2,'CPE B keeps its CWMP socket');assert.notEqual(a1,b1,'Different CPEs never share upstream socket/session');}finally{a.destroy();b.destroy();}
 await assert.rejects(request(port),/certificate|self-signed/i);
 await assert.rejects(request(port,{ca,servername:'not-the-ip.example'}),/altname|hostname|certificate/i);
 const before=seen.length;assert.equal((await request(port,{ca,method:'DELETE'})).code,405);assert.equal((await request(port,{ca,path:'http://127.0.0.1:7557/devices/'})).code,405);assert.equal((await request(port,{ca,headers:{'content-length':String(2*1024*1024+1)}})).code,413);assert.equal(seen.length,before,'rejected requests never reach an upstream');
 }finally{if(proxy){proxy.closeAllConnections();await new Promise(r=>proxy.close(r));}if(upstream){upstream.closeAllConnections();await new Promise(r=>upstream.close(r));}fs.rmSync(tmp,{recursive:true,force:true});}
});
