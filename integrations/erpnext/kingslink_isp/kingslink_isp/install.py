"""Idempotent metadata only. Never creates a company, money or live subscribers."""
import frappe
from frappe.custom.doctype.custom_field.custom_field import create_custom_fields


def ensure_roles():
    for name in ("ISP Owner", "ISP Finance", "ISP Operator", "ISP Viewer"):
        if not frappe.db.exists("Role", name):
            frappe.get_doc({"doctype": "Role", "role_name": name, "desk_access": 1}).insert(ignore_permissions=True)


def after_install():
    ensure_roles()
    backfill_plan_prices()
    fields = {
        "Customer": [dict(fieldname="custom_isp_branch", label="ISP Branch", fieldtype="Link", options="ISP Branch", read_only=1),
                     dict(fieldname="custom_isp_external_key", label="ISP Customer Key", fieldtype="Data", unique=1, read_only=1, no_copy=1, hidden=1)],
        "Sales Invoice": [dict(fieldname="custom_isp_branch", label="ISP Branch", fieldtype="Link", options="ISP Branch", read_only=1),
                          dict(fieldname="custom_isp_subscription", label="ISP Subscription", fieldtype="Link", options="ISP Subscription", read_only=1),
                          dict(fieldname="custom_isp_period_key", label="ISP Period", fieldtype="Data", unique=1, read_only=1, no_copy=1, hidden=1)],
        "Payment Entry": [dict(fieldname="custom_isp_branch", label="ISP Branch", fieldtype="Link", options="ISP Branch", read_only=1)],
        "Issue": [dict(fieldname="custom_isp_branch", label="ISP Branch", fieldtype="Link", options="ISP Branch", read_only=1),
                  dict(fieldname="custom_isp_subscription", label="ISP Subscription", fieldtype="Link", options="ISP Subscription", read_only=1)],
    }
    create_custom_fields(fields, update=True)
    # Business native-document field registration is owned by business.py.
    from . import business
    business.install_fields()
    from . import print_formats
    print_formats.install_payslip()
    operation_indexes()
    if not frappe.db.has_index("tabISP Branch Access", "isp_branch_user_unique"):
        frappe.db.add_unique("ISP Branch Access", ["branch", "user"], "isp_branch_user_unique")
    # Add these roles without replacing ERPNext's existing permission rows.
    from frappe.permissions import add_permission, update_permission_property
    for doctype in ("Customer", "Sales Invoice", "Payment Entry", "Item", "Company", "Account", "Issue"):
        for role in ("ISP Owner", "ISP Finance", "ISP Operator", "ISP Viewer"):
            if doctype == "Account" and role not in ("ISP Owner", "ISP Finance"): continue
            if not frappe.db.exists("Custom DocPerm", {"parent": doctype, "role": role, "permlevel": 0}):
                add_permission(doctype, role)
            rights = ["read", "select", "print"]
            if role in ("ISP Owner", "ISP Finance") and doctype in ("Customer", "Sales Invoice", "Payment Entry", "Item"):
                rights += ["create", "write"]
                if doctype in ("Sales Invoice", "Payment Entry"): rights += ["submit", "cancel", "amend"]
            for right in rights:
                update_permission_property(doctype, role, 0, right, 1, validate=False)
        frappe.clear_cache(doctype=doctype)
    # Current v16 uses Sidebar. Older metadata is left untouched.
    if frappe.db.exists("DocType", "Sidebar") and frappe.db.exists("Page", "isp-dashboard"):
        meta = frappe.get_meta("Sidebar")
        if meta.has_field("title") and meta.has_field("items") and not frappe.db.exists("Sidebar", {"title": "Kingslink ISP"}):
            child = frappe.get_meta(meta.get_field("items").options)
            if all(child.has_field(key) for key in ("label", "item_type", "link_to", "link_doctype")):
                sidebar = frappe.new_doc("Sidebar")
                sidebar.title = "Kingslink ISP"
                if meta.has_field("module"): sidebar.module = "Kingslink ISP"
                if meta.has_field("app"): sidebar.app = "kingslink_isp"
                sidebar.append("items", {"label": "ISP", "item_type": "Page", "link_doctype": "Page", "link_to": "isp-dashboard"})
                for name in ("ISP Subscription", "ISP Plan", "ISP Branch", "ISP Gateway"):
                    sidebar.append("items", {"label": name, "item_type": "DocType", "link_doctype": "DocType", "link_to": name})
                sidebar.insert(ignore_permissions=True)


def backfill_plan_prices():
    """Display-only migration: never rewrite contract cents or subscriber terms."""
    if frappe.db.has_column("ISP Plan", "monthly_price"):
        frappe.db.sql("""UPDATE `tabISP Plan` SET monthly_price=monthly_centavos/100, currency='PHP'
                         WHERE (monthly_price IS NULL OR monthly_price=0)
                         AND monthly_centavos>0""")


def operation_indexes():
    for doctype, columns, index in (
        ("ISP Work Order", ["branch", "modified"], "isp_work_branch"),
        ("ISP Work Order", ["subscription", "kind", "status"], "isp_work_subscriber"),
        ("ISP Fiber Node", ["branch", "kind"], "isp_fiber_branch"),
        ("ISP Fiber Connection", ["branch", "modified"], "isp_drop_branch"),
        ("ISP Fiber Connection", ["nap", "state"], "isp_drop_nap"),
        ("ISP Operation Request", ["branch", "creation"], "isp_request_branch"),
    ):
        if frappe.db.exists("DocType", doctype) and not frappe.db.has_index("tab" + doctype, index):
            frappe.db.add_index(doctype, columns, index)
