# Admin module audit — 2026-12-05

Release: 0.9.4. This audit combines authenticated, read-only inspection of all 11 admin modules and their 25 main sections at mobile and desktop widths, source review, browser regressions and PostgreSQL integration tests against a dedicated test database.

## Fixed issues

- **Overview and Network/SQM charts:** sales-bar heights and capacity-bar widths were inline HTML styles rejected by the existing Content Security Policy. Render sales bars with SVG geometry and capacity with native meter values. Keep the policy unchanged.
- **Advertising:** editing a paused campaign unconditionally sent `enabled: true`. Existing campaigns now retain their enabled state unless an operator uses the separate enable/pause action. Background refresh also preserves the chosen VLAN instead of silently selecting All zones.
- **Payment settings:** form changes were protected only while an input had focus. Track changes through blur and background polling; clear the draft and secret inputs when the login changes, and clear dirty state after a successful save.
- **Staff assignments:** the panel captured its initial admin token and remained mounted across login changes. Rebuild it for the current permitted identity, use the current shared API client, discard delayed responses from earlier identities, and remove it when logging out or switching to an unprivileged role. Retry temporary initial-load failures without replaying writes.
- **Shared authentication:** ignore an old request's 401 when a different login is already active. Discard full-dashboard refresh responses if the token changed while they were in flight. Clear the password field and old login error after successful authentication.
- **Sensitive downloads:** Viewer previously inherited GET access to full database backups and provisioned firmware downloads. Backups now require Owner/Admin; firmware BIN download requires Owner/Admin/Technician. Viewer retains firmware status/catalog monitoring. Hide unavailable controls and backup navigation as well as enforcing the restriction in the API.
- **Sales, Collections and Activity dates:** support ISO timestamps, explicit offsets, and legacy timezone-less UTC values without appending a second `Z`; unavailable values render as a dash. Sort using the same parsed timestamp.
- **Admin/staff icon:** specify a local favicon instead of letting the browser request a captive-redirected `/favicon.ico` and report an image-policy violation.

## Coverage by module

| Module | Checks |
| --- | --- |
| Overview | Live WAN and interface readings, chart rendering under CSP, timestamps, responsive layout |
| Live users | Navigation, role visibility, existing time/traffic/pause enforcement integration tests |
| Vendo stations | Station controls and ping presentation, local coin credit and duplicate handling integration tests |
| WiFi rates | Rate editor, station assignments and existing catalog/rate integration tests |
| Vouchers | Generate/manage navigation, batch printing/templates and redemption/financial integration tests |
| Sellers | Read-only UI navigation, dedicated seller access and duplicate-safe voucher issue/sale integration tests |
| Sales | Date parsing and sorting, reset permission checks, financial concurrency integration tests |
| Collections | Dates, collector scope and duplicate-safe collection integration tests |
| Network | Existing safe apply, rollback, WAN/VLAN, stale telemetry and mobile navigation regressions |
| System | Team/staff access, portal editor/assets, advertising, payment drafts, remote access, updates, backups and firmware access |
| Activity | Navigation, date formatting, role visibility and audit-event integration coverage |

Browser regressions specifically exercise login switching, delayed old-session errors, paused campaign editing, VLAN and payment-draft preservation, ISO/legacy timestamps, CSP-compliant charts and Viewer restrictions. Existing Network browser suites cover 320–1440 px.

Final isolated PostgreSQL runner: 30 test invocations, 124 passed, 0 failed, 2 skipped. The finance test runs against both supported PostgreSQL adapters. Syntax checks and all three browser suites passed.

## Test environment and limits

The full PostgreSQL runner uses a dedicated test database and per-test schemas. Use a clean release source tree for these tests: the live GitHub updater deliberately preserves the server's firmware directory, so source-inspection tests of firmware features may fail against older installed firmware templates even when the current Git release and deployed station binary have those features. Do not replace private firmware files or reflash stations merely to satisfy a source-inspection assertion.

Live UI inspection reads real module data without creating sales, collecting cash, redeeming vouchers, changing routes, charging PayMongo, restoring production backups or triggering firmware updates. Payment-provider transactions, physical coin drops, physical uplink failures and full operating-system disaster recovery remain separate operational tests. Passing these automated checks does not establish a universal capacity limit or guarantee every deployment topology.
