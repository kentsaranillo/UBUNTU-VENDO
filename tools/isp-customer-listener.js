'use strict';

const http=require('node:http');
const {isIP}=require('node:net');
const SECURITY=Symbol('customer-listener-security');
function deriveSecurity(req,trustLoopbackHttps=false){
 const peer=String(req.socket?.remoteAddress||'unknown'),loopback=['127.0.0.1','::1','::ffff:127.0.0.1'].includes(peer);
 const secure=trustLoopbackHttps===true&&loopback&&req.headers['x-forwarded-proto']==='https';
 const forwarded=req.headers['x-forwarded-for'];
 const client=secure&&typeof forwarded==='string'&&forwarded.length<=45&&isIP(forwarded)?forwarded:peer;
 return Object.freeze({secure,client_address:client});
}
function requestSecurity(req){return req[SECURITY];}
const ASSETS=new Set(['/assets/customer.css','/assets/customer.js','/assets/print-documents.js','/assets/print-documents.css','/assets/defaults/vendo-logo.svg','/assets/portal-lite-logo.svg','/assets/uploads/portal-logo.png','/assets/uploads/portal-logo.jpg','/assets/uploads/portal-logo.jpeg','/assets/uploads/portal-logo.webp']);
function classify(method,value){
 if(typeof value!=='string'||value.length>4096||!value.startsWith('/')||value.startsWith('//')||/[\\\x00-\x20\x7f]/.test(value))return 'deny';
 const raw=value.split('?')[0];if(raw.includes('%')||raw.split('/').some(x=>x==='.'||x==='..'))return 'deny';
 let pathname;try{pathname=new URL(value,'http://customer.invalid').pathname;}catch{return 'deny';}
 if(['GET','HEAD'].includes(method)&&pathname==='/api/customer/access-info')return 'info';
 if(['GET','HEAD'].includes(method)&&pathname==='/')return 'redirect';
 if(['GET','HEAD'].includes(method)&&(pathname==='/customer'||ASSETS.has(pathname)))return 'customer';
 if(['GET','HEAD','POST'].includes(method)&&/^\/api\/customer\/[a-z][a-z0-9/-]*$/.test(pathname)&&pathname!=='/api/customer/access-info')return 'customer';
 return 'deny';
}
async function start({handler,port,host='0.0.0.0',trustLoopbackHttps=false}){
 if(typeof handler!=='function'||!Number.isSafeInteger(port)||port<0||port>65535)throw Error('INVALID_CUSTOMER_LISTENER');
 const server=http.createServer((req,res)=>{
  const action=classify(req.method,req.url);
  res.setHeader('cache-control','no-store');res.setHeader('x-content-type-options','nosniff');res.setHeader('referrer-policy','no-referrer');
  if(action==='info'){res.setHeader('content-type','application/json');res.statusCode=200;return res.end(req.method==='HEAD'?'':JSON.stringify({customer_only:true,version:1}));}
  if(action==='redirect'){res.writeHead(303,{location:'/customer'});return res.end();}
  if(action==='deny'){res.writeHead(403,{'content-type':'application/json'});return res.end(req.method==='HEAD'?'':JSON.stringify({error:'This listener serves customer accounts only'}));}
  Object.defineProperty(req,SECURITY,{value:deriveSecurity(req,trustLoopbackHttps)});
  try{handler(req,res);}catch{if(!res.headersSent)res.writeHead(503,{'content-type':'application/json'});res.end(JSON.stringify({error:'Customer service unavailable'}));}
 });
 server.keepAliveTimeout=65000;server.headersTimeout=66000;server.requestTimeout=30000;server.maxRequestsPerSocket=1000;server.maxConnections=5000;
 const reject=(_req,socket)=>socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');server.on('connect',reject);server.on('upgrade',reject);
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,()=>{server.removeListener('error',reject);resolve();});});
 server.on('error',()=>console.error('Customer-only listener failed'));
 return {port:server.address().port,close:()=>new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()))};
}
module.exports={ASSETS,classify,start,deriveSecurity,requestSecurity};
