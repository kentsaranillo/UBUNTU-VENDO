'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const {createSystemUpdates} = require('../system-updates');
async function fixture(t, extra = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vendo-updates-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  await fs.mkdir(path.join(root, 'requests')); await fs.mkdir(path.join(root, 'status'));
  await fs.writeFile(path.join(root, 'package.json'), '{"version":"0.5.9"}');
  const urls = [], sha = 'a'.repeat(40);
  const instance = createSystemUpdates({root, requests: path.join(root, 'requests'), statuses: path.join(root, 'status'), ready: async () => true, activeCoins: async () => false,
    fetch: async url => { urls.push(url); return {ok: true, text: async () => JSON.stringify(url.includes('git/ref/heads/main') ? {object:{sha}} : {version: '0.5.10'})}; }, ...extra});
  return {root, urls, sha, ...instance};
}
test('status never contacts GitHub; concurrent checks share a pinned, cached release', async t => {
  const f = await fixture(t); assert.equal((await f.status()).latest, null); assert.equal(f.urls.length, 0);
  await Promise.all([f.check(), f.check(), f.check()]); await f.check(); assert.equal(f.urls.length, 2);
  assert.equal(f.urls[0], 'https://api.github.com/repos/kentsaranillo/UBUNTU-VENDO/git/ref/heads/main');
  assert.equal(f.urls[1], `https://raw.githubusercontent.com/kentsaranillo/UBUNTU-VENDO/${f.sha}/package.json`);
});
test('queue contains only checked commit and actor; duplicate click is rejected', async t => {
  const f = await fixture(t); await f.check();
  const results = await Promise.allSettled([f.install(f.sha, 'owner'), f.install(f.sha, 'owner')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const files = await fs.readdir(path.join(f.root, 'requests')); assert.equal(files.length, 1);
  const job = JSON.parse(await fs.readFile(path.join(f.root, 'requests', files[0]), 'utf8'));
  assert.deepEqual(Object.keys(job), ['id', 'commit', 'requested_by']); assert.equal(job.commit, f.sha);
  assert.equal((await f.status()).busy, true);
});
test('active coin insertion, unchecked commit and missing worker cannot queue', async t => {
  const active = await fixture(t, {activeCoins: async () => true}); await active.check();
  await assert.rejects(active.install(active.sha, 'admin'), /Coin insertion/);
  assert.deepEqual(await fs.readdir(path.join(active.root, 'requests')), []);
  const missing = await fixture(t, {ready: async () => false}); await assert.rejects(missing.install(missing.sha, 'admin'), /not installed/);
  const changed = await fixture(t); await assert.rejects(changed.install('b'.repeat(40), 'admin'), /GitHub changed/);
});
test('completed job survives helper restart and installed commit cannot reinstall', async t => {
  const f = await fixture(t); await f.check();
  await fs.writeFile(path.join(f.root, '.release.json'), JSON.stringify({repo: 'kentsaranillo/UBUNTU-VENDO', commit: f.sha}));
  await fs.writeFile(path.join(f.root, 'status/latest.json'), JSON.stringify({id: 'c'.repeat(32), phase: 'complete', progress: 100}));
  const state = await f.status(); assert.equal(state.available, false); assert.equal(state.busy, false); assert.equal(state.job.phase, 'complete');
  await assert.rejects(f.install(f.sha, 'admin'), /already installed/);
});
test('GitHub failures and malformed SHA cannot create an update', async t => {
  const bad = await fixture(t, {fetch: async () => ({ok: true, text: async () => '{"object":{"sha":"../../etc/passwd"}}'})});
  await assert.rejects(bad.check(), /invalid commit/);
  const limited = await fixture(t, {fetch: async () => ({ok: false, status: 403})}); await assert.rejects(limited.check(), /rate limit/);
});
test('only full administrators can write system updates; viewer is read only', () => {
  const fsSync = require('node:fs'), vm = require('node:vm');
  const source = fsSync.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const definition = source.slice(source.indexOf('  function adminCan('), source.indexOf('  const staffRoute ='));
  const context = {normalizedAdminRole: x => x, adminEndpointGroup: () => 'system', FULL_ACCESS_ROLES: new Set(['owner', 'admin']), ROLE_READ_GROUPS: {technician: new Set(['firmware'])}};
  vm.createContext(context); vm.runInContext(definition, context);
  for (const role of ['viewer', 'technician', 'seller', 'collector']) assert.equal(context.adminCan({role}, 'POST', '/api/admin/system/updates/install'), false);
  for (const role of ['owner', 'admin']) assert.equal(context.adminCan({role}, 'POST', '/api/admin/system/updates/install'), true);
});

test('retirement updater archives explicit source safely and refuses runtime paths or active RADIUS dependencies', () => {
  const {execFileSync}=require('node:child_process');
  const script=String.raw`
import importlib.util,sys,types,tempfile,json,shutil,hashlib
from pathlib import Path
from unittest.mock import patch
for name in ('fcntl','grp','pwd'):
    try: __import__(name)
    except ImportError: sys.modules[name]=types.ModuleType(name)
spec=importlib.util.spec_from_file_location('retirement_updater',sys.argv[1])
u=importlib.util.module_from_spec(spec);spec.loader.exec_module(u)
assert 'erp' not in u.ALLOWED and 'integrations' not in u.ALLOWED
assert not any('radius' in n for n in u.UNIT_FILES)
with tempfile.TemporaryDirectory() as temporary:
    root=Path(temporary);stage=root/'stage';stage.mkdir()
    manifest=stage/'deploy/debian/retired-isp-files.json';manifest.parent.mkdir(parents=True)
    actual=Path(sys.argv[1]).parent/'retired-isp-files.json'
    if actual.exists():
        manifest.write_bytes(actual.read_bytes());assert len(u.retirement_manifest(stage))>0
    good=['erp/app.js','tools/isp-billing.js']
    def manifest_paths(paths):
        manifest.write_text(json.dumps(paths));return u.retirement_manifest(stage)
    assert manifest_paths(good)==good
    for bad in ('../server.js','/etc/passwd','server.js','erp/../server.js','erp\\app.js','erp/.env','erp/data/bills.json','erp/customer.key','firmware/main.bin','tools/isp-logs/data/value.json'):
        try: manifest_paths([bad])
        except ValueError: pass
        else: raise AssertionError('Unsafe retirement path accepted')
    try: manifest_paths([good[0],good[0]])
    except ValueError: pass
    else: raise AssertionError('Duplicate retirement path accepted')
    u.APP=root/'app';u.APP.mkdir();backup=root/'backup';backup.mkdir()
    for relative,value in {'erp/app.js':'old app','erp/local-note.txt':'keep local','tools/isp-billing.js':'old billing','data/coins.db':'preserve data','.env':'preserve env','firmware/main.bin':'preserve firmware'}.items():
        p=u.APP/relative;p.parent.mkdir(parents=True,exist_ok=True);p.write_text(value)
    shutil.copytree(u.APP,backup/'source')
    records=u.retire_source(good,backup)
    assert len(records)==2 and not (u.APP/'erp/app.js').exists()
    assert (u.APP/'erp/local-note.txt').read_text()=='keep local'
    for relative in ('data/coins.db','.env','firmware/main.bin'):assert (u.APP/relative).exists()
    assert (backup/'source/erp/app.js').read_text()=='old app'
    saved=json.loads((backup/'retired-files.json').read_text())
    assert saved['files'][0]['sha256']==hashlib.sha256(b'old app').hexdigest()
    # Any mismatched archive stops the complete batch before its first unlink.
    p=u.APP/'erp/a.js';p.write_text('new a');(backup/'source/erp/a.js').write_text('different')
    try:u.retire_source(['erp/a.js'],backup)
    except ValueError:pass
    else:raise AssertionError('Unarchived changes removed')
    assert p.exists()
    with patch.object(Path,'is_symlink',lambda self:self==u.APP/'erp'):
        try:u.regular_source(u.APP,'erp/a.js')
        except ValueError:pass
        else:raise AssertionError('Symlink parent accepted')
    try:u.regular_source(u.APP,'../outside')
    except ValueError:pass
    else:raise AssertionError('Target escaped source root')
    def dependency(config,count):
        def invoke(args,**kwargs):
            assert args[0]=='psql' and not any(x in ' '.join(args).upper() for x in ('UPDATE ','DELETE ','ALTER '))
            sql=args[-1]
            if 'to_regclass' in sql:return b't'
            if 'SELECT value' in sql:return json.dumps(config).encode()
            if 'information_schema' in sql:return b't'
            return str(count).encode()
        return invoke
    u.run=dependency({'radius_auth':False},0);u.radius_dependencies({})
    for config,count in (({'radius_auth':True},0),({'radius_auth':False},1),({'radius_auth':'false'},0)):
        u.run=dependency(config,count)
        try:u.radius_dependencies({})
        except ValueError:pass
        else:raise AssertionError('Active RADIUS dependency ignored')
    calls=[];u.run=lambda args,**kwargs:calls.append(args)
    u.restore_radius({'retired_radius':{'vendo-radius-worker.service':{'enabled':True,'active':True}}})
    assert calls==[['systemctl','enable','vendo-radius-worker.service'],['systemctl','start','vendo-radius-worker.service']]
print('retirement archive, path guards, dependency gate and rollback state passed')
`;
  const output=execFileSync(process.env.PYTHON||(process.platform==='win32'?'python':'python3'),['-c',script,path.join(__dirname,'../deploy/debian/github-update.py')],{encoding:'utf8'});
  assert.match(output,/retirement archive, path guards, dependency gate and rollback state passed/);
});

test('updater verifies Vendo assets and retired 410 routes without re-enabling retired workers',async()=>{
  const source=await fs.readFile(path.join(__dirname,'../deploy/debian/github-update.py'),'utf8');
  assert.doesNotMatch(source,/requires_erp|validate_erp_assets|verify_erp/);
  assert.match(source,/def verify_vendo\(port\)/);
  assert.match(source,/status == 410/);
  assert.ok(source.indexOf('radius_dependencies(env)',source.indexOf('def perform'))<source.indexOf("report(job, 'downloading'"));
  assert.ok(source.indexOf('retire_source(retired, backup)')>source.indexOf('shutil.copytree(APP, backup'));
  assert.match(source,/restore_radius\(job\)/);
  assert.doesNotMatch(source,/enable','--now','vendo-radius-worker/);
});
