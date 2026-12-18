'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {conflicts,quality,parseConnections,customerDiagnosis}=require('../tools/network-insights'),{plan}=require('../tools/network-plan'),{buildRules,markFor}=require('../tools/sticky-wan'),{difference,redact}=require('../tools/network-changes');
const zone={id:1,name:'Market',subnet:'10.20.0.0/24',gateway:'10.20.0.1',dhcp_start:'10.20.0.20',dhcp_end:'10.20.0.200',enabled:1,managed:1,parent_if:'lan0',vlan_id:200};

test('role preflight rejects secondary WANs and WAN VLAN parents assigned as customer ports',()=>{
 const before={settings:{network_wan_if:'wan0',network_customer_if:'lan0',multi_wan_enabled:'1',multi_wan_config:JSON.stringify([{interface:'wan0',enabled:true},{interface:'wan1',enabled:true}])},zones:[]};
 assert.equal(plan(before,'/api/admin/network/settings',{network_customer_if:'wan1'}).valid,false);
 assert.equal(plan({...before,settings:{...before.settings,multi_wan_enabled:'0'}},'/api/admin/network/settings',{network_customer_if:'wan1'}).valid,true);
 const tagged={...before,settings:{...before.settings,multi_wan_config:JSON.stringify([{interface:'wan1.100',enabled:true}]),'network_interface_config:wan1.100':JSON.stringify({mode:'dhcp',parent_interface:'wan1',vlan_id:100})}};
 assert.equal(plan(tagged,'/api/admin/network/settings',{network_customer_if:'wan1'}).valid,false);
 assert.equal(plan({...before,settings:{...before.settings,multi_wan_config:JSON.stringify([{interface:'wan1',enabled:false}])}},'/api/admin/network/settings',{network_customer_if:'wan1'}).valid,true);
});

test('telemetry timestamps must be present, valid, recent and not significantly in the future',()=>{
 const {fresh}=require('../tools/network-freshness'),now=Date.now();
 for(const value of [null,undefined,'','invalid',new Date(now-45001),new Date(now+60000)])assert.equal(fresh(value,45000,now),false,String(value));
 for(const value of [new Date(now),new Date(now-45000).toISOString(),new Date(now+5000)])assert.equal(fresh(value,45000,now),true,String(value));
});

test('telemetry fallback uses observation time rather than the recovery heartbeat',async()=>{
 const {createNetworkApi}=require('../tools/network-api'),previous=process.env.NETWORK_TELEMETRY_FILE;process.env.NETWORK_TELEMETRY_FILE='-';
 let row;try{
  const api=createNetworkApi({db:{query:async()=>({rows:row?[row]:[]})}}),now=new Date().toISOString();
  for(const sampled_at of [undefined,'invalid',new Date(Date.now()-90000).toISOString(),new Date(Date.now()+60000).toISOString()]){
   row={sampled_at:now,payload:JSON.stringify({sampled_at,wans:[]})};assert.equal((await api.telemetry()).stale,true);
  }
  row={sampled_at:now,payload:JSON.stringify({sampled_at:now,wans:[]})};assert.equal((await api.telemetry()).stale,false);
  row={sampled_at:now,payload:'broken'};assert.equal((await api.telemetry()).stale,true);
 }finally{if(previous===undefined)delete process.env.NETWORK_TELEMETRY_FILE;else process.env.NETWORK_TELEMETRY_FILE=previous;}
});

test('maintenance rejects a stale alternate WAN even when the monitor heartbeat is fresh',async()=>{
 const {createNetworkApi}=require('../tools/network-api'),previous=process.env.NETWORK_TELEMETRY_FILE;process.env.NETWORK_TELEMETRY_FILE='-';
 let stale=true,writes=0,response;try{
  const values={multi_wan_enabled:'1',multi_wan_mode:'sticky',multi_wan_config:JSON.stringify([{interface:'wan0',enabled:true},{interface:'wan1',enabled:true}])};
  const api=createNetworkApi({db:{query:async()=>({rows:[{sampled_at:new Date(),payload:JSON.stringify({sampled_at:new Date().toISOString(),wans:[{interface:'wan1',online:true,stale}]})}]}),prepare:()=>({run:async()=>{writes++;}})},settingsMap:async()=>values,readBody:async()=>({interface:'wan0',drain:true}),json:(_r,status,body)=>{response={status,body};}});
  await api.handle({}, {},'POST','/api/admin/network/maintenance',null,{username:'qa'});assert.equal(response.status,409);assert.equal(writes,0);
  stale=false;await api.handle({}, {},'POST','/api/admin/network/maintenance',null,{username:'qa'});assert.equal(response.status,200);assert.equal(writes,1);
 }finally{if(previous===undefined)delete process.env.NETWORK_TELEMETRY_FILE;else process.env.NETWORK_TELEMETRY_FILE=previous;}
});
test('conflicts detect WAN/VLAN overlap, duplicate VLAN and gateway inside DHCP pool',()=>{const findings=conflicts({settings:{network_customer_if:'lan0','network_interface_config:wan0':JSON.stringify({mode:'static',address:'10.20.0.2/24',gateway:'10.20.0.254'})},zones:[zone,{...zone,id:2,name:'Duplicate',gateway:'10.20.0.25'}]});for(const code of ['subnet_overlap','duplicate_vlan','dhcp_pool'])assert.ok(findings.some(f=>f.code===code),code);});
test('preflight distinguishes existing warnings from new overlapping subnets',()=>{const before={settings:{network_customer_if:'lan0'},zones:[zone]},result=plan(before,'/api/admin/network/interfaces/wan0/config',{mode:'static',address:'10.20.0.2/24',gateway:'10.20.0.254'});assert.equal(result.valid,false);assert.ok(result.introduced.some(f=>f.code==='subnet_overlap'));});
test('drain preserves existing WAN marks and routes but excludes it from new-flow buckets',()=>{const active={interface:'wan1',gateway:'192.168.1.1',weight:1},drain={interface:'wan2',gateway:'192.168.2.1',weight:2},rules=buildRules([active],['lan0'],[],'sticky',[drain]);assert.ok(rules.includes('ct mark != { '+markFor('wan1')+', '+markFor('wan2')+' }'));const assignment=rules.split('\n').find(s=>s.includes('ct mark 0 ct mark set'));assert.ok(assignment.includes(String(markFor('wan1'))));assert.ok(!assignment.includes(String(markFor('wan2'))));});
test('quality separates loss and jitter from hard offline state',()=>{const data=[{ping_ok:true,rtt_ms:10,online:true},{ping_ok:false,rtt_ms:null,online:true},{ping_ok:true,rtt_ms:50,online:true}];assert.equal(quality(data).packet_loss_percent,33);assert.equal(quality(data).jitter_ms,40);assert.equal(quality(data).condition,'degraded');assert.equal(quality([...data,{online:false,ping_ok:false}]).condition,'offline');});

test('successful ICMP without an RTT is not packet loss when a separate web check fails',()=>{
 const samples=[{ping_ok:true,rtt_ms:18,online:true},{ping_ok:true,rtt_ms:null,online:true},{ping_ok:true,rtt_ms:20,online:true}];
 const q=quality(samples);assert.equal(q.packet_loss_percent,0);assert.equal(q.latency_ms,19);assert.equal(q.jitter_ms,2);assert.equal(q.condition,'healthy');
 assert.equal(quality([...samples,{ping_ok:false,rtt_ms:null,online:true}]).packet_loss_percent,25);
 assert.equal(quality([{ping_ok:true,rtt_ms:null,online:true}]).latency_ms,null);
});

test('a pending protocol confirmation and older DNS diagnostics cannot create false warnings',()=>{
 const {protocolCondition}=require('../tools/network-insights'),failedDns=[{ok:false},{ok:false}];
 assert.equal(protocolCondition('healthy',{online:true,pending_failure:true,checks:{https:false,dns:false}},failedDns),'healthy');
 assert.equal(protocolCondition('healthy',{online:true,checks:{https:true,dns:true}},failedDns),'healthy');
 assert.equal(protocolCondition('degraded',{online:true,pending_failure:true,checks:{https:false,dns:false}},failedDns),'degraded','Real ICMP quality warnings remain');
 assert.equal(protocolCondition('healthy',{online:true,checks:{https:false,dns:true}}),'degraded');assert.equal(protocolCondition('offline',{online:false,checks:{https:false,dns:false}}),'offline');
 assert.equal(protocolCondition('healthy',{online:true,checks:{}},failedDns),'degraded','Legacy measurements still have a diagnostic fallback');
});
test('connection view reads original tuples and identifies owned WAN marks',()=>{const rows=parseConnections('ipv4 2 tcp 6 30 ESTABLISHED src=10.20.0.20 dst=1.1.1.1 sport=40000 dport=443 src=1.1.1.1 dst=192.168.1.2 sport=443 dport=40000 mark='+markFor('wan1'),[{interface:'wan1'}]);assert.equal(rows[0].source,'10.20.0.20');assert.equal(rows[0].wan,'wan1');assert.equal(rows[0].destination_port,443);});
test('customer diagnosis identifies blocked and expired access without modifying balances',()=>{assert.match(customerDiagnosis({lease:{},access:{status:'blocked'}}).reasons.join(),/blocked/);assert.match(customerDiagnosis({lease:{},access:{status:'active',expires_at:'2020-01-01'}}).reasons.join(),/expired/);});
test('history never exposes PPPoE passwords or usernames',()=>{const b={settings:{'network_interface_secret:wan0':'old'},zones:[]},a={settings:{'network_interface_secret:wan0':'new','network_interface_config:wan0':JSON.stringify({pppoe_username:'private-user',pppoe_password:'private-password'})},zones:[]};const serialized=JSON.stringify(difference(b,a));for(const secret of ['private-user','private-password','"old"','"new"'])assert.ok(!serialized.includes(secret));assert.equal(redact('password','x'),'[redacted]');});
test('single VLAN enrollment previews update an existing network rather than inventing a duplicate',()=>{const before={settings:{network_customer_if:'lan0'},zones:[{...zone,code:'vlan-200'}]},result=plan(before,'/api/admin/stations/enroll',{vlan_id:200,parent_if:'lan0',zone_name:'Updated Market'});assert.equal(result.valid,true);assert.equal(result.next.zones.length,1);assert.equal(result.next.zones[0].id,zone.id);assert.equal(result.next.zones[0].name,'Updated Market 200');});
test('IPv6 enforcement is limited to customer interfaces and precedes established-flow acceptance',()=>{const {customerIpv6Rules}=require('../tools/network-policy'),rules=customerIpv6Rules(['lan0','lan0.200']);assert.match(rules,/priority -10/);assert.match(rules,/iifname @customers meta nfproto ipv6 counter drop/);assert.match(rules,/oifname @customers meta nfproto ipv6 counter drop/);assert.doesNotMatch(rules,/wan0|ztabcdef/);assert.throws(()=>customerIpv6Rules(['lan0"; flush ruleset']),/Invalid/);});
test('customer static gateway is not a WAN source, but a real upstream configuration still conflicts',()=>{const base={id:1,name:'Native',enabled:1,managed:0,subnet:'10.0.0.0/24',gateway:'10.0.0.1'},settings={network_wan_if:'wan0',network_customer_if:'lan0','network_interface_config:lan0':JSON.stringify({mode:'static',address:'10.0.0.1/24',gateway:''})};assert.equal(conflicts({settings,zones:[base]}).length,0);for(const config of [{mode:'dhcp'},{mode:'static',address:'10.0.0.1/24',gateway:'10.0.0.254'}])assert.ok(conflicts({settings:{...settings,'network_interface_config:lan0':JSON.stringify(config)},zones:[base]}).some(f=>f.code==='interface_role'));assert.ok(conflicts({settings:{...settings,network_wan_if:'lan0'},zones:[base]}).some(f=>f.code==='interface_role'));});
test('customer network guard disables upstream discovery and reconfigures only the dedicated customer port',()=>{const {customerProfile,reconcileCustomer}=require('../tools/customer-network'),files=new Map(),calls=[],file='/run/systemd/network/05-vendoos-customer.network',fs={readFileSync:p=>{if(!files.has(p))throw Error('missing');return files.get(p);},mkdirSync:()=>{},writeFileSync:(p,v)=>files.set(p,v),renameSync:(a,b)=>{files.set(b,files.get(a));files.delete(a);}},run=(cmd,args)=>{calls.push([cmd,args]);return args[0]==='status'?'Network File: '+file:'';};reconcileCustomer({fs,run,name:'lan0',gateway:'10.0.0.1',prefix:24,wans:['wan0','wan1'],file});const text=files.get(file);for(const setting of ['Name=lan0','DHCP=no','IPv6AcceptRA=no','Address=10.0.0.1/24','KeepConfiguration=static'])assert.ok(text.includes(setting));assert.deepEqual(calls.filter(c=>c[1][0]==='reconfigure'),[['/usr/bin/networkctl',['reconfigure','lan0']]]);calls.length=0;reconcileCustomer({fs,run,name:'lan0',gateway:'10.0.0.1',prefix:24,wans:['wan0','wan1'],file});assert.equal(calls.some(c=>c[1][0]==='reconfigure'),false);assert.throws(()=>reconcileCustomer({fs,run,name:'wan0',gateway:'10.0.0.1',prefix:24,wans:['wan0']}),/active WAN/);assert.throws(()=>customerProfile('lan0\n[Network]','10.0.0.1',24),/Invalid/);});
