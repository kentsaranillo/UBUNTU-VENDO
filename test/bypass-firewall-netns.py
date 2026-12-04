#!/usr/bin/env python3
"""Run as root inside `unshare -n`; never changes the host network namespace."""
import json
import os
from pathlib import Path
import subprocess
import time

def run(*args, input=None, check=True):
    return subprocess.run(args, input=input, text=True, capture_output=True, check=check).stdout

def main():
    if os.readlink('/proc/self/ns/net') == os.readlink('/proc/1/ns/net'):
        raise RuntimeError('Run inside unshare -n; host namespace is prohibited')
    root = Path(__file__).resolve().parents[1]
    processes = []
    try:
        for _ in range(2):
            processes.append(subprocess.Popen(['unshare', '-n', 'sleep', '120']))
        client, server = [p.pid for p in processes]
        time.sleep(.2)
        for name, peer, pid, address, remote in [('c0','c1',client,'10.250.0.1/24','10.250.0.20/24'),('w0','w1',server,'192.0.2.1/24','192.0.2.2/24')]:
            run('ip','link','add',name,'type','veth','peer','name',peer)
            run('ip','link','set',peer,'netns',str(pid))
            run('ip','addr','add',address,'dev',name)
            run('ip','link','set',name,'up')
            run('nsenter','-t',str(pid),'-n','ip','addr','add',remote,'dev',peer)
            run('nsenter','-t',str(pid),'-n','ip','link','set',peer,'up')
            run('nsenter','-t',str(pid),'-n','ip','link','set','lo','up')
        run('nsenter','-t',str(client),'-n','ip','link','set','c1','address','02:11:22:33:44:55')
        run('nsenter','-t',str(client),'-n','ip','route','add','default','via','10.250.0.1')
        run('ip','link','set','lo','up')
        run('sysctl','-qw','net.ipv4.ip_forward=1')
        template=(root/'deploy/debian/vendo.nft').read_text().replace('__CUSTOMER_IF__','c0').replace('__WAN_IF__','w0').replace('__MANAGEMENT_CIDR__','127.0.0.1/32')
        run('nft','-c','-f','-',input=template)
        run('nft','-f','-',input=template)
        script="from http.server import BaseHTTPRequestHandler,HTTPServer; import sys\nclass H(BaseHTTPRequestHandler):\n def do_GET(self):\n  self.send_response(200);self.end_headers();self.wfile.write(sys.argv[3].encode())\n def log_message(self,*args): pass\nHTTPServer((sys.argv[1],int(sys.argv[2])),H).serve_forever()"
        for pid, address, port, text in [(None,'10.250.0.1',3080,'PORTAL'),(server,'192.0.2.2',80,'WAN'),(server,'192.0.2.2',443,'WAN')]:
            command=(['nsenter','-t',str(pid),'-n'] if pid else [])+['python3','-c',script,address,str(port),text]
            processes.append(subprocess.Popen(command,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL))
        time.sleep(.5)
        def probe(port=80,address='192.0.2.2'):
            return run('nsenter','-t',str(client),'-n','curl','--noproxy','*','-s','--max-time','2',f'http://{address}:{port}/',check=False)
        assert probe()=='PORTAL'
        assert probe(443)!='WAN'
        run('nft','add','element','inet','vendo','bypass_macs','{ 02:11:22:33:44:55 }')
        assert probe()=='WAN' and probe(443)=='WAN'
        assert probe(80,'10.250.0.1')=='PORTAL'
        run('nft','flush','set','inet','vendo','bypass_macs')
        assert probe(443)!='WAN'
        run('nft','add','element','inet','vendo','bypass_ips','{ 10.250.0.21 }')
        assert probe(443)!='WAN'
        run('nft','add','element','inet','vendo','bypass_ips','{ 10.250.0.20 }')
        assert probe(443)=='WAN'
        run('nft','flush','set','inet','vendo','bypass_ips')
        run('nft','add','element','inet','vendo','bypass_pairs','{ 02:11:22:33:44:56 . 10.250.0.20 }')
        assert probe(443)!='WAN'
        run('nft','add','element','inet','vendo','bypass_pairs','{ 02:11:22:33:44:55 . 10.250.0.20 }')
        assert probe(443)=='WAN'
        run('nft','flush','set','inet','vendo','bypass_pairs')
        run('nft','add','element','inet','vendo','allowed_macs','{ 02:11:22:33:44:55 timeout 60s }')
        run('nft','add','element','inet','vendo','accounting_upload','{ 10.250.0.20 }')
        assert probe(443)=='WAN'
        before=json.loads(run('nft','-j','list','set','inet','vendo','accounting_upload'))['nftables'][-1]['set']['elem']
        migration=run('/usr/local/bin/node','-e',"const b=require('./tools/customer-bypass'),fs=require('fs');process.stdout.write(b.firewallBatch(fs.readFileSync('deploy/debian/vendo.nft','utf8'),{CUSTOMER_IF:'c0',WAN_IF:'w0'}));")
        run('nft','-c','-f','-',input=migration)
        run('nft','-f','-',input=migration)
        after=json.loads(run('nft','-j','list','set','inet','vendo','accounting_upload'))['nftables'][-1]['set']['elem']
        assert before==after
        assert '02:11:22:33:44:55' in run('nft','list','set','inet','vendo','allowed_macs')
        assert probe(443)=='WAN'
        policy_script="const p=require('./tools/policy-routing');process.stdout.write(p.buildRules([{class:'custom',protocol:'tcp',match:'443'},{class:'custom',protocol:'tcp',match:'80'},{class:'custom',protocol:'udp',match:'5555'},{class:'custom',protocol:'icmp'},{class:'custom',protocol:'gre'},{class:'custom',protocol:'esp'},{class:'custom',protocol:'any'}],['c0']));"
        policy=run('/usr/local/bin/node','-e',policy_script)
        run('nft','-c','-f','-',input=policy)
        run('nft','-f','-',input=policy)
        assert probe(443)=='WAN'
        assert 'mark=257' in run('conntrack','-L','-f','ipv4','-p','tcp','--dport','443')
        assert probe()=='WAN'
        assert 'mark=258' in run('conntrack','-L','-f','ipv4','-p','tcp','--dport','80')
        run('nsenter','-t',str(client),'-n','python3','-c',"import socket;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.sendto(b'policy-test',('192.0.2.2',5555))")
        assert 'mark=259' in run('conntrack','-L','-f','ipv4','-p','udp','--dport','5555')
        print('PASS: custom TCP ports select separate marks; UDP port and protocol-only nft rules compile and classify')
        print('PASS: captive redirect, MAC/IP/pair bypass, unmatched clients blocked, local portal, revocation, paid access and accounting preservation')
    finally:
        for process in reversed(processes):
            process.terminate()
        for process in processes:
            process.wait(timeout=5)

if __name__=='__main__':
    main()
