'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {createPortalAssets,acceptedEncoding,captivePayload}=require('../tools/portal-assets');
test('HTTP portal renders one stylesheet and one compatible script per theme',()=>{
 const root=path.join(__dirname,'../public'),assets=createPortalAssets(root),source=fs.readFileSync(path.join(root,'portal.html'),'utf8');
 for(const theme of ['lite','neon','battle-royale','ad-showcase']){const html=assets.render(source,theme);assert.equal((html.match(/<link rel="stylesheet"/g)||[]).length,1);assert.equal((html.match(/<script src=/g)||[]).length,1);assert.ok(html.includes('portal-dist/'));assert.ok(html.includes('id="voucherError"'));assert.ok(!html.includes('src="https://'));}
 assert.notEqual(assets.variant('lite'),assets.variant('neon'));
});
test('compression honors disabled encodings and quality values',()=>{
 assert.equal(acceptedEncoding('gzip, deflate'),'gzip');assert.equal(acceptedEncoding('br;q=0, gzip;q=1'),'gzip');assert.equal(acceptedEncoding('gzip;q=0, br;q=0'),'');assert.equal(acceptedEncoding('gzip;q=1, br;q=0.5'),'gzip');assert.equal(acceptedEncoding('br,gzip'),'br');
});
test('decorative art does not preload ahead of portal scripts and access readiness',()=>{
 const root=path.join(__dirname,'../public'),assets=createPortalAssets(root),source=fs.readFileSync(path.join(root,'portal.html'),'utf8');
 for(const theme of ['lite','custom-code','ad-showcase','mythic-arena','strike-zone','block-world','spike-protocol','ancient-clash','counter-ops'])assert(!assets.render(source,theme).includes('rel="preload"'));
});
test('captive state omits paid-session hints; active remaining time is a nonnegative integer',()=>{
 assert.deepEqual(captivePayload({status:'paused',remaining_seconds:50},'http://10.0.0.1/'),{captive:true,'user-portal-url':'http://10.0.0.1/'});
 const active=captivePayload({status:'active',remaining_seconds:62.8},'http://10.0.0.1/');assert.equal(active['seconds-remaining'],62);assert.equal(active.captive,false);
});
test('HTTP installation does not advertise an invalid HTTP CAPPORT option',()=>{
 assert.doesNotMatch(fs.readFileSync(path.join(__dirname,'../deploy/debian/dnsmasq.conf'),'utf8'),/^dhcp-option=114,/m);
});
