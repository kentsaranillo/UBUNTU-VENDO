'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
const ROOT=path.resolve(__dirname,'..');
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vendo-installer-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 for(const p of ['bin','run/systemd/system','etc','opt','seed/deploy/debian'])fs.mkdirSync(path.join(dir,p),{recursive:true});
 fs.writeFileSync(path.join(dir,'etc/os-release'),'ID=ubuntu\nID_LIKE=debian\n');
 const write=(name,code)=>fs.writeFileSync(path.join(dir,'bin',name),'#!/bin/bash\nset -eu\n'+code+'\n',{mode:0o755});
 write('systemctl','exit 0');
 write('ip',`if [[ $* == 'route get '* ]];then echo "test via 192.0.2.1 dev \${MOCK_SSH_IF:-wan0} src 192.0.2.2";elif [[ $* == 'link show dev wan0' || $* == 'link show dev lan0' ]];then exit 0;elif [[ $* == '-o -4 address show' ]];then printf '1: wan0 inet %s scope global wan0\\n' "\${MOCK_WAN_CIDR:-192.0.2.2/24}";elif [[ $* == '-br link' ]];then echo 'wan0 UP; lan0 UP';else exit 1;fi`);
 write('apt-get','echo "apt $*" >> "$MARKER"');
 write('flock','exit 0');
 write('git','echo "git $*" >> "$MARKER"; if [[ $* == *rev-parse* ]];then printf "%040d\\n" 1;fi');
 write('mktemp','mkdir -p "$FIXTURE/work"; cp -a "$FIXTURE/seed" "$FIXTURE/work/source";printf "%s\\n" "$FIXTURE/work"');
 fs.writeFileSync(path.join(dir,'seed/package-lock.json'),'{}');
 fs.writeFileSync(path.join(dir,'seed/deploy/debian/install.sh'),'#!/bin/bash\nprintf "child:%s:%s:%s:%s\\n" "$WAN_IF" "$CUSTOMER_IF" "$MANAGEMENT_CIDR" "$HOTSPOT_MODE" >> "$MARKER"\nexit "${MOCK_INSTALL_EXIT:-0}"\n');
 let source=fs.readFileSync(path.join(ROOT,'install.sh'),'utf8');
 for(const base of ['/etc/os-release','/etc/debian-vendoos','/opt/debian-vendoos','/run/systemd/system','/run/vendoos-deployment.lock'])source=source.split(base).join(dir+base);
 const script=path.join(dir,'install.sh');fs.writeFileSync(script,source);
 const marker=path.join(dir,'calls');
 const env={...process.env,CUSTOMER_IF:'',WAN_IF:'',MANAGEMENT_CIDR:'',SSH_CONNECTION:'',PORT:'3080',HOTSPOT_CIDR:'10.88.0.1/24',HOTSPOT_ADDRESS:'10.88.0.1',HOTSPOT_SUBNET:'10.88.0.0/24',HOTSPOT_PREFIX:'24',HOTSPOT_NETMASK:'255.255.255.0',DHCP_START:'10.88.0.20',DHCP_END:'10.88.0.250',PATH:path.join(dir,'bin')+':'+process.env.PATH,FIXTURE:dir,MARKER:marker};
 const run=(args=[],extra={})=>spawnSync('bash',[script,'--wan-if','wan0','--customer-if','lan0','--management-cidr','192.0.2.0/24',...args],{encoding:'utf8',env:{...env,...extra}});
 return {dir,marker,run,env,script};
}
const linux={skip:process.platform!=='linux'};

test('fresh install readiness requires recent successful acknowledgements from every gateway worker',async()=>{
 const {pendingWorkers}=require('../tools/installer-ready'),now=Date.now(),rows=['wan','vlan','access'].map(worker=>({worker,revision:'baseline',expected_revision:'baseline',applied_at:new Date(now),error:null}));
 const check=rows=>pendingWorkers({query:async()=>({rows})},{now});
 assert.deepEqual(await check(rows),[]);
 assert.deepEqual(await check(rows.filter(r=>r.worker!=='access')),['access: has not reported']);
 for(const change of [{error:'nft rejected stdin'},{revision:'old'},{applied_at:new Date(now-120001)},{applied_at:'invalid'},{applied_at:new Date(now+30000)}])assert.equal((await check(rows.map(r=>r.worker==='access'?{...r,...change}:r))).length,1);
});
test('GitHub preflight is read-only and accepts a dedicated interface pair',linux,t=>{
 const f=fixture(t),r=f.run(['--check']);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/Preflight passed/);assert.equal(fs.existsSync(f.marker),false);
});
test('installer rejects unsafe interfaces, CIDRs, revisions and SSH-path reuse before mutation',linux,t=>{
 const f=fixture(t);
 for(const args of [['--customer-if','wan0'],['--customer-if','missing0'],['--management-cidr','999.0.2.0/24'],['--management-cidr','192.0.2.7/24'],['--management-cidr','192.0.2.0/33'],['--management-cidr','192.0.2.0/24\nADMIN_PASSWORD=bad'],['--ref','--upload-pack=bad']])assert.notEqual(f.run(['--check',...args]).status,0);
 assert.notEqual(f.run(['--check'],{SSH_CONNECTION:'192.0.2.5 123 192.0.2.2 22',MOCK_SSH_IF:'lan0'}).status,0);
 assert.equal(fs.existsSync(f.marker),false);
});
test('existing installations are rejected before packages or source are touched',linux,t=>{
 const f=fixture(t);fs.mkdirSync(path.join(f.dir,'etc/debian-vendoos'));fs.writeFileSync(path.join(f.dir,'etc/debian-vendoos/vendo.env'),'preserve-me');
 const r=f.run(['--yes']);assert.notEqual(r.status,0);assert.match(r.stderr,/Existing VendoOS/);assert.equal(fs.existsSync(f.marker),false);assert.equal(fs.readFileSync(path.join(f.dir,'etc/debian-vendoos/vendo.env'),'utf8'),'preserve-me');
});

test('unsupported ports and overlapping customer networks fail before packages or downloads',linux,t=>{
 const f=fixture(t);
 for(const extra of [{PORT:'4080'},{PORT:'3081'},{MOCK_WAN_CIDR:'10.88.0.5/24'},{MOCK_WAN_CIDR:'10.0.0.5/8'},{HOTSPOT_CIDR:'192.0.2.1/25'},{HOTSPOT_CIDR:'invalid'},{HOTSPOT_CIDR:'10.99.0.1/24',MOCK_WAN_CIDR:'10.88.0.5/24'},{HOTSPOT_SUBNET:'10.88.0.1/24'},{HOTSPOT_PREFIX:'23'},{HOTSPOT_NETMASK:'255.255.0.0'},{DHCP_START:'10.87.0.20'},{DHCP_END:'10.88.0.255'},{DHCP_START:'10.88.0.1'},{DHCP_START:'10.88.0.251'}]){
  const r=f.run(['--yes'],extra);assert.notEqual(r.status,0);assert.equal(fs.existsSync(f.marker),false);
 }
 assert.equal(f.run(['--check'],{MOCK_WAN_CIDR:'10.88.1.1/24'}).status,0,'Adjacent private networks remain valid');
 assert.equal(f.run(['--check'],{HOTSPOT_CIDR:'10.99.0.1/24',HOTSPOT_ADDRESS:'10.99.0.1',HOTSPOT_SUBNET:'10.99.0.0/24',DHCP_START:'10.99.0.20',DHCP_END:'10.99.0.250',MOCK_WAN_CIDR:'10.88.0.5/24'}).status,0,'A consistent non-overlapping customer network remains valid');
});

test('native installer independently enforces preflight before package mutation',{skip:process.platform!=='linux'||process.getuid()!==0},t=>{
 const f=fixture(t),nativeRoot=path.join(f.dir,'native');fs.mkdirSync(path.join(nativeRoot,'deploy/debian'),{recursive:true});
 fs.copyFileSync(f.script,path.join(nativeRoot,'install.sh'));
 let source=fs.readFileSync(path.join(ROOT,'deploy/debian/install.sh'),'utf8');
 for(const base of ['/etc/os-release','/etc/debian-vendoos','/opt/debian-vendoos'])source=source.split(base).join(f.dir+base);
 const script=path.join(nativeRoot,'deploy/debian/install.sh');fs.writeFileSync(script,source);
 fs.writeFileSync(path.join(f.dir,'bin/apt-get'),'#!/bin/bash\necho reached-apt >> "$MARKER"\nexit 77\n',{mode:0o755});
 const run=extra=>spawnSync('bash',[script],{encoding:'utf8',env:{...f.env,WAN_IF:'wan0',CUSTOMER_IF:'lan0',MANAGEMENT_CIDR:'192.0.2.0/24',HOTSPOT_MODE:'lan',...extra}});
 for(const extra of [{PORT:'4080'},{MOCK_WAN_CIDR:'10.88.0.5/24'}]){assert.notEqual(run(extra).status,0);assert.equal(fs.existsSync(f.marker),false);}
 const valid=run({PORT:'3080'});assert.equal(valid.status,77,valid.stderr);assert.equal(fs.readFileSync(f.marker,'utf8'),'reached-apt\n');
});

test('an absent optional hostapd cannot leave the replaced dnsmasq enabled',{skip:process.platform!=='linux'||process.getuid()!==0},t=>{
 const f=fixture(t);fs.writeFileSync(path.join(f.dir,'bin/systemctl'),'#!/bin/bash\nif [[ $1 == cat ]];then [[ $2 == dnsmasq.service ]];exit $?;fi\necho "$*" >> "$MARKER"\nif [[ $1 == disable && ${FAIL_DISABLE:-0} == 1 ]];then exit 17;fi\n',{mode:0o755});
 const script=path.join(ROOT,'deploy/debian/disable-stock-services.sh'),run=extra=>spawnSync('sh',[script],{encoding:'utf8',env:{...f.env,...extra}});
 assert.equal(run({}).status,0);const calls=fs.readFileSync(f.marker,'utf8');assert.match(calls,/disable --now dnsmasq.service/);assert.match(calls,/mask dnsmasq.service/);assert.doesNotMatch(calls,/disable --now hostapd/);
 fs.unlinkSync(f.marker);assert.equal(run({FAIL_DISABLE:'1'}).status,17,'A real disable failure must not be hidden');assert.doesNotMatch(fs.readFileSync(f.marker,'utf8'),/mask/);
});
test('GitHub installation rehearsal exports settings and records the exact commit',{skip:process.platform!=='linux'||process.getuid()!==0},t=>{
 const f=fixture(t),r=f.run(['--yes']);assert.equal(r.status,0,r.stderr);const calls=fs.readFileSync(f.marker,'utf8');assert.match(calls,/fetch --depth=1 origin main/);assert.match(calls,/child:wan0:lan0:192.0.2.0\/24:lan/);assert.match(fs.readFileSync(path.join(f.dir,'opt/debian-vendoos/INSTALL-SOURCE'),'utf8'),/commit=0{39}1/);assert.equal(fs.existsSync(path.join(f.dir,'work')),false);
});
test('failed child installation propagates failure and removes its source checkout',{skip:process.platform!=='linux'||process.getuid()!==0},t=>{
 const f=fixture(t),r=f.run(['--yes'],{MOCK_INSTALL_EXIT:'19'});assert.equal(r.status,19,r.stderr);assert.equal(fs.existsSync(path.join(f.dir,'work')),false);assert.equal(fs.existsSync(path.join(f.dir,'opt/debian-vendoos/INSTALL-SOURCE')),false);
});
