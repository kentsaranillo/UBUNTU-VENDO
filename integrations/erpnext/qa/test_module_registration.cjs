'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const scripts = path.join(__dirname, '..', 'kingslink_isp', 'kingslink_isp', 'public', 'js');
const doctypes = ['ISP Work Order', 'ISP Fiber Node', 'ISP Fiber Connection', 'Issue', 'ISP ONU', 'ISP OLT', 'ISP Network Action', 'ISP Checkout', 'ISP Payment Route', 'Sales Invoice', 'ISP Payment Link'];

function fixture(formReady = true) {
  const registrations = new Map(), calls = [];
  let route = null;
  const context = {
    window: {}, __: value => value, Date, Intl,
    $: () => ({ find() { return this; }, remove() { return this; }, insertBefore() { return this; } }),
    frappe: {
      session: { user: 'Fictional Operator' }, user_roles: ['ISP Operator'], get_route: () => route,
      provide(name) { let target = context; for (const part of name.split('.')) target = target[part] ||= {}; },
      model: { can_read: () => false }, ui: {},
      call(options) {
        calls.push(options);
        return Promise.resolve({ message: options.method.endsWith('onu_details')
          ? { onu: { name: 'TEST-ONU', capabilities: {} }, permissions: { operate: false } }
          : { subscriptions: [], permissions: { operate: false, manage: false } } });
      },
      msgprint(message) { throw new Error('Unexpected form error: ' + message); },
    },
  };
  const enableForms = () => { context.frappe.ui.form = { on(doctype, handlers) {
    if (!registrations.has(doctype)) registrations.set(doctype, []);
    registrations.get(doctype).push(handlers);
  } }; };
  if (formReady) enableForms();
  vm.createContext(context);
  return { registrations, calls, context, enableForms,
    load(file) { vm.runInContext(fs.readFileSync(path.join(scripts, file + '.js'), 'utf8'), context, { filename: file + '.js' }); },
    form(doctype, name) {
      route = ['Form', doctype, name];
      return { doc: { doctype, name, branch: 'TEST-BRANCH', modified: 'test-modified', status: 'Completed' }, page: { wrapper: {} }, layout: { wrapper: {} }, is_new: () => false, is_dirty: () => false };
    },
  };
}

for (const nativeFirst of [false, true]) test(`${nativeFirst ? 'native scripts before shared UI' : 'shared bundle before native scripts'} registers each Form once`, async () => {
  const f = fixture();
  if (!nativeFirst) f.load('isp_ui');
  f.load('isp_operations'); f.load('isp_network'); f.load('isp_payments');
  const singleton = f.context.kingslink_isp.ui;
  if (nativeFirst) f.load('isp_ui');
  f.load('isp_operations'); f.load('isp_network'); f.load('isp_payments');
  assert.equal(f.context.kingslink_isp.ui, singleton);
  for (const doctype of doctypes) assert.equal(f.registrations.get(doctype)?.length, 1, doctype);
  assert.equal(f.calls.length, 0, 'module evaluation must not make API requests');
  const work = f.form('ISP Work Order', 'TEST-WORK');
  await Promise.all(f.registrations.get('ISP Work Order').map(handler => handler.refresh(work)));
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].method, 'kingslink_isp.operations.dashboard');
  const onu = f.form('ISP ONU', 'TEST-ONU');
  await Promise.all(f.registrations.get('ISP ONU').map(handler => handler.refresh(onu)));
  assert.equal(f.calls.length, 2); assert.equal(f.calls[1].method, 'kingslink_isp.network_management.onu_details');
});

test('a module evaluated before native Form support registers once when Form support becomes available', () => {
  const f = fixture(false); f.load('isp_operations'); f.load('isp_network'); f.load('isp_payments');
  assert.equal(f.registrations.size, 0);
  f.enableForms(); f.load('isp_ui');
  f.load('isp_operations'); f.load('isp_network'); f.load('isp_payments'); f.load('isp_operations'); f.load('isp_network'); f.load('isp_payments');
  for (const doctype of doctypes) assert.equal(f.registrations.get(doctype)?.length, 1, doctype);
  assert.equal(f.calls.length, 0);
});
