'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),https=require('node:https'),{execFileSync}=require('node:child_process'),{randomUUID,randomBytes,createHash}=require('node:crypto');
const {createProxy}=require('../deploy/debian/genieacs-cwmp-proxy.cjs');
const openssl=process.env.OPENSSL||(process.platform==='win32'&&fs.existsSync('C:/Program Files/Git/usr/bin/openssl.exe')?'C:/Program Files/Git/usr/bin/openssl.exe':'openssl');
const listen=server=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server.address().port));});
function request(port,ca,target,options={}){return new Promise((resolve,reject)=>{const req=https.request({hostname:'127.0.0.1',port,path:target,method:'GET',ca,...options},res=>{const chunks=[];res.on('data',c=>chunks.push(c));res.on('error',reject);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));});req.on('error',reject);req.end(options.body);});}
test('actual HTTPS firmware ingress streams only strict opaque paths to the fixed application upstream',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'firmware-ingress-'));let cwmp,application,proxy;
 try{
  const key=path.join(dir,'key.pem'),cert=path.join(dir,'cert.pem');execFileSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-sha256','-days','1','-keyout',key,'-out',cert,'-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1'],{stdio:'ignore'});const ca=fs.readFileSync(cert),image=randomBytes(3*1024*1024+17),seen=[],cwmpSeen=[],filename=randomUUID()+'-'+randomBytes(32).toString('hex')+'.bin';
  cwmp=http.createServer((req,res)=>{cwmpSeen.push(req.url);res.end('CWMP');});const cwmpPort=await listen(cwmp);
  application=http.createServer((req,res)=>{seen.push({url:req.url,method:req.method,headers:req.headers});res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':image.length});if(req.method==='HEAD')res.end();else res.end(image);});const applicationPort=await listen(application);
  proxy=createProxy({address:'127.0.0.1',port:7548},{key:fs.readFileSync(key),cert:ca},cwmpPort,applicationPort);const port=await listen(proxy);
  const result=await request(port,ca,'/firmware/'+filename,{headers:{authorization:'NEVER-FORWARD',cookie:'NEVER-FORWARD',forwarded:'spoof','x-forwarded-for':'spoof',range:'bytes=0-100'}});assert.equal(result.status,200);assert.equal(result.headers['x-vendo-firmware-delivery'],'1');assert.equal(result.body.length,image.length);assert.equal(createHash('sha256').update(result.body).digest('hex'),createHash('sha256').update(image).digest('hex'));assert.equal(seen[0].url,'/internal/isp-firmware/'+filename);for(const h of ['authorization','cookie','forwarded','x-forwarded-for'])assert.equal(seen[0].headers[h],undefined);assert.equal(seen[0].headers.range,'bytes=0-100');assert.equal(seen[0].headers.host,'127.0.0.1:'+applicationPort);assert.equal(cwmpSeen.length,0);
  const head=await request(port,ca,'/firmware/'+filename,{method:'HEAD'});assert.equal(head.status,200);assert.equal(head.body.length,0);assert.equal(head.headers['content-length'],String(image.length));const before=seen.length;
  for(const target of ['/firmware/../devices/','/firmware/'+filename+'?url=http://evil/','/firmware/'+filename+'/extra','/firmware/'+filename.replace('-', '%2d'),'/firmware/%2e%2e%2fdevices','/firmware//'+filename,'/firmware/not-a-grant','/firmwarex/'+filename])assert.equal((await request(port,ca,target)).status,404,target);
  assert.equal((await request(port,ca,'/firmware/'+filename,{method:'POST'})).status,405);assert.equal((await request(port,ca,'/firmware/'+filename,{method:'GET',headers:{'content-length':'1'},body:'x'})).status,400);assert.equal(seen.length,before);assert.equal(cwmpSeen.length,0);assert.equal((await request(port,ca,'/')).body.toString(),'CWMP');assert.deepEqual(cwmpSeen,['/']);
 }finally{for(const server of [proxy,application,cwmp])if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}fs.rmSync(dir,{recursive:true,force:true});}
});
test('root helper changes only managed files, is idempotent and restores interrupted or failed delivery changes',()=>{
 const script=String.raw`
import importlib.util,json,os,stat,tempfile
from pathlib import Path
from types import SimpleNamespace
source=Path('deploy/debian/sync-genieacs-firmware.py').resolve()
spec=importlib.util.spec_from_file_location('firmware_helper_test',source)
h=importlib.util.module_from_spec(spec);spec.loader.exec_module(h)
with tempfile.TemporaryDirectory(prefix='firmware-helper-') as root:
 base=Path(root);etc=base/'etc';etc.mkdir();ingress=base/'ingress';ingress.mkdir();runtime=base/'runtime';runtime.mkdir();units=base/'units';units.mkdir();installed=base/'installed';installed.mkdir();deployed=base/'deployed';deployed.mkdir()
 h.m.acs.ETC=etc;h.m.acs.MARKER=etc/'installation.json';h.m.acs.MARKER.write_text('{}');h.m.ETC=ingress
 h.SOURCE=deployed/'proxy.cjs';h.PROXY=installed/'proxy.cjs';h.DROPIN=units/'30-vendo-firmware.conf';h.BACKUPS=etc/'firmware-migrations';h.PENDING=h.BACKUPS/'pending.json';h.STATUS=runtime/'status.json'
 h.SOURCE.write_text('// deployed fixture\n');h.PROXY.write_text('// original fixture\n');(ingress/'config.json').write_text(json.dumps({'schema':1,'address':'10.69.0.1','port':7548}))
 # Tests operate only isolated files; production ownership/ancestor checks remain intact.
 h.m.acs.protected=lambda *args,**kwargs:None
 def regular(p,maximum=1048576):
  info=p.lstat()
  if not stat.S_ISREG(info.st_mode) or info.st_size>maximum:raise h.m.acs.InstallError('Unsafe fixture')
  return SimpleNamespace(st_mode=stat.S_IFREG|0o600)
 h.regular=regular;h.mkdir=lambda p:p.mkdir(mode=0o700,exist_ok=True)
 h.m.validate_address=lambda v:v
 h.m.verify_certificate=lambda *args:None
 h.environment=lambda prefix:None
 h.m.health=lambda *args:None
 h.health=lambda *args:None
 calls=[];h.m.acs.run=lambda args,**kwargs:calls.append(args) or ''
 config={'address':'10.69.0.1','port':7548}
 first=h.sync(config);assert first['changed'] and first['state']=='ready';assert h.PROXY.read_bytes()==h.SOURCE.read_bytes();assert 'GENIEACS_FS_URL_PREFIX=https://10.69.0.1:7548/firmware/' in h.DROPIN.read_text();assert ['systemctl','restart',h.CWMP] in calls;assert ['systemctl','restart',h.m.SERVICE] in calls;assert json.loads(h.STATUS.read_text())['state']=='ready';assert not h.PENDING.exists()
 calls.clear();second=h.sync(config);assert not second['changed'];assert not any('restart' in c for c in calls)
 before=h.PROXY.read_bytes();h.SOURCE.write_text('// upgraded fixture\n')
 def broken(*args):raise h.m.acs.InstallError('Injected private health failure')
 h.health=broken
 try:h.sync(config);raise AssertionError('Expected rollback')
 except h.m.acs.InstallError:pass
 assert h.PROXY.read_bytes()==before;assert not h.PENDING.exists();assert json.loads(h.STATUS.read_text())['state']=='unavailable'
 backup=h.snapshot();h.PROXY.write_text('// interrupted replacement\n');h.recover();assert h.PROXY.read_bytes()==before;assert not h.PENDING.exists()
 for bad in ({'address':'10.69.0.1','port':True},{'address':'10.69.0.1','port':7547},{'address':'10.69.0.2','port':7548},{**config,'command':'bad'}):
  try:h.sync(bad);raise AssertionError('Invalid input accepted')
  except h.m.acs.InstallError:pass
 h.DROPIN.write_text('[Service]\nEnvironment=UNMANAGED\n')
 try:h.sync(config);raise AssertionError('Unmanaged override accepted')
 except h.m.acs.InstallError:pass
 print('isolated helper reconciliation and rollback passed')
`;
 const result=execFileSync(process.env.PYTHON||(process.platform==='win32'?'python':'python3'),['-c',script],{cwd:path.resolve(__dirname,'..'),encoding:'utf8'});assert.match(result,/rollback passed/);
});
