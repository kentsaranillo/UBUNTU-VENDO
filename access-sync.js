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
  const bypass=require('./tools/customer-bypass');
  let previousBypass='',lastFirewallCheck=0,lastBypassRefresh=0;
  let previousNft = '';
  let previousLimits = '';
  let previousInterfaces = new Set();
  const accountingBaselines = new Map();
  const paidObservation=require('./tools/paid-access-observation'),observationFile=process.env.ACCESS_OBSERVATION_FILE||paidObservation.FILE;
  let observedAt=0,lastRepairEvent=0;
  async function observePaidAccess(batch){if(DRY_RUN||observationFile==='-'||Date.now()-observedAt<5000)return;const sampled_at=new Date().toISOString();let result;
    try{const observed=await paidObservation.reconcile(batch,{readKernel:()=>nft(['-j','list','set','inet','vendo','allowed_macs']),buildCurrent:nftBatch,apply:current=>nft(['-f','-'],current)});
      if(observed.missing_before&&Date.now()-lastRepairEvent>=60000){await db.query("INSERT INTO events(level,type,message,details_json) VALUES('warning','access.reconciled','Paid access enforcement retried',$1)",[JSON.stringify({missing_before:observed.missing_before,missing_after:observed.missing_after})]);lastRepairEvent=Date.now();}
      result={available:true,sampled_at,allowed:[...observed.allowed]};
    }catch{result={available:false,sampled_at};}
    const temporary=observationFile+'.tmp';fs.writeFileSync(temporary,JSON.stringify(result),{mode:0o640});fs.chmodSync(temporary,0o640);fs.renameSync(temporary,observationFile);observedAt=Date.now();
  }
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
  function ensureBypassFirewall(){if(DRY_RUN||Date.now()-lastFirewallCheck<15000)return;const redirect=nft(['list','chain','inet','vendo','captive_redirect']),forward=nft(['list','chain','inet','vendo','customer_forward']);if(!redirect.includes('@bypass_pairs')||!forward.includes('@bypass_pairs')){const batch=bypass.firewallBatch(fs.readFileSync(path.join(__dirname,'deploy/debian/vendo.nft'),'utf8'),process.env);nft(['-c','-f','-'],batch);nft(['-f','-'],batch);previousNft='';previousBypass='';}lastFirewallCheck=Date.now();}
  async function syncBypass(){const rows=bypass.readRules(await setting(bypass.KEY)),zones=await db.prepare('SELECT * FROM zones WHERE enabled=1').all(),leases=bypass.readLeases(fs);try{for(const line of fs.readFileSync('/proc/net/arp','utf8').split('\n').slice(1)){const [ip,,flags,mac]=line.trim().split(/\s+/);if((parseInt(flags,16)&2)!==0&&bypass.mac(mac))leases.push({ip,mac:mac.toLowerCase()});}}catch{}const desired=bypass.sets(rows,zones,leases),batch=bypass.batch(desired);if(batch===previousBypass&&Date.now()-lastBypassRefresh<20000)return;let old=[];if(!DRY_RUN){const parsed=JSON.parse(nft(['-j','list','set','inet','vendo','bypass_seen_ips']));old=parsed.nftables.map(r=>r.set).find(Boolean)?.elem||[];nft(['-f','-'],bypass.batch(desired,false));}else process.stdout.write(batch);const paid=new Set((await db.prepare(TRAFFIC_ACCESS_SQL).all()).map(r=>r.ip_address));const oldIps=old.map(v=>typeof v==='string'?v:v?.elem?.val||v?.val).filter(v=>require('node:net').isIPv4(v));for(const ip of [...new Set([...oldIps.filter(v=>!desired.seen.includes(v)),...desired.seen.filter(v=>!oldIps.includes(v))])].filter(v=>!paid.has(v))){for(const direction of ['-s','-d']){if(DRY_RUN)continue;try{execFileSync('/usr/sbin/conntrack',['-D','-f','ipv4',direction,ip],{timeout:5000,stdio:'ignore'});}catch(e){if(e.status!==1)throw e;}}}if(!DRY_RUN)nft(['-f','-'],'flush set inet vendo bypass_seen_ips\n'+(desired.seen.length?'add element inet vendo bypass_seen_ips { '+desired.seen.join(', ')+' }\n':''));const signature=JSON.stringify({macs:desired.macs,ips:desired.ips,pairs:desired.pairs});await db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at').run('customer_bypass_applied',JSON.stringify({signature,applied_at:new Date().toISOString()}),new Date().toISOString());previousBypass=batch;lastBypassRefresh=Date.now();}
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
    const c={...require('./tools/subscribers').defaults(),...JSON.parse(await setting('network_subscriber_server')||'{}')},subscriberRows=c.enabled&&c.ipoe?(await db.all("SELECT * FROM subscriber_accounts WHERE kind='ipoe'")).filter(a=>require('./tools/subscribers').admitted(a)).map(a=>({id:'subscriber-'+a.id,ip_address:a.ip_address,rate_limit:require('./tools/subscribers').effectiveRates(a).download_kbps+'K/'+require('./tools/subscribers').effectiveRates(a).upload_kbps+'K',managed:1,parent_if:c.parent_interface,vlan_id:c.vlan_id})):[];
    return (await asyncMap([...(await db.prepare(LIMITED_ACCESS_SQL).all()),...subscriberRows], async row => {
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
    if(input!==null)return require('./tools/nft-batch').runNftBatch(input,{directory:DATA_DIR,args,timeout:5000});
    return execFileSync('/usr/sbin/nft', args, {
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
      release=await netChanges.lock(db,{wait:true});if(!release)return;revision=await netChanges.revision(db);
      try {
        ensureBypassFirewall();
        await syncBypass();
        const batch = await nftBatch();
        if (batch !== previousNft) {
          if (DRY_RUN) process.stdout.write(batch);else nft(['-f','-'],batch);
          previousNft = batch;
        }
        await syncLimits();
        await observePaidAccess(batch);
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
