const path=require('node:path');
module.exports=async page=>{
 await page.setViewportSize({width:1440,height:980});
 await page.route('http://vendo.test/**',async route=>{
  const url=route.request().url().split('?')[0],name=url.replace('http://vendo.test/','');
  if(name.startsWith('api/')){
   let data=[];
   if(name.endsWith('/insights'))data={sampled_at:new Date().toISOString(),wans:[],connections:{rows:[]},ipv6:{}};
   else if(name.endsWith('/system/incidents'))data={incidents:[],credits:{checked:0,issues:[],sampled_at:new Date().toISOString()}};
   else if(name.endsWith('/system/operations'))data={worker_ready:true,jobs:[],busy:false,summary:{settings:{daily_bundle:true,weekly_drill:true,include_zerotier:false}}};
   else if(name.endsWith('/changes'))data={changes:[],workers:[]};else if(name.endsWith('/bypass'))data={rules:[],applied:true};else if(name.endsWith('/leases'))data={leases:[]};
   return route.fulfill({contentType:'application/json',body:JSON.stringify(data)});
  }
  const file=path.resolve(__dirname,'../../public')+'/'+(name?name.replace(/^assets\//,''):'admin.html');
  return route.fulfill({path:file}).catch(()=>route.fulfill({status:404,body:''}));
 });
 await page.goto('http://vendo.test/');
 await page.evaluate(()=>{
  admin.token='qa-preview';admin.currentUser={id:1,username:'Admin',role:'owner',modules:Object.keys(titles),can_manage_users:true,write_scopes:['*']};showApp();applyRoleAccess();
  const now=Date.now(),history=Array.from({length:60},(_,i)=>({at:new Date(now-(59-i)*2000).toISOString(),interface:'eno1',sample_valid:true,rx_bps:(60+Math.sin(i*.6)*14+i*.35)*1e6,tx_bps:(15+Math.sin(i*.5)*5)*1e6,cpu_percent:12+Math.sin(i*.4)*4,memory_percent:26+Math.sin(i*.3)*2}));
  const machines=[{id:1,name:'Main station',zone_name:'Main network',online:true,enabled:1,active_users:12,board:'ESP8266',coin_pin:2,enable_pin:15},{id:2,name:'South station',zone_name:'Customer VLAN',online:true,enabled:1,active_users:8,board:'ESP8266',coin_pin:2,enable_pin:15},{id:3,name:'East station',zone_name:'Customer VLAN',online:true,enabled:1,active_users:4,board:'ESP8266',coin_pin:2,enable_pin:15}];
  admin.data={machines,total_machines:3,online_machines:3,active_users:24,sales_today_centavos:248500,cash_waiting_centavos:586000,sales_chart:Array.from({length:14},(_,i)=>({day:'2026-12-'+String(i+1).padStart(2,'0'),total_centavos:100000+(i%5)*22000})),sales:[{created_at:new Date(now).toISOString(),machine_name:'Main station',method:'coin',amount_centavos:1000},{created_at:new Date(now-120000).toISOString(),machine_name:'South station',method:'voucher',amount_centavos:500}],events:[],hardware_usage:{cpu_percent:16,memory_percent:27,disk_percent:42,load_1m:.52},network_usage:{rx_bps:82e6,tx_bps:23e6,interface:'eno1'},usage_history:history,interface_usage:[{interface:'eno1',sample_valid:true,physical:true,rx_bps:82e6,tx_bps:23e6,link_speed_mbps:1000,operstate:'up'}],interface_usage_history:history.map(x=>({timestamp:x.at,interfaces:[x]})),interface_history_for:'eno1',sampled_at:new Date(now).toISOString(),sample_age_ms:250,wan_telemetry:[{interface:'eno1',online:true,rx_bps:82e6,tx_bps:23e6,gateway:'192.168.1.1',link_speed_mbps:1000,probe_ms:18.3,rx_errors:0,tx_errors:0,rx_dropped:0,tx_dropped:0,checks:{cable:true,gateway:true,https:true,dns:true},last_checked:new Date(now).toISOString()}]};
  renderSummary();renderCapacity({online_stations:3,target_active_stations:1000,event_loop_delay_ms:{p95:2.8},database:{pool_waiting:0,pool_total:4},requests:{active:2},server:{memory_used_bytes:96e6}});document.getElementById('currentAdminIdentity').innerHTML='<strong>Admin</strong><small>Owner</small>';document.getElementById('pageTitle').textContent='Overview';
 });

}
