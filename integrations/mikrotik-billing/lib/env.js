'use strict';
/**
 * Minimal .env loader — zero dependencies.
 * Loads KEY=VALUE lines from a .env file in the project root into process.env
 * (existing env vars win). Supports comments (#) and quoted values.
 */
const fs = require('fs');
const path = require('path');

function loadEnv(file) {
  const envPath = file || path.join(__dirname, '..', '.env');
  let raw;
  try { raw = fs.readFileSync(envPath, 'utf8'); } catch (_) { return {}; }
  const loaded = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
      val = val.slice(1, -1);
    if (!(key in process.env)) { process.env[key] = val; loaded[key] = val; }
  }
  return loaded;
}

module.exports = { loadEnv };
