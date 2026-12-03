'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const {createSystemUpdates} = require('../system-updates');
async function fixture(t, extra = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vendo-updates-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  await fs.mkdir(path.join(root, 'requests')); await fs.mkdir(path.join(root, 'status'));
  await fs.writeFile(path.join(root, 'package.json'), '{"version":"0.5.9"}');
  const urls = [], sha = 'a'.repeat(40);
  const instance = createSystemUpdates({root, requests: path.join(root, 'requests'), statuses: path.join(root, 'status'), ready: async () => true, activeCoins: async () => false,
    fetch: async url => { urls.push(url); return {ok: true, text: async () => JSON.stringify(url.includes('git/ref/heads/main') ? {object:{sha}} : {version: '0.5.10'})}; }, ...extra});
  return {root, urls, sha, ...instance};
}
test('status never contacts GitHub; concurrent checks share a pinned, cached release', async t => {
  const f = await fixture(t); assert.equal((await f.status()).latest, null); assert.equal(f.urls.length, 0);
  await Promise.all([f.check(), f.check(), f.check()]); await f.check(); assert.equal(f.urls.length, 2);
  assert.equal(f.urls[0], 'https://api.github.com/repos/kentsaranillo/UBUNTU-VENDO/git/ref/heads/main');
  assert.equal(f.urls[1], `https://raw.githubusercontent.com/kentsaranillo/UBUNTU-VENDO/${f.sha}/package.json`);
});
test('queue contains only checked commit and actor; duplicate click is rejected', async t => {
  const f = await fixture(t); await f.check();
  const results = await Promise.allSettled([f.install(f.sha, 'owner'), f.install(f.sha, 'owner')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const files = await fs.readdir(path.join(f.root, 'requests')); assert.equal(files.length, 1);
  const job = JSON.parse(await fs.readFile(path.join(f.root, 'requests', files[0]), 'utf8'));
  assert.deepEqual(Object.keys(job), ['id', 'commit', 'requested_by']); assert.equal(job.commit, f.sha);
  assert.equal((await f.status()).busy, true);
});
test('active coin insertion, unchecked commit and missing worker cannot queue', async t => {
  const active = await fixture(t, {activeCoins: async () => true}); await active.check();
  await assert.rejects(active.install(active.sha, 'admin'), /Coin insertion/);
  assert.deepEqual(await fs.readdir(path.join(active.root, 'requests')), []);
  const missing = await fixture(t, {ready: async () => false}); await assert.rejects(missing.install(missing.sha, 'admin'), /not installed/);
  const changed = await fixture(t); await assert.rejects(changed.install('b'.repeat(40), 'admin'), /GitHub changed/);
});
test('completed job survives helper restart and installed commit cannot reinstall', async t => {
  const f = await fixture(t); await f.check();
  await fs.writeFile(path.join(f.root, '.release.json'), JSON.stringify({repo: 'kentsaranillo/UBUNTU-VENDO', commit: f.sha}));
  await fs.writeFile(path.join(f.root, 'status/latest.json'), JSON.stringify({id: 'c'.repeat(32), phase: 'complete', progress: 100}));
  const state = await f.status(); assert.equal(state.available, false); assert.equal(state.busy, false); assert.equal(state.job.phase, 'complete');
  await assert.rejects(f.install(f.sha, 'admin'), /already installed/);
});
test('GitHub failures and malformed SHA cannot create an update', async t => {
  const bad = await fixture(t, {fetch: async () => ({ok: true, text: async () => '{"object":{"sha":"../../etc/passwd"}}'})});
  await assert.rejects(bad.check(), /invalid commit/);
  const limited = await fixture(t, {fetch: async () => ({ok: false, status: 403})}); await assert.rejects(limited.check(), /rate limit/);
});
test('only full administrators can write system updates; viewer is read only', () => {
  const fsSync = require('node:fs'), vm = require('node:vm');
  const source = fsSync.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const definition = source.slice(source.indexOf('  function adminCan('), source.indexOf('  const staffRoute ='));
  const context = {normalizedAdminRole: x => x, adminEndpointGroup: () => 'system', FULL_ACCESS_ROLES: new Set(['owner', 'admin']), ROLE_READ_GROUPS: {technician: new Set(['firmware'])}};
  vm.createContext(context); vm.runInContext(definition, context);
  for (const role of ['viewer', 'technician', 'seller', 'collector']) assert.equal(context.adminCan({role}, 'POST', '/api/admin/system/updates/install'), false);
  for (const role of ['owner', 'admin']) assert.equal(context.adminCan({role}, 'POST', '/api/admin/system/updates/install'), true);
});
