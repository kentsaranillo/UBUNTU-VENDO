"""Enter private runtime/config mounts; never run in the host namespaces."""
import json, os, pathlib, subprocess, sys

if os.environ.get('RUN_NETWORK_FLOW_ISOLATED') != '1' or os.getuid() != 0:
    raise SystemExit('Explicit isolated root fixture required')
for kind in ('net', 'mnt'):
    if os.readlink('/proc/self/ns/'+kind) == os.readlink('/proc/1/ns/'+kind):
        raise SystemExit('Refusing the host '+kind+' namespace')
root=pathlib.Path(os.environ['NETWORK_FLOW_DIR']).resolve()
if not root.name.startswith('kingsos-network-flow-'):
    raise SystemExit('Unexpected fixture directory')
run=root/'private-run'; etc=root/'private-etc'
for path in (run/'postgresql',run/'debian-vendoos',etc/'ppp/peers',etc/'netplan',etc/'ssl/certs',etc/'vendo-acs-ingress'):
    path.mkdir(parents=True,exist_ok=True)
for name,body in {
    'passwd':'root:x:0:0:root:/root:/bin/sh\nnobody:x:65534:65534:nobody:/:/usr/sbin/nologin\n',
    'group':'root:x:0:\nnogroup:x:65534:\n',
    'hosts':'127.0.0.1 localhost\n',
    'nsswitch.conf':'passwd: files\ngroup: files\nhosts: files dns\n',
    'resolv.conf':'nameserver 1.1.1.1\nnameserver 8.8.8.8\n'
}.items(): (etc/name).write_text(body)
def mount(*args): subprocess.run(['/usr/bin/mount',*map(str,args)],check=True,stdout=subprocess.DEVNULL)
mount('--make-rprivate','/')
mount('--bind','/run/postgresql',run/'postgresql')
mount('--rbind',run,'/run')
mount('--bind',etc,'/etc')
mount('-t','sysfs','-o','ro','sysfs','/sys')
source=pathlib.Path(os.environ['VENDO_TEST_ROOT'])
adapter=source/'test/fixtures/network-flow-service.py';adapter.chmod(0o700)
mount('--bind',adapter,'/usr/bin/systemctl')
networkctl=root/'private-networkctl'
networkctl.write_text('#!/bin/sh\ncase "$1" in reload|reconfigure) exit 0;; status) echo /run/systemd/network/05-vendoos-customer.network; exit 0;; *) exit 1;; esac\n')
networkctl.chmod(0o700);mount('--bind',networkctl,'/usr/bin/networkctl')
assert not pathlib.Path('/run/systemd/private').exists(), 'Host systemd socket leaked'
assert not pathlib.Path('/etc/debian-vendoos/vendo.env').exists(), 'Live credentials leaked'
os.execvpe(os.environ.get('NODE_BINARY','/usr/local/bin/node'),[os.environ.get('NODE_BINARY','/usr/local/bin/node'),str(source/'test/network-flow-linux.cjs')],os.environ)
