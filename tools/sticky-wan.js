'use strict';
const {createHash} = require('node:crypto');
const net = require('node:net');
const TABLE = 'vendo_sticky_wan', PRIORITY = '12000';
const MASK = 0xf0000000, PREFIX = 0x20000000;
function markFor(name) { return PREFIX + parseInt(createHash('sha256').update(name).digest('hex').slice(0, 7), 16); }
function owned(mark) { return (Number(mark) & MASK) === PREFIX; }
function ipv4Network(value) {
  const [ip, bits = '32'] = String(value).split('/');
  return net.isIP(ip) === 4 && /^\d+$/.test(bits) && Number(bits) <= 32;
}
const MODES = ['sticky', 'pcc', 'device', 'ecmp', 'failover'];
function modeFor(values) { return MODES.includes(values.multi_wan_mode) ? values.multi_wan_mode : 'sticky'; }
function buildRules(active, customers, destinations = [], mode = 'sticky', draining = []) {
  if (customers.some(name => !/^[A-Za-z0-9_.:-]{1,15}$/.test(name))) throw Error('Invalid customer interface');
  const marks = [...active,...draining].map(wan => markFor(wan.interface));
  if (new Set(marks).size !== marks.length) throw Error('WAN mark collision');
  const bypass = [...new Set(['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/3', ...destinations.filter(ipv4Network)])];
  const lines = [`add table inet ${TABLE}`, `delete table inet ${TABLE}`, `table inet ${TABLE} {`, ' set customers { type ifname;', ` elements = { ${customers.map(name => JSON.stringify(name)).join(', ')} }`, ' }', ' set bypass { type ipv4_addr; flags interval; auto-merge;', ` elements = { ${bypass.join(', ')} }`, ' }', ' chain classify {', ' type filter hook prerouting priority -154; policy accept;', ' iifname != @customers iifname != "vppp*" return', ' meta nfproto != ipv4 return', ' ip daddr @bypass return', ' fib daddr type != unicast return'];
  // Inactive WAN marks are cleared only in our reserved namespace. Policy marks
  // are left untouched, and healthy connection marks are never reassigned.
  if (marks.length) lines.push(` ct mark & 0xf0000000 == 0x20000000 ct mark != { ${marks.join(', ')} } ct mark set 0 meta mark set 0`);
  else lines.push(' ct mark & 0xf0000000 == 0x20000000 ct mark set 0 meta mark set 0');
  lines.push(' ct mark != 0 meta mark set ct mark return');
  let total = 0;
  const ranges = (mode === 'failover' ? active.slice(0, 1) : active).map(wan => {
    const weight = Math.max(1, Math.min(100, Math.trunc(Number(wan.weight) || 1))), start = total;
    total += weight;
    return `${weight === 1 ? start : start + '-' + (total - 1)} : ${markFor(wan.interface)}`;
  });
  const classifier = mode === 'pcc' ? `jhash ip saddr . ip daddr mod ${total} seed 0x76656e64` : mode === 'device' ? `jhash ip saddr mod ${total} seed 0x76656e64` : `numgen random mod ${total}`;
  if (total) lines.push(` ct mark 0 ct mark set ${classifier} map { ${ranges.join(', ')} } meta mark set ct mark`);
  lines.push(' }', '}');
  return lines.join('\n') + '\n';
}
function createStickyWan({run, runLong, fs, file}) {
  let signature = '';
  function rules() { return JSON.parse(run('/usr/sbin/ip', ['-j', 'rule', 'show']) || '[]').filter(rule => Number(rule.priority) === Number(PRIORITY) && owned(rule.fwmark)); }
  function remove(rule) {
    run('/usr/sbin/ip', ['rule', 'del', 'priority', PRIORITY, 'fwmark', String(rule.fwmark), 'table', String(rule.table)]);
    run('/usr/sbin/ip', ['route', 'flush', 'table', String(rule.table)]);
  }
  function sync({enabled, active, customers, mode = 'sticky', draining=[]}) {
    const connected = JSON.parse(run('/usr/sbin/ip', ['-j', '-4', 'route', 'show', 'table', 'main', 'scope', 'link']) || '[]').map(route => route.dst).filter(ipv4Network);
    const next = JSON.stringify({enabled, mode, active: active.map(wan => [wan.interface, wan.gateway, wan.weight,wan.point_to_point]),draining, customers, connected});
    // Rebuild after a firewall reload, even when the configuration is unchanged.
    if (next === signature && (!enabled || run('/usr/sbin/nft', ['list', 'table', 'inet', TABLE], true))) return;
    const previous = rules();
    if (!enabled) {
      run('/usr/sbin/nft', ['delete', 'table', 'inet', TABLE], true);
      previous.forEach(remove); signature = next; return;
    }
    const marked = [...active,...draining].map(wan => ({...wan, mark: markFor(wan.interface)}));
    if (new Set(marked.map(wan => wan.mark)).size !== marked.length) throw Error('WAN mark collision');
    for (const wan of marked) {
      if ((!wan.point_to_point && !net.isIPv4(wan.gateway)) || !/^[A-Za-z0-9_.:-]{1,15}$/.test(wan.interface)) throw Error('Invalid sticky WAN route');
      run('/usr/sbin/ip', ['route', 'replace', 'table', String(wan.mark), 'default', ...require('./wan-sources').routeDefault(wan)]);
      if (!previous.some(rule => Number(rule.fwmark) === wan.mark && Number(rule.table) === wan.mark)) run('/usr/sbin/ip', ['rule', 'add', 'priority', PRIORITY, 'fwmark', `${wan.mark}/0xffffffff`, 'table', String(wan.mark)]);
    }
    fs.writeFileSync(file, buildRules(active, customers, connected, mode, draining), {mode: 0o600});
    runLong('/usr/sbin/nft', ['-c', '-f', file]);
    runLong('/usr/sbin/nft', ['-f', file]);
    previous.filter(rule => !marked.some(wan => wan.mark === Number(rule.fwmark))).forEach(remove);
    signature = next;
  }
  return {sync};
}
module.exports = {buildRules, markFor, owned, createStickyWan, modeFor, MODES};
