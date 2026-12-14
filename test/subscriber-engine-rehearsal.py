#!/usr/bin/env python3
"""Exercise IPoE and PPPoE in isolated network namespaces, never production ports."""
import json,os,pathlib,subprocess,tempfile,time
ROOT=pathlib.Path(__file__).resolve().parent.parent
LOG=pathlib.Path(tempfile.mkdtemp(prefix='vendo-subscriber-rehearsal-'))
SERVER='vsqs'+str(os.getpid());CLIENT='vsqc'+str(os.getpid());PROCS=[]
def run(args,**kw):return subprocess.run(args,check=True,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,**kw).stdout
def ns(name,*args):return ['ip','netns','exec',name,*args]
def node(js,namespace=None):return run((ns(namespace) if namespace else [])+['/usr/local/bin/node','-e',js])
def call(command):return node("require("+json.dumps(str(ROOT/'tools/subscriber-worker'))+").cli("+json.dumps(command)+",'a'.repeat(64)).then(x=>process.stdout.write(x)).catch(e=>{console.error(e.message);process.exitCode=1})",SERVER)
def dhcp():return subprocess.run(ns(CLIENT,'busybox','udhcpc','-n','-q','-i','vqc0.100','-t','3','-T','1','-s',str(LOG/'dhcp.sh')),text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=12)
def start_ppp(password):
 options=LOG/'client.options';options.write_text('pty "/usr/sbin/pppoe -I vqc0.100 -S KINGSLINK -T 8"\nuser qa\npassword '+password+'\nnoauth\nnoipdefault\nnodetach\nlogfile '+str(LOG/'ppp.log')+'\nmtu 1492\nmru 1492\n')
 p=subprocess.Popen(ns(CLIENT,'pppd','file',str(options)),stdout=LOGFILE,stderr=LOGFILE);PROCS.append(p);return p
assert os.geteuid()==0,'Run as root'
assert subprocess.run(['ip','link','show','vqs0'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode!=0,'QA link already exists'
LOGFILE=open(LOG/'daemon.log','w')
try:
 for name in [SERVER,CLIENT]:run(['ip','netns','add',name]);run(ns(name,'ip','link','set','lo','up'))
 run(['ip','link','add','vqs0','type','veth','peer','name','vqc0']);run(['ip','link','set','vqs0','netns',SERVER]);run(['ip','link','set','vqc0','netns',CLIENT])
 for name,dev in [(SERVER,'vqs0'),(CLIENT,'vqc0')]:run(ns(name,'ip','link','set',dev,'up'));run(ns(name,'ip','link','add','link',dev,'name',dev+'.100','type','vlan','id','100'));run(ns(name,'ip','link','set',dev+'.100','up'))
 run(ns(SERVER,'ip','address','add','100.64.99.1/24','dev','vqs0.100'));run(ns(CLIENT,'ip','link','set','dev','vqc0.100','address','02:aa:bb:cc:dd:10'))
 js="const s=require("+json.dumps(str(ROOT/'tools/subscribers'))+");const c={...s.defaults(),enabled:true,parent_interface:'vqs0',vlan_id:100,subnet:'100.64.99.0/24',gateway:'100.64.99.1',pool_start:'100.64.99.10',pool_end:'100.64.99.250'};const a=[{kind:'pppoe',username:'qa',password_cipher:'Qa-password-2026',enabled:true,ip_address:'100.64.99.10',download_kbps:10000,upload_kbps:2000},{kind:'ipoe',username:'02:aa:bb:cc:dd:10',mac:'02:aa:bb:cc:dd:10',enabled:true,ip_address:'100.64.99.11',download_kbps:5000,upload_kbps:1000}];console.log(JSON.stringify({...s.render(c,a,{dir:"+json.dumps(str(LOG))+",cliPassword:'a'.repeat(64),decrypt:x=>x}),dhcp:s.dhcpConfig(c,a),firewall:require("+json.dumps(str(ROOT/'tools/subscriber-worker'))+").firewall(c,[],a),renew:require("+json.dumps(str(ROOT/'tools/subscriber-worker'))+").authBatch(c,[],a),revoke:require("+json.dumps(str(ROOT/'tools/subscriber-worker'))+").authBatch(c,[],[]),expiredSecrets:s.render(c,a.map(x=>({...x,expires_at:'2020-01-01'})),{dir:"+json.dumps(str(LOG))+",cliPassword:'a'.repeat(64),decrypt:x=>x}).secrets}))"
 r=json.loads(node(js))
 for key,file in [('config','engine.conf'),('secrets','chap-secrets')]: (LOG/file).write_text(r[key])
 (LOG/'dhcp.conf').write_text('port=0\nbind-interfaces\nno-resolv\nno-hosts\ndhcp-authoritative\ndhcp-leasefile='+str(LOG/'leases')+'\n'+r['dhcp'])
 run(ns(SERVER,'dnsmasq','--test','--conf-file='+str(LOG/'dhcp.conf')))
 run(ns(SERVER,'nft','-c','-f','-'),input=r['firewall']);run(ns(SERVER,'nft','-f','-'),input=r['firewall'])
 p=subprocess.Popen(ns(SERVER,'/opt/vendo-accel/sbin/accel-pppd','-c',str(LOG/'engine.conf'),'-p',str(LOG/'pid')),stdout=LOGFILE,stderr=LOGFILE);PROCS.append(p)
 dns=subprocess.Popen(ns(SERVER,'dnsmasq','--keep-in-foreground','--conf-file='+str(LOG/'dhcp.conf')),stdout=LOGFILE,stderr=LOGFILE);PROCS.append(dns);time.sleep(2)
 ppp=start_ppp('Qa-password-2026');connected=False
 for _ in range(40):
  time.sleep(.25);links=json.loads(run(ns(CLIENT,'ip','-j','-4','address','show')))
  if any(any(a.get('local')=='100.64.99.10' for a in l.get('addr_info',[])) for l in links):connected=True;break
 assert connected,'PPPoE auth failed: '+(LOG/'ppp.log').read_text()
 route=json.loads(run(ns(SERVER,'ip','-j','route','get','100.64.99.10')))[0];run(ns(SERVER,'nft','add','element','inet','vendo_subscribers','authorized','{ '+route['dev']+' . 100.64.99.10 timeout 10s }'));run(ns(CLIENT,'ping','-c','1','-W','2','100.64.99.1'));assert route['dev'].startswith('vppp'),'Subscriber return traffic did not use its PPP interface'
 print('PPPoE gateway reachability and peer return route: PASS',flush=True);print('PPPoE authentication and fixed address: PASS',flush=True);print(call('show sessions ifname,username,ip,type,state,uptime-raw,rx-bytes-raw,tx-bytes-raw'),flush=True);ppp.terminate();ppp.wait(timeout=5)
 bad=start_ppp('Incorrect-password');time.sleep(4);assert '100.64.99.10' not in run(ns(CLIENT,'ip','-j','-4','address','show')),'Wrong PPP password accepted';bad.terminate();bad.wait(timeout=5);print('PPPoE wrong password rejected: PASS',flush=True)
 (LOG/'chap-secrets').write_text(r['expiredSecrets']);expired=start_ppp('Qa-password-2026');time.sleep(4);assert '100.64.99.10' not in run(ns(CLIENT,'ip','-j','-4','address','show')),'Expired PPPoE account accepted';expired.terminate();expired.wait(timeout=5);print('PPPoE expired credentials rejected: PASS',flush=True);(LOG/'chap-secrets').write_text(r['secrets'])
 script=LOG/'dhcp.sh';script.write_text('#!/bin/sh\n[ "$1" != bound ] || /usr/sbin/ip address replace "$ip/24" dev "$interface"\n');script.chmod(0o700)
 got=dhcp();assert got.returncode==0,'IPoE DHCP failed: '+got.stdout+'\n'+(LOG/'daemon.log').read_text();assert '100.64.99.11' in run(ns(CLIENT,'ip','-j','-4','addr','show','dev','vqc0.100')),'Wrong IPoE address';print('IPoE authenticated MAC and fixed DHCP address: PASS',flush=True)
 run(ns(SERVER,'nft','-f','-'),input=r['renew']);run(ns(CLIENT,'ping','-c','1','-W','2','100.64.99.1'));run(ns(SERVER,'nft','-f','-'),input=r['revoke']);blocked=subprocess.run(ns(CLIENT,'ping','-c','1','-W','1','100.64.99.1'),stdout=subprocess.PIPE,stderr=subprocess.STDOUT);assert blocked.returncode!=0,'Revoked IPoE binding still permits access';print('IPoE revoked binding blocks existing lease: PASS',flush=True)
 run(ns(CLIENT,'ip','-4','address','flush','dev','vqc0.100'));run(ns(CLIENT,'ip','link','set','dev','vqc0.100','address','02:aa:bb:cc:dd:99'));rejected=dhcp();assert rejected.returncode!=0,'Unknown MAC accepted';print('IPoE unknown MAC rejected: PASS',flush=True)
finally:
 for p in reversed(PROCS):
  if p.poll() is None:
   p.terminate()
   try:p.wait(timeout=5)
   except subprocess.TimeoutExpired:p.kill();p.wait()
 for name in [CLIENT,SERVER]:subprocess.run(['ip','netns','delete',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
 print('Rehearsal resources removed. Logs: '+str(LOG),flush=True)
