#!/usr/bin/env python3
"""Fixed local ZeroTier controller operations; never disclose its auth token."""
import fcntl,grp,ipaddress,json,os,pwd,re,secrets,shlex,stat,subprocess,time,urllib.request
from pathlib import Path
STATE=Path('/var/lib/vendoos-remote')
QUEUE=Path('/run/debian-vendoos/remote-requests')
ZT=Path('/var/lib/zerotier-one')
ENV=Path('/etc/debian-vendoos/vendo.env')
def run(args):
    return subprocess.run(args,check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=300).stdout.decode().strip()
def write(file,value,private=False):
    tmp=file.with_suffix('.tmp')
    with open(tmp,'w') as stream:json.dump(value,stream);stream.flush();os.fsync(stream.fileno())
    os.chmod(tmp,0o600 if private else 0o640)
    os.chown(tmp,0,0 if private else grp.getgrnam('vendo').gr_gid);os.replace(tmp,file)
def api(route,data=None):
    token=(ZT/'authtoken.secret').read_text().strip()
    request=urllib.request.Request('http://127.0.0.1:9993'+route,data=json.dumps(data).encode() if data is not None else None,headers={'X-ZT1-AUTH':token,'Content-Type':'application/json'})
    with urllib.request.urlopen(request,timeout=8) as result:return json.load(result)
def state():
    try:return json.loads((STATE/'network.json').read_text())
    except FileNotFoundError:return None
def subnet():
    routes=json.loads(run(['ip','-j','-4','route','show','table','all']))
    existing=[ipaddress.ip_network(row['dst'],strict=False) for row in routes if row.get('dst') and row['dst']!='default']
    for i in range(250,9,-1):
        candidate=ipaddress.ip_network(f'172.30.{i}.0/24')
        if not any(candidate.overlaps(other) for other in existing):return candidate
    raise ValueError('No unused remote-management subnet was found.')
def firewall(device):
    if not re.fullmatch(r'zt[a-z0-9]{4,13}',device):raise ValueError('Invalid ZeroTier interface.')
    content=f'''add table inet vendo_remote_access
delete table inet vendo_remote_access
table inet vendo_remote_access {{
 chain input {{ type filter hook input priority -5; policy accept;
  iifname "{device}" ct state established,related accept
  iifname "{device}" meta l4proto {{ icmp, ipv6-icmp }} accept
  iifname "{device}" tcp dport {{ 22, 3080 }} accept
  iifname "{device}" drop
 }}
 chain forward {{ type filter hook forward priority -5; policy accept;
  iifname "{device}" drop
  oifname "{device}" drop
 }}
}}
'''
    file=STATE/'firewall.nft'
    if file.exists() and file.read_text()==content:
        try:run(['nft','list','table','inet','vendo_remote_access']);return
        except subprocess.CalledProcessError:pass
    file.write_text(content);os.chmod(file,0o600)
    run(['nft','-c','-f',str(file)]);run(['nft','-f',str(file)])
def transport():
    # Ignore customer VLANs instead of binding hundreds of sockets. Never bind
    # a DHCP WAN address: both uplinks remain available after lease changes.
    try:env=ENV.read_text()
    except FileNotFoundError:return
    match=re.search(r'^CUSTOMER_IF=(.+)$',env,re.M)
    values=shlex.split(match.group(1),comments=True) if match else []
    if not values or not re.fullmatch(r'[a-zA-Z0-9_.:-]{1,15}',values[0]):return
    file=ZT/'local.conf'
    try:config=json.loads(file.read_text())
    except FileNotFoundError:config={}
    settings=config.setdefault('settings',{})
    ignored=settings.setdefault('interfacePrefixBlacklist',[])
    if values[0] in ignored:return
    ignored.append(values[0]);owner=ZT.stat();tmp=ZT/'local.conf.vendo-tmp'
    with open(tmp,'w') as stream:json.dump(config,stream);stream.flush();os.fsync(stream.fileno())
    os.chmod(tmp,0o600);os.chown(tmp,owner.st_uid,owner.st_gid);os.replace(tmp,file)
    run(['systemctl','restart','zerotier-one'])
    for attempt in range(15):
        try:api('/status');return
        except (OSError,ValueError):time.sleep(1)
    raise ValueError('ZeroTier did not start after transport configuration.')

def setup():
    run(['bash','/opt/debian-vendoos/deploy/debian/install-zerotier.sh'])
    transport()
    info=api('/status');node=info['address'];saved=state()
    if not saved:
        pool=subnet()
        saved={'id':node+secrets.token_hex(3),'node':node,'subnet':str(pool),'server_ip':str(pool.network_address+1)}
        write(STATE/'network.json',saved,True)
    if saved['node']!=node:raise ValueError('ZeroTier identity differs from the saved controller. Restore the original identity first.')
    network=ipaddress.ip_network(saved['subnet'])
    api('/controller/network/'+saved['id'],{'name':'VendoOS Remote Admin','private':True,'routes':[{'target':str(network),'via':None}],'ipAssignmentPools':[{'ipRangeStart':str(network.network_address+10),'ipRangeEnd':str(network.broadcast_address-1)}],'v4AssignMode':'zt','v6AssignMode':{'6plane':False,'rfc4193':False,'zt':False},'rules':[{'type':'ACTION_ACCEPT'}]})
    api('/network/'+saved['id'],{'allowManaged':True,'allowDefault':False,'allowGlobal':False,'allowDNS':False})
    api('/controller/network/'+saved['id']+'/member/'+node,{'authorized':True,'ipAssignments':[saved['server_ip']],'noAutoAssignIps':True})
    for _ in range(15):
        current=api('/network/'+saved['id'])
        if current.get('portDeviceName'):firewall(current['portDeviceName']);break
        time.sleep(1)
    return saved
def member(action,node):
    saved=state()
    if not saved:raise ValueError('Run automatic setup first.')
    if not re.fullmatch('[a-f0-9]{10}',node):raise ValueError('Invalid device Node ID.')
    if node==saved['node']:raise ValueError('The server member cannot be revoked or edited here.')
    api('/controller/network/'+saved['id']+'/member/'+node)
    api('/controller/network/'+saved['id']+'/member/'+node,{'authorized':action=='authorize'})
def refresh():
    result={'installed':(ZT/'authtoken.secret').exists(),'configured':False,'updated_at':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime())}
    if result['installed']:
        info=api('/status');result.update(node_id=info['address'],online=info.get('online',False),version=info.get('version'),relay=bool(info.get('tcpFallbackActive')))
        saved=state()
        if saved:
            current=api('/network/'+saved['id']);ids=api('/controller/network/'+saved['id']+'/member');members=[]
            for node in list(ids)[:256]:
                value=api('/controller/network/'+saved['id']+'/member/'+node)
                members.append({'id':node,'authorized':bool(value.get('authorized')),'addresses':value.get('ipAssignments',[]),'server':node==saved['node']})
            if current.get('portDeviceName'):firewall(current['portDeviceName'])
            result.update(configured=True,network_id=saved['id'],subnet=saved['subnet'],server_ip=saved['server_ip'],status=current.get('status'),addresses=current.get('assignedAddresses',[]),device=current.get('portDeviceName'),members=members,admin_url='http://'+saved['server_ip']+':3080/admin')
    write(STATE/'status.json',result)
def process_job(job):
    write(STATE/'active-request.json',job,True)
    write(STATE/'job.json',{'id':job['id'],'phase':'running','message':'Configuring ZeroTier remote accessâ€¦'})
    try:
        if job.get('action')=='setup':setup()
        elif job.get('action') in ('authorize','revoke'):member(job['action'],job.get('member_id',''))
        else:raise ValueError('Unsupported action.')
        refresh();write(STATE/'job.json',{'id':job['id'],'phase':'complete','message':'Remote access configuration saved.'})
    except Exception as error:
        message=str(error) if isinstance(error,ValueError) else 'Remote setup did not complete. Check the service log and retry; existing identity is preserved.'
        write(STATE/'job.json',{'id':job['id'],'phase':'failed','message':message})
    (STATE/'active-request.json').unlink(missing_ok=True)
def main():
    if os.geteuid()!=0:raise SystemExit('Root service only.')
    with open('/run/vendoos-remote.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        if (STATE/'active-request.json').exists():process_job(json.loads((STATE/'active-request.json').read_text()))
        for request in sorted(QUEUE.glob('*.request')):
            try:
                info=request.lstat()
                if not stat.S_ISREG(info.st_mode) or info.st_uid!=pwd.getpwnam('vendo').pw_uid or info.st_size>4096:continue
                job=json.loads(request.read_text())
                if not re.fullmatch('[a-f0-9]{32}',job.get('id','')) or request.stem!=job['id']:continue
                process_job(job)
            except (ValueError,OSError):pass
            finally:request.unlink(missing_ok=True)
        try:refresh()
        except Exception:write(STATE/'status.json',{'installed':(ZT/'authtoken.secret').exists(),'error':'ZeroTier status is temporarily unavailable.'})
if __name__=='__main__':main()
