# ISP ERPNext 0.2.2 · Six simple menu groups

16 December 2026

The left menu now has six groups: **Customers, Billing, Network, Operations,
Business and Settings**. Each opens its related pages underneath. The repeated
"records" headings and separate duplicate main links are merged into these groups.

Customers contains Customer directory, Service accounts, Contacts and Plans.
Invoices and payments are under Billing; devices under Network; work and fiber
under Operations; purchasing, stock, accounting, staff and payroll under Business;
company and system configuration under Settings. The active page opens its group
automatically, including when following a direct link.

Native lists and forms keep this navigation. Phone quick links stay available.
Existing links, filtered views, row identities and custom record names/icons are
preserved by the upgrade. Record access still follows native permissions.

Inspected headless Edge captures use fictional development records:

![Before: duplicated main links and record groups](../screenshots/isp-erpnext-022/before.png)

![After: six groups with related pages underneath](../screenshots/isp-erpnext-022/desktop.png)

![Invoice stays under the single Billing group](../screenshots/isp-erpnext-022/invoice.png)

Native migration checks cover both earlier menu layouts, replay, custom links,
filtered views, ownership and permissions. Browser checks cover all groups,
native records, direct links and phone-sized viewports. Vendo stays separate.
