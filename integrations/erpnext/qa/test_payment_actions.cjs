'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const scripts = path.join(__dirname, '..', 'kingslink_isp', 'kingslink_isp', 'public', 'js');

function fixture(roles = ['ISP Finance']) {
  const handlers = {}, requests = [], opened = [], dialogs = [], elements = [], watchers = [], copied = [], messages = [];
  let route = ['Form', 'ISP Checkout', 'TEST-CHECKOUT'];
  let respond = () => ({ message: { state: 'Review' } });
  const element = markup => { const e = { markup, attributes: {}, value: '',
    addClass() { return this; }, attr(name, value) { this.attributes[name] = value; return this; },
    val(value) { if (!arguments.length) return this.value; this.value = value; return this; }, appendTo() { return this; },
    insertBefore() { return this; }, find() { return this; }, remove() { this.removed = true; return this; },
    on(name, fn) { this[name] = fn; return this; }, text(value) { this.textValue = value; return this; }, prop() { return this; },
  }; elements.push(e); return e; };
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
    router: { on(_event, fn) { watchers.push(fn); } }, call(options) { requests.push(options); return Promise.resolve().then(() => respond(options)); },
    show_alert(message) { messages.push(message); }, msgprint(message) { messages.push(message); }, model: {},
  };
  const context = { kingslink_isp: { ui: {} }, frappe, URL, crypto, window: { crypto, location: { origin: 'http://localhost:8089' }, navigator: { clipboard: { async writeText(value) { copied.push(value); } } }, open(...args) { opened.push(args); } }, __: value => value, $: element, Date, Intl };
  vm.createContext(context);
  for (const file of ['isp_ui.js', 'isp_payments.js']) vm.runInContext(fs.readFileSync(path.join(scripts, file), 'utf8'), context, { filename: file });
  const form = (doctype = 'ISP Checkout', name = 'TEST-CHECKOUT') => ({
    doc: { doctype, name, modified: 'test-modified', checkout_url: 'https://checkout.paymongo.com/fixture', provider_session_id: 'cs_Fixture' },
    page: { wrapper: {} }, layout: { wrapper: {} }, buttons: {}, dirty: false, reloads: 0,
    is_new: () => false, is_dirty() { return this.dirty; }, add_custom_button(label, fn) { this.buttons[label] = fn; }, reload_doc() { this.reloads++; },
  });
  return { ui: context.kingslink_isp.ui, frappe, handlers, requests, opened, dialogs, elements, copied, messages, form,
    route: value => { route = value; }, change(value) { route = value; watchers.forEach(fn => fn()); }, respond: fn => { respond = fn; } };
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

test('native invoice payment-link action is Finance-only, submitted, unpaid, ISP-scoped and does not issue on load or cancel', async () => {
  for (const [roles, fields, expected] of [
    [['ISP Finance'], { docstatus: 1, outstanding_amount: 1299, custom_isp_branch: 'TEST-BRANCH' }, true],
    [['ISP Viewer'], { docstatus: 1, outstanding_amount: 1299, custom_isp_branch: 'TEST-BRANCH' }, false],
    [['ISP Finance'], { docstatus: 0, outstanding_amount: 1299, custom_isp_branch: 'TEST-BRANCH' }, false],
    [['ISP Finance'], { docstatus: 1, outstanding_amount: 0, custom_isp_branch: 'TEST-BRANCH' }, false],
    [['ISP Finance'], { docstatus: 1, outstanding_amount: 1299 }, false],
  ]) {
    const f = fixture(roles), frm = f.form('Sales Invoice', 'TEST-INVOICE'); Object.assign(frm.doc, fields); f.route(['Form', 'Sales Invoice', 'TEST-INVOICE']);
    f.handlers['Sales Invoice'].refresh(frm); assert.equal(typeof frm.buttons['Payment link'] === 'function', expected); assert.equal(f.requests.length, 0);
    if (expected) { frm.buttons['Payment link'](); f.dialogs[0].hide(); await f.dialogs[0].save({ ttl_days: 3 }); assert.equal(f.requests.length, 0); }
  }
});

test('issuing a private link freezes its UUID and expiry, copies only explicitly and wipes URL memory on close or route departure', async () => {
  const f = fixture(); const doc = { name: 'TEST-INVOICE' }, url = 'http://localhost:8089/isp-pay#' + 'A'.repeat(43);
  f.respond(() => { throw { status: 503, message: 'Unconfirmed' }; });
  const dialog = f.ui.payments.issue_link_dialog({ doc }); await dialog.save({ ttl_days: 0 }); assert.equal(f.requests.length, 0);
  await dialog.save({ ttl_days: 3 }); const first = f.requests[0]; assert.equal(first.type, 'POST'); assert.equal(first.method, 'kingslink_isp.customer_payments.issue_link');
  const response = { url, link: 'TEST-LINK', expires_at: '2026-12-18 12:00:00', public_checkout_configured: false };
  f.respond(() => ({ message: response })); await dialog.save({ ttl_days: 7 }); assert.equal(f.requests[1].args, first.args); assert.equal(first.args.ttl_days, 3);
  const result = f.dialogs[1], input = f.elements.find(e => String(e.markup).includes("type='password'"));
  assert.equal(response.url, ''); assert.equal(input.val(), url); assert.equal(f.copied.length, 0); assert.equal(f.opened.length, 0);
  await result.options.primary_action(); assert.equal(f.copied[0], url);
  result.hide(); assert.equal(input.val(), ''); assert.equal(result.$wrapper.removed, true);
  await result.options.primary_action(); result.options.secondary_action(); assert.equal(f.copied.length, 1); assert.equal(f.opened.length, 0);
  const next = f.ui.payments.link_result_dialog({ url, expires_at: '2026-12-18 12:00:00', public_checkout_configured: true });
  next.options.secondary_action(); assert.equal(f.opened[0][2], 'noopener,noreferrer');
  f.change(['List', 'Sales Invoice']); assert.equal(f.elements.filter(e => String(e.markup).includes("type='password'")).every(e => e.val() === ''), true);
  assert.equal(f.messages.some(m => JSON.stringify(m).includes('A'.repeat(43))), false);
});

test('a late link issue reply after route departure clears the returned capability without opening or copying it', async () => {
  const f = fixture(); let resolve;
  f.respond(() => new Promise(done => { resolve = done; }));
  const dialog = f.ui.payments.issue_link_dialog({ doc: { name: 'TEST-INVOICE' } }), pending = dialog.save({ ttl_days: 3 });
  await Promise.resolve(); f.change(['List', 'Sales Invoice']);
  const reply = { url: '/isp-pay#' + 'B'.repeat(43), expires_at: '2026-12-18 12:00:00' }; resolve({ message: reply }); await pending;
  assert.equal(reply.url, ''); assert.equal(f.dialogs.length, 1); assert.equal(f.opened.length, 0); assert.equal(f.copied.length, 0);
});

test('portal revocation requires explicit confirmation and the current revision without claiming provider expiry', async () => {
  const f = fixture(), frm = f.form('ISP Payment Link', 'TEST-LINK'); frm.doc.revision = 5; f.route(['Form', 'ISP Payment Link', 'TEST-LINK']);
  f.handlers['ISP Payment Link'].refresh(frm); assert.equal(f.requests.length, 0); frm.buttons['Revoke portal link'](); const dialog = f.dialogs[0];
  assert(dialog.options.fields.some(field => field.options?.includes('does not expire a hosted checkout session')));
  await dialog.save({ confirmed: 0 }); assert.equal(f.requests.length, 0);
  f.respond(() => ({ message: { revoked: true, revision: 6 } })); await dialog.save({ confirmed: 1 });
  assert.equal(f.requests[0].method, 'kingslink_isp.customer_payments.revoke_link'); assert.equal(f.requests[0].type, 'POST'); assert.equal(f.requests[0].args.expected_revision, 5); assert.equal(frm.reloads, 1);
  const viewer = fixture(['ISP Operator']), viewerForm = viewer.form('ISP Payment Link', 'TEST-LINK'); viewer.handlers['ISP Payment Link'].refresh(viewerForm); assert.equal(Object.keys(viewerForm.buttons).length, 0);
});

test('closing a checkout is offered only for definitive approved 4xx rejections without payment evidence', async () => {
  const f = fixture();
  for (const code of [400, 401, 403, 404, 405, 415, 422]) assert.equal(f.ui.payments.can_close_rejected({ state: 'Failed', error_code: 'PROVIDER_HTTP_' + code }), true);
  for (const change of [{ state: 'Uncertain' }, { state: 'Review' }, { state: 'Closed' }, { error_code: 'PROVIDER_HTTP_429' }, { error_code: 'PROVIDER_HTTP_500' }, { provider_session_id: 'cs_Fixture' }, { provider_payment_id: 'pay_Fixture' }, { payment_entry: 'TEST-RECEIPT' }]) assert.equal(f.ui.payments.can_close_rejected({ state: 'Failed', error_code: 'PROVIDER_HTTP_422', ...change }), false);
  const frm = f.form(); Object.assign(frm.doc, { state: 'Failed', error_code: 'PROVIDER_HTTP_422', provider_session_id: '' }); f.handlers['ISP Checkout'].refresh(frm);
  assert.equal(typeof frm.buttons['Close rejected attempt'], 'function'); assert.equal(f.requests.length, 0); frm.buttons['Close rejected attempt'](); const dialog = f.dialogs[0];
  await dialog.save({ reason: 'short', confirmed: 1 }); assert.equal(f.requests.length, 0);
  f.respond(() => ({ message: { state: 'Closed' } })); await dialog.save({ reason: 'Fictional route configuration was rejected', confirmed: 1 });
  assert.equal(f.requests[0].method, 'kingslink_isp.payments.close_rejected_checkout'); assert.equal(f.requests[0].args.expected_modified, 'test-modified'); assert.equal('paid' in f.requests[0].args, false); assert.equal(frm.reloads, 1);
});
