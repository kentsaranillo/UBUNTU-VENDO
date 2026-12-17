'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
const subscribers = require('./subscribers');
const changes = require('./network-changes');
const BASE = '/api/integration/v1';
const ADMIN = '/api/admin/integrations';
const SCOPES = {
  'status:read': 'Read gateway status',
  'stations:read': 'Read stations',
  'rates:read': 'Read Wi-Fi rates',
  'sales:read': 'Read sales reports',
  'vouchers:read': 'Read voucher status',
  'vouchers:write': 'Issue vouchers',
  'subscribers:read': 'Read PPPoE/IPoE accounts',
  'subscribers:write': 'Create, edit, activate and suspend PPPoE/IPoE accounts'
};
const DEFAULT_SCOPES = ['status:read', 'stations:read', 'rates:read', 'sales:read'];
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = (status, message) => { throw Object.assign(new Error(message), {status}); };
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
function fields(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Send a JSON object');
  if (Object.keys(body).some(key => !allowed.includes(key))) fail(400, 'Unknown request field');
  return body;
}
function integer(value, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(400, 'Invalid integer');
  return value;
}
function ipv4(value) { return value.split('.').reduce((n, part) => n * 256 + Number(part), 0); }
function allowedNetworks(value = []) {
  if (!Array.isArray(value) || value.length > 16) fail(400, 'Use at most 16 IPv4 addresses or CIDRs');
  return [...new Set(value.map(item => {
    if (typeof item !== 'string') fail(400, 'Invalid IPv4 allowlist');
    const [address, bits, extra] = item.split('/');
    if (!net.isIPv4(address) || extra !== undefined || bits !== undefined && (!/^\d{1,2}$/.test(bits) || Number(bits) > 32)) fail(400, 'Invalid IPv4 address or CIDR');
    return bits === undefined ? address : address + '/' + Number(bits);
  }))];
}
function ipAllowed(peer, networks) {
  const ip = String(peer || '').replace(/^::ffff:/i, '');
  if (!networks.length) return true;
  if (!net.isIPv4(ip)) return false;
  return networks.some(item => {
    const [address, prefix = '32'] = item.split('/'), size = 2 ** (32 - Number(prefix));
    return Math.floor(ipv4(ip) / size) === Math.floor(ipv4(address) / size);
  });
}
function publicKey({token_hash, ...row}) { return row; }
function publicSubscriber(row) {
  const names = ['id','kind','username','mac','label','ip_address','download_kbps','upload_kbps','enabled','expires_at','bytes_in','bytes_out','access_mode','access_reason','created_at','updated_at'];
  return Object.fromEntries(names.map(name => [name, row[name]]));
}
function pagination(url) {
  const limit = Number(url.searchParams.get('limit') || 100), after = Number(url.searchParams.get('after_id') || 0);
  integer(limit, 1, 200); integer(after, 0);
  return {limit, after};
}
async function initialize(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS integration_api_keys (
    id uuid PRIMARY KEY, name text NOT NULL, token_prefix text NOT NULL UNIQUE, token_hash text NOT NULL,
    scopes jsonb NOT NULL, allowed_ips jsonb NOT NULL DEFAULT '[]', expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), created_by bigint NOT NULL,
    revoked_at timestamptz, last_used_at timestamptz
  );
  CREATE TABLE IF NOT EXISTS integration_api_requests (
    key_id uuid NOT NULL REFERENCES integration_api_keys(id), idempotency_key text NOT NULL,
    fingerprint text NOT NULL, response_status integer NOT NULL, response_body jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(key_id,idempotency_key)
  );
  CREATE TABLE IF NOT EXISTS integration_api_limits (
    key_id uuid PRIMARY KEY REFERENCES integration_api_keys(id), window_start timestamptz NOT NULL,
    requests integer NOT NULL
  );`);
}

async function create({db, json, readBody, event, dataDir, version = require('../package.json').version}) {
  await initialize(db);
  const secrets = subscribers.secretStore(dataDir), attempts = new Map();
  const audit = (type, key, details = {}) => event('info', 'integration.' + type, 'Integration ' + type.replaceAll('_', ' '), {key_id:key.id, key_name:key.name, ...details});
  const config = async () => {
    const rows = await db.all("SELECT key,value FROM settings WHERE key IN ('network_subscriber_server','network_customer_if')");
    const values = Object.fromEntries(rows.map(row => [row.key,row.value]));
    return {...subscribers.defaults(), parent_interface:values.network_customer_if || '', ...JSON.parse(values[subscribers.KEY] || '{}')};
  };
  function throttlePeer(req) {
    const peer = req.socket.remoteAddress || '', now = Date.now();
    if (attempts.size > 10000) {
      for (const [ip, row] of attempts) if (row.until < now) attempts.delete(ip);
      if (attempts.size > 10000) fail(429, 'Too many API requests');
    }
    let row = attempts.get(peer);
    if (!row || row.until < now) { row = {until:now + 60000, count:0}; attempts.set(peer,row); }
    if (++row.count > 600) fail(429, 'Too many API requests');
  }
  async function authenticate(req) {
    throttlePeer(req);
    const token = /^Bearer (vdo_[a-f0-9]{12}_[a-f0-9]{64})$/i.exec(String(req.headers.authorization || ''))?.[1];
    if (!token) fail(401, 'A valid integration API key is required');
    const key = await db.get('SELECT * FROM integration_api_keys WHERE token_prefix=$1 AND revoked_at IS NULL AND expires_at>now()', [token.slice(0,16)]);
    if (!key || !crypto.timingSafeEqual(Buffer.from(hash(token), 'hex'), Buffer.from(key.token_hash, 'hex'))) fail(401, 'A valid integration API key is required');
    if (!ipAllowed(req.socket.remoteAddress, key.allowed_ips)) fail(403, 'Source address is outside this key allowlist');
    const limit = await db.get(`INSERT INTO integration_api_limits(key_id,window_start,requests) VALUES($1,now(),1)
      ON CONFLICT(key_id) DO UPDATE SET
      requests=CASE WHEN integration_api_limits.window_start<now()-interval '1 minute' THEN 1 ELSE integration_api_limits.requests+1 END,
      window_start=CASE WHEN integration_api_limits.window_start<now()-interval '1 minute' THEN now() ELSE integration_api_limits.window_start END RETURNING requests`, [key.id]);
    if (limit.requests > 120) fail(429, 'API key limit is 120 requests per minute');
    await db.query("UPDATE integration_api_keys SET last_used_at=now() WHERE id=$1 AND (last_used_at IS NULL OR last_used_at<now()-interval '1 minute')", [key.id]);
    return key;
  }
  function scope(key, value) { if (!key.scopes.includes(value)) fail(403, 'API key requires scope ' + value); }
  async function page(sql, params, url, map = row => row) {
    const {limit,after} = pagination(url), rows = await db.all(sql, [...params,after,limit + 1]);
    const data = rows.slice(0,limit).map(map);
    return {data, next_after_id:rows.length > limit ? data.at(-1).id : null};
  }
  async function mutation(req, key, path, body, work, network = false) {
    const idempotency = String(req.headers['idempotency-key'] || '');
    if (!/^[A-Za-z0-9._:-]{1,96}$/.test(idempotency)) fail(400, 'Send an Idempotency-Key of 1–96 letters, digits, dots, dashes, colons or underscores');
    const fingerprint = hash(req.method + ':' + path + ':' + canonical(body));
    const cached = await db.get('SELECT * FROM integration_api_requests WHERE key_id=$1 AND idempotency_key=$2', [key.id,idempotency]);
    function replay(row) {
      if (row.fingerprint !== fingerprint) fail(409, 'Idempotency-Key was already used for a different request');
      return {status:row.response_status, body:row.response_body, replay:true};
    }
    if (cached) return replay(cached);
    let release;
    if (network) {
      for (let i = 0; i < 8 && !release; i++) { release = await changes.lock(db); if (!release) await new Promise(resolve => setTimeout(resolve,60)); }
      if (!release) fail(409, 'Network apply is busy; retry with the same Idempotency-Key');
    }
    try {
      if (network && await changes.current(db)) fail(409, 'Confirm or roll back the pending network change first');
      return await db.transaction(async () => {
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['integration:' + key.id + ':' + idempotency]);
        const active = await db.get('SELECT id FROM integration_api_keys WHERE id=$1 AND revoked_at IS NULL AND expires_at>now() FOR SHARE', [key.id]);
        if (!active) fail(401, 'API key is expired or revoked');
        const prior = await db.get('SELECT * FROM integration_api_requests WHERE key_id=$1 AND idempotency_key=$2', [key.id,idempotency]);
        if (prior) return replay(prior);
        const result = await work();
        await db.query('INSERT INTO integration_api_requests(key_id,idempotency_key,fingerprint,response_status,response_body) VALUES($1,$2,$3,$4,$5)', [key.id,idempotency,fingerprint,result.status,JSON.stringify(result.body)]);
        return result;
      });
    } finally { if (release) await release(); }
  }
  async function saveSubscriber(body, prior) {
    const c = await config(), a = subscribers.validateAccount(body,c,prior || {});
    if (prior?.radius_only) fail(409, 'Legacy roaming accounts cannot be managed through this API');
    if (!prior || a.username !== prior.username) await require('./subscriber-identity').assertUsername(db,a.username);
    const all = await db.all('SELECT id,username,ip_address FROM subscriber_accounts');
    if (!prior && all.length >= subscribers.ACCOUNT_LIMIT) fail(409, 'Subscriber account limit reached');
    if (all.some(row => row.id !== prior?.id && row.username === a.username)) fail(409, 'Subscriber username or MAC already exists');
    if (!a.ip_address) {
      const used = new Set(all.map(row => row.ip_address));
      for (let n = subscribers.ipnum(c.pool_start); n <= subscribers.ipnum(c.pool_end); n++) {
        if (!used.has(subscribers.numip(n))) { a.ip_address = subscribers.numip(n); break; }
      }
      if (!a.ip_address) fail(409, 'Subscriber address pool is full');
    }
    if (all.some(row => row.id !== prior?.id && row.ip_address === a.ip_address)) fail(409, 'Subscriber address is already assigned');
    const cipher = a.kind === 'ipoe' ? secrets.encrypt(a.username) : a.password ? secrets.encrypt(a.password) : prior.password_cipher;
    const args = [a.kind,a.username,a.mac,a.label,cipher,a.ip_address,a.download_kbps,a.upload_kbps,a.enabled,a.expires_at];
    const row = prior ? await db.get(`UPDATE subscriber_accounts SET kind=$1,username=$2,mac=$3,label=$4,password_cipher=$5,ip_address=$6,
      download_kbps=$7,upload_kbps=$8,enabled=$9,expires_at=$10,payment_access=NULL,
      access_mode=CASE WHEN $9 THEN 'full' ELSE 'blocked' END,access_reason='external-api',updated_at=now() WHERE id=$11 RETURNING *`, [...args,prior.id])
      : await db.get('INSERT INTO subscriber_accounts(kind,username,mac,label,password_cipher,ip_address,download_kbps,upload_kbps,enabled,expires_at,access_reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,\'external-api\') RETURNING *',args);
    if (prior) await db.query('INSERT INTO subscriber_commands(id,username) VALUES($1,$2)',[crypto.randomUUID(),prior.username]);
    return publicSubscriber(row);
  }
  async function admin(req,res,method,path,user) {
    if (!path.startsWith(ADMIN)) return false;
    if (!['owner','admin'].includes(user.role)) { json(res,403,{error:'Owner or Admin access is required'}); return true; }
    if (method === 'GET' && path === ADMIN + '/openapi') { json(res,200,require('./integration-openapi').document()); return true; }
    if (path === ADMIN + '/keys' && method === 'GET') {
      json(res,200,{keys:(await db.all('SELECT * FROM integration_api_keys ORDER BY created_at DESC LIMIT 250')).map(publicKey),scopes:SCOPES,default_scopes:DEFAULT_SCOPES,base_path:BASE}); return true;
    }
    if (path === ADMIN + '/keys' && method === 'POST') {
      const body = fields(await readBody(req), ['name','scopes','allowed_ips','expires_at']);
      if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 80) fail(400, 'Use a key name of 1–80 characters');
      const scopes = body.scopes === undefined ? DEFAULT_SCOPES : body.scopes;
      if (!Array.isArray(scopes) || !scopes.length || scopes.some(s => !Object.hasOwn(SCOPES,s)) || scopes.length !== new Set(scopes).size) fail(400, 'Select valid API permissions');
      const expires = body.expires_at === undefined ? Date.now() + 90*86400000 : Date.parse(body.expires_at);
      if (!Number.isFinite(expires) || expires <= Date.now() || expires > Date.now() + 366*86400000) fail(400, 'Key expiry must be in the next 366 days');
      const ips = allowedNetworks(body.allowed_ips), prefix = 'vdo_' + crypto.randomBytes(6).toString('hex'), token = prefix + '_' + crypto.randomBytes(32).toString('hex');
      const row = await db.transaction(async () => {
        await db.query('SELECT pg_advisory_xact_lock(76192024)');
        if ((await db.get('SELECT count(*) total FROM integration_api_keys WHERE revoked_at IS NULL AND expires_at>now()')).total >= 50) fail(409, 'Revoke an unused key before creating another (50 active keys maximum)');
        const key = await db.get('INSERT INTO integration_api_keys(id,name,token_prefix,token_hash,scopes,allowed_ips,expires_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *', [crypto.randomUUID(),body.name.trim(),prefix,hash(token),JSON.stringify(scopes),JSON.stringify(ips),new Date(expires).toISOString(),user.user_id]);
        await audit('key_created',key,{actor:user.username,scopes}); return key;
      });
      json(res,201,{key:publicKey(row),token}); return true;
    }
    const revoke = path.match(/^\/api\/admin\/integrations\/keys\/([a-f0-9-]{36})$/);
    if (revoke && method === 'DELETE') {
      const key = await db.get('UPDATE integration_api_keys SET revoked_at=coalesce(revoked_at,now()) WHERE id=$1 RETURNING *',[revoke[1]]);
      if (!key) fail(404,'API key not found'); await audit('key_revoked',key,{actor:user.username});
      json(res,200,{key:publicKey(key)}); return true;
    }
    json(res,404,{error:'Integration management endpoint not found'}); return true;
  }
  async function handle(req,res,method,path,url) {
    if (!(path === BASE || path.startsWith(BASE + '/'))) return false;
    res.setHeader('cache-control','no-store');
    res.setHeader('x-content-type-options','nosniff');
    res.setHeader('x-request-id',crypto.randomUUID());
    try {
      const key = await authenticate(req), relative = path.slice(BASE.length);
      const send = result => { if (result.replay) res.setHeader('idempotency-replayed','true'); json(res,result.status,result.body); return true; };
      if (method === 'GET' && relative === '/whoami') { json(res,200,{name:key.name,scopes:key.scopes,expires_at:key.expires_at}); return true; }
      if (method === 'GET' && relative === '/openapi.json') { json(res,200,require('./integration-openapi').document()); return true; }
      if (method === 'GET' && relative === '/status') {
        scope(key,'status:read'); json(res,200,{service:'VendoOS',api_version:'1',version,time:new Date().toISOString()}); return true;
      }
      if (method === 'GET' && relative === '/stations') {
        scope(key,'stations:read'); json(res,200,await page(`SELECT id,name,zone_id,enabled,last_seen_at,firmware_version,
          CASE WHEN last_seen_at::timestamptz>now()-interval '90 seconds' THEN true ELSE false END online
          FROM machines WHERE id>$1 ORDER BY id LIMIT $2`,[],url)); return true;
      }
      if (method === 'GET' && relative === '/rates') {
        scope(key,'rates:read'); json(res,200,await page('SELECT id,name,zone_id,price_centavos,duration_seconds,rate_limit,enabled,expiry_seconds,points FROM rates WHERE id>$1 ORDER BY id LIMIT $2',[],url)); return true;
      }
      if (method === 'GET' && relative === '/sales') {
        scope(key,'sales:read'); json(res,200,await page('SELECT id,machine_id,zone_id,method,amount_centavos,credited_seconds,reference,payment_provider,created_at FROM sales WHERE id>$1 ORDER BY id LIMIT $2',[],url)); return true;
      }
      if (method === 'GET' && relative === '/vouchers') {
        scope(key,'vouchers:read'); json(res,200,await page('SELECT id,code_hint,batch_code,zone_id,duration_seconds,price_centavos,rate_limit,status,expires_at,used_at,created_at FROM vouchers WHERE id>$1 ORDER BY id LIMIT $2',[],url)); return true;
      }
      if (method === 'POST' && relative === '/vouchers') {
        scope(key,'vouchers:write');
        const body = fields(await readBody(req),['rate_id','count','zone_id','valid_days','external_reference']);
        integer(body.rate_id); const count = integer(body.count === undefined ? 1 : body.count,1,100);
        if (body.zone_id !== undefined) integer(body.zone_id);
        if (body.valid_days !== undefined) integer(body.valid_days,1,365);
        if (body.external_reference !== undefined && (typeof body.external_reference !== 'string' || body.external_reference.length > 96)) fail(400,'External reference must be at most 96 characters');
        return send(await mutation(req,key,path,body,async () => {
          const rate = await db.get('SELECT * FROM rates WHERE id=$1 AND enabled=1',[body.rate_id]); if (!rate) fail(404,'Enabled rate not found');
          const zone = body.zone_id === undefined ? rate.zone_id : body.zone_id;
          if (zone !== null && !(await db.get('SELECT id FROM zones WHERE id=$1 AND enabled=1',[zone]))) fail(400,'Enabled customer zone not found');
          if (rate.zone_id !== null && zone !== rate.zone_id) fail(400,'Rate belongs to another zone');
          const batch = 'API-' + crypto.randomBytes(8).toString('hex').toUpperCase(), vouchers = [];
          const expires = body.valid_days === undefined ? null : new Date(Date.now() + body.valid_days*86400000).toISOString();
          for (let i = 0; i < count; i++) {
            const code = crypto.randomBytes(8).toString('hex').toUpperCase();
            const row = await db.get(`INSERT INTO vouchers(code_hash,code_hint,code_value,batch_code,zone_id,duration_seconds,rate_limit,price_centavos,expires_at)
              VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,[hash(code),code.slice(0,4)+'…'+code.slice(-3),code,batch,zone,rate.duration_seconds,rate.rate_limit,rate.price_centavos,expires]);
            vouchers.push({id:row.id,code});
          }
          await audit('vouchers_issued',key,{batch_code:batch,count,rate_id:rate.id,external_reference:body.external_reference || ''});
          return {status:201,body:{batch_code:batch,vouchers,duration_seconds:rate.duration_seconds,price_centavos:rate.price_centavos,expires_at:expires}};
        }));
      }
      if (method === 'GET' && relative === '/subscribers') {
        scope(key,'subscribers:read'); const {limit,after} = pagination(url);
        const rows = await db.all("SELECT * FROM subscriber_accounts WHERE id>$1 AND access_reason<>'deleted' ORDER BY id LIMIT $2",[after,limit+1]);
        const runtime = await db.get('SELECT sampled_at,payload FROM subscriber_runtime WHERE id=1');
        let actual = {state:'waiting',sessions:[]}; try { actual = JSON.parse(runtime?.payload || '{}'); } catch {}
        const stale = !runtime || Date.now()-Date.parse(runtime.sampled_at)>15000;
        json(res,200,{data:rows.slice(0,limit).map(row=>({...publicSubscriber(row),online:stale?null:(actual.sessions||[]).some(s=>s.username===row.username)})),next_after_id:rows.length>limit?rows[limit-1].id:null,runtime:{state:actual.state,stale,sampled_at:runtime?.sampled_at || null}}); return true;
      }
      const account = relative.match(/^\/subscribers(?:\/(\d+))?(?:\/(activate|suspend))?$/);
      if (account && (method === 'POST' && (!account[1] || account[2]) || method === 'PATCH' && account[1] && !account[2])) {
        scope(key,'subscribers:write'); const action = account[2], id = account[1] ? integer(Number(account[1])) : null;
        const body = fields(await readBody(req),action ? ['expires_at','external_reference'] : ['kind','username','mac','label','password','ip_address','download_kbps','upload_kbps','enabled','expires_at','external_reference']);
        if (body.external_reference !== undefined && (typeof body.external_reference !== 'string' || body.external_reference.length>96)) fail(400,'External reference must be at most 96 characters');
        if (Object.hasOwn(body,'expires_at') && body.expires_at !== null && (typeof body.expires_at !== 'string' || !body.expires_at.trim() || !Number.isFinite(Date.parse(body.expires_at)))) fail(400,'Use an ISO expiry timestamp or explicit null');
        return send(await mutation(req,key,path,body,async () => {
          const prior = id ? await db.get("SELECT * FROM subscriber_accounts WHERE id=$1 AND access_reason<>'deleted' FOR UPDATE",[id]) : null;
          if (id && !prior) fail(404,'Subscriber not found');
          const {external_reference,...input} = body;
          if (action) {
            input.enabled = action === 'activate';
            if (action === 'suspend' && Object.hasOwn(input,'expires_at')) fail(400,'Suspension does not change the account expiry');
            const expires = Object.hasOwn(input,'expires_at') ? input.expires_at : prior.expires_at;
            if (action === 'activate' && expires && Date.parse(expires)<=Date.now()) fail(409,'Supply a future expires_at or explicit null to activate an expired account');
          }
          const row = await saveSubscriber(input,prior);
          await audit(action ? 'subscriber_'+action : 'subscriber_saved',key,{account_id:row.id,external_reference:external_reference || ''});
          return {status:id?202:201,body:{account:row,apply_state:'pending',message:'Saved. The subscriber worker applies access and disconnect commands asynchronously.'}};
        },true));
      }
      json(res,404,{error:'Integration endpoint not found'}); return true;
    } catch (error) {
      const status = error.status || (error.code === '23505' ? 409 : ['55P03','57014','53300'].includes(error.code) ? 503 : 500);
      if (status === 429 || status === 503) res.setHeader('retry-after','60');
      json(res,status,{error:status===500?'Integration request failed':error.status?error.message:status===409?'Record already exists':'Service is busy; retry with the same Idempotency-Key'}); return true;
    }
  }
  return {handle,admin};
}
module.exports = {create,initialize,SCOPES,DEFAULT_SCOPES,BASE,canonical,allowedNetworks,ipAllowed};
