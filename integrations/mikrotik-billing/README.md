# MikroTik Billing

PPPoE billing system for ISPs running MikroTik RouterOS. Manages clients, plans, invoices, payments, accounting, payroll, inventory, vendo machines, and support tickets — with direct RouterOS API integration for PPPoE secret sync and automatic suspension of overdue clients.

## Requirements

- Node.js >= 22.5 (uses the built-in `node:sqlite` module — no native build tools needed)
- A MikroTik router with the API service enabled (port 8728)

## Quick start

```bash
npm install
npm start          # or: npm run dev (nodemon), npm run pm2
```

Open http://localhost:3000 and sign in.

**Default login: `admin` / `admin123` — change it immediately** via the account menu (top right) → Change Password.

## Features

- **Clients & plans** — PPPoE credentials, due dates, per-plan MikroTik profiles
- **Invoices & payments** — manual and auto-generated monthly invoices; paying an overdue invoice auto-restores the client's PPPoE profile
- **RouterOS integration** — zero-dependency API client (`lib/routeros.js`); sync secrets, view active sessions, import existing secrets as clients, enforce non-payment (switch to a throttled profile and drop the session)
- **Scheduler** — built-in jobs: hourly non-payment enforcement, nightly full sync, daily invoice generation, nightly backups (configurable in the UI)
- **Backups** — download/restore as JSON or raw SQLite file; automatic rotation (keeps last 10)
- **Extras** — double-entry accounting, expenses, payroll with ZKTeco biometric attendance (PH statutory SSS/PhilHealth/Pag-IBIG/BIR withholding, 13th month, OT/leave workflows), inventory with stock-takes and fixed-asset capitalization, vendo machine income sharing, support tickets with SLA watch and SMS dispatch, customer/partner/employee self-service portals

## Integrations (all optional, enabled via env vars)

**Online payments — PayMongo and/or Xendit (GCash, GrabPay, Maya, cards, OTC)**
Configure keys in System → Integrations (or env). `PAYMENT_PROVIDER` selects `paymongo` | `xendit` | `auto` (auto prefers PayMongo). Checkout links are issued per invoice; the provider calls back on a public verified webhook (PayMongo HMAC signature / Xendit `x-callback-token`) — the invoice is reconciled and the client's PPPoE profile restored automatically. PayMongo also has a 3-minute polling job as webhook backup.

**SMS notifications — self-hosted sms-gate.app gateway**
Your own Android phone + SIM running "SMS Gateway for Android", pointed at the Docker server in `sms-gateway/` (see its README). Configure the gateway URL/credentials in SMS → Send → SMS Gateway. A daily job (9 AM, configurable in Scheduler) sends due reminders and overdue warnings, deduped to one per client per 3 days. Templates are editable via `PUT /api/sms/templates`; manual sends via `POST /api/sms/send`; history at `GET /api/sms/log`. Incoming texts arrive on the `POST /api/sms/gw-webhook` webhook and get rule-based auto-replies (opt-out, ticket rating, balance/pay keywords).

**Analytics** (`/api/analytics/*`, admin + accounting roles)
`dashboard` (KPIs incl. ARPU, collection rate), `revenue-monthly`, `plan-distribution`, `payment-methods`, `invoice-aging`, `top-debtors`, and `export/revenue.csv`.

**Users & roles** (`/api/users`, admin only)
Roles: `admin`, `accounting`, `support`. Last-admin is protected from demotion/deletion. Every mutating API call is recorded in the audit log (`GET /api/users/audit-log`) with the acting user, action, and redacted request body.

## Security notes

- All `/api` routes require a signed session cookie (7-day expiry). Login is rate-limited (10 attempts / 15 min / IP).
- Passwords are hashed with scrypt. The session secret is generated on first run at `config/session-secret` (gitignored).
- RouterOS credentials are stored in the local SQLite DB. Run this on a trusted LAN or behind a VPN/reverse proxy with TLS — the app itself serves plain HTTP.

## Layout

```
server.js          Express app, backup API, scheduled jobs
lib/routeros.js    RouterOS API protocol client (no dependencies)
lib/scheduler.js   Interval/daily job scheduler with persisted config
lib/auth.js        Users, sessions, login rate limiting
lib/dates.js       Local-timezone date helpers
routes/            One router per module (clients, invoices, mikrotik, ...)
db/database.js     node:sqlite wrapper + schema
public/index.html  Single-page frontend
```
