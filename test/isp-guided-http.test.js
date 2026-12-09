'use strict';

// Real application HTTP + native PostgreSQL, with fixture money and gateway reports.
// This never charges a provider or connects to an ONU, coin slot or production DB.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const {spawn} = require('node:child_process');
const {randomUUID, randomBytes, createHmac} = require('node:crypto');

test('guided ISP flow over real HTTP: connection, field work, billing, verified fixture receipt, gateway and support', {
  skip: !process.env.TEST_DATABASE_URL, timeout: 90000
}, async () => {
  const schema = 'guided_http_' + randomBytes(5).toString('hex');
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.PG_SCHEMA = schema;
  const {PostgresDatabase} = require('../postgres-db');
  const db = new PostgresDatabase();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isp-guided-http-'));
  const root = path.resolve(__dirname, '..');
  const adminPassword = 'Guided-QA-Admin-2026!';
  const subscriberPassword = 'Guided-QA-Subscriber-2026!';
  const webhookSecret = 'whsec_guided_fixture';
  const port = await new Promise(resolve => {
    const socket = net.createServer();
    socket.listen(0, '127.0.0.1', () => {
      const number = socket.address().port;
      socket.close(() => resolve(number));
    });
  });
  const base = 'http://127.0.0.1:' + port;
  let child, token, branch, log = '', cookie, csrf;
  async function request(route, body, options = {}) {
    const response = await fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {'content-type':'application/json', origin:base,
        ...(options.public ? {} : {authorization:'Bearer ' + token}),
        ...(options.customer ? {cookie, 'x-csrf-token':csrf} : {}), ...options.headers},
      ...(body === undefined ? {} : {body:JSON.stringify(body)})
    });
    const data = await response.json();
    assert.equal(response.status, options.status || 200, route + ': ' + JSON.stringify(data));
    return {data, response};
  }
  const action = async (route, body, options = {}) => (await request('/api/admin/isp/' + route + '?branch=' + branch, body,
    {status:body !== undefined && ['gateways','assets','payments'].includes(route) ? 201 : 200, ...options})).data;
  try {
    child = spawn(process.env.NODE_BINARY || process.execPath, [path.join(root, 'server.js')], {
      cwd:root, env:{...process.env, HOST:'127.0.0.1', PORT:String(port), DATA_DIR:dir,
        BACKUP_DIR:path.join(dir, 'backups'), ADMIN_PASSWORD:adminPassword, PROVISION_KEY:'Guided-QA-Provision-2026!',
        NETWORK_SAFE_APPLY:'0', DISABLE_SYSTEM_POWER:'1',
        PAYMONGO_SECRET_KEY:'sk_test_guidedfixture123456789', PAYMONGO_WEBHOOK_SECRET:webhookSecret,
        PAYMONGO_RETURN_BASE_URL:'https://billing.example.test'}, stdio:['ignore','pipe','pipe']
    });
    child.stdout.on('data', bytes => log += bytes);
    child.stderr.on('data', bytes => log += bytes);
    let healthy = false;
    for (let attempt = 0; attempt < 150; attempt++) {
      try {if ((await fetch(base + '/health')).ok) {healthy = true; break;}} catch {}
      if (child.exitCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(healthy, log);
    await db.initialize();
    token = (await request('/api/admin/login', {username:'admin', password:adminPassword}, {public:true})).data.token;
    branch = (await request('/api/admin/isp/branches')).data.branches.find(value => value.code === 'MAIN').id;
    const plan = (await action('plan-save', {code:'GUIDED-100', name:'QA Fiber 100', access_kind:'pppoe',
      monthly_centavos:120000, download_kbps:100000, upload_kbps:20000, enabled:true, expected_revision:0})).plan;
    const gateway = await action('gateways', {name:'QA simulated branch gateway'});
    const connection = {request_id:randomUUID(), name:'QA guided connection', phone:'09000000000',
      plan_id:plan.id, expected_plan_revision:plan.revision, gateway_id:gateway.id, assigned_to:'admin',
      notes:'Isolated server rehearsal. No physical installation.'};
    const created = await action('onboard', connection);
    assert.equal((await action('onboard', connection)).service.id, created.service.id);
    const service = created.service;
    const progress = async () => (await action('operations')).services.find(value => value.service_id === service.id);
    assert.equal((await progress()).ready, false);
    assert.equal((await db.get('SELECT count(*) AS n FROM isp_invoices')).n, 0);

    const material = (await action('inventory-item', {sku:'QA-DROP', name:'QA drop cable', unit:'m',
      serialized:false, enabled:true, reorder_level:5, expected_revision:0})).item;
    await action('inventory-move', {request_id:randomUUID(), item_id:material.id, kind:'receive', quantity:100, reason:'QA stock receipt'});
    const issue = {request_id:randomUUID(), item_id:material.id, kind:'issue', quantity:25, work_order_id:created.order.id, reason:'QA installation issue'};
    await action('inventory-move', issue);
    await action('inventory-move', issue);
    const nap = await action('assets', {kind:'nap', name:'QA NAP', port_count:8});
    const onu = await action('assets', {kind:'onu', name:'QA ONU'});
    const reserved = (await action('fiber-attachment', {request_id:randomUUID(), expected_revision:0,
      service_id:service.id, nap_id:nap.id, onu_id:onu.id, nap_port:1, pon:'1/1', serial:'GUIDED000001', state:'reserved'})).attachment;
    await action('fiber-attachment', {request_id:randomUUID(), id:reserved.id, expected_revision:reserved.revision, state:'connected'});
    let order = (await action('work-order-save', {id:created.order.id, expected_revision:created.order.revision, state:'in_progress'})).order;
    await action('work-order-save', {id:order.id, expected_revision:order.revision, state:'completed', completion_notes:'Missing checklist must fail'}, {status:409});
    order = (await action('work-order-save', {id:order.id, expected_revision:order.revision, state:'completed',
      checklist:Object.fromEntries(require('../tools/isp-work-orders').STEPS.map(step => [step.key, {done:true, note:'QA simulated evidence'}])),
      completion_notes:'Software rehearsal only; all test evidence explicitly recorded.'})).order;
    assert.equal(order.state, 'completed');
    assert.equal((await progress()).ready, false);

    const today = require('../tools/isp-billing').localDate(new Date());
    const enrollment = {request_id:randomUUID(), service_id:service.id, expected_plan_revision:plan.revision,
      expected_monthly_centavos:plan.monthly_centavos, billing_start:today, username:'qa-guided-subscriber', password:subscriberPassword};
    await action('billing-enroll', {...enrollment, expected_monthly_centavos:1}, {status:409});
    const enrolled = await action('billing-enroll', enrollment);
    assert.equal(enrolled.policy.download_kbps, plan.download_kbps);
    assert.equal(enrolled.policy.upload_kbps, plan.upload_kbps);
    assert.equal(enrolled.reconciliation.desired.enabled, false);
    assert.equal((await action('billing-enroll', enrollment)).replayed, true);
    const invoice = await db.get('SELECT i.* FROM isp_invoices i JOIN isp_billing_periods b ON b.invoice_id=i.id WHERE b.service_id=$1', [service.id]);
    assert.equal(invoice.amount_centavos, 120000);
    assert.equal((await db.get('SELECT count(*) AS n FROM isp_invoices')).n, 1);
    assert.equal((await progress()).invoice_id, invoice.id);
    assert.equal((await progress()).ready, false);

    await action('portal-account', {customer_id:created.customer.id, login:'qa.guided', enabled:true,
      password:'Guided-QA-Portal-2026!', expected_revision:0});
    const signed = await request('/api/customer/login', {login:'qa.guided', password:'Guided-QA-Portal-2026!'}, {public:true});
    cookie = signed.response.headers.get('set-cookie').split(';')[0]; csrf = signed.data.csrfToken;
    const customerOptions = {public:true, customer:true};
    const before = (await request('/api/customer/summary', undefined, customerOptions)).data;
    assert.equal(before.invoices.length, 1);
    assert.equal(before.invoices[0].id, invoice.id);
    const payment = {invoice_id:invoice.id, amount_centavos:20000, reference:'QA-PARTIAL', method:'cash'};
    await action('payments', payment); await action('payments', payment);
    await action('billing-run', {});
    assert.equal((await progress()).ready, false);
    assert.equal((await db.get('SELECT count(*) AS n FROM isp_payments')).n, 1);

    const checkout = require('../tools/isp-checkout');
    let resource;
    const pending = await checkout.create(db, {customer_id:created.customer.id, branch_id:branch},
      {invoice_id:invoice.id, request_id:randomUUID()}, {enabled:true, secretKey:'sk_test_guidedfixture123456789',
        webhookSecret, returnBaseUrl:'https://billing.example.test'}, {fetch:async (_url, options) => {
        const attributes = JSON.parse(options.body).data.attributes;
        resource = {id:'cs_guidedfixture', type:'checkout_session', attributes:{reference_number:attributes.reference_number,
          checkout_url:'https://checkout.paymongo.com/guidedfixture', livemode:false, payments:[]}};
        return new Response(JSON.stringify({data:resource}), {status:200});
      }});
    assert.equal(pending.order.state, 'pending');
    resource.attributes.payments = [{id:'pay_guidedfixture', attributes:{amount:100000, currency:'PHP', status:'paid', livemode:false, source:{type:'paymaya'}}}];
    const raw = JSON.stringify({data:{id:'evt_guidedfixture', type:'event', attributes:{type:'checkout_session.payment.paid', livemode:false, data:resource}}});
    const timestamp = String(Math.floor(Date.now()/1000));
    const signature = createHmac('sha256', webhookSecret).update(timestamp + '.' + raw).digest('hex');
    for (let count = 0; count < 2; count++) {
      const response = await fetch(base + '/api/webhooks/paymongo', {method:'POST',
        headers:{'content-type':'application/json', 'paymongo-signature':'t=' + timestamp + ',te=' + signature + ',li='}, body:raw});
      assert.equal(response.status, 200, await response.text());
    }
    assert.equal((await db.get('SELECT count(*) AS n FROM isp_payments')).n, 2);
    assert.equal((await db.get('SELECT paid_centavos FROM isp_invoices WHERE id=$1', [invoice.id])).paid_centavos, 120000);
    await action('billing-run', {});
    assert.equal((await progress()).ready, false);
    const sync = async body => (await request('/api/gateway/sync', body, {public:true, headers:{authorization:'Bearer ' + gateway.token}})).data;
    const telemetry = {subscriber_state:'applied', subscriber_sampled_at:new Date().toISOString(), active_subscribers:0};
    const exported = await sync({events:[], telemetry});
    const command = exported.commands.find(value => value.service_id === service.id && value.desired.enabled);
    assert.ok(command, 'Paid term must export an enabled command to the assigned gateway');
    assert.equal((await progress()).ready, false, 'A cached report without exact command acknowledgment is insufficient');
    await sync({events:[], telemetry:{...telemetry, subscriber_sampled_at:new Date().toISOString()}, command_acks:[{id:command.id, revision:command.revision, state:'applied'}]});
    const confirmed = await progress();
    assert.equal(confirmed.ready, true);
    assert.equal(confirmed.steps.find(value => value.key === 'device').state, 'unknown');

    const ticket = (await request('/api/customer/tickets', {request_id:randomUUID(), subject:'QA support', body:'Please check my fiber connection.'}, customerOptions)).data.ticket;
    await action('ticket-message', {ticket_id:ticket.id, request_id:randomUUID(), internal:true, body:'QA internal diagnostics'});
    await action('ticket-message', {ticket_id:ticket.id, request_id:randomUUID(), internal:false, body:'Your QA request has been received.'});
    const thread = (await request('/api/customer/ticket?ticket=' + ticket.id, undefined, customerOptions)).data;
    assert.equal(JSON.stringify(thread).includes('QA internal diagnostics'), false);
    assert.ok(JSON.stringify(thread).includes('Your QA request has been received.'));
    const stock = (await action('inventory')).items.find(value => value.id === material.id);
    assert.equal(stock.available, 75);
    const customer = (await request('/api/customer/summary', undefined, customerOptions)).data;
    assert.equal(customer.totals.outstanding_centavos, 0);
    const publicEvidence = JSON.stringify({customer, confirmed, inventory:stock, detail:(await request('/api/admin/isp/customer-detail?branch=' + branch + '&customer=' + created.customer.id)).data});
    assert.equal(publicEvidence.includes(subscriberPassword), false);
    assert.equal(publicEvidence.includes('password_cipher'), false);
    await request('/api/customer/logout', {}, customerOptions);
    await request('/api/admin/logout', {});
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => {
        child.once('exit', resolve);
        setTimeout(() => {if (child.exitCode === null) child.kill('SIGKILL'); resolve();}, 6500).unref();
      });
    }
    await db.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await db.close();
    fs.rmSync(dir, {recursive:true, force:true});
  }
});
