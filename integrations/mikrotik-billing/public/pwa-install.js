/* Shared PWA install helper for the customer / partner / pay portals.
 * Include with: <script src="/pwa-install.js" data-scope="/customer"></script>
 * Registers the service worker for the portal's scope and shows a floating
 * "Install app" button. On Chrome/Edge/Android it fires the native install
 * prompt; on iPhone/iPad Safari (no native prompt) it shows Add-to-Home-Screen
 * instructions instead. */
(function () {
  var s = document.currentScript;
  var scope = (s && s.getAttribute('data-scope')) || '/';
  var deferred = null, btn = null;

  var ua = navigator.userAgent || '';
  var isIOS = /iphone|ipad|ipod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  var isAndroid = /android/i.test(ua);
  var standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

  function makeBtn() {
    if (btn) return btn;
    btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Install app');
    btn.innerHTML = '<i class="bi bi-download"></i>&nbsp;Install app';
    btn.style.cssText =
      'position:fixed;z-index:99999;right:16px;bottom:calc(78px + env(safe-area-inset-bottom));' +
      'background:#0aa05a;color:#fff;border:none;border-radius:999px;padding:11px 16px;' +
      'font:600 13.5px/1 "Plus Jakarta Sans",system-ui,-apple-system,sans-serif;' +
      'box-shadow:0 8px 24px rgba(10,160,90,.42);cursor:pointer;display:none';
    btn.addEventListener('click', onClick);
    document.body.appendChild(btn);
    return btn;
  }

  function onClick() {
    if (deferred) {
      deferred.prompt();
      Promise.resolve(deferred.userChoice).catch(function () {}).then(function () { deferred = null; btn.style.display = 'none'; });
      return;
    }
    if (isIOS) return showIosSheet();
    alert('To install: open your browser menu and choose “Add to Home screen”.');
  }

  function showIosSheet() {
    if (document.getElementById('kl-ios-install')) return;
    var w = document.createElement('div');
    w.id = 'kl-ios-install';
    w.style.cssText = 'position:fixed;inset:0;z-index:100000;background:rgba(6,30,20,.55);display:flex;align-items:flex-end;justify-content:center';
    w.innerHTML =
      '<div style="background:#fff;border-radius:22px 22px 0 0;max-width:460px;width:100%;padding:20px 20px calc(20px + env(safe-area-inset-bottom));' +
      'font-family:\'Plus Jakarta Sans\',system-ui,-apple-system,sans-serif;color:#0d1f17;box-shadow:0 -10px 40px rgba(0,0,0,.25)">' +
      '<div style="width:40px;height:4px;background:#e6efe9;border-radius:2px;margin:0 auto 14px"></div>' +
      '<div style="font-weight:800;font-size:17px;margin-bottom:8px">Install this app</div>' +
      '<div style="font-size:14px;line-height:1.5;color:#3a4a42">' +
      '1.&nbsp; Tap the <b>Share</b> icon <span style="display:inline-block;vertical-align:-2px">' +
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#0aa05a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v13"/><path d="m8 7 4-4 4 4"/><path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7"/></svg>' +
      '</span> at the bottom of Safari.<br>' +
      '2.&nbsp; Scroll and tap <b>“Add to Home Screen”</b>.<br>' +
      '3.&nbsp; Tap <b>Add</b> — the app appears on your home screen.</div>' +
      '<button id="kl-ios-close" style="margin-top:16px;width:100%;background:#0aa05a;color:#fff;border:none;border-radius:14px;padding:13px;font-weight:700;font-size:15px;cursor:pointer">Got it</button>' +
      '</div>';
    w.addEventListener('click', function (e) { if (e.target === w || e.target.id === 'kl-ios-close') w.remove(); });
    document.body.appendChild(w);
  }

  if ('serviceWorker' in navigator) {
    try {
      navigator.serviceWorker.register('/sw.js', { scope: scope })
        .catch(function () { navigator.serviceWorker.register('/sw.js').catch(function () {}); });
    } catch (e) {}
  }

  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault(); deferred = e; makeBtn().style.display = '';
  });
  window.addEventListener('appinstalled', function () {
    deferred = null; if (btn) btn.style.display = 'none';
  });

  // iOS never fires beforeinstallprompt — show the button (with instructions) if
  // the app isn't already installed/running standalone.
  if ((isIOS || isAndroid) && !standalone) {
    window.addEventListener('load', function () { setTimeout(function () { makeBtn().style.display = ''; }, 1200); });
  }
})();
