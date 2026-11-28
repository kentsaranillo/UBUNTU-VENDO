# Mobile coin update fix — November 29, 2026

Version 0.5.2 fixes the confirmed-coin display path shared by Lite, Battle Royale, Neon and Ad Showcase portals.

The event-stream handler previously read its initial snapshot before registering the subscriber. A coin committed during that interval could be missed. Updates could also finish pricing out of order. The new handler subscribes first, reads fresh PostgreSQL state, sends snapshots in order and flushes SSE headers with TCP no-delay. The device pulse response reuses the published snapshot. Coin previews use the same GCD-scaled pricing routine as final credit; zero-amount and completed snapshots avoid unnecessary rate queries.

Mobile clients reject older amounts and late responses from previous sessions. A healthy stream has a 1.5-second safety poll; a disconnected stream uses a 750-ms retry interval after requests finish. Requests time out after five seconds. Temporary failures preserve the session and the confirmed paid amount. Actual entitlement credit still occurs on completion; the UI never invents coin credit.

Validation on the Ubuntu server:

- All 37 native PostgreSQL/import/client regression tests passed, with no failures or skips. Tests used isolated databases/schemas, never synthetic production credits.
- A separate full API-flow run measured **24.10 ms** from starting one synthetic pulse POST through receiving its confirmed SSE snapshot on loopback. This is one idle-server sample, not a percentile or physical coin-to-phone measurement.
- Headless Edge checks passed for all four themes at 360×800 and 390×844. Mocked API/SSE checks verified current amounts survive older responses and temporary failures, Done stays enabled for paid coins, and completion closes the modal. These checks do not measure real Wi-Fi latency.
- After deployment: health and all fourteen Admin module checks returned 200, backup creation returned 201, all four services were active, controller NRestarts was zero and PostgreSQL deadlocks were zero.
- The served portal references app.js?v=0.9.34, ensuring browsers request the new client script.

Deployment retained a PostgreSQL backup and source rollback at `/var/backups/debian-vendoos/fast-coin-20261128T235807Z/`. The controller was stopped only after checking for active insertion, with a second check after stopping to avoid interrupting a session that started during the backup. Firmware and pulse-validation timing were not changed. Physical coin detection, station uplink, browser network and slot enablement remain separate latency sources.

The live station was online with a heartbeat age of one second after deployment. A fresh 20-packet station ping sample lost three packets (15% loss); successful replies averaged 67.856 ms and peaked at 247.428 ms. This short sample shows the station link can still delay physical updates despite the server-side fix.
