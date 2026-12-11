'use strict';
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

// DB_PATH env override lets tests run against a throwaway database
const DB_FILE = process.env.DB_PATH || path.join(__dirname, 'billing.db');
const _db = new DatabaseSync(DB_FILE);

const db = {
  exec(sql) { return _db.exec(sql); },
  pragma(stmt) { _db.exec('PRAGMA ' + stmt); },
  prepare(sql) {
    const s = _db.prepare(sql);
    // node:sqlite (DatabaseSync) throws on `undefined` bound parameters, whereas
    // the app was written for better-sqlite3 semantics where undefined -> NULL.
    // Coerce here so any handler that binds a possibly-undefined field is safe.
    // (Objects are passed through untouched so named-parameter binding still works.)
    const fix = args => args.map(v => v === undefined ? null : v);
    return {
      run(...args) {
        const r = s.run(...fix(args));
        return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) };
      },
      get(...args)  { return s.get(...fix(args)); },
      all(...args)  { return s.all(...fix(args)); },
    };
  },
  transaction(fn) {
    return (...args) => {
      _db.exec('BEGIN');
      try {
        const result = fn(...args);
        _db.exec('COMMIT');
        return result;
      } catch (e) {
        try { _db.exec('ROLLBACK'); } catch (_) {}
        throw e;
      }
    };
  },
};

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
// ── Performance tuning (safe with WAL) ───────────────────────────────────────
// synchronous=NORMAL: durable under WAL, far fewer fsyncs → much faster writes.
// larger page cache + memory-mapped I/O + in-RAM temp store → faster reads/sorts.
// busy_timeout: wait instead of instantly failing when the DB is briefly locked.
try { db.pragma('synchronous = NORMAL'); } catch (_) {}
try { db.pragma('busy_timeout = 5000'); } catch (_) {}
try { db.pragma('cache_size = -20000'); } catch (_) {}      // ~20 MB page cache
try { db.pragma('temp_store = MEMORY'); } catch (_) {}
try { db.pragma('mmap_size = 268435456'); } catch (_) {}    // 256 MB memory-mapped reads
try { db.pragma('wal_autocheckpoint = 800'); } catch (_) {} // keep the WAL from bloating

db.exec(`
  CREATE TABLE IF NOT EXISTS plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    speed_down INTEGER NOT NULL,
    speed_up INTEGER NOT NULL,
    price REAL NOT NULL,
    billing_cycle TEXT DEFAULT 'monthly',
    description TEXT,
    mikrotik_profile TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS clients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    address TEXT,
    contact TEXT,
    email TEXT,
    pppoe_username TEXT UNIQUE,
    pppoe_password TEXT,
    plan_id INTEGER REFERENCES plans(id),
    status TEXT DEFAULT 'active',
    balance REAL DEFAULT 0,
    install_date TEXT,
    due_day INTEGER,
    next_due_date TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER REFERENCES clients(id) ON DELETE CASCADE,
    amount REAL NOT NULL,
    status TEXT DEFAULT 'unpaid',
    due_date TEXT,
    issue_date TEXT DEFAULT (date('now','localtime')),
    paid_date TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id INTEGER REFERENCES invoices(id),
    client_id INTEGER REFERENCES clients(id),
    amount REAL NOT NULL,
    method TEXT DEFAULT 'cash',
    reference TEXT,
    date TEXT DEFAULT (date('now','localtime')),
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS inventory_categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT,
    notes TEXT
  );

  CREATE TABLE IF NOT EXISTS inventory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category_id INTEGER REFERENCES inventory_categories(id),
    sku TEXT UNIQUE,
    unit TEXT,
    quantity INTEGER DEFAULT 0,
    unit_cost REAL DEFAULT 0,
    reorder_level INTEGER DEFAULT 5,
    supplier TEXT,
    barcode TEXT,
    serial_no TEXT,
    location TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS inventory_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER REFERENCES inventory(id),
    type TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    unit_cost REAL,
    reference TEXT,
    date TEXT DEFAULT (date('now','localtime')),
    movement_type TEXT,
    client_id INTEGER REFERENCES clients(id),
    serial_no TEXT,
    supplier TEXT,
    po_number TEXT,
    conducted_by TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    notes TEXT,
    balance REAL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS journal_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL,
    description TEXT,
    reference TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS journal_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id INTEGER REFERENCES journal_entries(id) ON DELETE CASCADE,
    account_id INTEGER REFERENCES accounts(id),
    debit REAL DEFAULT 0,
    credit REAL DEFAULT 0,
    notes TEXT
  );

  CREATE TABLE IF NOT EXISTS expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT,
    description TEXT,
    amount REAL NOT NULL,
    account_id INTEGER REFERENCES accounts(id),
    date TEXT DEFAULT (date('now','localtime')),
    reference TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS vendo_machines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    location TEXT,
    address TEXT,
    coin_value REAL DEFAULT 1,
    status TEXT DEFAULT 'active',
    gps_lat REAL,
    gps_lng REAL,
    group_name TEXT,
    partner_name TEXT,
    partner_share_pct REAL DEFAULT 0,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS vendo_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    machine_id INTEGER REFERENCES vendo_machines(id),
    start_time TEXT,
    end_time TEXT,
    coins_in REAL DEFAULT 0,
    payout REAL DEFAULT 0,
    sbu TEXT,
    cashier_name TEXT,
    expenses REAL DEFAULT 0,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS vendo_payouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    machine_id INTEGER REFERENCES vendo_machines(id),
    amount REAL NOT NULL,
    date TEXT DEFAULT (date('now','localtime')),
    collected_by TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER REFERENCES clients(id),
    subject TEXT NOT NULL,
    description TEXT,
    type TEXT DEFAULT 'support',
    priority TEXT DEFAULT 'normal',
    status TEXT DEFAULT 'open',
    assigned_to TEXT,
    notes TEXT,
    resolved_at TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS ticket_updates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER REFERENCES tickets(id) ON DELETE CASCADE,
    message TEXT,
    author TEXT DEFAULT 'Staff',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS mikrotik_routers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER DEFAULT 8728,
    username TEXT DEFAULT 'admin',
    password TEXT DEFAULT '',
    enabled INTEGER DEFAULT 1,
    last_seen TEXT,
    nonpay_profile TEXT DEFAULT 'non-payment',
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );


  CREATE TABLE IF NOT EXISTS employees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    position TEXT,
    department TEXT,
    employment_type TEXT DEFAULT 'regular',
    pay_frequency TEXT DEFAULT 'semi-monthly',
    basic_salary REAL NOT NULL DEFAULT 0,
    sss_no TEXT, philhealth_no TEXT, pagibig_no TEXT, tin TEXT,
    hire_date TEXT, status TEXT DEFAULT 'active', notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS payroll_periods (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,
    pay_date TEXT,
    status TEXT DEFAULT 'draft',
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS payroll_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    period_id INTEGER REFERENCES payroll_periods(id) ON DELETE CASCADE,
    employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,
    basic_pay REAL DEFAULT 0,
    days_worked REAL DEFAULT 0,
    days_absent REAL DEFAULT 0,
    ot_hours REAL DEFAULT 0,
    ot_amount REAL DEFAULT 0,
    transport_allowance REAL DEFAULT 0,
    meal_allowance REAL DEFAULT 0,
    other_allowance REAL DEFAULT 0,
    gross_pay REAL DEFAULT 0,
    sss_employee REAL DEFAULT 0,
    philhealth_employee REAL DEFAULT 0,
    pagibig_employee REAL DEFAULT 0,
    withholding_tax REAL DEFAULT 0,
    sss_employer REAL DEFAULT 0,
    philhealth_employer REAL DEFAULT 0,
    pagibig_employer REAL DEFAULT 0,
    sss_ec REAL DEFAULT 0,
    sss_loan REAL DEFAULT 0,
    pagibig_loan REAL DEFAULT 0,
    other_deductions REAL DEFAULT 0,
    absent_deduction REAL DEFAULT 0,
    total_deductions REAL DEFAULT 0,
    net_pay REAL DEFAULT 0,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS mikrotik_sync_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    router_id INTEGER REFERENCES mikrotik_routers(id) ON DELETE CASCADE,
    action TEXT,
    target TEXT,
    status TEXT DEFAULT 'ok',
    message TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
`);

// Migrations (safe for existing DBs)
try { db.exec("ALTER TABLE plans ADD COLUMN mikrotik_profile TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE clients ADD COLUMN due_day INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE clients ADD COLUMN next_due_date TEXT"); } catch (_) {}
// Per-client monthly amount override — when set, billing uses this instead of the
// plan's price (lets clients on the same MikroTik profile keep different rates).
try { db.exec("ALTER TABLE clients ADD COLUMN monthly_amount REAL"); } catch (_) {}
// Stable account number — assigned once on creation (prefix + running id), never
// changes, independent of the mobile number. Replaces the old mobile-derived ACC.
try { db.exec("ALTER TABLE clients ADD COLUMN account_no TEXT"); } catch (_) {}
// Customer-portal access code (password). Random per client, not guessable — the
// account number alone is not enough to log in.
try { db.exec("ALTER TABLE clients ADD COLUMN portal_pin TEXT"); } catch (_) {}
// Portal access is ON by default for every client (login works off the account number / phone
// with no admin setup). This flag exists so a specific customer CAN be switched off — set to 0
// to deny that client the portal. The login honours it; the Users → Customer Portal screen
// toggles it. Default 1 so nobody's access changes on migration.
try { db.exec("ALTER TABLE clients ADD COLUMN portal_access INTEGER DEFAULT 1"); } catch (_) {}
try { db.exec("UPDATE clients SET portal_access=1 WHERE portal_access IS NULL"); } catch (_) {}
// Last time the client's PPPoE session was seen ONLINE (stamped by the presence
// job). Used to auto-create repair tickets when a client is offline > threshold.
try { db.exec("ALTER TABLE clients ADD COLUMN last_online TEXT"); } catch (_) {}
// Complimentary / free-internet account: never invoiced, never walled for
// non-payment, no payment reminders. Stays active + monitored like any client.
try { db.exec("ALTER TABLE clients ADD COLUMN is_free INTEGER DEFAULT 0"); } catch (_) {}
try { db.exec("ALTER TABLE mikrotik_routers ADD COLUMN nonpay_profile TEXT DEFAULT 'non-payment'"); } catch (_) {}

// ── Indexes on hot columns (idempotent; each guarded so a missing table/column
//    never blocks startup). Big win as the ledger / logs grow over time. ─────────
// Exposed as db.optimize() and called from server.js AFTER every route file has
// created its tables, so indexes on those tables (sms_log, audit_log, etc.) apply.
db.optimize = function () {
  const idx = s => { try { db.exec(s); } catch (_) {} };
  idx("CREATE INDEX IF NOT EXISTS ix_clients_pppoe   ON clients(pppoe_username)");
  idx("CREATE INDEX IF NOT EXISTS ix_clients_status  ON clients(status)");
  idx("CREATE INDEX IF NOT EXISTS ix_clients_acct    ON clients(account_no)");
  idx("CREATE INDEX IF NOT EXISTS ix_invoices_client ON invoices(client_id)");
  idx("CREATE INDEX IF NOT EXISTS ix_invoices_status ON invoices(status)");
  idx("CREATE INDEX IF NOT EXISTS ix_invoices_due    ON invoices(due_date)");
  idx("CREATE INDEX IF NOT EXISTS ix_payments_inv    ON payments(invoice_id)");
  idx("CREATE INDEX IF NOT EXISTS ix_payments_client ON payments(client_id)");
  idx("CREATE INDEX IF NOT EXISTS ix_payments_date   ON payments(date)");
  idx("CREATE INDEX IF NOT EXISTS ix_tickets_client  ON tickets(client_id)");
  idx("CREATE INDEX IF NOT EXISTS ix_tickets_status  ON tickets(status)");
  idx("CREATE INDEX IF NOT EXISTS ix_ticketupd_tid   ON ticket_updates(ticket_id)");
  idx("CREATE INDEX IF NOT EXISTS ix_audit_ts        ON audit_log(timestamp)");
  idx("CREATE INDEX IF NOT EXISTS ix_sms_number      ON sms_log(number)");
  idx("CREATE INDEX IF NOT EXISTS ix_sms_type        ON sms_log(type)");
  idx("CREATE INDEX IF NOT EXISTS ix_sms_created     ON sms_log(created_at)");
  idx("CREATE INDEX IF NOT EXISTS ix_smsout_status   ON sms_outbox(status)");
  idx("CREATE INDEX IF NOT EXISTS ix_gwtx_invoice    ON gateway_transactions(invoice_id)");
  idx("CREATE INDEX IF NOT EXISTS ix_journal_date    ON journal_entries(date)");
  idx("CREATE INDEX IF NOT EXISTS ix_bio_punch       ON biometric_punches(pin, punch_time)");
  idx("CREATE INDEX IF NOT EXISTS ix_emp_location    ON employee_locations(employee_id, created_at)");
  // Refresh the query planner's stats so it actually uses the new indexes.
  try { db.exec('ANALYZE'); } catch (_) {}
};
try { db.exec("ALTER TABLE inventory ADD COLUMN unit TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE inventory ADD COLUMN supplier TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE inventory ADD COLUMN barcode TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE inventory ADD COLUMN serial_no TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE inventory ADD COLUMN location TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE inventory ADD COLUMN sku TEXT"); } catch (_) {}
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_sku ON inventory(sku) WHERE sku IS NOT NULL"); } catch (_) {}
try { db.exec("ALTER TABLE inventory_transactions ADD COLUMN date TEXT DEFAULT (date('now','localtime'))"); } catch (_) {}
try { db.exec("ALTER TABLE inventory_categories ADD COLUMN notes TEXT"); } catch (_) {}

/* Item classification. The category (a free-text label) never carried accounting meaning:
 *   consumable — consumed on a job. Should hit expense when issued, NOT sit as stock.
 *   stock      — held for resale. Asset until sold, then COGS. This is today's behaviour
 *                for every item, which is why the default backfill is 'stock': the migration
 *                must not silently change how anything is already treated.
 *   capex      — a capital asset. Must never be expensed; it belongs in fixed_assets and
 *                depreciates over its useful life.
 * Only 'capex' currently drives a posting (it creates the fixed_assets row). 'consumable'
 * cannot expense on issue until an Inventory asset account exists to credit — see
 * routes/inventory.js. */
try { db.exec("ALTER TABLE inventory ADD COLUMN item_type TEXT DEFAULT 'stock'"); } catch (_) {}
try { db.exec("UPDATE inventory SET item_type='stock' WHERE item_type IS NULL OR item_type=''"); } catch (_) {}
// The fixed_assets row an inventory item was capitalized into — so a second purchase of the
// same item cannot silently create a second asset, and so the two records can be reconciled.
try { db.exec("ALTER TABLE inventory_transactions ADD COLUMN fixed_asset_id INTEGER"); } catch (_) {}

/* ── Stock takes (physical count / reconciliation) ─────────────────────────────
 * `system_qty` is SNAPSHOTTED when the count opens, not read when it is posted.
 * A count started Monday and posted Wednesday must not swallow Tuesday's issues into
 * its variance — that would silently erase a real movement and call it a counting error.
 * The snapshot is the whole point of the table.
 *
 * Posting writes ordinary dated `count` movements referenced to the take. It never edits a
 * quantity silently: the movement log has to explain every number it shows.
 */
try {
  db.exec(`CREATE TABLE IF NOT EXISTS stock_takes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    scope TEXT,                                  -- 'on_hand' | 'category:<id>' | 'all'
    status TEXT NOT NULL DEFAULT 'open',         -- 'open' | 'posted' | 'cancelled'
    started_at TEXT DEFAULT (datetime('now','localtime')),
    started_by TEXT,
    posted_at TEXT,
    posted_by TEXT,
    notes TEXT
  )`);
} catch (_) {}
try {
  db.exec(`CREATE TABLE IF NOT EXISTS stock_take_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    take_id INTEGER NOT NULL REFERENCES stock_takes(id),
    item_id INTEGER NOT NULL REFERENCES inventory(id),
    system_qty REAL NOT NULL,                    -- snapshot at open
    unit_cost REAL NOT NULL DEFAULT 0,           -- snapshot at open, for variance value
    counted_qty REAL,                            -- NULL = not counted yet
    counted_by TEXT,
    counted_at TEXT,
    notes TEXT,
    UNIQUE(take_id, item_id)
  )`);
} catch (_) {}

// Inventory flow migrations
try { db.exec("ALTER TABLE inventory_transactions ADD COLUMN movement_type TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE inventory_transactions ADD COLUMN client_id INTEGER REFERENCES clients(id)"); } catch (_) {}
try { db.exec("ALTER TABLE inventory_transactions ADD COLUMN serial_no TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE inventory_transactions ADD COLUMN supplier TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE inventory_transactions ADD COLUMN po_number TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE inventory_transactions ADD COLUMN conducted_by TEXT"); } catch (_) {}

// Deployments: items currently issued to clients
try { db.exec(`
  CREATE TABLE IF NOT EXISTS inventory_deployments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER NOT NULL REFERENCES inventory(id),
    client_id INTEGER REFERENCES clients(id),
    serial_no TEXT,
    quantity INTEGER DEFAULT 1,
    issued_date TEXT DEFAULT (date('now','localtime')),
    returned_date TEXT,
    disposed_date TEXT,
    status TEXT DEFAULT 'issued',
    issued_to_type TEXT DEFAULT 'client',
    vendo_machine_id INTEGER,
    technician_id INTEGER,
    issued_to_name TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )
`); } catch (_) {}

// inventory_deployments: add issued_to_type, vendo_machine_id, technician_id, issued_to_name
try { db.exec("ALTER TABLE inventory_deployments ADD COLUMN issued_to_type TEXT DEFAULT 'client'"); } catch (_) {}
try { db.exec("ALTER TABLE inventory_deployments ADD COLUMN vendo_machine_id INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE inventory_deployments ADD COLUMN technician_id INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE inventory_deployments ADD COLUMN issued_to_name TEXT"); } catch (_) {}

// ticket_updates: rename legacy columns by adding new ones
try { db.exec("ALTER TABLE ticket_updates ADD COLUMN message TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE ticket_updates ADD COLUMN author TEXT DEFAULT 'Staff'"); } catch (_) {}

// Attendance table
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS attendance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      time_in TEXT,
      time_out TEXT,
      hours_worked REAL DEFAULT 0,
      status TEXT DEFAULT 'present',
      leave_type TEXT,
      overtime_hours REAL DEFAULT 0,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE(employee_id, date)
    )
  `);
} catch (_) {}

// Vendo machine new fields
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN address TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN gps_lat REAL"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN gps_lng REAL"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN group_name TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN partner_name TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN partner_share_pct REAL DEFAULT 0"); } catch (_) {}
// Machine-level fixed electricity fee — auto-deducted from the machine's period
// gross BEFORE the partner % split. Replaces the earlier per-collection electric.
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN electric_fee REAL DEFAULT 0"); } catch (_) {}
// Permanent partner/machine attribute: does this partner get free WiFi vouchers?
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN voucher_enabled INTEGER DEFAULT 0"); } catch (_) {}
// Links a Vendo-module machine to its Network-Monitor device (network_devices.mac) so the
// business layer (sales/shares/payouts) and the live monitoring layer share one identity.
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN mac TEXT"); } catch (_) {}
// Stable local link used by the Monitoring/Kitifi register import. MAC and name remain fallback
// identities, but one monitored device may belong to only one Vendo register row.
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN network_device_id INTEGER"); } catch (_) {}
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS ux_vendo_network_device ON vendo_machines(network_device_id) WHERE network_device_id IS NOT NULL"); } catch (_) {}
// 1 = GPS is an approximate area/group centroid (not the machine's real location) — fix at coin-out.
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN gps_approx INTEGER DEFAULT 0"); } catch (_) {}
// Vendo seller/partner mobile — for SMS notifications (collection receipts, offline alerts).
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN partner_contact TEXT"); } catch (_) {}
// Per-machine hardware cost override for ROI/payback (falls back to the vendo_unit_cost setting).
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN unit_cost REAL"); } catch (_) {}
// Kitifi's raw counter (relayed by the monitor's sync) — used ONLY for system-vs-actual
// variance at collection time; never trusted as an earnings figure (it never resets).
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN kitifi_counter REAL"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN counter_seen_at TEXT"); } catch (_) {}
// Reconciliation stored per logged collection: counter at log time, expected (counter delta
// since the previous log), variance = actual coins_in − expected.
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN sys_reading REAL"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN sys_expected REAL"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN sys_variance REAL"); } catch (_) {}
// Kitifi reconciliation evidence.  Approval posts the physical collection first, then attempts
// Kitifi's coins-out reset.  These fields keep the pre-reset system amount and the independently
// verified reset result without making the accounting transaction depend on a LAN service.
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN system_sales_source TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN kitifi_reset_status TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN kitifi_reset_at TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN kitifi_reset_error TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN kitifi_reset_before REAL"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN kitifi_reset_after REAL"); } catch (_) {}
// Field-collection extras from the employee portal: the collector's GPS fix (updates the
// machine's real location on approval — replacing centroid guesses) + fresh seller contact.
try { db.exec("ALTER TABLE vendo_sales_pending ADD COLUMN gps_lat REAL"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sales_pending ADD COLUMN gps_lng REAL"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sales_pending ADD COLUMN partner_contact TEXT"); } catch (_) {}

/* Per-collection partner compensation.
 *
 * The partner hosting a machine is paid EITHER an electric-fee deduction (cash, taken off the
 * top before the % split) OR free vouchers (in-kind) — never both. Which one applied is a fact
 * about THAT collection, not about the machine forever, so it is recorded per collection.
 *
 * electric_fee is stored on the SESSION as well. Every report recomputes the partner share by
 * joining vendo_machines and reading the machine's CURRENT electric_fee — so without a stored
 * per-session value, a collector's entry would be silently discarded at approval and every
 * report would quietly use the machine default instead. NULL means "use the machine's fee",
 * which keeps every historical row computing exactly as it does today.
 *
 * partner_comp: 'electric' (fee deducted) | 'voucher' (free vouchers instead, fee = 0)
 */
try { db.exec("ALTER TABLE vendo_sales_pending ADD COLUMN electric_fee REAL"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sales_pending ADD COLUMN partner_comp TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sales_pending ADD COLUMN voucher_note TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN electric_fee REAL"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN partner_comp TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN voucher_note TEXT"); } catch (_) {}

// Vendo coins-out logs (who opened machine + photo)
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS vendo_coinout_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id INTEGER NOT NULL REFERENCES vendo_machines(id) ON DELETE CASCADE,
      opened_by TEXT NOT NULL,
      opened_at TEXT DEFAULT (datetime('now','localtime')),
      coins_collected REAL DEFAULT 0,
      photo_data TEXT,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
} catch (_) {}

// Vendo groups (for grouping machines)
try {
  db.exec(`CREATE TABLE IF NOT EXISTS vendo_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
} catch (_) {}

// ── Piso-WiFi hotspot layer (SCRAPPED — see CLAUDE.md "Vendo") ───────────────────
// These columns/tables backed an own-hotspot controller that was removed. They are
// kept as idempotent no-op migrations so existing DBs stay valid and `vendo_vouchers`
// (still used by the reseller voucher feature) keeps its schema. Do not build on them.
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN hotspot_enabled INTEGER DEFAULT 0"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN router_id INTEGER"); } catch (_) {}          // which mikrotik_routers row (null = the enabled one)
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN hotspot_server TEXT"); } catch (_) {}         // RouterOS hotspot server name bound to this VLAN
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN vlan_id INTEGER"); } catch (_) {}             // informational — the VLAN this machine lives on
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN api_token TEXT"); } catch (_) {}              // ESP shared secret (unique per machine)
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN pulse_value REAL DEFAULT 1"); } catch (_) {}  // ₱ credited per coin-acceptor pulse
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN minutes_per_peso REAL DEFAULT 0"); } catch (_) {} // linear coin rate (tiers below are promos)
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN data_mb_per_peso REAL"); } catch (_) {}       // optional linear data cap per ₱ (null = unlimited)
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN hotspot_profile TEXT"); } catch (_) {}        // RouterOS hotspot user-profile to assign granted users
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN hotspot_gateway TEXT"); } catch (_) {}        // provisioned VLAN gateway (e.g. 10.1.86.1) — lets the portal resolve the machine by the phone's IP

// Rate tiers — promo/lump values matched on exact ₱ amount. machine_id NULL = global template.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS vendo_rates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    machine_id INTEGER REFERENCES vendo_machines(id) ON DELETE CASCADE,
    php_amount REAL NOT NULL,
    minutes INTEGER NOT NULL DEFAULT 0,
    data_mb INTEGER,
    label TEXT,
    kind TEXT DEFAULT 'both',                 -- 'coin' | 'voucher' | 'both'
    sort INTEGER DEFAULT 0,
    active INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
} catch (_) {}

// Seed default rate tiers (machine_id NULL = global template) once — these apply to every
// machine and are copied into each new piso-WiFi machine on create. Edit them in Vendo →
// Live WiFi → Default rates. Only seeds when no global template exists yet.
try {
  if (!db.prepare('SELECT COUNT(*) c FROM vendo_rates WHERE machine_id IS NULL').get().c) {
    const seedR = db.prepare("INSERT INTO vendo_rates (machine_id,php_amount,minutes,label,kind,sort,active) VALUES (NULL,?,?,?, 'both', ?, 1)");
    [[1, 15], [5, 90], [10, 240], [20, 600]].forEach((r, i) => seedR.run(r[0], r[1], 'Default', i));
  }
} catch (_) {}

// Live piso-WiFi sessions (the phone's time balance), distinct from the money-side vendo_sessions.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS vendo_hotspot_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    machine_id INTEGER NOT NULL REFERENCES vendo_machines(id) ON DELETE CASCADE,
    mac TEXT NOT NULL,
    ip TEXT,
    seconds_purchased INTEGER DEFAULT 0,
    seconds_used INTEGER DEFAULT 0,
    bytes_cap INTEGER,
    bytes_used INTEGER DEFAULT 0,
    php_inserted REAL DEFAULT 0,
    status TEXT DEFAULT 'claimed',            -- 'claimed' | 'active' | 'expired'
    claimed_at TEXT,
    activated_at TEXT,
    expires_at TEXT,
    last_seen TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
} catch (_) {}
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_vendo_hs_machine_mac ON vendo_hotspot_sessions(machine_id, mac)"); } catch (_) {}

// Raw coin/voucher audit log — one row per credit event; drives the daily vendo_sessions rollup.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS vendo_coin_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    machine_id INTEGER NOT NULL REFERENCES vendo_machines(id) ON DELETE CASCADE,
    mac TEXT,
    pulses INTEGER DEFAULT 0,
    php REAL DEFAULT 0,
    minutes INTEGER DEFAULT 0,
    source TEXT DEFAULT 'coin',               -- 'coin' | 'voucher' | 'manual' | 'sim'
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
} catch (_) {}

// Sellable/printable vouchers (resellers). machine_id NULL = redeemable on any machine.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS vendo_vouchers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    machine_id INTEGER REFERENCES vendo_machines(id) ON DELETE SET NULL,
    minutes INTEGER NOT NULL DEFAULT 0,
    data_mb INTEGER,
    php_value REAL DEFAULT 0,
    status TEXT DEFAULT 'unused',             -- 'unused' | 'used'
    redeemed_mac TEXT,
    redeemed_at TEXT,
    batch TEXT,
    created_by TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
} catch (_) {}

// ── Piso-WiFi enhancements ─────────────────────────────────────────────────────
// Free intro time (once per MAC per day), ESP health heartbeat, per-tier speed limit,
// coin idempotency nonce, and reseller attribution on voucher batches.
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN free_intro_minutes INTEGER DEFAULT 0"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN esp_last_seen TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN esp_ip TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_machines ADD COLUMN esp_hw_id TEXT"); } catch (_) {}   // ESP chip id — binds a zero-touch auto-enrolled ESP to its machine
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_vendo_machines_esp_hw_id ON vendo_machines(esp_hw_id) WHERE esp_hw_id IS NOT NULL"); } catch (_) {}
// Multi-router topology: tag each MikroTik with its role so PPPoE jobs and the vendo
// hotspot layer target the right boxes. Default 'pppoe' preserves existing behavior
// (all current routers are PPPoE); values: 'pppoe' | 'vendo' | 'both'.
try { db.exec("ALTER TABLE mikrotik_routers ADD COLUMN role TEXT DEFAULT 'pppoe'"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_rates ADD COLUMN rate_limit TEXT"); } catch (_) {}   // MikroTik rate-limit e.g. "5M/5M"
try { db.exec("ALTER TABLE vendo_hotspot_sessions ADD COLUMN paused INTEGER DEFAULT 0"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_hotspot_sessions ADD COLUMN rate_limit TEXT"); } catch (_) {}   // speed tier carried onto the MikroTik user
// Kitifi-parity rate/voucher fields: time validity (expiry), max pause, and per-rate hotspot profile.
try { db.exec("ALTER TABLE vendo_rates ADD COLUMN validity_min INTEGER"); } catch (_) {}      // purchased time expires this many minutes after purchase (null/0 = never)
try { db.exec("ALTER TABLE vendo_rates ADD COLUMN pause_limit_min INTEGER"); } catch (_) {}   // max total pause minutes (null = unlimited)
try { db.exec("ALTER TABLE vendo_rates ADD COLUMN profile TEXT"); } catch (_) {}              // hotspot user-profile for this tier
try { db.exec("ALTER TABLE vendo_vouchers ADD COLUMN validity_min INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_vouchers ADD COLUMN pause_limit_min INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_vouchers ADD COLUMN profile TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_hotspot_sessions ADD COLUMN profile TEXT"); } catch (_) {}    // per-session profile override (from rate/voucher)
try { db.exec("ALTER TABLE vendo_hotspot_sessions ADD COLUMN pause_limit_sec INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_hotspot_sessions ADD COLUMN pause_used_sec INTEGER DEFAULT 0"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_hotspot_sessions ADD COLUMN paused_at TEXT"); } catch (_) {}  // when the current pause began (for pause-limit accounting)
try { db.exec("ALTER TABLE vendo_coin_events ADD COLUMN nonce TEXT"); } catch (_) {}  // ESP-supplied idempotency key
// Dedup coin POSTs that were retried after an unseen 200 (partial index — only enforced when a nonce is present).
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_vendo_coin_nonce ON vendo_coin_events(machine_id, nonce) WHERE nonce IS NOT NULL"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_vouchers ADD COLUMN reseller TEXT"); } catch (_) {}  // who's selling this batch (free-text name / reseller account name)
try { db.exec("ALTER TABLE vendo_vouchers ADD COLUMN reseller_id INTEGER"); } catch (_) {}  // links to a vendo_resellers account (self-service portal)
// Reseller accounts — sell vouchers via the standalone /reseller portal (own 6-digit portal ID login).
try {
  db.exec(`CREATE TABLE IF NOT EXISTS vendo_resellers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    contact TEXT,
    commission_pct REAL DEFAULT 0,
    portal_id TEXT,
    enabled INTEGER DEFAULT 1,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
} catch (_) {}
// gateway_transactions (created in gateway.js/paymongo.js) — tag non-invoice vendo top-ups.
try { db.exec("ALTER TABLE gateway_transactions ADD COLUMN purpose TEXT"); } catch (_) {}   // null = invoice, 'vendo_topup'
try { db.exec("ALTER TABLE gateway_transactions ADD COLUMN meta TEXT"); } catch (_) {}       // JSON: { machine_id, mac }
// Track which MAC/day already got its free intro minutes (idempotent per machine+mac+day).
try {
  db.exec(`CREATE TABLE IF NOT EXISTS vendo_intro_grants (
    machine_id INTEGER NOT NULL,
    mac TEXT NOT NULL,
    day TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    PRIMARY KEY (machine_id, mac, day)
  )`);
} catch (_) {}

// System Settings (localization, currency, etc.)
try {
  db.exec(`CREATE TABLE IF NOT EXISTS system_settings (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
} catch (_) {}

// Add language preference to clients
try { db.exec("ALTER TABLE clients ADD COLUMN language TEXT DEFAULT 'en'"); } catch (_) {}
try { db.exec("ALTER TABLE clients ADD COLUMN phone_country_code TEXT DEFAULT '+63'"); } catch (_) {}

// Add language preference to users
try { db.exec("ALTER TABLE users ADD COLUMN language TEXT DEFAULT 'en'"); } catch (_) {}

// Payment gateway transactions
try {
  db.exec(`CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
    client_id INTEGER REFERENCES clients(id) ON DELETE CASCADE,
    amount REAL NOT NULL,
    status TEXT DEFAULT 'pending',
    method TEXT,
    gateway TEXT,
    gateway_ref TEXT UNIQUE,
    fee REAL DEFAULT 0,
    date TEXT DEFAULT (date('now','localtime')),
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
} catch (_) {}

// Audit logging
try {
  db.exec(`CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id),
    action TEXT NOT NULL,
    table_name TEXT,
    record_id INTEGER,
    changes TEXT,
    ip_address TEXT,
    timestamp TEXT DEFAULT (datetime('now','localtime'))
  )`);
} catch (_) {}

// Add delete route for machines
try { db.exec("ALTER TABLE vendo_payouts ADD COLUMN collected_by TEXT"); } catch (_) {}

// Vendo session new fields (SBU, cashier, expenses for report format)
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN sbu TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN cashier_name TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN expenses REAL DEFAULT 0"); } catch (_) {}
// coins_out was referenced by routes/vendo.js but never created — this caused
// "no such column: coins_out" errors on the machine list, stats, and logging.
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN coins_out REAL DEFAULT 0"); } catch (_) {}
// Electricity cost per collection — deducted from gross BEFORE the partner % split.
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN electric_expense REAL DEFAULT 0"); } catch (_) {}
// Free WiFi voucher marker (partner/seller benefit) — flag only, no effect on the split.
try { db.exec("ALTER TABLE vendo_sessions ADD COLUMN free_voucher INTEGER DEFAULT 0"); } catch (_) {}

// Client GPS location (for repair scheduling / site visits)
try { db.exec("ALTER TABLE clients ADD COLUMN gps_lat REAL"); } catch (_) {}
try { db.exec("ALTER TABLE clients ADD COLUMN gps_lng REAL"); } catch (_) {}
// Legacy rolling-billing compatibility column. Fixed-day billing keeps this disabled.
try { db.exec("ALTER TABLE clients ADD COLUMN auto_due_from_payment INTEGER NOT NULL DEFAULT 0"); } catch (_) {}
// New-install promotion: existing subscribers remain NULL; newly created subscribers may
// carry the first billing date produced by the one-free-month onboarding policy.
try { db.exec("ALTER TABLE clients ADD COLUMN intro_free_until TEXT"); } catch (_) {}
// Temporary per-subscriber billing relief. Staff can extend this in fixed five-day
// increments without changing the contractual invoice or subscription due date.
try { db.exec("ALTER TABLE clients ADD COLUMN grace_until TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE clients ADD COLUMN grace_extended_at TEXT"); } catch (_) {}
// Duplicate-client consolidation keeps a recoverable source record while all
// operational and financial history moves to the selected surviving client.
try { db.exec("ALTER TABLE clients ADD COLUMN merged_into_id INTEGER"); } catch (_) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_clients_merged_into ON clients(merged_into_id)"); } catch (_) {}
// Plan short code (used to auto-generate PPPoE usernames)
try { db.exec("ALTER TABLE plans ADD COLUMN code TEXT"); } catch (_) {}

// Tickets: notes, resolved_at, updated_at (schema omitted these)
try { db.exec("ALTER TABLE tickets ADD COLUMN notes TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE tickets ADD COLUMN resolved_at TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE tickets ADD COLUMN updated_at TEXT DEFAULT (datetime('now','localtime'))"); } catch (_) {}

// Advance-payment batches. One customer receipt can settle old balances and
// prepay several whole billing months, while every allocated peso remains tied
// to an invoice/payment row for the existing reports and accounting sync.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS payment_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    idempotency_key TEXT NOT NULL UNIQUE,
    client_id INTEGER NOT NULL REFERENCES clients(id),
    kind TEXT NOT NULL DEFAULT 'advance',
    months_ahead INTEGER NOT NULL,
    total_amount REAL NOT NULL,
    method TEXT NOT NULL,
    reference TEXT,
    payment_date TEXT NOT NULL,
    coverage_start TEXT,
    coverage_end TEXT,
    previous_next_due_date TEXT,
    final_next_due_date TEXT,
    due_advances INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'posted',
    created_by TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    voided_at TEXT,
    voided_by TEXT,
    void_reason TEXT
  )`);
} catch (_) {}
try { db.exec("ALTER TABLE payments ADD COLUMN batch_id INTEGER REFERENCES payment_batches(id)"); } catch (_) {}
try { db.exec("ALTER TABLE payments ADD COLUMN reverses_payment_id INTEGER REFERENCES payments(id)"); } catch (_) {}
try { db.exec("ALTER TABLE invoices ADD COLUMN payment_batch_id INTEGER REFERENCES payment_batches(id)"); } catch (_) {}
// Only recurring service invoices move a subscriber's next billing date when paid.
// Existing invoices retain the historical behaviour; new manual charges can opt out.
try { db.exec("ALTER TABLE invoices ADD COLUMN advances_due_date INTEGER NOT NULL DEFAULT 1"); } catch (_) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_payment_batches_client_date ON payment_batches(client_id,payment_date)"); } catch (_) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_payments_batch ON payments(batch_id)"); } catch (_) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_payments_reverses ON payments(reverses_payment_id)"); } catch (_) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_invoices_payment_batch ON invoices(payment_batch_id)"); } catch (_) {}

// Seed default data
const planCount = db.prepare('SELECT COUNT(*) as c FROM plans').get().c;
if (planCount === 0) {
  db.prepare("INSERT INTO plans (name,speed_down,speed_up,price,billing_cycle) VALUES ('Basic 5Mbps',5,2,499,'monthly')").run();
  db.prepare("INSERT INTO plans (name,speed_down,speed_up,price,billing_cycle) VALUES ('Standard 10Mbps',10,5,799,'monthly')").run();
  db.prepare("INSERT INTO plans (name,speed_down,speed_up,price,billing_cycle) VALUES ('Pro 20Mbps',20,10,1299,'monthly')").run();
  db.prepare("INSERT INTO plans (name,speed_down,speed_up,price,billing_cycle) VALUES ('Business 50Mbps',50,25,2499,'monthly')").run();

  db.prepare("INSERT INTO accounts (code,name,type) VALUES ('1000','Cash on Hand','asset')").run();
  db.prepare("INSERT INTO accounts (code,name,type) VALUES ('1100','Accounts Receivable','asset')").run();
  db.prepare("INSERT INTO accounts (code,name,type) VALUES ('2000','Accounts Payable','liability')").run();
  db.prepare("INSERT INTO accounts (code,name,type) VALUES ('4000','Subscription Revenue','income')").run();
  db.prepare("INSERT INTO accounts (code,name,type) VALUES ('5000','Operating Expenses','expense')").run();
  db.prepare("INSERT INTO accounts (code,name,type) VALUES ('5100','Utilities Expense','expense')").run();
  db.prepare("INSERT INTO accounts (code,name,type) VALUES ('5200','Salaries Expense','expense')").run();
  db.prepare("INSERT INTO accounts (code,name,type) VALUES ('5300','Repairs & Maintenance','expense')").run();
  db.prepare("INSERT INTO accounts (code,name,type) VALUES ('6000','Vendo Machine Revenue','income')").run();
  db.prepare("INSERT INTO inventory_categories (name,description) VALUES ('Networking','Routers, switches, cables')").run();
  db.prepare("INSERT INTO inventory_categories (name,description) VALUES ('Hardware','Computer parts, tools')").run();
  db.prepare("INSERT INTO inventory_categories (name,description) VALUES ('Supplies','Office and misc supplies')").run();
}

module.exports = db;
