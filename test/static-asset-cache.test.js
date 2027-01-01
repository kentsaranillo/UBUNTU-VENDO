'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {createStaticAssetCache} = require('../tools/static-asset-cache');

test('default entry and byte budgets bound static asset buffers', () => {
  const cache = createStaticAssetCache(), MiB = 1024 * 1024;
  for (let index = 0; index < 5; index++) cache.set('asset-' + index, Buffer.alloc(4 * MiB, index));
  assert.equal(cache.bytes, 16 * MiB);
  assert.equal(cache.size, 4);
  assert.equal(cache.get('asset-0'), undefined);
  assert.equal(cache.get('asset-4').length, 4 * MiB);
  cache.set('oversized', Buffer.alloc(4 * MiB + 1));
  assert.equal(cache.get('oversized'), undefined);
  assert.equal(cache.bytes, 16 * MiB);
  assert.equal(cache.size, 4);
  cache.clear();
  for (let index = 0; index < 257; index++) cache.set('small-' + index, Buffer.from('x'));
  assert.equal(cache.size, 256);
  assert.equal(cache.bytes, 256);
  assert.equal(cache.get('small-0'), undefined);
  assert.equal(cache.get('small-256').toString(), 'x');
});

test('get refreshes LRU order and misses do not evict hot entries', () => {
  const cache = createStaticAssetCache({maxBytes: 8, maxEntries: 2, maxEntryBytes: 8});
  assert.equal(cache.set('a', Buffer.from('aa')), cache);
  cache.set('b', Buffer.from('bb'));
  assert.equal(cache.get('a').toString(), 'aa');
  assert.equal(cache.get('missing'), undefined);
  cache.set('c', Buffer.from('cc'));
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a').toString(), 'aa');
  assert.equal(cache.get('c').toString(), 'cc');
  assert.equal(cache.size, 2);
  assert.equal(cache.bytes, 4);
});

test('byte pressure evicts as many oldest entries as needed', () => {
  const cache = createStaticAssetCache({maxBytes: 6, maxEntries: 10, maxEntryBytes: 6});
  cache.set('a', Buffer.from('aa')).set('b', Buffer.from('bb')).set('c', Buffer.from('cc'));
  cache.get('a');
  cache.set('d', Buffer.from('dddd'));
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('c'), undefined);
  assert.equal(cache.get('a').toString(), 'aa');
  assert.equal(cache.get('d').toString(), 'dddd');
  assert.equal(cache.size, 2);
  assert.equal(cache.bytes, 6);
});

test('replacements count only current bytes and become most recently used', () => {
  const cache = createStaticAssetCache({maxBytes: 8, maxEntries: 3, maxEntryBytes: 8});
  cache.set('a', Buffer.from('aaa')).set('b', Buffer.from('bbb'));
  cache.set('a', Buffer.from('x'));
  assert.equal(cache.bytes, 4);
  assert.equal(cache.size, 2);
  cache.set('c', Buffer.from('cccccc'));
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a').toString(), 'x');
  assert.equal(cache.bytes, 7);
  cache.set('a', Buffer.from('12345678'));
  assert.equal(cache.get('c'), undefined);
  assert.equal(cache.bytes, 8);
  assert.equal(cache.size, 1);
  assert.equal(cache.get('a').toString(), '12345678');
});

test('oversized insertions and replacements preserve hot entries and recency', () => {
  const cache = createStaticAssetCache({maxBytes: 8, maxEntries: 2, maxEntryBytes: 4});
  cache.set('a', Buffer.from('aa')).set('b', Buffer.from('bb'));
  assert.equal(cache.set('a', Buffer.alloc(5)), cache);
  assert.equal(cache.set('huge', Buffer.alloc(9)), cache);
  assert.equal(cache.bytes, 4);
  assert.equal(cache.size, 2);
  cache.set('c', Buffer.from('cc'));
  assert.equal(cache.get('a'), undefined, 'Rejected replacement must not refresh the oldest entry');
  assert.equal(cache.get('b').toString(), 'bb');
  assert.equal(cache.get('c').toString(), 'cc');
  const smallerTotal = createStaticAssetCache({maxBytes: 2, maxEntries: 2, maxEntryBytes: 8});
  smallerTotal.set('hot', Buffer.from('x')).set('too-big', Buffer.from('xxx'));
  assert.equal(smallerTotal.get('hot').toString(), 'x');
  assert.equal(smallerTotal.size, 1);
});

test('non-buffer values fail before mutation and cannot retain record objects', () => {
  const cache = createStaticAssetCache({maxBytes: 8, maxEntries: 2, maxEntryBytes: 8});
  const record = Object.freeze({id: 7, balance: 123, status: 'active'});
  cache.set('a', Buffer.from('aa')).set('b', Buffer.from('bb'));
  for (const invalid of [record, 'text', new Uint8Array([1]), null, undefined, 42]) {
    assert.throws(() => cache.set('a', invalid), TypeError);
    assert.equal(cache.size, 2);
    assert.equal(cache.bytes, 4);
  }
  cache.set('c', Buffer.from('cc'));
  assert.equal(cache.get('a'), undefined, 'Rejected values must not refresh LRU order');
  assert.deepEqual(record, {id: 7, balance: 123, status: 'active'});
});

test('cache owns bounded copies without mutating input buffers or retaining their backing stores', () => {
  const cache = createStaticAssetCache(), backing = Buffer.alloc(1024 * 1024, 7), input = backing.subarray(10, 14);
  cache.set('slice', input);
  const stored = cache.get('slice');
  assert.deepEqual(stored, Buffer.from([7, 7, 7, 7]));
  assert.notEqual(stored, input);
  assert.notEqual(stored.buffer, input.buffer);
  assert.equal(stored.buffer.byteLength, 4);
  input[0] = 9;
  assert.equal(stored[0], 7);
  cache.set('other', Buffer.from('asset'));
  cache.clear();
  assert.equal(input[0], 9);
  assert.equal(backing[0], 7);
});

test('clear releases all entries and byte accounting before reuse', () => {
  const cache = createStaticAssetCache({maxBytes: 4, maxEntries: 2, maxEntryBytes: 4});
  cache.set('empty', Buffer.alloc(0)).set('full', Buffer.from('1234'));
  assert.equal(cache.size, 2);
  assert.equal(cache.clear(), undefined);
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
  assert.equal(cache.get('empty'), undefined);
  assert.equal(cache.get('full'), undefined);
  cache.set('new', Buffer.from('abcd'));
  assert.equal(cache.bytes, 4);
  assert.equal(cache.get('new').toString(), 'abcd');
  cache.clear(); cache.clear();
  assert.equal(cache.bytes, 0);
});

test('invalid limits fail closed and zero budgets disable retention', () => {
  for (const key of ['maxBytes', 'maxEntries', 'maxEntryBytes']) {
    for (const value of [-1, 1.5, NaN, Infinity, '16', null, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => createStaticAssetCache({[key]: value}), RangeError);
    }
  }
  for (const options of [{maxBytes: 0}, {maxEntries: 0}]) {
    const cache = createStaticAssetCache(options);
    cache.set('asset', Buffer.from('x')).set('empty', Buffer.alloc(0));
    assert.equal(cache.bytes, 0);
    assert.equal(cache.size, 0);
  }
});
