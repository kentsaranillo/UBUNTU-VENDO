# Branch scope beside workspace navigation

The existing `#branchSelect` now sits before the primary tasks inside `#erpNav`.
Desktop shows the branch selector in the left rail below the brand. Below the
existing 64rem breakpoint, the same selector opens and closes with Menu. A visible
label and a native select preserve keyboard and browser selection behavior.

The existing user, refresh and sign-out controls sit together after Settings
inside the same left menu as of 0.43.2. On phones, Menu reveals these account
controls together with branch selection and the main tasks. The empty workspace
header has been removed. Account controls use their existing IDs and handlers.
The delegated navigation handler matches only task buttons, so refreshing a
customer detail or technical tool preserves the current route. Existing
branch/session guards and the per-user session-storage key remain in control.

## Verification

`test/isp-branch-sidebar.browser.cjs` runs the real ERP shell and controller against
the existing deterministic API fixture. It passed at widths 320, 390, 768, 1440 and
1600 in Edge, with a 1000px viewport height. Coverage includes:

- One branch selector inside navigation, outside the header.
- Actual Menu Enter/Tab/Escape behavior and focus restoration on narrow screens.
- The real branch control, persisted selection and reload.
- A delayed former-branch customer-detail response released after branch change.
- Main-menu navigation, Billing layout and document horizontal overflow.
- Session teardown and the viewer's assigned-branch restriction.
- Zero fixture writes and zero browser JavaScript errors.

The test passed after the final HTML/CSS changes. `node --check` for the new test
and `git diff --check` also passed. Browser profiles, temporary files, logs and
captures for this run are under `D:/CodexQA/isp-live-billing/sidebar`; `results.json`
contains the per-viewport results. `menu-320.png` and `sidebar-1600.png` were
visually inspected. No real server was modified.

Set `PLAYWRIGHT_MODULE`, `BROWSER_EXECUTABLE` and `NODE_PATH` for the installed test
dependencies, and set `TEMP`, `TMP` and `QA_OUTPUT` to the desired QA drive before
running `node test/isp-branch-sidebar.browser.cjs`.

The shared `selectBranch(page,value)` helper in `test/erp.browser.cjs` opens Menu
only when the selector is hidden, then selects through the native control.
Existing ordinary branch-selection callers now use it. The initial selector
existence check waits for attachment after the workspace becomes visible. Pending
modal forms are closed through their actual close button before reaching Menu;
their held responses are still released only after the branch changes. The core
live test retains its explicitly documented programmatic context-race event.

The existing ERP and dashboard-tools browser suites passed at 320, 390, 768 and
1440px. Simple-billing and subscriber-network suites passed at 320, 390, 768 and
1600px, including their viewer and delayed-response cases. All eight changed
existing browser files passed syntax checks. Their logs are in the same QA folder.

The checked-in `tr069-dynamic.browser.cjs` opens the visible summary named
"Network details" before asserting the saved ACS endpoint. The exact checked-in
test passed at 320, 390, 768 and 1600px, including dynamic VLAN/port editing,
review-before-apply, worker confirmation, stale-edit preservation, the adapted
scope/preflight race, read-only access and document overflow checks. Existing
assertions and network-change guards remain intact. The final result is recorded
in `tr069-dynamic.log`; its captures are in the `tr069-dynamic` subfolder. The run
used an external preload only to select the installed Edge executable, with no
runtime test-source changes.

Asset-version updates and native HTTP/PostgreSQL regression runs are coordinated
separately.
