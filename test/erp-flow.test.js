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
const {randomUUID, randomBytes} = require('node:crypto');

test('ERP shares one application session and PostgreSQL customer-to-paid-activation workflow across restart', {
  skip: !process.env.TEST_DATABASE_URL, timeout: 90000
}, async () => {
  const schema = 'erp_flow_' + randomBytes(5).toString('hex');
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.PG_SCHEMA = schema;
  const {PostgresDatabase} = require('../postgres-db');
  const db = new PostgresDatabase();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isp-erp-http-'));
  const root = path.resolve(__dirname, '..');
  const adminPassword = 'Guided-QA-Admin-2026!';
  const subscriberPassword = 'Guided-QA-Subscriber-2026!';
  const port = await new Promise(resolve => {
    const socket = net.createServer();
    socket.listen(0, '127.0.0.1', () => {
      const number = socket.address().port;
      socket.close(() => resolve(number));
    });
  });
  const base = 'http://127.0.0.1:' + port;
  let child, token, branch, log = '';
  async function request(route, body, options = {}) {
    const response = await fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {'content-type':'application/json', origin:base,
        ...(options.public ? {} : {authorization:'Bearer ' + token}),
        ...options.headers},
      ...(body === undefined ? {} : {body:JSON.stringify(body)})
    });
    const data = await response.json();
    assert.equal(response.status, options.status || 200, route + ': ' + JSON.stringify(data));
    return {data, response};
  }
  const action = async (route, body, options = {}) => (await request('/api/admin/isp/' + route + '?branch=' + branch, body,
    {status:body !== undefined && ['gateways','assets','payments','customer-edit'].includes(route) ? 201 : 200, ...options})).data;
  async function assertShells() {
    for (const route of ['/isp', '/isp/', '/erp', '/erp/']) {
      const response = await fetch(base + route);
      assert.equal(response.status, 200, route);
      const html = await response.text();
      assert.match(html, /ISP · Kingslink/);
      assert.match(html, /id=["']erpMain["']/);
    }
    assert.equal((await fetch(base + '/admin')).status, 200);
    for (const route of ['/erp/assets/style.css', '/erp/assets/app.js']) {
      const response = await fetch(base + route);
      assert.equal(response.status, 200, route);
      assert.ok((await response.text()).length > 100, route + ' must contain its actual asset');
    }
  }
  async function start() {
    child = spawn(process.env.NODE_BINARY || process.execPath, [path.join(root, 'server.js')], {
      cwd:root, env:{...process.env, HOST:'127.0.0.1', PORT:String(port), DATA_DIR:dir,
        BACKUP_DIR:path.join(dir, 'backups'), ADMIN_PASSWORD:adminPassword, PROVISION_KEY:'Guided-QA-Provision-2026!',
        NETWORK_SAFE_APPLY:'0', DISABLE_SYSTEM_POWER:'1',
        PAYMONGO_SECRET_KEY:'', PAYMONGO_WEBHOOK_SECRET:'', PAYMONGO_RETURN_BASE_URL:''}, stdio:['ignore','pipe','pipe']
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
  }
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    const timeout = setTimeout(() => {if (child.exitCode === null) child.kill('SIGKILL');}, 6500);
    await exited; clearTimeout(timeout);
  }
  try {
    await start();
    await db.initialize();
    token = (await request('/api/admin/login', {username:'admin', password:adminPassword}, {public:true})).data.token;
    await assertShells();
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
    assert.equal(service.customer_id, created.customer.id);
    assert.equal(created.order.customer_id, created.customer.id);
    assert.equal(created.order.service_id, service.id);
    assert.equal(created.order.branch_id, branch);
    await action('onboard', {...connection, name:'Conflicting retry'}, {status:409});
    assert.equal((await db.get('SELECT count(*) AS n FROM isp_customers')).n, 1);
    assert.equal((await db.get('SELECT count(*) AS n FROM isp_services')).n, 1);
    assert.equal((await db.get('SELECT count(*) AS n FROM isp_work_orders')).n, 1);
    const otherBranch = (await request('/api/admin/isp/branches', {code:'ERP-OTHER', name:'QA other branch'}, {status:201})).data.id;
    await request('/api/admin/isp/customer-detail?branch=' + otherBranch + '&customer=' + created.customer.id, undefined, {status:404});
    const edit = {id:created.customer.id, name:created.customer.name, phone:'09000000001', address:'QA', reference:'ERP-QA', expected_revision:created.customer.revision};
    await action('customer-edit', edit);
    await action('customer-edit', {...edit, name:'Stale overwrite'}, {status:409});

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
    assert.equal(enrolled.invoice.paid_centavos, 0);
    assert.equal((await action('billing-enroll', enrollment)).replayed, true);
    const invoice = await db.get('SELECT i.* FROM isp_invoices i JOIN isp_billing_periods b ON b.invoice_id=i.id WHERE b.service_id=$1', [service.id]);
    assert.equal(invoice.amount_centavos, 120000);
    assert.equal((await db.get('SELECT count(*) AS n FROM isp_invoices')).n, 1);
    assert.equal((await progress()).invoice_id, invoice.id);
    assert.equal((await progress()).ready, false);

    const payment = {invoice_id:invoice.id, amount_centavos:20000, reference:'QA-PARTIAL', method:'cash'};
    await action('payments', payment); await action('payments', payment);
    await action('billing-run', {});
    assert.equal((await progress()).ready, false);
    assert.equal((await db.get('SELECT count(*) AS n FROM isp_payments')).n, 1);

    const finalReceipt = {invoice_id:invoice.id, amount_centavos:100000, reference:'ERP-QA-FINAL', method:'cash'};
    await action('payments', finalReceipt); await action('payments', finalReceipt);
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
    assert.notEqual((await db.get('SELECT state FROM isp_services WHERE id=$1', [service.id])).state, 'active');
    await sync({events:[], telemetry, command_acks:[{id:command.id, revision:command.revision + 1, state:'applied'}]});
    assert.equal((await progress()).ready, false, 'Wrong revision must not activate');
    await sync({events:[], telemetry:{...telemetry, subscriber_sampled_at:new Date(Date.now()-60000).toISOString()}, command_acks:[{id:command.id, revision:command.revision, state:'applied'}]});
    assert.equal((await progress()).ready, false, 'Applied command without fresh subscriber telemetry is insufficient');
    await sync({events:[], telemetry:{...telemetry, subscriber_sampled_at:new Date().toISOString()}});
    const confirmed = await progress();
    assert.equal(confirmed.ready, true);
    assert.equal((await db.get('SELECT state FROM isp_services WHERE id=$1', [service.id])).state, 'active');
    assert.equal(confirmed.steps.find(value => value.key === 'device').state, 'unknown');

    const detail = (await request('/api/admin/isp/customer-detail?branch=' + branch + '&customer=' + created.customer.id)).data;
    assert.equal(detail.customer.id, created.customer.id);
    assert.ok(detail.services.some(value => value.id === service.id));
    assert.ok(detail.invoices.some(value => value.id === invoice.id));
    const evidence = JSON.stringify({detail, confirmed});
    assert.equal(evidence.includes(subscriberPassword), false);
    assert.equal(evidence.includes('password_cipher'), false);
    // Same token is persisted by the application's existing admin_sessions table.
    await stop(); await start();
    const retained = await progress();
    assert.equal(retained.service_id, service.id);
    assert.equal((await db.get('SELECT count(*) AS n FROM isp_payments')).n, 2);
    assert.equal((await db.get('SELECT count(*) AS n FROM isp_invoices')).n, 1);
    assert.equal((await action('onboard', connection)).service.id, service.id);
    await assertShells();
    // The installation API now enrolls future jobs without a separate finance form.
    await action('billing-automation', {enabled:true, expected_revision:0});
    const automaticConnection = await action('onboard', {...connection, request_id:randomUUID(), name:'QA automatic billing customer'});
    let automaticOrder = (await action('work-order-save', {id:automaticConnection.order.id, expected_revision:automaticConnection.order.revision, state:'in_progress'})).order;
    const completedAutomatically = await action('work-order-save', {id:automaticOrder.id, expected_revision:automaticOrder.revision, state:'completed',
      checklist:Object.fromEntries(require('../tools/isp-work-orders').STEPS.map(step => [step.key, {done:true, note:'Software-only automatic billing evidence'}])),
      completion_notes:'No physical equipment changed; isolated HTTP/database fixture.'});
    assert.equal(completedAutomatically.billing.state, 'started');
    let automaticDetail = (await request('/api/admin/isp/customer-detail?branch='+branch+'&customer='+automaticConnection.customer.id)).data;
    assert.equal(automaticDetail.services[0].policy.enabled, true);
    assert.equal(automaticDetail.invoices.length, 1);
    assert.equal(automaticDetail.invoices[0].paid_centavos, 0);
    assert.equal(automaticDetail.services[0].policy.paid_until, null);
    const automaticAccess = await action('billing-access', {service_id:automaticConnection.service.id});
    assert.equal(automaticAccess.access_kind, 'pppoe');
    assert.ok(automaticAccess.password.length >= 24);
    assert.equal(JSON.stringify(automaticDetail).includes(automaticAccess.password), false);
    await action('billing-run', {});
    automaticDetail = (await request('/api/admin/isp/customer-detail?branch='+branch+'&customer='+automaticConnection.customer.id)).data;
    assert.equal(automaticDetail.invoices.length, 1, 'Worker retry preserves one first invoice');
    await action('payments', {invoice_id:automaticDetail.invoices[0].id, amount_centavos:automaticDetail.invoices[0].amount_centavos, method:'cash', reference:'QA-AUTOMATIC-RECEIPT'});
    const automaticExport = await sync({events:[], telemetry:{...telemetry, subscriber_sampled_at:new Date().toISOString()}});
    const automaticCommand = automaticExport.commands.find(value => value.service_id === automaticConnection.service.id && value.desired.enabled);
    assert.ok(automaticCommand);
    assert.equal((await action('operations')).services.find(value => value.service_id === automaticConnection.service.id).ready, false);
    await sync({events:[], telemetry:{...telemetry, subscriber_sampled_at:new Date().toISOString()}, command_acks:[{id:automaticCommand.id, revision:automaticCommand.revision, state:'applied'}]});
    assert.equal((await action('operations')).services.find(value => value.service_id === automaticConnection.service.id).ready, true);
    await request('/api/admin/logout', {});
    // Both shells are static; logout revokes their shared API session, not HTML delivery.
    await request('/api/admin/isp/operations?branch=' + branch, undefined, {status:401});
    await request('/api/admin/isp/customer-detail?branch=' + branch + '&customer=' + created.customer.id, undefined, {status:401});
    await assertShells();
  } finally {
    await stop();
    await db.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await db.close();
    fs.rmSync(dir, {recursive:true, force:true});
  }
});
