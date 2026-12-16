'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {netplanYaml,resolveWans,pppInterfaceName,routeDefault}=require('../tools/wan-sources');
test('WAN probes survive access-worker acknowledgements but reject real setting changes',()=>{
 const {settingsSignature}=require('../tools/wan-sources');
 const before={multi_wan_enabled:'1',multi_wan_config:'[{"interface":"wan0"}]',customer_bypass_applied:'{"applied_at":"2026-12-16T14:00:00Z"}'};
 const acknowledged={customer_bypass_applied:'{"applied_at":"2026-12-16T14:00:20Z"}',multi_wan_config:before.multi_wan_config,multi_wan_enabled:'1'};
 assert.equal(settingsSignature(before),settingsSignature(acknowledged));
 assert.notEqual(settingsSignature(before),settingsSignature({...acknowledged,multi_wan_enabled:'0'}));
 assert.notEqual(settingsSignature(before),settingsSignature({...acknowledged,multi_wan_config:'[{"interface":"wan1"}]'}));
 assert.notEqual(settingsSignature(before),settingsSignature({...acknowledged,'network_interface_config:wan0':'{"mode":"static"}'}));
});
test('VLAN transports can use DHCP, static and PPPoE without configuring parent addressing',()=>{
 const yaml=netplanYaml([{interface:'wan0.100',parent_interface:'wan0',vlan_id:100,mode:'dhcp',cost:120},{interface:'wan0.200',parent_interface:'wan0',vlan_id:200,mode:'static',address:'198.51.100.2/24',gateway:'198.51.100.1',dns:['1.1.1.1']},{interface:'wan0.300',parent_interface:'wan0',vlan_id:300,mode:'pppoe'}]);
 assert.match(yaml,/ethernets:\n    wan0:\n      optional: true\n  vlans:/);assert.match(yaml,/id: 100\n      link: wan0\n      optional: true\n      dhcp4: true/);assert.match(yaml,/via: 198.51.100.1/);assert.match(yaml,/wan0.300:[\s\S]*dhcp4: false/);assert.ok(!yaml.includes('password'));
});
test('existing untagged DHCP netplan remains byte compatible',()=>{
 assert.equal(netplanYaml([{interface:'wan0',mode:'dhcp',cost:100,dns:[]}]),'network:\n  version: 2\n  renderer: networkd\n  ethernets:\n    wan0:\n      optional: true\n      dhcp4: true\n      dhcp6: false\n      dhcp4-overrides:\n        route-metric: 100\n');
});
test('DHCP gateway renewal is discovered every sync, not stored as a WAN address',()=>{
 let gateway='192.0.2.1';const run=()=>JSON.stringify([{gateway,protocol:'dhcp'}]);const rows=[{interface:'wan0',gateway_auto:true}];
 assert.equal(resolveWans(rows,{},run)[0].gateway,gateway);assert.equal(resolveWans([{interface:'wan0',gateway:'192.0.2.99'}],{'network_interface_config:wan0':'{"mode":"dhcp"}'},run)[0].gateway,gateway);gateway='192.0.2.254';assert.equal(resolveWans(rows,{},run)[0].gateway,gateway);
 assert.equal(resolveWans(rows,{},()=> '[]')[0].unresolved,true);
 const manual=resolveWans([{interface:'wan0',gateway:'198.51.100.1'}],{},()=>{throw Error('must not override manual gateway')})[0];assert.equal(manual.gateway,'198.51.100.1');
});
test('PPPoE on VLAN uses stable logical PPP interface and device-only routes',()=>{
 const values={'network_interface_config:wan0.300':JSON.stringify({mode:'pppoe',vlan_id:300,parent_interface:'wan0'})};
 const wan=resolveWans([{interface:'wan0.300'}],values,()=> '[]')[0];assert.equal(wan.interface,pppInterfaceName('wan0.300'));assert.equal(wan.source_interface,'wan0.300');assert.equal(wan.point_to_point,true);assert.equal(wan.unresolved,false);assert.deepEqual(routeDefault(wan),['dev',wan.interface]);
 assert.deepEqual(routeDefault({interface:'wan0',gateway:'198.51.100.1'}),['via','198.51.100.1','dev','wan0','onlink']);
});
test('managed ECMP gateway is not mistaken for a DHCP lease gateway',()=>{
 const wan=resolveWans([{interface:'wan0',gateway_auto:true}],{},()=>JSON.stringify([{gateway:'192.0.2.9',protocol:186},{gateway:'192.0.2.1',protocol:'dhcp'}]))[0];assert.equal(wan.gateway,'192.0.2.1');
});

test('automatic gateway discovery ignores named and numeric owned routes after lease loss',()=>{
 for(const protocol of [186,'186','bgp']){
  const rows=[{gateway:'192.0.2.9',protocol}];
  const wan=resolveWans([{interface:'wan0',gateway_auto:true}],{},()=>JSON.stringify(rows))[0];
  assert.equal(wan.gateway,'');assert.equal(wan.unresolved,true);
  rows.push({gateway:'192.0.2.254',protocol:'dhcp'});
  assert.equal(resolveWans([{interface:'wan0',gateway_auto:true}],{},()=>JSON.stringify(rows))[0].gateway,'192.0.2.254');
 }
});
