/* Fiber Plant offline store.
 *
 * Pole photos are intentionally kept in IndexedDB instead of localStorage: one
 * watermarked field photo can be several hundred KB and a full offline route can
 * exceed localStorage's small, synchronous quota. The server-side client_key makes
 * every replay idempotent, so a dropped response can never create a duplicate pole.
 */
(function (root) {
  'use strict';
  const DB_NAME = 'kingslink-fiber-offline';
  const DB_VERSION = 1;
  const QUEUE = 'survey_queue';
  const CACHE = 'snapshots';
  const META = 'meta';

  async function requestSync() {
    if (!root.navigator || !navigator.serviceWorker) return false;
    try {
      const registration = await navigator.serviceWorker.ready;
      if (!registration.sync || typeof registration.sync.register !== 'function') return false;
      await registration.sync.register('fiber-pole-survey-sync');
      return true;
    } catch (_) { return false; }
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!root.indexedDB) return reject(new Error('Offline storage is not supported on this device.'));
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(QUEUE)) db.createObjectStore(QUEUE, { keyPath: 'client_key' });
        if (!db.objectStoreNames.contains(CACHE)) db.createObjectStore(CACHE, { keyPath: 'key' });
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'key' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Offline storage could not open.'));
    });
  }

  async function storeRequest(storeName, mode, action) {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode), store = tx.objectStore(storeName);
        let request;
        try { request = action(store); } catch (error) { reject(error); return; }
        tx.oncomplete = () => resolve(request && request.result);
        tx.onerror = () => reject(tx.error || (request && request.error) || new Error('Offline storage failed.'));
        tx.onabort = () => reject(tx.error || new Error('Offline storage was cancelled.'));
      });
    } finally { db.close(); }
  }

  const makeKey = () => root.crypto && crypto.randomUUID
    ? crypto.randomUUID()
    : `fiber-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  async function queueSurvey(payload) {
    const copy = { ...(payload || {}) };
    if (!copy.client_key) copy.client_key = makeKey();
    const old = await getSurvey(copy.client_key).catch(() => null);
    const record = {
      client_key: copy.client_key,
      payload: copy,
      created_at: old && old.created_at || Date.now(),
      updated_at: Date.now(),
      tries: old && old.tries || 0,
      last_error: old && old.last_error || null,
    };
    await storeRequest(QUEUE, 'readwrite', store => store.put(record));
    // Background Sync can upload after connectivity returns even when the app
    // is no longer foregrounded. Page online/focus retries remain the fallback.
    await requestSync();
    return record;
  }

  const getSurvey = key => storeRequest(QUEUE, 'readonly', store => store.get(key));
  const deleteSurvey = key => storeRequest(QUEUE, 'readwrite', store => store.delete(key));
  const putSurvey = record => storeRequest(QUEUE, 'readwrite', store => store.put(record));
  async function listSurveys() {
    const rows = await storeRequest(QUEUE, 'readonly', store => store.getAll());
    return (rows || []).sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
  }

  function pendingPole(record) {
    const b = record.payload || {};
    return {
      ...b,
      id: `offline:${record.client_key}`,
      client_key: record.client_key,
      parent_id: b.parent_client_key ? `offline:${b.parent_client_key}` : b.parent_id,
      upstream_label: null,
      attachment_count: b.attachment && b.attachment.cable_code ? 1 : 0,
      cable_code: b.attachment && b.attachment.cable_code || null,
      survey_cable_type: b.attachment && b.attachment.cable_type || null,
      attachment_core_count: b.attachment && b.attachment.core_count || null,
      attachment_status: b.attachment && b.attachment.status || null,
      attachment_height_m: b.attachment && b.attachment.attachment_height_m || null,
      ground_clearance_m: b.attachment && b.attachment.ground_clearance_m || null,
      photo_count: b.photo_data ? 1 : 0,
      photo_url: b.photo_data || null,
      offline_pending: true,
      offline_error: record.last_error || null,
      created_at: record.created_at,
    };
  }

  async function saveSnapshot(list, asBuilt) {
    return storeRequest(CACHE, 'readwrite', store => store.put({
      key: 'pole-survey', list, asBuilt, cached_at: Date.now(),
    }));
  }
  async function getSnapshot() {
    return storeRequest(CACHE, 'readonly', store => store.get('pole-survey'));
  }

  async function saveAccess(user, access) {
    const previous = await getAccess().catch(() => null);
    return storeRequest(META, 'readwrite', store => store.put({
      key: 'fiber-access', user: user || (previous && previous.user) || null,
      access: access || (previous && previous.access) || null, verified_at: Date.now(),
    }));
  }
  async function getAccess() { return storeRequest(META, 'readonly', store => store.get('fiber-access')); }
  async function clearAccess() { return storeRequest(META, 'readwrite', store => store.delete('fiber-access')); }

  function isNetworkError(error) {
    return root.navigator && navigator.onLine === false
      || error instanceof TypeError
      || /failed to fetch|network|load failed|offline/i.test(String(error && error.message || error || ''));
  }

  root.FiberOffline = {
    makeKey, queueSurvey, getSurvey, deleteSurvey, putSurvey, listSurveys, pendingPole,
    saveSnapshot, getSnapshot, saveAccess, getAccess, clearAccess, isNetworkError, requestSync,
  };
})(window);
