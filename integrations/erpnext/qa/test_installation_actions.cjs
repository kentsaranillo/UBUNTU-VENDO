'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const app = path.join(__dirname, '..', 'kingslink_isp', 'kingslink_isp');

function fixture() {
  const routes = [], calls = [], handlers = {}, dialogs = [], buttons = [];
  let route = ['Form', 'ISP Subscription', 'TEST-SUB'], response = { subscription: 'TEST-SUB', work_order: 'TEST-WORK' }, legacyCalls = 0;
  const element = () => ({
    addClass() { return this; }, find() { return this; }, attr() { return this; }, remove() { return this; },
    insertBefore() { return this; }, text() { return this; }, on(name, fn) { this[name] = fn; return this; },
    appendTo() { return this; }, prop() { return this; }, append() {}, replaceChildren() {},
  });
  class Dialog {
    constructor(options) {
      this.options = options; this.$wrapper = element(); this.$body = element(); this.primary = element();
      this.fields = Object.fromEntries(options.fields.filter(f => f.fieldname).map(f => [f.fieldname, { ...f }]));
      dialogs.push(this);
    }
    get_value(name) { return this.fields[name].value ?? this.fields[name].default; }
    set_value(name, value) { this.fields[name].value = value; }
    set_df_property(name, key, value) { this.fields[name][key] = value; }
    get_primary_btn() { return this.primary; }
    show() {} hide() { this.$wrapper['hidden.bs.modal.isp']?.(); }
  }
  const ui = {
    route: () => route, can_read: () => true, uuid: () => require('node:crypto').randomUUID(), money: () => 'PHP 1,299',
    label_controls() {}, status_element: element, when: () => '', error_message: error => error.message, uncertain: () => false,
    complete_installation() { legacyCalls++; },
    call(operation, args) {
      calls.push({ operation, args });
      return Promise.resolve(operation === 'onboard' ? response : operation === 'directory' ? { rows: [], permissions: {} } : {});
    },
  };
  const frappe = {
    pages: { 'isp-dashboard': {} }, session: { user: 'Fictional Operator' }, user_roles: ['ISP Operator'], get_route: () => route,
    ui: { Dialog, form: { on(name, value) { handlers[name] = value; } } }, model: { can_write: () => true },
    set_route(...args) { routes.push(args); }, msgprint(message) { throw new Error(message); },
  };
  const kingslink_isp = { ui }, context = { kingslink_isp, window: { kingslink_isp }, frappe, document: { createElement: element }, $: element, __: value => value };
  vm.createContext(context);
  for (const file of [path.join(app, 'public/js/isp_subscription.js'), path.join(app, 'kingslink_isp/page/isp_dashboard/isp_dashboard.js')]) vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: path.basename(file) });
  const Desk = vm.runInContext('KingslinkISPDesk', context);
  const desk = () => Object.assign(Object.create(Desk.prototype), {
    ui, branch: 'TEST-BRANCH', data: { permissions: { onboard: true }, bridge: { enabled: true }, branches: [],
      plans: [{ name: 'TEST-PLAN', access_kind: 'pppoe', monthly_centavos: 129900 }], gateways: [{ name: 'TEST-GATEWAY' }] },
    current: () => true, context: () => () => true, view: () => 'customer', node: element, section: element, native_link: element,
    can_create: () => false, table: element, pagination() {}, content: element(), status: {},
    button(label, action) { const button = { label, action }; buttons.push(button); return button; },
  });
  const form = link => ({
    doc: { doctype: 'ISP Subscription', name: 'TEST-SUB', modified: 'test-time', configuration_revision: 1,
      installation_status: 'Pending', installation_work_order: link, branch: 'TEST-BRANCH' },
    page: { wrapper: {} }, layout: { wrapper: {} }, dashboard: { clear_headline() {}, set_headline() {} }, buttons: {},
    toggle_display() {}, set_df_property() {}, is_new: () => false, is_dirty: () => false,
    add_custom_button(label, action) { this.buttons[label] = action; },
  });
  return { ui, calls, routes, dialogs, buttons, handlers, desk, form, legacyCalls: () => legacyCalls,
    route: value => { route = value; }, response: value => { response = value; } };
}

test('a linked native subscriber opens its work order and never exposes direct installation completion', async () => {
  const f = fixture(), frm = f.form('TEST-WORK'); f.handlers['ISP Subscription'].refresh(frm);
  assert.equal(typeof frm.buttons['Open installation work order'], 'function'); assert.equal('Complete installation' in frm.buttons, false);
  frm.buttons['Open installation work order'](); assert.deepEqual(f.routes[0], ['Form', 'ISP Work Order', 'TEST-WORK']);
  assert.equal(f.legacyCalls(), 0); assert.equal(f.calls.some(call => call.operation === 'complete_installation'), false);
  f.route(['List', 'ISP Subscription']); frm.buttons['Open installation work order'](); assert.equal(f.routes.length, 1);
  await Promise.resolve();
});

test('directory links the current installation job while legacy subscribers retain explicit completion', () => {
  const f = fixture(), desk = f.desk();
  desk.render_directory({ rows: [{ name: 'TEST-SUB', installation_status: 'Pending', installation_work_order: 'REPLACEMENT-WORK' }], permissions: { operate: true } });
  assert.equal(f.buttons.some(button => button.label === 'Complete installation'), false);
  f.buttons.find(button => button.label === 'Open installation work order').action(); assert.deepEqual(f.routes[0], ['Form', 'ISP Work Order', 'REPLACEMENT-WORK']);
  f.buttons.length = 0; desk.render_directory({ rows: [{ name: 'LEGACY-SUB', installation_status: 'Pending' }], permissions: { operate: true } });
  assert.equal(f.buttons.some(button => button.label === 'Open installation work order'), false);
  f.buttons.find(button => button.label === 'Complete installation').action(); assert.equal(f.legacyCalls(), 1);
});

test('successful onboarding opens the returned automatic job, with native subscriber fallback for legacy replay', async () => {
  for (const work_order of ['ORIGINAL-WORK', null]) {
    const f = fixture(), desk = f.desk(); f.response({ subscription: 'TEST-SUB', work_order }); desk.onboard();
    assert.equal(f.calls.length, 0, 'opening the form must not create a subscriber or job');
    await f.dialogs[0].options.primary_action({ customer_name: 'Fictional GUI Subscriber', plan: 'TEST-PLAN', gateway: 'TEST-GATEWAY', billing_mode: 'Prepaid', account_mode: 'auto' });
    assert.deepEqual(f.routes[0], ['Form', work_order ? 'ISP Work Order' : 'ISP Subscription', work_order || 'TEST-SUB']);
    assert.deepEqual(f.calls.map(call => call.operation), ['onboard']); assert.equal(f.legacyCalls(), 0);
  }
});
