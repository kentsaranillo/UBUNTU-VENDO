'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const repo = path.resolve(__dirname, '../../..');
const scripts = path.join(repo, 'integrations/erpnext/kingslink_isp/kingslink_isp/public/js');

function fixture() {
  const requests = [], routes = [], dialogs = [], watchers = [];
  let respond = () => ({ message: { ok: true } });
  const element = () => ({ handlers: {}, value: '', removed: false, textValue: '', disabled: false,
    addClass() { return this; }, attr() { return this; }, appendTo() { return this; }, find() { return element(); },
    remove() { this.removed = true; return this; }, text(v) { this.textValue = v; return this; },
    prop(k, v) { this[k] = v; return this; }, val(v) { if (arguments.length) { this.value = v; return this; } return this.value; },
    on(k, fn) { this.handlers[k] = fn; return this; } });
  class Dialog {
    constructor(options) {
      this.options = options; this.$wrapper = element(); this.$body = element(); this.primary = element();
      this.fields_dict = Object.fromEntries(options.fields.filter(f => f.fieldname).map(df => [df.fieldname, { df: { ...df }, $input: element() }]));
      dialogs.push(this);
    }
    show() { this.visible = true; }
    hide() { this.visible = false; this.$wrapper.handlers['hidden.bs.modal.isp']?.(); }
    get_primary_btn() { return this.primary; }
    set_df_property(name, key, value) { this.fields_dict[name].df[key] = value; }
    get_value(name) { return this.fields_dict[name].value ?? this.fields_dict[name].df.default; }
    save(values) { return this.options.primary_action(values); }
  }
  const crypto = require('node:crypto').webcrypto;
  const frappe = {
    provide() {}, session: { user: 'Fictional Owner' }, sys_defaults: {}, boot: {}, get_route: () => ['Form', 'ISP Subscription', 'TEST-SUB'],
    call(options) { requests.push(options); return Promise.resolve().then(() => respond(options)); },
    router: { on(_name, fn) { watchers.push(fn); } }, ui: { Dialog }, show_alert() {},
    model: { can_read: () => true, can_create: () => true, sync(doc) { return [{ ...doc, name: doc.name || 'new-payment-entry-test' }]; } },
    set_route(...args) { routes.push(args); }, new_doc(...args) { routes.push(args); },
  };
  const context = { kingslink_isp: { ui: {} }, frappe, crypto, window: { crypto }, __: x => x, $: element, Date, Intl };
  vm.createContext(context);
  for (const file of ['isp_ui.js', 'isp_operations.js', 'isp_network.js']) vm.runInContext(fs.readFileSync(path.join(scripts, file), 'utf8'), context, { filename: file });
  return { ui: context.kingslink_isp.ui, frappe, requests, routes, dialogs, watchers, respond: fn => { respond = fn; } };
}

test('all workspace reads are cached GET and mutations use exact POST methods', async () => {
  const f = fixture();
  for (const [operation, type, suffix] of [
    ['directory', 'GET', 'api.directory'], ['business_dashboard', 'GET', 'api.business_dashboard'],
    ['operations_dashboard', 'GET', 'operations.dashboard'], ['network_dashboard', 'GET', 'network_management.network_dashboard'],
    ['onu_details', 'GET', 'network_management.onu_details'], ['prepare_payment', 'POST', 'api.prepare_payment'],
    ['create_work_order', 'POST', 'operations.create_work_order'], ['update_work_order', 'POST', 'operations.update_work_order'],
    ['reserve_fiber', 'POST', 'operations.reserve_fiber'], ['queue_network_action', 'POST', 'network_management.queue_action'],
    ['cancel_network_action', 'POST', 'network_management.cancel_action'], ['record_olt_sample', 'POST', 'network_management.record_olt_sample'],
  ]) {
    await f.ui.call(operation, { branch: 'TEST-BRANCH' }); const request = f.requests.at(-1);
    assert.equal(request.type, type); assert.equal(request.method, 'kingslink_isp.' + suffix); assert.equal('url' in request, false);
  }
  const before = f.requests.length; await assert.rejects(f.ui.call('kingslink_isp.payments.unknown')); assert.equal(f.requests.length, before);
});

test('Pay opens only a native unsaved draft and never submits it', async () => {
  const f = fixture(); f.respond(() => ({ message: { payment_entry: { doctype: 'Payment Entry', docstatus: 0, __islocal: 1 } } }));
  await f.ui.pay('TEST-SUB'); assert.equal(f.requests.length, 1); assert.equal(f.requests[0].type, 'POST');
  assert.deepEqual(f.routes[0], ['Form', 'Payment Entry', 'new-payment-entry-test']);
  f.respond(() => ({ message: { payment_entry: { doctype: 'Payment Entry', docstatus: 1, name: 'submitted' } } }));
  await assert.rejects(f.ui.pay('TEST-SUB')); assert.equal(f.routes.length, 1);
});

test('Pay discards a late draft when the actor or selected context changed', async () => {
  const f = fixture(); f.respond(() => ({ message: { payment_entry: { doctype: 'Payment Entry', docstatus: 0, name: 'new-draft' } } }));
  await f.ui.pay('TEST-SUB', () => false); assert.equal(f.routes.length, 0);
});

test('opening then cancelling a dialog sends no mutation', () => {
  const f = fixture(); const dialog = f.ui.rpc_dialog({ title: 'Test', fields: [], operation: 'create_work_order', payload: () => ({ request_id: f.ui.uuid() }) });
  assert.equal(f.requests.length, 0); dialog.hide(); dialog.save({}); assert.equal(f.requests.length, 0);
});

test('ambiguous replies retry the exact frozen UUID and arguments', async () => {
  const f = fixture(); let completed = 0;
  f.respond(() => { throw { status: 503, message: 'Unconfirmed' }; });
  const dialog = f.ui.rpc_dialog({ title: 'Test', fields: [{ fieldtype: 'Data', fieldname: 'subject', label: 'Subject' }], operation: 'create_work_order', payload: v => ({ request_id: f.ui.uuid(), subject: v.subject }), on_complete: () => completed++ });
  await dialog.save({ subject: 'Original' }); const first = f.requests[0].args; assert.equal(dialog.primary.textValue, 'Retry same request');
  f.respond(() => ({ message: { work_order: 'TEST-WORK' } })); await dialog.save({ subject: 'Changed after timeout' });
  assert.equal(f.requests[1].args, first); assert.equal(f.requests[1].args.subject, 'Original'); assert.equal(completed, 1);
});

test('route departure closes dialogs, clears password memory and ignores late completion', async () => {
  const f = fixture(); let release, completed = 0;
  f.respond(() => new Promise(resolve => { release = resolve; }));
  const dialog = f.ui.rpc_dialog({ title: 'Test', fields: [{ fieldtype: 'Password', fieldname: 'password', label: 'Password', default: 'fixture-only' }], operation: 'queue_network_action', payload: v => ({ password: v.password }), on_complete: () => completed++ });
  dialog.fields_dict.password.$input.val('fixture-only'); dialog.fields_dict.password.value = 'fixture-only';
  const pending = dialog.save({ password: 'fixture-only' }); await Promise.resolve();
  f.watchers.forEach(fn => fn()); release({ message: { action: {} } }); await pending;
  assert.equal(completed, 0); assert.equal(dialog.$wrapper.removed, true); assert.equal(dialog.fields_dict.password.$input.val(), ''); assert.equal(dialog.fields_dict.password.value, '');
});

test('configuration revisions survive telemetry drift and fence changed user intent', () => {
  const f = fixture(); const frm = { doc: { doctype: 'ISP Subscription', name: 'TEST-SUB', modified: 'old', configuration_revision: 4 } };
  const current = f.ui.form_context(frm); frm.doc.modified = 'new-observation'; assert.equal(current(), true);
  frm.doc.configuration_revision = 5; assert.equal(current(), false);
});

test('unsupported devices expose no command dialog and supported reboot requires confirmation', async () => {
  const f = fixture(); assert.equal(f.ui.network.action_dialog({ onu: { capabilities: {} }, operation: 'reboot' }), undefined); assert.equal(f.dialogs.length, 0);
  const dialog = f.ui.network.action_dialog({ onu: { name: 'TEST-ONU', capabilities: { reboot: true }, configuration_revision: 3 }, operation: 'reboot' });
  await dialog.save({ reason: 'Fictional test', confirmed: 0 }); assert.equal(f.requests.length, 0);
  await dialog.save({ reason: 'Fictional test', confirmed: 1 }); assert.equal(f.requests[0].args.expected_revision, 3); assert.equal(f.requests[0].args.confirmed, 1);
});

test('work and fiber pickers use native branch-fenced Links beyond the first cached page', () => {
  const f = fixture(); const data = { technicians: [], subscriptions: [] };
  const work = f.ui.operations.work_dialog({ data, branch: 'TEST-BRANCH' });
  const subscriber = work.fields_dict.subscription.df; assert.equal(subscriber.fieldtype, 'Link'); assert.equal(subscriber.get_query().filters.branch, 'TEST-BRANCH');
  const fiber = f.ui.operations.reserve_dialog({ data, branch: 'TEST-BRANCH' });
  assert.equal(fiber.fields_dict.nap.df.fieldtype, 'Link'); assert.equal(fiber.fields_dict.nap.df.get_query().filters.kind, 'NAP');
});

test('installation work requires explicit billing confirmation and configuration CAS', async () => {
  const f = fixture(); const dialog = f.ui.operations.work_dialog({ data: { subscriptions: [{ name: 'TEST-SUB', configuration_revision: 9 }] }, branch: 'TEST-BRANCH', order: { name: 'TEST-WORK', kind: 'Installation', subscription: 'TEST-SUB', revision: 2 }, action: 'complete' });
  await dialog.save({ notes: 'Fictional completed installation', billing_confirmed: 0 }); assert.equal(f.requests.length, 0);
  await dialog.save({ notes: 'Fictional completed installation', billing_confirmed: 1 }); assert.equal(f.requests[0].args.expected_configuration_revision, 9); assert.equal(f.requests[0].args.expected_revision, 2);
});
