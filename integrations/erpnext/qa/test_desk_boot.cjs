'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'kingslink_isp', 'kingslink_isp', 'public', 'js', 'isp_ui.js'), 'utf8');

function nativeDesk(initialRoute) {
  let route = initialRoute, onRouteChange, nextTimer = 0;
  const timers = new Map(), roots = new Map(), observers = [], resizeListeners = new Set();
  const rootFor = doctype => {
    if (!roots.has(doctype)) roots.set(doctype, { isConnected: true, querySelectorAll: () => [] });
    return roots.get(doctype);
  };
  const window = {
    setTimeout(fn) { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
    addEventListener(name, fn) { if (name === 'resize') resizeListeners.add(fn); },
    removeEventListener(name, fn) { if (name === 'resize') resizeListeners.delete(fn); },
  };
  const context = {
    window,
    document: { getElementById: () => Array.isArray(route) ? rootFor(route[1]) : null },
    kingslink_isp: { ui: {} },
    __: value => value,
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.active = false; observers.push(this); }
      observe(root) { this.root = root; this.active = true; }
      disconnect() { this.active = false; }
    },
    frappe: {
      provide() {}, get_route: () => route,
      router: { on(_event, fn) { onRouteChange = fn; } },
      after_ajax: fn => fn(), sys_defaults: {},
      call() { throw new Error('Desk preparation must not make API calls'); },
    },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'isp_ui.js' });
  return {
    window, observers, resizeListeners, ui: context.kingslink_isp.ui,
    change(next) {
      route = next;
      if (Array.isArray(next) && next[0] === 'List') {
        window.cur_list = { doctype: next[1], page: { wrapper: [rootFor(next[1])] }, get_mobile_columns: () => [] };
      } else if (Array.isArray(next) && next[0] === 'Form') {
        window.cur_frm = { doctype: next[1], doc: { doctype: next[1], name: next[2] }, fields_dict: {}, page: { wrapper: [rootFor(next[1])] } };
      }
      onRouteChange();
    },
    setRoute(next) { route = next; },
    mutate() { observers.at(-1).callback(); },
    flush() { const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()); },
  };
}

test('native Desk boot accepts a null route before the router initializes', () => {
  assert.doesNotThrow(() => nativeDesk(null));
});

test('native Desk boot accepts an unset route without observing an unrelated page', () => {
  const desk = nativeDesk(undefined);
  assert.equal(desk.observers.length, 0);
  assert.equal(desk.resizeListeners.size, 0);
});

test('a scheduled List update safely skips a transient null route', () => {
  const desk = nativeDesk();
  desk.change(['List', 'ISP Plan', 'List']);
  desk.mutate();
  desk.setRoute(null);
  assert.doesNotThrow(() => desk.flush());
});

test('List and Form route changes replace observers and resize listeners, then release them', () => {
  const desk = nativeDesk();
  for (const route of [['List', 'ISP Plan', 'List'], ['List', 'Sales Invoice', 'List'], ['Form', 'Company', 'Fictional Company']]) {
    desk.change(route);
    assert.equal(desk.observers.filter(observer => observer.active).length, 1);
    assert.equal(desk.resizeListeners.size, 1);
  }
  desk.change(null);
  assert.equal(desk.observers.filter(observer => observer.active).length, 0);
  assert.equal(desk.resizeListeners.size, 0);
});

test('a delayed Form update cannot prepare a different document on the same page', () => {
  const desk = nativeDesk();
  let prepared = 0;
  desk.ui.label_native_form_controls = () => prepared++;
  desk.change(['Form', 'Company', 'Fictional Company A']);
  assert.equal(prepared, 1);
  desk.mutate();
  desk.setRoute(['Form', 'Company', 'Fictional Company B']);
  desk.flush();
  assert.equal(prepared, 1);
  desk.setRoute(['Form', 'Company', 'Fictional Company A']);
  desk.window.cur_frm.doc.name = 'Fictional Company B';
  desk.mutate();
  desk.flush();
  assert.equal(prepared, 1);
});
