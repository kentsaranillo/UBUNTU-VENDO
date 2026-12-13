# ISP workspace navigation (v0.17)

This is the v0.17 navigation snapshot. The current unified ISP dashboard uses the [current ERP navigation and task flows](ISP-ERP-UX-AND-SYSTEM-DESIGN.md#navigation-follows-the-days-work), including Business, Reports and Settings.

Open Admin, select the ISP workspace, and choose a branch in the header. The sidebar is shared with Vendo: switch workspaces to change its contents.

| Main task | Sections |
| --- | --- |
| Today | Branch totals, overdue balance, tickets, outages and gateways |
| Customers | Customer list; Summary, Services, Billing, Work and Support for each customer |
| Billing | Invoices, Payments, Recurring billing, Reports |
| Network | Network health, Fiber plant, Outages |
| Operations | Work orders, Support tickets, Inventory |

The sidebar Setup link opens Service plans, Branches & staff, Gateway enrollment and RADIUS & roaming. Each task remembers its last
section during the current page visit. Changing sections clears the search so
filters cannot silently hide records in the next task.

Billing starts with invoices. Record receipts in Payments, configure service policies in Recurring billing, and inspect Reports separately. Online payment review remains expandable and opens when orders or funds need review. Open/closed sections
remain in place during refreshes and form saves within the same branch/view.

The Today synchronization explanation is expandable; reporting exceptions
remain available in Reports. The gateway table retains actual subscriber state
and telemetry freshness.

This release changes presentation only. Existing role and branch checks,
payment rules, gateway workers and coin accounting remain in their owners.

Validation: JavaScript syntax checks, whitespace checks and the staff browser
workflow suite at 320, 390, 768 and 1440 pixels. Browser coverage includes all
retained sections, five-task navigation, remembered sections, filter reset,
branch isolation, read-only permissions, invoices, policies, customer records,
support, fiber, gateway enrollment and reconciliation forms. Financial and
equipment mutations in the browser suite use isolated fixtures.


New connection guides customer contact, quoted plan/gateway and installation
schedule in a single form. Next actions and customer connection progress use
recorded evidence to guide the operator. Gateway confirmation remains separate
from outstanding installation or ONU verification work. Inventory issue/return
keeps materials tied to their field job without billing or enabling access.
