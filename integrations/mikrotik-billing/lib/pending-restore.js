'use strict';

const fs = require('fs');
const path = require('path');
const { validateSqliteFile } = require('./backup-safety');

function applyPending(dbPath) {
  const target = path.resolve(dbPath);
  const pending = target + '.restore-pending';
  if (!fs.existsSync(pending)) return false;
  validateSqliteFile(pending);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const previous = target + '.prev';
  if (fs.existsSync(target)) fs.copyFileSync(target, previous);
  // Old WAL/SHM files belong to the previous database and must never be replayed
  // into the restored snapshot.
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = target + suffix;
    const oldSidecar = previous + suffix;
    if (fs.existsSync(oldSidecar)) fs.unlinkSync(oldSidecar);
    if (fs.existsSync(sidecar)) fs.renameSync(sidecar, oldSidecar);
  }
  fs.renameSync(pending, target);
  console.warn('[Backup] Applied validated pending database restore; previous DB saved as ' + previous);
  return true;
}

module.exports = { applyPending };
