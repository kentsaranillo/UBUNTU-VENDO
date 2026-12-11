'use strict';
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
// Drive the router over REST (reliable on a busy box) — withRestClient is a drop-in for the
// binary withClient (same cl.write shape), so every call site below uses REST unchanged.
const { withRestClient: withClient } = require('../lib/routeros');
const { localDateStr } = require('../lib/dates');
const { protect, reveal } = require('../lib/secretbox');

// helpers
function getRouter(id) {
  const r = db.prepare('SELECT * FROM mikrotik_routers WHERE id=?').get(id);
  if (!r) throw Object.assign(new Error('Router not found'), { status: 404 });
  return r;
}
function logSync(router_id, action, target, status, message) {
  db.prepare('INSERT INTO mikrotik_sync_log (router_id,action,target,status,message) VALUES (?,?,?,?,?)').run(router_id,action,target,status,message);
}
function clientProfile(c) {
  // Use plan's mikrotik_profile, fall back to plan name, then 'default'
  const plan = c.plan_id ? db.prepare('SELECT mikrotik_profile, name FROM plans WHERE id=?').get(c.plan_id) : null;
  return (plan && (plan.mikrotik_profile || plan.name)) || 'default';
}
function clientToSecret(c) {
  return { name: c.pppoe_username, password: reveal(c.pppoe_password)||'', service:'pppoe', profile: clientProfile(c), comment: c.name, disabled:c.status!=='active'?'true':'false' };
}

// Router CRUD
const ROUTER_ROLES = new Set(['pppoe','vendo','both']);
const roleOf = v => ROUTER_ROLES.has(String(v)) ? String(v) : 'pppoe';
router.get('/routers',(req,res)=>{
  res.json(db.prepare('SELECT id,name,host,port,username,enabled,last_seen,notes,nonpay_profile,role FROM mikrotik_routers ORDER BY name').all());
});
router.post('/routers',(req,res)=>{
  const {name,host,port,username,password,notes,nonpay_profile,role}=req.body;
  const r=db.prepare('INSERT INTO mikrotik_routers (name,host,port,username,password,notes,nonpay_profile,role) VALUES (?,?,?,?,?,?,?,?)').run(name||'Router',host,port||8728,username||'admin',protect(password||''),notes||'',nonpay_profile||'non-payment',roleOf(role));
  res.json({id:r.lastInsertRowid});
});
router.put('/routers/:id',(req,res)=>{
  const {name,host,port,username,password,enabled,notes,nonpay_profile,role}=req.body;
  // Empty password = keep the existing one (the edit form can't display it)
  const existing = db.prepare('SELECT password FROM mikrotik_routers WHERE id=?').get(req.params.id);
  const pw = (password === undefined || password === null || password === '') ? (existing ? existing.password : '') : protect(password);
  db.prepare('UPDATE mikrotik_routers SET name=?,host=?,port=?,username=?,password=?,enabled=?,notes=?,nonpay_profile=?,role=? WHERE id=?').run(name,host,port,username,pw,enabled?1:0,notes,nonpay_profile||'non-payment',roleOf(role),req.params.id);
  res.json({message:'Updated'});
});
router.delete('/routers/:id',(req,res)=>{
  db.prepare('DELETE FROM mikrotik_routers WHERE id=?').run(req.params.id);
  res.json({message:'Deleted'});
});

// Test connection
router.post('/routers/:id/test', async(req,res)=>{
  const cfg=getRouter(req.params.id);
  try {
    const info=await withClient({host:cfg.host,port:cfg.port,user:cfg.username,password:cfg.password}, async cl=>{
      const identity=await cl.write('/system/identity/print');
      const resource=await cl.write('/system/resource/print');
      return {identity:identity[0]&&identity[0].name, resource:resource[0]};
    });
    db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(cfg.id);
    res.json({ok:true,...info});
  } catch(e){ res.status(502).json({ok:false,error:e.message}); }
});

// Active sessions
router.delete('/routers/:id/sessions', async(req,res)=>{
  const cfg=getRouter(req.params.id);
  try {
    await withClient({host:cfg.host,port:cfg.port,user:cfg.username,password:cfg.password}, async cl=>{
      await cl.write('/ppp/active/remove',{'.id':req.body.id});
    });
    res.json({ok:true});
  } catch(e){ res.status(502).json({error:e.message}); }
});
// Aggregate active PPPoE sessions across ALL routers → set of online usernames
router.get('/online-users', async(req,res)=>{
  const routers = db.prepare('SELECT * FROM mikrotik_routers').all();
  const onlineSet = new Set();
  const details = {};
  await Promise.all(routers.map(async cfg => {
    try {
      const sessions = await withClient(
        {host:cfg.host, port:cfg.port, user:cfg.username, password:cfg.password},
        cl => cl.write('/ppp/active/print')
      );
      sessions.forEach(s => {
        if (s.name) {
          onlineSet.add(s.name);
          details[s.name] = {
            router: cfg.name || cfg.host,
            address: s.address || s['caller-id'] || '',
            uptime: s.uptime || '',
            service: s.service || 'pppoe',
          };
        }
      });
    } catch(_) { /* router unreachable — skip */ }
  }));
  res.json({ online: [...onlineSet], details });
});

// Live monitor — per-client online/offline + live bandwidth (from simple queues).
router.get('/live', async (req, res) => {
  try {
    const cfg = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 AND (role IS NULL OR role != 'vendo') ORDER BY id LIMIT 1").get()
             || db.prepare('SELECT * FROM mikrotik_routers ORDER BY id LIMIT 1').get();
    if (!cfg) return res.json({ router: null, error: 'No MikroTik router configured yet (Router settings).', clients: [], summary: { online: 0, offline: 0, total: 0 } });
    let active = [], queues = [];
    await withClient({ host: cfg.host, port: cfg.port, user: cfg.username, password: cfg.password }, async cl => {
      active = await cl.write('/ppp/active/print').catch(() => []);
      try { queues = await cl.write('/queue/simple/print'); } catch (_) { queues = []; }
    });
    try { db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(cfg.id); } catch (_) {}
    const sess = {};  for (const a of active) if (a.name) sess[String(a.name).toLowerCase()] = a;
    const qr = {};    // live rate (bytes/s) keyed by queue name / pppoe user
    for (const q of queues) {
      const key = String(q.name || q.target || '').toLowerCase().replace('<pppoe-', '').replace('>', '');
      const rate = q.rate || '';
      if (rate) { const [tx, rx] = String(rate).split('/'); qr[key] = { tx: +tx || 0, rx: +rx || 0 }; }
    }
    const clients = db.prepare("SELECT id, name, pppoe_username, status FROM clients WHERE pppoe_username IS NOT NULL AND TRIM(pppoe_username)!=''").all();
    const rows = clients.map(c => {
      const u = String(c.pppoe_username).toLowerCase();
      const s = sess[u], q = qr[u];
      return {
        id: c.id, name: c.name, username: c.pppoe_username, status: c.status,
        online: !!s, address: s ? (s.address || '') : null, uptime: s ? (s.uptime || '') : null,
        caller: s ? (s['caller-id'] || '') : null,
        rx_bps: q ? q.rx * 8 : null, tx_bps: q ? q.tx * 8 : null,   // queue rate bytes/s → bits/s
      };
    });
    rows.sort((a, b) => (b.online - a.online) || String(a.name).localeCompare(String(b.name)));
    const online = rows.filter(r => r.online).length;
    res.json({ router: { id: cfg.id, name: cfg.name, host: cfg.host }, clients: rows,
      summary: { online, offline: rows.length - online, total: rows.length, sessions: active.length } });
  } catch (e) {
    res.json({ error: 'Router unreachable: ' + e.message, clients: [], summary: { online: 0, offline: 0, total: 0 } });
  }
});

// Reconcile: compare each client's BILLING state vs their actual PPPoE secret on
// the router (profile + enabled), and flag drift (due-not-enforced, paid-still-walled,
// profile mismatch, missing secret). Read-only.
router.get('/reconcile', async (req, res) => {
  try {
    const cfg = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 AND (role IS NULL OR role != 'vendo') ORDER BY id LIMIT 1").get()
             || db.prepare('SELECT * FROM mikrotik_routers ORDER BY id LIMIT 1').get();
    if (!cfg) return res.json({ router: null, error: 'No MikroTik router configured yet.', rows: [], summary: {}, total: 0 });
    const npProf = cfg.nonpay_profile || 'non-payment';
    let secrets = [], active = [];
    await withClient({ host: cfg.host, port: cfg.port, user: cfg.username, password: cfg.password }, async cl => {
      secrets = await cl.write('/ppp/secret/print', {}, ['?service=pppoe']).catch(() => []);
      active = await cl.write('/ppp/active/print').catch(() => []);
    });
    try { db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(cfg.id); } catch (_) {}
    const secMap = {}; for (const s of secrets) if (s.name) secMap[String(s.name).toLowerCase()] = { profile: s.profile || '', disabled: s.disabled === 'true' };
    const online = new Set(active.map(a => String(a.name || '').toLowerCase()));

    // Absent setting = 5 days, same as jobEnforce and routes/clients.js (an explicit 0 still means 0).
    let grace = 5; try { const g = db.prepare("SELECT value FROM settings WHERE key='billing_grace_days'").get(); if (g && g.value != null && g.value !== '') { const v = parseInt(g.value, 10); grace = Number.isFinite(v) ? v : 5; } } catch (_) {}
    const cutoff = db.prepare("SELECT date('now','localtime',?) AS d").get('-' + grace + ' days').d;

    const clients = db.prepare(`SELECT c.id, c.name, c.pppoe_username AS user, c.status, c.account_no, c.grace_until, p.mikrotik_profile AS plan_profile,
        (SELECT COUNT(*) FROM invoices i WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
          AND i.amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005 AND i.due_date IS NOT NULL AND i.due_date < ?
          AND (c.grace_until IS NULL OR c.grace_until < date('now','localtime'))) AS overdue_past_grace,
        (SELECT COUNT(*) FROM invoices i WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
          AND i.amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005) AS unpaid
      FROM clients c LEFT JOIN plans p ON p.id=c.plan_id
      WHERE c.pppoe_username IS NOT NULL AND TRIM(c.pppoe_username)!=''`).all(cutoff);

    const summary = { ok: 0, due_not_enforced: 0, paid_still_walled: 0, profile_mismatch: 0, disabled_mismatch: 0, not_on_router: 0 };
    const rows = clients.map(c => {
      const u = String(c.user).toLowerCase();
      const sec = secMap[u];
      const expProfile = c.status === 'non-payment' ? npProf : (c.plan_profile || 'default');
      const expDisabled = !(c.status === 'active' || c.status === 'non-payment');
      let verdict = 'ok', note = '';
      if (!sec) { verdict = 'not_on_router'; note = 'No PPPoE secret found on the router'; }
      else {
        const routerProf = (sec.profile || '').toLowerCase();
        if (c.overdue_past_grace > 0 && c.status === 'active' && routerProf !== npProf.toLowerCase()) { verdict = 'due_not_enforced'; note = 'Past grace but still on full profile — should be walled-garden'; }
        else if (c.unpaid === 0 && c.status === 'non-payment') { verdict = 'paid_still_walled'; note = 'No unpaid invoice but still on non-payment profile — should be restored'; }
        else if (routerProf !== (expProfile || '').toLowerCase()) { verdict = 'profile_mismatch'; note = 'Router: ' + (sec.profile || '(none)') + ' · expected: ' + expProfile; }
        else if (sec.disabled !== expDisabled) { verdict = 'disabled_mismatch'; note = sec.disabled ? 'Disabled on router but should be enabled' : 'Enabled on router but should be disabled'; }
      }
      summary[verdict] = (summary[verdict] || 0) + 1;
      return { id: c.id, name: c.name, account_no: c.account_no, user: c.user, status: c.status, online: online.has(u), grace_until: c.grace_until,
        expected_profile: expProfile, router_profile: sec ? (sec.profile || '(none)') : null, past_grace: c.overdue_past_grace > 0, unpaid: c.unpaid, verdict, note };
    });
    const rank = { due_not_enforced: 0, paid_still_walled: 1, profile_mismatch: 2, disabled_mismatch: 3, not_on_router: 4, ok: 5 };
    rows.sort((a, b) => (rank[a.verdict] - rank[b.verdict]) || String(a.name).localeCompare(String(b.name)));
    res.json({ router: { id: cfg.id, name: cfg.name, host: cfg.host }, grace_days: grace, total: rows.length,
      mismatches: rows.length - summary.ok, summary, rows });
  } catch (e) { res.json({ error: 'Router unreachable: ' + e.message, rows: [], summary: {}, total: 0 }); }
});

router.get('/routers/:id/sessions', async(req,res)=>{
  const cfg=getRouter(req.params.id);
  try {
    const sessions=await withClient({host:cfg.host,port:cfg.port,user:cfg.username,password:cfg.password}, cl=>cl.write('/ppp/active/print'));
    res.json(sessions);
  } catch(e){ res.status(502).json({error:e.message}); }
});

// PPPoE secrets (raw list)
router.get('/routers/:id/secrets', async(req,res)=>{
  const cfg=getRouter(req.params.id);
  try {
    const s=await withClient({host:cfg.host,port:cfg.port,user:cfg.username,password:cfg.password}, cl=>cl.write('/ppp/secret/print',{},['?service=pppoe']));
    res.json(s);
  } catch(e){ res.status(502).json({error:e.message}); }
});

// Sync single client — uses ?service=pppoe (get all) then filters in JS
// NOTE: never use ?name= queries — RouterOS 7 does not respond to them reliably
router.post('/routers/:id/sync-client/:clientId', async(req,res)=>{
  try {
    const cfg=getRouter(req.params.id);
    const client=db.prepare('SELECT * FROM clients WHERE id=?').get(req.params.clientId);
    if(!client) return res.status(404).json({error:'Client not found'});
    if(!client.pppoe_username) return res.status(400).json({error:'Client has no PPPoE username'});
    const action=await withClient({host:cfg.host,port:cfg.port,user:cfg.username,password:cfg.password}, async cl=>{
      const all=await cl.write('/ppp/secret/print',{},['?service=pppoe']);
      const existing=all.find(s=>s.name===client.pppoe_username);
      if(existing){
        await cl.write('/ppp/secret/set',{'.id':existing['.id'],password:reveal(client.pppoe_password)||'',profile:clientProfile(client),comment:client.name,disabled:client.status!=='active'?'true':'false'});
        return 'updated';
      } else {
        await cl.write('/ppp/secret/add',clientToSecret(client));
        return 'created';
      }
    });
    logSync(cfg.id,action,client.pppoe_username,'ok',null);
    db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(cfg.id);
    res.json({ok:true,action,username:client.pppoe_username,name:client.name});
  } catch(e){ res.status(502).json({error:e.message}); }
});

// Sync all clients
router.post('/routers/:id/sync-all', async(req,res)=>{
  const cfg=getRouter(req.params.id);
  const clients=db.prepare("SELECT * FROM clients WHERE pppoe_username IS NOT NULL AND pppoe_username!=''").all();
  const results={created:0,updated:0,errors:[]};
  try {
    await withClient({host:cfg.host,port:cfg.port,user:cfg.username,password:cfg.password}, async cl=>{
      const existingList=await cl.write('/ppp/secret/print',{},['?service=pppoe']);
      const existingMap={};
      for(const s of existingList) existingMap[s.name]=s['.id'];
      for(const c of clients){
        try {
          if(existingMap[c.pppoe_username]){
            await cl.write('/ppp/secret/set',{'.id':existingMap[c.pppoe_username],password:reveal(c.pppoe_password)||'',profile:clientProfile(c),comment:c.name,disabled:c.status!=='active'?'true':'false'});
            logSync(cfg.id,'updated',c.pppoe_username,'ok',null); results.updated++;
          } else {
            await cl.write('/ppp/secret/add',clientToSecret(c));
            logSync(cfg.id,'created',c.pppoe_username,'ok',null); results.created++;
          }
        } catch(e){ logSync(cfg.id,'sync',c.pppoe_username,'error',e.message); results.errors.push({username:c.pppoe_username,error:e.message}); }
      }
    });
    db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(cfg.id);
    res.json({ok:true,...results});
  } catch(e){ res.status(502).json({error:e.message}); }
});

// Enable/disable secret
router.post('/routers/:id/secret/:username/enable', async(req,res)=>{ await _setDisabled(req,res,'false'); });
router.post('/routers/:id/secret/:username/disable', async(req,res)=>{ await _setDisabled(req,res,'true'); });
async function _setDisabled(req,res,disabled){
  const cfg=getRouter(req.params.id);
  const {username}=req.params;
  try {
    await withClient({host:cfg.host,port:cfg.port,user:cfg.username,password:cfg.password}, async cl=>{
      const all=await cl.write('/ppp/secret/print',{},['?service=pppoe']);
      const s=all.find(x=>x.name===username);
      if(!s) throw new Error("Secret '"+username+"' not found on router");
      await cl.write('/ppp/secret/set',{'.id':s['.id'],disabled});
    });
    const action=disabled==='true'?'disabled':'enabled';
    logSync(cfg.id,action,username,'ok',null);
    res.json({ok:true,action,username});
  } catch(e){ res.status(502).json({error:e.message}); }
}

// Remove secret from router
router.delete('/routers/:id/secret/:username', async(req,res)=>{
  const cfg=getRouter(req.params.id);
  const {username}=req.params;
  try {
    await withClient({host:cfg.host,port:cfg.port,user:cfg.username,password:cfg.password}, async cl=>{
      const all=await cl.write('/ppp/secret/print',{},['?service=pppoe']);
      const s=all.find(x=>x.name===username);
      if(!s) throw new Error("Secret '"+username+"' not found");
      await cl.write('/ppp/secret/remove',{'.id':s['.id']});
    });
    logSync(cfg.id,'removed',username,'ok',null);
    res.json({ok:true});
  } catch(e){ res.status(502).json({error:e.message}); }
});

// Import-secrets: router PPPoE list cross-referenced with billing
router.get('/routers/:id/import-secrets', async(req,res)=>{
  const cfg=getRouter(req.params.id);
  try {
    const secrets=await withClient({host:cfg.host,port:cfg.port,user:cfg.username,password:cfg.password}, cl=>cl.write('/ppp/secret/print',{},['?service=pppoe']));
    const rows=secrets.map(s=>{
      const client=db.prepare('SELECT id,name,status FROM clients WHERE pppoe_username=?').get(s.name);
      let billingStatus='unknown';
      if(client){
        const over=db.prepare("SELECT COUNT(*) as c FROM invoices i WHERE client_id=? AND status IN ('unpaid','partial') AND due_date < date('now','localtime') AND amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005").get(client.id).c;
        billingStatus=over>0?'overdue':(client.status==='active'?'ok':client.status);
      }
      return {
        username:s.name, password_set:!!s.password, profile:s.profile||'default',
        comment:s.comment||'', disabled:s.disabled==='true',
        inSystem:!!client,
        clientId:client?client.id:null, clientName:client?client.name:null,
        clientStatus:client?client.status:null, billingStatus,
      };
    });
    db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(cfg.id);
    res.json(rows);
  } catch(e){ res.status(502).json({error:e.message}); }
});

// Import single PPPoE secret as new billing client
router.post('/routers/:id/import-client',async(req,res)=>{
  const {name,pppoe_username,pppoe_password,plan_id,contact,address,email,notes}=req.body;
  if(!pppoe_username) return res.status(400).json({error:'pppoe_username required'});
  try {
    let password = pppoe_password || '';
    if (!password) {
      const cfg = getRouter(req.params.id);
      const secrets = await withClient({host:cfg.host,port:cfg.port,user:cfg.username,password:cfg.password}, cl=>cl.write('/ppp/secret/print',{},['?service=pppoe']));
      const secret = secrets.find(s=>s.name===pppoe_username);
      if(!secret) return res.status(404).json({error:'PPPoE secret not found on router'});
      password = secret.password || '';
    }
    const result=db.prepare("INSERT INTO clients (name,pppoe_username,pppoe_password,plan_id,contact,address,email,status,notes) VALUES (?,?,?,?,?,?,?,'active',?)").run(
      name||pppoe_username, pppoe_username, protect(password), plan_id||null,
      contact||'', address||'', email||'', notes||'Imported from MikroTik'
    );
    logSync(req.params.id,'imported',pppoe_username,'ok','Client: '+(name||pppoe_username));
    res.json({id:result.lastInsertRowid});
  } catch(e){ res.status(400).json({error:e.message}); }
});

// Enforce non-payment
router.post('/routers/:id/enforce-nonpayment', async(req,res)=>{
  const cfg=getRouter(req.params.id);
  const nonPayProfile=req.body.profile||cfg.nonpay_profile||'non-payment';
  let grace=5;
  try { const g=db.prepare("SELECT value FROM settings WHERE key='billing_grace_days'").get(); if(g&&g.value!=null&&g.value!==''){const v=parseInt(g.value,10);grace=Number.isFinite(v)?v:5;} } catch (_) {}
  const cutoff=db.prepare("SELECT date('now','localtime',?) AS d").get('-'+grace+' days').d;
  const overdueClients=db.prepare(`
    SELECT DISTINCT c.id,c.name,c.pppoe_username FROM clients c
    JOIN invoices i ON i.client_id=c.id
    WHERE i.status IN ('unpaid','partial') AND i.due_date < ?
      AND i.amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005
      AND c.pppoe_username IS NOT NULL AND c.pppoe_username!=''
      AND c.status='active'
      AND (c.grace_until IS NULL OR c.grace_until < date('now','localtime'))
  `).all(cutoff);
  if(!overdueClients.length) return res.json({ok:true,changed:0,disconnected:0,errors:[],clients:0});
  const results={changed:0,disconnected:0,errors:[],clients:overdueClients.length};
  try {
    await withClient({host:cfg.host,port:cfg.port,user:cfg.username,password:cfg.password}, async cl=>{
      const sessions=await cl.write('/ppp/active/print');
      const sessionMap=Object.fromEntries(sessions.map(s=>[s.name,s['.id']]));
      const allSecrets=await cl.write('/ppp/secret/print',{},['?service=pppoe']);
      const secretMap=Object.fromEntries(allSecrets.map(s=>[s.name,s['.id']]));
      for(const c of overdueClients){
        try {
          if(secretMap[c.pppoe_username]){ await cl.write('/ppp/secret/set',{'.id':secretMap[c.pppoe_username],profile:nonPayProfile}); results.changed++; }
          if(sessionMap[c.pppoe_username]){ await cl.write('/ppp/active/remove',{'.id':sessionMap[c.pppoe_username]}); results.disconnected++; }
          db.prepare("UPDATE clients SET status='suspended' WHERE id=?").run(c.id);
          logSync(cfg.id,'non-payment',c.pppoe_username,'ok','profile='+nonPayProfile);
        } catch(e){
          results.errors.push({username:c.pppoe_username,error:e.message});
          logSync(cfg.id,'non-payment',c.pppoe_username,'error',e.message);
        }
      }
    });
    db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(cfg.id);
    res.json({ok:true,...results});
  } catch(e){ res.status(502).json({error:e.message}); }
});

// Restore client to default profile
router.post('/routers/:id/restore-client/:clientId', async(req,res)=>{
  const cfg=getRouter(req.params.id);
  const profile=req.body.profile||'default';
  const client=db.prepare('SELECT * FROM clients WHERE id=?').get(req.params.clientId);
  if(!client||!client.pppoe_username) return res.status(404).json({error:'Client not found or no PPPoE username'});
  try {
    await withClient({host:cfg.host,port:cfg.port,user:cfg.username,password:cfg.password}, async cl=>{
      const all=await cl.write('/ppp/secret/print',{},['?service=pppoe']);
      const s=all.find(x=>x.name===client.pppoe_username);
      if(s) await cl.write('/ppp/secret/set',{'.id':s['.id'],profile:clientProfile(client),disabled:'false'});
    });
    db.prepare("UPDATE clients SET status='active' WHERE id=?").run(client.id);
    logSync(cfg.id,'restored',client.pppoe_username,'ok','profile='+profile);
    res.json({ok:true,username:client.pppoe_username});
  } catch(e){ res.status(502).json({error:e.message}); }
});

// Overdue summary
router.get('/overdue-summary',(req,res)=>{
  let grace=5;
  try { const g=db.prepare("SELECT value FROM settings WHERE key='billing_grace_days'").get(); if(g&&g.value!=null&&g.value!==''){const v=parseInt(g.value,10);grace=Number.isFinite(v)?v:5;} } catch (_) {}
  const cutoff=db.prepare("SELECT date('now','localtime',?) AS d").get('-'+grace+' days').d;
  const rows=db.prepare(`
    SELECT DISTINCT c.id,c.name,c.pppoe_username,c.status,
      COUNT(i.id) as overdue_count, SUM(i.amount) as overdue_amount
    FROM clients c JOIN invoices i ON i.client_id=c.id
    WHERE i.status IN ('unpaid','partial') AND i.due_date < ?
      AND i.amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005
      AND c.pppoe_username IS NOT NULL AND c.pppoe_username!=''
      AND (c.grace_until IS NULL OR c.grace_until < date('now','localtime'))
    GROUP BY c.id ORDER BY overdue_amount DESC
  `).all(cutoff);
  res.json(rows);
});

// PPPoE Profiles (for plan import)
router.get('/routers/:id/profiles', async(req,res)=>{
  const cfg=getRouter(req.params.id);
  try {
    const profiles=await withClient({host:cfg.host,port:cfg.port,user:cfg.username,password:cfg.password}, cl=>cl.write('/ppp/profile/print'));
    res.json({ profiles: Array.isArray(profiles) ? profiles : [] });
  } catch(e){ res.status(502).json({error:e.message}); }
});

// Enforce now (manual trigger + background job shared logic)
router.post('/enforce-now', async(req,res)=>{
  const requestedProfile = req.body && req.body.profile;
  let grace = 5;
  try { const g=db.prepare("SELECT value FROM settings WHERE key='billing_grace_days'").get(); if(g&&g.value!=null&&g.value!==''){const v=parseInt(g.value,10);grace=Number.isFinite(v)?v:5;} } catch (_) {}
  const cutoff = db.prepare("SELECT date('now','localtime',?) AS d").get('-'+grace+' days').d;

  // Catch clients that are overdue by due_date OR have unpaid overdue invoices
  const clients = db.prepare(`
    SELECT DISTINCT c.* FROM clients c
    WHERE c.status='active'
      AND c.pppoe_username IS NOT NULL AND c.pppoe_username != ''
      AND (
        (c.next_due_date IS NOT NULL AND c.next_due_date < ?)
        OR EXISTS (
          SELECT 1 FROM invoices i
          WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
            AND i.amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005
            AND i.due_date IS NOT NULL AND i.due_date < ?
        )
      )
      AND EXISTS (SELECT 1 FROM invoices i WHERE i.client_id=c.id AND i.status IN ('unpaid','partial')
        AND i.amount-COALESCE((SELECT SUM(pm.amount) FROM payments pm WHERE pm.invoice_id=i.id),0)>0.005)
      AND (c.grace_until IS NULL OR c.grace_until < date('now','localtime'))
  `).all(cutoff, cutoff);

  const result = { found: clients.length, suspended: 0, already: 0, errors: [], names: [] };
  if (!clients.length) return res.json({ ok: true, ...result, message: 'No overdue clients found' });

  const router = db.prepare("SELECT * FROM mikrotik_routers WHERE enabled=1 AND (role IS NULL OR role != 'vendo') ORDER BY id LIMIT 1").get();
  if (!router) return res.status(400).json({ error: 'No enabled MikroTik router configured' });
  const nonPayProfile = requestedProfile || router.nonpay_profile || 'non-payment';

  try {
    await withClient(
      { host: router.host, port: router.port, user: router.username, password: router.password },
      async cl => {
        const sessions = await cl.write('/ppp/active/print');
        const sessionMap = Object.fromEntries(sessions.map(s => [s.name, s['.id']]));
        const allSecrets = await cl.write('/ppp/secret/print', {}, ['?service=pppoe']);
        const secretMap = Object.fromEntries(allSecrets.map(s => [s.name, s['.id']]));
        for (const c of clients) {
          try {
            if (secretMap[c.pppoe_username]) {
              await cl.write('/ppp/secret/set', { '.id': secretMap[c.pppoe_username], profile: nonPayProfile });
            }
            if (sessionMap[c.pppoe_username]) {
              await cl.write('/ppp/active/remove', { '.id': sessionMap[c.pppoe_username] });
            }
            db.prepare("UPDATE clients SET status='suspended' WHERE id=?").run(c.id);
            logSync(router.id, 'enforce-now', c.pppoe_username, 'ok', 'profile=' + nonPayProfile);
            result.suspended++;
            result.names.push(c.pppoe_username);
            console.log('[Enforce-now] Suspended:', c.pppoe_username);
          } catch(e) {
            result.errors.push(c.pppoe_username + ': ' + e.message);
            logSync(router.id, 'enforce-now', c.pppoe_username, 'error', e.message);
          }
        }
      }
    );
    db.prepare("UPDATE mikrotik_routers SET last_seen=datetime('now','localtime') WHERE id=?").run(router.id);
    res.json(result);
  } catch(e) {
    console.error('[Enforce-now] error:', e.message);
    res.status(502).json({error:e.message});
  }
});

module.exports = router;

