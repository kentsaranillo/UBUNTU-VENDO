# KingsOS GUI mockup

Open [index.html](index.html) for the interactive prototype or [gallery.html](gallery.html) for the full screen gallery. The HTML file works offline: the font, icons, scripts and neon banner are embedded. Nothing connects to the gateway, database or external services. Reloading resets sample changes.

## Screens

| Area | Views |
| --- | --- |
| Overview | Sales, active paid users, station health, WAN telemetry, traffic and alerts |
| Live users | Search, station/status filters, selection, fixed client/actions, coin trace |
| Stations | Health, active paid users, ping, profile, station editor, coin trace list/detail |
| Wi-Fi rates | Cash rates and points in one table, points rewards, reusable station rate profiles |
| Vouchers | Generate, filter, select, print, compact strip template preview |
| Sellers | Seller and collector accounts, balances, inventory and collection assignments |
| Sales | Transactions and daily report, station filters, print and CSV export |
| Collections | Collection records, station balances, record collection |
| Network | Health, uplinks, interfaces, routing, QoS, DHCP leases, VLANs, bypass, IPoE/PPPoE, diagnostics and changes |
| System | Gateway settings, portal editor, team, backups, firmware, API access, ZeroTier, updates |
| Activity | Events, operators, results, times and detail view |
| Portals | Lite, Neon, Ad Showcase, seller, collector and shared login |

41 screen variants are included. Detail dialogs and the two-step rate-profile workflow are additional views. Native subscriber account controls remain under Network; there are no ISP billing or ERP modules.

## Layout rules

- Navy left navigation, white panels, teal primary actions and pale workspace.
- Account, refresh and sign-out stay together on the left.
- One consistent Geist font, shared button shapes, forms and status badges.
- Desktop table rows are about 40px; mobile action targets and rows are 44px.
- Table fills the available height. Filters stay outside the scrolling data pane, headers stick vertically, client/station identity sticks left and actions stick right.
- Mobile summaries use one compact row. Navigation becomes a drawer; long table columns scroll sideways.
- Edit/add controls are direct. Row overflow contains secondary actions.
- Status always includes text. Focus indicators, dialog Escape, drawer keyboard containment, reduced motion and contrast are supported.

## Selected feature previews

**Coin transaction trace:** session request → station acknowledgement → pulse validation → credited time → access applied. Each stage has a duration and timestamp. Timings here are illustrative; implementation must use measured events and explicitly identify unavailable stages.

**Station rate profiles:** create/edit profile → select stations → preview old/new rates → apply to sample stations. Existing paid time is preserved in the proposed workflow; subsequent purchases use the selected profile. This prototype does not implement or activate either backend feature.

## Working sample interactions

Search and filter tables, select rows, paginate, edit a station, generate vouchers, print selected tickets, export a CSV, view coin traces, create/edit/apply profiles, toggle sample subscriber access, simulate an inserted coin, redeem a voucher, pause/resume the portal, run a simulated diagnostic and create a sample backup entry.

Some hardware and administrative operations display a sample result rather than executing a real operation. Downloaded sample files are marked as mockup data. No real backup or firmware binary is supplied.

## Rebuild and review

From the repository root:

```powershell
node docs/mockups/kingsos/build.cjs
python -m http.server 8766 --bind 127.0.0.1 --directory docs/mockups/kingsos
```

Open `http://127.0.0.1:8766/`. Edit `app.js`, `style.css` and `shell.html`, then rebuild. Existing bundled assets from `public` are used only at build time. Geist is covered by the included [SIL Open Font License](Geist-OFL.txt).

`review.cjs` checks 41 views at 375, 414, 768, 1024 and 1440px, exercises the main sample flows, confirms sticky columns/headers, captures desktop/mobile screenshots and rebuilds the gallery. `accessibility.cjs` runs axe on representative desktop/mobile views. Set `PLAYWRIGHT_MODULE` and `BROWSER_EXECUTABLE` if the bundled runtime paths differ on another PC.

Results are in [review.json](review.json), [accessibility.json](accessibility.json) and [screens/](screens/). These verify the design prototype, not physical coin input, Wi-Fi browsing or production API behavior.
