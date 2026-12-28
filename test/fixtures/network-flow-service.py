#!/usr/bin/python3
"""Private service adapter: owns only the fixture DHCP process, never systemd."""
import os,pathlib,signal,subprocess,sys,time
assert os.environ.get('RUN_NETWORK_FLOW_ISOLATED')=='1'
assert os.readlink('/proc/self/ns/net')!=os.readlink('/proc/1/ns/net')
assert not pathlib.Path('/run/systemd/private').exists()
args=[a for a in sys.argv[1:] if not a.startswith('--')]
action,unit=(args+['',''])[:2]
if unit not in ('vendo-dnsmasq.service','vendo-streaming-dns.service'):
    raise SystemExit('Fixture service adapter rejected '+unit)
if unit=='vendo-streaming-dns.service':
    raise SystemExit(0 if action=='stop' else 3)
pidfile=pathlib.Path('/run/debian-vendoos/fixture-dhcp.pid')
def owned():
    try:
        pid=int(pidfile.read_text());cmd=pathlib.Path('/proc/'+str(pid)+'/cmdline').read_text()
        if 'fixture-dhcp' not in cmd or os.readlink('/proc/'+str(pid)+'/ns/net')!=os.readlink('/proc/self/ns/net'):return None
        return pid
    except (OSError,ValueError): return None
pid=owned()
if action=='is-active':
    print('active' if pid else 'inactive');raise SystemExit(0 if pid else 3)
if action not in ('start','stop','restart','try-restart'):raise SystemExit(1)
if pid and action!='start':
    os.kill(pid,signal.SIGTERM)
    for _ in range(50):
        if not pathlib.Path('/proc/'+str(pid)).exists():break
        time.sleep(.02)
if action!='stop' and (not pid or action!='start'):
    log=open('/run/debian-vendoos/fixture-dhcp.log','ab')
    p=subprocess.Popen(['/usr/sbin/dnsmasq','--keep-in-foreground','--port=0','--conf-file=/run/debian-vendoos/dnsmasq-vlans.conf','--pid-file=/run/debian-vendoos/fixture-dhcp-daemon.pid','--dhcp-leasefile=/run/debian-vendoos/fixture-dhcp.leases','--user=root','--group=root','--log-facility=-'],stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True)
    pidfile.write_text(str(p.pid));time.sleep(.05)
    if p.poll() is not None:raise SystemExit('Private DHCP startup failed')
