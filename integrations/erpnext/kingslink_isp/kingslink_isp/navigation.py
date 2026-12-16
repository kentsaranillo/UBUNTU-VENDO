"""Native Desk navigation, including upgrades of the original five-link menu."""
import frappe

SIDEBAR = "Kingslink ISP"
GROUPS = (
    ("Customers", "", "users"), ("Billing", "billing", "receipt-text"),
    ("Network", "network", "network"), ("Operations", "operations", "wrench"),
    ("Business", "business", "briefcase"), ("Settings", "settings", "settings"),
)
RECORDS = (
    ("Customer records", "users", (("Service accounts", "ISP Subscription"), ("Contacts", "Customer"), ("Plans", "ISP Plan"))),
    ("Billing records", "receipt-text", (("Invoices", "Sales Invoice"), ("Payments", "Payment Entry"), ("Checkouts", "ISP Checkout"), ("Payment links", "ISP Payment Link"))),
    ("Network records", "network", (("Gateways", "ISP Gateway"), ("OLTs", "ISP OLT"), ("ONUs / TR-069", "ISP ONU"), ("Device commands", "ISP Network Action"), ("Model profiles", "ISP Network Profile"))),
    ("Operations records", "wrench", (("Work orders", "ISP Work Order"), ("Support", "Issue"), ("Fiber nodes", "ISP Fiber Node"), ("Fiber connections", "ISP Fiber Connection"))),
    ("Business records", "briefcase", (("Suppliers", "Supplier"), ("Purchase orders", "Purchase Order"), ("Purchase receipts", "Purchase Receipt"), ("Purchase invoices", "Purchase Invoice"), ("Items", "Item"), ("Stock entries", "Stock Entry"), ("Warehouses", "Warehouse"), ("Assets", "Asset"), ("Expenses", "Expense Claim"), ("Staff", "Employee"), ("Attendance", "Attendance"), ("Leave", "Leave Application"), ("Payroll", "Payroll Entry"), ("Payslips", "Salary Slip"), ("Salary components", "Salary Component"), ("Salary structures", "Salary Structure"), ("Salary assignments", "Salary Structure Assignment"), ("Journal entries", "Journal Entry"), ("Accounts", "Account"))),
    ("Company settings", "settings", (("Company", "Company"), ("Branches", "ISP Branch"), ("Branch access", "ISP Branch Access"), ("ISP settings", "ISP Settings"), ("Network adapters", "ISP Network Adapter"), ("Payment routes", "ISP Payment Route"))),
)
LEGACY_LABELS = {"ISP Subscription": ("Subscribers",), "Customer": ("Customers",)}


def identity(row):
    kind = row.get("item_type") or row.get("link_type") or row.get("type")
    if kind == "Section Break": kind = "Section"
    return (kind, row.get("link_to") or "", row.get("route") or "", row.get("url") or "",
            row.get("key") if kind == "Section" else "", row.get("filters") or "",
            row.get("route_options") or "", row.get("navigate_to_tab") or "")


def install_sidebar():
    """Upsert our own links without granting rights or replacing other menus."""
    if not frappe.db.exists("DocType", "Sidebar") or not frappe.db.exists("Page", "isp-dashboard"):
        return False
    name = frappe.db.exists("Sidebar", {"title": SIDEBAR})
    doc = frappe.get_doc("Sidebar", name) if name else frappe.new_doc("Sidebar")
    if name and (doc.app not in (None, "", "kingslink_isp") or doc.module not in (None, "", "Kingslink ISP")):
        return False
    if not name:
        doc.title, doc.module, doc.app = SIDEBAR, "Kingslink ISP", "kingslink_isp"
    old = list(doc.items or [])
    desired = []
    for index, ((label, route, icon), (_, _, links)) in enumerate(zip(GROUPS, RECORDS, strict=True)):
        available = [(title, target) for title, target in links if frappe.db.exists("DocType", target)]
        desired.append(dict(label=label, item_type="Section", key="isp-records-"+str(index), icon=icon,
                            child=0, collapsible=1, indent=1, keep_closed=1, hidden=0))
        desired.append(dict(label="Customer directory" if index == 0 else "Overview", item_type="Page",
                            link_doctype="Page", link_to="isp-dashboard", route=route,
                            icon="house", child=1, hidden=0, open_in_new_tab=0))
        for title, target in available:
            desired.append(dict(label=title, item_type="DocType", link_doctype="DocType", link_to=target,
                                child=1, open_in_new_tab=0))
    indexed = {identity(row): row for row in old}
    result, used, changed = [], set(), not name
    for values in desired:
        key = identity(values)
        row = indexed.get(key)
        if row:
            used.add(row.name)
            # Keep an operator's label/icon/hidden preference on record shortcuts.
            updates = {k: v for k, v in values.items() if values["item_type"] != "DocType" or
                       k not in ("label", "icon", "hidden") or not row.get(k) or
                       k == "label" and row.label in (row.link_to, *LEGACY_LABELS.get(row.link_to, ()))}
            if any((row.get(k) or "") != (v or "") for k, v in updates.items()):
                row.update(updates); changed = True
        else:
            row = doc.append("items", values); changed = True
        result.append(row)
    result.extend(row for row in old if row.name not in used)
    if [row.name for row in result] != [row.name for row in old]: changed = True
    if not changed: return False
    for index, row in enumerate(result, 1): row.idx = index
    doc.set("items", result)
    doc.save(ignore_permissions=True)
    frappe.clear_cache()
    return True
