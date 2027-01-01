'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),zlib=require('node:zlib'),esbuild=require('esbuild');
const root=path.join(__dirname,'../public'),output=path.join(root,'portal-dist');fs.mkdirSync(output,{recursive:true});
const hash=text=>crypto.createHash('sha256').update(text).digest('hex').slice(0,12);
function gameArtCSS(css,theme,game){
 const tree=require('postcss').parse(css);let replaced=false;
 tree.walkDecls('--game-frame',declaration=>{if(declaration.value.includes('/'+theme+'-frame.svg')){declaration.value='url("'+game.frame+'")';replaced=true;}});
 if(!replaced)throw Error('Game frame selector missing for '+theme);
 tree.append({selector:'body.portal-game.portal-theme-'+theme+' .portal-card',nodes:[{prop:'border-image-slice',value:game.slice,important:true}]});
 return tree.toString();
}
function pruneThemes(css,theme){
 const postcss=require('postcss'),parser=require('postcss-selector-parser'),tree=postcss.parse(css);
 tree.walkRules(rule=>{if(rule.parent.type==='atrule'&&/keyframes$/i.test(rule.parent.name))return;try{const selectors=parser().astSync(rule.selector);selectors.each(selector=>{let excluded=false;selector.walk(node=>{
  let parent=node.parent;while(parent&&parent!==selector){if(parent.type==='pseudo')return;parent=parent.parent;}
  if(node.type==='class'&&((node.value.startsWith('portal-theme-')&&node.value!=='portal-theme-'+theme)||(['admin-page','staff-page','portal-editor-preview'].includes(node.value))||(node.value==='portal-lite-mode'&&theme!=='lite')||(node.value==='promo-portal'&&theme==='lite')))excluded=true;
  if(node.type==='attribute'&&node.attribute==='class'&&String(node.value).includes('portal-theme-holiday'))excluded=true;
 });if(excluded)selector.remove();});if(selectors.nodes.length)rule.selector=selectors.toString();else rule.remove();}catch{}});
 return tree.toString();
}
async function build(){
 const art=require('./build-portal-art').buildPortalArt({publicDir:root}),base=JSON.parse(fs.readFileSync(path.join(root,'portal-media.json'),'utf8'));
 const media={...base,banners:{...(base.banners||{})},games:art.games};
 for(const [theme,game]of Object.entries(art.games))for(const suffix of ['', '?v=1'])media.banners['/assets/portal-games/'+theme+'-banner.svg'+suffix]={type:'image/svg+xml',src:game.banner};
 const source=fs.readFileSync(path.join(root,'app.js'),'utf8'),script=(await esbuild.transform(source,{loader:'js',target:['chrome60','firefox60','safari11'],minify:true,legalComments:'none',define:{__KINGSOS_PORTAL_MEDIA__:JSON.stringify(media)}})).code;
 const manifest={script:`portal-app.${hash(script)}.js`,styles:{},media};fs.writeFileSync(path.join(output,manifest.script),script);
 const html=fs.readFileSync(path.join(root,'portal.html'),'utf8'),styles=[...html.matchAll(/href="\/assets\/([^"?]+\.css)/g)].map(m=>m[1]);
 const games=['mythic-arena','strike-zone','block-world','spike-protocol','ancient-clash','counter-ops'];
 for(const theme of ['lite','battle-royale','neon','ad-showcase',...games]){
  const css=styles.filter(name=>{
   if(name==='portal-accessibility.css')return true;
   if(games.includes(theme))return ['portal.css','modern-ui.css','portal-game-themes.css'].includes(name);
   if(name==='portal-game-themes.css')return false;
   if(theme==='lite')return name==='portal.css'||name==='portal-lite.css'||name==='modern-ui.css';
   if(['portal-lite.css','portal-battle-royale.css','portal-neon.css','portal-ad-showcase.css'].includes(name))return name===`portal-${theme}.css`;
   return true;
  }).map(name=>fs.readFileSync(path.join(root,name),'utf8')).join('\n');
  const pruned=pruneThemes(css,theme),selected=art.games[theme]?gameArtCSS(pruned,theme,art.games[theme]):pruned;
  const min=(await esbuild.transform(selected,{loader:'css',target:['chrome60','firefox60','safari11'],minify:true,legalComments:'none'})).code,name=`portal-${theme}.${hash(min)}.css`;
  manifest.styles[theme]=name;fs.writeFileSync(path.join(output,name),min);
  console.log(`${theme}: ${zlib.gzipSync(min).length} bytes CSS gzip`);
 }
 manifest.id=hash(JSON.stringify(manifest));fs.writeFileSync(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');console.log(`Portal JS: ${zlib.gzipSync(script).length} bytes gzip`);
}
build().catch(error=>{console.error(error);process.exitCode=1;});
