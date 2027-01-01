'use strict';

const MiB = 1024 * 1024;

function createStaticAssetCache({maxBytes = 16 * MiB, maxEntries = 256, maxEntryBytes = 4 * MiB} = {}) {
  for (const limit of [maxBytes, maxEntries, maxEntryBytes]) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid static asset cache limit');
  }
  const entries = new Map();
  let bytes = 0;
  const cache = {
    get size() { return entries.size; },
    get bytes() { return bytes; },
    get(key) {
      if (!entries.has(key)) return undefined;
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key, value) {
      if (!Buffer.isBuffer(value)) throw new TypeError('Static asset cache values must be Buffers');
      // Reject before changing recency or removing a previously cached value.
      if (!maxEntries || !maxBytes || value.length > maxEntryBytes || value.length > maxBytes) return cache;
      // Own exactly these bytes: a tiny Buffer view must not retain a huge source
      // allocation. Callers must treat returned asset buffers as read-only.
      const owned = Buffer.allocUnsafeSlow(value.length);
      value.copy(owned);
      const previous = entries.get(key);
      if (previous !== undefined) {
        bytes -= previous.length;
        entries.delete(key);
      }
      while (entries.size >= maxEntries || bytes > maxBytes - owned.length) {
        const oldest = entries.keys().next().value;
        bytes -= entries.get(oldest).length;
        entries.delete(oldest);
      }
      entries.set(key, owned);
      bytes += owned.length;
      return cache;
    },
    clear() {
      entries.clear();
      bytes = 0;
    }
  };
  return cache;
}

module.exports = {createStaticAssetCache};
