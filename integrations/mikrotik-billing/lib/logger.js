'use strict';
// One JSON object per line: PM2-readable and ready for log collectors, with
// obvious credential fields redacted and no additional runtime dependency.
const REDACT = /password|secret|token|authorization|cookie|signature|credential|api.?key/i;

function sanitize(value, depth = 0) {
  if (depth > 4) return '[max-depth]';
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  if (Array.isArray(value)) return value.slice(0, 50).map(v => sanitize(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) out[key] = REDACT.test(key) ? '[redacted]' : sanitize(val, depth + 1);
    return out;
  }
  if (typeof value === 'string') return value.slice(0, 4000);
  return value;
}

function write(level, event, details = {}) {
  const line = JSON.stringify({ time: new Date().toISOString(), level, event, ...sanitize(details) }) + '\n';
  (level === 'error' ? process.stderr : process.stdout).write(line);
}

module.exports = {
  debug: (event, details) => write('debug', event, details),
  info:  (event, details) => write('info', event, details),
  warn:  (event, details) => write('warn', event, details),
  error: (event, details) => write('error', event, details),
};
