'use strict';
/**
 * Date helpers — always LOCAL time.
 * new Date().toISOString().split('T')[0] returns the UTC date, which in
 * UTC+8 is the PREVIOUS day between midnight and 8 AM. Use these instead.
 */
function localDateStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function localMonthStr(d = new Date()) {
  return localDateStr(d).slice(0, 7);
}
// 'YYYY-MM-DD HH:MM:SS' in LOCAL time (matches SQLite datetime('now','localtime'))
function localDateTimeStr(d = new Date()) {
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${localDateStr(d)} ${hh}:${mm}:${ss}`;
}
module.exports = { localDateStr, localMonthStr, localDateTimeStr };
