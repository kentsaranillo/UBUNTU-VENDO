'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),zlib=require('node:zlib');
const {sendPublicPortalSource}=require('../tools/public-portal-source');
function response(payload,accept){let status,headers,body;sendPublicPortalSource({headers:{'accept-encoding':accept}},{writeHead(s,h){status=s;headers=h;},end(b){body=b;}},payload);return {status,headers,body};}
const payload={design:{id:1,revisionId:2,version:1,name:'Published public source',html:'<main>WiFi</main>'.repeat(1500),css:'body{color:navy}\n'.repeat(500),js:'// presentation only\n'.repeat(300),hash:'a'.repeat(64)}};
test('public source compression preserves exact published payload without caching activation',()=>{
 for(const [accept,encoding]of [['gzip','gzip'],['br,gzip','br'],['gzip;q=0,br;q=0',undefined],['',undefined]]){
  const r=response(payload,accept);assert.equal(r.status,200);assert.equal(r.headers['cache-control'],'no-store');assert.equal(r.headers.vary,'Accept-Encoding');assert.equal(r.headers['content-encoding'],encoding);assert.equal(r.headers['content-length'],r.body.length);assert.equal(r.headers.etag,undefined);
  const raw=encoding==='br'?zlib.brotliDecompressSync(r.body):encoding==='gzip'?zlib.gunzipSync(r.body):r.body;assert.deepEqual(JSON.parse(raw),payload);
  if(encoding)assert(r.body.length<raw.length/4);
 }
});
test('inactive and newly selected public designs are returned fresh on every call',()=>{
 const none=response({design:null},'gzip,br');assert.equal(none.headers['content-encoding'],undefined);assert.deepEqual(JSON.parse(none.body),{design:null});
 const changed=response({design:{...payload.design,id:3,revisionId:4,name:'Next version'}},'gzip');assert.equal(JSON.parse(zlib.gunzipSync(changed.body)).design.revisionId,4);
});
