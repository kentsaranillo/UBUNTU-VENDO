#!/usr/bin/env python3
"""Rehearse built-in PPPoE/RADIUS only inside disposable network namespaces.

Run as root on a staged checkout. No PostgreSQL, production interfaces,
systemd services, production RADIUS configuration or customer accounts are used.
Logs and generated credentials stay in a mode-0700 temporary directory.
"""
import json
import os
import pathlib
import re
import subprocess
import tempfile
import time
import uuid

ROOT = pathlib.Path(__file__).resolve().parent.parent
LOG = pathlib.Path(tempfile.mkdtemp(prefix='vendo-radius-engine-'))
LOG.chmod(0o700)
SUFFIX = str(os.getpid())
SERVER, CLIENT = 'vrsns' + SUFFIX, 'vrcns' + SUFFIX
TRUNK, PEER = 'rs' + SUFFIX, 'rc' + SUFFIX
VLAN = 101
SERVER_IF, CLIENT_IF = TRUNK + '.' + str(VLAN), PEER + '.' + str(VLAN)
ADDRESS, GATEWAY = '100.64.98.10', '100.64.98.1'
SECRET, CLI_SECRET = 'b' * 64, 'a' * 64
PASSWORD = 'Qa-private-radius-rehearsal-2026'
CLASS = str(uuid.uuid4())
PROCS = []
CREATED = []
LOGFILE = None


def run(args, **kwargs):
    result = subprocess.run(args, text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, **kwargs)
    if result.returncode:
        # Do not print daemon/config output which could contain credentials.
        raise RuntimeError('Rehearsal command failed: ' + ' '.join(args[:4]) +
                           '. Inspect private logs in ' + str(LOG))
    return result.stdout


def ns(name, *args):
    return ['ip', 'netns', 'exec', name, *args]


def node(script, namespace=None):
    return run((ns(namespace) if namespace else []) +
               ['/usr/local/bin/node', '-e', script])


def cli(command):
    script = ('require(' + json.dumps(str(ROOT / 'tools/subscriber-worker')) +
              ').cli(' + json.dumps(command) + ',' + json.dumps(CLI_SECRET) +
              ').then(x=>process.stdout.write(x)).catch(()=>process.exitCode=1)')
    return node(script, SERVER)


def addresses():
    return json.loads(run(ns(CLIENT, 'ip', '-j', '-4', 'address', 'show')))


def connected():
    return any(a.get('local') == ADDRESS for link in addresses()
               for a in link.get('addr_info', []))


def start_ppp(password, protocol, tag):
    options = LOG / ('client-' + tag + '.options')
    options.write_text(
        'pty "/usr/sbin/pppoe -I ' + CLIENT_IF + ' -S KINGSLINK -T 8"\n'
        'user qa\npassword ' + password + '\n'
        'noauth\nnoipdefault\nnodetach\nnopersist\nmaxfail 1\n'
        'refuse-eap\nrefuse-mschap\nrefuse-mschap-v2\n' +
        ('refuse-pap\n' if protocol == 'chap' else 'refuse-chap\n') +
        'logfile ' + str(LOG / ('ppp-' + tag + '.log')) + '\n'
        'mtu 1492\nmru 1492\n')
    options.chmod(0o600)
    process = subprocess.Popen(ns(CLIENT, '/usr/sbin/pppd', 'file', str(options)),
                               stdout=LOGFILE, stderr=LOGFILE)
    PROCS.append(process)
    return process


def wait_for(predicate, timeout, message):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.1)
    raise AssertionError(message + '. Private logs: ' + str(LOG))


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=4)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=4)


def table_row():
    rows = cli('show sessions ifname,username,ip,rate-limit,state')
    for line in rows.splitlines():
        cells = [cell.strip() for cell in line.split('|')]
        if len(cells) == 5 and re.fullmatch(r'vppp\d+', cells[0]) and cells[1] == 'qa':
            return cells
    return None


def verify_shaping():
    row = table_row()
    assert row and row[2] == ADDRESS and row[4] == 'active', \
        'RADIUS PPPoE session is not active in the private engine CLI'
    assert row[3] == '10000/2000', \
        'Filter-Id did not apply the expected 10000/2000 kbps rate'
    # Verify actual kernel shaper configuration as well as the engine's label.
    device = row[0]
    qdiscs = json.loads(run(ns(SERVER, 'tc', '-j', 'qdisc', 'show', 'dev', device)))
    download = [q.get('options', {}).get('rate') for q in qdiscs if q.get('kind') == 'tbf']
    assert any(isinstance(rate, (int, float)) and abs(rate - 1250000) <= 12500
               for rate in download), 'Kernel download shaper is not 10 Mbps'
    filters = json.loads(run(ns(SERVER, 'tc', '-j', 'filter', 'show',
                               'dev', device, 'parent', 'ffff:')))
    (LOG / 'kernel-filters.json').write_text(json.dumps(filters))
    def rates(value):
        if isinstance(value, dict):
            if value.get('kind') == 'police':
                rate = value.get('rate', value.get('options', {}).get('rate'))
                if isinstance(rate, (int, float)):
                    yield rate
            for child in value.values():
                yield from rates(child)
        elif isinstance(value, list):
            for child in value:
                yield from rates(child)
    # Some iproute2 versions omit police rates from JSON. Read the same kernel filter in text too.
    plain = run(ns(SERVER, 'tc', 'filter', 'show', 'dev', device, 'parent', 'ffff:'))
    parsed = [float(n) * {'': 1, 'k': 1000, 'm': 1000000, 'g': 1000000000}[unit.lower()] / 8
              for n, unit in re.findall(r'police[^\n]*rate\s+([0-9.]+)([kKmMgG]?)bit', plain)]
    assert any(abs(rate - 250000) <= 2500 for rate in list(rates(filters)) + parsed), \
        'Kernel upload policer is not 2 Mbps'


def private_radius_config():
    # This server exists exclusively in SERVER's network namespace. Its users
    # file is unrelated to the application and is never installed system-wide.
    (LOG / 'dictionary').write_text('$INCLUDE /usr/share/freeradius/dictionary\n')
    users = ('qa Cleartext-Password := "' + PASSWORD + '"\n'
             '    Framed-IP-Address = ' + ADDRESS + ',\n'
             '    Filter-Id = "10000/2000",\n'
             '    Session-Timeout = 8,\n'
             '    Acct-Interim-Interval = 1,\n'
             '    Class = "' + CLASS + '"\n\n'
             'DEFAULT Auth-Type := Reject\n')
    (LOG / 'authorize').write_text(users)
    (LOG / 'authorize').chmod(0o600)
    config = '''prefix = /usr
libdir = /usr/lib/freeradius
raddbdir = %(dir)s
logdir = %(dir)s
radacctdir = %(dir)s
pidfile = %(dir)s/radius.pid
name = vendo-radius-private-rehearsal
max_request_time = 8
cleanup_delay = 2
max_requests = 256
hostname_lookups = no
log {
 destination = stdout
 auth = no
 auth_goodpass = no
 auth_badpass = no
}
security {
 user = root
 group = root
 allow_core_dumps = no
 max_attributes = 128
 reject_delay = 0.1
 status_server = no
}
thread pool {
 start_servers = 2
 max_servers = 4
 min_spare_servers = 1
 max_spare_servers = 2
}
client private_loopback {
 ipaddr = 127.0.0.1
 secret = %(secret)s
 require_message_authenticator = yes
 limit_proxy_state = yes
}
modules {
 $INCLUDE /etc/freeradius/3.0/mods-available/pap
 $INCLUDE /etc/freeradius/3.0/mods-available/chap
 files private_files {
  filename = %(dir)s/authorize
 }
 detail private_accounting {
  filename = %(dir)s/accounting.log
  permissions = 0600
 }
 always reject {
  rcode = reject
 }
 always noop {
  rcode = noop
 }
}
server private_rehearsal {
 listen {
  type = auth
  ipaddr = 127.0.0.1
  port = 18120
 }
 listen {
  type = acct
  ipaddr = 127.0.0.1
  port = 18130
 }
 authorize {
  private_files
  if (notfound) {
   reject
  }
  chap
  pap
 }
 authenticate {
  Auth-Type PAP {
   pap
  }
  Auth-Type CHAP {
   chap
  }
 }
 post-auth {
  noop
 }
 accounting {
  private_accounting
 }
}
''' % {'dir': str(LOG), 'secret': SECRET}
    (LOG / 'radiusd.conf').write_text(config)
    (LOG / 'radiusd.conf').chmod(0o600)


def main():
    global LOGFILE
    assert os.geteuid() == 0, 'Run this isolated rehearsal as root'
    assert len(SERVER_IF) <= 15 and len(CLIENT_IF) <= 15, 'QA interface name too long'
    for name in (TRUNK, PEER):
        assert subprocess.run(['ip', 'link', 'show', name], stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL).returncode != 0, 'QA link exists'
    for binary in ['/usr/sbin/freeradius', '/opt/vendo-accel/sbin/accel-pppd',
                   '/usr/sbin/pppd', '/usr/sbin/pppoe', '/usr/local/bin/node']:
        assert pathlib.Path(binary).exists(), 'Missing rehearsal dependency: ' + binary
    LOGFILE = open(LOG / 'daemon.log', 'w')
    try:
        for namespace in (SERVER, CLIENT):
            run(['ip', 'netns', 'add', namespace])
            CREATED.append(namespace)
            run(ns(namespace, 'ip', 'link', 'set', 'lo', 'up'))
        run(['ip', 'link', 'add', TRUNK, 'type', 'veth', 'peer', 'name', PEER])
        run(['ip', 'link', 'set', TRUNK, 'netns', SERVER])
        run(['ip', 'link', 'set', PEER, 'netns', CLIENT])
        for namespace, device in ((SERVER, TRUNK), (CLIENT, PEER)):
            run(ns(namespace, 'ip', 'link', 'set', device, 'up'))
            run(ns(namespace, 'ip', 'link', 'add', 'link', device, 'name',
                   device + '.' + str(VLAN), 'type', 'vlan', 'id', str(VLAN)))
            run(ns(namespace, 'ip', 'link', 'set', device + '.' + str(VLAN), 'up'))
        run(ns(SERVER, 'ip', 'address', 'add', GATEWAY + '/24', 'dev', SERVER_IF))
        run(ns(CLIENT, 'ip', 'link', 'set', 'dev', CLIENT_IF,
               'address', '02:aa:bb:cc:dd:98'))
        private_radius_config()
        run(ns(SERVER, '/usr/sbin/freeradius', '-C', '-d', str(LOG)))
        radius = subprocess.Popen(ns(SERVER, '/usr/sbin/freeradius', '-X', '-d', str(LOG)),
                                  stdout=LOGFILE, stderr=LOGFILE)
        PROCS.append(radius)
        wait_for(lambda: 'Ready to process requests' in (LOG / 'daemon.log').read_text(),
                 8, 'Private RADIUS server did not become ready')
        script = ('const s=require(' + json.dumps(str(ROOT / 'tools/subscribers')) + ');'
                  'const c={...s.defaults(),enabled:true,pppoe:true,ipoe:false,radius_auth:true,'
                  'parent_interface:' + json.dumps(TRUNK) + ',vlan_id:' + str(VLAN) + ','
                  'subnet:"100.64.98.0/24",gateway:' + json.dumps(GATEWAY) + ','
                  'pool_start:"100.64.98.10",pool_end:"100.64.98.250"};'
                  'console.log(JSON.stringify(s.render(c,[],{dir:' + json.dumps(str(LOG)) + ','
                  'cliPassword:' + json.dumps(CLI_SECRET) + ',decrypt:x=>x,'
                  'radius:{secret:' + json.dumps(SECRET) + ',auth_port:18120,acct_port:18130}})))')
        rendered = json.loads(node(script))
        assert '[radius]' in rendered['config'] and '\nradius\n' in rendered['config'], \
            'Generated engine did not enable RADIUS'
        assert rendered['secrets'].strip() == '', 'RADIUS engine includes local password fallback'
        (LOG / 'engine.conf').write_text(rendered['config'].replace('[radius]\n','[radius]\nverbose=1\n'))
        (LOG / 'engine.conf').chmod(0o600)
        (LOG / 'chap-secrets').write_text(rendered['secrets'])
        engine = subprocess.Popen(ns(SERVER, '/opt/vendo-accel/sbin/accel-pppd',
                                     '-c', str(LOG / 'engine.conf'), '-p', str(LOG / 'engine.pid')),
                                  stdout=LOGFILE, stderr=LOGFILE)
        PROCS.append(engine)
        ready = False
        for _ in range(30):
            if engine.poll() is not None:
                break
            try:
                cli('show stat')
                ready = True
                break
            except RuntimeError:
                time.sleep(0.2)
        assert ready, 'Private RADIUS PPPoE engine did not become ready. Logs: ' + str(LOG)

        correct = start_ppp(PASSWORD, 'chap', 'correct-chap')
        wait_for(connected, 6, 'Correct CHAP credentials did not receive the RADIUS fixed address')
        verify_shaping()
        print('RADIUS PPPoE CHAP, fixed address, CLI rate and kernel 10/2 Mbps shaping: PASS', flush=True)
        wait_for(lambda: not connected(), 12, 'RADIUS Session-Timeout failed to disconnect PPPoE')
        wait_for(lambda: correct.poll() is not None, 3, 'PPP client unexpectedly reconnects after timeout')
        assert table_row() is None, 'Engine retained the expired RADIUS session'
        print('RADIUS eight-second Session-Timeout disconnects without reconnect: PASS', flush=True)

        wrong = start_ppp('Incorrect-private-password', 'chap', 'wrong-chap')
        time.sleep(3)
        assert not connected() and table_row() is None, 'Wrong RADIUS password was accepted'
        stop(wrong)
        print('RADIUS PPPoE wrong-password rejection: PASS', flush=True)

        pap = start_ppp(PASSWORD, 'pap', 'correct-pap')
        wait_for(connected, 6, 'Correct PAP credentials did not receive the RADIUS fixed address')
        verify_shaping()
        print('RADIUS PPPoE PAP, fixed address and rate shaping: PASS', flush=True)
        stop(pap)
        wait_for(lambda: not connected(), 4, 'Stopped private PPP client retained its address')
        detail = LOG / 'accounting.log'
        wait_for(lambda: detail.exists() and 'Acct-Status-Type = Stop' in detail.read_text(),
                 5, 'Private RADIUS did not record accounting Stop')
        accounting = detail.read_text()
        assert 'Acct-Status-Type = Start' in accounting and (CLASS in accounting or CLASS.encode().hex() in accounting.lower()), \
            'RADIUS accounting did not preserve issued Class or Start'
        print('RADIUS accounting Start/Stop and issued Class: PASS', flush=True)
    finally:
        for process in reversed(PROCS):
            stop(process)
        for namespace in reversed(CREATED):
            subprocess.run(['ip', 'netns', 'delete', namespace], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL)
        # Delete only the explicitly named QA veth if setup failed before moving it.
        for device in (TRUNK, PEER):
            subprocess.run(['ip', 'link', 'delete', device], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL)
        if LOGFILE:
            LOGFILE.close()
        print('Isolated RADIUS rehearsal resources removed. Private logs: ' + str(LOG), flush=True)


if __name__ == '__main__':
    main()
