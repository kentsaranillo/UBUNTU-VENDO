'use strict';
// Fixed CWMP and capability-scoped firmware upstreams. Never a general proxy.
const https=require('node:https'),http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const HOP=new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade']);
function cleanHeaders(headers){const blocked=new Set([...HOP,...String(headers.connection||'').toLowerCase().split(',').map(v=>v.trim())]);return Object.fromEntries(Object.entries(headers).filter(([key])=>!blocked.has(key.toLowerCase())));}
const FIRMWARE=/^\/firmware\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}-[a-f0-9]{64}\.bin)$/;
function createProxy(config,tls,upstreamPort=7547,firmwarePort=3080){
 if(!/^\d+\.\d+\.\d+\.\d+$/.test(config.address)||!Number.isInteger(config.port)||config.port<1024||config.port>65535)throw Error('Invalid ingress configuration');
 if(!Number.isInteger(firmwarePort)||firmwarePort<1||firmwarePort>65535)throw Error('Invalid fixed firmware upstream');
 // GenieACS binds CWMP session/nonces to its upstream socket. Never share an
 // upstream keep-alive pool between separate downstream CPE TLS connections.
 const bySocket=new WeakMap(),agents=new Set();
 const server=https.createServer({...tls,minVersion:'TLSv1.2',maxHeaderSize:16384},(req,res)=>{
  // Match the raw request target, before URL normalization or percent decoding.
  // Only the opaque download filename can select a resource on the application.
  if(req.url.startsWith('/firmware')){
   const match=FIRMWARE.exec(req.url);
   if(!match){res.writeHead(404);res.end();req.resume();return;}
   if(!['GET','HEAD'].includes(req.method)){res.writeHead(405,{Allow:'GET, HEAD'});res.end();req.resume();return;}
   if(req.headers['transfer-encoding']||req.headers['content-length']&&req.headers['content-length']!=='0'){res.writeHead(400);res.end();req.resume();return;}
   const headers={host:'127.0.0.1:'+firmwarePort};
   if(req.headers.range)headers.range=req.headers.range;
   const upstream=http.request({hostname:'127.0.0.1',port:firmwarePort,method:req.method,path:'/internal/isp-firmware/'+match[1],headers,agent:false,timeout:120000},reply=>{
    res.writeHead(reply.statusCode,{...cleanHeaders(reply.headers),'X-Vendo-Firmware-Delivery':'1'});reply.pipe(res);reply.on('error',()=>res.destroy());
   });
   upstream.on('timeout',()=>upstream.destroy());upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});
   req.on('aborted',()=>upstream.destroy());res.on('close',()=>{if(!res.writableFinished)upstream.destroy();});upstream.end();return;
  }
  if(!['POST','GET'].includes(req.method)||!req.url.startsWith('/')||req.url.startsWith('//')){res.writeHead(405);res.end();req.resume();return;}
  const length=req.headers['content-length'];if(length&&(!/^\d+$/.test(length)||Number(length)>2*1024*1024)){res.writeHead(413);res.end();req.resume();return;}
  const headers=cleanHeaders(req.headers);headers.host='127.0.0.1:'+upstreamPort;
  const finish=code=>{if(res.destroyed||res.writableEnded)return;if(!res.headersSent)res.writeHead(code);res.end();};
  let agent=bySocket.get(req.socket);if(!agent){agent=new http.Agent({keepAlive:true,maxSockets:1,maxFreeSockets:1,timeout:120000});bySocket.set(req.socket,agent);agents.add(agent);req.socket.once('close',()=>{agent.destroy();agents.delete(agent);});}
  // No forwarded identity headers are trusted by the fixed CWMP engine.
  delete headers['forwarded'];delete headers['x-forwarded-for'];delete headers['x-forwarded-host'];delete headers['x-forwarded-proto'];
  const upstream=http.request({hostname:'127.0.0.1',port:upstreamPort,method:req.method,path:req.url,headers,agent,timeout:120000},reply=>{
   const outgoing=cleanHeaders(reply.headers);if(String(reply.headers.connection).toLowerCase()==='close'){res.shouldKeepAlive=false;outgoing.connection='close';}
   res.writeHead(reply.statusCode,outgoing);reply.pipe(res);reply.on('error',()=>res.destroy());
  });
  let bytes=0;req.on('data',chunk=>{bytes+=chunk.length;if(bytes>2*1024*1024){upstream.destroy();finish(413);req.destroy();}});
  upstream.on('timeout',()=>upstream.destroy());upstream.on('error',()=>finish(502));
  req.on('aborted',()=>upstream.destroy());res.on('error',()=>upstream.destroy());res.on('close',()=>{if(!res.writableFinished)upstream.destroy();});req.pipe(upstream);
 });
 server.headersTimeout=30000;server.requestTimeout=120000;server.keepAliveTimeout=5000;server.maxConnections=64;
 server.on('connect',(_req,socket)=>socket.destroy());server.on('upgrade',(_req,socket)=>socket.destroy());
 server.on('tlsClientError',(_error,socket)=>socket.destroy());server.on('clientError',(_error,socket)=>socket.destroy());
 server.on('close',()=>{for(const agent of agents)agent.destroy();agents.clear();});return server;
}
if(require.main===module){try{
 const config=JSON.parse(fs.readFileSync('/etc/vendo-acs-ingress/config.json','utf8'));
 const cert=fs.readFileSync('/etc/vendo-acs-ingress/server.crt'),key=fs.readFileSync(path.join(process.env.CREDENTIALS_DIRECTORY||'/nonexistent','server.key'));
 const server=createProxy(config,{cert,key});server.on('error',()=>{console.error('CWMP HTTPS ingress failed');process.exit(1);});
 server.listen(config.port,config.address,()=>console.log('Private CWMP HTTPS ingress ready'));
 for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{server.close(()=>process.exit(0));setTimeout(()=>process.exit(0),10000).unref();});
}catch{console.error('CWMP HTTPS ingress configuration failed');process.exit(1);}}
module.exports={createProxy,cleanHeaders,FIRMWARE};
