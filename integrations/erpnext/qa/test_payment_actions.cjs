'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const scripts = path.join(__dirname, '..', 'kingslink_isp', 'kingslink_isp', 'public', 'js');

function fixture(roles = ['ISP Finance']) {
  const handlers = {}, requests = [], opened = [], dialogs = [];
  let route = ['Form', 'ISP Checkout', 'TEST-CHECKOUT'];
  let respond = () => ({ message: { state: 'Review' } });
  const element = () => ({
    addClass() { return this; }, attr() { return this; }, val() { return this; }, appendTo() { return this; },
    insertBefore() { return this; }, find() { return this; }, remove() { return this; },
    on(name, fn) { this[name] = fn; return this; }, text(value) { this.textValue = value; return this; }, prop() { return this; },
  });
  class Dialog {
    constructor(options) {
      this.options = options; this.$wrapper = element(); this.$body = element(); this.primary = element();
      this.fields_dict = Object.fromEntries(options.fields.filter(f => f.fieldname).map(df => [df.fieldname, { df: { ...df }, $input: element() }]));
      dialogs.push(this);
    }
    show() {} hide() { this.$wrapper['hidden.bs.modal.isp']?.(); }
    get_primary_btn() { return this.primary; }
    set_df_property(name, key, value) { this.fields_dict[name].df[key] = value; }
    save(values = {}) { return this.options.primary_action(values); }
  }
  const crypto = require('node:crypto').webcrypto;
  const frappe = {
    provide() {}, session: { user: 'Fictional Finance' }, user_roles: roles, get_route: () => route,
    ui: { Dialog, form: { on(name, value) { handlers[name] = value; } } },
    router: { on() {} }, call(options) { requests.push(options); return Promise.resolve().then(() => respond(options)); },
    show_alert() {}, msgprint() {}, model: {},
  };
  const context = { kingslink_isp: { ui: {} }, frappe, URL, crypto, window: { crypto, open(...args) { opened.push(args); } }, __: value => value, $: element, Date, Intl };
  vm.createContext(context);
  for (const file of ['isp_ui.js', 'isp_payments.js']) vm.runInContext(fs.readFileSync(path.join(scripts, file), 'utf8'), context, { filename: file });
  const form = (doctype = 'ISP Checkout', name = 'TEST-CHECKOUT') => ({
    doc: { doctype, name, modified: 'test-modified', checkout_url: 'https://checkout.paymongo.com/fixture', provider_session_id: 'cs_Fixture' },
    page: { wrapper: {} }, layout: { wrapper: {} }, buttons: {}, dirty: false, reloads: 0,
    is_new: () => false, is_dirty() { return this.dirty; }, add_custom_button(label, fn) { this.buttons[label] = fn; }, reload_doc() { this.reloads++; },
  });
  return { ui: context.kingslink_isp.ui, frappe, handlers, requests, opened, dialogs, form, route: value => { route = value; }, respond: fn => { respond = fn; } };
}

test('checkout URLs require the exact HTTPS host and webhook help requires a saved root public domain', () => {
  const f = fixture();
  assert.equal(f.ui.payments.checkout_url('https://checkout.paymongo.com/fixture'), 'https://checkout.paymongo.com/fixture');
  for (const value of ['http://checkout.paymongo.com/a', 'https://checkout.paymongo.com.evil.example/a', 'https://user@checkout.paymongo.com/a', 'https://checkout.paymongo.com:8443/a', 'javascript:alert(1)', 'https://checkout.paymongo.com\\@evil.example/a']) assert.equal(f.ui.payments.checkout_url(value), null);
  assert.equal(f.ui.payments.webhook_url({ name: 'ROUTE /1', public_base_url: 'https://billing.example.com/' }), 'https://billing.example.com/api/method/kingslink_isp.payments.webhook?route=ROUTE%20%2F1');
  for (const public_base_url of ['http://billing.example.com', 'https://127.0.0.1', 'https://private.local', 'https://billing.example.com/path', 'https://billing.example.com?x=1']) assert.equal(f.ui.payments.webhook_url({ name: 'ROUTE', public_base_url }), null);
  assert.equal(f.ui.payments.webhook_url({ name: 'new-route', __islocal: 1, public_base_url: 'https://billing.example.com' }), null);
});

test('native Finance checkout controls do no on-load RPC, guard dirty/left forms, and use noopener', () => {
  const f = fixture(); const frm = f.form(); f.handlers['ISP Checkout'].refresh(frm);
  assert.equal(f.requests.length, 0); assert.deepEqual(Object.keys(frm.buttons), ['Open checkout', 'Reconcile payment']);
  frm.buttons['Open checkout'](); assert.deepEqual(f.opened[0], ['https://checkout.paymongo.com/fixture', '_blank', 'noopener,noreferrer']);
  frm.dirty = true; frm.buttons['Reconcile payment'](); assert.equal(f.dialogs.length, 0);
  frm.dirty = false; f.route(['List', 'ISP Checkout']); frm.buttons['Reconcile payment'](); assert.equal(f.dialogs.length, 0);
  const viewer = fixture(['ISP Viewer']), viewerForm = viewer.form(); viewer.handlers['ISP Checkout'].refresh(viewerForm); assert.equal(Object.keys(viewerForm.buttons).length, 0);
  const owner = fixture(['ISP Owner']), routeForm = owner.form('ISP Payment Route', 'ROUTE'); routeForm.doc.public_base_url = 'https://billing.example.com';
  Object.defineProperty(routeForm.doc, 'secret_key', { get() { throw new Error('Do not read native password values'); } });
  owner.handlers['ISP Payment Route'].refresh(routeForm); assert.equal(owner.requests.length, 0);
});

test('reconciliation retries the same UUID, adds a missing session only on click, and displays no paid override', async () => {
  const f = fixture(); const frm = f.form(); delete frm.doc.provider_session_id;
  f.handlers['ISP Checkout'].refresh(frm); frm.buttons['Reconcile payment'](); const dialog = f.dialogs[0];
  assert.equal(f.requests.length, 0); assert.equal(dialog.fields_dict.provider_session_id.df.reqd, 1);
  await dialog.save({ provider_session_id: 'invalid' }); assert.equal(f.requests.length, 0);
  f.respond(() => { throw { status: 503, message: 'Unconfirmed' }; }); await dialog.save({ provider_session_id: 'cs_Fixture' });
  const first = f.requests[0]; assert.equal(first.method, 'kingslink_isp.payments.reconcile_checkout'); assert.equal(first.type, 'POST'); assert.equal(first.args.provider_session_id, 'cs_Fixture');
  assert.match(first.args.request_id, /^[0-9a-f-]{36}$/); assert.equal('paid' in first.args, false);
  f.respond(() => ({ message: { state: 'Review' } })); await dialog.save({ provider_session_id: 'cs_Different' });
  assert.equal(f.requests[1].args, first.args); assert.equal(frm.reloads, 1);
  const next = f.ui.payments.reconcile_dialog({ doc: frm.doc }); next.hide(); await next.save({ provider_session_id: 'cs_Fixture' }); assert.equal(f.requests.length, 2);
});
