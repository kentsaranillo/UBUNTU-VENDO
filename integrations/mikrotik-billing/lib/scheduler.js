'use strict';
/**
 * Simple job scheduler — no external dependencies.
 * Supports: interval and daily (at a fixed hour) jobs.
 * Schedules persist to config/scheduler-config.json.
 */

var fs   = require('fs');
var path = require('path');
var logger = require('./logger');

var CONFIG_FILE = path.join(__dirname, '..', 'config', 'scheduler-config.json');

var jobs   = [];
var state  = {};
var fns    = {};
var timers = {};

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
  } catch(_) {}
  return {};
}

function saveConfig() {
  try {
    var dir = path.dirname(CONFIG_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    var cfg = {};
    for (var i = 0; i < jobs.length; i++) {
      var j = jobs[i];
      var s = state[j.name] || {};
      cfg[j.name] = {
        type:       s.type       || j.type,
        hour:       s.hour       !== undefined ? s.hour       : j.defaultHour,
        minute:     s.minute     !== undefined ? s.minute     : (j.defaultMinute || 0),
        dow:        s.dow         !== undefined ? s.dow        : 1,
        dom:        s.dom         !== undefined ? s.dom        : 1,
        intervalMs: s.intervalMs !== undefined ? s.intervalMs : j.defaultIntervalMs,
        enabled:    s.enabled    !== undefined ? s.enabled    : true,
      };
    }
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  } catch(e) { logger.warn('scheduler_config_save_failed', { error: e }); }
}

function now() { return new Date().toISOString(); }

function msUntilHour(hour, minute) {
  var n = new Date();
  var t = new Date(n);
  t.setHours(hour, minute || 0, 0, 0);
  if (t <= n) t.setDate(t.getDate() + 1);
  return t - n;
}

// Next occurrence of a given day-of-week (0=Sun..6=Sat) at hour:minute
function msUntilWeekly(dow, hour, minute) {
  var n = new Date();
  var t = new Date(n);
  t.setHours(hour, minute || 0, 0, 0);
  var add = ((Number(dow) - t.getDay()) + 7) % 7;
  if (add === 0 && t <= n) add = 7;
  t.setDate(t.getDate() + add);
  return t - n;
}

// Next occurrence of a given day-of-month (1..31, clamped) at hour:minute
function msUntilMonthly(dom, hour, minute) {
  var n = new Date();
  var day = Math.min(Math.max(Number(dom) || 1, 1), 28); // clamp to 28 for safety
  var t = new Date(n.getFullYear(), n.getMonth(), day, hour, minute || 0, 0, 0);
  if (t <= n) t = new Date(n.getFullYear(), n.getMonth() + 1, day, hour, minute || 0, 0, 0);
  return t - n;
}

// The effective type for a job (state can override the registration default)
function effType(name, job) {
  return (state[name] && state[name].type) || job.type;
}

function runJob(name) {
  var fn = fns[name];
  if (!fn) return Promise.resolve();
  var s = state[name] || {};
  if (s.enabled === false) return Promise.resolve();
  logger.info('scheduler_job_started', { job: name });
  if (!state[name]) state[name] = {};
  state[name].running = true;
  return Promise.resolve().then(function() {
    return fn();
  }).then(function(result) {
    state[name].lastRun     = now();
    state[name].lastStatus  = 'ok';
    state[name].lastMessage = result || 'done';
    state[name].running     = false;
    logger.info('scheduler_job_completed', { job: name, result: result || 'ok' });
  }).catch(function(e) {
    state[name].lastRun     = now();
    state[name].lastStatus  = 'error';
    state[name].lastMessage = e.message;
    state[name].running     = false;
    logger.error('scheduler_job_failed', { job: name, error: e });
  });
}

function clearJobTimers(name) {
  if (timers[name]) {
    if (timers[name].timeout)  clearTimeout(timers[name].timeout);
    if (timers[name].interval) clearInterval(timers[name].interval);
  }
  timers[name] = {};
}

function _scheduleDailyJob(name, hour, minute) {
  clearJobTimers(name);
  var delay = msUntilHour(hour, minute);
  var next  = new Date(Date.now() + delay);
  state[name].nextRun = next.toISOString();
  state[name].hour    = hour;
  state[name].minute  = minute || 0;
  logger.info('scheduler_job_scheduled', { job: name, next_run: next.toISOString() });
  timers[name].timeout = setTimeout(function() {
    runJob(name).then(function() {
      state[name].nextRun = new Date(Date.now() + 86400000).toISOString();
      timers[name].interval = setInterval(function() {
        runJob(name).then(function() {
          state[name].nextRun = new Date(Date.now() + 86400000).toISOString();
        });
      }, 86400000);
    });
  }, delay);
}

function _scheduleIntervalJob(name, intervalMs) {
  clearJobTimers(name);
  state[name].intervalMs = intervalMs;
  state[name].nextRun    = new Date(Date.now() + intervalMs).toISOString();
  timers[name].interval  = setInterval(function() {
    runJob(name).then(function() {
      state[name].nextRun = new Date(Date.now() + intervalMs).toISOString();
    });
  }, intervalMs);
}

// Weekly: fire at (dow, hour, minute), then repeat every 7 days
function _scheduleWeeklyJob(name, dow, hour, minute) {
  clearJobTimers(name);
  var delay = msUntilWeekly(dow, hour, minute);
  state[name].nextRun = new Date(Date.now() + delay).toISOString();
  state[name].dow = dow; state[name].hour = hour; state[name].minute = minute || 0;
  timers[name].timeout = setTimeout(function() {
    runJob(name).then(function() {
      state[name].nextRun = new Date(Date.now() + 604800000).toISOString();
      timers[name].interval = setInterval(function() {
        runJob(name).then(function() { state[name].nextRun = new Date(Date.now() + 604800000).toISOString(); });
      }, 604800000);
    });
  }, delay);
}

// Monthly: months vary in length, so re-arm with setTimeout after each run
function _scheduleMonthlyJob(name, dom, hour, minute) {
  clearJobTimers(name);
  state[name].dom = dom; state[name].hour = hour; state[name].minute = minute || 0;
  function arm() {
    var delay = msUntilMonthly(dom, hour, minute);
    state[name].nextRun = new Date(Date.now() + delay).toISOString();
    timers[name].timeout = setTimeout(function() {
      runJob(name).then(arm);
    }, delay);
  }
  arm();
}

// Apply a schedule based on the effective type in state
function applySchedule(name, job) {
  var s = state[name];
  var type = effType(name, job);
  if (s.enabled === false) { clearJobTimers(name); s.nextRun = null; return; }
  if (type === 'daily')        _scheduleDailyJob(name, s.hour || 0, s.minute || 0);
  else if (type === 'weekly')  _scheduleWeeklyJob(name, s.dow != null ? s.dow : 1, s.hour || 0, s.minute || 0);
  else if (type === 'monthly') _scheduleMonthlyJob(name, s.dom || 1, s.hour || 0, s.minute || 0);
  else {
    var ms = s.intervalMs || job.defaultIntervalMs || 3600000;
    if (!(ms >= 1000)) ms = 1000;
    _scheduleIntervalJob(name, ms);
  }
}

function every(name, defaultIntervalMs, fn, runImmediately) {
  fns[name] = fn;
  var job = { name: name, type: 'interval', defaultIntervalMs: defaultIntervalMs };
  jobs.push(job);
  var cfg = loadConfig()[name] || {};
  state[name] = {
    lastRun: null, lastStatus: null, lastMessage: null,
    enabled:    cfg.enabled    !== undefined ? cfg.enabled    : true,
    type:       cfg.type       || 'interval',
    intervalMs: cfg.intervalMs !== undefined ? cfg.intervalMs : defaultIntervalMs,
    hour: cfg.hour || 0, minute: cfg.minute || 0, dow: cfg.dow != null ? cfg.dow : 1, dom: cfg.dom || 1,
  };
  applySchedule(name, job);
  if (runImmediately && state[name].enabled) setTimeout(function() { runJob(name); }, 2000);
}

function daily(name, defaultHour, defaultMinute, fn) {
  fns[name] = fn;
  var job = { name: name, type: 'daily', defaultHour: defaultHour, defaultMinute: defaultMinute || 0 };
  jobs.push(job);
  var cfg = loadConfig()[name] || {};
  state[name] = {
    lastRun: null, lastStatus: null, lastMessage: null,
    enabled: cfg.enabled !== undefined ? cfg.enabled : true,
    type:    cfg.type    || 'daily',
    hour:    cfg.hour    !== undefined ? cfg.hour    : defaultHour,
    minute:  cfg.minute  !== undefined ? cfg.minute  : (defaultMinute || 0),
    dow: cfg.dow != null ? cfg.dow : 1, dom: cfg.dom || 1,
    intervalMs: cfg.intervalMs || 3600000,
  };
  applySchedule(name, job);
}

function reschedule(name, config) {
  var job = null;
  for (var i = 0; i < jobs.length; i++) {
    if (jobs[i].name === name) { job = jobs[i]; break; }
  }
  if (!job) throw new Error('Unknown job: ' + name);
  if (!state[name]) state[name] = {};

  var s = state[name];
  if (config.enabled !== undefined) s.enabled = !!config.enabled;

  // Allow switching the schedule type: daily | weekly | monthly | interval
  if (config.type && ['daily','weekly','monthly','interval'].indexOf(config.type) !== -1) s.type = config.type;

  if (config.hour   !== undefined) s.hour   = Number(config.hour) || 0;
  if (config.minute !== undefined) s.minute = Number(config.minute) || 0;
  if (config.dow    !== undefined) s.dow    = Number(config.dow);
  if (config.dom    !== undefined) s.dom    = Number(config.dom) || 1;
  if (config.intervalMs !== undefined) {
    var ms = Number(config.intervalMs);
    s.intervalMs = (ms >= 1000) ? ms : 1000;
  }
  applySchedule(name, job);

  saveConfig();
  for (var k = 0; k < jobs.length; k++) {
    if (jobs[k].name === name) return buildStatus(jobs[k]);
  }
  return null;
}

function buildStatus(j) {
  var s = state[j.name] || {};
  return {
    name:        j.name,
    type:        s.type       || j.type,
    enabled:     s.enabled    !== undefined ? s.enabled    : true,
    hour:        s.hour       !== undefined ? s.hour       : (j.defaultHour || 0),
    minute:      s.minute     !== undefined ? s.minute     : (j.defaultMinute || 0),
    dow:         s.dow        !== undefined ? s.dow        : 1,
    dom:         s.dom        !== undefined ? s.dom        : 1,
    intervalMs:  s.intervalMs !== undefined ? s.intervalMs : j.defaultIntervalMs,
    running:     s.running    || false,
    lastRun:     s.lastRun    || null,
    lastStatus:  s.lastStatus || null,
    lastMessage: s.lastMessage || null,
    nextRun:     s.nextRun    || null,
  };
}

function getStatus() {
  return jobs.map(buildStatus);
}

/* Record the outcome of a job that was run OUTSIDE the timer — i.e. by hand from
 * POST /api/scheduler/run/:name. Without this, a manual run leaves no trace: the Scheduler
 * screen keeps saying "never run" for a job that succeeded a moment ago, and the operator
 * cannot tell a job that has never fired from one that fires every ten minutes.
 * That misreading cost real time while diagnosing the biometric pull. */
function record(name, status, message) {
  if (!state[name]) state[name] = {};
  state[name].lastRun     = now();
  state[name].lastStatus  = status === 'error' ? 'error' : 'ok';
  state[name].lastMessage = message || (status === 'error' ? 'failed' : 'done');
  state[name].running     = false;
}

module.exports = {
  every:      every,
  daily:      daily,
  reschedule: reschedule,
  getStatus:  getStatus,
  saveConfig: saveConfig,
  record:     record,
};
