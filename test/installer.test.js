'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
const ROOT=path.resolve(__dirname,'..');
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vendo-installer-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 for(const p of ['bin','run/systemd/system','etc','opt','seed/deploy/debian'])fs.mkdirSync(path.join(dir,p),{recursive:true});
 fs.writeFileSync(path.join(dir,'etc/os-release'),'ID=ubuntu\nID_LIKE=debian\n');
 const write=(name,code)=>fs.writeFileSync(path.join(dir,'bin',name),'#!/bin/bash\nset -eu\n'+code+'\n',{mode:0o755});
 write('systemctl','exit 0');
 write('ip',`if [[ $* == 'route get '* ]];then echo "test via 192.0.2.1 dev \${MOCK_SSH_IF:-wan0} src 192.0.2.2";elif [[ $* == 'link show dev wan0' || $* == 'link show dev lan0' ]];then exit 0;elif [[ $* == '-br link' ]];then echo 'wan0 UP; lan0 UP';else exit 1;fi`);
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
 const run=(args=[],extra={})=>spawnSync('bash',[script,'--wan-if','wan0','--customer-if','lan0','--management-cidr','192.0.2.0/24',...args],{encoding:'utf8',env:{...process.env,CUSTOMER_IF:'',WAN_IF:'',MANAGEMENT_CIDR:'',SSH_CONNECTION:'',PATH:path.join(dir,'bin')+':'+process.env.PATH,FIXTURE:dir,MARKER:marker,...extra}});
 return {dir,marker,run};
}
const linux={skip:process.platform!=='linux'};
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
test('GitHub installation rehearsal exports settings and records the exact commit',{skip:process.platform!=='linux'||process.getuid()!==0},t=>{
 const f=fixture(t),r=f.run(['--yes']);assert.equal(r.status,0,r.stderr);const calls=fs.readFileSync(f.marker,'utf8');assert.match(calls,/fetch --depth=1 origin main/);assert.match(calls,/child:wan0:lan0:192.0.2.0\/24:lan/);assert.match(fs.readFileSync(path.join(f.dir,'opt/debian-vendoos/INSTALL-SOURCE'),'utf8'),/commit=0{39}1/);assert.equal(fs.existsSync(path.join(f.dir,'work')),false);
});
test('failed child installation propagates failure and removes its source checkout',{skip:process.platform!=='linux'||process.getuid()!==0},t=>{
 const f=fixture(t),r=f.run(['--yes'],{MOCK_INSTALL_EXIT:'19'});assert.equal(r.status,19,r.stderr);assert.equal(fs.existsSync(path.join(f.dir,'work')),false);assert.equal(fs.existsSync(path.join(f.dir,'opt/debian-vendoos/INSTALL-SOURCE')),false);
});
