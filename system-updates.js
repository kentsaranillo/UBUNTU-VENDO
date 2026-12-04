'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const {randomBytes} = require('node:crypto');
const {execFile} = require('node:child_process');
const REPO = 'kentsaranillo/UBUNTU-VENDO';
const terminal = new Set(['complete', 'failed', 'rollback_failed']);
function failure(message, status = 409) { return Object.assign(new Error(message), {status}); }
function createSystemUpdates(options = {}) {
  const root = options.root || __dirname;
  const requests = options.requests || '/run/debian-vendoos/update-requests';
  const statuses = options.statuses || '/var/lib/vendoos-updater/status';
  const fetcher = options.fetch || globalThis.fetch;
  const ready = options.ready || (() => new Promise(resolve => execFile('systemctl', ['is-active', '--quiet', 'vendo-update.path'], {timeout: 2000}, error => resolve(!error))));
  let latest = null, checking = null, submitting = false, activeId = null;
  async function readJson(file) { try { const value = await fs.readFile(file, 'utf8'); return value.length < 32768 ? JSON.parse(value) : null; } catch { return null; } }
  async function github(url) {
    const response = await fetcher(url, {headers: {'Accept': 'application/vnd.github+json', 'User-Agent': 'VendoOS-Updater'}, signal: AbortSignal.timeout(15000)});
    if (!response.ok) throw failure(response.status === 403 || response.status === 429 ? 'GitHub rate limit reached. Try again later.' : 'Cannot check GitHub. Check server internet access.', 502);
    const body = await response.text();
    if (body.length > 100000) throw failure('Unexpected GitHub response.', 502);
    return JSON.parse(body);
  }
  async function check() {
    if (checking) return checking;
    if (latest && Date.now() - latest.checked_at_ms < 60000) return latest;
    checking = (async () => {
      const ref = await github(`https://api.github.com/repos/${REPO}/git/ref/heads/main`);
      const commit = {sha: ref.object?.sha};
      if (!/^[a-f0-9]{40}$/.test(commit.sha || '')) throw failure('GitHub returned an invalid commit.', 502);
      const pkg = await github(`https://raw.githubusercontent.com/${REPO}/${commit.sha}/package.json`);
      if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(pkg.version || '')) throw failure('GitHub version is invalid.', 502);
      latest = {commit: commit.sha, version: pkg.version, checked_at_ms: Date.now()};
      return latest;
    })().finally(() => { checking = null; });
    return checking;
  }
  async function status() {
    const pkg = await readJson(path.join(root, 'package.json'));
    const marker = await readJson(path.join(root, '.release.json'));
    let commit = marker?.repo === REPO && /^[a-f0-9]{40}$/.test(marker.commit || '') ? marker.commit : null;
    if (!commit) {
      try { const source = await fs.readFile(path.join(root, 'INSTALL-SOURCE'), 'utf8'); if (source.includes(REPO)) commit = source.match(/\b[a-f0-9]{40}\b/)?.[0] || null; } catch {}
    }
    let job = await readJson(path.join(statuses, 'latest.json'));
    if (activeId && job?.id !== activeId) job = {id: activeId, phase: 'queued', progress: 0, message: 'Waiting for update service.'};
    if (job && terminal.has(job.phase)) activeId = null;
    const busy = Boolean(job && !terminal.has(job.phase));
    return {repo: REPO, branch: 'main', current: {version: pkg?.version || 'unknown', commit}, latest, available: Boolean(latest && latest.commit !== commit), worker_ready: await ready(), busy, job};
  }
  async function install(commit, user) {
    if (submitting) throw failure('An update is already being queued.');
    submitting = true;
    try {
      const state = await status();
      if (!state.worker_ready) throw failure('Update service is not installed or running.', 503);
      if (state.busy || (await fs.readdir(requests)).some(name => name.endsWith('.request'))) throw failure('An update is already running.');
      const checked = await check();
      if (commit !== checked.commit) throw failure('GitHub changed. Check for updates again.');
      if (state.current.commit === commit) throw failure('This commit is already installed.');
      if(options.activeNetwork&&await options.activeNetwork())throw failure('Confirm or roll back the pending network change before updating.');
      if (await options.activeCoins()) throw failure('Coin insertion is active. Wait until it finishes, then update.');
      const id = randomBytes(16).toString('hex');
      const temporary = path.join(requests, id + '.tmp');
      await fs.writeFile(temporary, JSON.stringify({id, commit, requested_by: String(user).slice(0, 80)}), {mode: 0o600, flag: 'wx'});
      await fs.rename(temporary, path.join(requests, id + '.request'));
      activeId = id;
      return {id, phase: 'queued', progress: 0, message: 'Update queued. Keep this page open to follow progress.'};
    } finally { submitting = false; }
  }
  return {status, check, install};
}
module.exports = {createSystemUpdates};
