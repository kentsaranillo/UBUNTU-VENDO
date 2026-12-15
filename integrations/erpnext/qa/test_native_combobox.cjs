'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'kingslink_isp', 'kingslink_isp', 'public', 'js', 'isp_ui.js'), 'utf8');

function fixture() {
  const options = new Set(['valid-option']), timers = new Map(), observers = [];
  let route = ['Form', 'Payment Entry', 'TEST-PAYMENT'], routeChanged, nextTimer = 0;
  const popup = { getAttribute: name => name === 'role' ? 'listbox' : null }, otherPopup = { getAttribute: name => name === 'role' ? 'listbox' : null };
  const nodes = new Map([['native-popup', popup], ['other-popup', otherPopup], ['foreign-popup', { getAttribute: () => 'listbox' }], ['not-a-listbox', { getAttribute: () => 'region' }]]);
  const controls = [
    { 'aria-activedescendant': 'missing-option' }, { 'aria-activedescendant': 'valid-option' },
    { 'aria-owns': 'native-popup' }, { 'aria-owns': 'native-popup', 'aria-controls': 'missing-controls' },
    { 'aria-owns': 'native-popup', 'aria-controls': 'other-popup' }, { 'aria-owns': 'foreign-popup' }, { 'aria-owns': 'not-a-listbox' },
  ].map(attributes => ({
    attributes, getAttribute(name) { return this.attributes[name] ?? null; }, setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
  }));
  const root = { isConnected: true, contains: node => node === popup || node === otherPopup,
    querySelectorAll(selector) {
      for (const attribute of ['aria-activedescendant', 'aria-owns', 'aria-controls']) if (selector === `[role='combobox'][${attribute}]`) return controls.filter(c => c.getAttribute(attribute) !== null);
      return [];
    } };
  const window = {
    cur_frm: { doc: { doctype: 'Payment Entry', name: 'TEST-PAYMENT' }, fields_dict: {} },
    setTimeout(fn) { const id = ++nextTimer; timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); },
    addEventListener() {}, removeEventListener() {},
  };
  const context = {
    kingslink_isp: { ui: {} }, window, __: value => value,
    document: { getElementById(id) { return id === 'page-Payment Entry' ? root : nodes.get(id) || (options.has(id) ? {} : null); } },
    MutationObserver: class { constructor(fn) { this.callback = fn; this.active = false; observers.push(this); } observe() { this.active = true; } disconnect() { this.active = false; } },
    frappe: { provide() {}, get_route: () => route, router: { on(_event, fn) { routeChanged = fn; } }, after_ajax: fn => fn() },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: 'isp_ui.js' });
  return { controls, observers, options, change(next) { route = next; routeChanged(); }, flush() { const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()); } };
}

test('native Form preparation removes only a missing active option and preserves a valid one', () => {
  const f = fixture();
  assert.equal(f.controls[0].getAttribute('aria-activedescendant'), null);
  assert.equal(f.controls[1].getAttribute('aria-activedescendant'), 'valid-option');
  f.options.delete('valid-option'); f.observers[0].callback(); f.flush();
  assert.equal(f.controls[1].getAttribute('aria-activedescendant'), null);
});

test('a queued autocomplete cleanup cannot modify the old Form after route departure', () => {
  const f = fixture(); f.options.delete('valid-option'); f.observers[0].callback();
  f.change(['List', 'Payment Entry']); f.flush();
  assert.equal(f.controls[1].getAttribute('aria-activedescendant'), 'valid-option');
  assert.equal(f.observers.filter(observer => observer.active).length, 0);
});

test('native combobox controls derive only from its real current listbox and preserve valid native controls', () => {
  const f = fixture();
  assert.equal(f.controls[2].getAttribute('aria-controls'), 'native-popup');
  assert.equal(f.controls[3].getAttribute('aria-controls'), 'native-popup');
  assert.equal(f.controls[4].getAttribute('aria-controls'), 'other-popup');
  assert.equal(f.controls[5].getAttribute('aria-controls'), null, 'a different form popup must not be linked');
  assert.equal(f.controls[6].getAttribute('aria-controls'), null, 'the existing target must be a listbox');
});

test('route departure restores only helper-owned controls attributes and preserves subsequent native changes', () => {
  const f = fixture(); f.controls[2].setAttribute('aria-controls', 'other-popup');
  f.change(['List', 'Payment Entry']);
  assert.equal(f.controls[2].getAttribute('aria-controls'), 'other-popup');
  assert.equal(f.controls[3].getAttribute('aria-controls'), 'missing-controls');
  assert.equal(f.controls[4].getAttribute('aria-controls'), 'other-popup');
  const fresh = fixture(); fresh.change(null); assert.equal(fresh.controls[2].getAttribute('aria-controls'), null);
});
