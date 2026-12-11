'use strict';

const db = require('../db/database');

db.exec(`CREATE TABLE IF NOT EXISTS ops_health (
  component TEXT PRIMARY KEY,
  status TEXT DEFAULT 'unknown',
  message TEXT,
  success_count INTEGER DEFAULT 0,
  error_count INTEGER DEFAULT 0,
  consecutive_failures INTEGER DEFAULT 0,
  last_success_at TEXT,
  last_error_at TEXT,
  updated_at TEXT DEFAULT (datetime('now','localtime'))
)`);

function recordSuccess(component, message) {
  db.prepare(`INSERT INTO ops_health (component,status,message,success_count,consecutive_failures,last_success_at,updated_at)
    VALUES (?,'ok',?,1,0,datetime('now','localtime'),datetime('now','localtime'))
    ON CONFLICT(component) DO UPDATE SET status='ok',message=excluded.message,
      success_count=ops_health.success_count+1,consecutive_failures=0,
      last_success_at=excluded.last_success_at,updated_at=excluded.updated_at`).run(component, String(message || 'ok').slice(0, 500));
}

function recordError(component, error) {
  const message = error && error.message ? error.message : String(error || 'error');
  db.prepare(`INSERT INTO ops_health (component,status,message,error_count,consecutive_failures,last_error_at,updated_at)
    VALUES (?,'error',?,1,1,datetime('now','localtime'),datetime('now','localtime'))
    ON CONFLICT(component) DO UPDATE SET status='error',message=excluded.message,
      error_count=ops_health.error_count+1,consecutive_failures=ops_health.consecutive_failures+1,
      last_error_at=excluded.last_error_at,updated_at=excluded.updated_at`).run(component, message.slice(0, 500));
}

function snapshot() {
  return db.prepare('SELECT * FROM ops_health ORDER BY component').all();
}

module.exports = { recordSuccess, recordError, snapshot };
