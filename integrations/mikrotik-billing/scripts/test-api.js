'use strict';
/**
 * API test suite — zero dependencies. Boots the server on a throwaway
 * database and exercises auth, roles, billing, users, SMS, gateway, and
 * the customer portal.
 *
 * Run:  npm test
 */
const { spawn } = require('child_process');
const crypto = require('crypto');
const http = require('http');
const fs   = require('fs');
const os   = require('os');
const path = require('path');
const vm   = require('vm');
const { DatabaseSync } = require('node:sqlite');

const PORT = 3600 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const PAYMONGO_MOCK_PORT = PORT + 1000;
const PAYMONGO_MOCK_ORIGIN = `http://127.0.0.1:${PAYMONGO_MOCK_PORT}`;
const SMS_GATEWAY_MOCK_PORT = PORT + 2000;
const SMS_GATEWAY_MOCK_ORIGIN = `http://127.0.0.1:${SMS_GATEWAY_MOCK_PORT}`;
const ROUTER_MOCK_PORT = PORT + 3000;
const KITIFI_MOCK_PORT = PORT + 4000;
const KITIFI_MOCK_ORIGIN = `http://127.0.0.1:${KITIFI_MOCK_PORT}/admin`;
const tmp  = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-test-'));
const TEST_DATA_KEY_PATH = path.join(tmp, 'data-encryption-key');
process.env.DATA_ENCRYPTION_KEY_PATH = TEST_DATA_KEY_PATH;
const TEST_XENDIT_TOKEN = 'test-xendit-callback-token';
const TEST_PAYMONGO_SECRET = 'whsk_test_webhook_secret';
const TEST_SMS_SECRET = 'test-sms-webhook-secret';
const EMPLOYEE_APP_VERSION = '67';

let passed = 0, failed = 0;
const failures = [];

function createPaymongoMock() {
  let seq = 0;
  let checkoutSeq = 0;
  const requests = [];
  const intents = new Map();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) {}
      requests.push({ method: req.method, url: req.url, body, idempotency: req.headers['idempotency-key'] || null });
      const send = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'POST' && req.url === '/v1/payment_intents') {
        const id = 'pi_mock' + (++seq);
        const attrs = body.data?.attributes || {};
        intents.set(id, { amount: attrs.amount, currency: attrs.currency || 'PHP', status: 'awaiting_next_action' });
        return send(200, { data: { id, type: 'payment_intent', attributes: {
          amount: attrs.amount, currency: attrs.currency || 'PHP', status: 'awaiting_payment_method', client_key: 'pi_client_mock_secret',
        } } });
      }
      if (req.method === 'POST' && req.url === '/v1/payment_methods') {
        const attrs = body.data?.attributes || {};
        return send(200, { data: { id: 'pm_mock' + seq, type: 'payment_method', attributes: attrs } });
      }
      const attach = String(req.url || '').match(/^\/v1\/payment_intents\/(pi_[A-Za-z0-9]+)\/attach$/);
      if (req.method === 'POST' && attach) {
        const state = intents.get(attach[1]) || { amount: 100, currency: 'PHP', status: 'awaiting_next_action' };
        return send(200, { data: { id: attach[1], type: 'payment_intent', attributes: {
          ...state, next_action: { type: 'display_qr', code: { image_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' } },
        } } });
      }
      const getIntent = String(req.url || '').match(/^\/v1\/payment_intents\/(pi_[A-Za-z0-9]+)$/);
      if (req.method === 'GET' && getIntent) {
        const state = intents.get(getIntent[1]);
        return state
          ? send(200, { data: { id: getIntent[1], type: 'payment_intent', attributes: state } })
          : send(404, { errors: [{ detail: 'not found' }] });
      }
      const cancelIntent = String(req.url || '').match(/^\/v1\/payment_intents\/(pi_[A-Za-z0-9]+)\/cancel$/);
      if (req.method === 'POST' && cancelIntent) {
        const state = intents.get(cancelIntent[1]);
        if (state) state.status = 'cancelled';
        return send(200, { data: { id: cancelIntent[1], type: 'payment_intent', attributes: state || { status: 'cancelled' } } });
      }
      if (req.method === 'GET' && req.url === '/v1/checkout_sessions/cs_paidpoll')
        return send(200, { data: { id: 'cs_paidpoll', type: 'checkout_session', attributes: {
          status: 'active', payments: [{ id: 'pay_poll', type: 'payment', attributes: {
            status: 'paid', amount: 10000, currency: 'PHP', source: { type: 'qrph' },
          } }],
        } } });
      if (req.method === 'GET' && req.url === '/v1/checkout_sessions/cs_obsolete')
        return send(200, { data: { id: 'cs_obsolete', type: 'checkout_session', attributes: { status: 'active', payments: [] } } });
      if (req.method === 'GET' && req.url === '/v1/links/link_gone')
        return send(410, { errors: [{ detail: 'gone' }] });
      if (req.method === 'GET' && req.url === '/v1/links/link_paidtopup')
        return send(200, { data: { id: 'link_paidtopup', type: 'link', attributes: {
          status: 'paid', amount: 10000, currency: 'PHP', source: { type: 'gcash' },
        } } });
      if (req.method === 'POST' && req.url === '/v2/checkout_sessions') {
        const id = 'cs_mock' + (++checkoutSeq);
        const attrs = body.data?.attributes || {};
        return send(200, { data: { id, type: 'checkout_session', attributes: {
          ...attrs, checkout_url: 'https://checkout.test/' + id,
        } } });
      }
      if (req.method === 'POST' && /^\/v1\/checkout_sessions\/cs_[A-Za-z0-9]+\/expire$/.test(String(req.url || '')))
        return send(200, { data: { type: 'checkout_session', attributes: { status: 'expired' } } });
      return send(404, { errors: [{ detail: 'mock route not found' }] });
    });
  });
  return { server, requests, intents };
}

function createSmsGatewayMock() {
  const state = { mode: 'ok', partialEvent: null, seq: 0, webhooks: [], requests: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) {}
      state.requests.push({
        method: req.method,
        url: req.url,
        body,
        authorization: req.headers.authorization || '',
        accept: req.headers.accept || '',
      });
      const send = (status, payload) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      const collection = '/api/3rdparty/v1/webhooks';
      if (req.method === 'GET' && req.url === collection) {
        if (state.mode === 'list502') return send(502, { message: 'mock origin unavailable' });
        if (state.mode === 'hang') {
          setTimeout(() => send(200, { data: state.webhooks }), 5000);
          return;
        }
        return send(200, { data: state.webhooks });
      }
      if (req.method === 'POST' && req.url === collection) {
        if (state.partialEvent === body.event) return send(502, { message: 'mock event rejected' });
        const webhook = { id: 'wh_mock_' + (++state.seq), url: body.url, event: body.event };
        state.webhooks.push(webhook);
        return send(201, webhook);
      }
      const match = String(req.url || '').match(/^\/api\/3rdparty\/v1\/webhooks\/([^/]+)$/);
      if (req.method === 'DELETE' && match) {
        const index = state.webhooks.findIndex(w => w.id === decodeURIComponent(match[1]));
        if (index >= 0) state.webhooks.splice(index, 1);
        return send(200, { ok: true });
      }
      return send(404, { message: 'mock route not found' });
    });
  });
  return { server, state };
}

function createRouterRestMock() {
  const state = { secrets: [], active: [], requests: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) {}
      state.requests.push({ method: req.method, url: req.url, body });
      const send = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && req.url === '/rest/ppp/secret') return send(200, state.secrets);
      if (req.method === 'GET' && req.url === '/rest/ppp/active') return send(200, state.active);
      if (req.method === 'PUT' && req.url === '/rest/ppp/secret') {
        const row = { '.id': '*AUTO' + (state.secrets.length + 1), ...body };
        state.secrets.push(row);
        return send(201, row);
      }
      const secretMatch = String(req.url || '').match(/^\/rest\/ppp\/secret\/(.+)$/);
      if (req.method === 'PATCH' && secretMatch) {
        const id = decodeURIComponent(secretMatch[1]);
        const row = state.secrets.find(item => item['.id'] === id);
        if (!row) return send(404, { detail: 'secret not found' });
        Object.assign(row, body);
        return send(200, row);
      }
      const activeMatch = String(req.url || '').match(/^\/rest\/ppp\/active\/(.+)$/);
      if (req.method === 'DELETE' && activeMatch) {
        const id = decodeURIComponent(activeMatch[1]);
        state.active = state.active.filter(item => item['.id'] !== id);
        return send(204, {});
      }
      return send(404, { detail: 'mock RouterOS route not found' });
    });
  });
  return { server, state };
}

function createKitifiMock() {
  const state = { currentSales: 920, totalSales: 5920, activeUsers: 0, seenEpoch: null, failReset: false, resetRequests: [], gridRequests: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const send = (status, payload, headers = {}) => {
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'POST' && req.url === '/admin/api/login') {
        let body = {}; try { body = JSON.parse(raw || '{}'); } catch (_) {}
        if (body.username !== 'kitifi-test' || body.password !== 'kitifi-pass') return send(401, { status: false });
        return send(200, { status: true }, { 'Set-Cookie': 'kitifi_session=test; Path=/; HttpOnly' });
      }
      if (req.method === 'POST' && req.url === '/admin/api/pages/home.php') {
        if ((req.headers['content-type'] || '').includes('application/json')) {
          let body = {}; try { body = JSON.parse(raw || '{}'); } catch (_) {}
          state.resetRequests.push(body);
          if (state.failReset) return send(502, { status: false, message: 'mock Kitifi reset outage' });
          if (body.action !== 'resetsalespervendo' || +body.id !== 77) return send(400, { status: false, message: 'bad reset payload' });
          state.currentSales = 0;
          return send(200, { status: true, message: 'sales reset' });
        }
        state.gridRequests++;
        const row = { row_id: 77, name: 'Vendo Split', server: 'vendo-test', ip: '192.0.2.89', mac: 'AA:BB:CC:12:34:56',
          location: 'South Test Depot', latitude: '7.80', longitude: '122.75', total_sales_value: state.totalSales,
          current_sales_value: state.currentSales, active_user_value: state.activeUsers,
          last_seen_value: state.seenEpoch == null ? Math.floor(Date.now() / 1000) : state.seenEpoch, latency_value: 4 };
        return send(200, { data: [row], iTotalRecords: 1, recordsTotal: 1 });
      }
      return send(404, { status: false, message: 'mock Kitifi route not found' });
    });
  });
  return { server, state };
}

function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; failures.push(name + (detail ? ` — ${detail}` : '')); console.log('  ✗ ' + name + (detail ? `  (${detail})` : '')); }
}

// Cookie-jar fetch
function jar() {
  let cookie = '';
  return async (pathname, opts = {}) => {
    const headers = { 'Content-Type': 'application/json', 'X-Employee-App-Version': EMPLOYEE_APP_VERSION, ...(opts.headers || {}) };
    if (cookie) headers.Cookie = cookie;
    const r = await fetch(BASE + pathname, { ...opts, headers });
    const setC = r.headers.get('set-cookie');
    if (setC) cookie = setC.split(';')[0];
    let body = null;
    try { body = await r.json(); } catch (_) {}
    return { status: r.status, body, headers: r.headers };
  };
}

async function waitForServer(proc, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (proc.exitCode !== null) throw new Error('Server exited early with code ' + proc.exitCode);
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return;
    } catch (_) {}
    await new Promise(res => setTimeout(res, 300));
  }
  throw new Error('Server did not start within ' + timeoutMs + 'ms');
}

async function main() {
  console.log(`Starting server on :${PORT} (db: ${tmp})`);
  const paymongoMock = createPaymongoMock();
  const smsGatewayMock = createSmsGatewayMock();
  const routerMock = createRouterRestMock();
  const kitifiMock = createKitifiMock();
  await new Promise((resolve, reject) => {
    paymongoMock.server.once('error', reject);
    paymongoMock.server.listen(PAYMONGO_MOCK_PORT, '127.0.0.1', resolve);
  });
  await new Promise((resolve, reject) => {
    smsGatewayMock.server.once('error', reject);
    smsGatewayMock.server.listen(SMS_GATEWAY_MOCK_PORT, '127.0.0.1', resolve);
  });
  await new Promise((resolve, reject) => {
    routerMock.server.once('error', reject);
    routerMock.server.listen(ROUTER_MOCK_PORT, '127.0.0.1', resolve);
  });
  await new Promise((resolve, reject) => {
    kitifiMock.server.once('error', reject);
    kitifiMock.server.listen(KITIFI_MOCK_PORT, '127.0.0.1', resolve);
  });
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_PATH: path.join(tmp, 'test.db'),
      BACKUP_DIR: path.join(tmp, 'backups'),
      UPLOADS_DIR: path.join(tmp, 'uploads'),
      BACKUP_COPY_DIR: '',
      BACKUP_COPY_DIRS: '',
      XENDIT_API_KEY: '',
      XENDIT_CALLBACK_TOKEN: '',
      PAYMONGO_SECRET_KEY: '',
      PAYMONGO_WEBHOOK_SECRET: '',
      PAYMONGO_API_ORIGIN: PAYMONGO_MOCK_ORIGIN,
      APP_URL: 'https://billing.test',
      SMS_GATEWAY_URL: '',
      SMS_GATEWAY_USER: '',
      SMS_GATEWAY_PASS: '',
      SMS_GW_WEBHOOK_SECRET: '',
      SMS_GATEWAY_TIMEOUT_MS: '1000',
      DISABLE_SMS_WEBHOOK_AUTOREGISTER: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  proc.stdout.on('data', d => serverLog += d);
  proc.stderr.on('data', d => serverLog += d);

  try {
    await waitForServer(proc);

    console.log('\nFirst-run setup:');
    const setupHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'setup.html'), 'utf8');
    check('SMS onboarding uses the supported self-hosted sms-gate.app settings',
      /sms-gate\.app/.test(setupHtml) && ['SMS_GATEWAY_URL','SMS_GATEWAY_USER','SMS_GATEWAY_PASS','SMS_GW_WEBHOOK_SECRET'].every(k => setupHtml.includes(k)));
    check('SMS onboarding contains no retired httpSMS credentials or service copy',
      !/HTTPSMS_|httpsms\.com|httpSMS/i.test(setupHtml));
    check('SMS onboarding masks the gateway password and webhook signing key',
      /id="s_pass" type="password"/.test(setupHtml) && /id="s_wh" type="password"/.test(setupHtml));
    const smsLibSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sms.js'), 'utf8');
    check('billing reminder dedupe includes provider-confirmed delivery status',
      /status IN \('sent','delivered'\)/.test(smsLibSource));
    const employeeHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'employee.html'), 'utf8');
    const activationSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'client-activation.js'), 'utf8');
    const clientAdminHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const activationSwSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
    check('new subscriber form requires an employee activation handoff',
      /Select the employee who will receive and activate this PPPoE account/.test(clientAdminHtml));
    check('Employee App renders scoped PPPoE activation work without offline credential caching',
      /api\('\/activation-tasks'\)/.test(employeeHtml)
      && /function activationCards\(tasks\)/.test(employeeHtml)
      && /function activationComplete\(id\)/.test(employeeHtml)
      && !/READ_THROUGH[^;]*activation-tasks/.test(activationSwSource));
    check('activation workflow stores no duplicate PPPoE password column',
      /CREATE TABLE IF NOT EXISTS client_activation_tasks/.test(activationSource)
      && !/client_activation_tasks[\s\S]{0,500}pppoe_password\s+TEXT/.test(activationSource));
    const fiberLoginHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'fiber-login.html'), 'utf8');
    check('Fiber Plant has a dedicated focused login and access link',
      /id="login-form"/.test(fiberLoginHtml)
      && /\/api\/auth\/fiber-login/.test(fiberLoginHtml)
      && /\/admin\?page=fiber&fiber_portal=1/.test(fiberLoginHtml)
      && /Fiber Plant Team/.test(fiberLoginHtml));
    const fiberLoginPage = await fetch(BASE + '/fiber-plant');
    check('dedicated Fiber Plant access link is public and not cached', fiberLoginPage.status === 200
      && /no-store/i.test(fiberLoginPage.headers.get('cache-control') || '')
      && /Fiber Plant sign in/.test(await fiberLoginPage.text()));
    const fiberAdminHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    check('focused Fiber portal displays only Pole Survey and Schematic work areas',
      /id="fiber-main-tabs"/.test(fiberAdminHtml)
      && /const allowed = new Set\(\['#fiber-tab-poles', '#fiber-tab-schematic'\]\)/.test(fiberAdminHtml)
      && /configureFiberPortalView\(\)/.test(fiberAdminHtml)
      && /Fiber Plant — Pole Survey & Schematic/.test(fiberAdminHtml)
      && /html\.fiber-portal-mode #fiber-ledger-toolbar \{ display: none !important; \}/.test(fiberAdminHtml)
      && /html\.fiber-portal-mode #sidebar,[\s\S]{0,180}display: none !important/.test(fiberAdminHtml)
      && /#pole-survey-map \{ min-height:360px !important; height:60vh !important; \}/.test(fiberAdminHtml));
    check('Fiber schematic uses one compact icon toolbar with overlay tools',
      /class="sch-workspace"/.test(fiberAdminHtml)
      && /class="sch-toolbar-main"/.test(fiberAdminHtml)
      && /class="sch-toolbar-secondary"/.test(fiberAdminHtml)
      && /class="sch-primary-actions" aria-label="Schematic file actions"/.test(fiberAdminHtml)
      && /class="sch-view-actions" aria-label="Schematic canvas actions"/.test(fiberAdminHtml)
      && /#fiber-tab-schematic \.sch-workspace > \* \{ min-width:0; width:100%; \}/.test(fiberAdminHtml)
      && /grid-template-columns:minmax\(220px,430px\) minmax\(120px,1fr\) auto/.test(fiberAdminHtml)
      && /#fiber-tab-schematic \.sch-toolbar-secondary \{[\s\S]{0,180}grid-template-columns:minmax\(0,1fr\) auto/.test(fiberAdminHtml)
      && /#fiber-tab-schematic \.sch-toolbar-main \{ grid-template-columns:1fr; gap:6px; \}/.test(fiberAdminHtml)
      && /class="btn btn-sm btn-success sch-icon-btn"/.test(fiberAdminHtml)
      && /class="sch-tools-popover"/.test(fiberAdminHtml)
      && /class="btn btn-sm btn-outline-warning sch-device-btn"/.test(fiberAdminHtml)
      && /id="sch-empty-hint" class="sch-empty-hint"/.test(fiberAdminHtml)
      && /showLoss: true/.test(fiberAdminHtml)
      && !/id="sch-loss-panel"/.test(fiberAdminHtml)
      && !/id="sch-loss-toggle"/.test(fiberAdminHtml)
      && /function schNodePower\(g, nd\)/.test(fiberAdminHtml)
      && /left\.textContent = `\$\{tap\}% \$\{tapPower == null \? '—' : tapPower\.toFixed\(1\)\}`/.test(fiberAdminHtml)
      && /right\.textContent = `\$\{through\}% \$\{throughPower == null \? '—' : throughPower\.toFixed\(1\)\}`/.test(fiberAdminHtml)
      && /reading = 'NO SIGNAL'/.test(fiberAdminHtml)
      && /id="sch-mode-help"/.test(fiberAdminHtml)
      && /#sch-canvas-wrap \{ height: 58vh; min-height: 390px; width: 100%; \}/.test(fiberAdminHtml));
    check('schematic canvas supports mouse pan, wheel zoom and keyboard navigation',
      /id="sch-canvas-wrap" tabindex="0"/.test(fiberAdminHtml)
      && /wrap\.addEventListener\('wheel'/.test(fiberAdminHtml)
      && /Math\.exp\(-delta \* 0\.0018\)/.test(fiberAdminHtml)
      && /SCH\.pan = \{ clientX: ev\.clientX/.test(fiberAdminHtml)
      && /\['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'\]/.test(fiberAdminHtml)
      && /function schPan\(dx, dy\)/.test(fiberAdminHtml)
      && /ev\.key === '0'[\s\S]{0,80}schZoomFit\(\)/.test(fiberAdminHtml));
    check('schematic equipment double-click opens the complete value and connection editor',
      /id="schEditModal"/.test(fiberAdminHtml)
      && /dblclick[\s\S]{0,120}schEditNode\(nd\.id\)/.test(fiberAdminHtml)
      && /id="sch-edit-ratio"/.test(fiberAdminHtml)
      && /id="sch-edit-upstream"/.test(fiberAdminHtml)
      && /id="sch-edit-length"/.test(fiberAdminHtml)
      && /id="sch-edit-tube"/.test(fiberAdminHtml)
      && /id="sch-edit-core"/.test(fiberAdminHtml)
      && /function schWouldCreateCycle\(/.test(fiberAdminHtml)
      && /Equipment and connection updated/.test(fiberAdminHtml));
    check('schematic FBT and PLC equipment expose only their matching split controls',
      /if \(type === 'fbt'\) return \{ ratio: '2', stype: 'fbt', tap: '10' \}/.test(fiberAdminHtml)
      && /n\.type === 'fbt' \? `<div class="sch-edit-section">[\s\S]{0,500}FBT split ratio/.test(fiberAdminHtml)
      && /\(n\.type === 'splitter' \|\| n\.type === 'nap' \|\| n\.type === 'lcp'\) \? `<div class="sch-edit-section">[\s\S]{0,500}PLC split ratio/.test(fiberAdminHtml)
      && /n\.stype = 'fbt'; n\.ratio = '2'; n\.tap = String/.test(fiberAdminHtml)
      && /n\.stype = 'plc'; n\.ratio = String/.test(fiberAdminHtml)
      && /type === 'fbt' && FBT_TAPS\.includes\(\+a\.capacity\)/.test(fiberAdminHtml));
    check('schematic requires an explicit FBT tap or through output when connecting',
      /id="schFbtPortModal"/.test(fiberAdminHtml)
      && /function schPromptFbtPort\(fromId, toId\)/.test(fiberAdminHtml)
      && /Choose \$\{tap\}\/\$\{through\} FBT output/.test(fiberAdminHtml)
      && /schChooseFbtPort\('tap'\)/.test(fiberAdminHtml)
      && /schChooseFbtPort\('through'\)/.test(fiberAdminHtml)
      && /function schFbtPortUsed\(fromId, port, excludeLinkId\)/.test(fiberAdminHtml)
      && /id="sch-edit-fbt-port-field"/.test(fiberAdminHtml)
      && /Choose the FBT tap or through output/.test(fiberAdminHtml)
      && /source && source\.type === 'fbt'\) schPromptFbtPort/.test(fiberAdminHtml));
    check('schematic draws FBT as a circular live-power coupler with separate output branches',
      /fbt:\s+\{ t:'FBT',[\s\S]{0,100}shape:'fbt'/.test(fiberAdminHtml)
      && /function schFbtOutputAnchor\(nd, port, direction\)/.test(fiberAdminHtml)
      && /a\.type === 'fbt' \? schFbtOutputAnchor/.test(fiberAdminHtml)
      && /FBT coupler symbol: circular body/.test(fiberAdminHtml)
      && /ratio\.textContent = `\$\{tap\}\/\$\{through\}`/.test(fiberAdminHtml)
      && /`IN \$\{nd\._rx\.toFixed\(1\)\} dBm`/.test(fiberAdminHtml)
      && /\$\{pct\}% \$\{port === 'through' \? 'THRU' : 'TAP'\}/.test(fiberAdminHtml));
    check('schematic uses circular field symbols and provides a separate FOA-symbol export',
      /renderStyle: 'circle'/.test(fiberAdminHtml)
      && /function schRenderCircleNode\(g, nd, d, hl\)/.test(fiberAdminHtml)
      && /function schRenderFoaNode\(g, nd, d, hl\)/.test(fiberAdminHtml)
      && /else if \(SCH\.renderStyle === 'foa'\)[\s\S]{0,90}schRenderFoaNode\(g, nd, d, hl\)/.test(fiberAdminHtml)
      && /else if \(SCH\.renderStyle === 'circle'\)/.test(fiberAdminHtml)
      && /onclick="schExportFoa\(\)"/.test(fiberAdminHtml)
      && /async function schExportFoa\(\)/.test(fiberAdminHtml)
      && /const pages = schBuildFoaReportPages\(\)/.test(fiberAdminHtml)
      && /FOA SYMBOL REPORT/.test(fiberAdminHtml));
    check('FOA export renders a distinct functional symbol for every equipment class',
      /nd\.type === 'olt' \|\| nd\.type === 'onu'/.test(fiberAdminHtml)
      && /nd\.type === 'splitter'/.test(fiberAdminHtml)
      && /nd\.type === 'fbt'/.test(fiberAdminHtml)
      && /nd\.type === 'nap'/.test(fiberAdminHtml)
      && /nd\.type === 'lcp'/.test(fiberAdminHtml)
      && /nd\.type === 'closure'/.test(fiberAdminHtml)
      && /nd\.type === 'pole'/.test(fiberAdminHtml)
      && /PLC fan-out/.test(fiberAdminHtml)
      && /Asymmetric fused-biconical-taper coupler/.test(fiberAdminHtml)
      && /conventional crossed-splice mark/.test(fiberAdminHtml)
      && /foaStyle \? '#a33d28'/.test(fiberAdminHtml)
      && /if \(!circleStyle && !foaStyle\) pathAttrs\['marker-end'\]/.test(fiberAdminHtml));
    check('FOA report auto-arranges and paginates the saved topology without changing it',
      /function schFoaPageSets\(maxTerminals\)/.test(fiberAdminHtml)
      && /schFoaPageSets\(8\)/.test(fiberAdminHtml)
      && /i \+= maxTerminals/.test(fiberAdminHtml)
      && /function schBuildFoaReportPages\(\)/.test(fiberAdminHtml)
      && /schHorizontalLayout\(\);[\s\S]{0,80}schRender\(\);[\s\S]{0,80}schSerialize\(\)/.test(fiberAdminHtml)
      && /SCH\.nodes = original\.nodes; SCH\.links = original\.links/.test(fiberAdminHtml)
      && /FTTH OPTICAL DISTRIBUTION SINGLE-LINE DIAGRAM/.test(fiberAdminHtml)
      && /class="symbol-key"/.test(fiberAdminHtml)
      && /automatically arranged left-to-right/.test(fiberAdminHtml)
      && /if \(SCH\.showLoss && lk\._loss != null && !foaStyle\)/.test(fiberAdminHtml));
    check('FOA single-line report follows OLT to fiber, splitter and ONT notation',
      /const parts = \['F'\]/.test(fiberAdminHtml)
      && /parts\.push\(\+lk\.splices === 1 \? 'S'/.test(fiberAdminHtml)
      && /parts\.push\(\+lk\.conns === 1 \? 'C'/.test(fiberAdminHtml)
      && /F = fiber · S = splice · C = connection · X = splitter ratio/.test(fiberAdminHtml)
      && /fill:'#22c55e'/.test(fiberAdminHtml)
      && /fill:'#e31b23'/.test(fiberAdminHtml)
      && /review the layout, then print/.test(fiberAdminHtml));
    check('FOA symbols expose visible ports on the same anchors used by every connection',
      /const port = \(x, y\) => g\.appendChild\(svgEl\('circle'/.test(fiberAdminHtml)
      && /if \(nd\.type === 'olt'\) \{ line\(nd\.w - 5, cy, nd\.w, cy\); port\(nd\.w, cy\); \}/.test(fiberAdminHtml)
      && /line\(0, cy, 8, cy\);[\s\S]{0,300}port\(0, cy\); port\(nd\.w, cy\)/.test(fiberAdminHtml)
      && /const tapY = nd\.h \* \.34, throughY = nd\.h \* \.68/.test(fiberAdminHtml)
      && /line\(circleX\(tapY\), tapY, nd\.w, tapY\)/.test(fiberAdminHtml)
      && /port\(0, cy\); port\(nd\.w, tapY\); port\(nd\.w, throughY\)/.test(fiberAdminHtml)
      && /line\(0, cy, 13, cy\); line\(nd\.w - 13, cy, nd\.w, cy\)/.test(fiberAdminHtml));
    check('circular schematic connections use direct curved branches without engineering arrows',
      /function schCircleLinkGeom\(a, b, link\)/.test(fiberAdminHtml)
      && /circleStyle \? schCircleLinkGeom\(a, b, lk\) : schLinkGeom\(a, b, lk\)/.test(fiberAdminHtml)
      && /C\$\{p1\[0\]\},\$\{midY\}/.test(fiberAdminHtml)
      && /if \(!circleStyle && !foaStyle\) pathAttrs\['marker-end'\]/.test(fiberAdminHtml)
      && /startAngle = Math\.PI \* \(\.78 - fraction \* \.56\)/.test(fiberAdminHtml)
      && /schTreeLayout\(\);\s+\/\/ circle canvas reads naturally/.test(fiberAdminHtml));
    check('schematic circles and FOA symbols display equipment input and output power',
      /function schNodePowerValues\(nd\)/.test(fiberAdminHtml)
      && /return \{ input:\+nd\._rx \+ loss, output:\+nd\._rx \}/.test(fiberAdminHtml)
      && /`IN \$\{schPowerText\(power\.input\)\}`/.test(fiberAdminHtml)
      && /`OUT \$\{schPowerText\(power\.output\)\}`/.test(fiberAdminHtml)
      && /Input power \$\{schPowerText\(power\.input\)\}; output power/.test(fiberAdminHtml)
      && /OLT transmit\/output power/.test(fiberAdminHtml));
    check('schematic NAP uses selectable PLC ratios and PLC insertion loss',
      /if \(type === 'splitter' \|\| type === 'nap'\) return \{ ratio: '8', stype: 'plc' \}/.test(fiberAdminHtml)
      && /function schIsSplitter\(t\) \{ return t === 'splitter' \|\| t === 'nap' \|\| t === 'lcp' \|\| t === 'fbt'; \}/.test(fiberAdminHtml)
      && /else if \(n\.type === 'splitter' \|\| n\.type === 'nap' \|\| n\.type === 'lcp'\)/.test(fiberAdminHtml)
      && /tt\.textContent = nd\.type === 'nap' \? `NAP · PLC 1:\$\{nd\.ratio \|\| '8'\}`/.test(fiberAdminHtml));
    check('schematic uses compact functional equipment symbols without a numbered NAP port comb',
      /class="foa-device-symbol"/.test(fiberAdminHtml)
      && /function schAppendEquipmentSymbol\(g, type, x, y, size, color\)/.test(fiberAdminHtml)
      && /type === 'nap'[\s\S]{0,260}M6 12h5m0 0 6-5/.test(fiberAdminHtml)
      && !/no\.textContent = String\(first \+ i\)/.test(fiberAdminHtml)
      && !/x2:nd\.w \+ 28/.test(fiberAdminHtml));
    check('new schematics use an in-page save form supported by mobile browsers',
      /id="schNameModal"/.test(fiberAdminHtml)
      && /onsubmit="schSaveAsSubmit\(event\)"/.test(fiberAdminHtml)
      && /function schSaveAsSubmit\(event\)/.test(fiberAdminHtml)
      && !/prompt\('Name this schematic:'/.test(fiberAdminHtml));
    check('schematic print uses a branded engineering header and footer title block',
      /async function schExport\(kind\)/.test(fiberAdminHtml)
      && /ELECTRICAL UTILITY POLE AND FIBER OPTIC CABLE/.test(fiberAdminHtml)
      && /exportStyle === 'foa' \? 'FOA SYMBOL REPORT' : 'SCHEMATIC DIAGRAM'/.test(fiberAdminHtml)
      && /\$\{esc\(designName\.toUpperCase\(\)\)\}/.test(fiberAdminHtml)
      && /class="sheet-header"/.test(fiberAdminHtml)
      && /class="sheet-footer"/.test(fiberAdminHtml)
      && /class="footer-meta"/.test(fiberAdminHtml)
      && /FTTH SCHEMATIC DIAGRAM/.test(fiberAdminHtml)
      && /NOT TO SCALE/.test(fiberAdminHtml)
      && /Allow pop-ups to print this schematic/.test(fiberAdminHtml));
    check('schematic omits the retired 32-port auto-create shortcut but keeps manual arrangement',
      !/function schDistributionTemplate\(\)/.test(fiberAdminHtml)
      && !/onclick="schDistributionTemplate\(\)"/.test(fiberAdminHtml)
      && !/32-port FTTH distribution/i.test(fiberAdminHtml)
      && /function schHorizontalLayout\(\)/.test(fiberAdminHtml)
      && /function schAutoArrangeHorizontal\(\)/.test(fiberAdminHtml)
      && /onclick="schAutoArrangeHorizontal\(\)"[^>]+title="Arrange left-to-right"/.test(fiberAdminHtml)
      && /left: \[nd\.x, nd\.y \+ h \/ 2\], right: \[nd\.x \+ nd\.w, nd\.y \+ h \/ 2\]/.test(fiberAdminHtml));
    const wholeReportStart = fiberAdminHtml.indexOf('async function schPrintDistributionReport()');
    const wholeReportEnd = fiberAdminHtml.indexOf('// ── live optical-power', wholeReportStart);
    const wholeReportSource = wholeReportStart >= 0 && wholeReportEnd > wholeReportStart
      ? fiberAdminHtml.slice(wholeReportStart, wholeReportEnd) : '';
    check('schematic retains the original editor tools and prints the whole selected design',
      /onclick="schAutoBuild\(\)"/.test(fiberAdminHtml)
      && /onclick="schSave\(\)"/.test(fiberAdminHtml)
      && /onclick="schAdd\('olt'\)"/.test(fiberAdminHtml)
      && /onclick="schAdd\('splitter'\)"/.test(fiberAdminHtml)
      && /onclick="schAdd\('fbt'\)"/.test(fiberAdminHtml)
      && /onclick="schAdd\('nap'\)"/.test(fiberAdminHtml)
      && /onclick="schAutoArrange\(\)"/.test(fiberAdminHtml)
      && /onclick="schExport\('pdf'\)"/.test(fiberAdminHtml)
      && /onclick="schExport\('png'\)"/.test(fiberAdminHtml)
      && /onclick="schExport\('svg'\)"/.test(fiberAdminHtml)
      && /onclick="schPrintDistributionReport\(\)"/.test(fiberAdminHtml)
      && /Whole schematic report/.test(fiberAdminHtml)
      && /const \{ svg \} = schSerialize\(\);/.test(wholeReportSource)
      && /FTTH COMPLETE SCHEMATIC DIAGRAM/.test(wholeReportSource)
      && /COMPLETE SELECTED SCHEMATIC/.test(wholeReportSource)
      && /all selected-design nodes and links included/.test(wholeReportSource)
      && /FIT TO SHEET/.test(wholeReportSource)
      && /SCH\.links\.length/.test(wholeReportSource)
      && !/n\.type === ['"]nap['"]/.test(wholeReportSource)
      && !/n\.type === ['"]lcp['"]/.test(wholeReportSource)
      && !/n\.type === ['"]splitter['"]/.test(wholeReportSource));
    check('logical schematic excludes pole equipment without breaking old saved diagrams',
      !/schAdd\('pole'\)/.test(fiberAdminHtml)
      && !/SCH_ASSET_TYPE = \{[^}]*pole:'pole'/.test(fiberAdminHtml)
      && /while \(parentId != null && allById\.has\(parentId\) && !byId\.has\(parentId\)/.test(fiberAdminHtml)
      && /pole:\s+\{ t:'POLE'/.test(fiberAdminHtml));
    const fiberOfflineJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'fiber-offline.js'), 'utf8');
    const fiberSwSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
    const fiberManifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'manifest-fiber.webmanifest'), 'utf8'));
    let fiberOfflineError = null;
    try { new vm.Script(fiberOfflineJs, { filename: 'public/fiber-offline.js' }); } catch (e) { fiberOfflineError = e; }
    check('dedicated Fiber Plant app works offline and auto-syncs queued pole surveys',
      !fiberOfflineError
      && fiberManifest.start_url === '/admin?page=fiber&fiber_portal=1'
      && /indexedDB\.open\(DB_NAME, DB_VERSION\)/.test(fiberOfflineJs)
      && /survey_queue/.test(fiberOfflineJs)
      && /function fiberOfflineFlush\(\)/.test(fiberAdminHtml)
      && /window\.addEventListener\('online'/.test(fiberAdminHtml)
      && /poleSurveyRenderFallbackMap/.test(fiberAdminHtml)
      && /id="pole-connection-chip"/.test(fiberAdminHtml)
      && /function poleMobileView\(/.test(fiberAdminHtml)
      && /function poleReportAsBuilt\(/.test(fiberAdminHtml)
      && /pole-mobile-view-list/.test(fiberAdminHtml)
      && /isFiberPortal/.test(fiberSwSource),
      fiberOfflineError && fiberOfflineError.message);
    check('offline pole surveys request background sync and retain reconnect fallback',
      /registration\.sync\.register\('fiber-pole-survey-sync'\)/.test(fiberOfflineJs)
      && /event\.tag==='fiber-pole-survey-sync'/.test(fiberSwSource)
      && /async function syncFiberSurveys\(\)/.test(fiberSwSource)
      && /credentials:'same-origin'/.test(fiberSwSource)
      && /type:'fiber-sync-complete'/.test(fiberSwSource)
      && /type:'fiber-sync-auth'/.test(fiberSwSource)
      && /navigator\.serviceWorker\.addEventListener\('message'/.test(fiberAdminHtml)
      && /window\.addEventListener\('focus'/.test(fiberAdminHtml));
    check('Fiber Plant mobile package meets Chromium install icon requirements',
      fiberManifest.id === '/fiber-plant'
      && fiberManifest.prefer_related_applications === false
      && fiberManifest.icons.some(i => i.sizes === '192x192' && i.type === 'image/png')
      && fiberManifest.icons.some(i => i.sizes === '512x512' && i.type === 'image/png')
      && fs.existsSync(path.join(__dirname, '..', 'public', 'app-icon-192.png'))
      && fs.existsSync(path.join(__dirname, '..', 'public', 'app-icon-512.png'))
      && /isAndroid/.test(fs.readFileSync(path.join(__dirname, '..', 'public', 'pwa-install.js'), 'utf8')));
    check('every admin and employee pole photo forces and preserves its own GPS fix',
      /Camera captures require a new zero-cache device fix/.test(fiberAdminHtml)
      && /uploaded\?await poleExifGps\(file\).*:await poleUseLiveGps\(\)/.test(fiberAdminHtml)
      && /Photo ready with verified GPS/.test(fiberAdminHtml)
      && /FieldPhoto\.position\(15000\)/.test(employeeHtml)
      && /_fs\.photoMeta\.gps_lat/.test(employeeHtml)
      && /Retake the photo with Location enabled/.test(employeeHtml));
    check('employee Vendo collection has an accessible multi-field machine search',
      /id="vd-search"[\s\S]{0,500}role="combobox"/.test(employeeHtml)
      && /Name, ID, MAC, group, place or seller/.test(employeeHtml)
      && /function vdMachineText\(m\)/.test(employeeHtml)
      && /function vdResetSearch\(\)/.test(employeeHtml));
    check('editing a selected Vendo name clears it and submit rechecks the exact selection',
      /vdClearSelectionForSearch\(\)/.test(employeeHtml)
      && /!_vdMachine \|\| vdNorm\(input\.value\.trim\(\)\)!==vdNorm\(_vdMachine\.name\)/.test(employeeHtml));
    check('employee Vendo sales history can search and filter approval status',
      /id="vd-history-search"/.test(employeeHtml) && /id="vd-history-status"/.test(employeeHtml)
      && /function vdRenderHistory\(\)/.test(employeeHtml));
    check('Employee Vendo Run auto-loads a due-first queue without blocking on GPS',
      /async function loadVendo\(\)[^{]*\{[^}]*vrLoad\(\)/.test(employeeHtml)
      && /const VR_DUE_DAYS=14, VR_PAGE=30/.test(employeeHtml)
      && /function vrIsDue\(m\)/.test(employeeHtml));
    check('Employee Vendo Run has status filters, thumb-sized actions and bounded rendering',
      ['vr-view-due','vr-view-all','vr-view-done','vr-locate'].every(id => employeeHtml.includes(`id="${id}"`))
      && /function vrMore\(\)/.test(employeeHtml)
      && /list\.slice\(0,_vrLimit\)/.test(employeeHtml));
    let employeeScriptError = null;
    try {
      const inline = [...employeeHtml.matchAll(/^\s*<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gim)];
      for (let i = 0; i < inline.length; i++) new vm.Script(inline[i][1], { filename: `public/employee.html:inline-${i + 1}` });
    } catch (e) { employeeScriptError = e; }
    check('employee portal issue and repair detail JavaScript compiles', !employeeScriptError
      && /function jobRepairDetails\(j\)/.test(employeeHtml)
      && /data-repair-detail=/.test(employeeHtml), employeeScriptError && employeeScriptError.message);
    check('employee PWA includes a mobile-first offline Fiber Plant survey',
      ['tab-fiber','fs-photo','fs-gps','fs-parent','fs-map','fs-save','fs-municipality','fs-barangay'].every(id => employeeHtml.includes(`id="${id}"`))
      && /capture="environment"/.test(employeeHtml)
      && /async function fsExifGps\(file\)/.test(employeeHtml)
      && /municipality:fsVal\('fs-municipality'\)/.test(employeeHtml)
      && /kind:'pole-survey'/.test(employeeHtml)
      && /rec\.kind==='pole-survey'/.test(employeeHtml)
      && /function fsRenderMap\(\)/.test(employeeHtml));
    check('employee app includes a view-only Network Monitor with no control actions',
      ['tab-network','nm-summary','nm-sources','nm-devices'].every(id => employeeHtml.includes(`id="${id}"`))
      && /async function loadNetworkMonitor\(/.test(employeeHtml)
      && /id="nmseg-pppoe"/.test(employeeHtml)
      && /function nmSetView\(view\)/.test(employeeHtml)
      && /data\.pppoe_clients/.test(employeeHtml)
      && /VIEW ONLY/.test(employeeHtml)
      && !/network-monitor[^\n]{0,120}(POST|PATCH|DELETE)/.test(employeeHtml));
    const fieldPhotoJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'field-photo.js'), 'utf8');
    let fieldPhotoError = null;
    try { new vm.Script(fieldPhotoJs, { filename: 'public/field-photo.js' }); } catch (e) { fieldPhotoError = e; }
    check('field captures burn local time, GPS, accuracy and location into a compressed photo',
      !fieldPhotoError
      && /KINGSLINK FIELD PHOTO/.test(fieldPhotoJs)
      && /GPS unavailable/.test(fieldPhotoJs)
      && /gps_accuracy_m/.test(fieldPhotoJs)
      && /gps_altitude_m/.test(fieldPhotoJs)
      && /gps_azimuth_deg/.test(fieldPhotoJs)
      && /device_pitch_deg/.test(fieldPhotoJs)
      && /Azimuth:/.test(fieldPhotoJs)
      && /Elevation:/.test(fieldPhotoJs)
      && /Pitch:/.test(fieldPhotoJs)
      && /requestOrientationPermission/.test(fieldPhotoJs)
      && /location_label/.test(fieldPhotoJs)
      && /canvas\.toDataURL\('image\/jpeg'/.test(fieldPhotoJs), fieldPhotoError && fieldPhotoError.message);
    check('employee pole and ticket evidence use the shared photo watermark pipeline',
      /<script src="\/field-photo\.js"><\/script>/.test(employeeHtml)
      && (employeeHtml.match(/FieldPhoto\.watermark\(/g) || []).length >= 3
      && /photo_meta:\s*_proofPhotoMeta/.test(employeeHtml)
      && /capture="environment"[^>]*onchange="jobPhoto/.test(employeeHtml));
    check('employee actions have a local text-safe toast notification helper',
      /function toast\(message, type='success'\)/.test(employeeHtml)
      && /textNode\.textContent=String\(message/.test(employeeHtml)
      && /id='emp-toast-stack'/.test(employeeHtml)
      && /bottom:'calc\(var\(--emp-nav-h\)/.test(employeeHtml));
    check('employee GPS is duty/job scoped with an explicit privacy state',
      /function _trackingRequired\(\)/.test(employeeHtml)
      && /continuous GPS tracking is paused/.test(employeeHtml)
      && /tracking_required/.test(employeeHtml));
    check('employee GPS has a server-confirmed heartbeat and resume recovery',
      /async function _gpsHeartbeat\(\)/.test(employeeHtml)
      && /setInterval\(_gpsHeartbeat,60000\)/.test(employeeHtml)
      && /visibilitychange/.test(employeeHtml)
      && /await api\('\/location','POST',point\)/.test(employeeHtml)
      && !employeeHtml.includes('\u0000'));
    check('employee GPS queues offline points and batch syncs idempotently',
      /gps_outbox/.test(employeeHtml) && /async function _flushGpsQueue\(\)/.test(employeeHtml)
      && /\/locations\/batch/.test(employeeHtml) && /point_uuid/.test(employeeHtml));
    check('employee app requires a server-confirmed GPS fix before opening',
      /id="gps-gate-view"/.test(employeeHtml)
      && /id="gps-gate-btn"/.test(employeeHtml)
      && /async function requireGpsBeforeOpen\(\)/.test(employeeHtml)
      && /async function unlockEmployeeApp\(\)/.test(employeeHtml)
      && /const uploaded=await _postGpsFix\(pos,true\)/.test(employeeHtml)
      && /await openEmployeeApp\(_pendingEmployeeMe\)/.test(employeeHtml)
      && /gps-gate-view'\)\.classList\.add\('d-none'\)[\s\S]{0,120}app-view'\)\.classList\.remove\('d-none'\)/.test(employeeHtml));
    check('employee GPS explains device approval and throttles rejected watch fixes',
      /Phone approval required/.test(employeeHtml)
      && /Support > Field Map/.test(employeeHtml)
      && /function _gpsGateFailureMessage\(\)/.test(employeeHtml)
      && /now-_lastLocAttempt<55000/.test(employeeHtml)
      && /_gpsErr=r\.reject_reason\|\|'quality'/.test(employeeHtml));
    const swSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
    check('mandatory employee releases block stale installed apps and refresh open employee windows',
      /const EMPLOYEE_APP_VERSION='67'/.test(employeeHtml)
      && /id="update-gate-view"/.test(employeeHtml)
      && /async function checkEmployeeAppVersion\(\)/.test(employeeHtml)
      && /X-Employee-App-Version/.test(employeeHtml)
      && /async function forceEmployeeUpdate\(\)/.test(employeeHtml)
      && /const EMPLOYEE_BUILD = '67'/.test(swSource)
      && /client\.navigate\('\/employee\?app='/.test(swSource)
      && /await r\.unregister\(\)/.test(employeeHtml)
      && /cache:'reload'/.test(employeeHtml));
    const androidRoot = path.join(__dirname, '..', 'mobile', 'employee-android');
    const androidServiceSource = fs.readFileSync(path.join(androidRoot, 'app', 'src', 'main', 'java', 'uk', 'kingslink', 'employee', 'TrackingService.java'), 'utf8');
    const androidActivitySource = fs.readFileSync(path.join(androidRoot, 'app', 'src', 'main', 'java', 'uk', 'kingslink', 'employee', 'MainActivity.java'), 'utf8');
    const androidBuildSource = fs.readFileSync(path.join(androidRoot, 'app', 'build.gradle'), 'utf8');
    check('native Employee app includes foreground GPS and an offline SQLite outbox',
      fs.existsSync(path.join(androidRoot, 'app', 'src', 'main', 'java', 'uk', 'kingslink', 'employee', 'TrackingService.java'))
      && /foregroundServiceType="location"/.test(fs.readFileSync(path.join(androidRoot, 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8'))
      && /locations\/batch/.test(androidServiceSource));
    check('native Employee release uses the same mandatory version as the web app',
      /versionCode 67/.test(androidBuildSource)
      && /EMPLOYEE_APP_VERSION', '"67"'/.test(androidBuildSource)
      && /X-Employee-App-Version",BuildConfig\.EMPLOYEE_APP_VERSION/.test(androidServiceSource)
      && /native=" \+ BuildConfig\.EMPLOYEE_APP_VERSION/.test(androidActivitySource)
      && !/X-Employee-App-Version","\d+"/.test(androidServiceSource));
    check('employee app recovers an expired session instead of polling forever',
      /function recoverEmployeeSession\(\)/.test(employeeHtml)
      && /if\(r\.status===401 && path!=='\/login'\) recoverEmployeeSession\(\)/.test(employeeHtml)
      && /if\(!_portalAuthenticated\)return;/.test(employeeHtml)
      && /credentials:'same-origin'/.test(employeeHtml));
    {
      const stale = await fetch(BASE + '/api/employee-portal/me', { headers: { Cookie: 'employee_session=stale-pre-update-token', 'X-Employee-App-Version': EMPLOYEE_APP_VERSION } });
      const staleBody = await stale.json();
      check('employee API clears a rejected pre-update session cookie', stale.status === 401
        && staleBody.code === 'EMPLOYEE_SESSION_EXPIRED'
        && /employee_session=;/.test(stale.headers.get('set-cookie') || '')
        && /Max-Age=0/.test(stale.headers.get('set-cookie') || ''));
    }
    const adminHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    check('Vendo approvals can search and batch only the visible results',
      /id="vap-search"/.test(adminHtml) && /function vapVisibleRows\(\)/.test(adminHtml)
      && /const ids = vapVisibleRows\(\)\.map/.test(adminHtml));
    check('Vendo approvals display actual, Kitifi system sales, variance and reset state',
      /Actual collected/.test(adminHtml) && /Kitifi sales/.test(adminHtml) && />Variance</.test(adminHtml)
      && /Kitifi reset ✓/.test(adminHtml) && /Approved, but Kitifi reset failed/.test(adminHtml));
    check('Vendo UI can flag and filter machines uncollected for two months',
      /id="vendo-collection-filter"/.test(adminHtml) && /Flagged: 2\+ months uncollected/.test(adminHtml)
      && /data-overdue2m=/.test(adminHtml) && /2\+ MONTHS UNCOLLECTED/.test(adminHtml));
    check('Vendo UI streams Kitifi sales, users and heartbeat freshness',
      /function vendoEnsureKitifiStream\(\)/.test(adminHtml)
      && /new EventSource\('\/api\/monitoring\/stream'\)/.test(adminHtml)
      && /data\.source!=='kitifi'/.test(adminHtml)
      && /Current '\+current/.test(adminHtml) && /Kitifi delayed/.test(adminHtml));
    check('Vendo machine action buttons remain pinned and non-overlapping',
      /\.vm-actions-head,/.test(adminHtml) && /position:sticky; right:0/.test(adminHtml)
      && /class="vm-action-buttons"/.test(adminHtml)
      && /table-responsive vm-table-wrap/.test(adminHtml));
    check('Vendo monthly register prints the selected-month no-sales follow-up list',
      /onclick="vmoPrintMissingSales\(\)"/.test(adminHtml)
      && /function vmoPrintMissingSales\(\)/.test(adminHtml)
      && /Vendo Uncollected \/ No Sales Log/.test(adminHtml)
      && /id="vmo-month"/.test(adminHtml) && /id="vmo-group"/.test(adminHtml)
      && /filter\(g => !selectedGroup \|\| g\.group === selectedGroup\)/.test(adminHtml));
    check('Vendo seller payout remembers the authenticated user',
      /let currentUser = null;/.test(adminHtml)
      && (adminHtml.match(/currentUser = r\.user;/g) || []).length >= 2
      && /currentUser\?\.full_name \|\| currentUser\?\.username/.test(adminHtml));
    check('Sales invoices support monthly, date-range, sorted views with totals',
      ['invoice-period','invoice-month','invoice-range','invoice-from','invoice-to','invoice-sort','invoice-view-summary']
        .every(id => adminHtml.includes(`id="${id}"`))
      && /function invoicePeriodChanged\(/.test(adminHtml)
      && /function renderInvoiceSummary\(/.test(adminHtml));
    check('invoice module prints one consolidated row for every non-payment client',
      /onclick="printNonPaymentClients\(\)"/.test(adminHtml)
      && /async function printNonPaymentClients\(\)/.test(adminHtml)
      && /\/invoices\/non-payment-clients/.test(adminHtml)
      && /<th>Name<\/th><th>Contact<\/th><th>Plan<\/th><th>Address<\/th>/.test(adminHtml)
      && /Non-Payment Clients/.test(adminHtml)
      && /Only clients currently marked non-payment are included/.test(adminHtml));
    let adminScriptError = null;
    try {
      const inline = [...adminHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
      for (let i = 0; i < inline.length; i++) new vm.Script(inline[i][1], { filename: `public/index.html:inline-${i + 1}` });
    } catch (e) { adminScriptError = e; }
    check('admin inline JavaScript compiles', !adminScriptError, adminScriptError && adminScriptError.message);
    check('admin support and OSP captures use timestamped GPS watermarks',
      /<script src="\/field-photo\.js"><\/script>/.test(adminHtml)
      && (adminHtml.match(/FieldPhoto\.watermark\(/g) || []).length >= 2
      && /location_label:b\.location_name/.test(adminHtml));
    check('Pole Survey UI provides complete CRUD and printable geotagged photo records',
      /function poleSurveyDelete\(/.test(adminHtml)
      && /function polePrintSurvey\(/.test(adminHtml)
      && /_ospField\('pole-municipality','Municipality \/ city \*'/.test(adminHtml)
      && /municipality:_f\('pole-municipality'\)/.test(adminHtml)
      && /POLE SURVEY PHOTO RECORD/.test(adminHtml)
      && /KINGSLINK · FIELD SURVEY EVIDENCE/.test(adminHtml)
      && /class="dropdown-menu dropdown-menu-end pole-report-menu"/.test(adminHtml)
      && /Survey photo book/.test(adminHtml)
      && /Barangay base map/.test(adminHtml)
      && /OSP engineering plan/.test(adminHtml)
      && /Add another survey photo/.test(adminHtml));
    check('Fiber Plant toolbars align actions and stack cleanly on narrower screens',
      /#fiber-tab-poles \.pole-survey-head \{[\s\S]{0,160}grid-template-columns:minmax\(240px,1fr\) auto/.test(adminHtml)
      && /#fiber-tab-poles \.pole-primary-actions \{[\s\S]{0,180}justify-content:flex-end/.test(adminHtml)
      && /#fiber-tab-poles \.pole-primary-actions > \.pole-status-chip \{[\s\S]{0,100}min-height:36px/.test(adminHtml)
      && /@media \(max-width: 1199px\) \{[\s\S]{0,220}#fiber-tab-poles \.pole-survey-head \{ grid-template-columns:1fr/.test(adminHtml)
      && /#fiber-tab-poles \.pole-primary-actions \{ width:100%; justify-content:flex-start; \}/.test(adminHtml));
    check('Pole Survey capture reuses previous-pole data and removes review entry clutter',
      /POLE_SURVEY_DEFAULTS_KEY/.test(adminHtml)
      && /function poleSurveyLatestPole\(/.test(adminHtml)
      && /function poleSurveyApplyPreviousDefaults\(/.test(adminHtml)
      && /Area and standard details copied from/.test(adminHtml)
      && /Pole and electrical details/.test(adminHtml)
      && !/COOP and engineering review/.test(adminHtml)
      && /_ospField\('pole-nap-code','NAP code \/ label'/.test(adminHtml)
      && /nap_code:_f\('pole-nap-code'\)/.test(adminHtml)
      && /function poleReverseGeocode\(/.test(adminHtml)
      && /PoleGeography\.lookup\(data,lat,lng/.test(adminHtml)
      && /area\.status==='verified'/.test(adminHtml)
      && /GPS boundary match:/.test(adminHtml)
      && /await poleReverseGeocode\(gps\.lat,gps\.lng\)/.test(adminHtml)
      && /Getting phone GPS automatically/.test(adminHtml));
    check('Pole Survey automatically builds detailed cable routes without duplicate data entry',
      /onclick="poleRoutesOpen\(\)"/.test(adminHtml)
      && /function poleBuildRoutes\(asBuilt\)/.test(adminHtml)
      && /function poleRoutesPrint\(data\)/.test(adminHtml)
      && /Planning cable adds 5% route allowance/.test(adminHtml)
      && /previous\.cable_code \|\| saved\.cable_code/.test(adminHtml)
      && /cable_code:\$\('pole-cable-code'\)/.test(adminHtml)
      && /Route defaults copied from/.test(employeeHtml)
      && /function fsReverseGeocode\(lat,lng\)/.test(employeeHtml)
      && /survey_cable_type/.test(employeeHtml));
    check('Pole Survey map offers Street Satellite Terrain and mouse-friendly pole relocation',
      /World_Imagery\/MapServer\/tile/.test(adminHtml)
      && /World_Boundaries_and_Places\/MapServer\/tile/.test(adminHtml)
      && /tile\.opentopomap\.org/.test(adminHtml)
      && /L\.control\.layers\(_poleSurvey\.baseLayers/.test(adminHtml)
      && /function poleSurveyToggleMove\(\)/.test(adminHtml)
      && /draggable:true/.test(adminHtml)
      && /function poleSurveySelectMove\(/.test(adminHtml)
      && /map click correction/.test(adminHtml)
      && /pole-move-pin/.test(adminHtml)
      && /id="pole-map-legend-toggle"/.test(adminHtml)
      && /function poleSurveySetLegend\(/.test(adminHtml)
      && /function poleSurveyPositionDropped\(/.test(adminHtml)
      && /\/position','PATCH'/.test(adminHtml)
      && /function poleSurveyToggleRouteEdit\(\)/.test(adminHtml)
      && /function poleSurveyToggleMeasure\(\)/.test(adminHtml)
      && /function poleSurveyPositionHistory\(/.test(adminHtml)
      && /function poleSurveyQuality\(/.test(adminHtml));
    check('Pole Survey supports manual map plotting and separate photo upload',
      /id="pole-plot-btn"[^>]*onclick="poleSurveyTogglePlot\(\)"/.test(adminHtml)
      && /function poleSurveySetPlotMode\(/.test(adminHtml)
      && /function poleSurveyTogglePlot\(\)/.test(adminHtml)
      && /gps_source:'Manual map pin'/.test(adminHtml)
      && /_manualPlot:true/.test(adminHtml)
      && /\.\.\.\(p \|\| \{\}\)/.test(adminHtml)
      && /id="pole-photo-file"[^>]*capture="environment"/.test(adminHtml)
      && /id="pole-photo-upload"[^>]*type="file"[^>]*onchange="polePhotoPicked\(this,'upload'\)"/.test(adminHtml)
      && /Photo EXIF GPS/.test(adminHtml)
      && /Manual map pin · uploaded photo/.test(adminHtml));
    check('pole survey batch print groups records by municipality and barangay',
      /const barangayOf=/.test(adminHtml)
      && /const municipalityOf=/.test(adminHtml)
      && /String\(p\.barangay\|\|''\)/.test(adminHtml)
      && /const grouped=new Map\(\)/.test(adminHtml)
      && /class="sheet cover-sheet"/.test(adminHtml)
      && /BATCH PHOTO RECORD/.test(adminHtml)
      && /Source-watermarked/.test(adminHtml)
      && /Area group/.test(adminHtml));
    check('Fiber Plant generates printable satellite base maps per barangay',
      /Barangay Base Map/.test(adminHtml)
      && /function poleBarangayAreas\(/.test(adminHtml)
      && /function polePrintBarangayMaps\(/.test(adminHtml)
      && /World_Imagery\/MapServer\/tile/.test(adminHtml)
      && /@page\{size:A4 landscape/.test(adminHtml)
      && /viewBox="0 0 1400 790"/.test(adminHtml)
      && /Survey coverage boundary/.test(adminHtml)
      && /NOT an official LGU cadastral boundary/.test(adminHtml)
      && /NO\. OF POLES/.test(adminHtml));
    check('Fiber Plant omits the retired last-change technician instruction panel',
      !/id="fiber-tech"/.test(adminHtml)
      && !/function renderFiberTech\(/.test(adminHtml)
      && !/Field Technician Actions — last change/.test(adminHtml));
    check('printed pole attachment plan includes electrical, fiber and legend layers',
      /function polePrintAsBuilt\(/.test(adminHtml)
      && /Existing COOP electrical wiring/.test(adminHtml)
      && /Proposed KINGSLINK attachment/.test(adminHtml)
      && /POLE AND SPAN SCHEDULE/.test(adminHtml)
      && /print-color-adjust:exact/.test(adminHtml)
      && /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(adminHtml));
    check('printed pole plan aligns survey pins over their geographic basemap area',
      /function polePrintAsBuilt\(/.test(adminHtml)
      && /const mercatorUnit=/.test(adminHtml)
      && /https:\/\/tile\.openstreetmap\.org\/\$\{zoom\}/.test(adminHtml)
      && /OpenStreetMap geographic base/.test(adminHtml)
      && /clip-path="url\(#osp-map-clip\)"/.test(adminHtml));
    check('OSP print builds a professional four-sheet proposed-plan set from survey data',
      /async function polePlanModal\(\)/.test(adminHtml)
      && /OUTSIDE PLANT ENGINEERING DESIGN/.test(adminHtml)
      && /POLE AND SPAN SCHEDULE/.test(adminHtml)
      && /Surveyed route alignment/.test(adminHtml)
      && /OSP engineering plan/.test(adminHtml));
    check('OSP engineering drawings can be generated for one barangay',
      /_ospField\('opp-area'/.test(adminHtml)
      && /Barangay drawing scope/.test(adminHtml)
      && /ALL BARANGAYS/.test(adminHtml)
      && /if\(!surveyPoles\.length\).*await poleReportAsBuilt\(\)/.test(adminHtml)
      && /const selectedArea=\(meta\.area&&meta\.area!=='ALL BARANGAYS'\)/.test(adminHtml)
      && /poleIds\.has\(\+span\.from\.id\)&&poleIds\.has\(\+span\.to\.id\)/.test(adminHtml)
      && /location:`Barangay \$\{selectedArea\.barangay\}, \$\{selectedArea\.municipality\}`/.test(adminHtml));
    check('OSP print omits the retired typical pole attachment elevation sheet',
      /const elevationStart=.*TYPICAL POLE ATTACHMENT ELEVATIONS/.test(adminHtml)
      && /const printablePlanHtml=elevationAt>=0&&scheduleAt>elevationAt/.test(adminHtml)
      && /newPlanHtml\.slice\(0,elevationAt\)\+newPlanHtml\.slice\(scheduleAt\)/.test(adminHtml)
      && /titleBlock\(3,'POLE AND SPAN SCHEDULE'\)/.test(adminHtml)
      && /w\.document\.write\(printablePlanHtml\.replace/.test(adminHtml)
      && /querySelectorAll\('\.sheet'\)/.test(adminHtml)
      && /if\(elevationSheet\)elevationSheet\.remove\(\)/.test(adminHtml)
      && /nextElementSibling\.textContent='3 \/ 4'/.test(adminHtml));
    check('OSP cooperative package includes permit references, make-ready and readiness appendix',
      /JPA \/ right-to-attach reference/.test(adminHtml)
      && /Electric cooperative \/ pole owner/.test(adminHtml)
      && /ELECTRIC COOPERATIVE SUBMISSION & READINESS/.test(adminHtml)
      && /Joint Pole Agreement \/ right-to-attach/.test(adminHtml)
      && /Preliminary cable quantity summary/.test(adminHtml));
    const publicHtml = fs.readdirSync(path.join(__dirname, '..', 'public')).filter(f => f.endsWith('.html'))
      .map(f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8')).join('\n');
    const imageTags = publicHtml.match(/<img\b[^>]*>/gi) || [];
    check('every literal image has an alt attribute', imageTags.every(tag => /\balt\s*=/.test(tag)));
    const imageStore = require('../lib/imagestore');
    const tinyPng = 'data:image/png;base64,iVBORw0KGgo=';
    let spoofRejected = false;
    try { imageStore.validateDataUri('data:image/png;base64,PHNjcmlwdD4=', { allowed: imageStore.IMAGE_MIMES }); }
    catch (e) { spoofRejected = e instanceof imageStore.MediaValidationError; }
    check('upload validation accepts matching signatures and rejects MIME spoofing',
      imageStore.validateDataUri(tinyPng, { allowed: imageStore.IMAGE_MIMES }).mime === 'image/png'
      && spoofRejected);
    check('Collections has a compact advance-payment preview and history UI',
      ['advancePaymentModal','adv-search','adv-months','adv-preview','advanceHistoryModal','advanceReceiptModal']
        .every(id => adminHtml.includes(`id="${id}"`))
      && /function openAdvancePayment\((?:clientId)?\)/.test(adminHtml)
      && /function openAdvanceHistory\(\)/.test(adminHtml));
    check('advance-payment UI sends the server preview total with a durable retry key',
      /expected_total:\s*expected/.test(adminHtml)
      && /idempotency_key:\s*_advKey/.test(adminHtml)
      && /crypto\.randomUUID/.test(adminHtml));
    check('advance-payment UI supports an arbitrary custom amount with allocation preview',
      adminHtml.includes('id="adv-custom-amount"')
      && adminHtml.includes('/collections/advance/custom-preview')
      && adminHtml.includes('/collections/advance/custom')
      && /Account credit after allocation/.test(adminHtml));
    const payHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'pay.html'), 'utf8');
    const howToPayHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'how-to-pay.html'), 'utf8');
    let payScriptError = null;
    try {
      const inline = [...payHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
      for (let i = 0; i < inline.length; i++) new vm.Script(inline[i][1], { filename: `public/pay.html:inline-${i + 1}` });
    } catch (e) { payScriptError = e; }
    check('public payment portal offers a compiled 1-12 month advance-payment flow',
      !payScriptError && ['card-advance','advMonths','advOpen','advFuture','advRate','advNext','advTotal','advQrBox','advQrImg','advQrStatus','advBtn'].every(id => payHtml.includes(`id="${id}"`))
      && /function loadAdvancePreview\(\)/.test(payHtml) && /function prepareAdvanceQr\(/.test(payHtml)
      && /await prepareAdvanceQr\(seq\)/.test(payHtml) && /function payAdvance\(\)/.test(payHtml)
      && /function appendQrImage\(/.test(payHtml) && /img\.src=src/.test(payHtml)
      && /function updateAdvanceQrExpiry\(/.test(payHtml) && /Expires at/.test(payHtml)
      && /scan only the latest QR shown/i.test(payHtml)
      && /account:qid\(\)/.test(payHtml)
      && !/innerHTML\s*=\s*[^;]*d\.qr_image/.test(payHtml)
      && payHtml.includes('/portal/public/advance-preview') && payHtml.includes('/portal/public/advance-qrph')
      && payHtml.includes('/portal/public/advance-paylink'),
      payScriptError && payScriptError.message);
    check('public payment portal automatically renders the full open balance as QR Ph',
      !payScriptError
      && ['balanceQrBox','balanceQrStatus','balanceQrImg','balanceQrExpiry','balanceQrRef','balanceQrSave']
        .every(id => payHtml.includes(`id="${id}"`))
      && /function prepareBalanceQr\(\)/.test(payHtml)
      && /function pollBalanceQr\(intent,\s*snapshot\)/.test(payHtml)
      && /function downloadBalanceQr\(\)/.test(payHtml)
      && payHtml.includes('/portal/public/balance-qrph')
      && payHtml.includes('/portal/public/qrph-status')
      && payHtml.includes('/portal/public/balance-paylink')
      && /snapshot\s*=\s*\{[^}]*account\s*:\s*qid\(\)[^}]*amount\s*:\s*\+TOTAL_DUE\.toFixed\(2\)/.test(payHtml)
      && /account\s*:\s*snapshot\.account\s*,\s*expected_total\s*:\s*snapshot\.amount/.test(payHtml),
      payScriptError && payScriptError.message);
    check('public portal links to a direct printable online-payment guide',
      /location\.href='\/how-to-pay'/.test(payHtml)
      && /kingslink\.uk\/pay/.test(howToPayHtml)
      && /The QR Ph payment code displays automatically/.test(howToPayHtml)
      && /qrcode\(0,'M'\)/.test(howToPayHtml)
      && /href="\/pay"/.test(howToPayHtml)
      && /window\.print\(\)/.test(howToPayHtml));
    const homeHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'home.html'), 'utf8');
    check('public homepage hides plan offers while retaining service actions',
      !homeHtml.includes('id="plans-grid"')
      && !homeHtml.includes('/api/portal/public/plans')
      && !/first month service is free/i.test(homeHtml)
      && homeHtml.includes('id="internet"')
      && /Home Fiber/.test(homeHtml)
      && /Business Connectivity/.test(homeHtml)
      && /Network &amp; Data Solutions/.test(homeHtml)
      && /Check Availability/.test(homeHtml)
      && /href="\/pay"/.test(homeHtml)
      && /href="\/admin"/.test(homeHtml));
    check('public homepage presents the Solar Solutions business line',
      homeHtml.includes('id="solar"')
      && /Grid-tied solar/.test(homeHtml)
      && /Hybrid \+ battery/.test(homeHtml)
      && /Off-grid systems/.test(homeHtml)
      && /Business solar/.test(homeHtml)
      && /Request Solar Assessment/.test(homeHtml));
    check('SMS payment links identify the account from a log-safe URL fragment',
      /location\.hash\.length>1/.test(payHtml)
      && /decodeURIComponent\(location\.hash\.slice\(1\)\)/.test(payHtml)
      && /history\.replaceState\(null,'',location\.pathname\+location\.search\)/.test(payHtml)
      && /portal\/public\/lookup\?q=/.test(payHtml));
    check('regular-balance and advance QR modes are mutually exclusive',
      ['advanceChoice','advanceControls','balanceModeBtn'].every(id => payHtml.includes(`id="${id}"`))
      && /let\s+_paymentMode\s*=\s*['"]balance['"]/.test(payHtml)
      && /function chooseAdvancePayment\(\)[\s\S]{0,500}stopBalanceQr\(true\)/.test(payHtml)
      && /function chooseBalancePayment\(\)[\s\S]{0,700}prepareBalanceQr\(\)/.test(payHtml)
      && /_balanceQrTimer\s*=/.test(payHtml)
      && /let\s+[^;]*_qrTimer\s*=/.test(payHtml)
      && /const body=\{account:qid\(\),\s*invoice_id:null,\s*amount/.test(payHtml));
    const portalPaySource = fs.readFileSync(path.join(__dirname, '..', 'routes', 'portal-pay.js'), 'utf8');
    const advanceQrHandler = portalPaySource.slice(
      portalPaySource.indexOf("router.post('/public/advance-qrph'"),
      portalPaySource.indexOf("router.post('/public/advance-paylink'"),
    );
    const balanceQrHandler = portalPaySource.slice(
      portalPaySource.indexOf("router.post('/public/balance-qrph'"),
      portalPaySource.indexOf("router.post('/public/balance-paylink'"),
    );
    check('automatic QR endpoints do not grant a router pay window before deliberate checkout',
      advanceQrHandler.startsWith('router.post') && balanceQrHandler.startsWith('router.post')
      && !advanceQrHandler.includes('grantPayWindow(') && !balanceQrHandler.includes('grantPayWindow('));
    check('Inventory has a simplified primary flow while retaining advanced tools',
      ['inv-simple-nav','inv-more-tools-btn','inventoryTrackerModal','inv-track-search'].every(id => adminHtml.includes(`id="${id}"`))
      && /function invSimpleGo\(/.test(adminHtml)
      && /function openInventoryTracker\(/.test(adminHtml)
      && adminHtml.includes('/inventory/deployments/list?item_id=')
      && adminHtml.includes('/inventory/movements/log?item_id=')
      && (adminHtml.match(/data-inv-simple=/g) || []).length === 3
      && ['inv-summary-panel','inv-scanner-panel'].every(id => adminHtml.includes(`class="collapse" id="${id}"`)));
    check('Inventory hides zero-stock records by default with an explicit recovery toggle',
      adminHtml.includes('id="inv-show-zero"')
      && /showZero \|\| Number\(i\.quantity \|\| 0\) > 0/.test(adminHtml)
      && /zero stock hidden/.test(adminHtml));
    check('Inventory barcode scanning is embedded in issue, field stock, return and disposal flows',
      ['inv-iss-scan','inv-dep-scan','inv-ret-scan','inv-dis-scan'].every(id => adminHtml.includes(`id="${id}"`))
      && /forcedFlow \|\| window\._invCurrentFlow/.test(adminHtml)
      && ["'issue'","'deployed'","'returns'","'dispose'"].every(flow => adminHtml.includes(flow + ')')));
    check('Purchase receiving supports PO-line barcode selection and scan counting',
      ['precv-scan','precv-scan-mode','precv-scan-result'].every(id => adminHtml.includes(`id="${id}"`))
      && /function procReceiveScan\(/.test(adminHtml)
      && /function procReceiveScanMode\(/.test(adminHtml)
      && /data-item="\$\{l\.item_id\}"/.test(adminHtml));
    check('Messages polling state is declared before the inbox reads it',
      /let _msgPoll\s*=\s*null/.test(adminHtml)
      && /let _msgTab\s*=\s*['"]customers['"]/.test(adminHtml)
      && adminHtml.indexOf('let _msgPoll') < adminHtml.indexOf('if (_msgPoll)'));
    check('Support report UI includes daily date, closed-ticket detail, technician accomplishments, print and CSV',
      ['sup-rep-date','sup-rep-closed','sup-rep-leaderboard'].every(id => adminHtml.includes(`id="${id}"`))
      && /function supPrintReport\(\)/.test(adminHtml)
      && /function supExportReportCSV\(\)/.test(adminHtml)
      && /View issue \/ repair details/.test(adminHtml)
      && /Employee Issue \/ Repair Details/.test(adminHtml));
    check('Support tickets print a complete service call card',
      /title="Print service call card"/.test(adminHtml)
      && /async function supPrintJobOrder\(id\)/.test(adminHtml)
      && /SERVICE CALL CARD/.test(adminHtml)
      && /Field Test Results/.test(adminHtml)
      && /Customer Acknowledgement/.test(adminHtml)
      && /ops\/cases\/['"]?\+id\+['"]?\/context/.test(adminHtml));
    check('Support redesign has three simple primary flows with advanced tools disclosed separately',
      ['sup-view-board','sup-view-map','sup-view-reports'].every(id => new RegExp(`class="[^"]*sup-primary-tab[^"]*" id="${id}"`).test(adminHtml))
      && /<span>Tickets<\/span>/.test(adminHtml)
      && /<span>GPS Tracking<\/span>/.test(adminHtml)
      && /<span>Reports<\/span>/.test(adminHtml)
      && /id="sup-view-ops"[^>]*>[^<]*<i[^>]*><\/i>Advanced Operations/.test(adminHtml)
      && /let _supView = 'board'/.test(adminHtml));
    check('Support tickets keep compact filters, optional history, and detailed GPS layers',
      ['sup-ticket-tools','sup-history-toggle','sup-map-tech-rail','sup-dispatch-techs','sup-dispatch-subs','sup-dispatch-vendo'].every(id => adminHtml.includes(`id="${id}"`))
      && /function supToggleBoardHistory\(\)/.test(adminHtml)
      && /function supClearFilters\(\)/.test(adminHtml)
      && /Live GPS Tracking/.test(adminHtml));
    check('Support GPS workspace automatically fits desktop and stacks on smaller screens',
      adminHtml.includes('id="sup-map-grid"')
      && /function supSizeMapToViewport\(\)/.test(adminHtml)
      && /visualViewport\.height/.test(adminHtml)
      && /#sup-map-grid\s*\{\s*height:var\(--sup-map-h/.test(adminHtml)
      && /height:clamp\(320px,55dvh,520px\)/.test(adminHtml));
    check('Support defaults to all queues so monitoring NOC tickets are visible',
      /class="[^"]*active[^"]*" id="sup-kind-all"/.test(adminHtml)
      && /let _supKind='';/.test(adminHtml));
    check('Support tickets use authenticated live events with a polling fallback',
      /new EventSource\('\/api\/tickets\/stream'\)/.test(adminHtml)
      && /function supEnsureTicketStream\(\)/.test(adminHtml)
      && /supRealtimeRefresh\(\)/.test(adminHtml)
      && /},15000\);/.test(adminHtml));
    check('Network Monitor links its down-device summary to generated NOC tickets',
      /function monOpenNocTickets\(\)/.test(adminHtml)
      && /down0\.filter\(x=>x\.open_ticket_id\)/.test(adminHtml)
      && /onclick="monOpenNocTickets\(\)"/.test(adminHtml));
    check('Support keeps an opened current-day GPS trail live',
      /async function supMapRefreshTrail\(silent=true,fit=false\)/.test(adminHtml)
      && /_supMapTrack\.setLatLngs\(line\)/.test(adminHtml)
      && /_supView==='map'&&_supMapTrailEmployeeId&&_supMapTrailDate===td/.test(adminHtml));
    check('Client module has a direct payment action using the shared invoice payment flow',
      /onclick="openClientPayment\(\$\{c\.id\}\)"/.test(adminHtml)
      && ['pay-context','pay-invoice-picker','pay-invoice-select'].every(id => adminHtml.includes(`id="${id}"`))
      && /function openClientPayment\(clientId\)/.test(adminHtml)
      && /\/invoices\?client_id=/.test(adminHtml)
      && /await openAdvancePayment\(clientId\)/.test(adminHtml));
    check('Client billing history is selectable per client and prints source-based totals',
      /function openClientBillingHistory\(clientId\)/.test(adminHtml)
      && /async function ensurePaymentHistoryClients\(selectedId\)/.test(adminHtml)
      && /_paymentHistoryRows\.reduce\(\(sum, row\) => sum \+ \(\+row\.amount \|\| 0\), 0\)/.test(adminHtml)
      && /Invoices & payment history/.test(adminHtml));
    check('Client rows expose easy guarded removal for unused records',
      /title="Remove client"/.test(adminHtml)
      && /label: 'Remove client'/.test(adminHtml)
      && /async function removeClient\(id, btn\)/.test(adminHtml)
      && /if \(!confirm\(/.test(adminHtml)
      && /Clients with invoices or payment history cannot be deleted/.test(adminHtml)
      && /api\('\/clients\/' \+ id, 'DELETE'\)/.test(adminHtml));
    check('Client form keeps fixed-day billing and hides last-payment due-date adjustment',
      !adminHtml.includes('id="client-auto-due-payment"')
      && !/Next due date will follow the latest payment date when fully paid/.test(adminHtml));
    check('New subscriber form enables a first-month-free installation policy',
      /id="client-free-month" checked disabled/.test(adminHtml)
      && /free_first_month:\s*!id/.test(adminHtml)
      && /First month free — applied automatically/.test(adminHtml));
    check('New subscriber flow presents one guided onboarding checklist',
      adminHtml.includes('id="clientOnboardingModal"')
      && /function showClientOnboarding\(result, body, syncOutcome, smsOutcome\)/.test(adminHtml)
      && /send-onboarding/.test(adminHtml)
      && /function copyClientOnboardingLogin\(\)/.test(adminHtml)
      && /Customer portal/.test(adminHtml) && /Welcome SMS/.test(adminHtml));
    check('Client suspend and restore use verified real-time endpoints',
      /api\('\/clients\/' \+ id \+ '\/suspend', 'POST'/.test(adminHtml)
      && /api\('\/clients\/' \+ id \+ '\/restore', 'POST'/.test(adminHtml)
      && /Suspended and verified/.test(adminHtml) && /Restored and verified/.test(adminHtml));
    check('Client module can enable all service accounts while preserving billing',
      /id="enable-all-continue-billing" checked/.test(adminHtml)
      && /function openEnableAllClients\(\)/.test(adminHtml)
      && /function applyEnableAllClients\(\)/.test(adminHtml)
      && /\/clients\/enable-all/.test(adminHtml)
      && /Billing dates and balances will continue unchanged/.test(adminHtml));
    check('Client rows expose a fixed five-day grace extension action',
      /function extendClientGrace\(id, btn\)/.test(adminHtml)
      && /\/extend-grace/.test(adminHtml)
      && /Grace to/.test(adminHtml)
      && /Invoice and subscription due dates will not be changed/.test(adminHtml));
    check('Client module provides a compact 360-degree operations workspace',
      /id="client360Modal"/.test(adminHtml) && /function openClient360\(id\)/.test(adminHtml)
      && /Client Data Quality/.test(adminHtml) && /Collections Work Queue/.test(adminHtml)
      && /MikroTik Sync Health/.test(adminHtml));
    check('Client module separates service billing and network state',
      />Service <i/.test(adminHtml) && /sortClients\('network'\).*?>Network <i/.test(adminHtml) && /sortClients\('due'\).*?>Billing \/ Due/.test(adminHtml)
      && /function clientBillingState\(c\)/.test(adminHtml) && /function clientNetworkState\(c\)/.test(adminHtml));
    check('Client list offers explicit sorting on desktop and mobile',
      /id="client-sort"/.test(adminHtml) && /function setClientSortOption\(value\)/.test(adminHtml)
      && /Network: online first/.test(adminHtml) && /Due date: earliest first/.test(adminHtml)
      && /Balance: highest first/.test(adminHtml));
    check('Client list supports mobile cards and guarded bulk actions',
      /id="client-mobile-cards"/.test(adminHtml) && /client-mobile-card/.test(adminHtml)
      && /function applyClientBulk\(\)/.test(adminHtml) && /ARCHIVE CLIENTS/.test(adminHtml));

    // ── Auth ──────────────────────────────────────────────────────────────
    console.log('\nAuth:');
    const admin = jar();
    let r = await admin('/api/clients');
    check('unauthenticated request rejected', r.status === 401);
    const healthHeaders = await fetch(BASE + '/api/health');
    check('security headers include CSP, feature permissions and request correlation',
      /default-src 'self'/.test(healthHeaders.headers.get('content-security-policy') || '')
      && /geolocation=\(self\)/.test(healthHeaders.headers.get('permissions-policy') || '')
      && /^[a-f0-9-]{36}$/i.test(healthHeaders.headers.get('x-request-id') || ''));
    r = await admin('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'wrong' }) });
    check('wrong password rejected', r.status === 401);
    r = await admin('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
    check('admin login', r.status === 200 && r.body.user.role === 'admin');
    r = await admin('/api/auth/me');
    check('session cookie works', r.status === 200 && r.body.user.username === 'admin');
    const httpsLogin = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-forwarded-proto': 'https' }, body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
    check('HTTPS proxy login emits a Secure cookie', /;\s*Secure/i.test(httpsLogin.headers.get('set-cookie') || ''));
    const csrfCookie = String(httpsLogin.headers.get('set-cookie') || '').split(';')[0];
    const csrfBlocked = await fetch(BASE + '/api/clients', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: csrfCookie, Origin: 'https://evil.example' }, body: '{}' });
    check('cross-site authenticated mutation is blocked', csrfBlocked.status === 403);
    const revokeLogin = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
    const revokeCookie = String(revokeLogin.headers.get('set-cookie') || '').split(';')[0];
    await fetch(BASE + '/api/auth/logout', { method: 'POST', headers: { Cookie: revokeCookie } });
    const revoked = await fetch(BASE + '/api/auth/me', { headers: { Cookie: revokeCookie } });
    check('logout revokes the signed session server-side', revoked.status === 401);
    // The logout above revoked every admin session by design; refresh the main jar.
    await admin('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });

    // ── Users & roles ─────────────────────────────────────────────────────
    console.log('\nUsers & roles:');
    r = await admin('/api/users', { method: 'POST', body: JSON.stringify({ username: 'acct', password: 'acct123', role: 'accounting' }) });
    check('create accounting user', r.status === 200);
    r = await admin('/api/users', { method: 'POST', body: JSON.stringify({ username: 'supp', password: 'supp123', role: 'support' }) });
    check('create support user', r.status === 200);
    r = await admin('/api/users', { method: 'POST', body: JSON.stringify({ username: 'fibertech', password: 'fiber123', role: 'fiber_team' }) });
    check('create dedicated Fiber Plant user', r.status === 200);
    r = await admin('/api/users', { method: 'POST', body: JSON.stringify({ username: 'x', password: '123', role: 'support' }) });
    check('short password rejected', r.status === 400);
    r = await admin('/api/users/1', { method: 'DELETE' });
    check('cannot delete own/last admin', r.status === 400);

    const support = jar();
    await support('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'supp', password: 'supp123' }) });
    r = await support('/api/analytics/dashboard');
    check('support blocked from analytics', r.status === 403);
    r = await support('/api/users');
    check('support blocked from user management', r.status === 403);
    r = await support('/api/clients');
    check('support can read clients', r.status === 200);
    r = await support('/api/clients?limit=1&offset=0');
    check('client list is server-bounded without changing its array contract',
      r.status === 200 && Array.isArray(r.body) && r.body.length <= 1
      && +(r.headers.get('x-page-limit') || 0) === 1);

    const acct = jar();
    await acct('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'acct', password: 'acct123' }) });
    r = await acct('/api/analytics/dashboard');
    check('accounting can view analytics', r.status === 200);
    const deniedFiber = jar();
    r = await deniedFiber('/api/auth/fiber-login', { method: 'POST', body: JSON.stringify({ username: 'acct', password: 'acct123' }) });
    check('Fiber Plant login refuses a valid account without Fiber access', r.status === 403);
    const fiberUser = jar();
    r = await fiberUser('/api/auth/fiber-login', { method: 'POST', body: JSON.stringify({ username: 'fibertech', password: 'fiber123' }) });
    check('dedicated Fiber Plant account signs in through the focused portal', r.status === 200
      && r.body.redirect === '/admin?page=fiber&fiber_portal=1');
    r = await fiberUser('/api/fiber/feeders');
    check('dedicated Fiber Plant session reaches Fiber APIs', r.status === 200);
    r = await fiberUser('/api/clients');
    check('dedicated Fiber Plant session cannot reach client records', r.status === 403);

    // ── Billing flow ──────────────────────────────────────────────────────
    console.log('\nBilling:');
    r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({ name: 'Juan Dela Cruz', contact: '09171234567', email: 'juan@test.ph', due_day: 15, pppoe_username: 'juan01', pppoe_password: 'router-secret-123', gps_lat: 14.5995, gps_lng: 120.9842 }) });
    check('create client', r.status === 200 && r.body.id === 1);
    {
      const storedDb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
      const stored = storedDb.prepare('SELECT pppoe_password FROM clients WHERE id=1').get().pppoe_password;
      storedDb.close();
      const secretbox = require('../lib/secretbox');
      check('PPPoE password is encrypted at rest and remains decryptable',
        secretbox.isProtected(stored) && !stored.includes('router-secret-123') && secretbox.reveal(stored) === 'router-secret-123');
    }
    r = await admin('/api/clients/1');
    check('client GPS stored', r.status === 200 && r.body.gps_lat === 14.5995 && r.body.gps_lng === 120.9842);
    check('client API masks PPPoE and portal secrets', !('pppoe_password' in r.body) && !('portal_pin' in r.body) && r.body.pppoe_password_set === true);
    r = await admin('/api/clients/1', { method: 'PUT', body: JSON.stringify({ name: 'Juan Dela Cruz', contact: '09171234567', email: 'juan@test.ph', due_day: 15, pppoe_username: 'juan01', pppoe_password: '', gps_lat: 14.5995, gps_lng: 120.9842 }) });
    check('blank client edit keeps the existing PPPoE password', r.status === 200);
    r = await admin('/api/clients/1');
    check('preserved PPPoE password remains configured but masked', r.body.pppoe_password_set === true && !JSON.stringify(r.body).includes('router-secret-123'));
    r = await admin('/api/clients/quality');
    check('client data-quality queue identifies incomplete profiles', r.status === 200
      && r.body.summary.total >= 1 && Array.isArray(r.body.clients)
      && r.body.clients.some(c => c.id === 1 && c.issues.includes('address')));
    r = await admin('/api/clients/1/overview');
    check('Client 360 read model returns billing support asset and message sections', r.status === 200
      && r.body.client.id === 1 && Array.isArray(r.body.invoices) && Array.isArray(r.body.payments)
      && Array.isArray(r.body.tickets) && Array.isArray(r.body.assets) && Array.isArray(r.body.messages));
    r = await admin('/api/clients/collections-queue');
    check('collections queue keeps billing state separate from service state', r.status === 200
      && r.body.clients.some(c => c.id === 1 && typeof c.billing_state === 'string')
      && Object.hasOwn(r.body.summary, 'outstanding_amount'));
    r = await admin('/api/clients/bulk', { method: 'POST', body: JSON.stringify({ ids: [1], action: 'assign_barangay', value: 'Test Barangay' }) });
    check('bulk client action updates only the selected current clients', r.status === 200 && r.body.updated === 1
      && (await admin('/api/clients/1')).body.barangay === 'Test Barangay');
    r = await admin('/api/clients/sync-health');
    check('MikroTik drift inspection fails clearly when no router is configured', r.status === 503 && /No enabled PPPoE/.test(r.body.error || ''));
    r = await admin('/api/plans', { method: 'POST', body: JSON.stringify({ name: 'Fiber 10', speed_down: 10, speed_up: 10, price: 999, code: '10M' }) });
    check('create plan with code', r.status === 200);
    r = await admin('/api/plans');
    check('plan code stored', r.status === 200 && r.body.some(p => p.code === '10M'));
    r = await admin('/api/clients/1');
    check('next_due_date computed', r.status === 200 && /^\d{4}-\d{2}-\d{2}$/.test(r.body.next_due_date || ''));
    const dueBeforeGraceExtension = r.body.next_due_date;
    r = await admin('/api/clients/1/extend-grace', { method: 'POST', body: JSON.stringify({ reason: 'Customer requested five additional days' }) });
    const firstGraceUntil = r.body.grace_until;
    const firstGraceClient = (await admin('/api/clients/1')).body;
    check('client grace button adds exactly five days without moving the due date', r.status === 200
      && r.body.days_added === 5 && firstGraceClient.grace_until === firstGraceUntil
      && firstGraceClient.next_due_date === dueBeforeGraceExtension
      && (new Date(firstGraceUntil + 'T00:00:00') - new Date(r.body.base_grace_until + 'T00:00:00')) / 86400000 === 5);
    r = await admin('/api/clients/1/extend-grace', { method: 'POST', body: JSON.stringify({ reason: 'Approved second extension' }) });
    check('repeated client grace extensions accumulate in fixed five-day increments', r.status === 200
      && r.body.previous_grace_until === firstGraceUntil
      && (new Date(r.body.grace_until + 'T00:00:00') - new Date(firstGraceUntil + 'T00:00:00')) / 86400000 === 5);
    r = await admin('/api/clients/1/suspend', { method: 'POST', body: '{}' });
    const unchangedWithoutRouter = await admin('/api/clients/1');
    check('real-time suspension fails closed when no router can confirm it', r.status === 503 && unchangedWithoutRouter.body.status === 'active');
    r = await admin('/api/clients/1', { method: 'PUT', body: JSON.stringify({ status: 'suspended' }) });
    check('generic client edit cannot bypass real-time RouterOS suspension', r.status === 409);
    r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({ client_id: 1, amount: 999, due_date: '2026-07-15' }) });
    check('create invoice', r.status === 200);
    r = await admin('/api/invoices/1/pay', { method: 'PUT', body: JSON.stringify({ method: 'gcash', reference: 'TEST-REF' }) });
    check('pay invoice', r.status === 200);
    const graceAfterSettlement = (await admin('/api/clients/1')).body.grace_until;
    check('settling the account clears its temporary grace extension', graceAfterSettlement == null);
    r = await admin('/api/invoices/payments/history?client_id=1');
    check('payment history tracks one client with invoice and receipt detail', r.status === 200
      && r.body.length === 1 && r.body[0].client_id === 1 && r.body[0].invoice_id === 1
      && r.body[0].method === 'gcash' && r.body[0].reference === 'TEST-REF');
    r = await admin('/api/invoices/payments/history?from=2026-09-30&to=2026-09-01');
    check('payment history rejects a reversed date range', r.status === 400);
    r = await admin('/api/clients');
    const billedClient = (r.body || []).find(c => c.id === 1) || {};
    check('client list carries invoice tracking totals', billedClient.invoice_count === 1
      && billedClient.open_invoice_count === 0 && billedClient.outstanding_amount === 0
      && !!billedClient.last_payment_date, JSON.stringify(billedClient).slice(0, 180));
    r = await admin('/api/invoices/1');
    check('invoice marked paid', r.status === 200 && r.body.status === 'paid');
    r = await admin('/api/invoices/1/pay', { method: 'PUT', body: JSON.stringify({ method: 'cash' }) });
    check('double-pay is a no-op', r.status === 200);
    r = await admin('/api/analytics/payment-methods');
    check('payment shows in analytics', r.status === 200 && r.body.some(m => m.method === 'gcash' && m.count === 1));
    r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({ client_id: 1, amount: -10, due_date: '2026-07-15' }) });
    check('invoice API rejects a non-positive amount', r.status === 400);
    r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({ client_id: 1, amount: 100, due_date: '2026-02-31' }) });
    check('invoice API rejects an impossible local date', r.status === 400);
    const dueBeforeOtherCharge = (await admin('/api/clients/1')).body.next_due_date;
    r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({ client_id: 1, amount: 125, due_date: '2026-08-15', advances_due_date: false, notes: 'Router replacement fee' }) });
    const otherChargeId = r.body.id;
    check('manual non-service charge records its billing behavior', r.status === 200 && otherChargeId > 0);
    const invoiceIssueDate = (await admin('/api/invoices/1')).body.issue_date;
    const invoiceIssueMonth = invoiceIssueDate.slice(0, 7);
    r = await admin('/api/invoices?month=' + invoiceIssueMonth + '&sort=amount&dir=asc');
    check('monthly sales-invoice API filters and sorts amount ascending', r.status === 200 && r.body.length === 2 && r.body[0].amount === 125 && r.body[1].amount === 999);
    r = await admin('/api/invoices?from=' + invoiceIssueDate + '&to=' + invoiceIssueDate + '&sort=client&dir=asc');
    check('sales-invoice date range includes both boundary dates', r.status === 200 && r.body.length === 2);
    r = await admin('/api/invoices?from=2026-08-31&to=2026-08-01');
    check('sales-invoice API rejects a reversed date range', r.status === 400);
    r = await admin('/api/invoices?status=overdue');
    const overdueInvoiceRow = (r.body || []).find(i => i.id === otherChargeId);
    check('overdue sales-invoice view uses due date and carries printable client identity', r.status === 200 && overdueInvoiceRow
      && Object.hasOwn(overdueInvoiceRow, 'account_no') && Object.hasOwn(overdueInvoiceRow, 'pppoe_username')
      && Object.hasOwn(overdueInvoiceRow, 'client_status'));
    r = await admin('/api/invoices?status=due');
    check('due-client print feed returns collectible rows and excludes paid or void invoices', r.status === 200
      && r.body.some(i => i.id === otherChargeId)
      && r.body.every(i => i.status !== 'paid' && i.status !== 'void'));
    const nonPaymentPrintDb = new DatabaseSync(path.join(tmp, 'test.db'));
    nonPaymentPrintDb.prepare("UPDATE clients SET status='non-payment' WHERE id=1").run();
    nonPaymentPrintDb.close();
    r = await admin('/api/invoices/non-payment-clients');
    const nonPaymentPrintRow = (r.body || []).find(c => c.id === 1);
    check('non-payment print feed returns one aggregated client row', r.status === 200 && nonPaymentPrintRow
      && nonPaymentPrintRow.client_status === 'non-payment'
      && Object.hasOwn(nonPaymentPrintRow, 'address') && Object.hasOwn(nonPaymentPrintRow, 'plan_name')
      && !Object.hasOwn(nonPaymentPrintRow, 'pppoe_username')
      && nonPaymentPrintRow.open_bill_count >= 1 && nonPaymentPrintRow.outstanding_amount >= 125);
    const nonPaymentPrintRestoreDb = new DatabaseSync(path.join(tmp, 'test.db'));
    nonPaymentPrintRestoreDb.prepare("UPDATE clients SET status='active' WHERE id=1").run();
    nonPaymentPrintRestoreDb.close();
    r = await admin('/api/invoices/' + otherChargeId + '/pay', { method: 'PUT', body: JSON.stringify({ amount: 125, method: 'cash', date: 'not-a-date' }) });
    check('payment API rejects an invalid local date', r.status === 400);
    r = await admin('/api/invoices/' + otherChargeId + '/pay', { method: 'PUT', body: JSON.stringify({ amount: 125, method: 'cash', date: '2026-08-23' }) });
    const dueAfterOtherCharge = (await admin('/api/clients/1')).body.next_due_date;
    check('paying a non-service charge does not move the subscription due date', r.status === 200 && dueAfterOtherCharge === dueBeforeOtherCharge);
    r = await admin('/api/invoices/' + otherChargeId, { method: 'PUT', body: JSON.stringify({ status: 'unpaid' }) });
    check('generic invoice edit cannot bypass the payment lifecycle', r.status === 409);
    r = await admin('/api/invoices/' + otherChargeId, { method: 'DELETE' });
    check('paid financial invoice cannot be deleted', r.status === 409);
    r = await admin('/api/clients/1', { method: 'DELETE' });
    check('client with financial history cannot be deleted', r.status === 409);
    r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({
      name: 'Rolling Due Date Test', contact: '09170000002', due_day: 15, auto_due_from_payment: true,
    }) });
    const rollingDueClientId = r.body.id;
    check('create fixed-day client even when legacy rolling option is requested', r.status === 200 && rollingDueClientId > 0);
    let rollingDueClient = (await admin('/api/clients/' + rollingDueClientId)).body;
    const rollingOriginalDue = rollingDueClient.next_due_date;
    check('last-payment due-date adjustment is forced off', rollingDueClient.auto_due_from_payment === 0);
    r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({
      client_id: rollingDueClientId, amount: 200, due_date: '2026-10-15', notes: 'Rolling due date test',
    }) });
    const rollingInvoiceId = r.body.id;
    r = await admin('/api/invoices/' + rollingInvoiceId + '/pay', { method: 'PUT', body: JSON.stringify({
      amount: 100, method: 'cash', date: '2026-10-08',
    }) });
    rollingDueClient = (await admin('/api/clients/' + rollingDueClientId)).body;
    check('partial payment does not adjust the client due date', r.status === 200
      && rollingDueClient.due_day === 15 && rollingDueClient.next_due_date === rollingOriginalDue);
    r = await admin('/api/invoices/' + rollingInvoiceId + '/pay', { method: 'PUT', body: JSON.stringify({
      amount: 100, method: 'cash', date: '2026-10-09',
    }) });
    rollingDueClient = (await admin('/api/clients/' + rollingDueClientId)).body;
    check('full service payment advances one fixed billing cycle without adopting payment day', r.status === 200
      && rollingDueClient.due_day === 15 && rollingDueClient.next_due_date > rollingOriginalDue
      && rollingDueClient.next_due_date.endsWith('-15'));
    const fixedDueAfterFirstFullPayment = rollingDueClient.next_due_date;
    r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({
      client_id: rollingDueClientId, amount: 50, due_date: '2026-11-09', notes: 'Backdated receipt test',
    }) });
    const backdatedInvoiceId = r.body.id;
    r = await admin('/api/invoices/' + backdatedInvoiceId + '/pay', { method: 'PUT', body: JSON.stringify({
      amount: 50, method: 'cash', date: '2026-10-05',
    }) });
    rollingDueClient = (await admin('/api/clients/' + rollingDueClientId)).body;
    check('backdated receipt advances another fixed cycle without changing due day', r.status === 200
      && rollingDueClient.due_day === 15 && rollingDueClient.next_due_date > fixedDueAfterFirstFullPayment
      && rollingDueClient.next_due_date.endsWith('-15'));
    r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({
      name: 'First Month Free Test', contact: '09170000003', install_date: '2026-10-09', due_day: 15,
      pppoe_username: 'onboarding-free', pppoe_password: 'PlainOnboard!42',
    }) });
    const freeMonthCreate = r.body;
    const freeMonthClientId = r.body.id;
    const freeMonthClient = (await admin('/api/clients/' + freeMonthClientId)).body;
    check('new installation receives at least one full free month before first billing', r.status === 200
      && freeMonthClient.install_date === '2026-10-09' && freeMonthClient.due_day === 15
      && freeMonthClient.next_due_date === '2026-11-15' && freeMonthClient.intro_free_until === '2026-11-15');
    check('new installation defaults to fixed-day billing after the free month',
      freeMonthClient.auto_due_from_payment === 0);
    check('new client response publishes onboarding and first-bill context',
      freeMonthCreate.account_no === freeMonthClient.account_no
      && freeMonthCreate.onboarding?.first_month_free === true
      && freeMonthCreate.onboarding?.first_bill_date === '2026-11-15'
      && freeMonthCreate.onboarding?.rolling_due_date === false
      && freeMonthCreate.onboarding?.portal_path === '/customer');
    r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({
      name: 'No Intro Promotion Test', contact: '09170000004', install_date: '2026-10-09', due_day: 15,
      free_first_month: false, auto_due_from_payment: false,
    }) });
    const noPromoClient = (await admin('/api/clients/' + r.body.id)).body;
    check('direct API callers cannot bypass the mandatory first free month', r.status === 200
      && noPromoClient.intro_free_until === '2026-11-15' && noPromoClient.next_due_date === '2026-11-15'
      && noPromoClient.due_day === 15 && noPromoClient.auto_due_from_payment === 0);
    r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({ name: 'Archive Workflow Test', contact: '09170000001' }) });
    const archiveClientId = r.body.id;
    r = await admin('/api/clients/' + archiveClientId + '/archive', { method: 'POST', body: JSON.stringify({ reason: 'Duplicate application' }) });
    const archivedClient = await admin('/api/clients/' + archiveClientId);
    check('client archive preserves the record and marks it inactive', r.status === 200 && archivedClient.body.status === 'inactive');
    r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({ name: 'Unused Removal Test', contact: '09170000005' }) });
    const removableClientId = r.body.id;
    r = await admin('/api/clients/' + removableClientId, { method: 'DELETE' });
    const removedClient = await admin('/api/clients/' + removableClientId);
    check('unused client can be permanently removed', r.status === 200 && removedClient.status === 404);
    const dupA = await admin('/api/clients', { method: 'POST', body: JSON.stringify({ name: 'Duplicate Merge Test', contact: '09170000006' }) });
    const dupB = await admin('/api/clients', { method: 'POST', body: JSON.stringify({ name: 'Duplicate Merge Test', contact: '09170000007' }) });
    r = await admin('/api/clients/merge-preview', { method: 'POST', body: JSON.stringify({ survivor_id: dupA.body.id, source_ids: [dupB.body.id] }) });
    check('duplicate merge previews the survivor sources and affected records without mutation', r.status === 200
      && r.body.survivor.id === dupA.body.id && r.body.sources.length === 1);
    r = await admin('/api/clients/merge', { method: 'POST', body: JSON.stringify({ survivor_id: dupA.body.id, source_ids: [dupB.body.id], confirm: 'MERGE CLIENTS' }) });
    const mergedList = await admin('/api/clients');
    const mergedSource = await admin('/api/clients/' + dupB.body.id);
    check('duplicate merge keeps one current profile and recoverable source marker', r.status === 200
      && mergedList.body.some(c => c.id === dupA.body.id) && !mergedList.body.some(c => c.id === dupB.body.id)
      && mergedSource.body.merged_into_id === dupA.body.id && mergedSource.body.status === 'inactive');
    await admin('/api/clients/' + dupA.body.id, { method: 'DELETE' });

    // ── Advance collections: old-balance-first, then one invoice per prepaid month ──
    console.log('\nAdvance collections:');
    r = await admin('/api/plans', { method: 'POST', body: JSON.stringify({ name: 'Advance 850', speed_down: 20, speed_up: 20, price: 850, billing_cycle: 'monthly' }) });
    const advPlanId = r.body.id;
    check('create monthly plan for advance collection', r.status === 200 && advPlanId > 0);
    r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({ name: 'T Advance Subscriber', contact: '09171112222', due_day: 15, plan_id: advPlanId, monthly_amount: 850 }) });
    const advClientId = r.body.id;
    r = await admin('/api/clients/' + advClientId);
    const advOriginalDue = r.body.next_due_date;
    check('advance subscriber has a billing anchor', r.status === 200 && /^\d{4}-\d{2}-\d{2}$/.test(advOriginalDue || ''));
    r = await fetch(BASE + `/api/portal/public/advance-preview?q=09171112222&months=2`);
    const publicAdvPreview = await r.json();
    check('public pay portal previews advance months without staff authentication', r.status === 200
      && publicAdvPreview.months_ahead === 2 && publicAdvPreview.monthly_rate === 850
      && publicAdvPreview.advance_total === 1700 && !publicAdvPreview.client);
    r = await fetch(BASE + `/api/portal/public/advance-preview?q=09171112222&months=13`);
    check('public pay portal rejects more than 12 advance months', r.status === 400);
    r = await fetch(BASE + `/api/portal/public/lookup?q=${advClientId}`);
    check('public pay portal does not expose accounts through sequential client ids', r.status === 404);
    r = await fetch(BASE + '/api/portal/public/lookup?q=2222');
    check('public pay portal rejects short phone fragments', r.status === 404);
    r = await fetch(BASE + '/api/portal/public/lookup?q=09171112222');
    const secureLookup = await r.json();
    check('public account lookup returns no internal client id', r.status === 200 && secureLookup.client && secureLookup.client.id == null);
    r = await fetch(BASE + '/api/portal/public/advance-qrph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: '09171112222', months: 2, expected_total: 1 }) });
    check('public advance QR rejects a stale displayed total before contacting PayMongo', r.status === 409);
    r = await fetch(BASE + '/api/portal/public/advance-qrph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: advClientId, account: '09171112222', months: 2, expected_total: 1700 }) });
    check('public advance QR refuses a raw client id', r.status === 400);
    r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({ name: 'T Custom Advance', contact: '09171112223', due_day: 18, plan_id: advPlanId, monthly_amount: 850 }) });
    const customAdvClientId = r.body.id;
    r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({ client_id: customAdvClientId, amount: 400, due_date: '2026-07-18', issue_date: '2026-07-01', notes: 'Custom advance allocation test' }) });
    const customAdvInvoiceId = r.body.id;
    r = await fetch(BASE + '/api/portal/public/paylink', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: '09171112222', invoice_id: customAdvInvoiceId }) });
    check('public pay link cannot use another subscriber invoice id', r.status === 404);
    r = await fetch(BASE + '/api/portal/public/qrph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: '09171112222', invoice_id: customAdvInvoiceId }) });
    check('public invoice QR cannot use another subscriber invoice id', r.status === 404);
    r = await fetch(BASE + '/api/portal/public/proof', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: '09171112222', invoice_id: customAdvInvoiceId, amount: 400, image: 'data:image/png;base64,iVBORw0KGgo=' }) });
    check('payment proof cannot be attached to another subscriber invoice', r.status === 400);
    r = await admin(`/api/collections/advance/custom-preview?client_id=${customAdvClientId}&amount=1000`);
    check('custom advance preview clears open bills oldest-first and shows remaining credit', r.status === 200 && r.body.outstanding_applied === 400 && r.body.credit_amount === 600 && r.body.amount_received === 1000);
    const customAdvKey = 'test-custom-advance-001';
    r = await admin('/api/collections/advance/custom', { method: 'POST', body: JSON.stringify({ client_id: customAdvClientId, amount: 1000, expected_total: 1000, method: 'cash', date: '2026-08-22', idempotency_key: customAdvKey }) });
    const customAdvBatch = r.body;
    check('custom advance posts one atomic receipt with invoice and account-credit allocations', r.status === 201 && customAdvBatch.kind === 'custom_credit' && customAdvBatch.total_amount === 1000 && customAdvBatch.allocations.some(x => x.allocation_type === 'account_credit' && x.amount === 600));
    r = await admin('/api/clients/' + customAdvClientId);
    check('custom advance leaves the unallocated amount on the client account', r.status === 200 && r.body.balance === 600);
    r = await admin('/api/collections/advance/custom', { method: 'POST', body: JSON.stringify({ client_id: customAdvClientId, amount: 1000, expected_total: 1000, method: 'cash', date: '2026-08-22', idempotency_key: customAdvKey }) });
    check('custom advance retry reopens the same receipt without duplicating credit', r.status === 200 && r.body.duplicate === true && r.body.id === customAdvBatch.id);
    r = await admin('/api/collections/advance/' + customAdvBatch.id + '/void', { method: 'POST', body: JSON.stringify({ reason: 'Custom cashier correction', date: '2026-08-22' }) });
    const customDb = new DatabaseSync(path.join(tmp, 'test.db'));
    const customClientAfterVoid = customDb.prepare('SELECT balance FROM clients WHERE id=?').get(customAdvClientId);
    const customInvoiceAfterVoid = customDb.prepare('SELECT status FROM invoices WHERE id=?').get(customAdvInvoiceId);
    customDb.close();
    check('custom advance reversal removes unused credit and reopens the settled invoice', r.status === 200 && customClientAfterVoid.balance === 0 && customInvoiceAfterVoid.status === 'unpaid');
    r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({ client_id: advClientId, amount: 400, due_date: '2026-07-15', issue_date: '2026-07-01', notes: 'Advance allocation test arrears' }) });
    const advOldInvoiceId = r.body.id;
    r = await admin(`/api/collections/advance/preview?client_id=${advClientId}&months=3`);
    const advPreview = r.body;
    check('advance preview clears open balance then prices whole months', r.status === 200 && advPreview.outstanding_total === 400 && advPreview.advance_total === 2550 && advPreview.total_amount === 2950 && advPreview.future.length === 3);
    r = await admin('/api/collections/advance', { method: 'POST', body: JSON.stringify({ client_id: advClientId, months_ahead: 3, expected_total: 1, method: 'cash', date: '2026-08-22', idempotency_key: 'test-advance-stale-001' }) });
    check('stale advance preview is rejected before any allocation', r.status === 409 && r.body.current_total === 2950);
    const advanceKey = 'test-advance-post-001';
    r = await admin('/api/collections/advance', { method: 'POST', body: JSON.stringify({ client_id: advClientId, months_ahead: 3, expected_total: 2950, method: 'gcash', reference: 'ADV-GC-001', date: '2026-08-22', idempotency_key: advanceKey }) });
    const advanceBatch = r.body;
    check('advance payment posts one atomic receipt', r.status === 201 && advanceBatch.total_amount === 2950 && advanceBatch.allocations.length === 4 && advanceBatch.status === 'posted');
    r = await admin('/api/clients/' + advClientId);
    check('advance payment moves the next bill through arrears plus prepaid months', r.status === 200 && r.body.next_due_date === advPreview.final_next_due_date);
    r = await admin('/api/collections/advance', { method: 'POST', body: JSON.stringify({ client_id: advClientId, months_ahead: 3, expected_total: 2950, method: 'gcash', reference: 'ADV-GC-001', date: '2026-08-22', idempotency_key: advanceKey }) });
    check('retry key reopens the same receipt without duplicate money', r.status === 200 && r.body.duplicate === true && r.body.id === advanceBatch.id);
    r = await admin('/api/collections/advance/history');
    check('advance history exposes grouped receipt and paid-through dates', r.status === 200 && r.body.items.some(x => x.id === advanceBatch.id && x.final_next_due_date === advPreview.final_next_due_date));

    const advDb = new DatabaseSync(path.join(tmp, 'test.db'));
    const advAllocated = advDb.prepare('SELECT ROUND(SUM(amount),2) s,COUNT(*) n FROM payments WHERE batch_id=? AND reverses_payment_id IS NULL').get(advanceBatch.id);
    const advFuture = advDb.prepare("SELECT COUNT(*) n FROM invoices WHERE payment_batch_id=? AND status='paid'").get(advanceBatch.id).n;
    check('receipt allocations sum exactly and create one paid invoice per future month', advAllocated.s === 2950 && advAllocated.n === 4 && advFuture === 3);
    r = await admin('/api/collections/advance/' + advanceBatch.id + '/void', { method: 'POST', body: JSON.stringify({ reason: 'x' }) });
    check('advance reversal requires an audit reason', r.status === 400);
    r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({ client_id: advClientId, amount: 50, due_date: '2027-01-15', issue_date: '2026-08-22', notes: 'Later payment guard test' }) });
    const advLaterInvoiceId = r.body.id;
    await admin('/api/invoices/' + advLaterInvoiceId + '/pay', { method: 'PUT', body: JSON.stringify({ amount: 50, method: 'cash', date: '2026-08-22' }) });
    r = await admin('/api/collections/advance/' + advanceBatch.id + '/void', { method: 'POST', body: JSON.stringify({ reason: 'Cashier correction', date: '2026-08-22' }) });
    check('advance reversal refuses to roll past a newer customer payment', r.status === 409 && /newer activity|posted after/.test(r.body.error || ''));
    advDb.prepare('DELETE FROM payments WHERE invoice_id=?').run(advLaterInvoiceId);
    advDb.prepare('DELETE FROM invoices WHERE id=?').run(advLaterInvoiceId);
    advDb.prepare('UPDATE clients SET next_due_date=? WHERE id=?').run(advPreview.final_next_due_date, advClientId);
    r = await admin('/api/collections/advance/' + advanceBatch.id + '/void', { method: 'POST', body: JSON.stringify({ reason: 'Cashier correction', date: '2026-08-22' }) });
    check('whole-batch reversal succeeds after newer activity is removed', r.status === 200 && r.body.status === 'void' && r.body.already_void === false);
    const advNet = advDb.prepare('SELECT ROUND(SUM(amount),2) s FROM payments WHERE batch_id=?').get(advanceBatch.id).s;
    const advOld = advDb.prepare('SELECT status FROM invoices WHERE id=?').get(advOldInvoiceId);
    const advVoidedFuture = advDb.prepare("SELECT COUNT(*) n FROM invoices WHERE payment_batch_id=? AND status='void'").get(advanceBatch.id).n;
    const advRestoredDue = advDb.prepare('SELECT next_due_date FROM clients WHERE id=?').get(advClientId).next_due_date;
    check('reversal nets receipt to zero, reopens arrears, voids future bills, and restores due date', advNet === 0 && advOld.status === 'unpaid' && advVoidedFuture === 3 && advRestoredDue === advOriginalDue);
    advDb.close();
    r = await admin('/api/accounting/journal/sync-income', { method: 'POST', body: '{}' });
    check('accounting sync posts both advance receipts and reversal rows', r.status === 200 && r.body.payments >= 8);
    r = await admin('/api/accounting/reports/trial-balance');
    check('trial balance stays balanced after advance reversal', r.status === 200 && r.body.balanced === true && r.body.total_debit === r.body.total_credit);

    // ── Audit ─────────────────────────────────────────────────────────────
    console.log('\nAudit:');
    r = await admin('/api/users/audit-log?limit=50');
    const entries = Array.isArray(r.body) ? r.body : [];
    check('audit log has entries', entries.length >= 3);
    check('audit redacts passwords', !JSON.stringify(entries).includes('acct123'));

    // ── Gateway & SMS webhook security ────────────────────────────────────
    console.log('\nGateway & SMS:');
    r = await admin('/api/gateway/status');
    check('gateway status', r.status === 200 && r.body.provider === 'xendit');
    r = await admin('/api/sms/status');
    check('sms status', r.status === 200 && typeof r.body.enabled === 'boolean');
    r = await admin('/api/sms/templates');
    check('sms templates', r.status === 200 && !!r.body.due_reminder);
    {
      const reminderDb = new DatabaseSync(path.join(tmp, 'test.db'));
      const previousGrace = reminderDb.prepare("SELECT value FROM settings WHERE key='billing_grace_days'").get();
      const dates = reminderDb.prepare("SELECT date('now','localtime','+10 days') client_due, date('now','localtime','+2 days') invoice_due, date('now','localtime','+10 days') grace_end, date('now','localtime','+15 days') extended_grace").get();
      reminderDb.prepare("INSERT INTO settings(key,value) VALUES('billing_grace_days','8') ON CONFLICT(key) DO UPDATE SET value='8'").run();
      reminderDb.prepare(`INSERT INTO clients (id,name,contact,status,due_day,next_due_date,auto_due_from_payment)
        VALUES (900080,'Fixed Billing SMS Test','09171234567','active',15,?,1)`).run(dates.client_due);
      reminderDb.prepare(`INSERT INTO invoices (id,client_id,amount,status,due_date,advances_due_date)
        VALUES (900080,900080,500,'partial',?,1)`).run(dates.invoice_due);
      reminderDb.prepare(`INSERT INTO payments (id,invoice_id,client_id,amount,method,date)
        VALUES (900080,900080,900080,100,'cash',date('now','localtime'))`).run();
      reminderDb.close();
      r = await admin('/api/sms/reminders/preview?days_before=3');
      const rollingReminder = (r.body.rows || []).find(x => x.id === 900080) || {};
      check('SMS reminders use the fixed invoice due date even with a legacy rolling flag',
        r.status === 200 && rollingReminder.due_date === dates.invoice_due && rollingReminder.days_over <= 0,
        JSON.stringify(rollingReminder));
      check('SMS reminders use remaining balance and configured grace-end date',
        rollingReminder.amount === 400 && rollingReminder.grace_days === 8
        && rollingReminder.grace_end === dates.grace_end && rollingReminder.days_left === 8,
        JSON.stringify(rollingReminder));
      const reminderExtensionDb = new DatabaseSync(path.join(tmp, 'test.db'));
      reminderExtensionDb.prepare('UPDATE clients SET grace_until=? WHERE id=900080').run(dates.extended_grace);
      reminderExtensionDb.close();
      r = await admin('/api/sms/reminders/preview?days_before=3');
      const extendedReminder = (r.body.rows || []).find(x => x.id === 900080) || {};
      check('SMS reminders honor a client-specific grace extension', r.status === 200
        && extendedReminder.grace_end === dates.extended_grace && extendedReminder.grace_days === 13
        && extendedReminder.days_left === 13, JSON.stringify(extendedReminder));
      r = await admin('/api/sms/templates/preview');
      check('default due reminder tells the subscriber when grace ends', r.status === 200
        && r.body.templates.due_reminder.as_sent.includes('2026-07-23')
        && r.body.templates.due_reminder.as_sent.includes('billing dot test slash pay'));
      const reminderCleanup = new DatabaseSync(path.join(tmp, 'test.db'));
      reminderCleanup.prepare('DELETE FROM payments WHERE id=900080').run();
      reminderCleanup.prepare('DELETE FROM invoices WHERE id=900080').run();
      reminderCleanup.prepare('DELETE FROM clients WHERE id=900080').run();
      if (previousGrace) reminderCleanup.prepare("UPDATE settings SET value=? WHERE key='billing_grace_days'").run(previousGrace.value);
      else reminderCleanup.prepare("DELETE FROM settings WHERE key='billing_grace_days'").run();
      reminderCleanup.close();
    }

    const unsignedXendit = JSON.stringify({ external_id: 'unknown', status: 'PAID' });
    const unsignedPaymongo = JSON.stringify({ data: { type: 'checkout_session.payment.paid', data: {
      id: 'unknown', attributes: { status: 'paid', amount: 100 },
    } } });
    const unsignedSms = JSON.stringify({ event: 'test:ignored', payload: {} });
    r = await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: unsignedXendit });
    check('Xendit webhook fails closed without verification token', r.status === 503);
    r = await fetch(BASE + '/api/paymongo/webhook/paymongo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: unsignedPaymongo });
    check('PayMongo webhook fails closed without signing secret', r.status === 503);
    r = await fetch(BASE + '/api/sms/gw-webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: unsignedSms });
    check('SMS webhook fails closed without signing secret', r.status === 503);

    r = await admin('/api/integrations', { method: 'PUT', body: JSON.stringify({
      XENDIT_CALLBACK_TOKEN: TEST_XENDIT_TOKEN,
      PAYMONGO_SECRET_KEY: 'sk_test_unit_only',
      PAYMONGO_WEBHOOK_SECRET: TEST_PAYMONGO_SECRET,
      SMS_GW_WEBHOOK_SECRET: TEST_SMS_SECRET,
    }) });
    check('webhook verification secrets can be configured', r.status === 200 && r.body.saved === 4);

    // The public advance path must execute the complete native QR workflow, not
    // merely render static markup. PayMongo is pointed at the local mock server.
    let qrPreviewRes = await fetch(BASE + '/api/portal/public/advance-preview?q=09171112222&months=1');
    const qrPreview = await qrPreviewRes.json();
    const mockRequestStart = paymongoMock.requests.length;
    let nativeQrRes = await fetch(BASE + '/api/portal/public/advance-qrph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: '09171112222', months: 1, expected_total: qrPreview.total_amount }) });
    const nativeQr = await nativeQrRes.json();
    const nativeRequests = paymongoMock.requests.slice(mockRequestStart);
    const intentReq = nativeRequests.find(x => x.method === 'POST' && x.url === '/v1/payment_intents');
    const methodReq = nativeRequests.find(x => x.method === 'POST' && x.url === '/v1/payment_methods');
    const attachReq = nativeRequests.find(x => x.method === 'POST' && /\/attach$/.test(x.url));
    check('automatic advance QR completes intent, method and attach workflow', nativeQrRes.status === 200
      && /^pi_/.test(nativeQr.intent_id || '') && /^data:image\//.test(nativeQr.qr_image || '')
      && !!intentReq && !!methodReq && !!attachReq);
    check('automatic QR requests use stable idempotency keys and attach the client key',
      [intentReq, methodReq, attachReq].every(x => x && x.idempotency)
      && attachReq.body?.data?.attributes?.client_key === 'pi_client_mock_secret'
      && methodReq.body?.data?.attributes?.expiry_seconds === 1800);
    {
      const qrDb = new DatabaseSync(path.join(tmp, 'test.db'));
      const row = qrDb.prepare('SELECT * FROM gateway_transactions WHERE external_id=?').get(nativeQr.intent_id);
      const raw = JSON.parse(row.raw || '{}');
      raw.expires_at = new Date(Date.now() - 60000).toISOString();
      qrDb.prepare('UPDATE gateway_transactions SET raw=? WHERE id=?').run(JSON.stringify(raw), row.id);
      qrDb.close();
    }
    const expiredQrRes = await fetch(BASE + '/api/portal/public/qrph-status?intent=' + encodeURIComponent(nativeQr.intent_id));
    const expiredQr = await expiredQrRes.json();
    {
      const qrDb = new DatabaseSync(path.join(tmp, 'test.db'));
      const row = qrDb.prepare('SELECT status FROM gateway_transactions WHERE external_id=?').get(nativeQr.intent_id);
      check('locally expired QR stops being reusable even if PayMongo still says awaiting_next_action',
        expiredQrRes.status === 200 && expiredQr.expired === true && row.status === 'expired');
      qrDb.prepare('DELETE FROM gateway_transactions WHERE external_id=?').run(nativeQr.intent_id);
      qrDb.close();
    }

    // Regular non-payment portal QR: one verified request covers every currently
    // open invoice, using each invoice's remaining balance (not its face amount).
    // The browser and API carry an expected_total snapshot so a newly posted
    // payment can never silently leave a stale QR on screen.
    {
      r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({
        name: 'T Portal Balance QR', contact: '09171112224', due_day: 15,
        plan_id: advPlanId, monthly_amount: 850,
      }) });
      const balanceClientId = r.body.id;
      r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({
        client_id: balanceClientId, amount: 1000, issue_date: '2026-05-01',
        due_date: '2026-05-15', advances_due_date: false, notes: 'Portal aggregate first invoice',
      }) });
      const firstBalanceInvoiceId = r.body.id;
      r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({
        client_id: balanceClientId, amount: 400, issue_date: '2026-06-01',
        due_date: '2026-06-15', advances_due_date: false, notes: 'Portal aggregate second invoice',
      }) });
      const secondBalanceInvoiceId = r.body.id;
      r = await admin('/api/invoices/' + firstBalanceInvoiceId + '/pay', { method: 'PUT', body: JSON.stringify({
        amount: 250, method: 'cash', date: '2026-08-20',
      }) });
      check('regular balance fixture accepts a partial payment', r.status === 200 && r.body.message === 'Marked as paid');

      let balanceLookupRes = await fetch(BASE + '/api/portal/public/lookup?q=09171112224');
      let balanceLookup = await balanceLookupRes.json();
      const firstOpen = (balanceLookup.invoices || []).find(x => x.id === firstBalanceInvoiceId);
      const secondOpen = (balanceLookup.invoices || []).find(x => x.id === secondBalanceInvoiceId);
      check('public balance snapshot uses each invoice remaining amount', balanceLookupRes.status === 200
        && firstOpen?.balance === 750 && secondOpen?.balance === 400);
      check('public balance snapshot totals multiple open invoices exactly', balanceLookup.total_due === 1150);

      const balanceIdBypassStart = paymongoMock.requests.length;
      const balanceQrIdBypass = await fetch(BASE + '/api/portal/public/balance-qrph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: balanceClientId, account: '09171112224', expected_total: 1150 }) });
      const balanceLinkIdBypass = await fetch(BASE + '/api/portal/public/balance-paylink', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: balanceClientId, account: '09171112224', expected_total: 1150 }) });
      check('public aggregate-balance endpoints refuse raw client ids before contacting a provider',
        balanceQrIdBypass.status === 400 && balanceLinkIdBypass.status === 400
        && paymongoMock.requests.length === balanceIdBypassStart);

      const firstBalanceRequestStart = paymongoMock.requests.length;
      let balanceQrRes = await fetch(BASE + '/api/portal/public/balance-qrph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: '09171112224', expected_total: 1150 }) });
      let balanceQr = await balanceQrRes.json();
      const firstBalanceRequests = paymongoMock.requests.slice(firstBalanceRequestStart);
      const firstBalanceIntentReq = firstBalanceRequests.find(x => x.method === 'POST' && x.url === '/v1/payment_intents');
      const firstBalanceTx = (() => {
        const tdb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
        try { return tdb.prepare('SELECT amount,purpose,status,meta FROM gateway_transactions WHERE external_id=?').get(balanceQr.intent_id); }
        finally { tdb.close(); }
      })();
      check('regular QR charges the exact aggregate remaining balance', balanceQrRes.status === 200
        && balanceQr.amount === 1150 && balanceQr.preview?.total_amount === 1150
        && balanceQr.preview?.open_invoice_count === 2
        && firstBalanceIntentReq?.body?.data?.attributes?.amount === 115000
        && firstBalanceTx?.amount === 1150 && firstBalanceTx?.purpose === 'balance_payment');
      check('regular QR preview preserves oldest-first invoice remainders',
        balanceQr.preview?.invoices?.[0]?.invoice_id === firstBalanceInvoiceId
        && balanceQr.preview.invoices[0].remaining === 750
        && balanceQr.preview.invoices[1]?.invoice_id === secondBalanceInvoiceId
        && balanceQr.preview.invoices[1].remaining === 400);

      const initialBalanceIntent = balanceQr.intent_id;
      const crossAdvancePreviewRes = await fetch(BASE + '/api/portal/public/advance-preview?q=09171112224&months=1');
      const crossAdvancePreview = await crossAdvancePreviewRes.json();
      const crossAdvanceStart = paymongoMock.requests.length;
      const crossAdvanceRes = await fetch(BASE + '/api/portal/public/advance-qrph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: '09171112224', months: 1, expected_total: crossAdvancePreview.total_amount }) });
      const crossAdvanceQr = await crossAdvanceRes.json();
      const crossAdvanceRequests = paymongoMock.requests.slice(crossAdvanceStart);
      const afterAdvanceStates = (() => {
        const tdb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
        try { return tdb.prepare('SELECT external_id,purpose,status FROM gateway_transactions WHERE external_id IN (?,?) ORDER BY id')
          .all(initialBalanceIntent, crossAdvanceQr.intent_id); }
        finally { tdb.close(); }
      })();
      check('switching from balance QR to advance QR cancels the prior client request',
        crossAdvancePreviewRes.status === 200 && crossAdvanceRes.status === 200
        && crossAdvanceQr.intent_id !== initialBalanceIntent
        && crossAdvanceRequests.some(x => x.method === 'POST' && x.url === '/v1/payment_intents/' + initialBalanceIntent + '/cancel')
        && afterAdvanceStates.find(x => x.external_id === initialBalanceIntent)?.status === 'expired'
        && afterAdvanceStates.find(x => x.external_id === crossAdvanceQr.intent_id)?.status === 'pending');

      const crossBalanceStart = paymongoMock.requests.length;
      const crossBalanceRes = await fetch(BASE + '/api/portal/public/balance-qrph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: '09171112224', expected_total: 1150 }) });
      const crossBalanceQr = await crossBalanceRes.json();
      const crossBalanceRequests = paymongoMock.requests.slice(crossBalanceStart);
      const afterBalanceStates = (() => {
        const tdb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
        try { return tdb.prepare('SELECT external_id,purpose,status FROM gateway_transactions WHERE external_id IN (?,?,?) ORDER BY id')
          .all(initialBalanceIntent, crossAdvanceQr.intent_id, crossBalanceQr.intent_id); }
        finally { tdb.close(); }
      })();
      check('switching back to balance QR cancels advance QR and leaves only one pending request',
        crossBalanceRes.status === 200 && crossBalanceQr.intent_id !== crossAdvanceQr.intent_id
        && crossBalanceRequests.some(x => x.method === 'POST' && x.url === '/v1/payment_intents/' + crossAdvanceQr.intent_id + '/cancel')
        && afterBalanceStates.find(x => x.external_id === crossAdvanceQr.intent_id)?.status === 'expired'
        && afterBalanceStates.filter(x => x.status === 'pending').length === 1
        && afterBalanceStates.find(x => x.external_id === crossBalanceQr.intent_id)?.status === 'pending');
      balanceQr = crossBalanceQr;

      const reuseIntentCount = paymongoMock.requests.filter(x => x.method === 'POST' && x.url === '/v1/payment_intents').length;
      let reusedBalanceQrRes = await fetch(BASE + '/api/portal/public/balance-qrph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: '09171112224', expected_total: 1150 }) });
      let reusedBalanceQr = await reusedBalanceQrRes.json();
      check('unchanged pending balance QR is reused without another provider intent', reusedBalanceQrRes.status === 200
        && reusedBalanceQr.reused === true && reusedBalanceQr.intent_id === balanceQr.intent_id
        && paymongoMock.requests.filter(x => x.method === 'POST' && x.url === '/v1/payment_intents').length === reuseIntentCount);

      r = await admin('/api/invoices/' + secondBalanceInvoiceId + '/pay', { method: 'PUT', body: JSON.stringify({
        amount: 100, method: 'cash', date: '2026-08-21',
      }) });
      check('second invoice accepts a partial payment while a QR is pending', r.status === 200 && r.body.message === 'Marked as paid');
      const staleProviderStart = paymongoMock.requests.length;
      let staleBalanceQrRes = await fetch(BASE + '/api/portal/public/balance-qrph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: '09171112224', expected_total: 1150 }) });
      let staleBalanceQr = await staleBalanceQrRes.json();
      check('stale regular-balance total is rejected before contacting PayMongo', staleBalanceQrRes.status === 409
        && staleBalanceQr.current_total === 1050 && paymongoMock.requests.length === staleProviderStart);

      const replacementStart = paymongoMock.requests.length;
      let changedBalanceQrRes = await fetch(BASE + '/api/portal/public/balance-qrph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: '09171112224', expected_total: 1050 }) });
      let changedBalanceQr = await changedBalanceQrRes.json();
      const replacementRequests = paymongoMock.requests.slice(replacementStart);
      const changedIntentReq = replacementRequests.find(x => x.method === 'POST' && x.url === '/v1/payment_intents');
      const cancelledOldIntent = replacementRequests.some(x => x.method === 'POST'
        && x.url === '/v1/payment_intents/' + balanceQr.intent_id + '/cancel');
      const oldBalanceTx = (() => {
        const tdb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
        try { return tdb.prepare('SELECT status FROM gateway_transactions WHERE external_id=?').get(balanceQr.intent_id); }
        finally { tdb.close(); }
      })();
      check('a changed balance retires the old QR and creates a correctly priced replacement', changedBalanceQrRes.status === 200
        && changedBalanceQr.intent_id !== balanceQr.intent_id && changedBalanceQr.amount === 1050
        && changedIntentReq?.body?.data?.attributes?.amount === 105000
        && cancelledOldIntent && oldBalanceTx?.status === 'expired');

      {
        const tdb = new DatabaseSync(path.join(tmp, 'test.db'));
        const row = tdb.prepare('SELECT id,raw FROM gateway_transactions WHERE external_id=?').get(changedBalanceQr.intent_id);
        const raw = JSON.parse(row.raw || '{}');
        raw.expires_at = new Date(Date.now() - 60000).toISOString();
        tdb.prepare('UPDATE gateway_transactions SET raw=? WHERE id=?').run(JSON.stringify(raw), row.id);
        tdb.close();
      }
      let expiredBalanceRes = await fetch(BASE + '/api/portal/public/qrph-status?intent=' + encodeURIComponent(changedBalanceQr.intent_id));
      const expiredBalance = await expiredBalanceRes.json();
      let freshBalanceQrRes = await fetch(BASE + '/api/portal/public/balance-qrph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: '09171112224', expected_total: 1050 }) });
      const freshBalanceQr = await freshBalanceQrRes.json();
      check('an expired regular-balance QR is replaced instead of reused', expiredBalanceRes.status === 200
        && expiredBalance.expired === true && freshBalanceQrRes.status === 200
        && freshBalanceQr.intent_id !== changedBalanceQr.intent_id && freshBalanceQr.reused !== true);

      const paidIntent = paymongoMock.intents.get(freshBalanceQr.intent_id);
      if (paidIntent) paidIntent.status = 'succeeded';
      let paidBalanceRes = await fetch(BASE + '/api/portal/public/qrph-status?intent=' + encodeURIComponent(freshBalanceQr.intent_id));
      const paidBalance = await paidBalanceRes.json();
      let settledSnapshot;
      {
        const tdb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
        const allocations = tdb.prepare(`SELECT invoice_id,amount,batch_id FROM payments
          WHERE client_id=? AND batch_id IS NOT NULL ORDER BY id`).all(balanceClientId);
        settledSnapshot = {
          tx: tdb.prepare('SELECT status,meta FROM gateway_transactions WHERE external_id=?').get(freshBalanceQr.intent_id),
          invoices: tdb.prepare('SELECT id,status FROM invoices WHERE id IN (?,?) ORDER BY due_date,id').all(firstBalanceInvoiceId, secondBalanceInvoiceId),
          allocations,
          batch: allocations[0]?.batch_id ? tdb.prepare('SELECT kind,total_amount FROM payment_batches WHERE id=?').get(allocations[0].batch_id) : null,
          client: tdb.prepare('SELECT balance FROM clients WHERE id=?').get(balanceClientId),
          paymentCount: tdb.prepare('SELECT COUNT(*) n FROM payments WHERE client_id=?').get(balanceClientId).n,
        };
        tdb.close();
      }
      check('successful regular QR polling settles all open invoices oldest-first', paidBalanceRes.status === 200 && paidBalance.paid === true
        && settledSnapshot.tx?.status === 'paid'
        && settledSnapshot.invoices.length === 2 && settledSnapshot.invoices.every(x => x.status === 'paid')
        && settledSnapshot.allocations.length === 2
        && settledSnapshot.allocations[0].invoice_id === firstBalanceInvoiceId && settledSnapshot.allocations[0].amount === 750
        && settledSnapshot.allocations[1].invoice_id === secondBalanceInvoiceId && settledSnapshot.allocations[1].amount === 300
        && settledSnapshot.allocations[0].batch_id === settledSnapshot.allocations[1].batch_id
        && settledSnapshot.batch?.kind === 'balance_payment' && settledSnapshot.batch.total_amount === 1050
        && settledSnapshot.client?.balance === 0);
      let paidBalanceAgainRes = await fetch(BASE + '/api/portal/public/qrph-status?intent=' + encodeURIComponent(freshBalanceQr.intent_id));
      const paidBalanceAgain = await paidBalanceAgainRes.json();
      const paymentCountAfterRetry = (() => {
        const tdb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
        try { return tdb.prepare('SELECT COUNT(*) n FROM payments WHERE client_id=?').get(balanceClientId).n; }
        finally { tdb.close(); }
      })();
      check('regular QR status polling is idempotent after settlement', paidBalanceAgainRes.status === 200
        && paidBalanceAgain.paid === true && paymentCountAfterRetry === settledSnapshot.paymentCount);

      const cleanupDb = new DatabaseSync(path.join(tmp, 'test.db'));
      cleanupDb.prepare('DELETE FROM gateway_transactions WHERE external_id IN (?,?,?,?,?)')
        .run(initialBalanceIntent, crossAdvanceQr.intent_id, balanceQr.intent_id, changedBalanceQr.intent_id, freshBalanceQr.intent_id);
      cleanupDb.prepare('DELETE FROM payments WHERE client_id=?').run(balanceClientId);
      cleanupDb.prepare('DELETE FROM invoices WHERE client_id=?').run(balanceClientId);
      cleanupDb.prepare('DELETE FROM payment_batches WHERE client_id=?').run(balanceClientId);
      cleanupDb.prepare('DELETE FROM clients WHERE id=?').run(balanceClientId);
      cleanupDb.close();
    }

    // Hosted Checkout is the regular-balance fallback when native QR creation is
    // unavailable. It must use the same aggregate remaining amount and snapshot.
    {
      r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({
        name: 'T Portal Balance Checkout', contact: '09171112225', due_day: 15,
        plan_id: advPlanId, monthly_amount: 850,
      }) });
      const checkoutClientId = r.body.id;
      r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({
        client_id: checkoutClientId, amount: 600, issue_date: '2026-05-01',
        due_date: '2026-05-15', advances_due_date: false, notes: 'Portal checkout fallback',
      }) });
      const checkoutInvoiceId = r.body.id;
      await admin('/api/invoices/' + checkoutInvoiceId + '/pay', { method: 'PUT', body: JSON.stringify({
        amount: 100, method: 'cash', date: '2026-08-20',
      }) });
      const checkoutRequestStart = paymongoMock.requests.length;
      let balanceCheckoutRes = await fetch(BASE + '/api/portal/public/balance-paylink', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: '09171112225', expected_total: 500 }) });
      const balanceCheckout = await balanceCheckoutRes.json();
      const checkoutReq = paymongoMock.requests.slice(checkoutRequestStart)
        .find(x => x.method === 'POST' && x.url === '/v2/checkout_sessions');
      const checkoutTx = (() => {
        const tdb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
        try { return tdb.prepare("SELECT external_id,amount,purpose,status FROM gateway_transactions WHERE provider='paymongo' AND purpose='balance_payment' AND checkout_url=? ORDER BY id DESC LIMIT 1").get(balanceCheckout.checkout_url); }
        finally { tdb.close(); }
      })();
      check('hosted checkout fallback charges the same aggregate remaining balance', balanceCheckoutRes.status === 200
        && /^https:\/\/checkout\.test\/cs_mock/.test(balanceCheckout.checkout_url || '')
        && balanceCheckout.preview?.total_amount === 500
        && checkoutReq?.body?.data?.attributes?.line_items?.[0]?.amount === 50000
        && checkoutTx?.amount === 500 && checkoutTx?.purpose === 'balance_payment' && checkoutTx?.status === 'pending');

      const cleanupDb = new DatabaseSync(path.join(tmp, 'test.db'));
      cleanupDb.prepare('DELETE FROM gateway_transactions WHERE external_id=?').run(checkoutTx.external_id);
      cleanupDb.prepare('DELETE FROM payments WHERE client_id=?').run(checkoutClientId);
      cleanupDb.prepare('DELETE FROM invoices WHERE client_id=?').run(checkoutClientId);
      cleanupDb.prepare('DELETE FROM payment_batches WHERE client_id=?').run(checkoutClientId);
      cleanupDb.prepare('DELETE FROM clients WHERE id=?').run(checkoutClientId);
      cleanupDb.close();
    }

    // An invoice-less manual receipt represents an account-level payment. Admin
    // verification must allocate it across all open invoices oldest-first and a
    // repeated verify request must return the same batch without posting twice.
    {
      r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({
        name: 'T Portal Aggregate Proof', contact: '09171112226', due_day: 15,
        plan_id: advPlanId, monthly_amount: 850,
      }) });
      const proofClientId = r.body.id;
      r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({
        client_id: proofClientId, amount: 300, issue_date: '2026-03-01',
        due_date: '2026-03-15', advances_due_date: false, notes: 'Aggregate proof first invoice',
      }) });
      const firstProofInvoiceId = r.body.id;
      r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({
        client_id: proofClientId, amount: 500, issue_date: '2026-04-01',
        due_date: '2026-04-15', advances_due_date: false, notes: 'Aggregate proof second invoice',
      }) });
      const secondProofInvoiceId = r.body.id;
      const proofUploadRes = await fetch(BASE + '/api/portal/public/proof', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: '09171112226', invoice_id: null, amount: 800, method: 'gcash',
          reference: 'AGG-PROOF-001', image: 'data:image/png;base64,iVBORw0KGgo=' }) });
      const proofUpload = await proofUploadRes.json();
      const storedProof = (() => {
        const tdb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
        try { return tdb.prepare('SELECT client_id,invoice_id,amount,status FROM payment_proofs WHERE id=?').get(proofUpload.id); }
        finally { tdb.close(); }
      })();
      check('manual aggregate proof is stored at account level without choosing one invoice',
        proofUploadRes.status === 200 && storedProof?.client_id === proofClientId
        && storedProof.invoice_id == null && storedProof.amount === 800 && storedProof.status === 'pending');

      const proofVerifyRes = await admin('/api/portal/admin/proofs/' + proofUpload.id + '/verify', { method: 'POST', body: '{}' });
      const proofVerify = proofVerifyRes.body;
      const proofBatchId = proofVerify.payment?.id;
      const proofSnapshot = (() => {
        const tdb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
        try {
          return {
            proof: tdb.prepare('SELECT status FROM payment_proofs WHERE id=?').get(proofUpload.id),
            invoices: tdb.prepare('SELECT id,status FROM invoices WHERE id IN (?,?) ORDER BY due_date,id').all(firstProofInvoiceId, secondProofInvoiceId),
            allocations: tdb.prepare('SELECT invoice_id,amount,batch_id FROM payments WHERE batch_id=? ORDER BY id').all(proofBatchId),
            count: tdb.prepare('SELECT COUNT(*) n FROM payments WHERE client_id=?').get(proofClientId).n,
          };
        } finally { tdb.close(); }
      })();
      check('verifying an aggregate proof allocates multiple invoices oldest-first',
        proofVerifyRes.status === 200 && proofVerify.ok === true && proofVerify.already_verified === false
        && proofVerify.invoice_id == null && proofVerify.payment?.kind === 'balance_payment'
        && proofVerify.payment?.total_amount === 800 && proofSnapshot.proof?.status === 'verified'
        && proofSnapshot.invoices.length === 2 && proofSnapshot.invoices.every(x => x.status === 'paid')
        && proofSnapshot.allocations.length === 2
        && proofSnapshot.allocations[0].invoice_id === firstProofInvoiceId && proofSnapshot.allocations[0].amount === 300
        && proofSnapshot.allocations[1].invoice_id === secondProofInvoiceId && proofSnapshot.allocations[1].amount === 500
        && proofSnapshot.allocations.every(x => x.batch_id === proofBatchId));

      const proofRetryRes = await admin('/api/portal/admin/proofs/' + proofUpload.id + '/verify', { method: 'POST', body: '{}' });
      const proofPaymentCountAfterRetry = (() => {
        const tdb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
        try { return tdb.prepare('SELECT COUNT(*) n FROM payments WHERE client_id=?').get(proofClientId).n; }
        finally { tdb.close(); }
      })();
      check('aggregate proof verification retry returns the original batch without duplicate payments',
        proofRetryRes.status === 200 && proofRetryRes.body.ok === true && proofRetryRes.body.already_verified === true
        && proofRetryRes.body.payment?.id === proofBatchId && proofPaymentCountAfterRetry === proofSnapshot.count);

      const cleanupDb = new DatabaseSync(path.join(tmp, 'test.db'));
      cleanupDb.prepare('DELETE FROM payment_proofs WHERE id=?').run(proofUpload.id);
      cleanupDb.prepare('DELETE FROM payments WHERE client_id=?').run(proofClientId);
      cleanupDb.prepare('DELETE FROM invoices WHERE client_id=?').run(proofClientId);
      cleanupDb.prepare('DELETE FROM payment_batches WHERE client_id=?').run(proofClientId);
      cleanupDb.prepare('DELETE FROM clients WHERE id=?').run(proofClientId);
      cleanupDb.close();
    }

    r = await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'x-callback-token': 'wrong-token',
    }, body: unsignedXendit });
    check('Xendit rejects an invalid callback token', r.status === 401);
    r = await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'x-callback-token': TEST_XENDIT_TOKEN,
    }, body: unsignedXendit });
    check('verified Xendit webhook continues to transaction validation', r.status === 404);

    const signPaymongo = (body, ts = Math.floor(Date.now() / 1000)) => ({
      ts,
      header: `t=${ts},te=${crypto.createHmac('sha256', TEST_PAYMONGO_SECRET).update(ts + '.' + body).digest('hex')},li=`,
    });
    let pmSig = signPaymongo(unsignedPaymongo);
    r = await fetch(BASE + '/api/paymongo/webhook/paymongo', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'paymongo-signature': pmSig.header.replace(/te=[^,]+/, 'te=' + '0'.repeat(64)),
    }, body: unsignedPaymongo });
    check('PayMongo rejects an invalid signature', r.status === 401);
    pmSig = signPaymongo(unsignedPaymongo, Math.floor(Date.now() / 1000) - 1200);
    r = await fetch(BASE + '/api/paymongo/webhook/paymongo', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'paymongo-signature': pmSig.header,
    }, body: unsignedPaymongo });
    check('PayMongo rejects a stale signed webhook', r.status === 401);
    pmSig = signPaymongo(unsignedPaymongo);
    r = await fetch(BASE + '/api/paymongo/webhook/paymongo', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'paymongo-signature': pmSig.header,
    }, body: unsignedPaymongo });
    check('verified PayMongo webhook continues to transaction validation', r.status === 404);

    const smsTs = String(Math.floor(Date.now() / 1000));
    const smsSignature = crypto.createHmac('sha256', TEST_SMS_SECRET).update(unsignedSms + smsTs).digest('hex');
    r = await fetch(BASE + '/api/sms/gw-webhook', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'x-timestamp': smsTs, 'x-signature': '0'.repeat(64),
    }, body: unsignedSms });
    check('SMS webhook rejects an invalid signature', r.status === 401);
    r = await fetch(BASE + '/api/sms/gw-webhook', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'x-timestamp': smsTs, 'x-signature': smsSignature,
    }, body: unsignedSms });
    check('SMS webhook accepts a current valid signature', r.status === 200);

    // Both gateways share one transaction table. A valid callback from one provider
    // must never be able to settle a row created by the other provider.
    const testDb = new DatabaseSync(path.join(tmp, 'test.db'));
    try {
      testDb.prepare(`INSERT INTO gateway_transactions
        (invoice_id,provider,external_id,provider_ref,amount,status)
        VALUES (1,'paymongo','pm-provider-owned','PM-REF',100,'pending')`).run();
      r = await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'x-callback-token': TEST_XENDIT_TOKEN,
      }, body: JSON.stringify({ external_id: 'pm-provider-owned', status: 'PAID' }) });
      const pmOwned = testDb.prepare("SELECT status FROM gateway_transactions WHERE external_id='pm-provider-owned'").get();
      check('Xendit cannot settle a PayMongo transaction', r.status === 404 && pmOwned.status === 'pending');

      testDb.prepare(`INSERT INTO gateway_transactions
        (invoice_id,provider,external_id,provider_ref,amount,status)
        VALUES (1,'xendit','xendit-provider-owned','XD-REF',100,'pending')`).run();
      const crossBody = JSON.stringify({ data: { type: 'checkout_session.payment.paid', data: {
        id: 'xendit-provider-owned', attributes: { status: 'paid', amount: 100 },
      } } });
      pmSig = signPaymongo(crossBody);
      r = await fetch(BASE + '/api/paymongo/webhook/paymongo', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'paymongo-signature': pmSig.header,
      }, body: crossBody });
      const xdOwned = testDb.prepare("SELECT status FROM gateway_transactions WHERE external_id='xendit-provider-owned'").get();
      check('PayMongo cannot settle a Xendit transaction', r.status === 404 && xdOwned.status === 'pending');

      testDb.prepare("INSERT INTO clients (id,name,status) VALUES (900001,'Atomic Gateway Test','active')").run();
      testDb.prepare("INSERT INTO invoices (id,client_id,amount,status,due_date) VALUES (900020,900001,100,'unpaid','2026-07-15')").run();
      testDb.prepare("INSERT INTO invoices (id,client_id,amount,status,due_date) VALUES (900021,900001,100,'paid','2026-07-15')").run();
      testDb.prepare(`INSERT INTO gateway_transactions (invoice_id,provider,external_id,amount,status)
        VALUES (900020,'paymongo','cs_paidpoll',100,'pending')`).run();
      testDb.prepare(`INSERT INTO gateway_transactions (invoice_id,provider,external_id,amount,status,created_at)
        VALUES (900021,'paymongo','cs_obsolete',100,'pending','2026-01-01 00:00:00')`).run();
      testDb.prepare(`INSERT INTO gateway_transactions (invoice_id,provider,external_id,amount,status,purpose,created_at)
        VALUES (NULL,'paymongo','link_gone',100,'pending','vendo_topup','2026-01-01 00:00:00')`).run();
      testDb.prepare(`INSERT INTO gateway_transactions (invoice_id,provider,external_id,amount,status,purpose,created_at)
        VALUES (NULL,'paymongo','link_paidtopup',100,'pending','vendo_topup','2026-01-01 00:00:00')`).run();
      const pollRequestStart = paymongoMock.requests.length;
      r = await admin('/api/paymongo/sync', { method: 'POST', body: '{}' });
      const pollRows = testDb.prepare("SELECT external_id,status FROM gateway_transactions WHERE external_id IN ('cs_paidpoll','cs_obsolete','link_gone','link_paidtopup')").all();
      const pollStatus = Object.fromEntries(pollRows.map(row => [row.external_id, row.status]));
      check('PayMongo poll recognizes a paid Payment nested in an active Checkout Session', r.status === 200
        && pollStatus.cs_paidpoll === 'paid' && testDb.prepare('SELECT status FROM invoices WHERE id=900020').get().status === 'paid'
        && testDb.prepare('SELECT COUNT(*) n FROM payments WHERE invoice_id=900020').get().n === 1);
      check('PayMongo poll retires an active checkout whose invoice is already paid', pollStatus.cs_obsolete === 'expired'
        && paymongoMock.requests.slice(pollRequestStart).some(x => x.method === 'POST' && x.url === '/v1/checkout_sessions/cs_obsolete/expire'));
      check('PayMongo poll treats provider HTTP 410 as an expired request', pollStatus.link_gone === 'expired');
      check('captured retired vendo money is flagged for manual allocation', pollStatus.link_paidtopup === 'paid_unapplied');
      testDb.prepare("DELETE FROM gateway_transactions WHERE external_id IN ('cs_paidpoll','cs_obsolete','link_gone','link_paidtopup')").run();
      testDb.prepare('DELETE FROM payments WHERE invoice_id=900020').run();
      testDb.prepare('DELETE FROM invoices WHERE id IN (900020,900021)').run();

      // The gateway transaction may already be paid even when its first asynchronous
      // RouterOS restore failed. Every checker run must repair that access drift without
      // posting another payment or reconnecting clients who are still overdue.
      testDb.prepare(`INSERT INTO plans (id,name,code,speed_down,speed_up,price,billing_cycle,mikrotik_profile)
        VALUES (900090,'Paid Restore Plan','PAID-RESTORE',100,100,850,'monthly','PLAN-PAID')`).run();
      testDb.prepare(`INSERT INTO clients
        (id,name,status,plan_id,pppoe_username,pppoe_password,due_day,next_due_date)
        VALUES (900002,'Paid Access Retry','non-payment',900090,'paid-access-retry','test-password',15,'2026-10-15')`).run();
      testDb.prepare("INSERT INTO invoices (id,client_id,amount,status,due_date,paid_date) VALUES (900022,900002,100,'paid','2026-08-15','2026-08-15')").run();
      testDb.prepare(`INSERT INTO clients
        (id,name,status,plan_id,pppoe_username,pppoe_password,due_day,next_due_date)
        VALUES (900006,'Still Overdue Access','non-payment',900090,'still-overdue-access','test-password',15,'2026-01-15')`).run();
      testDb.prepare("INSERT INTO invoices (id,client_id,amount,status,due_date) VALUES (900023,900006,100,'unpaid','2026-01-15')").run();
      testDb.prepare(`INSERT INTO mikrotik_routers
        (id,name,host,port,username,password,enabled,nonpay_profile,role)
        VALUES (900001,'Payment Access Mock',?,80,'mock','mock',1,'non-payment','pppoe')`).run(`127.0.0.1:${ROUTER_MOCK_PORT}`);
      routerMock.state.secrets = [];
      r = await admin(`/api/mikrotik/routers/900001/sync-client/${freeMonthClientId}`, { method: 'POST', body: '{}' });
      const onboardingSecret = routerMock.state.secrets.find(row => row.name === 'onboarding-free');
      check('new-client PPPoE provisioning sends the decrypted password to RouterOS', r.status === 200
        && r.body.action === 'created' && onboardingSecret?.password === 'PlainOnboard!42');
      routerMock.state.secrets = [
        { '.id': '*PAID1', name: 'paid-access-retry', service: 'pppoe', profile: 'non-payment', disabled: 'false' },
        { '.id': '*DUE1', name: 'still-overdue-access', service: 'pppoe', profile: 'non-payment', disabled: 'false' },
      ];
      routerMock.state.active = [
        { '.id': '*SESSION1', name: 'paid-access-retry' },
        { '.id': '*SESSION2', name: 'still-overdue-access' },
      ];
      r = await admin('/api/paymongo/sync', { method: 'POST', body: '{}' });
      const restoredSecret = routerMock.state.secrets.find(row => row.name === 'paid-access-retry');
      check('payment checker restores the paid client plan and enables PPPoE', r.status === 200
        && restoredSecret?.profile === 'PLAN-PAID' && restoredSecret?.disabled === 'false', JSON.stringify(r.body));
      check('payment checker drops only the stale non-payment session so the CPE reconnects',
        !routerMock.state.active.some(row => row.name === 'paid-access-retry'));
      check('payment checker marks non-payment access active only after RouterOS verification',
        testDb.prepare('SELECT status FROM clients WHERE id=900002').get().status === 'active'
        && !!testDb.prepare("SELECT 1 FROM mikrotik_sync_log WHERE action='paid_auto_reconnect' AND target='paid-access-retry' AND status='ok'").get()
        && /access [1-9][0-9]* restored/.test(r.body.result || ''), JSON.stringify(r.body));
      check('payment checker does not reconnect a client who still has an overdue invoice',
        testDb.prepare('SELECT status FROM clients WHERE id=900006').get().status === 'non-payment'
        && routerMock.state.secrets.find(row => row.name === 'still-overdue-access')?.profile === 'non-payment'
        && routerMock.state.active.some(row => row.name === 'still-overdue-access'));
      testDb.prepare('DELETE FROM mikrotik_routers WHERE id=900001').run();
      testDb.prepare('DELETE FROM invoices WHERE id IN (900022,900023)').run();
      testDb.prepare('DELETE FROM clients WHERE id IN (900002,900006)').run();
      testDb.prepare('DELETE FROM plans WHERE id=900090').run();

      testDb.prepare("INSERT INTO invoices (id,client_id,amount,status,due_date) VALUES (900001,900001,100,'unpaid','2026-07-15')").run();
      testDb.prepare(`INSERT INTO gateway_transactions (invoice_id,provider,external_id,amount,status)
        VALUES (900001,'xendit','atomic-xendit',100,'pending')`).run();
      const atomicBody = JSON.stringify({ external_id: 'atomic-xendit', status: 'PAID', paid_amount: 100, payment_id: 'atomic-pay-1' });
      r = await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'x-callback-token': TEST_XENDIT_TOKEN,
      }, body: atomicBody });
      const atomicTx = testDb.prepare("SELECT status FROM gateway_transactions WHERE external_id='atomic-xendit'").get();
      const atomicInv = testDb.prepare('SELECT status FROM invoices WHERE id=900001').get();
      const atomicPayments = testDb.prepare('SELECT COUNT(*) n FROM payments WHERE invoice_id=900001').get().n;
      check('gateway transaction and invoice settle together', r.status === 200 && atomicTx.status === 'paid' && atomicInv.status === 'paid' && atomicPayments === 1);
      await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'x-callback-token': TEST_XENDIT_TOKEN,
      }, body: atomicBody });
      check('duplicate paid gateway event creates no second payment', testDb.prepare('SELECT COUNT(*) n FROM payments WHERE invoice_id=900001').get().n === 1);

      // A verified online advance payment must create the whole allocation batch and mark
      // the gateway row paid in one transaction. Webhook retries must remain idempotent.
      testDb.prepare("INSERT INTO clients (id,name,status,plan_id,due_day,next_due_date,monthly_amount) VALUES (900003,'Gateway Advance Test','active',?,15,'2026-09-15',850)").run(advPlanId);
      const advanceMeta = JSON.stringify({ client_id: 900003, months_ahead: 1, expected_total: 850,
        outstanding_total: 0, previous_next_due_date: '2026-09-15', final_next_due_date: '2026-10-15' });
      testDb.prepare(`INSERT INTO gateway_transactions (invoice_id,provider,external_id,amount,status,purpose,meta)
        VALUES (NULL,'xendit','atomic-advance',850,'pending','advance_payment',?)`).run(advanceMeta);
      const advanceGatewayBody = JSON.stringify({ external_id: 'atomic-advance', status: 'PAID', paid_amount: 850, payment_id: 'atomic-advance-pay-1' });
      r = await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'x-callback-token': TEST_XENDIT_TOKEN,
      }, body: advanceGatewayBody });
      const onlineBatch = testDb.prepare("SELECT * FROM payment_batches WHERE client_id=900003 AND status='posted'").get();
      const onlineTx = testDb.prepare("SELECT status FROM gateway_transactions WHERE external_id='atomic-advance'").get();
      const onlineClient = testDb.prepare('SELECT next_due_date FROM clients WHERE id=900003').get();
      check('verified gateway advance settles one atomic future-month batch', r.status === 200 && onlineTx.status === 'paid'
        && onlineBatch.total_amount === 850 && onlineClient.next_due_date === '2026-10-15'
        && testDb.prepare("SELECT COUNT(*) n FROM invoices WHERE client_id=900003 AND payment_batch_id=? AND status='paid'").get(onlineBatch.id).n === 1);
      await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'x-callback-token': TEST_XENDIT_TOKEN,
      }, body: advanceGatewayBody });
      check('duplicate advance webhook creates no second batch', testDb.prepare("SELECT COUNT(*) n FROM payment_batches WHERE client_id=900003").get().n === 1);

      // Native QR Ph sends a payment resource (`pay_...`) whose attributes point
      // back to our stored Payment Intent (`pi_...`). That correlation must settle
      // the same atomic advance path and remain idempotent on webhook retries.
      testDb.prepare("INSERT INTO clients (id,name,status,plan_id,due_day,next_due_date,monthly_amount) VALUES (900004,'PayMongo QR Advance Test','active',?,15,'2026-09-15',850)").run(advPlanId);
      const pmQrMeta = JSON.stringify({ client_id: 900004, months_ahead: 1, expected_total: 850,
        outstanding_total: 0, previous_next_due_date: '2026-09-15', final_next_due_date: '2026-10-15' });
      testDb.prepare(`INSERT INTO gateway_transactions (invoice_id,provider,external_id,provider_ref,amount,status,channel,purpose,meta)
        VALUES (NULL,'paymongo','pi_atomicqradvance','ADVQR-TEST',850,'pending','qrph','advance_payment',?)`).run(pmQrMeta);
      const pmQrPaidBody = JSON.stringify({ data: { id: 'evt_atomicqradvance', type: 'event', attributes: {
        type: 'payment.paid', data: { id: 'pay_atomicqradvance', type: 'payment', attributes: {
          status: 'paid', amount: 85000, currency: 'PHP', payment_intent_id: 'pi_atomicqradvance', source: { type: 'qrph' },
        } },
      } } });
      pmSig = signPaymongo(pmQrPaidBody);
      r = await fetch(BASE + '/api/paymongo/webhook/paymongo', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'paymongo-signature': pmSig.header,
      }, body: pmQrPaidBody });
      const pmQrBatch = testDb.prepare("SELECT * FROM payment_batches WHERE client_id=900004 AND status='posted'").get();
      check('PayMongo QR payment correlates by payment_intent_id and settles the advance', r.status === 200
        && testDb.prepare("SELECT status FROM gateway_transactions WHERE external_id='pi_atomicqradvance'").get().status === 'paid'
        && pmQrBatch && pmQrBatch.total_amount === 850
        && testDb.prepare('SELECT next_due_date FROM clients WHERE id=900004').get().next_due_date === '2026-10-15');
      await fetch(BASE + '/api/paymongo/webhook/paymongo', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'paymongo-signature': pmSig.header,
      }, body: pmQrPaidBody });
      check('duplicate PayMongo QR webhook creates no second advance batch',
        testDb.prepare('SELECT COUNT(*) n FROM payment_batches WHERE client_id=900004').get().n === 1);

      // A customer can pay after staff changes the plan/rate or posts another
      // invoice. The captured money must still be accounted for atomically:
      // current arrears first, then the remainder as visible account credit.
      testDb.prepare("INSERT INTO clients (id,name,status,plan_id,due_day,next_due_date,monthly_amount,balance) VALUES (900005,'Gateway Drift Test','active',?,15,'2026-09-15',850,0)").run(advPlanId);
      const driftMeta = JSON.stringify({ client_id: 900005, months_ahead: 1, expected_total: 850,
        outstanding_total: 0, previous_next_due_date: '2026-09-15', final_next_due_date: '2026-10-15' });
      testDb.prepare(`INSERT INTO gateway_transactions (invoice_id,provider,external_id,amount,status,purpose,meta)
        VALUES (NULL,'xendit','advance-state-drift',850,'pending','advance_payment',?)`).run(driftMeta);
      testDb.prepare('UPDATE clients SET monthly_amount=900 WHERE id=900005').run();
      const driftBody = JSON.stringify({ external_id: 'advance-state-drift', status: 'PAID', paid_amount: 850, payment_id: 'drift-pay-1' });
      r = await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'x-callback-token': TEST_XENDIT_TOKEN,
      }, body: driftBody });
      const driftTx = testDb.prepare("SELECT status,meta FROM gateway_transactions WHERE external_id='advance-state-drift'").get();
      const driftBatch = testDb.prepare('SELECT * FROM payment_batches WHERE client_id=900005').get();
      const driftClient = testDb.prepare('SELECT balance,next_due_date FROM clients WHERE id=900005').get();
      check('captured advance payment survives billing-state drift as account credit', r.status === 200
        && driftTx.status === 'paid' && JSON.parse(driftTx.meta).settlement_mode === 'custom_credit_fallback'
        && driftBatch?.kind === 'custom_credit' && driftBatch.total_amount === 850
        && driftClient.balance === 850 && driftClient.next_due_date === '2026-09-15');
      await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'x-callback-token': TEST_XENDIT_TOKEN,
      }, body: driftBody });
      check('retry after billing-state drift does not duplicate account credit',
        testDb.prepare('SELECT COUNT(*) n FROM payment_batches WHERE client_id=900005').get().n === 1
        && testDb.prepare('SELECT balance FROM clients WHERE id=900005').get().balance === 850);

      // If even the safe credit allocation is impossible (for example corrupt
      // metadata), retain proof that money was captured and alert operations
      // instead of falsely leaving the transaction pending/unpaid.
      testDb.prepare(`INSERT INTO gateway_transactions (invoice_id,provider,external_id,amount,status,purpose,meta)
        VALUES (NULL,'xendit','advance-needs-review',850,'pending','advance_payment','{bad')`).run();
      const needsReviewBody = JSON.stringify({ external_id: 'advance-needs-review', status: 'PAID', paid_amount: 850, payment_id: 'review-pay-1' });
      r = await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'x-callback-token': TEST_XENDIT_TOKEN,
      }, body: needsReviewBody });
      const needsReviewTx = testDb.prepare("SELECT status,meta FROM gateway_transactions WHERE external_id='advance-needs-review'").get();
      check('unallocatable captured payment is flagged paid_unapplied for manual review', r.status === 200
        && needsReviewTx.status === 'paid_unapplied'
        && JSON.parse(needsReviewTx.meta).settlement_mode === 'manual_review'
        && testDb.prepare("SELECT status FROM ops_health WHERE component='gateway_reconciliation'").get()?.status === 'error');
      await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'x-callback-token': TEST_XENDIT_TOKEN,
      }, body: needsReviewBody });
      check('manual-review payment remains idempotent on webhook retry',
        testDb.prepare("SELECT status FROM gateway_transactions WHERE external_id='advance-needs-review'").get().status === 'paid_unapplied');

      testDb.prepare("INSERT INTO invoices (id,client_id,amount,status,due_date) VALUES (900010,900001,100,'unpaid','2026-07-15')").run();
      testDb.prepare(`INSERT INTO gateway_transactions (invoice_id,provider,external_id,amount,status)
        VALUES (900010,'xendit','atomic-failure',100,'pending')`).run();
      r = await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'x-callback-token': TEST_XENDIT_TOKEN,
      }, body: JSON.stringify({ external_id: 'atomic-failure', status: 'PAID', paid_amount: 'not-a-number' }) });
      check('failed invoice settlement rolls gateway status back to pending', r.status === 500 && testDb.prepare("SELECT status FROM gateway_transactions WHERE external_id='atomic-failure'").get().status === 'pending');
      r = await fetch(BASE + '/api/gateway/webhook/xendit', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'x-callback-token': TEST_XENDIT_TOKEN,
      }, body: JSON.stringify({ external_id: 'atomic-failure', status: 'PAID', paid_amount: 99 }) });
      check('gateway rejects a finite but incorrect provider payment amount', r.status === 500
        && testDb.prepare("SELECT status FROM gateway_transactions WHERE external_id='atomic-failure'").get().status === 'pending'
        && testDb.prepare('SELECT COUNT(*) n FROM payments WHERE invoice_id=900010').get().n === 0);

      testDb.prepare("DELETE FROM gateway_transactions WHERE external_id IN ('atomic-xendit','atomic-failure','atomic-advance','pi_atomicqradvance','advance-state-drift','advance-needs-review','pm-provider-owned','xendit-provider-owned')").run();
      testDb.prepare('DELETE FROM payments WHERE batch_id=?').run(driftBatch.id);
      testDb.prepare('DELETE FROM payment_batches WHERE id=?').run(driftBatch.id);
      testDb.prepare('DELETE FROM clients WHERE id=900005').run();
      testDb.prepare('DELETE FROM payments WHERE batch_id=?').run(pmQrBatch.id);
      testDb.prepare('DELETE FROM invoices WHERE client_id=900004').run();
      testDb.prepare('DELETE FROM payment_batches WHERE id=?').run(pmQrBatch.id);
      testDb.prepare('DELETE FROM clients WHERE id=900004').run();
      testDb.prepare('DELETE FROM payments WHERE batch_id=?').run(onlineBatch.id);
      testDb.prepare('DELETE FROM invoices WHERE client_id=900003').run();
      testDb.prepare('DELETE FROM payment_batches WHERE id=?').run(onlineBatch.id);
      testDb.prepare('DELETE FROM clients WHERE id=900003').run();
      testDb.prepare('DELETE FROM payments WHERE invoice_id=900001').run();
      testDb.prepare('DELETE FROM invoices WHERE id IN (900001,900010)').run();
      testDb.prepare('DELETE FROM clients WHERE id=900001').run();
    } finally { testDb.close(); }

    // ── Customer portal ───────────────────────────────────────────────────
    console.log('\nCustomer portal:');
    r = await admin('/api/customer/init', { method: 'POST', body: JSON.stringify({ client_id: 1, email: 'juan@test.ph', password: 'portal123' }) });
    check('admin enables portal for client', r.status === 200);
    const cust = jar();
    r = await cust('/api/customer/profile');
    check('portal requires customer login', r.status === 401);
    r = await cust('/api/customer/login', { method: 'POST', body: JSON.stringify({ email: 'juan@test.ph', password: 'portal123' }) });
    check('customer login', r.status === 200);
    r = await cust('/api/customer/invoices');
    check('customer sees own invoices', r.status === 200 && r.body.invoices.length >= 1);
    r = await cust('/api/customer/init', { method: 'POST', body: JSON.stringify({ client_id: 1, email: 'x@x.ph', password: 'hijack123' }) });
    check('customer cannot call admin init', r.status === 401 || r.status === 403);
    r = await cust('/api/clients');
    check('customer session cannot access staff API', r.status === 401);
    r = await cust('/api/payments/create-intent', { method: 'POST', body: JSON.stringify({ invoice_id: 1, amount: 1 }) });
    check('removed Stripe intent endpoint is gone (staff auth applies)', r.status === 401 || r.status === 404);
    r = await cust('/api/customer/pay/1', { method: 'POST', body: '{}' });
    check('customer pay: paid invoice / unconfigured gateway rejected', r.status === 400);
    r = await cust('/api/customer/pay/9999', { method: 'POST', body: '{}' });
    check('customer pay: unknown invoice 404', r.status === 404);
    {
      const page = await fetch(BASE + '/customer');
      const html = await page.text();
      check('portal page served at /customer', page.status === 200 && html.includes('Customer Portal'));
    }

    // Single-credential login: account number OR mobile, no password, on by default.
    let cr = await admin('/api/clients', { method: 'POST', body: JSON.stringify({ name: 'T Login One', contact: '09175551234' }) });
    const loginClientAcct = cr.body.account_no;
    let cAcct = jar();
    r = await cAcct('/api/customer/login', { method: 'POST', body: JSON.stringify({ username: loginClientAcct }) });
    check('login with just the account number', r.status === 200, JSON.stringify(r.body));
    let cP = jar();
    r = await cP('/api/customer/login', { method: 'POST', body: JSON.stringify({ username: String(loginClientAcct).replace(/[^A-Za-z0-9]/g, '').toLowerCase() }) });
    check('account number matches without hyphen / case', r.status === 200, JSON.stringify(r.body));
    let cMob = jar();
    r = await cMob('/api/customer/login', { method: 'POST', body: JSON.stringify({ username: '09175551234' }) });
    check('login with just the mobile number', r.status === 200, JSON.stringify(r.body));
    r = await cMob('/api/customer/profile');
    check('the phone login lands on the right account', r.status === 200 && /T Login One/.test(r.body.name || ''), JSON.stringify(r.body).slice(0,80));

    // A mobile shared by two accounts must refuse, not guess.
    await admin('/api/clients', { method: 'POST', body: JSON.stringify({ name: 'T Login Two', contact: '09175551234' }) });
    let cDup = jar();
    r = await cDup('/api/customer/login', { method: 'POST', body: JSON.stringify({ username: '09175551234' }) });
    check('a mobile on two accounts is refused, not guessed', r.status === 409 && /more than one account/.test(r.body.error || ''));
    r = await cDup('/api/customer/login', { method: 'POST', body: JSON.stringify({ username: loginClientAcct }) });
    check('and the account number still gets that customer in', r.status === 200);
    r = await cDup('/api/customer/login', { method: 'POST', body: JSON.stringify({ username: 'KL-NOPE-9999' }) });
    check('an unknown credential is rejected', r.status === 401);
    r = await cDup('/api/customer/login', { method: 'POST', body: JSON.stringify({ username: '' }) });
    check('an empty credential is rejected', r.status === 400);

    // Disabling a customer's portal access is honoured by the login.
    await admin('/api/customer/accounts/' + cr.body.id + '/toggle', { method: 'POST', body: '{}' });
    let c4 = jar();
    r = await c4('/api/customer/login', { method: 'POST', body: JSON.stringify({ username: loginClientAcct }) });
    check('a disabled customer cannot log in', r.status === 403 && /turned off/.test(r.body.error || ''), JSON.stringify(r.body));
    await admin('/api/customer/accounts/' + cr.body.id + '/toggle', { method: 'POST', body: '{}' });
    r = await c4('/api/customer/login', { method: 'POST', body: JSON.stringify({ username: loginClientAcct }) });
    check('re-enabling restores access', r.status === 200);

    // ── POS ───────────────────────────────────────────────────────────────
    console.log('\nPOS:');
    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({ name: 'Cat6 Cable', sku: 'CAT6', quantity: 10, unit_cost: 50, unit: 'pc', barcode: '480123' }) });
    check('create inventory item', r.status === 200);
    const invId = r.body.id;
    r = await admin(`/api/pos/items/${invId}/price`, { method: 'PUT', body: JSON.stringify({ selling_price: 80 }) });
    check('set selling price', r.status === 200);
    r = await admin('/api/pos/items?q=480123');
    check('barcode lookup', r.status === 200 && r.body.length === 1 && r.body[0].selling_price === 80);
    r = await admin('/api/pos/sales', { method: 'POST', body: JSON.stringify({
      items: [{ item_id: invId, qty: 2, unit_price: 80 }, { description: 'Install fee', qty: 1, unit_price: 200 }],
      payment_method: 'cash', amount_tendered: 100 }) });
    check('short cash rejected', r.status === 400);
    r = await admin('/api/pos/sales', { method: 'POST', body: JSON.stringify({
      items: [{ item_id: invId, qty: 2, unit_price: 80 }, { description: 'Install fee', qty: 1, unit_price: 200 }],
      payment_method: 'cash', amount_tendered: 400 }) });
    check('cash sale with change', r.status === 200 && r.body.total === 360 && r.body.change_due === 40);
    const saleId = r.body.id;
    r = await admin('/api/pos/items?q=CAT6');
    check('stock deducted', r.status === 200 && r.body[0].quantity === 8);
    r = await admin('/api/pos/sales', { method: 'POST', body: JSON.stringify({
      items: [{ item_id: invId, qty: 99, unit_price: 80 }], payment_method: 'cash', amount_tendered: 99999 }) });
    check('oversell rejected', r.status === 400);
    r = await admin('/api/pos/sales', { method: 'POST', body: JSON.stringify({
      items: [{ item_id: invId, qty: 1, unit_price: 80 }], payment_method: 'gcash' }) });
    check('gcash needs reference', r.status === 400);
    r = await admin(`/api/pos/sales/${saleId}/void`, { method: 'POST', body: '{}' });
    check('void sale', r.status === 200);
    r = await admin('/api/pos/items?q=CAT6');
    check('void restores stock', r.status === 200 && r.body[0].quantity === 10);
    r = await admin('/api/accounting/journal');
    const journalOk = r.status === 200 && JSON.stringify(r.body).includes('POS sale');
    r = await admin('/api/pos/summary');
    check('daily summary', r.status === 200 && typeof r.body.revenue === 'number' && r.body.voided === 1);
    check('journal entries posted', journalOk);

    // ── POS shifts / cash drawer ──────────────────────────────────────────
    console.log('\nPOS shifts:');
    r = await admin('/api/pos/shift');
    check('no shift initially', r.status === 200 && r.body.open === false);
    r = await admin('/api/pos/shift/open', { method: 'POST', body: JSON.stringify({ opening_cash: 500 }) });
    check('open shift', r.status === 200);
    r = await admin('/api/pos/shift/open', { method: 'POST', body: JSON.stringify({ opening_cash: 100 }) });
    check('double open rejected', r.status === 400);
    r = await admin('/api/pos/sales', { method: 'POST', body: JSON.stringify({
      items: [{ item_id: invId, qty: 1, unit_price: 80 }], payment_method: 'cash', amount_tendered: 100 }) });
    check('sale during shift', r.status === 200);
    r = await admin('/api/pos/shift');
    check('drawer expectation (500+80)', r.status === 200 && r.body.expected_cash === 580);
    r = await admin('/api/pos/shift/close', { method: 'POST', body: JSON.stringify({ closing_cash: 570 }) });
    check('close shift: short 10 detected', r.status === 200 && r.body.over_short === -10);
    r = await admin('/api/pos/sales?q=POS-');
    check('history search by receipt #', r.status === 200 && r.body.length >= 1);

    // ── POS ↔ Accounting link ─────────────────────────────────────────────
    // State: one completed cash sale (1 × Cat6 Cable @80, cost 50); earlier 360 sale was voided.
    console.log('\nPOS-Accounting:');
    r = await admin('/api/accounting/reports/profit-loss?month=' + new Date().toISOString().slice(0, 7));
    check('P&L includes POS revenue', r.status === 200 && r.body.revenue.pos === 80);
    check('P&L includes POS COGS', r.body.cogs && r.body.cogs.pos === 50);
    check('P&L net subtracts COGS', r.body.net_income === r.body.revenue.total - 50 - r.body.expenses.total);
    r = await admin('/api/accounting/reports/pos-sales?from=2000-01-01&to=2099-12-31');
    check('POS sales report', r.status === 200 && r.body.totals.revenue === 80 && r.body.totals.cost === 50 && r.body.totals.margin === 30);
    const itemRow = r.body.by_item.find(i => i.description === 'Cat6 Cable');
    check('per-item margin', itemRow && itemRow.margin === 30);
    r = await admin('/api/accounting/summary');
    check('summary includes pos_income', r.status === 200 && r.body.pos_income === 80);

    // ── Partners / profit sharing ─────────────────────────────────────────
    console.log('\nPartners:');
    r = await admin('/api/partners', { method: 'POST', body: JSON.stringify({ name: 'Investor A', share_pct: 60, capital: 100000 }) });
    check('create partner 60%', r.status === 200);
    r = await admin('/api/partners', { method: 'POST', body: JSON.stringify({ name: 'Investor B', share_pct: 50 }) });
    check('shares over 100% rejected', r.status === 400);
    r = await admin('/api/partners', { method: 'POST', body: JSON.stringify({ name: 'Investor B', share_pct: 40 }) });
    check('create partner 40%', r.status === 200);
    // Zero the buckets so partners split 100% of net by their share (deterministic)
    await admin('/api/partners/config', { method: 'PUT', body: JSON.stringify({ share_method: 'deduct', share_retained_value: '0', share_operator_value: '0', share_tax_value: '0', share_operator_partner_id: '' }) });
    r = await admin('/api/partners/profit?month=' + new Date().toISOString().slice(0, 7));
    const netProfit = r.body.net_profit;
    check('profit computed', r.status === 200 && netProfit > 0);
    r = await admin('/api/partners/distributions/compute', { method: 'POST', body: JSON.stringify({}) });
    check('distribution computed', r.status === 200 && r.body.distributions.length === 2);
    const distA = r.body.distributions.find(d => d.share_pct === 60);
    check('60% split correct', distA && Math.abs(distA.amount - netProfit * 0.6) < 0.02);
    r = await admin('/api/partners/payouts', { method: 'POST', body: JSON.stringify({ partner_id: distA.partner_id, amount: distA.amount + 100, method: 'cash' }) });
    check('overpay rejected', r.status === 400);
    r = await admin('/api/partners/payouts', { method: 'POST', body: JSON.stringify({ partner_id: distA.partner_id, amount: 100, method: 'gcash', reference: 'GC-777' }) });
    check('payout recorded', r.status === 200);
    r = await admin(`/api/partners/${distA.partner_id}/statement`);
    check('statement math', r.status === 200 && r.body.paid === 100 && Math.abs(r.body.balance - (distA.amount - 100)) < 0.02);
    r = await admin(`/api/partners/${distA.partner_id}/report?year=` + new Date().getFullYear());
    check('detailed report', r.status === 200 && r.body.months.length >= 1 && r.body.year_earned === distA.amount && r.body.roi_pct != null);
    r = await admin('/api/accounting/journal');
    check('payout in journal', r.status === 200 && JSON.stringify(r.body).includes('Partner payout'));
    r = await support('/api/partners');
    check('partners blocked for support role', r.status === 403);

    // ── Partners v2: config, capital, lock, pay-all, dashboard ─────────────
    console.log('\nPartners v2:');
    // sharing config save must NOT be shadowed by PUT /:id (the bug we fixed)
    r = await admin('/api/partners/config', { method: 'PUT', body: JSON.stringify({ share_method: 'deduct', share_operator_partner_id: String(distA.partner_id), share_operator_type: 'pct', share_operator_value: '20' }) });
    check('sharing config saves (not "Partner not found")', r.status === 200);
    r = await admin('/api/partners/config');
    check('operator partner persisted', r.status === 200 && r.body.share_operator_partner_id === String(distA.partner_id));
    // capital ledger
    r = await admin(`/api/partners/${distA.partner_id}/capital`, { method: 'POST', body: JSON.stringify({ type: 'contribution', amount: 50000 }) });
    check('add capital contribution', r.status === 200);
    r = await admin(`/api/partners/${distA.partner_id}/capital`, { method: 'POST', body: JSON.stringify({ type: 'withdrawal', amount: 20000 }) });
    check('add capital withdrawal', r.status === 200);
    r = await admin(`/api/partners/${distA.partner_id}/capital`);
    check('capital ledger running balance', r.status === 200 && r.body.ledger.length === 2 && r.body.ledger[1].running === 30000);
    r = await admin('/api/accounting/journal');
    check('capital movement in journal', r.status === 200 && JSON.stringify(r.body).includes('capital'));
    // lock
    r = await admin('/api/partners/distributions/2099-01/lock', { method: 'POST', body: '{}' });
    check('lock empty month rejected', r.status === 400);
    const distMonth = new Date().toISOString().slice(0, 7);
    r = await admin('/api/partners/distributions/' + distMonth + '/lock', { method: 'POST', body: '{}' });
    check('lock current month', r.status === 200);
    r = await admin('/api/partners/distributions/compute', { method: 'POST', body: JSON.stringify({ month: distMonth }) });
    check('locked month refuses recompute', r.status === 400);
    r = await admin('/api/partners/distributions/' + distMonth + '/unlock', { method: 'POST', body: '{}' });
    check('unlock month', r.status === 200);
    // dashboard
    r = await admin('/api/partners/dashboard');
    check('partner dashboard', r.status === 200 && typeof r.body.total_capital === 'number' && Array.isArray(r.body.recent_distributions));
    // balance sheet now carries partner equity/liability
    r = await admin('/api/accounting/reports/balance-sheet');
    check('balance sheet has partner capital', r.status === 200 && 'partner_capital' in r.body.equity && 'partner_payouts_due' in r.body.liabilities);
    // pay-all
    r = await admin('/api/partners/payouts/pay-all', { method: 'POST', body: JSON.stringify({ method: 'cash' }) });
    check('pay-all clears balances', r.status === 200 && r.body.paid >= 1);
    r = await admin('/api/partners');
    check('all balances zero after pay-all', r.status === 200 && r.body.partners.every(p => p.balance <= 0.005));

    // ── Partner portal ────────────────────────────────────────────────────
    console.log('\nPartner portal:');
    r = await admin('/api/partner-portal/init', { method: 'POST', body: JSON.stringify({ partner_id: distA.partner_id, email: 'inv@test.ph', password: 'invest123' }) });
    check('admin enables partner portal', r.status === 200);
    const inv = jar();
    r = await inv('/api/partner-portal/summary');
    check('portal requires login', r.status === 401);
    r = await inv('/api/partner-portal/login', { method: 'POST', body: JSON.stringify({ email: 'inv@test.ph', password: 'invest123' }) });
    check('partner login', r.status === 200);
    r = await inv('/api/partner-portal/summary');
    check('partner sees own summary', r.status === 200 && typeof r.body.earned === 'number' && Array.isArray(r.body.distributions));
    r = await inv('/api/clients');
    check('partner session cannot access staff API', r.status === 401);
    r = await inv('/api/partner-portal/init', { method: 'POST', body: JSON.stringify({ partner_id: 1, email: 'x@x.ph', password: 'hijack99' }) });
    check('partner cannot call admin init', r.status === 401 || r.status === 403);
    r = await admin('/api/partner-portal/accounts/' + distA.partner_id + '/toggle', { method: 'POST', body: '{}' });
    check('disabling a partner portal account succeeds', r.status === 200 && r.body.enabled === 0);
    r = await inv('/api/partner-portal/summary');
    check('disabling partner access revokes the existing session', r.status === 401);
    await admin('/api/partner-portal/accounts/' + distA.partner_id + '/toggle', { method: 'POST', body: '{}' });
    {
      const page = await fetch(BASE + '/partner');
      const html = await page.text();
      check('portal page served at /partner', page.status === 200 && html.includes('Partner Portal'));
    }

    // ── Accounting: journal-complete double-entry ─────────────────────────
    console.log('\nAccounting v2:');
    r = await admin('/api/accounting/expenses', { method: 'POST', body: JSON.stringify({ category: 'Rent', amount: 5000, date: new Date().toISOString().slice(0, 10) }) });
    check('create expense', r.status === 200);
    r = await admin('/api/accounting/journal');
    check('expense auto-posts to journal', r.status === 200 && JSON.stringify(r.body).includes('Rent'));
    r = await admin('/api/accounting/reports/trial-balance');
    check('trial balance balances', r.status === 200 && r.body.balanced === true && r.body.total_debit === r.body.total_credit);
    check('trial balance has accounts', r.status === 200 && r.body.accounts.length >= 2);
    r = await admin('/api/accounting/accounts');
    const cashAcct = r.body.find(a => a.code === '1000');
    r = await admin('/api/accounting/reports/general-ledger?account_id=' + cashAcct.id);
    check('general ledger runs balance', r.status === 200 && Array.isArray(r.body.rows) && 'balance' in r.body.totals);
    r = await admin('/api/accounting/reports/general-ledger');
    check('general ledger requires account', r.status === 400);
    r = await admin('/api/accounting/expenses/backfill-journal', { method: 'POST', body: '{}' });
    check('backfill journal idempotent', r.status === 200 && r.body.posted === 0);
    // recurring expenses
    r = await admin('/api/accounting/recurring', { method: 'POST', body: JSON.stringify({ category: 'Rent', amount: 8000, day_of_month: 1 }) });
    check('create recurring expense', r.status === 200);
    r = await admin('/api/accounting/recurring/run', { method: 'POST', body: JSON.stringify({ month: new Date().toISOString().slice(0, 7) }) });
    check('recurring posts due items', r.status === 200 && r.body.posted === 1);
    r = await admin('/api/accounting/recurring/run', { method: 'POST', body: JSON.stringify({ month: new Date().toISOString().slice(0, 7) }) });
    check('recurring dedupes (no double-post)', r.status === 200 && r.body.posted === 0);
    r = await admin('/api/accounting/reports/trial-balance');
    check('trial balance still balances after recurring', r.status === 200 && r.body.balanced === true);

    // Accounting control regressions: cutoff reports must not include future entries,
    // malformed journals must not create orphan headers, and AR must show the unpaid portion.
    const cutoff = '2098-12-31';
    r = await admin('/api/accounting/reports/trial-balance?to=' + cutoff);
    const tbBeforeFuture = r.body;
    r = await admin('/api/accounting/reports/balance-sheet-ledger?date=' + cutoff);
    const bsBeforeFuture = r.body;
    r = await admin('/api/accounting/accounts');
    const revenueAcct = r.body.find(a => a.code === '4000');
    r = await admin('/api/accounting/journal', { method: 'POST', body: JSON.stringify({
      date: '2099-01-15', description: 'Future cutoff regression', reference: 'test:future-cutoff',
      lines: [
        { account_id: cashAcct.id, debit: 123.45, credit: 0 },
        { account_id: revenueAcct.id, debit: 0, credit: 123.45 },
      ],
    }) });
    check('valid manual journal posts atomically', r.status === 200 && !!r.body.id);
    const futureJournalId = r.body.id;
    r = await admin('/api/accounting/reports/trial-balance?to=' + cutoff);
    check('trial-balance cutoff excludes future journal lines', r.status === 200
      && r.body.total_debit === tbBeforeFuture.total_debit && r.body.total_credit === tbBeforeFuture.total_credit);
    r = await admin('/api/accounting/reports/balance-sheet-ledger?date=' + cutoff);
    check('ledger balance-sheet cutoff excludes future journal lines', r.status === 200
      && r.body.assets.total === bsBeforeFuture.assets.total
      && r.body.total_liabilities_equity === bsBeforeFuture.total_liabilities_equity);
    await admin('/api/accounting/journal/' + futureJournalId, { method: 'DELETE' });

    r = await admin('/api/accounting/journal', { method: 'POST', body: JSON.stringify({
      date: '2026-08-24', description: 'Must not leave an orphan', reference: 'test:invalid-journal',
      lines: [
        { account_id: cashAcct.id, debit: 10, credit: 0 },
        { account_id: 99999999, debit: 0, credit: 10 },
      ],
    }) });
    check('manual journal rejects an unknown account before writing', r.status === 400);
    r = await admin('/api/accounting/journal?from=2026-08-24&to=2026-08-24');
    check('rejected journal leaves no orphan header', r.status === 200 && !r.body.some(e => e.reference === 'test:invalid-journal'));

    r = await admin('/api/invoices', { method: 'POST', body: JSON.stringify({
      client_id: 1, amount: 1000, due_date: '2020-01-15', issue_date: '2020-01-01',
      notes: 'AR aging partial regression', force: true,
    }) });
    const agingInvoiceId = r.body.id;
    r = await admin('/api/invoices/' + agingInvoiceId + '/pay', { method: 'PUT', body: JSON.stringify({ amount: 250, method: 'cash', date: '2020-01-10' }) });
    check('partial receipt created for AR aging regression', r.status === 200);
    r = await admin('/api/accounting/reports/ar-aging');
    const agingRow = Object.values(r.body.buckets).flatMap(b => b.rows).find(x => x.invoice_id === agingInvoiceId);
    check('AR aging reports the unpaid balance, not original invoice total', r.status === 200 && agingRow
      && agingRow.original_amount === 1000 && agingRow.paid_amount === 250 && agingRow.amount === 750);

    r = await admin('/api/accounting/periods/close', { method: 'POST', body: JSON.stringify({ month: '2098-99' }) });
    check('period close rejects an impossible month', r.status === 400);

    // ── Vendo machines (bug fix + accounting link) ────────────────────────
    console.log('\nVendo:');
    r = await admin('/api/vendo/machines', { method: 'POST', body: JSON.stringify({ name: 'Vendo A', coin_value: 1, partner_share_pct: 30 }) });
    check('add vendo machine', r.status === 200);
    const vmId = r.body.id;
    r = await admin('/api/vendo/machines', { method: 'POST', body: JSON.stringify({ name: '' }) });
    check('add machine requires name', r.status === 400);
    r = await admin('/api/vendo/machines');
    check('machine list works (coins_out column fixed)', r.status === 200 && r.body.length >= 1);
    r = await admin('/api/vendo/stats');
    check('vendo stats works', r.status === 200 && r.body.overall);
    r = await admin('/api/vendo/log', { method: 'POST', body: JSON.stringify({ machine_id: vmId, coins_in: 500, coins_out: 100 }) });
    check('log vendo session', r.status === 200);
    r = await admin('/api/accounting/journal');
    check('vendo income posts to journal', r.status === 200 && JSON.stringify(r.body).includes('Vendo income'));
    r = await admin('/api/vendo/payouts', { method: 'POST', body: JSON.stringify({ machine_id: vmId, amount: 150, collected_by: 'partner' }) });
    check('vendo payout recorded', r.status === 200);
    r = await admin('/api/accounting/reports/trial-balance');
    check('trial balance balances with vendo entries', r.status === 200 && r.body.balanced === true);
    r = await admin('/api/vendo/backfill-journal', { method: 'POST', body: '{}' });
    check('vendo backfill idempotent', r.status === 200 && r.body.posted === 0);

    // Monthly no-sales print source: approved sessions and pending field submissions must be
    // distinguished, and pending rows from a different month must not leak into the report.
    r = await admin('/api/vendo/machines', { method: 'POST', body: JSON.stringify({ name: 'Vendo Monthly Missing', address: 'Test Barangay', group_name: 'Test Route', partner_name: 'Test Seller' }) });
    const vmMissingId = r.body.id;
    let monthlySessionId;
    {
      const monthlyDb = new DatabaseSync(path.join(tmp, 'test.db'));
      monthlyDb.prepare("UPDATE vendo_machines SET created_at=datetime('now','localtime','-3 months') WHERE id=?").run(vmMissingId);
      monthlySessionId = Number(monthlyDb.prepare("INSERT INTO vendo_sessions (machine_id,start_time,end_time,coins_in,coins_out,cashier_name,sys_expected,sys_variance,system_sales_source,kitifi_reset_status) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(vmId, '2097-05-15 09:00:00', '2097-05-15 09:05:00', 100, 0, 'Test Collector', 90, 10, 'kitifi_current_live', 'reset').lastInsertRowid);
      monthlyDb.prepare("INSERT INTO vendo_sales_pending (machine_id,employee_name,coins_in,coins_out,status,submitted_at) VALUES (?,?,?,?,?,?)")
        .run(vmMissingId, 'Field Collector', 80, 0, 'pending', '2097-05-20 10:30:00');
      monthlyDb.prepare("INSERT INTO vendo_sales_pending (machine_id,employee_name,coins_in,coins_out,status,submitted_at) VALUES (?,?,?,?,?,?)")
        .run(vmMissingId, 'Wrong Month', 60, 0, 'pending', '2097-06-02 10:30:00');
      monthlyDb.close();
    }
    r = await admin('/api/vendo/machines');
    const oldNeverMachine = (r.body || []).find(x => x.id === vmMissingId) || {};
    const recentCollectedMachine = (r.body || []).find(x => x.id === vmId) || {};
    check('machine API flags an active never-collected unit after two calendar months', oldNeverMachine.collection_overdue_2m === true
      && oldNeverMachine.collection_flag === 'never_collected_2_months' && oldNeverMachine.collection_age_days >= 89,
      JSON.stringify(oldNeverMachine).slice(0, 180));
    check('recently collected machine is not falsely flagged', recentCollectedMachine.collection_overdue_2m === false
      && recentCollectedMachine.last_collected);
    r = await admin('/api/vendo/stats');
    const staleStatsMachine = (r.body.byMachine || []).find(x => x.id === vmMissingId) || {};
    check('Vendo dashboard stats carry the same two-month flag', staleStatsMachine.collection_overdue_2m === true
      && staleStatsMachine.last_collected === null);
    r = await admin('/api/vendo/monthly?month=2097-05');
    const mayRows = (r.body.groups || []).flatMap(g => g.rows || []);
    const mayLogged = mayRows.find(x => x.machine_id === vmId);
    const mayMissing = mayRows.find(x => x.machine_id === vmMissingId);
    check('vendo monthly identifies approved versus missing sales logs', r.status === 200
      && mayLogged && mayLogged.collected === true && mayMissing && mayMissing.collected === false);
    check('vendo monthly exposes actual-versus-Kitifi variance per machine and totals',
      mayLogged.actual_collected === 100 && mayLogged.system_sales === 90 && mayLogged.variance === 10
      && mayLogged.kitifi_reset_status === 'verified' && r.body.totals.variance === 10
      && r.body.totals.variance_measured === 1, JSON.stringify(mayLogged));
    check('vendo monthly scopes pending review to selected month', r.body.pending.length === 1
      && mayMissing.pending_count === 1 && mayMissing.pending_by === 'Field Collector');
    check('vendo monthly carries print follow-up details', mayMissing.address === 'Test Barangay'
      && mayMissing.group === 'Test Route' && mayMissing.status === 'active' && mayMissing.last_collected === null);
    check('monthly collection groups expose two-month follow-up flags', mayMissing.collection_overdue_2m === true
      && r.body.totals.overdue_2m >= 1
      && r.body.groups.find(g => g.group === 'Test Route').overdue_2m === 1);
    {
      const monthlyDb = new DatabaseSync(path.join(tmp, 'test.db'));
      monthlyDb.prepare('DELETE FROM vendo_sessions WHERE id=?').run(monthlySessionId);
      monthlyDb.prepare('DELETE FROM vendo_sales_pending WHERE machine_id=?').run(vmMissingId);
      monthlyDb.prepare('DELETE FROM vendo_machines WHERE id=?').run(vmMissingId);
      monthlyDb.close();
    }

    // Network Monitoring → Vendo register import: match before insert, preview first, and remain
    // idempotent when the same source is applied again.
    const vendoImportDb = new DatabaseSync(path.join(tmp, 'test.db'));
    const linkedDeviceId = Number(vendoImportDb.prepare("INSERT INTO network_devices (name,type,ip,area,mac,enabled,status) VALUES ('Vendo A','vendo','10.250.1.1','Import Test','AA:BB:CC:00:00:01',1,'up')").run().lastInsertRowid);
    const newDeviceId = Number(vendoImportDb.prepare("INSERT INTO network_devices (name,type,ip,area,mac,enabled,status) VALUES ('Vendo Import New','vendo','10.250.1.2','Import Test','AA:BB:CC:00:00:02',1,'up')").run().lastInsertRowid);
    const duplicateDeviceId = Number(vendoImportDb.prepare("INSERT INTO network_devices (name,type,ip,area,mac,enabled,status) VALUES ('Vendo Import New','vendo','10.250.1.3','Import Test','AA:BB:CC:00:00:03',1,'up')").run().lastInsertRowid);
    vendoImportDb.close();
    r = await admin('/api/vendo/import-machines', { method: 'POST', body: JSON.stringify({ source: 'monitoring', apply: false }) });
    check('vendo import previews Monitoring without writing', r.status === 200 && r.body.apply === false
      && r.body.add.length === 1 && r.body.add[0].name === 'Vendo Import New' && r.body.adopt.some(x => x.id === vmId));
    check('source duplicates are identified and excluded from additions', r.body.source_duplicates.length === 1
      && r.body.source_duplicates[0].reason === 'same name', JSON.stringify(r.body.source_duplicates));
    r = await admin('/api/vendo/import-machines', { method: 'POST', body: JSON.stringify({ source: 'monitoring', apply: true }) });
    check('vendo import adds only new machines and links the existing match', r.status === 200 && r.body.applied.added === 1
      && r.body.applied.adopted === 1 && r.body.applied.skipped_duplicates === 1, JSON.stringify(r.body.applied));
    let importedMachines = await admin('/api/vendo/machines');
    check('import persists the monitoring link and canonical MAC once', importedMachines.status === 200
      && importedMachines.body.filter(x => x.name === 'Vendo Import New').length === 1
      && importedMachines.body.some(x => x.id === vmId && x.network_device_id === linkedDeviceId && x.mac === 'AA:BB:CC:00:00:01'));
    const importedCount = importedMachines.body.length;
    r = await admin('/api/vendo/import-machines', { method: 'POST', body: JSON.stringify({ source: 'monitoring', apply: true }) });
    importedMachines = await admin('/api/vendo/machines');
    check('reapplying the same source is idempotent', r.status === 200 && r.body.applied.added === 0
      && importedMachines.body.length === importedCount);
    r = await admin('/api/vendo/import-machines', { method: 'POST', body: JSON.stringify({ source: 'unknown', apply: false }) });
    check('vendo import rejects an unknown source', r.status === 400);
    const vendoCleanupDb = new DatabaseSync(path.join(tmp, 'test.db'));
    vendoCleanupDb.prepare("DELETE FROM vendo_machines WHERE name='Vendo Import New'").run();
    vendoCleanupDb.prepare('UPDATE vendo_machines SET mac=NULL,network_device_id=NULL WHERE id=?').run(vmId);
    vendoCleanupDb.prepare('DELETE FROM network_devices WHERE id IN (?,?,?)').run(linkedDeviceId, newDeviceId, duplicateDeviceId);
    vendoCleanupDb.close();

    // ── Network / FTTH assets ─────────────────────────────────────────────
    console.log('\nNetwork:');
    r = await admin('/api/network/assets', { method: 'POST', body: JSON.stringify({ type: 'pole', label: 'P-001', status: 'planned', gps_lat: 14.6, gps_lng: 121.0, owner: 'BATELEC', monthly_rent: 150 }) });
    check('create pole', r.status === 200);
    r = await admin('/api/network/assets', { method: 'POST', body: JSON.stringify({ type: 'nap', label: 'NAP-1', gps_lat: 14.61, gps_lng: 121.01, capacity: 8, used: 3 }) });
    check('create NAP', r.status === 200);
    r = await admin('/api/network/assets', { method: 'POST', body: JSON.stringify({ type: 'invalid' }) });
    check('invalid asset type rejected', r.status === 400);
    r = await admin('/api/network/assets');
    check('list assets', r.status === 200 && r.body.length >= 2);
    r = await admin('/api/network/summary');
    check('network summary', r.status === 200 && r.body.rented_poles === 1 && r.body.total_monthly_rent === 150 && r.body.nap_free === 5);
    r = await admin('/api/network/pole-rent/sync', { method: 'POST', body: '{}' });
    check('pole rent → recurring expense', r.status === 200 && r.body.created === 1 && r.body.total_monthly === 150);
    r = await admin('/api/accounting/recurring');
    check('pole rent appears in recurring', r.status === 200 && r.body.some(x => x.category === 'Pole Rent'));
    r = await admin('/api/network/export.dxf');   // body won't be JSON, but status should be 200
    check('DXF export served', r.status === 200);
    r = await admin('/api/network/assets', { method: 'POST', body: JSON.stringify({ type: 'olt', label: 'OLT-1', gps_lat: 14.62, gps_lng: 121.02 }) });
    check('OLT asset type accepted', r.status === 200);
    r = await admin('/api/network/assets', { method: 'POST', body: JSON.stringify({ type: 'fbt', label: 'FBT-1', capacity: 10, gps_lat: 14.63, gps_lng: 121.03 }) });
    check('FBT coupler asset accepted', r.status === 200);
    r = await admin('/api/network/assets', { method: 'POST', body: JSON.stringify({ type: 'closure', label: 'CL-1', gps_lat: 14.64, gps_lng: 121.04 }) });
    check('Closure asset accepted', r.status === 200);
    r = await admin('/api/network/pole-surveys', { method: 'POST', body: JSON.stringify({ label: 'PS-BAD', gps_lat: 999, gps_lng: 121 }) });
    check('pole survey rejects invalid GPS', r.status === 400);
    r = await admin('/api/network/pole-surveys', { method: 'POST', body: JSON.stringify({
      client_key: 'offline-admin-parent', label: 'PS-001', gps_lat: 7.8001, gps_lng: 122.7601, gps_accuracy_m: 4.5, gps_source: 'live GPS',
      municipality: 'Kabasalan', barangay: 'Poblacion', location_name: 'Survey Road', condition: 'good', pole_material: 'concrete', pole_height_m: 9,
      power_line_present: true, power_wire_type: '3-phase primary', power_wire_count: 3, power_height_m: 8.2,
      coop_pole_no: 'COOP-1001', voltage_class: '13.2 kV', transformer_present: true, guy_wire_present: true,
      road_crossing: true, other_attachers: 'CATV', make_ready_action: 'Transfer CATV below proposed fiber', engineering_status: 'for-review', coop_review_status: 'not-submitted',
      surveyed_by: 'Tech One', photo_data: 'data:image/png;base64,iVBORw0KGgo=',
      attachment: { cable_code: 'FDR-SURVEY-01', nap_code: 'NAP-KBS-01', cable_type: 'ADSS', status: 'planned', core_count: 24, attachment_height_m: 6.5, ground_clearance_m: 5.5 },
    }) });
    const surveyedPole1 = r.body && r.body.pole;
    check('photo GPS pole survey creates canonical coop pole inventory', r.status === 200 && surveyedPole1 && surveyedPole1.type === 'pole' && surveyedPole1.municipality === 'Kabasalan' && surveyedPole1.barangay === 'Poblacion' && surveyedPole1.photo_count === 1 && surveyedPole1.attachment_count === 1 && surveyedPole1.power_line_present === 1 && surveyedPole1.coop_pole_no === 'COOP-1001' && surveyedPole1.transformer_present === 1 && surveyedPole1.road_crossing === 1 && surveyedPole1.engineering_status === 'for-review');
    r = await admin('/api/network/pole-surveys/' + surveyedPole1.id + '/photos', { method: 'POST', body: JSON.stringify({ photo_data: 'data:image/png;base64,iVBORw0KGgo=', watermarked: true }) });
    check('additional pole photo is rejected when its own GPS is missing', r.status === 400 && /GPS fix is required/.test(r.body.error || ''));
    check('pole cable attachment stores its NAP code for future schematic builds', surveyedPole1 && surveyedPole1.attachments && surveyedPole1.attachments[0] && surveyedPole1.attachments[0].nap_code === 'NAP-KBS-01');
    r = await admin('/api/network/pole-surveys', { method: 'POST', body: JSON.stringify({ client_key: 'offline-admin-parent', label: 'PS-001', gps_lat: 7.8001, gps_lng: 122.7601 }) });
    check('offline pole replay is idempotent after a lost response', r.status === 200 && r.body.duplicate === true && r.body.pole.id === surveyedPole1.id);
    r = await admin('/api/network/pole-surveys', { method: 'POST', body: JSON.stringify({
      client_key: 'offline-admin-child', label: 'PS-002', gps_lat: 7.8006, gps_lng: 122.7607, gps_source: 'photo EXIF', parent_client_key: 'offline-admin-parent', municipality: 'Kabasalan', barangay: 'Poblacion',
      condition: 'fair', pole_material: 'wood', surveyed_by: 'Tech One',
      attachment: { cable_code: 'FDR-SURVEY-01', cable_type: 'ADSS', core_count: 24, attachment_height_m: 6.2 },
    }) });
    const surveyedPole2 = r.body && r.body.pole;
    check('offline pole chain resolves its previous pole after automatic sync', r.status === 200 && surveyedPole2.parent_id === surveyedPole1.id);
    r = await admin('/api/network/pole-surveys/' + surveyedPole2.id + '/position', { method: 'PATCH', body: JSON.stringify({ gps_lat: 7.8007, gps_lng: 122.7608, gps_source: 'map drag correction' }) });
    check('dragging a pole updates only its GPS position and preserves survey detail', r.status === 200 && r.body.pole.gps_lat === 7.8007 && r.body.pole.gps_lng === 122.7608 && r.body.pole.label === 'PS-002' && r.body.pole.municipality === 'Kabasalan' && r.body.pole.attachments[0].cable_code === 'FDR-SURVEY-01');
    r = await admin('/api/network/pole-surveys/' + surveyedPole2.id + '/position-history');
    check('pole drag records reversible coordinate history', r.status === 200 && r.body.history.length === 1 && r.body.history[0].old_lat === 7.8006 && r.body.history[0].new_lat === 7.8007);
    r = await admin('/api/network/pole-surveys/' + surveyedPole2.id + '/position', { method: 'PATCH', body: JSON.stringify({ gps_lat: 7.800101, gps_lng: 122.760101, gps_source: 'map drag correction' }) });
    check('pole drag warns before placing a pin within five metres of another pole', r.status === 409 && Array.isArray(r.body.warnings) && r.body.warnings.some(x => x.code === 'nearby-pole'));
    r = await admin('/api/network/pole-surveys/' + surveyedPole2.id + '/position', { method: 'PATCH', body: JSON.stringify({ gps_lat: 7.800101, gps_lng: 122.760101, gps_source: 'map drag correction', confirm_warnings: true }) });
    check('confirmed nearby pole correction is accepted and audited', r.status === 200 && r.body.pole.gps_lat === 7.800101);
    r = await admin('/api/network/pole-surveys/' + surveyedPole2.id + '/position/undo', { method: 'POST', body: '{}' });
    check('undo restores the previous saved pole coordinates', r.status === 200 && r.body.pole.gps_lat === 7.8007 && r.body.pole.gps_lng === 122.7608);
    r = await admin('/api/network/pole-surveys/' + surveyedPole1.id + '/upstream', { method: 'PATCH', body: JSON.stringify({ parent_id: surveyedPole2.id }) });
    check('multi-pole route editing refuses a circular upstream connection', r.status === 409);
    r = await admin('/api/network/pole-surveys-as-built');
    check('pole survey generates an as-built span with measured route length', r.status === 200 && r.body.spans.some(s => s.from.id === surveyedPole1.id && s.to.label === 'PS-002' && s.length_m > 0));
    r = await admin('/api/network/pole-surveys');
    const inheritedRoutePole = r.body && r.body.poles && r.body.poles.find(p => p.id === surveyedPole2.id);
    check('pole survey list exposes cable defaults for the next low-input capture', r.status === 200 && inheritedRoutePole && inheritedRoutePole.cable_code === 'FDR-SURVEY-01' && inheritedRoutePole.survey_cable_type === 'ADSS' && inheritedRoutePole.attachment_core_count === 24);
    const originalSurveyedAt = surveyedPole1.surveyed_at;
    const editPole = { ...surveyedPole1, label: 'PS-001-EDITED' };
    delete editPole.surveyed_at; delete editPole.attachments; delete editPole.photos;
    r = await admin('/api/network/pole-surveys/' + surveyedPole1.id, { method: 'PUT', body: JSON.stringify(editPole) });
    check('editing pole data preserves the original survey timestamp', r.status === 200 && r.body.pole.surveyed_at === originalSurveyedAt && r.body.pole.label === 'PS-001-EDITED');
    r = await admin('/api/network/pole-surveys/' + surveyedPole1.id, { method: 'DELETE' });
    check('pole deletion refuses to orphan a downstream survey', r.status === 409 && Array.isArray(r.body.downstream) && r.body.downstream.some(x => x.id === surveyedPole2.id));
    r = await admin('/api/network/pole-surveys', { method: 'POST', body: JSON.stringify({ label: 'PS-DELETE', gps_lat: 7.801, gps_lng: 122.761, condition: 'good' }) });
    const disposablePoleId = r.body && r.body.pole && r.body.pole.id;
    r = await admin('/api/network/pole-surveys/' + disposablePoleId, { method: 'DELETE' });
    check('leaf pole survey can be deleted through its dedicated CRUD endpoint', r.status === 200 && r.body.deleted && r.body.deleted.id === disposablePoleId);
    r = await admin('/api/network/pole-surveys/' + disposablePoleId);
    check('deleted pole survey is no longer readable', r.status === 404);
    r = await admin('/api/network/pole-surveys', {method:'POST',body:JSON.stringify({label:'GPS-AREA-TEST',gps_lat:7.804287,gps_lng:122.768303,gps_accuracy_m:5,municipality:'Wrong town',barangay:'F.L. Peña',confirm_warnings:true})});
    const gpsAreaPoleId=r.body.pole&&r.body.pole.id;
    check('pole GPS boundary lookup replaces wrong municipality and barangay on save',r.status===200&&r.body.pole.municipality==='Kabasalan'&&r.body.pole.barangay==='Goodyear');
    if(gpsAreaPoleId)await admin('/api/network/pole-surveys/'+gpsAreaPoleId,{method:'DELETE'});


    // ── FTTH topology (fiber designs) ──
    console.log('\nTopology:');
    r = await admin('/api/topology', { method: 'POST', body: JSON.stringify({ name: '', data: {} }) });
    check('topology name required', r.status === 400);
    const design = { edges: [{ a: 'net:1', b: 'client:1', a_kind: 'olt', b_kind: 'client', a_name: 'OLT-1', b_name: 'Juan', type: 'drop', length_m: 320, connectors: 2, splices: 0 }], meta: { nodeMeta: { 'net:2': { ratio: 8 } } } };
    r = await admin('/api/topology', { method: 'POST', body: JSON.stringify({ name: 'Barangay 1 FTTH', notes: 'phase 1', data: design }) });
    const topoId = r.body && r.body.id;
    check('create topology', r.status === 200 && topoId > 0);
    r = await admin('/api/topology');
    check('list topologies', r.status === 200 && r.body.some(d => d.id === topoId && d.name === 'Barangay 1 FTTH'));
    r = await admin('/api/topology/' + topoId);
    check('get topology returns parsed design', r.status === 200 && Array.isArray(r.body.data.edges) && r.body.data.edges[0].length_m === 320);
    r = await admin('/api/topology/' + topoId, { method: 'PUT', body: JSON.stringify({ notes: 'phase 2 added' }) });
    check('update topology', r.status === 200);
    r = await admin('/api/topology/99999');
    check('missing topology → 404', r.status === 404);
    r = await admin('/api/topology/' + topoId, { method: 'DELETE' });
    check('delete topology', r.status === 200);
    r = await admin('/api/topology');
    check('topology removed after delete', r.status === 200 && !r.body.some(d => d.id === topoId));

    const schematic = { nodes: [{ id: 'n1', type: 'olt', label: 'OLT Test', x: 20, y: 20 }], links: [] };
    r = await admin('/api/topology/schematics', { method: 'POST', body: JSON.stringify({ name: 'Save Flow Test', data: schematic }) });
    const schematicId = r.body && r.body.id;
    check('create fiber schematic returns a usable id', r.status === 200 && schematicId > 0);
    r = await admin('/api/topology/schematics/' + schematicId);
    check('saved fiber schematic can be opened', r.status === 200 && r.body.name === 'Save Flow Test' && r.body.data.nodes[0].label === 'OLT Test');
    r = await admin('/api/topology/schematics/' + schematicId, { method: 'PUT', body: JSON.stringify({ name: 'Save Flow Updated', data: { ...schematic, links: [{ id: 'l1', from: 'n1', to: 'n2' }] } }) });
    check('existing fiber schematic can be updated', r.status === 200 && r.body.ok === true);
    r = await admin('/api/topology/schematics/' + schematicId);
    check('updated fiber schematic keeps its links', r.status === 200 && r.body.name === 'Save Flow Updated' && r.body.data.links.length === 1);
    r = await admin('/api/topology/schematics/' + schematicId, { method: 'DELETE' });
    check('fiber schematic can be deleted', r.status === 200 && r.body.ok === true);

    // ── Fiber allocation engine ──
    console.log('\nFiber ledger:');
    r = await admin('/api/fiber/feeders', { method: 'POST', body: JSON.stringify({ name: 'FDR-001', capacity: 0 }) });
    check('fiber capacity validated', r.status === 400);
    r = await admin('/api/fiber/feeders', { method: 'POST', body: JSON.stringify({ name: 'FDR-001', capacity: 24, olt_location: 'POP-Main' }) });
    const fid = r.body && r.body.id;
    check('init feeder', r.status === 200 && fid > 0);
    r = await admin('/api/fiber/feeders/' + fid + '/ledger');
    const fcores = r.body && r.body.cores;
    check('24 cores generated', r.status === 200 && fcores.length === 24);
    check('TIA-598 colors (core1 Blue/Blue)', fcores[0].tube_color === 'Blue' && fcores[0].core_color === 'Blue');
    check('TIA-598 tube2 core13 Orange/Blue', fcores[12].tube_no === 2 && fcores[12].tube_color === 'Orange' && fcores[12].core_color === 'Blue');
    r = await admin('/api/fiber/feeders/' + fid + '/splitters', { method: 'POST', body: JSON.stringify({ label: 'SP-1', ratio: '1:8', input_core: 1 }) });
    const fsid = r.body && r.body.id;
    check('add 1:8 splitter', r.status === 200 && r.body.ports === 8);
    r = await admin('/api/fiber/feeders/' + fid + '/splitters', { method: 'POST', body: JSON.stringify({ label: 'SP-X', ratio: '1:8', input_core: 1 }) });
    check('splice conflict rejected', r.status === 409);
    r = await admin('/api/fiber/feeders/' + fid + '/connect', { method: 'POST', body: JSON.stringify({ customer_name: 'Juan', splitter_id: fsid }) });
    check('connect customer to port', r.status === 200 && r.body.splitter_port === 1);
    r = await admin('/api/fiber/feeders/' + fid + '/cores/5/reserve', { method: 'POST', body: '{}' });
    check('reserve dark core', r.status === 200);
    r = await admin('/api/fiber/feeders/' + fid + '/cores/5/reserve', { method: 'POST', body: '{}' });
    check('cannot reserve non-dark core', r.status === 409);
    r = await admin('/api/fiber/feeders/' + fid + '/export.csv');
    check('fiber CSV export', r.status === 200);

    // ── Construction records ──
    console.log('\nConstruction:');
    r = await admin('/api/construction/projects', { method: 'POST', body: JSON.stringify({ name: '' }) });
    check('project name required', r.status === 400);
    r = await admin('/api/construction/projects', { method: 'POST', body: JSON.stringify({ name: 'Brgy 1 Aerial', type: 'aerial', budget: 100000, actual_cost: 40000 }) });
    const cpid = r.body && r.body.id;
    check('create project', r.status === 200 && cpid > 0);
    r = await admin('/api/construction/projects/' + cpid);
    check('milestone checklist seeded (8)', r.status === 200 && r.body.tasks.length === 8 && r.body.progress === 0);
    r = await admin('/api/construction/tasks/' + r.body.tasks[0].id, { method: 'PUT', body: JSON.stringify({ status: 'done' }) });
    check('complete a milestone', r.status === 200);
    r = await admin('/api/construction/projects/' + cpid);
    check('progress + variance recomputed', r.body.progress === Math.round(1/8*100) && r.body.variance === -60000);
    r = await admin('/api/construction/projects/' + cpid + '/splices', { method: 'POST', body: JSON.stringify({ enclosure: 'CL-1', fiber_in: 'Blue', fiber_out: 'Orange', loss_db: 0.05, technician: 'Ka Ben' }) });
    check('add as-built splice', r.status === 200);
    r = await admin('/api/construction/projects/' + cpid + '/photos', { method: 'POST', body: JSON.stringify({ kind: 'after', url: 'https://x/y.jpg' }) });
    check('add photo ref', r.status === 200);
    r = await admin('/api/construction/projects/' + cpid + '/photos', { method: 'POST', body: JSON.stringify({ caption: 'no url' }) });
    check('photo requires url', r.status === 400);
    r = await admin('/api/construction/projects/' + cpid);
    check('rolls up splices+photos', r.body.splice_count === 1 && r.body.photo_count === 1);
    r = await admin('/api/construction/summary');
    check('construction summary', r.status === 200 && r.body.total_budget === 100000);

    // ── Unified Fiber Plant: feeder↔build link + splice→core bridge ──
    console.log('\nFiber+Construction merge:');
    r = await admin('/api/fiber/feeders', { method: 'POST', body: JSON.stringify({ name: 'FDR-Merge', capacity: 24 }) });
    const mfid = r.body.id;
    r = await admin('/api/construction/by-feeder/' + mfid);
    check('no build record yet', r.status === 200 && r.body === null);
    r = await admin('/api/construction/projects', { method: 'POST', body: JSON.stringify({ name: 'FDR-Merge build', feeder_id: mfid }) });
    const mpid = r.body.id;
    r = await admin('/api/construction/by-feeder/' + mfid);
    check('build record linked to feeder', r.status === 200 && r.body && r.body.id === mpid && r.body.tasks.length === 8);
    r = await admin('/api/construction/projects/' + mpid + '/splices', { method: 'POST', body: JSON.stringify({ enclosure: 'CL-1', fiber_out: 'SP-1 in', core: 3, core_status: 'SPLITTER_INPUT', technician: 'Ben' }) });
    check('as-built splice bridges to core', r.status === 200 && r.body.bridged && r.body.bridged.core === 3);
    r = await admin('/api/fiber/feeders/' + mfid + '/ledger');
    check('bridged core now SPLITTER_INPUT in ledger', r.body.cores[2].status === 'SPLITTER_INPUT');
    check('bridge wrote change-log entry', r.body.changelog.some(l => l.action === 'AS-BUILT SPLICE'));

    // ── Access groups / RBAC ──
    console.log('\nAccess control:');
    r = await admin('/api/access/me');
    check('admin sees all modules', r.status === 200 && r.body.is_admin === true && r.body.modules.length > 5);
    r = await admin('/api/access/groups');
    check('default groups seeded', r.status === 200 && r.body.groups.some(g => g.name === 'admin' && g.is_admin)
      && r.body.groups.some(g => g.name === 'support')
      && r.body.groups.some(g => g.name === 'fiber_team' && g.perms.fiber === 'write'));
    r = await admin('/api/access/groups', { method: 'POST', body: JSON.stringify({ name: 'cashier', label: 'Cashier', modules: ['dashboard','pos','clients'] }) });
    check('create custom group', r.status === 200);
    r = await admin('/api/access/groups/cashier', { method: 'PUT', body: JSON.stringify({ modules: ['dashboard','pos'] }) });
    check('edit group modules', r.status === 200);
    r = await admin('/api/users', { method: 'POST', body: JSON.stringify({ username: 'cash1', password: 'cash123', role: 'cashier' }) });
    check('assign user to custom group', r.status === 200);
    const cashier = jar();
    r = await cashier('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'cash1', password: 'cash123' }) });
    check('cashier logs in', r.status === 200);
    r = await cashier('/api/accounting/accounts');
    check('cashier blocked from accounting', r.status === 403);
    r = await cashier('/api/pos/items');
    check('cashier allowed POS', r.status === 200);
    r = await admin('/api/access/groups/admin', { method: 'PUT', body: JSON.stringify({ modules: [] }) });
    check('cannot limit admin group', r.status === 400);
    r = await admin('/api/access/groups/cashier', { method: 'DELETE' });
    check('cannot delete group in use', r.status === 409);
    // portal account admin
    r = await admin('/api/customer/accounts');
    check('customer portal accounts list', r.status === 200 && Array.isArray(r.body));
    check('the accounts list is client-centric (every client, with a login)', r.body.length >= 1 && r.body.every(a => 'account_no' in a && 'enabled' in a));
    check('every customer is enabled by default', r.body.every(a => a.enabled === 1));
    r = await admin('/api/partner-portal/accounts');
    check('partner portal accounts list', r.status === 200 && Array.isArray(r.body));

    // ── Inventory cost + selling price for POS ──
    console.log('\nInventory pricing:');
    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({ name: 'Fiber patch cord', unit: 'pcs', quantity: 50, unit_cost: 40, selling_price: 120, reorder_level: 5 }) });
    const iid = r.body && r.body.id;
    check('create item w/ cost + selling price', r.status === 200 && iid > 0);
    r = await admin('/api/pos/items');
    const it = (r.body || []).find(x => x.id === iid);
    check('POS sees selling_price', it && it.selling_price === 120 && it.unit_cost === 40);
    r = await admin('/api/inventory/' + iid, { method: 'PUT', body: JSON.stringify({ name: 'Fiber patch cord', unit: 'pcs', unit_cost: 45, selling_price: 150 }) });
    check('update keeps both prices', r.status === 200);
    r = await admin('/api/pos/items');
    const it2 = (r.body || []).find(x => x.id === iid);
    check('updated selling_price persisted', it2 && it2.selling_price === 150 && it2.unit_cost === 45);

    // ── Analytics enhancements ──
    console.log('\nAnalytics+:');
    r = await admin('/api/analytics/dashboard');
    check('dashboard has MRR + churn', r.status === 200 && 'mrr' in r.body && 'churn_rate_pct' in r.body && 'new_clients_month' in r.body);
    r = await admin('/api/analytics/revenue-mix?months=3');
    check('revenue-mix streams', r.status === 200 && r.body.length === 3 && 'isp' in r.body[0] && 'pos' in r.body[0] && 'vendo' in r.body[0]);
    r = await admin('/api/analytics/growth?months=6');
    check('growth series', r.status === 200 && r.body.length === 6 && 'new_clients' in r.body[0] && 'cumulative_active' in r.body[0]);
    r = await admin('/api/analytics/network-capacity');
    check('network capacity shape', r.status === 200 && r.body.cores && r.body.ports && r.body.nap);

    // ── Integrations / settings ──
    console.log('\nSettings/Integrations:');
    r = await admin('/api/integrations');
    check('engine groups listed', r.status === 200 && Array.isArray(r.body.groups) && r.body.groups.some(g => g.id === 'xendit'));
    r = await admin('/api/integrations', { method: 'PUT', body: JSON.stringify({ XENDIT_API_KEY: 'xnd_test_123', BDO_ACCOUNT_NUMBER: '1234567890' }) });
    check('save integration keys', r.status === 200 && r.body.saved === 2);
    {
      const storedDb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
      const stored = storedDb.prepare("SELECT value FROM app_settings WHERE key='XENDIT_API_KEY'").get().value;
      const visible = storedDb.prepare("SELECT value FROM app_settings WHERE key='BDO_ACCOUNT_NUMBER'").get().value;
      storedDb.close();
      check('integration secrets are encrypted at rest while non-secret settings remain readable',
        require('../lib/secretbox').isProtected(stored) && !stored.includes('xnd_test_123') && visible === '1234567890');
    }
    r = await admin('/api/integrations');
    const xg = r.body.groups.find(g => g.id === 'xendit');
    check('secret masked + configured', xg.configured === true && xg.fields[0].value === '' && xg.fields[0].set === true && xg.fields[0].hint.startsWith('•'));
    const bg = r.body.groups.find(g => g.id === 'bank');
    check('non-secret value returned', bg.fields.find(f => f.key === 'BDO_ACCOUNT_NUMBER').value === '1234567890');
    r = await admin('/api/integrations', { method: 'PUT', body: JSON.stringify({ XENDIT_API_KEY: '' }) });
    check('blank secret does not wipe', r.status === 200 && r.body.groups.find(g => g.id === 'xendit').configured === true);
    r = await admin('/api/integrations', { method: 'PUT', body: JSON.stringify({ UNKNOWN_KEY: 'x' }) });
    check('unknown keys ignored', r.status === 200 && r.body.saved === 0);

    // ── Deploy / Auto Update ──────────────────────────────────────────────
    console.log('\nDeploy:');
    r = await admin('/api/deploy/settings');
    check('deploy settings readable', r.status === 200 && 'deploy_auto' in r.body);
    r = await admin('/api/deploy/settings', { method: 'PUT', body: JSON.stringify({ deploy_auto: false, deploy_secret: 'testsecret123', deploy_branch: 'master' }) });
    check('deploy settings saved', r.status === 200);
    r = await admin('/api/deploy/settings');
    check('secret masked in response', r.status === 200 && r.body.deploy_secret === '••••••' && r.body.deploy_auto === '0');
    r = await support('/api/deploy/settings');
    check('deploy settings admin-only', r.status === 403);
    r = await fetch(BASE + '/api/deploy/webhook/github', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=bad' }, body: '{}' });
    check('webhook rejects bad signature', r.status === 401);
    {
      const crypto2 = require('crypto');
      const payload = JSON.stringify({ ref: 'refs/heads/master', head_commit: { id: 'abc1234def', message: 'test' }, pusher: { name: 'tester' } });
      const sig = 'sha256=' + crypto2.createHmac('sha256', 'testsecret123').update(payload).digest('hex');
      const w = await fetch(BASE + '/api/deploy/webhook/github', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig, 'X-GitHub-Event': 'push' }, body: payload });
      const wb = await w.json();
      check('valid webhook accepted (auto-deploy disabled → ignored)', w.status === 200 && wb.ignored === 'auto deploy disabled');
    }
    r = await admin('/api/deploy/log');
    check('deploy log readable', r.status === 200 && Array.isArray(r.body));

    // ── Scheduler ─────────────────────────────────────────────────────────
    console.log('\nScheduler:');
    r = await admin('/api/scheduler/status');
    {
      const jn = (r.body || []).map(j => j.name);
      const coreJobs = ['Enforce Non-Payment', 'Auto Invoice Generation', 'Auto Backup', 'PayMongo Payment Sync', 'SMS Webhook Registration', 'Auto-close Grid Power Tickets', 'Employee GPS Health'];
      check('core scheduler jobs registered', r.status === 200 && Array.isArray(r.body) && r.body.length >= 6 && coreJobs.every(n => jn.includes(n)));
    }

    // ── Money-math regressions (vendo split, OSP loss budget, trace, core edit) ──
    console.log('\nMoney-math & OSP:');
    // Vendo: machine electric comes off the gross BEFORE the partner %
    r = await admin('/api/vendo/machines', { method: 'POST', body: JSON.stringify({ name: 'Vendo Split', address: 'South Test Depot', group_name: 'Search Group', partner_name: 'T Search Partner', partner_share_pct: 30, electric_fee: 200 }) });
    const vsId = r.body.id;
    await admin('/api/vendo/log', { method: 'POST', body: JSON.stringify({ machine_id: vsId, coins_in: 1000, coins_out: 0 }) });
    r = await admin('/api/vendo/sessions?machine_id=' + vsId);
    { const s = (r.body || [])[0] || {};
      check('vendo electric-before-%: partner = 240', s.reseller_share === 240);
      check('vendo owner net = 560 (1000-200-240)', s.total_revenue === 560); }
    r = await admin('/api/vendo/stats');
    { const m = (r.body.byMachine || []).find(x => x.id === vsId) || {};
      check('vendo stats: partner 240 / owner 560', m.partner_share === 240 && m.owner_share === 560); }

    // ── Completion GPS: the trail must actually exist ─────────────────────
    // Two bugs conspired to lock every technician out of finishing a job:
    //   1. the completion's own GPS fix was dropped unless the tech was on duty, and
    //   2. onSiteCheck reported hasTechGps=false whenever the TICKET had no coordinates,
    //      without ever looking at the tech's positions.
    // Most jobs have no site pin, so "no GPS trail" was the normal outcome.
    console.log('\nCompletion GPS trail:');
    await admin('/api/tickets/complete-policy', { method: 'POST', body: JSON.stringify({ gps_mode: 'block' }) });
    r = await admin('/api/payroll/employees', { method: 'POST', body: JSON.stringify({ name: 'T GPS Tech', is_technician: 1 }) });
    const gTech = r.body.id;
    r = await admin('/api/payroll/employees');
    const gPid = ((r.body || []).find(e => e.id === gTech) || {}).portal_id;
    const gEmp = jar();
    await gEmp('/api/employee-portal/login', { method: 'POST', body: JSON.stringify({ username: gPid, password: gPid }) });

    // New-subscriber PPPoE credentials are handed to exactly the assigned employee.
    r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({
      name: 'T Activation Subscriber', contact: '09178880001', due_day: 12,
      pppoe_username: 't-activate-01', pppoe_password: 'activate-secret-01', installer_id: gTech,
    }) });
    const activationClientId = r.body.id;
    const activationTaskId = r.body.activation && r.body.activation.task_id;
    check('new client queues PPPoE activation to assigned employee', r.status === 200
      && r.body.activation.queued === true && r.body.activation.employee_id === gTech && activationTaskId);
    r = await gEmp('/api/employee-portal/activation-tasks');
    const activationTask = (r.body || []).find(x => x.id === activationTaskId) || {};
    check('assigned employee receives client PPPoE credentials online only', r.status === 200
      && /no-store/i.test(r.headers.get('cache-control') || '')
      && activationTask.client_id === activationClientId
      && activationTask.pppoe_username === 't-activate-01'
      && activationTask.pppoe_password === 'activate-secret-01');
    r = await gEmp('/api/employee-portal/notifications/feed');
    const activationNotice = (r.body.items || []).find(x => x.activation_task_id === activationTaskId) || {};
    check('activation notification links to My Jobs without exposing password', activationNotice.kind === 'client_activation'
      && !JSON.stringify(activationNotice).includes('activate-secret-01'));
    let other = await admin('/api/payroll/employees', { method: 'POST', body: JSON.stringify({ name: 'T Activation Other', is_technician: 1 }) });
    const otherId = other.body.id;
    other = await admin('/api/payroll/employees');
    const otherPid = ((other.body || []).find(e => e.id === otherId) || {}).portal_id;
    const otherEmp = jar();
    await otherEmp('/api/employee-portal/login', { method: 'POST', body: JSON.stringify({ username: otherPid, password: otherPid }) });
    r = await otherEmp('/api/employee-portal/activation-tasks');
    check('unassigned employee cannot read another employee activation', r.status === 200 && !(r.body || []).some(x => x.id === activationTaskId));
    r = await otherEmp('/api/employee-portal/activation-tasks/' + activationTaskId + '/complete', { method: 'POST', body: '{}' });
    check('unassigned employee cannot complete another employee activation', r.status === 404);
    r = await gEmp('/api/employee-portal/activation-tasks/' + activationTaskId + '/complete', { method: 'POST', body: JSON.stringify({ note: 'Router and customer device verified' }) });
    check('assigned employee completes activation with durable status', r.status === 200 && r.body.status === 'completed' && !r.body.already_completed);
    r = await gEmp('/api/employee-portal/activation-tasks');
    check('completed activation leaves the employee work queue', r.status === 200 && !(r.body || []).some(x => x.id === activationTaskId));

    // A deliberate live fix is accepted for the mandatory app-opening gate even while off duty;
    // continuous sampling itself is controlled by /gps/policy.
    r = await gEmp('/api/employee-portal/location', { method: 'POST', body: JSON.stringify({ lat: 7.8075, lng: 122.7563, accuracy: 12 }) });
    check('off-duty app-opening GPS fix is quality verified', r.status === 200 && r.body.ok === true && r.body.accepted === true && r.body.trail_recorded === true && r.body.trail_id
      && r.body.on_duty === false && r.body.tracking_scope === 'quality-verified');
    r = await gEmp('/api/employee-portal/gps/policy');
    check('continuous GPS pauses off duty with no active job', r.status === 200 && r.body.tracking_required === false && r.body.track_off_duty === false);
    r = await gEmp('/api/employee-portal/duty/start', { method: 'POST', body: '{}' });
    check('technician can start duty before sharing GPS', r.status === 200 && r.body.on_duty === true);
    r = await gEmp('/api/employee-portal/location', { method: 'POST', body: JSON.stringify({ lat: 91, lng: 122.7563 }) });
    check('GPS endpoint rejects out-of-range coordinates', r.status === 400);
    r = await gEmp('/api/employee-portal/location', { method: 'POST', body: JSON.stringify({ lat: 7.8075, lng: 122.7563, accuracy: 12 }) });
    check('on-duty GPS update is accepted', r.status === 200 && r.body.ok === true && r.body.accepted === true);

    const batchPoint = { point_uuid: 'gps-offline-batch-1', lat: 7.80751, lng: 122.75631, accuracy: 9,
      captured_at: new Date().toISOString(), device_id: 'test-phone-primary', source: 'offline-batch', battery_pct: 74 };
    r = await gEmp('/api/employee-portal/locations/batch', { method: 'POST', body: JSON.stringify({ points: [batchPoint] }) });
    check('offline GPS batch uploads accepted points', r.status === 200 && r.body.received === 1 && r.body.accepted === 1 && r.body.results[0].duplicate === false);
    r = await gEmp('/api/employee-portal/locations/batch', { method: 'POST', body: JSON.stringify({ points: [batchPoint] }) });
    check('offline GPS batch replay is idempotent', r.status === 200 && r.body.results[0].duplicate === true);
    r = await gEmp('/api/employee-portal/location', { method: 'POST', body: JSON.stringify({ point_uuid: 'gps-poor-accuracy-1', lat: 7.80751, lng: 122.75631, accuracy: 900, device_id: 'test-phone-primary' }) });
    check('low-accuracy GPS is stored but excluded from live dispatch', r.status === 200 && r.body.accepted === false && r.body.reject_reason === 'accuracy_too_low');
    r = await gEmp('/api/employee-portal/location', { method: 'POST', body: JSON.stringify({ point_uuid: 'gps-mock-1', lat: 7.80751, lng: 122.75631, accuracy: 5, mocked: true, device_id: 'test-phone-primary' }) });
    check('mock GPS is rejected and flagged', r.status === 200 && r.body.accepted === false && r.body.reject_reason === 'mock_location');
    r = await gEmp('/api/employee-portal/location', { method: 'POST', body: JSON.stringify({ point_uuid: 'gps-second-phone-1', lat: 7.80751, lng: 122.75631, accuracy: 5, device_id: 'test-phone-secondary' }) });
    check('a second employee phone waits for staff approval', r.status === 200 && r.body.accepted === false && r.body.reject_reason === 'device_unapproved');
    let devices = (await admin('/api/tickets/gps-devices')).body || [];
    const pendingPhone = devices.find(d => d.employee_id === gTech && d.device_id === 'test-phone-secondary');
    r = await admin('/api/tickets/gps-devices/' + pendingPhone.id, { method: 'PATCH', body: JSON.stringify({ approved: true }) });
    check('staff can approve a replacement employee phone', r.status === 200 && r.body.approved === true);

    // A job with NO site coordinates — the common case on this board.
    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: 'T no-site-gps job', priority: 'low', category: 'other' }) });
    const gTk = r.body.id;
    await admin('/api/tickets/' + gTk + '/assign', { method: 'POST', body: JSON.stringify({ assigned_employee_id: gTech, notify: false }) });
    r = await admin('/api/tickets/' + gTk + '/photo', { method: 'POST', body: JSON.stringify({ data: 'data:image/png;base64,PHNjcmlwdD4=', kind: 'after' }) });
    check('ticket photo rejects content that does not match its MIME type', r.status === 400);
    await admin('/api/tickets/' + gTk + '/photo', { method: 'POST', body: JSON.stringify({ data: 'data:image/png;base64,iVBORw0KGgo=', kind: 'after' }) });

    r = await admin('/api/tickets/technician-locations');
    const liveTech = (r.body || []).find(e => e.id === gTech) || {};
    check('support GPS feed includes current job context', r.status === 200 && liveTech.on_duty === 1
      && liveTech.current_ticket_id === gTk && liveTech.current_ticket_no);
    check('support GPS feed includes technician avatar state', r.status === 200
      && Object.prototype.hasOwnProperty.call(liveTech, 'has_photo'));
    check('support GPS feed reports today trail health', r.status === 200 && liveTech.trail_points_today >= 2);
    check('support GPS feed includes accuracy, battery, source and health diagnostics', r.status === 200
      && 'gps_accuracy_m' in liveTech && 'battery_pct' in liveTech && 'gps_source' in liveTech && 'gps_health_code' in liveTech);
    r = await admin('/api/tickets/map-assets');
    check('dispatch map asset feed is scoped and structured', r.status === 200
      && Array.isArray(r.body.subscribers) && Array.isArray(r.body.vendos));
    r = await admin('/api/tickets/employee-track/' + gTech);
    check('support can replay the continuous portal GPS trail', r.status === 200 && Array.isArray(r.body)
      && r.body.some(p => p.lat === 7.8075 && p.lng === 122.7563));
    r = await admin('/api/tickets/employee-track/' + gTech + '/summary');
    check('support trail summary reports verified distance, stops and rejected-point count', r.status === 200
      && r.body.employee.id === gTech && Array.isArray(r.body.stops) && r.body.rejected_points >= 2);

    r = await gEmp('/api/employee-portal/duty/end', { method: 'POST', body: '{}' });
    check('ending duty changes attendance state', r.status === 200 && r.body.on_duty === false);
    r = await gEmp('/api/employee-portal/gps/policy');
    check('active assigned job keeps tracking required after duty ends', r.status === 200 && r.body.tracking_required === true && r.body.active_job === true);

    // The tech is OFF DUTY — duty starts at the biometric and is often not reflected.
    r = await gEmp('/api/employee-portal/my-tickets/' + gTk + '/stage', { method: 'POST',
      body: JSON.stringify({ stage: 'completed', resolution: 'fixed the line', gps_lat: 7.8075, gps_lng: 122.7563 }) });
    check('an off-duty completion fix is kept, not dropped', r.status === 200, JSON.stringify(r.body).slice(0, 90));
    check('a job with no site pin completes when the tech HAS a fix', r.status === 200 && !r.body.error);
    r = await admin('/api/payroll/employees');
    check('the completion fix is recorded on the technician',
      ((r.body || []).find(e => e.id === gTech) || {}).last_lat != null);

    // A tech with NO fix at all is still blocked — the rule still bites where it should.
    r = await admin('/api/payroll/employees', { method: 'POST', body: JSON.stringify({ name: 'T NoFix Tech', is_technician: 1 }) });
    const nTech = r.body.id;
    r = await admin('/api/payroll/employees');
    const nPid = ((r.body || []).find(e => e.id === nTech) || {}).portal_id;
    const nEmp = jar();
    await nEmp('/api/employee-portal/login', { method: 'POST', body: JSON.stringify({ username: nPid, password: nPid }) });
    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: 'T no-fix job', priority: 'low', category: 'other' }) });
    const gTk2 = r.body.id;
    await admin('/api/tickets/' + gTk2 + '/assign', { method: 'POST', body: JSON.stringify({ assigned_employee_id: nTech, notify: false }) });
    await admin('/api/tickets/' + gTk2 + '/photo', { method: 'POST', body: JSON.stringify({ data: 'data:image/png;base64,iVBORw0KGgo=', kind: 'after' }) });
    r = await nEmp('/api/employee-portal/my-tickets/' + gTk2 + '/stage', { method: 'POST',
      body: JSON.stringify({ stage: 'completed', resolution: 'done' }) });
    check('a tech with no position at all is still blocked', r.status === 400 && r.body.needs_gps === true, JSON.stringify(r.body).slice(0, 80));
    r = await nEmp('/api/employee-portal/my-tickets/' + gTk2 + '/stage', { method: 'POST',
      body: JSON.stringify({ stage: 'completed', resolution: 'done', gps_override_reason: 'no signal in the basement' }) });
    check('the override reason lets it through, flagged', r.status === 200 && r.body.gps_overridden === true, JSON.stringify(r.body).slice(0, 80));

    // ── Field collection: partner paid by electric fee OR free voucher ─────
    // The two are mutually exclusive. 'voucher' means nothing comes off the top, so the
    // partner's % is computed on the FULL net — they earn more, and the owner absorbs it.
    console.log('\nVendo partner compensation:');
    r = await admin('/api/payroll/employees', { method: 'POST', body: JSON.stringify({ name: 'T Vendo Collector' }) });
    const vcId = r.body.id;
    r = await admin('/api/payroll/employees');
    const vcPid = ((r.body || []).find(e => e.id === vcId) || {}).portal_id;
    const emp = jar();
    r = await emp('/api/employee-portal/login', { method: 'POST', body: JSON.stringify({ username: vcPid, password: vcPid }) });
    check('the collector can sign in to the portal', r.status === 200, JSON.stringify(r.body).slice(0, 60));

    // Stable monitoring identity must drive the field status even when the monitor name/MAC
    // differs. The address fallback also keeps manually created machines navigable.
    r = await admin('/api/monitoring/devices', { method: 'POST', body: JSON.stringify({ name: 'Different Monitor Label', ip: '192.0.2.89', type: 'vendo' }) });
    const runDeviceId = r.body.id;
    const runLinkDb = new DatabaseSync(path.join(tmp, 'test.db'));
    runLinkDb.prepare("UPDATE network_devices SET status='down',checked_at=datetime('now','localtime'),check_source='ping' WHERE id=?").run(runDeviceId);
    runLinkDb.prepare('UPDATE vendo_machines SET network_device_id=? WHERE id=?').run(runDeviceId, vsId);
    runLinkDb.close();
    r = await emp('/api/employee-portal/network-monitor');
    const employeeNetwork = r.body || {};
    const employeeDevice = (employeeNetwork.devices || []).find(d => d.name === 'Different Monitor Label') || {};
    const employeePppoe = (employeeNetwork.pppoe_clients || []).find(c => c.name === 'Juan Dela Cruz') || {};
    check('Employee Network Monitor exposes current operational state as read only', r.status === 200
      && employeeNetwork.read_only === true && employeeDevice.state === 'offline'
      && employeeNetwork.device_counts.offline >= 1 && Array.isArray(employeeNetwork.areas)
      && employeePppoe.account_no && ['online','offline','unknown'].includes(employeePppoe.state));
    check('Employee PPPoE monitoring omits credentials, contact, billing, addressing and admin config',
      !('offline_clients' in employeeNetwork) && !('config' in employeeNetwork)
      && !('ip' in employeeDevice) && !('mac' in employeeDevice) && !('gps_lat' in employeeDevice)
      && !('seller_contact' in employeeDevice) && !('open_ticket_id' in employeeDevice)
      && !('pppoe_username' in employeePppoe) && !('pppoe_password' in employeePppoe)
      && !('contact' in employeePppoe) && !('address' in employeePppoe) && !('balance' in employeePppoe));
    r = await emp('/api/employee-portal/network-monitor', { method: 'POST', body: '{}' });
    check('Employee Network Monitor has no mutation endpoint', r.status === 404);
    r = await emp('/api/employee-portal/my/vendo-run');
    const runMachine = (r.body || []).find(m => m.id === vsId) || {};
    check('Employee Vendo Run uses the stable monitoring link for live status', r.status === 200 && runMachine.monitoring_linked === true && runMachine.live_status === 'down');
    check('Employee Vendo Run falls back to the machine address for field location', runMachine.location === 'South Test Depot');
    const runCleanupDb = new DatabaseSync(path.join(tmp, 'test.db'));
    runCleanupDb.prepare('UPDATE vendo_machines SET network_device_id=NULL WHERE id=?').run(vsId);
    runCleanupDb.prepare('DELETE FROM network_devices WHERE id=?').run(runDeviceId);
    runCleanupDb.prepare("UPDATE vendo_machines SET mac='AA:BB:CC:12:34:56',esp_hw_id='HW-VENDO-SEARCH' WHERE id=?").run(vsId);
    runCleanupDb.close();

    r = await emp('/api/employee-portal/vendo-machines?q=Search%20Partner');
    const searchMachine = (r.body || []).find(m => m.id === vsId) || {};
    check('employee Vendo search finds a machine by partner', r.status === 200 && searchMachine.name === 'Vendo Split');
    r = await emp('/api/employee-portal/vendo-machines?q=' + vsId);
    check('employee Vendo search finds a machine by numeric ID', r.status === 200 && (r.body || []).some(m => m.id === vsId));
    r = await emp('/api/employee-portal/vendo-machines?q=AA%3ABB%3ACC');
    check('employee Vendo search finds a machine by MAC', r.status === 200 && (r.body || []).some(m => m.id === vsId && m.mac === 'AA:BB:CC:12:34:56'));

    r = await emp('/api/employee-portal/vendo-sales', { method: 'POST', body: JSON.stringify({ machine_id: vsId, coins_in: 1000, confirm: 1, partner_comp: 'nonsense' }) });
    check('an unrecognised partner_comp is refused, not stored', r.status === 400 && /electric.*voucher/.test(r.body.error || ''));

    r = await emp('/api/employee-portal/vendo-sales', { method: 'POST', body: JSON.stringify({ machine_id: vsId, coins_in: 1000, confirm: 1 }) });
    check('default collection uses the machine electric fee (partner 240)', r.body.share && r.body.share.reseller_share === 240, JSON.stringify(r.body.share));

    r = await emp('/api/employee-portal/vendo-sales', { method: 'POST', body: JSON.stringify({ machine_id: vsId, coins_in: 1000, confirm: 1, partner_comp: 'voucher', voucher_note: '2 free vouchers given' }) });
    const vSale = r.body.id;
    check('voucher: no electric fee comes off the top', r.body.electric_fee === 0, 'got ' + r.body.electric_fee);
    check('voucher: partner earns on the full net (300, not 240)', r.body.share.reseller_share === 300, JSON.stringify(r.body.share));

    r = await emp('/api/employee-portal/vendo-sales', { method: 'POST', body: JSON.stringify({ machine_id: vsId, coins_in: 1000, confirm: 1, partner_comp: 'electric', electric_fee: 100 }) });
    check('a per-collection electric fee overrides the machine default', r.body.share.reseller_share === 270, JSON.stringify(r.body.share));
    r = await emp('/api/employee-portal/vendo-sales', { method: 'POST', body: JSON.stringify({ machine_id: vsId, coins_in: 1000, confirm: 1, electric_fee: -5 }) });
    check('a negative electric fee is refused', r.status === 400);
    r = await emp('/api/employee-portal/vendo-sales', { method: 'POST', body: JSON.stringify({ machine_id: vsId, coins_in: 1000, coins_out: -1, confirm: 1 }) });
    check('a negative change-out amount is refused', r.status === 400);

    // Kitifi Current Sales is the system amount that its own "Reset Sales" action clears.
    // Link the machine to a synced device so approval can show actual-vs-system variance,
    // then prove the external reset without touching a real Kitifi installation.
    r = await admin('/api/monitoring/kitifi/config', { method: 'PUT', body: JSON.stringify({
      base: KITIFI_MOCK_ORIGIN, user: 'kitifi-test', pass: 'kitifi-pass', context: 'vendo', enabled: true,
    }) });
    check('Kitifi test connection can be configured', r.status === 200 && r.body.ok === true);
    const kitifiLinkDb = new DatabaseSync(path.join(tmp, 'test.db'));
    const kitifiDeviceId = kitifiLinkDb.prepare(`INSERT INTO network_devices
      (name,type,ip,mac,sales_total,sales_current,enabled) VALUES (?,?,?,?,?,?,1)`)
      .run('Vendo Split', 'vendo', '192.0.2.89', 'AA:BB:CC:12:34:56', 5920, 920).lastInsertRowid;
    kitifiLinkDb.prepare('UPDATE vendo_machines SET network_device_id=? WHERE id=?').run(kitifiDeviceId, vsId);
    kitifiLinkDb.close();

    // Kitifi is polled near-realtime server-side; the Vendo screen receives the completed
    // snapshot through SSE and reads this compact feed without rebuilding its accounting table.
    kitifiMock.state.activeUsers = 3;
    r = await admin('/api/monitoring/kitifi/sync', { method: 'POST', body: '{}' });
    check('near-real-time Kitifi sync completes on demand', r.status === 200 && /Kitifi sync: 1 machines/.test(r.body.result || ''));
    r = await admin('/api/vendo/live');
    const kitifiLive = (r.body.items || []).find(x => x.id === vsId) || {};
    check('Vendo live feed includes Kitifi sales, users and fresh heartbeat', r.status === 200
      && kitifiLive.sales_current === 920 && kitifiLive.sales_total === 5920
      && kitifiLive.active_users === 3 && kitifiLive.telemetry_source === 'kitifi'
      && kitifiLive.telemetry_stale === false && kitifiLive.telemetry_age_seconds <= 5,
      JSON.stringify(kitifiLive));
    check('Vendo live feed reports Kitifi source freshness and cadence', r.body.source?.status === 'ok'
      && r.body.source?.stale === false && r.body.poll_seconds === 10, JSON.stringify(r.body.source));

    // A fresh Kitifi heartbeat is authoritative recovery evidence. It must close even an
    // acknowledged system outage immediately, while a human-created ticket for the same device
    // remains open.
    const kitifiRecoveryDb = new DatabaseSync(path.join(tmp, 'test.db'));
    const kitifiAutoTicket = Number(kitifiRecoveryDb.prepare(`INSERT INTO tickets
      (ticket_no,subject,description,type,category,priority,status,source,target_type,target_id,taken_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run('TK-VENDO-RECOVERY','Device DOWN — Vendo Split','Automatic device outage','technical','no_connection','urgent','ongoing','auto-device','device',kitifiDeviceId,'dispatcher').lastInsertRowid);
    const kitifiManualTicket = Number(kitifiRecoveryDb.prepare(`INSERT INTO tickets
      (ticket_no,subject,description,type,category,priority,status,source,target_type,target_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run('TK-VENDO-MANUAL','Inspect Vendo Split','Manual device work','technical','other','normal','ongoing','staff','device',kitifiDeviceId).lastInsertRowid);
    kitifiRecoveryDb.prepare("UPDATE network_devices SET status='down',ticket_id=? WHERE id=?").run(kitifiAutoTicket, kitifiDeviceId);
    kitifiRecoveryDb.close();
    r = await admin('/api/monitoring/kitifi/sync', { method: 'POST', body: '{}' });
    const kitifiRecoveryCheck = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
    const kitifiAutoClosed = kitifiRecoveryCheck.prepare('SELECT status,resolution_code,resolution FROM tickets WHERE id=?').get(kitifiAutoTicket);
    const kitifiManualOpen = kitifiRecoveryCheck.prepare('SELECT status FROM tickets WHERE id=?').get(kitifiManualTicket);
    const kitifiTicketLink = kitifiRecoveryCheck.prepare('SELECT ticket_id FROM network_devices WHERE id=?').get(kitifiDeviceId);
    kitifiRecoveryCheck.close();
    check('fresh Kitifi heartbeat auto-closes an acknowledged Vendo outage in the same sync', r.status === 200
      && kitifiAutoClosed.status === 'completed' && kitifiAutoClosed.resolution_code === 'self_recovered'
      && /Kitifi/.test(kitifiAutoClosed.resolution || '') && kitifiTicketLink.ticket_id == null,
      JSON.stringify({ result: r.body.result, ticket: kitifiAutoClosed }));
    check('Vendo recovery never closes a manually-created support ticket', kitifiManualOpen.status === 'ongoing');
    const kitifiRecoveryCleanup = new DatabaseSync(path.join(tmp, 'test.db'));
    kitifiRecoveryCleanup.prepare('DELETE FROM ticket_updates WHERE ticket_id IN (?,?)').run(kitifiAutoTicket, kitifiManualTicket);
    kitifiRecoveryCleanup.prepare('DELETE FROM tickets WHERE id IN (?,?)').run(kitifiAutoTicket, kitifiManualTicket);
    kitifiRecoveryCleanup.close();

    // Kitifi is authoritative for NAT'd Vendo machines. A heartbeat older than 15 minutes must
    // open one automatic ticket during the 10-second sync, and subsequent stale syncs must not
    // duplicate it. A fresh heartbeat then closes that same ticket.
    kitifiMock.state.seenEpoch = Math.floor(Date.now() / 1000) - (16 * 60);
    r = await admin('/api/monitoring/kitifi/sync', { method: 'POST', body: '{}' });
    const staleTicketDb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
    const staleTickets = staleTicketDb.prepare(`SELECT id,status,description FROM tickets
      WHERE source='auto-device' AND target_type='device' AND target_id=?
        AND status NOT IN ('completed','cancelled','resolved','closed')`).all(kitifiDeviceId);
    const staleDevice = staleTicketDb.prepare('SELECT status,down_reason,ticket_id FROM network_devices WHERE id=?').get(kitifiDeviceId);
    staleTicketDb.close();
    check('stale Kitifi heartbeat opens an automatic Vendo ticket in the same sync', r.status === 200
      && staleTickets.length === 1 && staleTickets[0].status === 'new'
      && /has not checked in to Kitifi/.test(staleTickets[0].description || '')
      && staleDevice.status === 'down' && staleDevice.down_reason === 'kitifi-stale'
      && staleDevice.ticket_id === staleTickets[0].id && /1 stale ticket/.test(r.body.result || ''),
      JSON.stringify({ result: r.body.result, staleTickets, staleDevice }));
    r = await admin('/api/monitoring/kitifi/sync', { method: 'POST', body: '{}' });
    const staleDedupDb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
    const staleTicketCount = staleDedupDb.prepare(`SELECT COUNT(*) n FROM tickets
      WHERE source='auto-device' AND target_type='device' AND target_id=?
        AND status NOT IN ('completed','cancelled','resolved','closed')`).get(kitifiDeviceId).n;
    staleDedupDb.close();
    check('repeated stale Kitifi sync does not duplicate the Vendo ticket', r.status === 200
      && staleTicketCount === 1 && !/stale ticket\(s\) opened/.test(r.body.result || ''), r.body.result);
    kitifiMock.state.seenEpoch = null;
    r = await admin('/api/monitoring/kitifi/sync', { method: 'POST', body: '{}' });
    const staleRecoveryDb = new DatabaseSync(path.join(tmp, 'test.db'));
    const staleRecovered = staleRecoveryDb.prepare('SELECT status,resolution_code FROM tickets WHERE id=?').get(staleTickets[0].id);
    check('fresh Kitifi heartbeat closes the stale Vendo ticket', r.status === 200
      && staleRecovered.status === 'completed' && staleRecovered.resolution_code === 'self_recovered', JSON.stringify(staleRecovered));
    staleRecoveryDb.prepare('DELETE FROM ticket_updates WHERE ticket_id=?').run(staleTickets[0].id);
    staleRecoveryDb.prepare('DELETE FROM tickets WHERE id=?').run(staleTickets[0].id);
    staleRecoveryDb.prepare("DELETE FROM network_events WHERE kind='device_down' AND target='Vendo Split'").run();
    staleRecoveryDb.close();
    kitifiMock.state.seenEpoch = 0;
    r = await admin('/api/monitoring/kitifi/sync', { method: 'POST', body: '{}' });
    const noHeartbeatDb = new DatabaseSync(path.join(tmp, 'test.db'));
    const noHeartbeatTicket = noHeartbeatDb.prepare(`SELECT id,status,description FROM tickets
      WHERE source='auto-device' AND target_type='device' AND target_id=?
        AND status NOT IN ('completed','cancelled','resolved','closed')`).get(kitifiDeviceId);
    check('missing Kitifi heartbeat also opens one automatic Vendo ticket', r.status === 200
      && noHeartbeatTicket && /returned no Kitifi heartbeat/.test(noHeartbeatTicket.description || ''),
      JSON.stringify({ result: r.body.result, noHeartbeatTicket }));
    noHeartbeatDb.prepare('DELETE FROM ticket_updates WHERE ticket_id=?').run(noHeartbeatTicket.id);
    noHeartbeatDb.prepare('DELETE FROM tickets WHERE id=?').run(noHeartbeatTicket.id);
    noHeartbeatDb.prepare("DELETE FROM network_events WHERE kind='device_down' AND target='Vendo Split'").run();
    noHeartbeatDb.prepare('UPDATE network_devices SET ticket_id=NULL WHERE id=?').run(kitifiDeviceId);
    noHeartbeatDb.close();
    kitifiMock.state.seenEpoch = null;

    // The reviewer must see what the FIELD recorded, not the machine's standing fee.
    r = await admin('/api/vendo/pending');
    const pv = (r.body || []).find(x => x.id === vSale) || {};
    check('the pending review shows the voucher collection at fee 0', pv.electric_fee === 0, 'got ' + pv.electric_fee);
    check('and its share stays 300', pv.share && pv.share.reseller_share === 300, JSON.stringify(pv.share));
    check('pending review compares actual collection with Kitifi Current Sales', pv.actual_collected === 1000
      && pv.system_sales === 920 && pv.variance === 80, JSON.stringify({ actual: pv.actual_collected, system: pv.system_sales, variance: pv.variance }));

    // Approval must carry it onto the session, or the ledger silently uses the machine fee.
    r = await admin('/api/vendo/pending/' + vSale + '/approve', { method: 'POST', body: '{}' });
    const vSess = r.body.session_id;
    check('the voucher collection approves', r.status === 200 && !!vSess);
    check('approval returns actual, system and variance figures', r.body.reconciliation?.actual_collected === 1000
      && r.body.reconciliation?.system_sales === 920 && r.body.reconciliation?.variance === 80);
    check('approval resets and verifies Kitifi Current Sales', r.body.kitifi_reset?.ok === true
      && r.body.kitifi_reset?.status === 'reset' && kitifiMock.state.currentSales === 0
      && kitifiMock.state.resetRequests.some(x => x.action === 'resetsalespervendo' && x.id === 77));
    r = await admin('/api/vendo/pending/' + vSale + '/approve', { method: 'POST', body: '{}' });
    check('an approved field collection cannot post a second session', r.status === 404);
    r = await admin('/api/vendo/sessions?machine_id=' + vsId);
    const sRow = (r.body || []).find(x => x.id === vSess) || {};
    check('the approved session kept fee 0 (not the machine 200)', sRow.electric_fee === 0, 'got ' + sRow.electric_fee);
    check('the approved session pays the partner 300', sRow.reseller_share === 300, 'got ' + sRow.reseller_share);
    check('the session records that vouchers were given', /voucher/i.test(sRow.notes || ''), String(sRow.notes || '').slice(0, 70));
    check('session preserves verified Kitifi reconciliation and reset audit', sRow.sys_expected === 920 && sRow.sys_variance === 80
      && sRow.system_sales_source === 'kitifi_current_live' && sRow.kitifi_reset_status === 'reset'
      && sRow.kitifi_reset_before === 920 && sRow.kitifi_reset_after === 0, JSON.stringify(sRow).slice(0, 180));
    r = await admin('/api/vendo/pending?status=approved');
    const approvedPv = (r.body || []).find(x => x.id === vSale) || {};
    check('approved review displays stored variance and reset state', approvedPv.actual_collected === 1000
      && approvedPv.system_sales === 920 && approvedPv.variance === 80 && approvedPv.kitifi_reset_status === 'reset');

    // A Kitifi outage must remain visible but must not roll back cash/ledger approval.
    kitifiMock.state.currentSales = 300; kitifiMock.state.failReset = true;
    const resetFailDb = new DatabaseSync(path.join(tmp, 'test.db'));
    resetFailDb.prepare('UPDATE network_devices SET sales_current=300,sales_total=6220 WHERE id=?').run(kitifiDeviceId);
    resetFailDb.close();
    r = await emp('/api/employee-portal/vendo-sales', { method: 'POST', body: JSON.stringify({ machine_id: vsId, coins_in: 250, coins_out: 20, confirm: 1 }) });
    const failSale = r.body.id;
    r = await admin('/api/vendo/pending/' + failSale + '/approve', { method: 'POST', body: '{}' });
    check('Kitifi reset failure does not lose the approved collection', r.status === 200 && !!r.body.session_id
      && r.body.kitifi_reset?.ok === false && r.body.kitifi_reset?.status === 'failed');
    const resetAuditDb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
    const failedResetSession = resetAuditDb.prepare('SELECT * FROM vendo_sessions WHERE id=?').get(r.body.session_id);
    const approvedFailSale = resetAuditDb.prepare('SELECT status,session_id FROM vendo_sales_pending WHERE id=?').get(failSale);
    resetAuditDb.close();
    check('failed reset is durable and auditable with the collection still approved', approvedFailSale.status === 'approved'
      && approvedFailSale.session_id === r.body.session_id && failedResetSession.sys_expected === 300
      && failedResetSession.sys_variance === -70 && failedResetSession.kitifi_reset_status === 'failed'
      && /mock Kitifi reset outage/.test(failedResetSession.kitifi_reset_error || ''));
    kitifiMock.state.failReset = false;

    // OSP loss budget: 3.2km*0.35 + 4*0.1 + 2*0.3 = 2.12 dB (PASS vs 28)
    r = await admin('/api/osp/readings', { method: 'POST', body: JSON.stringify({ label: 'L1', distance_km: 3.2, atten_db_km: 0.35, splice_count: 4, splice_loss: 0.1, connector_count: 2, connector_loss: 0.3, budget_db: 28 }) });
    check('OSP loss = 2.12 dB → PASS', r.status === 200 && r.body.calc_loss_db === 2.12 && r.body.result === 'PASS');
    r = await admin('/api/osp/readings', { method: 'POST', body: JSON.stringify({ label: 'L2', measured_db: 30, budget_db: 28 }) });
    check('OSP measured 30 > budget 28 → FAIL', r.body.result === 'FAIL');

    // OSP cable-path trace: 1200+600+150 = 1950 m, 3 segments → 2 splices
    await admin('/api/osp/cables', { method: 'POST', body: JSON.stringify({ code: 'C1', from_point: 'OLT', to_point: 'FDH-A', length_m: 1200 }) });
    await admin('/api/osp/cables', { method: 'POST', body: JSON.stringify({ code: 'C2', from_point: 'FDH-A', to_point: 'NAP-3', length_m: 600 }) });
    await admin('/api/osp/cables', { method: 'POST', body: JSON.stringify({ code: 'C3', from_point: 'NAP-3', to_point: 'CST01', length_m: 150 }) });
    r = await admin('/api/osp/trace?from=OLT&to=CST01');
    check('OSP trace: 3 seg, 2 splices, 1.95 km', r.body.found === true && r.body.segments === 3 && r.body.splice_count === 2 && r.body.distance_km === 1.95);
    r = await admin('/api/osp/trace?from=OLT&to=NOWHERE');
    check('OSP trace no-path handled', r.body.found === false);

    // OSP fault report → open count → resolve
    r = await admin('/api/osp/activity', { method: 'POST', body: JSON.stringify({ activity_type: 'Fiber Cut', status: 'open', technician: 'Kent' }) });
    const faultId = r.body.id;
    r = await admin('/api/osp/activity');
    check('open fault counted', r.body.summary.open_faults === 1);
    await admin('/api/osp/activity/' + faultId + '/resolve', { method: 'POST', body: '{}' });
    r = await admin('/api/osp/activity');
    check('resolved fault clears open count', r.body.summary.open_faults === 0);

    // Fiber core bulk edit + 1-core feeder
    r = await admin('/api/fiber/feeders', { method: 'POST', body: JSON.stringify({ name: 'FDR-Edit', capacity: 6 }) });
    const feId = r.body.id;
    r = await admin('/api/fiber/feeders/' + feId + '/cores/edit', { method: 'POST', body: JSON.stringify({ cores: [1, 2, 3], connected_node: 'BULK-NODE', status: 'LIT' }) });
    check('bulk edit 3 cores', r.status === 200 && r.body.updated === 3);
    r = await admin('/api/fiber/feeders/' + feId + '/ledger');
    check('bulk-edited cores updated', r.body.cores[0].connected_node === 'BULK-NODE' && r.body.cores[0].status === 'LIT' && r.body.cores[2].connected_node === 'BULK-NODE');
    r = await admin('/api/fiber/feeders', { method: 'POST', body: JSON.stringify({ name: 'FDR-One', capacity: 1 }) });
    check('feeder of 1 core allowed', r.status === 200);
    r = await admin('/api/fiber/feeders/' + r.body.id + '/ledger');
    check('1-core feeder has exactly 1 core', r.body.cores.length === 1 && r.body.cores[0].global_core === 1);

    // ── Payroll engine ────────────────────────────────────────────────────
    // Every check below is a bug that was live in production. They are here so it
    // cannot come back silently.
    console.log('\nPayroll engine:');
    r = await admin('/api/payroll/schedules', { method: 'POST', body: JSON.stringify({ name: 'T-Reg', time_in: '08:00', time_out: '17:00', work_days: '1,2,3,4,5,6', hours_per_day: 8, break_minutes: 60 }) });
    const schedId = r.body.id;

    const mkEmp = (name, extra) => admin('/api/payroll/employees', { method: 'POST', body: JSON.stringify({
      name, employment_type: 'regular', pay_frequency: 'semi-monthly', schedule_id: schedId,
      hire_date: '2024-01-01', status: 'active', ...extra }) });

    r = await mkEmp('T Monthly', { basic_salary: 13000 });      const empA = r.body.id;
    r = await mkEmp('T Rounding', { basic_salary: 12100 });     const empB = r.body.id;
    r = await mkEmp('T NoBenefits', { basic_salary: 13000, benefit_sss: 0, benefit_philhealth: 0, benefit_pagibig: 0, benefit_bir: 0 });
    const empC = r.body.id;
    // A standing MONTHLY deduction (cash advance etc): ₱1,000/month must come off as ₱500 in
    // each half — taking it whole in both periods would double it over the month.
    r = await mkEmp('T MonthlyDed', { basic_salary: 12000, monthly_deduction: 1000,
      benefit_sss: 0, benefit_philhealth: 0, benefit_pagibig: 0, benefit_bir: 0 });
    const empD2 = r.body.id;

    // POST /employees accepted schedule_id and threw it away — it was neither destructured
    // nor inserted. Every employee created through the API had no work schedule, so it could
    // never be judged late or absent. Nothing complained; the field simply vanished.
    r = await admin('/api/payroll/employees');
    check('create persists schedule_id (it used to be silently dropped)',
      ((r.body || []).find(e => e.id === empA) || {}).schedule_id === schedId,
      'got ' + JSON.stringify(((r.body || []).find(e => e.id === empA) || {}).schedule_id));
    r = await admin('/api/payroll/employees', { method: 'POST', body: JSON.stringify({ name: 'T BadSched', schedule_id: 999999 }) });
    check('a schedule_id that does not exist is rejected', r.status === 400);

    // One absence for empA on a scheduled workday (2026-01-05 is a Monday).
    await admin('/api/payroll/attendance', { method: 'POST', body: JSON.stringify({ employee_id: empA, date: '2026-01-05', status: 'absent' }) });

    r = await admin('/api/payroll/periods', { method: 'POST', body: JSON.stringify({ name: 'T Jan 1st Half', period_start: '2026-01-01', period_end: '2026-01-15', pay_date: '2026-01-20', frequency: 'semi-monthly' }) });
    const perId = r.body.id;
    await admin('/api/payroll/periods/' + perId + '/generate', { method: 'POST', body: JSON.stringify({ force: true }) });
    r = await admin('/api/payroll/periods/' + perId + '/entries');
    const ent = id => (r.body || []).find(x => x.employee_id === id) || {};
    const eA = ent(empA), eB = ent(empB), eC = ent(empC);

    // A standing MONTHLY deduction, split across the two halves of the month.
    const eD2 = ent(empD2);
    check('monthly deduction is halved per semi-monthly period (500, not 1000)', eD2.other_deductions === 500, 'got ' + eD2.other_deductions);
    check('the split deduction lands in total_deductions', eD2.total_deductions === 500, 'got ' + eD2.total_deductions);
    check('net pay = 6000 basic − 500 deduction', eD2.net_pay === 5500, 'got ' + eD2.net_pay);
    r = await admin('/api/payroll/employees');
    check('a monthly deduction is stored on the employee', ((r.body || []).find(e => e.id === empD2) || {}).monthly_deduction === 1000);
    r = await admin('/api/payroll/employees/' + empD2, { method: 'PUT', body: JSON.stringify({ name: 'T MonthlyDed' }) });
    r = await admin('/api/payroll/employees');
    check('a partial edit does not wipe the standing deduction', ((r.body || []).find(e => e.id === empD2) || {}).monthly_deduction === 1000);

    // Daily rate is monthly ÷ 26. It once divided by 13 for semi-monthly staff, doubling
    // every absence, late, OT and holiday amount derived from it.
    check('daily rate = monthly/26 (absence deducts 500, not 1000)', eA.absent_deduction === 500, 'got ' + eA.absent_deduction);
    check('absence reduces gross (6500-500)', eA.gross_pay === 6000, 'got ' + eA.gross_pay);
    check('statutory: SSS 325 / PH 162.50 / PI 100', eA.sss_employee === 325 && eA.philhealth_employee === 162.5 && eA.pagibig_employee === 100);
    check('net = gross - deductions', eA.net_pay === 5412.5, 'got ' + eA.net_pay);

    // Monthly-paid employees use the same 26-day divisor as absence/OT calculations.
    // A cutoff with only 12 scheduled duty days must start at 12 x daily rate, not salary/2
    // (which silently pays 13 days before subtracting absences).
    r = await admin('/api/payroll/periods', { method: 'POST', body: JSON.stringify({ name: 'T 12 Duty Basis', period_start: '2026-08-16', period_end: '2026-08-29', pay_date: '2026-09-05', frequency: 'semi-monthly' }) });
    const twelveDutyPeriod = r.body.id;
    await admin('/api/payroll/periods/' + twelveDutyPeriod + '/generate', { method: 'POST', body: JSON.stringify({ force: true }) });
    const twelveDutyEntries = (await admin('/api/payroll/periods/' + twelveDutyPeriod + '/entries')).body || [];
    const twelveDutyEntry = twelveDutyEntries.find(x => x.employee_id === empA) || {};
    check('12-duty cutoff base = 12 x monthly/26 (6000, not 6500)',
      twelveDutyEntry.days_worked === 12 && twelveDutyEntry.basic_pay === 6000 && twelveDutyEntry.gross_pay === 6000,
      JSON.stringify({ days: twelveDutyEntry.days_worked, basic: twelveDutyEntry.basic_pay, gross: twelveDutyEntry.gross_pay }));
    await admin('/api/payroll/periods/' + twelveDutyPeriod, { method: 'DELETE' });

    // A current payroll period must not count scheduled dates that have not happened yet.
    // This was adding Aug 31 to an Aug 29 computation and overstating every duty-day count by 1.
    const ymd = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    const currentDay = new Date(), futureEnd = new Date(currentDay); futureEnd.setDate(futureEnd.getDate() + 7);
    r = await admin('/api/payroll/periods', { method: 'POST', body: JSON.stringify({ name: 'T Future Duty Guard', period_start: ymd(currentDay), period_end: ymd(futureEnd), pay_date: ymd(futureEnd), frequency: 'semi-monthly' }) });
    const futureGuardPeriod = r.body.id;
    r = await admin('/api/payroll/periods/' + futureGuardPeriod + '/generate', { method: 'POST', body: JSON.stringify({ force: true }) });
    const expectedDutyDays = [1,2,3,4,5,6].includes(currentDay.getDay()) ? 1 : 0;
    const futureGuardEntries = (await admin('/api/payroll/periods/' + futureGuardPeriod + '/entries')).body || [];
    const futureGuardEntry = futureGuardEntries.find(x => x.employee_id === empA) || {};
    check('current payroll excludes future scheduled dates from paid-duty days',
      r.status === 200 && r.body.duty_days_counted_through === ymd(currentDay) && futureGuardEntry.days_worked === expectedDutyDays,
      JSON.stringify({ through: r.body.duty_days_counted_through, days: futureGuardEntry.days_worked, expected: expectedDutyDays }));
    await admin('/api/payroll/periods/' + futureGuardPeriod, { method: 'DELETE' });

    // SSS brackets round to the NEAREST 500 (12,100 → MSC 12,000). Math.ceil gave 12,500
    // and over-deducted the employee.
    check('SSS MSC rounds to nearest (12,100 → 300, not 312.50)', eB.sss_employee === 300, 'got ' + eB.sss_employee);

    // benefit_* flags exempt an employee. `recompute` used to ignore them entirely.
    check('benefit flags off → zero statutory', eC.sss_employee === 0 && eC.philhealth_employee === 0 && eC.pagibig_employee === 0 && eC.withholding_tax === 0);
    r = await admin('/api/payroll/entries/' + eC.id + '/recompute', { method: 'POST', body: '{}' });
    check('recompute honours benefit flags (was a second, wrong copy)', r.body.sss_employee === 0 && r.body.withholding_tax === 0);

    // PD 851: 13th month is 1/12 of basic salary EARNED — absences leave the base.
    r = await admin('/api/payroll/thirteenth-month?year=2026');
    const th = (r.body.employees || []).find(x => x.employee_id === empA) || {};
    check('13th month base excludes absences (6000/12 = 500)', th.thirteenth_month === 500, 'got ' + th.thirteenth_month);
    check('13th month reports the absence it removed', th.absent_deduction === 500);

    // Regression: approving leave after payroll was already generated used to leave the
    // existing entry stale. The ordinary Compute button called generate without force,
    // which silently skipped every employee and still displayed a success toast.
    await admin('/api/payroll/leaves/init', { method: 'POST', body: JSON.stringify({ year: 2026 }) });
    await admin('/api/employee-portal/accounts', { method: 'POST', body: JSON.stringify({
      employee_id: empA, username: 't-monthly', password: 'leave123', enabled: true,
    }) });
    r = await admin('/api/payroll/employees/' + empA);
    check('payroll API never exposes employee password hashes', r.status === 200 && !('portal_password_hash' in r.body) && !('portal_session_version' in r.body));
    const empPortal = jar();
    r = await empPortal('/api/employee-portal/login', { method: 'POST', body: JSON.stringify({ username: 't-monthly', password: 'leave123' }) });
    check('employee portal login for leave regression', r.status === 200);
    r = await empPortal('/api/employee-portal/me', { headers: { 'X-Employee-App-Version': '59' } });
    check('authenticated stale Employee App builds are refused until updated', r.status === 426
      && r.body.code === 'EMPLOYEE_APP_UPDATE_REQUIRED' && r.body.required_version === EMPLOYEE_APP_VERSION);
    r = await empPortal('/api/employee-portal/me');
    check('current Employee App build can continue after version enforcement', r.status === 200);

    // Survey crews use the employee PWA. The same capture must land in the
    // canonical Fiber Plant asset registry, and an offline replay must be a
    // successful no-op instead of creating a duplicate pole/photo.
    r = await empPortal('/api/employee-portal/pole-surveys', { method: 'POST', body: JSON.stringify({
      client_key: 'test-mobile-survey-001', label: 'MOBILE-PS-001', gps_lat: 7.8012, gps_lng: 122.7613,
      gps_accuracy_m: 5, gps_source: 'Live phone GPS', parent_id: surveyedPole1.id,
      municipality: 'Kabasalan', barangay: 'Poblacion', location_name: 'Mobile survey road', condition: 'needs-repair', pole_material: 'concrete', pole_height_m: 9,
      power_line_present: true, power_wire_type: 'secondary', power_wire_count: 2, power_height_m: 8,
      coop_pole_no: 'COOP-M1002', voltage_class: 'Secondary / service', transformer_present: false, guy_wire_present: true,
      road_crossing: false, other_attachers: 'Legacy telco', make_ready_action: 'Remove abandoned drop after owner verification',
      photo_data: 'data:image/png;base64,iVBORw0KGgo=', captured_at: '2026-10-13 10:30:00',
      attachment: { cable_code: 'FDR-MOBILE-01', cable_type: 'ADSS', status: 'planned', core_count: 24, attachment_height_m: 6.2 },
    }) });
    const mobilePole = r.body && r.body.pole;
    check('employee mobile survey creates canonical coop pole inventory and proposed cable', r.status === 200 && mobilePole && mobilePole.municipality === 'Kabasalan' && mobilePole.barangay === 'Poblacion' && mobilePole.photo_count === 1 && mobilePole.attachment_count === 1 && mobilePole.surveyed_by_employee_id === empA && mobilePole.power_line_present === 1 && mobilePole.coop_pole_no === 'COOP-M1002' && mobilePole.guy_wire_present === 1 && mobilePole.engineering_status === 'pending' && mobilePole.attachments[0].status === 'planned', JSON.stringify(r.body));
    r = await empPortal('/api/employee-portal/pole-surveys', { method: 'POST', body: JSON.stringify({
      client_key: 'test-mobile-survey-001', label: 'MOBILE-PS-001', gps_lat: 7.8012, gps_lng: 122.7613,
      photo_data: 'data:image/png;base64,iVBORw0KGgo=',
    }) });
    check('offline survey replay is idempotent', r.status === 200 && r.body.duplicate === true && r.body.pole.id === mobilePole.id);
    r = await empPortal('/api/employee-portal/pole-surveys-map');
    check('employee survey route preview includes measured upstream span', r.status === 200 && r.body.spans.some(s => s.to_id === mobilePole.id && s.from_id === surveyedPole1.id && s.length_m > 0));
    r = await empPortal('/api/employee-portal/pole-surveys');
    check('employee survey summary identifies own and attention poles', r.status === 200 && r.body.summary.mine >= 1 && r.body.summary.needs_attention >= 1);

    // Employee self-service must never accept paid leave with zero credit. Pending requests
    // reserve the same credit immediately, while Unpaid remains available and is deducted.
    r = await admin('/api/payroll/leaves?year=2026');
    const leaveBalance = (r.body || []).find(x => x.employee_id === empA) || {};
    await admin('/api/payroll/leaves/' + leaveBalance.id, { method: 'PUT', body: JSON.stringify({ vl_balance: 0, sl_balance: 0 }) });
    r = await empPortal('/api/employee-portal/leave', { method: 'POST', body: JSON.stringify({
      leave_type: 'SL', start_date: '2026-01-05', end_date: '2026-01-05', reason: 'Must be blocked',
    }) });
    check('employee cannot apply for paid leave when credit is zero', r.status === 409 && r.body.available === 0, JSON.stringify(r.body));

    r = await empPortal('/api/employee-portal/leave', { method: 'POST', body: JSON.stringify({
      leave_type: 'Unpaid', start_date: '2026-03-02', end_date: '2026-03-02', reason: 'No paid credit',
    }) });
    const unpaidLeaveId = r.body.id;
    check('employee can apply for unpaid leave with zero paid credits', r.status === 200 && r.body.paid === false && !!unpaidLeaveId);
    r = await admin('/api/payroll/leave-requests/' + unpaidLeaveId + '/review', { method: 'POST', body: JSON.stringify({ status: 'approved' }) });
    check('admin can approve unpaid leave without a credit override', r.status === 200 && r.body.workdays === 1);
    r = await admin('/api/payroll/attendance?start=2026-03-02&end=2026-03-02&employee_id=' + empA);
    const unpaidAttendance = (r.body || []).find(x => x.employee_id === empA) || {};
    check('approved unpaid leave is an absence for payroll', unpaidAttendance.status === 'absent' && unpaidAttendance.leave_type === 'Unpaid', JSON.stringify(unpaidAttendance));

    await admin('/api/payroll/leaves/' + leaveBalance.id, { method: 'PUT', body: JSON.stringify({ sl_balance: 1 }) });
    r = await empPortal('/api/employee-portal/leave', { method: 'POST', body: JSON.stringify({
      leave_type: 'SL', start_date: '2026-01-05', end_date: '2026-01-05', reason: 'Regression test',
    }) });
    const leaveId = r.body.id;
    check('employee can file leave application', r.status === 200 && !!leaveId);
    r = await empPortal('/api/employee-portal/leave');
    check('pending leave reserves the available credit', r.status === 200 && r.body.balance.sl_pending === 1 && r.body.balance.sl_available === 0, JSON.stringify(r.body.balance));
    r = await empPortal('/api/employee-portal/leave', { method: 'POST', body: JSON.stringify({
      leave_type: 'SL', start_date: '2026-01-06', end_date: '2026-01-06', reason: 'Would overspend pending credit',
    }) });
    check('a second request cannot overspend credit reserved by a pending request', r.status === 409 && r.body.available === 0, JSON.stringify(r.body));
    await admin('/api/employee-portal/accounts', { method: 'POST', body: JSON.stringify({ employee_id: empA, enabled: false }) });
    r = await empPortal('/api/employee-portal/me');
    check('disabling employee portal access revokes the existing session', r.status === 401);
    await admin('/api/employee-portal/accounts', { method: 'POST', body: JSON.stringify({ employee_id: empA, enabled: true }) });
    r = await admin('/api/payroll/leave-requests/' + leaveId + '/review', { method: 'POST', body: JSON.stringify({ status: 'approved' }) });
    check('admin approves leave into attendance', r.status === 200 && r.body.workdays === 1);

    r = await admin('/api/payroll/periods/' + perId + '/generate', { method: 'POST', body: '{}' });
    check('existing payroll cannot silently skip recompute',
      r.status === 409 && r.body.code === 'PAYROLL_RECOMPUTE_REQUIRED' && r.body.existing_entries > 0,
      'got ' + r.status + ' ' + JSON.stringify(r.body));
    r = await admin('/api/payroll/periods/' + perId + '/generate', { method: 'POST', body: JSON.stringify({ force: true }) });
    check('forced payroll recompute refreshes every employee', r.status === 200 && r.body.count >= 4, JSON.stringify(r.body));
    r = await admin('/api/payroll/periods/' + perId + '/entries');
    const leaveEntry = (r.body || []).find(x => x.employee_id === empA) || {};
    check('approved leave is reflected in existing payroll',
      leaveEntry.leave_days === 1 && leaveEntry.days_absent === 0 && leaveEntry.absent_deduction === 0 && leaveEntry.gross_pay === 6500,
      JSON.stringify({ leave_days: leaveEntry.leave_days, days_absent: leaveEntry.days_absent,
        absent_deduction: leaveEntry.absent_deduction, gross_pay: leaveEntry.gross_pay }));

    // ── Loans ─────────────────────────────────────────────────────────────
    console.log('\nPayroll loans:');
    r = await admin('/api/payroll/loans', { method: 'POST', body: JSON.stringify({ employee_id: empA, loan_type: 'HDMF', loan_amount: 1000, monthly_amort: 100 }) });
    check('unknown loan_type rejected', r.status === 400);
    r = await admin('/api/payroll/loans', { method: 'POST', body: JSON.stringify({ employee_id: empA, loan_type: 'company', loan_amount: 1000, monthly_amort: 0 }) });
    check('zero amortisation rejected (loan would never repay)', r.status === 400);
    r = await admin('/api/payroll/loans', { method: 'POST', body: JSON.stringify({ employee_id: empA, loan_type: 'company', loan_amount: 1000, balance: 5000, monthly_amort: 100 }) });
    check('balance > principal rejected', r.status === 400);

    r = await admin('/api/payroll/loans', { method: 'POST', body: JSON.stringify({ employee_id: empA, loan_type: 'company', loan_amount: 4000, balance: 4000, monthly_amort: 2000, start_date: '2026-01-01' }) });
    const loanId = r.body.id;
    r = await admin('/api/payroll/loans/' + loanId, { method: 'PUT', body: JSON.stringify({ status: 'active' }) });
    r = await admin('/api/payroll/loans');
    let loan = (r.body || []).find(l => l.id === loanId) || {};
    check('PUT merges (partial update no longer zeroes principal/amort)', loan.loan_amount === 4000 && loan.monthly_amort === 2000 && loan.balance === 4000);

    await admin('/api/payroll/periods/' + perId + '/generate', { method: 'POST', body: JSON.stringify({ force: true }) });
    r = await admin('/api/payroll/periods/' + perId + '/entries');
    check('instalment = amort ÷ 2 for a semi-monthly period', (((r.body || []).find(x => x.employee_id === empA)) || {}).company_loan === 1000);

    await admin('/api/payroll/periods/' + perId + '/approve', { method: 'POST', body: '{}' });
    r = await admin('/api/payroll/periods/' + perId + '/pay', { method: 'POST', body: '{}' });
    check('paying a period collects the instalment', r.body.loans && r.body.loans.applied === 1 && r.body.loans.total === 1000);
    r = await admin('/api/payroll/loans');
    loan = (r.body || []).find(l => l.id === loanId) || {};
    check('loan balance falls 4000 → 3000 (it never moved before)', loan.balance === 3000, 'got ' + loan.balance);

    r = await admin('/api/payroll/periods/' + perId + '/pay', { method: 'POST', body: '{}' });
    check('paying twice collects nothing (idempotent)', r.body.loans && r.body.loans.applied === 0);
    r = await admin('/api/payroll/loans/' + loanId, { method: 'PUT', body: JSON.stringify({ balance: 99 }) });
    check('editing balance with collections refused', r.status === 409);
    r = await admin('/api/payroll/loans/' + loanId, { method: 'DELETE' });
    check('deleting a loan with collections refused', r.status === 409);

    r = await admin('/api/payroll/periods/' + perId + '/reopen', { method: 'POST', body: JSON.stringify({ reason: 'test' }) });
    check('reopen reverses the collection', r.body.loans_reversed === 1);
    r = await admin('/api/payroll/loans');
    check('balance restored to 4000 on reopen', (((r.body || []).find(l => l.id === loanId)) || {}).balance === 4000);

    // ── Ticket SLA + partial update ───────────────────────────────────────
    console.log('\nTickets & SLA:');
    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: 'T ticket', description: 'ORIGINAL', priority: 'normal', category: 'other' }) });
    const tkId = r.body.id;
    r = await admin('/api/tickets/' + tkId);
    const dueNormal = r.body.sla_due;
    check('ticket gets an SLA deadline on create', !!dueNormal);

    await admin('/api/tickets/' + tkId, { method: 'PUT', body: JSON.stringify({ subject: 'T ticket renamed' }) });
    r = await admin('/api/tickets/' + tkId);
    check('partial edit no longer erases the description', r.body.description === 'ORIGINAL', 'got ' + JSON.stringify(r.body.description));

    await admin('/api/tickets/' + tkId, { method: 'PUT', body: JSON.stringify({ priority: 'urgent' }) });
    r = await admin('/api/tickets/' + tkId);
    check('escalating does not restart the SLA clock', r.body.sla_due < dueNormal, `${r.body.sla_due} should be < ${dueNormal}`);

    await admin('/api/tickets/' + tkId + '/status', { method: 'POST', body: JSON.stringify({ status: 'completed' }) });
    r = await admin('/api/tickets/' + tkId);
    check('completed on time reports met', r.body.sla_status === 'met');
    r = await admin('/api/tickets/stats');
    check('no completed ticket is left unmeasured', r.body.sla_unmeasured === 0, 'got ' + r.body.sla_unmeasured);

    // Closed work is an activity history: completion time wins over the priority the
    // ticket had while it was open. IDs make same-second completions deterministic.
    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: 'T closed sort older', priority: 'urgent', category: 'other' }) });
    const closedSortOlder = r.body.id;
    await admin('/api/tickets/' + closedSortOlder + '/status', { method: 'POST', body: JSON.stringify({ status: 'completed', resolution: 'Older repair', notify: false }) });
    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: 'T closed sort newer', priority: 'low', category: 'other' }) });
    const closedSortNewer = r.body.id;
    await admin('/api/tickets/' + closedSortNewer + '/status', { method: 'POST', body: JSON.stringify({ status: 'completed', resolution: 'Newer repair', notify: false }) });
    r = await admin('/api/tickets?status=completed&kind=all&q=T%20closed%20sort');
    check('completed ticket list sorts newest closure first, not by old priority', r.status === 200 && r.body[0]?.id === closedSortNewer && r.body[1]?.id === closedSortOlder);
    r = await admin('/api/tickets/board?status=completed&kind=all&q=T%20closed%20sort');
    check('completed ticket board uses the same newest-first order', r.status === 200 && r.body.completed?.[0]?.id === closedSortNewer && r.body.completed?.[1]?.id === closedSortOlder);

    // ── Support operations domain ─────────────────────────────────────────
    console.log('\nSupport operations:');
    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({
      subject: 'T support operations case', description: 'Intermittent optical fault',
      priority: 'high', category: 'no_connection', client_id: 1,
    }) });
    const opsTk = r.body.id;
    r = await admin('/api/tickets/ops/cases/' + opsTk + '/context');
    const firstContext = r.body;
    check('new cases receive an auditable diagnostic checklist', r.status === 200 && firstContext.checklist.length >= 5);
    check('case context joins subscriber billing and network context', firstContext.ticket.client_id === 1 && Array.isArray(firstContext.invoices) && 'network' in firstContext);

    // Reading a ticket used to auto-claim it. Repeated GETs must be side-effect free.
    const beforeTaken = firstContext.ticket.taken_by || null;
    const beforeEvents = firstContext.events.length;
    await admin('/api/tickets/' + opsTk);
    await admin('/api/tickets/' + opsTk);
    r = await admin('/api/tickets/ops/cases/' + opsTk + '/context');
    check('opening case detail does not silently claim the case', (r.body.ticket.taken_by || null) === beforeTaken);
    check('opening case detail creates no hidden timeline events', r.body.events.length === beforeEvents, `events ${beforeEvents} -> ${r.body.events.length}`);

    r = await admin('/api/tickets/ops/cases/' + opsTk + '/classification', { method: 'PUT', body: JSON.stringify({ case_kind: 'project', impact: 'multiple', urgency: 'high' }) });
    check('triage classification records kind, impact and urgency', r.status === 200 && r.body.case_kind === 'project' && r.body.impact === 'multiple');
    r = await admin('/api/tickets/ops/cases/' + opsTk + '/acknowledge', { method: 'POST', body: JSON.stringify({ note: 'Helpdesk accepted the case' }) });
    check('case acknowledgement records first response', r.status === 200 && !!r.body.acknowledged_at);

    r = await admin('/api/tickets/ops/cases/' + opsTk + '/transition', { method: 'POST', body: JSON.stringify({ status: 'completed' }) });
    check('strict completion refuses a missing resolution', r.status === 400);
    r = await admin('/api/tickets/ops/cases/' + opsTk + '/transition', { method: 'POST', body: JSON.stringify({ status: 'completed', resolution: 'Re-spliced drop cable', notify: false }) });
    check('strict completion refuses unfinished required checks', r.status === 409 && r.body.checklist_remaining > 0);
    r = await admin('/api/tickets/ops/cases/' + opsTk + '/context');
    for (const item of r.body.checklist) {
      await admin('/api/tickets/ops/cases/' + opsTk + '/checklist/' + item.id, { method: 'PATCH', body: JSON.stringify({ completed: true }) });
    }
    r = await admin('/api/tickets/ops/cases/' + opsTk + '/transition', { method: 'POST', headers: { 'Idempotency-Key': 'support-complete-' + opsTk }, body: JSON.stringify({
      status: 'completed', resolution: 'Re-spliced drop cable', resolution_code: 'fiber_repaired',
      root_cause: 'High-loss drop splice', preventive_action: 'Replace exposed closure', warranty_until: '2099-12-31', notify: false,
    }) });
    check('verified case completes with diagnosis and warranty', r.status === 200 && r.body.to === 'completed');
    r = await admin('/api/tickets/ops/cases/' + opsTk + '/transition', { method: 'POST', headers: { 'Idempotency-Key': 'support-complete-' + opsTk }, body: JSON.stringify({ status: 'completed', resolution: 'Re-spliced drop cable', notify: false }) });
    check('replayed completion is acknowledged without repeating work', r.status === 200 && r.body.duplicate === true && r.body.to === 'completed');
    r = await admin('/api/tickets/ops/cases/' + opsTk + '/context');
    check('root cause and prevention persist on the case', r.body.ticket.root_cause === 'High-loss drop splice' && r.body.ticket.preventive_action === 'Replace exposed closure');
    r = await admin('/api/tickets/ops/cases/' + opsTk + '/resolution', { method: 'PUT', body: JSON.stringify({ root_cause: 'Fiber splice / connector' }) });
    r = await admin('/api/tickets/ops/cases/' + opsTk + '/context');
    check('partial root-cause edit preserves the existing prevention fields', r.status === 200
      && r.body.ticket.root_cause === 'Fiber splice / connector' && r.body.ticket.preventive_action === 'Replace exposed closure'
      && r.body.ticket.resolution_code === 'fiber_repaired');

    // CSAT belongs to the authenticated customer, never an arbitrary staff request.
    r = await admin('/api/tickets/' + opsTk + '/feedback', { method: 'POST', body: JSON.stringify({ rating: 5 }) });
    check('staff feedback endpoint is retired', r.status === 410);
    r = await c4('/api/customer/tickets/' + opsTk);
    check('another customer cannot read this support case', r.status === 404);
    r = await cust('/api/customer/tickets/' + opsTk + '/feedback', { method: 'POST', body: JSON.stringify({ rating: 5, feedback: 'Connection is stable now' }) });
    check('case owner can submit completed-service CSAT', r.status === 200 && r.body.rating === 5);
    r = await cust('/api/customer/tickets/' + opsTk + '/reopen', { method: 'POST', body: JSON.stringify({ reason: 'Signal dropped again this morning' }) });
    check('case owner can reopen during service warranty', r.status === 200 && r.body.ok === true);

    // Dispatch validates the complete crew before changing any assignment.
    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: 'T atomic dispatch', priority: 'normal', category: 'other' }) });
    const dispatchTk = r.body.id;
    r = await admin('/api/tickets/' + dispatchTk);
    const assignedBefore = r.body.assigned_employee_id || null;
    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/dispatch', { method: 'POST', body: JSON.stringify({ lead_id: gTech, team: [gTech, 999999], notify_customer: false }) });
    check('invalid crew is rejected before assignment', r.status === 400);
    r = await admin('/api/tickets/' + dispatchTk);
    check('failed dispatch leaves the old assignment unchanged', (r.body.assigned_employee_id || null) === assignedBefore);
    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/dispatch', { method: 'POST', headers: { 'Idempotency-Key': 'support-dispatch-' + dispatchTk }, body: JSON.stringify({ lead_id: gTech, team: [gTech], notify_customer: false }) });
    check('validated crew dispatch is atomic', r.status === 200 && r.body.lead.id === gTech && r.body.crew.length === 1);
    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/dispatch', { method: 'POST', headers: { 'Idempotency-Key': 'support-dispatch-' + dispatchTk }, body: JSON.stringify({ lead_id: gTech, team: [gTech], notify_customer: false }) });
    check('replayed dispatch does not assign or notify twice', r.status === 200 && r.body.duplicate === true);
    r = await gEmp('/api/employee-portal/my-tickets/' + dispatchTk + '/ops');
    check('assigned field technician receives the operational checklist', r.status === 200 && r.body.checklist.length > 0);
    const fieldCheck = r.body.checklist[0];
    r = await gEmp('/api/employee-portal/my-tickets/' + dispatchTk + '/checklist/' + fieldCheck.id, { method: 'PATCH', body: JSON.stringify({ completed: true }) });
    check('field technician can persist a checklist result', r.status === 200 && r.body.completed === true);
    r = await gEmp('/api/employee-portal/my-tickets/' + dispatchTk + '/diagnosis', { method: 'PUT', body: JSON.stringify({ resolution_code: 'field_repair', root_cause: 'Loose connector', preventive_action: 'Weatherproof connector' }) });
    check('field diagnosis and prevention are recorded', r.status === 200);

    r = await admin('/api/tickets/ops/skills');
    const fiberSkill = (r.body.skills || []).find(x => x.name === 'Fiber Diagnostics');
    check('support skill catalog is seeded', r.status === 200 && !!fiberSkill);
    r = await admin('/api/tickets/ops/employees/' + gTech + '/skills', { method: 'PUT', body: JSON.stringify({ skill_ids: [fiberSkill.id], proficiency: 4 }) });
    check('technician skills can be maintained', r.status === 200 && r.body.skill_ids.length === 1);
    await admin('/api/tickets/ops/cases/' + dispatchTk + '/skills', { method: 'PUT', body: JSON.stringify({ skill_ids: [fiberSkill.id] }) });
    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/dispatch-recommendation');
    check('dispatch recommendation ranks skill and workload', r.status === 200 && r.body.ranked.some(x => x.id === gTech && x.skill_ratio === 1));

    r = await admin('/api/tickets/ops/incidents', { method: 'POST', body: JSON.stringify({ subject: 'T feeder outage', description: 'Multiple NAPs offline' }) });
    const incidentTk = r.body.id;
    r = await admin('/api/tickets/ops/cases/' + incidentTk + '/context');
    check('major incident receives its own SLA and runbook', r.status === 200 && !!r.body.ticket.sla_due && r.body.checklist.length > 0 && r.body.ticket.case_kind === 'major_incident');
    r = await admin('/api/tickets/ops/incidents/' + incidentTk + '/attach', { method: 'POST', body: JSON.stringify({ ticket_ids: [dispatchTk] }) });
    check('major incident correlates child cases', r.status === 200 && r.body.attached === 1);
    r = await admin('/api/tickets/ops/cases/' + incidentTk + '/impacts', { method: 'POST', body: JSON.stringify({ client_id: 1, label: 'Test subscriber' }) });
    check('major incident tracks affected subscribers', r.status === 200 && !!r.body.id);

    r = await admin('/api/tickets/ops/maintenance', { method: 'POST', body: JSON.stringify({ name: 'Bad window', starts_at: '2099-01-02 02:00:00', ends_at: '2099-01-02 01:00:00' }) });
    check('maintenance window rejects an end before its start', r.status === 400);
    r = await admin('/api/tickets/ops/maintenance', { method: 'POST', body: JSON.stringify({ name: 'T core upgrade', starts_at: '2099-01-02 01:00:00', ends_at: '2099-01-02 02:00:00', scope_type: 'network' }) });
    const maintenanceId = r.body.id;
    r = await admin('/api/tickets/ops/maintenance');
    check('planned maintenance is visible with computed state', r.status === 200 && r.body.some(x => x.id === maintenanceId && x.status === 'scheduled'));

    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/notifications', { method: 'POST', body: JSON.stringify({ recipient: '09171234567', recipient_name: 'Test', message: 'Technician is on the way', send: false }) });
    check('customer communication can be drafted without sending', r.status === 200 && r.body.status === 'draft');
    r = await admin('/api/tickets/ops/dashboard?kind=all');
    check('operations dashboard returns actionable queues and KPIs', r.status === 200 && r.body.summary && r.body.queues && Array.isArray(r.body.root_causes));
    check('operations dashboard exposes completion-quality backlog', r.status === 200 && r.body.data_quality
      && Array.isArray(r.body.data_quality.backlog) && typeof r.body.data_quality.missing_root_cause === 'number');

    // Daily accomplishment reporting must credit every dispatched crew member, not only the lead.
    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: 'T daily accomplishment crew job', description: 'Intermittent service caused by a damaged outdoor connector', priority: 'normal', category: 'hardware', auto_assign: false }) });
    const dailyReportTk = r.body.id;
    await admin('/api/tickets/ops/cases/' + dailyReportTk + '/dispatch', { method: 'POST', body: JSON.stringify({ lead_id: gTech, team: [gTech, nTech], notify_customer: false }) });
    await admin('/api/tickets/ops/cases/' + dailyReportTk + '/resolution', { method: 'PUT', body: JSON.stringify({ resolution_code: 'equipment_replaced', root_cause: 'Water entered the outdoor connector', preventive_action: 'Weatherproof and inspect the connector quarterly' }) });
    await admin('/api/tickets/' + dailyReportTk + '/status', { method: 'POST', body: JSON.stringify({ status: 'completed', resolution: 'Replaced damaged connector and tested service', notify: false }) });
    const reportNow = new Date(), reportDate = reportNow.getFullYear() + '-' + String(reportNow.getMonth() + 1).padStart(2, '0') + '-' + String(reportNow.getDate()).padStart(2, '0');
    r = await admin('/api/tickets/reports?from=' + reportDate + '&to=' + reportDate + '&kind=all');
    const reportClosed = (r.body.closed_tickets || []).find(x => x.id === dailyReportTk) || {};
    const leadAccomplishment = (r.body.technician_accomplishments || []).find(x => x.id === gTech) || {};
    const crewAccomplishment = (r.body.technician_accomplishments || []).find(x => x.id === nTech) || {};
    check('daily report lists exact closed ticket, resolution, SLA and crew', r.status === 200
      && reportClosed.resolution === 'Replaced damaged connector and tested service'
      && reportClosed.description === 'Intermittent service caused by a damaged outdoor connector'
      && reportClosed.root_cause === 'Water entered the outdoor connector'
      && reportClosed.preventive_action === 'Weatherproof and inspect the connector quarterly'
      && ['met','missed','unmeasured'].includes(reportClosed.sla_status)
      && reportClosed.technicians.some(x => x.id === gTech && x.contribution === 'lead')
      && reportClosed.technicians.some(x => x.id === nTech && x.contribution === 'team'));
    check('daily technician accomplishments credit lead and crew once', leadAccomplishment.lead_jobs >= 1
      && crewAccomplishment.team_jobs >= 1
      && leadAccomplishment.tickets.some(x => x.id === dailyReportTk)
      && crewAccomplishment.tickets.some(x => x.id === dailyReportTk));
    const leadRepair = (leadAccomplishment.tickets || []).find(x => x.id === dailyReportTk) || {};
    check('employee accomplishment carries issue, repair, cause and prevention details',
      leadRepair.description === 'Intermittent service caused by a damaged outdoor connector'
      && leadRepair.resolution === 'Replaced damaged connector and tested service'
      && leadRepair.root_cause === 'Water entered the outdoor connector'
      && leadRepair.preventive_action === 'Weatherproof and inspect the connector quarterly');
    r = await gEmp('/api/employee-portal/my-tickets');
    const employeeRepair = (r.body || []).find(x => x.id === dailyReportTk) || {};
    check('employee portal returns the completed issue and repair record to the assigned employee', r.status === 200
      && employeeRepair.description === 'Intermittent service caused by a damaged outdoor connector'
      && employeeRepair.resolution === 'Replaced damaged connector and tested service'
      && employeeRepair.root_cause === 'Water entered the outdoor connector');
    r = await admin('/api/tickets/reports?from=2026-12-31&to=2026-01-01&kind=all');
    check('support report rejects reversed date ranges', r.status === 400);

    r = await admin('/api/tickets/ops/policy');
    check('support workflow policy publishes bounded defaults', r.status === 200 && r.body.stale_hours >= 1 && r.body.qa_window_days >= 7);
    r = await support('/api/tickets/ops/policy', { method: 'PUT', body: JSON.stringify({ stale_hours: 6 }) });
    check('non-admin cannot change support workflow policy', r.status === 403);
    r = await admin('/api/tickets/ops/policy', { method: 'PUT', body: JSON.stringify({ stale_hours: 6, qa_enabled: true, qa_window_days: 45, follow_up_default_hours: 18 }) });
    check('admin can configure stale, QA and follow-up policy', r.status === 200 && r.body.stale_hours === 6 && r.body.qa_window_days === 45 && r.body.follow_up_default_hours === 18);

    r = await admin('/api/tickets/ops/templates');
    check('customer response templates are seeded', r.status === 200 && r.body.some(x => x.title === 'Service restored'));
    r = await support('/api/tickets/ops/templates', { method: 'POST', body: JSON.stringify({ title: 'T forbidden template', body: 'No', category: 'support' }) });
    check('non-admin cannot create response templates', r.status === 403);
    r = await admin('/api/tickets/ops/templates', { method: 'POST', body: JSON.stringify({ title: 'T callback update', body: 'We will call you after the next line test.', category: 'support' }) });
    const responseTemplateId = r.body.id;
    check('admin can add a controlled response template', r.status === 200 && !!responseTemplateId);
    r = await admin('/api/tickets/ops/templates/' + responseTemplateId, { method: 'PUT', body: JSON.stringify({ active: false }) });
    check('response templates can be disabled without deletion', r.status === 200 && r.body.active === 0);

    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/follow-up', { method: 'PUT', body: JSON.stringify({ follow_up_at: '2000-01-01 08:00', note: 'Call customer after line monitoring' }) });
    check('staff can schedule an auditable next action', r.status === 200 && r.body.follow_up_at === '2000-01-01 08:00');
    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/escalation', { method: 'PUT', body: JSON.stringify({ level: 2, reason: 'Repeat outage needs manager intervention' }) });
    check('case escalation records a bounded level and reason', r.status === 200 && r.body.escalation_level === 2);
    r = await admin('/api/tickets/ops/dashboard?kind=all');
    check('Action Center exposes follow-up and escalation queues', r.status === 200 && r.body.action_center
      && r.body.action_center.queues.follow_up_due.some(x => x.id === dispatchTk)
      && r.body.action_center.queues.escalated.some(x => x.id === dispatchTk));
    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/follow-up', { method: 'PUT', body: JSON.stringify({ follow_up_at: null, note: 'Customer called' }) });
    check('completed follow-up can be cleared with an audit reason', r.status === 200 && r.body.cleared === true);
    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/escalation', { method: 'PUT', body: JSON.stringify({ level: 0, reason: 'Manager confirmed normal handling' }) });
    check('escalation can be explicitly cleared', r.status === 200 && r.body.escalation_level === 0);

    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: 'T supervisor QA', priority: 'low', category: 'other', auto_assign: false }) });
    const qaTk = r.body.id;
    await admin('/api/tickets/' + qaTk + '/status', { method: 'POST', body: JSON.stringify({ status: 'completed', resolution: 'Line tested stable', notify: false }) });
    r = await admin('/api/tickets/ops/dashboard?kind=all');
    check('newly completed work enters the supervisor QA queue', r.body.action_center.queues.qa_pending.some(x => x.id === qaTk));
    r = await support('/api/tickets/ops/cases/' + qaTk + '/qa-review', { method: 'POST', body: JSON.stringify({ status: 'approved' }) });
    check('non-admin cannot approve completed work quality', r.status === 403);
    r = await admin('/api/tickets/ops/cases/' + qaTk + '/qa-review', { method: 'POST', body: JSON.stringify({ status: 'approved', notes: 'Checklist and resolution verified' }) });
    check('supervisor can approve a completed job', r.status === 200 && r.body.qa_status === 'approved');
    await admin('/api/tickets/' + qaTk + '/status', { method: 'POST', body: JSON.stringify({ status: 'ongoing', notify: false }) });
    await admin('/api/tickets/' + qaTk + '/status', { method: 'POST', body: JSON.stringify({ status: 'completed', resolution: 'Retested after reopen', notify: false }) });
    r = await admin('/api/tickets/ops/cases/' + qaTk + '/qa-review', { method: 'POST', body: JSON.stringify({ status: 'rework', notes: 'Attach the missing post-repair reading' }) });
    check('QA rework returns the job to active service', r.status === 200 && r.body.reopened === true);
    r = await admin('/api/tickets/ops/cases/' + qaTk + '/context');
    check('rework reason and QA state remain auditable', r.body.ticket.status === 'ongoing' && r.body.ticket.qa_status === 'rework' && /missing post-repair/i.test(r.body.ticket.qa_notes));

    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/skills', { method: 'PUT', body: JSON.stringify({ skill_ids: [999999] }) });
    check('unknown required skills are rejected before mutation', r.status === 400);
    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/watchers', { method: 'POST', body: JSON.stringify({ employee_id: 999999 }) });
    check('unknown ticket watchers are rejected cleanly', r.status === 400);
    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/notifications', { method: 'POST', body: JSON.stringify({ recipient: '09171234567', message: 'x'.repeat(641), send: false }) });
    check('support SMS drafts enforce the 640-character limit', r.status === 400);
    r = await admin('/api/tickets/ops/maintenance', { method: 'POST', body: JSON.stringify({ name: 'T invalid scope', starts_at: '2099-02-01 01:00:00', ends_at: '2099-02-01 02:00:00', scope_type: 'planet' }) });
    check('maintenance windows reject unknown scope types', r.status === 400);

    r = await support('/api/tickets/ops/cases/' + dispatchTk + '/archive', { method: 'POST', body: JSON.stringify({ reason: 'Support cleanup' }) });
    check('non-admin cannot archive a support case', r.status === 403);
    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/archive', { method: 'POST', body: JSON.stringify({ reason: 'x' }) });
    check('archive requires an auditable reason', r.status === 400);
    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/archive', { method: 'POST', body: JSON.stringify({ reason: 'Duplicate test case' }) });
    check('admin archive preserves the case instead of deleting it', r.status === 200 && !!r.body.archived_at);
    r = await admin('/api/tickets?kind=all&search=T%20atomic%20dispatch');
    check('archived case leaves active work queues', !(r.body || []).some(x => x.id === dispatchTk));
    r = await admin('/api/tickets/' + dispatchTk);
    check('archived case remains directly auditable', r.status === 200 && !!r.body.archived_at);
    r = await admin('/api/tickets/ops/cases/' + dispatchTk + '/restore', { method: 'POST', body: JSON.stringify({ reason: 'Archive test complete' }) });
    check('admin can restore an archived case', r.status === 200 && r.body.ok === true);

    // Completion GPS policy: a field job now requires a live position by default.
    r = await admin('/api/tickets/complete-policy');
    check('completion blocks without GPS by default', r.body.gps_mode === 'block', 'got ' + r.body.gps_mode);
    r = await admin('/api/tickets/complete-policy', { method: 'POST', body: JSON.stringify({ gps_mode: 'nonsense' }) });
    r = await admin('/api/tickets/complete-policy');
    check('an invalid gps_mode is not stored', ['off','flag','block'].includes(r.body.gps_mode));
    await admin('/api/tickets/complete-policy', { method: 'POST', body: JSON.stringify({ gps_mode: 'block' }) });

    // ── SMS number validation ─────────────────────────────────────────────
    console.log('\nSMS gateway webhooks:');
    await admin('/api/sms/gateway', { method: 'PUT', body: JSON.stringify({
      sms_gateway_url: SMS_GATEWAY_MOCK_ORIGIN + '/api/3rdparty/v1/messages',
      sms_gateway_user: 'u', sms_gateway_pass: 'p', sms_gw_webhook_secret: TEST_SMS_SECRET,
    }) });
    r = await admin(`/api/clients/${freeMonthClientId}/send-onboarding`, { method: 'POST', body: '{}' });
    check('new-client onboarding queues the welcome message', r.status === 200 && r.body.ok === true
      && r.body.queued === true && r.body.account_no === freeMonthClient.account_no);
    r = await admin(`/api/clients/${freeMonthClientId}/send-onboarding`, { method: 'POST', body: '{}' });
    const onboardingDb = new DatabaseSync(path.join(tmp, 'test.db'));
    const onboardingRows = onboardingDb.prepare("SELECT message FROM sms_outbox WHERE idempotency_key=?")
      .all(`client-onboarding:${freeMonthClientId}:${freeMonthClient.account_no}`);
    check('new-client onboarding retry cannot send a duplicate SMS', r.status === 200
      && r.body.duplicate === true && onboardingRows.length === 1);
    check('onboarding SMS explains the promotion and exposes no PPPoE password',
      /First month free; first bill 2026-11-15/.test(onboardingRows[0]?.message || '')
      && (onboardingRows[0]?.message || '').includes(freeMonthClient.account_no)
      && !/PPPoE|router password/i.test(onboardingRows[0]?.message || ''));
    onboardingDb.prepare('DELETE FROM sms_outbox WHERE idempotency_key=?')
      .run(`client-onboarding:${freeMonthClientId}:${freeMonthClient.account_no}`);
    onboardingDb.close();
    const smsState = smsGatewayMock.state;
    const callbackUrl = 'https://billing.test/api/sms/gw-webhook';
    const mutations = () => smsState.requests.filter(x => x.method === 'POST' || x.method === 'DELETE');
    smsState.mode = 'list502';
    const failedMutationStart = mutations().length;
    r = await admin('/api/sms/gateway');
    check('SMS dashboard remains available while gateway origin returns 502', r.status === 200
      && r.body.webhooks_registered === null && typeof r.body.webhook_error === 'string'
      && r.body.webhook_error.length > 0 && !/Basic\s|Authorization|u:p/i.test(r.body.webhook_error));
    r = await admin('/api/sms/gateway/register-webhooks', { method: 'POST', body: '{}' });
    check('SMS registration exposes an upstream list failure as 502', r.status === 502 && r.body.ok === false
      && mutations().length === failedMutationStart);

    smsState.mode = 'ok';
    r = await admin('/api/sms/gateway/register-webhooks', { method: 'POST', body: '{}' });
    const firstPosts = smsState.requests.filter(x => x.method === 'POST');
    check('SMS registration creates all three signed-gateway event hooks', r.status === 200 && r.body.ok === true
      && r.body.results.length === 3 && r.body.results.every(x => x.status === 'registered'));
    check('SMS webhook requests use the documented path, Basic auth and exact callback payload', firstPosts.length === 3
      && firstPosts.every(x => x.url === '/api/3rdparty/v1/webhooks'
        && x.authorization === 'Basic ' + Buffer.from('u:p').toString('base64')
        && /application\/json/.test(x.accept)
        && x.body.url === callbackUrl)
      && firstPosts.map(x => x.body.event).sort().join(',') === ['sms:delivered','sms:failed','sms:received'].sort().join(','));
    const repeatPostStart = firstPosts.length;
    r = await admin('/api/sms/gateway/register-webhooks', { method: 'POST', body: '{}' });
    check('SMS webhook registration is idempotent', r.status === 200
      && r.body.results.every(x => x.status === 'exists')
      && smsState.requests.filter(x => x.method === 'POST').length === repeatPostStart);

    smsState.webhooks.push({ id: 'wh_mock_duplicate', url: callbackUrl, event: 'sms:received' });
    const deleteStart = smsState.requests.filter(x => x.method === 'DELETE').length;
    r = await admin('/api/sms/gateway/register-webhooks', { method: 'POST', body: '{}' });
    check('SMS registration removes only an exact duplicate callback/event', r.status === 200
      && smsState.requests.filter(x => x.method === 'DELETE').length === deleteStart + 1
      && smsState.webhooks.filter(x => x.url === callbackUrl && x.event === 'sms:received').length === 1);

    const failedEvent = 'sms:failed';
    smsState.webhooks.splice(0, smsState.webhooks.length, ...smsState.webhooks.filter(x => x.event !== failedEvent));
    smsState.partialEvent = failedEvent;
    r = await admin('/api/sms/gateway/register-webhooks', { method: 'POST', body: '{}' });
    check('partial SMS webhook failure cannot be reported as success', r.status === 502 && r.body.ok === false
      && (r.body.results || []).some(x => x.event === failedEvent && String(x.status).startsWith('error')));
    smsState.partialEvent = null;
    r = await admin('/api/sms/gateway/register-webhooks', { method: 'POST', body: '{}' });
    check('SMS webhook registration recovers after a partial outage', r.status === 200
      && smsState.webhooks.filter(x => x.url === callbackUrl).length === 3);

    smsState.mode = 'hang';
    const hangStarted = Date.now();
    r = await admin('/api/sms/gateway');
    check('a hanging SMS gateway is bounded by a request timeout', r.status === 200
      && /timed out/.test(r.body.webhook_error || '') && Date.now() - hangStarted < 3000,
      'elapsed ' + (Date.now() - hangStarted) + 'ms');
    smsState.mode = 'ok';
    r = await admin('/api/sms/gateway');
    check('healthy webhook listing clears stale operations failure state', r.status === 200
      && ['sms:received','sms:delivered','sms:failed'].every(event => r.body.webhooks_registered.includes(event)));
    {
      const healthDb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
      const health = healthDb.prepare("SELECT status,consecutive_failures FROM ops_health WHERE component='sms_webhook_registration'").get();
      healthDb.close();
      check('SMS webhook recovery resets consecutive health failures', health && health.status === 'ok' && health.consecutive_failures === 0);
    }

    console.log('\nSMS numbers:');
    r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({ name: 'T Bad Number', contact: '12345678901' }) });
    const badCli = r.body.id;
    r = await admin('/api/clients', { method: 'POST', body: JSON.stringify({ name: 'T Good Number', contact: '09171234567' }) });
    const goodCli = r.body.id;
    r = await admin('/api/sms/invalid-contacts');
    const invalidIds = (r.body.invalid_clients || []).map(c => c.id);
    check('placeholder 1234… flagged unreachable (it queued 6 real messages)', invalidIds.includes(badCli));
    check('valid 09XXXXXXXXX not flagged', !invalidIds.includes(goodCli));

    // Idempotency: the queue remembers events, so a route handler that runs twice cannot
    // text a customer twice. Requires a configured gateway — enqueue refuses without one.
    await admin('/api/sms/gateway', { method: 'PUT', body: JSON.stringify({ sms_gateway_url: 'http://127.0.0.1:1/api/3rdparty/v1/messages', sms_gateway_user: 'u', sms_gateway_pass: 'p' }) });
    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: 'T manual rating request', priority: 'low', client_id: goodCli }) });
    const manualRatingTk = r.body.id;
    await admin('/api/tickets/' + manualRatingTk + '/status', { method: 'POST', body: JSON.stringify({ status: 'completed', resolution: 'Customer service restored', notify: false }) });
    r = await admin('/api/tickets/ops/cases/' + manualRatingTk + '/rating-request', { method: 'POST', body: '{}' });
    check('staff can deliberately queue one legacy rating request', r.status === 200 && r.body.ok === true && r.body.queued === true);
    r = await admin('/api/tickets/ops/cases/' + manualRatingTk + '/rating-request', { method: 'POST', body: '{}' });
    check('a second rating request is refused before another SMS is queued', r.status === 409);
    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: 'T idem', priority: 'low', client_id: goodCli }) });
    const idemTk = r.body.id;
    await admin('/api/tickets/' + idemTk + '/status', { method: 'POST', body: JSON.stringify({ status: 'completed' }) });
    r = await admin('/api/sms/outbox?status=queued&limit=50');
    const keyed = (r.body || []).filter(x => x.idempotency_key === 'ticket:' + idemTk + ':completed');
    check('completion queues exactly one keyed message', keyed.length === 1, 'got ' + keyed.length);
    // Reopen and re-complete: the old code texted the customer a second time.
    await admin('/api/tickets/' + idemTk + '/status', { method: 'POST', body: JSON.stringify({ status: 'ongoing' }) });
    await admin('/api/tickets/' + idemTk + '/status', { method: 'POST', body: JSON.stringify({ status: 'completed' }) });
    r = await admin('/api/sms/outbox?status=queued&limit=50');
    const keyed2 = (r.body || []).filter(x => x.idempotency_key === 'ticket:' + idemTk + ':completed');
    check('re-completing the same ticket queues nothing new', keyed2.length === 1, 'got ' + keyed2.length);

    // ── Notification preferences ──────────────────────────────────────────
    console.log('\nNotification preferences:');
    r = await admin('/api/sms/categories');
    check('category catalog lists transactional ones', r.body.transactional.includes('billing_overdue') && r.body.transactional.includes('portal_creds'));

    r = await admin('/api/sms/preferences/client/' + goodCli);
    check('a customer defaults to opted IN', r.body.preferences.ticket_completed.enabled === true);

    r = await admin('/api/sms/preferences/client/' + goodCli, { method: 'PUT', body: JSON.stringify({ ticket_completed: false }) });
    check('opt-out saved', r.status === 200 && r.body.preferences.ticket_completed.enabled === false);
    check('opting out of one category leaves others on', r.body.preferences.payment_receipt.enabled === true);

    r = await admin('/api/sms/preferences/client/' + goodCli, { method: 'PUT', body: JSON.stringify({ billing_overdue: false }) });
    r = await admin('/api/sms/preferences/client/' + goodCli);
    check('billing_overdue is marked transactional', r.body.preferences.billing_overdue.transactional === true);

    // The queue must honour it: completing a ticket for this customer queues nothing.
    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: 'T optout', priority: 'low', client_id: goodCli }) });
    const optTk = r.body.id;
    await admin('/api/tickets/' + optTk + '/status', { method: 'POST', body: JSON.stringify({ status: 'completed' }) });
    r = await admin('/api/sms/outbox?limit=100');
    check('opted-out customer is not queued a completion SMS', !(r.body || []).some(x => x.idempotency_key === 'ticket:' + optTk + ':completed'));

    r = await admin('/api/sms/opt-outs');
    check('opt-outs are auditable', (r.body || []).some(o => o.subject_id === goodCli && o.category === 'ticket_completed'));

    r = await admin('/api/sms/preferences/client/' + goodCli, { method: 'PUT', body: JSON.stringify({ nonsense_category: false }) });
    check('unknown category rejected, not silently stored', r.status === 400);

    // The employee portal exposes only an employee's OWN preferences, and only the
    // categories staff actually receive. It must not become a door onto billing settings.
    r = await admin('/api/employee-portal/notifications');
    check('employee notifications need an employee session', r.status === 401);
    r = await admin('/api/sms/preferences/employee/' + empA, { method: 'PUT', body: JSON.stringify({ billing_overdue: false }) });
    check('admin can set any category for staff', r.status === 200);

    // ── SLA alert config ──────────────────────────────────────────────────
    // A switch that arms a notifier with nowhere to send is the exact silent failure this
    // whole screen exists to expose. Guard it from both ends.
    console.log('\nSLA alerts:');
    r = await admin('/api/tickets/sla-alerts/config', { method: 'POST', body: JSON.stringify({ enabled: true }) });
    check('cannot arm alerts with no recipient', r.status === 400);
    r = await admin('/api/tickets/sla-alerts/config', { method: 'POST', body: JSON.stringify({ number: '12345678901' }) });
    check('alert number must be a real PH mobile', r.status === 400);
    r = await admin('/api/tickets/sla-alerts/config', { method: 'POST', body: JSON.stringify({ number: '09171234567' }) });
    check('valid alert number stored in E.164', r.status === 200 && r.body.number === '+639171234567');
    r = await admin('/api/tickets/sla-alerts/config', { method: 'POST', body: JSON.stringify({ enabled: true }) });
    check('alerts arm once a recipient exists', r.status === 200 && r.body.enabled === true);
    r = await admin('/api/tickets/sla-alerts/preview');
    check('preview never sends (dry run)', r.body.dry_run === true && r.body.sent === 0);
    await admin('/api/tickets/sla-alerts/config', { method: 'POST', body: JSON.stringify({ enabled: false }) });

    // ── Silencing the alert backlog ───────────────────────────────────────
    // Arming a notifier over an accumulated backlog delivers the whole history at once.
    // silence-backlog writes the dedupe rows without sending. The bug this section exists
    // to catch: db.transaction(fn) RETURNS the wrapped function, so a missing trailing ()
    // meant the loop never ran and the endpoint reported `200 silenced: 0` as success.
    console.log('\nSLA alert backlog:');
    await admin('/api/tickets/sla-alerts/config', { method: 'POST', body: JSON.stringify({ number: '09171234567' }) });
    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: 'T urgent unassigned', priority: 'urgent', category: 'other' }) });
    const urgTk = r.body.id;

    r = await admin('/api/tickets/sla-alerts/silence-backlog', { method: 'POST', body: '{}' });
    const wouldSilence = r.body.would_silence;
    check('silence-backlog without confirm is a preview', r.status === 200 && r.body.dry_run === true);
    check('preview finds the urgent unassigned ticket', (r.body.items || []).some(i => i.ticket === urgTk && i.kind === 'urgent_unassigned'));
    r = await admin('/api/tickets/sla-alerts');
    check('preview wrote nothing to the alert log', (r.body || []).length === 0, 'got ' + (r.body || []).length);

    r = await admin('/api/tickets/sla-alerts/silence-backlog?confirm=1', { method: 'POST', body: '{}' });
    check('confirm actually writes the rows (db.transaction was a no-op)', r.status === 200 && r.body.silenced === wouldSilence && r.body.silenced > 0,
      `silenced ${r.body.silenced} of ${wouldSilence}`);

    r = await admin('/api/tickets/sla-alerts');
    const alertRows = r.body || [];
    check('every silenced row is legible as a silence, not a send', alertRows.length > 0 && alertRows.every(a => /^SILENCED/.test(String(a.recipient || ''))));

    r = await admin('/api/tickets/sla-alerts/preview');
    check('backlog is empty after silencing', r.body.alerts.length === 0, 'got ' + r.body.alerts.length);

    r = await admin('/api/tickets/sla-alerts/silence-backlog?confirm=1', { method: 'POST', body: '{}' });
    check('re-running silences nothing and does not error', r.status === 200 && r.body.silenced === 0);

    // Silencing is scoped by (ticket_id, kind): a NEW urgent ticket must still alert.
    r = await admin('/api/tickets', { method: 'POST', body: JSON.stringify({ subject: 'T urgent later', priority: 'urgent', category: 'other' }) });
    const urgTk2 = r.body.id;
    r = await admin('/api/tickets/sla-alerts/preview');
    check('a new urgent ticket still alerts after the backlog is silenced', r.body.alerts.some(a => a.ticket === urgTk2));
    await admin('/api/tickets/sla-alerts/config', { method: 'POST', body: JSON.stringify({ enabled: false }) });

    // ── Attendance capture gate ───────────────────────────────────────────
    // A hand-typed attendance row is evidence that somebody typed, not that the terminal
    // works. Under biometric-only attendance that distinction decides whether auto-absence
    // docks pay for days the DEVICE failed.
    console.log('\nAttendance capture gate:');
    r = await admin('/api/payroll/attendance/absence-readiness');
    check('readiness reports how much came from the terminal', !!r.body.capture && typeof r.body.capture.device_coverage_pct === 'number');
    check('capture reads the configured attendance source', r.body.capture.attendance_source === 'both');
    check('staff with no punches are named', r.body.capture.employees_never_punched.length >= 3);
    check('under "both", a manual row is legitimate — no capture blocker',
      !r.body.blockers.some(b => /biometric-only/.test(b)), JSON.stringify(r.body.blockers));

    await admin('/api/payroll/geofence', { method: 'POST', body: JSON.stringify({ attendance_source: 'bio' }) });
    // The app has two settings stores: `settings` (server.js, tickets.js) and `app_settings`
    // behind lib/settings, where payroll writes. Readers that queried the wrong table found
    // no row, never threw, and answered with the default — so the setting saved and did
    // nothing. Assert that what /geofence stores is what every other reader sees.
    r = await admin('/api/payroll/geofence');
    check('the geofence endpoint reads back what it stored', r.body.attendance_source === 'bio', 'got ' + r.body.attendance_source);
    r = await admin('/api/payroll/attendance/absence-readiness');
    check('readiness reads the SAME settings store as /geofence', r.body.capture.attendance_source === 'bio',
      'geofence says bio, readiness says ' + r.body.capture.attendance_source);
    check('under "bio", never-punched staff become a blocker', r.body.blockers.some(b => /not produced a single biometric punch/.test(b)));
    check('under "bio", a dead terminal blocks on coverage too', r.body.blockers.some(b => /expected employee-days/.test(b)));
    check('auto-absence cannot be ready over a silent terminal', r.body.ready === false);
    await admin('/api/payroll/geofence', { method: 'POST', body: JSON.stringify({ attendance_source: 'both' }) });
    r = await admin('/api/payroll/attendance/absence-readiness');
    check('restoring "both" drops the capture blockers', !r.body.blockers.some(b => /biometric-only/.test(b)));

    // ── Attendance time order ─────────────────────────────────────────────
    // A clock-out before the clock-in was accepted and silently resolved to zero hours.
    console.log('\nAttendance time order:');
    r = await admin('/api/payroll/attendance', { method: 'POST', body: JSON.stringify({ employee_id: empA, date: '2026-03-03', time_in: '08:00', time_out: '17:00' }) });
    const attId = r.body.id;
    check('a sane pair is accepted', r.status === 200 && !!attId);

    r = await admin('/api/payroll/attendance/' + attId, { method: 'PUT', body: JSON.stringify({ time_in: '08:00', time_out: '05:00' }) });
    check('PUT rejects a clock-out before the clock-in', r.status === 400 && /earlier than time_in/.test(r.body.error || ''));
    r = await admin('/api/payroll/attendance?start=2026-03-03&end=2026-03-03');
    check('the rejected PUT changed nothing', (r.body[0] || {}).time_out === '17:00', 'got ' + JSON.stringify((r.body[0] || {}).time_out));

    r = await admin('/api/payroll/attendance', { method: 'POST', body: JSON.stringify({ employee_id: empA, date: '2026-03-04', time_in: '08:00', time_out: '05:00' }) });
    check('POST rejects a clock-out before the clock-in', r.status === 400);
    r = await admin('/api/payroll/attendance?start=2026-03-04&end=2026-03-04');
    check('the rejected POST wrote no row', (r.body || []).length === 0, 'got ' + (r.body || []).length);

    r = await admin('/api/payroll/attendance', { method: 'POST', body: JSON.stringify({ employee_id: empA, date: '2026-03-05', time_in: '22:00', time_out: '06:00', overnight: true }) });
    check('an overnight shift is still reachable, but only on purpose', r.status === 200);

    // ── Biometric fold ────────────────────────────────────────────────────
    // One punch yields no time_out, so the merge adopts the EXISTING row's time_out — which
    // can precede the punch. Math.max(0, …) then rounded the contradiction to zero hours.
    console.log('\nBiometric fold:');
    r = await mkEmp('T Badge', { basic_salary: 13000, biometric_id: '900001' });
    const empD = r.body.id;
    r = await admin('/api/payroll/employees');
    check('employee stores its device PIN', ((r.body || []).find(e => e.id === empD) || {}).biometric_id === '900001');

    await admin('/api/payroll/attendance', { method: 'POST', body: JSON.stringify({ employee_id: empD, date: '2026-03-02', time_out: '05:00', notes: 'keep me' }) });
    const push = async () => {
      const res = await fetch(BASE + '/iclock/cdata?SN=TEST01&table=ATTLOG', {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '900001\t2026-03-02 08:00:00\t1\t1\n' });
      return res.text();
    };
    const pushed = await push();
    check('ADMS accepts the punch', /^OK/.test(pushed), pushed);

    r = await admin('/api/payroll/attendance?start=2026-03-02&end=2026-03-02');
    const fold = (r.body || []).find(x => x.employee_id === empD) || {};
    check('the punch becomes the clock-in', fold.time_in === '08:00', 'got ' + fold.time_in);
    check('the impossible clock-out is discarded, not clamped', fold.time_out == null, 'got ' + JSON.stringify(fold.time_out));
    check('the day is flagged for a human', /NEEDS REVIEW/.test(String(fold.notes || '')), 'notes=' + fold.notes);
    check('the existing note survives (refold used to erase it)', /keep me/.test(String(fold.notes || '')), 'notes=' + fold.notes);

    await push();   // refolding twice must not stack the same warning
    r = await admin('/api/payroll/attendance?start=2026-03-02&end=2026-03-02');
    const notes2 = String(((r.body || []).find(x => x.employee_id === empD) || {}).notes || '');
    check('refolding twice does not duplicate the warning', (notes2.match(/NEEDS REVIEW/g) || []).length === 1, 'notes=' + notes2);

    // ── Team chat: reply quoting ──────────────────────────────────────────
    // NB: chat.addMessage fans out an SMS nudge to idle employees (chat_sms defaults ON).
    // The test employees have no contact number, so nothing is queued. Never exercise this
    // against the live server: posting one chat message texts the whole field team.
    console.log('\nTeam chat replies:');
    r = await admin('/api/chat/send', { method: 'POST', body: JSON.stringify({ message: 'parent message' }) });
    const parentId = r.body.message.id;
    check('a plain message sends', r.status === 200 && !!parentId);
    check('a plain message has no reply parent', r.body.message.reply_to_id == null);

    r = await admin('/api/chat/send', { method: 'POST', body: JSON.stringify({ message: 'the reply', reply_to_id: parentId }) });
    check('a reply stores its parent', r.status === 200 && r.body.message.reply_to_id === parentId);
    check('the reply carries the quoted sender', !!r.body.message.reply_sender, JSON.stringify(r.body.message.reply_sender));
    check('the reply carries the quoted text', r.body.message.reply_text === 'parent message', JSON.stringify(r.body.message.reply_text));
    const replyId = r.body.message.id;

    r = await admin('/api/chat/send', { method: 'POST', body: JSON.stringify({ message: 'x', reply_to_id: 999999 }) });
    check('replying to a message that does not exist is refused', r.status === 400 && /does not exist/.test(r.body.error || ''));
    r = await admin('/api/chat/send', { method: 'POST', body: JSON.stringify({ message: 'x', reply_to_id: 'abc' }) });
    check('a non-numeric reply_to_id is refused', r.status === 400);

    // Deleting the parent must not delete the reply, and the reply must SAY the parent is gone
    // rather than rendering an empty quote box.
    await admin('/api/chat/' + parentId, { method: 'DELETE' });
    r = await admin('/api/chat/messages?limit=50');
    const reply = (r.body.messages || []).find(m => m.id === replyId);
    check('deleting the parent does not delete the reply', !!reply);
    check('an orphaned reply is flagged, not silently blank', !!reply && !!reply.reply_missing && !reply.reply_sender,
      JSON.stringify(reply && { missing: reply.reply_missing, sender: reply.reply_sender }));

    // ── Employee team directory ───────────────────────────────────────────
    // has_contact must never be true for a number the phone cannot dial, or the portal
    // renders a Call button that silently does nothing.
    console.log('\nTeam directory:');
    r = await admin('/api/employee-portal/team');
    check('the team directory needs an employee session', r.status === 401 || r.status === 403, 'got ' + r.status);

    r = await admin('/api/payroll/employees', { method: 'POST', body: JSON.stringify({ name: 'T Dialable', contact: '09171234567', schedule_id: schedId }) });
    const dialable = r.body.id;
    r = await admin('/api/payroll/employees', { method: 'POST', body: JSON.stringify({ name: 'T Junk Number', contact: '12345678901', schedule_id: schedId }) });
    const junk = r.body.id;
    r = await admin('/api/payroll/employees', { method: 'POST', body: JSON.stringify({ name: 'T Resigned', contact: '09181234567', schedule_id: schedId, status: 'inactive' }) });
    const resigned = r.body.id;

    // Reuse the invalid-contacts view: it applies the same isValidPhMobile the directory does.
    r = await admin('/api/sms/invalid-contacts');
    const badEmpIds = (r.body.invalid_employees || []).map(e => e.id);
    check('a junk staff number is recognised as undialable', badEmpIds.includes(junk), JSON.stringify(badEmpIds));
    check('a real 09XXXXXXXXX staff number is dialable', !badEmpIds.includes(dialable));

    r = await admin('/api/payroll/employees');
    const active = (r.body || []).filter(e => (e.status || 'active') === 'active').map(e => e.id);
    check('an inactive employee is excluded from the active roster', !active.includes(resigned));

    // ── Inventory item classification ─────────────────────────────────────
    console.log('\nItem classification:');
    r = await admin('/api/inventory/item-types');
    const typeKeys = (r.body.types || []).map(t => t.key).sort().join(',');
    check('all five item types are published', r.status === 200 && typeKeys === 'capex,consumable,plant,repair_part,stock', typeKeys);
    check('only capex posts today, and it says so', (r.body.posting_enabled || []).join() === 'capex');

    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({ name: 'T Untyped', unit_cost: 10 }) });
    const untyped = r.body.id;
    r = await admin('/api/inventory/' + untyped);
    check('an untyped item defaults to stock (behaviour unchanged)', r.body.item_type === 'stock', 'got ' + r.body.item_type);

    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({ name: 'T Typo', item_type: 'capexx' }) });
    check('a misspelt item_type is rejected, not stored', r.status === 400 && /item_type must be one of/.test(r.body.error || ''));

    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({ name: 'T Consumable', item_type: 'consumable', quantity: 10, unit_cost: 5 }) });
    const consumable = r.body.id;
    r = await admin('/api/inventory/' + consumable + '/issue', { method: 'POST', body: JSON.stringify({ quantity: 2, issued_to_type: 'client' }) });
    check('issuing a consumable reduces stock', r.status === 200 && r.body.new_quantity === 8);
    check('issuing a consumable admits nothing was posted', /NOT posted/.test(r.body.accounting_pending || ''), r.body.accounting_pending);

    // A capital asset must not be expensed, and must not be capitalized on a guessed life.
    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({ name: 'T OLT', item_type: 'capex', unit_cost: 50000 }) });
    const capexId = r.body.id;
    r = await admin('/api/inventory/' + capexId + '/purchase', { method: 'POST', body: JSON.stringify({ quantity: 1, unit_cost: 50000 }) });
    check('capitalizing without life_months is refused', r.status === 400 && r.body.needs === 'life_months');
    r = await admin('/api/inventory/' + capexId);
    check('the refused purchase did not raise the stock count', r.body.quantity === 0, 'got ' + r.body.quantity);

    r = await admin('/api/inventory/' + capexId + '/purchase', { method: 'POST', body: JSON.stringify({ quantity: 2, unit_cost: 50000, life_months: 60 }) });
    check('a capex purchase capitalizes', r.status === 200 && r.body.capitalized && r.body.capitalized.fixed_asset_ids.length === 2);
    // The endpoint is /assets, not /fixed-assets. Reading a 404 body as an empty list is how
    // I "confirmed" this table was empty twice before actually checking it.
    r = await admin('/api/accounting/assets');
    const assets = ((r.body && r.body.assets) || []).filter(a => /T OLT/.test(a.name));
    check('one fixed asset per unit, separately disposable', assets.length === 2, 'got ' + assets.length);
    check('the asset carries the useful life it was given', assets.every(a => a.life_months === 60));

    r = await admin('/api/inventory/' + capexId + '/purchase', { method: 'POST', body: JSON.stringify({ quantity: 1, unit_cost: 50000, life_months: 60, salvage_value: 50000 }) });
    check('salvage value at or above cost is refused', r.status === 400);

    // Editing an item must not silently reclassify it.
    r = await admin('/api/inventory/' + capexId, { method: 'PUT', body: JSON.stringify({ name: 'T OLT renamed' }) });
    check('a partial edit keeps the item_type', r.status === 200 && r.body.item_type === 'capex', JSON.stringify(r.body));

    // ── Historical backfill ───────────────────────────────────────────────
    // Materials bought and used before the system existed. The movement log must carry the
    // REAL dates, or a record-keeping exercise produces a record that lies.
    console.log('\nInventory backfill:');
    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({ name: 'T Old Cable', item_type: 'consumable' }) });
    const oldItem = r.body.id;

    r = await admin('/api/inventory/' + oldItem + '/backfill', { method: 'POST', body: JSON.stringify({ purchase_date: '2026-03-01', quantity: 100 }) });
    check('backfill without a unit cost is refused', r.status === 400 && r.body.needs === 'unit_cost');
    r = await admin('/api/inventory/' + oldItem + '/backfill', { method: 'POST', body: JSON.stringify({ quantity: 100, unit_cost: 5 }) });
    check('backfill without a purchase date is refused', r.status === 400 && r.body.needs === 'purchase_date');
    r = await admin('/api/inventory/' + oldItem + '/backfill', { method: 'POST', body: JSON.stringify({ purchase_date: '2099-01-01', quantity: 1, unit_cost: 5 }) });
    check('a future purchase date is refused', r.status === 400 && /future/.test(r.body.error || ''));
    r = await admin('/api/inventory/' + oldItem + '/backfill', { method: 'POST', body: JSON.stringify({ purchase_date: '2026-03-01', consumed_date: '2026-02-01', quantity: 10, unit_cost: 5 }) });
    check('material cannot be consumed before it was bought', r.status === 400 && /cannot precede/.test(r.body.error || ''));
    r = await admin('/api/inventory/' + oldItem + '/backfill', { method: 'POST', body: JSON.stringify({ purchase_date: '2026-03-01', quantity: 10, consumed_quantity: 11, unit_cost: 5 }) });
    check('you cannot consume more than you bought', r.status === 400);

    r = await admin('/api/inventory/' + oldItem + '/backfill?dry_run=1', { method: 'POST', body: JSON.stringify({ purchase_date: '2026-03-01', consumed_date: '2026-04-15', quantity: 100, unit_cost: 5 }) });
    check('backfill previews before writing', r.status === 200 && r.body.dry_run === true && r.body.stock_after === 0);
    r = await admin('/api/inventory/' + oldItem);
    check('the preview wrote nothing', r.body.quantity === 0 && (r.body.transactions || []).length === 0);

    r = await admin('/api/inventory/' + oldItem + '/backfill', { method: 'POST', body: JSON.stringify({ purchase_date: '2026-03-01', consumed_date: '2026-04-15', quantity: 100, unit_cost: 5, supplier: 'T Supplier' }) });
    check('a fully consumed backfill nets to zero stock', r.status === 200 && r.body.stock_after === 0, JSON.stringify(r.body).slice(0, 120));

    r = await admin('/api/inventory/' + oldItem);
    const txs = r.body.transactions || [];
    const bought = txs.find(t => t.movement_type === 'purchase');
    const used   = txs.find(t => t.movement_type === 'consume');
    check('the purchase carries its real date, not today', bought && String(bought.date).slice(0, 10) === '2026-03-01', bought && bought.date);
    check('the consumption carries its real date', used && String(used.date).slice(0, 10) === '2026-04-15', used && used.date);
    check('consumed material is not left "issued" on a deployment', (r.body.qty_issued || 0) === 0);
    check('an unpriced item takes the historical cost', r.body.unit_cost === 5);

    // Partial: bought 50, used 20 → 30 still on the shelf.
    r = await admin('/api/inventory/' + oldItem + '/backfill', { method: 'POST', body: JSON.stringify({ purchase_date: '2026-05-01', quantity: 50, consumed_quantity: 20, unit_cost: 6 }) });
    check('a partly consumed backfill leaves the remainder in stock', r.status === 200 && r.body.adds_to_stock === 30);
    r = await admin('/api/inventory/' + oldItem);
    check('stock reflects the remainder', r.body.quantity === 30, 'got ' + r.body.quantity);
    check('a historical purchase does not reprice live stock', r.body.unit_cost === 5, 'got ' + r.body.unit_cost);

    // The out-adjustment used to subtract unconditionally and go negative.
    r = await admin('/api/inventory/' + oldItem + '/transaction', { method: 'POST', body: JSON.stringify({ type: 'out', quantity: 9999 }) });
    check('an out-adjustment cannot drive stock negative', r.status === 400 && /Insufficient stock/.test(r.body.error || ''));
    r = await admin('/api/inventory/' + oldItem);
    check('and the refused adjustment changed nothing', r.body.quantity === 30);

    // ── Stock take / reconciliation ───────────────────────────────────────
    console.log('\nStock take:');
    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({ name: 'T Count A', quantity: 10, unit_cost: 100 }) });
    const cA = r.body.id;
    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({ name: 'T Count B', quantity: 5, unit_cost: 20 }) });
    const cB = r.body.id;
    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({ name: 'T Count C', quantity: 7, unit_cost: 50 }) });
    const cC = r.body.id;

    r = await admin('/api/inventory/stock-takes', { method: 'POST', body: JSON.stringify({ name: 'T Take', scope: 'on_hand' }) });
    const takeId = r.body.id;
    check('a stock take snapshots the items on hand', r.status === 200 && r.body.lines >= 3);
    r = await admin('/api/inventory/stock-takes', { method: 'POST', body: JSON.stringify({ name: 'T Second', scope: 'on_hand' }) });
    check('a second open take is refused', r.status === 409 && /still open/.test(r.body.error || ''));

    // An item at zero stock is excluded by scope 'on_hand' — and is exactly the one you must
    // walk to, because that is how you find stock the system lost.
    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({ name: 'T Count Zero', quantity: 0, unit_cost: 30 }) });
    const cZero = r.body.id;
    r = await admin('/api/inventory/stock-takes/' + takeId);
    check('an item at zero stock is NOT in an on-hand count', !r.body.lines.some(l => l.item_id === cZero));
    r = await admin('/api/inventory/stock-takes/' + takeId + '/add-items', { method: 'POST', body: JSON.stringify({ item_ids: [cZero] }) });
    check('a zero-stock item can be pulled into the count', r.status === 200 && r.body.added === 1);
    r = await admin('/api/inventory/stock-takes/' + takeId + '/add-items', { method: 'POST', body: JSON.stringify({ item_ids: [cZero] }) });
    check('adding it twice is a no-op, not a duplicate', r.status === 200 && r.body.added === 0 && r.body.already_in_take === 1);

    // Count A short by 2, B over by 1, leave C uncounted entirely.
    r = await admin('/api/inventory/stock-takes/' + takeId + '/count', { method: 'PUT',
      body: JSON.stringify({ items: [{ item_id: cA, counted_qty: 8 }, { item_id: cB, counted_qty: 6 }] }) });
    check('counts are recorded', r.status === 200 && r.body.updated === 2);
    r = await admin('/api/inventory/stock-takes/' + takeId + '/count', { method: 'PUT', body: JSON.stringify({ items: [{ item_id: cA, counted_qty: -1 }] }) });
    check('a negative count is refused', r.status === 200 && r.body.errors.length === 1);

    r = await admin('/api/inventory/stock-takes/' + takeId);
    const la = r.body.lines.find(l => l.item_id === cA);
    check('variance is counted minus system', la.variance === -2 && la.variance_value === -200, JSON.stringify({v: la.variance, val: la.variance_value}));
    check('an uncounted line has null variance, not zero', r.body.lines.find(l => l.item_id === cC).variance === null);
    check('the summary counts uncounted separately', r.body.summary.uncounted >= 1 && r.body.summary.variances === 2);

    r = await admin('/api/inventory/stock-takes/' + takeId + '/post', { method: 'POST', body: '{}' });
    check('posting previews before writing', r.status === 200 && r.body.dry_run === true && r.body.adjustments === 2);
    check('and warns about items nobody counted', /nobody looked/.test(r.body.note || ''), r.body.note);
    r = await admin('/api/inventory/' + cA);
    check('the preview changed no stock', r.body.quantity === 10);

    // Someone issues stock AFTER the snapshot. Posting must not silently erase it.
    await admin('/api/inventory/' + cB + '/issue', { method: 'POST', body: JSON.stringify({ quantity: 2 }) });
    r = await admin('/api/inventory/stock-takes/' + takeId + '/post?confirm=1', { method: 'POST', body: '{}' });
    check('a post that would erase a later movement is refused', r.status === 409 && /moved after the count/.test(r.body.error || ''));
    check('and it names the drifted item', (r.body.moved_since_snapshot || []).length === 1);

    r = await admin('/api/inventory/stock-takes/' + takeId + '/post?confirm=1&force=1', { method: 'POST', body: '{}' });
    check('force posts it, since the count is the truth', r.status === 200 && r.body.adjustments_written === 2);
    r = await admin('/api/inventory/' + cA);
    check('stock now equals the counted figure', r.body.quantity === 8, 'got ' + r.body.quantity);
    const countTx = (r.body.transactions || []).find(t => t.movement_type === 'count');
    check('the adjustment is a dated movement, not a silent edit', !!countTx && /system 10, counted 8/.test(countTx.notes || ''), countTx && countTx.notes);
    check('the movement references the stock take', /stock-take:/.test((countTx || {}).reference || ''));
    r = await admin('/api/inventory/' + cC);
    check('the uncounted item was left alone', r.body.quantity === 7);

    r = await admin('/api/inventory/stock-takes/' + takeId + '/post?confirm=1', { method: 'POST', body: '{}' });
    check('posting twice is refused', r.status === 409 && /double every correction/.test(r.body.error || ''));
    r = await admin('/api/inventory/stock-takes/' + takeId + '/cancel', { method: 'POST', body: '{}' });
    check('a posted take cannot be cancelled', r.status === 409);

    // ── Repricing ─────────────────────────────────────────────────────────
    // An imported item keeps the cost of its FIRST backfill forever. Stock-take variance is
    // valued at unit_cost, so a stale cost silently misprices the count.
    console.log('\nReprice:');
    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({ name: 'T Reprice' }) });
    const rp = r.body.id;
    await admin('/api/inventory/' + rp + '/backfill', { method: 'POST', body: JSON.stringify({ purchase_date: '2025-01-01', quantity: 1, unit_cost: 100 }) });
    await admin('/api/inventory/' + rp + '/backfill', { method: 'POST', body: JSON.stringify({ purchase_date: '2025-06-01', quantity: 3, unit_cost: 200 }) });
    r = await admin('/api/inventory/' + rp);
    check('an imported item keeps its first cost', r.body.unit_cost === 100, 'got ' + r.body.unit_cost);

    r = await admin('/api/inventory/reprice', { method: 'POST', body: JSON.stringify({ item_ids: [rp] }) });
    check('reprice refuses to pick a basis for you', r.status === 400 && r.body.needs === 'basis');
    r = await admin('/api/inventory/reprice?dry_run=1', { method: 'POST', body: JSON.stringify({ basis: 'last', item_ids: [rp] }) });
    check('reprice previews without writing', r.status === 200 && r.body.dry_run === true && r.body.changes[0].to === 200);
    r = await admin('/api/inventory/' + rp);
    check('the preview changed nothing', r.body.unit_cost === 100);

    r = await admin('/api/inventory/reprice', { method: 'POST', body: JSON.stringify({ basis: 'average', item_ids: [rp] }) });
    // (1x100 + 3x200) / 4 = 175
    check('average basis is spend over units', r.status === 200 && r.body.changes[0].to === 175, JSON.stringify(r.body.changes));
    r = await admin('/api/inventory/' + rp);
    check('the item takes the average cost', r.body.unit_cost === 175);
    r = await admin('/api/inventory/reprice', { method: 'POST', body: JSON.stringify({ basis: 'last', item_ids: [rp] }) });
    check('last basis is the most recent purchase', r.body.changes[0].to === 200);

    // Deleting stock takes: only an empty, cancelled one.
    r = await admin('/api/inventory/stock-takes', { method: 'POST', body: JSON.stringify({ name: 'T Empty', scope: 'on_hand' }) });
    const emptyTake = r.body.id;
    r = await admin('/api/inventory/stock-takes/' + emptyTake, { method: 'DELETE' });
    check('an open stock take cannot be deleted', r.status === 409 && /Cancel it first/.test(r.body.error || ''));
    await admin('/api/inventory/stock-takes/' + emptyTake + '/cancel', { method: 'POST', body: '{}' });
    r = await admin('/api/inventory/stock-takes/' + emptyTake, { method: 'DELETE' });
    check('an empty cancelled take can be deleted', r.status === 200);
    r = await admin('/api/inventory/stock-takes/' + takeId, { method: 'DELETE' });
    check('a posted stock take is never deletable', r.status === 409 && /audit trail/.test(r.body.error || ''));

    // ── Inventory categories ──────────────────────────────────────────────
    console.log('\nInventory categories:');
    r = await admin('/api/inventory/categories', { method: 'POST', body: JSON.stringify({ name: 'T Cat', notes: 'keep me' }) });
    const catId = r.body.id;
    // A rename sends only { name }. The old PUT wrote notes=NULL alongside it.
    r = await admin('/api/inventory/categories/' + catId, { method: 'PUT', body: JSON.stringify({ name: 'T Cat Renamed' }) });
    check('renaming a category keeps its notes', r.status === 200 && r.body.name === 'T Cat Renamed' && r.body.notes === 'keep me', JSON.stringify(r.body));
    r = await admin('/api/inventory/categories/' + catId, { method: 'PUT', body: JSON.stringify({ name: '   ' }) });
    r = await admin('/api/inventory/categories/' + catId);
    r = await admin('/api/inventory/categories');
    const stillNamed = (r.body || []).find(c => c.id === catId);
    check('a blank rename does not wipe the name', stillNamed && stillNamed.name === 'T Cat Renamed', JSON.stringify(stillNamed));
    r = await admin('/api/inventory/categories/999999', { method: 'PUT', body: JSON.stringify({ name: 'x' }) });
    check('renaming a category that does not exist is a 404', r.status === 404);

    // Deleting a category in use must be refused, and must say how many items block it.
    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({ name: 'T Categorised', category_id: catId }) });
    const catItem = r.body.id;
    r = await admin('/api/inventory/categories/' + catId, { method: 'DELETE' });
    check('deleting a category in use is refused', r.status === 409 && r.body.items === 1, JSON.stringify(r.body));
    check('and it names the blocker', /used by 1 item/.test(r.body.error || ''), r.body.error);
    await admin('/api/inventory/' + catItem, { method: 'DELETE' });
    r = await admin('/api/inventory/categories/' + catId, { method: 'DELETE' });
    check('an empty category deletes', r.status === 200);

    // ── Inventory → ledger bridge ─────────────────────────────────────────
    // Posting must stay OFF until inventory is on the balance sheet. Crediting Inventory for
    // stock that was never debited drives it negative while the trial balance still balances.
    console.log('\nInventory ledger:');
    r = await admin('/api/inventory/ledger');
    check('ledger starts closed and not posting', r.status === 200 && r.body.opened === false && r.body.posting === false);
    check('it says why it is blocked', /never been put on the balance sheet/.test(r.body.blocked_reason || ''));

    r = await admin('/api/inventory/ledger', { method: 'POST', body: JSON.stringify({ enabled: true }) });
    check('arming before the opening entry is refused', r.status === 409 && /opening entry first/.test(r.body.error || ''));

    r = await admin('/api/inventory/ledger/open', { method: 'POST', body: JSON.stringify({ as_of: '2026-07-31', counter_code: '3000' }) });
    check('opening without a counter-account name is refused', r.status === 400 && /counter_code and counter_name/.test(r.body.error || ''));
    r = await admin('/api/inventory/ledger/open', { method: 'POST', body: JSON.stringify({ counter_code: '3000', counter_name: 'Owner Equity' }) });
    check('opening without a date is refused', r.status === 400 && /as_of/.test(r.body.error || ''));

    // Issuing a consumable while closed must reduce stock and post NOTHING, and say so.
    r = await admin('/api/inventory/' + consumable + '/issue', { method: 'POST', body: JSON.stringify({ quantity: 1 }) });
    check('a consumable issue posts nothing while closed', r.status === 200 && r.body.journal_entry_id == null);
    check('and admits it', /NOT posted/.test(r.body.accounting_pending || ''));

    const openBody = { as_of: '2026-07-31', counter_code: '3000', counter_name: 'Owner Equity', counter_type: 'equity', amount: 1000 };
    r = await admin('/api/inventory/ledger/open?dry_run=1', { method: 'POST', body: JSON.stringify(openBody) });
    check('the opening entry can be previewed', r.status === 200 && r.body.dry_run === true && r.body.would_post.debit.code === '1200');
    r = await admin('/api/accounting/reports/trial-balance');
    let tbRows = r.body.accounts;
    check('the trial balance returns an accounts array', Array.isArray(tbRows), typeof tbRows);
    check('the preview wrote nothing', !tbRows.some(a => a.code === '1200'));

    r = await admin('/api/inventory/ledger/open', { method: 'POST', body: JSON.stringify(openBody) });
    check('the opening entry posts', r.status === 200 && !!r.body.entry_id);
    r = await admin('/api/inventory/ledger/open', { method: 'POST', body: JSON.stringify(openBody) });
    check('opening twice is refused', r.status === 409);

    r = await admin('/api/inventory/ledger');
    check('opened, but posting still OFF until armed', r.body.opened === true && r.body.posting === false);

    r = await admin('/api/inventory/ledger', { method: 'POST', body: JSON.stringify({ enabled: true }) });
    check('arming works once opened', r.status === 200 && r.body.posting === true);

    // Account 1200 represents company-owned stock, not just the main warehouse bin. Moving a
    // resale item into technician custody must reduce the warehouse subtotal without creating
    // a false ledger discrepancy.
    r = await admin('/api/inventory', { method: 'POST', body: JSON.stringify({
      name: 'T Custody Stock', item_type: 'stock', quantity: 2, unit_cost: 77,
    }) });
    const custodyItem = r.body.id;
    r = await admin('/api/inventory/ledger');
    const custodyBefore = r.body;
    r = await admin('/api/inventory/' + custodyItem + '/issue', { method: 'POST', body: JSON.stringify({
      quantity: 1, issued_to_type: 'technician', technician_id: gTech, issued_to_name: 'T GPS Tech',
    }) });
    check('transferring stock to a technician does not expense resale inventory', r.status === 200 && r.body.journal_entry_id == null);
    r = await admin('/api/inventory/ledger');
    check('ledger valuation exposes warehouse, technician, and project subtotals', r.status === 200
      && r.body.valuation && typeof r.body.valuation.warehouse === 'number'
      && typeof r.body.valuation.technician_custody === 'number' && typeof r.body.valuation.project_sites === 'number');
    check('technician custody remains in company-owned inventory',
      Math.abs(r.body.valuation.warehouse - (custodyBefore.valuation.warehouse - 77)) < 0.01
      && Math.abs(r.body.valuation.technician_custody - (custodyBefore.valuation.technician_custody + 77)) < 0.01
      && Math.abs(r.body.stock_value_on_hand - custodyBefore.stock_value_on_hand) < 0.01,
      JSON.stringify({ before: custodyBefore.valuation, after: r.body.valuation }));
    check('a custody transfer does not change the ledger-to-subledger difference',
      Math.abs(r.body.difference - custodyBefore.difference) < 0.01,
      custodyBefore.difference + ' vs ' + r.body.difference);

    // Now a consumable issue must post Dr 5510 / Cr 1200 — and dedicated accounts mean it can
    // never collide with the expenses table, which mirrors itself into 5000/5300.
    r = await admin('/api/inventory/' + consumable + '/issue', { method: 'POST', body: JSON.stringify({ quantity: 1 }) });
    check('an armed consumable issue posts a journal entry', r.status === 200 && !!r.body.journal_entry_id, JSON.stringify(r.body).slice(0, 120));
    check('the note stops claiming nothing was posted', !r.body.accounting_pending);

    r = await admin('/api/accounting/reports/trial-balance');
    tbRows = r.body.accounts || [];
    check('the trial balance still balances with inventory postings', r.body.balanced === true,
      r.body.total_debit + ' vs ' + r.body.total_credit);
    const acct5510 = tbRows.find(a => a.code === '5510');
    const acct1200 = tbRows.find(a => a.code === '1200');
    check('Materials & Supplies Used (5510) carries the debit', !!acct5510 && (+acct5510.debit || 0) > 0);
    check('Inventory (1200) was opened and then relieved', !!acct1200);

    // 5510 is journal-only: the P&L must pull it in explicitly or it vanishes from the report.
    // /summary is the dashboard. The P&L is /reports/profit-loss — the one that carries
    // revenue, cogs, gross_profit and net_income.
    r = await admin('/api/accounting/reports/profit-loss');
    const plRows = ((r.body || {}).expenses || {}).rows || [];
    check('the P&L surfaces the journal-only expense', plRows.some(x => /Materials & Supplies/.test(x.category)), JSON.stringify(plRows));
    check('the P&L names its COGS source', ((r.body || {}).cogs || {}).source === 'ledger:5500', JSON.stringify((r.body || {}).cogs));
    check('gross profit uses the ledger COGS, not the sale lines',
      Math.abs((r.body.revenue.total - r.body.cogs.ledger) - r.body.gross_profit) < 0.01);

    // ── Network monitoring ────────────────────────────────────────────────
    console.log('\nNetwork monitoring:');
    r = await admin('/api/monitoring/status');
    check('monitoring status returns clients + devices + live-source freshness', r.status === 200 && r.body.clients
      && Array.isArray(r.body.devices) && r.body.sources && r.body.sources.pppoe && r.body.sources.kitifi,
      JSON.stringify(r.body).slice(0, 160));
    // A stale Kitifi heartbeat is the evidence that confirms a Vendo is DOWN. The dashboard
    // must not let its generic telemetry-stale label override that confirmed device status.
    const kitifiDownDisplayDb = new DatabaseSync(path.join(tmp, 'test.db'));
    kitifiDownDisplayDb.prepare(`INSERT INTO network_devices
      (id,name,type,ip,mac,enabled,status,check_source,vendo_seen_at,checked_at,down_reason)
      VALUES (990071,'Kitifi Down Display Test','vendo','192.0.2.171','AA:BB:CC:DD:EE:71',1,'down','kitifi',datetime('now','localtime','-30 minutes'),datetime('now','localtime'),'kitifi-stale')`).run();
    kitifiDownDisplayDb.close();
    r = await admin('/api/monitoring/status');
    const kitifiDownDisplay = (r.body.devices || []).find(x => x.id === 990071) || {};
    check('confirmed Kitifi-down Vendo displays as offline, not merely stale', r.status === 200
      && kitifiDownDisplay.status === 'down' && kitifiDownDisplay.live_state === 'offline'
      && kitifiDownDisplay.telemetry_stale === true, JSON.stringify(kitifiDownDisplay));
    const kitifiDownDisplayCleanup = new DatabaseSync(path.join(tmp, 'test.db'));
    kitifiDownDisplayCleanup.prepare('DELETE FROM network_devices WHERE id=990071').run();
    kitifiDownDisplayCleanup.close();
    r = await admin('/api/monitoring/stream', { signal: AbortSignal.timeout(300) });
    check('monitoring exposes an authenticated real-time event stream', r.status === 200
      && /^text\/event-stream/.test(r.headers.get('content-type') || ''), r.headers.get('content-type'));
    r = await admin('/api/tickets/stream', { signal: AbortSignal.timeout(300) });
    check('tickets expose an authenticated real-time event stream', r.status === 200
      && /^text\/event-stream/.test(r.headers.get('content-type') || ''), r.headers.get('content-type'));
    // A freshly-disconnected PPPoE session must turn offline on the very next RouterOS snapshot.
    // last_online is historical evidence, not a ten-minute grace period for the live board.
    const presenceDb = new DatabaseSync(path.join(tmp, 'test.db'));
    presenceDb.prepare("UPDATE clients SET status='active',pppoe_username='presence-test',last_online=datetime('now','localtime'),monitor_online=0,monitor_checked_at=datetime('now','localtime') WHERE id=1").run();
    presenceDb.close();
    r = await admin('/api/monitoring/status');
    check('monitoring uses the latest explicit PPPoE presence instead of stale last_online inference',
      r.status === 200 && r.body.offline_clients.some(c => c.id === 1) && r.body.clients.offline >= 1,
      JSON.stringify(r.body.clients));

    // RouterOS active presence is exact recovery evidence. Auto-offline tickets close on that
    // snapshot even after dispatch acknowledgement; a staff/customer ticket never does.
    const pppRecoveryDb = new DatabaseSync(path.join(tmp, 'test.db'));
    pppRecoveryDb.prepare(`INSERT INTO clients (id,name,status,pppoe_username,last_online,monitor_online)
      VALUES (900070,'PPPoE Recovery Test','active','pppoe-recovery-test',datetime('now','localtime','-1 day'),0)`).run();
    const pppAutoTicket = Number(pppRecoveryDb.prepare(`INSERT INTO tickets
      (ticket_no,client_id,subject,description,type,category,priority,status,source,target_type,target_id,taken_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('TK-PPPOE-RECOVERY',900070,'PPPoE offline','Automatic PPPoE outage','technical','no_connection','high','ongoing','auto-offline','client',900070,'dispatcher').lastInsertRowid);
    const pppManualTicket = Number(pppRecoveryDb.prepare(`INSERT INTO tickets
      (ticket_no,client_id,subject,description,type,category,priority,status,source,target_type,target_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run('TK-PPPOE-MANUAL',900070,'Check intermittent link','Manual PPPoE work','technical','intermittent','normal','ongoing','staff','client',900070).lastInsertRowid);
    pppRecoveryDb.prepare(`INSERT INTO mikrotik_routers
      (id,name,host,port,username,password,enabled,role) VALUES (900070,'Monitor Recovery Mock',?,80,'mock','mock',1,'pppoe')`).run(`127.0.0.1:${ROUTER_MOCK_PORT}`);
    routerMock.state.active = pppRecoveryDb.prepare("SELECT pppoe_username AS name FROM clients WHERE status='active' AND pppoe_username IS NOT NULL AND pppoe_username!=''").all()
      .map((x, i) => ({ '.id': '*MON' + i, name: x.name }));
    pppRecoveryDb.close();
    r = await admin('/api/scheduler/run/Network%20Monitor', { method: 'POST', body: '{}' });
    const pppRecoveryCheck = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
    const pppAutoClosed = pppRecoveryCheck.prepare('SELECT status,resolution_code,resolution FROM tickets WHERE id=?').get(pppAutoTicket);
    const pppManualOpen = pppRecoveryCheck.prepare('SELECT status FROM tickets WHERE id=?').get(pppManualTicket);
    const pppPresence = pppRecoveryCheck.prepare('SELECT monitor_online FROM clients WHERE id=900070').get();
    pppRecoveryCheck.close();
    check('RouterOS online snapshot auto-closes an acknowledged PPPoE outage immediately', r.status === 200
      && pppPresence.monitor_online === 1 && pppAutoClosed.status === 'completed'
      && pppAutoClosed.resolution_code === 'self_recovered' && /RouterOS/.test(pppAutoClosed.resolution || ''),
      JSON.stringify({ result: r.body.result, ticket: pppAutoClosed }));
    check('PPPoE recovery never closes a manually-created support ticket', pppManualOpen.status === 'ongoing');
    const pppCleanupDb = new DatabaseSync(path.join(tmp, 'test.db'));
    pppCleanupDb.prepare('DELETE FROM mikrotik_routers WHERE id=900070').run();
    pppCleanupDb.prepare('DELETE FROM ticket_updates WHERE ticket_id IN (?,?)').run(pppAutoTicket, pppManualTicket);
    pppCleanupDb.prepare('DELETE FROM tickets WHERE id IN (?,?)').run(pppAutoTicket, pppManualTicket);
    pppCleanupDb.prepare('DELETE FROM client_presence_events WHERE client_id=900070').run();
    pppCleanupDb.prepare('DELETE FROM clients WHERE id=900070').run();
    pppCleanupDb.close();
    r = await admin('/api/monitoring/reliability?days=7');
    check('monitoring reliability exposes bounded summaries and flapping history', r.status === 200
      && r.body.days === 7 && Array.isArray(r.body.summary) && Array.isArray(r.body.flapping), JSON.stringify(r.body));
    r = await admin('/api/monitoring/kitifi/reconcile', { method: 'POST', body: JSON.stringify({ apply: false }) });
    check('Kitifi identity reconciliation previews without mutating', r.status === 200 && r.body.apply === false
      && Array.isArray(r.body.register_links) && Array.isArray(r.body.duplicate_devices), JSON.stringify(r.body));

    // The operator needs one safe close action for record-only grid-power incidents. It must
    // close the linked ticket and outage together, but refuse a real infrastructure outage.
    const outageDb = new DatabaseSync(path.join(tmp, 'test.db'));
    const powerTicketId = Number(outageDb.prepare(`INSERT INTO tickets
      (ticket_no,subject,description,type,category,priority,status,source,target_type)
      VALUES (?,?,?,?,?,?,?,?,?)`).run('TK-POWER-TEST','GRID POWER OUTAGE — test clients offline','Power test','technical','no_connection','normal','new','auto-outage','infra').lastInsertRowid);
    const powerEventId = Number(outageDb.prepare(`INSERT INTO network_events
      (kind,target,detail,client_count,severity,status,ticket_id) VALUES ('mass_outage','Test area','Power test',1,'info','open',?)`).run(powerTicketId).lastInsertRowid);
    outageDb.prepare('UPDATE clients SET outage_event_id=? WHERE id=1').run(powerEventId);
    const infraTicketId = Number(outageDb.prepare(`INSERT INTO tickets
      (ticket_no,subject,description,type,category,priority,status,source,target_type)
      VALUES (?,?,?,?,?,?,?,?,?)`).run('TK-INFRA-TEST','MASS OUTAGE — test clients offline','Infra test','technical','no_connection','urgent','new','auto-outage','infra').lastInsertRowid);
    const infraEventId = Number(outageDb.prepare(`INSERT INTO network_events
      (kind,target,detail,client_count,severity,status,ticket_id) VALUES ('mass_outage','Test infra','Infra test',1,'urgent','open',?)`).run(infraTicketId).lastInsertRowid);
    outageDb.close();

    r = await admin('/api/monitoring/status');
    const powerStatus = r.body.open_events.find(e => e.id === powerEventId);
    check('monitoring identifies a linked grid-power ticket for the close button', powerStatus && powerStatus.is_power === 1 && powerStatus.ticket_status === 'new');
    r = await admin('/api/monitoring/outages/' + powerEventId + '/close-ticket', { method: 'POST', body: '{}' });
    check('closing a power outage requires explicit restoration confirmation', r.status === 400);
    r = await admin('/api/monitoring/outages/' + infraEventId + '/close-ticket', { method: 'POST', body: JSON.stringify({ confirmed: true }) });
    check('power close action refuses an infrastructure outage', r.status === 409);
    r = await admin('/api/monitoring/outages/' + powerEventId + '/close-ticket', { method: 'POST', body: JSON.stringify({ confirmed: true, reason: 'Test power restored' }) });
    check('one action closes the power ticket and resolves its outage', r.status === 200 && r.body.outage_status === 'resolved' && r.body.ticket_id === powerTicketId);
    const outageCheckDb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
    const closedPowerTicket = outageCheckDb.prepare('SELECT status,resolution_code FROM tickets WHERE id=?').get(powerTicketId);
    const closedPowerEvent = outageCheckDb.prepare('SELECT status,resolved_at FROM network_events WHERE id=?').get(powerEventId);
    const releasedClient = outageCheckDb.prepare('SELECT outage_event_id FROM clients WHERE id=1').get();
    outageCheckDb.close();
    check('power close records resolution and releases affected clients', closedPowerTicket.status === 'completed'
      && closedPowerTicket.resolution_code === 'power_restored' && closedPowerEvent.status === 'resolved'
      && !!closedPowerEvent.resolved_at && releasedClient.outage_event_id == null);

    // Support staff work from ticket detail, so the same guarded close must be available there.
    const supportOutageDb = new DatabaseSync(path.join(tmp, 'test.db'));
    const supportPowerTicketId = Number(supportOutageDb.prepare(`INSERT INTO tickets
      (ticket_no,subject,description,type,category,priority,status,source,target_type)
      VALUES (?,?,?,?,?,?,?,?,?)`).run('TK-POWER-SUPPORT','GRID POWER OUTAGE — support close test','Power support test','technical','no_connection','normal','new','auto-outage','infra').lastInsertRowid);
    const supportPowerEventId = Number(supportOutageDb.prepare(`INSERT INTO network_events
      (kind,target,detail,client_count,severity,status,ticket_id) VALUES ('mass_outage','Support test area','Power support test',1,'info','open',?)`).run(supportPowerTicketId).lastInsertRowid);
    supportOutageDb.prepare('UPDATE clients SET outage_event_id=? WHERE id=1').run(supportPowerEventId);
    supportOutageDb.close();
    r = await admin('/api/tickets/' + supportPowerTicketId + '/close-power-outage', { method: 'POST', body: '{}' });
    check('support power close requires restoration confirmation', r.status === 400);
    r = await admin('/api/tickets/' + infraTicketId + '/close-power-outage', { method: 'POST', body: JSON.stringify({ confirmed: true }) });
    check('support power close refuses an infrastructure outage', r.status === 409);
    r = await admin('/api/tickets/' + supportPowerTicketId + '/close-power-outage', { method: 'POST', body: JSON.stringify({ confirmed: true, reason: 'Support verified power restored' }) });
    check('support close completes the grid-power ticket and linked outage', r.status === 200 && r.body.ticket_status === 'completed'
      && r.body.outage_status === 'resolved' && r.body.affected_released === 1, JSON.stringify(r.body));
    const supportCloseDb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
    const supportClosedTicket = supportCloseDb.prepare('SELECT status,resolution_code,resolution FROM tickets WHERE id=?').get(supportPowerTicketId);
    const supportClosedEvent = supportCloseDb.prepare('SELECT status FROM network_events WHERE id=?').get(supportPowerEventId);
    supportCloseDb.close();
    check('support power close stores the restoration evidence', supportClosedTicket.status === 'completed'
      && supportClosedTicket.resolution_code === 'power_restored' && /Support verified/.test(supportClosedTicket.resolution||'')
      && supportClosedEvent.status === 'resolved', JSON.stringify({ supportClosedTicket, supportClosedEvent }));

    const batchDb = new DatabaseSync(path.join(tmp, 'test.db'));
    const batchPairs = [];
    for (let i = 1; i <= 2; i++) {
      const ticketId = Number(batchDb.prepare(`INSERT INTO tickets
        (ticket_no,subject,description,type,category,priority,status,source,target_type)
        VALUES (?,?,?,?,?,?,?,?,?)`).run('TK-POWER-BATCH-'+i,'GRID POWER OUTAGE — batch area '+i,'Batch power test','technical','no_connection','normal','new','auto-outage','infra').lastInsertRowid);
      const eventId = Number(batchDb.prepare(`INSERT INTO network_events
        (kind,target,detail,client_count,severity,status,ticket_id) VALUES ('mass_outage',?,'Batch power test',1,'info','open',?)`).run('Batch area '+i,ticketId).lastInsertRowid);
      batchPairs.push({ ticketId, eventId });
    }
    batchDb.close();
    r = await admin('/api/tickets/close-power-outages', { method: 'POST', body: '{}' });
    check('batch power close previews only eligible grid-power tickets', r.status === 200 && r.body.preview === true
      && r.body.eligible === 2 && r.body.tickets.every(x => /^GRID POWER OUTAGE/.test(x.subject)), JSON.stringify(r.body));
    r = await admin('/api/tickets/close-power-outages', { method: 'POST', body: JSON.stringify({ confirmed: true }) });
    check('batch power close requires one restoration note', r.status === 400);
    r = await admin('/api/tickets/close-power-outages', { method: 'POST', body: JSON.stringify({ confirmed: true, reason: 'Batch verified power restored' }) });
    check('batch button closes every eligible power outage atomically', r.status === 200 && r.body.closed === 2
      && r.body.ticket_ids.length === 2 && r.body.outage_ids.length === 2, JSON.stringify(r.body));
    const batchCheckDb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
    const batchClosed = batchPairs.every(x => batchCheckDb.prepare("SELECT 1 FROM tickets WHERE id=? AND status='completed' AND resolution_code='power_restored'").get(x.ticketId)
      && batchCheckDb.prepare("SELECT 1 FROM network_events WHERE id=? AND status='resolved'").get(x.eventId));
    const infraStillOpen = batchCheckDb.prepare("SELECT 1 FROM tickets WHERE id=? AND status='new'").get(infraTicketId)
      && batchCheckDb.prepare("SELECT 1 FROM network_events WHERE id=? AND status='open'").get(infraEventId);
    batchCheckDb.close();
    check('batch power close leaves infrastructure outages untouched', batchClosed && !!infraStillOpen);

    // Automatic cleanup closes every recovered system Grid ticket, including one a staff
    // member touched, but leaves unresolved Grid events and non-system tickets alone.
    const autoDb = new DatabaseSync(path.join(tmp, 'test.db'));
    const insertAutoTicket = autoDb.prepare(`INSERT INTO tickets
      (ticket_no,subject,description,type,category,priority,status,source,target_type,taken_by)
      VALUES (?,?,?,?,?,?,?,?,?,?)`);
    const recoveredAutoTicket = Number(insertAutoTicket.run('TK-POWER-AUTO-1','GRID POWER OUTAGE — recovered touched area','Recovered','technical','no_connection','normal','ongoing','auto-outage','infra','dispatcher').lastInsertRowid);
    const unresolvedAutoTicket = Number(insertAutoTicket.run('TK-POWER-AUTO-2','GRID POWER OUTAGE — still offline','Still offline','technical','no_connection','normal','new','auto-outage','infra',null).lastInsertRowid);
    const manualGridTicket = Number(insertAutoTicket.run('TK-POWER-MANUAL','GRID POWER OUTAGE — manual ticket','Manual','technical','no_connection','normal','new','staff','infra',null).lastInsertRowid);
    autoDb.prepare("INSERT INTO network_events (kind,target,detail,client_count,severity,status,ticket_id,resolved_at) VALUES ('mass_outage','Recovered auto','Recovered',2,'info','resolved',?,datetime('now','localtime'))").run(recoveredAutoTicket);
    autoDb.prepare("INSERT INTO network_events (kind,target,detail,client_count,severity,status,ticket_id) VALUES ('mass_outage','Unresolved auto','Down',2,'info','open',?)").run(unresolvedAutoTicket);
    autoDb.prepare("INSERT INTO network_events (kind,target,detail,client_count,severity,status,ticket_id,resolved_at) VALUES ('mass_outage','Manual grid','Recovered',2,'info','resolved',?,datetime('now','localtime'))").run(manualGridTicket);
    autoDb.close();
    r = await admin('/api/scheduler/run/Auto-close%20Grid%20Power%20Tickets', { method: 'POST', body: '{}' });
    check('automatic Grid Power cleanup job can be run and audited', r.status === 200 && /1 recovered Grid Power ticket/.test(r.body.result), JSON.stringify(r.body));
    const autoCheckDb = new DatabaseSync(path.join(tmp, 'test.db'), { readOnly: true });
    const recoveredAuto = autoCheckDb.prepare('SELECT status,resolution_code FROM tickets WHERE id=?').get(recoveredAutoTicket);
    const unresolvedAuto = autoCheckDb.prepare('SELECT status FROM tickets WHERE id=?').get(unresolvedAutoTicket);
    const manualGrid = autoCheckDb.prepare('SELECT status FROM tickets WHERE id=?').get(manualGridTicket);
    const autoTimeline = autoCheckDb.prepare("SELECT 1 FROM ticket_updates WHERE ticket_id=? AND message LIKE 'Automatically closed by the recovered Grid Power cleanup job%'").get(recoveredAutoTicket);
    autoCheckDb.close();
    check('auto-close closes touched recovered Grid tickets with evidence', recoveredAuto.status === 'completed'
      && recoveredAuto.resolution_code === 'power_restored' && !!autoTimeline, JSON.stringify(recoveredAuto));
    check('auto-close leaves unresolved and manually-created Grid tickets open', unresolvedAuto.status === 'new' && manualGrid.status === 'new');

    r = await admin('/api/monitoring/devices', { method: 'POST', body: JSON.stringify({ name: 'TestOLT', ip: '192.0.2.50', type: 'olt', area: 'ZoneX' }) });
    check('a monitored device can be added', r.status === 200 && r.body.id, JSON.stringify(r.body));
    const devId = r.body.id;
    r = await admin('/api/monitoring/devices', { method: 'POST', body: JSON.stringify({ name: 'NoIP' }) });
    check('device without an IP is rejected', r.status === 400);
    r = await admin('/api/monitoring/devices');
    check('the device appears in the list', Array.isArray(r.body) && r.body.some(d => d.id === devId));
    r = await admin('/api/monitoring/devices/' + devId, { method: 'PUT', body: JSON.stringify({ name: 'TestOLT2', ip: '192.0.2.51', type: 'olt' }) });
    check('a device can be edited', r.status === 200);
    r = await admin('/api/monitoring/config', { method: 'PUT', body: JSON.stringify({ monitor_mass_threshold: 12, monitor_spike_minutes: 20, monitor_device_recoveries: 3 }) });
    check('monitor thresholds and recovery hysteresis are configurable', r.status === 200 && r.body.config.mass_threshold === 12
      && r.body.config.spike_minutes === 20 && r.body.config.device_recoveries === 3, JSON.stringify(r.body.config));
    r = await admin('/api/monitoring/config', { method: 'PUT', body: JSON.stringify({ monitor_watchdog_url: 'file:///not-allowed', monitor_watchdog_enabled: true }) });
    check('external watchdog rejects non-HTTP destinations', r.status === 400);
    r = await admin('/api/monitoring/devices/' + devId + '/maintenance', { method: 'PUT', body: JSON.stringify({ minutes: 60, note: 'x' }) });
    check('planned maintenance requires an auditable reason', r.status === 400);
    r = await admin('/api/monitoring/devices/' + devId + '/maintenance', { method: 'PUT', body: JSON.stringify({ minutes: 60, note: 'Test maintenance' }) });
    check('planned maintenance suppresses alerting for a bounded window', r.status === 200 && r.body.active === true && !!r.body.maintenance_until, JSON.stringify(r.body));
    r = await admin('/api/monitoring/devices/' + devId + '/history');
    check('device runbook history returns transitions and incidents', r.status === 200 && r.body.device.id === devId
      && Array.isArray(r.body.transitions) && Array.isArray(r.body.events), JSON.stringify(r.body));
    r = await admin('/api/monitoring/devices/' + devId + '/maintenance', { method: 'PUT', body: JSON.stringify({ minutes: 0 }) });
    check('planned maintenance can be ended and state reconfirmed', r.status === 200 && r.body.active === false);
    r = await admin('/api/monitoring/devices/import', { method: 'POST', body: JSON.stringify({ text: 'Vendo-A 10.9.0.1\nVendo-B, 10.9.0.2, ZoneY\nNoIpLine here\nVendo-A-again 10.9.0.1', type: 'vendo' }) });
    check('sync import parses name+IP, upserts, skips no-IP', r.status === 200 && r.body.added === 2 && r.body.no_ip === 1, JSON.stringify(r.body));
    r = await admin('/api/monitoring/devices');
    check('imported vendo devices appear', Array.isArray(r.body) && r.body.some(d => d.ip === '10.9.0.2' && d.type === 'vendo' && d.area === 'ZoneY'));
    // re-sync with a changed name + one dropped device → update + missing detection
    r = await admin('/api/monitoring/devices/import', { method: 'POST', body: JSON.stringify({ text: 'Vendo-A-RENAMED 10.9.0.1', type: 'vendo' }) });
    check('re-sync updates a changed name and flags the missing device', r.status === 200 && r.body.updated === 1 && r.body.missing_count === 1 && r.body.missing[0].ip === '10.9.0.2', JSON.stringify(r.body));
    const devList = await admin('/api/monitoring/devices');
    for (const d of (devList.body || []).filter(x => /^10\.9\.0\./.test(x.ip))) await admin('/api/monitoring/devices/' + d.id, { method: 'DELETE' });
    r = await admin('/api/monitoring/devices/' + devId, { method: 'DELETE' });
    check('a device can be deleted', r.status === 200);

    // ── Walled-garden captive redirect ────────────────────────────────────
    // These lock in the hard-won behaviour: a captured client (foreign Host) is bounced to
    // /pay on PORT 80 (browsers refuse a captive redirect to a non-standard port); an OS
    // connectivity probe is bounced too (fires the popup); the portal IP and LAN hosts are
    // served normally (no redirect loop). Set the portal IP first — the save must invalidate
    // the captive cache or none of this takes effect without a restart.
    console.log('\nWalled-garden captive redirect:');
    await admin('/api/portal/admin/config', { method: 'PUT', body: JSON.stringify({ portal_ip: '10.9.9.9' }) });
    // Raw http.request so we can set a custom Host header — fetch/undici forces Host to the
    // connection host, which the captive check would read as a LAN IP and never redirect.
    const rawGet = (pathname, hostHeader, accept) => new Promise((resolve) => {
      const rq = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method: 'GET',
        headers: { Host: hostHeader, Accept: accept || '*/*' } }, rs => {
        let body = ''; rs.on('data', d => body += d); rs.on('end', () => resolve({ status: rs.statusCode, location: rs.headers.location || '', body }));
      });
      rq.on('error', () => resolve({ status: 0, location: '', body: '' })); rq.end();
    });
    let c1 = await rawGet('/', 'example.com', 'text/html');
    check('captured browser client is 302-redirected', c1.status === 302, 'status ' + c1.status);
    check('redirect targets the portal /pay on port 80 (not the app port)', c1.location === 'http://10.9.9.9/pay', c1.location);
    let probe = await rawGet('/generate_204', 'connectivitycheck.gstatic.com', '*/*');
    check('OS captive probe is redirected (fires the popup)', probe.status === 302 && /\/pay$/.test(probe.location), probe.status + ' ' + probe.location);
    probe = await rawGet('/generate204', 'connectivitycheck.gstatic.com', '*/*');
    check('Android generate204 variant is redirected', probe.status === 302 && /\/pay$/.test(probe.location), probe.status + ' ' + probe.location);
    probe = await rawGet('/generate_204_2647c1ea-c655-4ffa-a727-c41a51636829', 'connectivitycheck.gstatic.com', '*/*');
    check('vendor-suffixed Android probe is redirected', probe.status === 302 && /\/pay$/.test(probe.location), probe.status + ' ' + probe.location);
    probe = await rawGet('/check_network', 'connectivitycheck.gstatic.com', '*/*');
    check('embedded check_network variant is redirected', probe.status === 302 && /\/pay$/.test(probe.location), probe.status + ' ' + probe.location);
    check('Router Apply aligns case-variant non-payment profiles with the captive address list',
      /matchingProfiles[\s\S]{0,900}legacy profile/.test(portalPaySource)
      && /String\(p\.name \|\| ''\)\.toLowerCase\(\) === prof\.toLowerCase\(\)/.test(portalPaySource)
      && /aliasParams = \{ 'rate-limit': rate, 'address-list': list \}/.test(portalPaySource));
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const enforceSource = serverSource.slice(serverSource.indexOf('async function jobEnforce()'), serverSource.indexOf('async function jobSync()'));
    check('non-payment enforcement repairs RouterOS profile drift without disconnecting healthy sessions',
      /c\.status IN \('active','non-payment'\)/.test(enforceSource)
      && /c\.status='non-payment'/.test(enforceSource)
      && /const routerDrifted = secret\.profile !== npProf \|\| secret\.disabled === 'true'/.test(enforceSource)
      && /if \(routerDrifted\)[\s\S]{0,500}ppp\/active\/remove/.test(enforceSource)
      && /else verified\+\+/.test(enforceSource));
    const smsSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sms.js'), 'utf8');
    check('non-payment enforcement has a one-per-invoice direct SMS portal fallback',
      /queueNonPaymentPortalNotice\(c\.id\)/.test(enforceSource)
      && /function queueNonPaymentPortalNotice\(clientId\)/.test(smsSource)
      && /key: `nonpayment:\$\{client\.id\}:\$\{invoices\[0\]\.id\}`/.test(smsSource)
      && /portal \+ '#' \+ encodeURIComponent\(account\)/.test(smsSource)
      && /category: 'billing_overdue'/.test(smsSource));
    let c2 = await rawGet('/', '10.9.9.9', 'text/html');
    check('the portal IP itself is NOT redirected (no loop)', c2.status !== 302 || !/\/pay/.test(c2.location), c2.status + ' ' + c2.location);
    let c3 = await rawGet('/', '192.168.1.1', 'text/html');
    check('a LAN host is NOT captured', c3.status !== 302 || !/\/pay/.test(c3.location), c3.status + ' ' + c3.location);
    let payPage = await rawGet('/pay', '10.9.9.9', 'text/html');
    check('the /pay portal page serves 200 (self-contained, no external fonts)', payPage.status === 200, 'status ' + payPage.status);
    check('pay.html has no render-blocking external CDN link', !/https?:\/\/fonts\.googleapis/.test(payPage.body));
    const guidePage = await rawGet('/how-to-pay', '10.9.9.9', 'text/html');
    check('the direct how-to-pay guide is publicly available inside the system',
      guidePage.status === 200 && /HOW TO PAY ONLINE/.test(guidePage.body));

    // ── Self-Improve v2: advisory scans + approval-gated safe repair ──────
    console.log('\nSelf-Improve safety:');
    r = await admin('/api/improve/settings');
    check('Self-Improve starts detect-only on a fresh install', r.status === 200 && r.body.enabled === false, JSON.stringify(r.body));
    r = await admin('/api/improve/settings', { method: 'POST', body: JSON.stringify({ enabled: 'true' }) });
    check('Self-Improve rejects non-boolean safety settings', r.status === 400);
    const improveHistory0 = await admin('/api/improve/history');
    await admin('/api/improve/report');
    await admin('/api/improve/report');
    const improveHistory1 = await admin('/api/improve/history');
    check('read-only report refreshes do not write run history', improveHistory1.status === 200 && improveHistory1.body.length === improveHistory0.body.length);
    r = await support('/api/improve/report');
    check('Self-Improve remains administrator-only', r.status === 403);

    // Deliberately inject the stale invariant the remedy is meant to repair. Normal payroll
    // endpoints prevent it at source, so integration setup uses the throwaway SQLite DB.
    const improveDb = new DatabaseSync(path.join(tmp, 'test.db'));
    const improveEmployee = improveDb.prepare("INSERT INTO employees (name,status,on_duty,is_technician) VALUES ('T Improve Ghost','inactive',1,1)").run().lastInsertRowid;
    improveDb.prepare("INSERT INTO leave_requests (employee_id,leave_type,start_date,end_date,days,status,created_at) VALUES (?,'vacation',date('now'),date('now'),1,'pending',datetime('now','-3 days'))").run(improveEmployee);
    improveDb.prepare("INSERT INTO purchase_requests (pr_no,status,requested_by,created_at) VALUES ('PR-IMPROVE-TEST','pending','admin',datetime('now','-8 days'))").run();
    improveDb.prepare("INSERT INTO pos_shifts (cashier,opening_cash,status,opened_at) VALUES ('admin',100,'open',datetime('now','-17 hours'))").run();
    improveDb.prepare("INSERT INTO ops_health (component,status,message,consecutive_failures,last_error_at) VALUES ('improve-test','error','simulated dependency failure',3,datetime('now'))").run();
    improveDb.close();
    r = await admin('/api/improve/report');
    const ghostFinding = (r.body.findings || []).find(f => f.key === 'ghost_on_duty');
    check('scan detects a repairable stale duty invariant', r.status === 200 && ghostFinding && ghostFinding.autofix === true && r.body.confidence === 'healthy', JSON.stringify(r.body.detector_errors));
    check('scan adds a bounded risk score and guided playbook', typeof r.body.risk.score === 'number' && r.body.risk.score >= 0 && r.body.risk.score <= 100
      && ghostFinding.playbook && ghostFinding.playbook.steps.length >= 3 && ghostFinding.playbook.success_metric);
    const improveKeys = new Set((r.body.findings || []).map(f => f.key));
    check('cross-module study detects procurement, payroll, POS, and platform risks', ['stale_purchase_requests','pending_leave_review','stale_pos_shift','ops_repeated_failure'].every(k => improveKeys.has(k)), JSON.stringify([...improveKeys]));
    check('module coverage distinguishes healthy, watch, critical, and degraded areas', r.body.coverage && r.body.coverage.summary.total >= 18
      && r.body.coverage.summary.detectors >= 40 && r.body.coverage.modules.some(m => m.key === 'procurement' && m.finding_count >= 1)
      && r.body.coverage.modules.every(m => m.detector_count >= 1), JSON.stringify(r.body.coverage));
    check('recommendations are ranked with module, urgency, effort, and measurable outcome', Array.isArray(r.body.recommendations)
      && r.body.recommendations.length === r.body.findings.length && r.body.recommendations[0].rank === 1
      && r.body.recommendations.every(x => x.module && typeof x.score === 'number' && x.why_now && x.success_metric));
    check('first comparison identifies itself as a baseline', r.body.changes && r.body.changes.baseline === true);

    r = await admin('/api/improve/findings/ghost_on_duty/state', { method: 'PUT', body: JSON.stringify({ status: 'acknowledged' }) });
    check('a finding can be acknowledged', r.status === 200 && r.body.state.status === 'acknowledged');
    r = await admin('/api/improve/report');
    check('finding acknowledgement is visible in later scans', (r.body.findings || []).some(f => f.key === 'ghost_on_duty' && f.state.status === 'acknowledged'));
    await admin('/api/improve/findings/ghost_on_duty/state', { method: 'PUT', body: JSON.stringify({ status: 'muted', mute_hours: 24 }) });
    r = await admin('/api/improve/preview', { method: 'POST', body: '{}' });
    check('muted findings are excluded from fix previews', r.status === 200 && !(r.body.eligible_fixes || []).some(f => f.key === 'ghost_on_duty'));
    await admin('/api/improve/findings/ghost_on_duty/state', { method: 'PUT', body: JSON.stringify({ status: 'open' }) });

    r = await admin('/api/improve/plans', { method: 'POST', body: JSON.stringify({ finding_key: 'ghost_on_duty', owner: 'admin', due_at: 'not-a-date' }) });
    check('improvement plans reject invalid due dates', r.status === 400);
    r = await admin('/api/improve/plans', { method: 'POST', body: JSON.stringify({ finding_key: 'ghost_on_duty', owner: 'admin', due_at: '2099-01-01', notes: 'Remove the stale roster state and verify it stays clear.' }) });
    const improvePlanId = r.body.id;
    check('an active finding can become an assigned measurable plan', r.status === 201 && improvePlanId && r.body.owner === 'admin'
      && r.body.baseline && r.body.expected_outcome, JSON.stringify(r.body));
    r = await admin('/api/improve/plans', { method: 'POST', body: JSON.stringify({ finding_key: 'ghost_on_duty' }) });
    check('duplicate active plans for one finding are refused', r.status === 409);
    r = await support('/api/improve/plans');
    check('improvement plans remain administrator-only', r.status === 403);
    r = await admin('/api/improve/plans/' + improvePlanId, { method: 'PATCH', body: JSON.stringify({ owner: 'nobody-here' }) });
    check('a plan owner must be a current staff user', r.status === 400);
    r = await admin('/api/improve/plans/' + improvePlanId, { method: 'PATCH', body: JSON.stringify({ status: 'in_progress', priority: 'high', owner: 'admin', notes: 'Operator is reviewing the stale state.' }) });
    check('plan status, priority, owner, and notes are auditable', r.status === 200 && r.body.status === 'in_progress' && r.body.priority === 'high');
    r = await admin('/api/improve/plans/' + improvePlanId, { method: 'PATCH', body: JSON.stringify({ status: 'done' }) });
    check('a plan cannot be declared done without outcome verification', r.status === 409);
    r = await admin('/api/improve/plans/' + improvePlanId + '/verify', { method: 'POST', body: JSON.stringify({ confirm: true }) });
    check('verification records that an unresolved finding is still active', r.status === 200 && r.body.verified === false && r.body.plan.verification.count >= 1);
    r = await admin('/api/improve/plans/' + improvePlanId + '/events');
    check('plan timeline records creation, changes, and failed verification', r.status === 200 && r.body.some(e => e.event_type === 'created')
      && r.body.some(e => e.event_type === 'verification_failed'));
    r = await admin('/api/improve/overview');
    check('improvement overview exposes plan KPIs, owners, activity, and trend', r.status === 200 && r.body.summary.active >= 1
      && Array.isArray(r.body.owners) && r.body.owners.some(u => u.username === 'admin') && Array.isArray(r.body.activity) && Array.isArray(r.body.trend));

    r = await admin('/api/improve/preview', { method: 'POST', body: '{}' });
    const improvePreview = r.body;
    check('safe-fix preview is expiring, one-use, and initially non-mutating', r.status === 200 && improvePreview.preview_id
      && (improvePreview.eligible_fixes || []).some(f => f.key === 'ghost_on_duty'));
    const beforeApproval = await admin('/api/improve/report');
    check('preview did not apply the repair', beforeApproval.body.metrics.ghosts >= 1);
    await admin('/api/improve/settings', { method: 'POST', body: JSON.stringify({ enabled: true }) });
    r = await admin('/api/scheduler/run/Self-Improve%20%28Support%29', { method: 'POST', body: '{}' });
    const afterSchedulerButton = await admin('/api/improve/report');
    check('the Scheduler run button cannot bypass manual fix approval', r.status === 200 && afterSchedulerButton.body.metrics.ghosts >= 1);
    check('recorded runs establish change comparison and risk trend', afterSchedulerButton.body.changes.baseline === false
      && typeof afterSchedulerButton.body.risk.delta === 'number');
    r = await admin('/api/improve/run', { method: 'POST', body: JSON.stringify({ preview_id: improvePreview.preview_id, keys: ['ghost_on_duty'], confirm: 'yes' }) });
    check('manual repair rejects an inexact confirmation', r.status === 400);
    r = await admin('/api/improve/run', { method: 'POST', body: JSON.stringify({ preview_id: improvePreview.preview_id, keys: ['ghost_on_duty'], confirm: 'APPLY_SAFE_FIXES' }) });
    check('approved preview applies only the selected safe repair', r.status === 200 && r.body.applied === true
      && (r.body.actions || []).some(a => a.key === 'ghost_on_duty' && a.fixed >= 1), JSON.stringify(r.body));
    r = await admin('/api/improve/run', { method: 'POST', body: JSON.stringify({ preview_id: improvePreview.preview_id, keys: ['ghost_on_duty'], confirm: 'APPLY_SAFE_FIXES' }) });
    check('a fix preview cannot be reused', r.status === 409);
    r = await admin('/api/improve/report');
    check('the approved remedy cleared the stale state', r.status === 200 && r.body.metrics.ghosts === 0);
    r = await admin('/api/improve/plans/' + improvePlanId + '/verify', { method: 'POST', body: JSON.stringify({ confirm: true }) });
    check('a healthy scan verifies the outcome and completes the plan', r.status === 200 && r.body.verified === true && r.body.plan.status === 'done'
      && r.body.plan.verification.verified === true, JSON.stringify(r.body));
    r = await admin('/api/improve/plans/' + improvePlanId, { method: 'PATCH', body: JSON.stringify({ status: 'open' }) });
    check('verified plans are immutable evidence', r.status === 409);
    r = await admin('/api/improve/export.csv');
    check('findings and plans can be exported as ranked cross-module CSV', r.status === 200);
    r = await admin('/api/improve/plans/' + improvePlanId, { method: 'DELETE', body: JSON.stringify({ reason: 'Test plan verified and retained in its event history.' }) });
    check('verified plans can be archived with a reason', r.status === 200 && r.body.ok === true);
    r = await admin('/api/improve/history');
    const improveRun = (r.body || [])[0] || {};
    check('run history captures trigger, actor, result, duration, and actions', r.status === 200 && improveRun.trigger === 'manual'
      && improveRun.actor === 'admin' && improveRun.success === true && typeof improveRun.duration_ms === 'number'
      && Array.isArray(improveRun.actions));
    await admin('/api/improve/settings', { method: 'POST', body: JSON.stringify({ enabled: false }) });

    console.log('\nBulk billing settings:');
    {
      const billingDb = new DatabaseSync(path.join(tmp, 'test.db'));
      billingDb.prepare('UPDATE clients SET due_day=?, next_due_date=?, intro_free_until=? WHERE id=?')
        .run(9, '2027-01-09', '2027-01-09', freeMonthClientId);
      billingDb.close();
    }
    r = await admin('/api/clients/set-billing', {
      method: 'POST', body: JSON.stringify({ due_day: 28, grace_days: 10 }),
    });
    check('bulk billing update succeeds and reports preserved billing months', r.status === 200
      && r.body.ok === true && r.body.due_day === 28 && r.body.grace_days === 10
      && r.body.billing_months_preserved === true && r.body.clients_updated > 0, JSON.stringify(r.body));
    {
      const billingDb = new DatabaseSync(path.join(tmp, 'test.db'));
      const aligned = billingDb.prepare('SELECT due_day,next_due_date,intro_free_until FROM clients WHERE id=?').get(freeMonthClientId);
      const grace = billingDb.prepare("SELECT value FROM settings WHERE key='billing_grace_days'").get();
      const remaining = billingDb.prepare('SELECT COUNT(*) count FROM clients WHERE merged_into_id IS NULL AND due_day!=28').get();
      billingDb.close();
      check('bulk due day keeps paid-ahead and free-month schedules in their original month', aligned?.due_day === 28
        && aligned?.next_due_date === '2027-01-28' && aligned?.intro_free_until === '2027-01-28');
      check('bulk billing applies day 28 to every current client and saves 10-day grace', remaining?.count === 0 && grace?.value === '10');
    }

    console.log('\nRestore safety & operations:');
    r = await admin('/api/backup/restore', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: JSON.stringify({ app: 'MikroTik Billing', version: '1.1', tables: { injected: [] } }) });
    check('incomplete or unknown-table JSON restore is rejected before mutation', r.status === 400 && /missing|unknown/i.test(r.body.error || ''));
    const restoreSnapshot = await admin('/api/backup/download');
    check('complete JSON recovery snapshot can be generated', restoreSnapshot.status === 200
      && restoreSnapshot.body?.app === 'MikroTik Billing' && restoreSnapshot.body?.tables?.users?.length > 0);
    {
      const restoreDb = new DatabaseSync(path.join(tmp, 'test.db'));
      restoreDb.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)")
        .run('__restore_drill_marker', 'must-disappear');
      restoreDb.close();
    }
    r = await admin('/api/backup/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: JSON.stringify(restoreSnapshot.body),
    });
    check('complete JSON snapshot restores atomically', r.status === 200 && r.body?.ok === true
      && r.body?.restored?.tables > 0 && r.body?.restored?.records > 0,
      JSON.stringify(r.body));
    {
      const restoredDb = new DatabaseSync(path.join(tmp, 'test.db'));
      const marker = restoredDb.prepare("SELECT value FROM app_settings WHERE key = '__restore_drill_marker'").get();
      const fk = restoredDb.prepare('PRAGMA foreign_key_check').all();
      restoredDb.close();
      check('restore drill replaced post-snapshot data and preserved foreign keys', !marker && fk.length === 0,
        JSON.stringify({ marker, foreign_key_errors: fk.length }));
    }
    r = await admin('/api/backup/restore-db', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'not a sqlite database' });
    check('invalid SQLite restore is rejected instead of overwriting live DB', r.status === 400);
    r = await admin('/api/admin/system-status');
    check('system status exposes persistent operations health', r.status === 200 && Array.isArray(r.body.operations));

    // ── API 404 shape ─────────────────────────────────────────────────────
    console.log('\nAPI:');
    r = await admin('/api/__no_such_route__');
    check('unknown /api path returns JSON 404, not HTML', r.status === 404 && r.body && /No such endpoint/.test(r.body.error || ''));
    r = await support('/api/__no_such_route__');
    check('non-admin unknown API module fails closed', r.status === 403);
    {
      const missingPage = await fetch(BASE + '/definitely-not-a-real-page');
      const missingHtml = await missingPage.text();
      check('unknown browser path returns the branded noindex 404 page',
        missingPage.status === 404 && /Page not found/.test(missingHtml) && /noindex/.test(missingHtml));
    }
  } catch (e) {
    failed++;
    failures.push('FATAL: ' + e.message);
    console.error('\nFATAL:', e.message);
    if (serverLog) console.error('--- server log ---\n' + serverLog.slice(-2000));
  } finally {
    proc.kill();
    paymongoMock.server.close();
    smsGatewayMock.server.close();
    routerMock.server.close();
    kitifiMock.server.close();
    if (typeof smsGatewayMock.server.closeAllConnections === 'function') smsGatewayMock.server.closeAllConnections();
    if (typeof routerMock.server.closeAllConnections === 'function') routerMock.server.closeAllConnections();
    if (typeof kitifiMock.server.closeAllConnections === 'function') kitifiMock.server.closeAllConnections();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failures.length) { console.log('Failures:'); failures.forEach(f => console.log('  - ' + f)); }
  process.exit(failed ? 1 : 0);
}

main();
