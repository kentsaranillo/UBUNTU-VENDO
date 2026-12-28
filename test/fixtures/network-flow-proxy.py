"""Loopback-only bridge into an owned private network namespace."""
import os,socketserver,subprocess,sys,threading
pid=int(sys.argv[1]);node=sys.argv[2]
assert os.getuid()==0 and os.readlink('/proc/'+str(pid)+'/ns/net')!=os.readlink('/proc/1/ns/net')
assert 'network-flow-linux.cjs' in open('/proc/'+str(pid)+'/cmdline').read()
code="const net=require('net');const s=net.connect(Number(process.argv[1]),'127.0.0.1');process.stdin.pipe(s);s.pipe(process.stdout);s.on('error',()=>process.exit(1));s.on('close',()=>process.exit(0));"
class Proxy(socketserver.ThreadingTCPServer):
    allow_reuse_address=True;daemon_threads=True
class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        p=subprocess.Popen(['/usr/bin/nsenter','-t',str(pid),'-n',node,'-e',code,str(self.server.target)],stdin=self.request,stdout=self.request,stderr=subprocess.DEVNULL)
        try:p.wait(timeout=480)
        except subprocess.TimeoutExpired:p.kill();p.wait()
servers=[]
for listen,target in [(3904,3080),(3906,3909)]:
    server=Proxy(('127.0.0.1',listen),Handler);server.target=target;servers.append(server)
    threading.Thread(target=server.serve_forever,daemon=True).start()
print('Private network fixture loopback proxy ready',flush=True)
threading.Event().wait()
