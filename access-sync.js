'use strict';

const {
  asyncMap,
  asyncFilter,
  asyncSome,
  asyncFind,
  asyncForEach
} = require('./tools/async-collections');
const {ACTIVE_ACCESS_SQL,LIMITED_ACCESS_SQL,TRAFFIC_ACCESS_SQL}=require('./postgres-network');
async function main() {
  'use strict';

  const path = require('node:path');
  const fs = require('node:fs');
  const {
    execFileSync
  } = require('node:child_process');
  const {
    PostgresDatabase
  } = require('./postgres-db');
  const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
  const INTERVAL_MS = Math.max(500, Number(process.env.ACCESS_SYNC_MS || 2000));
  const DRY_RUN = process.env.NFT_DRY_RUN === '1';
  const db = new PostgresDatabase();
  await db.initialize();
  const netChanges=require('./tools/network-changes');await netChanges.initialize(db);
  let previousNft = '';
  let previousLimits = '';
  let previousInterfaces = new Set();
  const accountingBaselines = new Map();
  async function nftBatch() {
    const now = Date.now();
    const rows = await db.prepare(ACTIVE_ACCESS_SQL).all();
    const lines = ['flush set inet vendo allowed_macs'];
    for (const row of rows) {
      const ttl = Math.max(1, Math.ceil((Date.parse(row.expires_at) - now) / 1000));
      lines.push(`add element inet vendo allowed_macs { ${row.client_mac.toLowerCase()} timeout ${ttl}s }`);
    }
    return lines.join('\n') + '\n';
  }
  async function setting(key) {
    return (await db.prepare('SELECT value FROM settings WHERE key=?').get(key))?.value || '';
  }
  async function customerInterface(zone) {
    if (Number(zone.managed) && zone.parent_if && Number(zone.vlan_id)) return `${zone.parent_if}.${zone.vlan_id}`.slice(0, 15);
    const bridge = await setting('network_bridge_if');
    return (await setting('network_mode')) === 'bridge' && bridge ? bridge : await setting('network_customer_if');
  }
  function tcRate(value) {
    const match = String(value || '').trim().match(/^([1-9]\d*(?:\.\d+)?)([KMG])$/i);
    return match ? `${match[1]}${match[2].toLowerCase()}bit` : '';
  }
  async function limitRows() {
    return (await asyncMap(await db.prepare(LIMITED_ACCESS_SQL).all(), async row => {
      const [download, upload] = String(row.rate_limit || '').split('/').map(tcRate);
      return {
        ...row,
        interface: await customerInterface(row),
        download,
        upload
      };
    })).filter(row => row.interface && row.download && row.upload && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(row.ip_address));
  }
  function tc(args, ignoreError = false) {
    if (DRY_RUN) {
      process.stdout.write(`tc ${args.join(' ')}\n`);
      return;
    }
    try {
      execFileSync('/usr/sbin/tc', args, {
        encoding: 'utf8',
        timeout: 5000,
        stdio: 'ignore'
      });
    } catch (error) {
      if (!ignoreError) throw error;
    }
  }
  function nft(args, input = null) {
    if (DRY_RUN) return '';
    return execFileSync('/usr/sbin/nft', args, {
      input,
      encoding: 'utf8',
      timeout: 5000
    });
  }
  function accountingElements(name) {
    const parsed = JSON.parse(nft(['-j', 'list', 'set', 'inet', 'vendo', name]) || '{"nftables":[]}');
    const set = parsed.nftables.map(item => item.set).find(Boolean) || {};
    const counters = new Map();
    for (const item of set.elem || []) {
      const element = item?.elem || item;
      const value = typeof element === 'string' ? element : element?.val;
      const bytes = Number(element?.counter?.bytes ?? item?.counter?.bytes ?? 0);
      if (value) counters.set(String(value), Number.isFinite(bytes) ? bytes : 0);
    }
    return counters;
  }
  function changeAccountingElement(action, name, ip) {
    nft([action, 'element', 'inet', 'vendo', name, `{ ${ip} }`]);
  }
  async function syncAccounting() {
    if (DRY_RUN) return;
    const rows = await db.prepare(TRAFFIC_ACCESS_SQL).all();
    const desired = new Set(rows.map(row => row.ip_address));
    const directions = [{
      set: 'accounting_download',
      column: 'bytes_in'
    }, {
      set: 'accounting_upload',
      column: 'bytes_out'
    }];
    for (const direction of directions) {
      const current = accountingElements(direction.set);
      for (const row of rows) {
        const key = `${direction.set}:${row.ip_address}`;
        if (!current.has(row.ip_address)) {
          changeAccountingElement('add', direction.set, row.ip_address);
          accountingBaselines.set(key, 0);
          continue;
        }
        const bytes = current.get(row.ip_address) || 0;
        const previous = accountingBaselines.get(key);
        if (previous !== undefined) {
          const delta = bytes >= previous ? bytes - previous : bytes;
          if (delta > 0) await db.prepare(`UPDATE access_entitlements SET ${direction.column}=${direction.column}+? WHERE id=?`).run(delta, row.id);
        }
        accountingBaselines.set(key, bytes);
      }
      for (const ip of current.keys()) {
        if (desired.has(ip)) continue;
        changeAccountingElement('delete', direction.set, ip);
        accountingBaselines.delete(`${direction.set}:${ip}`);
      }
    }
  }
  async function syncLimits() {
    const rows = await limitRows();
    const signature = JSON.stringify(rows.map(row => [row.id, row.interface, row.ip_address, row.download, row.upload]));
    if (signature === previousLimits) return;
    const desiredInterfaces = new Set(rows.map(row => row.interface));
    const interfaces = new Set([...previousInterfaces, ...desiredInterfaces]);
    for (const iface of interfaces) {
      if (!DRY_RUN && !fs.existsSync(`/sys/class/net/${iface}`)) continue;
      tc(['qdisc', 'add', 'dev', iface, 'clsact'], true);
      tc(['filter', 'del', 'dev', iface, 'ingress', 'protocol', 'ip', 'pref', '40000'], true);
      tc(['filter', 'del', 'dev', iface, 'egress', 'protocol', 'ip', 'pref', '40000'], true);
    }
    for (const row of rows) {
      if (!DRY_RUN && !fs.existsSync(`/sys/class/net/${row.interface}`)) continue;
      tc(['filter', 'add', 'dev', row.interface, 'ingress', 'protocol', 'ip', 'pref', '40000', 'flower', 'src_ip', `${row.ip_address}/32`, 'action', 'police', 'rate', row.upload, 'burst', '64k', 'conform-exceed', 'drop']);
      tc(['filter', 'add', 'dev', row.interface, 'egress', 'protocol', 'ip', 'pref', '40000', 'flower', 'dst_ip', `${row.ip_address}/32`, 'action', 'police', 'rate', row.download, 'burst', '64k', 'conform-exceed', 'drop']);
    }
    previousInterfaces = desiredInterfaces;
    previousLimits = signature;
  }
  async function sync() {
    if (syncBusy) return;
    syncBusy = true;let release,revision,syncError=null;
    try {
      release=await netChanges.lock(db);if(!release)return;revision=await netChanges.revision(db);
      try {
        const batch = await nftBatch();
        if (batch !== previousNft) {
          if (DRY_RUN) process.stdout.write(batch);else execFileSync('/usr/sbin/nft', ['-f', '-'], {
            input: batch,
            encoding: 'utf8',
            timeout: 5000
          });
          previousNft = batch;
        }
        await syncLimits();
        try {
          await syncAccounting();
        } catch (error) {
          console.error(`Traffic accounting failed: ${error.message}`);syncError=error.message;
        }
      } catch (error) {
        console.error(`Access sync failed: ${error.message}`);
        syncError=error.message;
      }
    } finally {
      if(release){try{await netChanges.report(db,'access',revision,syncError);}finally{await release();}}
      syncBusy = false;
    }
  }
  let syncBusy = false;
  await sync();
  setInterval(sync, INTERVAL_MS);
  async function shutdown() {
    try {
      await db.close();
    } finally {
      process.exit(0);
    }
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
main().catch(error => {
  console.error('PostgreSQL service startup failed:', error.code || '', error.message);
  process.exit(1);
});
