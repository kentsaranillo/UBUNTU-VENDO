# Billing Policy & settings

Billing > Policy & settings is the canonical location for service plans and billing defaults. General Settings provides a shortcut to the same screen. The collection, invoice and payment lists keep their existing workflow.

Edit policy changes only billing type, postpaid payment terms and grace. Its save uses the existing plan-save endpoint with the saved plan ID and revision, and copies price, speeds, code, name, access type and availability unchanged. A concurrent plan edit returns a revision conflict rather than overwriting the other change. Select the plan name to open the full plan editor. Server authorization and central/edge restrictions remain in the existing APIs.

Plan changes apply to future service agreements. Sold service snapshots remain immutable; existing customer policies and invoices are not rewritten. Prepaid requires the first payment before access; grace applies after a paid term ends. Postpaid invoices after the service month, accepts payment through its displayed Manila due date, then applies grace. Automatic suspension and reconnection are shown as current engine rules rather than ineffective toggles. Administrator holds remain effective.

New client agreements request automatic billing after installation. The separate branch installation default is used only when a job lacks its own automatic billing agreement. Changing it does not change existing billing policies or create receipts. The UI keeps this distinction visible and puts this older default behind a disclosure.

The screen renders in the native ISP workspace, uses the current branch/session and existing APIs, supports read-only staff, and retains the advanced subscriber/payment-gateway tools. No database schema, billing engine or live policy value is changed by installing this release.

Verification includes 320/390/768/1600 viewport checks, both billing modes, payment/grace fields, preservation of fees/speeds/availability, no invoice/receipt side effects, stale-revision rejection, installation defaults, read-only roles and navigation. An isolated server preview verifies that a sold agreement retains its old terms and a newly created agreement uses the edited policy. Live checks only read current settings.
