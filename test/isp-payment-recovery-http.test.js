'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const {spawn} = require('node:child_process');
const {randomUUID, randomBytes, createHmac} = require('node:crypto');

// ISP_TEST_ROOT supports reviewing this candidate outside the repository.
const ROOT = process.env.ISP_TEST_ROOT ? path.resolve(process.env.ISP_TEST_ROOT) : path.resolve(__dirname, '..');
const load = name => require(path.join(ROOT, 'tools', name));
const DAY = 86400000;

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function portClosed(port) {
  return new Promise(resolve => {
    const socket = net.createConnection({host: '127.0.0.1', port});
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', error => resolve(error.code === 'ECONNREFUSED'));
    socket.setTimeout(1000, () => { socket.destroy(); resolve(false); });
  });
}

const NETWORK_GUARD = String.raw`
'use strict';
const fs = require('node:fs');
function check(value) {
  let url;
  try {
    url = value instanceof URL ? value : new URL(typeof value === 'string' ? value : value?.url || 'http://' + (value?.hostname || value?.host || 'localhost'));
  } catch { throw Error('QA_UNKNOWN_NETWORK_DESTINATION'); }
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) {
    fs.appendFileSync(process.env.QA_NETWORK_GUARD_LOG, 'external_request_blocked\n');
    throw Error('QA_EXTERNAL_NETWORK_BLOCKED');
  }
}
const originalFetch = global.fetch;
global.fetch = (value, options) => {
  if (String(value) === 'https://api.paymongo.com/v2/checkout_sessions' && options?.method === 'POST') {
    const fixture = JSON.parse(fs.readFileSync(process.env.QA_CHECKOUT_FIXTURE, 'utf8'));
    const attributes = JSON.parse(options.body).data.attributes;
    if (attributes.line_items[0].amount !== fixture.amount || !/^ISP-[a-f0-9-]{36}$/.test(attributes.reference_number)) throw Error('QA_CHECKOUT_MISMATCH');
    fs.appendFileSync(process.env.QA_CHECKOUT_CALLS, 'mocked_checkout\n');
    return Promise.resolve(new Response(JSON.stringify({data: {id: 'cs_' + fixture.tag, attributes: {livemode: false, reference_number: attributes.reference_number, checkout_url: 'https://checkout.paymongo.com/' + fixture.tag}}}), {status: 200}));
  }
  check(value); return originalFetch(value, options);
};
for (const module of ['node:http', 'node:https']) {
  const client = require(module), request = client.request, get = client.get;
  client.request = function(value, ...args) { check(value); return request.call(this, value, ...args); };
  client.get = function(value, ...args) { check(value); return get.call(this, value, ...args); };
}
`;

test('isolated customer HTTP recovery waits for fresh native evidence after verified prepaid and postpaid online funds', {
  skip: !process.env.TEST_DATABASE_URL,
  timeout: 90000
}, async t => {
  const schema = 'payment_http_' + randomBytes(6).toString('hex');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'isp-payment-recovery-http-'));
  const guardFile = path.join(directory, 'network-guard.cjs');
  const guardLog = path.join(directory, 'network-guard.log');
  const checkoutFixture=path.join(directory,'checkout-fixture.json'),checkoutCalls=path.join(directory,'checkout-calls.log');
  const envKeys = ['DATABASE_URL', 'PG_SCHEMA', 'CUSTOMER_PORTAL_PORT', 'ISP_CENTRAL_URL', 'ISP_GATEWAY_TOKEN', 'ISP_GATEWAY_ID', 'ISP_CENTRAL_ID'];
  const priorEnvironment = new Map(envKeys.map(key => [key, process.env[key]]));
  let db, child, base, stdout = '', stderr = '', providerCalls = 0, cleanupPromise;
  t.after(cleanup);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.PG_SCHEMA = schema;
  process.env.CUSTOMER_PORTAL_PORT = '3081';
  for (const key of envKeys.slice(3)) delete process.env[key];

  const {PostgresDatabase} = require(path.join(ROOT, 'postgres-db'));
  db = new PostgresDatabase();
  const subscribers = load('subscribers'), activation = load('isp-activation'), billing = load('isp-billing');
  const merchants = load('isp-branch-payments'), checkout = load('isp-checkout'), portal = load('isp-customer-portal');
  const adminPassword = 'Fictional-QA-Owner-Only-2026!';
  const customerPassword = 'Fictional-QA-Customer-Only-2026!';
  const privateBase = 'http://127.0.0.1:3081';

  async function cleanup() {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      let processExited = !child;
      try {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
          await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => { const timer = setTimeout(resolve, 7000); timer.unref(); })]);
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await new Promise(resolve => child.once('exit', resolve));
          }
        }
        processExited = !child || child.exitCode !== null || child.signalCode !== null;
        let pidAlive = false;
        if (child?.pid) try { process.kill(child.pid, 0); pidAlive = true; } catch {}
        const listenerClosed = await portClosed(3081);
        assert.match(schema, /^payment_http_[a-f0-9]{12}$/);
        if (db) await db.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
        t.diagnostic(JSON.stringify({cleanup: {pid: child?.pid, exitCode: child?.exitCode, signalCode: child?.signalCode, processExited, pidAlive, listenerClosed, uniqueSchemaDropped: Boolean(db)}}));
        assert.equal(processExited, true, 'owned application child exited');
        assert.equal(pidAlive, false, 'owned PID is no longer alive');
        if (child) assert.equal(listenerClosed, true, 'customer listener port closed');
      } finally {
        await db?.close();
        for (const [key, value] of priorEnvironment) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        const relative = path.relative(os.tmpdir(), directory);
        assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
        assert.ok(path.basename(directory).startsWith('isp-payment-recovery-http-'));
        fs.rmSync(directory, {recursive: true, force: true});
      }
    })();
    return cleanupPromise;
  }

  async function request(origin, url, {token, cookie, body, method = body ? 'POST' : 'GET', headers = {}, raw, status = 200} = {}) {
    assert.equal(new URL(origin).hostname, '127.0.0.1', 'test HTTP is loopback only');
    const options={
      method, redirect: 'manual', signal: AbortSignal.timeout(10000),
      headers: {...(token ? {authorization: 'Bearer ' + token} : {}), ...(cookie ? {cookie} : {}), ...(body ? {'content-type': 'application/json', origin} : {}), ...headers},
      body: raw || (body ? JSON.stringify(body) : undefined)
    };
    // Fetch intentionally replaces Host; use a real loopback proxy request for this case.
    const response = headers.host ? await new Promise((resolve,reject)=>{
      const req=require('node:http').request(origin+url,{method,headers:options.headers,signal:options.signal},res=>{
        const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode,headers:Object.fromEntries(Object.entries(res.headers).map(([key,value])=>[key,Array.isArray(value)?value.join(', '):value]))})));
      });req.on('error',reject);req.end(options.body);
    }) : await fetch(origin+url,options);
    const result = await response.json().catch(() => null);
    assert.equal(response.status, status, url + ' status ' + JSON.stringify(result));
    return {body: result, response};
  }

  // These rows stand in for the Linux worker. Real packet qualification has its own namespace test.
  async function runtime(accounts, {age = 0, badVersion = false} = {}) {
    const payload = {state: 'applied', payment_access: {state: 'applied'}, account_versions: accounts.map(account => ({id: account.id, version: badVersion ? 'stale-version' : subscribers.accountVersion(account), access_mode: load('subscriber-payment-access').mode(account)}))};
    await db.query('INSERT INTO subscriber_runtime(id,payload,sampled_at) VALUES(1,$1,$2) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,sampled_at=excluded.sampled_at', [JSON.stringify(payload), new Date(Date.now() - age).toISOString()]);
  }

  async function applyDesired(gateway, store, {ack = true} = {}) {
    await activation.receive(db, await activation.exportCommands(db, gateway, store), store);
    await activation.apply(db, store);
    const accounts = await db.all('SELECT * FROM subscriber_accounts');
    if (ack) {
      await runtime(accounts);
      await activation.apply(db, store);
      const acknowledgements = await activation.acknowledgements(db);
      await db.transaction(() => activation.acceptAcks(db, gateway, acknowledgements));
      await activation.acknowledgeLocal(db, acknowledgements.filter(item => item.state === 'applied').map(item => item.id));
    }
    return accounts;
  }

  try {
    assert.equal(await portClosed(3081), true, 'test requires a free dedicated customer listener port');
    fs.writeFileSync(guardFile, NETWORK_GUARD);
    fs.writeFileSync(guardLog, '');fs.writeFileSync(checkoutCalls,'');
    const port = await freePort();
    base = 'http://127.0.0.1:' + port;
    child = spawn(process.execPath, ['-r', guardFile, path.join(ROOT, 'server.js')], {
      cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, CUSTOMER_PORTAL_SECURE_COOKIES:'1', PORT: String(port), HOST: '127.0.0.1', DATA_DIR: directory, BACKUP_DIR: path.join(directory, 'backups'), ADMIN_USERNAME: 'qa-owner', ADMIN_PASSWORD: adminPassword, PROVISION_KEY: 'Fictional-Independent-Provision-Key-2026', DISABLE_SYSTEM_POWER: '1', NETWORK_SAFE_APPLY: '0', NETWORK_TELEMETRY_FILE: '-', QA_NETWORK_GUARD_LOG: guardLog,QA_CHECKOUT_FIXTURE:checkoutFixture,QA_CHECKOUT_CALLS:checkoutCalls}
    });
    child.stdout.on('data', bytes => { stdout += bytes; });
    child.stderr.on('data', bytes => { stderr += bytes; });
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => { clearInterval(poll); reject(Error('Isolated application startup timed out: ' + stderr)); }, 45000);
      const poll = setInterval(() => {
        if (stdout.includes('listening on')) { clearInterval(poll); clearTimeout(deadline); resolve(); }
      }, 100);
      child.once('error', error => { clearInterval(poll); clearTimeout(deadline); reject(error); });
      child.once('exit', code => { clearInterval(poll); clearTimeout(deadline); reject(Error('Isolated application exited ' + code + ': ' + stderr)); });
    });
    await db.initialize();
    const store = subscribers.secretStore(directory), gateway = await db.get('SELECT * FROM isp_gateways WHERE local_node'), branch = gateway.branch_id;
    const adminLogin = await request(base, '/api/admin/login', {body: {username: 'qa-owner', password: adminPassword}});
    const settingsBody = {request_id: randomUUID(), expected_revision: 0, enabled: true, portal_ipv4: '10.20.0.1', allowed_hosts: ['checkout.paymongo.com']};
    await request(base, '/api/admin/isp/payment-access-save?branch=' + branch, {token: adminLogin.body.token, body: settingsBody, status: 403});
    await db.query("UPDATE admin_users SET role='owner' WHERE username='qa-owner'");
    const owner = {id: (await db.get("SELECT id FROM admin_users WHERE username='qa-owner'")).id, username: 'qa-owner', role: 'owner'};
    const ownerLogin = await request(base, '/api/admin/login', {body: {username: 'qa-owner', password: adminPassword}}), token = ownerLogin.body.token;
    const saved = await request(base, '/api/admin/isp/payment-access-save?branch=' + branch, {token, body: settingsBody});
    assert.equal(saved.body.profile.enabled, true);
    assert.equal((await request(base, '/api/admin/isp/payment-access-save?branch=' + branch, {token, body: settingsBody})).body.replayed, true);
    await request(base, '/api/admin/isp/payment-access-save?branch=' + branch, {token, body: {...settingsBody, request_id: randomUUID()}, status: 409});

    for (const url of ['/admin', '/isp', '/api/admin/me', '/api/admin/isp/payment-access?branch=' + branch, '/api/gateway/identity', '/api/customer%2f..%2fadmin']) await request(privateBase, url, {token, status: 403});
    await request(privateBase, '/api/customer/summary', {token, status: 401});
    await request(privateBase, '/api/customer/summary', {method: 'DELETE', status: 403});
    assert.equal((await request(privateBase, '/api/customer/access-info')).body.customer_only, true);
    assert.equal((await fetch(privateBase + '/assets/portal-lite-logo.svg')).status, 200);

    await db.query('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [subscribers.KEY, JSON.stringify({...subscribers.defaults(), enabled: true, parent_interface: 'fixture0'})]);
    const customer = randomUUID(), prepaid = randomUUID();
    await db.query("INSERT INTO isp_customers(id,branch_id,name) VALUES($1,$2,'Independent fictional customer')", [customer, branch]);
    await portal.saveAccount(db, branch, {customer_id: customer, login: 'independent.customer', enabled: true, expected_revision: 0, password: customerPassword}, owner);

    async function service(id, mode, start) {
      await db.query("INSERT INTO isp_services(id,branch_id,customer_id,gateway_id,name,kind,monthly_centavos) VALUES($1,$2,$3,$4,$5,'pppoe',10000)", [id, branch, customer, gateway.id, 'Fictional ' + mode + ' fiber']);
      await billing.savePolicy(db, store, branch, {service_id: id, expected_config_revision: 0, enabled: true, access_kind: 'pppoe', username: 'qa-' + mode, password: 'Fictional-Subscriber-Only!', download_kbps: 10000, upload_kbps: 2000, billing_start: start, billing_mode: mode, payment_terms_days: 0, grace_days: 0, roaming: false, offline_seconds: 300}, owner.username);
      const result = await billing.reconcileService(db, store, id);
      assert.equal(result.desired.enabled, false);
      assert.equal(result.desired.access_mode, 'restricted');
      await applyDesired(gateway, store);
      assert.equal((await db.get('SELECT state FROM isp_services WHERE id=$1', [id])).state, 'suspended');
    }
    await service(prepaid, 'prepaid', billing.localDate(new Date()));
    const customerLogin = await request(privateBase, '/api/customer/login', {body: {login: 'independent.customer', password: customerPassword}});
    assert.ok(customerLogin.response.headers.get('set-cookie').includes('HttpOnly'));
    assert.ok(!customerLogin.response.headers.get('set-cookie').includes('; Secure'),'direct native HTTP remains usable with public HTTPS cookies configured');
    const proxyHeaders={host:'accounts.example.test',origin:'https://accounts.example.test','x-forwarded-proto':'https','x-forwarded-for':'203.0.113.42'};
    const proxyLogin=await request(privateBase,'/api/customer/login',{headers:proxyHeaders,body:{login:'independent.customer',password:customerPassword}});
    assert.ok(proxyLogin.response.headers.get('set-cookie').includes('; Secure'),'explicit loopback HTTPS terminator receives secure cookies');
    await request(privateBase,'/api/customer/login',{headers:{...proxyHeaders,'x-forwarded-proto':'http'},body:{login:'independent.customer',password:customerPassword},status:403});
    await request(base,'/api/customer/login',{headers:{origin:base,'x-forwarded-proto':'https'},body:{login:'independent.customer',password:customerPassword},status:403});
    const cookie = customerLogin.response.headers.get('set-cookie').split(';')[0];
    const summary = async () => (await request(privateBase, '/api/customer/summary', {cookie})).body;
    await request(privateBase, '/api/customer/logout', {cookie, body: {}, status: 403});
    let view = await summary();
    assert.equal(view.services.find(item => item.id === prepaid).access_mode, 'restricted');
    assert.equal(view.services.find(item => item.id === prepaid).paid_until, null);
    async function hiddenExpiredMode(id, key, date) {
      const command = await db.get('SELECT c.id,c.desired FROM isp_activation_commands c JOIN isp_service_policies p ON p.service_id=c.service_id AND p.revision=c.revision WHERE c.service_id=$1', [id]);
      const changed = structuredClone(command.desired);
      if (key === 'payment_access') changed.payment_access.valid_until = date; else changed.expires_at = date;
      try {
        await db.query('UPDATE isp_activation_commands SET desired=$1 WHERE id=$2', [JSON.stringify(changed), command.id]);
        assert.equal((await summary()).services.find(item => item.id === id).access_mode, null, 'expired or unbounded observed access is not advertised');
      } finally {
        await db.query('UPDATE isp_activation_commands SET desired=$1 WHERE id=$2', [JSON.stringify(command.desired), command.id]);
      }
    }
    await hiddenExpiredMode(prepaid, 'payment_access', new Date(Date.now() - 1000).toISOString());
    await hiddenExpiredMode(prepaid, 'payment_access', new Date(Date.now() + 4 * DAY).toISOString());

    const configured = await merchants.save(db, branch, {request_id: randomUUID(), scope: 'branch', expected_revision: 0, provider: 'paymongo', mode: 'test', enabled: true, merchant_reference: 'independent_qa', callback_base_url: 'https://billing.example.test', return_base_url: 'https://billing.example.test', callback_registered: true, credentials: {secret_key: 'sk_test_FICTIONALindependent123', webhook_secret: 'whsec_FICTIONALindependent123'}}, owner, store);
    const version = await merchants.version(db, configured.merchant.id, 1, store);

    async function settleOnline(id, mode) {
      const invoice = await db.get('SELECT i.* FROM isp_billing_periods b JOIN isp_invoices i ON i.id=b.invoice_id WHERE b.service_id=$1 AND i.paid_centavos<i.amount_centavos ORDER BY b.period_start LIMIT 1', [id]);
      assert.ok(invoice);
      await request(privateBase, '/api/customer/invoice-document?invoice=' + invoice.id, {cookie});
      const tag = 'qa' + randomBytes(5).toString('hex'), amount = invoice.amount_centavos - invoice.paid_centavos;
      fs.writeFileSync(checkoutFixture,JSON.stringify({tag,amount}));
      const created=(await request(privateBase,'/api/customer/checkout',{cookie,headers:{'x-csrf-token':customerLogin.body.csrfToken},body:{request_id:randomUUID(),invoice_id:invoice.id}})).body;
      providerCalls++;
      assert.equal(fs.readFileSync(checkoutCalls,'utf8').trim().split('\n').length,providerCalls,'The actual customer HTTP handler called only the explicit fake provider');
      assert.equal(created.order.state, 'pending');
      await request(privateBase, '/api/customer/checkout?order=' + created.order.id, {cookie});
      assert.equal((await db.get('SELECT paid_centavos FROM isp_invoices WHERE id=$1', [invoice.id])).paid_centavos, 0);
      const resource = {id: 'cs_' + tag, type: 'checkout_session', attributes: {reference_number: 'ISP-' + created.order.id, livemode: false, payment_intent: {id: 'pi_' + tag, attributes: {amount, currency: 'PHP', status: 'succeeded'}}, payments: [{id: 'pay_' + tag, type: 'payment', attributes: {amount, currency: 'PHP', status: 'paid', livemode: false, payment_intent_id: 'pi_' + tag, source: {type: 'gcash'}}}]}};
      const event = {data: {id: 'evt_' + tag, type: 'event', attributes: {type: 'checkout_session.payment.paid', livemode: false, data: resource}}};
      const raw = Buffer.from(JSON.stringify(event)), timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac('sha256', version.credentials.webhook_secret).update(timestamp + '.').update(raw).digest('hex');
      const endpoint = '/api/webhooks/isp-payments/' + version.merchant_id + '/1';
      await request(privateBase, endpoint, {method: 'POST', raw, status: 403});
      await request(base, endpoint, {method: 'POST', raw, headers: {'paymongo-signature': 't=' + timestamp + ',te=' + '0'.repeat(64) + ',li='}, status: 401});
      const webhook = await request(base, endpoint, {method: 'POST', raw, headers: {'paymongo-signature': 't=' + timestamp + ',te=' + signature + ',li='}});
      assert.equal(webhook.body.state, 'paid');
      await request(base, endpoint, {method: 'POST', raw, headers: {'paymongo-signature': 't=' + timestamp + ',te=' + signature + ',li='}});
      assert.equal((await db.get('SELECT count(*) n FROM isp_payments WHERE invoice_id=$1', [invoice.id])).n, 1);
      const pending = (await summary()).services.find(item => item.id === id);
      assert.equal(pending.desired_enabled, true);
      assert.equal(pending.desired_access_mode, 'full');
      assert.equal(pending.access_mode, null, 'pending desired mode is not observed access');
      assert.equal(pending.activation_state, 'pending');
      assert.equal(pending.state, 'suspended', 'confirmed funds cannot invent a gateway ACK');
      t.diagnostic(mode + ': signed mocked online settlement posted exactly once; activation remains pending');
    }

    await settleOnline(prepaid, 'prepaid');
    const accounts = await applyDesired(gateway, store, {ack: false});
    for (const evidence of [{badVersion: true}, {age: 30000}]) {
      await runtime(accounts, evidence);
      await activation.apply(db, store);
      assert.equal((await db.get('SELECT state FROM isp_local_commands WHERE service_id=$1 ORDER BY revision DESC LIMIT 1', [prepaid])).state, 'saved');
      assert.equal((await summary()).services.find(item => item.id === prepaid).state, 'suspended');
    }
    await applyDesired(gateway, store);
    const active = (await summary()).services.find(item => item.id === prepaid);
    assert.equal(active.state, 'active');
    assert.equal(active.activation_state, 'applied');
    assert.equal(active.access_mode, 'full');
    await hiddenExpiredMode(prepaid, 'expires_at', new Date(Date.now() - 1000).toISOString());

    const postpaid = randomUUID();
    // Forty days is more than one month and less than two: exactly one completed overdue period at any calendar boundary.
    await service(postpaid, 'postpaid', billing.localDate(new Date(Date.now() - 40 * DAY)));
    await settleOnline(postpaid, 'postpaid');
    await applyDesired(gateway, store);
    assert.equal((await summary()).services.find(item => item.id === postpaid).access_mode, 'full');
    assert.equal((await db.get('SELECT state FROM isp_services WHERE id=$1', [postpaid])).state, 'active');

    const previousFull = await db.get('SELECT c.id,c.revision FROM isp_activation_commands c JOIN isp_service_policies p ON p.service_id=c.service_id AND p.revision=c.revision WHERE c.service_id=$1', [prepaid]);
    await db.query('UPDATE isp_service_policies SET suspended=true WHERE service_id=$1', [prepaid]);
    const held = await billing.reconcileService(db, store, prepaid);
    assert.equal(held.desired.access_mode, 'blocked');
    assert.equal(held.desired.payment_access, null);
    await db.transaction(() => activation.acceptAcks(db, gateway, [{...previousFull, state: 'applied'}]));
    assert.equal((await db.get('SELECT state FROM isp_activation_commands WHERE id=$1', [held.command_id])).state, 'pending', 'late paid ACK cannot replace a newer administrator hold');
    await applyDesired(gateway, store);
    const heldView = (await summary()).services.find(item => item.id === prepaid);
    assert.equal(heldView.suspended, true);
    assert.equal(heldView.desired_enabled, false);
    assert.equal(heldView.state, 'suspended');
    assert.equal(heldView.access_mode, 'blocked');
    assert.equal(providerCalls, 2, 'only the two explicit fake checkout transports ran');
    assert.equal(fs.readFileSync(guardLog, 'utf8'), '', 'application attempted no external HTTP requests');
    t.diagnostic('No real provider, router, native engine or kernel calls; fresh worker evidence is intentionally simulated');
  } finally {
    await cleanup();
  }
});
