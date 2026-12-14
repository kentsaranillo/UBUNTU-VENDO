#!/usr/bin/env python3
"""Check rendered subscriber/streaming DNS rules only in owned network namespaces.

Run on Linux as root with RUN_SUBSCRIBER_DNS_NETNS=1. Requires iproute2,
nftables, Python and Node. No PostgreSQL, live PPP engine, production settings,
host interfaces, host firewall rules or host sysctls are changed. The vppp-named
veth is a firewall fixture; this test does not claim PPP session negotiation.
Temporary files honor TMPDIR and are removed on exit.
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
PPP_ADDRESS, PPP_SPOOF, PPP_GATEWAY = '198.18.10.2', '198.18.10.3', '198.18.10.1'
IPOE_ADDRESS, IPOE_SPOOF, IPOE_GATEWAY = '198.18.20.10', '198.18.20.11', '198.18.20.1'
IPOE_MAC, IPOE_WRONG_MAC = '02:00:00:53:00:10', '02:00:00:53:00:11'
PUBLIC_RESOLVER = '203.0.113.53'

# Both destination ports have real UDP/TCP listeners, so negative local-port
# checks cannot pass merely because no server is listening.
RESOLVER = r'''
import pathlib, selectors, socket, struct, sys
selector = selectors.DefaultSelector()
def response(data):
    return (data[:2] + bytes.fromhex('81800001000100000000') + data[12:] +
            bytes.fromhex('c00c000100010000003c0004') + socket.inet_aton('198.18.0.123'))
def receive(connection, size):
    data = b''
    while len(data) < size:
        part = connection.recv(size - len(data))
        if not part:
            raise OSError('DNS connection closed')
        data += part
    return data
for port in (5354, 5355):
    for kind in (socket.SOCK_DGRAM, socket.SOCK_STREAM):
        listener = socket.socket(socket.AF_INET, kind)
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(('0.0.0.0', port))
        if kind == socket.SOCK_STREAM:
            listener.listen(8)
        selector.register(listener, selectors.EVENT_READ, kind)
pathlib.Path(sys.argv[1]).write_text('ready')
while True:
    for key, _ in selector.select():
        listener, kind = key.fileobj, key.data
        if kind == socket.SOCK_DGRAM:
            data, peer = listener.recvfrom(4096)
            listener.sendto(response(data), peer)
        else:
            connection, _ = listener.accept()
            with connection:
                connection.settimeout(1)
                try:
                    size = struct.unpack('!H', receive(connection, 2))[0]
                    data = response(receive(connection, size))
                    connection.sendall(struct.pack('!H', len(data)) + data)
                except (OSError, ValueError):
                    pass
'''

QUERY = r'''
import socket, struct, sys
protocol, interface, source, destination, port = sys.argv[1:]
wire = bytes.fromhex('135701000001000000000000') + b'\x0asubscriber\x04test\x00\x00\x01\x00\x01'
stream = protocol == 'tcp'
connection = socket.socket(socket.AF_INET, socket.SOCK_STREAM if stream else socket.SOCK_DGRAM)
connection.settimeout(0.4)
connection.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, interface.encode() + b'\0')
connection.bind((source, 0))
def receive(size):
    data = b''
    while len(data) < size:
        part = connection.recv(size - len(data))
        if not part:
            raise OSError('DNS connection closed')
        data += part
    return data
try:
    connection.connect((destination, int(port)))
    connection.sendall(struct.pack('!H', len(wire)) + wire if stream else wire)
    data = receive(struct.unpack('!H', receive(2))[0]) if stream else connection.recv(4096)
    if data[:2] != wire[:2] or data[-4:] != socket.inet_aton('198.18.0.123'):
        sys.exit(4)
except (OSError, ValueError):
    sys.exit(3)
finally:
    connection.close()
'''


def run(arguments, **kwargs):
    return subprocess.run(arguments, text=True, capture_output=True, check=True,
                          timeout=10, **kwargs).stdout


def ns(namespace, *arguments):
    return ['ip', 'netns', 'exec', namespace, *arguments]


def interrupted(_signal, _frame):
    raise KeyboardInterrupt('Subscriber DNS fixture interrupted')


def main():
    # Check the explicit guard before allocating files, namespaces or links.
    if os.environ.get('RUN_SUBSCRIBER_DNS_NETNS') != '1':
        raise SystemExit('Set RUN_SUBSCRIBER_DNS_NETNS=1 to run this isolated Linux fixture')
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise SystemExit('The subscriber DNS namespace fixture requires Linux root')
    for binary in ('ip', 'nft', 'node'):
        if not shutil.which(binary):
            raise SystemExit('Missing namespace fixture dependency: ' + binary)
    signal.signal(signal.SIGTERM, interrupted)

    suffix = uuid.uuid4().hex[:8]
    server, client = 'vsdns-' + suffix, 'vcdns-' + suffix
    trunk, client_trunk = 'sd' + suffix, 'cd' + suffix
    ppp, client_ppp = 'vppp' + str(int(suffix, 16)), 'cp' + suffix
    vlan, client_vlan = trunk + '.99', client_trunk + '.99'
    assert all(len(name) <= 15 for name in (trunk, client_trunk, ppp, client_ppp, vlan, client_vlan))
    existing = {line.split()[0] for line in run(['ip', 'netns', 'list']).splitlines()}
    assert not {server, client} & existing, 'Fixture namespace name already exists'
    created, processes = [], []

    with tempfile.TemporaryDirectory(prefix='vendo-subscriber-dns-') as temporary:
        directory = Path(temporary)
        directory.chmod(0o700)
        log = open(directory / 'resolver.log', 'w')
        try:
            for namespace in (server, client):
                run(['ip', 'netns', 'add', namespace])
                created.append(namespace)
                run(ns(namespace, 'ip', 'link', 'set', 'lo', 'up'))
            # Create both pairs inside the owned server namespace. Neither end
            # ever appears in the host network namespace.
            for local, peer in ((ppp, client_ppp), (trunk, client_trunk)):
                run(['ip', '-n', server, 'link', 'add', local, 'type', 'veth',
                     'peer', 'name', peer, 'netns', client])
                run(['ip', '-n', server, 'link', 'set', local, 'up'])
                run(['ip', '-n', client, 'link', 'set', peer, 'up'])
            for namespace, parent, interface in ((server, trunk, vlan),
                                                  (client, client_trunk, client_vlan)):
                run(['ip', '-n', namespace, 'link', 'add', 'link', parent, 'name',
                     interface, 'type', 'vlan', 'id', '99'])
                run(['ip', '-n', namespace, 'link', 'set', interface, 'up'])
            for namespace, interface, address in (
                    (server, ppp, PPP_GATEWAY), (client, client_ppp, PPP_ADDRESS),
                    (client, client_ppp, PPP_SPOOF), (server, vlan, IPOE_GATEWAY),
                    (client, client_vlan, IPOE_ADDRESS), (client, client_vlan, IPOE_SPOOF)):
                run(['ip', '-n', namespace, 'address', 'add', address + '/24', 'dev', interface])
            run(['ip', '-n', client, 'link', 'set', client_vlan, 'address', IPOE_MAC])

            script = r'''
const subscriber=require('./tools/subscriber-worker'),s=require('./tools/subscribers'),stream=require('./tools/streaming-routing');
const b=JSON.parse(process.argv[1]),c={...s.defaults(),enabled:true,parent_interface:b.trunk,vlan_id:99};
const sessions=[{interface:b.ppp,ip:b.ppp_address}],accounts=[{kind:'ipoe',enabled:true,mac:b.mac,ip_address:b.ipoe_address}];
process.stdout.write(JSON.stringify({firewall:subscriber.firewall(c,[]),streaming:stream.dnsFirewall([b.ppp,b.vlan]),authorize:subscriber.authBatch(c,sessions,accounts),revoke:subscriber.authBatch(c,[],[])}));
'''
            rendered = json.loads(run(['node', '-e', script, json.dumps({
                'trunk': trunk, 'ppp': ppp, 'vlan': vlan, 'ppp_address': PPP_ADDRESS,
                'ipoe_address': IPOE_ADDRESS, 'mac': IPOE_MAC})], cwd=ROOT))
            for rules in (rendered['firewall'], rendered['streaming']):
                run(ns(server, 'nft', '-c', '-f', '-'), input=rules)
                run(ns(server, 'nft', '-f', '-'), input=rules)
            # Prove that DNAT alone is insufficient: this fixture-only redirect
            # has the same local destination but an original port other than 53.
            run(ns(server, 'nft', '-f', '-'), input='''table inet fixture_dns {
 chain other_port { type nat hook prerouting priority -111; policy accept;
  meta l4proto { tcp, udp } th dport 54 redirect to :5354
 }
}
''')
            ready = directory / 'ready'
            resolver = subprocess.Popen(ns(server, sys.executable, '-u', '-c', RESOLVER, str(ready)),
                                        stdout=log, stderr=log)
            processes.append(resolver)
            deadline = time.monotonic() + 5
            while not ready.exists() and resolver.poll() is None and time.monotonic() < deadline:
                time.sleep(0.05)
            assert ready.exists() and resolver.poll() is None, 'Private fixture resolver failed to start'

            paths = [('PPPoE', client_ppp, PPP_ADDRESS, PPP_SPOOF, PPP_GATEWAY),
                     ('IPoE', client_vlan, IPOE_ADDRESS, IPOE_SPOOF, IPOE_GATEWAY)]

            def authorize():
                run(ns(server, 'nft', '-f', '-'), input=rendered['authorize'])

            def probe(path, protocol, allowed, destination=PUBLIC_RESOLVER, port=53, source=None):
                label, interface, address, _, gateway = path
                run(['ip', '-n', client, 'route', 'replace', PUBLIC_RESOLVER + '/32',
                     'via', gateway, 'dev', interface])
                result = subprocess.run(ns(client, sys.executable, '-c', QUERY, protocol,
                                           interface, source or address, destination, str(port)),
                                        text=True, capture_output=True, timeout=3)
                expected = 0 if allowed else 3
                assert result.returncode == expected, (
                    f'{label} {protocol} {destination}:{port}: expected '
                    f'{"DNS response" if allowed else "firewall rejection"}, '
                    f'query exit={result.returncode}; {result.stderr.strip()}')

            for path in paths:
                for protocol in ('udp', 'tcp'):
                    probe(path, protocol, False)
            print('PASS: unauthenticated PPPoE/IPoE UDP and TCP DNS are blocked', flush=True)

            for path in paths:
                for protocol in ('udp', 'tcp'):
                    authorize()
                    probe(path, protocol, True)
                    probe(path, protocol, False, source=path[3])
                    probe(path, protocol, False, destination=path[4], port=5354)
                    probe(path, protocol, False, destination=path[4], port=5355)
                    probe(path, protocol, False, port=54)
                    probe(path, protocol, True)
            print('PASS: authorized PPPoE/IPoE UDP and TCP redirected DNS works; '
                  'wrong IP, direct 5354, other local ports and non-DNS DNAT stay blocked', flush=True)

            for protocol in ('udp', 'tcp'):
                authorize()
                run(['ip', '-n', client, 'link', 'set', client_vlan, 'address', IPOE_WRONG_MAC])
                probe(paths[1], protocol, False)
                run(['ip', '-n', client, 'link', 'set', client_vlan, 'address', IPOE_MAC])
                probe(paths[1], protocol, True)
            print('PASS: IPoE authorization also requires the registered MAC address', flush=True)

            run(ns(server, 'nft', '-f', '-'), input=rendered['revoke'])
            for path in paths:
                for protocol in ('udp', 'tcp'):
                    probe(path, protocol, False)
            print('PASS: revoked PPPoE/IPoE UDP and TCP DNS are blocked', flush=True)
        finally:
            for process in reversed(processes):
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=3)
            cleanup_errors = []
            for namespace in reversed(created):
                result = subprocess.run(['ip', 'netns', 'delete', namespace], check=False,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                        text=True, timeout=5)
                if result.returncode:
                    cleanup_errors.append(namespace + ': ' + result.stderr.strip())
            log.close()
            if cleanup_errors:
                raise RuntimeError('Fixture namespace cleanup failed: ' + '; '.join(cleanup_errors))


if __name__ == '__main__':
    main()
