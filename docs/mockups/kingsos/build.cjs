/* Rebuild the self-contained offline mockup after editing its source files. */
const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'../../..');
const data=(name,type)=>`data:${type};base64,${fs.readFileSync(path.join(root,'public',name)).toString('base64')}`;
let style=fs.readFileSync(path.join(__dirname,'style.css'),'utf8').replace('__FONT__',data('fonts/geist-latin-wght-normal.woff2','font/woff2'));
let script=fs.readFileSync(path.join(__dirname,'app.js'),'utf8').replace('__NEON__',data('portal-world-neon.webp','image/webp'));
let html=fs.readFileSync(path.join(__dirname,'shell.html'),'utf8').replace('<!-- STYLE -->',()=>`<style>\n${style}\n</style>`).replace('<!-- SCRIPT -->',()=>`<script>\n${script}\n</script>`);
fs.writeFileSync(path.join(__dirname,'index.html'),html);
console.log('Built offline KingsOS mockup ('+Math.round(Buffer.byteLength(html)/1024)+' KB)');
