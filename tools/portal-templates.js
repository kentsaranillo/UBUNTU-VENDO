'use strict';
const fs=require('node:fs'),path=require('node:path');
const NAMES=Object.freeze({lite:'Lite','battle-royale':'Battle Royale',neon:'Neon','ad-showcase':'Ad Showcase','mythic-arena':'Mythic Arena','strike-zone':'Strike Zone','block-world':'Block World','spike-protocol':'Spike Protocol','ancient-clash':'Ancient Clash','counter-ops':'Counter Ops'});
const DEFAULTS=Object.freeze({
 lite:{primary:'#000000',accent:'#ffffff',banner:''},
 'battle-royale':{primary:'#ffa847',accent:'#70d5ff',banner:'/assets/portal-world-battle-royale-bright.webp?v=1'},
 neon:{primary:'#ff45d4',accent:'#39eaff',banner:'/assets/portal-world-neon.webp?v=1'},
 'ad-showcase':{primary:'#a4492c',accent:'#26634d',banner:'/assets/portal-ad-showcase-cafe.png?v=1'},
 'mythic-arena':{primary:'#ffda21',accent:'#87aeed',banner:'/assets/portal-games/mythic-arena-banner.svg?v=1'},
 'strike-zone':{primary:'#ffee12',accent:'#8d9299',banner:'/assets/portal-games/strike-zone-banner.svg?v=1'},
 'block-world':{primary:'#0756ef',accent:'#7acaff',banner:'/assets/portal-games/block-world-banner.svg?v=1'},
 'spike-protocol':{primary:'#ff4055',accent:'#849bb9',banner:'/assets/portal-games/spike-protocol-banner.svg?v=1'},
 'ancient-clash':{primary:'#ffb91b',accent:'#75958c',banner:'/assets/portal-games/ancient-clash-banner.svg?v=1'},
 'counter-ops':{primary:'#ffad0a',accent:'#90a6c1',banner:'/assets/portal-games/counter-ops-banner.svg?v=1'}
});
const fail=(message,status=404)=>{throw Object.assign(Error(message),{status});};
const color=(value,fallback)=>/^#[a-f0-9]{6}$/i.test(String(value||''))?value:fallback;
function asset(value,fallback=''){
 try{const u=new URL(String(value),'http://portal-assets.invalid');return u.origin==='http://portal-assets.invalid'&&u.pathname.startsWith('/assets/')&&!u.username&&!u.password?u.pathname+u.search+(u.pathname.endsWith('.svg')&&/^#[A-Za-z][A-Za-z0-9_.-]{0,100}$/.test(u.hash)?u.hash:''):fallback;}catch{return fallback;}
}
const encoded=value=>JSON.stringify(value).replace(/[<>&\u2028\u2029]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));

// Presentation only. SDK actions and all credit/accounting stay in the trusted
// controller. Do not import app.js, identities, payment tokens or hardware APIs.
function presentation(config){
 'use strict';
 const q=id=>document.getElementById(id),theme=config.theme,game=config.game,lite=theme==='lite',ad=theme==='ad-showcase';
 const copy=lite?{active:'CONNECTED',ready:'DISCONNECTED',paused:'PAUSED',pause:'PAUSE',resume:'RECONNECT',voucher:'Voucher Here..',redeem:'SUBMIT'}:theme==='neon'?{active:'ONLINE',ready:'DISCONNECTED',paused:'PAUSED',pause:'PAUSE CONNECTION',resume:'RECONNECT',voucher:'Enter voucher code',redeem:'CONNECT'}:theme==='battle-royale'?{active:'CONNECTED',ready:'DISCONNECTED',paused:'TIME PAUSED',pause:'PAUSE & DISCONNECT',resume:'RECONNECT',voucher:'Enter voucher code',redeem:'REDEEM'}:{active:'CONNECTED',ready:ad?'GET ONLINE':'DISCONNECTED',paused:'PAUSED',pause:'PAUSE',resume:'RECONNECT',voucher:'Voucher code',redeem:'REDEEM'};
 document.body.className='portal-page '+(lite?'portal-lite-mode':'promo-portal portal-theme-'+theme)+(game?' portal-game':'');
 document.body.dataset.stationState='online';document.body.dataset.accessState='ready';
 q('liteLogo').hidden=!lite;if(lite)q('liteLogo').src=config.logo;
 q('portalBanner').classList.toggle('hidden',lite||!config.banner);
 const image=q('portalBannerImage'),alternative=q('portalBannerSource');
 if(alternative&&config.bannerSource){alternative.type=config.bannerSource.type;alternative.srcset=config.bannerSource.src;image.onerror=()=>{image.onerror=null;alternative.removeAttribute('srcset');image.src=config.banner;};}
 if(config.banner)image.src=config.banner;
 q('adPromo').classList.toggle('hidden',!ad);
 q('coinButton').querySelector('strong').textContent='INSERT COIN';q('ratesButton').querySelector('strong').textContent='WIFI RATES';
 q('ratesButton').querySelector('small').textContent=theme==='neon'?'Choose a time package':theme==='battle-royale'?'View available play time':'';
 q('voucherCode').placeholder=copy.voucher;q('redeemButton').textContent=copy.redeem;
 if(lite||game||ad)q('coinButton').after(q('pauseButton'));
 if(game){const card=document.createElement('div');card.className='game-time-card';q('creditLabel').before(card);card.append(q('creditLabel'),q('remainingTime'));document.querySelector('.portal-footer').append(q('loyaltyBalance'));}
 // Dynamic campaign tracking is not part of an editable design. Custom sponsor
 // cards can be authored here; the original Ad Showcase keeps its campaign engine.
 q('campaignShowcase').remove();
 const reward=document.createElement('button');reward.type='button';reward.className='loyalty-redeem';reward.dataset.kingsosAction='rewards';
 const points=document.createElement('span');points.dataset.kingsos='points';reward.append('REWARDS · ',points,' PTS');q('loyaltyBalance').append(reward);
 KingsOS.onState(state=>{
  const active=state.status==='active',paused=state.status==='paused',brand=state.brand||{};
  document.body.dataset.accessState=state.coinActive?'coin':active?'active':paused?'paused':state.stations?.length?'ready':'offline';
  document.body.dataset.stationState=state.stations?.length?'online':'offline';
  q('connectionStatus').textContent=active?copy.active:paused?copy.paused:copy.ready;
  q('statusIcon').textContent=active?'✓':paused?'Ⅱ':'⌁';q('pauseLabel').textContent=paused?'RESUME INTERNET':lite||game||ad?'PAUSE':'PAUSE & DISCONNECT';
  document.body.classList.toggle('portal-has-notice',Boolean(state.notice));document.body.classList.toggle('portal-has-error',Boolean(state.notice)&&Boolean(state.noticeError));q('portalNotice').dataset.error=String(Boolean(state.noticeError));
  q('commandStatusDetail').textContent=active?'You are now online':paused?'Your time is safely paused':'Insert coins or redeem a voucher';
  q('expiryText').textContent=paused?'Resume whenever you are ready':'Insert coins or redeem a voucher';
  const picker=typeof state.showStationPicker==='boolean'?state.showStationPicker:(state.stations||[]).length>1;
  q('stationPicker').classList.toggle('hidden',!picker);document.body.classList.toggle('portal-has-picker',picker);
  const rewards=game?state.rewardsAvailable:state.rewardsEnabled,showRewards=typeof rewards==='boolean'?rewards:state.points>0;
  q('loyaltyBalance').hidden=!showRewards;document.body.classList.toggle('portal-has-rewards',showRewards);
  q('portalAnnouncement').textContent=brand.announcement??config.announcement;q('portalAnnouncement').classList.toggle('hidden',ad||!q('portalAnnouncement').textContent);
  q('adPromoBrand').textContent=brand.name||config.brand;q('adPromoHeadline').textContent=brand.headline||config.headline;q('adPromoTagline').textContent=brand.tagline||config.tagline;
  q('adPromoMessage').textContent=brand.announcement??config.announcement;q('adPromoMessage').classList.toggle('hidden',!q('adPromoMessage').textContent);
  // Customer identifiers are deliberately unavailable to authored designs.
  if(lite){q('liteDevice').textContent='WiFi access';q('liteBalance').textContent='COINS: ₱'+((Number(state.coinAmountCentavos)||0)/100).toFixed(2)+' | POINTS: '+(Number(state.points)||0);}
 });
}

function create({publicDir=path.join(__dirname,'../public'),presets=DEFAULTS,branding=async()=>({})}={}){
 const ids=Object.keys(NAMES).filter(id=>Object.hasOwn(presets,id));let cached;
 function snapshot(){
  if(cached)return cached;
  const manifest=JSON.parse(fs.readFileSync(path.join(publicDir,'portal-dist/manifest.json'),'utf8'));
  const page=fs.readFileSync(path.join(publicDir,'portal.html'),'utf8'),main=page.match(/<main id="portalMain"[\s\S]*?<\/main>/)?.[0];
  if(!main)throw Error('Portal template markup is unavailable.');
  const styles={};for(const id of ids){const file=manifest.styles[id];if(typeof file!=='string'||!new RegExp('^portal-'+id+'\\.[a-f0-9]{12}\\.css$').test(file))throw Error('Invalid portal template asset manifest.');styles[id]=fs.readFileSync(path.join(publicDir,'portal-dist',file),'utf8');}
  let html=main.replace(/\s*<noscript>[\s\S]*?<\/noscript>/,'');
  const bind=(id,attribute)=>{const needle='id="'+id+'"';if(!html.includes(needle))throw Error('Missing portal template control: '+id);html=html.replace(needle,needle+' '+attribute);};
  for(const [id,attribute]of Object.entries({connectionStatus:'data-kingsos="status"',remainingTime:'data-kingsos="remaining"',pauseButton:'data-kingsos-action="pause"',coinButton:'data-kingsos-action="insert-coin"',ratesButton:'data-kingsos-action="rates"',voucherForm:'data-kingsos-form="voucher"',portalNotice:'data-kingsos="notice"',machineSelect:'data-kingsos="stations"'}))bind(id,attribute);
  html=html.replace(/<p id="voucherError"[^>]*>[\s\S]*?<\/p>/,'').replace('aria-describedby="voucherHelp voucherError"','aria-describedby="voucherHelp"');
  cached={html,styles,media:manifest.media||{}};return cached;
 }
 return {
  list:()=>ids.map(id=>({id,name:NAMES[id]})),
  async get(id){
   if(typeof id!=='string'||!ids.includes(id))fail('Built-in portal theme not found.');
   const {html,styles,media}=snapshot(),settings=await branding(),preset=presets[id],selected=settings.portal_theme===id;
   const primary=color(selected?settings.portal_primary_color:null,preset.primary),accent=color(selected?settings.portal_accent_color:null,preset.accent);
   const logo=asset(settings.portal_logo_url,'/assets/portal-lite-logo.svg');
   const config={theme:id,game:!['lite','battle-royale','neon','ad-showcase'].includes(id),banner:id==='lite'?'':asset(selected?settings.portal_banner_url:null,asset(preset.banner)),logo:logo==='/assets/defaults/vendo-logo.svg'?'/assets/portal-lite-logo.svg':logo,brand:String(settings.brand_name||'KingsOS WiFi'),headline:String(settings.portal_headline||'A great local offer is waiting'),tagline:String(settings.portal_tagline||''),announcement:String(settings.portal_announcement||'')};
   const alternative=media.banners?.[config.banner],alternativeURL=asset(alternative?.src);
   if(alternativeURL&&['image/webp','image/svg+xml'].includes(alternative?.type))config.bannerSource={type:alternative.type,src:alternativeURL};
   const selector='html:root,body.portal-page.'+(id==='lite'?'portal-lite-mode':'promo-portal.portal-theme-'+id),brand=id==='lite'?'#080808':primary;
   const css='/* '+NAMES[id]+' — independent editable copy. Artwork remains a public gateway asset. */\n'+styles[id]+'\n/* Copy colors. Edit these or add overrides below. */\n'+selector+'{--portal-primary:'+primary+'!important;--portal-accent:'+accent+'!important;--brand:'+brand+'!important;--brand-dark:'+brand+'!important}\n'+(config.game?'body.portal-game.portal-theme-'+id+'{--game-primary:'+primary+'!important;--game-line:'+accent+'!important}\n':'');
   return {id,name:NAMES[id],html,css,js:'// '+NAMES[id]+' presentation adapter. KingsOS supplies trusted WiFi actions.\n('+presentation.toString()+')('+encoded(config)+');\n'};
  }
 };
}
module.exports={create,NAMES};
