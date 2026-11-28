CREATE TABLE zones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  subnet TEXT NOT NULL,
  gateway TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, vlan_id INTEGER, parent_if TEXT NOT NULL DEFAULT '', dhcp_start TEXT NOT NULL DEFAULT '', dhcp_end TEXT NOT NULL DEFAULT '', netmask TEXT NOT NULL DEFAULT '255.255.255.0', managed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT '', default_machine_id INTEGER, description TEXT NOT NULL DEFAULT '');
CREATE TABLE machines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hardware_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  zone_id INTEGER NOT NULL REFERENCES zones(id),
  token_hash TEXT NOT NULL,
  coin_pin INTEGER NOT NULL DEFAULT 2,
  enable_pin INTEGER NOT NULL DEFAULT 15,
  config_version INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_seen_at TEXT,
  ip_address TEXT,
  firmware_version TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, location TEXT NOT NULL DEFAULT '', board TEXT NOT NULL DEFAULT 'ESP8266', device_type TEXT NOT NULL DEFAULT 'coin', latitude REAL, longitude REAL, cash_on_hand_centavos INTEGER NOT NULL DEFAULT 0, lifetime_coin_centavos INTEGER NOT NULL DEFAULT 0, last_coin_at TEXT, last_status_json TEXT NOT NULL DEFAULT '{}');
CREATE TABLE rates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  zone_id INTEGER REFERENCES zones(id),
  name TEXT NOT NULL,
  price_centavos INTEGER NOT NULL CHECK(price_centavos > 0),
  duration_seconds INTEGER NOT NULL CHECK(duration_seconds > 0),
  rate_limit TEXT NOT NULL DEFAULT '5M/5M',
  pausable INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, expiry_seconds INTEGER NOT NULL DEFAULT 86400, pause_limit INTEGER NOT NULL DEFAULT 0, points INTEGER NOT NULL DEFAULT 0, is_default INTEGER NOT NULL DEFAULT 1);
CREATE TABLE coin_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  public_token_hash TEXT NOT NULL,
  machine_id INTEGER NOT NULL REFERENCES machines(id),
  zone_id INTEGER NOT NULL REFERENCES zones(id),
  client_mac TEXT NOT NULL,
  amount_centavos INTEGER NOT NULL DEFAULT 0,
  credited_seconds INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','completed','cancelled','expired')),
  lease_expires_at TEXT NOT NULL,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, client_ip TEXT);
CREATE UNIQUE INDEX one_open_coin_session_per_machine
ON coin_sessions(machine_id) WHERE status='open';
CREATE TABLE coin_pulses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  machine_id INTEGER NOT NULL REFERENCES machines(id),
  session_id INTEGER NOT NULL REFERENCES coin_sessions(id),
  pulse_id TEXT NOT NULL,
  value_centavos INTEGER NOT NULL CHECK(value_centavos > 0),
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(machine_id, pulse_id)
);
CREATE TABLE access_entitlements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  zone_id INTEGER NOT NULL REFERENCES zones(id),
  client_mac TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','expired','blocked')),
  expires_at TEXT,
  remaining_seconds INTEGER NOT NULL DEFAULT 0,
  rate_limit TEXT NOT NULL DEFAULT '5M/5M',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, ip_address TEXT, first_seen_at TEXT, last_seen_at TEXT, bytes_in INTEGER NOT NULL DEFAULT 0, bytes_out INTEGER NOT NULL DEFAULT 0, last_machine_id INTEGER, auto_reconnect INTEGER NOT NULL DEFAULT 0, identity_id INTEGER,
  UNIQUE(zone_id, client_mac)
);
CREATE TABLE sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  machine_id INTEGER REFERENCES machines(id),
  zone_id INTEGER NOT NULL REFERENCES zones(id),
  client_mac TEXT NOT NULL,
  method TEXT NOT NULL CHECK(method IN ('coin','voucher','manual')),
  amount_centavos INTEGER NOT NULL DEFAULT 0,
  credited_seconds INTEGER NOT NULL,
  session_id INTEGER UNIQUE REFERENCES coin_sessions(id),
  reference TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, payment_provider TEXT NOT NULL DEFAULT '');
CREATE TABLE vouchers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  code_hint TEXT NOT NULL,
  batch_code TEXT NOT NULL,
  seller_code TEXT,
  zone_id INTEGER REFERENCES zones(id),
  duration_seconds INTEGER NOT NULL,
  rate_limit TEXT NOT NULL DEFAULT '5M/5M',
  status TEXT NOT NULL DEFAULT 'unused' CHECK(status IN ('unused','used','disabled')),
  expires_at TEXT,
  used_by_mac TEXT,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, code_value TEXT, price_centavos INTEGER NOT NULL DEFAULT 0);
CREATE INDEX vouchers_batch ON vouchers(batch_code, status);
CREATE INDEX sales_created ON sales(created_at);
CREATE INDEX access_status ON access_entitlements(status, expires_at);
CREATE TABLE admin_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE admin_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER REFERENCES admin_users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE hardware_commands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  machine_id INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  command TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','acked','failed')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  delivered_at TEXT,
  acked_at TEXT
);
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL,
  type TEXT NOT NULL,
  message TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE sellers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  contact TEXT,
  location TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE machine_rates (
  machine_id INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  rate_id INTEGER NOT NULL REFERENCES rates(id) ON DELETE CASCADE,
  PRIMARY KEY(machine_id, rate_id)
);
CREATE TABLE collections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  machine_id INTEGER NOT NULL REFERENCES machines(id),
  system_amount_centavos INTEGER NOT NULL,
  actual_amount_centavos INTEGER NOT NULL,
  variance_centavos INTEGER NOT NULL,
  collector TEXT,
  notes TEXT,
  period_started_at TEXT,
  collected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE firmware_releases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version TEXT NOT NULL,
  board TEXT NOT NULL,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, signature TEXT NOT NULL DEFAULT '',
  UNIQUE(version, board)
);
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE device_identities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  zone_id INTEGER NOT NULL REFERENCES zones(id),
  last_mac TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX collections_machine ON collections(machine_id, collected_at);
CREATE INDEX vouchers_seller ON vouchers(seller_code, status);
CREATE TABLE firmware_rollouts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  release_id INTEGER NOT NULL REFERENCES firmware_releases(id),
  strategy TEXT NOT NULL DEFAULT 'canary',
  status TEXT NOT NULL DEFAULT 'canary',
  target_machine_ids_json TEXT NOT NULL DEFAULT '[]',
  canary_machine_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  promoted_at TEXT,
  completed_at TEXT,
  error TEXT
);
CREATE TABLE device_mac_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  identity_id INTEGER NOT NULL REFERENCES device_identities(id) ON DELETE CASCADE,
  zone_id INTEGER NOT NULL REFERENCES zones(id),
  mac TEXT NOT NULL,
  first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(identity_id, zone_id, mac)
);
CREATE INDEX device_mac_history_identity ON device_mac_history(identity_id,last_seen_at);
CREATE INDEX zones_vlan_lookup ON zones(enabled,managed,vlan_id);
CREATE INDEX machines_zone_enabled ON machines(zone_id,enabled,last_seen_at);
CREATE INDEX rates_zone_lookup ON rates(zone_id,enabled,is_default,sort_order,price_centavos);
CREATE INDEX coin_sessions_status_expiry ON coin_sessions(status,lease_expires_at);
CREATE INDEX coin_pulses_session ON coin_pulses(session_id,id);
CREATE INDEX access_identity_updated ON access_entitlements(identity_id,updated_at);
CREATE INDEX hardware_commands_machine_status ON hardware_commands(machine_id,status,id);
CREATE INDEX firmware_rollouts_status ON firmware_rollouts(status,release_id,id);
CREATE INDEX admin_sessions_expiry ON admin_sessions(expires_at);
CREATE INDEX sales_machine_created ON sales(machine_id,created_at);
CREATE INDEX vouchers_status_expiry ON vouchers(status,expires_at);
CREATE TABLE checkout_orders (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  zone_id INTEGER NOT NULL REFERENCES zones(id),
  client_mac TEXT NOT NULL,
  identity_id INTEGER REFERENCES device_identities(id),
  rate_id INTEGER REFERENCES rates(id),
  rate_name TEXT NOT NULL,
  amount_centavos INTEGER NOT NULL,
  duration_seconds INTEGER NOT NULL,
  rate_limit TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'creating' CHECK(status IN ('creating','pending','paid','fulfilled','cancelled','failed','expired')),
  checkout_session_id TEXT UNIQUE,
  payment_id TEXT,
  voucher_id INTEGER REFERENCES vouchers(id),
  voucher_code TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL
);
CREATE TABLE payment_webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  processed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE payment_gateway_config (
  id INTEGER PRIMARY KEY CHECK(id=1),
  secret_key_cipher TEXT NOT NULL,
  webhook_secret_cipher TEXT NOT NULL,
  return_base_url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX checkout_orders_customer_status ON checkout_orders(zone_id,client_mac,status,created_at);
CREATE INDEX checkout_orders_created ON checkout_orders(created_at,status);
CREATE TABLE ad_campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  headline TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  image_url TEXT NOT NULL DEFAULT '',
  target_url TEXT NOT NULL DEFAULT '',
  sponsor TEXT NOT NULL DEFAULT '',
  zone_id INTEGER REFERENCES zones(id),
  starts_at TEXT,
  ends_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  impressions INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ad_campaign_active ON ad_campaigns(enabled,starts_at,ends_at,zone_id);
CREATE TABLE loyalty_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  identity_id INTEGER NOT NULL REFERENCES device_identities(id) ON DELETE CASCADE,
  points INTEGER NOT NULL,
  reason TEXT NOT NULL,
  reference TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX loyalty_identity_created ON loyalty_ledger(identity_id,created_at);
CREATE TABLE staff_access (
    user_id INTEGER PRIMARY KEY REFERENCES admin_users(id) ON DELETE CASCADE,
    seller_code TEXT UNIQUE, machine_ids TEXT NOT NULL DEFAULT '[]');
CREATE TABLE staff_requests (
    user_id INTEGER NOT NULL, request_key TEXT NOT NULL, operation TEXT NOT NULL,
    response_json TEXT NOT NULL, PRIMARY KEY(user_id,request_key));
CREATE TABLE staff_voucher_sales (
    voucher_id INTEGER UNIQUE REFERENCES vouchers(id) ON DELETE SET NULL, user_id INTEGER NOT NULL,
    amount_centavos INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE staff_collection_owners (
    collection_id INTEGER PRIMARY KEY REFERENCES collections(id) ON DELETE CASCADE, user_id INTEGER NOT NULL);
