"""Create a fictional development company through the native setup wizard.

Run through preview-admin.py, never against the existing gateway or real books.
"""
from datetime import date
import os
import frappe

os.chdir("/home/frappe/frappe-bench/sites")
frappe.init(site="kingslink.localhost", sites_path="/home/frappe/frappe-bench/sites")
frappe.connect()
try:
    if not frappe.conf.get("kingslink_isp_preview"):
        raise RuntimeError("Preview marker required")
    frappe.set_user("Administrator")
    if not frappe.db.exists("Company", "Kingslink"):
        if frappe.db.count("Company"):
            raise RuntimeError("Existing company preserved; automatic setup refused")
        from frappe.desk.page.setup_wizard.setup_wizard import setup_complete
        year = date.today().year
        result = setup_complete({
            "language": "English", "country": "Philippines", "timezone": "Asia/Manila",
            "currency": "PHP", "company_name": "Kingslink", "company_abbr": "KL",
            "chart_of_accounts": "Standard", "fy_start_date": f"{year}-01-01",
            "fy_end_date": f"{year}-12-31", "domain": "Services",
            "full_name": "Development Owner", "email": "dev-owner@example.com",
            "password": "", "enable_telemetry": 0,
        })
        if result.get("status") != "ok":
            raise RuntimeError("Native setup wizard failed; inspect the private container log")
    company = frappe.get_doc("Company", "Kingslink")
    if company.default_currency != "PHP": raise RuntimeError("Unexpected company currency")
    settings = frappe.get_single("System Settings")
    settings.time_zone = "Asia/Manila"
    settings.enable_telemetry = 0
    settings.enable_onboarding = 0
    settings.save()
    isp = frappe.get_single("ISP Settings")
    if not isp.company:
        isp.company = "Kingslink"
        isp.save(ignore_permissions=True)
    theme = frappe.get_single("Theme Settings")
    theme.site_default_theme = "github-light"
    theme.default_density = "Compact"
    theme.use_nexus_home = 0
    theme.save()
    owner = frappe.get_doc("User", "Administrator")
    owner.default_app = "kingslink_isp"
    owner.save(ignore_permissions=True)
    # Keep the native invoice layout editable without changing upstream formats.
    # The native Default font uses packaged assets instead of Google Fonts.
    invoice_format = "Kingslink Sales Invoice"
    if not frappe.db.exists("Print Format", invoice_format):
        printable = frappe.copy_doc(frappe.get_doc("Print Format", "Sales Invoice Classic"), ignore_no_copy=False)
        printable.name = invoice_format
        printable.standard = "No"
        printable.font = "Default"
        printable.insert(ignore_permissions=True)
    else:
        printable = frappe.get_doc("Print Format", invoice_format)
        if printable.doc_type != "Sales Invoice" or printable.standard != "No":
            raise RuntimeError("Existing invoice format preserved; review its identity")
    if frappe.get_meta("Sales Invoice").default_print_format in (None, "", "Standard", "Sales Invoice Classic"):
        from frappe.printing.doctype.print_format.print_format import make_default
        make_default(invoice_format)
    if not frappe.db.exists("List View Settings", "Payment Entry"):
        from frappe.desk.doctype.list_view_settings.list_view_settings import save_listview_settings
        save_listview_settings("Payment Entry", {
            "fields": frappe.as_json([{"fieldname": field} for field in
                                     ("title", "status_field", "paid_amount", "payment_type", "posting_date")]),
        }, ["paid_from", "paid_to"])
    frappe.db.commit()
    frappe.clear_cache()
    print("Development company, owner, Nexus theme and editable local-font invoice format configured.")
finally:
    frappe.destroy()
