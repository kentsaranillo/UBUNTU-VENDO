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
    frappe.db.commit()
    frappe.clear_cache()
    print("Development company Kingslink/PHP, Asia/Manila, Nexus github-light Compact configured.")
finally:
    frappe.destroy()
