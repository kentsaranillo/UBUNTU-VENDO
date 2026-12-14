# ISP workspace UI standards

The shared standard layer is loaded after the existing finance theme in native ERP screens, technical tools, body dialogs and the embedded billing workspace. Keep the established mobile card patterns and keyboard-scrollable technical tables.

| Element | Standard |
| --- | --- |
| Base text | 16px, locally served Geist |
| Page / section / subheading | 28 / 18 / 16px |
| Desktop control and table text | 14px |
| Help, table headings and status labels | 12px |
| Mobile fields | 16px to avoid focus zoom |
| Desktop toolbar / row actions | 40 / 36px minimum |
| Mobile interactive targets | 44px minimum |
| Table cells | 10px vertical, 12px horizontal padding |
| Amounts | End aligned with tabular digits |
| Actions | End aligned in the header, final row column and dialog footer |

Forms keep labels with their fields. On narrow screens, search gets its own row; actions wrap as groups rather than breaking button labels. Preserve logical focus order, Menu keyboard controls, visible focus and region labels. Company names clamp visually while retaining the full title.

## Task groups

| Left menu | Screens |
| --- | --- |
| Customers & Billing | Customer directory, invoices, payments, billing policies, plans |
| Network & Operations | Monitoring, MikroTik PPPoE, OLT, TR-069, fiber, outages, gateways, RADIUS; work orders, inventory, support |
| Company & Administration | Purchasing, expenses, accounting, staff/payroll; reports; company details and branches/access |

Account, branch, refresh and sign-out remain in the left menu. Company identity is one record shared across branches; branch authorization still governs access to operational records.

Canonical technical routes are `#network/gateways`, `#network/radius` and `#billing/plans`. Old `#settings/gateways`, `#settings/radius` and `#settings/plans` bookmarks redirect to those routes.

## Verification

`test/isp-workspace-settings.browser.cjs` exercises owner/viewer company settings, ambiguous retries and stale revisions, grouped navigation, the real MikroTik settings opener, and generated/manual managed subscriber IP fields. Independent computed-style, accessibility and keyboard checks cover native, technical, Business, dialog and imported billing surfaces at 320, 390 and 1600px. Phone viewport checks are browser engineering checks, not physical-device qualification.
