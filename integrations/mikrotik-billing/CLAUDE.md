# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**MikroTik Billing** is a Node.js + Express PPPoE billing/ISP-management system for operators running MikroTik RouterOS. Beyond core billing (clients, plans, invoices, payments) it covers accounting, inventory, payroll (with ZKTeco biometric attendance), vendo (coin-op WiFi) machines, support tickets, POS, FTTH fiber-plant mapping/OSP, partner/investor income sharing, and Philippine-specific payments (GCash/PayMaya/OTC via PayMongo or Xendit) and BIR tax compliance.

**Design philosophy — minimal dependencies.** The only runtime npm packages are `express` and `cors`. Authentication, session management, the RouterOS API protocol client, the ZKTeco biometric protocol client, the job scheduler, rate limiting, and the SQLite layer are all written from scratch on Node.js built-ins. The database is `node:sqlite` (`DatabaseSync`), which is why **Node >= 22.5 is required** — there are no native build tools and no ORM.

## Commands

```bash
npm install
npm start              # production: http://localhost:3000
npm run dev            # nodemon auto-reload
npm test               # full API test suite (scripts/test-api.js) — boots a server
                       # on a throwaway DB and exercises auth/roles/billing/gateway/portal
npm run init-db        # create schema if the DB is missing (safe, never wipes)
npm run init-db:fresh  # DELETE and recreate the DB clean (destructive)
npm run package        # build a clean, data-free installer into dist/ (build-installer.js)
npm run release        # build a versioned release (build-release.js)
npm run pm2            # start under PM2 (ecosystem.config.js)
npm run pm2:stop
npm run pm2:log
```

`npm test` is the real verification path — it is zero-dependency, spins the app up against a temp `DB_PATH`, and prints per-check pass/fail. There is no linter configured. Default login on a fresh DB is `admin` / `admin123` (seeded in `lib/auth.js`).

## Request Pipeline (server.js)

Middleware order in `server.js` matters and defines how the whole app is secured:

1. `lib/env.loadEnv()` reads `.env` into `process.env` **before** anything else.
2. `lib/settings.loadIntoEnv()` copies DB-stored API keys into `process.env`. **DB values win over `.env`** — integrations are meant to be configured in the app (System → Integrations), with `.env` as fallback/override for `PORT` and `DB_PATH`.
3. `/iclock` mounts at top level, fully public — ZKTeco push-firmware terminals POST punches here and cannot authenticate (see Biometrics below).
4. `/api/auth/*` mounts first under `/api` and is public (login/logout).
5. `auth.requireAuth` — everything under `/api` below this line needs a valid session, *except* the exemptions baked into `requireAuth` (see Auth below).
6. `auth.auditLog` — every mutating (`POST/PUT/DELETE/PATCH`) call is written to `audit_log` with the acting user, path, redacted body, and IP.
7. `lib/access.enforceModuleAccess` — the module-level authorization gate (see Authorization below).
8. Feature routers (`/api/clients`, `/api/invoices`, …), each `require('./routes/<name>')`.

## Authorization — two layers

There are **two independent authorization mechanisms**; both must pass.

**1. Legacy role guard (`auth.requireRole`)** — a coarse check applied at mount time to a few routers only: `/api/analytics` and `/api/partners` require `admin` or `accounting`; `/api/users` and `/api/integrations` require `admin`. Roles: `admin`, `accounting`, `support`.

**2. Module access groups (`lib/access.js`)** — the primary, data-driven system. An `access_groups` row is a named role (`users.role` references it by name) with a JSON **perms map** `{ moduleKey: 'read'|'write' }` and an `is_admin` flag (the legacy format — a plain array of module keys — is still accepted and means `write`). `enforceModuleAccess` maps the first path segment of each `/api/*` request to a module key via `SEGMENT_MODULE`; `GET`/`HEAD` require at least `read`, mutating methods require `write`, and a missing mapping now fails closed for non-admin staff. `is_admin` groups bypass. Only segments in `OPEN_SEGMENTS` are deliberately ungated (`chat`/`cchat` are open to every staff group); there is no `expenses` module key — expense endpoints live under `/api/accounting` and are gated by `accounting`. Seeded groups: `admin` (all modules), `accounting`, `support`. The catalog of modules and the segment→module map both live in `lib/access.js` — **update both when adding a gated feature**, and note that several API segments collapse to one module.

## Auth & Sessions (lib/auth.js)

HMAC-signed cookie `mb_session` = `userId.expiry.sessionVersion.signature`, 7-day expiry, verified with `crypto.timingSafeEqual`. `users.session_version` makes logout, password changes, and account edits revoke existing tokens. The signing secret persists to `config/session-secret`. Passwords are scrypt-hashed. Forwarded IPs are honored only from localhost or when `TRUST_PROXY=1`; `lib/session-cookie.js` adds `Secure` automatically on HTTPS while keeping plain-HTTP LAN access usable.

Public/exempt paths are defined in two places: `PUBLIC_PATHS` (login, logout, health, and the verified webhooks — Xendit, PayMongo, GitHub deploy, the sms-gate.app gateway at `/api/sms/gw-webhook`, plus the decommissioned httpSMS stub at `/api/sms/webhook`) and inline `startsWith` checks inside `requireAuth` for the portals and payment endpoints:

- Customer portal `/api/customer/*` — public except `/init` and `/accounts*` (admin group only).
- Partner portal `/api/partner-portal/*` — same pattern (`/init`/`/accounts*` are admin or accounting).
- Employee portal `/api/employee-portal/*` — public except `/accounts*` (requires **write on the payroll module** — portal credentials are an impersonation path, so any staff session is not enough).
- Non-payment portal `/api/portal/public/*` — fully public (overdue clients reach it from the walled garden with no login); `/api/portal/admin/*` falls through to staff auth.

The customer, partner, employee, and vendo-reseller portals each run their **own** HMAC-cookie session scheme inside their route files — they are not `mb_session` users. Employees, partners, and resellers log in with random 6-digit portal IDs generated by `lib/portalid.js` (`ALLOWED` = `employees`/`partners`/`vendo_resellers`). The **reseller portal** (`routes/reseller-portal.js`, page at `/reseller`, token namespace `rs`) is public except `/accounts*` (staff, vendo-module write); resellers self-generate voucher batches (reusing `routes/vendo.genVoucherBatch`) tagged to their `vendo_resellers` account and see their own sell-through + commission; staff manage accounts under the Vendo → Vouchers tab.

## Database (db/database.js)

`db/database.js` is a hand-rolled wrapper over `node:sqlite`'s `DatabaseSync`, exposing `prepare()` (with `.run/.get/.all`), `exec()`, `pragma()`, and a `transaction(fn)` helper (BEGIN/COMMIT/ROLLBACK). WAL mode and `foreign_keys = ON`.

Schema management convention: core tables are created via a big `CREATE TABLE IF NOT EXISTS` block, followed by a long list of **idempotent migrations** — each `ALTER TABLE ... ADD COLUMN` / `CREATE TABLE` wrapped in `try { } catch(_) {}` so re-running is harmless. **To evolve the schema, append a new guarded statement; never rewrite history.** Seed data (default plans, chart of accounts, inventory categories) is inserted only when the DB is empty.

Table creation is spread across modules — the DB's shape is not defined in one file. `db/database.js` holds the core (billing, inventory, accounting, vendo, tickets, payroll, mikrotik); `lib/auth.js` creates `users`/`client_users`/`audit_log`; `lib/access.js` creates `access_groups`; `server.js` creates `settings`; and several route files create their own tables idempotently on load (`adms.js` → biometric tables, `portal-pay.js` → `portal_config`/`payment_proofs`, `osp.js` → `osp_*`, etc.).

**Dates are always LOCAL time** — use `lib/dates.js` (`localDateStr`, `localMonthStr`), never `new Date().toISOString().split('T')[0]`, which returns the previous day before 8 AM in UTC+8.

## RouterOS client (lib/routeros.js)

Zero-dependency implementation of the RouterOS API wire protocol, handling both the legacy MD5-challenge login and the modern plaintext login. Usage:

```javascript
const { withClient } = require('./lib/routeros');

await withClient({ host, port, user, password }, async (cl) => {
  const active  = await cl.write('/ppp/active/print');
  const secrets = await cl.write('/ppp/secret/print', {}, ['?service=pppoe']); // 3rd arg = query words
  await cl.write('/ppp/secret/set', { '.id': id, profile: 'non-payment' });
}).catch(e => { throw new Error('Router: ' + e.message); });
```

The method is `cl.write(command, params = {}, extra = [])` and it resolves to an array of result objects. (Older docs referenced a `.query()` method — that does not exist.) **Multiple routers with roles:** `mikrotik_routers.role` is `'pppoe' | 'vendo' | 'both'` (default `'pppoe'`). PPPoE enforcement/sync pick `WHERE enabled=1 AND (role IS NULL OR role != 'vendo')` (server.js `jobEnforce`/`jobSync`/`jobOfflineTickets` + a couple of `mikrotik.js` views), so vendo-only boxes are never used for PPPoE. The enforcement/sync logic lives inline in `server.js` (`jobEnforce`, `jobSync`), not in `routes/mikrotik.js`.

## Payments — shared flow

All payment paths converge on **`lib/payments.markInvoicePaid(invoiceId, opts)`**: it records the payment, advances the client's next due date, and restores the PPPoE profile if the client was suspended. Use it for any new payment source; never mark invoices paid ad hoc.

Two online gateways share the `gateway_transactions` table: **Xendit** (`routes/gateway.js`, webhook verified by `x-callback-token`) and **PayMongo** (`routes/paymongo.js`, webhook verified by HMAC signature, plus a 3-minute polling job as backup). **`lib/paylink.js`** is the gateway-agnostic dispatcher — `PAYMENT_PROVIDER` env selects `paymongo` | `xendit` | `auto` (auto prefers PayMongo). The customer portal and non-payment portal call `paylink`, not a gateway directly.

The **non-payment redirect portal** (`routes/portal-pay.js`, page at `/pay`) is where walled-garden overdue clients land: they pay by QR/checkout link or upload proof of manual payment for admin verification.

## Vendo (Kitifi collections tracker)

The vendo module is a **collections/bookkeeping tracker** for third-party Kitifi piso-WiFi machines: it records coins collected, computes partner/reseller shares and payouts, posts journal entries, and reconciles against a scraped Kitifi counter via `routes/monitoring.js` `syncFromKitifi`. It does **not** run a hotspot — enforcement is external to this app (the Kitifi/JuanFi boxes host their own captive portal on the router).

> **Historical note:** an own-hotspot "piso-WiFi controller" (coin→WiFi-time captive-portal layer: `lib/vendo-hotspot.js`, `lib/vendo-portal-pages.js`, `lib/routeros-ftp.js`, `public/vendo-portal.html`, ESP firmware under `hardware/`, plus `/api/vendo/coin|heartbeat|portal/*|rates|hotspot/*|quick-setup` endpoints, cashless top-ups, and the `Vendo Hotspot Sweep` job) was built and then **scrapped** — the captive mini-browser can't reach a routed billing server, so a centralized external controller isn't viable. See [[vendo-captive-portal-architecture]] / [[juanfi-reference-architecture]]. Guarded schema migrations for the abandoned tables (`vendo_rates`, `vendo_hotspot_sessions`, `vendo_coin_events`, `vendo_vouchers`, `vendo_intro_grants`, hotspot columns on `vendo_machines`) remain in `db/database.js` (idempotent, harmless) and `vendo_vouchers` still backs the reseller voucher feature.

**What remains in `routes/vendo.js`:** machine CRUD, sales/collection logging (`vendo_sessions` → journal/partner-share/payout/ROI/daily digest), pending-approval flow, payouts, **reseller vouchers** (`genVoucherBatch`, also used by `routes/reseller-portal.js`), the reseller-voucher summary, and **analytics** (`GET /api/vendo/analytics` → peak hours, ARPU, session length). Admin endpoints stay gated by the `vendo` module; there are no public vendo endpoints anymore.

## Biometrics / attendance (ZKTeco)

Two integration paths, both feeding `biometric_punches` → folded into the `attendance` table used by payroll (device PIN ↔ `employees.biometric_id`):

- **Push (ADMS/iClock)** — `routes/adms.js`, mounted public at `/iclock`. Modern push-firmware terminals POST punches in real time; the device is pointed at this server in its Cloud Server Setting.
- **Pull (port 4370)** — `lib/zkteco.js`, a from-scratch implementation of the binary ZK protocol (TCP and UDP; `transport:'auto'` tries both). Used by the `Biometric Attendance Pull` job (every 3 minutes — a punch drives `on_duty` and therefore dispatch and the employee portal's shift state) as the fallback for terminals not configured for push.

## Scheduler (lib/scheduler.js)

Built-in scheduler, no cron dependency. Register jobs with `scheduler.every(name, intervalMs, fn, runImmediately)` or `scheduler.daily(name, hour, minute, fn)`; the UI can additionally switch a job to `weekly`/`monthly` via `scheduler.reschedule(name, config)`. Jobs **arm on registration** (there is no separate `.start()` call). State and schedule overrides persist to `config/scheduler-config.json`, so UI edits survive restarts. A job's `fn` returns a status string that is stored as `lastMessage`.

Jobs registered in `server.js`: `Enforce Non-Payment` (hourly — switch overdue clients' PPPoE secret to the non-pay/walled-garden profile and drop the active session), `Network Monitor` (every 5 min — PPPoE presence via REST, stamps `last_online`, mass-outage detection → one infra ticket + team-chat alert when many clients drop together, individual offline tickets past the threshold; supersedes the old `PPPoE Offline Repair Tickets` job), `Infra Device Monitor` (every 3 min — pings monitored `network_devices`, opens an urgent ticket + alert after N consecutive fails, resolves on recovery), `MikroTik Full Sync` (daily 02:00), `Auto Invoice Generation` (daily 08:00, keyed on each client's `due_day`), `Auto Backup` (daily 03:00), `SMS Payment Reminders` (daily 09:00), `Auto-Mark Absences` (daily 01:00 — marks yesterday's no-shows so payroll deducts them; never touches today/future), `Employee Shift Reminders` (every 15 min), `PayMongo Payment Sync` (every 3 min), `Recurring Expenses` (daily 06:00), `Daily Attendance Summary` (daily 08:00), `SLA Watch` (every 15 min — alert-only, never auto-assigns, gated off by default behind `sla_alerts_enabled`), `Biometric Attendance Pull` (every 3 min), `Ledger Income Sync` (hourly), `Monthly Depreciation` (daily 04:00). Any job can be triggered manually via `POST /api/scheduler/run/:name`; manual runs are recorded via `scheduler.record()` so the Scheduler screen shows them.

## Backups (server.js)

Two formats: a raw SQLite `.db` (WAL-checkpointed first) and a JSON snapshot. **Every real table is enumerated automatically from `sqlite_master`**. JSON restore validates app/version/tables/columns first, writes a safety snapshot, and is **all-or-nothing inside one transaction** with a final foreign-key check. Raw `.db` restore is integrity-checked and staged as `.restore-pending`; the next restart applies it before SQLite opens and preserves the old DB as `.prev`.

## Frontend

No build step, no framework — plain HTML/CSS/JS served from `public/` (shared `theme.css`). Six portal/admin pages remain mostly single-file; security-sensitive integration-form logic is extracted to `public/admin-integrations.js`. Frontend nav `data-page` keys correspond to the module keys in `lib/access.js`.

## Route map (routes/)

One Express router per module, mounted in `server.js`. Core billing: `clients`, `plans`, `invoices`, `pos`. Operations: `mikrotik`, `inventory`, `accounting`, `payroll`, `vendo`, `tickets`, `monitoring` (network monitoring + automatic trouble tickets — PPPoE presence, mass-outage detection, ping-based infra device monitoring; segment maps to the `mikrotik` module), `analytics`. FTTH/outside-plant: `network`, `topology`, `fiber` (TIA-598 core allocation), `construction`, `osp` (cables/meters, loss budgets, equipment GPS, activity log), `projects`. Payments/integrations: `gateway` (Xendit), `paymongo`, `portal-pay` (`/api/portal`), `sms`, `settings` (mounted at `/api/integrations`), `adms` (`/iclock`, public). Portals: `customer-portal`, `partner-portal`, `employee-portal`, `reseller-portal` (`/api/reseller-portal`, page `/reseller`), `partners`. Compliance/admin: `ph-compliance` (BIR reports), `users`, `access`, `admin-panel`, `deploy` (pull-only GitHub self-update with a public HMAC-verified webhook), `backup`.

## Integrations (optional, keys via System → Integrations or env)

- **Online payments — PayMongo and/or Xendit** (GCash/GrabPay/Maya/cards/OTC): checkout links per invoice, public HMAC-verified webhooks that call `markInvoicePaid` and auto-restore the PPPoE profile. Selection via `PAYMENT_PROVIDER` / `lib/paylink.js`. (Stale `gateway_transactions` rows with `purpose='vendo_topup'` from the scrapped piso-WiFi top-up feature are now ignored by both webhook handlers.)
- **SMS — self-hosted sms-gate.app gateway only** (own Android phone + SIM running "SMS Gateway for Android" against the Docker server in `sms-gateway/`): daily reminder job, templates and manual sends via `/api/sms`, built-in rule-based auto-replies to incoming texts (STOP/START opt-out, ticket rating capture, balance/pay keywords). Config keys `sms_gateway_url/user/pass` + `sms_gw_webhook_secret`; inbound events arrive at the public `POST /api/sms/gw-webhook` (HMAC-SHA256 `X-Signature` — **accepted unverified if no secret is configured**). httpSMS/Semaphore/Twilio were removed; `/api/sms/webhook` is a dead stub.
- **ZKTeco biometrics**: push (`/iclock`) or pull (port 4370) — see Biometrics above.
- **Philippine compliance**: `/api/ph-compliance` produces BIR-oriented reports (Form 1701, monthly sales, withholding) from the same ledger and audit log.

## Security / deployment notes

- RouterOS passwords, PPPoE passwords, and integration secrets are encrypted at rest with AES-256-GCM. The default key is `config/data-encryption-key`; back it up separately to a restricted off-host location because database/JSON backups deliberately exclude it. Searchable client PII remains readable by SQLite, so use full-disk encryption and restricted host access.
- The app serves plain HTTP — run it on a trusted LAN or behind a TLS reverse proxy / VPN (Cloudflare Tunnel scripts are included: `deploy-cloudflare-tunnel.cmd`, `TUNNEL-SETUP-README.md`), change the default `admin` password, and set `SECURE_COOKIES=1` once behind HTTPS.
- `config/` (session secret, scheduler config), `db/*.db*`, `backups/`, `logs/`, and `.env` are gitignored and never shipped by `npm run package`. A packaged install starts with schema-only, no sample data.
- Live-server updates go through System → Updates (`/api/deploy`), which is pull-only and never touches the DB, config, or backups.
