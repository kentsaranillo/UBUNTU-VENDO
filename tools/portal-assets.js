'use strict';
const fs=require('node:fs'),path=require('node:path');
const GAME_THEMES=['mythic-arena','strike-zone','block-world','spike-protocol','ancient-clash','counter-ops'];
const THEMES=['lite','battle-royale','neon','ad-showcase',...GAME_THEMES];
function createPortalAssets(publicDir){
 let stamp='',manifest;
 function load(){const file=path.join(publicDir,'portal-dist/manifest.json'),next=String(fs.statSync(file).mtimeMs);if(stamp!==next){manifest=JSON.parse(fs.readFileSync(file,'utf8'));stamp=next;}return manifest;}
 function variant(theme){const m=load();return `${theme==='custom-code'?'custom-code-sdk2':THEMES.includes(theme)?theme:'battle-royale'}-${m.id}`;}
 function render(html,theme){
  const m=load(),custom=theme==='custom-code',chosen=custom?'lite':THEMES.includes(theme)?theme:'battle-royale';
  for(const name of [m.script,m.styles[chosen]])if(!/^[a-z0-9.-]+\.(?:js|css)$/.test(name))throw Error('Invalid portal asset manifest');
  return html.replace(/^[ \t]*<link rel="stylesheet" href="\/assets\/[^"\n]+">\r?\n/gm,'').replace(/^[ \t]*<script src="\/assets\/(?:app|modern-ui)\.js[^"\n]*" defer><\/script>\r?\n/gm,'').replace('</head>',`<link rel="stylesheet" href="/assets/portal-dist/${m.styles[chosen]}">\n<script src="/assets/portal-dist/${m.script}" defer></script>\n${custom?'<link rel="stylesheet" href="/assets/portal-custom-host.css?v=1">\n<script src="/assets/portal-design-sdk.js?v=2" defer></script>\n<script src="/assets/portal-custom-host.js?v=1" defer></script>\n':''}</head>`).replace('class="portal-page promo-portal"',`class="portal-page ${chosen==='lite'?'portal-lite-mode':'promo-portal portal-theme-'+chosen}${GAME_THEMES.includes(chosen)?' portal-game':''}"`);
 }
 return {render,variant};
}
function acceptedEncoding(header){
 const entries=String(header||'').toLowerCase().split(',').map(item=>item.trim().split(';').map(s=>s.trim())),quality=name=>{const item=entries.find(e=>e[0]===name)||entries.find(e=>e[0]==='*');if(!item)return 0;const q=item.find(e=>e.startsWith('q='));return q?Math.max(0,Math.min(1,Number(q.slice(2))||0)):1;};
 const br=quality('br'),gz=quality('gzip');return br>0&&br>=gz?'br':gz>0?'gzip':'';
}
function captivePayload(state,url){const captive=state.status!=='active',body={captive,'user-portal-url':url};if(!captive){body['seconds-remaining']=Math.max(0,Math.floor(Number(state.remaining_seconds)||0));body['can-extend-session']=true;}return body;}
module.exports={createPortalAssets,acceptedEncoding,captivePayload};
