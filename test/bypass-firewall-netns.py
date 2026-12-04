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
        import tempfile
        fake_dns="import socket,sys,struct\ns=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.bind((sys.argv[1],int(sys.argv[2])))\nwhile True:\n data,peer=s.recvfrom(4096);idx=12;labels=[]\n while data[idx]:\n  length=data[idx];labels.append(data[idx+1:idx+1+length].decode());idx+=length+1\n name='.'.join(labels);question=data[12:idx+5];ip='192.0.2.2' if name.endswith('video.example.test') else '192.0.2.3';answer=data[:2]+bytes.fromhex('81800001000100000000')+question+bytes.fromhex('c00c000100010000003c0004')+socket.inet_aton(ip);s.sendto(answer,peer)"
        processes.append(subprocess.Popen(['python3','-c',fake_dns,'127.0.0.1','5301']))
        processes.append(subprocess.Popen(['nsenter','-t',str(server),'-n','python3','-c',fake_dns,'192.0.2.2','53']))
        stream_script="const s=require('./tools/streaming-routing'),p=require('./tools/policy-routing');const policy={class:'streaming',provider:'custom',domains:['video.example.test']};process.stdout.write(JSON.stringify({name:s.setName(policy),rules:p.buildRules([policy],['c0']),config:s.dnsConfig([policy]),firewall:s.dnsFirewall(['c0'])}));"
        stream=json.loads(run('/usr/local/bin/node','-e',stream_script))
        run('nft','delete','table','inet','vendo_pbr')
        run('nft','-f','-',input=stream['rules'])
        with tempfile.TemporaryDirectory(prefix='vendo-stream-dns-') as temporary:
            config=Path(temporary)/'dnsmasq.conf'
            config.write_text(stream['config'].replace('server=8.8.8.8','server=127.0.0.1#5301').replace('server=1.1.1.1',''))
            run('/usr/sbin/dnsmasq','--test','--conf-file='+str(config))
            log=open(Path(temporary)/'dnsmasq.log','w+')
            resolver=subprocess.Popen(['/usr/bin/setpriv','--no-new-privs','/usr/sbin/dnsmasq','--keep-in-foreground','--conf-file='+str(config)],stdout=log,stderr=log)
            processes.append(resolver)
            time.sleep(.5)
            if resolver.poll() is not None:
                log.seek(0)
                raise RuntimeError(log.read())
            run('nft','-c','-f','-',input=stream['firewall'])
            run('nft','-f','-',input=stream['firewall'])
            dns_query="import socket,struct,sys;name=sys.argv[1];tcp=sys.argv[2]=='tcp';wire=bytes.fromhex('123401000001000000000000')+b''.join(bytes([len(l)])+l.encode() for l in name.split('.'))+bytes.fromhex('0000010001');s=socket.socket(socket.AF_INET,socket.SOCK_STREAM if tcp else socket.SOCK_DGRAM);s.settimeout(2);s.connect((sys.argv[3],int(sys.argv[4]) if len(sys.argv)>4 else 53));s.sendall(struct.pack('!H',len(wire))+wire if tcp else wire);data=s.recv(4096);print(socket.inet_ntoa(data[-4:]))"
            assert run('nsenter','-t',str(client),'-n','python3','-c',dns_query,'cdn.video.example.test','udp','8.8.8.8').strip()=='192.0.2.2'
            assert '192.0.2.2' in run('nft','list','set','inet','vendo_pbr',stream['name'])
            assert run('nsenter','-t',str(client),'-n','python3','-c',dns_query,'cdn.video.example.test','tcp','8.8.8.8').strip()=='192.0.2.2'
            assert run('nsenter','-t',str(client),'-n','python3','-c',dns_query,'unrelated.example.test','udp','8.8.8.8').strip()=='192.0.2.3'
            assert '192.0.2.3' not in run('nft','list','set','inet','vendo_pbr',stream['name'])
            run('conntrack','-F')
            assert probe(443)=='WAN'
            assert 'mark=257' in run('conntrack','-L','-f','ipv4','-p','tcp','--dport','443')
            run('nsenter','-t',str(server),'-n','python3','-c',dns_query,'cdn.video.example.test','udp','192.0.2.1','5354',check=False)
            assert 'counter packets 1' in run('nft','list','chain','inet','vendo_streaming_dns','protect')
            existing=run('nft','-j','list','table','inet','vendo_pbr')
            script="const s=require('./tools/streaming-routing');const input=JSON.parse(process.argv[1]);process.stdout.write(s.reconcileBatch(input.rules,input.existing));"
            batch=run('/usr/local/bin/node','-e',script,json.dumps({'rules':stream['rules'],'existing':json.loads(existing)}))
            run('nft','-f','-',input=batch)
            assert '192.0.2.2' in run('nft','list','set','inet','vendo_pbr',stream['name'])
            resolver.terminate();resolver.wait(timeout=5)
            run('nft','flush','chain','inet','vendo_streaming_dns','dns_redirect')
            assert run('nsenter','-t',str(client),'-n','python3','-c',dns_query,'cdn.video.example.test','udp','192.0.2.2').strip()=='192.0.2.2'
            log.close()
        print('PASS: UDP/TCP DNS learning, unrelated domains excluded, provider connection mark, learned-set retention and direct-DNS fallback')
        print('PASS: custom TCP ports select separate marks; UDP port and protocol-only nft rules compile and classify')
        print('PASS: captive redirect, MAC/IP/pair bypass, unmatched clients blocked, local portal, revocation, paid access and accounting preservation')
    finally:
        for process in reversed(processes):
            process.terminate()
        for process in processes:
            process.wait(timeout=5)

if __name__=='__main__':
    main()
