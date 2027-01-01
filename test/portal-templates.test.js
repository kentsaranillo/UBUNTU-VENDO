'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {create,NAMES}=require('../tools/portal-templates'),{validateBindings,LIMITS}=require('../tools/portal-designs');
const root=path.join(__dirname,'../public');
const digest=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
test('all built-in designs become independent bounded SDK source snapshots',async()=>{
 const files=['portal.html','portal-dist/manifest.json',...Object.values(JSON.parse(fs.readFileSync(path.join(root,'portal-dist/manifest.json'))).styles).map(name=>'portal-dist/'+name)],before=files.map(f=>digest(path.join(root,f)));
 const catalog=create(),list=catalog.list();assert.equal(list.length,10);assert.equal(new Set(list.map(row=>row.id)).size,10);
 for(const {id,name}of list){const source=await catalog.get(id);assert.equal(source.name,name);assert.deepEqual(Object.keys(source).sort(),['css','html','id','js','name']);validateBindings(source.html);
  for(const field of ['html','css','js'])assert(Buffer.byteLength(source[field])<=LIMITS[field],id+' '+field+' source cap');assert(Buffer.byteLength(source.html+source.css+source.js)<=LIMITS.total);
  assert(!source.html.includes('<script'));assert(!source.html.includes('voucherToast'));assert(!source.html.includes('coinModal'));assert(!source.html.includes('<audio'));assert(!source.html.includes('portal-custom-host'));
  assert(!source.js.includes('fetch('));assert(!source.js.includes('localStorage'));assert(!source.js.includes('client_mac'));assert(!source.js.includes('identity_id'));assert(!source.css.includes('@import'));
  assert(source.js.includes('KingsOS.onState'));assert(source.css.includes('/* Copy colors.'));assert.equal(Object.hasOwn(source,'draft_revision'),false);
 }
 assert.deepEqual(files.map(f=>digest(path.join(root,f))),before,'Source exports never modify originals');
 const first=await catalog.get('neon');first.css='Changed only by a caller';assert.notEqual((await catalog.get('neon')).css,first.css);
});
test('copies freeze selected artwork/colors, escape public text, and reject arbitrary paths',async()=>{
 const catalog=create({branding:async()=>({portal_theme:'block-world',portal_banner_url:'/assets/uploads/current.png?v=3',portal_logo_url:'/assets/uploads/logo.png',portal_primary_color:'#123abc',portal_accent_color:'#abcdef',brand_name:'</script><script>throw 1</script>',portal_headline:'Existing public headline',portal_announcement:'Existing announcement',device_key:'PRIVATE-MUST-NOT-BE-COPIED'})});
 const current=await catalog.get('block-world'),other=await catalog.get('neon');assert(current.js.includes('/assets/uploads/current.png?v=3'));assert(current.css.includes('--game-primary:#123abc'));assert(other.js.includes('/assets/portal-world-neon.webp?v=1'));assert(!other.js.includes('uploads/current'));assert(other.css.includes('--portal-primary:#ff45d4'));
 assert(!current.js.includes('</script>'));assert(!current.js.includes('PRIVATE-MUST-NOT-BE-COPIED'));assert(current.js.includes('Existing public headline'));
 const unsafe=create({branding:async()=>({portal_theme:'neon',portal_banner_url:'https://outside.invalid/a.png',portal_logo_url:'/assets/../api/admin/settings',portal_primary_color:'red'})});const safe=await unsafe.get('neon');assert(!safe.js.includes('outside.invalid'));assert(!safe.js.includes('/api/admin/settings'));assert(safe.js.includes('/assets/portal-world-neon.webp?v=1'));
 for(const id of ['../server.js','neon/../../server.js','custom-code','NEON','__proto__',null])await assert.rejects(catalog.get(id),e=>e.status===404);
 assert.equal(Object.keys(NAMES).length,10);
});
test('new copies retain vetted shared SVG views and original artwork fallbacks',async()=>{
 const catalog=create(),game=await catalog.get('block-world'),ad=await catalog.get('ad-showcase');
 assert.match(game.js,/shared\.[a-f0-9]{12}\.svg#block-world-banner/);assert(game.js.includes('/assets/portal-games/block-world-banner.svg?v=1'));
 assert.match(ad.js,/portal-ad-showcase-cafe\.[a-f0-9]{12}\.webp/);assert(ad.js.includes('/assets/portal-ad-showcase-cafe.png?v=1'));assert(ad.html.includes('id="portalBannerSource"'));assert(ad.js.includes("removeAttribute('srcset')"));
 const uploaded=create({branding:async()=>({portal_theme:'ad-showcase',portal_banner_url:'/assets/uploads/my-ad.png?v=7'})});const copy=await uploaded.get('ad-showcase');assert(copy.js.includes('/assets/uploads/my-ad.png?v=7'));assert(!copy.js.includes('portal-ad-showcase-cafe.'));
});
