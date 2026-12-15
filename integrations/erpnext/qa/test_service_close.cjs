'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const scripts = path.join(__dirname, '..', 'kingslink_isp', 'kingslink_isp', 'public', 'js');

function fixture(role = 'ISP Owner', closed = 0) {
  const requests = [], dialogs = [], handlers = {}, watchers = [];
  let route = ['Form', 'ISP Subscription', 'TEST-SUB'], respond = () => ({ message: {} });
  const element = () => ({ addClass() { return this; }, find() { return this; }, attr() { return this; }, remove() { return this; },
    insertBefore() { return this; }, text() { return this; }, appendTo() { return this; }, prop() { return this; },
    on(name, fn) { this[name] = fn; return this; } });
  class Dialog {
    constructor(options) {
      this.options = options; this.$wrapper = element(); this.$body = element(); this.primary = element();
      this.fields_dict = Object.fromEntries(options.fields.filter(f => f.fieldname).map(df => [df.fieldname, { df: { ...df }, $input: element() }]));
      dialogs.push(this);
    }
    show() {} hide() { this.$wrapper['hidden.bs.modal.isp']?.(); }
    get_primary_btn() { return this.primary; }
    set_df_property(name, key, value) { this.fields_dict[name].df[key] = value; }
    save(values) { return this.options.primary_action(values); }
  }
  const crypto = require('node:crypto').webcrypto;
  const frappe = {
    provide() {}, session: { user: 'Fictional Owner' }, user_roles: [role], get_route: () => route,
    ui: { Dialog, form: { on(name, value) { handlers[name] = value; } } }, router: { on(_event, fn) { watchers.push(fn); } },
    model: { can_read: () => false }, msgprint() {},
    call(options) { requests.push(options); return options.type === 'GET' ? Promise.resolve({ message: {} }) : Promise.resolve().then(() => respond(options)); },
  };
  const kingslink_isp = { ui: {} }, context = { kingslink_isp, window: { kingslink_isp, crypto }, crypto, frappe, __: value => value, $: element, Date, Intl };
  vm.createContext(context);
  for (const file of ['isp_ui.js', 'isp_subscription.js']) vm.runInContext(fs.readFileSync(path.join(scripts, file), 'utf8'), context, { filename: file });
  kingslink_isp.ui.status_element = element;
  const frm = {
    doc: { doctype: 'ISP Subscription', name: 'TEST-SUB', modified: 'test-time', configuration_revision: 4, branch: 'TEST-BRANCH', installation_status: 'Complete', closed },
    page: { wrapper: {} }, layout: { wrapper: {} }, dashboard: { clear_headline() {}, set_headline() {} }, buttons: {}, dirty: false, reloads: 0,
    toggle_display() {}, set_df_property() {}, is_new: () => false, is_dirty() { return this.dirty; },
    add_custom_button(label, fn) { this.buttons[label] = fn; }, reload_doc() { this.reloads++; },
  };
  handlers['ISP Subscription'].refresh(frm);
  return { frappe, frm, requests, dialogs, writes: () => requests.filter(r => r.type === 'POST'), respond: fn => { respond = fn; },
    route(value) { route = value; watchers.forEach(fn => fn()); } };
}

test('Close service is Owner-only on an open native Subscriber, and cancel or missing confirmation sends no mutation', async () => {
  for (const [role, closed, allowed] of [['ISP Owner', 0, true], ['System Manager', 0, true], ['ISP Operator', 0, false], ['ISP Finance', 0, false], ['ISP Viewer', 0, false], ['ISP Owner', 1, false]]) {
    const f = fixture(role, closed); assert.equal(typeof f.frm.buttons['Close service'] === 'function', allowed); assert.equal(f.writes().length, 0);
    if (!allowed) continue;
    f.frm.buttons['Close service'](); const dialog = f.dialogs[0]; assert.equal(f.writes().length, 0);
    assert(dialog.options.fields.some(field => field.options?.includes('Invoices and receipts remain; no refund is made')));
    await dialog.save({ reason: 'Fictional service closure', confirmed: 0 }); assert.equal(f.writes().length, 0);
    dialog.hide(); await dialog.save({ reason: 'Fictional service closure', confirmed: 1 }); assert.equal(f.writes().length, 0);
  }
});

test('Close service fences current actor, route, dirty state and configuration, then retries only the frozen UUID and reason', async () => {
  for (const change of [f => { f.frm.doc.configuration_revision = 5; }, f => { f.frappe.session.user = 'Different actor'; }, f => { f.frm.dirty = true; }, f => f.route(['List', 'ISP Subscription'])]) {
    const f = fixture(); f.frm.buttons['Close service'](); const dialog = f.dialogs[0]; change(f);
    await dialog.save({ reason: 'Fictional service closure', confirmed: 1 }); assert.equal(f.writes().length, 0);
  }
  const f = fixture(); f.frm.buttons['Close service'](); const dialog = f.dialogs[0];
  await dialog.save({ reason: 'short', confirmed: 1 }); assert.equal(f.writes().length, 0);
  f.respond(() => { throw { status: 503, message: 'Unconfirmed' }; });
  await dialog.save({ reason: 'Fictional service closure', confirmed: 1 }); const first = f.writes()[0];
  assert.equal(first.method, 'kingslink_isp.operations.close_subscription'); assert.equal(first.args.expected_configuration_revision, 4); assert.equal(first.args.confirmed, 1); assert.match(first.args.request_id, /^[0-9a-f-]{36}$/);
  f.respond(() => ({ message: { subscription: 'TEST-SUB', status: { closed: 1 }, cancelled_installations: [], replayed: true } }));
  await dialog.save({ reason: 'Changed reason after a lost reply', confirmed: 1 }); assert.equal(f.writes()[1].args, first.args); assert.equal(first.args.reason, 'Fictional service closure'); assert.equal(f.frm.reloads, 1);
});
