> Legacy Vendo workspace reference. The active ISP ERP is now a separate ERPNext application. See [current ISP modules](../integrations/erpnext/MODULES.md) and [development hosting](../deploy/erpnext/README.md). Existing Vendo behavior remains independent.

# ISP workspace refinement acceptance

One Kingslink company uses one login, customer registry and accounting source across authorized branches. This acceptance pass applies task flows, information hierarchy, interaction and iterative QA from [The Skins Factory UX guide](https://www.theskinsfactory.com/definitive-ui-ux-design-guide#ux-design-process). It is an engineering and rendered-interface review; no customer interviews or human usability study are claimed.

| Operator task | Acceptance evidence | Scope |
|---|---|---|
| Find daily work | Overview prioritizes next actions, clear task heading | Actual local HTTP and PostgreSQL |
| Find a customer | Customers directory with scoped search, customer context | Actual local application |
| Collect unpaid bills | Apple/Pear invoices match, exclude and restore through scoped API search | Real fictional test rows, GET only |
| Keep latest search | Older held native response cannot replace newer query | Real response delayed by browser harness |
| Inspect network | Monitoring, OLT, TR-069, fiber and outage views retain task headings and cached status | Actual cached fixture, no equipment calls |
| Dispatch and support | Work orders, inventory and support are discoverable in Operations | Actual local application, no field-job mutation |
| Run back office | Purchasing, vendor bills, suppliers, stock, expenses, accounts, cash, staff, attendance, leave and payroll remain in Business | Actual local application, GET only |
| Review reports/setup | Reconciliation, branches, gateways and RADIUS preserve current task | Actual local application |
| Navigate on mobile/keyboard | All eight main groups accessible at 390px, Enter activates, Escape closes menu, skip link preserves task | Rendered Chromium/Edge |
| Change context | Old report dialogs disappear on navigation; authorized branch change reloads scope | Actual local application |
| End a local session | Cross-tab token removal clears private mounted modules without revoking shared QA session | Actual storage event |
| Protect financial scope | Nonowner company financial report is forbidden | Actual authenticated API |
| Avoid surprise writes | Navigation blocks and records every non-GET/HEAD or external request | Browser network interception |

`test/isp-workspace-refinement.browser.cjs` requires explicitly marked, private disposable fixture metadata and loopback ports 13089/3089. It saves per-width screenshots and a summary. Successful navigation assertions do not prove physical ONU provisioning, external payment delivery, or access enforcement on a real gateway. The separate customer-to-payment GUI journey must name its actual writes and simulated access acknowledgement. Production Ubuntu stays off for this work.

## Recorded independent pass

On December 14, 2026, the local native-HTTP run passed at 390px and 1600px: 32 explicit task routes per width, 11 Business subtasks per width, actual invoice/customer search, delayed-search and task-change fencing, keyboard/mobile Menu controls, skip-link context, report teardown, storage-event cleanup, and owner/admin report isolation. It recorded zero mutation requests, external requests, or browser script errors. The first Menu-dismissal defect was reported to the shell owner, fixed there, and verified by the final run.

After an empty fictional branch was seeded by the integration owner, the extended native pass also switched branches while holding an older Main-branch response, verified that stale customer data did not return, checked empty-branch guidance, and returned to Main. Both widths record `branchSwitch:true`. Screenshots and machine-readable results are in `D:/CodexQA/isp-ux-refinement/independent/`. This pass does not claim the full financial-write journey; that is independently executed by the integration owner.

The accessibility extension scans WCAG A/AA with axe-core on all eight main groups, Policy & settings, and the company financial report, setup checklist and Dispatcher dialogs at both widths. Automated results are scoped engineering evidence, not a claim of complete WCAG compliance. The first scan found low-contrast muted text/table headers plus invalid description-list markup; these were reported to their owners and corrected. The final 24 scans recorded **zero serious or critical violations**. The runner fails when any scanned serious/critical finding remains and saves precise targets in `accessibility.json`.
