# Unified ISP workspace (v0.16)

Open Admin > ISP platform. Choose a branch in the header.

| Main task | Sections |
| --- | --- |
| Overview | Branch totals, overdue balance, tickets, outages and gateways |
| Customers | Customer workspaces and service plans |
| Billing | Invoices and payments, reports |
| Network | Gateways and OLTs, fiber plant, RADIUS and roaming, gateway setup |
| Operations | Tickets, work orders, outages, inventory |

The header settings icon opens Branches & staff. Each task remembers its last
section during the current page visit. Changing sections clears the search so
filters cannot silently hide records in the next task.

Billing starts with invoices and payment actions. Expand Billing policies &
activation, Payment history, or Online payment review when needed. Failed
activation opens its section automatically on entry. A financial review queue
opens automatically when orders or funds need review. Open/closed sections
remain in place during refreshes and form saves within the same branch/view.

The overview synchronization explanation is expandable; reporting exceptions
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
