#!/usr/bin/env python3
"""Exercise payment-only nft/DNS in owned namespaces, never the host network.

Guard: RUN_SUBSCRIBER_PAYMENT_NETNS=1, Linux root, iproute2/nftables/Node/Python.
The vppp-named veth tests firewall identity, not PPP protocol negotiation.
The public-looking payment addresses exist only inside the isolated namespaces.
All HTTP/TCP/DNS services are fixtures; no external DNS or payment is contacted.
"""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
PPP_IP, PPP_BAD, PPP_GW = '172.20.0.10', '172.20.0.11', '172.20.0.1'
IPOE_IP, IPOE_BAD, IPOE_GW = '172.21.0.10', '172.21.0.11', '172.21.0.1'
MAC, BAD_MAC = '02:00:00:53:00:10', '02:00:00:53:00:11'
PAYMENT, OTHER, DNS = '8.8.4.4', '8.8.4.5', '1.1.1.1'

SERVER = r'''
const fs=require('node:fs'),http=require('node:http');
const b=JSON.parse(fs.readFileSync(process.argv[1])),directory=process.argv[2],worker=require('./tools/subscriber-worker'),dns=require('./tools/subscriber-payment-dns');
const nft=batch=>require('./tools/subscriber-payment-firewall').runNftBatch(batch,{directory});
const resolver=dns.createPaymentDns({resolve4:async()=>[{address:'8.8.4.4',ttl:2}],onPins:(_all,added)=>{if(added?.length)nft(dns.pinBatch(added,Date.now(),false));}});
function tick(){const raw=fs.readFileSync(directory+'/mode','utf8').trim(),mode=['full','restricted','blocked'].includes(raw)?raw:'blocked',accounts=b.accounts.map(a=>({...a,enabled:mode==='full',access_mode:mode==='blocked'?'blocked':mode,access_reason:mode==='restricted'?'overdue':mode==='full'?'paid':'manual_hold',payment_access:mode==='blocked'?null:a.payment_access})),sessions=mode==='blocked'?[]:b.sessions.map(r=>({...r,access_mode:mode}));resolver.update(accounts);nft(worker.authBatch(b.config,sessions,accounts,{ready:true,pins:resolver.snapshot()}));}
(async()=>{tick();await resolver.start();for(const port of [3080,3081])await new Promise(resolve=>http.createServer((req,res)=>{res.end(port===3081?'customer-only-fixture':'admin-fixture-must-stay-blocked');}).listen(port,'0.0.0.0',resolve));setInterval(tick,350);fs.writeFileSync(directory+'/ready','ready');})().catch(e=>{console.error(e.message);process.exit(1);});
'''

WEB = r'''
import pathlib, selectors, socket, sys
s=selectors.DefaultSelector()
for port in (443,22):
    listener=socket.socket();listener.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);listener.bind(('0.0.0.0',port));listener.listen(16);s.register(listener,selectors.EVENT_READ,'listener')
udp=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);udp.bind(('0.0.0.0',443));s.register(udp,selectors.EVENT_READ,'udp')
pathlib.Path(sys.argv[1]).write_text('ready')
while True:
    for key,_ in s.select():
        if key.data=='listener':
            connection,_=key.fileobj.accept();connection.setblocking(False);s.register(connection,selectors.EVENT_READ,'client')
        elif key.data=='udp':
            data,peer=udp.recvfrom(1024);udp.sendto(data,peer)
        else:
            try:data=key.fileobj.recv(1024)
            except OSError:data=b''
            if data:key.fileobj.sendall(data)
            else:s.unregister(key.fileobj);key.fileobj.close()
'''

PROBE = r'''
import socket,sys
interface,source,destination,port,protocol=sys.argv[1:]
s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM if protocol=='udp' else socket.SOCK_STREAM);s.settimeout(.6);s.setsockopt(socket.SOL_SOCKET,socket.SO_BINDTODEVICE,interface.encode()+b'\0');s.bind((source,0))
try:
    s.connect((destination,int(port)));s.sendall(b'GET /customer HTTP/1.0\r\nHost: fixture\r\n\r\n' if int(port) in (3080,3081) else b'payment-fixture');data=s.recv(4096)
    if not data:sys.exit(4)
except OSError:sys.exit(3)
finally:s.close()
'''

QUERY = r'''
import socket,struct,sys
interface,source,destination,port,protocol,host,expected=sys.argv[1:]
wire=bytes.fromhex('123401000001000000000000')+b''.join(bytes([len(p)])+p.encode() for p in host.split('.'))+b'\0\0\1\0\1'
s=socket.socket(socket.AF_INET,socket.SOCK_STREAM if protocol=='tcp' else socket.SOCK_DGRAM);s.settimeout(.8);s.setsockopt(socket.SOL_SOCKET,socket.SO_BINDTODEVICE,interface.encode()+b'\0');s.bind((source,0))
try:
    s.connect((destination,int(port)));s.sendall(struct.pack('!H',len(wire))+wire if protocol=='tcp' else wire)
    if protocol=='tcp':
        header=s.recv(2)
        if len(header)!=2:sys.exit(4)
        size=struct.unpack('!H',header)[0];data=b''
        while len(data)<size:data+=s.recv(size-len(data))
    else:data=s.recv(1024)
    assert data[:2]==wire[:2] and data[3]&15==int(expected)
    if int(expected)==0:assert data[-4:]==socket.inet_aton('8.8.4.4')
except (OSError,AssertionError):sys.exit(3)
finally:s.close()
'''

ESTABLISHED = r'''
import pathlib,socket,sys,time
interface,source,directory=sys.argv[1:];s=socket.socket();s.settimeout(1);s.setsockopt(socket.SOL_SOCKET,socket.SO_BINDTODEVICE,interface.encode()+b'\0');s.bind((source,0));s.connect(('8.8.4.4',443));s.sendall(b'first');assert s.recv(32)==b'first';pathlib.Path(directory+'/connected').write_text('ready')
while not pathlib.Path(directory+'/revoked').exists():time.sleep(.02)
try:s.sendall(b'second');data=s.recv(32)
except OSError:sys.exit(0)
sys.exit(5 if data else 0)
'''


def run(args, label=None, **kwargs):
    result = subprocess.run(args, text=True, capture_output=True, timeout=15, **kwargs)
    if result.returncode:
        details = ['Fixture command failed: ' + (label or repr(args)),
                   'Exit status: ' + str(result.returncode),
                   'stdout:\n' + result.stdout, 'stderr:\n' + result.stderr]
        if isinstance(kwargs.get('input'), str):
            details.append('Numbered command input:\n' + '\n'.join(
                f'{number:4}: {line}' for number, line in enumerate(kwargs['input'].splitlines(), 1)))
        raise RuntimeError('\n'.join(details))
    return result.stdout


def ns(name, *args):
    return ['ip', 'netns', 'exec', name, *args]


def wait_file(file, processes):
    deadline = time.monotonic() + 8
    while not file.exists() and all(p.poll() is None for p in processes) and time.monotonic() < deadline:
        time.sleep(.05)
    assert file.exists(), 'Fixture service did not start'


def main():
    if os.environ.get('RUN_SUBSCRIBER_PAYMENT_NETNS') != '1':
        raise SystemExit('Set RUN_SUBSCRIBER_PAYMENT_NETNS=1 for this isolated fixture')
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise SystemExit('Linux root required for owned network namespaces')
    for binary in ('ip', 'nft', 'node', 'sysctl'):
        if not shutil.which(binary):
            raise SystemExit('Missing fixture dependency: ' + binary)
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    suffix = uuid.uuid4().hex[:7]
    server, client, web = 'vpay-s-' + suffix, 'vpay-c-' + suffix, 'vpay-w-' + suffix
    ppp, peer = 'vppp' + str(int(suffix, 16)), 'pc' + suffix
    trunk, client_trunk, wan, web_dev = 'ps' + suffix, 'pcv' + suffix, 'pw' + suffix, 'we' + suffix
    vlan, client_vlan = trunk + '.99', client_trunk + '.99'
    existing = {row.split()[0] for row in run(['ip', 'netns', 'list']).splitlines()}
    assert not {server, client, web} & existing
    created, processes = [], []
    with tempfile.TemporaryDirectory(prefix='subscriber-payment-') as temporary:
        directory = Path(temporary)
        log = open(directory / 'fixture.log', 'w')
        try:
            for name in (server, client, web):
                run(['ip', 'netns', 'add', name]);created.append(name);run(['ip', '-n', name, 'link', 'set', 'lo', 'up'])
            for a, b, target in ((ppp, peer, client), (trunk, client_trunk, client), (wan, web_dev, web)):
                run(['ip', '-n', server, 'link', 'add', a, 'type', 'veth', 'peer', 'name', b, 'netns', target]);run(['ip', '-n', server, 'link', 'set', a, 'up']);run(['ip', '-n', target, 'link', 'set', b, 'up'])
            for name, parent, interface in ((server, trunk, vlan), (client, client_trunk, client_vlan)):
                run(['ip', '-n', name, 'link', 'add', 'link', parent, 'name', interface, 'type', 'vlan', 'id', '99']);run(['ip', '-n', name, 'link', 'set', interface, 'up'])
            for name, interface, address, prefix in ((server, ppp, PPP_GW, 24), (client, peer, PPP_IP, 24), (client, peer, PPP_BAD, 24), (server, vlan, IPOE_GW, 24), (client, client_vlan, IPOE_IP, 24), (client, client_vlan, IPOE_BAD, 24), (server, wan, '8.8.4.1', 24), (web, web_dev, PAYMENT, 24), (web, web_dev, OTHER, 32)):
                run(['ip', '-n', name, 'address', 'add', address + '/' + str(prefix), 'dev', interface])
            run(['ip', '-n', client, 'link', 'set', client_vlan, 'address', MAC]);run(['ip', '-n', web, 'route', 'add', 'default', 'via', '8.8.4.1']);run(ns(server, 'sysctl', '-q', '-w', 'net.ipv4.ip_forward=1'))
            script = r'''
const s=require('./tools/subscribers'),p=require('./tools/subscriber-access-policy'),w=require('./tools/subscriber-worker'),b=JSON.parse(process.argv[1]),g=p.normalizeGrant({revision:1,portal_url:'http://'+b.gateway+':3081/customer',portal_ipv4:b.gateway,portal_port:3081,allowed_hosts:['checkout.paymongo.com'],valid_until:new Date(Date.now()+3600000).toISOString(),download_kbps:512,upload_kbps:256});
const config={...s.defaults(),enabled:true,parent_interface:b.trunk,vlan_id:99},a={kind:'pppoe',enabled:false,access_mode:'restricted',access_reason:'overdue',payment_access:g,download_kbps:10000,upload_kbps:2000,expires_at:new Date(Date.now()+3600000).toISOString()};
const accounts=[{...a,ip_address:b.ppp_ip},{...a,kind:'ipoe',ip_address:b.ipoe_ip,mac:b.mac}],sessions=[{interface:b.ppp,ip:b.ppp_ip,access_mode:'restricted',payment_access:g,authorization_until:a.expires_at}];
process.stdout.write(JSON.stringify({config,accounts,sessions,firewall:w.firewall(config,[])}));
'''
            payload = json.loads(run(['node', '-e', script, json.dumps({'gateway': PPP_GW, 'trunk': trunk, 'ppp_ip': PPP_IP, 'ipoe_ip': IPOE_IP, 'mac': MAC, 'ppp': ppp})], cwd=ROOT))
            established = '''table inet fixture_established {
 chain forward {
  type filter hook forward priority 0; policy accept;
  ct state established,related accept
 }
}
'''
            for label, rules in (('subscriber payment firewall', payload['firewall']),
                                 ('fixture established-connection base chain', established)):
                run(ns(server, 'nft', '-c', '-f', '-'), input=rules, label=label + ' syntax check')
                run(ns(server, 'nft', '-f', '-'), input=rules, label=label + ' apply')
            run(ns(server, 'nft', '-f', '-'), input='add element inet vendo_subscribers accounting_upload { '+PPP_IP+', '+IPOE_IP+' }\nadd element inet vendo_subscribers accounting_download { '+PPP_IP+', '+IPOE_IP+' }\n')
            (directory / 'payload.json').write_text(json.dumps(payload));(directory / 'mode').write_text('restricted')
            processes.append(subprocess.Popen(ns(server, 'node', '-e', SERVER, str(directory / 'payload.json'), temporary), cwd=ROOT, stdout=log, stderr=log))
            processes.append(subprocess.Popen(ns(web, sys.executable, '-u', '-c', WEB, str(directory / 'web-ready')), stdout=log, stderr=log))
            wait_file(directory / 'ready', processes);wait_file(directory / 'web-ready', processes)

            def routes(interface, gateway):
                for destination in (PAYMENT, OTHER, DNS, PPP_GW):
                    run(['ip', '-n', client, 'route', 'replace', destination + '/32', 'via', gateway, 'dev', interface])

            def probe(interface, source, gateway, destination, port, allowed, protocol='tcp'):
                routes(interface, gateway);result = subprocess.run(ns(client, sys.executable, '-c', PROBE, interface, source, destination, str(port), protocol), capture_output=True, text=True, timeout=4)
                assert result.returncode == (0 if allowed else 3), f'{interface} {destination}:{port}/{protocol} expected {allowed}: {result.stderr}'

            def query(interface, source, gateway, host='checkout.paymongo.com', protocol='udp', port=53, expected=0, allowed=True):
                routes(interface, gateway);result = subprocess.run(ns(client, sys.executable, '-c', QUERY, interface, source, DNS if port == 53 else PPP_GW, str(port), protocol, host, str(expected)), capture_output=True, text=True, timeout=4)
                assert result.returncode == (0 if allowed else 3), f'DNS {interface} {host}/{protocol}: {result.stderr}'

            for interface, source, spoof, gateway in ((peer, PPP_IP, PPP_BAD, PPP_GW), (client_vlan, IPOE_IP, IPOE_BAD, IPOE_GW)):
                probe(interface, source, gateway, PPP_GW, 3081, True);probe(interface, source, gateway, PPP_GW, 3080, False);probe(interface, spoof, gateway, PPP_GW, 3081, False)
                for protocol in ('udp', 'tcp'):
                    query(interface, source, gateway, protocol=protocol);query(interface, source, gateway, host='unrelated.example.com', protocol=protocol, expected=3);query(interface, source, gateway, port=5355, protocol=protocol, allowed=False)
                query(interface, source, gateway);probe(interface, source, gateway, PAYMENT, 443, True);probe(interface, source, gateway, OTHER, 443, False);probe(interface, source, gateway, PAYMENT, 443, False, 'udp');probe(interface, source, gateway, PAYMENT, 22, False)
            print('PASS: PPP-like/IPoE portal, exact DNS and source-bound TCP443; admin, spoofing, arbitrary names/ports and UDP443 denied', flush=True)
            run(['ip', '-n', client, 'link', 'set', client_vlan, 'address', BAD_MAC]);probe(client_vlan, IPOE_IP, IPOE_GW, PPP_GW, 3081, False);run(['ip', '-n', client, 'link', 'set', client_vlan, 'address', MAC])
            query(peer, PPP_IP, PPP_GW);time.sleep(2.3);probe(peer, PPP_IP, PPP_GW, PAYMENT, 443, False);query(peer, PPP_IP, PPP_GW);probe(peer, PPP_IP, PPP_GW, PAYMENT, 443, True)
            routes(peer, PPP_GW);connected = subprocess.Popen(ns(client, sys.executable, '-c', ESTABLISHED, peer, PPP_IP, temporary), stdout=log, stderr=log);processes.append(connected);wait_file(directory / 'connected', processes)
            (directory / 'mode').write_text('blocked');time.sleep(.7);(directory / 'revoked').write_text('ready');assert connected.wait(timeout=4) == 0, 'Established connection escaped revocation';probe(peer, PPP_IP, PPP_GW, PPP_GW, 3081, False)
            (directory / 'mode').write_text('full');time.sleep(.7);probe(peer, PPP_IP, PPP_GW, OTHER, 443, True);probe(client_vlan, IPOE_IP, IPOE_GW, OTHER, 443, True)
            print('PASS: wrong IPoE MAC and expired pins denied; held established flow revoked across base chains; full access restored separately', flush=True)
        except BaseException:
            log.flush();print((directory / 'fixture.log').read_text(), file=sys.stderr);raise
        finally:
            for process in reversed(processes):
                if process.poll() is None:
                    process.terminate()
                    try: process.wait(timeout=3)
                    except subprocess.TimeoutExpired: process.kill();process.wait()
            for name in reversed(created):
                subprocess.run(['ip', 'netns', 'delete', name], capture_output=True, timeout=5)
            log.close()
            print('Owned payment fixture namespaces and services removed', flush=True)


if __name__ == '__main__':
    main()
