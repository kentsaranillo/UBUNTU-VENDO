process.env.PG_SCHEMA='test_'+require('node:crypto').randomBytes(8).toString('hex');
'use strict';

const runner = require('node:test');
function test(name,fn){return runner(name,{skip:(process.platform==='win32'&&name==='complete Debian-native vendo flow'?'Debian-native backup/restore requires /usr/bin/pg_dump and POSIX filesystem semantics; covered by Linux CI':false)||(process.env.TEST_API_ONLY==='1'&&name!=='complete Debian-native vendo flow')||(process.env.TEST_STATIC_ONLY==='1'&&name==='complete Debian-native vendo flow')},fn)}
Object.assign(test,runner);
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PASSWORD = 'Test-admin-password-2026!';
const PROVISION_KEY = 'test-provision-key-123456789';
const CLIENT = '02:00:00:00:00:11';
const CLIENT_2 = '02:00:00:00:00:22';
const CLIENT_3 = '02:00:00:00:00:33';
const CLIENT_4 = '02:00:00:00:00:44';
const CLIENT_5 = '02:00:00:00:00:55';
let child;
let base;
let tempDir;
let output = '';

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
    server.on('error', reject);
  });
}
async function request(url, options = {}, mac = CLIENT) {
  const response = await fetch(`${base}${url}`, { ...options, headers: { 'content-type': 'application/json', 'x-test-client-mac': mac, ...(options.headers || {}) } });
  const type = response.headers.get('content-type') || '';
  const body = type.includes('json') ? await response.json() : await response.text();
  return { response, body };
}
async function requestHost(host, path = '/') {
  const target = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: target.hostname, port: target.port, path, method: 'GET', headers: { host } }, response => {
      response.resume();
      response.on('end', () => resolve(response));
    });
    req.on('error', reject);
    req.end();
  });
}
async function waitHealthy() {
  const allowance=process.env.TEST_STARTUP_TIMEOUT_MS===undefined?8000:Number(process.env.TEST_STARTUP_TIMEOUT_MS);
  assert(Number.isSafeInteger(allowance)&&allowance>=1000&&allowance<=180000,'Use a bounded test startup allowance.');
  const deadline=Date.now()+allowance;
  while(Date.now()<deadline) {
    try { const result = await request('/health'); if (result.response.ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Server did not become healthy:\n${output}`);
}

test.before(async () => {
  if(process.env.TEST_STATIC_ONLY==='1')return;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debian-vendoos-test-'));
  const port = await freePort(); base = `http://127.0.0.1:${port}`;
  child = spawn(process.env.NODE_BINARY||process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, NETWORK_SAFE_APPLY:'0', PORT: String(port), HOST: '127.0.0.1', DATA_DIR: tempDir, DB_FILE: path.join(tempDir, 'test.db'), BACKUP_DIR: path.join(tempDir, 'backups'), ADMIN_PASSWORD: PASSWORD, PROVISION_KEY, ALLOW_TEST_MAC: '1', DISABLE_SYSTEM_POWER: '1', COIN_LEASE_SECONDS: '5', PORTAL_URL: `${base}/` },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
  await waitHealthy();
});
test.after(async () => {
  if(process.env.TEST_STATIC_ONLY==='1')return;
  if (child && child.exitCode === null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)); }
  fs.rmSync(tempDir, { recursive: true, force: true });
  const database=new (require('../postgres-db').PostgresDatabase)();
  try{await database.query('DROP SCHEMA "'+process.env.PG_SCHEMA+'" CASCADE');}finally{await database.close();}
});

test('Smart QoS supports CAKE, FQ-CoDel fallback, and routing optimization', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  const sync = fs.readFileSync(path.join(ROOT, 'vlan-sync.js'), 'utf8');
  const firewall = fs.readFileSync(path.join(ROOT, 'deploy', 'debian', 'vendo.nft'), 'utf8');
  assert.match(html, /Smart QoS &amp; SQM/);
  assert.match(html, /value="fq_codel"/);
  assert.match(html, /Gaming · lowest latency/);
  assert.match(html, /cake_profile/);
  assert.match(html, /cake_overhead_bytes/);
  assert.match(client, /cakeStatusDetail/);
  assert.match(html, /id="sqmRuntimeStats"/);
  assert.match(html, /id="sqmInterfacesBody"/);
  assert.match(client, /function renderSqmRuntime/);
  assert.match(client, /Queue backlog/);
  assert.match(html, /Configured bandwidth utilization/);
  assert.match(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'), /function sqmQueueStats/);
  assert.match(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'), /'qdisc', 'show'/);
  assert.match(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'), /const queueStats = sqmQueueStats\(\)/);
  assert.match(client, /cake_ack_filter/);
  assert.match(client, /function applySqmPreset/);
  assert.match(sync, /dual-dsthost/);
  assert.match(sync, /dual-srchost/);
  assert.match(sync, /function applyFqCodel/);
  assert.match(sync, /'htb', 'default', '10'/);
  assert.match(sync, /requested_algorithm: 'cake'/);
  assert.match(sync, /net\.ipv4\.tcp_mtu_probing=1/);
  assert.match(sync, /cake-status\.json/);
  assert.match(firewall, /ct state invalid drop/);
  assert.match(firewall, /tcp option maxseg size set rt mtu/);
});

test('network administration is organized into focused accessible sections', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  for (const label of ['Health', 'WAN', 'Customers', 'Diagnostics', 'Changes']) assert.match(client, new RegExp(`label:'${label}'`));
  for (const id of ['networkOverviewPanel', 'networkOverviewStats', 'networkDetailGrid', 'networkHealthList']) assert.match(html, new RegExp(`id="${id}"`));
  for (const section of ['interfaces', 'multiwan', 'bandwidth', 'vlans']) assert.match(html, new RegExp(`data-network-section="${section}"`));
  assert.match(html, /id="interfaceLinksPanel"/);
  assert.match(client, /event\.key==='ArrowRight'/);
  assert.match(client, /button\.tabIndex=i===index\?0:-1/);
  assert.match(client, /button\.dataset\.sectionKey/);
  assert.match(client, /function renderNetworkOverview/);
  assert.match(client, /networkOverviewStatus/);
  assert.match(css, /data-subsection="bandwidth"/);
  assert.match(css, /network-overview-stats/);
  assert.match(css, /th:nth-child\(8\)\{width:18%\}/);
  assert.match(client, /wan-source-button/);
});

test('rate editor uses day hour minute second fields', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  for (const field of ['duration_days', 'duration_hours', 'duration_minutes', 'duration_seconds']) assert.match(html, new RegExp(`name="${field}"`));
  assert.match(client, /rateDurationParts/);
  assert.match(client, /pad\(p\.minutes\)\}m/);
  assert.match(client, /Number\(v\.duration_days\)\*86400/);
  assert.match(server, /int\(body\.duration_seconds, 0, 1, 365 \* 86400\)/);
});

test('voucher generation and print use day hour minute second time and validity', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  for (const prefix of ['duration', 'validity']) for (const part of ['days', 'hours', 'minutes', 'seconds']) assert.match(html, new RegExp(`name="${prefix}_${part}"`));
  assert.match(html, /Voucher validity/);
  assert.match(html, /<th>Validity<\/th>/);
  assert.match(client, /<b>TIME<\/b> \$\{rateDuration\(r\.duration_seconds\)\}/);
  assert.match(client, /<b>VALID<\/b>/);
  assert.match(client, /function voucherValidity/);
  assert.match(server, /const validity = int\(body\.validity_seconds, 0, 0, 3650 \* 86400\)/);
  assert.match(server, /validity \? futureIso\(validity\)/);
});

test('stations display sortable ESP uptime from heartbeat telemetry', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  assert.match(html, /<th>Station uptime<\/th>/);
  assert.match(html, /admin\.js\?v=0\.10\.22/);
  assert.match(client, /function stationUptime/);
  assert.match(client, /m\.telemetry\?\.uptime_seconds/);
  assert.match(client, /Last reported/);
  assert.match(client, /data-sort-value="\$\{uptime\}"/);
});

test('role-based access UI exposes team management and adapts by permission', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(html, /id="accessControlPanel"/);
  assert.match(html, /id="adminUsersBody"/);
  for (const role of ['owner', 'admin', 'technician', 'collector', 'seller', 'viewer']) assert.match(html, new RegExp(`value="${role}"`));
  assert.match(client, /function applyRoleAccess/);
  assert.match(client, /write_scopes/);
  assert.match(client, /can_manage_users/);
  assert.match(client, /role-readonly/);
  assert.match(server, /function adminCan/);
  assert.match(server, /At least one enabled Owner or Admin account is required/);
});

test('admin exposes automatic pause and reconnect customer controls', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(client, /sessionActionButton\('auto_pause'/);
  assert.match(client, /Auto paused/);
  assert.match(client, /Reconnect now/);
  assert.match(html, /name="auto_pause_reconnect_enabled"/);
  assert.match(html, /Automatic pause &amp; reconnect/);
  assert.match(client, /auto_pause_reconnect_enabled/);
  assert.match(server, /auto_reconnect/);
  assert.match(server, /access\.auto_reconnected/);
});

test('Live Users actions use compact accessible icon buttons', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.match(html, /style\.css\?v=0\.8\.33/);
  assert.match(client, /const sessionActionIcons=/);
  assert.match(client, /class="mini-button session-icon-button/);
  assert.match(client, /aria-label="\$\{esc\(label\)\}"/);
  assert.match(client, /title="\$\{esc\(label\)\}"/);
  for (const action of ['speed','extend','auto_pause','pause','resume','disconnect','block','unblock','delete']) assert.match(client, new RegExp(`${action}:`));
  assert.match(css, /\.session-icon-button\{[^}]*width:32px/);
  assert.match(css, /\.session-icon-button:focus-visible/);
});

test('Live Users traffic usage is collected from per-client nftables counters', () => {
  const firewall = fs.readFileSync(path.join(ROOT, 'deploy', 'debian', 'vendo.nft'), 'utf8');
  const sync = fs.readFileSync(path.join(ROOT, 'access-sync.js'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  assert.match(firewall, /set accounting_upload[\s\S]*?counter/);
  assert.match(firewall, /set accounting_download[\s\S]*?counter/);
  assert.ok(firewall.indexOf('ip saddr @accounting_upload') < firewall.indexOf('ct state established,related accept'));
  assert.ok(firewall.indexOf('ip daddr @accounting_download') < firewall.indexOf('ct state established,related accept'));
  assert.match(sync, /function syncAccounting/);
  assert.match(sync, /column: 'bytes_in'/);
  assert.match(sync, /column: 'bytes_out'/);
  assert.match(sync, /SET \$\{direction\.column\}=\$\{direction\.column\}\+\?/);
  assert.match(client, /function refreshSessionUsage/);
  assert.match(client, /setInterval\(refreshSessionUsage,2000\)/);
  assert.match(html, /admin\.js\?v=0\.10\.22/);
});

test('Add Time uses an accessible DD HR MIN dialog with validity preview', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.match(html, /id="extendSessionModal"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.match(html, /Time to add · DD \/ HR \/ MIN/);
  assert.match(html, /name="days"/);
  assert.match(html, /name="hours"/);
  assert.match(html, /name="minutes"/);
  assert.match(html, /id="extendNewValidity"/);
  assert.match(html, /id="extendExpiryDate"/);
  assert.doesNotMatch(client, /prompt\('Minutes to add'/);
  assert.match(client, /function accessDuration/);
  assert.match(client, /function updateExtendValidity/);
  assert.match(client, /action:'extend',seconds/);
  assert.match(css, /\.extend-validity/);
});

test('voucher form automatically prepares a readable batch code', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.match(html, /id="newVoucherBatchCode"/);
  assert.match(html, /Generated automatically\. You may replace it/);
  assert.match(client, /function voucherBatchCode/);
  assert.match(client, /VB-\$\{date\.getFullYear\(\)\}/);
  assert.match(client, /setVoucherBatchCode\(true\)/);
  assert.match(client, /vouchers generated in \$\{r\.batch_code\}/);
  assert.match(css, /\.batch-code-control/);
});

test('random MAC protection uses persistent identity and MAC history', () => {
  const adminClient = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  const portalClient = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(server, /device_mac_history/);
  assert.match(server, /vendo_device_key=.*Max-Age=31536000/);
  assert.match(server, /HttpOnly; SameSite=Lax/);
  assert.match(server, /targetRemaining/);
  assert.match(adminClient, /Random MAC/);
  assert.match(adminClient, /previous_mac/);
  assert.match(portalClient, /Private MAC changed/);
  assert.match(portalClient, /identity_conflict/);
});

test('admin exposes fleet-wide ESP OTA controls and progress', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  assert.match(html, /id="deployAllFirmware"/);
  assert.match(html, /id="firmwareRollouts"/);
  assert.match(html, /Start safe rollout/);
  assert.match(html, /id="firmwareStatusBody"/);
  assert.match(html, /ESP8266-W5500/);
  assert.match(client, /all_esp:true/);
  assert.match(client, /strategy:'canary'/);
  assert.match(client, /Verifying health/);
  assert.match(client, /refreshFirmwareStatus/);
  assert.match(client, /waiting_offline/);
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const firmware = fs.readFileSync(path.join(ROOT, 'firmware', 'fleet', 'src', 'main.cpp'), 'utf8');
  assert.match(server, /function otaSignature/);
  assert.match(server, /function createFirmwareRollout/);
  assert.match(firmware, /validOtaManifest/);
  assert.match(firmware, /writeVerifiedFirmware/);
});

test('per-client speed limits use traffic-control filters alongside CAKE', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  const sync = fs.readFileSync(path.join(ROOT, 'access-sync.js'), 'utf8');
  assert.match(client, /sessionActionButton\('speed'/);
  assert.match(client, /Download\/upload speed/);
  assert.match(sync, /clsact/);
  assert.match(sync, /flower/);
  assert.match(sync, /src_ip/);
  assert.match(sync, /dst_ip/);
  assert.match(sync, /pref', '40000/);
  assert.match(html, /id="userSpeedForm"/);
  assert.match(client, /api\/admin\/network\/user-speed/);
});

test('ESP8266 pins use board silk-screen labels in the admin UI', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  assert.match(html, /D1 \(GPIO5\)/);
  assert.match(html, /D4 \(GPIO2\)/);
  assert.match(html, /D8 \(GPIO15\)/);
  assert.match(client, /function pinLabel/);
  assert.match(client, /16:'D0',5:'D1',4:'D2',0:'D3',2:'D4',14:'D5',12:'D6',13:'D7',15:'D8'/);
  assert.match(client, /\['Coin input',pinLabel\(m\.board,m\.coin_pin\)\]/);
});

test('network interface table supports large paged views', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  assert.match(html, /id="interfacePageSize"/);
  assert.match(html, /value="100"/);
  assert.match(html, /value="500"/);
  assert.match(html, /value="1000"/);
  assert.match(client, /function paginateInterfaces/);
  assert.match(client, /interfacePagePrevious/);
  assert.match(client, /interfacePageNext/);
});

test('all customer networks advertise the requested public DNS defaults', () => {
  const sync = fs.readFileSync(path.join(ROOT, 'vlan-sync.js'), 'utf8');
  const dnsmasq = fs.readFileSync(path.join(ROOT, 'deploy', 'debian', 'dnsmasq.conf'), 'utf8');
  const firewall = fs.readFileSync(path.join(ROOT, 'deploy', 'debian', 'vendo.nft'), 'utf8');
  assert.match(sync, /CLIENT_DNS = '8\.8\.8\.8,1\.1\.1\.1'/);
  assert.match(sync, /option:dns-server,\$\{CLIENT_DNS\}/);
  assert.ok(dnsmasq.indexOf('server=8.8.8.8') < dnsmasq.indexOf('server=1.1.1.1'));
  assert.match(firewall, /ip daddr \{ 8\.8\.8\.8, 1\.1\.1\.1 \} udp dport 53 accept/);
  assert.match(firewall, /ip daddr \{ 8\.8\.8\.8, 1\.1\.1\.1 \} tcp dport 53 accept/);
});

test('VLAN DHCP scales to large ranges and exposes a health checker', () => {
  const dnsmasq = fs.readFileSync(path.join(ROOT, 'deploy', 'debian', 'dnsmasq.conf'), 'utf8');
  const source = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'public', 'admin.js'), 'utf8');
  assert.match(dnsmasq, /^port=0$/m);
  assert.doesNotMatch(dnsmasq, /^bind-dynamic$/m);
  assert.match(source, /function vlanHealth/);
  assert.match(source, /\/api\/admin\/network\/vlans\/health/);
  assert.match(source, /vlan_health:\s*await vlanHealth\(snapshot\)/);
  assert.match(html, /id="checkVlans"/);
  assert.match(html, /id="vlanHealthSummary"/);
  assert.match(client, /function renderVlanHealth/);
  assert.match(client, /api\/admin\/network\/vlans\/health/);
});

test('PostgreSQL uses async pooling and indexed network queries',()=>{
 const source=fs.readFileSync(path.join(ROOT,'server.js'),'utf8');
 const driver=fs.readFileSync(path.join(ROOT,'postgres-db.js'),'utf8');
 assert.match(driver,/new Pool/);assert.match(driver,/statement_timeout/);assert.match(driver,/lock_timeout/);
 assert.doesNotMatch(source,/node:sqlite|DatabaseSync|PRAGMA/);
 for(const index of ['zones_vlan_lookup','machines_zone_enabled','rates_zone_lookup','coin_sessions_status_expiry','coin_pulses_session','access_identity_updated','hardware_commands_machine_status','firmware_rollouts_status','admin_sessions_expiry','sales_machine_created','vouchers_status_expiry'])assert.match(source,new RegExp('CREATE INDEX IF NOT EXISTS '+index));
});

test('runtime is capacity tuned for 1000 active vendo stations', () => {
  const source = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const portal = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const firmware = fs.readFileSync(path.join(ROOT, 'firmware', 'fleet', 'src', 'main.cpp'), 'utf8');
  assert.match(source, /const statementCache = new Map/);
  assert.match(source, /DEVICE_HEARTBEAT_PERSIST_MS/);
  assert.match(source, /heartbeatPersistedAt/);
  assert.match(source, /api\/admin\/capacity/);
  assert.match(source, /target_active_stations:\s*1000/);
  assert.match(source, /server\.maxConnections = 5000/);
  assert.match(source, /setInterval\((?:async )?\(\) => cleanup\(true\)\.catch/);
  assert.match(portal, /startCoinStream\(\); pollCoin\(\)/);
  assert.match(portal, /readyState===1\?1500:750/);
  assert.match(portal, /setInterval\(renderCoinCountdown, 250\)/);
  assert.match(portal, /coinDeadline - Date\.now\(\)/);
  assert.match(portal, /String\(value\)\.padStart\(2, '0'\)/);

  assert.match(firmware, /VENDO_FIRMWARE_VERSION "0\.2\.\d+"/);
  assert.match(firmware, /heartbeatJitterMs/);
  assert.match(firmware, /heartbeat_idle_ms/);
});

test('10.0.0.1 redirects to the portal without an explicit port', () => {
  const firewall = fs.readFileSync(path.join(ROOT, 'deploy', 'debian', 'vendo.nft'), 'utf8');
  const shortcut = 'iifname @customer_interfaces ip daddr 10.0.0.1 tcp dport 80 redirect to :3080';
  assert.match(firewall, new RegExp(shortcut.replaceAll('.', '\\.')));
  assert.ok(firewall.indexOf(shortcut) < firewall.indexOf('ether saddr @allowed_macs return'));
});

test('customer identification is VLAN aware and subnet restricted', () => {
  const source = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(source, /function customerZoneForIp/);
  assert.match(source, /zone\.parent_if}\.\$\{zone\.vlan_id/);
  assert.match(source, /'\/proc\/net\/arp'/);
  assert.match(source, /readDhcpLeases\(\)\.find\(item => item\.ip === ip/);
});

test('voucher redemption never applies a VLAN restriction', () => {
  const source = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.doesNotMatch(source, /voucher\.zone_id && Number\(voucher\.zone_id\)/);
  assert.match(source, /seller_code,zone_id,duration_seconds/);
  assert.match(source, /cleanText\(body\.seller_code, 30\) \|\| null, null, duration/);
});

test('complete Debian-native vendo flow', async () => {
  let result=await request('/health');assert.equal(result.response.status,200);assert.equal(result.body.ok,true);
  for(const method of ['GET','HEAD']){
    result=await request('/favicon.ico?from=portal',{method,redirect:'manual'});
    assert.equal(result.response.status,204);assert.equal(result.body,'');
    assert.equal(result.response.headers.get('location'),null);
    assert.equal(result.response.headers.get('cache-control'),'public, max-age=86400');
  }
  result=await request('/portal');assert.equal(result.response.status,200);assert.match(result.body,/insertCoinAudio/);
  assert.equal((result.body.match(/<link rel="stylesheet"/g)||[]).length,1);assert.equal((result.body.match(/<script src=/g)||[]).length,1);assert.equal(result.response.headers.get('vary'),'Accept-Encoding');
  result=await request('/api/captive');assert.equal(result.response.headers.get('content-type'),'application/captive+json');assert.equal(result.response.headers.get('cache-control'),'no-store');assert.equal(result.body.captive,true);assert.equal('seconds-remaining' in result.body,false);
  result=await request('/library/test/success.html',{redirect:'manual'});assert.equal(result.response.status,302);

  result = await request('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'wrong-password' }) }); assert.equal(result.response.status, 401);
  result = await request('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: PASSWORD }) }); assert.equal(result.response.status, 200); assert.equal(result.body.user.role, 'admin'); assert.equal(result.body.user.can_manage_users, true); const adminToken = result.body.token;

  const adminHeaders = { authorization: `Bearer ${adminToken}` };
  result = await request('/api/admin/me', { headers: adminHeaders }); assert.equal(result.response.status, 200); assert.equal(result.body.user.username, 'admin'); const adminUserId = result.body.user.id;
  result = await request('/api/admin/users', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ username: 'readonly.qa', password: 'Viewer-password-2026!', role: 'viewer' }) }); assert.equal(result.response.status, 201); const viewerId = result.body.id;
  result = await request('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: 'readonly.qa', password: 'Viewer-password-2026!' }) }); assert.equal(result.response.status, 200); assert.equal(result.body.user.read_only, true); const viewerHeaders = { authorization: `Bearer ${result.body.token}` };
  result = await request('/api/admin/summary', { headers: viewerHeaders }); assert.equal(result.response.status, 200);
  result = await request('/api/admin/network', { headers: viewerHeaders }); assert.equal(result.response.status, 200);
  result = await request('/api/admin/sales/reset', { method: 'POST', headers: viewerHeaders, body: '{}' }); assert.equal(result.response.status, 403);
  result = await request('/api/admin/users', { headers: viewerHeaders }); assert.equal(result.response.status, 403);
  for(const route of ['/api/admin/backups','/api/admin/backups/download/test.dump','/api/admin/firmware/1/download']){result=await request(route,{headers:viewerHeaders});assert.equal(result.response.status,403,route);}
  result=await request('/api/admin/firmware',{headers:viewerHeaders});assert.equal(result.response.status,200);
  result = await request(`/api/admin/users/${adminUserId}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ role: 'viewer', enabled: true }) }); assert.equal(result.response.status, 409); assert.match(result.body.error, /At least one enabled Owner or Admin/);
  result = await request(`/api/admin/users/${viewerId}`, { method: 'DELETE', headers: adminHeaders }); assert.equal(result.response.status, 200);
  result = await request('/api/admin/system/power', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ action: 'invalid' }) }); assert.equal(result.response.status, 400);
  result = await request('/api/admin/system/power', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ action: 'reboot' }) }); assert.equal(result.response.status, 202); assert.equal(result.body.simulated, true);
  result = await request('/api/admin/system/power', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ action: 'shutdown' }) }); assert.equal(result.response.status, 202); assert.equal(result.body.simulated, true);
  const png = Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);
  result = await request('/api/admin/portal-assets/logo', { method: 'PUT', headers: { ...adminHeaders, 'content-type': 'image/png' }, body: png }); assert.equal(result.response.status, 201); assert.match(result.body.url, /^\/assets\/uploads\/portal-logo\.png\?v=/);
  result = await request('/api/public/branding'); assert.match(result.body.portal_logo_url, /^\/assets\/uploads\/portal-logo\.png\?v=/); assert.ok(Object.hasOwn(result.body, 'portal_banner_url')); assert.ok(Object.hasOwn(result.body, 'portal_insert_sound_url'));
  result = await request(result.body.portal_logo_url); assert.equal(result.response.status, 200);
  result = await request('/api/admin/portal-assets/logo', { method: 'DELETE', headers: adminHeaders }); assert.equal(result.response.status, 200);
  result = await request('/api/public/branding'); assert.equal(result.body.portal_logo_url, '/assets/defaults/vendo-logo.svg'); assert.equal(result.body.portal_banner_url, '/assets/portal-world-battle-royale-bright.webp?v=1');
  result = await request(result.body.portal_logo_url); assert.equal(result.response.status, 200);
  result = await request('/assets/defaults/vendo-banner.webp'); assert.equal(result.response.status, 200); assert.match(result.response.headers.get('cache-control'), /immutable/);

  result = await request('/api/device/provision', { method: 'POST', headers: { 'x-provision-key': PROVISION_KEY }, body: JSON.stringify({ hardware_id: 'ESP8266-AABBCC', name: 'Front Counter', coin_pin: 2, enable_pin: 15 }) });
  assert.equal(result.response.status, 200); const deviceToken = result.body.token; const machineId = Number(result.body.machine.id);
  const deviceHeaders = { 'x-vendo-device': 'ESP8266-AABBCC', authorization: `Bearer ${deviceToken}` };

  result = await request('/api/device/heartbeat', { method: 'POST', headers: deviceHeaders, body: JSON.stringify({ firmware_version: '0.1.0', uptime_seconds: 93784 }) });
  assert.equal(result.response.status, 200); assert.equal(result.body.coin_slot_enabled, false);
  result = await request('/api/admin/machines', { headers: { authorization: `Bearer ${adminToken}` } }); assert.equal(result.body[0].telemetry.uptime_seconds, 93784);
  result = await request(`/api/admin/machines/${machineId}`, { method: 'PATCH', headers: { authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ name: 'Front Counter', location: 'Entrance', coin_pin: 4, enable_pin: 5 }) });
  assert.equal(result.response.status, 200); assert.equal(result.body.coin_pin, 4); assert.equal(result.body.enable_pin, 5);
  result = await request('/api/device/heartbeat', { method: 'POST', headers: deviceHeaders, body: '{}' });
  assert.equal(result.body.config.coin_pin, 4); assert.equal(result.body.config.enable_pin, 5, 'pin changes must reach the ESP on its next heartbeat');
  result = await request(`/api/admin/machines/${machineId}`, { method: 'PATCH', headers: { authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ name: 'Front Counter', location: 'Entrance', coin_pin: 4, enable_pin: 4 }) });
  assert.equal(result.response.status, 400); assert.match(result.body.error, /different GPIO/i);
  result = await request(`/api/admin/machines/${machineId}`, { method: 'PATCH', headers: { authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ name: 'Front Counter', location: 'Entrance', coin_pin: 6, enable_pin: 5 }) });
  assert.equal(result.response.status, 400); assert.match(result.body.error, /ESP8266 coin pulse GPIO/i);
  result = await request('/api/public/context'); assert.equal(result.response.status, 200); assert.equal(result.body.machines.length, 1); assert.equal(result.body.rates.length, 4);

  result = await request('/api/public/sessions', { method: 'POST', body: JSON.stringify({ machine_id: machineId }) });
  assert.equal(result.response.status, 201); const session = result.body; assert.equal(session.amount_centavos, 0); assert.ok(session.seconds_left > 0 && session.seconds_left <= 5);
  const streamResponse = await fetch(`${base}/api/public/sessions/${session.id}/stream?token=${encodeURIComponent(session.token)}`); assert.equal(streamResponse.status, 200); assert.match(streamResponse.headers.get('content-type'), /text\/event-stream/); const streamReader = streamResponse.body.getReader(); const firstStreamEvent = await streamReader.read(); assert.match(new TextDecoder().decode(firstStreamEvent.value), /"amount_centavos":0/);
  result = await request('/api/device/heartbeat', { method: 'POST', headers: deviceHeaders, body: '{}' }); assert.equal(result.body.coin_slot_enabled, true);

  for(const value_centavos of [100.5,'100junk',null,1e20]){
    result=await request('/api/device/pulse',{method:'POST',headers:deviceHeaders,body:JSON.stringify({pulse_id:'invalid-value',value_centavos})});assert.equal(result.response.status,400);
  }
  result=await request(`/api/public/sessions/${session.id}`,{headers:{authorization:`Bearer ${session.token}`}});assert.equal(result.body.amount_centavos,0,'malformed reports cannot create partial credit');
  const pulseStarted=performance.now();
  result = await request('/api/device/pulse', { method: 'POST', headers: deviceHeaders, body: JSON.stringify({ pulse_id: 'boot1-1', value_centavos: 100 }) });
  assert.equal(result.response.status, 200); assert.equal(result.body.amount_centavos, 100); assert.equal(result.body.credited_seconds, 600); assert.ok(result.body.seconds_left >= 4 && result.body.seconds_left <= 5, 'each pulse must reset the configured lease');
  const pulseStreamEvent = await streamReader.read(); console.log('Confirmed PostgreSQL pulse-to-SSE latency ms:',(performance.now()-pulseStarted).toFixed(2)); assert.match(new TextDecoder().decode(pulseStreamEvent.value), /"amount_centavos":100/); await streamReader.cancel();
  result = await request('/api/device/pulse', { method: 'POST', headers: deviceHeaders, body: JSON.stringify({ pulse_id: 'boot1-1', value_centavos: 100 }) });
  assert.equal(result.body.amount_centavos, 100, 'duplicate pulses must be idempotent');
  result = await request('/api/device/pulse', { method: 'POST', headers: deviceHeaders, body: JSON.stringify({ pulse_id: 'boot1-2', value_centavos: 100 }) });
  assert.equal(result.body.amount_centavos, 200); assert.equal(result.body.credited_seconds, 1200);

  result = await request(`/api/public/sessions/${session.id}/complete`, { method: 'POST', headers: { authorization: `Bearer ${session.token}` }, body: '{}' });
  assert.equal(result.response.status, 200); assert.equal(result.body.access.status, 'active'); assert.ok(result.body.access.remaining_seconds >= 1199);

  result = await request('/api/public/sessions', { method: 'POST', body: JSON.stringify({ machine_id: machineId }) }, CLIENT_3);
  assert.equal(result.response.status, 201); const unattendedSession = result.body;
  result = await request('/api/device/pulse', { method: 'POST', headers: deviceHeaders, body: JSON.stringify({ pulse_id: 'boot1-auto-1', value_centavos: 100 }) });
  assert.equal(result.response.status, 200); assert.equal(result.body.amount_centavos, 100);
  for (let attempt = 0; attempt < 32; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 250));
    result = await request(`/api/public/sessions/${unattendedSession.id}`, { headers: { authorization: `Bearer ${unattendedSession.token}` } }, CLIENT_3);
    if (result.body.status === 'completed') break;
  }
  assert.equal(result.body.status, 'completed', 'coin credit must finalize automatically when the countdown ends');
  assert.equal(result.body.amount_centavos, 100); assert.equal(result.body.credited_seconds, 600);
  result = await request('/api/public/access', {}, CLIENT_3); assert.equal(result.body.status, 'active'); assert.ok(result.body.remaining_seconds >= 599);

  const cancelOpened=await request('/api/public/sessions',{method:'POST',body:JSON.stringify({machine_id:machineId})},CLIENT_4);
  assert.equal(cancelOpened.response.status,201);
  const cancelSession=cancelOpened.body,cancelAuth={authorization:`Bearer ${cancelSession.token}`};
  result=await request('/api/device/pulse',{method:'POST',headers:deviceHeaders,body:JSON.stringify({pulse_id:'paid-cancel-test',value_centavos:100})});assert.equal(result.response.status,200);
  result=await request(`/api/public/sessions/${cancelSession.id}/cancel`,{method:'POST',headers:cancelAuth,body:'{}'});assert.equal(result.response.status,200);assert.equal(result.body.session.status,'completed');assert.equal(result.body.access.status,'active');
  result=await request(`/api/public/sessions/${cancelSession.id}/cancel`,{method:'POST',headers:cancelAuth,body:'{}'});assert.equal(result.response.status,200);assert.equal(result.body.session.status,'completed');assert.equal(result.body.access.status,'active');

  result = await request('/api/public/access'); assert.equal(result.body.status, 'active');
  result = await request('/generate_204', { redirect: 'manual' }); assert.equal(result.response.status, 204);
  result=await request('/api/captive');assert.equal(result.body.captive,false);assert.ok(Number.isInteger(result.body['seconds-remaining']));
  result=await request('/success.txt');assert.equal(result.body,'success\n');

  result = await request('/api/public/access/pause', { method: 'POST', body: '{}' }); assert.equal(result.body.status, 'paused');
  result = await request('/api/public/access/resume', { method: 'POST', body: '{}' }); assert.equal(result.body.status, 'active');

  result = await request('/api/admin/vouchers/generate', { method: 'POST', headers: { authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ quantity: 2, duration_seconds: 3600, validity_seconds: 90061, batch_code: 'TEST-BATCH', seller_code: 'SELLER-A' }) });
  assert.equal(result.response.status, 201); assert.equal(result.body.codes.length, 2); const voucherCode = result.body.codes[0];
  assert.equal(result.body.duration_seconds, 3600); assert.equal(result.body.validity_seconds, 90061); assert.ok(Date.parse(result.body.expires_at) > Date.now());
  assert.equal(result.body.zone_id, null, 'new vouchers must work on every customer VLAN by default');
  result = await request('/api/admin/vouchers?batch=TEST-BATCH', { headers: { authorization: `Bearer ${adminToken}` } }); assert.equal(result.body[0].zone_id, null);
  result = await request('/api/public/vouchers/redeem', { method: 'POST', body: JSON.stringify({ code: voucherCode }) }, CLIENT_2);
  assert.equal(result.response.status, 200); assert.equal(result.body.access.status, 'active'); assert.ok(result.body.access.remaining_seconds >= 3599);
  result = await request('/api/public/vouchers/redeem', { method: 'POST', body: JSON.stringify({ code: voucherCode }) }, CLIENT_2); assert.equal(result.response.status, 400); assert.match(result.body.error, /invalid, expired, or already used/i);
  result = await request('/api/public/vouchers/redeem', { method: 'POST', body: JSON.stringify({ code: 'NOT-A-VOUCHER' }) }, CLIENT_2); assert.equal(result.response.status, 400);

  result = await request(`/api/admin/machines/${machineId}/commands`, { method: 'POST', headers: { authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ command: 'restart' }) }); assert.equal(result.response.status, 202);
  result = await request('/api/device/heartbeat', { method: 'POST', headers: deviceHeaders, body: '{}' }); assert.equal(result.body.commands[0].command, 'restart');
  const commandId = result.body.commands[0].id;
  result = await request('/api/device/heartbeat', { method: 'POST', headers: deviceHeaders, body: JSON.stringify({ ack_command_ids: [commandId] }) }); assert.equal(result.response.status, 200);

  result = await request('/api/admin/rates', { method: 'POST', headers: { authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ name: 'PHP 3 / 35 min', price_centavos: 300, duration_seconds: 2100, rate_limit: '6M/6M' }) });
  assert.equal(result.response.status, 200); assert.equal(result.body.length, 5);

  result = await request('/api/admin/summary', { headers: { authorization: `Bearer ${adminToken}` } });
  assert.equal(result.response.status, 200); assert.equal(result.body.total_machines, 1); assert.equal(result.body.online_machines, 1); assert.equal(result.body.sales.length, 4);
  assert.equal(typeof result.body.hardware_usage.cpu_percent, 'number'); assert.equal(typeof result.body.hardware_usage.memory_percent, 'number'); assert.ok(Array.isArray(result.body.interface_usage)); assert.ok(Array.isArray(result.body.interface_usage_history));
  result = await request('/api/admin/usage', { headers: { authorization: `Bearer ${adminToken}` } }); assert.equal(result.response.status, 200); assert.ok(Array.isArray(result.body.usage_history)); assert.ok(Array.isArray(result.body.interface_usage)); assert.ok(Array.isArray(result.body.interface_usage_history));
  assert.equal(result.body.sample_interval_ms,2000);assert.ok(Number.isFinite(Date.parse(result.body.sampled_at)));assert.ok(Array.isArray(result.body.wan_telemetry));
  if(result.body.interface_usage.length){const selected=result.body.interface_usage[0].interface;const scoped=await request('/api/admin/usage?interface='+encodeURIComponent(selected),{headers:{authorization:`Bearer ${adminToken}`}});assert.equal(scoped.response.status,200);assert.equal(scoped.body.interface_history_for,selected);assert.ok(scoped.body.interface_usage_history.every(sample=>sample.interfaces.length<=1&&sample.interfaces.every(i=>i.interface===selected)));}

  assert.equal(typeof result.body.network_usage.rx_bps, 'number'); assert.ok(Array.isArray(result.body.usage_history)); assert.ok(result.body.usage_history.length >= 1);

  const auth = { authorization: `Bearer ${adminToken}` };
  result = await request('/api/admin/network/multiwan', { method: 'POST', headers: auth, body: JSON.stringify({ enabled: false, wans: [] }) }); assert.equal(result.response.status, 200); assert.equal(result.body.enabled, false);
  for (const mode of ['sticky','pcc','device','ecmp','failover']) { result = await request('/api/admin/network/multiwan', {method:'POST',headers:auth,body:JSON.stringify({enabled:false,wans:[],mode})}); assert.equal(result.response.status,200);assert.equal(result.body.mode,mode); }
  result = await request('/api/admin/network/multiwan', {method:'POST',headers:auth,body:JSON.stringify({enabled:false,wans:[],mode:'unsafe'})});assert.equal(result.response.status,400);
  result = await request('/api/admin/network/multiwan', { method: 'POST', headers: auth, body: JSON.stringify({ enabled: true, wans: [] }) }); assert.equal(result.response.status, 400);
  result = await request('/api/admin/network/pbr', { method: 'POST', headers: auth, body: JSON.stringify({ enabled: false, policies: [] }) }); assert.equal(result.response.status, 200); assert.equal(result.body.enabled, false);
  result = await request('/api/admin/network/pbr', { method: 'POST', headers: auth, body: JSON.stringify({ enabled: true, policies: [] }) }); assert.equal(result.response.status, 400);
  result = await request('/api/admin/network', { headers: auth }); assert.equal(result.response.status, 200); assert.equal(result.body.settings.multi_wan_enabled, '0'); assert.ok(['weighted-ecmp','sticky','pcc','device','failover'].includes(result.body.multi_wan.mode)); assert.equal(result.body.settings.multi_wan_mode,'failover'); assert.equal(typeof result.body.interface_configs, 'object'); assert.equal(typeof result.body.interface_roles, 'object'); assert.equal(typeof result.body.interface_apply_status.state, 'string'); assert.equal(typeof result.body.pbr.state, 'string');
  // WAN-source VLANs require a physical port. A container's veth is not one;
  // the physical-source path is exercised in the native Ubuntu rehearsal.
  const configurableInterface = result.body.interfaces.find(item => item.ifname !== 'lo' && !item.linkinfo?.info_kind && item.link_type!=='ppp');
  if(configurableInterface){
    result = await request(`/api/admin/network/interfaces/${encodeURIComponent(configurableInterface.ifname)}/config`, { method: 'PUT', headers: auth, body: JSON.stringify({ mode: 'pppoe', pppoe_username: 'test@example', dns: ['1.1.1.1'], cost: 100 }) }); assert.equal(result.response.status, 400); assert.match(result.body.error, /password/i);
    result = await request(`/api/admin/network/interfaces/${encodeURIComponent(configurableInterface.ifname)}/config`, { method: 'PUT', headers: auth, body: JSON.stringify({ mode: 'pppoe', pppoe_username: 'test@example', pppoe_password: 'secret-value', pppoe_service: 'internet', mtu: 1492, dns: ['1.1.1.1'], cost: 100 }) }); assert.equal(result.response.status, 202); assert.equal(result.body.config.pppoe_password_set, true); assert.equal('pppoe_password' in result.body.config, false);
    result = await request('/api/admin/network', { headers: auth }); assert.equal(result.body.interface_configs[configurableInterface.ifname].pppoe_password_set, true); assert.equal('password' in result.body.interface_configs[configurableInterface.ifname], false); assert.equal(Object.keys(result.body.settings).some(key=>key.startsWith('network_interface_secret:')), false);
    result = await request(`/api/admin/network/interfaces/${encodeURIComponent(configurableInterface.ifname)}/config`, { method: 'PUT', headers: auth, body: JSON.stringify({ mode: 'pppoe', pppoe_username: 'test@example', pppoe_password: '', mtu: 1480, dns: [], cost: 110 }) }); assert.equal(result.response.status, 202);
    result = await request(`/api/admin/network/interfaces/${encodeURIComponent(configurableInterface.ifname)}/config`, { method: 'PUT', headers: auth, body: JSON.stringify({ mode: 'dhcp', dns: ['8.8.8.8'], cost: 100 }) }); assert.equal(result.response.status, 202);
    result = await request('/api/admin/network', { headers: auth }); assert.equal(result.body.interface_configs[configurableInterface.ifname].mode, 'dhcp'); assert.equal(result.body.interface_configs[configurableInterface.ifname].pppoe_password_set, false);
    const parent=configurableInterface.ifname;
    for(const mode of ['dhcp','static','pppoe']){
      const id={dhcp:4001,static:4002,pppoe:4003}[mode];
      result=await request('/api/admin/network/wan-sources',{method:'POST',headers:auth,body:JSON.stringify({parent_interface:parent,vlan_id:id,mode,address:'198.51.100.2/24',gateway:'198.51.100.1',pppoe_username:'fixture-user',pppoe_password:'fixture-wan-secret',weight:2})});assert.equal(result.response.status,202,JSON.stringify(result.body));assert.equal(result.body.config.vlan_id,id);
    }
    result=await request('/api/admin/network/interfaces/'+encodeURIComponent(parent+'.4003')+'/config',{method:'PUT',headers:auth,body:JSON.stringify({mode:'pppoe',pppoe_username:'updated-fixture-user'})});assert.equal(result.response.status,202);assert.equal(result.body.config.vlan_id,4003);
    result=await request('/api/admin/network/wan-sources',{method:'POST',headers:auth,body:JSON.stringify({parent_interface:parent,vlan_id:4095,mode:'dhcp'})});assert.equal(result.response.status,400);
    result=await request('/api/admin/network/wan-sources',{method:'POST',headers:auth,body:JSON.stringify({parent_interface:parent,vlan_id:4004,mode:'static',address:'198.51.100.2/24'})});assert.equal(result.response.status,400);
    result=await request('/api/admin/network',{headers:auth});assert.ok(!JSON.stringify(result.body).includes('fixture-wan-secret'));assert.equal(JSON.parse(result.body.settings.multi_wan_config).length,3);assert.equal(result.body.interface_configs[parent+'.4003'].pppoe_password_set,true);
    result=await request('/api/admin/network/multiwan',{method:'POST',headers:auth,body:JSON.stringify({enabled:false,wans:[{interface:parent+'.4003',gateway_auto:true,weight:2,health_target:'1.1.1.1'}]})});assert.equal(result.response.status,200);assert.equal(result.body.wans[0].gateway_auto,true);

  }
  if(process.platform==='linux'){
    result = await request('/api/admin/network/interfaces/lo/description', { method: 'PUT', headers: auth, body: JSON.stringify({ description: 'Local system loopback' }) }); assert.equal(result.response.status, 200); assert.equal(result.body.description, 'Local system loopback');
    result = await request('/api/admin/network', { headers: auth }); assert.equal(result.response.status, 200); assert.equal(result.body.interface_descriptions.lo, 'Local system loopback');
    assert.ok(Array.isArray(result.body.interfaces)); assert.ok(result.body.interfaces.every(item=>Array.isArray(item.ipv4_addresses)&&Array.isArray(item.ipv6_addresses)&&typeof item.address_mode==='string'&&typeof item.default_gateway==='string'));
    result = await request('/api/admin/network/interfaces/lo/config', { method: 'PUT', headers: auth, body: JSON.stringify({ mode: 'dhcp', dns: ['1.1.1.1'], cost: 100 }) }); assert.equal(result.response.status, 400);
  }
  result = await request('/api/admin/settings', { method: 'POST', headers: auth, body: JSON.stringify({ brand_name: 'Test WiFi', portal_headline: 'Connect in seconds.', portal_tagline: 'FAST · FAIR · LOCAL', portal_announcement: 'Welcome to the test zone.', support_text: 'Call the operator.', portal_theme: 'lite', portal_primary_color: '#2255aa', portal_accent_color: '#ffcc22', portal_logo_url: '/assets/test-logo.png' }) });
  assert.equal(result.response.status, 200); assert.equal(result.body.brand_name, 'Test WiFi');
  result = await request('/api/public/branding', {}, ''); assert.equal(result.response.status, 200); assert.equal(result.body.portal_primary_color, '#2255aa'); assert.equal(result.body.portal_headline, 'Connect in seconds.'); assert.equal(result.body.portal_theme, 'lite');
  result = await request('/api/admin/settings', { method: 'POST', headers: auth, body: JSON.stringify({ portal_theme: 'command-azure' }) }); assert.equal(result.response.status, 400);
  result = await request('/api/admin/settings', { method: 'POST', headers: auth, body: JSON.stringify({ portal_theme: 'neon' }) }); assert.equal(result.response.status, 200); assert.equal(result.body.portal_primary_color, '#ff45d4'); assert.equal(result.body.portal_accent_color, '#39eaff');
  result = await request('/api/public/branding', {}, ''); assert.equal(result.body.portal_theme, 'neon'); assert.equal(result.body.portal_banner_url, '/assets/portal-world-neon.webp?v=1');
  result = await request(result.body.portal_banner_url); assert.equal(result.response.status, 200); assert.match(result.response.headers.get('cache-control'), /immutable/);
  for(const [theme,primary]of Object.entries({'mythic-arena':'#ffda21','strike-zone':'#ffee12','block-world':'#0756ef','spike-protocol':'#ff4055','ancient-clash':'#ffb91b','counter-ops':'#ffad0a'})){
    result=await request('/api/admin/settings',{method:'POST',headers:auth,body:JSON.stringify({portal_theme:theme})});assert.equal(result.response.status,200);assert.equal(result.body.portal_theme,theme);assert.equal(result.body.portal_primary_color,primary);
    result=await request('/api/public/branding',{},'');assert.equal(result.body.portal_theme,theme);assert.equal(result.body.portal_banner_url,'/assets/portal-games/'+theme+'-banner.svg?v=1');
    result=await request(result.body.portal_banner_url);assert.equal(result.response.status,200);assert.match(result.response.headers.get('content-type'),/image\/svg\+xml/);
    result=await request('/portal');assert.equal(result.response.status,200);assert(result.body.includes('portal-theme-'+theme+' portal-game'));assert(result.body.includes('portal-'+theme+'.'));
  }
  result=await request('/api/admin/settings',{method:'POST',headers:auth,body:JSON.stringify({portal_theme:'neon'})});assert.equal(result.response.status,200);

  const adminPage1=await request('/admin'),adminPage2=await request('/admin',{headers:{'if-none-match':'"old-admin-page"','if-modified-since':'Wed, 01 Jan 2025 00:00:00 GMT'}});
  const styleNonce1=adminPage1.body.match(/name="kingsos-editor-style-nonce" content="([^"]+)"/)[1],styleNonce2=adminPage2.body.match(/name="kingsos-editor-style-nonce" content="([^"]+)"/)[1];
  assert.notEqual(styleNonce1,styleNonce2);assert(adminPage1.response.headers.get('content-security-policy').includes("'nonce-"+styleNonce1+"'"));assert.equal(adminPage2.response.status,200);assert.equal(adminPage2.response.headers.get('cache-control'),'no-store');assert.equal(adminPage2.response.headers.get('etag'),null);
  const adminHead=await request('/admin',{method:'HEAD'});assert.equal(adminHead.response.status,200);assert.equal(adminHead.body,'');assert.equal(adminHead.response.headers.get('cache-control'),'no-store');

  // Custom code uses its own drafts and immutable published versions. These
  // requests run only against this test process's dedicated PostgreSQL schema.
  let designReply=await request('/api/admin/portal-designs',{headers:auth});assert.equal(designReply.response.status,200);
  assert.equal(designReply.body.templates.length,10);
  const templateRead=await request('/api/admin/portal-designs/templates/block-world',{headers:auth});assert.equal(templateRead.response.status,200);assert.equal(templateRead.body.template.id,'block-world');assert.equal((await request('/api/admin/portal-designs',{headers:auth})).body.designs.length,0);
  const codeHtml='<main><p>雪🙂</p><h1 data-kingsos="status"></h1><span data-kingsos="remaining"></span><button data-kingsos-action="insert-coin">Coin</button><button data-kingsos-action="pause">Pause</button><button data-kingsos-action="rates">Rates</button><form data-kingsos-form="voucher"><input name="code"><button type="submit">Redeem</button></form></main><!--'+'large source transport '.repeat(4000)+'-->';
  const designBody={name:'Isolated developer design',html:codeHtml,css:'body{background:#f5f8fb;color:#17344c}',js:'KingsOS.onState(function(state){document.body.dataset.testState=state.status;});'};
  // Split both Unicode characters across separate HTTP writes. Source must be
  // decoded once after reassembly, and exceed the generic 64 KiB API allowance.
  designReply=await new Promise((resolve,reject)=>{
    const body=Buffer.from(JSON.stringify(designBody)),marker=body.indexOf(Buffer.from('雪🙂'));assert(marker>0);assert(body.length>64*1024);
    const req=http.request(new URL('/api/admin/portal-designs',base),{method:'POST',headers:{...auth,'content-type':'application/json','content-length':body.length}},response=>{const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>{try{resolve({response:{status:response.statusCode},body:JSON.parse(Buffer.concat(chunks).toString('utf8'))});}catch(error){reject(error);}});response.on('error',reject);});
    req.on('error',reject);req.write(body.subarray(0,marker+1));setTimeout(()=>{req.write(body.subarray(marker+1,marker+4));setTimeout(()=>req.end(body.subarray(marker+4)),10);},10);
  });assert.equal(designReply.response.status,201);let codeDetail=designReply.body;assert.equal(codeDetail.design.html,codeHtml);const codeId=codeDetail.design.id;
  assert.equal((await request('/api/admin/portal-designs/'+codeId+'/publish',{method:'POST',headers:auth,body:JSON.stringify({draft_revision:codeDetail.design.draft_revision})})).response.status,403,'Admin can draft but only Owner can publish');
  assert.equal((await request('/api/admin/users',{method:'POST',headers:auth,body:JSON.stringify({username:'portal.owner.qa',password:PASSWORD,role:'owner'})})).response.status,201);
  const codeOwner=await request('/api/admin/login',{method:'POST',body:JSON.stringify({username:'portal.owner.qa',password:PASSWORD})});assert.equal(codeOwner.body.user.role,'owner');const codeAuth={authorization:'Bearer '+codeOwner.body.token};
  assert.equal((await request('/api/public/portal-design',{},'')).body.design,null);
  designReply=await request('/api/admin/portal-designs/'+codeId+'/publish',{method:'POST',headers:codeAuth,body:JSON.stringify({draft_revision:codeDetail.design.draft_revision})});assert.equal(designReply.response.status,200);codeDetail=designReply.body;const firstCodeVersion=codeDetail.versions[0].id;
  assert.equal((await request('/api/public/branding',{},'')).body.portal_theme,'neon');assert.equal((await request('/api/public/portal-design',{},'')).body.design,null);
  designReply=await request('/api/admin/portal-designs/'+codeId+'/activate',{method:'POST',headers:codeAuth,body:JSON.stringify({revision_id:firstCodeVersion,expected_active_token:codeDetail.active.state_token})});assert.equal(designReply.response.status,200);codeDetail=designReply.body;
  assert.equal((await request('/api/public/branding',{},'')).body.portal_theme,'custom-code');const publishedCode=(await request('/api/public/portal-design',{},'')).body.design;assert.equal(publishedCode.html,codeHtml);assert.equal(publishedCode.revisionId,firstCodeVersion);assert.equal(publishedCode.created_by,undefined);
  let codePage=await request('/portal');assert.match(codePage.body,/portal-custom-host\.js/);assert.match(codePage.response.headers.get('content-security-policy'),/script-src 'self'/);assert.doesNotMatch(codePage.response.headers.get('content-security-policy'),/unsafe-inline/);
  codePage=await request('/portal?standard=1');assert.match(codePage.body,/portal-lite-mode/);assert.doesNotMatch(codePage.body,/portal-custom-host/);
  const fencedHost=await request('/portal-code-preview');assert.equal(fencedHost.response.status,200);assert.match(fencedHost.response.headers.get('content-security-policy'),/frame-src 'self'/);assert.match(fencedHost.response.headers.get('content-security-policy'),/script-src 'self' 'unsafe-inline'/);assert.match(fencedHost.response.headers.get('content-security-policy'),/frame-ancestors 'self'/);
  const publicFont=await request('/assets/fonts/geist-latin-wght-normal.woff2');assert.equal(publicFont.response.headers.get('access-control-allow-origin'),'*');assert.match(publicFont.response.headers.get('content-type'),/font\/woff2/);assert.equal((await request('/api/public/branding',{},'')).response.headers.get('access-control-allow-origin'),null);
  assert.equal((await request('/api/admin/settings',{method:'POST',headers:auth,body:JSON.stringify({portal_theme:'custom-code'})})).response.status,400);
  assert.equal((await request('/api/admin/settings',{method:'POST',headers:auth,body:JSON.stringify({portal_custom_revision_id:99999})})).response.status,400);
  assert.equal((await request('/api/admin/settings',{method:'POST',headers:auth,body:JSON.stringify({portal_theme:'lite'})})).response.status,409);
  designReply=await request('/api/admin/portal-designs/'+codeId,{method:'PUT',headers:auth,body:JSON.stringify({...designBody,html:codeHtml+'<!-- second version -->',draft_revision:codeDetail.design.draft_revision})});assert.equal(designReply.response.status,200);codeDetail=designReply.body;
  designReply=await request('/api/admin/portal-designs/'+codeId+'/publish',{method:'POST',headers:codeAuth,body:JSON.stringify({draft_revision:codeDetail.design.draft_revision})});assert.equal(designReply.response.status,200);codeDetail=designReply.body;assert.equal(codeDetail.versions.length,2);assert.equal((await request('/api/public/portal-design',{},'')).body.design.revisionId,firstCodeVersion);
  designReply=await request('/api/admin/portal-designs/deactivate',{method:'POST',headers:codeAuth,body:JSON.stringify({expected_active_token:codeDetail.active.state_token})});assert.equal(designReply.response.status,200);assert.equal(designReply.body.active.theme,'neon');assert.equal((await request('/api/public/portal-design',{},'')).body.design,null);
  assert.equal((await request('/api/admin/portal-designs/'+codeId,{method:'DELETE',headers:auth})).response.status,200);assert.equal((await request('/api/admin/portal-designs/'+codeId+'/versions/'+firstCodeVersion,{headers:auth})).body.revision.html,codeHtml);

  result = await request('/api/admin/settings', { method: 'POST', headers: auth, body: JSON.stringify({ portal_primary_color: 'red' }) }); assert.equal(result.response.status, 400);
  result = await request('/api/admin/settings', { method: 'POST', headers: auth, body: JSON.stringify({ portal_theme: 'invalid-theme' }) }); assert.equal(result.response.status, 400);
  result = await request('/api/admin/sellers', { method: 'POST', headers: auth, body: JSON.stringify({ code: 'SELLER-A', name: 'Test Seller', location: 'Market' }) }); assert.equal(result.response.status, 201);
  result = await request('/api/admin/sellers', { headers: auth }); assert.equal(result.body[0].code, 'SELLER-A');
  result = await request('/api/admin/vouchers?batch=TEST-BATCH', { headers: auth }); assert.equal(result.body.length, 2); assert.ok(result.body[0].code_value);
  const savedBatchCodes=result.body.map(v=>v.code_value).sort();
  result=await request('/api/admin/vouchers/print-batch?batch=test-batch',{headers:auth});assert.equal(result.response.status,200);assert.equal(result.body.batch_code,'TEST-BATCH');assert.deepEqual(result.body.vouchers.map(v=>v.code_value).sort(),savedBatchCodes);
  result=await request('/api/admin/vouchers/print-batch?batch=TEST-BATCH&status=used',{headers:auth});assert.equal(result.body.vouchers.length,1);assert.equal(result.body.vouchers[0].status,'used');
  result=await request('/api/admin/vouchers/print-batch?batch=TEST',{headers:auth});assert.equal(result.response.status,404);
  result=await request('/api/admin/vouchers/print-batch',{headers:auth});assert.equal(result.response.status,400);
  result=await request('/api/admin/vouchers/print-batch?batch=TEST-BATCH&status=bad',{headers:auth});assert.equal(result.response.status,400);
  result = await request('/api/admin/vouchers/generate', { method: 'POST', headers: auth, body: JSON.stringify({ quantity: 4, duration_seconds: 900, batch_code: 'DELETE-BATCH' }) }); assert.equal(result.body.codes.length, 4);
  result = await request('/api/admin/vouchers', { method: 'DELETE', headers: auth, body: JSON.stringify({ quantity: 2, batch_code: 'DELETE-BATCH' }) }); assert.equal(result.body.deleted, 2);
  result = await request('/api/admin/vouchers?batch=DELETE-BATCH', { headers: auth }); assert.equal(result.body.length, 2); const selectedVoucherId = result.body[0].id;
  result = await request('/api/admin/vouchers', { method: 'DELETE', headers: auth, body: JSON.stringify({ ids: [selectedVoucherId] }) }); assert.equal(result.body.deleted, 1);
  result = await request('/api/admin/vouchers', { method: 'DELETE', headers: auth, body: JSON.stringify({ batch_code: 'DELETE-BATCH' }) }); assert.equal(result.body.deleted, 1);
  result = await request('/api/admin/vouchers?batch=DELETE-BATCH', { headers: auth }); assert.equal(result.body.length, 0);
  result = await request('/api/admin/rates', { headers: auth }); const selectedRates = result.body.slice(0, 2).map(rate => rate.id);
  result = await request('/api/admin/rates/defaults', { method: 'POST', headers: auth, body: JSON.stringify({ rate_ids: selectedRates }) }); assert.equal(result.body.rate_ids.length, 2);
  result = await request('/api/admin/rates/apply-all', { method: 'PUT', headers: auth, body: JSON.stringify({ rate_ids: selectedRates }) }); assert.ok(result.body.machine_count >= 1);
  result = await request(`/api/admin/machines/${machineId}/rates`, { method: 'PUT', headers: auth, body: JSON.stringify({ rate_ids: selectedRates }) }); assert.equal(result.body.length, 2);
  result = await request('/api/public/context'); assert.equal(result.body.machine_rates[machineId].length, 2);
  result=await request('/api/admin/rates',{method:'POST',headers:auth,body:JSON.stringify({name:'Station-only selection',price_centavos:700,duration_seconds:7200,is_default:false,enabled:true})});assert.equal(result.response.status,200);
  result=await request('/api/admin/rates?catalog=1',{headers:auth});const stationPackage=result.body.find(r=>r.name==='Station-only selection');assert.ok(stationPackage);assert.equal(Number(stationPackage.is_default),0);
  result=await request('/api/admin/rates',{headers:auth});assert.equal(result.body.some(r=>r.id===stationPackage.id),false);
  result=await request(`/api/admin/machines/${machineId}/rates`,{method:'PUT',headers:auth,body:JSON.stringify({rate_ids:[stationPackage.id]})});assert.equal(result.response.status,200);assert.equal(result.body[0].price_centavos,700);
  result=await request('/api/admin/rates',{method:'POST',headers:auth,body:JSON.stringify({...stationPackage,price_centavos:800})});assert.equal(result.response.status,200);
  result=await request(`/api/admin/machines/${machineId}/rates`,{headers:auth});assert.equal(result.body[0].price_centavos,800);
  result=await request(`/api/admin/machines/${machineId}/rates`,{method:'PUT',headers:auth,body:JSON.stringify({rate_ids:[999999999]})});assert.equal(result.response.status,400);
  result=await request(`/api/admin/machines/${machineId}/rates`,{headers:auth});assert.equal(result.body[0].id,stationPackage.id);
  await request(`/api/admin/machines/${machineId}/rates`,{method:'PUT',headers:auth,body:JSON.stringify({rate_ids:selectedRates})});
  result = await request('/api/admin/sessions', { headers: auth }); const live = result.body.find(item => item.mac === CLIENT); assert.ok(live);
  result = await request(`/api/admin/sessions/${live.id}/actions`, { method: 'POST', headers: auth, body: JSON.stringify({ action: 'auto_pause' }) }); assert.equal(result.response.status, 200); assert.equal(result.body.status, 'paused'); assert.equal(result.body.auto_reconnect, true);
  result = await request('/api/admin/sessions', { headers: auth }); assert.equal(result.body.find(item => item.id === live.id).auto_reconnect, true);
  result = await request('/api/public/context'); assert.equal(result.body.access.status, 'active'); assert.equal(result.body.access.auto_reconnect, false);
  result = await request('/api/admin/settings', { method: 'POST', headers: auth, body: JSON.stringify({ auto_pause_reconnect_enabled: '0' }) }); assert.equal(result.body.auto_pause_reconnect_enabled, '0');
  result = await request(`/api/admin/sessions/${live.id}/actions`, { method: 'POST', headers: auth, body: JSON.stringify({ action: 'auto_pause' }) }); assert.equal(result.response.status, 409); assert.match(result.body.error, /disabled in System settings/i);
  result = await request('/api/admin/settings', { method: 'POST', headers: auth, body: JSON.stringify({ auto_pause_reconnect_enabled: '1' }) }); assert.equal(result.body.auto_pause_reconnect_enabled, '1');
  result = await request('/api/admin/sessions', { headers: auth });
  const expiryBeforeExtend = Date.parse(result.body.find(item => item.id === live.id).expires_at);
  assert.ok(Number.isFinite(expiryBeforeExtend));
  result = await request(`/api/admin/sessions/${live.id}/actions`, { method: 'POST', headers: auth, body: JSON.stringify({ action: 'extend', seconds: 600 }) });
  assert.equal(result.response.status, 200);
  assert.ok(Math.abs(Date.parse(result.body.expires_at) - expiryBeforeExtend - 600000) <= 1000, 'Extending adds 600 seconds to the existing entitlement');
  result = await request(`/api/admin/sessions/${live.id}/actions`, { method: 'POST', headers: auth, body: JSON.stringify({ action: 'speed', rate_limit: '10M/3M' }) }); assert.equal(result.response.status, 200); assert.equal(result.body.rate_limit, '10M/3M');
  result = await request(`/api/admin/sessions/${live.id}/actions`, { method: 'POST', headers: auth, body: JSON.stringify({ action: 'speed', rate_limit: 'unlimited' }) }); assert.equal(result.response.status, 400);
  result = await request('/api/admin/network/user-speed', { method: 'POST', headers: auth, body: JSON.stringify({ enabled: true, download_mbps: 8, upload_mbps: 2, apply_to_all_users: true }) }); assert.equal(result.response.status, 200); assert.ok(result.body.affected_users >= 1); assert.equal(result.body.rate_limit, '8M/2M');
  result = await request('/api/admin/sessions', { headers: auth }); assert.ok(result.body.filter(item => ['active','paused'].includes(item.status)).every(item => item.rate_limit === '8M/2M'));
  result = await request('/api/admin/vouchers/generate', { method: 'POST', headers: auth, body: JSON.stringify({ quantity: 1, duration_seconds: 300, batch_code: 'GLOBAL-SPEED' }) }); const globalSpeedVoucher = result.body.codes[0];
  result = await request('/api/public/vouchers/redeem', { method: 'POST', body: JSON.stringify({ code: globalSpeedVoucher }) }, CLIENT_4); assert.equal(result.response.status, 200); assert.equal(result.body.access.rate_limit, '8M/2M');
  result = await request('/api/admin/network/user-speed', { method: 'POST', headers: auth, body: JSON.stringify({ enabled: true, download_mbps: 0, upload_mbps: 2 }) }); assert.equal(result.response.status, 400);
  result = await request('/api/admin/sessions', { headers: auth }); const removable = result.body.find(item => item.mac === CLIENT_3); assert.ok(removable);
  result = await request(`/api/admin/sessions/${removable.id}/actions`, { method: 'POST', headers: auth, body: JSON.stringify({ action: 'block' }) }); assert.equal(result.response.status, 200); assert.equal(result.body.status, 'blocked');
  result = await request('/api/public/sessions', { method: 'POST', body: JSON.stringify({ machine_id: machineId }) }, CLIENT_3); assert.equal(result.response.status, 403);
  result = await request(`/api/admin/sessions/${removable.id}/actions`, { method: 'POST', headers: auth, body: JSON.stringify({ action: 'unblock' }) }); assert.equal(result.response.status, 200); assert.equal(result.body.status, 'expired');
  result = await request(`/api/admin/sessions/${removable.id}`, { method: 'DELETE', headers: auth }); assert.equal(result.response.status, 200); assert.equal(result.body.deleted, true);
  result = await request('/api/admin/sessions', { headers: auth }); assert.equal(result.body.some(item => item.id === removable.id), false);
  result = await request('/api/admin/collections', { method: 'POST', headers: auth, body: JSON.stringify({ machine_id: machineId, actual_amount_centavos: 150, collector: 'Tester' }) }); assert.equal(result.body.system_amount_centavos, 400); assert.equal(result.body.variance_centavos, -250);
  result = await request('/api/admin/collections', { headers: auth }); assert.equal(result.body.length, 1);
  result = await request('/api/admin/backups', { method: 'POST', headers: auth, body: '{}' }); assert.equal(result.response.status, 201);
  result = await request('/api/admin/backups', { headers: auth }); assert.equal(result.body.length, 1);
  const originalBackup=result.body[0].name,backupDirectory=path.join(tempDir,'backups'),originalBytes=fs.readFileSync(path.join(backupDirectory,originalBackup));
  const allBackups=Array.from({length:1001},(_,i)=>'bulk-delete-'+('x'.repeat(70))+'-'+i+'.dump');
  for(const name of allBackups)fs.linkSync(path.join(backupDirectory,originalBackup),path.join(backupDirectory,name));
  // Full-selection validation happens before deletion, including beyond the
  // old 100-file and 64KiB request limits.
  result=await request('/api/admin/backups/delete-batch',{method:'POST',headers:auth,body:JSON.stringify({names:[...allBackups,'../outside.dump']})});assert.equal(result.response.status,400);assert(allBackups.every(name=>fs.existsSync(path.join(backupDirectory,name))));
  const deleteAllBody=JSON.stringify({names:[...allBackups,allBackups[0]]});assert(Buffer.byteLength(deleteAllBody)>64*1024);
  result=await request('/api/admin/backups/delete-batch',{method:'POST',headers:auth,body:deleteAllBody});assert.equal(result.response.status,200);assert.equal(result.body.deleted_count,1001);assert.deepEqual(result.body.deleted,allBackups);assert(allBackups.every(name=>!fs.existsSync(path.join(backupDirectory,name))));assert.deepEqual(fs.readFileSync(path.join(backupDirectory,originalBackup)),originalBytes);
  result=await request('/api/admin/backups',{headers:auth});assert.equal(result.body.length,1);assert.equal(result.body[0].name,originalBackup);
  result = await request('/api/admin/export/sales.csv', { headers: auth }); assert.equal(result.response.status, 200); assert.match(result.body, /Front Counter/);
  result = await request('/api/admin/sales/reset', { method: 'POST', headers: auth, body: '{}' }); assert.equal(result.response.status, 200); assert.ok(result.body.deleted_sales >= 4); assert.match(result.body.backup, /^pre-sales-reset-/);
  result = await request('/api/admin/sales', { headers: auth }); assert.equal(result.body.length, 0);
  result = await request('/api/admin/summary', { headers: auth }); assert.equal(result.body.sales_today_centavos, 0); assert.equal(result.body.cash_waiting_centavos, 0);
  result = await request('/api/admin/firmware', { method: 'PUT', headers: { ...auth, 'content-type': 'application/octet-stream', 'x-firmware-version': '0.2.0', 'x-firmware-board': 'ESP8266' }, body: Buffer.from([0xe9, 0x00, 0x00, 0x00]) }); assert.equal(result.response.status, 201);
  result = await request('/api/admin/firmware', { method: 'PUT', headers: { ...auth, 'content-type': 'application/octet-stream', 'x-firmware-version': 'bad-version', 'x-firmware-board': 'ESP8266' }, body: Buffer.from([0xe9, 0x00, 0x00, 0x00]) }); assert.equal(result.response.status, 400);
  result = await request('/api/admin/firmware', { method: 'PUT', headers: { ...auth, 'content-type': 'application/octet-stream', 'x-firmware-version': '0.2.1', 'x-firmware-board': 'ESP8266' }, body: Buffer.from([0x00, 0x00, 0x00, 0x00]) }); assert.equal(result.response.status, 400);
  result = await request('/api/admin/firmware', { headers: auth }); assert.equal(result.body.length, 1); assert.equal(result.body[0].signed, 1); const releaseId = result.body[0].id;
  result = await request('/api/admin/firmware/deploy', { method: 'POST', headers: auth, body: JSON.stringify({ release_id: releaseId }) }); assert.equal(result.body.queued, 1);
  result = await request('/api/admin/firmware/deploy', { method: 'POST', headers: auth, body: JSON.stringify({ release_id: releaseId }) }); assert.equal(result.body.queued, 0); assert.equal(result.body.already_queued, 1);
  result = await request('/api/admin/firmware/deploy', { method: 'POST', headers: auth, body: JSON.stringify({ all_esp: true }) }); assert.equal(result.body.queued, 0); assert.equal(result.body.already_queued, 1);
  result = await request('/api/admin/firmware/status', { headers: auth }); assert.equal(result.response.status, 200); assert.equal(result.body.counts.total, 1); assert.equal(result.body.machines[0].target_version, '0.2.0'); assert.ok(['queued','waiting_offline'].includes(result.body.machines[0].status)); assert.equal(result.body.rollouts[0].status, 'canary');

  result = await request('/api/public/context'); const deviceKey = result.body.device_key,deviceCookie=result.response.headers.get('set-cookie')?.split(';')[0]; assert.ok(deviceKey); assert.match(deviceCookie, /^vendo_device_key=/);
  result = await request('/api/public/context', { headers: { 'x-vendo-device-key': deviceKey } }, CLIENT_3); assert.equal(result.body.restored_private_mac, true); assert.equal(result.body.access.status, 'active');
  result = await request('/api/public/context', { headers: { cookie: deviceCookie } }, CLIENT_5); assert.equal(result.body.restored_private_mac, true); assert.equal(result.body.access.status, 'active'); assert.equal(result.body.previous_mac, CLIENT_3);
  result = await request('/api/admin/sessions', { headers: auth }); const randomized = result.body.find(item => item.mac === CLIENT_5); assert.ok(randomized); assert.equal(randomized.random_mac_detected, true); assert.equal(randomized.previous_mac, CLIENT_3); assert.ok(randomized.identity_id);

  result = await request('/api/admin/stations/enroll', { method: 'POST', headers: auth, body: JSON.stringify({ name: 'VLAN 186 Vendo', hardware_id: 'ESP8266-VLAN186', location: 'Test gate', parent_if: 'eth-test', vlan_id: 186, zone_name: 'Test VLAN 186', subnet: '10.186.0.0/24', gateway: '10.186.0.1', dhcp_start: '10.186.0.20', dhcp_end: '10.186.0.200', coin_pin: 2, enable_pin: 15 }) });
  assert.equal(result.response.status, 201); assert.equal(result.body.zone.vlan_id, 186); const vlanMachineId = Number(result.body.machine.id); const vlanZoneId = Number(result.body.zone.id);
  result = await request('/api/admin/zones', { headers: auth }); assert.ok(result.body.some(zone => zone.vlan_id === 186 && zone.machine_count === 1));
  result = await request('/api/admin/stations/enroll', { method: 'POST', headers: auth, body: JSON.stringify({ parent_if: 'eth-test', vlan_id: 190, vlan_end: 192, zone_name: 'Range Zone' }) });
  assert.equal(result.response.status, 201); assert.equal(result.body.count, 3); assert.deepEqual(result.body.zones.map(zone => zone.vlan_id), [190, 191, 192]); const vlan190ZoneId = Number(result.body.zones[0].id);
  result = await request('/api/admin/stations/enroll', { method: 'POST', headers: auth, body: JSON.stringify({ parent_if: 'eth-test', vlan_id: 192, vlan_end: 193 }) }); assert.equal(result.response.status, 409);
  result = await request('/api/admin/stations/enroll', { method: 'POST', headers: auth, body: JSON.stringify({ parent_if: 'eth-test', vlan_id: 4094 }) }); assert.equal(result.response.status, 201); assert.equal(result.body.zone.subnet, '10.16.30.0/24');
  result = await request('/api/admin/stations/enroll', { method: 'POST', headers: auth, body: JSON.stringify({ parent_if: 'eth-test', vlan_id: 1, vlan_end: 4094 }) }); assert.equal(result.response.status, 409); assert.match(result.body.error, /overlaps existing VLAN/, 'the maximum automatic range must pass validation before conflict checking');
  result = await request('/api/admin/stations/enroll', { method: 'POST', headers: auth, body: JSON.stringify({ parent_if: 'eth-test', vlan_id: 1, vlan_end: 4095 }) }); assert.equal(result.response.status, 400);
  result = await request('/api/admin/zones', { headers: auth }); assert.equal(result.body.filter(zone => [190,191,192].includes(zone.vlan_id)).length, 3); assert.equal(result.body.some(zone => zone.vlan_id === 193), false, 'overlapping range must not partially create VLANs');
  result = await request('/api/device/provision', { method: 'POST', headers: { 'x-provision-key': PROVISION_KEY }, body: JSON.stringify({ hardware_id: 'ESP8266-VLAN186', name: 'VLAN 186 Vendo', coin_pin: 2, enable_pin: 15 }) }); assert.equal(result.response.status, 200);
  result = await request('/api/admin/machines', { headers: auth }); assert.equal(result.body.find(machine => machine.id === vlanMachineId).zone_id, vlanZoneId, 'provisioning must preserve the reserved VLAN');
  result = await request(`/api/admin/zones/${vlan190ZoneId}`, { method: 'PATCH', headers: auth, body: JSON.stringify({ name: 'North Wing', description: 'Second-floor customer access', parent_if: 'eth-test', subnet: '10.190.0.0/24', gateway: '10.190.0.1', dhcp_start: '10.190.0.20', dhcp_end: '10.190.0.250', enabled: true }) }); assert.equal(result.response.status, 200); assert.equal(result.body.description, 'Second-floor customer access');
  result = await request(`/api/admin/zones/${vlan190ZoneId}/stations`, { method: 'PUT', headers: auth, body: JSON.stringify({ machine_ids: [vlanMachineId] }) }); assert.equal(result.response.status, 200);
  result = await request('/api/admin/machines', { headers: auth }); assert.equal(result.body.find(machine => machine.id === vlanMachineId).zone_id, vlan190ZoneId, 'station assignment must move the station to the selected VLAN');
  result = await request(`/api/admin/zones/${vlan190ZoneId}`, { method: 'DELETE', headers: auth }); assert.equal(result.response.status, 409, 'a VLAN with an assigned station must not be deleted');
  result = await request(`/api/admin/zones/${vlan190ZoneId}/stations`, { method: 'PUT', headers: auth, body: JSON.stringify({ machine_ids: [] }) }); assert.equal(result.response.status, 200);
  result = await request(`/api/admin/zones/${vlan190ZoneId}`, { method: 'DELETE', headers: auth }); assert.equal(result.response.status, 200); assert.equal(result.body.archived, true);
  result = await request('/api/admin/zones', { headers: auth }); assert.equal(result.body.find(zone => zone.id === vlan190ZoneId).enabled, 0, 'deleted VLAN must be archived for historical records');
  result = await request(`/api/admin/machines/${vlanMachineId}`, { method: 'DELETE', headers: auth }); assert.equal(result.response.status, 200);

  result = await request('/api/device/heartbeat', { method: 'POST', headers: { 'x-vendo-device': 'ESP8266-AABBCC', authorization: 'Bearer wrong' }, body: '{}' }); assert.equal(result.response.status, 401);

  result = await request(`/api/admin/machines/${machineId}`, { method: 'DELETE', headers: { authorization: `Bearer ${adminToken}` } }); assert.equal(result.response.status, 200);
  result = await request('/api/public/context'); assert.equal(result.body.machines.length, 0);
  // Exercise resets against two independent stations, using only this test schema.
  async function resetFixture(hardware,mac,amount){
    const p=await request('/api/device/provision',{method:'POST',headers:{'x-provision-key':PROVISION_KEY},body:JSON.stringify({hardware_id:hardware,name:hardware,coin_pin:2,enable_pin:15})});assert.equal(p.response.status,200);
    const id=Number(p.body.machine.id),headers={'x-vendo-device':hardware,authorization:'Bearer '+p.body.token};
    await request('/api/device/heartbeat',{method:'POST',headers,body:'{}'});
    const opened=await request('/api/public/sessions',{method:'POST',body:JSON.stringify({machine_id:id})},mac);assert.equal(opened.response.status,201);
    const pulse=await request('/api/device/pulse',{method:'POST',headers,body:JSON.stringify({pulse_id:'reset-fixture',value_centavos:amount})});assert.equal(pulse.response.status,200);
    return {id,session:opened.body,mac};
  }
  const stationA=await resetFixture('ESP8266-RESET-A',CLIENT_2,100);
  result=await request('/api/admin/sales/reset',{method:'POST',headers:auth,body:JSON.stringify({machine_id:stationA.id})});assert.equal(result.response.status,409);
  result=await request('/api/admin/sales/reset',{method:'POST',headers:auth,body:'{}'});assert.equal(result.response.status,409);
  for(const bad of ['bad',0,-1,1.5]){result=await request('/api/admin/sales/reset',{method:'POST',headers:auth,body:JSON.stringify({machine_id:bad})});assert.equal(result.response.status,400,'Invalid station IDs must never reset all stations');}
  result=await request(`/api/public/sessions/${stationA.session.id}/complete`,{method:'POST',headers:{authorization:'Bearer '+stationA.session.token},body:'{}'},stationA.mac);assert.equal(result.response.status,200);
  const stationB=await resetFixture('ESP8266-RESET-B',CLIENT_4,200);
  result=await request(`/api/public/sessions/${stationB.session.id}/complete`,{method:'POST',headers:{authorization:'Bearer '+stationB.session.token},body:'{}'},stationB.mac);assert.equal(result.response.status,200);
  const accessBefore=(await request('/api/public/access',{},stationA.mac)).body;
  result=await request('/api/admin/sales/reset',{method:'POST',headers:auth,body:JSON.stringify({machine_id:stationA.id})});assert.equal(result.response.status,200);assert.equal(result.body.deleted_sales,1);assert.equal(result.body.cash_reset_stations,1);const resetBackup=result.body.backup;
  result=await request('/api/admin/backups',{headers:auth});assert.ok(result.body.some(b=>b.name===resetBackup));
  result=await request('/api/admin/sales',{headers:auth});assert.equal(result.body.filter(s=>Number(s.machine_id)===stationA.id).length,0);assert.equal(result.body.filter(s=>Number(s.machine_id)===stationB.id).length,1);
  result=await request('/api/admin/machines',{headers:auth});assert.equal(Number(result.body.find(m=>Number(m.id)===stationA.id).cash_on_hand_centavos),0);assert.equal(Number(result.body.find(m=>Number(m.id)===stationB.id).cash_on_hand_centavos),200);
  const accessAfter=(await request('/api/public/access',{},stationA.mac)).body;assert.equal(accessAfter.status,accessBefore.status);assert.ok(accessAfter.remaining_seconds>0);
  for(const station of [stationA,stationB])await request(`/api/admin/machines/${station.id}`,{method:'DELETE',headers:auth});
  for(const quantity of [500,500,500,500,5]){result=await request('/api/admin/vouchers/generate',{method:'POST',headers:auth,body:JSON.stringify({quantity,duration_seconds:600,batch_code:'LARGE-REPRINT'})});assert.equal(result.response.status,201);}
  result=await request('/api/admin/vouchers/print-batch?batch=LARGE-REPRINT',{headers:auth});assert.equal(result.response.status,200);assert.equal(result.body.vouchers.length,2005,'Batch reprints must not truncate at the management list limit');

});
