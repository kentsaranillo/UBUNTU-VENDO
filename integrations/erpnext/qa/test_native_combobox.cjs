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
  const controls = ['missing-option', 'valid-option'].map(id => ({
    attributes: { 'aria-activedescendant': id }, getAttribute(name) { return this.attributes[name] ?? null; },
    removeAttribute(name) { delete this.attributes[name]; },
  }));
  const root = { isConnected: true, querySelectorAll(selector) { return selector === "[role='combobox'][aria-activedescendant]" ? controls.filter(c => c.getAttribute('aria-activedescendant') !== null) : []; } };
  const window = {
    cur_frm: { doc: { doctype: 'Payment Entry', name: 'TEST-PAYMENT' }, fields_dict: {} },
    setTimeout(fn) { const id = ++nextTimer; timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); },
    addEventListener() {}, removeEventListener() {},
  };
  const context = {
    kingslink_isp: { ui: {} }, window, __: value => value,
    document: { getElementById(id) { return id === 'page-Payment Entry' ? root : options.has(id) ? {} : null; } },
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
