const logger = require('./lib/logger');
// Suppress node:sqlite experimental warning
process.on('warning', w => {
  if (w.name === 'ExperimentalWarning' && w.message.includes('SQLite')) return;
  logger.warn('process_warning', { name: w.name, message: w.message });
});

// Safety net: an async error in an isolated subsystem (e.g. a flaky biometric
// device socket) must NEVER take down the billing/ISP server. Log and keep running.
process.on('unhandledRejection', (reason) => {
  logger.error('unhandled_rejection', { error: reason instanceof Error ? reason : String(reason) });
});
process.on('uncaughtException', (err) => {
  logger.error('uncaught_exception', { error: err });
});

// Load .env before anything else reads process.env
require('./lib/env').loadEnv();
const _startupDbPath = process.env.DB_PATH || require('path').join(__dirname, 'db', 'billing.db');
require('./lib/pending-restore').applyPending(_startupDbPath);

const express    = require('express');
const cors       = require('cors');
const path       = require('path');
const fs         = require('fs');
const db         = require('./db/database');
const migratedCredentials = require('./lib/secretbox').migrateStoredCredentials(db);
require('./lib/settings').loadIntoEnv();   // stored API keys → process.env (DB wins over .env)
// withRestClient drives the router over the REST API (reliable) with the same call shape
// as the binary withClient. The revenue-critical jobs (enforce/sync/offline) use it; the
// binary withClient stays available for anything not yet migrated.
const { withClient, withRestClient } = require('./lib/routeros');
const scheduler  = require('./lib/scheduler');
const auth       = require('./lib/auth');
const { localDateStr } = require('./lib/dates');
const backupSafety = require('./lib/backup-safety');
const { rateLimit } = require('./lib/ratelimit');
const { isSecureRequest } = require('./lib/session-cookie');

const app  = express();
const PORT = process.env.PORT || 3000;
if (migratedCredentials) logger.info('credential_migration', { migrated: migratedCredentials });

// Correlate UI/API failures with server logs without exposing session contents.
app.use((req, res, next) => {
  const supplied = String(req.headers['x-request-id'] || '');
  req.id = /^[a-zA-Z0-9._:-]{8,100}$/.test(supplied) ? supplied : require('crypto').randomUUID();
  res.setHeader('X-Request-Id', req.id);
  const started = Date.now();
  res.on('finish', () => {
    const duration_ms = Date.now() - started;
    if (res.statusCode >= 400 || duration_ms >= 2000) logger[res.statusCode >= 500 ? 'error' : 'warn']('http_request', {
      request_id: req.id, method: req.method, path: req.originalUrl, status: res.statusCode, duration_ms,
    });
  });
  next();
});

/* CORS: an explicit allowlist, not a mirror.
 *
 * This was `origin: true`, which echoes back whatever Origin the caller sends. Combined with
 * credentials:true that lets ANY site issue authenticated requests with the operator's session
 * — only SameSite=Strict on the cookie was holding the line.
 *
 * Almost nothing here needs CORS at all: every page this app serves (/, /customer, /employee,
 * /collect, /pay, /partner, /home, /product) comes from this same Express instance, so those
 * calls are same-origin. Webhooks from PayMongo/Xendit/the SMS gateway are server-to-server
 * and send no Origin header at all.
 *
 * A missing Origin is therefore allowed — that covers webhooks, curl, health checks and
 * same-origin browser requests. A present-but-unlisted Origin gets no CORS headers back, so
 * the browser blocks it. We return cb(null, false) rather than an Error so a rejected
 * cross-origin call is a clean block, not a 500 in the logs.
 */
const ALLOWED_ORIGINS = [
  process.env.APP_URL,                      // https://kingslink.uk
  'https://app.kingslink.uk',
  'https://sms.kingslink.uk',
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
].filter(Boolean);
app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);                    // no Origin: webhook, curl, same-origin
    if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    return cb(null, false);                                // unlisted: send no CORS headers
  },
  credentials: true,
}));
// Capture the raw body so webhook HMAC checks (e.g. PayMongo) can verify the
// exact bytes that were signed.
app.use(express.json({ limit: '10mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Security response headers. This policy preserves the current inline SPA, known
// CDN assets, maps, GPS, camera, and audio while denying foreign scripts/forms,
// plugins, base-tag rewriting, and hostile framing.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');            // stop MIME sniffing
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');               // clickjacking guard
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", "base-uri 'self'", "object-src 'none'", "frame-ancestors 'self'", "form-action 'self'",
    "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com",
    "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com",
    "font-src 'self' data: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:", "media-src 'self' data: blob:",
    "connect-src 'self' https://nominatim.openstreetmap.org",
    "frame-src 'self' https://maps.google.com https://www.google.com",
    "worker-src 'self' blob:", "manifest-src 'self'",
  ].join('; '));
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(self)');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  if (isSecureRequest(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// SameSite cookies are the first CSRF boundary. This origin check adds a second
// one for browser mutations while preserving LAN deployments and server-to-server
// webhooks (which have neither an Origin header nor a session cookie).
app.use((req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || !req.headers.cookie || !req.headers.origin) return next();
  try {
    const origin = new URL(String(req.headers.origin));
    const requestHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
    if (origin.host.toLowerCase() === requestHost || ALLOWED_ORIGINS.includes(origin.origin)) return next();
  } catch (_) {}
  return res.status(403).json({ error: 'Cross-site request blocked' });
});

// ── Device-hit logger (diagnostic) ────────────────────────────────────────────
// Records any request that isn't part of the admin SPA/API or a static asset —
// i.e. exactly what a ZKTeco terminal would send. Lets us SEE the device connect
// (and on what URL) even if it uses an unexpected path. Written to logs/device-hits.log.
try { if (!fs.existsSync(path.join(__dirname, 'logs'))) fs.mkdirSync(path.join(__dirname, 'logs'), { recursive: true }); } catch (_) {}
app.use((req, res, next) => {
  const p = req.path || '';
  const isApp = p.startsWith('/api') || p === '/' || /\.[a-z0-9]{2,5}$/i.test(p);
  if (p.startsWith('/iclock') || !isApp) {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().replace(/^::ffff:/, '');
    const host = String(req.headers.host || '-').replace(/[\r\n]/g, '');
    res.on('finish', () => {
      try { fs.appendFileSync(path.join(__dirname, 'logs', 'device-hits.log'),
        `${new Date().toISOString()}  ${ip}  ${req.method} ${req.originalUrl}  host=${host}  status=${res.statusCode}\n`); } catch (_) {}
    });
  }
  next();
});

// ── Captive redirect (walled-garden pop-up) ─────────────────────────────────────
// Overdue clients have their HTTP :80 dst-nat'd to this server by the router.
// Those requests arrive carrying the ORIGINAL site's Host header (a public
// FQDN/IP), whereas legitimate access always uses a private LAN IP or our own
// domain. So: any GET HTML navigation whose Host is a public site is a captured
// walled-garden client — bounce them to the payment portal so it pops up.
let _captiveBase = null, _captiveHosts = null, _captiveVer = 0;
// Drop the cached portal base/hosts when the portal config is saved. routes/portal-pay.js
// bumps global.__captiveCacheBust on save (cross-module, no circular import). Without this,
// changing the portal IP in the wizard had no effect until a restart.
function _captiveFresh() {
  const v = global.__captiveCacheBust || 0;
  if (v !== _captiveVer) { _captiveVer = v; _captiveBase = null; _captiveHosts = null; }
}
function captivePortalBase() {
  _captiveFresh();
  if (_captiveBase !== null) return _captiveBase;
  try {
    const c = db.prepare('SELECT portal_ip, portal_port FROM portal_config WHERE id=1').get();
    // Redirect to the portal IP on PORT 80, not the app port (3000). Browsers and OS
    // captive-portal mini-browsers refuse to follow a captive redirect to a non-standard
    // port — the client silently never navigates and the page "won't load". The walled
    // client's port-80 traffic is already dst-nat'd to the app, so http://<ip>/pay reaches
    // /pay and, because the Host is then the portal IP (an "own" host), it is served rather
    // than re-redirected. An operator who genuinely serves the portal on a non-80 port can
    // override this with the `captive_portal_port` setting.
    let cport = 80;
    try { const p = db.prepare("SELECT value FROM settings WHERE key='captive_portal_port'").get(); if (p && p.value) cport = parseInt(p.value, 10) || 80; } catch (_) {}
    const portPart = cport === 80 ? '' : (':' + cport);
    _captiveBase = (c && c.portal_ip) ? ('http://' + c.portal_ip + portPart) : '';
  } catch (_) { _captiveBase = ''; }
  return _captiveBase;
}
// Hostnames that count as "your own" access and are never redirected. Always
// includes localhost + the portal IP; extra domains are read from the
// `captive_allow_hosts` setting (comma/space/newline separated), so you can add
// your public domain(s) without editing code. Cache is cleared when settings save.
function captiveOwnHosts() {
  _captiveFresh();
  if (_captiveHosts) return _captiveHosts;
  const set = new Set(['localhost', '127.0.0.1', 'kingslink.uk']);
  try { const c = db.prepare("SELECT value FROM settings WHERE key='captive_allow_hosts'").get(); if (c && c.value) String(c.value).split(/[\s,]+/).map(s => s.trim().toLowerCase()).filter(Boolean).forEach(h => set.add(h)); } catch (_) {}
  try { const p = db.prepare('SELECT portal_ip FROM portal_config WHERE id=1').get(); if (p && p.portal_ip) set.add(String(p.portal_ip).toLowerCase()); } catch (_) {}
  _captiveHosts = set;
  return set;
}
// OS captive-portal-detection probe paths — hitting these means a device just
// joined WiFi and is checking for internet. Redirecting them makes the phone/PC
// auto-pop the "Sign in to network" page without the user opening a browser.
// Android/Chromium variants are not consistent across vendors: live devices on
// this network use both `/generate_204` and `/generate204`, while some embedded
// clients use `/check_network` instead of `/check_network_status.txt`. Missing
// either variant returns the app's 404 page, so the OS concludes there is simply
// no internet and never opens its captive-portal mini browser.
const CPD_PROBE = /^\/(generate_?204(?:_[a-z0-9-]+)?|gen_204|hotspot-detect\.html|library\/test\/success\.html|connecttest\.txt|ncsi\.txt|redirect|success\.txt|kindle-wifi\/wifistub\.html|mobile\/status\.php|check_network(?:_status\.txt)?)$/i;
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  if (!host) return next();
  const own = captiveOwnHosts();
  const ownLan = host === 'localhost' || /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  // matches an allowed host exactly, or is a subdomain of one (e.g. www.kingslink.uk)
  const ownHost = own.has(host) || [...own].some(h => h.includes('.') && (host === h || host.endsWith('.' + h)));
  if (ownLan || ownHost) return next();                            // legitimate access
  const isProbe   = CPD_PROBE.test(req.path);                      // OS connectivity check → auto-popup
  const wantsHtml = /text\/html/i.test(req.headers.accept || '');  // a real browser page load
  if (!isProbe && !wantsHtml) return next();
  const base = captivePortalBase();
  if (!base) return next();                                        // portal IP not set → do nothing
  return res.redirect(302, base + '/pay');                         // captured client → payment portal
});

// ── Auth ──────────────────────────────────────────────────────────────────────
app.use('/api/auth', auth.router);
app.use('/api/setup', require('./routes/setup'));   // first-run wizard (PUBLIC until completed, then self-locks)
app.use('/iclock', require('./routes/adms'));   // ZKTeco ADMS push (PUBLIC — device posts here, no session)
app.use('/api', auth.requireAuth);   // everything below requires a session
app.use('/api', auth.auditLog);      // log all mutating API calls
const sensitiveMutationLimiter = rateLimit({ max: 120, windowMs: 15 * 60 * 1000, key: 'sensitive-write', message: 'Too many sensitive changes. Wait a few minutes.' });
app.use(['/api/integrations', '/api/users', '/api/mikrotik'], (req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return sensitiveMutationLimiter(req, res, next);
  next();
});
app.use('/api/access', require('./routes/access'));         // /me + /modules (all users), group CRUD (admin)
app.use('/api', require('./lib/access').enforceModuleAccess); // per-group module gate (admin bypass)

// Notify open operational screens after a successful write. The event carries no business
// data; each screen refetches through its normal authorized endpoint. This also catches ticket
// changes made through the Employee/Customer portals and Support Operations router, not only
// writes handled by routes/tickets.js itself.
const liveEvents = require('./lib/live-events');
app.use('/api', (req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const pathOnly = String(req.originalUrl || '').split('?')[0];
  res.once('finish', () => {
    if (res.statusCode < 200 || res.statusCode >= 400) return;
    const ticketWrite = /^\/api\/tickets(?:\/|$)/.test(pathOnly)
      || /^\/api\/employee-portal\/my-tickets(?:\/|$)/.test(pathOnly)
      || /^\/api\/customer\/tickets(?:\/|$)/.test(pathOnly)
      || /^\/api\/portal\/public\/support-ticket(?:\/|$)/.test(pathOnly);
    const monitorWrite = /^\/api\/monitoring(?:\/|$)/.test(pathOnly);
    if (ticketWrite || monitorWrite) liveEvents.publish('tickets', monitorWrite ? 'network-monitor' : 'api', pathOnly);
    if (ticketWrite || monitorWrite) liveEvents.publish('monitoring', ticketWrite ? 'ticket' : 'api', pathOnly);
  });
  next();
});

// ── Backup dir setup ──────────────────────────────────────────────────────────
const BACKUP_DIR  = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
/* Local and off-site keep different depths on purpose. The app's disk is the constrained one
 * (C: sits under ~10% free), while the off-site mirror has room to spare — and off-site is the
 * copy that survives the disk dying, so it is the one worth keeping history on. Shrinking both
 * together would trade away recovery depth to save a couple of hundred megabytes. */
const MAX_BACKUPS = 5;            // local backups/ — kept lean, the disk is tight
const MAX_BACKUPS_OFFSITE = 10;   // BACKUP_COPY_DIR — the copy that survives a dead disk
const DB_PATH     = process.env.DB_PATH || path.join(__dirname, 'db', 'billing.db');
const TABLES = [
  'plans','clients','invoices','payments',
  'inventory_categories','inventory','inventory_transactions',
  'accounts','journal_entries','journal_lines','expenses',
  'vendo_machines','vendo_sessions','vendo_payouts',
  'tickets','ticket_updates','mikrotik_routers','mikrotik_sync_log',
  'users','client_users','transactions','audit_log',
  'pos_sales','pos_sale_items','gateway_transactions','sms_log',
  'partners','partner_distributions','partner_payouts','deploy_log',
  'employees','payroll_periods','payroll_entries','attendance',
  'employee_loans','leave_balances','holidays','work_schedules','settings',
  'osp_cables','osp_readings','osp_equipment','osp_activity',
  // ── Previously not backed up (added to close a data-loss gap) ──
  'access_groups','system_settings','app_settings','recurring_expenses',
  'inventory_deployments','vendo_groups','vendo_coinout_logs','pos_shifts',
  'partner_capital','partner_portal','distribution_buckets','distribution_locks',
  'projects','project_materials',
  'fiber_feeders','fiber_cores','fiber_ports','fiber_splitters','fiber_nodes','fiber_changelog',
  'construction_projects','construction_tasks','construction_splices','construction_photos',
  'network_assets','network_topologies',
  'biometric_devices','biometric_punches','leave_requests',
  'fixed_assets','bank_reconciliations','accounting_periods','topology_schematics',
  'payment_proofs','portal_config',
];
try { if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR,{recursive:true}); }
catch(e) { console.warn('[Backup] mkdir failed:', e.message); }

// The full set of user tables to back up. Every real table in the DB is included
// automatically (enumerated from sqlite_master), so a newly-added table can never
// be silently missed from a backup. TABLES above only fixes a preferred ordering;
// any table not listed there is still appended and backed up.
function backupTableList() {
  let all = [];
  try {
    all = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name);
  } catch(_) { return TABLES.slice(); }
  const ordered = TABLES.filter(t => all.includes(t));
  for (const t of all) if (!ordered.includes(t)) ordered.push(t);
  return ordered;
}

function createBackupData() {
  const tables={}, stats={};
  for (const t of backupTableList()) {
    const rows=db.prepare('SELECT * FROM '+backupSafety.quoteIdentifier(t)).all();
    tables[t]=rows; stats[t]=rows.length;
  }
  return { version:'1.1', app:'MikroTik Billing', created_at:new Date().toISOString(), stats, tables };
}

function restoreBackupData(backup) {
  return backupSafety.restoreBackupData(db, backup);
}

function writeSafetyBackup(prefix) {
  const filename = prefix + '-' + new Date().toISOString().replace(/[:.]/g,'-') + '.json';
  fs.writeFileSync(path.join(BACKUP_DIR, filename), JSON.stringify(createBackupData()));
  return filename;
}

function stageDatabaseRestore(source) {
  const temp = DB_PATH + '.restore-' + process.pid + '-' + Date.now() + '.tmp';
  try {
    if (Buffer.isBuffer(source)) fs.writeFileSync(temp, source);
    else fs.copyFileSync(source, temp);
    backupSafety.validateSqliteFile(temp);
    const pending = DB_PATH + '.restore-pending';
    if (fs.existsSync(pending)) fs.unlinkSync(pending);
    fs.renameSync(temp, pending);
    return path.basename(pending);
  } catch (e) {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch (_) {}
    throw e;
  }
}

// ── Backup API Routes ─────────────────────────────────────────────────────────
// Backup and restore expose the entire database (restore WIPES and replaces it),
// so every /api/backup/* endpoint is restricted to admin users only.
function requireBackupAdmin(req, res, next) {
  try { if (req.user && require('./lib/access').userModules(req.user).is_admin) return next(); } catch(_) {}
  return res.status(403).json({ error: 'Admin access required for backup and restore.' });
}
app.use('/api/backup', requireBackupAdmin);
const destructiveBackupLimiter = rateLimit({ max: 5, windowMs: 15 * 60 * 1000, key: 'backup-destructive', message: 'Too many destructive backup requests. Wait 15 minutes.' });

// Download SQLite DB file
app.get('/api/backup/download-db', (req, res) => {
  try {
    // Same WAL rule as jobBackup: streaming billing.db without draining the WAL hands the operator
    // a file that silently misses recent commits. TRUNCATE leaves a healthy WAL at 0 bytes, so any
    // meaningful remainder means this copy is incomplete. We still serve it (a stale backup beats
    // none) but say so in the one place that cannot be missed — the filename they end up with —
    // plus a header and a server log.
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch(_) {}
    let stale = 0;
    try {
      const walPath = DB_PATH + '-wal';
      const left = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
      if (left > 65536) stale = left;
    } catch(_) {}
    const ts = new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
    const filename = (stale ? 'billing-INCOMPLETE-WAL-' : 'billing-') + ts + '.db';
    if (stale) {
      // HTTP header values must be ASCII — no em dashes here or setHeader throws and the whole
      // download 500s, which would make this "protection" worse than the silence it replaced.
      res.setHeader('X-Backup-Warning', 'WAL not fully checkpointed ('+Math.round(stale/1024)+'KB left); this .db may be missing recent writes - use the JSON backup instead');
      console.warn('[Backup] download-db served with an undrained WAL —', stale, 'bytes left');
    }
    res.setHeader('Content-Type','application/octet-stream');
    res.setHeader('Content-Disposition','attachment; filename="'+filename+'"');
    fs.createReadStream(DB_PATH).pipe(res);
  } catch(e) { res.status(500).json({error:e.message}); }
});

// Download JSON backup
app.get('/api/backup/download', (req, res) => {
  try {
    const backup   = createBackupData();
    const filename = 'billing-backup-'+new Date().toISOString().replace(/[:.]/g,'-').slice(0,19)+'.json';
    res.setHeader('Content-Type','application/json');
    res.setHeader('Content-Disposition','attachment; filename="'+filename+'"');
    res.send(JSON.stringify(backup, null, 2));
  } catch(e) { res.status(500).json({error:e.message}); }
});

// DB stats
app.get('/api/backup/stats', (req,res) => {
  const stats={};
  for (const t of backupTableList()) try { stats[t]=db.prepare('SELECT COUNT(*) as c FROM '+backupSafety.quoteIdentifier(t)).get().c; } catch(_) { stats[t]=0; }
  res.json(stats);
});

// List saved backups
app.get('/api/backup/list', (req,res) => {
  try {
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(f=>f.endsWith('.json')||f.endsWith('.db'))
      .map(f=>{ const s=fs.statSync(path.join(BACKUP_DIR,f)); return {name:f,size:s.size,created_at:s.mtime.toISOString()}; })
      .sort((a,b)=>b.created_at.localeCompare(a.created_at));
    res.json(files);
  } catch(e) { res.json([]); }
});

// Download a specific saved backup
app.get('/api/backup/download/:filename', (req,res) => {
  const file = path.join(BACKUP_DIR, path.basename(req.params.filename));
  if (!fs.existsSync(file)) return res.status(404).json({error:'Not found'});
  res.download(file);
});

// Delete a saved backup
app.delete('/api/backup/delete/:filename', (req,res) => {
  try {
    const file = path.join(BACKUP_DIR, path.basename(req.params.filename));
    if (fs.existsSync(file)) fs.unlinkSync(file);
    res.json({message:'Deleted'});
  } catch(e) { res.status(500).json({error:e.message}); }
});

// Restore from uploaded JSON
app.post('/api/backup/restore', destructiveBackupLimiter, express.raw({type:'*/*',limit:'100mb'}), (req,res) => {
  try {
    const backup = Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString()) : req.body;
    backupSafety.validateBackupData(db, backup);
    const safety = writeSafetyBackup('pre-restore');
    const restored = restoreBackupData(backup);
    res.json({ok:true, message:'Restore complete', stats:backup.stats, restored, safety_backup:safety});
  } catch(e) { res.status(400).json({error:'Restore failed: '+e.message}); }
});

// Restore from saved JSON backup
app.post('/api/backup/restore/:filename', destructiveBackupLimiter, (req,res) => {
  try {
    const file = path.join(BACKUP_DIR, path.basename(req.params.filename));
    if (!fs.existsSync(file)) return res.status(404).json({error:'Not found'});
    const backup = JSON.parse(fs.readFileSync(file,'utf-8'));
    backupSafety.validateBackupData(db, backup);
    const safety = writeSafetyBackup('pre-restore');
    const restored = restoreBackupData(backup);
    res.json({ok:true, message:'Restore complete', stats:backup.stats, restored, safety_backup:safety});
  } catch(e) { res.status(500).json({error:e.message}); }
});

// Restore from uploaded .db file
app.post('/api/backup/restore-db', destructiveBackupLimiter, express.raw({type:'*/*',limit:'200mb'}), (req,res) => {
  try {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({error:'SQLite file is required'});
    const pending = stageDatabaseRestore(req.body);
    res.json({ok:true, pending, message:'Database validated and staged. Restart the server to apply it; the current database remains untouched until restart.'});
  } catch(e) { res.status(400).json({error:'Restore staging failed: '+e.message}); }
});

// Restore from saved .db backup
app.post('/api/backup/restore-db/:filename', destructiveBackupLimiter, (req,res) => {
  try {
    const file = path.join(BACKUP_DIR, path.basename(req.params.filename));
    if (!fs.existsSync(file)) return res.status(404).json({error:'Not found'});
    const pending = stageDatabaseRestore(file);
    res.json({ok:true, pending, message:'Database validated and staged. Restart the server to apply it; the current database remains untouched until restart.'});
  } catch(e) { res.status(400).json({error:'Restore staging failed: '+e.message}); }
});

// ── Data retention: trim high-churn breadcrumb tables so the DB stays lean ──────
// Conservative, disposable-only defaults (days). Payroll/accounting/ticket history is
// NEVER auto-purged. Per-table days can be overridden via a setting retention_<table>_days;
// the whole sweep is gated by retention_enabled (default on).
const RETENTION = {
  employee_locations: { days: 30,  col: 'created_at' },                                   // GPS breadcrumbs
  mikrotik_sync_log:  { days: 30,  col: 'created_at' },                                    // router sync chatter
  network_events:     { days: 120, col: 'created_at', where: "status IN ('resolved','closed')" },
  sms_outbox:         { days: 120, col: 'created_at', where: "status IN ('sent','delivered','failed','cancelled','skipped')" },
  audit_log:          { days: 365, col: 'timestamp' },                                     // keep a year
};
function _retentionCfg() {
  let enabled = true; try { enabled = require('./lib/settings').get('retention_enabled') !== '0'; } catch (_) {}
  const tables = {};
  for (const [t, r] of Object.entries(RETENTION)) {
    let days = r.days; try { const v = parseInt(require('./lib/settings').get('retention_' + t + '_days'), 10); if (v >= 0) days = v; } catch (_) {}
    tables[t] = { ...r, days };
  }
  return { enabled, tables };
}
function retentionSweep(dryRun) {
  const cfg = _retentionCfg();
  if (!cfg.enabled && !dryRun) return 'retention disabled';
  const results = {}; let total = 0;
  for (const [t, r] of Object.entries(cfg.tables)) {
    if (!r.days || r.days <= 0) { results[t] = 'kept (0 = never)'; continue; }
    try {
      const cond = `${r.col} < datetime('now','localtime','-${r.days} days')` + (r.where ? ` AND (${r.where})` : '');
      const n = db.prepare(`SELECT COUNT(*) c FROM ${t} WHERE ${cond}`).get().c;
      if (!dryRun && n) db.prepare(`DELETE FROM ${t} WHERE ${cond}`).run();
      results[t] = n; total += n;
    } catch (e) { results[t] = 'skip: ' + String(e.message).slice(0, 30); }
  }
  if (!dryRun && total > 500) { try { db.exec('VACUUM'); results._vacuumed = true; } catch (_) {} }
  return { dry_run: !!dryRun, enabled: cfg.enabled, total, results };
}
app.get('/api/backup/retention', (req, res) => {
  try { res.json({ config: _retentionCfg(), preview: retentionSweep(true) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/backup/retention/run', express.json(), (req, res) => {
  try { res.json({ ok: true, ...retentionSweep(false) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/backup/retention/config', express.json(), (req, res) => {
  try {
    const s = require('./lib/settings'); const b = req.body || {};
    if ('enabled' in b) s.set('retention_enabled', b.enabled ? '1' : '0');
    for (const t of Object.keys(RETENTION)) if ((t + '_days') in b) s.set('retention_' + t + '_days', String(parseInt(b[t + '_days'], 10) || 0));
    res.json({ ok: true, config: _retentionCfg() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Storage report: DB file size + the columns holding inline base64 media (the space hogs).
app.get('/api/backup/storage', (req, res) => {
  try {
    let dbBytes = 0; try { dbBytes = fs.statSync(DB_PATH).size; } catch (_) {}
    const cols = [['ticket_photos', 'data'], ['attendance', 'clock_in_selfie'], ['team_chat', 'att_data'], ['payment_proofs', 'image_data']];
    const inline = [];
    for (const [t, c] of cols) {
      try {
        const r = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(LENGTH(${c})),0) bytes FROM ${t} WHERE ${c} LIKE 'data:%'`).get();
        if (r.n) inline.push({ table: t, column: c, rows: r.n, bytes: r.bytes });
      } catch (_) {}
    }
    inline.sort((a, b) => b.bytes - a.bytes);
    let upBytes = 0, upFiles = 0;
    try { const walk = d => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else { upBytes += fs.statSync(p).size; upFiles++; } } }; walk(UPLOADS_DIR); } catch (_) {}
    res.json({ db_bytes: dbBytes, inline_media: inline, inline_total_bytes: inline.reduce((s, x) => s + x.bytes, 0), offloaded_files: upFiles, offloaded_bytes: upBytes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Offload existing inline base64 media to disk (idempotent) + VACUUM to reclaim space.
app.post('/api/backup/offload-images', express.json(), (req, res) => {
  try {
    const store = require('./lib/imagestore');
    const jobs = [['ticket_photos', 'data', 'tickets'], ['attendance', 'clock_in_selfie', 'selfies']];
    const out = {};
    for (const [t, c, cat] of jobs) {
      let moved = 0, freed = 0;
      try {
        const rows = db.prepare(`SELECT id, ${c} v FROM ${t} WHERE ${c} LIKE 'data:%'`).all();
        const upd = db.prepare(`UPDATE ${t} SET ${c}=? WHERE id=?`);
        for (const r of rows) {
          const url = store.save(r.v, cat);
          if (url && url !== r.v) { upd.run(url, r.id); moved++; freed += (r.v || '').length; }
        }
      } catch (_) {}
      out[t] = { moved, freed_bytes: freed };
    }
    let vacuumed = false;
    try { db.exec('VACUUM'); vacuumed = true; } catch (_) {}
    let dbBytes = 0; try { dbBytes = fs.statSync(DB_PATH).size; } catch (_) {}
    res.json({ ok: true, ...out, vacuumed, db_bytes_after: dbBytes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// One-time launch reset: wipe all business data but KEEP config + logins.
// Admin-only (via requireBackupAdmin above). Requires { confirm:'RESET' }.
// Always writes a JSON safety backup to backups/ first, and aborts if that fails.
app.post('/api/backup/reset-data', destructiveBackupLimiter, express.json(), (req, res) => {
  try {
    if (!req.body || req.body.confirm !== 'RESET') return res.status(400).json({ error: "Send { confirm: 'RESET' } to proceed." });
    // 1) Safety snapshot first — abort the whole reset if it can't be written.
    let backupFile = null;
    try {
      if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
      backupFile = 'pre-reset-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json';
      fs.writeFileSync(path.join(BACKUP_DIR, backupFile), JSON.stringify(createBackupData()));
    } catch (e) { return res.status(500).json({ error: 'Safety backup failed — reset aborted: ' + e.message }); }
    // 2) Wipe every table except configuration + accounts.
    const KEEP = new Set(['users', 'access_groups', 'app_settings', 'settings', 'mikrotik_routers', 'sqlite_sequence']);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(t => t.name);
    const wiped = [];
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        for (const t of tables) { if (!KEEP.has(t)) { db.prepare('DELETE FROM "' + t + '"').run(); wiped.push(t); } }
        try { db.prepare("DELETE FROM sqlite_sequence WHERE name NOT IN ('users','access_groups')").run(); } catch (_) {}
      })();
    } finally { db.pragma('foreign_keys = ON'); }
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) {}
    res.json({ ok: true, backup_file: backupFile, kept: ['users', 'access_groups', 'app_settings', 'settings', 'mikrotik_routers'], wiped_count: wiped.length, wiped });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Other API Routes ──────────────────────────────────────────────────────────
app.use('/api/payroll',    require('./routes/payroll'));
app.use('/api/commissions', require('./routes/commissions'));
app.use('/api/clients',    require('./routes/clients'));
app.use('/api/plans',      require('./routes/plans'));
app.use('/api/invoices',   require('./routes/invoices'));
app.use('/api/inventory',  require('./routes/inventory'));
app.use('/api/inventory-reports', require('./routes/inventory-reports'));
app.use('/api/accounting', require('./routes/accounting'));
app.use('/api/vendo',      require('./routes/vendo'));
app.use('/api/collection-portal', require('./routes/collection-portal')); // bayad-center agent portal (own session; /accounts is staff)
// Support Operations routes are mounted before the legacy-compatible ticket router so the
// explicit /ops/* domain endpoints can never be swallowed by /tickets/:id.
app.use('/api/tickets',    require('./routes/support-ops'));
app.use('/api/tickets',    require('./routes/tickets'));
app.use('/api/olt', require('./routes/olt'));
app.use('/api/monitoring', require('./routes/monitoring'));          // network monitoring + auto trouble tickets
app.use('/api/improve',    require('./routes/improve'));             // health & improvement engine (support/dispatch)
app.use('/api/procurement',require('./routes/procurement'));          // suppliers + PR/PO/goods-receipt (asset lifecycle M1)
app.use('/api/warehouses', require('./routes/warehouses'));           // multi-warehouse + locations + transfer (asset lifecycle M2)
app.use('/api/assets',     require('./routes/assets'));               // serialized asset lifecycle + QR/barcode (asset lifecycle M3)
app.use('/api/customer-assets', require('./routes/customer-assets')); // customer equipment auto-link + recovery (asset lifecycle M4)
app.use('/api/repairs',    require('./routes/repairs'));               // repair center + warranty claims (asset lifecycle M5)
app.use('/api/inventory-hub', require('./routes/inventory-hub'));      // notifications + inventory dashboard KPIs (asset lifecycle M6)
app.use('/api/chat',       require('./routes/chat'));
app.use('/api/cchat',      require('./routes/custchat'));   // customer↔staff chat + announcements (staff side)
app.use('/api/mikrotik',   require('./routes/mikrotik'));
app.use('/api/projects',   require('./routes/projects'));
app.use('/api/pos',        require('./routes/pos'));
app.use('/api/gateway',    require('./routes/gateway'));   // webhook path is public (see lib/auth.js PUBLIC_PATHS)
app.use('/api/sms',        require('./routes/sms'));
app.use('/api/analytics',  auth.requireRole('admin', 'accounting'), require('./routes/analytics'));
app.use('/api/collections',auth.requireRole('admin', 'accounting'), require('./routes/collections'));
app.use('/api/users',      auth.requireRole('admin'), require('./routes/users'));
app.use('/api/integrations', auth.requireRole('admin'), require('./routes/settings'));  // engine API keys (avoids /api/settings/company)
app.use('/api/deploy',     require('./routes/deploy'));   // webhook is public; other routes admin-guarded inside auth

// ── Investors & Partners ──────────────────────────────────────────────────────
app.use('/api/partners',   auth.requireRole('admin', 'accounting'), require('./routes/partners'));
app.use('/api/partner-portal', require('./routes/partner-portal'));  // partner-session auth inside; /init needs staff
app.use('/api/network',    require('./routes/network'));            // FTTH assets, pole rent, DXF export
app.use('/api/topology',   require('./routes/topology'));          // FTTH fiber designs drawn on the map
app.use('/api/fiber',      require('./routes/fiber'));             // FTTH fiber-core allocation ledger (TIA-598)
app.use('/api/construction', require('./routes/construction'));    // OSP construction / as-built records
app.use('/api/osp',        require('./routes/osp'));               // OSP: cables/meters, loss budget, equipment GPS, activity log

// ── New Market-Ready Features ─────────────────────────────────────────────────
app.use('/api/customer',   require('./routes/customer-portal'));  // Customer self-service
app.use('/api/employee-portal', require('./routes/employee-portal')); // Employee self-service (own session; /accounts is staff)
app.use('/api/portal',     require('./routes/portal-pay'));       // Non-payment redirect portal (public + admin)
app.use('/api/paymongo',   require('./routes/paymongo'));         // PayMongo gateway (webhook is public)

// ── Philippine-Specific Features ──────────────────────────────────────────────
app.use('/api/ph-compliance', require('./routes/ph-compliance')); // BIR tax reports

// ── Admin Management Panel ────────────────────────────────────────────────────
app.use('/api/admin', require('./routes/admin-panel'));           // All management endpoints
app.get('/api/health', (req,res) => res.json({ok:true, time:new Date().toISOString()}));
app.get('/api/scheduler/status', (req,res) => res.json(scheduler.getStatus()));
app.post('/api/scheduler/run/:name', async (req,res) => {
  const name = req.params.name;
  try {
    let result;
    if      (name==='Enforce Non-Payment')       result = await jobEnforce();
    else if (name==='PPPoE Offline Repair Tickets') result = await jobOfflineTickets();
    else if (name==='Network Monitor')           result = await require('./routes/monitoring').scan();
    else if (name==='Infra Device Monitor')      result = await require('./routes/monitoring').deviceMonitor();
    else if (name==='Assign Orphaned Jobs')      result = require('./routes/tickets').assignOrphans();
    else if (name==='Auto-close Grid Power Tickets') { const r = require('./routes/tickets').autoCloseRecoveredGridPowerTickets(); result = r.message || (r.closed + ' closed'); }
    else if (name==='Watchdog')                  result = require('./lib/watchdog').run(alertAdmin).summary;
    else if (name==='Kitifi Vendo Sync')         result = await require('./routes/monitoring').syncFromKitifi();
    else if (name==='External Monitor Heartbeat') result = await require('./routes/monitoring').sendWatchdogHeartbeat();
    // A user-triggered run from Scheduler is diagnostic only. Manual repairs must go through
    // Self-Improve's expiring preview and selected-item approval flow.
    else if (name==='Self-Improve (Support)')    { const r = await require('./routes/improve').run({ apply: false, persist: true, trigger: 'scheduler-manual', actor: req.user && req.user.username || 'Administrator' }); result = r && r.summary; }
    else if (name==='Vendo Daily Digest')        result = await require('./routes/vendo').jobVendoDigest();
    else if (name==='MikroTik Full Sync')        result = await jobSync();
    else if (name==='Auto Invoice Generation')   result = await jobInvoices();
    else if (name==='Auto Backup')               result = await jobBackup();
    else if (name==='SMS Payment Reminders')     result = await require('./lib/sms').jobSmsReminders(3);
    else if (name==='SMS Inbound Sync')          result = await require('./routes/sms').jobSmsInboundSync();
    else if (name==='SMS Webhook Registration')  result = await ensureSmsGatewayWebhooks();
    else if (name==='Employee Shift Reminders')  result = await require('./lib/sms').jobEmployeeReminders();
    else if (name==='Employee GPS Health')        { const r = require('./lib/gps-tracking').scanStale(); result = r.message; }
    else if (name==='PayMongo Payment Sync')     result = await require('./routes/paymongo').pollPendingPaymongo();
    else if (name==='Recurring Expenses')        result = require('./routes/accounting').generateRecurring() + ' posted';
    else if (name==='Daily Attendance Summary')  result = await require('./routes/payroll').dailyAttendanceSummary();
    else if (name==='Auto-Mark Absences')        result = require('./routes/payroll').jobMarkAbsences();
    else if (name==='Biometric Attendance Pull') result = await require('./routes/payroll').biometricPull();
    else if (name==='Biometric Ping')            result = await require('./routes/payroll').biometricPing();
    else if (name==='Data Retention Sweep')      { const r = retentionSweep(false); result = typeof r === 'string' ? r : `purged ${r.total} old rows`; }
    else if (name==='SLA Watch')                 result = require('./routes/tickets').jobSlaWatch();
    else if (name==='Ledger Income Sync')        { const r = require('./routes/accounting').syncIncomeJournal(); result = r.total + ' income entries posted'; }
    else if (name==='Monthly Depreciation')      { const r = require('./routes/accounting').runDepreciation(); result = r.posted + ' depreciation entries posted'; }
    // legacy short-name fallback
    else if (name==='enforce')  result = await jobEnforce();
    else if (name==='sync')     result = await jobSync();
    else if (name==='invoices') result = await jobInvoices();
    else if (name==='backup')   result = await jobBackup();
    else return res.status(404).json({error:'Unknown job: '+name});
    // A hand-run job must leave the same trace as a timed one, or the Scheduler screen
    // reports "never run" for a job that just succeeded.
    try { scheduler.record(name, 'ok', typeof result === 'string' ? result : 'done'); } catch (_) {}
    res.json({ok:true, result});
  } catch(e) {
    try { scheduler.record(req.params.name, 'error', e.message); } catch (_) {}
    res.status(500).json({error:e.message});
  }
});
app.put('/api/scheduler/config/:name', express.json(), (req,res) => {
  try {
    const name = decodeURIComponent(req.params.name);
    const updated = scheduler.reschedule(name, req.body);
    res.json({ ok:true, job: updated });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

// ── Static files ──────────────────────────────────────────────────────────────

// ── Company Profile (Settings) ────────────────────────────────────────────────
(function() {
  db.prepare(`CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  )`).run();
})();

app.get('/api/settings/company', (req, res) => {
  try {
    const rows = db.prepare("SELECT key, value FROM settings WHERE key LIKE 'cp_%' OR key = 'logo'").all();
    const result = {};
    rows.forEach(r => { result[r.key] = r.value; });
    res.json(result);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Editing the company profile (business identity, TIN, invoice/receipt settings,
// logo) is admin-only. Reading it (GET above) stays open — reports, invoices and
// payslips need the company name and logo.
function requireCompanyAdmin(req, res, next) {
  try { if (req.user && require('./lib/access').userModules(req.user).is_admin) return next(); } catch(_) {}
  return res.status(403).json({ error: 'Only administrators can edit the company profile.' });
}
app.post('/api/settings/company', requireCompanyAdmin, (req, res) => {
  try {
    const upsert = db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)");
    const batch = db.transaction(pairs => { pairs.forEach(([k,v]) => upsert.run(k, v)); });
    const pairs = Object.entries(req.body).map(([k,v]) => [k, v == null ? '' : String(v)]);
    batch(pairs);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/settings/company/logo', requireCompanyAdmin, (req, res) => {
  try {
    db.prepare("DELETE FROM settings WHERE key = 'logo'").run();
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/**
 * Anything under /api that reached here matched no router. Answer in JSON.
 *
 * Without this the request falls through to express.static and then to Express's default
 * handler, which replies with an HTML page. A client calling a mistyped — or not-yet-
 * deployed — endpoint gets a chunk of HTML and a "Unexpected token '<'" JSON parse error
 * instead of "no such endpoint". public/index.html even has a branch for this case:
 *
 *     if (r.status === 404) throw new Error(`Endpoint not found: ${path}. Restart the server…`)
 *
 * …which could never fire, because the status wasn't a clean 404 from a JSON responder.
 * Must stay AFTER every /api router mount and BEFORE the static middleware.
 */
app.use('/api', (req, res) => {
  res.status(404).json({ error: `No such endpoint: ${req.method} /api${req.path}` });
});

// no-store: phones must never keep a stale copy of the single-file portals (they carry all the JS).
function sendPage(res, file){ res.set('Cache-Control','no-store, no-cache, must-revalidate'); res.sendFile(path.join(__dirname, 'public', file)); }
app.get('/customer', (req, res) => sendPage(res, 'customer.html'));
app.get('/partner',  (req, res) => sendPage(res, 'partner.html'));
app.get('/pay',      (req, res) => sendPage(res, 'pay.html'));
app.get('/how-to-pay',(req, res) => sendPage(res, 'how-to-pay.html'));
app.get('/employee', (req, res) => sendPage(res, 'employee.html'));
app.get(['/fiber-plant', '/fiber-login'], (req, res) => sendPage(res, 'fiber-login.html')); // focused Fiber Plant login
app.get('/collect',  (req, res) => sendPage(res, 'collect.html'));        // payment collection agent (bayad center) portal
app.get(['/', '/home'], (req, res) => sendPage(res, 'home.html'));         // public marketing landing page (no login)
app.get(['/admin', '/staff'], (req, res) => sendPage(res, 'index.html'));  // private staff system
app.get('/product',  (req, res) => sendPage(res, 'product.html'));        // public product/SaaS landing page (no login)
// HTML is never stored so clients always get the latest portal; other assets (js/css/fonts) cache normally.
// Offloaded media (photos/selfies/chat attachments/proofs) live outside the DB and are
// served as static files with unguessable random names. Public path, like /public assets.
const UPLOADS_DIR = require('./lib/imagestore').ROOT;
try { require('fs').mkdirSync(UPLOADS_DIR, { recursive: true }); } catch (_) {}
app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '30d', immutable: true }));
app.use(express.static(path.join(__dirname,'public'), { setHeaders: (res, p) => { if (p.endsWith('.html')) res.set('Cache-Control','no-store, no-cache, must-revalidate'); } }));
app.use((req, res) => res.status(404).sendFile(path.join(__dirname, 'public', '404.html')));

// ── Scheduled Job Functions ───────────────────────────────────────────────────
async function jobEnforce() {
  // Grace period: only enforce once a client is more than `billing_grace_days`
  // past due. Absent setting means 5 — matching routes/clients.js and the UI — NOT 0:
  // this used to default to 0, so a fresh install enforced the day after due date
  // while every screen said the client had 5 days. An explicit saved 0 still means 0.
  let grace = 5; try { const g = db.prepare("SELECT value FROM settings WHERE key='billing_grace_days'").get(); if (g && g.value != null && g.value !== '') { const v = parseInt(g.value, 10); grace = Number.isFinite(v) ? v : 5; } } catch (_) {}
  const cutoff = db.prepare("SELECT date('now','localtime',?) AS d").get('-' + grace + ' days').d;
  // Only enforce clients who actually have something payable: an overdue unpaid
  // invoice, or a lapsed next_due_date WITH at least one invoice with a balance. A client
  // with no unpaid invoices is never walled-gardened (they'd have nothing to pay,
  // and markInvoicePaid could never restore them).
  const clients = db.prepare(`
    SELECT DISTINCT c.* FROM clients c
    WHERE c.status IN ('active','non-payment')
      AND (c.is_free IS NULL OR c.is_free=0)
      AND c.pppoe_username IS NOT NULL AND c.pppoe_username != ''
      AND EXISTS (SELECT 1 FROM invoices i WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
        AND i.amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005)
      AND (c.grace_until IS NULL OR c.grace_until < date('now','localtime'))
      AND (
        c.status='non-payment'
        OR (
          c.status='active'
          AND (
            (c.next_due_date IS NOT NULL AND c.next_due_date < ?)
            OR EXISTS (SELECT 1 FROM invoices i WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
              AND i.amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005
              AND i.due_date IS NOT NULL AND i.due_date < ?)
          )
        )
      )
  `).all(cutoff, cutoff);
  if (!clients.length) return `0 clients needing non-payment enforcement (${grace}d grace)`;
  const router = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 AND (role IS NULL OR role != 'vendo') ORDER BY id LIMIT 1").get();
  if (!router) return 'No router configured';
  let redirected=0, verified=0, errors=0;
  await withRestClient({host:router.host,port:router.port,user:router.username,password:router.password}, async cl=>{
    const sessions=await cl.write('/ppp/active/print');
    const sessionMap=Object.fromEntries(sessions.map(s=>[s.name,s['.id']]));
    const npProf = router.nonpay_profile || 'non-payment';
    const allSecrets=await cl.write('/ppp/secret/print',{},['?service=pppoe']);
    const secretMap=Object.fromEntries(allSecrets.map(s=>[s.name,s]));
    for (const c of clients) {
      try {
        // Redirect (do NOT disable): switch to the non-payment profile and drop the
        // active session so the client reconnects on the walled-garden profile that
        // redirects their web traffic to the payment portal. Secret stays enabled.
        // Existing non-payment rows are included as a drift-repair pass. This matters
        // when WinBox or another integration changes a secret back to its normal plan:
        // without reconciliation it can bypass the portal until the next full sync.
        const secret = secretMap[c.pppoe_username];
        if (!secret) throw new Error('PPPoE secret not found');
        const routerDrifted = secret.profile !== npProf || secret.disabled === 'true';
        if (routerDrifted) {
          await cl.write('/ppp/secret/set',{'.id':secret['.id'],profile:npProf,disabled:'false'});
          if (sessionMap[c.pppoe_username]) await cl.write('/ppp/active/remove',{'.id':sessionMap[c.pppoe_username]});
          redirected++;
        } else verified++;
        db.prepare("UPDATE clients SET status='non-payment' WHERE id=?").run(c.id);
        // Captive windows are controlled by the subscriber's phone OS and cannot be
        // forcibly opened through a PPPoE CPE. Queue a direct, one-per-episode payment
        // link as the reliable fallback; the SMS layer owns validation and deduplication.
        try { require('./lib/sms').queueNonPaymentPortalNotice(c.id); }
        catch (e) { console.warn('[Enforce SMS]', c.pppoe_username, e.message); }
      } catch(e) { errors++; console.warn('[Enforce]',c.pppoe_username,e.message); }
    }
  }).catch(e=>{throw new Error('Router: '+e.message);});
  db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(router.id);
  return `${redirected} redirected/repaired, ${verified} already correct, ${errors} errors`;
}

async function jobSync() {
  const clients = db.prepare(`
    SELECT c.*,p.mikrotik_profile,p.name as plan_name FROM clients c
    LEFT JOIN plans p ON c.plan_id=p.id
    WHERE c.pppoe_username IS NOT NULL AND c.pppoe_username != ''
  `).all();
  if (!clients.length) return '0 clients to sync';
  const router = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 AND (role IS NULL OR role != 'vendo') ORDER BY id LIMIT 1").get();
  if (!router) return 'No router configured';
  let created=0, updated=0, errors=0;
  await withRestClient({host:router.host,port:router.port,user:router.username,password:router.password}, async cl=>{
    const existing=await cl.write('/ppp/secret/print',{},['?service=pppoe']);
    const existingMap=Object.fromEntries(existing.map(s=>[s.name,s['.id']]));
    const npProf = router.nonpay_profile || 'non-payment';
    for (const c of clients) {
      try {
        // 'non-payment' clients stay ENABLED on the walled-garden profile (redirected,
        // not cut). 'active' → their plan profile. Anything else (suspended/inactive)
        // is fully disabled.
        const planProfile=(c.mikrotik_profile||c.plan_name)||'default';
        const profile = c.status==='non-payment' ? npProf : planProfile;
        const disabled = (c.status==='active' || c.status==='non-payment') ? 'false' : 'true';
        if (existingMap[c.pppoe_username]) {
          await cl.write('/ppp/secret/set',{'.id':existingMap[c.pppoe_username],password:c.pppoe_password||'',profile,comment:c.name,disabled});
          updated++;
        } else {
          await cl.write('/ppp/secret/add',{name:c.pppoe_username,password:c.pppoe_password||'',service:'pppoe',profile,comment:c.name,disabled});
          created++;
        }
      } catch(e) { errors++; console.warn('[Sync]',c.pppoe_username,e.message); }
    }
  }).catch(e=>{throw new Error('Router: '+e.message);});
  db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(router.id);
  return `${created} created, ${updated} updated, ${errors} errors`;
}

async function jobInvoices() {
  const today=new Date(), todayDay=today.getDate(), todayStr=localDateStr(today);
  const month=todayStr.slice(0,7);
  // Days in the current month; on the last day, also catch clients whose due_day
  // falls beyond this month (e.g. due_day 29/30/31 in February) so they never miss a bill.
  const daysInMonth = new Date(today.getFullYear(), today.getMonth()+1, 0).getDate();
  const isLastDay = todayDay === daysInMonth ? 1 : 0;
  const clients=db.prepare(`
    SELECT c.*,p.price,p.billing_cycle FROM clients c JOIN plans p ON c.plan_id=p.id
    WHERE c.status='active' AND p.billing_cycle='monthly'
      AND (c.is_free IS NULL OR c.is_free=0)
      AND (c.due_day=? OR (?=1 AND c.due_day>?))
  `).all(todayDay, isLastDay, daysInMonth);
  if (!clients.length) return `0 invoices (no clients with due_day=${todayDay})`;
  const insert=db.prepare("INSERT INTO invoices (client_id,amount,due_date,issue_date,notes,status,paid_date) VALUES (?,?,?,?,?,?,?)");
  let created=0, skipped=0, ahead=0, creditUsed=0;
  for (const c of clients) {
    /* Paid in ADVANCE — markInvoicePaid pushes next_due_date forward a month per payment, so a
       client who settled two months up front sits with a next_due_date beyond this billing day
       and is not due yet. The "already invoiced this month" test below cannot see that: next
       month there IS no invoice yet, so it would happily bill someone who has already paid for
       that month. Both guards are needed — this one stops advance payers being billed twice,
       the other stops a second invoice inside one month. */
    if (c.next_due_date && String(c.next_due_date) > todayStr) { ahead++; continue; }
    const exists=db.prepare("SELECT COUNT(*) as n FROM invoices WHERE client_id=? AND strftime('%Y-%m',due_date)=?").get(c.id,month).n;
    if (exists) { skipped++; continue; }
    const amount = (c.monthly_amount != null && c.monthly_amount !== '') ? c.monthly_amount : c.price;  // per-client override wins
    /* Draw down any credit the client holds before billing them. Someone who handed over ₱1,000
       against a ₱500 bill is carrying ₱500 here; charging the full amount next month would take
       the money twice. Partial credit reduces the invoice rather than cancelling it, and the note
       records what was applied so a smaller figure is never a mystery on the doorstep. Credit is
       consumed only by the amount actually used. */
    let bill = amount, applied = 0;
    db.transaction(() => {
      // Re-read inside the transaction so credit consumption and invoice creation
      // are one indivisible financial operation.
      const current = db.prepare('SELECT balance FROM clients WHERE id=?').get(c.id);
      const credit = Math.max(0, Number(current && current.balance) || 0);
      if (credit > 0.005) {
        applied = Math.min(credit, bill);
        bill = +(bill - applied).toFixed(2);
        db.prepare('UPDATE clients SET balance = ROUND(COALESCE(balance,0) - ?, 2) WHERE id=?').run(applied, c.id);
      }
      const fullyCreditCovered = bill <= 0.005;
      insert.run(c.id, Math.max(0, bill), todayStr, todayStr,
        'Monthly subscription — auto generated' + (applied ? ` (₱${applied.toFixed(2)} account credit applied)` : ''),
        fullyCreditCovered ? 'paid' : 'unpaid', fullyCreditCovered ? todayStr : null);
    })();
    creditUsed += applied;
    created++;
  }
  return `${created} invoices created, ${skipped} skipped`
    + (ahead ? `, ${ahead} paid ahead` : '')
    + (creditUsed ? `, ₱${creditUsed.toFixed(2)} credit applied` : '');
}

// Copy every file from uploads/ into destRoot that isn't already there. Offloaded media is
// immutable (uuid filenames, never overwritten), so this is a fast copy-new-only sync — and
// it keeps files even after they're deleted from uploads/, so the mirror is a safe archive.
function mirrorUploads(destRoot) {
  let copied = 0;
  if (!fs.existsSync(UPLOADS_DIR)) return 0;
  const walk = (src, dst) => {
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, e.name), d = path.join(dst, e.name);
      if (e.isDirectory()) walk(s, d);
      else if (!fs.existsSync(d)) { fs.copyFileSync(s, d); copied++; }
    }
  };
  walk(UPLOADS_DIR, destRoot);
  return copied;
}

async function jobBackup() {
  const opsHealth = require('./lib/ops-health');
  try {
  // Drain the WAL into the main DB before copying it: a plain file copy of a WAL database misses
  // every commit still sitting in billing.db-wal. The checkpoint can legitimately fail to finish
  // while other readers are active, and node:sqlite's pragma() hands back no result to test — so
  // verify with the only reliable signal, the WAL's own size (TRUNCATE leaves it at 0). If frames
  // remain, the .db copy is stale and we SAY so rather than reporting a clean success. The .json
  // snapshot is built from live queries, so it stays complete either way and is the restore path.
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch(_) {}
  let walWarn = '';
  try {
    const walPath = DB_PATH + '-wal';
    const left = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    // a few pages can be written by the live app between the checkpoint and this stat — only flag
    // a genuinely undrained WAL, not that normal churn
    if (left > 65536) {
      walWarn = ` | ⚠ WAL NOT fully checkpointed (${Math.round(left/1024)}KB left) — the .db copy may be missing recent writes; restore from the .json instead`;
      console.warn('[Backup] wal_checkpoint incomplete —', left, 'bytes left in', walPath);
    }
  } catch(_) {}
  const ts  = new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
  fs.copyFileSync(DB_PATH, path.join(BACKUP_DIR,'auto-'+ts+'.db'));
  const backup = createBackupData();
  fs.writeFileSync(path.join(BACKUP_DIR,'auto-'+ts+'.json'), JSON.stringify(backup));
  for (const ext of ['.db','.json']) {
    const files=fs.readdirSync(BACKUP_DIR).filter(f=>f.startsWith('auto-')&&f.endsWith(ext)).sort().reverse();
    for (const f of files.slice(MAX_BACKUPS)) fs.unlinkSync(path.join(BACKUP_DIR,f));
  }
  // Mirror uploads/ (offloaded photos/selfies — no longer inside the DB backup). Local mirror
  // makes the backups/ folder self-contained; the off-site block below mirrors it too.
  let up = '';
  try { const n = mirrorUploads(path.join(BACKUP_DIR, 'uploads-mirror')); up = ' | uploads +' + n; }
  catch (e) { up = ' | uploads FAILED: ' + e.message; console.warn('[Backup] uploads mirror failed:', e.message); }
  // Optional off-site copies. BACKUP_COPY_DIR keeps the original single-target contract;
  // BACKUP_COPY_DIRS adds semicolon-separated mirrors (for example a second local drive)
  // without replacing the existing cloud backup.
  let offsite = '';
  const copyDirs = [...new Set([
    process.env.BACKUP_COPY_DIR,
    ...String(process.env.BACKUP_COPY_DIRS || '').split(';'),
  ].map(x => String(x || '').trim()).filter(Boolean))];
  const offsiteResults = [];
  for (const copyDir of copyDirs) {
    try {
      fs.mkdirSync(copyDir, { recursive: true });
      fs.copyFileSync(path.join(BACKUP_DIR,'auto-'+ts+'.db'),   path.join(copyDir,'auto-'+ts+'.db'));
      fs.copyFileSync(path.join(BACKUP_DIR,'auto-'+ts+'.json'), path.join(copyDir,'auto-'+ts+'.json'));
      for (const ext of ['.db','.json']) {
        const off=fs.readdirSync(copyDir).filter(f=>f.startsWith('auto-')&&f.endsWith(ext)).sort().reverse();
        for (const f of off.slice(MAX_BACKUPS_OFFSITE)) { try { fs.unlinkSync(path.join(copyDir,f)); } catch(_){} }
      }
      let offUp = 0; try { offUp = mirrorUploads(path.join(copyDir, 'uploads')); } catch(_){}
      offsiteResults.push(path.basename(copyDir) + ' ✓ (+' + offUp + ' uploads)');
    } catch (e) {
      offsiteResults.push(path.basename(copyDir) + ' FAILED: ' + e.message);
      console.warn('[Backup] off-site copy failed for', copyDir + ':', e.message);
    }
  }
  if (offsiteResults.length) offsite = ' | mirrors ' + offsiteResults.join(', ');
  const total=Object.values(backup.stats).reduce((a,b)=>a+b,0);
  const result = `${ts} — ${total} records | .db + .json saved${up}${offsite}${walWarn}`;
  opsHealth.recordSuccess('backup', result);
  return result;
  } catch (e) {
    try { opsHealth.recordError('backup', e); } catch (_) {}
    throw e;
  }
}

// Stamp PPPoE presence and auto-create a repair ticket for any active client
// whose connection has been offline longer than the threshold (default 24h).
async function jobOfflineTickets() {
  let enabled = true; try { const e = db.prepare("SELECT value FROM settings WHERE key='offline_tickets_enabled'").get(); if (e && e.value === '0') enabled = false; } catch (_) {}
  if (!enabled) return 'disabled';
  let hrs = 24; try { const h = db.prepare("SELECT value FROM settings WHERE key='offline_ticket_hours'").get(); hrs = parseInt(h && h.value, 10) || 24; } catch (_) {}
  const router = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 AND (role IS NULL OR role != 'vendo') ORDER BY id LIMIT 1").get();
  if (!router) return 'No router configured';
  const clients = db.prepare("SELECT id, pppoe_username AS user FROM clients WHERE status='active' AND pppoe_username IS NOT NULL AND pppoe_username != ''").all();
  if (!clients.length) return '0 active clients';
  let online = new Set();
  await withRestClient({ host: router.host, port: router.port, user: router.username, password: router.password }, async cl => {
    const active = await cl.write('/ppp/active/print');
    online = new Set(active.map(a => String(a.name || '').toLowerCase()));
  }).catch(e => { throw new Error('Router: ' + e.message); });
  const stampOnline = db.prepare("UPDATE clients SET last_online=datetime('now','localtime') WHERE id=?");
  const offlineHrs = db.prepare("SELECT last_online, (julianday('now','localtime') - julianday(last_online))*24.0 AS hrs FROM clients WHERE id=?");
  const tickets = require('./routes/tickets');
  let stamped = 0, created = 0, notes = 0;
  for (const c of clients) {
    const u = String(c.user).toLowerCase();
    if (online.has(u)) {
      stampOnline.run(c.id); stamped++;
      try { notes += tickets.noteReconnected(c.id) || 0; } catch (_) {}
    } else {
      const row = offlineHrs.get(c.id);
      if (row && row.last_online && row.hrs >= hrs) {
        try { if (tickets.createOfflineTicket(c.id, hrs)) created++; } catch (e) { console.warn('[OfflineTicket]', c.user, e.message); }
      }
    }
  }
  db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(router.id);
  return `${stamped} online, ${created} repair ticket(s) created, ${notes} reconnect note(s) (>${hrs}h)`;
}

// Post an alert into team chat so a silent failure in a money/connectivity-critical job
// (enforcement can't reach the router → overdue clients keep free service; sync fails →
// drift) is actually SEEN. Throttled to once per key per hour so a router that's down for
// a day doesn't spam the channel. Best-effort — never throws into the scheduler.
const _alertedAt = {};
function alertAdmin(key, message) {
  try {
    const now = Date.now();
    if (_alertedAt[key] && now - _alertedAt[key] < 60 * 60 * 1000) return;
    _alertedAt[key] = now;
    require('./lib/chat').addMessage({ sender_type: 'system', sender_id: 0, sender_name: 'System', message: '⚠️ ' + message });
    console.warn('[alertAdmin]', message);
  } catch (_) {}
}
// Wrap a job so a thrown error OR a self-reported error count raises an admin alert.
// Returns the job's own status string on success so the Scheduler UI is unchanged.
// A single failure is retried once (~10s) before alerting — a momentary blip or a deploy
// restart shouldn't page anyone. When a previously-FAILED job succeeds again, a recovery
// notice is posted so alerts never dangle in team chat.
const _jobFailed = {};   // key -> true while a job is in a failed state
function alerted(name, key, fn) {
  return async () => {
    const attempt = async () => {
      const result = await fn();
      if (typeof result === 'string' && /(^|[^0-9])([1-9]\d*) errors?\b/.test(result)) {
        alertAdmin(key, name + ' completed with errors: ' + result);
      }
      if (_jobFailed[key]) {
        _jobFailed[key] = false;
        delete _alertedAt[key];   // clear the throttle so the next real failure alerts immediately
        try { require('./lib/chat').addMessage({ sender_type: 'system', sender_id: 0, sender_name: 'System', message: '✅ ' + name + ' recovered — running normally again.' }); } catch (_) {}
      }
      return result;
    };
    try {
      return await attempt();
    } catch (first) {
      // one retry after a short pause before declaring failure
      await new Promise(r => setTimeout(r, 10 * 1000));
      try {
        const result = await attempt();
        console.warn('[alerted] ' + name + ' succeeded on retry (first attempt: ' + (first && first.message || first) + ')');
        return result;
      } catch (e) {
        _jobFailed[key] = true;
        alertAdmin(key, name + ' FAILED (after retry): ' + (e && e.message || e) + '. Overdue clients may not be enforced — check the router.');
        throw e;   // preserve the scheduler's error status
      }
    }
  };
}

// ── Schedules ─────────────────────────────────────────────────────────────────
scheduler.every('Enforce Non-Payment',  60*60*1000, alerted('Enforce Non-Payment', 'enforce', jobEnforce), false);
// Network Monitor supersedes the old 30-min offline job: it does presence stamping,
// individual offline tickets AND mass-outage detection. A 10-second RouterOS snapshot gives the
// dashboard near-real-time PPPoE presence; monitoring.js single-flights overlapping/manual calls.
scheduler.every('Network Monitor', 10*1000, alerted('Network Monitor', 'netmon', () => require('./routes/monitoring').scan()), true);
// Independent recovery sweep: closes all system-created Grid Power tickets whose linked
// outage is already resolved, including historical tickets left behind by older monitors.
scheduler.every('Auto-close Grid Power Tickets', 5*60*1000, () => require('./routes/tickets').autoCloseRecoveredGridPowerTickets().message, true);
/* runImmediately = true, deliberately. The interval can be lengthened from the Scheduler
 * screen (it is currently overridden to hourly), and with `false` the first run only happens
 * one whole interval AFTER boot. Any restart inside that window resets the clock, so on a
 * server that restarts at all often the job effectively never runs — device rows then sit
 * frozen mid-confirmation and the Devices tab reports stale failures as live outages. That
 * is exactly what happened: 35 machines were showing "offline" from a sweep 100 minutes
 * earlier, and a single manual run cleared all 35. Sweeping once at startup costs ~20s and
 * guarantees the board is true shortly after every boot. */
scheduler.every('Infra Device Monitor', 15*1000, () => require('./routes/monitoring').deviceMonitor(), true);
// A job raised while nobody was clocked in is assigned to nobody, for ever: auto-assign runs
// once at creation and never tries again. That is how 92 tickets came to be marked "no
// technician on duty — left unassigned for field pickup", and how 15 urgent ones sat unclaimed
// while three technicians were on duty with empty screens. This retries them the moment someone
// is actually available. Deliberately unassigned jobs are never touched — see assignOrphans().
scheduler.every('Assign Orphaned Jobs', 5*60*1000, () => require('./routes/tickets').assignOrphans(), false);
// Kitifi has no push/webhook feed, so poll it at a near-real-time cadence and let the
// monitoring SSE stream push each completed snapshot to open dashboards. syncFromKitifi()
// coalesces overlapping ticks and backs off failures, so a slow panel is never hammered.
// No-op unless Kitifi credentials are configured + enabled (System → Network Monitor).
scheduler.every('OLT SNMP Monitor', 5*60*1000, () => require('./routes/olt').pollConnections(), true);
scheduler.every('Kitifi Vendo Sync', 10*1000, () => require('./routes/monitoring').syncFromKitifi(), true);
// Optional dead-man heartbeat to a service on another host. If this process/PC/site disappears,
// the remote monitor notices the missing pulse—the local monitor cannot alert about its own death.
scheduler.every('External Monitor Heartbeat', 60*1000, () => require('./routes/monitoring').sendWatchdogHeartbeat(), false);
// Health & Improvement Engine: observe → diagnose → auto-remedy a safe whitelist → recommend the
// rest. Gated by the `improve_enabled` setting; auto-fixes are reversible, silent, non-financial.
scheduler.every('Self-Improve (Support)', 10*60*1000, async () => { const r = await require('./routes/improve').run({ apply: true, persist: true, trigger: 'scheduler', actor: 'Scheduler' }); return r && r.summary; }, false);
// Inventory alerts: scan stock/warranty/procurement/repairs and raise notifications.
scheduler.every('Inventory Alerts', 30*60*1000, () => { const c = require('./routes/inventory-hub').generate(); return c + ' alert(s) raised'; }, false);
// Morning vendo summary — yesterday's sales per group, machines down, overdue collections.
scheduler.daily('Vendo Daily Digest', 7, 30, () => require('./routes/vendo').jobVendoDigest());
scheduler.daily('MikroTik Full Sync',   2, 0, alerted('MikroTik Full Sync', 'sync', jobSync));
scheduler.daily('Auto Invoice Generation', 8, 0, jobInvoices);
scheduler.daily('Auto Backup',          3, 0, jobBackup);
scheduler.daily('SMS Payment Reminders', 9, 0, () => require('./lib/sms').jobSmsReminders(3));
// Webhook registration is idempotent. Retry periodically because the billing app
// and the private gateway may start in either order after a Windows reboot.
scheduler.every('SMS Webhook Registration', 5 * 60 * 1000, ensureSmsGatewayWebhooks, false);
// SMS Inbound Sync polling is disabled — incoming messages now arrive through
// the signed sms-gate.app webhook mounted at /api/sms/gw-webhook.
// scheduler.every('SMS Inbound Sync', 2*60*1000, () => require('./routes/sms').jobSmsInboundSync(), false);
// Mark yesterday's no-shows as absent so payroll deducts them (and you can correct
// them in the DTR before computing). Never marks today/future days.
scheduler.daily('Auto-Mark Absences', 1, 0, () => require('./routes/payroll').jobMarkAbsences());
scheduler.every('Employee Shift Reminders', 15 * 60 * 1000, () => require('./lib/sms').jobEmployeeReminders(), false);
scheduler.every('Employee GPS Health', 3 * 60 * 1000, () => require('./lib/gps-tracking').scanStale().message, true);
scheduler.every('Auto-Reassign Unaccepted', 5 * 60 * 1000, () => require('./routes/tickets').autoReassignStale(), false);
scheduler.daily('Low Stock Alert', 8, 30, () => require('./routes/inventory').jobLowStockAlert());
scheduler.every('PayMongo Payment Sync', 3 * 60 * 1000, () => require('./routes/paymongo').pollPendingPaymongo(), false);
scheduler.daily('Recurring Expenses', 6, 0, () => {
  const n = require('./routes/accounting').generateRecurring();
  return n ? (n + ' recurring expense(s) posted') : 'none due';
});
scheduler.daily('Daily Attendance Summary', 8, 0, () => require('./routes/payroll').dailyAttendanceSummary());
// Watches for urgent-unassigned and about-to-breach tickets. Alerts only — it never
// auto-assigns, because a falsely-assigned ticket looks handled and an unassigned one
// does not. Gated OFF by default (sla_alerts_enabled); preview it before arming.
scheduler.every('SLA Watch', 15 * 60 * 1000, () => require('./routes/tickets').jobSlaWatch(), false);
/* Watches the things that fail silently — the SMS gateway, dispatch stalls, roster
 * contradictions, and inventory drifting off the ledger. Every other monitor watches the
 * network; none watched the machinery that carries the warnings, which is how a seven-day SMS
 * outage passed unnoticed while 217 network events were logged in the same window.
 * Half-hourly: these are slow-moving conditions, and alertAdmin throttles to hourly per key
 * anyway, so checking harder would only burn cycles. */
scheduler.every('Watchdog', 30 * 60 * 1000, () => require('./lib/watchdog').run(alertAdmin).summary, false);
// Every 3 minutes, not hourly. A badge punch drives on_duty — and therefore the employee
// portal's "shift started" state, dispatch, and field GPS collection. At an hourly pull a
// technician who badged in at 08:00 could still read as off duty at 08:59.
// Pull is the fallback: point the terminal's Cloud Server Setting at /iclock and punches
// arrive in real time instead. Overridable in Scheduler.
scheduler.every('Biometric Attendance Pull', 3 * 60 * 1000, () => require('./routes/payroll').biometricPull(), false);
// ICMP reachability check for the biometric terminal — feeds the app-attendance fallback.
scheduler.every('Biometric Ping', 2 * 60 * 1000, () => require('./routes/payroll').biometricPing(), true);
// Trim high-churn breadcrumb tables nightly (after the 03:00 backup) to keep the DB lean.
scheduler.daily('Data Retention Sweep', 3, 40, () => { const r = retentionSweep(false); return typeof r === 'string' ? r : `purged ${r.total} old rows${r.results._vacuumed ? ' + VACUUM' : ''}`; });
scheduler.every('Ledger Income Sync', 60 * 60 * 1000, () => {
  const r = require('./routes/accounting').syncIncomeJournal();
  return r.total ? (r.total + ' income entries posted (pay ' + r.payments + ', pos ' + r.pos + ', vendo ' + r.vendo + ')') : 'ledger already current';
}, false);
scheduler.daily('Monthly Depreciation', 4, 0, () => {
  const r = require('./routes/accounting').runDepreciation();
  return r.posted ? (r.posted + ' depreciation entr(ies) posted across ' + r.assets + ' asset(s)') : 'none due';
});

async function ensureSmsGatewayWebhooks() {
  const smsLib = require('./lib/sms');
  const appUrl = (process.env.APP_URL || '').replace(/\/+$/, '');
  if (!appUrl) return 'skipped: APP_URL is not configured';
  if (smsLib.activeGateway() !== 'local') return 'skipped: SMS gateway is not configured';
  const results = await smsLib.ensureGatewayWebhooks(appUrl + '/api/sms/gw-webhook');
  const summary = results.map(x => x.event + '=' + x.status).join(', ');
  console.log('[SMS gateway] webhooks:', summary);
  return summary;
}

// ── Start ─────────────────────────────────────────────────────────────────────
// All route files have now created their tables — build indexes + refresh stats.
try { db.optimize(); } catch (e) { console.warn('[DB] optimize skipped:', e.message); }
app.listen(PORT, () => {
  console.log('MikroTik Billing System running on http://localhost:' + PORT);
  // First attempt shortly after boot; the recurring scheduler job above handles
  // the case where Docker becomes ready later.
  if (process.env.DISABLE_SMS_WEBHOOK_AUTOREGISTER !== '1') {
    setTimeout(() => ensureSmsGatewayWebhooks()
      .catch(e => console.warn('[SMS gateway] webhook register skipped:', e.message)), 20000);
  }
}).on('error', (err) => {
  // A process without its HTTP listener is not a healthy billing server.
  // Exit even though the global subsystem exception handler keeps running.
  logger.error('http_listen_failed', { error: err });
  process.exit(1);
});
// (captive-portal + reconciliation build verified 2026-07)
