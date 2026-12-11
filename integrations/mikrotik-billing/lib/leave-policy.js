'use strict';

function validDate(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3];
}

function shiftDay(value, amount) {
  const [y, m, d] = String(value).split('-').map(Number);
  const next = new Date(y, m - 1, d + amount);
  return next.getFullYear() + '-' + String(next.getMonth() + 1).padStart(2, '0') + '-' + String(next.getDate()).padStart(2, '0');
}

function classify(type) {
  const raw = String(type || '').trim();
  const upper = raw.toUpperCase();
  if (upper === 'VL' || upper === 'VACATION' || upper === 'VACATION LEAVE')
    return { normalized: 'VL', column: 'vl', paid: true };
  if (upper === 'SL' || upper === 'SICK' || upper === 'SICK LEAVE')
    return { normalized: 'SL', column: 'sl', paid: true };
  if (upper === 'EMERGENCY' || upper === 'EL' || upper === 'EMERGENCY LEAVE')
    return { normalized: 'Emergency', column: 'vl', paid: true };
  if (upper === 'UNPAID' || upper === 'LWOP' || upper === 'LEAVE WITHOUT PAY' || upper === 'UNPAID LEAVE')
    return { normalized: 'Unpaid', column: null, paid: false };
  return null;
}

function workdays(db, employeeId, start, end) {
  const row = db.prepare(`SELECT ws.work_days FROM employees e
    LEFT JOIN work_schedules ws ON ws.id=e.schedule_id WHERE e.id=?`).get(employeeId) || {};
  const dows = new Set(String(row.work_days || '').split(',').map(s => s.trim()).filter(Boolean));
  const holiday = db.prepare('SELECT 1 AS h FROM holidays WHERE date=?');
  const out = [];
  for (let date = String(start); date && date <= String(end); date = shiftDay(date, 1)) {
    const [y, m, d] = date.split('-').map(Number);
    if (dows.size && !dows.has(String(new Date(y, m - 1, d).getDay()))) continue;
    if (holiday.get(date)) continue;
    out.push(date);
  }
  return out;
}

function pendingReserved(db, employeeId, year, column, excludeId) {
  if (!column) return 0;
  const rows = db.prepare(`SELECT id,leave_type,start_date,end_date FROM leave_requests
    WHERE employee_id=? AND status='pending' AND substr(start_date,1,4)=? AND (? IS NULL OR id<>?)`)
    .all(employeeId, String(year), excludeId || null, excludeId || null);
  let total = 0;
  for (const row of rows) {
    const kind = classify(row.leave_type);
    if (kind && kind.column === column) total += workdays(db, employeeId, row.start_date, row.end_date).length;
  }
  return total;
}

function credit(db, employeeId, year, column, excludeId) {
  const row = db.prepare('SELECT * FROM leave_balances WHERE employee_id=? AND year=?').get(employeeId, year);
  const grant = row ? Number(row[column + '_balance'] || 0) : 0;
  const used = row ? Number(row[column + '_used'] || 0) : 0;
  const pending = pendingReserved(db, employeeId, year, column, excludeId);
  return { grant, used, pending, available: Math.max(0, grant - used - pending) };
}

module.exports = { validDate, classify, workdays, credit };
