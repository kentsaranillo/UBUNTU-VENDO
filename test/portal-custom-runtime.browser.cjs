'use strict';
// Actual portal controller/SDK/host, intercepted virtual origins and fictional
// coin/voucher data. This fixture never calls a deployed server or device.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
if (process.env.PORTAL_ASSET_BASE) throw Error('Custom runtime tests require isolated local assets; unset PORTAL_ASSET_BASE.');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const {portalFixture} = require('./portal-game-themes.browser.cjs');
const {createPortalAssets} = require('../tools/portal-assets');
const root = path.resolve(__dirname, '..');
const publicDir = path.join(root, 'public');
const out = process.env.QA_OUTPUT || path.join(os.tmpdir(), 'kingsos-portal-custom-runtime');
const parentPolicy = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'";
const relayPolicy = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const design = {
  name: 'Independent fictional design',
  html: '<main><h1>Fictional WiFi</h1><h2 data-kingsos="status">Waiting</h2><p data-kingsos="remaining"></p><button data-kingsos-action="insert-coin">INSERT COIN</button><button data-kingsos-action="pause">PAUSE</button><button data-kingsos-action="rates">WIFI RATES</button><form data-kingsos-form="voucher"><label>Voucher<input name="code" aria-label="Voucher code"></label><button type="submit">REDEEM</button></form><p data-kingsos="notice" role="status"></p></main>',
  css: 'body{font:16px Arial;background:#fff;color:#123}main{max-width:400px;margin:auto;padding:16px}button,input{min-height:44px;width:100%;margin:4px 0;font:inherit}button{border:1px solid #178;border-radius:6px}h2{color:#087a35}',
  js: 'window.__authorProbe={parentBlocked:false,topBlocked:false,storageBlocked:false,rtc:typeof RTCPeerConnection};try{parent.document.body.dataset.pwned="yes"}catch(e){window.__authorProbe.parentBlocked=true}try{top.document.body.dataset.pwned="yes"}catch(e){window.__authorProbe.topBlocked=true}try{localStorage.getItem("admin_token")}catch(e){window.__authorProbe.storageBlocked=true}'
};

// Chromium's opaque-frame font loader can resolve a hostname before request
// interception. Use a fixed-file, API-free ephemeral loopback server for this
// CORS proof instead of weakening the assertion or depending on virtual DNS.
async function localFontFixture(browser) {
  const requests = [], external = [];
  let origin;
  const files = new Map([
    ['/portal-code-preview', ['portal-code-preview.html', 'text/html']],
    ['/assets/portal-design-sdk.js', ['portal-design-sdk.js', 'text/javascript']],
    ['/assets/portal-code-preview.js', ['portal-code-preview.js', 'text/javascript']],
    ['/assets/portal-code-preview.css', ['portal-code-preview.css', 'text/css']],
    ['/assets/fonts/geist-latin-wght-normal.woff2', ['fonts/geist-latin-wght-normal.woff2', 'font/woff2']]
  ]);
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, origin).pathname;
    if (pathname === '/') {
      response.writeHead(200, {'content-type': 'text/html', 'content-security-policy': parentPolicy, 'set-cookie': 'qa_private_cookie=FIXTURE_COOKIE_NEVER_POST; HttpOnly; SameSite=Lax; Path=/'});
      return response.end('<!doctype html><iframe id="fontHost" sandbox="allow-scripts allow-same-origin" src="/portal-code-preview"></iframe><script src="/font-parent.js"></script>');
    }
    if (pathname === '/font-parent.js') {
      const source = {html: design.html, css: '@font-face{font-family:QALocal;src:url("' + origin + '/assets/fonts/geist-latin-wght-normal.woff2")}body{font-family:QALocal,Arial}', js: 'document.fonts.load("16px QALocal").then(rows=>{window.__fontLoaded=rows.length>0}).catch(error=>{window.__fontFailure=error.message});'};
      response.writeHead(200, {'content-type': 'text/javascript'});
      return response.end('const frame=document.getElementById("fontHost");frame.onload=()=>frame.contentWindow.postMessage(' + JSON.stringify({type: 'kingsos.configure', channel: 'fontFixtureChannel123456789', source}) + ',location.origin);');
    }
    const entry = files.get(pathname);
    if (!entry) {response.writeHead(404); return response.end();}
    const headers = {'content-type': entry[1]};
    if (pathname === '/portal-code-preview') headers['content-security-policy'] = relayPolicy;
    if (entry[1] === 'font/woff2') {
      headers['access-control-allow-origin'] = '*';
      requests.push({origin: request.headers.origin || '', hasAuthorization: Boolean(request.headers.authorization), hasDeviceKey: Boolean(request.headers['x-vendo-device-key']), hasPrivateCookie: String(request.headers.cookie || '').includes('FIXTURE_COOKIE_NEVER_POST')});
    }
    response.writeHead(200, headers);
    response.end(fs.readFileSync(path.join(publicDir, entry[0])));
  });
  await new Promise((resolve, reject) => {server.once('error', reject); server.listen(0, '127.0.0.1', resolve);});
  origin = 'http://127.0.0.1:' + server.address().port;
  let context;
  try {
    context = await browser.newContext();
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      external.push(new URL(route.request().url()).origin);
      return route.abort();
    });
    const page = await context.newPage();
    await page.goto(origin, {waitUntil: 'networkidle'});
    const relay = await (await page.locator('#fontHost').elementHandle()).contentFrame();
    await relay.locator('iframe').waitFor();
    const author = await (await relay.locator('iframe').elementHandle()).contentFrame();
    await author.waitForFunction(() => window.__fontLoaded || window.__fontFailure);
    return {loaded: await author.evaluate(() => window.__fontLoaded === true), requests, external};
  } finally {
    if (context) await context.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
}

async function run() {
  fs.mkdirSync(out, {recursive: true});
  console.log(JSON.stringify({phase: 'start', mode: 'isolatedLocalAssetsAndCustomerAPI', physicalServiceProof: false}));
  const browser = await chromium.launch({headless: true, ...(process.env.BROWSER_EXECUTABLE ? {executablePath: process.env.BROWSER_EXECUTABLE} : {})});
  const report = {mode: 'isolatedLocalAssetsAndCustomerAPI', physicalServiceProof: false, checks: [], failures: []};
  const check = (name, pass, details) => {
    report.checks.push({name, pass: Boolean(pass), ...(details ? {details} : {})});
    if (!pass) report.failures.push(name);
  };
  let fixture;
  try {
    fixture = await portalFixture(browser, 'lite');
    const {page, context} = fixture;
    const consoleMessages = [];
    report.consoleMessages = consoleMessages;
    page.on('console', message => consoleMessages.push(message.text()));
    await context.addCookies([{name: 'qa_private_cookie', value: 'FIXTURE_COOKIE_NEVER_POST', domain: 'portal.test', path: '/', httpOnly: true, sameSite: 'Lax'}]);
    fixture.settings.portal_theme = 'custom-code';
    await page.addInitScript(() => {
      window.__designMessages = [];
      addEventListener('message', event => {
        if (event.data?.channel) window.__designMessages.push({type: event.data.type, channel: event.data.channel});
      });
    });
    await page.route('http://portal.test/portal-code-preview', route => route.fulfill({
      contentType: 'text/html', headers: {'content-security-policy': relayPolicy},
      body: fs.readFileSync(path.join(publicDir, 'portal-code-preview.html'), 'utf8')
    }));
    await page.route('http://portal.test/api/public/portal-design', route => route.fulfill({contentType: 'application/json', body: JSON.stringify({design})}));
    await page.route('http://portal.test/api/public/context', route => route.fulfill({
      contentType: 'application/json', body: JSON.stringify({
        settings: fixture.settings, access: {status: 'active', remaining_seconds: 9000}, device_key: 'fixture-device-key', identity_id: 'fixture-identity',
        client_mac: '02:00:00:00:00:01', client_ip: '10.20.0.10', selected_machine_id: 1,
        machines: [{id: 1, name: 'Fictional main station', online: true}, {id: 2, name: 'Fictional garden station', online: true}],
        rates: [{id: 1, name: 'One hour', price_centavos: 500, duration_seconds: 3600, rate_limit: '5M/5M'}],
        payments: {enabled: false}, campaigns: [], loyalty: {enabled: false, points: 0}
      })
    }));
    await page.route('http://portal.test/', route => route.fulfill({
      contentType: 'text/html', headers: {'content-security-policy': parentPolicy},
      body: createPortalAssets(publicDir).render(fs.readFileSync(path.join(publicDir, 'portal.html'), 'utf8'), 'custom-code')
    }));
    // Reload with the compiled controller and the actual trusted host scripts.
    await page.reload({waitUntil: 'networkidle'});
    await page.locator('body.portal-custom-active').waitFor();
    const outer = await (await page.locator('#kingsosCustomPortal').elementHandle()).contentFrame();
    await outer.locator('iframe').waitFor();
    const author = await (await outer.locator('iframe').elementHandle()).contentFrame();
    assert(author);
    await author.waitForFunction(() => KingsOS.getState()?.ready);
    const sandbox = await outer.locator('iframe').getAttribute('sandbox');
    const probe = await author.evaluate(() => window.__authorProbe);
    check('author sandbox has scripts without same-origin or forms', sandbox === 'allow-scripts', {sandbox, probe});
    check('author cannot read trusted wrapper, controller or storage', probe.parentBlocked && probe.topBlocked && probe.storageBlocked);
    report.fontFixture = await localFontFixture(browser);
    check('opaque author can use bundled local font without credentials', report.fontFixture.loaded && !report.fontFixture.external.length && report.fontFixture.requests.some(request => request.origin === 'null' && !request.hasAuthorization && !request.hasDeviceKey && !request.hasPrivateCookie), report.fontFixture);
    const snapshot = await author.evaluate(() => KingsOS.getState());
    check('state DTO omits identity and authentication tokens', !/(fixture-device-key|fixture-session-token|fixture-identity|FIXTURE_COOKIE_NEVER_POST|client_mac|client_ip|device_key)/.test(JSON.stringify(snapshot)), {keys: Object.keys(snapshot)});
    check('getState returns a copy rather than mutable controller state', await author.evaluate(() => {const value = KingsOS.getState(); value.remainingSeconds = 999999999; return KingsOS.getState().remainingSeconds < 10000;}));
    const channel = await page.evaluate(() => window.__designMessages.find(message => message.type === 'kingsos.ready')?.channel);
    assert(channel);
    const beforeInvalid = fixture.calls.length;
    await page.evaluate(channel => window.postMessage({type: 'kingsos.action', channel, id: 'wrong-source', action: 'redeem-voucher', payload: {code: 'GOOD-FIXTURE'}}, '*'), channel);
    await author.evaluate(channel => {
      parent.postMessage({type: 'kingsos.action', channel: channel + 'bad', id: 'wrong-channel', action: 'redeem-voucher', payload: {code: 'GOOD-FIXTURE'}}, '*');
      top.postMessage({type: 'kingsos.action', channel, id: 'skip-relay', action: 'redeem-voucher', payload: {code: 'GOOD-FIXTURE'}}, '*');
      parent.postMessage({type: 'kingsos.state', channel, state: {remainingSeconds: 999999999}}, '*');
      for (const data of [
        {id: 'credit', action: 'credit-time', payload: {seconds: 999999999}},
        {id: 'extra', action: 'insert-coin', payload: {amount: 999999999}},
        {id: 'long-code', action: 'redeem-voucher', payload: {code: 'x'.repeat(65)}},
        {id: 'bad-station', action: 'select-station', payload: {machineId: '1'}}
      ]) parent.postMessage({type: 'kingsos.action', channel, ...data}, '*');
    }, channel);
    await page.waitForTimeout(150);
    check('spoofed source/channel, direct relay bypass and malformed actions do not invoke APIs', fixture.calls.length === beforeInvalid);
    check('author cannot inject credited time', await page.evaluate(() => KingsOSDesignCore.getState().remainingSeconds < 10000));

    await author.evaluate(() => KingsOS.selectStation(2));
    await author.waitForFunction(() => KingsOS.getState()?.selectedStationId === 2);
    check('station action selects only an existing configured station', await page.evaluate(() => KingsOSDesignCore.getState().selectedStationId === 2));
    await page.waitForTimeout(350);
    const burst = await author.evaluate(async channel => {
      const replies = [], prefix = 'burst-';
      const receive = event => {if (event.source === parent && event.data?.channel === channel && event.data.type === 'kingsos.result' && event.data.id?.startsWith(prefix)) replies.push({ok: event.data.ok, error: event.data.error});};
      addEventListener('message', receive);
      for (let index = 0; index < 12; index++) parent.postMessage({type: 'kingsos.action', channel, id: prefix + index, action: 'select-station', payload: {machineId: 1}}, '*');
      await new Promise(resolve => setTimeout(resolve, 500));
      removeEventListener('message', receive);
      return replies;
    }, channel);
    check('burst actions are bounded by the trusted host rate/busy guard', burst.length === 12 && burst.filter(reply => reply.ok).length === 1, burst);
    check('station returns to the validated coin API fixture station', await page.evaluate(() => KingsOSDesignCore.getState().selectedStationId === 1));
    await page.waitForTimeout(350);

    await author.locator('[data-kingsos-action=rates]').click();
    await page.locator('#ratesModal.open').waitFor();
    // The controller opens synchronously; the host applies its isolation in
    // the observed animation frame. Wait for that real state, not an arbitrary
    // delay or the modal's class alone (which races on a fast CI browser).
    await page.waitForFunction(() => {
      const frame = document.getElementById('kingsosCustomPortal');
      return document.getElementById('ratesModal').classList.contains('open') && frame.inert && frame.tabIndex === -1 && frame.getAttribute('aria-hidden') === 'true';
    });
    const modalFrame = await page.locator('#kingsosCustomPortal').evaluate(element => ({inert: element.inert, tabIndex: element.tabIndex, ariaHidden: element.getAttribute('aria-hidden')}));
    check('rates open a trusted parent dialog and make author frame inert', modalFrame.inert && modalFrame.tabIndex === -1 && modalFrame.ariaHidden === 'true', modalFrame);
    const beforeModalAction = fixture.calls.length;
    const deniedInModal = await author.evaluate(async () => {try {await KingsOS.redeemVoucher('GOOD-FIXTURE'); return false;} catch {return true;}});
    check('author cannot invoke a payment action while trusted dialog is open', deniedInModal && fixture.calls.length === beforeModalAction);
    await page.keyboard.press('Escape');
    await page.locator('#ratesModal.open').waitFor({state: 'detached'});
    await page.waitForTimeout(100);
    const focus = await page.evaluate(() => ({active: document.activeElement.id, inert: document.getElementById('kingsosCustomPortal').inert}));
    check('closing trusted modal restores focus through the relay to original control', focus.active === 'kingsosCustomPortal' && !focus.inert && await author.locator('[data-kingsos-action=rates]').evaluate(element => element === document.activeElement), focus);

    await page.waitForTimeout(350);
    await author.locator('[data-kingsos-action=insert-coin]').click();
    await page.locator('#coinModal.open').waitFor();
    check('coin session begins only through the original trusted API', fixture.calls.some(call => call.path === '/api/public/sessions' && call.method === 'POST'));
    await fixture.credit();
    await page.waitForFunction(() => document.getElementById('coinAmount').textContent.includes('5.00'));
    await author.waitForFunction(() => KingsOS.getState()?.coinAmountCentavos === 500);
    const credit = await author.evaluate(() => KingsOS.getState());
    check('confirmed coin pulse updates display without exposing session token', credit.coinCreditSeconds === 3600 && !JSON.stringify(credit).includes('fixture-session-token'));
    await page.locator('#doneButton').click();
    await page.locator('#coinModal.open').waitFor({state: 'detached'});
    check('coin completion reuses protected original handler', fixture.calls.some(call => /sessions\/\d+\/complete$/.test(call.path)));
    await page.waitForTimeout(350);
    await author.locator('[data-kingsos-action=pause]').click();
    await page.waitForFunction(() => document.body.dataset.accessState === 'paused');
    check('pause reuses original access API', fixture.calls.some(call => call.path === '/api/public/access/pause'));
    await page.waitForTimeout(350);
    await author.locator('[data-kingsos-action=pause]').click();
    await page.waitForFunction(() => document.body.dataset.accessState === 'active');
    check('resume reuses original access API', fixture.calls.some(call => call.path === '/api/public/access/resume'));

    for (const method of ['click', 'Enter']) {
      await page.waitForTimeout(350);
      await author.locator('input[name=code]').fill('GOOD-FIXTURE');
      if (method === 'click') await author.locator('form button').click();
      else await author.locator('input[name=code]').press('Enter');
      await author.waitForFunction(() => document.querySelector('input[name=code]').value === '');
      check('voucher redemption works by ' + method + ' without allow-forms', true);
    }
    await page.waitForTimeout(350);
    fixture.failVoucher();
    await author.locator('input[name=code]').fill('BAD-FIXTURE');
    await author.locator('form button').click();
    await author.waitForFunction(() => document.querySelector('[data-kingsos=notice]').textContent.includes('Fictional invalid voucher'));
    check('voucher error retains input and recovers submit button', await author.locator('input[name=code]').inputValue() === 'BAD-FIXTURE' && await author.locator('form button').isEnabled());
    await page.locator('#voucherToastClose').click();
    check('voucher click, Enter and rejected code use exactly three trusted API requests', fixture.calls.filter(call => call.path === '/api/public/vouchers/redeem').length === 3);

    await author.evaluate(async () => {
      await fetch('https://blocked.example.invalid/fetch').catch(() => {});
      await new Promise(resolve => {const image = new Image(); image.onload = image.onerror = resolve; image.src = 'https://blocked.example.invalid/image.png'; document.body.append(image);});
    });
    check('author network requests are rejected before interception', fixture.external.length === 0);
    await author.evaluate(() => {location.href = 'https://blocked.example.invalid/navigation?value=FICTIONAL';}).catch(() => {});
    await page.waitForTimeout(150);
    check('trusted wrapper CSP blocks author self-navigation off origin', fixture.external.length === 0 && consoleMessages.some(message => message.includes('frame-src') && message.includes('blocked.example.invalid')));
    await page.locator('#kingsosPortalTools').click();
    check('independent standard controls remain available after bad author navigation', await page.locator('#portalMain').isVisible());
    report.fallbackGeometry = [];
    for (const [width, height] of [[320, 568], [667, 375], [390, 844]]) {
      await page.setViewportSize({width, height});
      await page.waitForTimeout(50);
      const geometry = await page.evaluate(() => ({width: innerWidth, height: innerHeight, redeemBottom: document.getElementById('redeemButton').getBoundingClientRect().bottom, overflow: getComputedStyle(document.body).overflowY, before: scrollY}));
      await page.mouse.wheel(0, 2000);
      await page.waitForTimeout(80);
      geometry.after = await page.evaluate(() => scrollY);
      check('fallback controls remain reachable at ' + width + 'x' + height, geometry.redeemBottom <= height + 1 || geometry.after > geometry.before, geometry);
      report.fallbackGeometry.push(geometry);
      await page.screenshot({path: path.join(out, 'trusted-fallback-' + width + '.png')});
    }
    check('author never mutated trusted parent DOM', await page.locator('body').getAttribute('data-pwned') === null);
    check('no JS page errors or missing local assets', fixture.errors.length === 0 && fixture.missing.length === 0, {errors: fixture.errors, missing: fixture.missing});
    check('native voucher submission is not attempted', !consoleMessages.some(message => message.includes('Blocked form submission')));
    const broken = await portalFixture(browser, 'lite');
    try {
      broken.settings.portal_theme = 'custom-code';
      const missingBinding = {...design, js: design.js + ';document.querySelector("[data-kingsos-action=rates]").remove();'};
      await broken.page.route('http://portal.test/portal-code-preview', route => route.fulfill({contentType: 'text/html', headers: {'content-security-policy': relayPolicy}, body: fs.readFileSync(path.join(publicDir, 'portal-code-preview.html'), 'utf8')}));
      await broken.page.route('http://portal.test/api/public/portal-design', route => route.fulfill({contentType: 'application/json', body: JSON.stringify({design: missingBinding})}));
      await broken.page.route('http://portal.test/', route => route.fulfill({contentType: 'text/html', headers: {'content-security-policy': parentPolicy}, body: createPortalAssets(publicDir).render(fs.readFileSync(path.join(publicDir, 'portal.html'), 'utf8'), 'custom-code')}));
      await broken.page.reload({waitUntil: 'networkidle'});
      await broken.page.locator('body.portal-custom-fallback').waitFor();
      check('runtime missing binding automatically reveals standard controls without actions', await broken.page.locator('#portalMain').isVisible() && /missing WiFi controls/.test(await broken.page.locator('#portalNotice').innerText()) && !broken.calls.some(call => call.method === 'POST') && broken.errors.length === 0);
    } finally {
      await broken.context.close();
    }
    report.consoleMessages = consoleMessages;
  } catch (error) {
    report.error = error.message;
    check('runtime fixture completed', false, {error: error.message});
    if (fixture) await fixture.page.screenshot({path: path.join(out, 'failure.png'), fullPage: true}).catch(() => {});
  } finally {
    if (fixture) await fixture.context.close();
    await browser.close();
    report.pass = report.failures.length === 0;
    fs.writeFileSync(path.join(out, 'runtime-report.json'), JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify({pass: report.pass, mode: report.mode, checks: report.checks.length, failures: report.failures, error: report.error || null, output: out}));
  return report;
}

if (require.main === module) run().then(report => {if (!report.pass) process.exitCode = 1;}).catch(error => {console.error(error); process.exitCode = 1;});
module.exports = {run};
