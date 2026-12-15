import ipaddress
from decimal import Decimal, InvalidOperation
from uuid import uuid4
import frappe
from .logic import uuid_value, canonical, centavos
from . import permissions as access


def company(name, selected=None):
    selected = selected or frappe.db.get_single_value("ISP Settings", "company")
    if not selected or name != selected or frappe.db.get_value("Company", name, "default_currency") != "PHP":
        frappe.throw("Use the configured ISP company with PHP currency")
    if frappe.db.get_single_value("System Settings", "time_zone") != "Asia/Manila":
        frappe.throw("Set the site time zone to Asia/Manila")


def company_selection(name, previous=None):
    if previous and previous != name and any(frappe.db.exists(doctype, {"company": previous}) for doctype in ("ISP Subscription", "ISP Branch", "ISP Plan")):
        frappe.throw("The ISP company cannot change after ISP records exist; use a reviewed migration")
    company(name, selected=name)


def plan_price(doc, old=None):
    """PHP is the editor value; centavos remain the immutable contract unit."""
    if doc.get("currency") not in (None, "", "PHP"): frappe.throw("Plan currency must be PHP")
    doc.currency = "PHP"
    price = doc.get("monthly_price")
    cents = doc.get("monthly_centavos")
    if price in (None, ""):
        if old and old.get("monthly_price") not in (None, "", 0):
            frappe.throw("Enter the monthly price in PHP")
        if not isinstance(cents, int) or not 0 < cents <= 100000000:
            frappe.throw("Enter a positive monthly price in PHP")
        price = Decimal(cents) / 100
    try:
        amount = centavos(price)
    except (ValueError, TypeError, InvalidOperation, OverflowError):
        frappe.throw("Monthly price must have at most two decimal places")
    if not 0 < amount <= 100000000: frappe.throw("Enter a positive monthly price up to PHP 1,000,000")
    changed_storage = bool(old and cents != old.monthly_centavos)
    if (not old and cents not in (None, 0, amount)) or (changed_storage and cents != amount):
        frappe.throw("Monthly price and stored amount conflict; reload the plan")
    if old and changed_storage and price == old.get("monthly_price"):
        frappe.throw("Edit the monthly price in PHP")
    doc.monthly_price, doc.monthly_centavos = Decimal(amount) / 100, amount


def before_insert(doc):
    if doc.meta.has_field("external_key") and doc.doctype != "ISP Gateway" and not doc.external_key:
        doc.external_key = str(uuid4())


def validate_record(doc):
    internal = bool(doc.flags.get("isp_internal"))
    old = doc.get_doc_before_save()
    if doc.meta.has_field("external_key"):
        try: uuid_value(doc.external_key)
        except (ValueError, TypeError): frappe.throw("A valid immutable external UUID is required")
        if old and old.external_key != doc.external_key: frappe.throw("External keys cannot change")
    if doc.doctype == "ISP Settings":
        previous = old.company if old else frappe.db.get_single_value("ISP Settings", "company", cache=False)
        if doc.company or previous or doc.enabled: company_selection(doc.company, previous)
    elif doc.get("company"):
        company(doc.company)
    if not internal:
        if doc.doctype in ("ISP Settings", "ISP Branch", "ISP Branch Access", "ISP Gateway"):
            access.require(allowed=access.OWNER)
        elif doc.doctype == "ISP Plan": access.require(allowed=access.FINANCE)
        elif doc.doctype == "ISP Subscription": access.require(doc.branch, access.OWNER)
        else: frappe.throw("System-generated ISP records cannot be edited", frappe.PermissionError)
    if old and doc.doctype in ("ISP Gateway", "ISP Branch Access"):
        for key in ("branch", "user"):
            if doc.meta.has_field(key) and old.get(key) != doc.get(key): frappe.throw("Create a new mapping instead of changing its owner")
    if doc.get("branch"):
        branch = frappe.get_doc("ISP Branch", doc.branch)
        if doc.get("company") and branch.company != doc.company: frappe.throw("Branch company mismatch")
        if not internal: access.require(doc.branch)
    if doc.doctype == "ISP Settings" and doc.enabled:
        company(doc.company, selected=doc.company)
        if not doc.bridge_branch: frappe.throw("Choose the branch authorized for the default bridge key")
    if doc.doctype == "ISP Settings" and old and not internal:
        for field in ("billing_sweep_id", "billing_sweep_started_at", "billing_sweep_cursor_created", "billing_sweep_cursor_name", "billing_sweep_state"):
            # Worker progress is independent of a user's configuration edit.
            # Never accept client checkpoints or reject a legitimate edit merely
            # because its read-only progress display was sampled earlier.
            doc.set(field, old.get(field))
    if doc.doctype == "ISP Plan":
        plan_price(doc, old)
        for field in ("due_days", "grace_days"):
            if not isinstance(doc.get(field), int) or not 0 <= doc.get(field) <= 31:
                frappe.throw("Plan due and grace days must be whole days between 0 and 31")
        if not 1 <= len(doc.plan_name or "") <= 80: frappe.throw("Plan name must be 1–80 characters")
        if not isinstance(doc.monthly_centavos, int) or not 0 < doc.monthly_centavos <= 100000000: frappe.throw("Use a positive whole centavo price")
        for key in ("download_kbps", "upload_kbps"):
            if not isinstance(doc.get(key), int) or not 64 <= doc.get(key) <= 10000000: frappe.throw("Use whole speeds from 64 to 10,000,000 kbps")
        item = frappe.get_doc("Item", doc.item)
        if item.disabled or item.is_stock_item: frappe.throw("Choose an enabled non-stock service Item")
    if doc.doctype == "ISP Branch":
        if doc.get("cost_center"):
            center = frappe.db.get_value("Cost Center", doc.cost_center, ["company", "is_group", "disabled"], as_dict=True)
            if not center or center.company != doc.company or center.is_group or center.disabled:
                frappe.throw("Choose an enabled leaf cost center in this company")
        if doc.get("collection_account"):
            account = frappe.db.get_value("Account", doc.collection_account,
                ["company", "is_group", "disabled", "account_currency", "account_type"], as_dict=True)
            if not account or account.company != doc.company or account.is_group or account.disabled or account.account_currency != "PHP" or account.account_type not in ("Cash", "Bank"):
                frappe.throw("Choose an enabled PHP cash or bank collection account in this company")
    if doc.doctype == "ISP Subscription":
        if not internal:
            if old and doc.configuration_revision != old.configuration_revision: frappe.throw("Configuration revision is system generated")
            if not old: frappe.throw("Use Add subscriber to create a subscription")
            # Native forms may edit contact details only; lifecycle has scoped RPCs.
            for field in ("branch", "company", "gateway", "customer", "plan", "billing_mode", "account_mode", "billing_start", "due_days", "grace_days", "plan_snapshot", "installation_status", "installed_at", "installation_evidence", "installation_request_id", "installation_request_fingerprint", "installation_invoice", "installation_work_order", "onboard_installation_work_order", "manual_hold", "closed", "username", "password", "mac_address", "ip_address", "onboard_request_id", "onboard_fingerprint", "desired_enabled", "desired_until", "desired_sequence", "desired_fingerprint", "observed_state", "observed_mode", "observed_at", "observed_sequence", "observed_fresh", "last_reconciled_at", "last_error"):
                if old.get(field) != doc.get(field): frappe.throw("Use the scoped ISP action for lifecycle or credential changes")
            if old.billing_cursor != doc.billing_cursor: frappe.throw("Billing progress is system generated")
        configuration_fields = ("customer_name", "phone", "address", "branch", "company", "gateway", "customer", "plan", "billing_mode", "account_mode", "billing_start", "due_days", "grace_days", "installation_status", "installed_at", "installation_evidence", "manual_hold", "closed", "username", "password", "mac_address", "ip_address")
        previous_revision = int(old.configuration_revision or 1) if old else 1
        changed_configuration = bool(old and any(old.get(field) != doc.get(field) for field in configuration_fields))
        doc.configuration_revision = previous_revision + int(changed_configuration)
        gateway = frappe.get_doc("ISP Gateway", doc.gateway)
        existing_closed_mapping = bool(old and doc.closed and old.gateway == doc.gateway and old.branch == doc.branch)
        if gateway.branch != doc.branch or not gateway.enabled and not existing_closed_mapping:
            frappe.throw("Choose an enabled gateway in this branch")
        if frappe.db.get_value("Customer", doc.customer, "custom_isp_branch") != doc.branch: frappe.throw("Customer belongs to another branch")
        if doc.billing_mode not in ("Prepaid", "Postpaid"): frappe.throw("Choose Prepaid or Postpaid")
        if not 0 <= int(doc.due_days or 0) <= 31 or not 0 <= int(doc.grace_days or 0) <= 31: frappe.throw("Due and grace days must be between 0 and 31")
        if doc.ip_address:
            try: ipaddress.IPv4Address(doc.ip_address)
            except ValueError: frappe.throw("Use a valid IPv4 subscriber address")


def save_internal(doc):
    previous = {key: doc.flags.get(key) for key in ("isp_internal", "ignore_permissions")}
    doc.flags.isp_internal = True
    try:
        return doc.insert(ignore_permissions=True) if doc.is_new() else doc.save(ignore_permissions=True)
    finally:
        for key, value in previous.items():
            if value is None: doc.flags.pop(key, None)
            else: doc.flags[key] = value
