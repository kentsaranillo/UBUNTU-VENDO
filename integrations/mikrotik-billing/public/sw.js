/* Portal service worker — offline shell + notifications.
   Scope-generic: works for /employee, /customer, /partner, /pay. Caches the
   app shell for whatever scope this registration controls; all /api/* and
   cross-origin requests pass straight through to the network. */
/* Bump CACHE on every portal release. `activate` deletes every cache whose key is
   not the current one, so bumping it is the only thing that evicts a bad shell from
   a field phone. A page whose <script> fails to parse still renders, still returns
   200, and still gets cached here — it simply has no working buttons. Without a
   bump that copy is served to the technician every time their signal drops. */
const EMPLOYEE_BUILD = '67';
const CACHE = 'kl-portal-v167'; // v165: live VSOL/HSGQ ONU discovery and NAT reply validation
                                // v132: prominent pole route editing toolbar and live prompts
                                // v131: dedicated Survey and Edit modes for pole work
                                // v130: open pole survey data by double-clicking map pins
                                // v129: named Pole Survey route groups and data review filters
                                // v128: assigned PPPoE activation handoff in Employee App
                                // v127: complete client sorting for headers, mobile and desktop
                                // v125: real-time ticket and network-monitor refresh
                                // v124: guarded unused-client removal action
                                // v123: actionable GPS rejection messages and retry throttling
                                // v122: Employee App release handshake and stale-shell recovery
                                // v121: detailed read-only PPPoE monitoring in Employee App
                                // v120: read-only Employee Network Monitor with offline last-known snapshot
                                // v119: reconnect/background sync for offline pole surveys and photos
                                // v113: complete FOA symbol set in schematic export report
                                // v112: visible input and output power on schematic equipment
                                // v103: compact FOA-style schematic equipment symbols
                                // v102: remove retired 32-port schematic auto-create
                                // v101: aligned responsive Fiber Plant toolbars
                                // v82: compact mobile Pole Survey actions, views and offline reports
                                // v60: mandatory Employee App version enforcement
                                // v53: employee notification helper for Fiber Survey/outbox
                                // v52: offline-capable employee Fiber Plant pole survey
                                // v49: non-priced internet service showcase
                                // v48: hide public plan offers
                                // v47: public Solar Solutions business line
                                // v46: professional brand-led public landing page
                                // v45: public homepage with live plans and online payment
                                // v44: detailed printable support service call card
                                // v43: direct system how-to-pay guide
                                // v42: guided new-subscriber onboarding checklist
                                // v37: per-Vendo Kitifi variance in monthly collection and print
                                // v36: pinned, non-overlapping Vendo machine actions
                                // v33: authenticated Vendo seller-payout flow
                                // v32: live PPPoE, Kitifi and device monitoring dashboard
                                // v31: direct non-payment SMS links identify accounts without logging them
                                // v29: audited QR expiry, reconciliation, and public payment ownership
                                // v28: auto-display native QR Ph for advance payments on /pay
                                // v27: secure self-service advance payments on /pay
                                // v21: recover expired employee sessions after an app update
                                // v20: reliable one-minute GPS heartbeat + upload diagnostics
                                // v19: continuous employee GPS while portal session is open
                                // v18: employee completed-job issue and repair details
                                // v17: atomic multi-month advance payments in Collections
                                // v16: due-first, GPS-aware Employee Vendo collection run
                                //     /theme.css or /app-icon.svg — it precached a shell it was not
                                //     allowed to serve. Scope is '/' now; the precache finally works.
                                // v7: portal self-hosted (Inter + Bootstrap + icons under /vendor/)
                                // v6: app-icon.svg is KINGSLINK green, not the template blue — and
                                //     the icon is precached cache-first, so without this bump every
                                //     phone that already installed the app keeps the blue one forever.
                                // v5: pay.html self-contained (removed Google Fonts — blank portal inside walled garden)
/* The whole shell, and it has to be the whole shell.
 * The portal used to pull Inter, Bootstrap, its icon font and Bootstrap's JS from two CDNs.
 * `fetch` below returns early on cross-origin, so none of it was ever cached: offline, the HTML
 * came back from cache and then rendered unstyled and dead. Those files are same-origin now
 * (public/vendor/), so they can be precached — and this list is the difference between an app
 * that opens at zero bars and a white page at the exact address it was dispatched to.
 * ~570KB, fetched once on install. */
const SHELL = [
  '/app-icon.svg',
  '/app-icon-192.png',
  '/app-icon-512.png',
  '/theme.css',
  '/qrcode.min.js',
  '/pwa-install.js',
  '/field-photo.js',
  '/fiber-offline.js',
  '/manifest-fiber.webmanifest',
  '/admin-integrations.js',
  '/pole-workspace.js',
  '/pole-studio.js',
  '/data/network-device-library.json', '/network-device-defaults.js', '/network-topology-checks.js', '/network-rack-rules.js', '/network-rack-editor.js', '/network-rack-editor.css', '/network-maker.js', '/network-maker.css', '/schematic-studio.js',
  '/schematic-studio.css',
  '/pole-studio.css',
  '/pole-map-report.js',
  '/pole-geography.js',
  '/data/pole-barangays.geojson',
  '/pole-workspace.css',
  '/vendor/JsBarcode.all.min.js',
  '/vendor/inter.css',
  '/vendor/bootstrap.min.css',
  '/vendor/bootstrap-icons.min.css',
  '/vendor/bootstrap.bundle.min.js',
  '/vendor/fonts/inter-latin.woff2',
  '/vendor/fonts/bootstrap-icons.woff2',
];

self.addEventListener('install', (e) => {
  // One file at a time, NOT addAll(): addAll is all-or-nothing, so a single 404 among the eight
  // rejects the whole precache — and the .catch() swallowed it, leaving a technician with a
  // service worker that had cached nothing and no sign anything was wrong. A missing icon font
  // should cost the icons, not the app.
  e.waitUntil(caches.open(CACHE).then(async (c) => {
    await Promise.all(SHELL.map(u => c.add(new Request(u, { cache: 'reload' })).catch(() => {})));
  }).then(() => self.skipWaiting()).catch(() => {}));
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async()=>{
    const keys=await caches.keys();
    await Promise.all(keys.filter(k=>k!==CACHE).map(k=>caches.delete(k)));
    await self.clients.claim();
    // Deleting a cache does not replace JavaScript already running in an installed PWA.
    // Reload employee windows onto this mandatory build; shared customer/partner portals
    // are deliberately left alone.
    const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
    await Promise.all(windows.map(async client=>{
      try{
        const u=new URL(client.url);
        if(u.origin===self.location.origin && (u.pathname==='/employee'||u.pathname.startsWith('/employee/'))){
          client.postMessage({type:'employee-update-required',version:EMPLOYEE_BUILD});
          if('navigate' in client)await client.navigate('/employee?app='+EMPLOYEE_BUILD+'&updated='+Date.now());
        }
      }catch(_){}
    }));
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;                       // never touch writes
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;        // map/CDN requests must keep their native browser mode
  /* API: writes and most reads go straight to the network and are none of our business.
   * The exception is the handful of GETs that ARE the screen — his jobs, who he is, whether he
   * is on duty. A shell that opens at zero bars and then shows an empty list has not helped
   * anybody: the job he rode out to fix is the thing he needs to read at the address where the
   * internet is broken. Network-first so he always gets the truth when there is a signal, with
   * the last good answer kept only as the fallback for when there is not.
   * Nothing else is cached — not payslips, not chat, not attachments. Stale money is worse than
   * no money, and a cached chat reads as a live one. */
  if (url.pathname.startsWith('/api/')) {
    const READ_THROUGH = ['/my-tickets', '/available-tickets', '/me', '/duty/status', '/duty/policy', '/network-monitor'];
    const cacheable = req.method === 'GET' && READ_THROUGH.some(p => url.pathname.endsWith(p));
    if (!cacheable) return;
    e.respondWith(fetch(req).then(r => {
      if (r && r.ok && r.type === 'basic') { const cp = r.clone(); caches.open(CACHE).then(c => c.put(req, cp)).catch(() => {}); }
      return r;
    }).catch(() => caches.match(req).then(m => m || Promise.reject(new Error('offline, no cached copy')))));
    return;
  }

  // Dedicated Fiber Plant PWA. Keep only a successfully authenticated Admin
  // response; a redirect to the login page must never replace the offline shell.
  const isFiberPortal = req.mode === 'navigate' && url.pathname === '/admin'
    && url.searchParams.get('page') === 'fiber' && url.searchParams.get('fiber_portal') === '1';
  if (isFiberPortal) {
    const shellKey = '/admin?page=fiber&fiber_portal=1';
    e.respondWith(fetch(req).then(r => {
      let finalUrl = null; try { finalUrl = new URL(r.url); } catch (_) {}
      if (r && r.ok && r.type === 'basic' && finalUrl && finalUrl.pathname === '/admin') {
        const cp = r.clone(); caches.open(CACHE).then(c => c.put(shellKey, cp)).catch(() => {});
      }
      return r;
    }).catch(() => caches.match(shellKey).then(m => m || Promise.reject(new Error('offline, Fiber Plant was not cached yet')))));
    return;
  }

  /* Which portal a navigation belongs to.
   * This used to be derived from the registration scope, which forced the scope to be
   * '/employee' for the branch to fire at all — and a SW at scope '/employee' cannot intercept
   * /theme.css, /vendor/* or /app-icon.svg, so the precache it dutifully filled was never once
   * read. The scope is '/' now and the portal is named explicitly, which is what the path list
   * was always doing implicitly. Anything not in here (the admin SPA) passes straight through. */
  const PORTALS = ['/employee', '/customer', '/partner', '/pay', '/reseller'];
  const scopePath = PORTALS.find(p => url.pathname === p || url.pathname.startsWith(p + '/')) || '/';

  // App-shell navigations for a known portal: network-first, cached fallback offline.
  if (req.mode === 'navigate' && scopePath !== '/') {
    e.respondWith(fetch(req).then(r => {
      // Only keep a response we would be happy to serve offline. The old code cached
      // whatever came back — a 500 page, a proxy error, a login redirect — and then
      // handed it to the technician as "the app" the next time they lost signal.
      if (r && r.ok && r.type === 'basic') { const cp = r.clone(); caches.open(CACHE).then(c => c.put(scopePath, cp)).catch(() => {}); }
      return r;
    }).catch(() => caches.match(scopePath).then(m => m || caches.match(scopePath + '.html'))));
    return;
  }
  // Precached common static assets: cache-first.
  if (SHELL.includes(url.pathname)) {
    // ignoreSearch, because bootstrap-icons.min.css asks for its font as
    // "fonts/bootstrap-icons.woff2?2820a3852bdb9a5832199cc61cec4e65". SHELL.includes() matches on
    // pathname and lets the request in here, but caches.match() compares the FULL url — query and
    // all — so the precached copy missed every time and the icons only ever worked online. The
    // hash is a CDN cache-buster; it is not part of the file.
    e.respondWith(caches.match(req, { ignoreSearch: true }).then(m => m || fetch(req)));
  }
});

// Pole data and watermarked photo data are queued in IndexedDB by
// fiber-offline.js. The client_key makes every server replay idempotent.
const FIBER_DB = 'kingslink-fiber-offline';
const FIBER_DB_VERSION = 1;
const FIBER_QUEUE = 'survey_queue';
function fiberDb() {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(FIBER_DB,FIBER_DB_VERSION);
    request.onupgradeneeded=()=>{
      const db=request.result;
      if(!db.objectStoreNames.contains(FIBER_QUEUE))db.createObjectStore(FIBER_QUEUE,{keyPath:'client_key'});
      if(!db.objectStoreNames.contains('snapshots'))db.createObjectStore('snapshots',{keyPath:'key'});
      if(!db.objectStoreNames.contains('meta'))db.createObjectStore('meta',{keyPath:'key'});
    };
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error||new Error('Fiber offline queue unavailable'));
  });
}
async function fiberQueueRequest(mode,action){
  const db=await fiberDb();
  try{return await new Promise((resolve,reject)=>{
    const tx=db.transaction(FIBER_QUEUE,mode),store=tx.objectStore(FIBER_QUEUE);let request;
    try{request=action(store);}catch(error){reject(error);return;}
    tx.oncomplete=()=>resolve(request&&request.result);
    tx.onerror=()=>reject(tx.error||(request&&request.error)||new Error('Fiber offline queue failed'));
    tx.onabort=()=>reject(tx.error||new Error('Fiber offline queue cancelled'));
  });}finally{db.close();}
}
async function fiberNotify(message){
  const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
  windows.forEach(client=>client.postMessage(message));
}
async function syncFiberSurveys(){
  const rows=(await fiberQueueRequest('readonly',store=>store.getAll())||[]).sort((a,b)=>(a.created_at||0)-(b.created_at||0));
  let sent=0;
  for(const record of rows){
    const response=await fetch('/api/network/pole-surveys',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Requested-With':'XMLHttpRequest'},body:JSON.stringify(record.payload||{})});
    if(response.ok){await fiberQueueRequest('readwrite',store=>store.delete(record.client_key));sent++;continue;}
    let message=`Sync refused (${response.status})`;
    try{const data=await response.clone().json();if(data&&data.error)message=String(data.error).slice(0,160);}catch(_){}
    record.tries=(record.tries||0)+1;record.last_error=message;record.updated_at=Date.now();
    await fiberQueueRequest('readwrite',store=>store.put(record));
    if(response.status===401||response.status===403){await fiberNotify({type:'fiber-sync-auth',pending:rows.length-sent});return sent;}
    if(response.status===408||response.status===429||response.status>=500)throw new Error(message);
    break;
  }
  if(sent)await fiberNotify({type:'fiber-sync-complete',count:sent});
  return sent;
}
self.addEventListener('sync',event=>{
  if(event.tag==='fiber-pole-survey-sync')event.waitUntil(syncFiberSurveys());
});

// Web Push (background). Payload: { title, body, url, tag }
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data && e.data.text() }; }
  const title = d.title || 'Field Portal';
  e.waitUntil(self.registration.showNotification(title, {
    body: d.body || '', tag: d.tag || 'field', icon: '/app-icon.svg', badge: '/app-icon.svg',
    data: { url: d.url || '/employee' }, vibrate: [80, 40, 80],
  }));
});

// Foreground-triggered notifications: the page can postMessage the SW.
self.addEventListener('message', (e) => {
  const d = e.data || {};
  if (d.type === 'skip-waiting') { self.skipWaiting(); return; }
  if (d.type === 'notify') {
    self.registration.showNotification(d.title || 'Field Portal', {
      body: d.body || '', tag: d.tag || 'field', icon: '/app-icon.svg', data: { url: d.url || '/employee' },
    });
  }
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const target = (e.notification.data && e.notification.data.url) || '/employee';
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) { if (c.url.includes('/employee') && 'focus' in c) return c.focus(); }
    return clients.openWindow(target);
  }));
});
