# ISP workspace

The staff workspace is served by the existing VendoOS application at `/isp`.
It uses the same administrator session, branch permissions, API and PostgreSQL
records as `/admin`. There is no separate ERP authentication service, billing
scheduler, database or frontend build dependency.

Open `/isp` on the VendoOS server. If a session is required, it opens the existing
`/admin?return=isp` login and returns after the account is verified. Accounts need
ISP module access and branch assignment. Signing out revokes the shared session.

## Source

- `index.html`: accessible workspace shell and forms.
- `style.css`: responsive light workspace with compact tables.
- `app.js`: customer, billing, installation and cached network workflows.

The server serves only the HTML and the two named assets; arbitrary files in
this directory are not exposed. Configuration, credentials, financial rules and
activation remain in the existing backend modules. Do not put server secrets in
these files.

## Verify

From the VendoOS repository:

```powershell
npm run check
node test/erp.browser.cjs
```

The browser check uses `PLAYWRIGHT_MODULE` and `BROWSER_EXECUTABLE` when local
Playwright/browser installation needs explicit paths. Native HTTP/PostgreSQL
checks are `test/erp-auth.test.js` and `test/erp-flow.test.js`; use a dedicated
`TEST_DATABASE_URL`. Tests create and remove private schemas, never production
customer records. `ERP_REAL_FIXTURE_JSON` selects the separate private Linux
browser rehearsal and contains test-only gateway credentials; keep it outside Git.

See [the integration and operator guide](../docs/ISP-ERP.md).

For a private Linux browser rehearsal, run `tools/erp-qa-fixture.cjs` with a dedicated
`TEST_DATABASE_URL`. It starts a loopback-only app and prints the path of a
protected metadata file. Use an SSH tunnel from local port 13089 to server
127.0.0.1:3089 and provide that metadata to the browser test. Stop the fixture
with SIGTERM when finished; it removes its own child, random schema and files.
