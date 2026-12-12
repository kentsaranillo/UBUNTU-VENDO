# Billing source reuse and printable documents

The user selected code and features first, preserving live records. The current local source of C:/apps/mikrotik-billing is retained under integrations/mikrotik-billing, including its existing uncommitted improvements. SOURCE-IMPORT.json identifies the upstream commit and original file hashes. The original project was not modified.

## Operator flow

Sign in through the existing VendoOS login, open ISP > Billing > Policy & settings > Advanced tools > Imported workspace. The reused Clients, Plans and Invoices screens read the selected branch's existing PostgreSQL records. Search, status/period controls, CSV export, invoice printing and SOA printing are available. Click a client to open the native customer workspace. Use Manage billing in VendoOS for payments, account edits and activation.

The active bridge is read-only. Old write actions, collection-history tabs and disconnected source modules are hidden; the native dashboard retains billing automation, prepaid/postpaid agreements, payment posting and gateway reconciliation. Other source features are retained for reuse, not represented as fully adapted modules. There is no second active billing engine or login.

## Data boundary

No customers, invoices, payments, credentials, SQLite database, backups, uploads, generated documents or runtime configuration are imported. PostgreSQL remains authoritative. Virtual numeric IDs adapt the older UI to UUIDs without changing records; ambiguous or out-of-branch lookups fail. Authenticated branch authorization runs before the adapter. Both UI navigation and asynchronous responses are fenced by the current session and branch. The old service worker, live event streams and scheduler are inactive.

Only source code, vendor assets, mobile source and licensed public reference geography/device catalogs are retained. The separate legacy server is never required or started by VendoOS, and its SQLite database is never opened. All native document and adapter reads use read-only repeatable-read transactions; printing cannot post payments or change activation.

## Printing

Invoices, SOAs and complete financial/customer/service/work registers use a shared paper layout and browser Print / Save PDF. Reports offer a posting-date range; customer/service/balance registers explicitly describe their current-snapshot scope. The customer directory report retains search/status filters. Financial registers include all matching rows rather than the recent dashboard's 1,000 rows. Above 10,000 rows, an explicit error requests a narrower selection. Customers can print only their own invoice and SOA through their existing HttpOnly session.

Print view captures the displayed module, removes editing controls and converts canvases to images. It is a snapshot, not an assertion that unloaded pages or hidden reports were included. Use complete financial reports for full registers. Paper output is independent of modal visibility, repeats table headings, and supports A4 portrait/landscape. Invoice paid amounts and outstanding balances are current; SOA period balances are distinguished from current outstanding amounts. These are operational billing documents, not a claim of BIR registration or tax-invoice accreditation.

## Verification

- Native PostgreSQL isolated-schema document tests cover ownership, partial receipts, complete reports past 1,000 rows, explicit limits, stable adapter IDs and no ledger changes.
- Actual HTTP integration covers shared authentication, source/static boundaries, branch-scoped adapter access, write rejection and customer document ownership.
- Headless Chromium tests cover 390/1440 reuse/printing and 320/390/768/1440 native dashboard and customer portal regressions.
- PDF proof: invoice and SOA one page each; 1,005-row sample register 39 pages, final row present, repeated headers and no blank pages. Fictional records only.
- The isolated unmodified imported backend baseline passed 1,001 checks and failed four inherited source-text assertions about Fiber Plant labels/layout. It is not an active production backend. Those failures were not suppressed or represented as passing.

## Deferred integration boundary

No financial record migration or automatic matching was performed. Unadapted modules (for example payroll and the source project's separate accounting ledger, router-control engine, inventory ledger and payment callbacks) remain source references. Enabling their writes requires mapping them to the existing VendoOS domain and testing idempotency and authorization first; starting the old scheduler would create a competing billing authority.

The imported HTML route has a dedicated Content Security Policy: same-origin embedding, a fresh nonce for inline script elements, and legacy inline style/event-handler support scoped to that document. The native ISP/admin/customer policy stays unchanged. Browser fixtures now use this actual policy, and HTTP tests verify both policies.
