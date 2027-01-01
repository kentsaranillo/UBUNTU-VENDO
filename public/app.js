'use strict';

const $ = id => document.getElementById(id);
const PORTAL_MEDIA = typeof __KINGSOS_PORTAL_MEDIA__ === 'object' ? __KINGSOS_PORTAL_MEDIA__ : {banners:{}};
const state = { context: null, access: null, accessAnchor: null, accessEpoch: 0, accessRead: null, accessPaintStatus: null, machineId: null, session: null, timer: null, accessTimer: null, voucherToastTimer: null, lastCoinAmount: 0, soundContext: null, insertSoundTimer: null, coinStream: null, coinCountdown: null, coinDeadline: 0 };

function safePortalStorage(name){const memory={};return{getItem(key){try{return window[name].getItem(key)||memory[key]||null;}catch{return memory[key]||null;}},setItem(key,value){memory[key]=String(value);try{window[name].setItem(key,String(value));}catch{}},removeItem(key){delete memory[key];try{window[name].removeItem(key);}catch{}}};}
const localStore=safePortalStorage('localStorage'),sessionStore=safePortalStorage('sessionStorage');
function pendingPayment(){try{return JSON.parse(sessionStore.getItem('vendo_pending_payment')||'null');}catch{sessionStore.removeItem('vendo_pending_payment');return null;}}
function portalRequest(url,options){
 if(window.fetch){const controller=!options.signal&&window.AbortController?new AbortController():null,timer=controller?setTimeout(()=>controller.abort(),20000):null;return fetch(url,{...options,...(controller?{signal:controller.signal}:{})}).then(response=>{clearTimeout(timer);return response;},error=>{clearTimeout(timer);if(controller&&controller.signal.aborted)throw Object.assign(Error('Response delayed. Check your remaining time before trying again.'),{name:'AbortError'});throw error;});}
 return new Promise((resolve,reject)=>{const request=new XMLHttpRequest();request.open(options.method||'GET',url,true);request.timeout=20000;Object.keys(options.headers||{}).forEach(key=>request.setRequestHeader(key,options.headers[key]));request.onload=()=>resolve({ok:request.status>=200&&request.status<300,status:request.status,json:()=>{try{return Promise.resolve(JSON.parse(request.responseText));}catch(error){return Promise.reject(error);}}});request.onerror=()=>reject(Error('Connection interrupted. Check your Wi-Fi connection.'));request.ontimeout=()=>reject(Error('Response delayed. Check your remaining time before trying again.'));request.onabort=()=>reject(Object.assign(Error('Request cancelled'),{name:'AbortError'}));if(options.signal)options.signal.addEventListener('abort',()=>request.abort());request.send(options.body||null);});
}
function portalText(element,text){if(element.textContent!==text)element.textContent=text;}
function portalAttribute(element,name,value){const text=String(value);if(element.getAttribute(name)!==text)element.setAttribute(name,text);}
function accessClock(){return {wall:Date.now(),mono:typeof performance!=='undefined'&&typeof performance.now==='function'?performance.now():null};}
function accessElapsed(start,end=accessClock()){
  if(!start)return 0;
  // Wall time catches suspended tabs/OS sleep; monotonic time prevents a clock
  // adjustment backwards from adding displayed paid time.
  return Math.max(0,end.wall-start.wall,start.mono!==null&&end.mono!==null?end.mono-start.mono:0);
}
function invalidateAccessRead(){
  state.accessEpoch++;
  const pending=state.accessRead;state.accessRead=null;
  if(pending?.controller)pending.controller.abort();
}
function setAccess(value,requestStarted=null,ownRead=null){
  const received=accessClock(),seconds=Math.max(0,Number(value?.remaining_seconds)||0);
  state.access=value||null;
  state.accessAnchor={...received,elapsed:0,seconds:Math.max(0,seconds-(value?.status==='active'?accessElapsed(requestStarted,received)/1000:0))};
  state.accessEpoch++;
  if(state.accessRead&&state.accessRead!==ownRead){const pending=state.accessRead;state.accessRead=null;pending.controller?.abort();}
}
function accessRemainingSeconds(){
  if(!state.accessAnchor)return 0;
  const elapsed=state.access?.status==='active'?Math.max(state.accessAnchor.elapsed,accessElapsed(state.accessAnchor)/1000):0;
  if(state.access?.status==='active')state.accessAnchor.elapsed=elapsed;
  return Math.max(0,Math.ceil(state.accessAnchor.seconds-elapsed));
}
function tickAccess(){
  if(document.visibilityState==='hidden'||state.access?.status!=='active')return;
  const seconds=accessRemainingSeconds();
  if(seconds>0){renderDuration($('remainingTime'),seconds);return;}
  if(state.accessPaintStatus!=='none')renderAccess();
  refreshAccess();
}
let modalOpener=null;
async function api(url, options = {}) {
  const deviceKey = localStore.getItem('vendo_device_key') || '';
  const response = await portalRequest(url, { cache: 'no-store', ...options, headers: { 'content-type': 'application/json', ...(deviceKey ? { 'x-vendo-device-key': deviceKey } : {}), ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { const error=new Error(data.error || `Request failed (${response.status})`);error.status=response.status;throw error; }
  return data;
}
function money(centavos) { return `₱${(Number(centavos || 0) / 100).toFixed(2)}`; }
function duration(seconds) {
  return clockDuration(seconds);
}
function durationParts(seconds) {
  let value = Math.max(0, Math.floor(Number(seconds || 0))); const days = Math.floor(value / 86400); value %= 86400;
  const hours = Math.floor(value / 3600); value %= 3600; const minutes = Math.floor(value / 60); const secs = value % 60;
  return [[days, 'D'], [hours, 'HR'], [minutes, 'MIN'], [secs, 'SEC']];
}
function clockDuration(seconds) {
  return durationParts(seconds).map((part, index) => { const value=part[0]; return String(value).padStart(2, '0') + ['d', 'h', 'm', 's'][index]; }).join(' ');
}
function renderDuration(element, seconds) {
  const parts = durationParts(seconds);
  portalText(element,clockDuration(seconds));
  portalAttribute(element,'aria-label',`${parts[0][0]} days, ${parts[1][0]} hours, ${parts[2][0]} minutes, ${parts[3][0]} seconds remaining`);
}
function setPortalState(accessState) {
  const allowed = new Set(['ready', 'active', 'paused', 'offline', 'coin']);
  portalAttribute(document.body,'data-access-state',allowed.has(accessState) ? accessState : 'ready');
}
function notice(message, isError = false) { $('portalNotice').textContent = message || '';$('portalNotice').dataset.error=String(isError);document.body.classList.toggle('portal-has-notice',Boolean(message));document.body.classList.toggle('portal-has-error',Boolean(message)&&isError);if(isError&&$('coinModal').classList.contains('open'))$('coinModalNotice').textContent=message||''; $('portalNotice').style.color = isError ? 'var(--danger)' : 'var(--brand-dark)'; }
function closeVoucherToast() { clearTimeout(state.voucherToastTimer); const toast = $('voucherToast'); toast.classList.remove('show'); setTimeout(() => { if (!toast.classList.contains('show')) toast.hidden = true; }, 180); }
function voucherFeedback(message, type = 'error') {
  const toast = $('voucherToast'), success = type === 'success';$('voucherCode').setAttribute('aria-invalid',success?'false':'true');$('voucherError').hidden=success;$('voucherError').textContent=success?'':message; clearTimeout(state.voucherToastTimer);
  $('voucherToastIcon').textContent = success ? '✓' : '!'; $('voucherToastTitle').textContent = success ? 'Voucher accepted' : 'Voucher not accepted'; $('voucherToastMessage').textContent = message;
  toast.setAttribute('role',success?'status':'alert');toast.setAttribute('aria-live',success?'polite':'assertive');toast.className = `voucher-toast ${success ? 'success' : 'error'}`; toast.hidden = false; requestAnimationFrame(() => toast.classList.add('show'));
  state.voucherToastTimer = setTimeout(closeVoucherToast, success ? 6500 : 9000);
}
function openModal(id){const modal=$(id);modalOpener=document.activeElement&&document.activeElement!==document.body?document.activeElement:$(id==='coinModal'?'coinButton':'ratesButton');modal.classList.add('open');modal.setAttribute('aria-hidden','false');if(id==='coinModal'){setPortalState('coin');$('coinModalNotice').textContent='';}modal.querySelector('button').focus();document.querySelector('.portal-shell').setAttribute('aria-hidden','true');}
function closeModal(id){const modal=$(id);if(!modal.classList.contains('open'))return;modal.classList.remove('open');modal.setAttribute('aria-hidden','true');document.querySelector('.portal-shell').removeAttribute('aria-hidden');if(id==='coinModal'){renderAccess();$('coinButton').disabled=!selectedMachine();}const opener=modalOpener&&!modalOpener.disabled?modalOpener:$('ratesButton');opener.focus();modalOpener=null;if(document.body.classList.contains('portal-custom-active'))window.dispatchEvent(new CustomEvent('kingsos:modal-closed'));}
function selectedMachine() { return Number($('machineSelect').value || state.machineId || 0); }
function validColor(value, fallback) { return /^#[0-9a-f]{6}$/i.test(String(value || '')) ? value : fallback; }
const GAME_THEMES={
 'mythic-arena':{primary:'#ffda21',accent:'#87aeed',background:'#0f2154'},
 'strike-zone':{primary:'#ffee12',accent:'#8d9299',background:'#24282d'},
 'block-world':{primary:'#0756ef',accent:'#7acaff',background:'#c8eaff'},
 'spike-protocol':{primary:'#ff4055',accent:'#849bb9',background:'#132138'},
 'ancient-clash':{primary:'#ffb91b',accent:'#75958c',background:'#0e211c'},
 'counter-ops':{primary:'#ffad0a',accent:'#90a6c1',background:'#192a3b'}
};
const PORTAL_THEMES = ['battle-royale', 'neon', 'ad-showcase', 'lite',...Object.keys(GAME_THEMES)];
const PORTAL_THEME_COPY = {
  lite:{active:'CONNECTED',ready:'DISCONNECTED',paused:'PAUSED',coin:'INSERT COIN',rates:'WIFI RATES',ratesDetail:'',voucher:'Voucher Here..',redeem:'SUBMIT'},
  'battle-royale':{active:'CONNECTED',ready:'DISCONNECTED',paused:'TIME PAUSED',time:'REMAINING TIME',pause:'PAUSE & DISCONNECT',resume:'RECONNECT',coin:'INSERT COIN',rates:'WIFI RATES',ratesDetail:'View available play time',voucher:'Enter voucher code',redeem:'REDEEM'},
  neon:{active:'ONLINE',ready:'DISCONNECTED',paused:'PAUSED',time:'TIME REMAINING',pause:'PAUSE CONNECTION',resume:'RECONNECT',coin:'INSERT COIN',rates:'WIFI RATES',ratesDetail:'Choose a time package',voucher:'Enter voucher code',redeem:'CONNECT'},
  'ad-showcase':{active:'CONNECTED',ready:'GET ONLINE',paused:'PAUSED',time:'TIME REMAINING',pause:'PAUSE',resume:'RECONNECT',coin:'INSERT COIN',rates:'WIFI RATES',ratesDetail:'',voucher:'Voucher code',redeem:'REDEEM'}
};
function themeCopy(){if(GAME_THEMES[state.portalTheme])return {active:'CONNECTED',ready:'DISCONNECTED',paused:'PAUSED',coin:'INSERT COIN',rates:'WIFI RATES',ratesDetail:'',voucher:'Voucher code',redeem:'REDEEM'};return PORTAL_THEME_COPY[state.portalTheme]||{active:'CONNECTED',ready:'READY TO CONNECT',paused:'TIME PAUSED',coin:'INSERT COIN / ADD TIME',coinDetail:'Add time by inserting coin',rates:'WIFI RATES',ratesDetail:'View available WiFi rates',voucher:'Enter voucher code',redeem:'REDEEM'}}
function applyBranding(settings = {}) {
  const brand = settings.brand_name || 'KingsOS WiFi';
  const theme = settings.portal_theme==='custom-code'?'lite':PORTAL_THEMES.includes(settings.portal_theme) ? settings.portal_theme : 'battle-royale';
  const game=GAME_THEMES[theme];
  const primary = validColor(settings.portal_primary_color, game?.primary||'#ffa847');
  const accent = validColor(settings.portal_accent_color, game?.accent||'#70d5ff');
  state.portalTheme = theme;
  const liteLogo = $('liteLogo');
  liteLogo.hidden = theme !== 'lite';
  if (theme === 'lite') {
    liteLogo.onerror = () => { liteLogo.onerror = null; liteLogo.src = '/assets/portal-lite-logo.svg'; };
    liteLogo.src = settings.portal_logo_url && settings.portal_logo_url !== '/assets/defaults/vendo-logo.svg'
      ? settings.portal_logo_url : '/assets/portal-lite-logo.svg';
  }
  document.body.classList.toggle('promo-portal', theme !== 'lite');
  document.body.classList.toggle('portal-game',Boolean(game));
  const pauseButton = $('pauseButton');
  if (theme === 'lite'||game||theme==='ad-showcase') $('coinButton').after(pauseButton);
  else $('expiryText').after(pauseButton);
  let timerCard=document.querySelector('#portalMain .game-time-card');
  if(game){if(!timerCard){timerCard=document.createElement('div');timerCard.className='game-time-card';$('creditLabel').before(timerCard);timerCard.append($('creditLabel'),$('remainingTime'));}}
  else if(timerCard){timerCard.before($('creditLabel'),$('remainingTime'));timerCard.remove();}
  const loyalty=$('loyaltyBalance'),footer=document.querySelector('#portalMain .portal-footer');
  if(game)footer.append(loyalty);else $('portalNotice').before(loyalty);
  if(game){document.body.style.setProperty('--game-primary',primary);document.body.style.setProperty('--game-line',accent);}
  else{document.body.style.removeProperty('--game-primary');document.body.style.removeProperty('--game-line');}
  document.documentElement.style.setProperty('--portal-primary', primary);
  document.documentElement.style.setProperty('--portal-accent', accent);
  document.documentElement.style.setProperty('--brand', primary);
  document.documentElement.style.setProperty('--brand-dark', primary);
  document.body.style.setProperty('--portal-primary', primary);
  document.body.style.setProperty('--portal-accent', accent);
  document.body.style.setProperty('--brand', primary);
  document.body.style.setProperty('--brand-dark', primary);
  for (const name of PORTAL_THEMES) document.body.classList.toggle(name==='lite'?'portal-lite-mode':`portal-theme-${name}`, theme === name);
  document.body.classList.remove('portal-theme-command');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', game?.background||(theme === 'lite' ? '#ffffff' : theme === 'neon' ? '#070713' : theme === 'ad-showcase' ? '#fff8ef' : '#eef2f5'));
  document.title = 'KingsOS WiFi';
  const announcement = settings.portal_announcement || '';
  $('portalAnnouncement').textContent = announcement;
  $('portalAnnouncement').classList.toggle('hidden', !announcement || theme === 'ad-showcase');
  $('adPromo').classList.toggle('hidden', theme !== 'ad-showcase');
  $('adPromoBrand').textContent = brand;
  $('adPromoHeadline').textContent = settings.portal_headline || 'A great local offer is waiting';
  $('adPromoTagline').textContent = settings.portal_tagline || '';
  $('adPromoMessage').textContent = announcement;
  $('adPromoMessage').classList.toggle('hidden', !announcement);
  const banner = theme === 'lite' ? '' : settings.portal_banner_url || (game?'/assets/portal-games/'+theme+'-banner.svg?v=1':'');
  $('portalBanner').classList.remove('hidden');
  $('portalBannerImage').hidden = !banner;
  const bannerSource = $('portalBannerSource'), bannerImage = $('portalBannerImage'), optimized = PORTAL_MEDIA.banners?.[banner];
  if (bannerSource) {
    if (optimized) { bannerSource.type = optimized.type; bannerSource.srcset = optimized.src; }
    else bannerSource.removeAttribute('srcset');
  }
  bannerImage.onerror = optimized && bannerSource ? () => { bannerImage.onerror = null; bannerSource.removeAttribute('srcset'); bannerImage.src = banner; } : null;
  if (banner) { bannerImage.src = banner; bannerImage.alt = ''; }
  else { bannerImage.removeAttribute('src'); bannerImage.alt = ''; }
  $('insertCoinAudio').src = settings.portal_insert_sound_url || '';
  $('coinReceivedAudio').src = settings.portal_coin_sound_url || '';
  const copy=themeCopy(),coinCopy=$('coinButton').querySelector('.action-copy'),rateCopy=$('ratesButton').querySelector('.action-copy');
  coinCopy.querySelector('strong').textContent=copy.coin;
  rateCopy.querySelector('strong').textContent=copy.rates;rateCopy.querySelector('small').textContent=copy.ratesDetail;
  $('voucherCode').placeholder=copy.voucher;$('redeemButton').textContent=copy.redeem;
}
function soundContext() { if (!state.soundContext) state.soundContext = new (window.AudioContext || window.webkitAudioContext)(); return state.soundContext; }
function tone(frequency, duration = .16, volume = .035, delay = 0) { try { const context=soundContext(),start=context.currentTime+delay,oscillator=context.createOscillator(),gain=context.createGain();oscillator.type='sine';oscillator.frequency.setValueAtTime(frequency,start);gain.gain.setValueAtTime(.0001,start);gain.gain.exponentialRampToValueAtTime(volume,start+.02);gain.gain.exponentialRampToValueAtTime(.0001,start+duration);oscillator.connect(gain).connect(context.destination);oscillator.start(start);oscillator.stop(start+duration+.03) } catch {} }
function playAudio(element, kind) { const source=element?.getAttribute('src');if(source){element.currentTime=0;element.play().catch(()=>{});return}if(kind==='insert'){clearInterval(state.insertSoundTimer);const pulse=()=>{tone(392,.22,.018);tone(587,.18,.014,.18)};pulse();state.insertSoundTimer=setInterval(pulse,2400)}else{tone(880,.12,.055);tone(1320,.2,.04,.1)} }
function stopInsertAudio() { clearInterval(state.insertSoundTimer);state.insertSoundTimer=null;const audio=$('insertCoinAudio');audio.pause();audio.currentTime=0; }

function renderRates() {
  const rates = state.context.machine_rates?.[selectedMachine()] || state.context.rates;
  const enabled=Boolean(state.context.payments?.enabled);
  $('ratesList').innerHTML = rates.map(rate => `<div class="rate-card"><div><strong>${escapeHtml(rate.name)}</strong><span>${duration(rate.duration_seconds)} · ${escapeHtml(rate.rate_limit)}</span></div><div class="rate-purchase"><div class="rate-price">${money(rate.price_centavos)}</div>${enabled?`<button type="button" class="button primary checkout-button" data-checkout-rate="${Number(rate.id)}">Pay with GCash / Maya</button>`:''}</div></div>`).join('') || '<p class="muted">No rates configured.</p>';
}
let campaignObserver=null;const campaignImpressions=new Set();
function renderCampaigns() {
  const campaigns=state.context?.campaigns||[],container=$('campaignShowcase');
  if(campaignObserver){campaignObserver.disconnect();campaignObserver=null;}
  if(GAME_THEMES[state.portalTheme]){container.classList.add('hidden');container.innerHTML='';return;}
  container.classList.toggle('hidden',!campaigns.length);
  container.innerHTML=campaigns.map(c=>`<article class="campaign-card${c.image_url?'':' campaign-no-image'}" data-campaign-id="${Number(c.id)}">${c.image_url?`<img src="${escapeHtml(c.image_url)}" alt="${escapeHtml(c.sponsor||c.name)}" loading="lazy">`:''}<div><small>SPONSORED${c.sponsor?` · ${escapeHtml(c.sponsor)}`:''}</small><strong>${escapeHtml(c.headline)}</strong>${c.body?`<p>${escapeHtml(c.body)}</p>`:''}${/^https:\/\//i.test(c.target_url||'')?`<a href="${escapeHtml(c.target_url)}" target="_blank" rel="noopener noreferrer" data-campaign-click="${Number(c.id)}">Learn more</a>`:''}</div></article>`).join('');
  if(state.portalTheme==='ad-showcase'){
    const observed=id=>{if(campaignImpressions.has(id))return;campaignImpressions.add(id);api('/api/public/ads/impression',{method:'POST',body:JSON.stringify({campaign_id:id})}).catch(()=>{});};
    if(window.IntersectionObserver){campaignObserver=new IntersectionObserver(entries=>{for(const entry of entries)if(entry.isIntersecting&&entry.intersectionRatio>=.5)observed(Number(entry.target.dataset.campaignId));},{threshold:.5});container.querySelectorAll('[data-campaign-id]').forEach(card=>campaignObserver.observe(card));}
    else{const card=container.querySelector('[data-campaign-id]'),rect=card?.getBoundingClientRect();if(rect&&rect.height>0&&rect.bottom>0&&rect.top<innerHeight)observed(Number(card.dataset.campaignId));}
  }else campaigns.forEach(c=>api('/api/public/ads/impression',{method:'POST',body:JSON.stringify({campaign_id:c.id})}).catch(()=>{}));
}
let rewardBusy=false;
function pendingReward(){try{const p=JSON.parse(sessionStore.getItem('vendo_reward_request')||'null');if(p&&p.identity_id!==state.context?.identity_id){sessionStore.removeItem('vendo_reward_request');return null;}return p;}catch{return null;}}
function rewardOptions(){const rows=[...(state.context?.loyalty?.rewards||[])],pending=pendingReward();if(pending&&!rows.some(r=>r.id===pending.reward_id))rows.unshift({id:pending.reward_id,name:'Pending reward',points:pending.expected_points,duration_seconds:pending.expected_seconds});return rows;}
function renderLoyalty(){const loyalty=state.context?.loyalty,pending=pendingReward();document.body.classList.toggle('portal-has-rewards',Boolean(loyalty)&&!(GAME_THEMES[state.portalTheme]&&!Number(loyalty.points)&&!loyalty.rewards?.length&&!pending));if(!loyalty)return;if(GAME_THEMES[state.portalTheme]&&!Number(loyalty.points)&&!loyalty.rewards?.length&&!pending){$('loyaltyBalance').hidden=true;return;}$('loyaltyBalance').hidden=false;$('loyaltyBalance').innerHTML='<button type="button" class="loyalty-redeem">REWARDS · '+(Number(loyalty.points)||0)+' PTS</button>';$('rewardsBalance').textContent=(Number(loyalty.points)||0)+' points available';$('rewardsList').innerHTML=rewardOptions().map(r=>'<div class="reward-option"><div><strong>'+escapeHtml(r.name)+'</strong><span>'+r.points+' points → '+duration(r.duration_seconds)+'</span></div><button type="button" class="button primary" data-reward-id="'+escapeHtml(r.id)+'" '+(rewardBusy||pending&&pending.reward_id!==r.id||!pending&&loyalty.points<r.points?'disabled':'')+'>'+ (pending?.reward_id===r.id?'CHECK REDEMPTION':loyalty.points<r.points?'Need '+(r.points-loyalty.points)+' pts':'REDEEM')+'</button></div>').join('')||'<p>No rewards are available. Ask the operator to configure points rewards.</p>';}
async function refreshLoyalty(){const loyalty=await api('/api/public/loyalty');state.context.loyalty=loyalty;renderAccess();renderLoyalty();return loyalty;}
async function claimReward(id){if(rewardBusy)return;const reward=rewardOptions().find(r=>r.id===id);if(!reward)return;rewardBusy=true;renderLoyalty();$('rewardsMessage').textContent='Redeeming…';try{let pending;try{pending=JSON.parse(sessionStore.getItem('vendo_reward_request')||'null');}catch{}if(pending&&pending.reward_id!==id)throw Error('Retry your pending reward before selecting another one.');if(!pending){const request_id=Array.from(crypto.getRandomValues(new Uint8Array(16)),v=>v.toString(16).padStart(2,'0')).join('');pending={request_id,reward_id:id,identity_id:state.context.identity_id,expected_points:reward.points,expected_seconds:reward.duration_seconds};sessionStore.setItem('vendo_reward_request',JSON.stringify(pending));}const result=await api('/api/public/loyalty/redeem',{method:'POST',body:JSON.stringify(pending)});sessionStore.removeItem('vendo_reward_request');setAccess(result.access);state.context.loyalty={...state.context.loyalty,...result};renderAccess();$('rewardsMessage').textContent=duration(result.credited_seconds)+' added for '+result.points_spent+' points.';notice('Reward time added.');}catch(error){if(error.status===400||error.status===409){sessionStore.removeItem('vendo_reward_request');await refreshLoyalty().catch(()=>{});}$('rewardsMessage').textContent=error.message;}finally{rewardBusy=false;renderLoyalty();}}
async function startCheckout(rateId) {
  const button=document.querySelector(`[data-checkout-rate="${Number(rateId)}"]`);if(button)button.disabled=true;
  try { const result=await api('/api/public/payments/checkout',{method:'POST',body:JSON.stringify({rate_id:Number(rateId),machine_id:selectedMachine()})});sessionStore.setItem('vendo_pending_payment',JSON.stringify({orderId:result.order_id,token:result.token}));window.location.assign(result.checkout_url); }
  catch(error){notice(error.message,true);if(button)button.disabled=false;}
}
async function resumePaymentReturn() {
  const params=new URLSearchParams(location.search),saved=JSON.parse(sessionStore.getItem('vendo_pending_payment')||'null'),orderId=params.get('payment_order')||saved?.orderId,token=params.get('payment_token')||saved?.token;if(!orderId||!token)return;
  sessionStore.setItem('vendo_pending_payment',JSON.stringify({orderId,token}));const cleanUrl=new URL(location.href);cleanUrl.searchParams.delete('payment_order');cleanUrl.searchParams.delete('payment_token');history.replaceState({},'',cleanUrl);
  notice('Payment received by PayMongo. Confirming your voucher…');
  for(let attempt=0;attempt<90;attempt++){
    try {
      const result=await api(`/api/public/payments/orders/${encodeURIComponent(orderId)}?token=${encodeURIComponent(token)}`),order=result.order;
      if(order.status==='redeemed'){sessionStore.removeItem('vendo_pending_payment');await refreshAccess({force:true});notice('Payment confirmed. Your WiFi time is active.');return;}
      if(order.status==='fulfilled'&&order.voucher_code){
        const redeemed=await api('/api/public/vouchers/redeem',{method:'POST',body:JSON.stringify({code:order.voucher_code})});sessionStore.removeItem('vendo_pending_payment');setAccess(redeemed.access);renderAccess();notice('Payment confirmed. Your WiFi time is active.');return;
      }
      if(['cancelled','failed','expired'].includes(order.status)){sessionStore.removeItem('vendo_pending_payment');notice('This checkout did not complete. You can choose a WiFi plan and try again.',true);return;}
    } catch(error){notice(error.message,true);return;}
    await new Promise(resolve=>setTimeout(resolve,2000));
  }
  notice('Payment is still being confirmed. Refresh this page in a moment to check again.');
}
function renderAccess() {
  const access = state.access || { status: 'none', remaining_seconds: 0 };
  const seconds=accessRemainingSeconds();
  const active = access.status === 'active' && seconds > 0;
  const paused = access.status === 'paused' && seconds > 0;
  state.accessPaintStatus=active?'active':paused?'paused':'none';
  const copy=themeCopy();
  setPortalState(active ? 'active' : paused ? 'paused' : state.context?.machines?.length ? 'ready' : 'offline');
  portalText($('connectionStatus'), active ? copy.active : paused ? copy.paused : copy.ready);
  portalText($('statusIcon'),active ? '✓' : paused ? 'Ⅱ' : '⌁');
  const remaining = $('remainingTime');
  portalText($('creditLabel'),'REMAINING TIME');
  renderDuration(remaining, seconds);
  if (state.portalTheme === 'lite') {
    portalText($('liteDevice'),[
      state.context?.client_mac && 'MAC: ' + state.context.client_mac.toUpperCase(),
      state.context?.client_ip && 'IP: ' + state.context.client_ip
    ].filter(Boolean).join(' | '));
    portalText($('liteBalance'),'COINS: ' + money(state.session?.amount_centavos || 0) + ' | POINTS: ' + (Number(state.context?.loyalty?.points) || 0));
  }
  portalText($('commandStatusDetail'),active ? 'You are now online' : paused ? 'Your time is safely paused' : 'Insert coins or redeem a voucher');
  portalText($('expiryText'),active && access.expires_at ? `Expires ${new Date(access.expires_at).toLocaleString()}` : paused ? 'Resume whenever you are ready' : 'Insert coins or redeem a voucher');
  const disabled=!(active||paused);if($('pauseButton').disabled!==disabled)$('pauseButton').disabled=disabled;
  portalText($('pauseLabel'),paused ? 'RESUME INTERNET' : state.portalTheme === 'lite'||GAME_THEMES[state.portalTheme]||state.portalTheme==='ad-showcase' ? 'PAUSE' : 'PAUSE & DISCONNECT');
}
function escapeHtml(value) { return String(value).replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]); }
function configureStations() {
  const machines = state.context.machines;
  $('machineSelect').innerHTML = machines.map(machine => `<option value="${machine.id}">${escapeHtml(machine.name)}</option>`).join('');
  const requestedId = Number(new URLSearchParams(location.search).get('machine') || 0);
  const requested = machines.find(machine => machine.id === requestedId);
  state.machineId = requested?.id || Number(state.context.selected_machine_id || 0) || machines[0]?.id || null;
  if (state.machineId) $('machineSelect').value = String(state.machineId);
  $('stationPicker').classList.toggle('hidden', machines.length <= 1 || Boolean(requested) || Boolean(state.context.selected_machine_id));
  document.body.classList.toggle('portal-has-picker',!$('stationPicker').classList.contains('hidden'));
  $('coinButton').disabled = !state.machineId;
  document.body.dataset.stationState = machines.length ? 'online' : 'offline';
  if (!machines.length) { setPortalState('offline'); notice('The coin station is offline. Voucher access is still available.', true); }
}
function refreshAccess(options={}) {
  if(options.force===true)invalidateAccessRead();
  if(state.accessRead?.epoch===state.accessEpoch)return state.accessRead.promise;
  const request={epoch:state.accessEpoch,started:accessClock(),controller:window.AbortController?new AbortController():null,promise:null};
  state.accessRead=request;
  request.promise=(async()=>{
    let timeout;
    const deadline=new Promise((resolve,reject)=>{timeout=setTimeout(()=>{request.timedOut=true;reject(Object.assign(new Error('Response delayed. Check your remaining time before trying again.'),{name:'TimeoutError'}));request.controller?.abort();},20000);});
    try {
      const value=await Promise.race([api('/api/public/access',request.controller?{signal:request.controller.signal}:{}),deadline]);
      if(request.epoch!==state.accessEpoch)return;
      setAccess(value,request.started,request);renderAccess();refreshLoyalty().catch(()=>{});
    } catch (error) {
      if(request.epoch===state.accessEpoch){if(request.timedOut)invalidateAccessRead();notice(error.name==='AbortError'?'Response delayed. Check your remaining time before trying again.':error.message,true);}
    } finally {
      clearTimeout(timeout);if(state.accessRead===request)state.accessRead=null;
    }
  })();
  return request.promise;
}
async function startCoin() {
  const button = $('coinButton');
  if (button.disabled) return;
  button.disabled = true;
  const label = button.querySelector('strong');
  if (state.portalTheme === 'lite') label.textContent = 'OPENING SLOT…';
  try {
    notice('');
    const session = await api('/api/public/sessions', { method: 'POST', body: JSON.stringify({ machine_id: selectedMachine() }) });
    stopCoinCountdown(); state.session = session; state.lastCoinAmount = Number(session.amount_centavos || 0); renderCoin(session); openModal('coinModal'); playAudio($('insertCoinAudio'),'insert'); startCoinStream(); pollCoin();
  } catch (error) { notice(error.message, true); }
  finally {
    button.disabled = !selectedMachine() || Boolean(state.session);
    if (state.portalTheme === 'lite') label.textContent = themeCopy().coin;
  }
}
function stopCoinStream() { if (state.coinStream) state.coinStream.close(); state.coinStream = null; }
function stopCoinCountdown() { clearInterval(state.coinCountdown); state.coinCountdown = null; state.coinDeadline = 0; }
function renderCoinCountdown() {
  if (document.visibilityState==='hidden'||!state.session || state.session.status !== 'open' || !state.coinDeadline) return;
  const seconds = Math.max(0, Math.ceil((state.coinDeadline - Date.now()) / 1000));
  portalText($('leaseTimer'),clockDuration(seconds));
}
function syncCoinCountdown(session) {
  state.coinDeadline = Date.now() + Math.max(0, Number(session.seconds_left || 0)) * 1000;
  if (!state.coinCountdown) state.coinCountdown = setInterval(renderCoinCountdown, 250);
  renderCoinCountdown();
}
function startCoinStream() {
  stopCoinStream(); if (!state.session || !window.EventSource) return false;
  const id = state.session.id, token = state.session.token;
  const stream = new EventSource(`/api/public/sessions/${id}/stream?token=${encodeURIComponent(token)}`); state.coinStream = stream;
  stream.onmessage = event => {
    if (!state.session || state.session.id !== id) return stopCoinStream();
    try {
      const session = JSON.parse(event.data); session.token = token;
      if (applyCoinUpdate(session) && session.status !== 'open') finishCoinUpdate(session).catch(error=>notice(error.message,true));
    } catch {}
  };
  stream.onerror = () => { if (!state.session || state.session.id !== id) return; stopCoinStream(); clearTimeout(state.timer); state.timer = setTimeout(pollCoin, 500); };
  return true;
}
function applyCoinUpdate(session) {
  if(!state.session || session.id!==state.session.id)return false;
  if(state.session.status!=='open'&&session.status==='open')return false;
  if(Number(session.amount_centavos)<Number(state.session.amount_centavos))return false;
  if(Number(session.slot_checked_at||0)<Number(state.session.slot_checked_at||0)){session.slot_ready=state.session.slot_ready;session.slot_state=state.session.slot_state;session.slot_checked_at=state.session.slot_checked_at;}
  session.token=state.session.token;state.session=session;renderCoin(session);return true;
}
async function finishCoinUpdate(session) {
  if(!state.session||state.session.id!==session.id)return;
  state.session=null;clearTimeout(state.timer);stopCoinCountdown();stopCoinStream();stopInsertAudio();closeModal('coinModal');
  await refreshAccess({force:true});if(session.status==='completed')notice('Time added. Internet access is active.');else if(session.recovery_pending)notice('Your coins are recorded. Time credit is pending; contact the operator.',true);
}
function renderCoin(session) {
  const amount = Number(session.amount_centavos || 0);
  if (amount > state.lastCoinAmount) playAudio($('coinReceivedAudio'),'coin');
  state.lastCoinAmount = amount;
  portalText($('coinAmount'),money(session.amount_centavos));
  portalText($('coinCredit'),session.credited_seconds > 0 ? `${clockDuration(session.credited_seconds)} internet time` : session.slot_ready===false?'Enabling coin slot…':session.slot_ready?'Coin slot enabled · insert coins now':'Waiting for a coin pulse');
  if(state.portalTheme==='lite')portalText($('liteBalance'),'COINS: '+money(session.amount_centavos)+' | POINTS: '+(Number(state.context?.loyalty?.points)||0));
  if (session.status === 'open') syncCoinCountdown(session); else stopCoinCountdown();
  const disabled=Number(session.amount_centavos)<=0;if($('doneButton').disabled!==disabled)$('doneButton').disabled=disabled;
}
async function pollCoin() {
  clearTimeout(state.timer); if (!state.session) return;
  if(state.coinPollInFlight){state.timer=setTimeout(pollCoin,750);return;}
  state.coinPollInFlight=true;
  const id=state.session.id,token=state.session.token;
  const controller=window.AbortController?new AbortController():null;
  const timeout=controller?setTimeout(()=>controller.abort(),5000):null;
  try {
    const session = await api(`/api/public/sessions/${id}`, { headers: { authorization: `Bearer ${token}` },...(controller?{signal:controller.signal}:{}) });
    if(applyCoinUpdate(session)&&session.status!=='open')await finishCoinUpdate(session);
  } catch (error) {
    if(state.session?.id===id&&[401,403,404].includes(error.status)){await finishCoinUpdate(state.session);notice(error.message,true);}
    // Keep the session and paid amount during temporary network failures.
  } finally {
    clearTimeout(timeout);state.coinPollInFlight=false;
    if(state.session?.id===id)state.timer=setTimeout(pollCoin,state.coinStream?.readyState===1?1500:750);
  }
}
async function completeCoin() {
  if (!state.session) return;
  $('doneButton').disabled = true;
  try {
    const result = await api(`/api/public/sessions/${state.session.id}/complete`, { method: 'POST', headers: { authorization: `Bearer ${state.session.token}` }, body: '{}' });
    setAccess(result.access); state.session = null; clearTimeout(state.timer); stopCoinCountdown(); stopCoinStream(); stopInsertAudio(); closeModal('coinModal'); renderAccess();refreshLoyalty().catch(()=>{}); notice('Time added. Internet access is active.');
  } catch (error) { $('doneButton').disabled = false; notice(error.message, true); }
}
async function cancelCoin() {
  if (!state.session) { stopCoinCountdown(); stopCoinStream(); stopInsertAudio(); return closeModal('coinModal'); }
  const id=state.session.id,token=state.session.token;
  try {
    const result=await api(`/api/public/sessions/${id}/cancel`,{method:'POST',headers:{authorization:`Bearer ${token}`},body:'{}'});
    if(state.session&&state.session.id!==id)return;
    if(result.access)setAccess(result.access);
    clearTimeout(state.timer);stopCoinCountdown();stopCoinStream();stopInsertAudio();state.session=null;closeModal('coinModal');
    if(result.session?.status==='completed')notice('Time added. Internet access is active.');
  } catch(error) { notice(error.message,true); }
}
async function pauseOrResume() {
  const action = state.access?.status === 'paused' ? 'resume' : 'pause';
  try { const access=await api(`/api/public/access/${action}`, { method: 'POST', body: '{}' }); setAccess(access);renderAccess(); notice(action === 'pause' ? 'Time paused. You can resume later.' : 'Internet access resumed.'); }
  catch (error) { notice(error.message, true); }
}
async function redeem(event) {
  event.preventDefault(); const input = $('voucherCode'), button = $('redeemButton'), code = input.value.toUpperCase().replace(/\s+/g, '');
  if (!code) { voucherFeedback('Enter your voucher code, then tap Redeem.'); input.focus(); return; }
  input.setAttribute('aria-invalid','false');$('voucherError').hidden=true;button.disabled = true; button.textContent = 'CHECKING…'; notice(''); closeVoucherToast();
  try {
    const result = await api('/api/public/vouchers/redeem', { method: 'POST', body: JSON.stringify({ code }) });
    setAccess(result.access); input.value = ''; renderAccess();refreshLoyalty().catch(()=>{}); const added = duration(result.access?.remaining_seconds || 0); voucherFeedback(`${added} of internet time is now available.`, 'success'); notice('Voucher accepted. Time has been added.');return true;
  } catch (error) { voucherFeedback(error.message || 'Check the code and try again.'); notice(error.message, true); input.select();return false; }
  finally { button.disabled = false; button.textContent = themeCopy().redeem; }
}
async function init() {
  try {
    const accessStarted=accessClock();state.context = await api('/api/public/context'); if (state.context.device_key) localStore.setItem('vendo_device_key', state.context.device_key); setAccess(state.context.access,accessStarted); applyBranding(state.context.settings); configureStations(); if (state.portalTheme !== 'lite') { renderRates(); renderCampaigns(); } renderAccess();
    renderLoyalty();
    if (state.context.identity_conflict) notice('This browser identity is already active on another device. Disconnect the other device or ask the operator for help.', true);
    else if (state.context.restored_private_mac) notice('Private MAC changed. Your remaining time was restored automatically.');
    if(new URLSearchParams(location.search).has('payment_order')||sessionStore.getItem('vendo_pending_payment'))resumePaymentReturn();
    state.accessTimer = setInterval(tickAccess,1000);
  } catch (error) {
    // Branding is already included in a successful context response. Fetch it
    // separately only on the error path, avoiding a duplicate startup request.
    try { applyBranding(await api('/api/public/branding')); } catch {}
    renderAccess(); portalText($('connectionStatus'), 'DISCONNECTED'); $('commandStatusDetail').textContent = 'Connect to this station WiFi and try again'; notice(error.message, true);
  }
}

let portalWasHidden=document.visibilityState==='hidden';
document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState==='hidden'){portalWasHidden=true;return;}
  if(!portalWasHidden)return;
  portalWasHidden=false;
  renderAccess();renderCoinCountdown();
  if(state.context)refreshAccess({force:true});
});

$('voucherCode').addEventListener('input',()=>{$('voucherCode').setAttribute('aria-invalid','false');$('voucherError').hidden=true;});
$('coinButton').addEventListener('click', startCoin);
$('doneButton').addEventListener('click', completeCoin);
$('pauseButton').addEventListener('click', pauseOrResume);
$('ratesButton').addEventListener('click', () => {
  if (state.portalTheme === 'lite' && state.context) renderRates();
  openModal('ratesModal');
});
$('ratesList').addEventListener('click',event=>{const button=event.target.closest('[data-checkout-rate]');if(button)startCheckout(button.dataset.checkoutRate)});
$('campaignShowcase').addEventListener('click',event=>{const link=event.target.closest('[data-campaign-click]');if(link)api('/api/public/ads/click',{method:'POST',body:JSON.stringify({campaign_id:Number(link.dataset.campaignClick)})}).catch(()=>{});});
$('loyaltyBalance').addEventListener('click',async()=>{openModal('rewardsModal');$('rewardsMessage').textContent='';try{await refreshLoyalty();}catch(error){$('rewardsMessage').textContent=error.message;}});
$('rewardsList').addEventListener('click',event=>{const b=event.target.closest('[data-reward-id]');if(b)claimReward(b.dataset.rewardId);});
$('voucherForm').addEventListener('submit', redeem);
$('voucherToastClose').addEventListener('click', closeVoucherToast);
$('machineSelect').addEventListener('change', event => { state.machineId = Number(event.target.value); renderRates(); });
document.querySelectorAll('.modal-close').forEach(button => button.addEventListener('click', () => button.closest('.modal').id === 'coinModal' ? cancelCoin() : closeModal(button.closest('.modal').id)));
document.querySelectorAll('.modal').forEach(modal => modal.addEventListener('click', event => { if (event.target === modal) modal.id === 'coinModal' ? cancelCoin() : closeModal(modal.id); }));
document.addEventListener('keydown',event=>{const modal=document.querySelector('.modal.open');if(!modal)return;if(event.key==='Escape'){event.preventDefault();modal.id==='coinModal'?cancelCoin():closeModal(modal.id);}if(event.key==='Tab'){const controls=[...modal.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),a[href]')].filter(el=>el.offsetParent!==null);const first=controls[0],last=controls[controls.length-1];if(!first)return;if(event.shiftKey&&(document.activeElement===first||!modal.contains(document.activeElement))){event.preventDefault();last.focus();}else if(!event.shiftKey&&(document.activeElement===last||!modal.contains(document.activeElement))){event.preventDefault();first.focus();}}});
// The isolated design receives presentation state, never identity/coin/payment
// tokens. These methods reuse the existing trusted dialogs and API handlers.
Object.defineProperty(window,'KingsOSDesignCore',{value:Object.freeze({
 getState(){
  const context=state.context||{},settings=context.settings||{},selected=selectedMachine(),rates=context.machine_rates?.[selected]||context.rates||[];const remaining=accessRemainingSeconds(),accessStatus=remaining>0&&state.access?.status==='active'?'active':remaining>0&&state.access?.status==='paused'?'paused':'none';
  return {ready:Boolean(state.context),status:accessStatus,statusLabel:$('connectionStatus').textContent,remainingSeconds:remaining,paused:accessStatus==='paused',coinEnabled:Boolean(state.context)&&!$('coinButton').disabled&&!state.session,pauseEnabled:!$('pauseButton').disabled,coinActive:Boolean(state.session),showStationPicker:!$('stationPicker').classList.contains('hidden'),rewardsEnabled:Boolean(context.loyalty),rewardsAvailable:Boolean(context.loyalty&&(Number(context.loyalty.points)>0||context.loyalty.rewards?.length||pendingReward())),coinAmountCentavos:Number(state.session?.amount_centavos)||0,coinCreditSeconds:Number(state.session?.credited_seconds)||0,coinLeaseSeconds:Math.max(0,Math.ceil((state.coinDeadline-Date.now())/1000))||0,notice:$('portalNotice').textContent||$('voucherError').textContent||'',noticeError:$('portalNotice').dataset.error==='true',brand:{name:settings.brand_name||'KingsOS',headline:settings.portal_headline||'',tagline:settings.portal_tagline||'',announcement:settings.portal_announcement||'',logoUrl:settings.portal_logo_url||'/assets/portal-lite-logo.svg',bannerUrl:settings.portal_banner_url||''},stations:(context.machines||[]).map(m=>({id:Number(m.id),name:String(m.name||'Station'),online:m.online!==false})),selectedStationId:selected,points:Number(context.loyalty?.points)||0,rates:rates.map(r=>({id:Number(r.id),name:String(r.name||''),priceCentavos:Number(r.price_centavos)||0,durationSeconds:Number(r.duration_seconds)||0,rateLimit:String(r.rate_limit||'')}))};
 },
 async insertCoin(){if($('coinButton').disabled||state.session)throw Error('This coin station is unavailable or busy.');await startCoin();if(!state.session)throw Error($('portalNotice').textContent||'The coin slot could not open.');return {opened:true};},
 showRates(){$('ratesButton').click();return {opened:true};},
 async pause(){if(state.access?.status==='paused')return {paused:true};if($('pauseButton').disabled)throw Error('There is no paid time to pause.');await pauseOrResume();if(state.access?.status!=='paused')throw Error($('portalNotice').textContent||'Time could not be paused.');return {paused:true};},
 async resume(){if(state.access?.status==='active')return {resumed:true};if($('pauseButton').disabled)throw Error('There is no paid time to resume.');await pauseOrResume();if(state.access?.status!=='active')throw Error($('portalNotice').textContent||'Time could not be resumed.');return {resumed:true};},
 async redeemVoucher(code){$('voucherCode').value=code;const accepted=await redeem({preventDefault(){}});if(!accepted)throw Error($('voucherError').textContent||'Voucher not accepted.');return {accepted:true};},
 showRewards(){if(!state.context?.loyalty)throw Error('WiFi rewards are not configured.');$('loyaltyBalance').click();return {opened:true};},
 selectStation(machineId){if(state.session)throw Error('Finish the coin session before changing stations.');if(!(state.context?.machines||[]).some(m=>Number(m.id)===machineId))throw Error('Choose an available station.');$('machineSelect').value=String(machineId);$('machineSelect').dispatchEvent(new Event('change',{bubbles:true}));return {selectedStationId:selectedMachine()};}
}),writable:false,configurable:false});
init();
