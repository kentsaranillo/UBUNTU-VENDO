# ISP ERPNext 0.2.1 · Complete left menu

16 December 2026

Customers, Billing, Network, Operations, Business and Settings now open directly
from the native left sidebar. Grouped record shortcuts include invoices and
receipts, OLTs and ONUs/TR-069, work and fiber, purchasing and stock, staff and
payroll, and company settings. Native permissions still decide which records a
user can access; adding a menu does not grant a role or document permission.

Opening these native lists and forms keeps the Kingslink ISP menu available.
The duplicate horizontal group strip is hidden on desktop when the complete
sidebar is loaded. Smaller screens retain their existing quick navigation and
native Home menu.

The upgrade repairs the original five-link sidebar on existing installations.
Repeated migration retains item identities without duplicates or save churn.
Custom links, filtered views and record labels/icons are preserved. A sidebar
owned by another application is left intact.

These inspected headless Edge captures use fictional development records:

![Before: only the original five links](../screenshots/isp-erpnext-021/before.png)

![After: complete left menu and more room for customer records](../screenshots/isp-erpnext-021/desktop.png)

![Native invoice opened while keeping the ISP menu](../screenshots/isp-erpnext-021/invoice.png)

Native migration tests cover original-menu upgrades, repeat migration, custom
links and filters, foreign-menu ownership and unchanged document permissions.
Browser checks cover each main route, native records and phone navigation.
Vendo remains a separate application.
