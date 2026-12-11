'use strict';
/**
 * Build a complete UPDATE RELEASE in one command.
 *
 * It:
 *   1. (optional) bumps the version in package.json
 *   2. builds a clean, data-free package ZIP  (reuses scripts/build-installer.js)
 *   3. computes the ZIP's SHA-256
 *   4. writes dist/version.json — the update manifest the app's Updates page reads
 *
 * The ZIP contains db/database.js (schema code) but NO database, NO .env,
 * NO node_modules, NO backups — exactly what the in-app ZIP updater expects.
 *
 * Usage:
 *   node scripts/build-release.js
 *   node scripts/build-release.js --version 1.2.0 --notes "What changed" --url https://updates.example.com/releases/
 *   npm run release -- --version 1.2.0 --notes "..." --url https://host/releases/
 *
 * Then upload BOTH of these to any HTTPS host and point the Updates page at the manifest:
 *   dist/mikrotik-billing-<version>.zip
 *   dist/version.json
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const PKG = path.join(ROOT, 'package.json');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return (v && !v.startsWith('--')) ? v : def;
}

// 1 ── version (bump package.json if --version given, else use current) ─────────
const pkg = JSON.parse(fs.readFileSync(PKG, 'utf8'));
let version = arg('version', null);
if (version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) { console.error('  ✗ --version must be like 1.2.3'); process.exit(1); }
  pkg.version = version;
  fs.writeFileSync(PKG, JSON.stringify(pkg, null, 2) + '\n');
  console.log('  package.json version → ' + version);
} else {
  version = pkg.version || '0.0.0';
}
const notes = arg('notes', 'Update ' + version);
let baseUrl = arg('url', 'https://YOUR-SERVER/releases/');

// 2 ── build clean staged package + archive (reuse the installer builder) ───────
console.log('  Building clean package (scripts/build-installer.js)…');
execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-installer.js')], { cwd: ROOT, stdio: 'inherit' });

const stage = path.join(DIST, 'mikrotik-billing');
let zipPath = path.join(DIST, 'mikrotik-billing.zip');
if (!fs.existsSync(zipPath)) { console.log('  Archiving staged folder…'); makeZip(stage, zipPath); }
if (!fs.existsSync(zipPath)) { console.error('  ✗ Could not create the ZIP — need tar, zip, or PowerShell available.'); process.exit(1); }

// version-stamped copy
const finalZip = path.join(DIST, 'mikrotik-billing-' + version + '.zip');
fs.copyFileSync(zipPath, finalZip);

// 3 ── checksum ─────────────────────────────────────────────────────────────────
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(finalZip)).digest('hex');

// 4 ── manifest ─────────────────────────────────────────────────────────────────
if (baseUrl && !/\/$/.test(baseUrl)) baseUrl += '/';
const manifest = {
  version,
  notes,
  url: baseUrl + path.basename(finalZip),
  sha256,
  released: new Date().toISOString().slice(0, 10),
};
fs.writeFileSync(path.join(DIST, 'version.json'), JSON.stringify(manifest, null, 2) + '\n');

const sizeMB = (fs.statSync(finalZip).size / 1048576).toFixed(2);
console.log('\n  ✔ Release ready in dist/:');
console.log('    ZIP        ' + path.basename(finalZip) + '  (' + sizeMB + ' MB)');
console.log('    SHA-256    ' + sha256);
console.log('    Manifest   version.json  →  ' + manifest.url);
console.log('\n  Next: upload BOTH files to your HTTPS host, then paste the version.json URL');
console.log('  into the app\'s Updates page and click Check for Updates.');
if (/YOUR-SERVER/.test(manifest.url))
  console.log('\n  Tip: re-run with  --url https://your-host/releases/  so version.json has the real link.');

// ── cross-platform folder → zip fallback (only if build-installer didn't make one) ──
function makeZip(srcDir, outZip) {
  const base = path.basename(srcDir);
  const attempts = [
    ['tar', ['-a', '-c', '-f', outZip, '-C', DIST, base]],           // bsdtar (Win10+/macOS)
    ['zip', ['-r', outZip, base]],                                    // Linux/macOS zip, cwd=DIST
    ['powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `Compress-Archive -Force -Path '${srcDir.replace(/'/g, "''")}' -DestinationPath '${outZip.replace(/'/g, "''")}'`]],
  ];
  for (const [cmd, args] of attempts) {
    try { execFileSync(cmd, args, { cwd: DIST, stdio: 'ignore' }); if (fs.existsSync(outZip)) return; } catch (_) {}
  }
}
