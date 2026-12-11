'use strict';
/**
 * Auto Update / Deployment — admin-configurable behavior.
 *
 * Settings (stored in the settings table):
 *   deploy_auto      1 = deploy automatically on GitHub push (webhook)
 *   deploy_backup    1 = back up the database before updating
 *   deploy_migrate   1 = run database migrations after pulling
 *   deploy_restart   1 = restart the service automatically after update
 *   deploy_notify    1 = notify on success/failure (SMS if configured, always logged)
 *   deploy_branch    branch to deploy (default: master)
 *   deploy_secret    GitHub webhook secret (required for the webhook to work)
 *   deploy_notify_number  mobile number for SMS notifications
 *
 * Webhook: POST /api/deploy/webhook/github  (public, verified via
 * X-Hub-Signature-256 HMAC — rejected unless deploy_secret is set).
 *
 * Restart note: "Restart Services Automatically" exits the process after a
 * successful update — PM2 (or any supervisor with autorestart) brings it back
 * up on the new code. Without a supervisor, restart manually.
 */
const express = require('express');
const crypto  = require('crypto');
const path    = require('path');
const fs      = require('fs');
const os      = require('os');
const { exec, execFileSync } = require('child_process');
const router  = express.Router();
const db      = require('../db/database');

const ROOT       = path.join(__dirname, '..');
const BACKUP_DIR = path.join(ROOT, 'backups');
const DB_PATH    = process.env.DB_PATH || path.join(ROOT, 'db', 'billing.db');

db.exec(`
  CREATE TABLE IF NOT EXISTS deploy_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trigger_type TEXT,
    commit_hash TEXT,
    commit_message TEXT,
    pusher TEXT,
    status TEXT DEFAULT 'running',
    steps TEXT,
    error TEXT,
    started_at TEXT DEFAULT (datetime('now','localtime')),
    finished_at TEXT
  );
`);

// ── Settings helpers ──────────────────────────────────────────────────────────
const KEYS = ['deploy_auto','deploy_backup','deploy_migrate','deploy_restart','deploy_notify','deploy_branch','deploy_secret','deploy_notify_number','deploy_strategy'];
const DEFAULTS = { deploy_auto:'1', deploy_backup:'1', deploy_migrate:'1', deploy_restart:'1', deploy_notify:'1', deploy_branch:'master', deploy_secret:'', deploy_notify_number:'', deploy_strategy:'reset' };

function getSettings() {
  const out = { ...DEFAULTS };
  try {
    const rows = db.prepare(`SELECT key, value FROM settings WHERE key IN (${KEYS.map(()=>'?').join(',')})`).all(...KEYS);
    rows.forEach(r => { out[r.key] = r.value; });
  } catch (_) {}
  return out;
}
const flag = (s, k) => s[k] === '1' || s[k] === 1 || s[k] === true || s[k] === 'true';

function sh(cmd, timeoutMs = 180000) {
  return new Promise(resolve => {
    exec(cmd, { cwd: ROOT, timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout || '').trim(), err: err ? (String(stderr || '').trim() || err.message) : null }));
  });
}

// ── Deploy pipeline ───────────────────────────────────────────────────────────
let _deploying = false;

async function runDeploy(trigger, meta = {}) {
  if (_deploying) return { ok: false, error: 'A deployment is already in progress' };
  _deploying = true;
  const s = getSettings();
  const steps = [];
  const log = db.prepare(
    'INSERT INTO deploy_log (trigger_type, commit_hash, commit_message, pusher) VALUES (?,?,?,?)'
  ).run(trigger, meta.commit || null, meta.message || null, meta.pusher || null);
  const logId = log.lastInsertRowid;
  const finish = (status, error) => {
    db.prepare("UPDATE deploy_log SET status=?, steps=?, error=?, finished_at=datetime('now','localtime') WHERE id=?")
      .run(status, JSON.stringify(steps), error || null, logId);
    _deploying = false;
  };
  const step = (name, ok, detail) => steps.push({ name, ok, detail: (detail || '').slice(0, 500) });

  try {
    // 1. Backup
    if (flag(s, 'deploy_backup')) {
      try {
        try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) {}
        if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        fs.copyFileSync(DB_PATH, path.join(BACKUP_DIR, 'pre-deploy-' + ts + '.db'));
        step('backup', true, 'pre-deploy-' + ts + '.db');
      } catch (e) { step('backup', false, e.message); throw new Error('Backup failed: ' + e.message); }
    } else step('backup', true, 'skipped (disabled)');

    // 2. Get the latest code from GitHub
    // strategy 'reset' (default, recommended for deployed servers): the server is
    // forced to exactly match GitHub — local file edits are discarded (DB, backups,
    // .env and config are gitignored, so they are always preserved).
    // strategy 'pull': fast-forward only; fails if local files were modified.
    const branch = s.deploy_branch || 'master';
    const strategy = s.deploy_strategy || 'reset';
    // PULL-ONLY: this only downloads code from GitHub. It never runs `git push`,
    // never commits, and never uploads your data. Your DB, config, .env and
    // backups are gitignored, so they are always preserved untouched.
    const before = await sh('git rev-parse --short HEAD');
    if (!before.ok) { step('git', false, before.err); throw new Error('This folder is not a git repository, so there is nothing to update from. Deploy from a git clone of your GitHub repo.'); }
    const fetch_ = await sh(`git fetch origin ${branch}`, 120000);
    if (!fetch_.ok) {
      step('git fetch', false, fetch_.err);
      const auth = /could not read Username|Authentication failed|terminal prompts disabled|Permission denied|fatal: Authentication/i.test(fetch_.err);
      if (auth) throw new Error(
        'GitHub authentication failed — your repository is private and no credentials are stored on this server. ' +
        'Fix it once with a Personal Access Token:  git remote set-url origin https://USERNAME:TOKEN@github.com/kentsaranillo/billing-v1.git  ' +
        '(create a token at github.com → Settings → Developer settings → Personal access tokens, with "repo" read access). Then try Update again.');
      const noRef = /couldn'?t find remote ref|not our ref/i.test(fetch_.err);
      if (noRef) throw new Error(`GitHub has no branch "${branch}". Set the correct branch in the deploy settings (this repo's branch is likely "master" or "main").`);
      throw new Error('git fetch failed: ' + fetch_.err);
    }
    step('git fetch', true, 'downloaded latest (no upload)');
    let updated;
    if (strategy === 'reset') {
      // Force the code to exactly match GitHub. Local *code* edits are discarded
      // (data is gitignored and safe). No push-first needed.
      updated = await sh(`git reset --hard origin/${branch}`);
      if (!updated.ok) { step('git reset', false, updated.err); throw new Error('git reset failed: ' + updated.err); }
      step('safety check', true, 'reset to GitHub (data preserved, nothing uploaded)');
    } else {
      // Fast-forward only. Refuse if local edits would conflict — but still never pushes.
      const dirty = await sh('git status --porcelain -uno');
      if (dirty.ok && dirty.out.trim()) {
        step('safety check', false, dirty.out.split('\n').slice(0, 5).join(', '));
        throw new Error('Local code edits would conflict with a fast-forward update. Switch to the "reset" strategy to overwrite local code with GitHub, or revert the edits. Nothing was changed, and nothing was uploaded.');
      }
      updated = await sh(`git merge --ff-only origin/${branch}`);
      if (!updated.ok) { step('git pull', false, updated.err); throw new Error('git pull failed: ' + updated.err); }
    }
    const after = await sh('git rev-parse --short HEAD');
    const changed = before.out !== after.out;
    step('update code', true, changed ? `${before.out} → ${after.out}` : 'already up to date (' + after.out + ')');

    // 3. Install dependencies (only when something changed)
    if (changed) {
      const npm = await sh('npm install --omit=dev --no-audit --no-fund', 300000);
      step('npm install', npm.ok, npm.ok ? 'ok' : npm.err);
      if (!npm.ok) throw new Error('npm install failed: ' + npm.err);
    } else step('npm install', true, 'skipped (no changes)');

    // 4. Database migration (schema DDL is idempotent — applied by loading modules)
    if (flag(s, 'deploy_migrate') && changed) {
      const mig = await sh(`node -e "require('./db/database'); require('./routes/payroll'); require('./routes/pos'); console.log('migrations ok')"`, 60000);
      step('migrate', mig.ok, mig.ok ? mig.out : mig.err);
      if (!mig.ok) throw new Error('Migration failed: ' + mig.err);
    } else step('migrate', true, changed ? 'skipped (disabled)' : 'skipped (no changes)');

    finish('success');

    // 5. Notify
    if (flag(s, 'deploy_notify')) notifyDeploy(true, trigger, steps, s);

    // 6. Restart (after the response is sent — see caller)
    const willRestart = flag(s, 'deploy_restart') && changed;
    return { ok: true, id: logId, steps, changed, restart: willRestart };
  } catch (e) {
    finish('failed', e.message);
    if (flag(s, 'deploy_notify')) notifyDeploy(false, trigger, steps, s, e.message);
    return { ok: false, id: logId, steps, error: e.message };
  }
}

function notifyDeploy(success, trigger, steps, s, error) {
  const msg = success
    ? `[Deploy] Update OK (${trigger}). ${steps.map(x => x.name + ':' + (x.ok ? 'ok' : 'FAIL')).join(' ')}`
    : `[Deploy] Update FAILED (${trigger}): ${error}`;
  console.log(msg);
  const number = s.deploy_notify_number;
  if (number) {
    try {
      const sms = require('../lib/sms');
      if (sms.provider()) sms.sendSMS({ number, message: msg.slice(0, 300), type: 'deploy' }).catch(() => {});
    } catch (_) {}
  }
}

function scheduleRestart() {
  console.log('[Deploy] Restarting in 2s to apply update…');
  setTimeout(() => process.exit(0), 2000);
}

// ── Routes ────────────────────────────────────────────────────────────────────

// Everything except the GitHub webhook is admin-only
router.use((req, res, next) => {
  if (req.path === '/webhook/github') return next();
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  next();
});

// GET current settings + version (admin)
router.get('/settings', async (req, res) => {
  const s = getSettings();
  const ver = await sh('git log -1 --format="%h %s (%cr)"');
  const branch = await sh('git rev-parse --abbrev-ref HEAD');
  res.json({
    ...s,
    deploy_secret: s.deploy_secret ? '••••••' : '',   // never expose the secret
    current_version: ver.ok ? ver.out.replace(/"/g, '') : 'not a git repository',
    current_branch: branch.ok ? branch.out : null,
  });
});

router.put('/settings', (req, res) => {
  try {
    const upsert = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)');
    for (const k of KEYS) {
      if (!(k in req.body)) continue;
      if (k === 'deploy_secret' && req.body[k] === '••••••') continue;  // unchanged
      let v = req.body[k];
      if (['deploy_auto','deploy_backup','deploy_migrate','deploy_restart','deploy_notify'].includes(k))
        v = (v === true || v === 1 || v === '1' || v === 'true') ? '1' : '0';
      upsert.run(k, String(v ?? ''));
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Manual deploy
router.post('/run', async (req, res) => {
  const result = await runDeploy('manual', { pusher: req.user ? req.user.username : null });
  res.status(result.ok ? 200 : 500).json(result);
  if (result.ok && result.restart) scheduleRestart();
});

// Deployment history
router.get('/log', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM deploy_log ORDER BY id DESC LIMIT 30').all()
      .map(r => ({ ...r, steps: r.steps ? JSON.parse(r.steps) : [] }));
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GitHub webhook — PUBLIC (listed in lib/auth.js PUBLIC_PATHS), HMAC-verified
router.post('/webhook/github', express.json({ limit: '2mb' }), async (req, res) => {
  const s = getSettings();
  if (!s.deploy_secret) return res.status(403).json({ error: 'Webhook disabled: no deploy secret configured' });

  const sig = req.headers['x-hub-signature-256'] || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', s.deploy_secret)
    .update(JSON.stringify(req.body)).digest('hex');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
    return res.status(401).json({ error: 'Invalid signature' });

  const event = req.headers['x-github-event'];
  if (event === 'ping') return res.json({ ok: true, pong: true });
  if (event !== 'push') return res.json({ ok: true, ignored: event });

  const branch = (req.body.ref || '').replace('refs/heads/', '');
  if (branch !== (s.deploy_branch || 'master'))
    return res.json({ ok: true, ignored: 'branch ' + branch });

  if (!flag(s, 'deploy_auto'))
    return res.json({ ok: true, ignored: 'auto deploy disabled' });

  const head = req.body.head_commit || {};
  const result = await runDeploy('webhook', {
    commit: (head.id || '').slice(0, 7),
    message: head.message,
    pusher: (req.body.pusher && req.body.pusher.name) || null,
  });
  res.status(result.ok ? 200 : 500).json(result);
  if (result.ok && result.restart) scheduleRestart();
});

// ═══════════════════════════════════════════════════════════════════════════════
// ZIP-BASED SELF-UPDATER  (no Git required on the client)
// Downloads a versioned release .zip over HTTPS (or accepts a manual upload),
// verifies its SHA-256, backs up code + DB, extracts over the app — preserving
// db/, config/, backups/, logs/, .env, node_modules, uploads — then restarts.
// ═══════════════════════════════════════════════════════════════════════════════
// Folders/files never overwritten by an update (client data & local config).
// NOTE: 'db' is intentionally NOT here — we still want db/database.js (schema code)
// to update — but the copy filter below refuses to touch any *.db data file, so
// the live database is always safe.
const PROTECT = new Set(['config', 'backups', 'logs', 'node_modules', '.git', '.env', 'uploads']);
const isDataFile = p => /\.(db|db-wal|db-shm|sqlite|sqlite3)$/i.test(p);

function currentVersion() {
  try { const p = require.resolve('../package.json'); delete require.cache[p]; return require('../package.json').version || '0.0.0'; }
  catch (_) { return '0.0.0'; }
}
function cmpVer(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x < y ? -1 : 1; }
  return 0;
}
function updSettings() {
  const out = {};
  try { db.prepare("SELECT key,value FROM settings WHERE key IN ('update_manifest_url','update_secret')").all().forEach(r => out[r.key] = r.value); } catch (_) {}
  return out;
}
// Extract using whatever archiver the OS has (bsdtar ships on Win10+/Linux/macOS).
function extractArchive(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const attempts = [
    ['tar', ['-xf', zipPath, '-C', destDir]],
    ['unzip', ['-o', zipPath, '-d', destDir]],
    ['powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `Expand-Archive -Force -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}'`]],
  ];
  let lastErr;
  for (const [cmd, args] of attempts) {
    try { execFileSync(cmd, args, { stdio: 'ignore', windowsHide: true }); return; }
    catch (e) { lastErr = e; }
  }
  throw new Error('Could not unzip — no tar, unzip, or PowerShell available. ' + (lastErr && lastErr.message || ''));
}
// Handle a zip whose files sit inside one top-level folder.
function resolveSrcRoot(dir) {
  if (fs.existsSync(path.join(dir, 'server.js'))) return dir;
  const dirs = fs.readdirSync(dir).filter(e => !e.startsWith('__MACOSX') && (() => { try { return fs.statSync(path.join(dir, e)).isDirectory(); } catch (_) { return false; } })());
  for (const d of dirs) if (fs.existsSync(path.join(dir, d, 'server.js'))) return path.join(dir, d);
  return dir;
}
function copyOver(srcRoot, appRoot) {
  let n = 0;
  for (const entry of fs.readdirSync(srcRoot)) {
    if (PROTECT.has(entry)) continue;
    // filter: never copy a *.db data file over the client's live database
    fs.cpSync(path.join(srcRoot, entry), path.join(appRoot, entry), { recursive: true, force: true, filter: s => !isDataFile(s) });
    n++;
  }
  return n;
}
function backupCode(appRoot) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dest = path.join(BACKUP_DIR, 'code-rollback-' + ts);
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(appRoot)) {
    if (PROTECT.has(entry)) continue;   // rollback keeps code only, not data files
    try { fs.cpSync(path.join(appRoot, entry), path.join(dest, entry), { recursive: true, force: true, filter: s => !isDataFile(s) }); } catch (_) {}
  }
  return path.basename(dest);
}
async function fetchJson(url) { const r = await fetch(url, { redirect: 'follow' }); if (!r.ok) throw new Error('Manifest HTTP ' + r.status); return r.json(); }
async function downloadTo(url, filePath) {
  const r = await fetch(url, { redirect: 'follow' }); if (!r.ok) throw new Error('Download HTTP ' + r.status);
  fs.writeFileSync(filePath, Buffer.from(await r.arrayBuffer()));
}
// Apply a zip already on disk (shared by URL install + manual upload).
function applyZip(zipPath, expectedSha) {
  if (expectedSha) {
    const got = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
    if (got.toLowerCase() !== String(expectedSha).toLowerCase()) throw new Error('Checksum mismatch — download corrupted or tampered.');
  }
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) {}
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  try { fs.copyFileSync(DB_PATH, path.join(BACKUP_DIR, 'pre-update-' + ts + '.db')); } catch (_) {}
  const rollback = backupCode(ROOT);
  const staging = path.join(os.tmpdir(), 'mbupd-' + Date.now());
  extractArchive(zipPath, staging);
  const srcRoot = resolveSrcRoot(staging);
  if (!fs.existsSync(path.join(srcRoot, 'server.js')))
    throw new Error('This ZIP is not a MikroTik Billing release (no server.js at its root).');
  const files = copyOver(srcRoot, ROOT);
  try { fs.rmSync(staging, { recursive: true, force: true }); } catch (_) {}
  return { rollback, files, db_backup: 'pre-update-' + ts + '.db' };
}
function logUpdate(trigger, user, info) {
  try {
    db.prepare("INSERT INTO deploy_log (trigger_type, commit_message, pusher, status, steps, finished_at) VALUES (?,?,?,?,?,datetime('now','localtime'))")
      .run(trigger, 'ZIP update applied (' + info.files + ' items) → v' + currentVersion(), user || null, 'success', JSON.stringify(info));
  } catch (_) {}
}

// GET current version + config
router.get('/update/status', (req, res) => {
  const s = updSettings();
  res.json({ current_version: currentVersion(), manifest_url: s.update_manifest_url || '', has_secret: !!s.update_secret });
});
router.put('/update/config', (req, res) => {
  try {
    const upsert = db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
    if ('manifest_url' in req.body) upsert.run('update_manifest_url', String(req.body.manifest_url || ''));
    if ('secret' in req.body && req.body.secret !== '••••••') upsert.run('update_secret', String(req.body.secret || ''));
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Check the manifest for a newer version
router.post('/update/check', async (req, res) => {
  try {
    const s = updSettings();
    const url = (req.body && req.body.manifest_url) || s.update_manifest_url;
    if (!url) return res.status(400).json({ error: 'No update manifest URL configured.' });
    const m = await fetchJson(url);
    const latest = m.version || m.latest || '0.0.0';
    const cur = currentVersion();
    res.json({
      current: cur, latest, hasUpdate: cmpVer(cur, latest) < 0,
      notes: m.notes || m.changelog || '', zip_url: m.url || m.zip || m.download || '', sha256: m.sha256 || m.checksum || '',
    });
  } catch (e) { res.status(502).json({ error: 'Update check failed: ' + e.message }); }
});
// Download + install from a URL
router.post('/update/apply', async (req, res) => {
  if (_deploying) return res.status(409).json({ error: 'An update is already in progress' });
  _deploying = true;
  try {
    const { zip_url, sha256, restart } = req.body || {};
    if (!zip_url) { _deploying = false; return res.status(400).json({ error: 'zip_url required' }); }
    const tmp = path.join(os.tmpdir(), 'mbupd-dl-' + Date.now() + '.zip');
    await downloadTo(zip_url, tmp);
    const info = applyZip(tmp, sha256);
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    logUpdate('zip-url', req.user && req.user.username, info);
    _deploying = false;
    res.json({ ok: true, ...info, new_version: currentVersion() });
    if (restart !== false) scheduleRestart();
  } catch (e) { _deploying = false; res.status(500).json({ error: e.message }); }
});
// Manual offline upload — raw .zip body
router.post('/update/upload', express.raw({ type: ['application/zip', 'application/octet-stream'], limit: '300mb' }), async (req, res) => {
  if (_deploying) return res.status(409).json({ error: 'An update is already in progress' });
  _deploying = true;
  try {
    if (!req.body || !req.body.length) { _deploying = false; return res.status(400).json({ error: 'No ZIP uploaded' }); }
    const tmp = path.join(os.tmpdir(), 'mbupd-up-' + Date.now() + '.zip');
    fs.writeFileSync(tmp, req.body);
    const info = applyZip(tmp, req.query.sha256 || req.headers['x-sha256']);
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    logUpdate('zip-upload', req.user && req.user.username, info);
    _deploying = false;
    res.json({ ok: true, ...info, new_version: currentVersion() });
    if (req.query.restart !== '0') scheduleRestart();
  } catch (e) { _deploying = false; res.status(500).json({ error: e.message }); }
});

module.exports = router;
