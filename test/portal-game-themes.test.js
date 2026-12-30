'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),zlib=require('node:zlib');
const {createPortalAssets}=require('../tools/portal-assets');
const publicDir=path.join(__dirname,'../public'),games=['mythic-arena','strike-zone','block-world','spike-protocol','ancient-clash','counter-ops'];
const old=['lite','battle-royale','neon','ad-showcase'];

test('six game themes render native controls with their own compiled theme variant',()=>{
 const assets=createPortalAssets(publicDir),source=fs.readFileSync(path.join(publicDir,'portal.html'),'utf8'),variants=new Set();
 for(const theme of games){
  const html=assets.render(source,theme);assert.match(html,new RegExp('portal-theme-'+theme));assert.match(html,/class="[^"]*\bportal-game\b/);
  const styles=[...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)];assert.equal(styles.length,1);
  const scripts=[...html.matchAll(/<script src="([^"]+)"/g)];assert.equal(scripts.length,1);
  for(const url of [styles[0][1],scripts[0][1]]){
   assert.match(url,/^\/assets\/portal-dist\/[a-z0-9.-]+\.(?:css|js)$/);
   const data=fs.readFileSync(path.join(publicDir,url.replace(/^\/assets\//,'')));
   assert(data.length>0);assert.deepEqual(zlib.gunzipSync(zlib.gzipSync(data)),data);assert.deepEqual(zlib.brotliDecompressSync(zlib.brotliCompressSync(data)),data);
  }
  variants.add(assets.variant(theme));
  for(const id of ['coinButton','pauseButton','ratesButton','voucherCode','redeemButton','coinModal','ratesModal','remainingTime'])assert.match(html,new RegExp('id="'+id+'"'));
  assert.doesNotMatch(html,/<(?:img|script|link)[^>]+(?:src|href)="https?:/);
 }
 assert.equal(variants.size,6);
});

test('all ten themes remain in the compiled manifest and unknown choices fall back safely',()=>{
 const assets=createPortalAssets(publicDir),manifest=JSON.parse(fs.readFileSync(path.join(publicDir,'portal-dist/manifest.json'))),source=fs.readFileSync(path.join(publicDir,'portal.html'),'utf8');
 for(const theme of [...old,...games]){assert(manifest.styles[theme],theme+' compiled CSS missing');assert(assets.variant(theme).startsWith(theme+'-'));}
 for(const theme of old)assert.doesNotMatch(assets.render(source,theme),/class="[^"]*\bportal-game\b/);
 assert.equal(assets.variant('../untrusted'),assets.variant('battle-royale'));
});

test('approved hero/frame assets are self-contained local SVG images',()=>{
 for(const theme of games)for(const part of ['banner','frame']){
  const source=fs.readFileSync(path.join(publicDir,'portal-games',theme+'-'+part+'.svg'),'utf8');
  assert.match(source,/<svg\b/);assert.match(source,/viewBox=/);assert.doesNotMatch(source,/<script\b|<foreignObject\b|<text\b|onload\s*=/i);
  const references=[...source.matchAll(/(?:href|xlink:href)=["']([^"']+)["']/g)].map(value=>value[1]);
  assert(references.length>0);assert(references.every(value=>/^data:image\/(?:webp|png);base64,/.test(value)),'SVG must not request an external image');
 }
});

test('admin has each original and game choice once and ships the shared game stylesheet',()=>{
 const source=fs.readFileSync(path.join(publicDir,'admin.html'),'utf8');
 for(const theme of [...old,...games])assert.equal((source.match(new RegExp('name="portal_theme" value="'+theme+'"','g'))||[]).length,1);
 assert.match(source,/href="\/assets\/portal-game-themes\.css\?[^\"]+"/);
 for(const theme of games)assert.match(source,new RegExp('/assets/portal-games/'+theme+'-banner\\.svg\\?v=1'));
});
