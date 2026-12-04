import importlib.util,json,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('remote',Path(__file__).parents[1]/'deploy/debian/remote-access.py')
r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)
class RemoteTest(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.state=Path(self.temp.name)
  p=patch.object(r,'STATE',self.state);p.start();self.addCleanup(p.stop)
  p=patch.object(r,'write',lambda f,v,private=False:f.write_text(json.dumps(v)));p.start();self.addCleanup(p.stop)
 def test_pool_avoids_connected_networks(self):
  with patch.object(r,'run',return_value='[{"dst":"172.30.250.0/24"},{"dst":"default"},{"dst":"10.0.0.0/8"}]'):
   self.assertEqual(str(r.subnet()),'172.30.249.0/24')
 def test_setup_is_idempotent_and_does_not_accept_default_or_dns_routes(self):
  calls=[]
  def api(route,data=None):
   calls.append((route,data))
   return {'address':'0123456789'} if route=='/status' else {'portDeviceName':'ztabcdefgh','status':'OK'}
  with patch.object(r,'api',side_effect=api),patch.object(r,'run',return_value='[]'),patch.object(r,'firewall'),patch.object(r,'transport'):
   first=r.setup();second=r.setup()
  self.assertEqual(first,second)
  joins=[v for p,v in calls if p=='/network/'+first['id'] and v]
  self.assertFalse(joins[0]['allowDefault']);self.assertFalse(joins[0]['allowGlobal']);self.assertFalse(joins[0]['allowDNS'])
  networks=[v for p,v in calls if p=='/controller/network/'+first['id'] and v]
  self.assertTrue(networks[0]['private']);self.assertNotIn('0.0.0.0/0',json.dumps(networks))
 def test_customer_vlans_are_ignored_without_binding_dhcp_wan_addresses(self):
  env=self.state/'env';env.write_text('CUSTOMER_IF=enp2s0f1\nWAN_IF=eno1\n')
  with patch.object(r,'ENV',env),patch.object(r,'ZT',self.state),patch.object(r.os,'chown'),patch.object(r,'api',return_value={}),patch.object(r,'run') as run:
   r.transport();r.transport()
  config=json.loads((self.state/'local.conf').read_text())
  self.assertEqual(config['settings']['interfacePrefixBlacklist'],['enp2s0f1'])
  self.assertNotIn('bind',config['settings']);run.assert_called_once_with(['systemctl','restart','zerotier-one'])
 def test_server_identity_cannot_be_revoked(self):
  (self.state/'network.json').write_text(json.dumps({'id':'0123456789abcdef','node':'0123456789'}))
  with self.assertRaisesRegex(ValueError,'server member'):r.member('revoke','0123456789')
 def test_remote_filter_blocks_forwarding_and_limits_local_services(self):
  with patch.object(r,'run',return_value=''):r.firewall('ztabcdefgh')
  rules=(self.state/'firewall.nft').read_text();self.assertIn('tcp dport { 22, 3080 } accept',rules);self.assertIn('iifname "ztabcdefgh" drop',rules);self.assertIn('oifname "ztabcdefgh" drop',rules)
  with self.assertRaises(ValueError):r.firewall('evil";flush ruleset')
 def test_external_join_does_not_import_routes_or_dns(self):
  with patch.object(r,'run'),patch.object(r,'transport'),patch.object(r,'api') as api:
   r.join_network(' ABCDEF0123456789 ')
  api.assert_called_once_with('/network/abcdef0123456789',{'allowManaged':False,'allowDefault':False,'allowGlobal':False,'allowDNS':False})
  self.assertIn('abcdef0123456789',r.joined_state())
 def test_primary_network_cannot_be_left_or_reconfigured_as_external(self):
  (self.state/'network.json').write_text(json.dumps({'id':'0123456789abcdef'}))
  with self.assertRaisesRegex(ValueError,'automatic'):r.leave_network('0123456789abcdef')
  with patch.object(r,'run'),patch.object(r,'transport'),patch.object(r,'api') as api:r.join_network('0123456789abcdef')
  api.assert_not_called()
 def test_external_addresses_reject_local_overlap_public_and_default_subnets(self):
  network={'portDeviceName':'ztabcdefgh','assignedAddresses':['172.29.10.1/24','fd00::1/64']}
  with patch.object(r,'run',return_value='[{"dst":"default"},{"dst":"172.16.20.0/24","dev":"wan2"},{"dst":"10.0.0.0/8","dev":"customer"}]'):
   self.assertEqual(r.safe_addresses(network),['172.29.10.1/24'])
   for address in ['10.200.0.1/24','172.16.20.9/24','8.8.8.8/24','172.29.10.1/0']:
    network['assignedAddresses']=[address]
    with self.assertRaises(ValueError):r.safe_addresses(network)
 def test_revoked_network_loses_previously_applied_addresses(self):
  record={'addresses':['172.29.10.1/24']}
  with patch.object(r,'run') as run:addresses,error=r.external_network({'status':'ACCESS_DENIED','portDeviceName':'ztabcdefgh'},record)
  run.assert_called_once_with(['ip','address','del','172.29.10.1/24','dev','ztabcdefgh']);self.assertEqual(addresses,[]);self.assertIsNone(error)
 def test_multiple_networks_share_the_server_only_firewall(self):
  with patch.object(r,'run',return_value=''):r.firewall(['ztabcdefgh','ztijklmnop'])
  rules=(self.state/'firewall.nft').read_text();self.assertIn('iifname { "ztabcdefgh", "ztijklmnop" } drop',rules);self.assertIn('oifname { "ztabcdefgh", "ztijklmnop" } drop',rules)
if __name__=='__main__':unittest.main()
